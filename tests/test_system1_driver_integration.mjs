// tests/test_system1_driver_integration.mjs — Integration test for System 1 Fast-Path & Survey Driver
//
// Verifies:
// 1. attemptFastPath(port, options) handles eligible questions, emits formatted ACTION log,
//    publishes telemetry event system1_fastpath_executed, and returns pacedMs and decision.
// 2. attemptFastPath(port, options) falls back cleanly when unhandled without blocking or throwing.
// 3. Active questionnaire page detection distinguishes partner/screener URLs from platform dashboards.
// 4. Driver turn loop avoids spawning heavy LLM turns when fast-path handles active survey questions.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  attemptFastPath,
  ENABLE_FASTPATH,
  isActiveQuestionnaire,
  surveyDashboardUrlFor,
  createRepeatedTargetGuard,
} from "../scripts/survey_driver.mjs";

console.log("Running test_system1_driver_integration...");

// ---------------------------------------------------------------------------
// 0. Platform account pages are navigation state, not questionnaires.
// ---------------------------------------------------------------------------
console.log("[test] 0. platform account pages are excluded and have a dashboard recovery URL");
{
  const cases = [
    ["https://www.swagbucks.com/account/summary", "https://www.swagbucks.com/surveys"],
    ["https://app.surveyjunkie.com/account/profile", "https://app.surveyjunkie.com/dashboard"],
    ["https://app.surveyjunkie.com/rewards", "https://app.surveyjunkie.com/dashboard"],
  ];
  assert.equal(isActiveQuestionnaire({ url: "https://app.surveyjunkie.com/public/signin", title: "Log in" }), false, "login page is not a questionnaire");
  for (const [url, dashboard] of cases) {
    assert.equal(isActiveQuestionnaire({ url, title: "Account" }), false, `${url} must not be a questionnaire`);
    assert.equal(surveyDashboardUrlFor({ url }), dashboard, `${url} must recover to its survey dashboard`);
  }
}

// ---------------------------------------------------------------------------
// 0b. A repeated fast-path target is bounded before it can spin forever.
// ---------------------------------------------------------------------------
console.log("[test] 0b. repeated fast-path targets are bounded");
{
  const guard = createRepeatedTargetGuard(3);
  assert.equal(guard.allow("Details"), true);
  assert.equal(guard.allow("Details"), true);
  assert.equal(guard.allow("Details"), true);
  assert.equal(guard.allow("Details"), false, "fourth identical target must be blocked");
  assert.equal(guard.allow("Next"), true, "a new target resets the bound");
}

// ---------------------------------------------------------------------------
// 1. attemptFastPath - Handled Case
// ---------------------------------------------------------------------------
console.log("[test] 1. attemptFastPath handles question, emits log, publishes event, and returns result");
{
  const published = [];
  const logged = [];
  const originalLog = console.log;
  console.log = (...args) => {
    logged.push(args.join(" "));
    originalLog(...args);
  };

  const mockPublisher = {
    publish(ev) {
      published.push(ev);
    },
  };

  try {
    const mockRunner = async (port, opts) => ({
      handled: true,
      action: "fastpath_completed",
      optionClicked: "Female",
      nextClicked: true,
      pacedMs: 4250,
      decision: {
        canHandle: true,
        type: "choice",
        confidence: 0.95,
      },
    });

    const res = await attemptFastPath(3013, {
      runner: mockRunner,
      publisher: mockPublisher,
    });

    assert.equal(res.handled, true, "res.handled must be true");
    assert.equal(res.pacedMs, 4250, "res.pacedMs must match");
    assert.equal(res.optionClicked, "Female", "res.optionClicked must match");
    assert.equal(res.nextClicked, true, "res.nextClicked must match");
    assert.ok(res.decision, "res.decision must be returned");

    // Verify log output: ACTION: system1_fastpath | TARGET: <label> | PACED_MS: <ms>
    const actionLog = logged.find((l) =>
      l.includes("ACTION: system1_fastpath | TARGET: Female | PACED_MS: 4250")
    );
    assert.ok(
      actionLog,
      `Driver must emit formatted action log. Found logs:\n${logged.join("\n")}`
    );

    // Verify published telemetry event: system1_fastpath_executed
    assert.equal(published.length, 1, "Must publish exactly 1 telemetry event");
    const ev = published[0];
    assert.equal(ev.event, "system1_fastpath_executed");
    assert.equal(ev.port, 3013);
    assert.equal(ev.optionClicked, "Female");
    assert.equal(ev.nextClicked, true);
    assert.equal(ev.pacedMs, 4250);
    assert.deepEqual(ev.decision, {
      canHandle: true,
      type: "choice",
      confidence: 0.95,
    });
  } finally {
    console.log = originalLog;
  }
}

