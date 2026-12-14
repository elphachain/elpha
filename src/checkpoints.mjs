import { AbiCoder, id, keccak256 } from 'ethers';
import { callAtBlock, hex, miningState, rpcProvider, settlementProvider, uint64 } from './protocol.mjs';

const checkpointType = id('ElphaCheckpoint(uint256 chainId,address settlement,uint64 height,bytes32 head,bytes32 previous,uint256 settlementBlock,bytes32 settlementParent,uint64 timestamp,uint64 nextTarget,bytes32 nextSeed,uint256 issued,bytes32 committee,uint64 epoch)');
const coder = AbiCoder.defaultAbiCoder();
const maxFinalityLag = 120n;

export function checkpointDigest(identity, record) {
  return keccak256(coder.encode(
    ['bytes32', 'uint256', 'address', 'uint64', 'bytes32', 'bytes32', 'uint256', 'bytes32', 'uint64', 'uint64', 'bytes32', 'uint256', 'bytes32', 'uint64'],
    [checkpointType, identity.chainId, identity.verifyingContract, record.height, record.head,
      record.previous, record.settlementBlock, record.settlementParent, record.timestamp,
      record.nextTarget, record.nextSeed, record.issued, record.committee, record.epoch],
  ));
}

export function configuredPin(config = process.env) {
  const height = config.ELP_PINNED_CHECKPOINT_HEIGHT?.trim();
  const digest = config.ELP_PINNED_CHECKPOINT_HASH?.trim();
  if (!height && !digest) return null;
  if (!hex(digest, 32) || /^0x0{64}$/i.test(digest)) throw Error('Configure a valid Elpha checkpoint hash');
  return { height: uint64(height), digest: digest.toLowerCase() };
}

export async function connectWitness(config, chainId) {
  const url = config.ELP_CHECKPOINT_WITNESS_RPC?.trim();
  if (!url) return null;
  if (url === config.ELP_RPC_URL?.trim()) throw Error('The witness must use an independent BSC RPC');
  const witness = rpcProvider(url);
  try {
    if ((await witness.getNetwork()).chainId !== chainId) throw Error('The checkpoint witness is on the wrong chain');
    return witness;
  } catch (error) {
    witness.destroy();
    throw error;
  }
}

async function commonFinalized(primary, witness) {
  if (!witness) return primary.getBlock('finalized');
  const [first, second] = await Promise.all([primary.getBlock('finalized'), witness.getBlock('finalized')]);
  if (!first?.hash || !second?.hash) throw Error('Both RPCs must report a finalized BSC block');
  const number = Math.min(first.number, second.number);
  const [primaryHeader, witnessHeader] = await Promise.all([
    first.number === number ? first : primary.getBlock(number),
    second.number === number ? second : witness.getBlock(number),
  ]);
  if (!primaryHeader?.hash || primaryHeader.hash !== witnessHeader?.hash)
    throw Error('BSC RPCs disagree on the finalized block hash');
  return primaryHeader;
}

export class CheckpointGuard {
  constructor({ contract, identity, journal, pin = null, witness = null }) {
    this.contract = contract;
    this.identity = identity;
    this.journal = journal;
    this.scope = `${identity.chainId}:${identity.verifyingContract.toLowerCase()}`;
    this.configured = pin;
    this.witness = witness;
    this.saved = journal?.checkpoint(this.scope) ?? null;
  }

  async record(height, block) {
    const record = await callAtBlock(this.contract, 'checkpoints', [height], block);
    if (record.height !== height || record.settlementBlock > BigInt(block.number) ||
        checkpointDigest(this.identity, record) !== record.digest)
      throw Error('Invalid Elpha checkpoint commitment');
    return record;
  }

  async verify(latest) {
    if ([56n, 97n].includes(BigInt(this.identity.chainId))) {
      const now = BigInt(Math.floor(Date.now() / 1000));
      if (latest.now + maxFinalityLag < now || latest.now > now + 30n)
        throw Error('BSC head timestamp is stale or ahead of the local clock');
    }
    const provider = settlementProvider(this.contract);
    const block = await commonFinalized(provider, this.witness);
    if (!block?.hash || block.number > latest.block.number || block.timestamp > latest.block.timestamp ||
        latest.now - BigInt(block.timestamp) > maxFinalityLag) throw Error('BSC finality is unavailable or behind');
    const [finalized, witnessed] = await Promise.all([
      miningState(this.contract, block),
      this.witness ? miningState(this.contract.connect(this.witness), block) : null,
    ]);
    if (witnessed && ['checkpoint', 'checkpointHeight', 'height', 'parent', 'securityEpoch', 'paused', 'committee', 'quorum', 'bootstrap', 'bootstrapRemaining']
        .some((key) => witnessed[key] !== finalized[key]))
      throw Error('BSC RPCs disagree on the finalized Elpha state');
    if (latest.committee !== finalized.committee || latest.securityEpoch !== finalized.securityEpoch)
      throw Error('The mining security change is awaiting BSC finality');
    if (latest.height < finalized.height || latest.checkpointHeight < finalized.checkpointHeight)
      throw Error('The BSC head is behind the finalized Elpha checkpoint');
    const checkpoint = await this.record(finalized.checkpointHeight, block);
    if (checkpoint.digest !== finalized.checkpoint) throw Error('Finalized Elpha checkpoint hash mismatch');

    const pins = [this.configured, this.journal?.checkpoint(this.scope) ?? this.saved].filter(Boolean);
    for (const pin of pins) {
      if (finalized.checkpointHeight < pin.height) throw Error('RPC is behind the pinned Elpha checkpoint');
      const prior = pin.height === checkpoint.height ? checkpoint : await this.record(pin.height, block);
      if (prior.digest !== pin.digest) throw Error('Finalized Elpha checkpoint disagrees with the saved checkpoint');
    }
    const [anchored, current] = latest.checkpointHeight === checkpoint.height
      ? [checkpoint, checkpoint]
      : await Promise.all([this.record(checkpoint.height, latest.block), this.record(latest.checkpointHeight, latest.block)]);
    if (anchored.digest !== checkpoint.digest || current.digest !== latest.checkpoint ||
        current.nextTarget !== latest.target || current.nextSeed !== latest.seed || current.height >= latest.height)
      throw Error('The BSC head disagrees with finalized Elpha history');
    const header = checkpoint.settlementBlock === BigInt(block.number) ? block
      : await provider.getBlock(Number(checkpoint.settlementBlock));
    if (!header || header.parentHash !== checkpoint.settlementParent || BigInt(header.timestamp) !== checkpoint.timestamp)
      throw Error('Elpha checkpoint does not match its BSC anchor block');

    this.journal?.recordCheckpoint(this.scope, checkpoint.height, checkpoint.digest);
    this.saved = { height: checkpoint.height, digest: checkpoint.digest };
    return checkpoint;
  }
}
