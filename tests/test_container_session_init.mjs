import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const INIT = path.join(fileURLToPath(new URL(".", import.meta.url)), "..", "docker", "s6-rc.d", "svc-camoufox", "init-session.mjs");

function runInit(port, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [INIT], {
      env: { ...process.env, GECKODRIVER_PORT: String(port), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { out += d; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, out }));
  });
}

test("init-session creates the persistent BiDi session at DEFAULT_URL and never steals an existing one", async (t) => {
  const events = [];
  let sessionCreated = false;
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const json = (code, value) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ value }));
    };
    if (req.url === "/status") return json(200, { ready: true });
    if (req.method === "POST" && req.url === "/session") {
      if (sessionCreated) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: { error: "session not created" } }));
        return;
      }
      sessionCreated = true;
      const caps = JSON.parse(body).capabilities;
      events.push(["create", caps.alwaysMatch.webSocketUrl, caps.alwaysMatch["moz:firefoxOptions"].args[1]]);
      return json(200, { sessionId: "init-sess" });
    }
    if (req.method === "POST" && req.url === "/session/init-sess/url") {
      events.push(["navigate", JSON.parse(body).url]);
      return json(200, {});
    }
    json(404, {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const port = server.address().port;

  const first = await runInit(port, { DEFAULT_URL: "https://www.swagbucks.com/surveys" });
  assert.equal(first.code, 0, first.out);
  assert.deepEqual(events, [
    ["create", true, "/config/.config/camoufox-profile"],
    ["navigate", "https://www.swagbucks.com/surveys"],
  ]);

  // Second run: session already exists -> must not steal or re-navigate.
  events.length = 0;
  const second = await runInit(port, { DEFAULT_URL: "https://www.swagbucks.com/surveys" });
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /keeping existing session/);
  assert.deepEqual(events, []);
});

test("init-session registers sessionId and dynamic webSocketUrl with viewer_server", async (t) => {
  const { createViewerServer } = await import("../docker/viewer_server.mjs");
  const { WebSocketServer, WebSocket } = await import("ws");

  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  t.after(() => new Promise(r => { for (const c of wss.clients) c.terminate(); wss.close(r); }));
  wss.on("connection", (sock) => sock.on("message", d => sock.send(d)));

  let sessionCreated = false;
  const driver = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    const json = (code, value) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify({ value })); };
    if (req.url === "/status") return json(200, { ready: !sessionCreated });
    if (req.url === "/sessions") { res.writeHead(405); res.end("Method not allowed"); return; }
    if (req.method === "POST" && req.url === "/session") {
      sessionCreated = true;
      return json(200, { sessionId: "camo-sess", capabilities: { webSocketUrl: `ws://127.0.0.1:${wss.address().port}/session/camo-sess` } });
    }
    if (req.url === "/session/camo-sess/url") return json(200, {});
    if (req.url === "/session/camo-sess/screenshot") return json(200, "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1uoAAAAASUVORK5CYII=");
    json(404, {});
  });
  driver.listen(0, "127.0.0.1");
  await once(driver, "listening");
  t.after(() => new Promise(r => { driver.closeAllConnections?.(); driver.close(r); }));

  const viewer = createViewerServer({ webdriverUrl: `http://127.0.0.1:${driver.address().port}` });
  viewer.listen(0, "127.0.0.1");
  await once(viewer, "listening");
  t.after(() => new Promise(r => { viewer.closeAllConnections?.(); viewer.close(r); }));
  const viewerUrl = `http://127.0.0.1:${viewer.address().port}`;

  const res = await runInit(driver.address().port, { DEFAULT_URL: "https://example.test/", VIEWER_URL: viewerUrl });
  assert.equal(res.code, 0, res.out);

  const cur = await (await fetch(`${viewerUrl}/wd/current-session`)).json();
  assert.equal(cur.sessionId, "camo-sess");
  assert.equal((await fetch(`${viewerUrl}/screenshot`)).status, 200);

  const ws = new WebSocket(`ws://127.0.0.1:${viewer.address().port}/cdp/session/camo-sess`);
  await once(ws, "open");
  ws.send("ping-bidi");
  const [reply] = await once(ws, "message");
  assert.equal(reply.toString(), "ping-bidi");
  ws.close();
});

test("init-session exits cleanly when geckodriver never becomes ready", async (t) => {
  const server = http.createServer((req, res) => { res.writeHead(500); res.end("{}"); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const result = await runInit(server.address().port, { INIT_SESSION_READY_TIMEOUT_MS: "2000" });
  assert.equal(result.code, 0);
  assert.match(result.out, /not ready within 2s/);
});

test("init-session exits cleanly if POST /session aborts or fails at transport layer", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ value: { ready: true } }));
      return;
    }
    if (req.url === "/sessions") {
      res.writeHead(405);
      res.end("Method not allowed");
      return;
    }
    if (req.method === "POST" && req.url === "/session") {
      req.socket.destroy();
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const result = await runInit(server.address().port, { INIT_SESSION_READY_TIMEOUT_MS: "2000" });
  assert.equal(result.code, 0);
  assert.match(result.out, /session POST failed:/);
});