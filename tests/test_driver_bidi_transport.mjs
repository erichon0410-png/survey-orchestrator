import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BidiClient } from '../scripts/bidi_control.mjs';
import { stealthClick, injectVirtualCursor } from '../scripts/stealth_mouse.mjs';
import { harvestControls, getHarvestScript } from '../scripts/harvest_controls.mjs';
import { tryExecuteFastPath } from '../scripts/system1_runner.mjs';
import { attemptFastPath } from '../scripts/survey_driver.mjs';

function remote(value) {
  if (value === null) return { type: 'null' };
  if (Array.isArray(value)) return { type: 'array', value: value.map(remote) };
  if (typeof value === 'object') return { type: 'object', value: Object.entries(value).map(([k, v]) => [k, remote(v)]) };
  return { type: typeof value, value };
}
const female = { role: 'radio', type: 'radio', label: 'Female', selector: '#female', x: 100, y: 100, w: 80, h: 30 };
const harvest = { question: 'What is your gender?', controls: [female], questionGroups: [], consentCheckboxes: [] };


// An in-memory BiDi peer exercises real client framing without a live container.
class BidiPeer extends EventEmitter {
  readyState = 1;
  commands = [];
  send(data, callback) {
    const command = JSON.parse(data);
    const known = ['script.evaluate', 'script.addPreloadScript', 'browsingContext.getTree', 'browsingContext.activate', 'input.performActions'];
    assert.ok(known.includes(command.method), `Unknown BiDi method: ${command.method}`);
    if (command.method === 'script.evaluate') {
      assert.equal(command.params.target?.context, 'survey');
      assert.equal(typeof command.params.expression, 'string');
      assert.equal(typeof command.params.awaitPromise, 'boolean');
    } else if (command.method === 'script.addPreloadScript') {
      assert.deepEqual(command.params.contexts, ['survey']);
      assert.equal(typeof command.params.functionDeclaration, 'string');
    } else if (command.method !== 'browsingContext.getTree') {
      assert.equal(command.params.context, 'survey');
    }
    if (command.method === 'input.performActions') {
      assert.equal(command.params.actions.length, 1);
      const source = command.params.actions[0];
      assert.equal(source.type, 'pointer');
      assert.equal(source.id, 'p');
      for (const action of source.actions) {
        assert.ok(['pointerMove', 'pointerDown', 'pointerUp'].includes(action.type));
        if (action.type === 'pointerMove') assert.ok(Number.isInteger(action.x) && Number.isInteger(action.y));
        else assert.ok(Number.isInteger(action.button) && action.button >= 0);
      }
    }
    this.commands.push(command);
    let result = {};
    if (command.method === 'script.evaluate') {
      const value = this.evaluateValue ? this.evaluateValue(command.params.expression) : null;
      result = { type: 'success', realm: 'test', result: remote(value) };
    }
    if (command.method === 'browsingContext.getTree') {
      result = { contexts: [{ context: 'survey', url: 'https://example.test/survey', children: [] }] };
    }
    callback?.();
    queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'success', id: command.id, result })));
  }
  close() { this.emit('close', 1000, 'test'); }
}

const noDelays = { stepDelayMs: 0, dwellMs: 0, holdMs: 0, settleMs: 0 };
async function fixture(t) {
  const peer = new BidiPeer();
  const bidi = new BidiClient({ _transport: peer });
  await bidi.connect();
  t.after(() => bidi.close());
  return { bidi, peer };
}

await test('native stealth mouse uses BiDi movement/down/up and does not synthesize a second DOM click', async t => {
  const { bidi, peer } = await fixture(t);
  const result = await stealthClick(bidi, { x: 240, y: 160 }, { ...noDelays, context: 'survey' });
  assert.deepEqual(result, { ok: true, x: 240, y: 160 });
  assert.ok(peer.commands.every(c => ['script.evaluate', 'browsingContext.activate', 'input.performActions'].includes(c.method)));
  const actions = peer.commands.filter(c => c.method === 'input.performActions').flatMap(c => c.params.actions[0].actions);
  assert.ok(actions.filter(a => a.type === 'pointerMove').length >= 8);
  assert.deepEqual(actions.slice(-2), [{ type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }]);
  assert.ok(peer.commands.every(c => (c.params.context || c.params.target?.context) === 'survey'));
  assert.ok(!peer.commands.some(c => c.params.expression?.includes("typeof el.click === 'function'")), 'retire Chrome double-click workaround');
});

