import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recoverAddress } from 'ethers';
import { RandomX } from './randomx.mjs';
import { miningAddress } from './mining-login.mjs';
import { startPoolRPC } from './pool-rpc.mjs';
import { stratumServer, stratumTLS } from './stratum-tls.mjs';
import { CheckpointGuard, configuredPin, connectWitness } from './checkpoints.mjs';
import { ZERO_NONCE, blockDigest, callAtBlock, checkState, connect, encode, hex, miningState, parseWork,
  powBlob, score, value, verifyProof, walletFromFile } from './protocol.mjs';

const MAX_CLIENTS = 64;
const MAX_LINE = 8192;
const key = (state) => `${state.height}:${state.parent}:${state.round}:${state.checkpoint}:${state.securityEpoch}`;

function helperURL(input) {
  const url = new URL(input);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' &&
    !(local && url.protocol === 'http:'))) throw Error('Use HTTPS helper URLs or localhost');
  return new URL('/attest', url);
}

async function getSignatures(urls, token, identity, contract, work, block) {
  const digest = blockDigest(identity, work);
  const responses = await Promise.allSettled(urls.map(async (url) => {
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: encode(work),
    });
    if (!response.ok) throw Error('Helper is unavailable');
    const { signature } = await response.json();
    const helper = recoverAddress(digest, signature).toLowerCase();
    const [active] = await callAtBlock(contract, 'isHelper', [helper], block);
    if (!active) throw Error('Signer is outside the committee');
    return [helper, signature];
  }));
  const unique = new Map();
  for (const result of responses) if (result.status === 'fulfilled') unique.set(...result.value);
  return [...unique.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, signature]) => signature);
}

