import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { AbiCoder, ContractFactory, ZeroHash, getBytes, keccak256, parseEther, toBeHex } from 'ethers';
import { RandomX } from '../src/randomx.mjs';
import { chainId, startLocalChain } from '../scripts/local-chain.mjs';
import { domain, miningState, normalizeHelpers, powBlob, score, value } from '../src/protocol.mjs';

const run = promisify(execFile);
const coder = AbiCoder.defaultAbiCoder();
const script = fileURLToPath(new URL('../verifier/trace.lua', import.meta.url));
const snapshot = value('ELP_TRACE_SNAPSHOT');
const lua = process.env.ELP_LUA_BIN || 'lua5.4';
const traceBits = 60;
const traceLength = 1n << BigInt(traceBits);
const directory = await mkdtemp(join(tmpdir(), 'elpha-cartesi-test-'));
const inputFile = join(directory, 'input.bin');
let chain, randomx;

async function trace(command, args = []) {
  const { stdout } = await run(lua, [script, command, snapshot, ...args], { timeout: 1_200_000 });
  return JSON.parse(stdout);
}

async function deploy(name, signer, args = []) {
  const artifact = JSON.parse(await readFile(new URL(`../build/${name}.json`, import.meta.url), 'utf8'));
  const contract = await new ContractFactory(artifact.abi, artifact.bytecode, signer).deploy(...args);
  await contract.waitForDeployment();
  return { contract, artifact };
}

async function advance(seconds) {
  await chain.provider.send('evm_increaseTime', [seconds]);
  await chain.provider.send('evm_mine', []);
}

async function confirmed(transaction) {
  return (await transaction).wait();
}

try {
  chain = await startLocalChain();
  const [relayer, cleaner, miner, ...members] = chain.accounts;
  const helpers = members.slice(0, 4).sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
  const { templateRoot, inputSiblings } = await trace('template');
  const { contract: stepper, artifact } = await deploy('CartesiStep', relayer);
  const { contract: verifier } = await deploy('CartesiRandomXVerifier', relayer,
    [await stepper.getAddress(), keccak256(artifact.runtimeBytecode), templateRoot, inputSiblings, traceBits]);
  const terms = { claimBond: 100n, signerBond: 20n, challengeBond: 11n, traceWindow: 1_200, challengeWindow: 60, moveWindow: 900 };
  const { contract: token } = await deploy('OptimisticElpha', relayer, [cleaner.address,
    normalizeHelpers(helpers.map(({ address }) => address)), (1n << 60n) - 1n, await verifier.getAddress(), terms]);
  for (const helper of helpers.slice(0, 3)) {
    await confirmed(token.connect(helper).depositSignerStake({ value: terms.signerBond }));
  }
  await advance(16);
  const { height, parent, round, timestamp, target, seed, checkpoint, securityEpoch } = await miningState(token);
  const identity = domain(chainId, await token.getAddress());
  const work = { height, parent, round, timestamp, target, seed, checkpoint, securityEpoch,
    miner: miner.address, salt: ZeroHash, nonce: '0x00000000', powHash: ZeroHash };
  randomx = new RandomX(process.env.ELP_RANDOMX_BIN);
  for (let nonce = 0; nonce < 1024; nonce++) {
    work.nonce = toBeHex(nonce, 4);
    work.powHash = await randomx.hash(work.seed, powBlob(identity, work));
    if (score(work.powHash) < target) break;
  }
  assert.ok(score(work.powHash) < target, 'failed to find local test work');
  const input = await token.randomXInput(work);
  await writeFile(inputFile, getBytes(input));
  await confirmed(token.announce(work, { value: terms.claimBond }));
  console.log('Announced a real RandomX claim before replaying the guest.');

  const witness = await trace('witness', [inputFile, '0']);
  const claim = await token.claims(1);
  assert.equal(witness.state, claim.initialState);
  assert.equal(await verifier.step(0, witness.state, witness.witness), witness.nextState);
  await assert.rejects(verifier.step(0, witness.state, `${witness.witness}00`));
  const reset = await trace('witness', [inputFile, '1048575']);
  const boundary = await trace('state', [inputFile, '1048576']);
  assert.equal(await verifier.step(1048575, reset.state, reset.witness), boundary.state);

  const result = await trace('result', [inputFile, traceLength.toString()]);
  assert.equal(result.initialState, claim.initialState);
  assert.equal(result.result, work.powHash);
  const outputProof = coder.encode(['bytes32[]'], [result.outputSiblings]);
  assert.ok(await verifier.verifyResult(result.state, result.result, outputProof));
  assert.equal(await verifier.verifyResult(result.state, ZeroHash, outputProof), false);
  const digest = await token.claimDigest(1, result.state);
  const attestations = helpers.slice(0, 3).map(({ signingKey }) => signingKey.sign(digest).serialized);
  await confirmed(token.certifyClaim(1, result.state, outputProof, attestations));
  await assert.rejects(token.settleClaim.staticCall(1, work), /InvalidClaim/);
  await advance(terms.challengeWindow);
  await confirmed(token.settleClaim(1, work));
  assert.equal(await token.balanceOf(miner.address), parseEther('150'));
  console.log('Native RandomX and the Cartesi guest agreed. The Solidity proofs passed and the miner received 150 ELPHA after the challenge window.');
} finally {
  randomx?.close();
  await chain?.close();
  await rm(directory, { recursive: true, force: true });
}
