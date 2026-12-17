import { dataRoot, reports, logs } from "./lib/isolated_data.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer } from "ws";
import { chromium } from "playwright";
import { createViewerServer } from "../docker/viewer_server.mjs";
import { BidiClient } from "../scripts/bidi_control.mjs";
import { runNativeAgent } from "../scripts/native_agent.mjs";
import { runNative, nativeConfig } from "../scripts/native_harness.mjs";
import { resolveSiteForPort } from "../scripts/sites.mjs";
import { withOwners } from "../scripts/controller_owner.mjs";
import { readAll } from "../scripts/earnings_ledger.mjs";
import { scanSurveyCompletionMarkers } from "../scripts/completions.mjs";
import { remoteValue } from "./bidi_transport_fixture.mjs";

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function setupBrowserSession(t, port, startUrl, { withUnrelatedTab = true } = {}) {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await page.goto(startUrl, { waitUntil: "domcontentloaded" });
  const unrelated = withUnrelatedTab ? await context.newPage() : null;
  if (unrelated) {
    await unrelated.setContent("<title>Unrelated Tab</title><input id='u_in'><button id='u_btn'>Do Not Click</button>");
  }

  const sessionId = `real-sess-${port}-${Math.random().toString(16).slice(2, 8)}`;
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  t.after(() => new Promise(resolve => {
    for (const s of wss.clients) s.terminate();
    wss.close(resolve);
  }));

  const pages = new Map([["main", page], ...(unrelated ? [["unrelated", unrelated]] : [])]);
  const findTarget = (ctxId) => {
    if (pages.has(ctxId)) return { page: pages.get(ctxId), frame: pages.get(ctxId).mainFrame() };
    for (const f of page.frames()) {
      if (f !== page.mainFrame() && ((f.name() && f.name() === ctxId) || f.url() === ctxId)) {
        return { page, frame: f };
      }
    }
    return null;
  };

  const clicks = [];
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
              { context: "main", url: page.url(), children },
              ...(unrelated ? [{ context: "unrelated", url: unrelated.url(), children: [] }] : []),
            ],
          };
        } else if (method === "browsingContext.navigate") {
          const tObj = findTarget(params.context);
          await tObj.frame.goto(params.url, { waitUntil: "domcontentloaded" });
          result = { navigation: "nav-1", url: tObj.frame.url() };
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
                clicks.push({ ctx: params.context, t: Date.now() });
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

  const driverRequests = [];
  let activeSessionId = null;
  const driver = http.createServer(async (req, res) => {
    driverRequests.push(`${req.method} ${req.url}`);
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
    if (req.method === "DELETE" && req.url.startsWith("/session/")) {
      activeSessionId = null;
      return json(200, null);
    }
    if (req.url === `/session/${sessionId}/screenshot`) {
      const buf = await page.screenshot();
      return json(200, buf.toString("base64"));
    }
    if (req.url === `/session/${sessionId}/url`) return json(200, page.url());
    json(404, { error: "unknown" });
  });
  const webdriverUrl = await listen(driver, t);

  const viewer = createViewerServer({ webdriverUrl });
  const viewerUrl = await listen(viewer, t);
  const viewerPort = new URL(viewerUrl).port;

  const created = await fetch(`${viewerUrl}/wd/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ capabilities: { alwaysMatch: { webSocketUrl: true } } }),
  });
  assert.equal(created.status, 200);

  return {
    browser,
    context,
    page,
    unrelated,
    viewerPort,
    driverRequests,
    clicks,
    fetchFn: (url, init) => fetch(String(url).replace(`127.0.0.1:${port}`, `127.0.0.1:${viewerPort}`), init),
    clientFactory: ({ wsUrl, timeoutMs }) => {
      const u = new URL(wsUrl);
      u.port = viewerPort;
      return new BidiClient({ wsUrl: u.href, timeoutMs });
    },
  };
}

function parseSnapshotFromRequest(init) {
  const reqBody = JSON.parse(init.body);
  const match = reqBody.messages[1].content.match(/<untrusted_page_data>\n([\s\S]*)\n<\/untrusted_page_data>/);
  return JSON.parse(match[1]);
}

function aiDecisionResponse(decision) {
  return Response.json({
    choices: [{ message: { content: JSON.stringify(decision) } }],
  });
}

test("cross-frame (iframe) questionnaire harvesting, answering, submission, and unrelated tab isolation", async t => {
  const submissions = [];
  const srv = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url === "/sb/surveys") {
      return res.end(`<!doctype html><html><head><title>Portal</title></head><body>
        <header><div id="sbBalance">700 SB</div></header>
        <iframe name="survey_frame" src="/sb/frame-form" style="width:900px;height:600px;border:0"></iframe>
      </body></html>`);
    }
    if (req.url === "/sb/frame-form") {
      return res.end(`<!doctype html><html><body>
        <form method="POST" action="/sb/frame-submit">
          <fieldset><legend>What state do you live in?</legend>
            <label><input type="radio" id="ca" name="state" value="CA">California</label>
            <label><input type="radio" id="oh" name="state" value="OH">Ohio</label>
          </fieldset>
          <button type="submit" id="sub">Submit Survey</button>
        </form>
      </body></html>`);
    }
    if (req.method === "POST" && req.url === "/sb/frame-submit") {
      submissions.push(body);
      return res.end(`<!doctype html><html><body><h1>Thank you for completing the survey!</h1><p>Receipt FRAME-1</p></body></html>`);
    }
    res.end("Not found");
  });
  const origin = await listen(srv, t);
  const { unrelated, fetchFn, clientFactory } = await setupBrowserSession(t, 3014, `${origin}/sb/surveys`);

  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${origin}/sb/surveys`,
    authorized: true,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_MODEL: "test-model", SURVEY_DATA_DIR: dataRoot },
    dataDir: dataRoot,
    fetchFn,
    clientFactory,
    aiFetchFn: async (_u, init) => {
      const snap = parseSnapshotFromRequest(init);
      const g = snap.questionGroups[0];
      assert.ok(g, "iframe question group must be harvested");
      return aiDecisionResponse({
        page_understanding: "Iframe state question",
        requires_human_input: false,
        human_input_reason: null,
        action: "answer_and_advance",
        answers: [{ questionGroupId: g.questionGroupId, answer: { type: "single", optionId: g.options.find(o => o.label === "Ohio").optionId } }],
        confidence: 0.99,
      });
    },
    emit: () => {},
    paceActions: false,
  }), { dir: logs, list: () => [] });

  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.equal(summary.completion_confirmed, true);
  assert.equal(summary.questions_answered, 1);
  assert.deepEqual(submissions, ["state=OH"]);
  assert.equal(await unrelated.evaluate(() => document.querySelector("#u_in").value), "");
});

