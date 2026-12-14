import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { AbiCoder, ContractFactory, TypedDataEncoder, ZeroHash, keccak256, parseEther, toBeHex } from 'ethers';
import { chainId, startLocalChain } from '../scripts/local-chain.mjs';
import { CONTROL_TYPE, blockDigest, committeeHash, connect, domain, loadArtifact, miningState, normalizeHelpers, powBlob, score } from '../src/protocol.mjs';

import { CheckpointGuard, checkpointDigest } from '../src/checkpoints.mjs';
import { startPoolRPC } from '../src/pool-rpc.mjs';

let chain, provider, members, otherHelpers, deployer, cleaner, miner, artifact;
const initialTarget = 1n << 56n;

before(async () => {
  chain = await startLocalChain();
  provider = chain.provider;
  [deployer, cleaner, miner, ...members] = chain.accounts;
  otherHelpers = members.slice(4);
  members = members.slice(0, 4).sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
  artifact = await loadArtifact();
});

after(async () => { await chain?.close(); });

async function deploy() {
  const contract = await new ContractFactory(artifact.abi, artifact.bytecode, deployer)
    .deploy(cleaner.address, normalizeHelpers(members.map(({ address }) => address)), initialTarget);
  await contract.waitForDeployment();
  return contract;
}

async function advance(seconds) {
  await provider.send('evm_increaseTime', [seconds]);
  await provider.send('evm_mine', []);
}

async function creditTestWallets(contract, wallets, amount = parseEther('10000')) {
  // Credit fixtures only on the isolated EVM, accounting for supply as well as wallet balances.
  const address = await contract.getAddress();
  const balanceSlot = artifact.storageLayout.storage.find(({ label }) => label === '_balances').slot;
  const supplySlot = artifact.storageLayout.storage.find(({ label }) => label === '_totalSupply').slot;
  const supply = await contract.totalSupply();
  for (const wallet of wallets) {
    const slot = keccak256(AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [wallet.address, balanceSlot]));
    const balance = await contract.balanceOf(wallet.address);
    await provider.send('anvil_setStorageAt', [address, slot, toBeHex(balance + amount, 32)]);
  }
  await provider.send('anvil_setStorageAt', [address, toBeHex(BigInt(supplySlot), 32),
    toBeHex(supply + amount * BigInt(wallets.length), 32)]);
}

async function candidate(contract, details = {}) {
  const { height, parent, round, timestamp, target, seed, checkpoint, securityEpoch } = await miningState(contract);
  return { height, parent, round, timestamp, target, seed, checkpoint, securityEpoch, miner: miner.address,
    salt: '0x' + '01'.repeat(32), nonce: '0x01010101', powHash: ZeroHash, ...details };
}

async function certify(contract, work, helpers = members.slice(0, 3)) {
  const identity = domain(chainId, await contract.getAddress());
  const digest = blockDigest(identity, work);
  assert.equal(await contract.blockDigest(work), digest);
  return helpers.map(({ signingKey }) => signingKey.sign(digest).serialized);
}

test('a new deployment publishes ELPHA metadata and the operator tools connect to it', async (t) => {
  const token = await deploy();
  const connection = await connect({
    ELP_RPC_URL: chain.url, ELP_CHAIN_ID: String(chainId), ELP_CONTRACT: await token.getAddress(),
  });
  t.after(() => connection.provider.destroy());
  assert.equal(await connection.contract.name(), 'Elpha');
  assert.equal(await connection.contract.symbol(), 'ELPHA');
  assert.equal(await connection.contract.decimals(), 18n);
});

