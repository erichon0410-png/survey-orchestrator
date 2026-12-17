import { dataPaths } from "../scripts/data_paths.mjs";
import { redact } from "../scripts/redact.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';
import { detectAndDismissStallModals, getStallModalScript } from '../scripts/auto_fixer.mjs';
import { BidiClient, decodeRemoteValue } from '../scripts/bidi_control.mjs';
import { withBidiSession } from '../scripts/system1_runner.mjs';

const source = fs.readFileSync(new URL('../scripts/auto_fixer.mjs', import.meta.url), 'utf8');
const port = 39198; // In-memory peer only, never the live fleet.
const plain = value => JSON.parse(JSON.stringify(value));
const detected = { detected: true, type: 'validation_error', actionTaken: 'dismiss_modal' };

function remote(value) {
  if (value === null) return { type: 'null' };
  if (Array.isArray(value)) return { type: 'array', value: value.map(remote) };
  if (typeof value === 'object') return { type: 'object', value: Object.entries(value).map(([key, item]) => [key, remote(item)]) };
  return { type: typeof value, value };
}

class Peer extends EventEmitter {
  commands = [];
  closed = 0;
  contexts = [{ context: 'survey', url: 'https://example.test/survey', children: [] }];
  value = detected;
  send(data, callback) {
    const command = JSON.parse(data);
    this.commands.push(command);
    assert.ok(['browsingContext.getTree', 'script.evaluate'].includes(command.method), `Unexpected protocol method: ${command.method}`);
    let result;
    if (command.method === 'browsingContext.getTree') result = { contexts: this.contexts };
    else {
      assert.equal(typeof command.params.expression, 'string');
      assert.equal(command.params.awaitPromise, true);
      assert.equal(typeof command.params.target.context, 'string');
      if (this.hang) return;
      if (this.protocolError) {
        queueMicrotask(() => this.emit('message', JSON.stringify({ id: command.id, type: 'error', error: 'no such frame' })));
        return;
      }
      result = this.exception
        ? { type: 'exception', exceptionDetails: { text: 'Evaluation failed' } }
        : { type: 'success', realm: 'offline', result: remote(this.value) };
    }
    callback?.();
    queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'success', id: command.id, result })));
  }
  close() { this.closed++; this.emit('close', 1000, 'offline test'); }
}

function load(overrides = {}) {
  const sandbox = {
    fs, path, dataPaths, redact, fileURLToPath: () => '/offline/auto_fixer.mjs',
    process: { argv: [], env: {} }, console, setTimeout, clearTimeout,
    AbortController, AbortSignal,
    execSync: () => { throw new Error('Offline fixture forbids process commands'); },
    fetch: () => { throw new Error('Offline fixture forbids CDP HTTP discovery'); },
    withBidiSession,
    decodeRemoteValue,
    checkWebDriverStatus: () => { throw new Error('Unexpected live status request'); },
    ...overrides,
  };
  const script = source.split('// --- standalone CLI:')[0].replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  vm.runInNewContext(`${script}\nthis.api = { detectAndDismissStallModals, getStallModalScript, createAutoFixer };`, sandbox);
  return sandbox.api;
}

async function fixture(t, { temporary = false } = {}) {
  const peer = new Peer();
  const bidi = new BidiClient({ _transport: peer });
  await bidi.connect();
  t.after(() => bidi.close());
  const sessionOptions = [];
  const api = load({ withBidiSession: (actualPort, options, fn) => {
    assert.equal(actualPort, port);
    sessionOptions.push(plain(options));
    return withBidiSession(actualPort, temporary
      ? { ...options, wsUrl: 'ws://offline/session/test', clientFactory: () => bidi }
      : { ...options, bidi }, fn);
  } });
  return { peer, bidi, api, sessionOptions };
}

await test('auto-fixer has no raw CDP transport or legacy Chromium plugin imports', () => {
  assert.doesNotMatch(source, /cdpEvaluateOverWebSocket|\/cdp\/json|Runtime\.evaluate|globalThis\.WebSocket|ws\.send/);
  assert.match(source, /import .*withBidiSession.*system1_runner\.mjs/);
  assert.match(source, /import .*checkWebDriverStatus.*cdp_readonly\.mjs/);
  assert.doesNotMatch(source, /ORCH_PATH|DSH_ORCHESTRATOR/);
  assert.match(source, /fleet_registry\.mjs/);
});

await test('default modal evaluator uses native BiDi, context, decoded values and host options', async t => {
  const { api, peer, bidi, sessionOptions } = await fixture(t);
  assert.deepEqual(plain(await api.detectAndDismissStallModals(port, { host: 'offline.test', timeoutMs: 50 })), detected);
  assert.deepEqual(peer.commands.map(c => c.method), ['browsingContext.getTree', 'script.evaluate']);
  assert.deepEqual(peer.commands[1].params, { expression: api.getStallModalScript(), target: { context: 'survey' }, awaitPromise: true });
  assert.equal(sessionOptions[0].host, 'offline.test');
  assert.equal(sessionOptions[0].timeoutMs, 50);
  assert.equal(peer.closed, 0, 'borrowed driver connection must remain open');
  assert.equal(bidi._pending.size, 0);
});

await test('object-form modal API selects the survey iframe rather than its dashboard', async t => {
  const { api, peer } = await fixture(t);
  peer.contexts = [{ context: 'dashboard', url: 'https://www.swagbucks.com/surveys', children: [
    { context: 'survey-frame', url: 'https://example.test/survey', children: [] },
  ] }];
  assert.deepEqual(plain(await api.detectAndDismissStallModals({ port })), detected);
  assert.equal(peer.commands.find(c => c.method === 'script.evaluate').params.target.context, 'survey-frame');
});

