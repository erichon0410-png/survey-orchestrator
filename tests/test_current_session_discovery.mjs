import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createViewerServer } from '../docker/viewer_server.mjs';
import { connectBidi, discoverBidiSession } from '../scripts/cdp_readonly.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1uoAAAAASUVORK5CYII=', 'base64');

async function listen(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t) {
  const state = { sessionId: null, requests: [] };
  const driver = http.createServer(async (req, res) => {
    for await (const _ of req) { /* Drain request bodies. */ }
    state.requests.push([req.method, req.url]);
    const json = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ value }));
    };
    if (req.url === '/status') return json(200, { ready: !state.sessionId });
    if (req.method === 'POST' && req.url === '/session') {
      assert.equal(state.sessionId, null, 'must not replace the active session');
      state.sessionId = 'tracked-session';
      return json(200, { sessionId: state.sessionId, capabilities: { webSocketUrl: 'ws://127.0.0.1:9222/session/tracked-session' } });
    }
    if (state.sessionId && req.url === `/session/${state.sessionId}` && req.method === 'DELETE') {
      state.sessionId = null;
      return json(200, null);
    }
    if (state.sessionId && req.url === `/session/${state.sessionId}/screenshot`) return json(200, PNG.toString('base64'));
    if (state.sessionId && req.url === `/session/${state.sessionId}/url`) return json(200, 'about:blank');
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('HTTP method not allowed');
  });
  const webdriverUrl = await listen(driver, t);
  const viewer = createViewerServer({ webdriverUrl });
  const url = await listen(viewer, t);
  return { state, url, port: viewer.address().port, webdriverUrl };
}

async function createSession(url) {
  const response = await fetch(`${url}/wd/session`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ capabilities: { alwaysMatch: { webSocketUrl: true } } }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).value.sessionId;
}

test('current-session is read-only and reports no session without contacting geckodriver', async t => {
  const { url, state } = await fixture(t);
  const response = await fetch(`${url}/wd/current-session`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { sessionId: null });
  assert.deepEqual(state.requests, []);
});

test('current-session exposes proxied sessions using the public host and clears after deletion', async t => {
  const { url, state } = await fixture(t);
  const sessionId = await createSession(url);
  const priorRequests = state.requests.length;
  // Node fetch controls Host itself; use HTTP directly to model Docker's public Host.
  const current = await new Promise((resolve, reject) => {
    http.get(`${url}/wd/current-session`, { headers: { Host: '127.0.0.1:3014' } }, async response => {
      try {
        assert.equal(response.statusCode, 200);
        let body = '';
        for await (const chunk of response) body += chunk;
        resolve(JSON.parse(body));
      } catch (error) { reject(error); }
    }).on('error', reject);
  });
  assert.deepEqual(current, { sessionId, webSocketUrl: `ws://127.0.0.1:3014/wd/session/${sessionId}` });
  assert.equal(state.requests.length, priorRequests);
  const shot = await fetch(`${url}/screenshot`);
  assert.equal(shot.status, 200);
  assert.deepEqual(Buffer.from(await shot.arrayBuffer()), PNG);
  assert.equal((await fetch(`${url}/wd/session/${sessionId}`, { method: 'DELETE' })).status, 200);
  assert.deepEqual(await (await fetch(`${url}/wd/current-session`)).json(), { sessionId: null });
});

test('current-session exposes sessions created by screenshot polling', async t => {
  const { url } = await fixture(t);
  assert.equal((await fetch(`${url}/screenshot`)).status, 200);
  assert.deepEqual(await (await fetch(`${url}/wd/current-session`)).json(), {
    sessionId: 'tracked-session', webSocketUrl: `${url.replace(/^http/, 'ws')}/wd/session/tracked-session`,
  });
});

test('discovery reuses the viewer session after native plain-text 405 session-list response', async t => {
  const { url, port, state } = await fixture(t);
  const sessionId = await createSession(url);
  state.requests.length = 0;
  assert.deepEqual(await discoverBidiSession(port, { sessionFile: null }), {
    sessionId, webSocketUrl: `ws://127.0.0.1:${port}/wd/session/${sessionId}`, created: false,
  });
  assert.deepEqual(state.requests, [['GET', '/status'], ['GET', '/sessions']]);
});

test('persistent connection strips the discovery /wd prefix and never creates or deletes a session', async t => {
  const { url, port, state } = await fixture(t);
  await createSession(url);
  state.requests.length = 0;
  const client = await connectBidi(port, { persistent: true, sessionFile: null,
    clientFactory: ({ wsUrl }) => ({ wsUrl, async connect() {}, async close() {} }),
  });
  assert.equal(client.wsUrl, `ws://127.0.0.1:${port}/cdp/session/tracked-session`);
  await client.close();
  assert.ok(state.requests.every(([method]) => method === 'GET'));
});

test('session-file discovery remains a fallback when the viewer endpoint is unavailable', async t => {
  const { url, port, webdriverUrl, state } = await fixture(t);
  await createSession(url);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'current-session-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sessionFile = path.join(directory, 'session.json');
  const published = { port, webdriverUrl, sessionId: state.sessionId, webSocketUrl: 'ws://localhost:9222/session/tracked-session' };
  fs.writeFileSync(sessionFile, JSON.stringify(published));
  state.requests.length = 0;
  assert.deepEqual(await discoverBidiSession(port, { webdriverUrl, sessionFile }), {
    sessionId: published.sessionId, webSocketUrl: published.webSocketUrl, created: false,
  });
  assert.ok(state.requests.some(([, route]) => route === '/current-session'));
  assert.ok(state.requests.some(([, route]) => route === '/session/tracked-session/url'));
  assert.ok(state.requests.every(([method]) => method === 'GET'));
});

test('invalid viewer session ids do not bypass session-file validation', async () => {
  for (const sessionId of [null, '', 42, {}]) {
    const requests = [];
    const fetchFn = async (url, options) => {
      requests.push(options.method);
      const route = new URL(url).pathname;
      if (route.endsWith('/status')) return new Response(JSON.stringify({ value: { ready: false } }));
      if (route.endsWith('/sessions')) return new Response('HTTP method not allowed', { status: 405 });
      assert.ok(route.endsWith('/current-session'));
      return new Response(JSON.stringify({ sessionId }));
    };
    assert.equal(await discoverBidiSession(3014, { fetchFn, sessionFile: null }), null);
    assert.ok(requests.every(method => method === 'GET'));
  }
});

test('legacy discovery still reports authentication failures rather than treating them as unsupported routes', async () => {
  await assert.rejects(discoverBidiSession(3014, { status: { ready: false }, sessionFile: null,
    fetchFn: async () => new Response('Unauthorized', { status: 401 }),
  }), /HTTP 401/);
});