test('quorum binds work and the fresh canonical pool header is available before the gateway refreshes', async (t) => {
  const token = await deploy();
  assert.equal(await token.totalSupply(), 0n);
  assert.equal(await token.quorum(), 3n);
  const work = await candidate(token);
  const signatures = await certify(token, work);
  await assert.rejects(() => token.finalize.staticCall(work, signatures), /TooEarly/);
  await advance(16);
  await assert.rejects(() => token.finalize.staticCall(work, signatures.slice(0, 2)), /InvalidCommittee/);
  await assert.rejects(() => token.finalize.staticCall(work, [signatures[0], ...signatures.slice(0, 2)]), /InvalidCommittee/);
  await assert.rejects(() => token.finalize.staticCall({ ...work, miner: cleaner.address }, signatures));
  await assert.rejects(() => token.finalize.staticCall({ ...work, parent: ZeroHash }, signatures), /StaleWork/);
  await assert.rejects(() => token.finalize.staticCall({ ...work, target: work.target + 1n }, signatures), /StaleWork/);
  await assert.rejects(() => token.finalize.staticCall({ ...work, round: work.round + 1n }, signatures), /StaleWork/);
  await assert.rejects(() => token.finalize.staticCall({ ...work, checkpoint: ZeroHash }, signatures), /StaleWork/);
  await assert.rejects(() => token.finalize.staticCall({ ...work, timestamp: work.timestamp + 1n }, signatures), /StaleWork/);
  const weak = { ...work, powHash: '0x' + 'ff'.repeat(32) };
  const weakSignatures = await certify(token, weak);
  await assert.rejects(() => token.finalize.staticCall(weak, weakSignatures), /BelowDifficulty/);
  const oldState = await miningState(token);
  const rpc = await startPoolRPC({ contract: token, identity: domain(chainId, await token.getAddress()),
    engine: { state: () => oldState }, port: 0 });
  t.after(() => rpc.close());
  const receipt = await (await token.finalize(work, signatures)).wait();
  assert.ok(receipt.fee > 0n);
  assert.equal(await token.totalSupply(), parseEther('300'));
  assert.equal(await token.balanceOf(miner.address), parseEther('150'));
  assert.equal(await token.balanceOf(cleaner.address), parseEther('40'));
  const header = await token.miningHeaders(1n);
  assert.equal(header.id, await token.head());
  assert.equal(header.target, work.target);
  assert.equal(header.minerReward, parseEther('150'));
  const response = await fetch(`http://127.0.0.1:${rpc.address.port}/json_rpc`, {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'get_block_header_by_height', params: { height: 1 } }),
  });
  const { result, error } = await response.json();
  assert.equal(error, undefined, error?.message);
  assert.equal(result.block_header.hash, header.id.slice(2));
  assert.equal(result.block_header.finalized, false);
  assert.equal(await token.balanceOf(members[3].address), 0n);
  const rewards = await Promise.all(members.slice(0, 3).map(({ address }) => token.balanceOf(address)));
  assert.equal(rewards.reduce((a, b) => a + b, 0n), parseEther('110'));
  await assert.rejects(() => token.finalize.staticCall(work, signatures), /StaleWork/);
});

test('partial final block stops minting at exactly 700 million ELPHA', async () => {
  const token = await deploy();
  const cap = parseEther('700000000');
  const slot = artifact.storageLayout.storage.find(({ label }) => label === '_totalSupply').slot;
  // Place the isolated EVM at the issuance boundary without mining 2.3 million blocks.
  await provider.send('anvil_setStorageAt', [await token.getAddress(), toBeHex(BigInt(slot), 32), toBeHex(cap - parseEther('100'), 32)]);
  await advance(16);
  const work = await candidate(token);
  await (await token.finalize(work, await certify(token, work))).wait();
  assert.equal(await token.totalSupply(), cap);
  assert.equal((await token.checkpoints(1n)).issued, cap);
  assert.equal(await token.balanceOf(miner.address), parseEther('50'));
  assert.equal(await token.balanceOf(cleaner.address), 13333333333333333334n);
  await assert.rejects(() => token.finalize.staticCall(work, []), /MiningComplete/);
});

test('difficulty follows bounded elapsed-time retargets and the seed rotates', async () => {
  const token = await deploy();
  const first = await token.seed();
  const identity = domain(chainId, await token.getAddress());
  const genesis = await token.checkpoints(0n);
  assert.equal(genesis.committee, await token.committeeHash());
  assert.equal(genesis.epoch, 0n);
  assert.equal(genesis.digest, checkpointDigest(identity, genesis));
  let checkpoint = genesis;
  for (let height = 1; height <= 64; height++) {
    await advance(16);
    const work = await candidate(token);
    await (await token.finalize(work, await certify(token, work))).wait();
    if (height % 32 === 0) {
      const previous = checkpoint;
      checkpoint = await token.checkpoints(height);
      assert.equal(checkpoint.previous, previous.digest);
      assert.equal(checkpoint.digest, checkpointDigest(identity, checkpoint));
      assert.equal(checkpoint.head, await token.head());
      assert.equal(checkpoint.issued, parseEther(String(height * 300)));
      assert.equal(work.checkpoint, previous.digest);
      assert.equal(await token.checkpointHash(), checkpoint.digest);
    }
    if (height === 32) assert.equal(await token.getFunction('target')(), initialTarget / 4n);
  }
  assert.equal(await token.getFunction('target')(), initialTarget / 16n);
  assert.notEqual(await token.seed(), first);
  await provider.send('anvil_mine', ['0x42', '0x1']);
  const guard = new CheckpointGuard({ contract: token, identity, pin: { height: 0n, digest: genesis.digest } });
  assert.equal((await guard.verify(await miningState(token))).digest, checkpoint.digest);
  const badPin = new CheckpointGuard({ contract: token, identity, pin: { height: 32n, digest: ZeroHash } });
  await assert.rejects(() => miningState(token).then((state) => badPin.verify(state)), /disagrees with the saved checkpoint/);
  const witnessed = new CheckpointGuard({ contract: token, identity, witness: provider });
  assert.equal((await witnessed.verify(await miningState(token))).height, 64n);
  const falseWitness = { getBlock: async (tag) => {
    const block = await provider.getBlock(tag);
    return { number: block.number, hash: ZeroHash };
  } };
  const contested = new CheckpointGuard({ contract: token, identity, witness: falseWitness });
  await assert.rejects(() => miningState(token).then((state) => contested.verify(state)), /RPCs disagree/);
});