await test('temporary BiDi control connection closes after a successful evaluation', async t => {
  const { api, peer } = await fixture(t, { temporary: true });
  assert.deepEqual(plain(await api.detectAndDismissStallModals(port)), detected);
  assert.equal(peer.closed, 1);
});

await test('script exceptions and protocol errors preserve detected:false fallback', async t => {
  for (const failure of ['exception', 'protocolError']) {
    const { api, peer, bidi } = await fixture(t, { temporary: true });
    peer[failure] = true;
    assert.deepEqual(plain(await api.detectAndDismissStallModals(port)), { detected: false });
    assert.equal(peer.closed, 1);
    assert.equal(bidi._pending.size, 0);
  }
});

await test('modal evaluation timeout is bounded and closes the temporary connection', { timeout: 1000 }, async t => {
  const { api, peer, bidi } = await fixture(t, { temporary: true });
  peer.hang = true;
  assert.deepEqual(plain(await api.detectAndDismissStallModals(port, { timeoutMs: 10 })), { detected: false });
  assert.ok(peer.commands.some(c => c.method === 'script.evaluate'), 'exercise the actual native command timeout');
  assert.equal(peer.closed, 1);
  assert.equal(bidi._pending.size, 0);
});

await test('unavailable sessions and missing page contexts fail closed', async t => {
  const unavailable = load({ withBidiSession: async () => { throw new Error('No active geckodriver session'); } });
  assert.deepEqual(plain(await unavailable.detectAndDismissStallModals(port)), { detected: false });
  const { api, peer } = await fixture(t, { temporary: true });
  peer.contexts = [];
  assert.deepEqual(plain(await api.detectAndDismissStallModals(port)), { detected: false });
  assert.equal(peer.closed, 1);
  assert.ok(peer.commands.every(c => c.method === 'browsingContext.getTree'));
});

await test('primitive and negative BiDi values preserve the negative return shape', async t => {
  const { api, peer } = await fixture(t);
  for (const value of [null, false, 'not a modal', 1, { detected: false }]) {
    peer.value = value;
    assert.deepEqual(plain(await api.detectAndDismissStallModals(port)), { detected: false });
  }
});

await test('legacy injected evaluator and value envelopes retain their public behavior', async () => {
  const api = load({ withBidiSession: () => { throw new Error('Injected evaluator must bypass BiDi'); } });
  for (const value of [detected, { value: detected }, { result: { value: detected } }]) {
    const cdpEvaluate = async expression => {
      assert.equal(expression, api.getStallModalScript());
      return value;
    };
    assert.deepEqual(plain(await api.detectAndDismissStallModals(port, { cdpEvaluate })), detected);
    assert.deepEqual(plain(await api.detectAndDismissStallModals({ port, cdpEvaluate })), detected);
  }
  assert.deepEqual(plain(await api.detectAndDismissStallModals(port, { cdpEvaluate: async () => { throw new Error('offline'); } })), { detected: false });
});

await test('public fallback connects to an offline BiDi socket with the real session helpers', async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => server.once('listening', resolve));
  const offlinePort = server.address().port;
  assert.ok(offlinePort > 3017, 'ephemeral socket must not use any fleet port');
  const key = `BIDI_WS_URL_${offlinePort}`;
  const previous = process.env[key];
  process.env[key] = 'ws://container.invalid/session/offline';
  const requests = [];
  t.after(async () => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
    for (const socket of server.clients) socket.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  server.on('connection', (socket, request) => {
    assert.equal(request.url, '/cdp/session/offline', 'retain the BiDi proxy path, never use CDP discovery');
    socket.on('message', data => {
      const command = JSON.parse(data);
      requests.push(command);
      assert.ok(['browsingContext.getTree', 'script.evaluate'].includes(command.method));
      const result = command.method === 'browsingContext.getTree'
        ? { contexts: [{ context: 'offline-page', url: 'https://example.test/survey', children: [] }] }
        : { type: 'success', realm: 'offline', result: remote(detected) };
      socket.send(JSON.stringify({ type: 'success', id: command.id, result }));
    });
  });
  assert.deepEqual(await detectAndDismissStallModals(offlinePort, { timeoutMs: 1000 }), detected);
  assert.deepEqual(requests.map(c => c.method), ['browsingContext.getTree', 'script.evaluate']);
  assert.deepEqual(requests[1].params, { expression: getStallModalScript(), target: { context: 'offline-page' }, awaitPromise: true });
});

await test('default connectivity accepts busy WebDriver status without Chromium relaunch', async t => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'autofix-bidi-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  const api = load({ checkWebDriverStatus: async (actualPort, options) => {
    assert.equal(actualPort, 3013);
    assert.ok(options.timeoutMs > 0, 'status probes must be bounded');
    if (++calls === 1) throw new Error('temporarily unavailable');
    return { ready: false, message: 'Session already started' };
  } });
  const fixer = api.createAutoFixer({
    fleet: [{ port: 3013, container: 'offline-container' }], root,
    sleep: async () => {},
    detectAndDismissStallModals: async () => ({ detected: false }),
    probes: { isContainerRunning: async () => true, isPortAlive: () => true },
  });
  const result = await fixer.tick([]);
  assert.deepEqual(plain(result), { healthy: [], repaired: [3013], failed: [], cooldown: [] });
  assert.equal(calls, 2, 'status failure then bounded readiness retry, with a no-op relaunch hook');
});
