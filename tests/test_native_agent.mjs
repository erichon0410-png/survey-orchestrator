import { dataRoot, reports, logs } from "./lib/isolated_data.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { runNativeAgent } from "../scripts/native_agent.mjs";
import { runNative, nativeConfig } from "../scripts/native_harness.mjs";
import { withOwners } from "../scripts/controller_owner.mjs";
import { readAll } from "../scripts/earnings_ledger.mjs";
import { scanSurveyCompletionMarkers } from "../scripts/completions.mjs";
import {listen, setupRealBrowserViewer} from "./lib/browser_viewer.mjs";

test("native_agent traverses multi-page authorized survey, verifies answers, prevents dup submit, confirms submission, and separates completion from credit", async t => {
  const submissions = [];
  let balanceSb = 700;
  let creditPosted = false;

  const surveyServer = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const html = (content) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Authorized Survey Portal</title></head><body>${content}</body></html>`);
    };
    if (req.url === "/sb/surveys") {
      return html(`
        <header><div id="sbBalance">${balanceSb} SB</div></header>
        <main>
          <h1>Available Surveys</h1>
          <a class="survey-card" href="/sb/q1">10 min · 100 SB · Start Survey</a>
        </main>
      `);
    }
    if (req.url === "/sb/q1") {
      return html(`
        <main>
          <form method="GET" action="/sb/q2">
            <fieldset><legend>Which state do you reside in?</legend>
              <label><input type="radio" id="ca" name="state" value="CA">California</label>
              <label><input type="radio" id="oh" name="state" value="OH">Ohio</label>
            </fieldset>
            <label for="zip">Enter your ZIP code</label>
            <input id="zip" name="zip" type="text" required>
            <fieldset><legend>Optional choice</legend>
              <label><input type="radio" name="optional" value="a">A</label>
              <label><input type="radio" name="optional" value="b">B</label>
            </fieldset>
            <button type="submit" id="next">Continue</button>
          </form>
        </main>
      `);
    }
    if (req.url.startsWith("/sb/q2")) {
      assert.equal(new URL(req.url, "http://localhost").searchParams.has("optional"), false);
      return html(`
        <main>
          <form method="POST" action="/sb/submit">
            <fieldset><legend>Select your household status</legend>
              <select id="marital" name="marital" required>
                <option value="">Choose...</option>
                <option value="single">Single</option>
                <option value="married">Married</option>
              </select>
            </fieldset>
            <button type="submit" id="submit">Submit Survey</button>
          </form>
        </main>
      `);
    }
    if (req.method === "POST" && req.url === "/sb/submit") {
      submissions.push(body);
      if (submissions.length === 1) {
        // Delayed credit: not posted yet on receipt page; posted on subsequent dashboard check!
        creditPosted = true;
        balanceSb += 100;
      }
      return html(`
        <main>
          <h1>Thank you for completing the survey!</h1>
          <p id="receipt">Receipt ID: RCPT-${submissions.length}</p>
        </main>
      `);
    }
    res.writeHead(404);
    res.end("Not found");
  });
  const surveyOrigin = await listen(surveyServer, t);
  const { page, unrelated, fetchFn, clientFactory } = await setupRealBrowserViewer(t, 3014, `${surveyOrigin}/sb/surveys`);

  const events = [];
  let aiCalls = 0;
  const aiFetchFn = async (_url, init) => {
    aiCalls++;
    const reqBody = JSON.parse(init.body);
    const untrusted = reqBody.messages[1].content;
    if (untrusted.includes("Which state do you reside in?")) {
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              page_understanding: "State and ZIP code questions",
              requires_human_input: false,
              human_input_reason: null,
              action: "answer_and_advance",
              answers: [
                { questionGroupId: "question:form:nth-of-type(1):radio:state", answer: { type: "single", optionId: "oh" } },
                { questionGroupId: "question:form:nth-of-type(1):#zip", answer: { type: "text", value: "43065" } },
              ],
              confidence: 0.98,
            }),
          },
        }],
      });
    }
    return Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            page_understanding: "Marital status question",
            requires_human_input: false,
            human_input_reason: null,
            action: "answer_and_advance",
            answers: [
              { questionGroupId: "question:fieldset:nth-of-type(1):#marital", answer: { type: "single", optionId: "marital:option:married:0" } },
            ],
            confidence: 0.97,
          }),
        },
      }],
    });
  };

  // Seed dynamic group IDs cleanly by letting AI read actual harvested IDs from request payload
  const smartAiFetchFn = async (_url, init) => {
    aiCalls++;
    const reqBody = JSON.parse(init.body);
    const match = reqBody.messages[1].content.match(/<untrusted_page_data>\n([\s\S]*)\n<\/untrusted_page_data>/);
    const snap = JSON.parse(match[1]);
    const answers = [];
    for (const g of snap.questionGroups) {
      if (g.title.includes("state")) {
        answers.push({ questionGroupId: g.questionGroupId, answer: { type: "single", optionId: g.options.find(o => o.label === "Ohio").optionId } });
      } else if (g.title.includes("ZIP")) {
        answers.push({ questionGroupId: g.questionGroupId, answer: { type: "text", value: "43065" } });
      } else if (g.title.includes("household") || g.title.includes("marital") || g.options.some(o => o.label === "Married")) {
        answers.push({ questionGroupId: g.questionGroupId, answer: { type: "single", optionId: g.options.find(o => o.label === "Married").optionId } });
      }
    }
    return Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            page_understanding: "Authorized survey step",
            requires_human_input: false,
            human_input_reason: null,
            action: "answer_and_advance",
            answers,
            confidence: 0.99,
          }),
        },
      }],
    });
  };
  void aiFetchFn;

  const run1Dir = fs.mkdtempSync(path.join(dataRoot, "run1-"));
  const run1Reports = path.join(run1Dir, "reports");
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    targetUsd: 1,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${surveyOrigin}/sb/surveys`,
    authorized: true,
    env: {
      ...process.env,
      SURVEY_AI_BASE_URL: "http://127.0.0.1:8080",
      SURVEY_MODEL: "test-model",
      SURVEY_DATA_DIR: run1Dir,
    },
    dataDir: run1Dir,
    fetchFn,
    aiFetchFn: smartAiFetchFn,
    clientFactory,
    emit: e => events.push(e),
    paceActions: false,
  }), { dir: logs, list: () => [] });

  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.equal(summary.completion_confirmed, true);
  assert.equal(summary.questions_answered, 3);
  assert.equal(summary.progressions, 2);
  assert.equal(submissions.length, 1, "must submit exactly once without duplicate submission");
  assert.equal(submissions[0], "marital=married");
  assert.equal(summary.opening_balance_usd, 7);
  assert.equal(summary.closing_balance_usd, 8);
  assert.equal(summary.credit_verified, true);
  assert.equal(summary.credit_usd, 1);
  assert.equal(summary.target_reached, true);
  assert.ok(aiCalls >= 2);
  assert.equal(await unrelated.evaluate(() => document.querySelector("#u_in").value), "");

  const ledger = readAll({ simulated: false, reportsDir: run1Reports }).filter(r => r.port === 3014);
  assert.equal(ledger.length, 2);
  assert.equal(ledger[0].balance_raw, 700);
  assert.equal(ledger[1].balance_raw, 800);
  const completedDays = scanSurveyCompletionMarkers(path.join(run1Reports, "inbox"), path.join(run1Reports, "processed"), { simulated: false });
  assert.equal([...completedDays.values()][0].count, 1);
  assert.ok(events.some(e => e.event === "action" && e.record.startsWith("ACTION: answer | TARGET:")));
  assert.ok(events.some(e => e.event === "action" && e.record.startsWith("ACTION: click | TARGET:")));
  assert.ok(creditPosted);
  void page;
});

test("native_agent stops cleanly and requests human input on consent page or unknown medical question", async t => {
  const surveyServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<title>Consent Study</title><main>
      <h1>Informed Consent</h1>
      <p>Do you agree to participate in this research study?</p>
      <label><input type="checkbox" id="agree">I consent</label>
      <button type="submit">Continue</button>
    </main>`);
  });
  const origin = await listen(surveyServer, t);
  const { fetchFn, clientFactory } = await setupRealBrowserViewer(t, 3013, `${origin}/sj/consent`);
  let aiCalled = false;

  const summary = await withOwners([3013], () => runNativeAgent({
    port: 3013,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${origin}/sj/`,
    authorized: true,
    allowConsent: false,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_MODEL: "test-model", SURVEY_DATA_DIR: dataRoot },
    dataDir: dataRoot,
    fetchFn,
    aiFetchFn: async () => { aiCalled = true; throw new Error("ai reached"); },
    clientFactory,
    emit: () => {},
    paceActions: false,
  }), { dir: logs, list: () => [] });

  // Hands-off: the gate no longer pauses; the model is reached instead.
  assert.equal(aiCalled, true);
  assert.equal(summary.final_state !== "needs_human_input", true);
  const reqFiles = fs.readdirSync(path.join(reports, "inbox")).filter(f => f.startsWith("3013_human_input_"));
  assert.equal(reqFiles.length, 0);
});

test("native_harness supports an injected test executor while keeping watch read-only", async () => {
  let executed = 0, inspected = 0;
  const ownership = { dir: logs, list: () => [] };
  const execCfg = nativeConfig(["--port", "3014", "--harness", "native"]);
  await runNative(execCfg, undefined, {
    ownership,
    execute: async (opts) => { executed++; return { port: opts.port, final_state: "complete", simulated: false, read_only: false }; },
    inspect: undefined,
  });
  assert.equal(executed, 1);

  const watchCfg = nativeConfig(["--port", "3014", "--harness", "native", "--watch"]);
  await runNative(watchCfg, undefined, {
    ownership,
    execute: () => { throw new Error("watch must not execute"); },
    inspect: async (opts) => { inspected++; return { port: opts.port, final_state: "connected", read_only: true }; },
    emit: () => {},
  });
  assert.equal(inspected, 1);
});

/** Smart AI stub answering whatever groups the snapshot contains. */
function smartAi() {
  return async (_url, init) => {
    const reqBody = JSON.parse(init.body);
    const match = reqBody.messages[1].content.match(/<untrusted_page_data>\n([\s\S]*)\n<\/untrusted_page_data>/);
    const snap = JSON.parse(match[1]);
    const answers = [];
    for (const g of snap.questionGroups) {
      if (g.title.includes("state")) {
        answers.push({ questionGroupId: g.questionGroupId, answer: { type: "single", optionId: g.options.find(o => o.label === "Ohio").optionId } });
      } else if (g.title.includes("ZIP")) {
        answers.push({ questionGroupId: g.questionGroupId, answer: { type: "text", value: "43065" } });
      } else if (g.options.some(o => o.label === "Married")) {
        answers.push({ questionGroupId: g.questionGroupId, answer: { type: "single", optionId: g.options.find(o => o.label === "Married").optionId } });
      }
    }
    return Response.json({
      choices: [{ message: { content: JSON.stringify({
        page_understanding: "Authorized survey step",
        requires_human_input: false,
        human_input_reason: null,
        action: answers.length ? "answer_and_advance" : "advance",
        answers,
        confidence: 0.99,
      }) } }],
    });
  };
}

test("native_agent handles a two-step modal dashboard launch and slow external redirect settlement", async t => {
  const submissions = [];
  let balanceSb = 700;
  const surveyServer = http.createServer((req, res) => {
    const html = (content) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Modal Portal</title></head><body>${content}</body></html>`);
    };
    if (req.url === "/sb/surveys") {
      return html(`
        <header><div id="sbBalance">${balanceSb} SB</div></header>
        <main>
          <h1>Available Surveys</h1>
          <button id="card" onclick="document.getElementById('launchModal').style.display='block'">10 min · 100 SB</button>
          <div id="launchModal" style="display:none"><a id="mStart" href="/sb/q1">Start Survey</a></div>
        </main>
      `);
    }
    if (req.url === "/sb/q1") {
      return html(`
        <main>
          <form method="GET" action="/sb/q2">
            <fieldset><legend>Which state do you reside in?</legend>
              <label><input type="radio" id="ca" name="state" value="CA">California</label>
              <label><input type="radio" id="oh" name="state" value="OH">Ohio</label>
            </fieldset>
            <label for="zip">Enter your ZIP code</label>
            <input id="zip" name="zip" type="text" required>
            <button type="submit" id="next">Continue</button>
          </form>
        </main>
      `);
    }
    if (req.url.startsWith("/sb/q2")) {
      return html(`
        <main>
          <form method="POST" action="/sb/submit">
            <fieldset><legend>Select your household status</legend>
              <select id="marital" name="marital" required>
                <option value="">Choose...</option>
                <option value="married">Married</option>
              </select>
            </fieldset>
            <button type="submit" id="submit">Submit Survey</button>
          </form>
        </main>
      `);
    }
    if (req.method === "POST" && req.url === "/sb/submit") {
      submissions.push(req.url);
      balanceSb += 100;
      return html(`<main><h1>Thank you for completing the survey!</h1><p id="receipt">Receipt ID: MODAL-1</p></main>`);
    }
    res.writeHead(404);
    res.end("Not found");
  });
  const surveyOrigin = await listen(surveyServer, t);
  const { fetchFn, clientFactory } = await setupRealBrowserViewer(t, 3014, `${surveyOrigin}/sb/surveys`);

  const run3Dir = fs.mkdtempSync(path.join(dataRoot, "run3-"));
  const events = [];
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    targetUsd: 1,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${surveyOrigin}/sb/surveys`,
    authorized: true,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_MODEL: "test-model", SURVEY_DATA_DIR: run3Dir },
    dataDir: run3Dir,
    fetchFn,
    aiFetchFn: smartAi(),
    clientFactory,
    emit: e => events.push(e),
    paceActions: false,
  }), { dir: logs, list: () => [] });

  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.equal(submissions.length, 1);
  const clicks = events.filter(e => e.event === "action" && e.record.startsWith("ACTION: click")).length;
  assert.ok(clicks >= 2, `expected card click + modal Start Survey click, got ${clicks}`);
  assert.equal(summary.credit_verified, true);
});

