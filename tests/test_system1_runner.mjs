// tests/test_system1_runner.mjs — Paced Fast-Path Execution Engine Unit Tests
import assert from "node:assert/strict";
import http from "node:http";
import { WebSocketServer } from "ws";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { BidiClient } from "../scripts/bidi_control.mjs";
import { tryExecuteFastPath, withBidiSession, withCDPSession, guardNextClick, resetNextGuard } from "../scripts/system1_runner.mjs";
import { MEI_LIN_CHEN_PERSONA } from "../scripts/system1_decision.mjs";

await test('1. tryExecuteFastPath handles demographic choice, paces reading/dwell, clicks option and next button', async () => {
  const mouseEvents = [];
  const sleepCalls = [];

  const mockSend = async (method, params) => {
    if (method === "Runtime.evaluate") {
      // Simulate harvestControls in-page script evaluation
      return {
        result: {
          value: [
            {
              role: "radio",
              label: "Male",
              tag: "input",
              type: "radio",
              x: 150,
              y: 200,
              w: 20,
              h: 20,
              checked: false,
              isSubmitOrNext: false,
            },
            {
              role: "radio",
              label: "Female",
              tag: "input",
              type: "radio",
              x: 150,
              y: 240,
              w: 20,
              h: 20,
              checked: false,
              isSubmitOrNext: false,
            },
            {
              role: "radio",
              label: "Prefer not to say",
              tag: "input",
              type: "radio",
              x: 150,
              y: 280,
              w: 20,
              h: 20,
              checked: false,
              isSubmitOrNext: false,
            },
            {
              role: "button",
              label: "Next",
              tag: "button",
              type: "submit",
              x: 300,
              y: 400,
              w: 100,
              h: 40,
              checked: false,
              isSubmitOrNext: true,
            },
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

  const mockSleep = async (ms) => {
    sleepCalls.push(ms);
  };

  const result = await tryExecuteFastPath(3013, {
    send: mockSend,
    persona: MEI_LIN_CHEN_PERSONA,
    sleepFn: mockSleep,
  });

  assert.equal(result.handled, true, "fast-path should handle standard choice");
  assert.equal(result.action, "fastpath_completed");
  assert.equal(result.optionClicked, "Female");
  assert.equal(result.nextClicked, true);
  assert.ok(result.pacedMs > 0, "must record total paced duration");
  assert.ok(result.decision && result.decision.canHandle === true);
  assert.equal(result.decision.targetControl.label, "Female");

  // Verify pacing dwell milestones were recorded
  // readingMs, preClickDwellMs, postClickDwellMs, preSubmitDwellMs
  assert.ok(sleepCalls.length >= 3, `expected at least 3 dwell intervals, got ${sleepCalls.length}`);
  const totalSlept = sleepCalls.reduce((sum, d) => sum + d, 0);
  assert.equal(result.pacedMs, totalSlept, "total paced ms must match slept intervals");

  // Verify mouse events: option click + next button click
  const pressedEvents = mouseEvents.filter((e) => e.type === "mousePressed");
  const releasedEvents = mouseEvents.filter((e) => e.type === "mouseReleased");
  assert.equal(pressedEvents.length, 2, "must dispatch 2 mousePressed events (option + next)");
  assert.equal(releasedEvents.length, 2, "must dispatch 2 mouseReleased events (option + next)");

  // Female is at (150, 240) size 20x20 -> press coords should be near center
  assert.ok(pressedEvents[0].x >= 140 && pressedEvents[0].x <= 180, `female click x=${pressedEvents[0].x}`);
  assert.ok(pressedEvents[0].y >= 230 && pressedEvents[0].y <= 270, `female click y=${pressedEvents[0].y}`);

  // Next button is at (300, 400) size 100x40 -> press coords should be near center
  assert.ok(pressedEvents[1].x >= 280 && pressedEvents[1].x <= 420, `next click x=${pressedEvents[1].x}`);
  assert.ok(pressedEvents[1].y >= 380 && pressedEvents[1].y <= 440, `next click y=${pressedEvents[1].y}`);
});

await test('consent pages click the answer control and actual Continue button', async () => {
  const mouseEvents = [];
  const mockSend = async (method, params) => {
    if (method === "Runtime.evaluate") return { result: { value: {
      url: "https://example.test/consent/123",
      isConsentPage: true,
      question: "I want to continue with the other survey...",
      controls: [
        { role: "radio", type: "radio", label: "I want to continue with the other survey... Yes", checked: false, x: 100, y: 200, w: 20, h: 20, isSubmitOrNext: false },
        { role: "button", tag: "button", label: "Continue", x: 300, y: 400, w: 100, h: 40, isSubmitOrNext: true },
      ],
    } } };
    if (method === "Input.dispatchMouseEvent") { mouseEvents.push(params); return {}; }
    return {};
  };
  const result = await tryExecuteFastPath(3014, { send: mockSend, sleepFn: async () => {} });
  assert.equal(result.action, "consent_page_submitted");
  assert.equal(result.nextClicked, true);
  assert.equal(mouseEvents.filter((e) => e.type === "mousePressed").length, 2);
});

await test('2. tryExecuteFastPath handles question without next button', async () => {
  const mouseEvents = [];
  const sleepCalls = [];

  const mockSend = async (method, params) => {
    if (method === "Runtime.evaluate") {
      return {
        result: {
          value: [
            { role: "radio", label: "Female", x: 100, y: 200, w: 20, h: 20, isSubmitOrNext: false },
            { role: "radio", label: "Male", x: 100, y: 240, w: 20, h: 20, isSubmitOrNext: false },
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

  const result = await tryExecuteFastPath(3013, {
    send: mockSend,
    sleepFn: async (ms) => sleepCalls.push(ms),
  });

  assert.equal(result.handled, true);
  assert.equal(result.optionClicked, "Female");
  assert.equal(result.nextClicked, false);
  const pressedEvents = mouseEvents.filter((e) => e.type === "mousePressed");
  assert.equal(pressedEvents.length, 1, "only 1 click when no next button is present");
});

await test('2b. tryExecuteFastPath handles multi-option selection (rhyming attention check)', async () => {
  const mouseEvents = [];
  const sleepCalls = [];

  const mockSend = async (method, params) => {
    if (method === "Runtime.evaluate") {
      return {
        result: {
          value: {
            question: "Which of the following two words rhyme with \"cry\"? Please select the two words that apply.",
            controls: [
              { role: "checkbox", label: "Bake", x: 100, y: 150, w: 20, h: 20, isSubmitOrNext: false },
              { role: "checkbox", label: "Buy", x: 100, y: 200, w: 20, h: 20, isSubmitOrNext: false },
              { role: "checkbox", label: "Shy", x: 100, y: 250, w: 20, h: 20, isSubmitOrNext: false },
              { role: "checkbox", label: "Make", x: 100, y: 300, w: 20, h: 20, isSubmitOrNext: false },
              { role: "button", label: "Next", x: 200, y: 380, w: 80, h: 30, isSubmitOrNext: true },
            ],
          },
        },
      };
    }
    if (method === "Input.dispatchMouseEvent") {
      mouseEvents.push(params);
      return {};
    }
    return {};
  };

  const result = await tryExecuteFastPath(3013, {
    send: mockSend,
    sleepFn: async (ms) => sleepCalls.push(ms),
  });

  assert.equal(result.handled, true);
  assert.equal(result.optionClicked, "Buy, Shy");
  assert.equal(result.nextClicked, true);
  const pressedEvents = mouseEvents.filter((e) => e.type === "mousePressed");
  assert.equal(pressedEvents.length, 3, "2 checkbox clicks + 1 next button click");
});

await test('3. tryExecuteFastPath falls back cleanly to System 2 on textarea / complex controls', async () => {
  let clickDispatched = false;

  const mockSend = async (method, params) => {
    if (method === "Runtime.evaluate") {
      return {
        result: {
          value: [
            { role: "radio", label: "Yes", x: 100, y: 200, isSubmitOrNext: false },
            { role: "radio", label: "No", x: 100, y: 240, isSubmitOrNext: false },
            { role: "textbox", tag: "textarea", label: "Please explain your feedback in detail", isSubmitOrNext: false },
            { role: "button", label: "Next", x: 200, y: 350, isSubmitOrNext: true },
          ],
        },
      };
    }
    if (method === "Input.dispatchMouseEvent") {
      clickDispatched = true;
      return {};
    }
    return {};
  };

  const result = await tryExecuteFastPath(3013, { send: mockSend });
  assert.equal(result.handled, false);
  assert.equal(result.reason, "needs_system2");
  assert.equal(clickDispatched, false, "must not click anything on fallback");
});

await test('4. tryExecuteFastPath falls back cleanly on ambiguous or low-confidence questions', async () => {
  let clickDispatched = false;

  const mockSend = async (method, params) => {
    if (method === "Runtime.evaluate") {
      return {
        result: {
          value: [
            { role: "radio", label: "Quantum Flux", x: 100, y: 200, isSubmitOrNext: false },
            { role: "radio", label: "Dark Matter", x: 100, y: 240, isSubmitOrNext: false },
          ],
        },
      };
    }
    if (method === "Input.dispatchMouseEvent") {
      clickDispatched = true;
      return {};
    }
    return {};
  };

  const result = await tryExecuteFastPath(3013, { send: mockSend });
  assert.equal(result.handled, false);
  assert.equal(result.reason, "needs_system2");
  assert.equal(clickDispatched, false);
});

await test('5. tryExecuteFastPath handles empty controls and harvest errors gracefully', async () => {
  // A. Empty controls
  const emptySend = async (method) => ({
    result: { value: [] },
  });
  const emptyResult = await tryExecuteFastPath(3013, { send: emptySend });
  assert.equal(emptyResult.handled, false);
  assert.equal(emptyResult.reason, "no_controls");

  // B. Harvest evaluation failure
  const failingSend = async () => ({
    exceptionDetails: { text: "Protocol error: page crashed" },
  });
  const failResult = await tryExecuteFastPath(3013, { send: failingSend });
  assert.equal(failResult.handled, false);
  assert.ok(failResult.reason.includes("harvest_error") || failResult.reason.includes("Protocol error"));
});

await test('6. tryExecuteFastPath standalone port invocation over BiDi session', async () => {
  const deadPortResult = await tryExecuteFastPath(59999, { timeoutMs: 300, wsUrl: "ws://127.0.0.1:59999/session/dead" });
  assert.equal(deadPortResult.handled, false);
  assert.ok(deadPortResult.reason.startsWith("bidi_connection_failed:"), deadPortResult.reason);

  const httpRequests = [];
  const commands = [];
  let wsServerConnected = false;
  const httpServer = http.createServer((req, res) => {
    httpRequests.push(req.url);
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on("upgrade", (request, socket, head) => {
    assert.equal(request.url, "/cdp/session/test");
    wss.handleUpgrade(request, socket, head, ws => wss.emit("connection", ws, request));
  });
  const controls = [
    { role: "radio", label: "Female", x: 100, y: 200, w: 20, h: 20, isSubmitOrNext: false },
    { role: "radio", label: "Male", x: 100, y: 240, w: 20, h: 20, isSubmitOrNext: false },
    { role: "button", label: "Next", x: 200, y: 350, w: 80, h: 30, isSubmitOrNext: true },
  ];
  wss.on("connection", ws => {
    wsServerConnected = true;
    ws.on("message", data => {
      const command = JSON.parse(data.toString());
      commands.push(command);
      let result = {};
      if (command.method === "browsingContext.getTree") {
        result = { contexts: [{ context: "target-page-1", url: "https://survey.example.com/start", children: [] }] };
      } else if (command.method === "script.evaluate") {
        assert.equal(command.params.target.context, "target-page-1");
        const expression = command.params.expression;
        const value = expression.includes("checkVisibility") || expression.includes("visibleControls") ? controls : null;
        result = { type: "success", realm: "test-realm", result: encodeRemoteValue(value) };
      } else if (command.method === "script.addPreloadScript") {
        assert.deepEqual(command.params.contexts, ["target-page-1"]);
        if (typeof command.params.functionDeclaration !== "string" || Object.hasOwn(command.params, "function")) {
          ws.send(JSON.stringify({ type: "error", id: command.id, error: "invalid argument", message: "addPreloadScript requires functionDeclaration" }));
          return;
        }
        result = { script: "cursor-preload" };
      } else {
        assert.ok(["input.performActions", "browsingContext.activate"].includes(command.method), command.method);
        assert.equal(command.params.context, "target-page-1");
      }
      ws.send(JSON.stringify({ type: "success", id: command.id, result }));
    });
  });
  await new Promise(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  const serverPort = httpServer.address().port;
  try {
    const fastResult = await tryExecuteFastPath(serverPort, {
      wsUrl: "ws://container:9222/session/test", useNeuralLaya: false,
      sleepFn: async () => {}, stepDelayMs: 0, dwellMs: 0, holdMs: 0, settleMs: 0,
    });
    assert.equal(wsServerConnected, true, "BiDi server received connection");
    assert.equal(fastResult.handled, true, fastResult.reason);
    assert.equal(fastResult.optionClicked, "Female");
    assert.equal(fastResult.nextClicked, true);
    assert.ok(commands.some(c => c.method === "script.evaluate"), "BiDi received evaluate command");
    assert.ok(commands.some(c => c.method === "script.addPreloadScript"), "BiDi registered virtual cursor preload");
    assert.equal(commands.filter(c => c.method === "input.performActions" && c.params.actions[0].actions.some(a => a.type === "pointerDown")).length, 2);
    assert.deepEqual(httpRequests, [], "must not request CDP target lists or create a WebDriver session");
  } finally {
    for (const ws of wss.clients) ws.terminate();
    await new Promise(resolve => wss.close(resolve));
    if (typeof httpServer.closeAllConnections === "function") httpServer.closeAllConnections();
    await new Promise(resolve => httpServer.close(resolve));
  }
});

await test('7. tryExecuteFastPath neural Laya decision integration', async () => {
  const mockElements = [
    { role: "radio", label: "I rent an apartment", x: 100, y: 200, w: 20, h: 20, isSubmitOrNext: false },
    { role: "radio", label: "I own a single-family home", x: 100, y: 240, w: 20, h: 20, isSubmitOrNext: false },
    { role: "radio", label: "I live with parents", x: 100, y: 280, w: 20, h: 20, isSubmitOrNext: false },
    { role: "button", label: "Next", x: 200, y: 350, w: 80, h: 30, isSubmitOrNext: true }
  ];

  const mockSend = async (method, params) => {
    if (method === "Runtime.evaluate") {
      return { result: { value: mockElements } };
    }
    return {};
  };

  // Mock neural fetchFn for deterministic offline testing
  const mockFetchFn = async () => ({
    model: "laya-english",
    answers: {
      survey_question: {
        type: "choice",
        choice: "I own a single-family home",
        confidence: 0.92,
        probabilities: {
          "I rent an apartment": 0.05,
          "I own a single-family home": 0.92,
          "I live with parents": 0.03
        }
      }
    }
  });

  const res = await tryExecuteFastPath(3013, {
    send: mockSend,
    sleepFn: async () => {},
    useNeuralLaya: true,
    fetchFn: mockFetchFn,
  });

  assert.equal(res.handled, true, "neural Laya handled the question");
  assert.equal(res.optionClicked, "I own a single-family home");
  assert.equal(res.nextClicked, true);
  assert.ok(res.decision.reason.includes("unsloth_laya_neural"));
});

await test("BiDi session selects descendant survey contexts and never closes a borrowed client", async () => {
  let closed = false;
  const calls = [];
  const bidi = {
    targets: async () => [{ context: "portal", url: "https://www.swagbucks.com/surveys", children: [
      { context: "survey-frame", url: "https://survey.example.com/question", children: [] },
    ] }],
    evaluate: async (expression, context) => { calls.push(["evaluate", expression, context]); return "Survey"; },
    navigate: async (url, context) => { calls.push(["navigate", url, context]); },
    pointerMove: async (x, y, context) => { calls.push(["move", x, y, context]); },
    click: async (x, y, context) => { calls.push(["click", x, y, context]); },
    close: async () => { closed = true; },
  };
  const value = await withBidiSession(59999, { bidi }, async (client, context, meta) => {
    assert.equal(client, bidi);
    assert.equal(context, "survey-frame");
    assert.equal(meta.isIframe, true);
    assert.equal(meta.target.parent, "portal");
    return 42;
  });
  assert.equal(value, 42);
  await withCDPSession(59999, { bidi }, async send => {
    assert.deepEqual(await send("Runtime.evaluate", { expression: "document.title" }), { result: { value: "Survey" } });
    await send("Page.navigate", { url: "https://survey.example.com/next" });
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 20 });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 20 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 10, y: 20 });
  });
  assert.deepEqual(calls, [
    ["evaluate", "document.title", "survey-frame"],
    ["navigate", "https://survey.example.com/next", "survey-frame"],
    ["move", 10, 20, "survey-frame"], ["click", 10, 20, "survey-frame"],
  ]);
  const failure = new Error("callback failure");
  await assert.rejects(withBidiSession(59999, { bidi }, async () => { throw failure; }), error => error === failure);
  assert.equal(closed, false, "borrowed driver connection must survive success and failure");
});

await test("BiDi fast path preserves harvest failures and the unanswered Next guard", async () => {
  const failure = new Error("BiDi script exception: page crashed");
  const result = await tryExecuteFastPath(59999, {
    bidi: { evaluate: async () => { throw failure; } }, context: "failed-page", useNeuralLaya: false,
  });
  assert.equal(result.handled, false);
  assert.equal(result.reason, "harvest_error: BiDi script exception: page crashed");
  resetNextGuard();
  try {
    const guard = await guardNextClick({ evaluate: async (expression, context) => {
      assert.equal(context, "unanswered-page");
      assert.ok(expression.includes("unansweredRadio"));
      return { sig: "page|question", errors: [], unansweredRadio: ["q1"], emptyRequired: [] };
    } }, { context: "unanswered-page", strict: true });
    assert.equal(guard.allow, false);
    assert.equal(guard.reason, "validation_unanswered");
    assert.deepEqual(guard.scan.unansweredRadio, ["q1"]);
  } finally {
    resetNextGuard();
  }
});

await test("fast path completes in under 50ms", async (t) => {
  const commands = [];
  const controls = [
    { role: "radio", label: "Female", x: 100, y: 200, w: 20, h: 20, isSubmitOrNext: false },
    { role: "radio", label: "Male", x: 100, y: 240, w: 20, h: 20, isSubmitOrNext: false },
    { role: "button", label: "Next", x: 200, y: 350, w: 80, h: 30, isSubmitOrNext: true },
  ];
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise(resolve => wss.once("listening", resolve));
  wss.on("connection", ws => ws.on("message", data => {
    const command = JSON.parse(data.toString());
    commands.push(command);
    let result = {};
    if (command.method === "script.evaluate") {
      const expression = command.params.expression;
      const value = expression.includes("visibleControls") || expression.includes("checkVisibility")
        ? controls : null;
      result = { type: "success", realm: "test-realm", result: encodeRemoteValue(value) };
    }
    ws.send(JSON.stringify({ type: "success", id: command.id, result }));
  }));
  const bidi = new BidiClient({ wsUrl: `ws://127.0.0.1:${wss.address().port}` });
  try {
    // Connection setup is outside the budget: the fast path borrows a persistent socket.
    await bidi.connect();
    const start = performance.now();
    const result = await tryExecuteFastPath(59999, {
      bidi, context: "timing-page", useNeuralLaya: false,
      // Exclude intentional reading/hover/hold/settle and trajectory pacing, not computation or I/O.
      sleepFn: async () => {}, stepDelayMs: 0, dwellMs: 0, holdMs: 0, settleMs: 0,
    });
    const elapsed = performance.now() - start;
    assert.equal(result.handled, true, result.reason);
    assert.equal(result.optionClicked, "Female");
    assert.equal(result.nextClicked, true);
    assert.equal(commands.filter(c => c.method === "input.performActions" &&
      c.params.actions[0].actions.some(a => a.type === "pointerDown")).length, 2);
    assert.ok(commands.some(c => c.method === "script.evaluate"));
    assert.ok(commands.every(c => c.method === "browsingContext.getTree" || c.params.context === "timing-page" || c.params.target?.context === "timing-page"));
    assert.ok(elapsed < 50, `fast path took ${elapsed}ms (budget: 50ms)`);
    t.diagnostic(`fast path elapsed: ${elapsed}ms (budget: 50ms)`);
  } finally {
    await bidi.close();
    for (const ws of wss.clients) ws.terminate();
    await new Promise(resolve => wss.close(resolve));
  }
});

function encodeRemoteValue(value) {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) return { type: "array", value: value.map(encodeRemoteValue) };
  if (typeof value === "object") return { type: "object", value: Object.entries(value).map(([k, v]) => [k, encodeRemoteValue(v)]) };
  return { type: typeof value, value };
}

console.log("PASS: test_system1_runner");
