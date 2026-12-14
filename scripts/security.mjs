import { readFile } from 'node:fs/promises';
import { TypedDataEncoder, recoverAddress } from 'ethers';
import { CheckpointGuard, configuredPin, connectWitness } from '../src/checkpoints.mjs';
import { CONTROL_TYPE, connect, encode, hex, miningState, uint64, walletFromFile } from '../src/protocol.mjs';

function action(command) {
  if (!['pause', 'resume'].includes(command)) throw Error('Choose pause or resume');
  return command === 'pause';
}

function requestFor(input, identity, pause) {
  if (!input || input.chainId !== identity.chainId.toString() || input.contract !== identity.verifyingContract ||
      input.control?.pause !== pause || !hex(input.control?.checkpoint, 32)) throw Error('Mining control domain or action differs');
  const { nonce, validUntil, checkpoint } = input.control;
  return { nonce: uint64(nonce), pause, checkpoint: checkpoint.toLowerCase(), validUntil: uint64(validUntil) };
}

const args = process.argv.slice(2);
let connection, witness;
try {
  const [command, operation, filename, ...signatureFiles] = args;
  if (!['status', 'prepare', 'sign', 'submit'].includes(command))
    throw Error('Use status, prepare pause|resume, sign pause|resume FILE, or submit pause|resume FILE SIGNATURE_FILES');
  const pause = command === 'status' ? null : action(operation);
  const pin = configuredPin();
  connection = await connect();
  const { provider, contract, domain: identity } = connection;
  witness = await connectWitness(process.env, identity.chainId);
  const guard = new CheckpointGuard({ contract, identity, pin, witness });
  const state = await miningState(contract);
  const checkpoint = await guard.verify(state);
  const chain = { chainId: identity.chainId, contract: identity.verifyingContract };

  if (command === 'status') {
    console.log(encode({ ...chain, paused: state.paused, securityEpoch: state.securityEpoch, nextHeight: state.height,
      finalizedCheckpointHeight: checkpoint.height, finalizedCheckpointHash: checkpoint.digest,
      activeCommittee: state.committee, quorum: state.quorum, remainingWei: state.remaining,
      difficultyTarget: state.target, bootstrapCommittee: state.bootstrap,
      bootstrapBlocksRemaining: state.bootstrapRemaining }));
  } else if (command === 'prepare') {
    if (state.paused === pause) throw Error('Mining already has the requested status');
    console.log(encode({ ...chain, control: { nonce: state.securityEpoch, pause, checkpoint: state.checkpoint,
      validUntil: state.now + 1200n } }));
  } else {
    if (!filename) throw Error('A prepared mining control file is required');
    const packet = JSON.parse(await readFile(filename, 'utf8'));
    const control = requestFor(packet, identity, pause);
    if (control.nonce !== state.securityEpoch || control.pause === state.paused ||
      control.checkpoint !== state.checkpoint || control.validUntil <= state.now || control.validUntil > state.now + 1800n)
      throw Error('Prepare a fresh mining control request');
    const digest = TypedDataEncoder.hash(identity, CONTROL_TYPE, control);
    if (await contract.controlDigest(control) !== digest) throw Error('Mining control encoding differs from settlement');
    if (command === 'sign') {
      const helper = await walletFromFile('ELP_HELPER_KEY_FILE');
      if (!(await contract.isHelper(helper.address))) throw Error('The signing key is outside the helper committee');
      console.log(JSON.stringify({ helper: helper.address, digest, signature: helper.signingKey.sign(digest).serialized }));
    } else {
      const signers = new Map();
      for (const file of signatureFiles) {
        const { digest: signedDigest, signature } = JSON.parse(await readFile(file, 'utf8'));
        if (signedDigest !== digest) throw Error('A signature names a different request');
        const address = recoverAddress(digest, signature).toLowerCase();
        if (signers.has(address) || !(await contract.isHelper(address))) throw Error('Invalid or duplicate helper signature');
        signers.set(address, signature);
      }
      if (BigInt(signers.size) < await contract.quorum()) throw Error('More helper signatures are needed');
      const signatures = [...signers].sort(([a], [b]) => a.localeCompare(b)).map(([, signature]) => signature);
      const payer = (await walletFromFile('ELP_RELAYER_KEY_FILE')).connect(provider);
      const tx = await contract.connect(payer).setMiningControl(control, signatures);
      await tx.wait();
      console.log(encode({ action: operation, transaction: tx.hash, securityEpoch: control.nonce + 1n }));
    }
  }
} catch (error) {
  console.error('Mining control stopped:', error.shortMessage ?? error.message);
  process.exitCode = 1;
} finally {
  witness?.destroy();
  connection?.provider.destroy();
}
