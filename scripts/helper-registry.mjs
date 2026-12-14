import { formatEther, getAddress } from 'ethers';
import { callAtBlock, connect, encode, miningState, walletFromFile } from '../src/protocol.mjs';

const actions = {
  register: 'registerHelper',
  'request-exit': 'requestHelperExit',
  'cancel-exit': 'cancelHelperExit',
  withdraw: 'withdrawHelperBond',
};

async function report(contract, address) {
  const state = await miningState(contract);
  const [record, balance, required, [symbol]] = await Promise.all([
    callAtBlock(contract, 'helperRegistration', [address], state.block),
    callAtBlock(contract, 'balanceOf', [address], state.block),
    callAtBlock(contract, 'HELPER_BOND', [], state.block),
    callAtBlock(contract, 'symbol', [], state.block),
  ]);
  return { address, symbol, spendableELP: formatEther(balance[0]), bondedELP: formatEther(record.bonded),
    requiredBondELP: formatEther(required[0]), active: record.active, eligible: record.eligible,
    registeredAt: record.registeredAt ? new Date(Number(record.registeredAt) * 1000).toISOString() : null,
    withdrawalAvailableAt: record.withdrawalAt ? new Date(Number(record.withdrawalAt) * 1000).toISOString() : null,
    canWithdraw: !record.active && record.withdrawalAt !== 0n && record.withdrawalAt <= state.now,
    bootstrapCommittee: state.bootstrap, bootstrapBlocksRemaining: state.bootstrapRemaining,
  };
}

let connection;
try {
  const [command, publicAddress, ...args] = process.argv.slice(2);
  if (args.length || (command !== 'status' && (!Object.hasOwn(actions, command) || publicAddress)))
    throw Error('Use status [BSC_ADDRESS], register, request-exit, cancel-exit, or withdraw');
  connection = await connect();
  const { contract, provider } = connection;
  const wallet = command === 'status' && publicAddress ? null : await walletFromFile('ELP_HELPER_KEY_FILE');
  const address = wallet?.address ?? getAddress(publicAddress);
  let transaction = null;
  if (command !== 'status') {
    const tx = await contract.connect(wallet.connect(provider)).getFunction(actions[command])();
    transaction = tx.hash;
    await tx.wait();
  }
  console.log(encode({ action: command, ...(transaction ? { transaction } : {}), ...await report(contract, address) }));
} catch (error) {
  console.error('Helper registry operation stopped:', error.revert?.name ?? error.shortMessage ?? error.message);
  process.exitCode = 1;
} finally { connection?.provider.destroy(); }
