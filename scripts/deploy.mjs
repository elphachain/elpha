import { ContractFactory, getAddress } from 'ethers';
import { loadArtifact, normalizeHelpers, rpcProvider, value, walletFromFile } from '../src/protocol.mjs';

const provider = rpcProvider(value('ELP_RPC_URL'));
try {
  const { chainId } = await provider.getNetwork();
  if (chainId !== BigInt(value('ELP_CHAIN_ID'))) throw Error('Deployment RPC is on the wrong chain');
  if (![56n, 97n, 31337n].includes(chainId)) throw Error('Use BSC mainnet, BSC testnet, or the local development chain');
  const cleaner = getAddress(value('ELP_CLEANER_ADDRESS'));
  const helpers = normalizeHelpers(value('ELP_HELPER_ADDRESSES').split(','));
  const target = BigInt(value('ELP_INITIAL_TARGET'));
  const signer = (await walletFromFile('ELP_DEPLOYER_KEY_FILE')).connect(provider);
  const { abi, bytecode } = await loadArtifact();
  const contract = await new ContractFactory(abi, bytecode, signer).deploy(cleaner, helpers, target);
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
