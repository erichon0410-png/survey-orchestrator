// Raw WebDriver HTTP -> BiDi WebSocket. No Playwright wrapper or fleet access.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import WebSocket from 'ws';

const base = 'http://127.0.0.1:4444';
const args = ['--host', '127.0.0.1', '--port', '4444', '--websocket-port', '9222', '--binary', process.env.CAMOUFOX_BIN || '/root/.cache/camoufox/browsers/official/156.0.1-beta.36-72637885/camoufox-bin', '--log', 'debug'];
console.log('GECKODRIVER_COMMAND', ['geckodriver', ...args].join(' '));
const gecko = spawn('geckodriver', args, { stdio: ['ignore', 'pipe', 'pipe'] });
gecko.stdout.on('data', data => process.stdout.write(data));
gecko.stderr.on('data', data => process.stderr.write(data));
let spawnError;
gecko.on('error', error => { spawnError = error; });
let sessionId, ws, nextId = 1;
const pending = new Map();
const overallTimer = setTimeout(() => {
  console.error('SPIKE_FAILED: overall 180s timeout');
  gecko.kill('SIGTERM'); process.exit(1);
}, 180_000);
function failPending(error) {
  for (const handler of pending.values()) { clearTimeout(handler.timer); handler.reject(error); }
  pending.clear();
}
function bidi(method, params) {
  const id = nextId++;
  const request = { id, method, params };
  console.log('BIDI_REQUEST', JSON.stringify(request));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method}: 45s timeout`)); }, 45_000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify(request), error => { if (error) { clearTimeout(timer); pending.delete(id); reject(error); } });
  });
}
try {
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (spawnError) throw spawnError;
    if (gecko.exitCode !== null) throw new Error(`geckodriver exited: ${gecko.exitCode}`);
    try {
      const response = await fetch(`${base}/status`, { signal: AbortSignal.timeout(1_000) });
      ready = response.ok && (await response.json()).value.ready;
      if (ready) break;
    } catch { /* Startup polling only; no failed handshake retries. */ }
    await delay(100);
  }
  assert.ok(ready, 'geckodriver HTTP readiness timeout');
  const request = { capabilities: { alwaysMatch: {
    browserName: 'firefox', platformName: 'linux', webSocketUrl: true,
    'se:biDi': true, 'moz:firefoxOptions': { args: ['-headless'] },
  } } };
  console.log('SESSION_REQUEST', JSON.stringify(request));
  const response = await fetch(`${base}/session`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request), signal: AbortSignal.timeout(120_000),
  });
  const raw = await response.text();
  console.log('SESSION_HTTP_STATUS', response.status);
  console.log('SESSION_RESPONSE_RAW', raw);
  assert.ok(response.ok, `New Session failed: ${raw}`);
  const session = JSON.parse(raw);
  sessionId = session.value.sessionId;
  // W3C response nests returned capabilities beneath value.capabilities.
  const url = session.value.capabilities?.webSocketUrl;
  assert.equal(typeof url, 'string', `No usable value.capabilities.webSocketUrl: ${raw}`);
  console.log('BIDI_WEBSOCKET_URL', url);
  ws = new WebSocket(url, { handshakeTimeout: 15_000 });
  ws.on('upgrade', response => console.log('WEBSOCKET_UPGRADE_STATUS', response.statusCode));
  ws.on('message', data => {
    const message = JSON.parse(data.toString());
    console.log('BIDI_RESPONSE', JSON.stringify(message));
    const handler = pending.get(message.id);
    if (!handler) return;
    pending.delete(message.id); clearTimeout(handler.timer);
    if (message.type === 'error') handler.reject(new Error(JSON.stringify(message)));
    else handler.resolve(message.result);
  });
  ws.on('error', failPending);
  ws.on('close', (code, reason) => failPending(new Error(`BiDi socket closed ${code}: ${reason}`)));
  await once(ws, 'open');
  console.log('BIDI_HANDSHAKE_OK');
  // Headless Firefox: creating a fresh tab (type:'tab') can hang while the initial
  // about:blank window is discarded. Use the existing initial context from getTree.
  const tree = await bidi('browsingContext.getTree', {});
  // Headless Firefox exposes a single top-level (window) context with no tab children;
  // that root context is itself navigable. Prefer a child tab if one exists, else the root.
  const root = tree.contexts?.[0];
  const ctx = root?.children?.[0]?.context ?? root?.context;
  assert.equal(typeof ctx, 'string', `No initial browsing context in tree: ${JSON.stringify(tree)}`);
  console.log('USING_INITIAL_CONTEXT', ctx);
  const nav = await bidi('browsingContext.navigate', { context: ctx, url: 'https://example.com', wait: 'complete' });
  assert.equal(nav.url, 'https://example.com/');
  const evaluated = await bidi('script.evaluate', { expression: 'document.title', target: { context: ctx }, awaitPromise: false });
  assert.equal(evaluated.type, 'success');
  assert.equal(evaluated.result.type, 'string');
  assert.equal(evaluated.result.value, 'Example Domain');
  console.log('SPIKE OK title=', JSON.stringify(evaluated.result.value));
} catch (error) {
  console.error('SPIKE_FAILED:', error.stack || String(error)); process.exitCode = 1;
} finally {
  if (ws) ws.terminate();
  failPending(new Error('Spike cleanup'));
  if (sessionId) {
    try {
      const response = await fetch(`${base}/session/${sessionId}`, { method: 'DELETE', signal: AbortSignal.timeout(10_000) });
      console.log('SESSION_DELETE_STATUS', response.status);
      assert.equal(response.status, 200);
    } catch (error) { console.error('SESSION_DELETE_ERROR', error.message); process.exitCode = 1; }
  }
  const exited = once(gecko, 'exit').catch(() => {});
  gecko.kill('SIGTERM');
  await Promise.race([exited, delay(3_000)]);
  if (gecko.exitCode === null) gecko.kill('SIGKILL');
  clearTimeout(overallTimer);
}
