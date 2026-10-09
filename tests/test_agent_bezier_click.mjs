import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentBidiInterface } from '../scripts/survey_driver.mjs';

async function clickFixture(t, { failMove = false } = {}) {
  const calls = [];
  const bridge = await createAgentBidiInterface({ port: 3013, bidi: {
    async targets() { return [{ context: 'page', children: [] }]; },
    async pointerMove(x, y, context) { calls.push(['move', x, y, context]); if (failMove) throw new Error('trajectory failed'); },
    async click(x, y, context) { calls.push(['click', x, y, context]); },
  } });
  t.after(() => bridge.close());
  const response = await fetch(bridge.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridge.token}` },
    body: JSON.stringify({ method: 'bidi.click', args: [500, 350, 'page'] }) });
  return { calls, response, result: await response.json() };
}

test('production agent RPC clicks traverse the stealth trajectory before exactly one click', async t => {
  const { calls, response } = await clickFixture(t);
  assert.equal(response.status, 200);
  assert.ok(calls.filter(c => c[0] === 'move').length >= 8, 'agent clicks must pass through stealthBezierDispatchBidi');
  assert.deepEqual(calls.at(-1), ['click', 500, 350, 'page']);
  assert.equal(calls.filter(c => c[0] === 'click').length, 1);
  assert.ok(calls.every(c => c[3] === 'page'));
});

test('agent RPC propagates movement failure without clicking', async t => {
  const { calls, response, result } = await clickFixture(t, { failMove: true });
  assert.equal(response.status, 400);
  assert.equal(result.error, 'trajectory failed');
  assert.ok(calls.every(c => c[0] !== 'click'));
});
