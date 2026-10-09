import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import * as control from '../scripts/cdp_readonly.mjs';
import { checkBidiOnline } from '../scripts/fleet_status.mjs';

async function fixture(t, { listSupported = true, failures = 0 } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'webdriver-bootstrap-'));
  const sessionFile = path.join(directory, 'session.json');
  let session = null;
  const requests = [];
  const server = createServer(async (req, res) => {
    requests.push([req.method, req.url]);
    const reply = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ value })); };
    if (req.method === 'GET' && req.url === '/status') {
      if (failures-- > 0) return reply(503, { error: 'unavailable' });
      return reply(200, { ready: !session, message: 'geckodriver' });
    }
    if (req.method === 'GET' && req.url === '/sessions') return listSupported ? reply(200, session ? [session] : []) : reply(404, { error: 'unknown command' });
    if (req.method === 'GET' && req.url === '/session/test-session/url') return session?.sessionId === 'test-session' ? reply(200, 'about:blank') : reply(404, { error: 'invalid session id' });
    if (req.method === 'POST' && req.url === '/session') {
      let body = ''; for await (const chunk of req) body += chunk;
      assert.deepEqual(JSON.parse(body), { capabilities: { alwaysMatch: { browserName: 'firefox', pageLoadStrategy: 'eager', webSocketUrl: true } } });
      assert.equal(session, null, 'must not create two sessions');
      session = { sessionId: 'test-session', capabilities: { webSocketUrl: 'ws://localhost:9222/session/test-session' } };
      return reply(200, session);
    }
    if (req.method === 'DELETE' && req.url === '/session/test-session') { session = null; return reply(200, null); }
    return reply(404, { error: 'unknown command' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); fs.rmSync(directory, { recursive: true, force: true }); });
  return { requests, sessionFile, options: { webdriverUrl: `http://127.0.0.1:${server.address().port}`, sessionFile, timeoutMs: 1000, pollMs: 1 }, clearSession: () => { session = null; }, replaceSession: value => { session = value; } };
}

test('cold bootstrap polls HTTP readiness, creates one session, and publishes its URL', async t => {
  assert.equal(typeof control.bootstrapBidiSession, 'function');
  const f = await fixture(t, { failures: 1 });
  const session = await control.bootstrapBidiSession(3013, f.options);
  assert.equal(session.sessionId, 'test-session');
  assert.equal(session.webSocketUrl, 'ws://localhost:9222/session/test-session');
  assert.equal(f.requests.filter(([method]) => method === 'POST').length, 1);
  assert.deepEqual(f.requests.slice(0, 2), [['GET', '/status'], ['GET', '/status']]);
  assert.equal(JSON.parse(fs.readFileSync(f.sessionFile)).webSocketUrl, session.webSocketUrl);
  assert.equal(fs.statSync(f.sessionFile).mode & 0o777, 0o600);
  const resumed = await control.bootstrapBidiSession(3013, f.options);
  assert.equal(resumed.sessionId, session.sessionId);
  assert.equal(resumed.created, false);
  assert.equal(f.requests.filter(([method]) => method === 'POST').length, 1);
});

for (const listSupported of [true, false]) {
  test(`independent read-only discovery uses GET only (session list supported: ${listSupported})`, async t => {
    assert.equal(typeof control.discoverBidiSession, 'function');
    const f = await fixture(t, { listSupported });
    const session = await control.bootstrapBidiSession(3013, f.options);
    f.requests.length = 0;
    const discovered = await control.discoverBidiSession(3013, f.options);
    assert.equal(discovered.sessionId, session.sessionId);
    assert.equal(discovered.webSocketUrl, session.webSocketUrl);
    assert.ok(f.requests.some(([, url]) => url === '/sessions'));
    assert.ok(f.requests.every(([method]) => method === 'GET'));
    const bidi = await control.connectBidi(3013, { ...f.options, clientFactory: ({ wsUrl }) => ({
      wsUrl, async connect() {}, async close() {},
    }) });
    assert.equal(bidi.wsUrl, 'ws://127.0.0.1:3013/cdp/session/test-session');
    await bidi.close();
    assert.ok(f.requests.every(([method]) => method === 'GET'), 'reader must not delete the borrowed session');
    f.clearSession();
    assert.equal(await control.discoverBidiSession(3013, f.options), null, 'stale publication cannot override a ready driver');
  });
}