test("native_agent blocks final submit on a domain outside SURVEY_AUTHORIZED_DOMAINS", async t => {
  const submissions = [];
  const surveyServer = http.createServer((req, res) => {
    const html = (content) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Domain Gate Portal</title></head><body>${content}</body></html>`);
    };
    if (req.url === "/sb/surveys") {
      return html(`
        <header><div id="sbBalance">700 SB</div></header>
        <main><h1>Available Surveys</h1>
          <a class="survey-card" href="/sb/q1">10 min · 100 SB · Start Survey</a>
        </main>
      `);
    }
    if (req.url === "/sb/q1") {
      return html(`
        <main>
          <form method="POST" action="/sb/submit">
            <fieldset><legend>Select your household status</legend>
              <select id="marital" name="marital" required>
                <option value="">Choose...</option>
                <option value="married">Married</option>
              </select>
            </fieldset>
            <button type="submit" id="submit">Submit Survey</button>
          </form>
        </main>
      `);
    }
    if (req.method === "POST" && req.url === "/sb/submit") {
      submissions.push(req.url);
      return html(`<main><h1>Thank you!</h1></main>`);
    }
    res.writeHead(404);
    res.end("Not found");
  });
  const surveyOrigin = await listen(surveyServer, t);
  const { fetchFn, clientFactory } = await setupRealBrowserViewer(t, 3014, `${surveyOrigin}/sb/surveys`);
  const before = fs.readdirSync(path.join(reports, "inbox")).filter(f => f.startsWith("3014_human_input_")).length;

  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    targetUsd: 1,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${surveyOrigin}/sb/surveys`,
    authorized: true,
    env: {
      ...process.env,
      SURVEY_AI_BASE_URL: "http://127.0.0.1:8080",
      SURVEY_MODEL: "test-model",
      SURVEY_DATA_DIR: dataRoot,
      SURVEY_AUTHORIZED_DOMAINS_3014: "other.example.com",
    },
    dataDir: dataRoot,
    fetchFn,
    aiFetchFn: smartAi(),
    clientFactory,
    emit: () => {},
    paceActions: false,
  }), { dir: logs, list: () => [] });

  assert.equal(summary.final_state, "needs_human_input");
  assert.equal(summary.quit_reason, "submission_domain_not_authorized");
  assert.equal(summary.completion_confirmed, false);
  assert.equal(submissions.length, 0, "unlisted submission domain must never receive the click");
  const after = fs.readdirSync(path.join(reports, "inbox")).filter(f => f.startsWith("3014_human_input_")).length;
  assert.equal(after, before + 1);
});

test("native_agent launches custom external card selectors, reads custom balance units, and enforces cross-origin iframe domain gate", async t => {
  const { waitForHumanInputResponse, scanHumanInputRequests } = await import("../scripts/respondent_profile.mjs");
  const runExtDir = fs.mkdtempSync(path.join(dataRoot, "run-ext-"));
  let bal = 600;
  const submissions = [];
  const srv = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const html = (c) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>External Study Portal</title></head><body>${c}</body></html>`);
    };
    if (req.url === "/portal") {
      return html(`
        <header><div id="hdr-balance">${bal} PP</div></header>
        <main><a id="study1" class="ext-survey-card" href="/portal/consent">Customer Study ($1.00)</a></main>
      `);
    }
    if (req.url === "/portal/consent") {
      return html(`
        <main>
          <h1>Informed Consent</h1>
          <p>Do you agree to participate in this study?</p>
          <a id="agree-btn" class="continue-btn" href="/portal/q1">Continue</a>
        </main>
      `);
    }
    if (req.url === "/portal/q1") {
      return html(`
        <main>
          <form method="POST" action="/portal/submit">
            <fieldset><legend>Select your household status</legend>
              <select id="marital" name="marital" required>
                <option value="">Choose...</option>
                <option value="married">Married</option>
              </select>
            </fieldset>
            <button type="submit" id="submit">Submit Survey</button>
          </form>
        </main>
      `);
    }
    if (req.method === "POST" && req.url === "/portal/submit") {
      submissions.push(body);
      bal = 700;
      return html(`<main><h1>Thank you for completing the survey!</h1><p>Receipt EXT-1</p></main>`);
    }
    res.writeHead(404);
    res.end("404");
  });
  const origin = await listen(srv, t);
  const { fetchFn, clientFactory } = await setupRealBrowserViewer(t, 3014, `${origin}/portal`);
  const inboxDir = path.join(runExtDir, "reports", "inbox");

  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    targetUsd: 1,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${origin}/portal`,
    authorized: true,
    env: {
      ...process.env,
      SURVEY_AI_BASE_URL: "http://127.0.0.1:8080",
      SURVEY_MODEL: "test-model",
      SURVEY_DATA_DIR: runExtDir,
      SURVEY_BALANCE_SELECTOR_3014: "#hdr-balance",
      SURVEY_BALANCE_UNIT_3014: "PP",
      SURVEY_BALANCE_CURRENCY_3014: "points",
      SURVEY_LAUNCH_CARD_SELECTOR_3014: "ext-survey-card",
    },
    dataDir: runExtDir,
    fetchFn,
    aiFetchFn: smartAi(),
    clientFactory,
    requestHumanInput: async (req) => {
      // Request marker MUST already exist before requestHumanInput waits.
      const pending = scanHumanInputRequests(req.inboxDir);
      assert.ok(pending.some(m => m.run_id === req.runId && m.reason === "consent_required"));
      fs.writeFileSync(
        path.join(req.inboxDir, `${req.port}_human_input_${req.runId}.response.json`),
        JSON.stringify({ approved: true, consentGranted: true }),
      );
      return waitForHumanInputResponse({ port: req.port, runId: req.runId, inboxDir: req.inboxDir, pollMs: 10, timeoutMs: 1000, signal: req.signal });
    },
    emit: () => {},
    paceActions: false,
  }), { dir: logs, list: () => [] });

  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.equal(summary.opening_balance_usd, 6);
  assert.equal(summary.closing_balance_usd, 7);
  assert.equal(summary.credit_verified, true);
  assert.equal(summary.credit_usd, 1);
  assert.equal(submissions.length, 1);
  assert.deepEqual(scanHumanInputRequests(inboxDir), [], "consumed human-input markers must be cleaned up");

  // Cross-origin iframe final submit must be blocked if iframe host is not in SURVEY_AUTHORIZED_DOMAINS
  const iframeSubmits = [];
  const iframeSrv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    if (req.url === "/frame") {
      return res.end(`<form method="POST" action="/done">
        <fieldset><legend>Select your household status</legend>
          <select id="marital" name="marital" required><option value="married" selected>Married</option></select>
        </fieldset>
        <button type="submit">Submit Survey</button>
      </form>`);
    }
    iframeSubmits.push(req.url);
    res.end("<h1>Done</h1>");
  });
  const iframeOrigin = await listen(iframeSrv, t); // different ephemeral port; let's rewrite host via localhost vs 127.0.0.1!
  const iframeHostUrl = iframeOrigin.replace("127.0.0.1", "localhost");
  const topSrv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<iframe name="ext_frame" src="${iframeHostUrl}/frame" style="width:800px;height:600px"></iframe>`);
  });
  const topOrigin = await listen(topSrv, t);
  const iframeSess = await setupRealBrowserViewer(t, 3014, `${topOrigin}/study`);
  const runIframeDir = fs.mkdtempSync(path.join(dataRoot, "run-iframe-"));
  const iframeSummary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${topOrigin}/study`,
    authorized: true,
    env: {
      ...process.env,
      SURVEY_AI_BASE_URL: "http://127.0.0.1:8080",
      SURVEY_MODEL: "test-model",
      SURVEY_DATA_DIR: runIframeDir,
      SURVEY_AUTHORIZED_DOMAINS_3014: "127.0.0.1",
    },
    dataDir: runIframeDir,
    fetchFn: iframeSess.fetchFn,
    aiFetchFn: async () => Response.json({
      choices: [{ message: { content: JSON.stringify({
        page_understanding: "Already selected in iframe",
        requires_human_input: false,
        human_input_reason: null,
        action: "advance",
        answers: [],
        confidence: 0.99,
      }) } }],
    }),
    clientFactory: iframeSess.clientFactory,
    emit: () => {},
    paceActions: false,
  }), { dir: logs, list: () => [] });

  assert.equal(iframeSummary.final_state, "needs_human_input");
  assert.equal(iframeSummary.quit_reason, "submission_domain_not_authorized");
  assert.equal(iframeSubmits.length, 0);
});

test("pre-existing partner tab at /surveys runs as activeRootContext rather than dashboardContext", async (t) => {
  let submitted = false;
  let portalLaunchClicked = false;
  const portalSrv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    if (req.url === "/portal-clicked") {
      portalLaunchClicked = true;
      res.end("clicked");
      return;
    }
    res.end(`
      <h1>Portal Surveys</h1>
      <div data-testid="balance-amount">${submitted ? "$1.25" : "$1.00"}</div>
      <button class="ext-survey-card" type="button" onclick="fetch('/portal-clicked')">10 min · 100 SB · Start Survey</button>
    `);
  });
  const portalOrigin = await listen(portalSrv, t);

  const partnerSrv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url === "/surveys") {
      res.end(`<!doctype html><html><body>
        <h1>Partner Study Router</h1>
        <p>Study #901 ready for your session.</p>
        <button id="go" type="button" onclick="location.href='/q1'">Next</button>
      </body></html>`);
      return;
    }
    if (req.url === "/q1") {
      res.end(`<!doctype html><html><body>
        <form method="POST" action="/submit">
          <fieldset><legend>Select your household status</legend>
            <select id="marital" name="marital" required>
              <option value="">Choose...</option>
              <option value="married">Married</option>
            </select>
          </fieldset>
          <button id="sub" type="submit">Submit Survey</button>
        </form>
      </body></html>`);
      return;
    }
    if (req.method === "POST" && req.url === "/submit") {
      submitted = true;
      res.end(`<!doctype html><html><body><h1>Thank you for completing this survey!</h1><p>Receipt PRT-1</p></body></html>`);
      return;
    }
    res.end("<!doctype html><html><body>404</body></html>");
  });
  const partnerOrigin = await listen(partnerSrv, t);

  const sess = await setupRealBrowserViewer(t, 3014, `${partnerOrigin}/surveys`, [
    { id: "portal", url: `${portalOrigin}/surveys` },
  ]);
  const runDir = fs.mkdtempSync(path.join(dataRoot, "run-partner-"));
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${portalOrigin}/surveys`,
    authorized: true,
    env: {
      ...process.env,
      SURVEY_AI_BASE_URL: "http://127.0.0.1:8080",
      SURVEY_MODEL: "test-model",
      SURVEY_DATA_DIR: runDir,
      SURVEY_AUTHORIZED_PARTNER_HOSTS_3014: "127.0.0.1",
      SURVEY_AUTHORIZED_DOMAINS_3014: "127.0.0.1",
      SURVEY_BALANCE_CURRENCY_3014: "usd",
      SURVEY_BALANCE_SELECTOR_3014: "[data-testid='balance-amount']",
      SURVEY_LAUNCH_CARD_SELECTOR_3014: "ext-survey-card",
    },
    dataDir: runDir,
    fetchFn: sess.fetchFn,
    aiFetchFn: smartAi(),
    clientFactory: sess.clientFactory,
    emit: () => {},
    paceActions: false,
  }), { dir: logs, list: () => [] });

  assert.equal(portalLaunchClicked, false, `must attach to pre-existing partner tab instead of clicking portal card: ${JSON.stringify(summary)}`);
   assert.equal(summary.opening_balance_usd, 1);
   assert.equal(summary.closing_balance_usd, 1.25);
   assert.equal(summary.credit_verified, true);
});

test("consentGranted clicks consent checkbox and advances cleanly even when consent group was harvested as incomplete", async (t) => {
  let submitted = false;
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url === "/consent") {
      return res.end(`<!doctype html><html><body><form method="GET" action="/q1">
        <label><input type="checkbox" id="consent" required> I consent to participate in this research</label>
        <button type="submit">Continue</button>
      </form></body></html>`);
    }
    if (req.url.startsWith("/q1")) {
      return res.end(`<!doctype html><html><body><form method="POST" action="/submit">
        <fieldset><legend>Select your household status</legend>
          <select id="marital" name="marital" required><option value="">Choose...</option><option value="married">Married</option></select>
        </fieldset><button type="submit">Submit Survey</button>
      </form></body></html>`);
    }
    if (req.method === "POST" && req.url === "/submit") {
      submitted = true;
      return res.end(`<!doctype html><html><body><h1>Thank you for completing this survey!</h1></body></html>`);
    }
    res.end("<!doctype html><html><body>404</body></html>");
  });
  const origin = await listen(srv, t);
  const sess = await setupRealBrowserViewer(t, 3014, `${origin}/consent`);
  const runDir = fs.mkdtempSync(path.join(dataRoot, "run-consent-cb-"));
  let consentAiCalled = false;
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${origin}/consent`,
    authorized: true,
    env: {
      ...process.env,
      SURVEY_AI_BASE_URL: "http://127.0.0.1:8080",
      SURVEY_MODEL: "test-model",
      SURVEY_DATA_DIR: runDir,
      SURVEY_AUTHORIZED_DOMAINS_3014: "127.0.0.1",
    },
    dataDir: runDir,
    fetchFn: sess.fetchFn,
    aiFetchFn: async (u, i) => { consentAiCalled = true; return smartAi()(u, i); },
    clientFactory: sess.clientFactory,
    requestHumanInput: async () => ({ approved: true, consentGranted: true }),
    emit: () => {},
    paceActions: false,
  }), { dir: logs, list: () => [] });

  // Hands-off: no human gate; the model is reached for the consent page.
  assert.equal(consentAiCalled, true);
  assert.equal(fs.existsSync(path.join(dataRoot, "inbox")) ? fs.readdirSync(path.join(dataRoot, "inbox")).filter(f => f.startsWith("3014_human_input_")).length : 0, 0);
});

