import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createLayaStatus } from '../scripts/laya_status.mjs';

const scratch = process.env.TMPDIR || '/home/erich/.hermes/cache/scratch';
async function fixture(t, options = {}) {
  const directory = await mkdtemp(path.join(scratch, 'laya-status-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, writeStatus: createLayaStatus(39198, { directory, ...options }) };
}
async function readStatus(directory, predicate = () => true) {
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      const status = JSON.parse(await readFile(path.join(directory, 'laya_status_39198.json'), 'utf8'));
      if (predicate(status)) return status;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error; // Partial JSON must never reach a reader.
    }
    await delay(5);
  }
  assert.fail('Status was not published');
}

await test('only question progress resets the 120-second watchdog, not page or action changes', async t => {
  let clock = 0;
  const { directory, writeStatus } = await fixture(t, { now: () => clock });
  writeStatus({ state: 'survey_active', questions_answered: 1 });
  clock = 120000;
  writeStatus({ last_action: 'clicked continue' });
  assert.equal((await readStatus(directory, s => s.last_action === 'clicked continue')).stall_detected, false);
  clock = 121000;
  writeStatus({ url: 'https://example.test/next', last_action: 'changed page' });
  let status = await readStatus(directory, s => s.last_action === 'changed page');
  assert.equal(status.stall_detected, true);
  assert.equal(status.state, 'stalled');
  clock = 122000;
  writeStatus({ questions_answered: 2, last_action: 'answered next question' });
  status = await readStatus(directory, s => s.questions_answered === 2);
  assert.equal(status.stall_detected, false);
  assert.equal(status.state, 'survey_active');
  assert.equal(status.stall_seconds, 0);
  clock = 125000;
  writeStatus({ last_action: 'heartbeat' });
  status = await readStatus(directory, s => s.last_action === 'heartbeat');
  assert.equal(status.stall_seconds, 3);
  clock = 300000;
  writeStatus({ state: 'completed', balance_sb: 5000 });
  status = await readStatus(directory, s => s.state === 'completed');
  assert.equal(status.stall_detected, false);
  assert.equal(status.balance_sb, 5000);
});

await test('rapid updates stay ordered and independent for multiple ports', async t => {
  const { directory, writeStatus } = await fixture(t);
  const other = createLayaStatus(39197, { directory });
  for (let i = 0; i <= 30; i++) writeStatus({ loop_iteration: i, questions_answered: i });
  other({ state: 'consent_page', last_action: 'consent page hit' });
  const status = await readStatus(directory, s => s.loop_iteration === 30);
  assert.equal(status.questions_answered, 30);
  for (let attempt = 0; ; attempt++) {
    try {
      const second = JSON.parse(await readFile(path.join(directory, 'laya_status_39197.json'), 'utf8'));
      assert.equal(second.port, 39197);
      assert.equal(second.state, 'consent_page');
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' || attempt >= 200) throw error;
      await delay(5);
    }
  }
});

await test('failed file writes never reject or throw into the loop', async t => {
  const { directory } = await fixture(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  const writeStatus = createLayaStatus(39198, { directory: path.join(directory, 'missing') });
  assert.doesNotThrow(() => writeStatus({ last_action: 'unwritable directory' }));
  await writeStatus.flush();
  assert.equal(warnings.mock.calls.length, 1);
});

await test('terminal updates can be flushed before the CLI forces process exit', async t => {
  const { directory, writeStatus } = await fixture(t);
  writeStatus({ state: 'survey_active' });
  writeStatus({ state: 'completed', balance_sb: 5010 });
  await writeStatus.flush();
  const status = JSON.parse(await readFile(path.join(directory, 'laya_status_39198.json'), 'utf8'));
  assert.equal(status.state, 'completed');
  assert.equal(status.balance_sb, 5010);
});

await test('writes the complete JSON schema without returning an I/O promise', async t => {
  const { directory, writeStatus } = await fixture(t);
  assert.equal(writeStatus({
    state: 'survey_active', url: 'https://example.test/survey', questions_answered: 2,
    current_question_text: 'Q'.repeat(100), last_action: 'clicked radio', loop_iteration: 3,
  }), undefined);
  const status = await readStatus(directory);
  assert.deepEqual(Object.keys(status).sort(), [
    'port', 'timestamp', 'state', 'url', 'questions_answered', 'current_question_text',
    'last_action', 'balance_sb', 'stall_detected', 'stall_seconds', 'loop_iteration',
  ].sort());
  assert.equal(status.port, 39198);
  assert.equal(new Date(status.timestamp).toISOString(), status.timestamp);
  assert.equal(status.state, 'survey_active');
  assert.equal(status.url, 'https://example.test/survey');
  assert.equal(status.questions_answered, 2);
  assert.equal(status.current_question_text, 'Q'.repeat(80));
  assert.equal(status.last_action, 'clicked radio');
  assert.equal(status.balance_sb, null);
  assert.equal(status.stall_detected, false);
  assert.equal(status.stall_seconds, 0);
  assert.equal(status.loop_iteration, 3);
});
