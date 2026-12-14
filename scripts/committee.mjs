import { readFile } from 'node:fs/promises';
import { TypedDataEncoder, recoverAddress } from 'ethers';
import { CheckpointGuard, configuredPin, connectWitness } from '../src/checkpoints.mjs';
import { callAtBlock, committeeHash, connect, encode, hex, miningState, normalizeHelpers, uint64,
  walletFromFile } from '../src/protocol.mjs';

const ROTATION = { CommitteeRotation: [
  { name: 'nonce', type: 'uint64' }, { name: 'currentCommittee', type: 'bytes32' },
  { name: 'nextCommittee', type: 'bytes32' }, { name: 'validUntil', type: 'uint64' },
] };
const APPROVAL = { CommitteeApproval: [
  { name: 'nonce', type: 'uint64' }, { name: 'currentCommittee', type: 'bytes32' },
  { name: 'nextCommittee', type: 'bytes32' }, { name: 'readyAt', type: 'uint64' },
  { name: 'expiresAt', type: 'uint64' }, { name: 'accept', type: 'bool' },
] };

async function signaturesFromFiles(files, digest, eligible, quorum) {
  const recovered = new Map();
  for (const file of files) {
    const { digest: signedDigest, signature } = JSON.parse(await readFile(file, 'utf8'));
    if (signedDigest !== digest) throw Error('A signature names a different rotation or action');
    const address = recoverAddress(digest, signature).toLowerCase();
    if (!eligible.includes(address) || recovered.has(address)) throw Error('Inactive or duplicate rotation signer');
    recovered.set(address, signature);
  }
  if (recovered.size < quorum) throw Error(`This action requires ${quorum} eligible helper signatures`);
  return [...recovered.keys()].sort().map((address) => recovered.get(address));
}

