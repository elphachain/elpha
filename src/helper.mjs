import { createHash, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, fdatasyncSync, fsyncSync, mkdirSync, openSync, readFileSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RandomX } from './randomx.mjs';
import { CheckpointGuard, configuredPin, connectWitness } from './checkpoints.mjs';
import { blockDigest, callAtBlock, checkState, connect, miningState, parseWork, uint64, value, verifyProof, walletFromFile } from './protocol.mjs';

export class AttestationJournal {
  constructor(path) {
    this.path = path;
    this.entries = new Map();
    this.pins = new Map();
    this.poisoned = false;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.lock = openSync(path + '.lock', 'wx', 0o600);
    try {
      if (existsSync(path)) {
        for (const line of readFileSync(path, 'utf8').split('\n').filter(Boolean)) {
          const { key, digest, checkpointHeight } = JSON.parse(line);
          if (typeof key !== 'string' || typeof digest !== 'string' || !/^0x[0-9a-f]{64}$/.test(digest))
            throw Error('Invalid attestation journal');
          if (checkpointHeight !== undefined) {
            const height = uint64(checkpointHeight);
            const prior = this.pins.get(key);
            if (prior && prior.height >= height) throw Error('Invalid checkpoint journal order');
            this.pins.set(key, { height, digest });
          } else {
            if (this.entries.has(key)) throw Error('Invalid attestation journal');
            this.entries.set(key, digest);
          }
        }
      }
      this.file = openSync(path, 'a', 0o600);
      const folder = openSync(dirname(path), 'r');
      try { fsyncSync(folder); } finally { closeSync(folder); }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  append(record) {
    if (this.poisoned) throw Error('Attestation journal unavailable');
    try {
      writeFileSync(this.file, JSON.stringify(record) + '\n');
      fdatasyncSync(this.file);
    } catch (error) {
      this.poisoned = true;
      throw error;
    }
  }

  record(key, digest) {
    if (this.poisoned) throw Error('Attestation journal unavailable');
    const prior = this.entries.get(key);
    if (prior === digest) return;
    if (prior) throw Error('Helper already attested another block in this round');
    this.append({ key, digest });
    this.entries.set(key, digest);
  }

  checkpoint(key) {
    return this.pins.get(key);
  }

  recordCheckpoint(key, height, digest) {
    if (this.poisoned) throw Error('Attestation journal unavailable');
    const prior = this.pins.get(key);
    if (prior?.height === height && prior.digest === digest) return;
    if (prior && prior.height >= height) throw Error('Finalized checkpoint conflicts with the journal');
    this.append({ key, checkpointHeight: height.toString(), digest });
    this.pins.set(key, { height, digest });
  }

  close() {
    if (this.file !== undefined) {
      closeSync(this.file);
      this.file = undefined;
    }
    if (this.lock !== undefined) {
      closeSync(this.lock);
      unlinkSync(this.path + '.lock');
      this.lock = undefined;
    }
  }
}

const digestText = (value) => createHash('sha256').update(value).digest();

async function readBody(request) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw Error('Expected JSON');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 4096) throw Error('Request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function startHelper({ contract, identity, wallet, randomx, journal, token,
  host = '127.0.0.1', port = 8090, pin, witness }) {
  if (token.length < 32) throw Error('Helper requires a strong access token');
  let active = await contract.isHelper(wallet.address);
  const authorized = digestText('Bearer ' + token);
  const guard = new CheckpointGuard({ contract, identity, journal, pin, witness });
  let verifying = false;
  const server = createServer({ requestTimeout: 6000, headersTimeout: 5000 }, async (request, reply) => {
    function json(code, body) {
      reply.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      reply.end(JSON.stringify(body));
    }
    if (request.method === 'GET' && request.url === '/health') {
      const healthy = !randomx.failure && !journal.poisoned;
      json(healthy ? 200 : 503, { address: wallet.address, healthy, active });
      return;
    }
    if (request.method !== 'POST' || request.url !== '/attest') return json(404, { error: 'Not found' });
    if (!timingSafeEqual(authorized, digestText(request.headers.authorization ?? '')))
      return json(401, { error: 'Unauthorized' });
    if (verifying) return json(429, { error: 'Helper is verifying another candidate' });
    verifying = true;
    try {
      const work = parseWork(await readBody(request));
      const before = await miningState(contract);
      checkState(before, work);
      [active] = await callAtBlock(contract, 'isHelper', [wallet.address], before.block);
      if (!active) throw Error('This helper key is outside the current committee');
      await guard.verify(before);
      await verifyProof(identity, work, randomx);
      const current = await miningState(contract);
      checkState(current, work);
      if (current.block.hash !== before.block.hash) {
        [active] = await callAtBlock(contract, 'isHelper', [wallet.address], current.block);
        if (!active) throw Error('This helper key is outside the current committee');
        await guard.verify(current);
      }
      const digest = blockDigest(identity, work);
      const key = [identity.chainId, identity.verifyingContract, wallet.address, work.securityEpoch, work.height, work.round].join(':');
      journal.record(key, digest);
      const signature = wallet.signingKey.sign(digest).serialized;
      json(200, { helper: wallet.address, signature });
    } catch (error) {
      console.warn('Helper refused a candidate:', error.shortMessage ?? error.message);
      json(422, { error: 'Candidate could not be certified' });
    } finally { verifying = false; }
  });
  server.maxConnections = 32;
  await new Promise((ready, reject) => {
    server.once('error', reject);
    server.listen(port, host, ready);
  });
  return server;
}

async function main() {
  const wallet = await walletFromFile('ELP_HELPER_KEY_FILE');
  const journalPath = value('ELP_HELPER_JOURNAL');
  const token = value('ELP_HELPER_TOKEN');
  const connection = await connect();
  let journal, randomx, server, witness;
  try {
    const pin = configuredPin();
    witness = await connectWitness(process.env, connection.domain.chainId);
    journal = new AttestationJournal(journalPath);
    randomx = new RandomX(process.env.ELP_RANDOMX_BIN);
    server = await startHelper({ ...connection, identity: connection.domain,
      wallet, randomx, journal, token, pin, witness, host: process.env.ELP_HELPER_HOST,
      port: Number(process.env.ELP_HELPER_PORT ?? 8090) });
  } catch (error) {
    randomx?.close();
    journal?.close();
    witness?.destroy();
    connection.provider.destroy();
    throw error;
  }
  console.log(`Elpha helper ${wallet.address} listening on ${server.address().address}:${server.address().port}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    server.close(() => { randomx.close(); journal.close(); witness?.destroy(); connection.provider.destroy(); });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('Helper startup failed:', error.shortMessage ?? error.message);
    process.exit(1);
  });
}