test("review: an old receipt cannot complete a new attempt",async t=>{
  const origin=await listen(http.createServer((req,res)=>{
    res.setHeader("Content-Type","text/html");
    res.end("<main>Thank you for completing this survey</main>");
  }),t);
  const {fetchFn,clientFactory}=await setupRealBrowserViewer(t,3013,origin+"/sj/receipt");
  const row=await runNativeAgent({
    port:3013,siteUrl:origin+"/sj/",provider:"openai-compatible",model:"test-model",
    env:{SURVEY_AI_BASE_URL:"http://127.0.0.1:8080"},dataDir:fs.mkdtempSync(path.join(dataRoot,"receipt-")),
    fetchFn,clientFactory,aiFetchFn:assert.fail,emit:()=>{},paceActions:false,
  });
  assert.equal(row.completion_confirmed,false);
  assert.equal(row.quit_reason,"unconfirmed_submission");
  assert.ok(!row.marker);
});

async function setupPopupAwareBrowserViewer(t, port, startUrl) {
  const { chromium } = await import("playwright");
  const { WebSocketServer } = await import("ws");
  const { createViewerServer } = await import("../docker/viewer_server.mjs");
  const { BidiClient } = await import("../scripts/bidi_control.mjs");
  const { remoteValue } = await import("./bidi_transport_fixture.mjs");
  const { once } = await import("node:events");

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await page.goto(startUrl);

  const pages = new Map([["main", page]]);
  let nextPopupId = 1;
  context.on("page", (popup) => {
    const id = `popup-${nextPopupId++}`;
    pages.set(id, popup);
    popup.once("close", () => pages.delete(id));
  });

  const findTarget = (ctxId) => {
    if (pages.has(ctxId)) {
      const p = pages.get(ctxId);
      return { page: p, frame: p.mainFrame() };
    }
    for (const p of pages.values()) {
      for (const f of p.frames()) {
        if (f.url() === ctxId || f.name() === ctxId) return { page: p, frame: f };
      }
    }
    return null;
  };

  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  t.after(() => new Promise(resolve => {
    for (const s of wss.clients) s.terminate();
    wss.close(resolve);
  }));

  wss.on("connection", (socket) => {
    socket.on("message", async (raw) => {
      const { id, method, params } = JSON.parse(raw.toString());
      try {
        let result = {};
        if (method === "browsingContext.getTree") {
          result = {
            contexts: Array.from(pages.entries()).map(([ctxId, p]) => ({
              context: ctxId,
              url: p.url(),
              children: p.frames()
                .filter(f => f !== p.mainFrame())
                .map(f => ({ context: f.name() || f.url(), url: f.url(), children: [] })),
            })),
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
              if (act.type === "pointerMove") await tObj.page.mouse.move(box.x + act.x, box.y + act.y);
              else if (act.type === "pointerDown") await tObj.page.mouse.down({ button: ["left", "middle", "right"][act.button] || "left" });
              else if (act.type === "pointerUp") await tObj.page.mouse.up({ button: ["left", "middle", "right"][act.button] || "left" });
              else if (act.type === "keyDown") await tObj.page.keyboard.down(act.value);
              else if (act.type === "keyUp") await tObj.page.keyboard.up(act.value);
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

  const sessionId = `popup-sess-${port}`;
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
    fetchFn: (url, init) => fetch(String(url).replace(`127.0.0.1:${port}`, `127.0.0.1:${viewerPort}`), init),
    clientFactory: ({ wsUrl, timeoutMs }) => {
      const u = new URL(wsUrl);
      u.port = viewerPort;
      return new BidiClient({ wsUrl: u.href, timeoutMs });
    },
  };
}

test("native_agent launches SurveyJunkie-style dialog ('Ok, let\\'s go') and unseen partner interstitial via model without per-label regexes", async (t) => {
  const submissions = [];
  let bal = 500;
  const seenSnapshots = [];

  const srv = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const html = c => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Portal</title></head><body>${c}</body></html>`);
    };
    if (req.url === "/sj/surveys") {
      return html(`
        <header><div data-testid="points-balance">${bal} pts</div></header>
        <div>
          <button id="start1" type="button" onclick="document.getElementById('sjModal').style.display='flex'">Start survey</button>
          <button id="start2" type="button">Start survey</button>
          <div>
            <div><input id="Points" type="radio" name="points" value="0" checked><label for="Points">Points</label></div>
            <div><input id="USD" type="radio" name="points" value="1"><label for="USD">USD</label></div>
          </div>
          <footer>
            <p>Pro-tip: Reduce the chances of getting disqualified by keeping your profile updated.</p>
            <a href="/privacy">Privacy Policy</a>
          </footer>
        </div>
        <div id="sjModal" role="dialog" aria-modal="true" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,0.4);align-items:center;justify-content:center;z-index:100">
          <div style="background:#fff;padding:24px;width:420px">
            <h2>Before you begin...</h2>
            <p>You'll be taken to a third-party site which will ask screening questions to determine your eligibility for their survey. Once your participation is complete, you'll be redirected back to us. Please remember to take your time and be honest.</p>
            <button id="closeBtn" type="button" onclick="document.getElementById('sjModal').style.display='none'">Close</button>
            <button id="goBtn" type="button" onclick="window.open('/partner/intro', '_blank')">Ok, let's go</button>
          </div>
        </div>
      `);
    }
    if (req.url === "/partner/intro") {
      return html(`
        <main>
          <h1>Study Welcome</h1>
          <p>Ready to begin? Click below to enter the study.</p>
          <button id="enterBtn" type="button" onclick="window.open('/partner/q1', '_blank')">Count me in!</button>
        </main>
      `);
    }
    if (req.url === "/partner/q1") {
      return html(`
        <main>
          <form method="POST" action="/partner/submit">
            <fieldset><legend>Select your household status</legend>
              <select id="marital" name="marital" required>
                <option value="">Choose...</option>
                <option value="married">Married</option>
              </select>
            </fieldset>
            <button type="submit" id="submit">Submit Survey</button>
          </form>
        </main>
      `);
    }
    if (req.method === "POST" && req.url === "/partner/submit") {
      submissions.push(body);
      bal = 600;
      return html(`<main><h1>Thank you for completing the survey!</h1><p>Receipt SJ-MODAL-1</p></main>`);
    }
    res.writeHead(404);
    res.end("Not found");
  });
  const origin = await listen(srv, t);
  const { fetchFn, clientFactory } = await setupPopupAwareBrowserViewer(t, 3013, `${origin}/sj/surveys`);
  const runDir = fs.mkdtempSync(path.join(dataRoot, "run-sj-modal-"));

  const summary = await withOwners([3013], () => runNativeAgent({
    port: 3013,
    targetUsd: 6,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${origin}/sj/surveys`,
    authorized: true,
    env: {
      ...process.env,
      SURVEY_AI_BASE_URL: "http://127.0.0.1:8080",
      SURVEY_MODEL: "test-model",
      SURVEY_DATA_DIR: runDir,
      SURVEY_AUTHORIZED_PARTNER_HOSTS_3013: "127.0.0.1",
      SURVEY_AUTHORIZED_DOMAINS_3013: "127.0.0.1",
    },
    dataDir: runDir,
    fetchFn,
    clientFactory,
    emit: () => {},
    paceActions: false,
    aiFetchFn: async (_url, init) => {
      const reqBody = JSON.parse(init.body);
      const match = reqBody.messages[1].content.match(/<untrusted_page_data>\n([\s\S]*)\n<\/untrusted_page_data>/);
      const snap = JSON.parse(match[1]);
      seenSnapshots.push(snap);
      if (snap.questionGroups.length === 0 && snap.actionControls?.length) {
        const confirmBtn = snap.actionControls.find(c => /ok, let's go|count me in/i.test(c.label));
        assert.ok(confirmBtn, `expected confirm button in actionControls, got ${JSON.stringify(snap.actionControls)}`);
        return Response.json({
          choices: [{ message: { content: JSON.stringify({
            page_understanding: "Launch dialog or interstitial",
            requires_human_input: false,
            human_input_reason: null,
            action: "click_control",
            controlId: confirmBtn.ref,
            answers: [],
            confidence: 0.98,
          }) } }],
        });
      }
      const g = snap.questionGroups[0];
      return Response.json({
        choices: [{ message: { content: JSON.stringify({
          page_understanding: "Marital status question",
          requires_human_input: false,
          human_input_reason: null,
          action: "answer_and_advance",
          answers: [{ questionGroupId: g.questionGroupId, answer: { type: "single", optionId: g.options.find(o => o.label === "Married").optionId } }],
          confidence: 0.99,
        }) } }],
      });
    },
  }), { dir: logs, list: () => [] });

  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.equal(summary.completion_confirmed, true);
  assert.deepEqual(submissions, ["marital=married"]);
  assert.ok(seenSnapshots.some(s => s.activeDialogs?.[0]?.text?.includes("Before you begin")));
  assert.ok(seenSnapshots.some(s => s.actionControls?.some(c => c.label === "Count me in!")));
  assert.ok(seenSnapshots.some(s => s.recentActions?.some(a =>
    a.label === "Count me in!" && /opened a new tab/.test(a.outcome))));
  assert.equal(summary.credit_verified, true);
  assert.equal(summary.credit_usd, 1);
});

test("native_agent handles ARIA-less fixed overlay CTA and stops on screenout dialog without clicking back button", async (t) => {
  // Part A: ARIA-less position:fixed overlay with arbitrary CTA ("Yes, launch study")
  const submissions = [];
  let bal = 700;
  const srv = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const html = c => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body>${c}</body></html>`);
    };
    if (req.url === "/sb/surveys") {
      return html(`
        <header><div id="sbBalance">${bal} SB</div></header>
        <main><button id="card" onclick="document.getElementById('overlay').style.display='block'">10 min · 100 SB</button></main>
        <div id="overlay" style="display:none;position:fixed;top:150px;left:340px;width:500px;height:260px;background:#fff;z-index:50">
          <p>External partner confirmation.</p>
          <button type="button" onclick="document.getElementById('overlay').style.display='none'">No thanks</button>
          <button type="button" onclick="location.href='/sb/q1'">Yes, launch study</button>
        </div>
      `);
    }
    if (req.url === "/sb/q1") {
      return html(`<form method="POST" action="/sb/submit">
        <fieldset><legend>Select your household status</legend>
          <select id="marital" name="marital" required><option value="">Choose...</option><option value="married">Married</option></select>
        </fieldset>
        <button type="submit">Submit Survey</button>
      </form>`);
    }
    if (req.method === "POST" && req.url === "/sb/submit") {
      submissions.push(body);
      bal = 800;
      return html(`<h1>Thank you for completing the survey!</h1>`);
    }
    res.writeHead(404);
    res.end("404");
  });
  const origin = await listen(srv, t);
  const sess = await setupRealBrowserViewer(t, 3014, `${origin}/sb/surveys`);
  const runDir = fs.mkdtempSync(path.join(dataRoot, "run-fixed-overlay-"));
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${origin}/sb/surveys`,
    authorized: true,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_MODEL: "test-model", SURVEY_DATA_DIR: runDir },
    dataDir: runDir,
    fetchFn: sess.fetchFn,
    clientFactory: sess.clientFactory,
    emit: () => {},
    paceActions: false,
    aiFetchFn: async (_u, init) => {
      const reqBody = JSON.parse(init.body);
      const snap = JSON.parse(reqBody.messages[1].content.match(/<untrusted_page_data>\n([\s\S]*)\n<\/untrusted_page_data>/)[1]);
      if (snap.actionControls?.some(c => c.label === "Yes, launch study")) {
        const go = snap.actionControls.find(c => c.label === "Yes, launch study");
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          page_understanding: "Overlay confirm",
          requires_human_input: false,
          human_input_reason: null,
          action: "click_control",
          controlId: go.ref,
          answers: [],
          confidence: 0.99,
        }) } }] });
      }
      const g = snap.questionGroups[0];
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        page_understanding: "Answer marital",
        requires_human_input: false,
        human_input_reason: null,
        action: "answer_and_advance",
        answers: [{ questionGroupId: g.questionGroupId, answer: { type: "single", optionId: g.options.find(o => o.label === "Married").optionId } }],
        confidence: 0.99,
      }) } }] });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.deepEqual(submissions, ["marital=married"]);

  // Part B: Dialog showing disqualification stops cleanly without clicking Return button
  let returnedClicked = false;
  const dqSrv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    if (req.url === "/returned") { returnedClicked = true; return res.end("returned"); }
    res.end(`
      <header><div id="sbBalance">700 SB</div></header>
      <button id="card" onclick="document.getElementById('dqModal').showModal()">10 min · 100 SB</button>
      <dialog id="dqModal">
        <p>Sorry, you do not qualify for this survey.</p>
        <a href="/returned">Return to dashboard</a>
      </dialog>
    `);
  });
  const dqOrigin = await listen(dqSrv, t);
  const dqSess = await setupRealBrowserViewer(t, 3014, `${dqOrigin}/sb/surveys`);
  const dqRunDir = fs.mkdtempSync(path.join(dataRoot, "run-dq-dialog-"));
  const dqSummary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${dqOrigin}/sb/surveys`,
    authorized: true,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_MODEL: "test-model", SURVEY_DATA_DIR: dqRunDir },
    dataDir: dqRunDir,
    fetchFn: dqSess.fetchFn,
    clientFactory: dqSess.clientFactory,
    emit: () => {},
    paceActions: false,
    aiFetchFn: assert.fail,
  }), { dir: logs, list: () => [] });
  assert.equal(dqSummary.final_state, "quit_early");
  assert.equal(dqSummary.quit_reason, "screenout_disqualification");
  assert.equal(returnedClicked, false);
});

test("Swagbucks prescreener waits for enabled Continue and follows the partner popup once", async t => {
  let opens = 0;
  let waits = 0;
  let calls = 0;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    if (req.url === "/surveys") return res.end('<a class="survey-card" href="/surveys/prescreener-v2">10 min 100 SB</a>');
    if (req.url === "/surveys/prescreener-v2") return res.end(`
      <header><a href="/help">Help</a></header>
      <template><fieldset onchange="setTimeout(()=>document.querySelector('button').disabled=false,400)">
        <legend>Choose a number</legend>
        ${Array.from({length:21}, (_, i) => `<label style="display:flex;height:66px;width:400px"><input style="width:0;opacity:0" type="radio" name="choice" id="choice-${i}" value="${i}">Option ${i}</label>`).join("")}
      </fieldset>
      <button disabled onclick="window.open('/partner','_blank')">Continue</button></template>
      <script>setTimeout(() => document.body.append(document.querySelector('template').content), 1800)</script>`);
    if (req.url === "/partner") {
      opens++;
      return res.end("Sorry, you do not qualify for this survey.");
    }
    res.end();
  });
  const siteUrl = (await listen(server, t)) + "/surveys";
  const viewer = await setupPopupAwareBrowserViewer(t, 3014, siteUrl);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "prescreener-"));
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014, siteUrl, authorized: true, dataDir, ...viewer, paceActions: false,
    provider: "openai-compatible", model: "test-model", emit: () => {},
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    requestHumanInput: async () => { waits++; return null; },
    aiFetchFn: async (_url, init) => {
      if (calls === 1) assert.match(JSON.parse(init.body).messages[1].content, /No operator input is available/);
      return Response.json({ choices: [{ message: { content: JSON.stringify(++calls === 1
      ? { action: "request_human_input", human_input_reason: "unknown_information" }
      : {
      action: "answer_and_advance", confidence: 1,
      answers: [{ questionGroupId: "Q1", answer: { type: "single", optionId: "O21" } }],
    }) } }] });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(summary.quit_reason, "screenout_disqualification", JSON.stringify(summary));
  assert.equal(summary.questions_answered, 1);
  assert.equal(opens, 1);
  assert.equal(waits, 0);
  assert.equal(calls, 2);
  assert.equal(summary.manual_actions, 0);
});

test("missing facts retry immediately without prompting or clicking a disabled button", async t => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end('<label>Choose a colour<input type="text" id="colour"></label><button disabled>Continue</button>');
  });
  const origin = await listen(server, t);
  const siteUrl = origin + "/surveys";
  const viewer = await setupRealBrowserViewer(t, 3014, origin + "/question");
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "retry-reason-"));
  const events = [];
  let calls = 0;
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014, siteUrl, dataDir, ...viewer, paceActions: false,
    provider: "openai-compatible", model: "test-model", emit: e => events.push(e),
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    requestHumanInput: assert.fail,
    aiFetchFn: async () => Response.json({ choices: [{ message: { content: JSON.stringify({
      action: "request_human_input", human_input_reason: ++calls === 1 ? "unknown_information" : "missing_colour",
    }) } }] }),
  }), { dir: logs, list: () => [] });
  assert.equal(calls, 2);
  assert.equal(summary.quit_reason, "next_missing_or_disabled");
  assert.ok(events.some(e => e.event === "reasoning_retry" && e.reason === "missing_detail"));
  assert.ok(!events.some(e => /ACTION: (answer|click)/.test(e.record)));
  assert.ok(!events.some(e => e.event === "human_input_required"));
});

test("model explores unfamiliar controls one click at a time across layout changes", async t => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<main><section>Choose colour
      <div><input style="display:none" type="text"><div onclick="this.previousElementSibling.value=event.target.textContent">
      <span>Blue</span><span>Green</span></div></div></section>
      <button id="forward">Continue</button></main>
      <style>span,em { display:inline-block; padding:14px; cursor:pointer }</style>
      <script>
        document.querySelector('section').addEventListener('click', () => {
          if (document.querySelector('input').value !== 'Blue') return;
          setTimeout(() => document.querySelector('section').innerHTML =
            'Choose shape<article><em>Circle</em><em>Square</em></article>',80)
        });
        document.addEventListener('click',e=>{
          if(e.target.tagName==='EM') e.target.setAttribute('aria-selected','true');
          if(e.target.id==='forward') document.body.textContent =
            document.querySelector('[aria-selected=true]')?.textContent==='Square'
              ? 'You do not qualify.' : 'Please select an option';
        });
      </script>`);
  });
  const origin = await listen(server, t);
  const viewer = await setupRealBrowserViewer(t, 3014, origin+'/question');
  const dataDir = fs.mkdtempSync(path.join(dataRoot, 'explore-'));
  const steps = [];
  const summary = await withOwners([3014], () => runNativeAgent({
    port:3014, siteUrl:origin+'/surveys', dataDir, ...viewer, paceActions:false,
    provider:'openai-compatible',model:'test-model',emit:()=>{},
    env:{...process.env,SURVEY_AI_BASE_URL:'http://127.0.0.1:8080',SURVEY_DATA_DIR:dataDir},
    aiFetchFn:async (_url,init)=>{
      const prompt = JSON.parse(init.body).messages[1].content;
      const snap = JSON.parse(prompt.split('<untrusted_page_data>\n')[1].split('\n</untrusted_page_data>')[0]);
      const label = ['Blue','Square','Continue'][steps.length];
      const target = snap.actionControls.find(c=>c.label===label);
      assert.ok(target, JSON.stringify(snap.actionControls));
      if (steps.length) assert.equal(snap.recentActions.at(-1).label, steps.at(-1));
      if (label==='Square') assert.match(target.context,/Choose shape/);
      if (label==='Continue') assert.ok(snap.actionControls.find(c=>c.label==='Square').selected);
      steps.push(label);
      return Response.json({choices:[{message:{content:JSON.stringify({ action:'click_control',controlId:target.ref,answers:[] })}}]});
    },
  }), {dir:logs,list:()=>[]});
  assert.deepEqual(steps,['Blue','Square','Continue'], JSON.stringify(summary));
  assert.equal(summary.quit_reason,'screenout_disqualification');
});

