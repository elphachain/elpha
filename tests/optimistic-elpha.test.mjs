import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { AbiCoder, ContractFactory, ZeroHash, concat, keccak256, toBeHex } from 'ethers';
import solc from 'solc';
import { chainId, startLocalChain } from '../scripts/local-chain.mjs';
import { domain, miningState, normalizeHelpers, powBlob } from '../src/protocol.mjs';

const coder = AbiCoder.defaultAbiCoder();
const terms = { claimBond: 100n, signerBond: 20n, challengeBond: 11n, traceWindow: 600, challengeWindow: 90, moveWindow: 30 };
const target = 1n << 56n;
const increment = 1n << 64n;
let chain, proposer, cleaner, miner, challenger, other, helpers, verifierFactory, elphaFactory;

before(async () => {
  chain = await startLocalChain();
  [proposer, cleaner, miner, challenger, other, ...helpers] = chain.accounts;
  helpers = helpers.slice(0, 4).sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
  const content = `// SPDX-License-Identifier: MIT
    pragma solidity 0.8.28;
    contract TestRandomXTrace {
      uint64 public constant traceLength = 4;
      function initialState(bytes calldata input) external pure returns (bytes32) {
        return bytes32(uint256(keccak256(input)) & ~uint256(type(uint64).max));
      }
      function verifyResult(bytes32 state, bytes32 digest, bytes calldata proof) external pure returns (bool) {
        return state == digest && keccak256(proof) == keccak256(hex"42");
      }
      function step(uint64 index, bytes32 state, bytes calldata proof) external pure returns (bytes32) {
        require(keccak256(proof) == keccak256(abi.encode(index, state)), "invalid witness");
        return bytes32(uint256(state) + (1 << 64));
      }
    }`;
  const output = JSON.parse(solc.compile(JSON.stringify({ language: 'Solidity', sources: { 'Trace.sol': { content } },
    settings: { evmVersion: 'cancun', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } } })));
  const fixture = output.contracts['Trace.sol'].TestRandomXTrace;
  verifierFactory = new ContractFactory(fixture.abi, `0x${fixture.evm.bytecode.object}`, proposer);
  const artifact = JSON.parse(await readFile(new URL('../build/OptimisticElpha.json', import.meta.url), 'utf8'));
  elphaFactory = new ContractFactory(artifact.abi, artifact.bytecode, proposer);
});

after(async () => { await chain?.close(); });

async function advance(seconds) {
  await chain.provider.send('evm_increaseTime', [seconds]);
  await chain.provider.send('evm_mine', []);
}

async function transaction(tx) {
  await (await tx).wait();
}

async function newClaim({ invalid = false, certify = true } = {}) {
  const verifier = await verifierFactory.deploy();
  const contract = await elphaFactory.deploy(cleaner.address,
    normalizeHelpers(helpers.map(({ address }) => address)), target, await verifier.getAddress(), terms);
  await contract.waitForDeployment();
  for (const helper of helpers.slice(0, 3)) {
    await transaction(contract.connect(helper).depositSignerStake({ value: terms.signerBond }));
  }
  await advance(16);
  const { height, parent, round, timestamp, target: workTarget, seed, checkpoint, securityEpoch } = await miningState(contract);
  const work = { height, parent, round, timestamp, target: workTarget, seed, checkpoint, securityEpoch,
    miner: miner.address, salt: ZeroHash, nonce: '0x01020304', powHash: ZeroHash };
  const input = await contract.randomXInput(work);
  assert.equal(input, concat([seed, powBlob(domain(chainId, await contract.getAddress()), work)]));
  const initial = await verifier.initialState(input);
  const state = (index) => toBeHex(BigInt(initial) + BigInt(index) * increment, 32);
  work.powHash = state(invalid ? 5 : 4);
  await transaction(contract.announce(work, { value: terms.claimBond }));
  const digest = await contract.claimDigest(1, work.powHash);
  const signatures = helpers.slice(0, 3).map(({ signingKey }) => signingKey.sign(digest).serialized);
  if (certify) await transaction(contract.certifyClaim(1, work.powHash, '0x42', signatures));
  return { contract, work, state, signatures };
}

test('an announced claim can be certified after its mining round and still waits the entire challenge window', async () => {
  const { contract, work, signatures } = await newClaim({ certify: false });
  await assert.rejects(contract.finalize.staticCall(work, signatures), /UseOptimisticSettlement/);
  await assert.rejects(contract.connect(other).certifyClaim.staticCall(1, work.powHash, '0x42', signatures), /InvalidClaim/);
  await assert.rejects(contract.certifyClaim.staticCall(1, work.powHash, '0x43', signatures), /InvalidClaim/);
  await assert.rejects(contract.connect(challenger).openChallenge.staticCall(1, { value: terms.challengeBond }), /InvalidChallenge/);
  await advance(121);
  assert.ok(await contract.currentRound() > work.round);
  await transaction(contract.certifyClaim(1, work.powHash, '0x42', signatures));
  assert.equal(await contract.totalSupply(), 0n);
  assert.equal(await contract.signerStake(helpers[0].address), 0n);
  await assert.rejects(contract.connect(helpers[0]).withdrawSignerStake.staticCall(terms.signerBond), /InvalidBond/);
  await assert.rejects(contract.settleClaim.staticCall(1, work), /InvalidClaim/);
  await advance(terms.challengeWindow);
  await assert.rejects(contract.connect(challenger).openChallenge.staticCall(1, { value: terms.challengeBond }), /InvalidChallenge/);
  await transaction(contract.connect(other).settleClaim(1, work));
  assert.equal(await contract.balanceOf(miner.address), 150n * 10n ** 18n);
  assert.equal(await contract.credits(proposer.address), terms.claimBond);
  assert.equal(await contract.signerStake(helpers[0].address), terms.signerBond);
  await assert.rejects(contract.settleClaim.staticCall(1, work), /InvalidClaim/);
});

