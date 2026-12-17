import { sites,parseBalance } from "../scripts/sites.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { BidiClient, browserActions } from '../scripts/bidi_control.mjs';
import { harvestControls } from '../scripts/harvest_controls.mjs';
import { dispatchMouseClick } from '../scripts/mouse_helper.mjs';

const port = 39199; // In-memory transport only: never connect to fleet ports.
const page = { context: 'swagbucks', url: 'https://www.swagbucks.com/surveys', children: [] };
const plain = value => JSON.parse(JSON.stringify(value));
const sources = Object.fromEntries(['read_balance', 'vision_grounder', 'mouse_helper'].map(name =>
  [name, fs.readFileSync(new URL(`../scripts/${name}.mjs`, import.meta.url), 'utf8')]));

function remote(value) {
  if (value === null) return { type: 'null' };
  if (Array.isArray(value)) return { type: 'array', value: value.map(remote) };
  if (typeof value === 'object') return { type: 'object', value: Object.entries(value).map(([key, item]) => [key, remote(item)]) };
  return { type: typeof value, value };
}

class Peer extends EventEmitter {
  commands = [];
  evaluateValue = () => null;
  screenshot = Buffer.from('offline PNG bytes').toString('base64');
  send(data, callback) {
    const command = JSON.parse(data);
    assert.ok(['browsingContext.getTree', 'script.evaluate', 'browsingContext.captureScreenshot', 'input.performActions'].includes(command.method),
      `Unexpected/non-BiDi command: ${command.method}`);
    this.commands.push(command);
    let result = {};
    if (command.method === 'browsingContext.getTree') result = { contexts: [page] };
    if (command.method === 'script.evaluate') result = { type: 'success', realm: 'test', result: remote(this.evaluateValue(command.params.expression)) };
    if (command.method === 'browsingContext.captureScreenshot') {
      if (this.screenshotError) throw new Error(this.screenshotError);
      result = { data: this.screenshot };
    }
    callback?.();
    queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'success', id: command.id, result })));
  }
  close() { this.emit('close', 1000, 'offline test'); }
}

async function fixture(t, name) {
  const peer = new Peer();
  const bidi = new BidiClient({ _transport: peer });
  await bidi.connect();
  t.after(() => bidi.close());
  const sessionCalls = [];
  const requests = [];
  const sandbox = { sites, parseBalance,
    Buffer, AbortSignal, browserActions, harvestControls,
    console: { log() {}, error() {} },
    process: { env: {}, argv: [] },
    withCDPSession: () => assert.fail('utility must use the native BiDi session, not the CDP adapter'),
    setTimeout: fn => { fn(); return 0; },
    withBidiSession: (actualPort, options, fn) => {
      assert.equal(actualPort, port);
      sessionCalls.push(plain(options));
      // Bind to the in-memory peer: production sessions no longer accept options.bidi.
      return fn(bidi, page.context, { target: page, isIframe: false });
    },
    fetch: async (url, options) => {
      if (url === 'http://127.0.0.1:8088/health') return { ok: true };
      assert.equal(url, 'http://127.0.0.1:8088/v1/chat/completions', 'no real network calls are allowed');
      requests.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ choices: [{ message: { content: '(0.25, 0.5)' } }] }) };
    },
  };
  const script = sources[name].replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  vm.runInNewContext(`${script}\nthis.api = { ${name === 'read_balance' ? 'readSwagbucksBalance' : name === 'vision_grounder' ? 'captureAndGround' : 'dispatchMouseClick'} };`, sandbox);
  return { peer, bidi, api: sandbox.api, sessionCalls, requests };
}

await test('utilities use native BiDi session/evaluation/screenshot paths, not CDP commands', () => {
  for (const source of Object.values(sources)) {
    assert.doesNotMatch(source, /withCDPSession|Runtime\.evaluate|Page\.captureScreenshot|Input\.dispatchMouseEvent/);
    assert.match(source, /withBidiSession/);
  }
});

await test('balance decodes a DOM-extracted BiDi object and selects the Swagbucks context', async t => {
  const { peer, api, sessionCalls } = await fixture(t, 'read_balance');
  peer.evaluateValue = expression => vm.runInNewContext(expression, {
    document: { querySelector: selector => selector === '#sbBalance' ? { innerText: '1,234 SB' } : null },
  });
  assert.deepEqual(plain(await api.readSwagbucksBalance(port)), { raw: 1234, text: '1,234 SB', selector: '#sbBalance' });
  assert.deepEqual(sessionCalls, [{ match: 'swagbucks' }]);
  assert.equal(peer.commands.find(c => c.method === 'script.evaluate').params.target.context, page.context);
});

await test('reward text outside a balance selector cannot establish credit', async t => {
  const { peer, api } = await fixture(t, 'read_balance');
  peer.evaluateValue = expression => vm.runInNewContext(expression, {
    NodeFilter: { SHOW_TEXT: 4 },
    document: {
      body: {}, querySelector: () => null,
      createTreeWalker: () => {
        const nodes = [{ nodeValue: 'not a balance' }, { nodeValue: '1,234 SB' }];
        return { nextNode: () => nodes.shift() };
      },
    },
  });
  assert.equal(await api.readSwagbucksBalance(port),null);
});

