import { readFile } from 'node:fs/promises';
import { powBlob } from './work-format.mjs';
import { AbiCoder, Contract, FetchRequest, JsonRpcProvider, TypedDataEncoder, Wallet, ZeroAddress,
  getAddress, keccak256 } from 'ethers';

export const TYPE = { MinedBlock: [
  { name: 'height', type: 'uint64' }, { name: 'parent', type: 'bytes32' },
  { name: 'round', type: 'uint64' }, { name: 'timestamp', type: 'uint64' }, { name: 'target', type: 'uint64' },
  { name: 'seed', type: 'bytes32' }, { name: 'checkpoint', type: 'bytes32' },
  { name: 'securityEpoch', type: 'uint64' }, { name: 'miner', type: 'address' },
  { name: 'salt', type: 'bytes32' }, { name: 'nonce', type: 'bytes4' },
  { name: 'powHash', type: 'bytes32' },
] };
export const CONTROL_TYPE = { MiningControl: [
  { name: 'nonce', type: 'uint64' }, { name: 'pause', type: 'bool' },
  { name: 'checkpoint', type: 'bytes32' }, { name: 'validUntil', type: 'uint64' },
] };
const coder = AbiCoder.defaultAbiCoder();
const artifact = new URL('../build/Elpha.json', import.meta.url);
const UINT64_MAX = (1n << 64n) - 1n;
export const ZERO_NONCE = '0x00000000';

export function value(name, config = process.env) {
  const result = config[name]?.trim();
  if (!result) throw Error(`${name} is required`);
  return result;
}

export function hex(value, bytes) {
  return typeof value === 'string' && value.length === 2 + 2 * bytes && /^0x[0-9a-f]+$/i.test(value);
}

export function uint64(value) {
  if (typeof value !== 'bigint' && (typeof value !== 'string' || !/^\d{1,20}$/.test(value)))
    throw Error('Expected uint64');
  const number = BigInt(value);
  if (number < 0n || number > UINT64_MAX) throw Error('Expected uint64');
  return number;
}

export function normalizeHelpers(addresses) {
  if (!Array.isArray(addresses) || addresses.length < 4 || addresses.length > 16)
    throw Error('Configure four to sixteen helper addresses');
  const helpers = addresses.map((address) => getAddress(address.trim()).toLowerCase()).sort();
  if (helpers[0] === ZeroAddress || new Set(helpers).size !== helpers.length)
    throw Error('Helper addresses must be distinct and nonzero');
  return helpers;
}

export function committeeHash(helpers) {
  return keccak256(coder.encode(['address[]'], [normalizeHelpers(helpers)]));
}

export function domain(chainId, verifyingContract) {
  return { name: 'Elpha Mining', version: '5', chainId, verifyingContract };
}

export async function loadArtifact() {
  return JSON.parse(await readFile(artifact, 'utf8'));
}

export function rpcProvider(url) {
  const request = new FetchRequest(url);
  request.timeout = 5_000;
  return new JsonRpcProvider(request, undefined, { cacheTimeout: -1, pollingInterval: 1000 });
}

export async function connect(config = process.env) {
  const provider = rpcProvider(value('ELP_RPC_URL', config));
  try {
    const { chainId } = await provider.getNetwork();
    if (chainId !== BigInt(value('ELP_CHAIN_ID', config))) throw Error('Wrong settlement chain');
    const address = getAddress(value('ELP_CONTRACT', config));
    const contract = new Contract(address, (await loadArtifact()).abi, provider);
    const symbol = await contract.symbol();
    if (await contract.CAP() !== 700_000_000n * 10n ** 18n || !['ELPHA', 'ELP'].includes(symbol) ||
        await contract.TARGET_SECONDS() !== 120n || await contract.CHECKPOINT_BLOCKS() !== 32n || await contract.ROTATION_DELAY() !== 86400n ||
        await contract.HELPER_BOND() !== 10_000n * 10n ** 18n || (await contract.eip712Domain()).version !== '5')
      throw Error('Wrong Elpha contract');
    return { provider, contract, domain: domain(chainId, address) };
  } catch (error) {
    provider.destroy();
    throw error;
  }
}

export async function walletFromFile(name, config = process.env) {
  const secret = (await readFile(value(name, config), 'utf8')).trim();
  if (!hex(secret, 32)) throw Error(`${name} must contain a 0x-prefixed private key`);
  try { return new Wallet(secret); }
  catch { throw Error(`${name} does not contain a valid signing key`); }
}

export function settlementProvider(contract) {
  return contract.runner.provider ?? contract.runner;
}

export async function callAtBlock(contract, method, args, block) {
  const provider = settlementProvider(contract);
  const to = await contract.getAddress();
  const data = contract.interface.encodeFunctionData(method, args);
  const output = await provider.send('eth_call', [{ to, data }, { blockHash: block.hash, requireCanonical: true }]);
  return contract.interface.decodeFunctionResult(method, output);
}

export async function miningState(contract, header) {
  const block = header ?? await settlementProvider(contract).getBlock('latest');
  if (!block?.hash) throw Error('Settlement head unavailable');
  const [height, parent, round, target, seed, earliest, expires, remaining,
    checkpointHeight, checkpoint, securityEpoch, paused, committee, quorum, bootstrap, bootstrapRemaining] = await callAtBlock(contract, 'miningState', [], block);
  return { height, parent, round, timestamp: expires - 120n, target, seed, earliest, expires, remaining, checkpointHeight,
    checkpoint, securityEpoch, paused, committee, quorum, bootstrap, bootstrapRemaining, now: BigInt(block.timestamp), block };
}

export function parseWork(input) {
  if (!input || typeof input !== 'object') throw Error('Invalid mining proof');
  const work = {};
  for (const { name, type } of TYPE.MinedBlock) {
    if (type === 'uint64') work[name] = uint64(input[name]);
    else if (type === 'address') work[name] = getAddress(input[name]);
    else {
      if (!hex(input[name], Number(type.slice(5)))) throw Error(`Invalid ${name}`);
      work[name] = input[name].toLowerCase();
    }
  }
  if (work.miner === ZeroAddress) throw Error('Invalid mining wallet');
  return work;
}

export { powBlob };

export function score(hash) {
  if (!hex(hash, 32)) throw Error('Invalid RandomX digest');
  return Buffer.from(hash.slice(2), 'hex').readBigUInt64LE(24);
}

export function blockDigest(identity, work) {
  return TypedDataEncoder.hash(identity, TYPE, work);
}

export function checkState(state, work) {
  if (state.paused) throw Error('Mining is paused by the helper quorum');
  if (state.bootstrap && state.bootstrapRemaining === 0n) throw Error('Waiting for a bonded helper committee');
  for (const key of ['height', 'parent', 'round', 'timestamp', 'target', 'seed', 'checkpoint', 'securityEpoch']) {
    if (state[key] !== work[key]) throw Error('Stale mining work');
  }
  if (!state.remaining) throw Error('Mining supply exhausted');
  if (state.now < state.earliest || state.now + 4n >= state.expires)
    throw Error('Mining round is not accepting attestations');
}

export async function verifyProof(identity, work, randomx) {
  if (score(work.powHash) >= work.target) throw Error('RandomX digest misses the target');
  const proof = await randomx.hash(work.seed, powBlob(identity, work));
  if (proof !== work.powHash) throw Error('RandomX digest does not match the proof');
}

export function encode(value) {
  return JSON.stringify(value, (_, field) => typeof field === 'bigint' ? field.toString() : field);
}