test('an independent challenger bisects a false state and receives slashed bonds despite a concurrent dispute', async () => {
  const { contract, work, state } = await newClaim({ invalid: true });
  await transaction(contract.connect(other).openChallenge(1, { value: terms.challengeBond }));
  await transaction(contract.connect(challenger).openChallenge(1, { value: terms.challengeBond }));
  await assert.rejects(contract.connect(other).postMidpoint.staticCall(1, challenger.address, state(2)), /InvalidTurn/);
  await transaction(contract.postMidpoint(1, challenger.address, state(2)));
  await transaction(contract.connect(challenger).selectInterval(1, false));
  await transaction(contract.postMidpoint(1, challenger.address, state(4)));
  await transaction(contract.connect(challenger).selectInterval(1, true));
  await assert.rejects(contract.proveStep.staticCall(1, challenger.address, '0x'), /invalid witness/);
  await transaction(contract.proveStep(1, challenger.address, coder.encode(['uint64', 'bytes32'], [2, state(2)])));
  assert.equal((await contract.claims(1)).status, 2n);
  assert.equal(await contract.activeClaim(), 0n);
  assert.equal(await contract.credits(challenger.address), terms.challengeBond + 80n);
  assert.equal(await contract.forfeited(), 80n);
  assert.equal(await contract.signerStake(helpers[0].address), 0n);
  await transaction(contract.connect(other).refundSupersededChallenge(1));
  assert.equal(await contract.credits(other.address), terms.challengeBond);
  await assert.rejects(contract.connect(other).refundSupersededChallenge.staticCall(1), /InvalidChallenge/);
  await assert.rejects(contract.settleClaim.staticCall(1, work), /InvalidClaim/);
  assert.equal(await contract.totalSupply(), 0n);
});

test('a correct instruction defeats a challenge and a live dispute blocks settlement past the window', async () => {
  const { contract, work, state } = await newClaim();
  await advance(terms.challengeWindow - 10);
  await transaction(contract.connect(challenger).openChallenge(1, { value: terms.challengeBond }));
  await advance(11);
  await assert.rejects(contract.settleClaim.staticCall(1, work), /InvalidClaim/);
  await transaction(contract.postMidpoint(1, challenger.address, state(2)));
  await transaction(contract.connect(challenger).selectInterval(1, true));
  await transaction(contract.postMidpoint(1, challenger.address, state(1)));
  await transaction(contract.connect(challenger).selectInterval(1, false));
  await transaction(contract.connect(other).proveStep(1, challenger.address,
    coder.encode(['uint64', 'bytes32'], [1, state(1)])));
  await transaction(contract.settleClaim(1, work));
  assert.equal(await contract.credits(proposer.address), terms.claimBond + terms.challengeBond);
  assert.equal(await contract.credits(challenger.address), 0n);
  assert.equal(await contract.height(), 1n);
});

test('a missing defense is slashable and a missing challenger move forfeits its bond', async () => {
  const { contract, state } = await newClaim();
  await transaction(contract.connect(challenger).openChallenge(1, { value: terms.challengeBond }));
  await transaction(contract.connect(other).openChallenge(1, { value: terms.challengeBond }));
  await transaction(contract.postMidpoint(1, other.address, state(2)));
  await assert.rejects(contract.resolveTimeout.staticCall(1, challenger.address), /InvalidTurn/);
  await advance(terms.moveWindow);
  await transaction(contract.resolveTimeout(1, other.address));
  assert.equal(await contract.credits(proposer.address), terms.challengeBond);
  await transaction(contract.resolveTimeout(1, challenger.address));
  assert.equal((await contract.claims(1)).status, 2n);
  assert.equal(await contract.credits(challenger.address), terms.challengeBond + 80n);
});

test('an announcement that withholds its trace loses the bond and frees the mining height', async () => {
  const { contract, work, signatures } = await newClaim({ certify: false });
  await assert.rejects(contract.announce.staticCall(work, { value: terms.claimBond }), /ClaimPending/);
  await assert.rejects(contract.closeAnnouncement.staticCall(1), /InvalidClaim/);
  await advance(terms.traceWindow);
  await assert.rejects(contract.certifyClaim.staticCall(1, work.powHash, '0x42', signatures), /InvalidClaim/);
  await transaction(contract.connect(other).closeAnnouncement(1));
  assert.equal(await contract.activeClaim(), 0n);
  assert.equal(await contract.forfeited(), terms.claimBond);
  assert.equal(await contract.signerStake(helpers[0].address), terms.signerBond);
});
