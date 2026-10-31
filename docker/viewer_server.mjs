import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const START_PAGE = 'data:text/html;charset=utf-8,<html><body style="background:%231a1a2e;color:%23eee;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;font-family:sans-serif"><div style="text-align:center"><h1 style="margin:0 0 8px">Camoufox Ready</h1><p style="color:%23888;margin:0">Browser active — waiting for survey navigation</p></div></body></html>';

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Camoufox live browser</title>
<style>
html, body { margin: 0; min-height: 100%; background: #111; color: #ccc; font-family: sans-serif; }
body { min-height: 100vh; display: grid; place-items: center; }
img { max-width: 100%; max-height: 100vh; object-fit: contain; }
#status { position: fixed; bottom: 8px; left: 12px; font-size: 12px; }
</style>
</head>
<body>
<img id="browser" alt="Live Camoufox browser"><span id="status">Connecting to browser…</span>
<script>
const image = document.getElementById('browser');
const status = document.getElementById('status');
let currentUrl;
async function poll() {
  try {
    const response = await fetch('/screenshot?t=' + Date.now(), { cache: 'no-store' });
    if (response.ok) {
      const nextUrl = URL.createObjectURL(await response.blob());
      image.src = nextUrl;
      if (currentUrl) URL.revokeObjectURL(currentUrl);
      currentUrl = nextUrl;
      status.textContent = '';
    } else {
      status.textContent = 'Updating screenshot…';
    }
  } catch (error) {
    status.textContent = 'Updating screenshot…';
  } finally {
    setTimeout(poll, 800);
  }
}
poll();
</script>
</body>
</html>`;

// Strip hop-by-hop headers, including any names nominated by Connection.
function proxyHeaders(headers) {
  const excluded = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade', 'host']);
  for (const name of String(headers.connection || '').split(',')) excluded.add(name.trim().toLowerCase());
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !excluded.has(name.toLowerCase())));
}

function driverRequest(base, path, { method = 'GET', headers = {}, body, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(base);
    target.pathname = path.split('?')[0];
    target.search = path.includes('?') ? path.slice(path.indexOf('?')) : '';
    const request = http.request(target, { method, headers: proxyHeaders(headers) }, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, headers: proxyHeaders(response.headers), body: Buffer.concat(chunks) });
      } catch (error) { reject(error); }
    });
    const timer = setTimeout(() => request.destroy(new Error('WebDriver request timed out')), timeoutMs);
    request.once('close', () => clearTimeout(timer));
    request.on('error', reject);
    request.end(body);
  });
}

function decodeResponse(response) {
  return JSON.parse(response.body.toString('utf8'));
}

export function createViewerServer({
  webdriverUrl = 'http://127.0.0.1:4444',
  bidiUrl = 'http://127.0.0.1:9222',
  firefoxProfile = process.env.FIREFOX_PROFILE,
  timeoutMs = 30_000,
  sessionFile = process.env.VIEWER_SESSION_FILE || null,
} = {}) {
  let sessionId = null;
  if (sessionFile) {
    try {
      sessionId = fs.readFileSync(sessionFile, 'utf8').trim() || null;
    } catch {}
  }
  function saveSessionId(id) {
    sessionId = id;
    if (sessionFile) {
      try {
        if (id) fs.writeFileSync(sessionFile, id, 'utf8');
        else fs.unlinkSync(sessionFile);
      } catch {}
    }
  }
  let lastGoodPng = null;
  // geckodriver allows one active session. Serialize lifecycle/proxy requests
  // with captures so multiple tabs or client POST/DELETE cannot race creation.
  let queue = Promise.resolve();
  function serialized(operation) {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }
  const webdriver = (path, options = {}) => driverRequest(webdriverUrl, path, { timeoutMs, ...options });

  async function capture() {
    for (let attempt = 0; attempt < 2; attempt++) {
      // /wd is the public proxy prefix, not a native geckodriver route.
      // Status is read-only: startup and HTML requests never claim a session.
      const statusResponse = await webdriver('/status');
      const status = decodeResponse(statusResponse).value;
      if (statusResponse.status !== 200 || typeof status?.ready !== 'boolean') {
        throw new Error('WebDriver status unavailable');
      }
      if (status.ready) {
        saveSessionId(null);
      } else if (!sessionId) {
        // Some drivers publish the id in /status; others support the legacy
        // /sessions endpoint. Native geckodriver may support neither, so ids
        // observed in successful proxied New Session responses are retained.
        let foundId = status.sessionId || null;
        if (!foundId) {
          const sessionsResponse = await webdriver('/sessions');
          const sessions = decodeResponse(sessionsResponse).value;
          if (sessionsResponse.status === 200 && Array.isArray(sessions)) {
            foundId = sessions[0]?.sessionId || sessions[0]?.id || null;
          }
        }
        if (!foundId) throw new Error('Active WebDriver session cannot be discovered');
        saveSessionId(foundId);
      }
      if (!sessionId) {
        const alwaysMatch = { browserName: 'firefox', webSocketUrl: true };
        if (firefoxProfile) alwaysMatch['moz:firefoxOptions'] = { args: ['-profile', firefoxProfile] };
        const created = await webdriver('/session', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ capabilities: { alwaysMatch } }),
        });
        const value = decodeResponse(created).value;
        if (created.status !== 200 || !value?.sessionId) throw new Error('WebDriver session unavailable');
        saveSessionId(value.sessionId);
        await webdriver(`/session/${encodeURIComponent(sessionId)}/url`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: START_PAGE }),
        });
      }
      let response = await webdriver(`/session/${encodeURIComponent(sessionId)}/screenshot`);
      let payload = decodeResponse(response);
      if (payload.value?.error === 'no such window' || payload.value?.message?.includes('discarded')) {
        const handlesResp = await webdriver(`/session/${encodeURIComponent(sessionId)}/window/handles`);
        const handles = decodeResponse(handlesResp).value;
        if (Array.isArray(handles) && handles.length > 0) {
          const targetHandle = handles[handles.length - 1];
          await webdriver(`/session/${encodeURIComponent(sessionId)}/window`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ handle: targetHandle }),
          });
          response = await webdriver(`/session/${encodeURIComponent(sessionId)}/screenshot`);
          payload = decodeResponse(response);
        }
      }
      if (payload.value?.error === 'invalid session id') {
        saveSessionId(null);
        continue;
      }
      if (response.status !== 200 || typeof payload.value !== 'string') throw new Error('Screenshot unavailable');
      const png = Buffer.from(payload.value, 'base64');
      if (!png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
        throw new Error('WebDriver did not return PNG data');
      }
      lastGoodPng = png;
      return png;
    }
    throw new Error('WebDriver session expired');
  }

  const server = http.createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      if (path === '/' || path === '/screenshot') {
        if (req.method !== 'GET') {
          res.writeHead(405, { Allow: 'GET' });
          res.end('Method not allowed');
          return;
        }
        let body;
        if (path === '/') {
          body = HTML;
        } else {
          try {
            body = await serialized(capture);
          } catch (captureErr) {
            if (lastGoodPng) {
              body = lastGoodPng;
            } else {
              throw captureErr;
            }
          }
        }
        res.writeHead(200, { 'Content-Type': path === '/' ? 'text/html; charset=utf-8' : 'image/png', 'Cache-Control': 'no-store' });
        res.end(body);
        return;
      }
      if (req.method === 'GET' && path === '/wd/current-session') {
        const current = await serialized(() => sessionId ? {
          sessionId,
          webSocketUrl: `ws://${req.headers.host}/wd/session/${encodeURIComponent(sessionId)}`,
        } : { sessionId: null });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(current));
        return;
      }
      if (req.method === 'POST' && path === '/wd/current-session') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (typeof parsed?.sessionId === 'string' && parsed.sessionId) {
            saveSessionId(parsed.sessionId);
          }
        } catch {}
        const current = await serialized(() => sessionId ? {
          sessionId,
          webSocketUrl: `ws://${req.headers.host}/wd/session/${encodeURIComponent(sessionId)}`,
        } : { sessionId: null });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(current));
        return;
      }
      if (path.startsWith('/wd/')) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const response = await serialized(async () => {
          const upstream = await webdriver(req.url.slice(3), { method: req.method, headers: req.headers, body });
          // Adopt sessions created by controlling clients instead of competing
          // with them. Pass their original response through unmodified.
          try {
            const value = decodeResponse(upstream).value;
            if (req.method === 'POST' && path === '/wd/session' && upstream.status === 200 && value?.sessionId) {
              saveSessionId(value.sessionId);
            }
            const sessionMatch = path.match(/^\/wd\/session\/([^/]+)/);
            if (sessionMatch && upstream.status === 200 && value?.error !== 'invalid session id') {
              saveSessionId(decodeURIComponent(sessionMatch[1]));
            }
            const deleted = path.match(/^\/wd\/session\/([^/]+)$/);
            if (req.method === 'DELETE' && deleted && decodeURIComponent(deleted[1]) === sessionId
                && (upstream.status === 200 || value?.error === 'invalid session id')) saveSessionId(null);
          } catch { /* A non-JSON response still proxies unchanged. */ }
          return upstream;
        });
        res.writeHead(response.status, response.headers);
        res.end(response.body);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch {
      if (!res.destroyed) {
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '1' });
        res.end('Camoufox / geckodriver unavailable; retry shortly.\n');
      }
    }
  });

  // Replacing nginx must not remove the existing /cdp BiDi WebSocket tunnel.
  server.on('upgrade', (req, socket, head) => {
    if (!req.url.startsWith('/cdp/')) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    const target = new URL(bidiUrl);
    const upstream = http.request(target, {
      path: req.url.slice(4), method: req.method,
      headers: { ...req.headers, host: target.host },
    });
    let connected = false;
    const timer = setTimeout(() => upstream.destroy(new Error('BiDi handshake timed out')), timeoutMs);
    upstream.on('upgrade', (response, backend, backendHead) => {
      connected = true;
      clearTimeout(timer);
      socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n`
        + Object.entries(response.headers).map(([name, value]) => `${name}: ${value}\r\n`).join('') + '\r\n');
      if (backendHead.length) socket.write(backendHead);
      if (head.length) backend.write(head);
      socket.pipe(backend).pipe(socket);
      socket.on('close', () => backend.destroy());
      backend.on('close', () => socket.destroy());
      backend.on('error', () => socket.destroy());
    });
    upstream.on('response', response => {
      clearTimeout(timer);
      response.resume();
      socket.end(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\nConnection: close\r\n\r\n`);
    });
    upstream.on('error', () => {
      clearTimeout(timer);
      if (!connected && !socket.destroyed) socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    });
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => { clearTimeout(timer); upstream.destroy(); });
    upstream.end();
  });
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const server = createViewerServer({ sessionFile: process.env.VIEWER_SESSION_FILE || '/tmp/viewer_session_id.txt' });
  server.listen(3000, '0.0.0.0', () => console.log('[svc-viewer] Camoufox viewer listening on port 3000'));
}