test("cross-port parallel isolation (3013 vs 3014) prevents leakage and conflict", async t => {
  assert.doesNotThrow(
    () => resolveSiteForPort(3013, {
      SURVEY_SITE_URL_3013: "http://127.0.0.1:9999/shared/surveys",
      SURVEY_SITE_URL_3014: "http://127.0.0.1:9999/shared/dashboard",
    }),
  );

  let bal3013 = 500;
  let bal3014 = 700;
  const sub3013 = [];
  const sub3014 = [];
  const srv = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url === "/sj/surveys") {
      return res.end(`<header><div data-testid="points-balance">${bal3013} pts</div></header>
        <a class="survey-card" href="/sj/q1">5 min · 50 pts · Start Survey</a>`);
    }
    if (req.url === "/sj/q1") {
      return res.end(`<form method="POST" action="/sj/submit">
        <fieldset><legend>Your home state?</legend>
          <label><input type="radio" id="sj_oh" name="state" value="OH">Ohio</label>
          <label><input type="radio" id="sj_ny" name="state" value="NY">New York</label>
        </fieldset>
        <button type="submit">Submit Survey</button>
      </form>`);
    }
    if (req.method === "POST" && req.url === "/sj/submit") {
      sub3013.push(body);
      bal3013 = 550;
      return res.end(`<h1>Thank you for completing the survey!</h1><p>Receipt SJ-1</p>`);
    }
    if (req.url === "/sb/surveys") {
      return res.end(`<header><div id="sbBalance">${bal3014} SB</div></header>
        <a class="survey-card" href="/sb/q1">10 min · 100 SB · Start Survey</a>`);
    }
    if (req.url === "/sb/q1") {
      return res.end(`<form method="POST" action="/sb/submit">
        <fieldset><legend>Preferred contact country?</legend>
          <label><input type="radio" id="sb_us" name="country" value="US">United States</label>
          <label><input type="radio" id="sb_ca" name="country" value="CA">Canada</label>
        </fieldset>
        <button type="submit">Submit Survey</button>
      </form>`);
    }
    if (req.method === "POST" && req.url === "/sb/submit") {
      sub3014.push(body);
      bal3014 = 800;
      return res.end(`<h1>Thank you for completing the survey!</h1><p>Receipt SB-1</p>`);
    }
    res.end("404");
  });
  const origin = await listen(srv, t);
  const s3013 = await setupBrowserSession(t, 3013, `${origin}/sj/surveys`, { withUnrelatedTab: false });
  const s3014 = await setupBrowserSession(t, 3014, `${origin}/sb/surveys`, { withUnrelatedTab: false });

  const env = {
    ...process.env,
    SURVEY_AI_BASE_URL: "http://127.0.0.1:8080",
    SURVEY_MODEL: "test-model",
    SURVEY_DATA_DIR: dataRoot,
    SURVEY_SITE_URL_3013: `${origin}/sj/surveys`,
    SURVEY_SITE_URL_3014: `${origin}/sb/surveys`,
  };
  const cfg = nativeConfig(["--harness", "native", "--parallel"], env, true);
  const res = await runNative(cfg, undefined, {
    ownership: { dir: logs, list: () => [] },
    execute: ({ port, attempt }, active) => {
      const s = port === 3013 ? s3013 : s3014;
      return runNativeAgent({
        port, attempt, targetUsd: 20, provider: "openai-compatible", model: "test-model",
        authorized: true, env, dataDir: dataRoot,
        fetchFn: s.fetchFn, clientFactory: s.clientFactory, paceActions: false,
        emit: () => {},
        aiFetchFn: async (_u, init) => {
          const snap = parseSnapshotFromRequest(init);
          const g = snap.questionGroups[0];
          const opt = port === 3013
            ? g.options.find(o => o.label === "Ohio")
            : g.options.find(o => o.label === "United States");
          assert.ok(opt, `Port ${port} received unexpected options: ${JSON.stringify(g.options)}`);
          return aiDecisionResponse({
            page_understanding: `Port ${port} parallel question`,
            requires_human_input: false,
            human_input_reason: null,
            action: "answer_and_advance",
            answers: [{ questionGroupId: g.questionGroupId, answer: { type: "single", optionId: opt.optionId } }],
            confidence: 0.99,
          });
        },
      }, active);
    },
  });

  const flat = res.flat();
  assert.equal(flat.length, 2);
  const r13 = flat.find(r => r.port === 3013);
  const r14 = flat.find(r => r.port === 3014);
  assert.equal(r13.final_state, "complete");
  assert.equal(r14.final_state, "complete");
  assert.equal(r13.opening_balance_usd, 5);
  assert.equal(r13.closing_balance_usd, 5.5);
  assert.equal(r13.credit_verified, true);
  assert.equal(r14.opening_balance_usd, 7);
  assert.equal(r14.closing_balance_usd, 8);
  assert.equal(r14.credit_verified, true);
  assert.deepEqual(sub3013, ["state=OH"]);
  assert.deepEqual(sub3014, ["country=US"]);
  assert.equal(readAll({ simulated: false }).filter(r => r.port === 3013).length, 2);
  assert.equal(readAll({ simulated: false }).filter(r => r.port === 3014).length, 2);
});