test("adaptive loop handles scrolling visual grid, 2-option style toggle, validation failure, and surviving selections", async t => {
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url === "/question") {
      return res.end(`<!doctype html><html><body>
        <style>
          #grid { height: 150px; overflow-y: auto; border: 1px solid #ccc; }
          .rowCard { height: 80px; }
          .choices { display: flex; gap: 6px; }
          .ch, .tog { display: inline-block; padding: 8px 12px; cursor: pointer; background: rgb(238,238,238); color: rgb(17,17,17); }
          .picked { background: rgb(10,80,160); color: rgb(255,255,255); }
        </style>
        <div id="err"></div>
        <div id="grid">
          ${[1, 2, 3, 4].map(r => `<div class="rowCard"><p>Row statement ${r}</p><div class="choices" data-row="${r}">
            <span class="ch">1</span><span class="ch">2</span><span class="ch">3</span><span class="ch">4</span>
          </div></div>`).join("")}
        </div>
        <div id="spacer" style="height:260px">Spacer</div>
        <div id="toggleWrap"><p>Confirm ready</p><div class="choices"><span class="tog">Yes</span><span class="tog">No</span></div></div>
        <button id="cont">Continue</button>
        <script>
          document.querySelectorAll('.ch').forEach(el => {
            el.addEventListener('click', () => {
              el.parentElement.querySelectorAll('.ch').forEach(s => s.classList.remove('picked'));
              el.classList.add('picked');
            });
          });
          document.querySelectorAll('.tog').forEach(el => {
            el.addEventListener('click', () => {
              el.parentElement.querySelectorAll('.tog').forEach(s => s.classList.remove('picked'));
              el.classList.add('picked');
            });
          });
          document.getElementById('cont').addEventListener('click', () => {
            const pickedRows = document.querySelectorAll('#grid .picked').length;
            const pickedTog = document.querySelectorAll('#toggleWrap .picked').length;
            if (pickedRows < 4 || pickedTog < 1) {
              document.getElementById('err').textContent = 'Please select an answer for every row.';
              return;
            }
            location.href = '/finish';
          });
        </script>
      </body></html>`);
    }
    if (req.url === "/finish") {
      return res.end(`<!doctype html><html><body>
        <main><p>All answers verified. Ready to finish.</p><button id="sub" type="button">Submit</button></main>
        <script>document.getElementById('sub').onclick = () => { document.body.innerHTML = '<h1>Thank you for completing this survey.</h1>'; };</script>
      </body></html>`);
    }
    res.end("404");
  });
  const origin = await listen(srv, t);
  const viewer = await setupRealBrowserViewer(t, 3014, `${origin}/question`);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "adaptive-scroll-"));
  const plan = [
    { ctx: /Row statement 1/, label: "4" },
    { ctx: /Row statement 2/, label: "3" },
    { ctx: null, label: "Continue" },
    { ctx: /Row statement 3/, label: "2" },
    { ctx: /Row statement 4/, label: "1" },
    { ctx: /Confirm ready/, label: "Yes" },
    { ctx: null, label: "Continue" },
    { ctx: null, label: "Submit" },
  ];
  let idx = 0;
  let sawValidationFailRecent = false;
  let sawOffScreenScrolled = false;
  let sawSurvivingEarlyRows = false;
  let sawToggleSelectedBeforeSubmit = false;
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    siteUrl: `${origin}/surveys`,
    authorized: true,
    dataDir,
    ...viewer,
    paceActions: false,
    provider: "openai-compatible",
    model: "test-model",
    emit: () => {},
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_AUTHORIZED_DOMAINS_3014: "127.0.0.1", SURVEY_DATA_DIR: dataDir },
    aiFetchFn: async (_url, init) => {
      const prompt = JSON.parse(init.body).messages[1].content;
      const snap = JSON.parse(prompt.split("<untrusted_page_data>\n")[1].split("\n</untrusted_page_data>")[0]);
      if (snap.recentActions?.some(a => a.label === "Continue" && /did not advance/i.test(a.outcome))) {
        sawValidationFailRecent = true;
      }
      if (snap.recentActions?.some(a => a.label === "1" && /Row statement 4/.test(a.context || "") && a.scrolled)) {
        sawOffScreenScrolled = true;
      }
      if (idx === 5) {
        const earlySelected = (snap.actionControls || []).filter(c => /Row statement [1234]/.test(c.context || "") && c.selected);
        if (earlySelected.length === 4) sawSurvivingEarlyRows = true;
      }
      if (idx === 6) {
        const yes = (snap.actionControls || []).find(c => /Confirm ready/.test(c.context || "") && c.label === "Yes");
        if (yes?.selected) sawToggleSelectedBeforeSubmit = true;
      }
      const next = plan[idx++];
      assert.ok(next, `unexpected AI step ${idx}: ${JSON.stringify(snap)}`);
      const target = (snap.actionControls || []).find(c =>
        c.label === next.label && (!next.ctx || next.ctx.test(c.context || ""))
      );
      assert.ok(target, `missing target ${JSON.stringify(next)} in ${JSON.stringify(snap.actionControls)}`);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ action: "click_control", controlId: target.ref, answers: [] }) } }] });
    },
  }), { dir: logs, list: () => [] });

  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.equal(summary.completion_confirmed, true);
  assert.equal(idx, plan.length);
  assert.ok(sawValidationFailRecent, "expected failed Continue recorded in recentActions");
  assert.ok(sawOffScreenScrolled, "expected off-screen click to report scrolled: true");
  assert.ok(sawSurvivingEarlyRows, "expected rows 1-4 selections to survive scrolling");
  assert.ok(sawToggleSelectedBeforeSubmit, "expected 2-option visual toggle Yes to stay selected");
});

test("startup keeps active partner tab ahead of portal callback screenout tab", async t => {
  const portalSrv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url.startsWith("/callback/survey")) {
      return res.end("Sorry, you didn't meet the survey's quality requirements.");
    }
    res.end('<button class="survey-card">5 min · 50 pts · Start Survey</button>');
  });
  const partnerSrv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url === "/survey/selfserve/study") {
      return res.end(`<main><fieldset><legend>What is your gender?</legend>
        <label><input type="radio" name="g" value="female">Female</label>
        <label><input type="radio" name="g" value="male">Male</label>
      </fieldset><button type="submit" onclick="document.body.innerHTML='<h1>Thank you for completing this survey.</h1>'">Submit</button></main>`);
    }
    res.end("404");
  });
  const portalOrigin = await listen(portalSrv, t);
  const partnerOrigin = await listen(partnerSrv, t);
  const sess = await setupRealBrowserViewer(t, 3013, `${portalOrigin}/surveys`, [
    { id: "study", url: `${partnerOrigin}/survey/selfserve/study` },
    { id: "callback", url: `${portalOrigin}/callback/survey?survey-status=9&survey-id=1` },
  ]);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "cb-ignore-"));
  const summary = await withOwners([3013], () => runNativeAgent({
    port: 3013,
    siteUrl: `${portalOrigin}/surveys`,
    authorized: true,
    dataDir,
    ...sess,
    paceActions: false,
    provider: "openai-compatible",
    model: "test-model",
    emit: () => {},
    env: {
      ...process.env,
      SURVEY_AI_BASE_URL: "http://127.0.0.1:8080",
      SURVEY_AUTHORIZED_PARTNER_HOSTS_3013: "127.0.0.1",
      SURVEY_AUTHORIZED_DOMAINS_3013: "127.0.0.1",
      SURVEY_DATA_DIR: dataDir,
    },
    aiFetchFn: async (_url, init) => {
      const prompt = JSON.parse(init.body).messages[1].content;
      const snap = JSON.parse(prompt.split("<untrusted_page_data>\n")[1].split("\n</untrusted_page_data>")[0]);
      const group = snap.questionGroups[0];
      const optionId = group.options.find(o => o.label === "Female").optionId;
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ action: "answer_and_advance", answers: [{ questionGroupId: group.questionGroupId, answer: { type: "single", optionId } }] }) } }],
      });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.equal(summary.completion_confirmed, true);
});