test('XMRig byte layout binds the payout address and uses unsigned little-endian score', async () => {
  const token = await deploy();
  const identity = domain(chainId, await token.getAddress());
  const work = await candidate(token);
  const blob = powBlob(identity, work);
  assert.equal(blob.length, 76);
  assert.equal(blob.subarray(39, 43).toString('hex'), work.nonce.slice(2));
  assert.notDeepEqual(blob, powBlob(identity, { ...work, miner: cleaner.address }));
  assert.notDeepEqual(blob, powBlob(identity, { ...work, salt: '0x' + '02'.repeat(32) }));
  assert.equal(score('0x' + '00'.repeat(24) + '0100000000000000'), 1n);
});


test('a mining pause needs quorum, expires, and invalidates outstanding work after resume', async () => {
  const token = await deploy();
  await advance(16);
  const identity = domain(chainId, await token.getAddress());
  const first = await candidate(token);
  await (await token.finalize(first, await certify(token, first))).wait();
  await advance(16);
  const old = await candidate(token);
  const oldVotes = await certify(token, old);
  async function authorize(pause, expiry = 1200n) {
    const state = await miningState(token);
    const control = { nonce: state.securityEpoch, pause, checkpoint: state.checkpoint,
      validUntil: state.now + expiry };
    const digest = TypedDataEncoder.hash(identity, CONTROL_TYPE, control);
    assert.equal(await token.controlDigest(control), digest);
    const votes = members.slice(0, 3).map(({ signingKey }) => signingKey.sign(digest).serialized);
    return { control, votes };
  }
  const expired = await authorize(true, -1n);
  await assert.rejects(() => token.setMiningControl.staticCall(expired.control, expired.votes), /InvalidMiningControl/);
  const pause = await authorize(true);
  await assert.rejects(() => token.setMiningControl.staticCall(pause.control, pause.votes.slice(0, 2)), /InvalidCommittee/);
  await (await token.setMiningControl(pause.control, pause.votes)).wait();
  await assert.rejects(() => token.finalize.staticCall(old, oldVotes), /MiningPaused/);
  await assert.rejects(() => token.setMiningControl.staticCall(pause.control, pause.votes), /InvalidMiningControl/);
  await (await token.connect(miner).transfer(cleaner.address, parseEther('1'))).wait();
  assert.equal(await token.balanceOf(cleaner.address), parseEther('41'));
  await advance(500);
  const resume = await authorize(false);
  await (await token.setMiningControl(resume.control, resume.votes)).wait();
  await advance(16);
  await assert.rejects(() => token.finalize.staticCall(old, oldVotes), /StaleWork/);
  const fresh = await candidate(token);
  assert.equal(fresh.securityEpoch, 2n);
  await (await token.finalize(fresh, await certify(token, fresh))).wait();
  assert.equal(await token.totalSupply(), parseEther('600'));
});