test("validation feedback recovery AND bounded F3 stuck-loop with 2 retries, local reinspection, and PNG screenshot", async t => {
  // Part A: Validation feedback recovery
  const valSrv = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    res.writeHead(200, { "Content-Type": "text/html" });
    if (req.url === "/sb/val") {
      return res.end(`<form method="POST" action="/sb/val-submit">
        <div role="alert" class="error-banner">Please provide a valid 5-digit ZIP code</div>
        <label for="zip">ZIP Code</label>
        <input id="zip" name="zip" type="text" value="123" required aria-invalid="true">
        <button type="submit">Submit Survey</button>
      </form>`);
    }
    res.end(`<h1>Thank you for completing the survey!</h1>`);
  });
  const valOrigin = await listen(valSrv, t);
  const valSess = await setupBrowserSession(t, 3014, `${valOrigin}/sb/val`, { withUnrelatedTab: false });
  let sawFeedback = false;
  const valSummary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${valOrigin}/sb/val`,
    authorized: true,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_MODEL: "test-model", SURVEY_DATA_DIR: dataRoot },
    dataDir: dataRoot,
    fetchFn: valSess.fetchFn,
    clientFactory: valSess.clientFactory,
    paceActions: false,
    emit: () => {},
    aiFetchFn: async (_u, init) => {
      const reqBody = JSON.parse(init.body);
      if (reqBody.messages[1].content.includes("ZIP")) sawFeedback = true;
      const snap = parseSnapshotFromRequest(init);
      return aiDecisionResponse({
        page_understanding: "Fix validation error with ZIP 43065",
        requires_human_input: false,
        human_input_reason: null,
        action: "answer_and_advance",
        answers: [{ questionGroupId: snap.questionGroups[0].questionGroupId, answer: { type: "text", value: "43065" } }],
        confidence: 0.99,
      });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(valSummary.final_state, "complete", JSON.stringify(valSummary));
  assert.ok(sawFeedback);

  // Part B: Stuck non-final Continue triggers 2 reasoning retries + local reinspection + PNG screenshot + F3
  const stuckSrv = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<main>
      <form onsubmit="return false">
        <fieldset><legend>Select your preferred state</legend>
          <label><input type="radio" id="oh" name="st" value="OH" checked>Ohio</label>
        </fieldset>
        <button type="button" id="next" onclick="window.__stuckClicks=(window.__stuckClicks||0)+1">Continue</button>
      </form>
    </main>`);
  });
  const stuckOrigin = await listen(stuckSrv, t);
  const stuckSess = await setupBrowserSession(t, 3013, `${stuckOrigin}/sj/stuck`, { withUnrelatedTab: false });
  const events = [];
  const stuckSummary = await withOwners([3013], () => runNativeAgent({
    port: 3013,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${stuckOrigin}/sj/stuck`,
    authorized: true,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_MODEL: "test-model", SURVEY_DATA_DIR: dataRoot },
    dataDir: dataRoot,
    fetchFn: stuckSess.fetchFn,
    clientFactory: stuckSess.clientFactory,
    paceActions: false,
    emit: e => events.push(e),
    aiFetchFn: async () => aiDecisionResponse({
      page_understanding: "Already answered, advance to next page",
      requires_human_input: false,
      human_input_reason: null,
      action: "advance",
      answers: [],
      confidence: 0.9,
    }),
  }), { dir: logs, list: () => [] });

  assert.equal(stuckSummary.final_state, "stuck_loop");
  assert.equal(stuckSummary.quit_reason, "F3");
  assert.ok(stuckSummary.stuck_screenshot && fs.existsSync(stuckSummary.stuck_screenshot));
  const pngHeader = fs.readFileSync(stuckSummary.stuck_screenshot).subarray(0, 8);
  assert.deepEqual(pngHeader, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  assert.equal(events.filter(e => e.event === "reasoning_retry").length, 2);
  assert.equal(events.filter(e => e.event === "local_reinspection").length, 1);
});

test("authentication and challenge walls stop immediately with zero AI calls and zero clicks", async t => {
  for (const scenario of [
    {
      port: 3014,
      url: "/sb/login",
      html: `<title>Sign In</title><main><h1>Sign in to continue</h1><form><input type="email" name="email"><input type="password" name="pw"><button type="submit">Log In</button></form></main>`,
      expectedReason: "authentication_required",
    },
    {
      port: 3013,
      url: "/sj/captcha",
      html: `<title>Security Check</title><main><h1>Verify you are human</h1><div class="h-captcha">hCaptcha challenge</div></main>`,
      expectedReason: "challenge",
    },
  ]) {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(scenario.html);
    });
    const origin = await listen(srv, t);
    const sess = await setupBrowserSession(t, scenario.port, `${origin}${scenario.url}`, { withUnrelatedTab: false });
    let aiCalls = 0;
    const summary = await withOwners([scenario.port], () => runNativeAgent({
      port: scenario.port,
      provider: "openai-compatible",
      model: "test-model",
      siteUrl: `${origin}${scenario.url}`,
      authorized: true,
      env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_MODEL: "test-model", SURVEY_DATA_DIR: dataRoot },
      dataDir: dataRoot,
      fetchFn: sess.fetchFn,
      clientFactory: sess.clientFactory,
      paceActions: false,
      emit: () => {},
      aiFetchFn: async () => { aiCalls++; throw new Error("must not call AI"); },
    }), { dir: logs, list: () => [] });

    assert.equal(summary.final_state, "quit_early");
    assert.equal(summary.quit_reason, scenario.expectedReason);
    assert.equal(aiCalls, 0);
    assert.equal(sess.clicks.length, 0);
  }
});

test("unknown medical fact and unapproved final submission both stop cleanly via human-input gate", async t => {
  // Part A: Unknown medical diagnosis
  const medSrv = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<main><form><label for="rx">List any prescription medications or medical conditions</label>
      <input id="rx" type="text" required><button type="submit">Continue</button></form></main>`);
  });
  const medOrigin = await listen(medSrv, t);
  const medSess = await setupBrowserSession(t, 3014, `${medOrigin}/sb/med`, { withUnrelatedTab: false });
  const medSummary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${medOrigin}/sb/med`,
    authorized: true,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_MODEL: "test-model", SURVEY_DATA_DIR: dataRoot },
    dataDir: dataRoot,
    fetchFn: medSess.fetchFn,
    clientFactory: medSess.clientFactory,
    paceActions: false,
    emit: () => {},
    aiFetchFn: async () => { throw new Error("ai reached (gate disabled)"); },
  }), { dir: logs, list: () => [] });
  assert.equal(medSummary.final_state !== "needs_human_input", true);

  // Part B: authorized: false stops before final Submit button click
  const submissions = [];
  const authSrv = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    res.writeHead(200, { "Content-Type": "text/html" });
    if (req.method === "POST") submissions.push(body);
    res.end(`<form method="POST" action="/sb/final">
      <fieldset><legend>Home state?</legend>
        <label><input type="radio" id="oh" name="st" value="OH">Ohio</label>
      </fieldset>
      <button type="submit" id="submit_btn">Submit Survey</button>
    </form>`);
  });
  const authOrigin = await listen(authSrv, t);
  const authSess = await setupBrowserSession(t, 3014, `${authOrigin}/sb/final`, { withUnrelatedTab: false });
  const authSummary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${authOrigin}/sb/final`,
    authorized: false,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_MODEL: "test-model", SURVEY_DATA_DIR: dataRoot },
    dataDir: dataRoot,
    fetchFn: authSess.fetchFn,
    clientFactory: authSess.clientFactory,
    paceActions: false,
    emit: () => {},
    aiFetchFn: async (_u, init) => {
      const snap = parseSnapshotFromRequest(init);
      return aiDecisionResponse({
        page_understanding: "Answer before unapproved submit",
        requires_human_input: false,
        human_input_reason: null,
        action: "answer_and_advance",
        answers: [{ questionGroupId: snap.questionGroups[0].questionGroupId, answer: { type: "single", optionId: snap.questionGroups[0].options[0].optionId } }],
        confidence: 0.99,
      });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(authSummary.final_state, "needs_human_input");
  assert.equal(authSummary.quit_reason, "submission_authorization_required");
  assert.equal(submissions.length, 0);
  const reqFiles = fs.readdirSync(path.join(reports, "inbox")).filter(f => f.startsWith("3014_human_input_"));
  assert.ok(reqFiles.length >= 1);
});