// ---------------------------------------------------------------------------
// 2. attemptFastPath - Unhandled Case (Fallback to System 2)
// ---------------------------------------------------------------------------
console.log("[test] 2. attemptFastPath falls back cleanly when unhandled without blocking");
{
  const published = [];
  const mockPublisher = {
    publish(ev) {
      published.push(ev);
    },
  };

  const mockRunner = async () => ({
    handled: false,
    reason: "needs_system2",
  });

  const res = await attemptFastPath(3013, {
    runner: mockRunner,
    publisher: mockPublisher,
  });

  assert.equal(res.handled, false, "res.handled must be false");
  assert.equal(res.reason, "needs_system2", "res.reason must be returned");
  assert.equal(published.length, 0, "Must NOT publish fastpath event when unhandled");
}

// ---------------------------------------------------------------------------
// 3. attemptFastPath - Error Resilience
// ---------------------------------------------------------------------------
console.log("[test] 3. attemptFastPath catches runner exceptions gracefully without crashing");
{
  const failingRunner = async () => {
    throw new Error("CDP transport disconnected unexpectedly");
  };

  const res = await attemptFastPath(3015, { runner: failingRunner });
  assert.equal(res.handled, false, "Must return handled: false on thrown exception");
  assert.ok(
    res.reason.includes("CDP transport disconnected unexpectedly"),
    `Reason must describe error: ${res.reason}`
  );
}

// ---------------------------------------------------------------------------
// 4. attemptFastPath - End-to-end CDP simulation with real tryExecuteFastPath
// ---------------------------------------------------------------------------
console.log("[test] 4. attemptFastPath works with real tryExecuteFastPath over CDP send mock");
{
  const mouseEvents = [];
  const published = [];
  const logged = [];
  const originalLog = console.log;
  console.log = (...args) => {
    logged.push(args.join(" "));
    originalLog(...args);
  };

  const mockSend = async (method, params) => {
    if (method === "Runtime.evaluate") {
      return {
        result: {
          value: [
            { role: "radio", label: "Female", x: 120, y: 220, w: 20, h: 20, isSubmitOrNext: false },
            { role: "radio", label: "Male", x: 120, y: 260, w: 20, h: 20, isSubmitOrNext: false },
            { role: "button", label: "Next", x: 250, y: 380, w: 80, h: 30, isSubmitOrNext: true },
          ],
        },
      };
    }
    if (method === "Input.dispatchMouseEvent") {
      mouseEvents.push(params);
      return {};
    }
    return {};
  };

  try {
    const res = await attemptFastPath(3014, {
      send: mockSend,
      publisher: {
        publish(ev) {
          published.push(ev);
        },
      },
      sleepFn: async () => {}, // Instant sleep for tests
    });

    assert.equal(res.handled, true);
    assert.equal(res.optionClicked, "Female");
    assert.equal(res.nextClicked, true);
    assert.ok(res.pacedMs > 0, `Paced duration must be positive: ${res.pacedMs}`);
    assert.equal(published.length, 1);
    assert.equal(published[0].event, "system1_fastpath_executed");
    assert.equal(published[0].port, 3014);

    const actionLog = logged.find((l) =>
      l.includes("ACTION: system1_fastpath | TARGET: Female")
    );
    assert.ok(actionLog, "Action log must be emitted for real fastpath run");
  } finally {
    console.log = originalLog;
  }
}

