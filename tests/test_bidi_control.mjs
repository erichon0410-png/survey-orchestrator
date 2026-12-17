import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { BidiClient, decodeRemoteValue } from '../scripts/bidi_control.mjs';

// No network or browser: exercise the client's actual message/event handlers.
class FakeWebSocket extends EventEmitter {
  constructor(readyState = 1) {
    super();
    this.readyState = readyState;
    this.sent = [];
    this.sendError = null;
    this.callbackError = null;
    this.closed = false;
  }

  send(data, callback) {
    if (this.sendError) throw this.sendError;
    this.sent.push(JSON.parse(data));
    callback?.(this.callbackError);
  }

  respond(id, result) {
    this.emit('message', Buffer.from(JSON.stringify({ type: 'success', id, result })));
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.emit('close', 1000, Buffer.from('test close'));
  }
}

async function fixture(t) {
  const ws = new FakeWebSocket();
  const client = new BidiClient({ wsUrl: 'ws://fake', _transport: ws });
  t.after(() => client.close());
  assert.equal(await client.connect(), client);
  return { client, ws };
}

async function expectCommand(ws, promise, method, params, result = {}) {
  const sent = ws.sent.at(-1);
  assert.equal(sent.method, method);
  assert.deepEqual(sent.params, params);
  ws.respond(sent.id, result);
  return promise;
}

test('BidiClient exposes the complete CDP-surface method set', () => {
  const client = new BidiClient({ wsUrl: 'ws://fake' });
  for (const method of ['connect', 'bidi', 'targets', 'navigate', 'evaluate',
    'callFunction', 'click', 'pointerMove', 'type', 'screenshot', 'setCookie', 'close']) {
    assert.equal(typeof client[method], 'function', `missing method ${method}`);
  }
  assert.throws(() => client.bidi('session.status'), /Not connected/);
});

test('connect waits for open and does not duplicate listeners', async t => {
  const ws = new FakeWebSocket(0);
  const client = new BidiClient({ wsUrl: 'ws://fake', _transport: ws });
  t.after(() => client.close());
  const first = client.connect();
  const second = client.connect();
  assert.equal(client._connected, false);
  ws.readyState = 1;
  ws.emit('open');
  assert.equal(await first, client);
  assert.equal(await second, client);
  assert.equal(await client.connect(), client);
  assert.equal(ws.listenerCount('message'), 1);
});

for (const event of ['close', 'error']) {
  test(`connect rejects when the socket emits ${event} before open`, async () => {
    const ws = new FakeWebSocket(0);
    const client = new BidiClient({ wsUrl: 'ws://fake', _transport: ws });
    const connected = client.connect();
    const rejection = assert.rejects(connected, event === 'error' ? /handshake failed/ : /WebSocket closed/);
    if (event === 'error') ws.emit('error', new Error('handshake failed'));
    else ws.close();
    await rejection;
    assert.equal(client._connected, false);
    await client.close();
  });
}

test('bidi matches ids for out-of-order responses and ignores events/malformed messages', async t => {
  const { client, ws } = await fixture(t);
  const first = client.bidi('session.status');
  const second = client.bidi('browsingContext.getTree', {});
  const [a, b] = ws.sent;
  assert.deepEqual(a, { id: 1, method: 'session.status', params: {} });
  assert.equal(b.id, 2);
  ws.emit('message', 'not JSON');
  ws.emit('message', JSON.stringify({ type: 'event', method: 'log.entryAdded', params: {} }));
  ws.respond(999, {});
  assert.equal(client._pending.size, 2);
  ws.respond(b.id, { contexts: [{ context: 1 }] });
  ws.respond(a.id, { sessionId: 'test' });
  assert.equal((await first).result.sessionId, 'test');
  assert.deepEqual((await second).result.contexts, [{ context: 1 }]);
  assert.equal(client._pending.size, 0);
});

test('bidi rejects protocol errors and removes the request', async t => {
  const { client, ws } = await fixture(t);
  const pending = client.bidi('invalid.command', {});
  const rejection = assert.rejects(pending, /unknown command/);
  ws.emit('message', JSON.stringify({ type: 'error', id: ws.sent[0].id,
    error: 'unknown command', message: 'invalid.command' }));
  await rejection;
  assert.equal(client._pending.size, 0);
});