let connection, witness;
try {
  const [command, subcommand, ...args] = process.argv.slice(2);
  const operations = ['schedule', 'activate', 'cancel'];
  if (!['status', 'prepare', 'sign', ...operations].includes(command))
    throw Error('Use status, prepare ADDRESS,ADDRESS,..., sign ACTION REQUEST, or ACTION REQUEST SIGNATURE_FILES');
  const action = command === 'sign' ? subcommand : command;
  if (command === 'sign' && !operations.includes(action)) throw Error('Choose schedule, activate, or cancel');
  connection = await connect();
  const { provider, contract, domain: identity } = connection;
  witness = await connectWitness(process.env, identity.chainId);
  const guard = new CheckpointGuard({ contract, identity, pin: configuredPin(), witness });
  const state = await miningState(contract);
  const checkpoint = await guard.verify(state);
  const [roster, pending, next, bond] = await Promise.all([
    callAtBlock(contract, 'activeHelpers', [], state.block),
    callAtBlock(contract, 'pendingCommittee', [], state.block),
    callAtBlock(contract, 'rotationNonce', [], state.block),
    callAtBlock(contract, 'HELPER_BOND', [], state.block),
  ]);
  const currentHelpers = normalizeHelpers([...roster[0]]);
  if (committeeHash(currentHelpers) !== state.committee) throw Error('The helper list conflicts with settlement');
  const chain = { chainId: identity.chainId, contract: identity.verifyingContract };
  const pendingLive = pending.readyAt !== 0n && pending.expiresAt >= state.now;

  async function verifyBonds(helpers) {
    const registrations = await Promise.all(helpers.map((helper) =>
      callAtBlock(contract, 'helperRegistration', [helper], state.block)));
    const missing = helpers.filter((_, index) => !registrations[index].eligible);
    if (missing.length) throw Error(`Register an eligible 10,000 ${await contract.symbol()} bond for ${missing.join(', ')}`);
  }

  if (command === 'status') {
    console.log(encode({ ...chain, finalizedCheckpoint: checkpoint.digest, committee: state.committee,
      helpers: currentHelpers, quorum: state.quorum, nextRotationNonce: next[0],
      bootstrapCommittee: state.bootstrap, bootstrapBlocksRemaining: state.bootstrapRemaining,
      requiredBondWei: bond[0],
      pending: pendingLive ? { nonce: pending.nonce, committee: pending.commitment,
        readyAt: pending.readyAt, expiresAt: pending.expiresAt } : null }));
  } else if (command === 'prepare') {
    if (pendingLive) throw Error('Cancel the live proposal or wait for it to expire');
    if (!subcommand) throw Error('Enter the next committee as a comma-separated address list');
    const helpers = normalizeHelpers(subcommand.split(','));
    const proposed = committeeHash(helpers);
    if (proposed === state.committee && !state.bootstrap) throw Error('Choose a different committee');
    await verifyBonds(helpers);
    console.log(encode({ ...chain, helpers, rotation: { nonce: next[0], currentCommittee: state.committee,
      nextCommittee: proposed, validUntil: state.now + 1200n } }));
  } else {
    const [filename, ...signatureFiles] = command === 'sign' ? args : [subcommand, ...args];
    if (!filename) throw Error('Supply a prepared rotation request');
    const packet = JSON.parse(await readFile(filename, 'utf8'));
    const helpers = normalizeHelpers(packet.helpers);
    const proposed = committeeHash(helpers);
    const rotation = { ...packet.rotation, nonce: uint64(packet.rotation?.nonce), validUntil: uint64(packet.rotation?.validUntil) };
    if (packet.chainId !== identity.chainId.toString() || packet.contract !== identity.verifyingContract ||
        !hex(rotation.currentCommittee, 32) || rotation.currentCommittee !== state.committee ||
        rotation.nextCommittee !== proposed || (proposed === state.committee && !state.bootstrap))
      throw Error('The request does not match this chain, active committee, and proposed list');
    let digest, onChainDigest;
    const eligible = action === 'activate' ? helpers : currentHelpers;
    const quorum = Math.floor(eligible.length * 2 / 3) + 1;
    if (action === 'schedule') {
      if (pendingLive || rotation.nonce !== next[0] || rotation.validUntil <= state.now || rotation.validUntil > state.now + 1800n)
        throw Error('Prepare a fresh schedule request');
      digest = TypedDataEncoder.hash(identity, ROTATION, rotation);
      onChainDigest = await contract.rotationDigest(rotation);
    } else {
      if (!pendingLive || pending.commitment !== proposed || pending.nonce !== rotation.nonce)
        throw Error('This request does not identify the pending rotation');
      const accept = action === 'activate';
      const approval = { nonce: pending.nonce, currentCommittee: state.committee, nextCommittee: pending.commitment,
        readyAt: pending.readyAt, expiresAt: pending.expiresAt, accept };
      digest = TypedDataEncoder.hash(identity, APPROVAL, approval);
      onChainDigest = await contract.committeeApprovalDigest(accept);
      if (command === 'activate' && state.now < pending.readyAt)
        throw Error(`The 24-hour delay ends at ${new Date(Number(pending.readyAt) * 1000).toISOString()}`);
    }
    if (onChainDigest !== digest) throw Error('Rotation payload does not match the settlement digest');
    if (action !== 'cancel') await verifyBonds(helpers);
    if (command === 'sign') {
      const helper = await walletFromFile('ELP_HELPER_KEY_FILE');
      if (!eligible.includes(helper.address.toLowerCase())) throw Error('This key is outside the voting committee for this action');
      console.log(encode({ action, digest, helper: helper.address, signature: helper.signingKey.sign(digest).serialized }));
    } else {
      const signatures = await signaturesFromFiles(signatureFiles, digest, eligible, quorum);
      const payer = (await walletFromFile('ELP_RELAYER_KEY_FILE')).connect(provider);
      const signer = contract.connect(payer);
      let transaction;
      if (action === 'schedule') transaction = await signer.scheduleCommittee(rotation, helpers, signatures);
      if (action === 'activate') transaction = await signer.activateCommittee(helpers, signatures);
      if (action === 'cancel') transaction = await signer.cancelCommittee(signatures);
      await transaction.wait();
      console.log(encode({ action, transaction: transaction.hash, committee: proposed, nonce: rotation.nonce }));
    }
  }
} catch (error) {
  console.error('Committee operation stopped:', error.shortMessage ?? error.message);
  process.exitCode = 1;
} finally {
  witness?.destroy();
  connection?.provider.destroy();
}