// ---------------------------------------------------------------------------
// 5. Active Questionnaire Detection
// ---------------------------------------------------------------------------
console.log("[test] 5. isActiveQuestionnaire correctly classifies URLs");
{
  assert.equal(typeof isActiveQuestionnaire, "function", "isActiveQuestionnaire must be exported");

  // Platform dashboards are NOT active questionnaires
  assert.equal(isActiveQuestionnaire({ url: "https://app.surveyjunkie.com/" }), false);
  assert.equal(isActiveQuestionnaire({ url: "https://app.surveyjunkie.com/dashboard" }), false);
  assert.equal(isActiveQuestionnaire({ url: "https://app.surveyjunkie.com/surveys" }), false);
  assert.equal(isActiveQuestionnaire({ url: "https://www.swagbucks.com/surveys" }), false);
  assert.equal(isActiveQuestionnaire({ url: "https://www.swagbucks.com/dashboard" }), false);
  assert.equal(isActiveQuestionnaire({ url: "about:blank" }), false);
  assert.equal(isActiveQuestionnaire({ url: "" }), false);
  assert.equal(isActiveQuestionnaire(null), false);

  // Active survey / partner / router URLs ARE active questionnaires
  assert.equal(isActiveQuestionnaire({ url: "https://surveys.samplicio.us/s?id=12345" }), true);
  assert.equal(isActiveQuestionnaire({ url: "https://decipherinc.com/survey/selfserve/9d3/2301" }), true);
  assert.equal(isActiveQuestionnaire({ url: "https://survey.alchemer.com/s3/9999" }), true);
  assert.equal(isActiveQuestionnaire({ url: "https://www.swagbucks.com/surveys/prescreener-v2?tid=456" }), true);
  assert.equal(isActiveQuestionnaire({ url: "https://researchsurv.com/questionnaire/100" }), true);
  assert.equal(isActiveQuestionnaire({ url: "https://example.org/poll", title: "Consumer Research Study" }), true);
}

// ---------------------------------------------------------------------------
// 6. Driver Turn Loop Integration & Configuration
// ---------------------------------------------------------------------------
console.log("[test] 6. Driver exports ENABLE_FASTPATH and integrates fast-path into turn flow");
{
  assert.equal(typeof ENABLE_FASTPATH, "boolean", "ENABLE_FASTPATH must be exported boolean");
  assert.equal(ENABLE_FASTPATH, true, "ENABLE_FASTPATH must default to true");

  // Code inspection to ensure driver invokes attemptFastPath before spawning LLM turn
  const driverSrc = fs.readFileSync(path.join(process.cwd(), "scripts", "survey_driver.mjs"), "utf-8");

  assert.ok(
    driverSrc.includes('import { tryExecuteFastPath } from "./system1_runner.mjs";') ||
    driverSrc.includes("import { tryExecuteFastPath } from './system1_runner.mjs';"),
    "Driver must import tryExecuteFastPath from ./system1_runner.mjs"
  );

  assert.ok(
    driverSrc.includes("export async function attemptFastPath") ||
    driverSrc.includes("export function attemptFastPath"),
    "Driver must export attemptFastPath function"
  );

  assert.ok(
    driverSrc.includes("system1_fastpath_executed"),
    "Driver must publish system1_fastpath_executed telemetry event"
  );

  assert.ok(
    driverSrc.includes("ACTION: system1_fastpath"),
    "Driver must log ACTION: system1_fastpath"
  );

  assert.ok(
    driverSrc.includes("ENABLE_FASTPATH") && driverSrc.includes("attemptFastPath"),
    "Driver main turn loop must check ENABLE_FASTPATH and call attemptFastPath"
  );
}

console.log("PASS test_system1_driver_integration");

import test from "node:test";
import { fakeBidi } from "./bidi_transport_fixture.mjs";
const readonly = await import("../scripts/cdp_readonly.mjs");
const driver = await import("../scripts/survey_driver.mjs");
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, ...args) => {
  const target = new URL(url);
  assert.ok(!["3013", "3014", "3015", "3016", "3017"].includes(target.port), "Tests must not contact the live fleet");
  return originalFetch(url, ...args);
};

