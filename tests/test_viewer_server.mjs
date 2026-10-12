import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';

const viewerModule = new URL('../docker/viewer_server.mjs', import.meta.url);
// A valid 1x1 PNG fixture. Production responses must come from WebDriver.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1uoAAAAASUVORK5CYII=', 'base64');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, options = {}) {
  assert.ok(existsSync(viewerModule), 'dependency-free viewer implementation must exist');
  const { createViewerServer } = await import(viewerModule);
  const state = { requests: [], creates: 0, session: null, notReady: false, expire: false, failShot: false, malformed: false, hang: false };
  const driver = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    state.requests.push({ method: req.method, url: req.url, body, headers: req.headers });
    const json = (code, value) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'X-Driver': 'gecko' });
      res.end(JSON.stringify({ value }));
    };
    if (state.hang) return;
    if (state.notReady) return json(503, { error: 'session not created', message: 'starting' });
    if (req.url === '/status') return json(200, {
      ready: !state.session, message: state.session ? 'Session already started' : '',
      ...(state.statusSessionId ? { sessionId: state.session } : {}),
    });
    if (req.url === '/sessions') {
      if (state.sessionsUnsupported) { res.writeHead(405); res.end('HTTP method not allowed'); return; }
      return json(200, state.session ? [{ id: state.session }] : []);
    }
    if (req.method === 'POST' && req.url === '/session') {
      if (state.session) return json(500, { error: 'session not created', message: 'Maximum number of active sessions' });
      state.creates++;
      await new Promise(resolve => setTimeout(resolve, 10));
      state.session = `session-${state.creates}`;
      return json(200, { sessionId: state.session, capabilities: { webSocketUrl: 'ws://127.0.0.1:9222/session' } });
    }
    const match = req.url.match(/^\/session\/([^/?]+)(.*)$/);
    if (match) {
      if (state.expire) { state.expire = false; state.session = null; }
      if (match[1] !== state.session) return json(404, { error: 'invalid session id', message: 'expired' });
      if (req.method === 'DELETE' && !match[2]) { state.session = null; return json(200, null); }
      if (match[2] === '/screenshot') {
        if (state.failShot) return json(500, { error: 'unknown error', message: 'capture failed' });
        if (state.malformed) { res.end('not-json'); return; }
        return json(200, PNG.toString('base64'));
      }
      if (req.method === 'POST') return json(201, { received: body, query: req.url });
      return json(200, 'about:blank');
    }
    return json(404, { error: 'unknown command' });
  });
  const webdriverUrl = await listen(driver);
  state.webdriverHost = new URL(webdriverUrl).host;
  const viewer = createViewerServer({ webdriverUrl, firefoxProfile: '/config/test-profile', timeoutMs: 1000, ...options });
  const url = await listen(viewer);
  t.after(async () => {
    viewer.closeAllConnections();
    driver.closeAllConnections();
    await Promise.all([new Promise(resolve => viewer.close(resolve)), new Promise(resolve => driver.close(resolve))]);
  });
  return { url, viewer, driver, state };
}

async function screenshot(url) {
  const response = await fetch(`${url}/screenshot?t=${Date.now()}`);
  return { response, data: Buffer.from(await response.arrayBuffer()) };
}

