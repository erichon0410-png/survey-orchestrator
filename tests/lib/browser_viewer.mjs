import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { chromium } from "playwright";
import { createViewerServer } from "../../docker/viewer_server.mjs";
import { BidiClient } from "../../scripts/bidi_control.mjs";
import { remoteValue } from "../bidi_transport_fixture.mjs";

export async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

/**
 * Stand up a real Playwright browser behind a real createViewerServer + WebDriver BiDi WS bridge
 * for an authorized multi-page survey web server.
 */
export async function setupRealBrowserViewer(t, port, startUrl, extraTabs = []) {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const extraEntries = [];
  for (const tab of extraTabs) {
    const extraPage = await context.newPage();
    await extraPage.goto(tab.url);
    extraEntries.push([tab.id, extraPage]);
  }
  const page = await context.newPage();
  await page.goto(startUrl);
  const unrelated = await context.newPage();
  await unrelated.setContent("<title>Unrelated Tab</title><input id='u_in'><button id='u_btn'>Do Not Click</button>");

  const sessionId = `real-sess-${port}`;
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  t.after(() => new Promise(resolve => {
    for (const s of wss.clients) s.terminate();
    wss.close(resolve);
  }));

  const pages = new Map([...extraEntries, ["main", page], ["unrelated", unrelated]]);
  const findTarget = (ctxId) => {
    if (pages.has(ctxId)) return { page: pages.get(ctxId), frame: pages.get(ctxId).mainFrame() };
    for (const f of page.frames()) {
      if (f.url() === ctxId || f.name() === ctxId) return { page, frame: f };
    }
    return null;
  };

  wss.on("connection", (socket) => {
    socket.on("message", async (raw) => {
      const { id, method, params } = JSON.parse(raw.toString());
      try {
        let result = {};
        if (method === "browsingContext.getTree") {
          const children = page.frames()
            .filter(f => f !== page.mainFrame())
            .map(f => ({ context: f.name() || f.url(), url: f.url(), children: [] }));
          result = {
            contexts: [
              ...extraEntries.map(([id, extraPage]) => ({ context: id, url: extraPage.url(), children: [] })),
              { context: "main", url: page.url(), children },
              { context: "unrelated", url: unrelated.url(), children: [] },
            ],
          };
        } else if (method === "browsingContext.navigate") {
          const tObj = findTarget(params.context);
          await tObj.page.goto(params.url);
          result = { navigation: "nav-1", url: tObj.page.url() };
        } else if (method === "browsingContext.activate") {
          result = {};
        } else if (method === "script.evaluate") {
          const tObj = findTarget(params.target?.context);
          const value = await tObj.frame.evaluate(params.expression);
          result = { type: "success", realm: "real", result: remoteValue(value) };
        } else if (method === "input.performActions") {
          const tObj = findTarget(params.context);
          const box = tObj.frame === tObj.page.mainFrame()
            ? { x: 0, y: 0 }
            : await (await tObj.frame.frameElement()).boundingBox();
          for (const source of params.actions || []) {
            for (const act of source.actions || []) {
              if (act.type === "pointerMove") {
                await tObj.page.mouse.move(box.x + act.x, box.y + act.y);
              } else if (act.type === "pointerDown") {
                await tObj.page.mouse.down({ button: ["left", "middle", "right"][act.button] || "left" });
              } else if (act.type === "pointerUp") {
                await tObj.page.mouse.up({ button: ["left", "middle", "right"][act.button] || "left" });
              } else if (act.type === "keyDown") {
                await tObj.page.keyboard.down(act.value);
              } else if (act.type === "keyUp") {
                await tObj.page.keyboard.up(act.value);
              }
            }
          }
          result = {};
        } else if (method === "browsingContext.captureScreenshot") {
          const tObj = findTarget(params.context);
          const buf = await tObj.page.screenshot();
          result = { data: buf.toString("base64") };
        }
        socket.send(JSON.stringify({ type: "success", id, result }));
      } catch (err) {
        socket.send(JSON.stringify({ type: "error", id, error: "unknown error", message: err.message }));
      }
    });
  });

  let activeSessionId = null;
  const driver = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    const json = (code, value) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ value }));
    };
    if (req.url === "/status") return json(200, { ready: !activeSessionId, ...(activeSessionId ? { sessionId: activeSessionId } : {}) });
    if (req.url === "/sessions") { res.writeHead(405); res.end("Method not allowed"); return; }
    if (req.method === "POST" && req.url === "/session") {
      activeSessionId = sessionId;
      return json(200, { sessionId, capabilities: { webSocketUrl: `ws://127.0.0.1:${wss.address().port}/session/${sessionId}` } });
    }
    if (req.url === `/session/${sessionId}/screenshot`) {
      const buf = await page.screenshot();
      return json(200, buf.toString("base64"));
    }
    if (req.url === `/session/${sessionId}/url`) return json(200, page.url());
    json(404, { error: "unknown" });
  });
  const webdriverUrl = await listen(driver, t);

  const viewer = createViewerServer({
    webdriverUrl,
  });
  const viewerUrl = await listen(viewer, t);
  const viewerPort = new URL(viewerUrl).port;

  const created = await fetch(`${viewerUrl}/wd/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ capabilities: { alwaysMatch: { webSocketUrl: true } } }),
  });
  assert.equal(created.status, 200);

  // Map virtual test port -> viewerPort via fetchFn & clientFactory
  const fetchFn = (url, init) => {
    const rewritten = String(url).replace(`127.0.0.1:${port}`, `127.0.0.1:${viewerPort}`);
    return fetch(rewritten, init);
  };
  const clientFactory = ({ wsUrl, timeoutMs }) => {
    const u = new URL(wsUrl);
    u.port = viewerPort;
    return new BidiClient({ wsUrl: u.href, timeoutMs });
  };

  return { browser, context, page, unrelated, fetchFn, clientFactory, sessionId };
}