test("Driver account recovery and questionnaire discovery use the bound BiDi contexts", async () => {
  const fixture = await fakeBidi({ targets: [
    { context: "account", parent: null, url: "https://www.swagbucks.com/account/summary", children: [] },
    { context: "survey", parent: null, url: "https://partner.example/survey", children: [] },
  ] });
  try {
    const result = await driver.recoverNonSurveyPage(3014, { bidi: fixture.bidi });
    assert.deepEqual(result, { recovered: true, from: "https://www.swagbucks.com/account/summary", to: "https://www.swagbucks.com/surveys" });
    assert.deepEqual(fixture.requests.find(r => r.method === "browsingContext.navigate").params, { url: "https://www.swagbucks.com/surveys", context: "account" });
    assert.equal(await driver.isTargetPageActiveQuestionnaire(3014, { bidi: fixture.bidi }), true);
    assert.equal(fixture.closed, 0);
  } finally { await fixture.bidi.close(); }
});

test("Driver heartbeat reads BiDi titles as well as URLs", async () => {
  let title = "Question 1";
  const fixture = await fakeBidi({ targets: [{ context: "q", parent: null, url: "https://partner.example/survey", children: [] }], evaluate: () => title });
  const heartbeat = driver.createDomLivenessHeartbeat({ port: 3013, pollIntervalMs: 0, bidi: fixture.bidi });
  try {
    await heartbeat.check();
    assert.equal(heartbeat.lastKey, "https://partner.example/survey::Question 1");
    title = "Question 2";
    await heartbeat.check();
    assert.equal(heartbeat.lastKey, "https://partner.example/survey::Question 2");
  } finally { heartbeat.stop(); await fixture.bidi.close(); }
});


test("Agent BiDi binding is callable over HTTP, authenticated, context-scoped, and has no raw WebSocket tool", async () => {
  assert.equal(typeof driver.createAgentBidiInterface, "function");
  const fixture = await fakeBidi({ targets: [{ context: "bound", parent: null, url: "https://app.surveyjunkie.com/", children: [] }], evaluate: () => "Dashboard" });
  const binding = await driver.createAgentBidiInterface({ port: 3013, bidi: fixture.bidi, token: "test-token" });
  const invoke = (method, args = [], token = binding.token) => fetch(binding.url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ method, args }) });
  try {
    assert.equal((await invoke("bidi.targets", [], "wrong-token")).status, 401);
    const targets = await invoke("bidi.targets");
    assert.equal(targets.status, 200);
    assert.equal((await targets.json()).result[0].context, "bound");
    const clicked = await invoke("bidi.click", [10, 20, "bound"]);
    assert.equal(clicked.status, 200);
    assert.ok(fixture.requests.some(r => r.method === "input.performActions" && r.params.context === "bound"));
    const evaluated = await invoke("bidi.evaluate", ["document.title", "bound"]);
    assert.equal((await evaluated.json()).result, "Dashboard");
    const foreign = await invoke("bidi.click", [10, 20, "other-port-context"]);
    assert.equal(foreign.status, 400);
    assert.match((await foreign.json()).error, /bound browser/);
    assert.equal((await invoke("bidi.bidi", ["session.end"])).status, 400);
    assert.equal((await invoke("bidi.click", [10, 20])).status, 400, "An omitted context must not select an unintended tab");
    assert.equal((await invoke("bidi.closeTab", [""])).status, 400, "An empty destructive context must fail closed");
    assert.equal((await invoke("bidi.targets", ["extra"])).status, 400, "Extra arguments must not be delegated");
    assert.equal((await invoke("bidi.click", ["10", 20, "bound"])).status, 400, "Coordinates must be numbers");
    assert.equal((await invoke("bidi.evaluate", [42, "bound"])).status, 400, "Expressions must be strings");
    assert.equal((await invoke("bidi.navigate", ["javascript:location.href='https://example.com'", "bound"])).status, 400, "Unsupported navigation schemes must be rejected");
    assert.equal((await invoke("bidi.setCookie", [[{name:"session",value:"test",domain:"app.surveyjunkie.com"}]])).status, 400, "Cookie/session mutation must not be exposed to the survey agent");
    const rpcError = await invoke("bidi.navigate", ["https://www.swagbucks.com/", "bound"]);
    assert.equal(rpcError.status, 400);
    const env = driver.buildAgentBidiEnv(3013, binding, { BIDI_WS_URL: "ws://private", BIDI_WS_URL_3014: "ws://private-other", SURVEY_CDP_URL: "http://legacy", KEEP: "yes" });
    assert.equal(env.SURVEY_BIDI_RPC_URL, binding.url);
    assert.equal(env.SURVEY_BIDI_RPC_TOKEN, binding.token);
    assert.equal(env.BROWSER_INSTANCE_ID, driver.getBrowserInstanceId(3013));
    assert.equal(env.KEEP, "yes");
    assert.ok(!("BIDI_WS_URL" in env) && !("BIDI_WS_URL_3014" in env) && !("SURVEY_CDP_URL" in env));
    assert.equal(fixture.closed, 0);
  } finally { await binding.close(); await fixture.bidi.close(); }
});