await test('balance returns null for absent balance and propagates evaluation failures', async t => {
  const { peer, api } = await fixture(t, 'read_balance');
  assert.equal(await api.readSwagbucksBalance(port), null);
  peer.evaluateValue = () => { throw new Error('offline evaluate failed'); };
  await assert.rejects(api.readSwagbucksBalance(port), /offline evaluate failed/);
});

await test('vision captures native BiDi screenshot and sends exact PNG bytes with instruction/options', async t => {
  const { peer, api, requests, sessionCalls, bidi } = await fixture(t, 'vision_grounder');
  const result = await api.captureAndGround(port, { approvedFixture:true, instruction: 'click Next', host: '127.0.0.1', port: 8088, timeoutMs: 1000, match: 'swagbucks' });
  assert.deepEqual(plain(result), { action: 'click', coordinate: [0.25, 0.5] });
  assert.deepEqual(peer.commands.find(c => c.method === 'browsingContext.captureScreenshot').params, { context: page.context });
  assert.equal(sessionCalls[0].match, 'swagbucks');
  assert.equal(requests[0].messages[1].content[0].image_url.url, `data:image/png;base64,${peer.screenshot}`);
  assert.equal(requests[0].messages[1].content[1].text, 'click Next');
  assert.equal(bidi._connected, true, 'borrowed client is not closed');
});

await test('vision returns null and does not call model for empty screenshots', async t => {
  const { peer, api, requests } = await fixture(t, 'vision_grounder');
  peer.screenshot = '';
  assert.equal(await api.captureAndGround(port, { approvedFixture:true, instruction: 'Next', host: '127.0.0.1', port: 8088 }), null);
  assert.ok(peer.commands.some(c => c.method === 'browsingContext.captureScreenshot'));
  assert.equal(requests.length, 0);
});

await test('vision returns null on BiDi screenshot failure', async t => {
  const { peer, api, requests } = await fixture(t, 'vision_grounder');
  peer.screenshotError = 'offline screenshot failed';
  assert.equal(await api.captureAndGround(port, { approvedFixture:true, instruction: 'Next', host: '127.0.0.1', port: 8088 }), null);
  assert.ok(peer.commands.some(c => c.method === 'browsingContext.captureScreenshot'));
  assert.equal(requests.length, 0);
});

await test('mouse retains coordinate result and sends native movement/down/up in the supplied context', async t => {
  const { peer, bidi } = await fixture(t, 'mouse_helper');
  const result = await dispatchMouseClick(bidi, { x: 200.4, y: 150.4 }, { context: page.context, lastPos: { x: 50, y: 50 }, holdMs: 0 });
  assert.deepEqual(result, { ok: true, x: 200, y: 150 });
  const commands = peer.commands.filter(c => c.method === 'input.performActions');
  assert.equal(commands.length, 4);
  assert.ok(commands.every(c => c.params.context === page.context));
  assert.deepEqual(commands.slice(1).map(c => c.params.actions[0].actions[0]), [
    { type: 'pointerMove', x: 200, y: 150 }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 },
  ]);
});

await test('mouse port overload uses withBidiSession and native evaluation for selector geometry', async t => {
  const { peer, api, sessionCalls } = await fixture(t, 'mouse_helper');
  peer.evaluateValue = expression => vm.runInNewContext(expression, {
    document: { querySelector: selector => {
      assert.equal(selector, 'button.submit');
      return { scrollIntoView() {}, getBoundingClientRect: () => ({ left: 100, top: 200, width: 80, height: 40 }), tagName: 'BUTTON', innerText: 'Submit' };
    } },
  });
  assert.deepEqual(plain(await api.dispatchMouseClick(port, 'button.submit', { jitterPercent: 0, holdMs: 0 })), { ok: true, x: 140, y: 220 });
  assert.equal(sessionCalls.length, 1);
  assert.equal(peer.commands.find(c => c.method === 'script.evaluate').params.target.context, page.context);
  assert.ok(peer.commands.filter(c => c.method === 'input.performActions').every(c => c.params.context === page.context));
});

await test('native mouse preserves missing-element, zero-size, and invalid-target errors without input', async t => {
  const { peer, bidi } = await fixture(t, 'mouse_helper');
  await assert.rejects(dispatchMouseClick(bidi, '.missing', { context: page.context }), /Element not found for selector: \.missing/);
  peer.evaluateValue = () => ({ x: 0, y: 0, w: 0, h: 0 });
  await assert.rejects(dispatchMouseClick(bidi, '.hidden', { context: page.context }), /Element has 0 dimensions/);
  await assert.rejects(dispatchMouseClick(bidi, null, { context: page.context }), /Invalid target/);
  assert.ok(peer.commands.every(c => c.method !== 'input.performActions'));
});