export async function startGateway({ contract, identity, randomx, helperUrls, token,
  host = '127.0.0.1', port = 3333, log = console, pin, witness, tls, poolRPC }) {
  const urls = Array.from(new Set(helperUrls.map((item) => helperURL(item).href)));
  if (urls.length < 3 || urls.length > 32 || token.length < 32)
    throw Error('Configure independent helper endpoints and a strong access token');
  const peers = new Set();
  const guard = new CheckpointGuard({ contract, identity, pin, witness });
  let state = await miningState(contract);
  let verifiedKey = null;
  let verifiedAt = 0;
  let pending = null;
  let polling = false;
  let checking = false;
  let closed = false;

  function canMine() {
    return !state.paused && Boolean(state.remaining) && (!state.bootstrap || state.bootstrapRemaining > 0n);
  }

  function ready() {
    return !closed && canMine() && verifiedKey === key(state);
  }

  function requireJob() {
    if (state.paused) throw Error('Mining is paused');
    if (!state.remaining) throw Error('Mining supply exhausted');
    if (state.bootstrap && state.bootstrapRemaining === 0n) throw Error('Waiting for a bonded helper committee');
    if (!ready()) throw Error('Waiting for verified mining work');
  }

  function createWork(miner, salt = '0x' + randomBytes(32).toString('hex')) {
    requireJob();
    if (miner.toLowerCase() === identity.verifyingContract.toLowerCase())
      throw Error('Enter your BSC payout address instead of the Elpha contract address');
    const { height, parent, round, timestamp, target, seed, checkpoint, securityEpoch } = state;
    return { height, parent, round, timestamp, target, seed, checkpoint, securityEpoch, miner, nonce: ZERO_NONCE, salt };
  }

  function requireCurrent(work) {
    requireJob();
    for (const name of ['height', 'parent', 'round', 'timestamp', 'target', 'seed', 'checkpoint', 'securityEpoch']) {
      if (work[name] !== state[name]) throw Error('Stale mining job');
    }
  }

  async function submit(work, claimedHash) {
    requireCurrent(work);
    if (pending && ['height', 'miner', 'nonce', 'salt'].every((name) => pending.work[name] === work[name]) &&
        (claimedHash === undefined || claimedHash === pending.work.powHash)) return pending.receipt;
    if (pending || checking) throw Error('Current candidate is awaiting settlement');
    checking = true;
    try {
      if (claimedHash === undefined) {
        const powHash = await randomx.hash(work.seed, powBlob(identity, work));
        if (score(powHash) >= work.target) throw Error('RandomX digest misses the network target');
        work = parseWork({ ...work, powHash });
      } else {
        work = parseWork({ ...work, powHash: claimedHash });
        await verifyProof(identity, work, randomx);
      }
      requireCurrent(work);
      const receipt = { height: work.height, round: work.round, securityEpoch: work.securityEpoch,
        blockId: blockDigest(identity, work) };
      pending = { key: key(state), work, receipt, submitted: false };
      tick();
      return receipt;
    } finally { checking = false; }
  }

  function makeJob(client) {
    const work = createWork(client.miner);
    const jobId = randomBytes(16).toString('hex');
    client.job = { key: key(state), jobId, work };
    const payload = { blob: powBlob(identity, work).toString('hex'), job_id: jobId, id: client.id, algo: 'rx/0',
      height: Number(work.height), seed_hash: work.seed.slice(2) };
    const threshold = Buffer.alloc(8);
    threshold.writeBigUInt64LE(work.target);
    payload.target = threshold.toString('hex');
    return payload;
  }

  function send(client, payload) {
    if (client.socket.destroyed) return;
    if (client.socket.writableLength > MAX_LINE * 4) client.socket.destroy();
    else client.socket.write(encode(payload) + '\n');
  }

  async function tick() {
    if (polling || closed) return;
    polling = true;
    try {
      state = await miningState(contract);
      if (canMine() && (verifiedKey !== key(state) || Date.now() - verifiedAt >= 8000)) {
        verifiedKey = null;
        if (BigInt(urls.length) < state.quorum) throw Error('Gateway has fewer configured endpoints than the active quorum');
        await guard.verify(state);
        verifiedKey = key(state);
        verifiedAt = Date.now();
      }
      for (const client of peers) {
        if (client.miner && !canMine()) client.socket.end();
        else if (client.miner && client.job.key !== key(state))
          send(client, { jsonrpc: '2.0', method: 'job', params: makeJob(client) });
      }
      if (!canMine() || !pending || pending.key !== key(state)) { pending = null; return; }
      if (pending.submitted || state.now < state.earliest || state.now + 12n >= state.expires) return;
      const work = pending.work;
      const signatures = await getSignatures(urls, token, identity, contract, work, state.block);
      if (closed || BigInt(signatures.length) < state.quorum) return;
      const current = await miningState(contract);
      checkState(current, work);
      if (current.block.hash !== state.block.hash) await guard.verify(current);
      if (closed || current.now + 8n >= current.expires) return;
      // Preserve the chosen candidate until the round changes even if broadcast is ambiguous.
      pending.submitted = true;
      const tx = await contract.finalize(work, signatures);
      log.info(`Submitted Elpha block ${work.height} with ${signatures.length} helper attestations. ${tx.hash}`);
    } catch (error) {
      verifiedKey = null;
      for (const client of peers) client.socket.destroy();
      if (!closed) log.warn('Mining gateway:', error.shortMessage ?? error.message);
    } finally { polling = false; }
  }

  async function handle(client, message) {
    const { id, method, params } = JSON.parse(message);
    if (!(Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 64)) ||
        typeof method !== 'string') throw Error('Invalid Stratum request');
    const reply = (result) => send(client, { jsonrpc: '2.0', id, result, error: null });
    try {
      if (method === 'login' && !client.miner) {
        if (Array.isArray(params?.algo) && params.algo.length && !params.algo.some((algo) =>
          ['rx/0', 'rx', 'randomx', 'randomx/0'].includes(typeof algo === 'string' ? algo.toLowerCase() : '')))
          throw Error('Elpha requires the RandomX rx/0 algorithm');
        client.miner = miningAddress(params?.login);
        try { reply({ id: client.id, job: makeJob(client), status: 'OK', extensions: ['algo', 'keepalive'] }); }
        catch (error) { client.miner = null; throw error; }
        return;
      }
      if ((method === 'keepalived' || method === 'keepalive') && client.miner) {
        reply({ status: 'KEEPALIVED' }); return;
      }
      if (method === 'getjob' && client.miner) { reply(makeJob(client)); return; }
      if (method !== 'submit' || !client.miner || !client.job || (params?.id !== undefined && params.id !== client.id) ||
          params?.job_id !== client.job?.jobId || client.job.key !== key(state)) throw Error('Stale mining job');
      if (Date.now() - client.lastSubmit < 350) throw Error('Please wait before submitting another proof');
      client.lastSubmit = Date.now();
      const nonce = '0x' + params.nonce;
      const powHash = '0x' + params.result;
      if (!hex(nonce, 4) || !hex(powHash, 32)) throw Error('Invalid RandomX submission');
      await submit({ ...client.job.work, nonce: nonce.toLowerCase() }, powHash.toLowerCase());
      reply({ status: 'OK' });
    } catch (error) {
      send(client, { jsonrpc: '2.0', id, error: { code: -1, message: error.message } });
    }
  }

  const { server, fingerprint } = stratumServer(host, tls, (socket) => {
    if (peers.size >= MAX_CLIENTS) { socket.destroy(); return; }
    const client = { socket, id: randomBytes(16).toString('hex'), miner: null,
      job: null, buffer: '', processing: false, lastSubmit: 0 };
    peers.add(client);
    socket.setEncoding('utf8');
    socket.setTimeout(120_000, () => socket.destroy());
    socket.on('close', () => peers.delete(client));
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      client.buffer += chunk;
      if (client.buffer.length > MAX_LINE) { socket.destroy(); return; }
      if (client.processing) return;
      client.processing = true;
      (async () => {
        while (!socket.destroyed) {
          const end = client.buffer.indexOf('\n');
          if (end < 0) return;
          const line = client.buffer.slice(0, end);
          client.buffer = client.buffer.slice(end + 1);
          await handle(client, line);
        }
      })().catch(() => socket.destroy()).finally(() => { client.processing = false; });
    });
  });
  server.maxConnections = MAX_CLIENTS;
  await tick();
  await new Promise((ready, reject) => {
    server.once('error', reject);
    server.listen(port, host, ready);
  });
  let pool;
  try {
    if (poolRPC) pool = await startPoolRPC({ ...poolRPC, contract, identity,
      engine: { ready, state: () => state, createWork, submit,
        candidate: (height, id) => pending?.receipt.height === height && pending.receipt.blockId === id
          ? pending.receipt : null } });
  } catch (error) {
    for (const client of peers) client.socket.destroy();
    server.close();
    throw error;
  }
  const timer = setInterval(tick, 1500);
  return {
    address: server.address(),
    fingerprint,
    poolAddress: pool?.address,
    close: async () => {
      closed = true;
      clearInterval(timer);
      for (const client of peers) client.socket.destroy();
      await Promise.all([pool?.close(), new Promise((done) => server.close(done))]);
    },
  };
}