test("Driver's real fast-path runner uses the borrowed BiDi transport without CDP discovery", async () => {
  const controls = [
    { role: "radio", label: "Female", x: 120, y: 220, w: 20, h: 20, isSubmitOrNext: false },
    { role: "radio", label: "Male", x: 120, y: 260, w: 20, h: 20, isSubmitOrNext: false },
    { role: "button", label: "Next", x: 250, y: 380, w: 80, h: 30, isSubmitOrNext: true },
  ];
  const fixture = await fakeBidi({ targets: [{ context: "q", parent: null, url: "https://partner.example/survey", children: [] }], evaluate: ({ expression }) => expression === "document.title" ? "Question" : controls });
  const events = [];
  try {
    const result = await driver.attemptFastPath(3013, { bidi: fixture.bidi, sleepFn: async () => {}, useNeuralLaya: false, publisher: { publish: ev => events.push(ev) }, log: () => {} });
    assert.equal(result.handled, true);
    assert.equal(result.optionClicked, "Female");
    assert.equal(result.nextClicked, true);
    assert.equal(events[0].event, "system1_fastpath_executed");
    assert.ok(fixture.requests.some(r => r.method === "script.evaluate"));
    assert.ok(fixture.requests.some(r => r.method === "input.performActions" && r.params.context === "q"));
    assert.equal(fixture.closed, 0);
    const source = fs.readFileSync("scripts/survey_driver.mjs", "utf8");
    assert.ok(/useNeuralLaya: options\.useNeuralLaya \?\?/.test(source), "Injecting the transport must preserve the runner's original default neural fallback");
  } finally { await fixture.bidi.close(); }
});

test("Legacy runner shim sends only BiDi evaluate/move/click commands on the wire", async () => {
  assert.equal(typeof readonly.createBidiSend, "function");
  const fixture = await fakeBidi({ evaluate: () => ({ hello: "world" }) });
  try {
    const send = readonly.createBidiSend(fixture.bidi, "q");
    assert.deepEqual(await send("Runtime.evaluate", { expression: "({hello:'world'})" }), { result: { value: { hello: "world" } } });
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 20, y: 30 });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: 20, y: 30 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 20, y: 30 });
    assert.deepEqual(fixture.requests.map(r => r.method), ["script.evaluate", "input.performActions", "input.performActions"]);
    assert.deepEqual(fixture.requests.at(-1).params.actions[0].actions.map(a => a.type), ["pointerMove", "pointerDown", "pointerUp"]);
    await assert.rejects(send("Input.dispatchMouseEvent", { type: "unrecognized" }), /Unsupported/);
  } finally { await fixture.bidi.close(); }
});

test("Dashboard launcher reads controls and closes duplicate tabs via BiDi", async () => {
  const { autoLaunchDashboardSurvey } = await import("../scripts/dashboard_launcher.mjs");
  const fixture = await fakeBidi({ targets: [
    { context: "old", parent: null, url: "https://app.surveyjunkie.com/", children: [] },
    { context: "new", parent: null, url: "https://app.surveyjunkie.com/?m=1", children: [] },
  ], evaluate: ({ expression }) => expression === "document.title" ? "Dashboard" : [{ label: "Start Survey", x: 120, y: 220, w: 80, h: 40 }] });
  try {
    const result = await autoLaunchDashboardSurvey(3013, { bidi: fixture.bidi });
    assert.deepEqual(result, { launched: true, action: "modal_start", targetLabel: "Start Survey" });
    assert.deepEqual(fixture.requests.filter(r => r.method === "browsingContext.close").map(r => r.params.context), ["old"]);
    const actions = fixture.requests.filter(r => r.method === "input.performActions");
    assert.ok(actions.some(r => r.params.context === "new" && r.params.actions[0].actions.some(a => a.type === "pointerDown")));
    assert.equal(fixture.closed, 0);
  } finally { await fixture.bidi.close(); }
});

