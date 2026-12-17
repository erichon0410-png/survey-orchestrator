import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Camoufox live browser</title>
<style>
html, body { margin: 0; min-height: 100%; background: #111; color: #ccc; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; overflow: hidden; }
body { min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center; }
#browser { max-width: 100vw; max-height: 100vh; object-fit: contain; }
#status-bar { position: fixed; bottom: 12px; left: 16px; background: rgba(0, 0, 0, 0.85); color: #f3f4f6; padding: 6px 14px; border-radius: 20px; font-size: 13px; font-weight: 500; display: flex; align-items: center; gap: 8px; backdrop-filter: blur(6px); border: 1px solid rgba(255,255,255,0.12); box-shadow: 0 4px 12px rgba(0,0,0,0.5); z-index: 100; user-select: none; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: #22c55e; box-shadow: 0 0 8px #22c55e; transition: background 0.2s, box-shadow 0.2s; }
</style>
</head>
<body>
<img id="browser" src="/screenshot" alt="Live Camoufox browser"><div id="status-bar"><span id="status-dot" class="dot"></span><span id="status-text">Live Stream Connecting…</span></div>
<script>
const image = document.getElementById('browser');
const statusText = document.getElementById('status-text');
const statusDot = document.getElementById('status-dot');
let currentUrl = null;
let consecutiveFails = 0;

async function poll() {
  try {
    const response = await fetch('/screenshot?t=' + Date.now(), { cache: 'no-store' });
    if (response.ok) {
      const blob = await response.blob();
      const nextUrl = URL.createObjectURL(blob);
      const temp = new Image();
      temp.onload = () => {
        image.src = nextUrl;
        if (currentUrl) URL.revokeObjectURL(currentUrl);
        currentUrl = nextUrl;
        statusDot.style.background = '#22c55e';
        statusDot.style.boxShadow = '0 0 8px #22c55e';
        statusText.textContent = 'Live • ' + new Date().toLocaleTimeString();
        consecutiveFails = 0;
      };
      temp.src = nextUrl;
    } else {
      consecutiveFails++;
      statusDot.style.background = '#eab308';
      statusText.textContent = 'Syncing frame…';
    }
  } catch (error) {
    consecutiveFails++;
    if (consecutiveFails > 4) {
      statusDot.style.background = '#ef4444';
      statusText.textContent = 'Reconnecting…';
    }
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
  timeoutMs = 30_000,
  sessionFile = process.env.VIEWER_SESSION_FILE || null,
} = {}) {
  const hasExplicitBidiUrl = arguments[0]?.bidiUrl !== undefined;
  const sessionBidiTargets = new Map();
  let sessionId = null;
  if (sessionFile) {
    try {
      sessionId = fs.readFileSync(sessionFile, 'utf8').trim() || null;
    } catch {}
  }
  function saveSessionId(id) {
    if (id !== sessionId) lastGoodPng = null;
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
      } else if (status.sessionId || !sessionId) {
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
      if (!sessionId) throw new Error("Waiting for an owner");
      const response = await webdriver(`/session/${encodeURIComponent(sessionId)}/screenshot`);
      if (response.status === 404) { saveSessionId(null); continue; }
      let payload;
      try { payload = decodeResponse(response); }
      catch (error) {
        if (lastGoodPng && status.sessionId === sessionId) return lastGoodPng;
        throw error;
      }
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
      if (response.status !== 200 || typeof payload.value !== 'string') {
        if (lastGoodPng && payload.value?.error === 'unknown error') return lastGoodPng;
        throw new Error('Screenshot unavailable');
      }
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
        let body = path === '/' ? HTML : await serialized(capture);
        res.writeHead(200, {
          'Content-Type': path === '/' ? 'text/html; charset=utf-8' : 'image/png',
          'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0',
          'Pragma': 'no-cache',
        });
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
            if (typeof parsed.webSocketUrl === 'string') {
              try {
                const wsParsed = new URL(parsed.webSocketUrl);
                if (wsParsed.protocol === 'ws:' || wsParsed.protocol === 'wss:') {
                  sessionBidiTargets.set(parsed.sessionId, new URL(parsed.webSocketUrl.replace(/^ws/i, 'http')));
                }
              } catch {}
            }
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
              if (typeof value?.capabilities?.webSocketUrl === 'string') {
                try {
                  const wsTarget = new URL(value.capabilities.webSocketUrl.replace(/^ws/i, 'http'));
                  sessionBidiTargets.set(value.sessionId, wsTarget);
                } catch {}
              }
            }
            const sessionMatch = path.match(/^\/wd\/session\/([^/]+)/);
            if (sessionMatch && upstream.status === 200 && value?.error !== 'invalid session id') {
              saveSessionId(decodeURIComponent(sessionMatch[1]));
            }
            const deleted = path.match(/^\/wd\/session\/([^/]+)$/);
            if (req.method === 'DELETE' && deleted && decodeURIComponent(deleted[1]) === sessionId
                && (upstream.status === 200 || value?.error === 'invalid session id')) {
              sessionBidiTargets.delete(sessionId);
              saveSessionId(null);
            }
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

  // Support both /cdp/ and /wd/session/ WebSocket upgrade tunnels.
  server.on('upgrade', (req, socket, head) => {
    let target;
    let upstreamPath;
    if (req.url.startsWith('/cdp/')) {
      const m = req.url.match(/^\/cdp\/session\/([^/?]+)/);
      const dynamicTarget = !hasExplicitBidiUrl && m ? sessionBidiTargets.get(decodeURIComponent(m[1])) : null;
      if (dynamicTarget) {
        target = new URL(dynamicTarget.origin);
        upstreamPath = req.url.slice(4);
      } else {
        target = new URL(bidiUrl);
        upstreamPath = req.url.slice(4);
      }
    } else if (req.url.startsWith('/wd/session/')) {
      target = new URL(webdriverUrl);
      upstreamPath = req.url.slice(3); // strip /wd prefix -> /session/...
    } else {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = http.request(target, {
      path: upstreamPath, method: req.method,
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