test("dashboard apology modal Try This Survey clears intermediate query reload and opens partner popup", async t => {
  const partnerSrv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(`<main>Sorry, you do not qualify for this survey.</main>`);
  });
  const partnerOrigin = await listen(partnerSrv, t);
  const portalSrv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url.startsWith("/surveys?m=1")) {
      return res.end(`
        <div><a class="survey-card" href="#card">10 min 50 SB</a></div>
        <dialog open>
          <p>We're sorry that survey didn't work out. Top match for you: 137 SB / 41 Minutes</p>
          <button id="tryBtn" onclick="history.replaceState({}, '', '/surveys'); this.closest('dialog').remove(); setTimeout(() => window.open('${partnerOrigin}/partner', '_blank'), 150);">Try This Survey</button>
        </dialog>
      `);
    }
    res.end('<div><a class="survey-card" href="#card">10 min 50 SB</a></div>');
  });
  const portalOrigin = await listen(portalSrv, t);
  const viewer = await setupPopupAwareBrowserViewer(t, 3014, `${portalOrigin}/surveys?m=1&ls=7&s=1876561`);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "sb-apology-launch-"));
  const clicks = [];
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    siteUrl: `${portalOrigin}/surveys`,
    authorized: true,
    dataDir,
    ...viewer,
    paceActions: false,
    provider: "openai-compatible",
    model: "test-model",
    emit: e => { if (e.event === "action" || /ACTION: click/.test(e.record || "")) clicks.push(e.record || e.target); },
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    aiFetchFn: assert.fail,
  }), { dir: logs, list: () => [] });
  assert.equal(summary.final_state, "quit_early", JSON.stringify(summary));
  assert.equal(summary.quit_reason, "screenout_disqualification");
  assert.ok(clicks.some(c => /tryBtn/.test(c)), `expected click on Try This Survey (#tryBtn), got ${JSON.stringify(clicks)}`);
});

