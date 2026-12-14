import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ContractFactory, Wallet, parseEther } from 'ethers';
import { chainId, startLocalChain } from './local-chain.mjs';
import { RandomX } from '../src/randomx.mjs';
import { miningAlias } from '../src/mining-login.mjs';
import { stratumTLS } from '../src/stratum-tls.mjs';
import { AttestationJournal, startHelper } from '../src/helper.mjs';
import { startGateway } from '../src/gateway.mjs';
import { domain, loadArtifact, normalizeHelpers } from '../src/protocol.mjs';

const directory = await mkdtemp(join(tmpdir(), 'elpha-demo-'));
const runningHelpers = [];
const journals = [];
const verifiers = [];
const token = 'local-demo-shared-helper-token-never-used-on-a-network';
let chain, gateway, minerProcess, proxyProcess;
let output = '';
const encrypted = process.argv.includes('--tls');
const daemon = process.argv.includes('--daemon');
const proxy = process.argv.includes('--proxy');
const daemonMiner = daemon && !proxy;

async function reservePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}
try {
  chain = await startLocalChain();
  const { provider } = chain;
  const [deployer, relayer, cleaner, ...accounts] = chain.accounts;
  const members = accounts.slice(0, 4);
  const miner = Wallet.createRandom().connect(provider);
  const { abi, bytecode } = await loadArtifact();
  const contract = await new ContractFactory(abi, bytecode, deployer)
    .deploy(cleaner.address, normalizeHelpers(members.map(({ address }) => address)), 1n << 56n);
  await contract.waitForDeployment();
  const identity = domain(chainId, await contract.getAddress());
  await provider.send('evm_increaseTime', [17]);
  await provider.send('anvil_mine', ['0x42', '0x1']);
  assert.equal(await provider.getBalance(miner.address), 0n);
  for (const [index, wallet] of members.slice(0, 3).entries()) {
    const journal = new AttestationJournal(join(directory, `helper-${index}.journal`));
    journals.push(journal);
    const randomx = new RandomX(process.env.ELP_RANDOMX_BIN);
    verifiers.push(randomx);
    runningHelpers.push(await startHelper({ contract, identity, wallet, randomx, journal, token, port: 0 }));
  }
  const randomx = new RandomX(process.env.ELP_RANDOMX_BIN);
  verifiers.push(randomx);
  let tls;
  if (encrypted) {
    const cert = join(directory, 'gateway.pem');
    const key = join(directory, 'gateway.key');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1',
      '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    tls = await stratumTLS({ ELP_STRATUM_TLS_CERT_FILE: cert, ELP_STRATUM_TLS_KEY_FILE: key });
  }
  gateway = await startGateway({ tls, contract: contract.connect(relayer), identity, randomx, token,
    helperUrls: runningHelpers.map((helper) => `http://127.0.0.1:${helper.address().port}`), port: 0,
    poolRPC: { port: 0 } });
  let miningPort = daemon ? gateway.poolAddress.port : gateway.address.port;
  if (proxy) {
    miningPort = await reservePort();
    proxyProcess = spawn(process.env.XMRIG_PROXY_BIN || 'xmrig-proxy', [
      '--bind', `127.0.0.1:${miningPort}`, '--url', `127.0.0.1:${daemon ? gateway.poolAddress.port : gateway.address.port}`,
      '--user', daemon ? miningAlias(miner.address) : miner.address, '--pass', 'x', '--algo', 'rx/0',
      '--mode', process.env.XMRIG_PROXY_MODE ?? (daemon ? 'extra_nonce' : 'nicehash'),
      ...(daemon ? ['--daemon', '--daemon-poll-interval=1000'] : []),
      '--donate-level=0', '--no-color',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [proxyProcess.stdout, proxyProcess.stderr]) {
      stream.on('data', (data) => { output = (output + data).slice(-4500); });
    }
    await Promise.race([delay(1000), new Promise((_, reject) => {
      proxyProcess.once('error', reject);
      proxyProcess.once('exit', (code) => reject(Error(`XMRig Proxy stopped (${code})`)));
    })]);
  }
  const minerBin = process.env.XMRIG_BIN || 'xmrig';
  minerProcess = spawn(minerBin, [
    '--url', `127.0.0.1:${miningPort}`, '--user', daemonMiner ? miningAlias(miner.address) : miner.address, '--pass', 'x',
    '--algo', 'rx/0', '--randomx-mode=light', '--threads=1', '--no-huge-pages', '--no-color',
    '--donate-level=0', '--donate-over-proxy=0',
    ...(encrypted ? ['--tls', `--tls-fingerprint=${gateway.fingerprint}`] : []),
    ...(daemonMiner ? ['--daemon', '--daemon-poll-interval=1000'] : []),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const stopped = new Promise((_, reject) => {
    minerProcess.on('error', reject);
    minerProcess.on('exit', (code) => reject(Error(`XMRig stopped before settlement (${code})`)));
  });
  for (const stream of [minerProcess.stdout, minerProcess.stderr]) {
    stream.on('data', (data) => { output = (output + data).slice(-4500); });
  }
  await Promise.race([stopped, (async () => {
    for (let attempt = 0; attempt < 55; attempt++) {
      if (await contract.height() > 0n) return;
      await delay(1000);
    }
    throw Error('No XMRig block settled within 55 seconds');
  })()]);
  minerProcess.kill();
  assert.equal(await contract.totalSupply(), parseEther('300'));
  assert.equal(await contract.balanceOf(miner.address), parseEther('150'));
  assert.equal(await provider.getBalance(miner.address), 0n);
  assert.equal(await contract.balanceOf(cleaner.address), parseEther('40'));
  const balances = await Promise.all(members.map(({ address }) => contract.balanceOf(address)));
  assert.equal(balances[3], 0n);
  assert.equal(balances.slice(0, 3).reduce((a, b) => a + b, 0n), parseEther('110'));

  const receiving = Wallet.createRandom();
  const transfer = contract.connect(miner);
  await assert.rejects(() => transfer.transfer(receiving.address, parseEther('1')), /insufficient funds/i);
  await (await deployer.sendTransaction({ to: miner.address, value: parseEther('0.01') })).wait();
  const receipt = await (await transfer.transfer(receiving.address, parseEther('1'))).wait();
  assert.equal(await contract.balanceOf(receiving.address), parseEther('1'));
  assert.equal(await provider.getBalance(receiving.address), 0n);
  assert.ok(receipt.fee > 0n);
  const route = proxy && daemon ? 'XMRig Proxy with daemon extranonce work' : proxy ? 'XMRig Proxy'
    : daemon ? 'daemon JSON-RPC' : encrypted ? 'certificate-pinned TLS' : 'local Stratum';
  const response = await fetch(`http://127.0.0.1:${gateway.poolAddress.port}/json_rpc`, {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'get_block_header_by_height', params: { height: 1 } }),
  });
  const { result } = await response.json();
  assert.equal(result.block_header.hash, (await contract.head()).slice(2));
  assert.equal(result.block_header.elp_reward_wei, parseEther('150').toString());
  const symbol = await contract.symbol();
  console.log(`XMRig mined a RandomX block over ${route}. The miner received 150 ${symbol} with zero native gas balance.`);
  console.log(`Three online helpers split 110 ${symbol}, the offline helper got 0 ${symbol}, and the cleaner got 40 ${symbol}.`);
  console.log(`An ${symbol} transfer required native gas from the sending wallet.`);
} catch (error) {
  if (output) console.error(output);
  console.error(error);
  process.exitCode = 1;
} finally {
  minerProcess?.kill();
  proxyProcess?.kill();
  await gateway?.close();
  for (const helper of runningHelpers) await new Promise((done) => helper.close(done));
  for (const verifier of verifiers) verifier.close();
  for (const journal of journals) journal.close();
  await chain?.close();
  await rm(directory, { recursive: true, force: true });
}
