import { readFile } from 'node:fs/promises';
import { AbiCoder, Contract, ZeroHash, getAddress, parseEther } from 'ethers';
import { connect, encode, hex, miningState, parseWork, walletFromFile } from '../src/protocol.mjs';

const coder = AbiCoder.defaultAbiCoder();
const readJSON = async (filename) => JSON.parse(await readFile(filename, 'utf8'));
const actions = {
  stake: ['depositSignerStake', () => [], (amount) => parseEther(amount)],
  unstake: ['withdrawSignerStake', (amount) => [parseEther(amount)]],
  withdraw: ['withdrawCredit', (address) => [getAddress(address)]],
  challenge: ['openChallenge', (id) => [id], async (_, contract) => contract.challengeBond()],
  midpoint: ['postMidpoint', (id, challenger, state) => [id, getAddress(challenger), state]],
  left: ['selectInterval', (id) => [id, true]],
  right: ['selectInterval', (id) => [id, false]],
  timeout: ['resolveTimeout', (id, challenger) => [id, getAddress(challenger)]],
  expire: ['closeAnnouncement', (id) => [id]],
  refund: ['refundSupersededChallenge', (id) => [id]],
};

async function checkedPlan(contract, id, resultFile) {
  const claim = await contract.claims(id);
  if (claim.status !== 5n) throw Error('The announced claim is no longer accepting a trace');
  const execution = await readJSON(resultFile);
  if (execution.initialState !== claim.initialState || execution.result !== claim.result ||
      !hex(execution.state, 32) || execution.outputSiblings?.length !== 58 ||
      execution.outputSiblings.some((item) => !hex(item, 32))) throw Error('Trace result does not match the RandomX claim');
  const outputProof = coder.encode(['bytes32[]'], [execution.outputSiblings]);
  const verifier = new Contract(await contract.verifier(), [
    'function verifyResult(bytes32,bytes32,bytes) view returns (bool)',
  ], contract.runner);
  if (!await verifier.verifyResult(execution.state, claim.result, outputProof))
    throw Error('The terminal state proof does not authenticate the claimed output');
  const digest = await contract.claimDigest(id, execution.state);
  return { finalState: execution.state, outputProof, digest };
}

let connection;
try {
  const [command, ...args] = process.argv.slice(2);
  connection = await connect();
  const { provider, contract: token } = connection;
  const { abi } = await readJSON(new URL('../build/OptimisticElpha.json', import.meta.url));
  let contract = new Contract(await token.getAddress(), abi, provider);
  await contract.traceLength();

  if (command === 'work') {
    const { height, parent, round, timestamp, target, seed, checkpoint, securityEpoch } = await miningState(contract);
    console.log(encode(parseWork({ height, parent, round, timestamp, target, seed, checkpoint, securityEpoch,
      miner: args[0], salt: args[1], nonce: args[2], powHash: args[3] ?? ZeroHash })));
  } else if (command === 'input') {
    const work = parseWork({ ...await readJSON(args[0]), powHash: ZeroHash });
    process.stdout.write(Buffer.from((await contract.randomXInput(work)).slice(2), 'hex'));
  } else if (command === 'input-claim') {
    const address = await contract.getAddress();
    const receipt = await provider.getTransactionReceipt(args[1]);
    const announced = receipt?.logs.filter((log) => log.address === address)
      .map((log) => contract.interface.parseLog(log))
      .find((log) => log?.name === 'RandomXAnnounced' && log.args.claimId === BigInt(args[0]));
    if (!announced) throw Error('The receipt does not announce this claim on the configured contract');
    process.stdout.write(Buffer.from(announced.args.input.slice(2), 'hex'));
  } else if (command === 'status') {
    const id = args[0] ?? await contract.activeClaim();
    const claim = (await contract.claims(id)).toObject();
    const dispute = args[1] ? (await contract.challenges(id, getAddress(args[1]))).toObject() : undefined;
    console.log(encode({ id, claim, dispute }));
  } else if (command === 'sign') {
    const helper = await walletFromFile('ELP_HELPER_KEY_FILE');
    if (!await contract.isHelper(helper.address) || await contract.signerStake(helper.address) < await contract.signerBond())
      throw Error('An active helper must deposit its signer bond before certifying a trace');
    const plan = await checkedPlan(contract, args[0], args[1]);
    console.log(encode({ signer: helper.address, signature: helper.signingKey.sign(plan.digest).serialized }));
  } else {
    const wallet = await walletFromFile('ELP_DISPUTE_KEY_FILE');
    contract = contract.connect(wallet.connect(provider));
    let tx;
    if (command === 'announce') {
      tx = await contract.announce(parseWork(await readJSON(args[0])), { value: await contract.claimBond() });
    } else if (command === 'certify') {
      const plan = await checkedPlan(contract, args[0], args[1]);
      const attestations = await Promise.all(args.slice(2).map(readJSON));
      attestations.sort((a, b) => a.signer.toLowerCase().localeCompare(b.signer.toLowerCase()));
      tx = await contract.certifyClaim(args[0], plan.finalState, plan.outputProof, attestations.map(({ signature }) => signature));
    } else if (command === 'prove') {
      const { witness } = await readJSON(args[2]);
      tx = await contract.proveStep(args[0], getAddress(args[1]), witness);
    } else if (command === 'settle') {
      tx = await contract.settleClaim(args[0], parseWork(await readJSON(args[1])));
    } else if (Object.hasOwn(actions, command)) {
      const [method, parameters, amount] = actions[command];
      const overrides = amount ? { value: await amount(args[0], contract) } : {};
      tx = await contract.getFunction(method)(...parameters(...args), overrides);
    } else {
      throw Error('Use work, announce, input, input-claim, status, sign, certify, stake, unstake, challenge, midpoint, left, right, prove, timeout, expire, refund, settle or withdraw');
    }
    const receipt = await tx.wait();
    const event = command === 'announce' ? receipt.logs.map((log) => contract.interface.parseLog(log))
      .find((log) => log?.name === 'RandomXAnnounced') : undefined;
    console.log(encode({ transaction: tx.hash, blockNumber: receipt.blockNumber, claimId: event?.args.claimId }));
  }
} catch (error) {
  console.error('RandomX claim operation stopped', error.revert?.name ?? error.shortMessage ?? error.message);
  process.exitCode = 1;
} finally { connection?.provider.destroy(); }