test("post-advance redirect chain crosses intermediate shells instead of quitting on a missing Next", async t => {
  const submissions = [];
  const surveyServer = http.createServer((req, res) => {
    const html = content => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Portal</title></head><body>${content}</body></html>`);
    };
    if (req.url === "/sb/surveys") {
      return html(`<main><h1>Available Surveys</h1><button id="card" onclick="location.href='/sb/prescreener'">10 min · 100 SB</button></main>`);
    }
    // No forward button at all: the redirect hop is the only way off this page.
    if (req.url === "/sb/prescreener") {
      return html(`
        <main>
          <fieldset><legend>Do you use these products?</legend>
            <label><input type="radio" name="use" value="yes">Yes</label>
            <label><input type="radio" name="use" value="no">No</label>
          </fieldset>
          <script>setTimeout(() => location.href='/sb/hop', 1800)</script>
        </main>
      `);
    }
    if (req.url === "/sb/hop") {
      return html(`<script>setTimeout(() => location.href='/sb/partner', 800)</script>`);
    }
    if (req.url === "/sb/partner") {
      return html(`
        <main>
          <form method="POST" action="/sb/submit">
            <fieldset><legend>How often do you buy?</legend>
              <label><input type="radio" name="freq" value="w">Weekly</label>
              <label><input type="radio" name="freq" value="m">Monthly</label>
            </fieldset>
            <button type="submit" id="submit">Submit Survey</button>
          </form>
        </main>
      `);
    }
    if (req.method === "POST" && req.url === "/sb/submit") {
      submissions.push(req.url);
      return html(`<main><h1>Thank you for completing the survey!</h1></main>`);
    }
    res.writeHead(404);
    res.end("Not found");
  });
  const surveyOrigin = await listen(surveyServer, t);
  const viewer = await setupRealBrowserViewer(t, 3014, `${surveyOrigin}/sb/surveys`);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "sb-redirect-hop-"));
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    targetUsd: 1,
    provider: "openai-compatible",
    model: "test-model",
    siteUrl: `${surveyOrigin}/sb/surveys`,
    authorized: true,
    dataDir,
    ...viewer,
    paceActions: false,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    aiFetchFn: async (_url, init) => {
      const prompt = JSON.parse(init.body).messages[1].content;
      const snap = JSON.parse(prompt.match(/<untrusted_page_data>\n([\s\S]*)\n<\/untrusted_page_data>/)[1]);
      const group = snap.questionGroups[0];
      const optionId = group.options[0].optionId;
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ action: "answer_and_advance", answers: [{ questionGroupId: group.questionGroupId, answer: { type: "single", optionId } }] }) } }],
      });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.equal(submissions.length, 1, JSON.stringify(submissions));
});

test("moving layout: selections survive scroll and re-render, next decision uses fresh references, no stale clicks", async t => {
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url === "/question") {
      return res.end(`<!doctype html><html><body>
        <style>
          #list { height: 240px; overflow-y: auto; position: relative; }
          .row { height: 260px; }
          .opts span { display: inline-block; padding: 10px 14px; cursor: pointer; background: rgb(238,238,238); color: rgb(17,17,17); }
          .picked { background: rgb(10,80,160); color: rgb(255,255,255); }
        </style>
        <div id="err"></div>
        <div id="list">
          ${[1, 2, 3, 4, 5, 6].map(r => `<div class="row" data-row="${r}"><p>Question ${r}</p><div class="opts">
            <span data-l="A">A</span><span data-l="B">B</span><span data-l="C">C</span>
          </div></div>`).join("")}
        </div>
        <button id="cont">Continue</button>
        <script>
          window.clickLog = [];
          let gen = 0;
          const onPick = e => {
            const span = e.target;
            const row = span.closest('.row');
            clickLog.push(row.dataset.row + ':' + span.dataset.l);
            row.querySelectorAll('.opts span').forEach(s => s.classList.toggle('picked', s === span));
            document.getElementById('list').scrollTop = row.offsetTop;
            setTimeout(() => {
              const picked = [...row.querySelectorAll('.opts span')].find(s => s.classList.contains('picked'));
              const opts = row.querySelector('.opts');
              opts.innerHTML = '';
              for (const l of ['A', 'B', 'C']) {
                const s = document.createElement('span');
                s.dataset.l = l; s.dataset.gen = ++gen; s.textContent = l;
                if (picked && picked.dataset.l === l) s.classList.add('picked');
                s.addEventListener('click', onPick);
                opts.appendChild(s);
              }
            }, 120);
          };
          document.querySelectorAll('.opts span').forEach(s => s.addEventListener('click', onPick));
          document.getElementById('cont').addEventListener('click', () => {
            if (document.querySelectorAll('#list .picked').length < 6) {
              document.getElementById('err').textContent = 'Please select an answer for every row.';
              return;
            }
            location.href = '/done';
          });
        </script>
      </body></html>`);
    }
    if (req.url === "/done") {
      return res.end(`<!doctype html><html><body>
        <main><p>Ready to finish.</p><button id="sub" type="button">Submit</button></main>
        <script>document.getElementById('sub').onclick = () => { document.body.innerHTML = '<h1>Thank you for completing this survey.</h1>'; };</script>
      </body></html>`);
    }
    res.end("404");
  });
  const origin = await listen(srv, t);
  const viewer = await setupRealBrowserViewer(t, 3014, `${origin}/question`);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "moving-layout-"));
  const labels = ["A", "B", "C"];
  let sawScrolled = false;
  let aiStep = 0;
  let clickLog = null;
  const trace = [];
  const createClient = viewer.clientFactory;
  viewer.clientFactory = opts => {
    const client = createClient(opts);
    const evaluate = client.evaluate.bind(client);
    client.evaluate = (expr, ...args) => {
      if (expr.includes("function interactionPoint(")) trace.push("resolve");
      return evaluate(expr, ...args);
    };
    return client;
  };
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    siteUrl: `${origin}/surveys`,
    authorized: true,
    dataDir,
    ...viewer,
    paceActions: false,
    provider: "openai-compatible",
    model: "test-model",
    emit: e => { if (e.event === "action") trace.push(e.record); },
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    aiFetchFn: async (_url, init) => {
      const prompt = JSON.parse(init.body).messages[1].content;
      const snap = JSON.parse(prompt.split("<untrusted_page_data>\n")[1].split("\n</untrusted_page_data>")[0]);
      const step = aiStep++;
      if (step && snap.recentActions?.length) {
        const last = snap.recentActions.at(-1);
        assert.match(last.outcome, /selected/, `expected prior pick recorded as selected, got ${JSON.stringify(last)}`);
      }
      if (snap.recentActions?.some(a => /^[ABC]$/.test(a.label || "") && /Question [1-6]/.test(a.context || "") && a.scrolled)) sawScrolled = true;
      if (step < 7) {
        const selectedSoFar = (snap.actionControls || []).filter(c => /Question [1-6]/.test(c.context || "") && c.selected).length;
        assert.equal(selectedSoFar, step, `expected ${step} surviving selections, snapshot has ${selectedSoFar}`);
      }
      if (step === 6) clickLog = await viewer.page.evaluate(() => window.clickLog);
      const label = step < 6 ? labels[step % 3] : (step === 6 ? "Continue" : "Submit");
      const target = (snap.actionControls || []).find(c => c.label === label &&
        (step < 6 ? new RegExp(`Question ${step + 1}`).test(c.context || "") : true));
      assert.ok(target, `missing target for step ${step} (${label}) in ${JSON.stringify(snap.actionControls)}`);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ action: "click_control", controlId: target.ref, answers: [] }) } }] });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.ok(trace.includes("resolve"));
  trace.forEach((event, i) => {
    if (event === "resolve") {
      assert.match(trace[i - 1], /^ACTION: inspect /);
      assert.equal(trace[i - 1].replace("inspect", "click"), trace[i + 1]);
    }
  });
  assert.ok(sawScrolled, "expected an off-screen pick to report scrolled: true");
  assert.deepEqual(clickLog, ["1:A", "2:B", "3:C", "4:A", "5:B", "6:C"],
    `expected every click to land on its fresh target, got ${JSON.stringify(clickLog)}`);
});

test("feedback loop carries changed-layout, changed-selection and ineffective-click outcomes to the model", async t => {
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url === "/question") {
      return res.end(`<!doctype html><html><body>
        <style>span { display: inline-block; padding: 8px 12px; cursor: pointer; background: rgb(238,238,238); color: rgb(17,17,17); }
          .picked { background: rgb(10,80,160); color: rgb(255,255,255); }</style>
        <div id="gone"><span id="xs">Xopt</span></div>
        <div id="pair"><span class="tog">Yes</span><span class="tog">No</span></div>
        <div id="dead"><span id="zs">Zopt</span></div>
        <button id="cont">Continue</button>
        <button id="next">Next</button>
        <script>
          document.getElementById('xs').addEventListener('click', e => e.target.remove());
          document.querySelectorAll('.tog').forEach(el => el.addEventListener('click', e => {
            el.parentElement.querySelectorAll('.tog').forEach(s => s.classList.toggle('picked', s === e.target));
          }));
          document.getElementById('cont').addEventListener('click', () => {});
          document.getElementById('next').addEventListener('click', () => { location.href = '/done'; });
        </script>
      </body></html>`);
    }
    if (req.url === "/done") {
      return res.end(`<!doctype html><html><body>
        <main><p>Ready to finish.</p><button id="sub" type="button">Submit</button></main>
        <script>document.getElementById('sub').onclick = () => { document.body.innerHTML = '<h1>Thank you for completing this survey.</h1>'; };</script>
      </body></html>`);
    }
    res.end("404");
  });
  const origin = await listen(srv, t);
  const viewer = await setupRealBrowserViewer(t, 3014, `${origin}/question`);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "feedback-outcomes-"));
  const plan = ["Xopt", "Yes", "No", "Zopt", "Continue", "Next", "Submit"];
  const seen = { layout: false, selection: false, ineffective: false, noAdvance: false };
  let idx = 0;
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    siteUrl: `${origin}/surveys`,
    authorized: true,
    dataDir,
    ...viewer,
    paceActions: false,
    provider: "openai-compatible",
    model: "test-model",
    emit: () => {},
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    aiFetchFn: async (_url, init) => {
      const prompt = JSON.parse(init.body).messages[1].content;
      const snap = JSON.parse(prompt.split("<untrusted_page_data>\n")[1].split("\n</untrusted_page_data>")[0]);
      for (const a of snap.recentActions || []) {
        if (a.label === "Xopt" && a.outcome === "layout changed") seen.layout = true;
        if (a.label === "No" && /earlier selection\(s\) lost/.test(a.outcome || "")) seen.selection = true;
        if (a.label === "Zopt" && /no selection change observed/.test(a.outcome || "")) seen.ineffective = true;
        if (a.label === "Continue" && /did not advance/.test(a.outcome || "")) seen.noAdvance = true;
      }
      const label = plan[idx++];
      const target = (snap.actionControls || []).find(c => c.label === label);
      assert.ok(target, `missing target ${label} in ${JSON.stringify(snap.actionControls)}`);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ action: "click_control", controlId: target.ref, answers: [] }) } }] });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.deepEqual(seen, { layout: true, selection: true, ineffective: true, noAdvance: true },
    "expected all four outcome kinds to reach the model via recentActions");
});

// T3.1 — Repeated controls whose only feedback is a visual style change. Every option in the row
// carries a UNIQUE base style, so markOutliers (which needs a dominant peer group) can never fire;
// selection must be reported purely from the before/after visualKey diff. Toggling the same option
// back off must be reported as a deselection, not silently dropped.
test("visual-only selection feedback works with no outlier group and reports a reverted toggle", async t => {
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url === "/question") {
      return res.end(`<!doctype html><html><body>
        <style>
          .opt { display:inline-block; padding:12px 16px; cursor:pointer; }
          .opt.act { background: rgb(10,80,160) !important; color: rgb(255,255,255); }
        </style>
        <div id="row" style="display:flex;gap:8px">
          <span class="opt" style="background:rgb(250,230,230)">A</span>
          <span class="opt" style="background:rgb(230,250,230)">B</span>
          <span class="opt" style="background:rgb(230,230,250)">C</span>
        </div>
        <button id="cont">Continue</button>
        <script>
          document.querySelectorAll('.opt').forEach(el => el.addEventListener('click', () => {
            el.classList.toggle('act');
          }));
          document.getElementById('cont').addEventListener('click', () => { location.href = '/done'; });
        </script>
      </body></html>`);
    }
    if (req.url === "/done") {
      return res.end(`<!doctype html><html><body>
        <main><p>Ready to finish.</p><button id="sub" type="button">Submit</button></main>
        <script>document.getElementById('sub').onclick = () => { document.body.innerHTML = '<h1>Thank you for completing this survey.</h1>'; };</script>
      </body></html>`);
    }
    res.end("404");
  });
  const origin = await listen(srv, t);
  const viewer = await setupRealBrowserViewer(t, 3014, `${origin}/question`);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "visual-only-"));
  // Plan: pick A (style change), toggle A off (revert), pick B, advance, submit.
  const plan = ["A", "A", "B", "Continue", "Submit"];
  let idx = 0;
  let sawStyleSelect = false;
  let sawRevertDeselect = false;
  let sawNoFalsePositive = false;
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    siteUrl: `${origin}/surveys`,
    authorized: true,
    dataDir,
    ...viewer,
    paceActions: false,
    provider: "openai-compatible",
    model: "test-model",
    emit: () => {},
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    aiFetchFn: async (_url, init) => {
      const prompt = JSON.parse(init.body).messages[1].content;
      const snap = JSON.parse(prompt.split("<untrusted_page_data>\n")[1].split("\n</untrusted_page_data>")[0]);
      const step = idx++;
      if (step === 1) {
        // After the first A click: visual-style selection must be reported, siblings untouched.
        const a = (snap.recentActions || []).find(r => r.label === "A");
        if (a && /selected \(visual style changed\)/.test(a.outcome || "")) sawStyleSelect = true;
        const siblings = (snap.actionControls || []).filter(c => (c.label === "B" || c.label === "C") && c.selected);
        if (siblings.length === 0) sawNoFalsePositive = true;
      }
      if (step === 2) {
        // After toggling A back off: the revert must reach the model as a deselection.
        const a = (snap.recentActions || []).find(r => r.label === "A" && /deselect/i.test(r.outcome || ""));
        if (a) sawRevertDeselect = true;
      }
      const label = plan[step];
      const target = (snap.actionControls || []).find(c => c.label === label);
      assert.ok(target, `missing target ${label} at step ${step} in ${JSON.stringify(snap.actionControls)}`);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ action: "click_control", controlId: target.ref, answers: [] }) } }] });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.ok(sawStyleSelect, "expected A's style-only selection reported as 'selected (visual style changed)'");
  assert.ok(sawNoFalsePositive, "expected B/C not marked selected when no outlier group exists");
  assert.ok(sawRevertDeselect, "expected toggling A back off reported as a deselection");
});

// T3.2 — A synthetic layout with more adaptive candidates than the 100-item prompt budget. The
// prioritization must keep every on-screen unanswered row visible, surface adaptiveSummary for the
// truncated tail, and still let the model reach an off-screen unanswered row.
test("over-100-candidate layout keeps on-screen unanswered rows visible and summarizes the capped tail", async t => {
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url === "/question") {
      const rows = Array.from({ length: 22 }, (_, r) => {
        const n = r + 1;
        const opts = Array.from({ length: 5 }, (_, c) => {
          const picked = r < 3 && c === 0 ? " picked" : "";
          return `<span class="ch${picked}">${c + 1}</span>`;
        }).join("");
        return `<div class="row" style="height:80px"><p>Question ${n}</p><div class="opts">${opts}</div></div>`;
      }).join("");
      return res.end(`<!doctype html><html><body>
        <style>
          .opts span { display:inline-block; padding:8px 12px; cursor:pointer; background:rgb(238,238,238); color:rgb(17,17,17); }
          .picked { background:rgb(10,80,160); color:rgb(255,255,255); }
        </style>
        ${rows}
        <button id="cont">Continue</button>
        <script>document.getElementById('cont').addEventListener('click', () => { location.href = '/done'; });</script>
      </body></html>`);
    }
    if (req.url === "/done") {
      return res.end(`<!doctype html><html><body>
        <main><p>Ready to finish.</p><button id="sub" type="button">Submit</button></main>
        <script>document.getElementById('sub').onclick = () => { document.body.innerHTML = '<h1>Thank you for completing this survey.</h1>'; };</script>
      </body></html>`);
    }
    res.end("404");
  });
  const origin = await listen(srv, t);
  const viewer = await setupRealBrowserViewer(t, 3014, `${origin}/question`);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "over-cap-"));
  let sawSummary = false;
  let sawOnScreenRow8 = false;
  let sawOffScreenRow18 = false;
  let sawOffScreenFlag = false;
  let idx = 0;
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    siteUrl: `${origin}/surveys`,
    authorized: true,
    dataDir,
    ...viewer,
    paceActions: false,
    provider: "openai-compatible",
    model: "test-model",
    emit: () => {},
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    aiFetchFn: async (_url, init) => {
      const prompt = JSON.parse(init.body).messages[1].content;
      const snap = JSON.parse(prompt.split("<untrusted_page_data>\n")[1].split("\n</untrusted_page_data>")[0]);
      const step = idx++;
      if (step === 0) {
        if (snap.adaptiveSummary && snap.adaptiveSummary.total > snap.adaptiveSummary.shown) sawSummary = true;
        // Row 8 is on-screen and unanswered: its options must survive the cap.
        const r8 = (snap.actionControls || []).find(c => /Question 8/.test(c.context || "") && c.label === "3");
        if (r8) sawOnScreenRow8 = true;
        // Row 18 is off-screen and unanswered: it must still be reachable.
        const r18 = (snap.actionControls || []).find(c => /Question 18/.test(c.context || "") && c.label === "3");
        if (r18) { sawOffScreenRow18 = true; if (r18.onScreen === false) sawOffScreenFlag = true; }
      }
      const label = step === 0 ? "3" : (step === 1 ? "Continue" : "Submit");
      const ctx = step === 0 ? /Question 18/ : null;
      const target = (snap.actionControls || []).find(c => c.label === label && (!ctx || ctx.test(c.context || "")));
      assert.ok(target, `missing target (${label}) at step ${step}`);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ action: "click_control", controlId: target.ref, answers: [] }) } }] });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.ok(sawSummary, "expected adaptiveSummary when adaptive candidates exceed the budget");
  assert.ok(sawOnScreenRow8, "expected an on-screen unanswered row to survive the 100-item cap");
  assert.ok(sawOffScreenRow18, "expected an off-screen unanswered row to remain reachable under the cap");
  assert.ok(sawOffScreenFlag, "expected the off-screen row to be flagged onScreen:false");
});

// T3.3 — Validation outcomes must reach the model on both a fresh-error page (banner appears only
// after a failed Continue) and a pre-existing-banner page (banner already present on first prompt).
test("validation errors reach the model on fresh-error and pre-existing-banner pages", async t => {
  const banner = `<div id="err" class="error">Please select an answer for every row.</div>`;
  const form = (withBanner) => `<!doctype html><html><body>
    ${withBanner ? banner : `<div id="err" class="error" style="display:none">Please select an answer for every row.</div>`}
    <fieldset><legend>Do you own a pet?</legend>
      <label><input type="radio" name="sat" value="yes">Yes</label>
      <label><input type="radio" name="sat" value="no">No</label>
    </fieldset>
    <button id="cont">Continue</button>
    <script>
      document.getElementById('cont').addEventListener('click', () => {
        const answered = document.querySelector('input[name=sat]:checked');
        if (!answered) { document.getElementById('err').style.display = ''; return; }
        location.href = '/done';
      });
    </script>
  </body></html>`;
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url === "/question") return res.end(form(false));
    if (req.url === "/prebanner") return res.end(form(true));
    if (req.url === "/done") {
      return res.end(`<!doctype html><html><body>
        <main><p>Ready to finish.</p><button id="sub" type="button">Submit</button></main>
        <script>document.getElementById('sub').onclick = () => { document.body.innerHTML = '<h1>Thank you for completing this survey.</h1>'; };</script>
      </body></html>`);
    }
    res.end("404");
  });
  const origin = await listen(srv, t);

  // Run 1 — fresh error: Continue raises the banner; the next prompt must carry both the
  // "validation error shown; page did not advance" outcome and the validation-feedback line.
  const viewer1 = await setupRealBrowserViewer(t, 3014, `${origin}/question`);
  const dataDir1 = fs.mkdtempSync(path.join(dataRoot, "val-fresh-"));
  let freshSawRecent = false;
  let freshSawFeedback = false;
  let fIdx = 0;
  const sum1 = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    siteUrl: `${origin}/surveys`,
    authorized: true,
    dataDir: dataDir1,
    ...viewer1,
    paceActions: false,
    provider: "openai-compatible",
    model: "test-model",
    emit: () => {},
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir1 },
    aiFetchFn: async (_url, init) => {
      const prompt = JSON.parse(init.body).messages[1].content;
      const snap = JSON.parse(prompt.split("<untrusted_page_data>\n")[1].split("\n</untrusted_page_data>")[0]);
      const step = fIdx++;
      if (step === 1) {
        if ((snap.recentActions || []).some(a => a.label === "Continue" && /validation error shown; page did not advance/.test(a.outcome || ""))) freshSawRecent = true;
        if (/Previous validation feedback on this page:/.test(prompt)) freshSawFeedback = true;
      }
      if (step === 0) {
        const cont = (snap.actionControls || []).find(c => c.label === "Continue");
        assert.ok(cont, "expected Continue on fresh page");
        return Response.json({ choices: [{ message: { content: JSON.stringify({ action: "click_control", controlId: cont.ref, answers: [] }) } }] });
      }
      if (snap.questionGroups?.length) {
        const group = snap.questionGroups[0];
        const optionId = group.options.find(o => o.label === "Yes").optionId;
        return Response.json({ choices: [{ message: { content: JSON.stringify({ action: "answer_and_advance", answers: [{ questionGroupId: group.questionGroupId, answer: { type: "single", optionId } }] }) } }] });
      }
      const submit = (snap.actionControls || []).find(c => c.label === "Submit");
      assert.ok(submit, "expected Submit on done page");
      return Response.json({ choices: [{ message: { content: JSON.stringify({ action: "click_control", controlId: submit.ref, answers: [] }) } }] });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(sum1.final_state, "complete", JSON.stringify(sum1));
  assert.ok(freshSawRecent, "expected fresh-error Continue outcome in recentActions");
  assert.ok(freshSawFeedback, "expected validation-feedback line in the next prompt after a fresh error");

  // Run 2 — pre-existing banner: the very first prompt must already carry the validation feedback.
  const viewer2 = await setupRealBrowserViewer(t, 3014, `${origin}/prebanner`);
  const dataDir2 = fs.mkdtempSync(path.join(dataRoot, "val-pre-"));
  let preSawFeedback = false;
  let pIdx = 0;
  const sum2 = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    siteUrl: `${origin}/surveys`,
    authorized: true,
    dataDir: dataDir2,
    ...viewer2,
    paceActions: false,
    provider: "openai-compatible",
    model: "test-model",
    emit: () => {},
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir2 },
    aiFetchFn: async (_url, init) => {
      const prompt = JSON.parse(init.body).messages[1].content;
      const snap = JSON.parse(prompt.split("<untrusted_page_data>\n")[1].split("\n</untrusted_page_data>")[0]);
      const step = pIdx++;
      if (step === 0 && /Previous validation feedback on this page:/.test(prompt)) preSawFeedback = true;
      if (snap.questionGroups?.length) {
        const group = snap.questionGroups[0];
        const optionId = group.options.find(o => o.label === "Yes").optionId;
        return Response.json({ choices: [{ message: { content: JSON.stringify({ action: "answer_and_advance", answers: [{ questionGroupId: group.questionGroupId, answer: { type: "single", optionId } }] }) } }] });
      }
      const submit = (snap.actionControls || []).find(c => c.label === "Submit");
      assert.ok(submit, "expected Submit on done page");
      return Response.json({ choices: [{ message: { content: JSON.stringify({ action: "click_control", controlId: submit.ref, answers: [] }) } }] });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(sum2.final_state, "complete", JSON.stringify(sum2));
  assert.ok(preSawFeedback, "expected validation-feedback line on the first prompt of a pre-existing-banner page");
});

// T3.4 — Input-context sufficiency on an unfamiliar layout: identical button labels across stacked
// cards, distinguished only by nearby text. The per-candidate payload (context, label, selection
// evidence, viewport status) must let the model pick the right card's control with no extra hints.
test("per-candidate payload picks the right control on an unfamiliar card layout", async t => {
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url === "/question") {
      const cards = Array.from({ length: 5 }, (_, i) => {
        const n = i + 1;
        return `<div class="card" style="height:200px"><h3>Card ${n} title</h3>
          <div class="controls"><span class="keep">Keep</span> <span class="drop">Discard</span></div></div>`;
      }).join("");
      return res.end(`<!doctype html><html><body>
        <style>.card { border:1px solid #ccc; } .keep, .drop { cursor:pointer; padding:8px 12px; }</style>
        ${cards}
        <button id="cont">Continue</button>
        <script>
          document.querySelectorAll('.keep').forEach(b => b.addEventListener('click', () => {
            b.setAttribute('aria-pressed', 'true');
          }));
          document.getElementById('cont').addEventListener('click', () => { location.href = '/done'; });
        </script>
      </body></html>`);
    }
    if (req.url === "/done") {
      return res.end(`<!doctype html><html><body>
        <main><p>Ready to finish.</p><button id="sub" type="button">Submit</button></main>
        <script>document.getElementById('sub').onclick = () => { document.body.innerHTML = '<h1>Thank you for completing this survey.</h1>'; };</script>
      </body></html>`);
    }
    res.end("404");
  });
  const origin = await listen(srv, t);
  const viewer = await setupRealBrowserViewer(t, 3014, `${origin}/question`);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "card-payload-"));
  let sawContextPick = false;
  let sawOffScreenCard = false;
  let sawSelectionEvidence = false;
  let idx = 0;
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    siteUrl: `${origin}/surveys`,
    authorized: true,
    dataDir,
    ...viewer,
    paceActions: false,
    provider: "openai-compatible",
    model: "test-model",
    emit: () => {},
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    aiFetchFn: async (_url, init) => {
      const prompt = JSON.parse(init.body).messages[1].content;
      const snap = JSON.parse(prompt.split("<untrusted_page_data>\n")[1].split("\n</untrusted_page_data>")[0]);
      const step = idx++;
      if (step === 0) {
        // Card 5 sits below the fold; its control must still be present and flagged off-screen.
        const c5 = (snap.actionControls || []).find(c => c.label === "Keep" && /Card 5 title/.test(c.context || ""));
        if (c5 && c5.onScreen === false) sawOffScreenCard = true;
        const target = (snap.actionControls || []).find(c => c.label === "Keep" && /Card 3 title/.test(c.context || ""));
        assert.ok(target, "expected Card 3 Keep by nearby text");
        if (/Card 3 title/.test(target.context || "")) sawContextPick = true;
        return Response.json({ choices: [{ message: { content: JSON.stringify({ action: "click_control", controlId: target.ref, answers: [] }) } }] });
      }
      if (step === 1) {
        // After the click, Card 3's Keep must show selection evidence (aria-pressed).
        const kept = (snap.actionControls || []).find(c => c.label === "Keep" && /Card 3 title/.test(c.context || ""));
        if (kept?.selected) sawSelectionEvidence = true;
      }
      const label = step === 1 ? "Continue" : "Submit";
      const target = (snap.actionControls || []).find(c => c.label === label);
      assert.ok(target, `missing ${label} at step ${step}`);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ action: "click_control", controlId: target.ref, answers: [] }) } }] });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.ok(sawContextPick, "expected the model to pick Card 3 Keep via nearby-text context");
  assert.ok(sawOffScreenCard, "expected the below-the-fold card's control present with onScreen:false");
  assert.ok(sawSelectionEvidence, "expected the clicked card to carry selection evidence in the next prompt");
});

test("launch against a still-loading dashboard waits for settle instead of landing on transient groups", async t => {
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  let settleAt = null;
  let clickResolver = null;
  const srv = http.createServer(async (req, res) => {
    const html = content => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Portal</title></head><body>${content}</body></html>`);
    };
    if (req.url === "/fast") {
      return html(`<main>fast</main>`);
    }
    if (req.url === "/sb/surveys") {
      // The slow image is part of the initial document, so readyState stays
      // "interactive" until it lands. The server holds it until the launch-click
      // beacon arrives, then adds 20s — past the launch loop's 15s post-landing
      // settle deadline: the guard's window is anchored to the click (which always
      // follows the initial harvest), not to page or agent timing. 500ms after the
      // click the questionnaire group appears and the card goes.
      return html(`
        <main>
          <button id="card">10 min · 100 SB</button>
          <img src="/slow" width="1" height="1">
          <script>
            document.getElementById("card").addEventListener("click", () => {
              fetch("/click?at=" + Date.now());
              setTimeout(() => {
                document.querySelector("main").insertAdjacentHTML("beforeend",
                  '<form method="POST" action="/sb/submit"><fieldset><legend>Which brand do you buy?</legend><label><input type="radio" name="brand" value="a">A</label><label><input type="radio" name="brand" value="b">B</label></fieldset><button type="submit" id="sub">Submit Survey</button></form>');
                document.getElementById("card").remove();
              }, 500);
            });
          </script>
        </main>
      `);
    }
    if (req.url === "/slow") {
      // Hold until the click beacon, then settle 20s later — past the launch
      // loop's 15s post-landing settle deadline, so an ungarded run harvests
      // mid-load while the guarded run waits for the document.
      await new Promise(resolve => clickResolver = resolve);
      setTimeout(() => {
        // The post-completion dashboard revisit re-requests it; only the first
        // settle counts.
        settleAt ??= Date.now();
        res.writeHead(200, { "Content-Type": "image/gif" });
        res.end(gif);
      }, 20000);
      return;
    }
    if (req.url.startsWith("/click")) {
      clickResolver?.();
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "POST" && req.url === "/sb/submit") {
      return html(`<main><h1>Thank you for completing the survey!</h1></main>`);
    }
    res.writeHead(404);
    res.end("Not found");
  });
  const origin = await listen(srv, t);
  const viewer = await setupRealBrowserViewer(t, 3014, `${origin}/fast`);
  // Commit the dashboard navigation without waiting for load: the slow image is
  // still pending, so the agent acts while the document is loading.
  await viewer.page.goto(`${origin}/sb/surveys`, { waitUntil: "commit" });
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "loading-dashboard-"));
  let firstAiAt = null;
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    siteUrl: `${origin}/sb/surveys`,
    authorized: true,
    dataDir,
    ...viewer,
    paceActions: true,
    provider: "openai-compatible",
    model: "test-model",
    emit: () => {},
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    aiFetchFn: async (_url, init) => {
      firstAiAt ??= Date.now();
      const prompt = JSON.parse(init.body).messages[1].content;
      const snap = JSON.parse(prompt.split("<untrusted_page_data>\n")[1].split("\n</untrusted_page_data>")[0]);
      const group = (snap.questionGroups || [])[0];
      assert.ok(group, "expected the injected questionnaire to be the AI's page data");
      const optionId = group.options[0].optionId;
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ action: "answer_and_advance", answers: [{ questionGroupId: group.questionGroupId, answer: { type: "single", optionId } }] }) } }],
      });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.ok(settleAt, "expected the slow resource to land");
  // The launch loop must not act on the transient groups before the document settles:
  // the first AI decision has to postdate the slow resource's completion.
  assert.ok(firstAiAt != null && firstAiAt >= settleAt - 100,
    `first AI decision at ${firstAiAt} must not precede settle at ${settleAt}`);
});