await test('native double-click preserves requested clickCount and separate down/up pairs', async t => {
  const { bidi, peer } = await fixture(t);
  await stealthClick(bidi, { x: 240, y: 160 }, { ...noDelays, context: 'survey', clickCount: 2, button: 'right' });
  const buttons = peer.commands.filter(c => c.method === 'input.performActions')
    .flatMap(c => c.params.actions[0].actions).filter(a => a.type !== 'pointerMove');
  assert.deepEqual(buttons, [
    { type: 'pointerDown', button: 2 }, { type: 'pointerUp', button: 2 },
    { type: 'pointerDown', button: 2 }, { type: 'pointerUp', button: 2 },
  ]);
});

await test('legacy iframe injection retains the original send response envelope', async () => {
  const response = { result: { value: { clicked: true, tag: 'BUTTON' } }, fixtureMetadata: 'retained' };
  const send = async (method, params) => {
    if (method !== 'Runtime.evaluate') return {};
    if (params.expression.includes('return { clicked: true')) return response;
    return { result: { value: { x: 100, y: 100, w: 60, h: 30 } } };
  };
  const result = await stealthClick(send, '#button', { ...noDelays, isIframe: true });
  assert.strictEqual(result, response);
});

await test('harvesting accepts a native client and binds its script to the selected context', async t => {
  const { bidi, peer } = await fixture(t);
  peer.evaluateValue = () => harvest;
  const result = await harvestControls(bidi, { context: 'survey' });
  assert.equal(result.question, harvest.question);
  assert.equal(result.radios[0].label, 'Female');
  assert.equal(peer.commands[0].method, 'script.evaluate');
  assert.equal(peer.commands[0].params.target.context, 'survey');
});

for (const [name, run] of [['runner', tryExecuteFastPath], ['driver', attemptFastPath]]) {
  await test(`native ${name} fast path borrows the connection and preserves separate mouse-down/up actions`, async t => {
    const { bidi, peer } = await fixture(t);
    peer.evaluateValue = expression => expression === getHarvestScript() ? harvest
      : expression === 'document.title' ? 'Survey page'
      : expression.includes('const isChecked') ? { checked: true }
      : null;
    const result = await run(39199, {
      bidi, context: 'survey', ...noDelays, useNeuralLaya: false, allowSubmit: false,
      sleepFn: async () => {}, pacingConfig: { minReadingMs: 0 },
      publisher: { publish() {} }, log() {},
    });
    assert.equal(result.handled, true, result.reason);
    assert.equal(result.optionClicked, 'Female');
    assert.equal(bidi._connected, true, 'borrowed connection remains open');
    const downs = peer.commands.filter(c => c.method === 'input.performActions' && c.params.actions[0].actions.some(a => a.type === 'pointerDown'));
    assert.equal(downs.length, 1);
    assert.deepEqual(downs[0].params.actions[0].actions, [{ type: 'pointerDown', button: 0 }]);
    assert.ok(peer.commands.every(c => !/^(Runtime|Page|Input)\./.test(c.method)));
  });
}

await test('native cursor injection registers a callable BiDi preload and evaluates it immediately', async t => {
  const { bidi, peer } = await fixture(t);
  await injectVirtualCursor(bidi, { context: 'survey' });
  const preload = peer.commands.find(c => c.method === 'script.addPreloadScript');
  assert.ok(preload, 'register native BiDi preload');
  assert.deepEqual(preload.params.contexts, ['survey']);
  assert.match(preload.params.functionDeclaration, /^\(\) =>/);
  assert.ok(peer.commands.some(c => c.method === 'script.evaluate' && c.params.expression.includes('codex-virtual-cursor')));
});