test('helper rotation requires outgoing and incoming quorums, a delay, and a fresh mining epoch', async () => {
  const token = await deploy();
  const identity = domain(chainId, await token.getAddress());
  const oldCommittee = await token.committeeHash();
  const removed = members[0];
  const incoming = [...members.slice(1, 3), ...otherHelpers].sort((a, b) =>
    a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
  const addresses = normalizeHelpers(incoming.map(({ address }) => address));
  const commitment = committeeHash(addresses);
  const outVotes = (digest) => members.slice(0, 3).map(({ signingKey }) => signingKey.sign(digest).serialized);
  const inVotes = (digest) => incoming.slice(0, 4).map(({ signingKey }) => signingKey.sign(digest).serialized);
  const proposal = async () => ({ nonce: await token.rotationNonce(), currentCommittee: oldCommittee,
    nextCommittee: commitment, validUntil: (await miningState(token)).now + 1200n });
  const schedule = async (request) => token.scheduleCommittee(request, addresses, outVotes(await token.rotationDigest(request)));

  const first = await proposal();
  const firstDigest = await token.rotationDigest(first);
  await assert.rejects(() => token.scheduleCommittee.staticCall(first, addresses, outVotes(firstDigest)), /HelperBondRequired/);
  await creditTestWallets(token, [removed, ...incoming]);
  for (const wallet of [removed, ...incoming]) await (await token.connect(wallet).registerHelper()).wait();
  await assert.rejects(() => token.scheduleCommittee.staticCall(first, addresses, outVotes(firstDigest).slice(0, 2)), /InvalidCommittee/);
  const reversed = [...addresses].reverse();
  await assert.rejects(() => token.scheduleCommittee.staticCall(first, reversed, outVotes(firstDigest)), /InvalidCommittee/);
  await (await schedule(first)).wait();
  const cancelDigest = await token.committeeApprovalDigest(false);
  await (await token.cancelCommittee(outVotes(cancelDigest))).wait();
  await assert.rejects(() => token.scheduleCommittee.staticCall(first, addresses, outVotes(firstDigest)), /InvalidRotation/);

  await (await schedule(await proposal())).wait();
  const early = inVotes(await token.committeeApprovalDigest(true));
  await assert.rejects(() => token.activateCommittee.staticCall(addresses, early), /RotationNotReady/);
  await advance(24 * 3600 + 7 * 24 * 3600 + 5);
  await assert.rejects(() => token.activateCommittee.staticCall(addresses, early), /InvalidRotation/);

  await (await schedule(await proposal())).wait();
  await advance(24 * 3600 + 1);
  const ready = await token.pendingCommittee();
  assert.equal(ready.commitment, commitment);
  const newDigest = await token.committeeApprovalDigest(true);
  const approvals = inVotes(newDigest);
  await assert.rejects(() => token.activateCommittee.staticCall(addresses, approvals.slice(0, 3)), /InvalidCommittee/);
  await assert.rejects(() => token.activateCommittee.staticCall(addresses, outVotes(newDigest)), /InvalidCommittee/);
  const exiting = token.connect(otherHelpers[0]);
  await (await exiting.requestHelperExit()).wait();
  await assert.rejects(() => token.activateCommittee.staticCall(addresses, approvals), /HelperBondRequired/);
  await (await exiting.cancelHelperExit()).wait();
  const oldWork = await candidate(token);
  const oldMiningVotes = await certify(token, oldWork);
  await (await token.activateCommittee(addresses, approvals)).wait();
  assert.equal(await token.committeeHash(), commitment);
  assert.equal(await token.quorum(), 4n);
  assert.equal(await token.isHelper(removed.address), false);
  assert.equal(await token.securityEpoch(), 1n);
  await assert.rejects(() => token.finalize.staticCall(oldWork, oldMiningVotes), /StaleWork/);
  await assert.rejects(() => token.activateCommittee.staticCall(addresses, approvals), /InvalidRotation/);
  await provider.send('anvil_mine', ['0x45', '0x1']);
  const guard = new CheckpointGuard({ contract: token, identity });
  assert.equal((await guard.verify(await miningState(token))).height, 0n);
  const fresh = await candidate(token);
  const freshVotes = await certify(token, fresh, incoming.slice(0, 4));
  await (await token.finalize(fresh, freshVotes)).wait();
  assert.equal(await token.balanceOf(removed.address), 0n);
  assert.equal(await token.totalSupply(), parseEther('60300'));
  assert.equal(await token.bootstrapCommittee(), false);
  await (await token.connect(removed).requestHelperExit()).wait();
  assert.equal((await token.helperRegistration(removed.address)).eligible, false);
});


test('registration escrows exactly 10000 ELPHA and a withdrawn bond returns only after the cooldown', async () => {
  const token = await deploy();
  const helper = otherHelpers[0];
  const client = token.connect(helper);
  const active = token.connect(members[0]);
  const escrow = await token.getAddress();
  assert.equal(await token.cleaner(), cleaner.address);
  assert.equal(await token.HELPER_BOND(), parseEther('10000'));
  await assert.rejects(() => client.registerHelper.staticCall(), /InsufficientHelperBond/);
  await creditTestWallets(token, [helper, members[0]], parseEther('10001'));
  await assert.rejects(() => client.transfer.staticCall(escrow, parseEther('1')), /UseHelperRegistration/);
  await (await client.registerHelper()).wait();
  await (await active.registerHelper()).wait();
  const registration = await token.helperRegistration(helper.address);
  assert.equal(registration.bonded, parseEther('10000'));
  assert.equal(registration.active, false);
  assert.equal(registration.eligible, true);
  assert.equal(await token.balanceOf(escrow), parseEther('20000'));
  assert.equal(await token.balanceOf(helper.address), parseEther('1'));
  await assert.rejects(() => client.registerHelper.staticCall(), /BondAlreadyRegistered/);
  await assert.rejects(() => active.requestHelperExit.staticCall(), /ActiveHelperBondLocked/);
  await assert.rejects(() => client.withdrawHelperBond.staticCall(), /InvalidHelperExit/);
  await (await client.requestHelperExit()).wait();
  assert.equal((await token.helperRegistration(helper.address)).eligible, false);
  await assert.rejects(() => client.withdrawHelperBond.staticCall(), /HelperBondCoolingDown/);
  await (await client.cancelHelperExit()).wait();
  assert.equal((await token.helperRegistration(helper.address)).eligible, true);
  await (await client.requestHelperExit()).wait();
  await advance(Number(await token.HELPER_EXIT_DELAY()) + 1);
  await (await client.withdrawHelperBond()).wait();
  assert.equal(await token.balanceOf(helper.address), parseEther('10001'));
  assert.equal(await token.balanceOf(escrow), parseEther('10000'));
  assert.equal(await token.totalSupply(), parseEther('20002'));
  assert.equal((await token.helperRegistration(helper.address)).bonded, 0n);
  await assert.rejects(() => client.withdrawHelperBond.staticCall(), /InvalidHelperExit/);
});

test('bootstrap pauses at its limit and the same roster can transition once all members are bonded', async () => {
  const token = await deploy();
  const cap = await token.BOOTSTRAP_BLOCKS();
  assert.equal(await token.bootstrapBlocksRemaining(), cap);
  const setting = artifact.storageLayout.storage.find(({ label }) => label === 'height');
  const slot = toBeHex(BigInt(setting.slot), 32);
  const offset = BigInt(setting.offset) * 8n;
  const original = BigInt(await provider.getStorage(await token.getAddress(), slot));
  const mask = ((1n << 64n) - 1n) << offset;
  await provider.send('anvil_setStorageAt', [await token.getAddress(), slot,
    toBeHex((original & ~mask) | (cap << offset), 32)]);
  const work = await candidate(token);
  await assert.rejects(() => token.finalize.staticCall(work, []), /BootstrapLimitReached/);
  assert.equal((await miningState(token)).bootstrapRemaining, 0n);
  await creditTestWallets(token, members);
  for (const wallet of members) await (await token.connect(wallet).registerHelper()).wait();
  const addresses = normalizeHelpers(members.map(({ address }) => address));
  const commitment = await token.committeeHash();
  const rotation = { nonce: await token.rotationNonce(), currentCommittee: commitment,
    nextCommittee: commitment, validUntil: (await miningState(token)).now + 1200n };
  const votes = (value) => members.slice(0, 3).map(({ signingKey }) => signingKey.sign(value).serialized);
  await (await token.scheduleCommittee(rotation, addresses, votes(await token.rotationDigest(rotation)))).wait();
  await advance(Number(await token.ROTATION_DELAY()) + 1);
  await (await token.activateCommittee(addresses, votes(await token.committeeApprovalDigest(true)))).wait();
  assert.equal(await token.bootstrapCommittee(), false);
  assert.equal(await token.committeeHash(), commitment);
  const fresh = await candidate(token);
  await (await token.finalize(fresh, await certify(token, fresh))).wait();
  assert.equal(await token.height(), cap + 1n);
  const another = { ...rotation, nonce: await token.rotationNonce(), validUntil: (await miningState(token)).now + 1200n };
  const signatures = votes(await token.rotationDigest(another));
  await assert.rejects(() => token.scheduleCommittee.staticCall(another, addresses, signatures), /InvalidRotation/);
});