async function main() {
  const relayer = await walletFromFile('ELP_RELAYER_KEY_FILE');
  const pin = configuredPin();
  const tls = await stratumTLS();
  const poolPort = process.env.ELP_POOL_RPC_PORT ?? '18081';
  const poolRPC = poolPort === 'disabled' ? null : {
    host: process.env.ELP_POOL_RPC_HOST,
    port: Number(poolPort),
    token: process.env.ELP_POOL_RPC_TOKEN,
    tls: await stratumTLS({ ELP_STRATUM_TLS_CERT_FILE: process.env.ELP_POOL_RPC_TLS_CERT_FILE,
      ELP_STRATUM_TLS_KEY_FILE: process.env.ELP_POOL_RPC_TLS_KEY_FILE }),
  };
  const connection = await connect();
  const witness = await connectWitness(process.env, connection.domain.chainId);
  const randomx = new RandomX(process.env.ELP_RANDOMX_BIN);
  const gateway = await startGateway({ contract: connection.contract.connect(relayer.connect(connection.provider)),
    identity: connection.domain, randomx, pin, witness, tls, poolRPC, helperUrls: value('ELP_HELPERS').split(',').map((url) => url.trim()),
    token: value('ELP_HELPER_TOKEN'), host: process.env.ELP_STRATUM_HOST,
    port: Number(process.env.ELP_STRATUM_PORT ?? 3333) });
  console.log(`Elpha XMRig gateway listening on ${gateway.address.address}:${gateway.address.port}`);
  if (gateway.poolAddress) console.log(`Elpha pool RPC listening on ${gateway.poolAddress.address}:${gateway.poolAddress.port}`);
  if (gateway.fingerprint) console.log(`XMRig TLS fingerprint: ${gateway.fingerprint}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
    await gateway.close(); randomx.close(); witness?.destroy(); connection.provider.destroy();
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('Gateway startup failed:', error.shortMessage ?? error.message);
    process.exit(1);
  });
}