test("Dashboard launch tolerates a duplicate context that already closed", async () => {
  const { autoLaunchDashboardSurvey } = await import("../scripts/dashboard_launcher.mjs");
  const fixture = await fakeBidi({ targets: [
    { context: "stale", parent: null, url: "https://app.surveyjunkie.com/", children: [] },
    { context: "active", parent: null, url: "https://app.surveyjunkie.com/?m=1", children: [] },
  ], fail: r => r.method === "browsingContext.close" ? "no such context" : null,
  evaluate: () => [{ label: "Start Survey", x: 120, y: 220, w: 80, h: 40 }] });
  try {
    const result = await autoLaunchDashboardSurvey(3013, { bidi: fixture.bidi });
    assert.equal(result.launched, true, "Stale duplicate cleanup must not block the selected dashboard");
    assert.ok(fixture.requests.some(r => r.method === "input.performActions" && r.params.context === "active"));
  } finally { await fixture.bidi.close(); }
});

test("Fixture rejects unknown BiDi methods and malformed script targets", async () => {
  const fixture = await fakeBidi();
  try {
    await assert.rejects(fixture.bidi.bidi("browsingContext.typo"), /unknown command/);
    await assert.rejects(fixture.bidi.bidi("script.evaluate", { expression: "document.title" }), /invalid argument/);
  } finally { await fixture.bidi.close(); }
});

test("Platform lock closes wrong BiDi tabs, navigates the lone wrong tab, and propagates failures", async () => {
  const { enforcePlatformLock } = await import("../scripts/platform_lock.mjs");
  const fixture = await fakeBidi({ targets: [
    { context: "wrong", parent: null, url: "https://www.swagbucks.com/surveys", children: [] },
    { context: "right", parent: null, url: "https://app.surveyjunkie.com/", children: [] },
  ] });
  const lone = await fakeBidi({ targets: [{ context: "lone", parent: null, url: "https://www.swagbucks.com/surveys", children: [] }] });
  const broken = await fakeBidi({ targets: [{ context: "broken", parent: null, url: "https://www.swagbucks.com/surveys", children: [] }], fail: r => r.method === "browsingContext.navigate" ? "no such context" : null });
  try {
    assert.deepEqual(await enforcePlatformLock(3013, { bidi: fixture.bidi, log: () => {} }), { recovered: true, hosts: ["www.swagbucks.com"] });
    assert.deepEqual(fixture.requests.find(r => r.method === "browsingContext.close").params, { context: "wrong" });
    assert.equal((await enforcePlatformLock(3013, { bidi: lone.bidi, log: () => {} })).recovered, true);
    assert.deepEqual(lone.requests.find(r => r.method === "browsingContext.navigate").params, { context: "lone", url: "https://app.surveyjunkie.com/" });
    await assert.rejects(enforcePlatformLock(3013, { bidi: broken.bidi, log: () => {} }), /no such context/);
  } finally { await Promise.all([fixture.bidi.close(), lone.bidi.close(), broken.bidi.close()]); }
});

test("Read-only capture decodes BiDi values without navigation, input, or session creation", async () => {
  const fixture = await fakeBidi({ targets: [{ context: "page", parent: null, url: "https://app.surveyjunkie.com/", children: [] }], evaluate: () => ({ title: "Dashboard", url: "https://app.surveyjunkie.com/", text: "Balance 100" }) });
  try {
    const result = await readonly.readContainer({ port: 3013, bidi: fixture.bidi });
    assert.deepEqual(result, { ok: true, port: 3013, url: "https://app.surveyjunkie.com/", title: "Dashboard", text: "Balance 100", screenshot_b64: "iVBORw0KGgo=", error: null });
    assert.deepEqual(fixture.requests.map(r => r.method), ["browsingContext.getTree", "browsingContext.captureScreenshot", "script.evaluate"]);
    assert.equal(fixture.closed, 0);
    const discoveryRequests = [];
    const unavailable = await readonly.readContainer({ port: 3013, sessionFile: null,
      fetchFn: async (url, options) => {
        discoveryRequests.push([url, options.method]);
        return { ok: true, json: async () => ({ value: { ready: true } }) };
      },
    });
    assert.equal(unavailable.ok, false);
    assert.match(unavailable.error, /BiDi session unavailable/);
    assert.deepEqual(discoveryRequests, [["http://127.0.0.1:3013/wd/status", "GET"]]);
  } finally { await fixture.bidi.close(); }
});