test('bidi times out and removes the pending entry', async t => {
  const { client, ws } = await fixture(t);
  await assert.rejects(client.bidi('session.status', {}, 5),
    { message: 'BiDi timeout: session.status (5ms)' });
  assert.equal(client._pending.size, 0);
  ws.respond(ws.sent[0].id, {}); // A late response cannot resurrect the request.
  assert.equal(client._pending.size, 0);
});

for (const mode of ['throw', 'callback']) {
  test(`bidi handles a ${mode} send error and clears its timer`, async t => {
    const { client, ws } = await fixture(t);
    const error = new Error(`${mode} send failure`);
    if (mode === 'throw') ws.sendError = error;
    else ws.callbackError = error;
    await assert.rejects(client.bidi('session.status', {}, 60_000), error);
    assert.equal(client._pending.size, 0);
  });
}

for (const event of ['close', 'error', 'client close']) {
  test(`${event} rejects every pending request and clears all timers`, async t => {
    const { client, ws } = await fixture(t);
    const pending = [client.bidi('session.status', {}, 60_000),
      client.bidi('browsingContext.getTree', {}, 60_000)];
    const expected = event === 'error' ? /socket failed/ :
      event === 'client close' ? /Client closed/ : /WebSocket closed/;
    const rejections = pending.map(promise => assert.rejects(promise, expected));
    if (event === 'error') ws.emit('error', new Error('socket failed'));
    else if (event === 'client close') await client.close();
    else ws.close();
    await Promise.all(rejections);
    assert.equal(client._pending.size, 0);
    assert.equal(client._connected, false);
    if (event === 'client close') assert.equal(ws.closed, true);
  });
}

test('targets requests browsingContext.getTree and returns contexts', async t => {
  const { client, ws } = await fixture(t);
  const contexts = [{ context: 1, children: [{ context: 2 }] }];
  assert.deepEqual(await expectCommand(ws, client.targets(),
    'browsingContext.getTree', {}, { contexts }), contexts);
});

test('navigate sends url and numeric context, not browsingContext', async t => {
  const { client, ws } = await fixture(t);
  const response = await expectCommand(ws, client.navigate('https://example.com', 1),
    'browsingContext.navigate', { url: 'https://example.com', context: 1 },
    { url: 'https://example.com/' });
  assert.equal(response.result.url, 'https://example.com/');
});

test('evaluate uses expression/target/awaitPromise and decodes the proven spike envelope', async t => {
  const { client, ws } = await fixture(t);
  assert.equal(await expectCommand(ws, client.evaluate('document.title', 1, false),
    'script.evaluate', { expression: 'document.title', target: { context: 1 }, awaitPromise: false },
    { type: 'success', realm: 'test', result: { type: 'string', value: 'Hello' } }), 'Hello');
});

test('evaluate unwraps an object RemoteValue with nested arrays and objects', async t => {
  const { client, ws } = await fixture(t);
  const remoteValue = { type: 'object', value: [
    ['title', { type: 'string', value: 'Hello' }],
    [{ type: 'string', value: 'items' }, { type: 'array', value: [
      { type: 'number', value: 42 },
      { type: 'object', value: [['enabled', { type: 'boolean', value: true }]] },
      { type: 'null' },
    ] }],
  ] };
  assert.deepEqual(await expectCommand(ws, client.evaluate('({title, items})', 1),
    'script.evaluate', { expression: '({title, items})', target: { context: 1 }, awaitPromise: true },
    { type: 'success', realm: 'test', result: remoteValue }),
  { title: 'Hello', items: [42, { enabled: true }, null] });
});

test('evaluate supports the direct RemoteValue shape in the plan fixtures', async t => {
  const { client, ws } = await fixture(t);
  assert.equal(await expectCommand(ws, client.evaluate('document.title', 1),
    'script.evaluate', { expression: 'document.title', target: { context: 1 }, awaitPromise: true },
    { type: 'string', value: 'Hello' }), 'Hello');
});