test('bootstrap reports exact HTTP readiness errors with a bounded timeout', async t => {
  assert.equal(typeof control.bootstrapBidiSession, 'function');
  const f = await fixture(t, { failures: 100 });
  await assert.rejects(control.bootstrapBidiSession(3013, { ...f.options, timeoutMs: 20, fetchFn: async () => ({ ok: false, status: 503, json: async () => ({ value: { error: "unavailable" } }) }) }), /geckodriver readiness timed out.*HTTP 503/);
  assert.ok(f.requests.every(([method]) => method === 'GET'));
});


test('independent status and read-only capture discover a published session without environment URLs', async t => {
  const saved = [process.env.BIDI_WS_URL, process.env.BIDI_WS_URL_3013];
  delete process.env.BIDI_WS_URL; delete process.env.BIDI_WS_URL_3013;
  t.after(() => {
    for (const [i, key] of ['BIDI_WS_URL', 'BIDI_WS_URL_3013'].entries()) {
      if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i];
    }
  });
  const f = await fixture(t, { listSupported: false });
  await control.bootstrapBidiSession(3013, f.options);
  f.requests.length = 0;
  const options = { ...f.options, clientFactory: ({ wsUrl }) => ({
    wsUrl, async connect() {}, async close() {},
    async bidi(method) { assert.equal(method, 'session.status'); return { result: { ready: false } }; },
    async targets() { return [{ context: 'page', parent: null, url: 'https://example.com/' }]; },
    async screenshot() { return 'png'; },
    async evaluate() { return { title: 'Test', url: 'https://example.com/', text: 'Dashboard' }; },
  }) };
  assert.equal(await checkBidiOnline(3013, options), true);
  const result = await control.readContainer({ port: 3013, ...options });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'Dashboard');
  assert.ok(f.requests.some(([, route]) => route === '/status'));
  assert.ok(f.requests.some(([, route]) => route === '/sessions'));
  assert.ok(f.requests.some(([, route]) => route === '/session/test-session/url'));
  assert.ok(f.requests.every(([method]) => method === 'GET'));
});

test('stale published session is rejected when geckodriver has a different active session', async t => {
  const f = await fixture(t, { listSupported: false });
  await control.bootstrapBidiSession(3013, f.options);
  f.replaceSession({ sessionId: 'different', capabilities: {} });
  f.requests.length = 0;
  assert.equal(await control.discoverBidiSession(3013, f.options), null);
  await assert.rejects(control.bootstrapBidiSession(3013, f.options), /busy but no session can be discovered/);
  assert.ok(f.requests.every(([method]) => method === 'GET'));
});

test('driver adopts the bootstrapped session and releases it exactly once on close', async t => {
  const f = await fixture(t, { listSupported: false });
  const session = await control.bootstrapBidiSession(3013, f.options);
  const client = await control.connectBidi(3013, { ...f.options, wsUrl: session.webSocketUrl,
    ownedSessionId: session.sessionId, clientFactory: () => ({ async connect() {}, async close() {} }),
  });
  await client.close(); await client.close();
  assert.equal(f.requests.filter(([method]) => method === 'POST').length, 1);
  assert.equal(f.requests.filter(([method]) => method === 'DELETE').length, 1);
  assert.equal(fs.existsSync(f.sessionFile), false);
});

test('HTTP bootstrap deletes its newly created session when New Session omitted webSocketUrl', async () => {
  const requests = [];
  await assert.rejects(control.bootstrapBidiSession(3013, { sessionFile: null,
    fetchFn: async (url, options) => {
      requests.push(options.method);
      return { ok: true, json: async () => ({ value: options.method === 'GET' ? { ready: true } : { sessionId: 'malformed' } }) };
    },
  }), /missing sessionId or webSocketUrl/);
  assert.deepEqual(requests, ['GET', 'POST', 'DELETE']);
});