test('HTML viewer centers an image on a dark background and polls every 800ms', async t => {
  const { url, state } = await fixture(t);
  const response = await fetch(`${url}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  const html = await response.text();
  assert.match(html, /<img\b/);
  assert.match(html, /800/);
  assert.match(html, /\/screenshot/);
  assert.match(html, /background:\s*#(?:111|0[0-9a-f])/);
  assert.match(html, /(?:place-items:\s*center|align-items:\s*center)/);
  assert.equal(state.requests.length, 0, 'opening viewer HTML alone does not create a session');
});

test('screenshot adopts a pre-existing session without creating or navigating', async t => {
  const { url, state } = await fixture(t);
  state.session = 'survey-session'; // Created directly at geckodriver, not via the viewer.
  const shot = await screenshot(url);
  assert.equal(shot.response.status, 200);
  assert.deepEqual(shot.data, PNG);
  assert.equal(state.creates, 0);
  assert.deepEqual(state.requests.map(req => `${req.method} ${req.url}`), [
    'GET /status', 'GET /sessions', 'GET /session/survey-session/screenshot',
  ]);
});

test('viewer startup and status checks leave geckodriver available to the survey loop', async t => {
  const { url, state } = await fixture(t);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(state.requests, []);
  const status = await fetch(`${url}/wd/status`);
  assert.equal((await status.json()).value.ready, true);
  assert.equal(state.creates, 0);
  assert.deepEqual(state.requests.map(req => `${req.method} ${req.url}`), ['GET /status']);
});

test('status-published session ids can be adopted without legacy sessions discovery', async t => {
  const { url, state } = await fixture(t);
  state.session = 'survey-session';
  state.statusSessionId = true;
  state.sessionsUnsupported = true;
  assert.deepEqual((await screenshot(url)).data, PNG);
  assert.equal(state.creates, 0);
  assert.deepEqual(state.requests.map(req => `${req.method} ${req.url}`), [
    'GET /status', 'GET /session/survey-session/screenshot',
  ]);
});

test('expired adopted sessions are replaced and only the replacement is navigated', async t => {
  const { url, state } = await fixture(t);
  state.session = 'survey-session';
  state.expire = true;
  const shot = await screenshot(url);
  assert.equal(shot.response.status, 200);
  assert.deepEqual(shot.data, PNG);
  assert.equal(state.creates, 1);
  const navigations = state.requests.filter(req => req.method === 'POST' && req.url.endsWith('/url'));
  assert.deepEqual(navigations.map(req => req.url), ['/session/session-1/url']);
});

test('undiscoverable active sessions are not overwritten or competed with', async t => {
  const { url, state } = await fixture(t);
  state.session = 'unknown-survey-session';
  state.sessionsUnsupported = true;
  assert.equal((await screenshot(url)).response.status, 503);
  assert.equal(state.creates, 0);
  assert.ok(state.requests.every(req => req.method === 'GET'));
  assert.equal(state.session, 'unknown-survey-session');
});

test('concurrent screenshot polling creates exactly one BiDi-enabled session and returns PNG', async t => {
  const { url, state } = await fixture(t);
  const shots = await Promise.all(Array.from({ length: 8 }, () => screenshot(url)));
  for (const { response, data } of shots) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.deepEqual(data, PNG);
  }
  assert.equal(state.creates, 1);
  const capabilities = JSON.parse(state.requests.find(req => req.method === 'POST').body).capabilities.alwaysMatch;
  assert.equal(capabilities.webSocketUrl, true);
  assert.equal(capabilities.browserName, 'firefox');
  assert.deepEqual(capabilities['moz:firefoxOptions'].args, ['-profile', '/config/test-profile']);
});

test('viewer-created sessions navigate to a visible page before the first screenshot', async t => {
  const { url, state } = await fixture(t);
  assert.equal((await screenshot(url)).response.status, 200);
  const navigation = state.requests.find(req => req.method === 'POST' && req.url === '/session/session-1/url');
  assert.ok(navigation, 'new session must navigate away from about:blank');
  const startPage = JSON.parse(navigation.body).url;
  assert.ok(startPage.startsWith('data:text/html;charset=utf-8,'), 'startup page must be built in and UTF-8');
  const html = decodeURIComponent(startPage.slice('data:text/html;charset=utf-8,'.length));
  assert.match(html, /Camoufox Ready/);
  assert.match(html, /Browser active — waiting for survey navigation/);
  assert.match(html, /background:\s*#1a1a2e/);
  assert.deepEqual(state.requests.map(req => `${req.method} ${req.url}`), [
    'GET /status', 'POST /session', 'POST /session/session-1/url', 'GET /session/session-1/screenshot',
  ]);
  await screenshot(url);
  assert.equal(state.requests.filter(req => req.method === 'POST' && req.url.endsWith('/url')).length, 1,
    'later screenshots must not reset survey navigation');
});

test('expired screenshot sessions are recreated once even with concurrent polling', async t => {
  const { url, state } = await fixture(t);
  assert.equal((await screenshot(url)).response.status, 200);
  state.expire = true;
  const shots = await Promise.all([screenshot(url), screenshot(url), screenshot(url)]);
  for (const shot of shots) assert.deepEqual(shot.data, PNG);
  assert.equal(state.creates, 2);
  const navigations = state.requests.filter(req => req.method === 'POST' && req.url.endsWith('/url'));
  assert.deepEqual(navigations.map(req => req.url), ['/session/session-1/url', '/session/session-2/url']);
  assert.equal(navigations[1].body, navigations[0].body, 'replacement session must load the same startup page');
  const replacementNavigation = state.requests.indexOf(navigations[1]);
  const replacementScreenshot = state.requests.findIndex(req => req.url === '/session/session-2/screenshot');
  assert.ok(replacementNavigation < replacementScreenshot, 'replacement must navigate before capture');
});

test('wd proxy preserves methods, body, query, status, headers and adopts/deletes client sessions', async t => {
  const { url, state } = await fixture(t);
  state.sessionsUnsupported = true; // Native geckodriver returns a plain-text 405 here.
  const status = await fetch(`${url}/wd/status`);
  assert.equal((await status.json()).value.ready, true);
  const created = await fetch(`${url}/wd/session`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ capabilities: { alwaysMatch: { webSocketUrl: true } } }),
  });
  assert.equal(created.status, 200);
  const id = (await created.json()).value.sessionId;
  assert.equal((await screenshot(url)).response.status, 200);
  assert.equal(state.creates, 1, 'viewer uses the externally proxied session');
  const body = JSON.stringify({ url: 'https://example.test/' });
  const navigation = await fetch(`${url}/wd/session/${id}/url?x=1`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Test': 'forwarded' }, body,
  });
  assert.equal(navigation.status, 201);
  assert.equal(navigation.headers.get('x-driver'), 'gecko');
  assert.deepEqual((await navigation.json()).value, { received: body, query: `/session/${id}/url?x=1` });
  assert.equal(state.requests.at(-1).headers['x-test'], 'forwarded');
  assert.equal(state.requests.at(-1).headers.host, state.webdriverHost, 'Node sends the backend Host including port, not the public viewer Host');
  const deleted = await fetch(`${url}/wd/session/${id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.equal((await screenshot(url)).response.status, 200);
  assert.equal(state.creates, 2);
  assert.ok(state.requests.every(req => !req.url.startsWith('/wd/')), 'strip nginx-compatible public /wd prefix for native geckodriver');
});

test('unavailable or not-ready geckodriver returns 503 and polling recovers', async t => {
  const { url, driver, state } = await fixture(t);
  state.notReady = true;
  assert.equal((await screenshot(url)).response.status, 503);
  state.notReady = false;
  assert.equal((await screenshot(url)).response.status, 200);
  driver.closeAllConnections();
  await new Promise(resolve => driver.close(resolve));
  assert.equal((await screenshot(url)).response.status, 503);
  assert.equal((await fetch(`${url}/wd/status`)).status, 503);
  assert.equal((await fetch(`${url}/`)).status, 200);
});

test('screenshot errors do not launch replacement sessions unless the id expired', async t => {
  const { url, state } = await fixture(t);
  await screenshot(url);
  state.failShot = true;
  assert.equal((await screenshot(url)).response.status, 503);
  state.failShot = false;
  state.malformed = true;
  assert.equal((await screenshot(url)).response.status, 503);
  state.malformed = false;
  assert.equal((await screenshot(url)).response.status, 200);
  assert.equal(state.creates, 1);
});

test('stalled upstream times out instead of hanging screenshot or wd requests', async t => {
  const { url, state } = await fixture(t, { timeoutMs: 40 });
  state.hang = true;
  assert.equal((await screenshot(url)).response.status, 503);
  assert.equal((await fetch(`${url}/wd/status`)).status, 503);
});

test('unknown routes do not expose the backend and non-GET viewer requests are rejected', async t => {
  const { url, state } = await fixture(t);
  assert.equal((await fetch(`${url}/other`)).status, 404);
  assert.equal((await fetch(`${url}/screenshot`, { method: 'POST' })).status, 405);
  assert.equal(state.requests.length, 0);
});

test('viewer retains the existing /cdp BiDi WebSocket upgrade tunnel without dependencies', async t => {
  const upgraded = [];
  const bidi = http.createServer();
  let upstreamPath;
  bidi.on('upgrade', (req, socket, head) => {
    upstreamPath = req.url;
    upgraded.push(socket);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    if (head.length) socket.write(head);
    socket.on('data', data => socket.write(data));
    socket.on('error', () => {});
  });
  const bidiUrl = await listen(bidi);
  t.after(async () => {
    for (const socket of upgraded) socket.destroy();
    await new Promise(resolve => bidi.close(resolve));
  });
  const { url } = await fixture(t, { bidiUrl });
  const request = http.request(`${url}/cdp/session/socket?token=1`, {
    headers: { Connection: 'Upgrade', Upgrade: 'websocket' },
  });
  const upgrade = once(request, 'upgrade');
  request.end();
  const [response, socket] = await upgrade;
  t.after(() => socket.destroy());
  assert.equal(response.statusCode, 101);
  assert.equal(upstreamPath, '/session/socket?token=1');
  const echoed = once(socket, 'data');
  socket.write('BiDi tunnel payload');
  assert.equal((await echoed)[0].toString(), 'BiDi tunnel payload');
  socket.destroy();
});

test('Camoufox image registers a complete viewer service and disables inherited nginx only', () => {
  const root = new URL('../docker/', import.meta.url);
  assert.ok(existsSync(new URL('viewer_server.mjs', root)), 'viewer server file exists');
  assert.equal(readFileSync(new URL('s6-rc.d/svc-viewer/type', root), 'utf8'), 'longrun\n');
  assert.equal(readFileSync(new URL('s6-rc.d/svc-viewer/run', root), 'utf8'), '#!/usr/bin/with-contenv bash\nset -e\nexec /command/s6-setuidgid abc node /docker/viewer_server.mjs\n');
  assert.ok(existsSync(new URL('s6-rc.d/user/contents.d/svc-viewer', root)));
  assert.ok(!existsSync(new URL('s6-rc.d/user/contents.d/svc-nginx', root)));
  const dockerfile = readFileSync(new URL('Dockerfile.camoufox', root), 'utf8');
  assert.match(dockerfile, /COPY docker\/viewer_server\.mjs \/docker\/viewer_server\.mjs/);
  assert.match(dockerfile, /COPY docker\/s6-rc\.d\/svc-viewer \/etc\/s6-overlay\/s6-rc\.d\/svc-viewer/);
  assert.match(dockerfile, /rm -f \/etc\/s6-overlay\/s6-rc\.d\/user\/contents\.d\/svc-nginx/);
  assert.ok(dockerfile.includes('/etc/s6-overlay/s6-rc.d/*/dependencies.d/svc-nginx'), 'inherited reverse dependencies must not activate nginx');
});