test('script exceptions reject rather than returning an undecoded envelope', async t => {
  const { client, ws } = await fixture(t);
  const evaluated = client.evaluate('throw new Error("page failed")', 1);
  const rejection = assert.rejects(evaluated, /page failed/);
  ws.respond(ws.sent.at(-1).id, { type: 'exception', realm: 'test',
    exceptionDetails: { text: 'Error: page failed' } });
  await rejection;
});

test('decodeRemoteValue handles record-shaped objects and primitive trees', () => {
  assert.deepEqual(decodeRemoteValue({ type: 'object', value: {
    title: { type: 'string', value: 'Hello' },
    values: { type: 'array', value: [{ type: 'undefined' }, { type: 'boolean', value: false }] },
  } }), { title: 'Hello', values: [undefined, false] });
  assert.equal(decodeRemoteValue(null), null);
  assert.equal(decodeRemoteValue(undefined), undefined);
  assert.equal(decodeRemoteValue(7), 7);
  assert.deepEqual(decodeRemoteValue({ type: 'object' }), {});
  assert.deepEqual(decodeRemoteValue({ type: 'array' }), []);
  assert.equal(decodeRemoteValue({ type: 'number', value: 'Infinity' }), Infinity);
  assert.ok(Number.isNaN(decodeRemoteValue({ type: 'number', value: 'NaN' })));
  assert.ok(Object.is(decodeRemoteValue({ type: 'number', value: '-0' }), -0));
  assert.deepEqual(decodeRemoteValue({ type: 'date', value: '2026-10-08T00:00:00.000Z' }),
    new Date('2026-10-08T00:00:00.000Z'));
  assert.deepEqual(decodeRemoteValue({ type: 'regexp', value: { pattern: 'hello', flags: 'i' } }), /hello/i);
});

test('decoding an own __proto__ property does not change the object prototype', () => {
  const decoded = decodeRemoteValue({ type: 'object', value: [
    ['__proto__', { type: 'object', value: [['polluted', { type: 'boolean', value: true }]] }],
  ] });
  assert.equal(Object.getPrototypeOf(decoded), Object.prototype);
  assert.ok(Object.hasOwn(decoded, '__proto__'));
  assert.equal(decoded.polluted, undefined);
});

test('callFunction sends functionDeclaration with LocalValue arguments and decodes', async t => {
  const { client, ws } = await fixture(t);
  const fn = '(value) => value';
  const args = [{ type: 'string', value: 'Hello' }];
  assert.equal(await expectCommand(ws, client.callFunction(fn, args, 1, false),
    'script.callFunction', { functionDeclaration: fn, arguments: args, target: { context: 1 }, awaitPromise: false },
    { type: 'success', realm: 'test', result: { type: 'string', value: 'Hello' } }), 'Hello');
});

test('click uses a pointer source and numeric left button actions', async t => {
  const { client, ws } = await fixture(t);
  await expectCommand(ws, client.click(10, 20, 1), 'input.performActions', {
    context: 1, actions: [{ id: 'p', type: 'pointer', actions: [
      { type: 'pointerMove', x: 10, y: 20 },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerUp', button: 0 },
    ] }],
  });
});

test('pointerMove moves only without pressing or releasing a button', async t => {
  const { client, ws } = await fixture(t);
  await expectCommand(ws, client.pointerMove(10, 20, 1), 'input.performActions', {
    context: 1, actions: [{ id: 'p', type: 'pointer',
      actions: [{ type: 'pointerMove', x: 10, y: 20 }] }],
  });
});

test('type uses keyDown/keyUp for complete Unicode code points', async t => {
  const { client, ws } = await fixture(t);
  await expectCommand(ws, client.type('A😀𠀀', 1), 'input.performActions', {
    context: 1, actions: [{ id: 'k', type: 'key', actions: [
      { type: 'keyDown', value: 'A' }, { type: 'keyUp', value: 'A' },
      { type: 'keyDown', value: '😀' }, { type: 'keyUp', value: '😀' },
      { type: 'keyDown', value: '𠀀' }, { type: 'keyUp', value: '𠀀' },
    ] }],
  });
});