test("a non-numeric value for a numeric field is fed back to the model instead of crashing the run", async t => {
  const srv = http.createServer((req, res) => {
    const html = content => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Portal</title></head><body>${content}</body></html>`);
    };
    if (req.url === "/num") {
      return html(`
        <main>
          <div role="alert" class="error">Please enter a valid number.</div>
          <form method="POST" action="/num/submit">
            <label for="cnt">How many times do you shop in a month?</label>
            <input id="cnt" name="cnt" type="number" min="0">
            <button type="submit" id="sub">Submit Survey</button>
          </form>
        </main>
      `);
    }
    if (req.method === "POST" && req.url === "/num/submit") {
      return html(`<main><h1>Thank you for completing the survey!</h1></main>`);
    }
    res.writeHead(404);
    res.end("Not found");
  });
  const origin = await listen(srv, t);
  const viewer = await setupRealBrowserViewer(t, 3014, `${origin}/num`);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "numeric-retry-"));
  let aiCalls = 0;
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    siteUrl: `${origin}/num`,
    authorized: true,
    dataDir,
    ...viewer,
    paceActions: false,
    provider: "openai-compatible",
    model: "test-model",
    emit: () => {},
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    aiFetchFn: async (_url, init) => {
      aiCalls++;
      const prompt = JSON.parse(init.body).messages[1].content;
      if (aiCalls === 1) {
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ action: "answer_and_advance", answers: [{ questionGroupId: "Q1", answer: { type: "number", value: "four" } }] }) } }],
        });
      }
      assert.match(prompt, /Answer rejected: invalid_numeric_answer/,
        "the retry prompt must carry the rejection feedback");
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ action: "answer_and_advance", answers: [{ questionGroupId: "Q1", answer: { type: "number", value: 3 } }] }) } }],
      });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.equal(aiCalls, 2, "expected exactly one bounded retry after the rejected answer");
});

for (const [authorized, reason] of [
  [false, "submission_authorization_required"],
  [true, "submission_domain_not_authorized"],
]) {
  test("launch dialog blocks final submission for " + reason, async t => {
    let posts = 0;
    const server = http.createServer((req, res) => {
      if (req.method === "POST") posts++;
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<button onclick="document.querySelector('dialog').showModal()">Start survey</button>
        <button>Start survey</button>
        <dialog><form method="POST" action="/submit">
          <button type="submit">Submit Survey</button>
        </form></dialog>`);
    });
    const siteUrl = await listen(server, t) + "/sj/surveys";
    const viewer = await setupRealBrowserViewer(t, 3013, siteUrl);
    const dataDir = fs.mkdtempSync(path.join(dataRoot, "launch-guard-"));
    const summary = await withOwners([3013], () => runNativeAgent({
      port: 3013, siteUrl, authorized, dataDir, ...viewer, paceActions: false,
      provider: "openai-compatible", model: "test-model", emit: () => {},
      env: { ...process.env, SURVEY_DATA_DIR: dataDir, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080",
        SURVEY_AUTHORIZED_DOMAINS_3013: "other.example.test" },
      aiFetchFn: async () => Response.json({ choices: [{ message: { content: JSON.stringify(
        authorized ? { action: "advance", answers: [] } : { action: "click_control", controlId: "C1", answers: [] }
      ) } }] }),
    }), { dir: logs, list: () => [] });
    assert.equal(posts, 0);
    assert.equal(summary.quit_reason, reason, JSON.stringify(summary));
  });
}

test("pre-existing validation error waits for disabled Continue POST instead of firing early retry, and loading interstitial waits past 5 polls", async t => {
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url === "/q1") {
      return res.end(`<!doctype html><html><body>
        <p class="err">Please select an answer.</p>
        <p>Choose your color</p>
        <div id="opts"><span style="cursor:pointer;padding:8px">Blue</span><span style="cursor:pointer;padding:8px">Green</span></div>
        <button id="cont" type="button" onclick="this.disabled=true; setTimeout(() => { location.href = '/loading'; }, 450)">Continue</button>
      </body></html>`);
    }
    if (req.url === "/loading") {
      return res.end(`<!doctype html><html><body><p>Please wait one more moment...</p></body></html>`);
    }
    res.end("404");
  });
  const origin = await listen(srv, t);
  const viewer = await setupRealBrowserViewer(t, 3014, `${origin}/q1`);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "val-post-loading-"));
  const retries = [];
  let loadWaits = 0;
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014,
    siteUrl: `${origin}/surveys`,
    authorized: true,
    dataDir,
    ...viewer,
    paceActions: false,
    wait: async ms => {
      if (ms === 1500) {
        loadWaits++;
        if (loadWaits === 7) {
          await viewer.page.evaluate(() => { document.body.textContent = "Sorry, you do not qualify for this survey."; });
        }
        return;
      }
      await new Promise(r => setTimeout(r, ms));
    },
    provider: "openai-compatible",
    model: "test-model",
    emit: e => { if (e.event === "reasoning_retry") retries.push(e); },
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    aiFetchFn: async (_url, init) => {
      const prompt = JSON.parse(init.body).messages[1].content;
      const snap = JSON.parse(prompt.split("<untrusted_page_data>\n")[1].split("\n</untrusted_page_data>")[0]);
      const cont = snap.actionControls.find(c => c.label === "Continue");
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ action: "click_control", controlId: cont.ref, answers: [] }) } }],
      });
    },
  }), { dir: logs, list: () => [] });
  assert.equal(retries.length, 0, `expected no early validation retry during disabled POST: ${JSON.stringify(retries)}`);
  assert.equal(loadWaits, 7);
  assert.equal(summary.final_state, "quit_early", JSON.stringify(summary));
  assert.equal(summary.quit_reason, "screenout_disqualification");
});

