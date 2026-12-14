import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stratumServer, stratumTLS } from '../src/stratum-tls.mjs';

test('Stratum permits local plaintext and requires TLS on public interfaces', async () => {
  assert.throws(() => stratumServer('0.0.0.0', null, () => {}), /requires TLS/);
  assert.throws(() => stratumServer('::', null, () => {}), /requires TLS/);
  assert.equal(stratumServer('127.0.0.1', null, () => {}).fingerprint, null);
  assert.equal(await stratumTLS({}), null);
  await assert.rejects(() => stratumTLS({ ELP_STRATUM_TLS_CERT_FILE: '/unused' }), /both/);
});