test('screenshot returns result.data, not a top-level data property', async t => {
  const { client, ws } = await fixture(t);
  const captured = client.screenshot(1);
  assert.deepEqual(ws.sent.at(-1).params, { context: 1 });
  assert.equal(ws.sent.at(-1).method, 'browsingContext.captureScreenshot');
  ws.emit('message', JSON.stringify({ id: ws.sent.at(-1).id,
    data: 'wrong', result: { data: 'iVBORw0KGgo=' } }));
  assert.equal(await captured, 'iVBORw0KGgo=');
});

test('setCookie sends one cookie with a typed BytesValue without mutating the input', async t => {
  const { client, ws } = await fixture(t);
  const cookie = { name: 'session', value: 'abc', domain: 'example.com', path: '/',
    secure: true, httpOnly: true, expiry: 1900000000, sameSite: 'lax' };
  await expectCommand(ws, client.setCookie(cookie), 'storage.setCookie', {
    cookie: { ...cookie, value: { type: 'string', value: 'abc' } },
  });
  assert.equal(cookie.value, 'abc');
});

test('setCookie imports an array with separate commands and preserves typed values', async t => {
  const { client, ws } = await fixture(t);
  const cookies = [
    { name: 'first', value: 'abc', domain: 'example.com' },
    { name: 'second', value: { type: 'string', value: '' }, domain: 'example.com' },
  ];
  const imported = client.setCookie(cookies);
  // Observe the result before asserting so teardown cannot leave an unhandled rejection.
  const settled = imported.catch(() => {});
  t.after(() => settled);
  assert.deepEqual(ws.sent[0].params, {
    cookie: { ...cookies[0], value: { type: 'string', value: 'abc' } },
  });
  ws.respond(ws.sent[0].id, { partitionKey: {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ws.sent.length, 2);
  assert.equal(ws.sent[1].method, 'storage.setCookie');
  assert.deepEqual(ws.sent[1].params, { cookie: cookies[1] });
  ws.respond(ws.sent[1].id, { partitionKey: {} });
  assert.equal((await imported).length, 2);
  assert.equal(cookies[0].value, 'abc');
  const before = ws.sent.length;
  assert.deepEqual(await client.setCookie([]), []);
  assert.equal(ws.sent.length, before);
});

test('Camoufox s6 launches geckodriver with only HTTP port and browser binary flags', () => {
  const run = readFileSync(new URL('../docker/s6-rc.d/svc-camoufox/run', import.meta.url), 'utf8');
  const start = run.indexOf('/command/s6-setuidgid');
  assert.ok(start >= 0, 'svc-camoufox/run must launch geckodriver via s6-setuidgid');
  const line = run.slice(start).replace(/\\\n/g, ' ').split(/\n|&/)[0].trim();
  const command = line.split(/\s+/);
  assert.deepEqual(command, [
    '/command/s6-setuidgid', 'abc', '/usr/local/bin/geckodriver', '--port', '4444',
    '--binary', '/usr/local/bin/camoufox-browser',
  ]);
});

test('Camoufox viewer replaces nginx and retains the WebDriver proxy prefix contract', () => {
  const dockerfile = readFileSync(new URL('../docker/Dockerfile.camoufox', import.meta.url), 'utf8');
  const viewer = readFileSync(new URL('../docker/viewer_server.mjs', import.meta.url), 'utf8');
  assert.ok(dockerfile.includes('COPY docker/viewer_server.mjs /docker/viewer_server.mjs'));
  assert.ok(dockerfile.includes('rm -f /etc/s6-overlay/s6-rc.d/user/contents.d/svc-nginx'));
  assert.ok(viewer.includes("webdriverUrl = 'http://127.0.0.1:4444'"));
  assert.ok(viewer.includes('webdriver(req.url.slice(3),'));
});

test('Camoufox WebDriver proxy lets Node set the upstream Host including its port', () => {
  const viewer = readFileSync(new URL('../docker/viewer_server.mjs', import.meta.url), 'utf8');
  assert.ok(viewer.includes("'upgrade', 'host'"), 'the external Host is excluded from forwarded headers');
  assert.ok(viewer.includes('http.request(target, { method, headers: proxyHeaders(headers) }'));
  // The real upstream Host, body, path and status are exercised over HTTP in
  // test_viewer_server.mjs rather than tied to an unused nginx config template.
});
