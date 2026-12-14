import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AttestationJournal } from '../src/helper.mjs';
import { verifyProof } from '../src/protocol.mjs';

const digest = (digit) => '0x' + digit.repeat(64);

test('helper persists the chosen proof and refuses equivocation after restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'elpha-journal-test-'));
  const path = join(dir, 'helper.journal');
  let journal;
  try {
    journal = new AttestationJournal(path);
    journal.record('chain:contract:helper:height:round', digest('1'));
    journal.recordCheckpoint('31337:contract', 32n, digest('3'));
    assert.throws(() => new AttestationJournal(path), /EEXIST/);
    journal.close();
    journal = new AttestationJournal(path);
    journal.record('chain:contract:helper:height:round', digest('1'));
    assert.deepEqual(journal.checkpoint('31337:contract'), { height: 32n, digest: digest('3') });
    assert.throws(() => journal.recordCheckpoint('31337:contract', 32n, digest('4')), /conflicts/);
    assert.throws(() => journal.recordCheckpoint('31337:contract', 0n, digest('5')), /conflicts/);
    journal.recordCheckpoint('31337:contract', 64n, digest('6'));
    assert.throws(() => journal.record('chain:contract:helper:height:round', digest('2')), /already attested/);
    journal.record('chain:contract:helper:height:new-round', digest('2'));
  } finally {
    journal?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a claimed low score is insufficient when the verifier calculates a different RandomX digest', async () => {
  const identity = { chainId: 31337n, verifyingContract: '0x' + '01'.repeat(20) };
  const work = { height: 1n, parent: digest('c'), round: 0n, timestamp: 1_800_000_000n, target: 10n, seed: digest('d'),
    checkpoint: digest('e'), securityEpoch: 0n,
    miner: '0x' + '02'.repeat(20), salt: '0x' + '00'.repeat(32), nonce: '0x' + '00'.repeat(4), powHash: digest('0') };
  await assert.rejects(() => verifyProof(identity, work, { hash: async () => digest('a') }), /does not match/);
});