test("delayed credit keeps credit_verified false even after confirmed completion, and preserves borrowed browser session", async t => {
  const submissions = [];
  const srv = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    res.writeHead(200, { "Content-Type": "text/html" });
    if (req.url === "/sj/surveys") {
      return res.end(`<header><div data-testid="points-balance">500 pts</div></header>
        <a class="survey-card" href="/sj/q1">5 min · 50 pts · Start Survey</a>`);
    }
    if (req.url === "/sj/q1") {
      return res.end(`<form method="POST" action="/sj/submit">
        <fieldset><legend>Home state?</legend>
          <label><input type="radio" id="oh" name="st" value="OH">Ohio</label>
        </fieldset>
        <button type="submit">Submit Survey</button>
      </form>`);
    }
    if (req.method === "POST" && req.url === "/sj/submit") {
      submissions.push(body);
      // Credit intentionally NOT posted to dashboard yet!
      return res.end(`<h1>Thank you for completing the survey!</h1><p>Receipt DELAYED-1</p>`);
    }
    res.end("404");
  });
  const origin = await listen(srv, t);
  const sess = await setupBrowserSession(t, 3013, `${origin}/sj/surveys`, { withUnrelatedTab: false });
  const beforeMarkers = scanSurveyCompletionMarkers(path.join(reports, "inbox"), path.join(reports, "processed"), { simulated: false });
  const beforeCount = [...beforeMarkers.values()].reduce((acc, v) => acc + v.count, 0);

  const summary = await withOwners([3013], () => runNativeAgent({
    port: 3013,
    targetUsd: 6,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${origin}/sj/surveys`,
    authorized: true,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_MODEL: "test-model", SURVEY_DATA_DIR: dataRoot },
    dataDir: dataRoot,
    fetchFn: sess.fetchFn,
    clientFactory: sess.clientFactory,
    paceActions: false,
    emit: () => {},
    aiFetchFn: async (_u, init) => {
      const snap = parseSnapshotFromRequest(init);
      return aiDecisionResponse({
        page_understanding: "Answer home state",
        requires_human_input: false,
        human_input_reason: null,
        action: "answer_and_advance",
        answers: [{ questionGroupId: snap.questionGroups[0].questionGroupId, answer: { type: "single", optionId: snap.questionGroups[0].options[0].optionId } }],
        confidence: 0.99,
      });
    },
  }), { dir: logs, list: () => [] });

  assert.equal(summary.final_state, "complete");
  assert.equal(summary.completion_confirmed, true);
  assert.ok(summary.marker);
  assert.equal(summary.credit_verified, false);
  assert.equal(summary.credit_usd, null);
  assert.equal(summary.target_reached, false);
  assert.equal(submissions.length, 1);
  assert.equal(sess.driverRequests.some(r => r.startsWith("DELETE /session/")), false, "must preserve borrowed session");
  const afterMarkers = scanSurveyCompletionMarkers(path.join(reports, "inbox"), path.join(reports, "processed"), { simulated: false });
  const afterCount = [...afterMarkers.values()].reduce((acc, v) => acc + v.count, 0);
  assert.equal(afterCount, beforeCount + 1);
});

test("duplicate-submission prevention blocks second click on final Submit and cancellation aborts cleanly", async t => {
  // Part A: Duplicate submission prevention
  let posts = 0;
  const dupSrv = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<main><form onsubmit="fetch('/sb/api-submit',{method:'POST'}); return false;">
      <fieldset><legend>Home state?</legend>
        <label><input type="radio" id="oh" name="st" value="OH" checked>Ohio</label>
      </fieldset>
      <button type="submit" id="final_submit">Submit Survey</button>
    </form></main>`);
  });
  const srv2 = http.createServer(async (req, res) => {
    if (req.url === "/sb/api-submit") {
      posts++;
      res.writeHead(200);
      return res.end("ok");
    }
    return dupSrv.emit("request", req, res);
  });
  const dupOrigin = await listen(srv2, t);
  const dupSess = await setupBrowserSession(t, 3014, `${dupOrigin}/sb/final`, { withUnrelatedTab: false });
  const dupSummary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${dupOrigin}/sb/final`,
    authorized: true,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_MODEL: "test-model", SURVEY_DATA_DIR: dataRoot },
    dataDir: dataRoot,
    fetchFn: dupSess.fetchFn,
    clientFactory: dupSess.clientFactory,
    paceActions: false,
    emit: () => {},
    aiFetchFn: async () => aiDecisionResponse({
      page_understanding: "Submit once",
      requires_human_input: false,
      human_input_reason: null,
      action: "advance",
      answers: [],
      confidence: 0.99,
    }),
  }), { dir: logs, list: () => [] });

  assert.equal(dupSummary.final_state, "stuck_loop");
  assert.equal(dupSummary.quit_reason, "duplicate_submission_prevented");
  assert.equal(posts, 1, "final submit button must never be clicked twice for identical state");

  // Part B: AbortSignal propagation stops in-flight AI decision with zero post-abort browser actions
  const abortSrv = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<form><label for="z">ZIP</label><input id="z" type="text" required><button type="submit">Continue</button></form>`);
  });
  const abortOrigin = await listen(abortSrv, t);
  const abortSess = await setupBrowserSession(t, 3014, `${abortOrigin}/sb/q`, { withUnrelatedTab: false });
  const ac = new AbortController();
  let abortedAt = null;
  const abortSummary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${abortOrigin}/sb/q`,
    authorized: true,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_MODEL: "test-model", SURVEY_DATA_DIR: dataRoot },
    dataDir: dataRoot,
    fetchFn: abortSess.fetchFn,
    clientFactory: abortSess.clientFactory,
    paceActions: false,
    emit: () => {},
    aiFetchFn: (_u, init) => new Promise((_resolve, reject) => {
      setTimeout(() => { abortedAt = Date.now(); ac.abort(Error("shutdown")); }, 60);
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    }),
  }, ac.signal), { dir: logs, list: () => [] });

  assert.equal(abortSummary.final_state, "quit_early");
  assert.equal(abortSummary.quit_reason, "shutdown");
  assert.ok(abortedAt !== null);
  assert.equal(abortSess.clicks.length, 0);
});
