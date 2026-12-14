import { readFile } from 'node:fs/promises';
import { ContractFactory, getAddress, keccak256, parseEther } from 'ethers';
import { hex, loadArtifact, normalizeHelpers, rpcProvider, value, walletFromFile } from '../src/protocol.mjs';

async function deployOptimistic(signer, chainId, cleaner, helpers, target) {
  if (![97n, 31337n].includes(chainId)) throw Error('The optimistic deployment command supports local chains and BSC testnet');
  async function artifact(name) {
    return JSON.parse(await readFile(new URL(`../build/${name}.json`, import.meta.url), 'utf8'));
  }
  const [step, verifier, token, template] = await Promise.all([
    artifact('CartesiStep'), artifact('CartesiRandomXVerifier'), artifact('OptimisticElpha'),
    readFile(value('ELP_TRACE_TEMPLATE'), 'utf8').then(JSON.parse),
  ]);
  if (!hex(template.templateRoot, 32) || template.inputSiblings?.length !== 57 ||
      template.inputSiblings.some((sibling) => !hex(sibling, 32))) throw Error('Invalid Cartesi template proof');
  const traceBits = Number(value('ELP_TRACE_BITS'));
  if (!Number.isInteger(traceBits) || traceBits < 21 || traceBits > 62) throw Error('Invalid ELP_TRACE_BITS');
  const terms = { claimBond: parseEther(value('ELP_CLAIM_BOND_BNB')), signerBond: parseEther(value('ELP_SIGNER_BOND_BNB')),
    challengeBond: parseEther(value('ELP_CHALLENGE_BOND_BNB')), traceWindow: Number(value('ELP_TRACE_SECONDS')),
    challengeWindow: Number(value('ELP_CHALLENGE_SECONDS')),
    moveWindow: Number(value('ELP_DISPUTE_MOVE_SECONDS')) };
  for (const amount of [terms.claimBond, terms.signerBond, terms.challengeBond]) {
    if (amount <= 0n || amount >= (1n << 96n)) throw Error('Bond amounts must fit positive uint96 values');
  }
  for (const seconds of [terms.traceWindow, terms.challengeWindow, terms.moveWindow]) {
    if (!Number.isInteger(seconds) || seconds < 1 || seconds >= 2 ** 32) throw Error('Invalid dispute window');
  }

  async function publish(artifact, label, args = []) {
    const contract = await new ContractFactory(artifact.abi, artifact.bytecode, signer).deploy(...args);
    await contract.waitForDeployment();
    console.log(`${label}=${await contract.getAddress()}`);
    return contract;
  }
  const stepContract = await publish(step, 'ELP_CARTESI_STEP');
  const trace = await publish(verifier, 'ELP_TRACE_VERIFIER', [await stepContract.getAddress(),
    keccak256(step.runtimeBytecode), template.templateRoot, template.inputSiblings, traceBits]);
  return new ContractFactory(token.abi, token.bytecode, signer).deploy(cleaner, helpers, target, await trace.getAddress(), terms);
}

const provider = rpcProvider(value('ELP_RPC_URL'));
try {
  const { chainId } = await provider.getNetwork();
  if (chainId !== BigInt(value('ELP_CHAIN_ID'))) throw Error('Deployment RPC is on the wrong chain');
  if (![56n, 97n, 31337n].includes(chainId)) throw Error('Use BSC mainnet, BSC testnet, or the local development chain');
  const cleaner = getAddress(value('ELP_CLEANER_ADDRESS'));
  const helpers = normalizeHelpers(value('ELP_HELPER_ADDRESSES').split(','));
  const target = BigInt(value('ELP_INITIAL_TARGET'));
  const signer = (await walletFromFile('ELP_DEPLOYER_KEY_FILE')).connect(provider);
  const optimistic = process.argv.includes('--optimistic');
  let contract;
  if (optimistic) {
    contract = await deployOptimistic(signer, chainId, cleaner, helpers, target);
  } else {
    const { abi, bytecode } = await loadArtifact();
    contract = await new ContractFactory(abi, bytecode, signer).deploy(cleaner, helpers, target);
  }
  console.log(`Deployment transaction ${contract.deploymentTransaction().hash} on chain ${chainId}`);
  await contract.waitForDeployment();
  console.log(`ELP_CONTRACT=${await contract.getAddress()}`);
  console.log(`Cleaner receiving the development reward: ${await contract.cleaner()}`);
  console.log(`Bootstrap mining blocks available: ${await contract.bootstrapBlocksRemaining()}`);
  console.log(`The first regular committee must lock 10,000 ${await contract.symbol()} per helper.`);
  console.log(`Attestations required: ${await contract.quorum()} of ${await contract.helperCount()}`);
} catch (error) {
  console.error('Deployment stopped:', error.shortMessage ?? error.message);
  process.exitCode = 1;
} finally { provider.destroy(); }
