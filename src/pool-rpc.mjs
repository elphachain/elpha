import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer as createHTTP } from 'node:http';
import { createServer as createHTTPS } from 'node:https';
import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { ZeroHash } from 'ethers';
import { miningAddress } from './mining-login.mjs';
import { callAtBlock, hex, miningState, settlementProvider, uint64 } from './protocol.mjs';
import { NONCE_OFFSET, poolTemplate, powBlob, readPoolSubmission, RESERVE_SIZE, templateTip } from './work-format.mjs';

const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_CACHED_TEMPLATES = 512;
const MAX_BODY = 8192;
const MAX_POOL_CALLS = 600;
const digest = (value) => createHash('sha256').update(value).digest();
const rpcJSON = (value) => JSON.stringify(value, (_, field) => typeof field === 'bigint'
  ? JSON.rawJSON(field.toString()) : field);
const wireHash = (hash) => hash.slice(2);

export function miningDifficulty(target) {
  // Daemon clients reconstruct floor((2^64 - 1) / difficulty). Round up so its target cannot exceed Elpha's.
  return (MAX_UINT64 + target - 1n) / target;
}

async function readJSON(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw Error('Mining RPC request is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function submittedHex(text, bytes) {
  const candidate = typeof text === 'string' && text.startsWith('0x') ? text : '0x' + text;
  if (!hex(candidate, bytes)) throw Error('Invalid mining submission encoding');
  return candidate.toLowerCase();
}

export async function startPoolRPC({ contract, identity, engine, host = '127.0.0.1', port = 18081, tls, token }) {
  const local = host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
  if (!local && (!tls || !token || token.length < 32))
    throw Error('Remote mining RPC requires TLS and an access token of at least 32 characters');
  const auth = token ? digest('Bearer ' + token) : null;
  const templates = new Map();
  const jobs = new Map();
  const provider = settlementProvider(contract);
  const quotas = new Map();
  let quotaMinute = 0;
  let inFlight = 0;

  function createTemplate(params) {
    const miner = miningAddress(params?.wallet_address ?? params?.miner);
    const size = params.reserve_size ?? RESERVE_SIZE;
    if (!Number.isInteger(size) || size < 0 || size > RESERVE_SIZE)
      throw Error(`Elpha templates support up to ${RESERVE_SIZE} reserved bytes`);
    const salt = randomBytes(RESERVE_SIZE);
    if (params.extra_nonce !== undefined && params.extra_nonce !== '') {
      const extra = params.extra_nonce;
      if (typeof extra !== 'string' || !/^(?:[0-9a-f]{2}){1,32}$/i.test(extra)) throw Error('Invalid extra_nonce');
      Buffer.from(extra, 'hex').copy(salt);
    }
    const work = engine.createWork(miner, '0x' + salt.toString('hex'));
    const { blob, commitment, tip, reservedOffset } = poolTemplate(identity, work);
    templates.delete(commitment);
    if (templates.size >= MAX_CACHED_TEMPLATES) templates.delete(templates.keys().next().value);
    templates.set(commitment, work);
    const jobId = randomBytes(16).toString('hex');
    if (jobs.size >= MAX_CACHED_TEMPLATES) jobs.delete(jobs.keys().next().value);
    jobs.set('0x' + jobId, work);
    const state = engine.state();
    const issue = state.remaining < 300n * 10n ** 18n ? state.remaining : 300n * 10n ** 18n;
    const minerReward = issue / 2n;
    const difficulty = miningDifficulty(work.target);
    return {
      status: 'OK', algo: 'rx/0', untrusted: false, height: work.height,
      blocktemplate_blob: blob.toString('hex'), blockhashing_blob: powBlob(identity, work).toString('hex'),
      prev_hash: wireHash(tip), elp_parent_hash: wireHash(work.parent), seed_hash: wireHash(work.seed),
      seed_height: (work.height - 1n) / 64n * 64n, reserved_offset: reservedOffset, nonce_offset: NONCE_OFFSET,
      reserve_size: RESERVE_SIZE, difficulty, wide_difficulty: '0x' + difficulty.toString(16),
      difficulty_top64: 0, elp_target: work.target.toString(), expected_reward: minerReward / 10n ** 6n,
      elp_reward_wei: minerReward.toString(), job_id: jobId,
    };
  }

  async function submitRaw(raw) {
    if (typeof raw !== 'string' || !/^(?:[0-9a-f]{2}){151,160}$/i.test(raw)) throw Error('Invalid block template hex');
    const bytes = Buffer.from(raw, 'hex');
    const fields = readPoolSubmission(bytes);
    const template = templates.get(fields.commitment);
    if (!template) throw Error('Unknown or stale Elpha template. Request fresh work.');
    const work = { ...template, nonce: fields.nonce, salt: fields.salt };
    if (!poolTemplate(identity, work).blob.equals(bytes)) throw Error('Only the nonce and reserved extranonce may change');
    return engine.submit(work);
  }

  async function submitWork(params) {
    if (!params || typeof params !== 'object') throw Error('Invalid mining submission');
    const template = jobs.get(submittedHex(params.job_id, 16));
    if (!template) throw Error('Unknown or stale Elpha template. Request fresh work.');
    return engine.submit({ ...template, nonce: submittedHex(params.nonce, 4),
      salt: params.extra_nonce === undefined ? template.salt : submittedHex(params.extra_nonce, RESERVE_SIZE) },
    params.result === undefined ? undefined : submittedHex(params.result, 32));
  }

  async function blockHeader(height) {
    const tip = await miningState(contract);
    height ??= tip.height - 1n;
    if (height >= tip.height) throw Error('Elpha block height is not mined');
    const [record, parent, finalized] = await Promise.all([
      callAtBlock(contract, 'miningHeaders', [height], tip.block),
      height ? callAtBlock(contract, 'miningHeaders', [height - 1n], tip.block) : null,
      provider.getBlock('finalized'),
    ]);
    if (record.id === ZeroHash) throw Error('Elpha block header is unavailable');
    let included = false;
    if (finalized?.hash) {
      try {
        included = (await callAtBlock(contract, 'miningHeaders', [height], finalized)).id === record.id;
      } catch (error) {
        // Immediately after deployment, the last finalized BSC block may have no Elpha code yet.
        if (error.code !== 'BAD_DATA' || error.value !== '0x') throw error;
      }
    }
    return {
      height, hash: wireHash(record.id), prev_hash: wireHash(parent?.id ?? ZeroHash), timestamp: record.timestamp,
      difficulty: miningDifficulty(record.target), reward: record.minerReward / 10n ** 6n,
      elp_reward_wei: record.minerReward.toString(), depth: tip.height - 1n - height, orphan_status: false,
      finalized: Boolean(included), major_version: 16, minor_version: 16,
    };
  }

  async function submissionStatus(receipt) {
    const tip = engine.state();
    if (tip.height <= receipt.height) {
      const candidate = engine.candidate?.(receipt.height, receipt.blockId);
      const known = candidate ?? receipt;
      const expired = tip.height === known.height && known.round !== undefined && known.securityEpoch !== undefined &&
        (tip.securityEpoch > known.securityEpoch || (tip.securityEpoch === known.securityEpoch && tip.round > known.round));
      return { ...known, status: expired ? 'expired' : candidate ? 'pending' : 'unknown' };
    }
    const header = await blockHeader(receipt.height);
    if (header.hash !== wireHash(receipt.blockId)) return { ...receipt, status: 'superseded' };
    return { ...receipt, status: header.finalized ? 'finalized' : 'included', block_header: header };
  }

  function info() {
    const state = engine.state();
    const hash = wireHash(templateTip(identity, state));
    return { status: engine.ready() ? 'OK' : 'BUSY', height: state.height, hash, top_block_hash: hash,
      elp_head_hash: wireHash(state.parent), target_height: state.height, difficulty: miningDifficulty(state.target),
      target: 120, synchronized: engine.ready(), busy_syncing: !engine.ready(), untrusted: false,
      elp_bootstrap_blocks_remaining: state.bootstrapRemaining ?? 0n };
  }

  async function dispatch(method, params, signal) {
    switch (method) {
      case 'get_block_template':
      case 'getblocktemplate':
      case 'elp_get_work': return createTemplate(params);
      case 'get_height':
      case 'get_info':
      case 'getheight':
      case 'getinfo': return info();
      case 'get_last_block_header':
      case 'getlastblockheader': return { status: 'OK', block_header: await blockHeader(null) };
      case 'get_block_header_by_height':
      case 'getblockheaderbyheight': return { status: 'OK', block_header: await blockHeader(uint64(String(params?.height))) };
      case 'elp_submit_work': return { status: 'queued', ...await submitWork(params) };
      case 'elp_get_block_status': return submissionStatus({ height: uint64(String(params?.height)),
        blockId: submittedHex(params?.block_id, 32),
        ...(params?.round !== undefined && params?.security_epoch !== undefined ?
          { round: uint64(String(params.round)), securityEpoch: uint64(String(params.security_epoch)) } : {}) });
      case 'submit_block':
      case 'submitblock': {
        const receipt = await submitRaw(Array.isArray(params) ? params[0] : params?.blob);
        for (let attempt = 0; attempt < 24; attempt++) {
          const result = await submissionStatus(receipt);
          if (result.status === 'included' || result.status === 'finalized') return { ...result, status: 'OK' };
          if (result.status === 'superseded') throw Error('Another block settled at this height');
          if (result.status === 'expired') throw Error('The proof expired before settlement');
          await delay(1000, undefined, { signal });
        }
        const error = Error('Elpha proof is awaiting settlement. Query elp_get_block_status.');
        error.receipt = receipt;
        throw error;
      }
      default: throw Object.assign(Error('Mining RPC method not found'), { code: -32601 });
    }
  }

  const handle = async (request, reply) => {
    const json = (status, body) => {
      if (reply.destroyed) return;
      reply.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      reply.end(rpcJSON(body));
    };
    if (auth && !timingSafeEqual(auth, digest(request.headers.authorization ?? '')))
      return json(401, { error: 'Mining RPC authorization required' });
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== quotaMinute) { quotaMinute = minute; quotas.clear(); }
    const address = request.socket.remoteAddress;
    const count = (quotas.get(address) ?? 0) + 1;
    if (inFlight >= 24 || count > MAX_POOL_CALLS || (!quotas.has(address) && quotas.size >= 256))
      return json(429, { error: 'Mining RPC is busy' });
    quotas.set(address, count);
    inFlight++;
    let id = null;
    const controller = new AbortController();
    reply.once('close', () => controller.abort());
    try {
      if (['GET', 'POST'].includes(request.method) && /^\/(get_height|getheight|get_info|getinfo)$/.test(request.url))
        return json(200, info());
      if (request.method !== 'POST' || request.url !== '/json_rpc') return json(404, { error: 'Mining RPC path not found' });
      const packet = await readJSON(request);
      if (!packet || packet.jsonrpc !== '2.0' || typeof packet.method !== 'string' ||
          !(Number.isSafeInteger(packet.id) || (typeof packet.id === 'string' && packet.id.length <= 64)))
        throw Object.assign(Error('Invalid JSON-RPC request'), { code: -32600 });
      id = packet.id;
      return json(200, { jsonrpc: '2.0', id, result: await dispatch(packet.method, packet.params, controller.signal) });
    } catch (error) {
      return json(200, { jsonrpc: '2.0', id, error: { code: error.code === -32601 || error.code === -32600 ? error.code : -32000,
        message: error.shortMessage ?? error.message, ...(error.receipt ? { data: error.receipt } : {}) } });
    } finally { inFlight--; }
  };

  const options = { headersTimeout: 5000, requestTimeout: 8000, keepAliveTimeout: 4000 };
  const server = tls ? createHTTPS({ ...options, ...tls, minVersion: 'TLSv1.2', handshakeTimeout: 5000 }, handle)
    : createHTTP(options, handle);
  server.maxConnections = 48;
  await new Promise((ready, reject) => { server.once('error', reject); server.listen(port, host, ready); });
  return { address: server.address(), close: () => new Promise((done) => {
    server.close(done);
    server.closeAllConnections();
  }) };
}
