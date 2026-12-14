import { AbiCoder, ZeroHash, getBytes, id, keccak256 } from 'ethers';

const abi = AbiCoder.defaultAbiCoder();
const workDomain = id('ELPHA_RANDOMX_WORK_V5');
const rctNullHash = keccak256('0x00');
const headerVersion = Buffer.from([16, 16]);
const coinbaseStart = Buffer.from([2, 0, 1, 0xff]);
const coinbaseOutput = Buffer.from([1, 0, 2]);
const txExtraKey = Buffer.from([67, 1]);
const txExtraNonce = Buffer.from([2, 32]);
const emptyTail = Buffer.from([0, 0]);
export const NONCE_OFFSET = 39;
export const RESERVE_SIZE = 32;

function varint(value) {
  const bytes = [];
  while (value > 127n) {
    bytes.push(Number(value & 127n) | 128);
    value >>= 7n;
  }
  bytes.push(Number(value));
  return Buffer.from(bytes);
}

export function templateTip(identity, work) {
  return keccak256(abi.encode(
    ['bytes32', 'uint256', 'address', 'uint64', 'bytes32', 'uint64', 'uint64', 'uint64', 'bytes32', 'bytes32', 'uint64'],
    [workDomain, identity.chainId, identity.verifyingContract, work.height, work.parent, work.round, work.timestamp,
      work.target, work.seed, work.checkpoint, work.securityEpoch],
  ));
}

function layout(identity, work) {
  const tip = templateTip(identity, work);
  const commitment = keccak256(abi.encode(['bytes32', 'address'], [tip, work.miner]));
  const key = Buffer.from(getBytes(commitment));
  const timestamp = varint(work.timestamp);
  if (timestamp.length !== 5) throw Error('Elpha work timestamp is outside the supported header range');
  const header = Buffer.concat([headerVersion, timestamp, Buffer.from(getBytes(tip)), Buffer.from(getBytes(work.nonce))]);
  const coinbase = Buffer.concat([coinbaseStart, varint(work.height), coinbaseOutput,
    key, txExtraKey, key, txExtraNonce, Buffer.from(getBytes(work.salt))]);
  return { header, coinbase, commitment, tip };
}

export function powBlob(identity, work) {
  const { header, coinbase } = layout(identity, work);
  const coinbaseHash = keccak256(keccak256(coinbase) + rctNullHash.slice(2) + ZeroHash.slice(2));
  return Buffer.concat([header, Buffer.from(getBytes(coinbaseHash)), Buffer.from([1])]);
}

export function poolTemplate(identity, work) {
  const { header, coinbase, commitment, tip } = layout(identity, work);
  const blob = Buffer.concat([header, coinbase, emptyTail]);
  return { blob, commitment, tip, reservedOffset: blob.length - RESERVE_SIZE - emptyTail.length };
}

export function readPoolSubmission(blob) {
  if (!Buffer.isBuffer(blob) || blob.length < 151 || blob.length > 160 ||
      !blob.subarray(0, headerVersion.length).equals(headerVersion) ||
      !blob.subarray(-emptyTail.length).equals(emptyTail)) throw Error('Invalid serialized Elpha template');
  const reservedOffset = blob.length - RESERVE_SIZE - emptyTail.length;
  if (!blob.subarray(reservedOffset - 2, reservedOffset).equals(txExtraNonce))
    throw Error('Invalid Elpha extranonce field');
  const commitment = '0x' + blob.subarray(reservedOffset - 34, reservedOffset - 2).toString('hex');
  const salt = '0x' + blob.subarray(reservedOffset, reservedOffset + RESERVE_SIZE).toString('hex');
  const nonce = '0x' + blob.subarray(NONCE_OFFSET, NONCE_OFFSET + 4).toString('hex');
  return { commitment, salt, nonce };
}
