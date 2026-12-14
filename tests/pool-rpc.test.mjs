import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ZeroHash } from 'ethers';
import { miningAddress, miningAlias } from '../src/mining-login.mjs';
import { miningDifficulty, startPoolRPC } from '../src/pool-rpc.mjs';
import { domain, powBlob, ZERO_NONCE } from '../src/protocol.mjs';
import { NONCE_OFFSET, poolTemplate, readPoolSubmission } from '../src/work-format.mjs';

const identity = domain(31337n, '0x' + '11'.repeat(20));
const miner = '0x' + '23'.repeat(20);
const work = { height: 100n, parent: ZeroHash, round: 1n, timestamp: 1_800_000_000n, target: 1n << 56n, seed: ZeroHash,
  checkpoint: ZeroHash, securityEpoch: 0n, miner, salt: '0x' + '45'.repeat(32), nonce: ZERO_NONCE };

test('miner labels preserve the payout address and reject corrupted or foreign labels', () => {
  const label = miningAlias(miner);
  assert.equal(label.length, 95);
  assert.equal(miningAddress(label), miner);
  assert.equal(miningAddress(`${miner}.worker-01`), miner);
  assert.equal(miningAddress(`${label}+worker-01`), miner);
  assert.throws(() => miningAddress(label.slice(0, -1) + (label.endsWith('1') ? '2' : '1')));
  assert.throws(() => miningAddress('0x' + '00'.repeat(20)));
});

test('pool work reserves the standard nonce and 32 bytes pools can partition across workers', () => {
  const template = poolTemplate(identity, work);
  const nonce = '0xabcd1234';
  const salt = '0x' + '67'.repeat(32);
  const changed = Buffer.from(template.blob);
  changed.write(nonce.slice(2), NONCE_OFFSET, 'hex');
  changed.write(salt.slice(2), template.reservedOffset, 'hex');
  assert.deepEqual(readPoolSubmission(changed), { commitment: template.commitment, salt, nonce });
  assert.deepEqual(changed, poolTemplate(identity, { ...work, salt, nonce }).blob);
  assert.equal(powBlob(identity, { ...work, salt, nonce }).subarray(NONCE_OFFSET, NONCE_OFFSET + 4).toString('hex'), nonce.slice(2));
  assert.notDeepEqual(powBlob(identity, { ...work, salt }), powBlob(identity, work));
  assert.notEqual(template.commitment, poolTemplate(identity, { ...work, miner: identity.verifyingContract }).commitment);
  const max = (1n << 64n) - 1n;
  assert.ok(max / miningDifficulty(work.target) <= work.target);
});

test('pool API retains per-request jobs, refuses altered template data, and authenticates enabled RPC access', async (t) => {
  const sent = [];
  let round = work.round;
  const token = 'unique-local-test-token-at-least-32-characters';
  const engine = { ready: () => true, state: () => ({ ...work, round, remaining: 300n * 10n ** 18n }),
    createWork: (address, salt) => ({ ...work, miner: address, salt }),
    submit: async (candidate) => { sent.push(candidate); return { height: work.height, blockId: ZeroHash }; } };
  const server = await startPoolRPC({ contract: { runner: {} }, identity, engine, token, port: 0 });
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address.port}/json_rpc`;
  const send = (method, params, signed = true) => fetch(endpoint, {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 'pool-test', method, params }),
    headers: signed ? { authorization: `Bearer ${token}` } : {},
  });
  assert.equal((await send('elp_get_work', { miner }, false)).status, 401);
  const first = (await (await send('get_block_template', { wallet_address: miner, reserve_size: 17 })).json()).result;
  const second = (await (await send('elp_get_work', { miner })).json()).result;
  assert.notEqual(first.job_id, second.job_id);
  const firstFields = readPoolSubmission(Buffer.from(first.blocktemplate_blob, 'hex'));
  const queued = (await (await send('elp_submit_work', { job_id: first.job_id, nonce: '12345678' })).json()).result;
  assert.equal(queued.status, 'queued');
  assert.equal(sent[0].miner, miner);
  assert.equal(sent[0].salt, firstFields.salt);
  const corrupted = Buffer.from(second.blocktemplate_blob, 'hex');
  corrupted[10] ^= 1;
  const reply = await (await send('submit_block', [corrupted.toString('hex')])).json();
  assert.match(reply.error.message, /Only the nonce and reserved extranonce/);
  assert.equal(sent.length, 1);
  const query = { height: Number(work.height), block_id: ZeroHash };
  const unknown = await (await send('elp_get_block_status', query)).json();
  assert.equal(unknown.result.status, 'unknown');
  round++;
  const expired = await (await send('elp_get_block_status', {
    ...query, round: work.round.toString(), security_epoch: work.securityEpoch.toString(),
  })).json();
  assert.equal(expired.result.status, 'expired');
});