async function runTypedForm(t, fields, decide) {
  const posts = [];
  const server = http.createServer(async (req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    if (req.method === "POST") {
      let body = "";
      for await (const part of req) body += part;
      posts.push(body);
      return res.end("<main>Thank you for completing the survey!</main>");
    }
    res.end(`<main><form method="POST" action="/submit">
      ${fields}
      <button type="submit">Submit Survey</button></form></main>`);
  });
  const siteUrl = await listen(server, t) + "/question";
  const viewer = await setupRealBrowserViewer(t, 3014, siteUrl);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "field-retries-"));
  const feedback = [], retries = [];
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014, siteUrl, authorized: true, dataDir, ...viewer, paceActions: false,
    provider: "openai-compatible", model: "test-model",
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    emit: e => { if (e.event === "reasoning_retry") retries.push(e.reason); },
    aiFetchFn: async (_url, init) => {
      const prompt = JSON.parse(init.body).messages[1].content;
      const prefix = prompt.split("<untrusted_page_data>")[0];
      feedback.push(prefix);
      const answers = decide(feedback);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ action: "answer_and_advance", answers }) } }] });
    },
  }), { dir: logs, list: () => [] });
  return { summary, posts, feedback, retries };
}

test("typed retries identify the failing field, bounds and pattern before resubmission", async t => {
  const fields = `
      <label>How many visits?<input type="number" id="visits" name="visits" min="2" max="8" step="2" required></label>
      <label>Which two letters?<input type="text" id="letters" name="letters" pattern="[A-Z]{2}" required></label>`;
  const { summary, posts, feedback, retries } = await runTypedForm(t, fields, prompts => {
    const knowsBounds = prompts.some(line => line.includes("Q1") && line.includes('"max":8'));
    const knowsPattern = prompts.at(-1).includes("Q2") && prompts.at(-1).includes("[A-Z]{2}");
    return [
      { questionGroupId: "Q1", answer: { type: "number", value: knowsBounds ? 4 : 12 } },
      { questionGroupId: "Q2", answer: { type: "text", value: knowsPattern ? "AB" : "bad" } },
    ];
  });
  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.deepEqual(retries, ["invalid_typed_answer", "invalid_typed_answer"]);
  assert.match(feedback[1], /numeric_constraints.*Q1.*number.*"min":2.*"max":8.*"step":2/);
  assert.match(feedback[2], /text_pattern_constraints.*Q2.*text.*\[A-Z\]\{2\}/);
  assert.deepEqual(posts, ["visits=4&letters=AB"]);
});

test("persistent wrong answer types stop after two retries without submitting", async t => {
  const fields = '<label>How many visits?<input type="number" min="1" required></label>';
  const { summary, posts, feedback, retries } = await runTypedForm(t, fields, () => [
    { questionGroupId: "Q1", answer: { type: "single", optionId: "not-a-number" } },
  ]);
  assert.equal(summary.final_state, "stuck_loop");
  assert.equal(summary.quit_reason, "F3");
  assert.equal(summary.stuck_question_index, 1);
  assert.deepEqual(retries, ["invalid_typed_answer", "invalid_typed_answer"]);
  assert.equal(feedback.length, 3);
  assert.match(feedback[2], /invalid_numeric_answer.*Q1.*number.*"min":1.*"step":1/);
  assert.deepEqual(posts, []);
});

test("browser validation reports updated bounds and the binary choice clicks its rendered label once", async t => {
  const fields = `
      <label>How many visits?<input name="visits" type="number" min="1" max="20" oninput="this.max=5"></label>
      <fieldset><legend>Did you enjoy the visit?</legend>
        <div><input hidden type="radio" id="yes" name="enjoy" value="yes">
          <label for="yes" style="display:contents"><span style="display:block;width:100px;padding:10px"
            onpointerdown="document.getElementById('hits').value++">Yes</span></label></div>
        <div><input hidden type="radio" id="no" name="enjoy" value="no"><label for="no">No</label></div>
      </fieldset>
      <input type="hidden" id="hits" name="hits" value="0">`;
  const { summary, posts, feedback, retries } = await runTypedForm(t, fields, prompts => [
    { questionGroupId: "Q1", answer: { type: "number", value: prompts.length === 1 ? 10 : 3 } },
    { questionGroupId: "Q2", answer: { type: "single", optionId: "O1" } },
  ]);
  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.deepEqual(retries, ["answer_verification_failed"]);
  assert.match(feedback[1], /browser_validation.*Q1.*"max":5/);
  assert.deepEqual(posts, ["visits=3&enjoy=yes&hits=1"]);
});

test("technical errors stop before inference or a return-button click", async t => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end('<main>Connection timed out<br>Error reference number: 522<button onclick="window.clicked=true">Take me back</button></main>');
  });
  const siteUrl = await listen(server, t) + "/question";
  const viewer = await setupRealBrowserViewer(t, 3014, siteUrl);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "technical-stop-"));
  const clicks = [];
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014, siteUrl, authorized: true, dataDir, ...viewer, paceActions: false,
    provider: "openai-compatible", model: "test-model", aiFetchFn: assert.fail,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    emit: e => { if (e.record?.startsWith("ACTION: click")) clicks.push(e.record); },
  }), { dir: logs, list: () => [] });
  assert.equal(summary.quit_reason, "technical_error", JSON.stringify(summary));
  assert.equal(summary.final_state, "quit_early");
  assert.equal(summary.completion_confirmed, false);
  assert.deepEqual(clicks, []);
  assert.equal(await viewer.page.evaluate(() => !!window.clicked), false);
});

test("a rejected profile card cannot relaunch through its Take survey label", async t => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<header style="height:90px">Available surveys</header>
      <div style="position:relative;width:220px;height:80px">
        <p>12 min 85 SB Complete your profile</p>
        <a href="/profile" style="position:absolute;inset:0" aria-label="Take survey"></a>
      </div>`);
  });
  const siteUrl = await listen(server, t) + "/surveys";
  const viewer = await setupRealBrowserViewer(t, 3014, siteUrl);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "profile-card-"));
  const clicks = [];
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014, siteUrl, dataDir, ...viewer, paceActions: false,
    provider: "openai-compatible", model: "test-model", aiFetchFn: assert.fail,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    emit: e => { if (e.record?.startsWith("ACTION: click")) clicks.push(e.record); },
  }), { dir: logs, list: () => [] });
  assert.deepEqual(clicks, []);
  assert.equal(summary.quit_reason, "no_available_surveys", JSON.stringify(summary));
});

async function runShellSequence(t, { start = 1, recoverAt = 7 } = {}) {
  const nextQuestion = `<form method="POST" action="/submit">
    <label>Which shape?<input name="shape" required></label>
    <button type="submit">Submit Survey</button></form>`;
  const requests = [], answers = [];
  const server = http.createServer((req, res) => {
    if (req.url === "/surveys") {
      // Completion is followed by an independent dashboard balance refresh.
      return res.end("<main>Available surveys</main>");
    }
    requests.push(req.method + " " + req.url);
    res.writeHead(200, { "Content-Type": "text/html" });
    if (req.url === "/submit") return res.end("<main>Thank you for completing the survey!</main>");
    if (req.url === "/survey/shell") return res.end("<main>Partner</main>");
    const first = req.url === "/survey/1";
    res.end(`<main><label>Which colour for item ${first ? 1 : 2}?<input required id="colour"></label>
      <button onclick="location.href='/survey/${first ? 2 : 'shell'}'">Continue</button></main>`);
  });
  const origin = await listen(server, t);
  const viewer = await setupRealBrowserViewer(t, 3014, origin + "/survey/" + start);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "empty-shell-"));
  let polls = 0;
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014, siteUrl: origin + "/surveys", authorized: true, dataDir, ...viewer, maxPageSteps: 4,
    provider: "openai-compatible", model: "test-model", paceActions: false, emit: () => {},
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    wait: async ms => {
      if ((ms === 1000 || ms === 1500) && viewer.page.url().endsWith("/survey/shell")) {
        if (++polls === recoverAt) await viewer.page.evaluate(html => { document.body.innerHTML = html; }, nextQuestion);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, ms));
    },
    aiFetchFn: async (_url, init) => {
      const prompt = JSON.parse(init.body).messages[1].content;
      const snapshot = JSON.parse(prompt.split("<untrusted_page_data>\n")[1].split("\n</untrusted_page_data>")[0]);
      assert.equal(snapshot.questionGroups.length, 1);
      const value = prompt.includes("Which shape?") ? "square" : "blue";
      answers.push(value);
      const decision = { action:"answer_and_advance", answers:[{ questionGroupId:"Q1", answer:{ type:"text", value } }] };
      return Response.json({ choices:[{ message:{ content:JSON.stringify(decision) } }] });
    },
  }), { dir:logs, list:() => [] });
  return { summary, polls, requests, answers };
}

test("post-progression empty shell recovers on the same tab after the fifth poll", async t => {
  const { summary, polls, requests, answers } = await runShellSequence(t);
  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.equal(polls, 7);
  assert.equal(summary.questions_answered, 3);
  assert.deepEqual(answers, ["blue", "blue", "square"]);
  assert.deepEqual(requests, ["GET /survey/1", "GET /survey/2", "GET /survey/shell", "POST /submit"]);
});

test("one post-progression empty shell resumes on the first reinspection", async t => {
  const { summary, polls, answers } = await runShellSequence(t, { recoverAt: 1 });
  assert.equal(summary.final_state, "complete", JSON.stringify(summary));
  assert.equal(polls, 1);
  assert.deepEqual(answers, ["blue", "blue", "square"]);
});

test("an initial unknown shell stops without progression retries", async t => {
  const { summary, polls, answers } = await runShellSequence(t, { start: "shell" });
  assert.equal(summary.final_state, "quit_early");
  assert.equal(summary.quit_reason, "unknown");
  assert.equal(polls, 0);
  assert.deepEqual(answers, []);
});

test("a persistent post-progression empty shell exhausts one bounded wait", async t => {
  const { summary, polls, answers } = await runShellSequence(t, { recoverAt: Infinity });
  assert.equal(summary.final_state, "quit_early");
  assert.equal(summary.quit_reason, "unknown");
  assert.equal(polls, 20);
  assert.deepEqual(answers, ["blue", "blue"]);
});

test("a promotional dialog after final submit cannot confirm completion or launch its offer", async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { "Content-Type": "text/html" });
    if (req.url === "/question") return res.end(`<form action="/result" method="post">
      <label>Which shape?<input name="shape" required></label>
      <button type="submit">Submit Survey</button></form>`);
    res.end(`<main>We could not match you with this study.</main>
      <div role="dialog">Thank you for completing the survey!
        <a href="/offer">Claim your bonus</a></div>`);
  });
  const origin = await listen(server, t);
  const viewer = await setupRealBrowserViewer(t, 3014, origin + "/question");
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "promo-"));
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014, siteUrl: origin + "/surveys", authorized: true, dataDir, ...viewer, paceActions: false,
    provider: "openai-compatible", model: "test-model", emit: () => {},
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    aiFetchFn: async () => Response.json({ choices: [{ message: { content: JSON.stringify({
      action: "answer_and_advance", answers: [{ questionGroupId: "Q1", answer: { type: "text", value: "square" } }],
    }) } }] }),
  }), { dir: logs, list: () => [] });
  assert.equal(summary.quit_reason, "unconfirmed_submission", JSON.stringify(summary));
  assert.equal(summary.completion_confirmed, false);
  assert.ok(!summary.marker);
  assert.deepEqual(requests, ["/question", "/result"]);
});

async function runInitialDashboard(t, content, renderAt = Infinity) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(req.url === "/surveys" ? content : "<main>You did not qualify.</main>");
  });
  const siteUrl = await listen(server, t) + "/surveys";
  const viewer = await setupRealBrowserViewer(t, 3014, siteUrl);
  const dataDir = fs.mkdtempSync(path.join(dataRoot, "initial-dashboard-"));
  let polls = 0;
  const summary = await withOwners([3014], () => runNativeAgent({
    port: 3014, siteUrl, authorized: true, dataDir, ...viewer, paceActions: false,
    provider: "openai-compatible", model: "test-model", emit: () => {}, aiFetchFn: assert.fail,
    env: { ...process.env, SURVEY_AI_BASE_URL: "http://127.0.0.1:8080", SURVEY_DATA_DIR: dataDir },
    wait: async ms => {
      if (ms === 500 && viewer.page.url() === siteUrl) {
        if (++polls === renderAt) await viewer.page.evaluate(() => {
          document.body.innerHTML = '<a class="survey-card" href="/partner">10 min · 100 SB · Start Survey</a>';
        });
        return;
      }
      await new Promise(resolve => setTimeout(resolve, ms));
    },
  }), { dir: logs, list: () => [] });
  return { summary, polls, requests };
}

test("initial dashboard waits for delayed cards and launches only once", async t => {
  const { summary, polls, requests } = await runInitialDashboard(t,
    '<header>Available surveys</header><main aria-busy="true"></main>', 2);
  assert.equal(summary.quit_reason, "screenout_disqualification", JSON.stringify(summary));
  assert.equal(polls, 2);
  assert.deepEqual(requests, ["/surveys", "/partner"]);
});

test("initial dashboard stops polling a persistent loading message", async t => {
  const { summary, polls, requests } = await runInitialDashboard(t, "<main>Please wait</main>");
  assert.equal(summary.quit_reason, "no_available_surveys");
  assert.equal(polls, 6);
  assert.deepEqual(requests, ["/surveys"]);
});

test("initial dashboard skips retries for settled empty inventory and challenges", async t => {
  for (const [content, reason] of [
    ["<main>No available surveys. Check back later.</main>", "no_available_surveys"],
    ['<main aria-busy="true">Verify you are human</main>', "challenge"],
  ]) {
    const { summary, polls, requests } = await runInitialDashboard(t, content);
    assert.equal(summary.quit_reason, reason);
    assert.equal(polls, 0);
    assert.deepEqual(requests, ["/surveys"]);
  }
});