test("Owned WebDriver sessions are deleted on close and connection failure, borrowed sessions are retained", async () => {
  const requests = [];
  const fakeFetch = async (url, options) => {
    requests.push([url, options.method]);
    return { ok: true, json: async () => ({ value: { sessionId: "owned-a", capabilities: { webSocketUrl: "ws://localhost:9222/session/owned-a" } } }) };
  };
  const fixture = await fakeBidi();
  const client = await readonly.connectBidi(3013, { createSession: true, sessionFile: null, fetchFn: fakeFetch, clientFactory: () => fixture.bidi });
  await client.close();
  await client.close();
  assert.deepEqual(requests, [
    ["http://127.0.0.1:3013/wd/session", "POST"],
    ["http://127.0.0.1:3013/wd/session/owned-a", "DELETE"],
  ]);
  assert.equal(fixture.closed, 1, "Owner cleanup must be idempotent");
  requests.length = 0;
  let transportClosed = 0;
  await assert.rejects(readonly.connectBidi(3013, { createSession: true, sessionFile: null, fetchFn: fakeFetch,
    clientFactory: () => ({ connect: async () => { throw new Error("socket failed"); }, close: async () => { transportClosed++; } }),
  }), /socket failed/);
  assert.equal(transportClosed, 1);
  assert.equal(requests.at(-1)[1], "DELETE", "Failed connection must release its newly created WebDriver session");
  requests.length = 0;
  const borrowed = await fakeBidi();
  const attached = await readonly.connectBidi(3013, { wsUrl: "ws://localhost:9222/session/existing", fetchFn: fakeFetch, clientFactory: () => borrowed.bidi });
  await attached.close();
  assert.equal(requests.length, 0, "Attaching to an existing session must never delete it");
  const malformedRequests = [];
  await assert.rejects(readonly.connectBidi(3013, { createSession: true, sessionFile: null, fetchFn: async (url, options) => {
    malformedRequests.push(options.method);
    return { ok: true, json: async () => ({ value: { sessionId: "malformed", capabilities: {} } }) };
  } }), /missing webSocketUrl/);
  assert.deepEqual(malformedRequests, ["POST", "DELETE"], "A malformed bootstrap must still release its created session");
  const deleteFailure = await fakeBidi();
  const deleteFailureClient = await readonly.connectBidi(3013, { createSession: true, sessionFile: null, clientFactory: () => deleteFailure.bidi, fetchFn: async (url, options) => {
    if (options.method === "DELETE") return { ok: false, status: 503 };
    return fakeFetch(url, options);
  } });
  await assert.rejects(deleteFailureClient.close(), /BiDi session deletion HTTP 503/, "Cleanup errors must be observable");
});

test("BiDi connection bootstrap uses WebDriver HTTP and remaps the returned socket to the bound port", async () => {
  assert.equal(typeof readonly.connectBidi, "function", "Scoped helpers must expose connectBidi");
  const fixture = await fakeBidi();
  let constructed;
  const calls = [];
  const bidi = await readonly.connectBidi(3013, {
    createSession: true, sessionFile: null,
    fetchFn: async (url, options) => {
      calls.push([url, options]);
      return { ok: true, json: async () => ({ value: { sessionId: "session-a", capabilities: { webSocketUrl: "ws://localhost:9222/session/session-a" } } }) };
    },
    clientFactory: options => { constructed = options; return fixture.bidi; },
  });
  assert.equal(bidi, fixture.bidi);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "http://127.0.0.1:3013/wd/session");
  assert.equal(calls[0][1].method, "POST");
  assert.deepEqual(JSON.parse(calls[0][1].body).capabilities.alwaysMatch, { browserName: "firefox", pageLoadStrategy: "eager", webSocketUrl: true });
  assert.equal(constructed.wsUrl, "ws://127.0.0.1:3013/cdp/session/session-a");
  await bidi.close();
});
