// scripts/autonomous_survey_loop.mjs — End-to-End Autonomous Survey Loop
// Continuously answers questionnaire questions using System 1 heuristics,
// post-action verification, neural Laya fallback, biological human pacing, and
// anti-loop state escalation. Monitors balance updates and launches subsequent surveys until daily target is met.

import fs from "node:fs";
import path from "node:path";
import { createLayaStatus } from "./laya_status.mjs";
import { tryExecuteFastPath, selectSurveyTarget, withBidiSession, isPortalDomain, guardNextClick, evictPersistentBidi } from "./system1_runner.mjs";
import { autoLaunchDashboardSurvey } from "./dashboard_launcher.mjs";
import { detectAndDismissStallModals } from "./auto_fixer.mjs";
import { harvestControls } from "./harvest_controls.mjs";
import { harvestMultiContext } from "./harvest_controls.mjs";
import { enumerateContexts } from "./frame_traversal.mjs";
import { waitForSettlement } from "./adaptive_harvest.mjs";
import { classifyPageState } from "./page_state_classifier.mjs";
import { stealthClick } from "./stealth_mouse.mjs";
import { readSwagbucksBalance } from "./read_balance.mjs";
import { shouldUseVision, groundPage } from "./vision_grounder.mjs";
import { PortalManager } from "./portal_manager.mjs";
import { SurveyOrchestratorFSM, STATES, EVENTS } from "./orchestrator_fsm.mjs";
import { reasonPageAction, executePlan } from "./system2_reasoner.mjs";
import { closeBidiTab } from "./cdp_readonly.mjs";

process.on("unhandledRejection", (err) => console.error("[unhandledRejection]", err));
process.on("uncaughtException", (err) => console.error("[uncaughtException]", err));

function loadEnv() {
  if (process.env.OPENROUTER_API_KEY) return;
  try {
    const envPaths = [
      "/home/erich/workspace/survey-orchestrator/.env",
      path.resolve(process.cwd(), ".env"),
      path.resolve(process.cwd(), "..", ".env")
    ];
    for (const ep of envPaths) {
      if (fs.existsSync(ep)) {
        const envContent = fs.readFileSync(ep, "utf8");
        for (const line of envContent.split("\n")) {
          const match = line.match(/^\s*([A-Za-z_0-9]+)\s*=\s*["']?([^"'\r\n]+)["']?/);
          if (match && !process.env[match[1]]) process.env[match[1]] = match[2];
        }
        if (process.env.OPENROUTER_API_KEY) break;
      }
    }
  } catch {}
}
loadEnv();

export async function executeFallbackLadder({ harvestResult, settledCheck, visionAvailable, visionResult, visionGrounder }) {
  const { controls = [], diagnostics = {} } = harvestResult || {};
  if (controls.length > 0 || diagnostics.nativeFieldCount > 0) {
    return { rung: "native", controls };
  }
  if (diagnostics.readyState !== "complete" || !settledCheck?.settled) {
    return { rung: "adaptive_reharvest", reason: "page not settled, retry" };
  }
  if (visionAvailable) {
    const grounding = visionResult || (typeof visionGrounder === "function" ? await visionGrounder() : null);
    if (grounding?.action === "click" && Array.isArray(grounding.coordinate)) {
      return { rung: "vision", grounding, plan: [{ action: "click", coordinate: grounding.coordinate }] };
    }
    if (grounding?.plan?.length > 0) return { rung: "vision", grounding, plan: grounding.plan };
  }
  return { rung: "unhandled", reason: "no native controls, page settled, vision unavailable" };
}

export function getLoopConfig() {
  return { useAdaptiveTiming: true, maxSettlementWaitMs: 8000, useBehavioralClassifier: true,
    visionAvailable: process.env.SURVEY_VISION_ENABLED === "1" || process.env.NODE_ENV === "test" };
}

export function classifyLoginState({ url = "", title = "", bodyText = "" } = {}) {
  const body = `${title} ${bodyText}`;
  const hasSurveyMarkers = /your surveys|start survey|prescreener/i.test(`${url} ${body}`);
  const hasGoogle = /continue with google/i.test(bodyText);
  console.error(`[classify] hasGoogle=${hasGoogle} hasSurveyMarkers=${hasSurveyMarkers} bodyLen=${body.length} snippet="${bodyText.slice(0,200)}"`);
  if ((hasGoogle || /\/login(?:\/|$|\?)/i.test(url) || /log back in/i.test(body)) && !hasSurveyMarkers) return "login_wall";
  try {
    const u = new URL(url);
    if (!/(^|\.)swagbucks\.com$/i.test(u.hostname) && !/(^|\.)surveyjunkie\.com$/i.test(u.hostname)) {
      return "logged_in";
    }
    const pathName = u.pathname;
    if (/\/home(?:\/|$)/i.test(pathName) || /\/surveys(?:\/|$)/i.test(pathName) || /\/account(?:\/|$)/i.test(pathName) || hasSurveyMarkers || /\b\d[\d,]*\s*SB\b/i.test(body)) return "logged_in";
  } catch {}
  return "unknown";
}

async function readLoginPageMeta(client, context) {
  return client.evaluate(
    `({ url: location.href, title: document.title || "", bodyText: (document.body && document.body.innerText) || "" })`,
    context,
  ).catch(() => ({}));
}

function writeLoginRequiredMarker(port, reason) {
  const markerPath = path.join(WS, "reports", "inbox", `${port}_login_required.json`);
  try {
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, JSON.stringify({
      port, ts: new Date().toISOString(), type: "login_required", reason,
    }, null, 2) + "\n");
  } catch (err) {
    log(`Failed to write login marker: ${err.message}`);
  }
}

export async function ensureLoggedIn(port) {
  return withBidiSession(port, { allowBlank: true }, async (client, context) => {
    const currentUrl = await client.evaluate("window.location.href", context).catch(() => "");
    if (!currentUrl || currentUrl === "about:blank" || currentUrl.startsWith("data:") || currentUrl.includes("/g/paid-surveys")) {
      await client.navigate("https://www.swagbucks.com/p/login", context);
      await new Promise(resolve => setTimeout(resolve, 4000));
    } else if (!isPortalDomain(currentUrl)) {
      return { loggedIn: true };
    }

    const meta = await readLoginPageMeta(client, context);
    log("ensureLoggedIn meta:", JSON.stringify({ url: meta.url || "(empty)", title: (meta.title || "").slice(0, 60), bodyLen: (meta.bodyText || "").length }));
    let state = classifyLoginState(meta);
    if (state === "unknown" && isPortalDomain(meta.url || "")) {
      await client.navigate("https://www.swagbucks.com/surveys", context);
      await new Promise(resolve => setTimeout(resolve, 4000));
      const freshMeta = await readLoginPageMeta(client, context);
      state = classifyLoginState(freshMeta);
    }
    if (state === "logged_in") return { loggedIn: true };
    if (state !== "login_wall") return { loggedIn: false, reason: "unknown_state" };

    const checkbox = await client.evaluate(`(() => {
      const cb = document.querySelector('input[type="checkbox"]');
      if (!cb) return null;
      // The checkbox input is 0x0; click the parent label/wrapper instead
      const target = cb.closest('label') || cb.parentElement || cb;
      const r = target.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`, context).catch(() => null);
    if (checkbox) {
      await client.click(checkbox.x, checkbox.y, context);
      await new Promise(resolve => setTimeout(resolve, 1000));
    }

    let google = await client.evaluate(`(() => {
      const candidates = Array.from(document.querySelectorAll('button, a, [role="button"]'));
      const el = candidates.find(node => /continue with google/i.test(node.textContent || ''));
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`, context).catch(() => null);

    if (!google) {
      await client.evaluate(`(() => {
        const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
        const btn = btns.find(b => /^cancel$/i.test((b.textContent || '').trim()));
        if (btn) btn.click();
      })()`, context).catch(() => null);
      await new Promise(resolve => setTimeout(resolve, 800));

      google = await client.evaluate(`(() => {
        const candidates = Array.from(document.querySelectorAll('button, a, [role="button"]'));
        const el = candidates.find(node => /continue with google/i.test(node.textContent || ''));
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`, context).catch(() => null);
    }

    if (!google) return { loggedIn: false, reason: "google_button_not_found" };
    await client.click(google.x, google.y, context);

    for (let elapsed = 0; elapsed < 20000; elapsed += 2000) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      const targets = await client.targets().catch(() => []);
      const googleTab = targets.find(t => t.url && t.url.includes("accounts.google.com"));
      if (googleTab) {
        const coords = await client.evaluate(`(() => {
          const btn = Array.from(document.querySelectorAll('button, [role="button"], li')).find(el => /@gmail\\.com|erichong0410/i.test(el.innerText || el.textContent || ''));
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
        })()`, googleTab.context).catch(() => null);
        if (coords && coords.w > 0) {
          await client.click(Math.round(coords.x), Math.round(coords.y), googleTab.context).catch(() => {});
        }
      }
      if (classifyLoginState(await readLoginPageMeta(client, context)) === "logged_in") {
        return { loggedIn: true };
      }
    }
    return { loggedIn: false, reason: "google_oauth_not_completed" };
  }).catch(async (err) => {
    log(`ensureLoggedIn error: ${err.message || String(err)}`);
    if (/timeout|closed|not connected|socket/i.test(err?.message || "")) {
      await evictPersistentBidi(port);
    }
    return { loggedIn: false, reason: "unknown_state" };
  });
}

/**
 * Detect provider bounce: external host redirected us back to dashboard.
 * Pure behavioral — no hostname checks. Compares original vs current URL + page state.
 *
 * @param {object} opts
 * @returns {{isBounce: boolean, reason?: string}}
 */
export function detectProviderBounce({ originalUrl, currentUrl, harvest, state }) {
  let origHost, currHost;
  try {
    origHost = new URL(originalUrl).hostname.toLowerCase();
    currHost = new URL(currentUrl).hostname.toLowerCase();
  } catch {
    return { isBounce: false };
  }

  if (origHost === currHost) return { isBounce: false };

  if (state?.category === "dashboard_return") {
    return { isBounce: true, reason: "external_host_redirected_to_dashboard" };
  }

  if (state?.category === "screenout_disqualification") {
    return { isBounce: true, reason: "provider_screenout" };
  }

  return { isBounce: false };
}

async function perceiveActivePage(client, context) {
  const evaluate = (expression, options) => client.evaluate(expression, options?.contextId ?? options);
  const settlement = await waitForSettlement({
    evaluate,
    contextId: context,
    maxWaitMs: getLoopConfig().maxSettlementWaitMs,
  }).catch(() => ({ settled: false, reason: "context_lost", waitedMs: 0 }));
  const targets = await client.targets().catch(() => []);
  const contexts = await enumerateContexts({ targets, rootContextId: context });
  const harvest = await harvestMultiContext({ evaluate, contexts }).catch(() => ({ controls: [], diagnostics: {} }));
  const rawMeta = await evaluate(`({ url: location.href, title: document.title || "", bodyText: document.body ? document.body.innerText : "", readyState: document.readyState })`, context).catch(() => ({}));
  const meta = (rawMeta && typeof rawMeta === "object") ? rawMeta : {};
  harvest.diagnostics = { ...(harvest.diagnostics || {}), readyState: meta.readyState || harvest.diagnostics?.readyState };
  return { settlement, harvest, meta, state: classifyPageState(harvest, meta) };
}

const WS = "/home/erich/workspace/survey-orchestrator";
const TARGET_SB = parseInt(process.env.TARGET_SB || "5000", 10);
const BASELINE_SB = 4230;

function log(msg, detail = null) {
  const ts = new Date().toISOString();
  if (detail) {
    console.log(`[${ts}] [auto-loop] ${msg}`, JSON.stringify(detail));
  } else {
    console.log(`[${ts}] [auto-loop] ${msg}`);
  }
}

/**
 * Dispatch one lifecycle action while leaving browser perception and answer
 * mechanics injectable. The long-lived loop uses this adapter as its outer
 * orchestrator; handlers remain the existing fastpath/launch/settlement code.
 */
export async function dispatchFSMAction({ fsm, portalManager, snapshot = {}, handlers = {}, error = null }) {
  if (error) {
    fsm.transition(EVENTS.FATAL_ERROR, { error: error.message || String(error) });
    return { action: "FATAL_ERROR", error };
  }

  const availableSurveys = snapshot.availableSurveys ||
    (fsm.currentState === STATES.PORTAL_DASHBOARD && portalManager
      ? portalManager.extractAvailableSurveys(snapshot.controls || [])
      : undefined);
  const action = fsm.getNextAction({ ...snapshot, ...(availableSurveys ? { availableSurveys } : {}) });
  if (action.action === "STOP_TARGET_REACHED") return action;

  switch (action.action) {
    case "RUN_PREFLIGHT": {
      const result = await handlers.preflight?.(snapshot);
      if (result?.ok !== false) fsm.transition(EVENTS.PREFLIGHT_OK);
      return { action: "RUN_PREFLIGHT", result };
    }
    case "CHECK_LOGIN": {
      const result = await handlers.checkLogin?.(snapshot);
      if (result?.loggedIn) fsm.transition(EVENTS.AUTH_CONFIRMED, { balanceSb: result.balanceSb });
      return { action: "CHECK_LOGIN", result };
    }
    case "LAUNCH_SURVEY":
    case "WAIT_FOR_SURVEYS": {
      const surveys = availableSurveys || (portalManager ? portalManager.extractAvailableSurveys(snapshot.controls || []) : []);
      const survey = portalManager ? portalManager.selectBestSurvey(surveys) : null;
      if (handlers.launch) {
        const result = await handlers.launch(survey);
        if (result?.launched) {
          fsm.transition(EVENTS.SURVEY_CLICKED, survey || result);
          return { action: "LAUNCH_SURVEY", survey, result };
        }
      }
      if (!survey) return { action: "WAIT_FOR_SURVEYS", reason: "no_surveys_available" };
      return { action: "LAUNCH_SURVEY", survey };
    }
    case "WAIT_FOR_SURVEY_LOAD": {
      const opened = await handlers.waitForSurvey?.(snapshot);
      if (opened) fsm.transition(EVENTS.SURVEY_OPENED, { url: snapshot.url || opened.url });
      return { action: "WAIT_FOR_SURVEY_LOAD", opened: Boolean(opened) };
    }
    case "SOLVE_QUESTIONNAIRE": {
      const result = await handlers.solve?.(snapshot);
      if (result?.completed || result?.bounce) fsm.transition(EVENTS.SURVEY_COMPLETED, result);
      return { action: "SOLVE_QUESTIONNAIRE", result };
    }
    case "SETTLE_BALANCE": {
      const newBalanceSb = await handlers.settle?.(snapshot);
      if (Number.isFinite(newBalanceSb)) fsm.transition(EVENTS.SETTLEMENT_DONE, { newBalanceSb });
      return { action: "SETTLE_BALANCE", newBalanceSb };
    }
    case "FATAL_ERROR":
      fsm.transition(EVENTS.FATAL_ERROR);
      return action;
    default:
      return action;
  }
}

/**
 * Build a smart vision instruction that prioritizes form fields over Continue.
 * The model must click/fill the FIRST unanswered question element, NOT the submit button.
 */
function buildVisionInstruction(fastRes, pageSignature) {
  // If Laya gave us a specific instruction (e.g. 'type "04" in field labeled "Month"'), use it
  if (fastRes?.instruction && fastRes.instruction.length > 10) {
    return fastRes.instruction;
  }

  const question = (pageSignature || "").slice(0, 80);

  // Build instruction based on what we know about the page
  if (/born|birth|date of birth/i.test(question)) {
    return `Find the first empty text input field on this form (likely labeled "Month" or part of a date picker) and click inside it to focus it`;
  }
  if (/what words|associat|list|name three|write/i.test(question)) {
    return `Find the first empty text input or textarea on this survey page and click inside it to type an answer`;
  }
  if (/which|select|choose|pick/i.test(question)) {
    return `Find the first radio button or selection option on this survey question and click it to select it`;
  }

  // Generic fallback: find the first interactive form element, NOT the continue/submit button
  return `Find the first unanswered form field (radio button, checkbox, text input, or dropdown) on this survey page — do NOT click any button labeled "Continue", "Next", "Submit", or "See Results". Click the first answer option or empty input field`;
}

const NON_SURVEY_DOMAINS = [
  "disneyplus.com",
  "amazon.com",
  "microad.jp",
  "doubleclick.net",
  "googlesyndication.com",
  "rokt.com",
  "apps.rokt.com",
  "impact.com",
  "target.com",
  "walmart.com",
  "apple.com",
  "netflix.com",
  "hulu.com",
  "spotify.com",
  "youtube.com",
  "facebook.com",
  "twitter.com",
  "x.com",
  "instagram.com",
  "tiktok.com",
  "adroll.com",
  "criteo.com",
  "bing.com",
  "google.com"
];

export async function pruneExtraneousTabs(port, activeContextId = null) {
  try {
    return await withBidiSession(port, { allowBlank: true }, async (client) => {
      const tree = await client.bidi("browsingContext.getTree", {}).catch(() => ({}));
      const topContexts = tree.contexts || tree.result?.contexts || [];
      if (topContexts.length <= 1) return;

      // Find primary dashboard tab
      let dashboardContext = topContexts.find((t) => isPortalDomain(t.url));
      if (!dashboardContext && topContexts.length > 0) {
        dashboardContext = topContexts[0];
      }

      for (const ctx of topContexts) {
        const id = ctx.context;
        if (activeContextId && id === activeContextId) continue;
        if (dashboardContext && id === dashboardContext.context) continue;

        log(`[tab-pruner] Closing stale background tab (${id}): ${(ctx.url || "").slice(0, 70)}`);
        await client.bidi("browsingContext.close", { context: id }).catch(() => {});
      }
    });
  } catch (err) {
    // non-fatal
  }
}

async function isSurveyOpen(port, onTarget = () => {}) {
  try {
    return await withBidiSession(port, {}, async (client) => {
      const tree = await client.bidi("browsingContext.getTree", {});
      const flatten = (contexts, parent = null) => contexts.flatMap((context) => [
        { ...context, id: context.context, type: parent == null ? "page" : "iframe", parent },
        ...flatten(context.children || [], context.context),
      ]);
      const list = flatten(tree.contexts || tree.result?.contexts || []);

      // Auto-close known non-survey redirect / affiliate offer pages / screenouts
      for (const target of list) {
        if (!target.url) continue;
        const isAdHost = () => {
          try {
            const h = new URL(target.url).hostname.toLowerCase();
            return NON_SURVEY_DOMAINS.some((d) => h === d || h.endsWith("." + d));
          } catch { return false; }
        };
        const isScreenout = () => {
          try {
            const p = new URL(target.url).pathname.toLowerCase();
            return p.includes("unqualified") || p.includes("disqualified") || p.includes("screenout") ||
                   p.includes("quotafull") || p.includes("quota_full") || p.includes("not-eligible");
          } catch { return false; }
        };
        if (isAdHost() || isScreenout()) {
          log(`Detected non-survey offer / screenout tab: ${target.url}. Auto-closing tab.`);
          if (target.context) {
            if (target.type === "iframe") {
              await client.navigate("about:blank", target.context).catch(() => {});
            } else {
              await client.bidi("browsingContext.close", { context: target.context }).catch(() => {});
            }
          }
        }
      }

      const surveyTarget = selectSurveyTarget(list, { strict: true });
      if (!surveyTarget || !surveyTarget.url) return false;
      onTarget(surveyTarget);

      return surveyTarget;
    });
  } catch (err) {
    console.error('[isSurveyOpen err]', err);
    return false;
  }
}

async function getCurrentPageState(port) {
  return withBidiSession(port, {}, async (client, context) => {
    const meta = await client.evaluate(`({ url: location.href, title: document.title || "", bodyText: (document.body && document.body.innerText) || "" })`, context).catch(() => ({}));
    if (isPortalDomain(meta.url)) {
      return { category: "dashboard_return", confidence: 1.0, reason: "portal_domain" };
    }
    const harvest = await harvestControls(client, { context }).catch(() => ({ controls: [], diagnostics: {} }));
    return classifyPageState(harvest, meta);
  }).catch(() => ({ category: "unknown", confidence: 0, reason: "page state unavailable" }));
}

async function getPageSignature(port) {
  return await withBidiSession(port, {}, async (client, context) => {
    try {
      const signature = await client.evaluate(`(() => {
          const h = document.querySelector('h1, h2, h3, legend, .cf-question__text, .question-text, [class*="question-title"]');
          const txt = h ? h.innerText.trim().slice(0, 150) : document.body.innerText.trim().slice(0, 150);
          const host = location.hostname;
          const url = location.pathname;
          return (host + '|' + url + '|' + txt).replace(/\\s+/g, ' ');
        })()`, context);
      return signature || "";
    } catch {
      return "";
    }
  });
}

const FAILURE_MEMORY_PATH = path.join(process.cwd(), "reports", "failure_memory.json");

function loadFailureMemory() {
  try {
    if (fs.existsSync(FAILURE_MEMORY_PATH)) {
      return JSON.parse(fs.readFileSync(FAILURE_MEMORY_PATH, "utf-8"));
    }
  } catch {}
  return {};
}

function recordFailure(signature, operation, attemptCount) {
  const mem = loadFailureMemory();
  const key = signature.slice(0, 200); // bound key length
  if (!mem[key]) {
    mem[key] = [];
  }
  mem[key].push({
    operation,
    attemptCount,
    timestamp: new Date().toISOString(),
  });
  // Cap entries per signature to prevent unbounded growth
  if (mem[key].length > 10) mem[key] = mem[key].slice(-10);
  try {
    fs.mkdirSync(path.dirname(FAILURE_MEMORY_PATH), { recursive: true });
    fs.writeFileSync(FAILURE_MEMORY_PATH, JSON.stringify(mem, null, 2));
  } catch (e) {
    console.log(`[failure_memory] Write failed: ${e.message}`);
  }
}

function getFailureHistory(signature) {
  const mem = loadFailureMemory();
  const key = signature.slice(0, 200);
  const entries = mem[key] || [];
  const cutoff = Date.now() - 15 * 60 * 1000;
  return entries.filter(e => !e.timestamp || new Date(e.timestamp).getTime() > cutoff);
}

async function handleInterstitialIfAny(port) {
  return await withBidiSession(port, {}, async (client, context, meta) => {
    let h;
    try {
      h = await harvestControls(client, { context });
    } catch {
      return false;
    }
    if (!h || h.harvestReady === false || !h.nextButton) return false;
    const actionable = (h.controls || []).filter((c) =>
      !c.isSubmitOrNext &&
      !/\b(back|prev|previous)\b/i.test(c.label || "") &&
      (c.role === "radio" || c.type === "radio" || c.role === "checkbox" || c.type === "checkbox" ||
       c.role === "textbox" || c.tag === "textarea" || c.role === "combobox" || c.role === "option" ||
       (c.tag === "input" && c.type !== "hidden") ||
       ((c.role === "button" || c.tag === "button") && !c.isSubmitOrNext))
    );
    if (actionable.length === 0) {
      const ig = await guardNextClick(client, { context, strict: true });
      if (!ig.allow) return false;
      log(`Clicking interstitial notice page button: "${h.nextButton.label || 'Next'}"`);
      await new Promise((r) => setTimeout(r, 2000));
      await stealthClick(client, h.nextButton, { context, isIframe: meta.isIframe });
      return true;
    }
    return false;
  });
}

export async function runAutonomousLoop(port = 3014, options = {}) {
  log(`Starting autonomous survey execution loop on port ${port}... Target: >= ${TARGET_SB} SB`);

  let questionsAnswered = 0;
  let lastPageSignature = "";
  let repeatSignatureCount = 0;
  let visionAttemptsForCurrentPage = 0;
  let dobFieldIndex = 0; // tracks which DOB field we're filling (0=Month, 1=Day, 2=Year)
  let loopIteration = 0;
  let balanceSb = null;
  let surveyWasActive = false;
  const portalManager = new PortalManager();
  const fsm = new SurveyOrchestratorFSM({ targetSb: TARGET_SB });
  fsm.transition(EVENTS.PREFLIGHT_OK);

  const writeStatus = createLayaStatus(port);
  const stopForProviderError = () => {
    writeStatus({ state: "error", last_action: "technical_error" });
    return { completed: false, questionsAnswered, reason: "technical_error" };
  };
  writeStatus();
  // Keep the watchdog fresh even while a browser/model action is awaiting a reply.
  const heartbeat = setInterval(() => writeStatus(), 5000);
  heartbeat.unref();

  try {
  while (!options.signal?.aborted) {
    writeStatus({ loop_iteration: ++loopIteration });
    if (options.skipLogin !== true && process.env.NODE_ENV !== "test") {
      const loginResult = await ensureLoggedIn(port);
      log("Login check", loginResult);
      if (!loginResult.loggedIn) {
        writeStatus({ state: "idle", last_action: `login_required: ${loginResult.reason}` });
        writeLoginRequiredMarker(port, loginResult.reason);
        await new Promise((r) => setTimeout(r, 5000));
        continue;
      }
    }
    if (fsm.currentState === STATES.AUTH_GATE) {
      fsm.transition(EVENTS.AUTH_CONFIRMED, { balanceSb: balanceSb ?? undefined });
    }

    // 1. Check if an active survey is open
    const surveyTarget = await isSurveyOpen(port, target => writeStatus({ fsm_state: fsm.currentState, url: target.url }));
    await pruneExtraneousTabs(port, surveyTarget?.context);

    if (surveyTarget) {
      surveyWasActive = true;
      if (fsm.currentState === STATES.PORTAL_DASHBOARD) {
        fsm.transition(EVENTS.SURVEY_CLICKED, { url: surveyTarget.url });
        fsm.transition(EVENTS.SURVEY_OPENED, { url: surveyTarget.url });
      } else if (fsm.currentState === STATES.SURVEY_LAUNCHING) {
        fsm.transition(EVENTS.SURVEY_OPENED, { url: surveyTarget.url });
      }
      const originalUrl = surveyTarget.url;
      const rawSig = await getPageSignature(port);
      const currentSignature = (rawSig && rawSig.trim()) ? rawSig.trim() : `[empty_page:${surveyTarget.url}]`;
      const consentPage = /\/consent(?:\/|[?#]|$)/i.test(surveyTarget.url) || /\b(informed consent|agree to participate)\b/i.test(rawSig);
      writeStatus({
        fsm_state: fsm.currentState,
        state: consentPage ? "consent_page" : "survey_active",
        current_question_text: rawSig.includes("|") ? rawSig.slice(rawSig.indexOf("|") + 1, rawSig.indexOf("|") + 81) : "",
        ...(consentPage ? { last_action: "consent page hit" } : {}),
      });

      if (currentSignature === lastPageSignature) {
        repeatSignatureCount++;
        log(`Current page unchanged: "${currentSignature.slice(0, 60)}..." (attempt ${repeatSignatureCount}/40)`);

        if (repeatSignatureCount === 4) {
          log(`Stall detected on question "${currentSignature.slice(0, 60)}...". Invoking modal unstuck & recovery.`);
          writeStatus({ last_action: "stall recovery: dismissed modals" });
          await detectAndDismissStallModals(port);
          await new Promise((r) => setTimeout(r, 2000));
        } else if (repeatSignatureCount === 8) {
          log(`Attempting progressive viewport scroll to reveal hidden submit/next controls...`);
          await withBidiSession(port, {}, async (client, context) => {
            await client.evaluate("window.scrollBy(0, 350)", context);
          }).catch(() => {});
          await new Promise((r) => setTimeout(r, 2000));
        } else if (repeatSignatureCount === 16) {
          log(`Extended stall. Dismissing any cookie/consent dialogs and scrolling to bottom...`);
          await detectAndDismissStallModals(port);
          await withBidiSession(port, {}, async (client, context) => {
            await client.evaluate("window.scrollTo(0, document.body.scrollHeight)", context);
          }).catch(() => {});
          await new Promise((r) => setTimeout(r, 2000));
        } else if (repeatSignatureCount >= 40) {
          log(`Persistent stall detected (attempt ${repeatSignatureCount}/40). Recording blocked state. NOT closing tab.`);
          // Record failure in persistent memory (Bug 3 integration)
          recordFailure(currentSignature, "stall_timeout", repeatSignatureCount);
          writeStatus({ last_action: "persistent stall detected" });
          // Try one final recovery: dismiss modals + scroll to top
          await detectAndDismissStallModals(port);
          await withBidiSession(port, {}, async (client, context) => {
            await client.evaluate("window.scrollTo(0, 0)", context);
          }).catch(() => {});
          await new Promise((r) => setTimeout(r, 3000));
          // If still stuck after final attempt, navigate to dashboard (last resort)
          const sigAfter = await getPageSignature(port);
          if (sigAfter === currentSignature) {
            log(`Tab truly dead. Navigating to dashboard as last resort.`);
            await withBidiSession(port, {}, async (client, context) => {
              await client.navigate("https://www.swagbucks.com/surveys", context);
            }).catch(() => {});
            lastPageSignature = "";
            repeatSignatureCount = 0;
            await new Promise((r) => setTimeout(r, 4000));
            continue;
          }
          // Page changed — reset and continue
          lastPageSignature = sigAfter;
          repeatSignatureCount = 0;
        }
      } else {
        lastPageSignature = currentSignature;
        repeatSignatureCount = 0;
        // Only reset vision attempts if this is a genuinely new page (no prior failure history)
        const priorHistory = getFailureHistory(currentSignature);
        visionAttemptsForCurrentPage = priorHistory.length >= 2 ? priorHistory.length : 0;
        dobFieldIndex = 0;
      }

      // 2. Execute fast-path on active questionnaire with post-action verification
      try {
        let providerFailed = false;
        let perceptionRungHandled = false;
        await withBidiSession(port, {}, async (client, context) => {
          const perception = await perceiveActivePage(client, context);
          if (perception.state.category === "technical_error") {
            providerFailed = true;
            return;
          }
          if (perception.harvest.controls.length === 0) {
            const ladder = await executeFallbackLadder({
              harvestResult: perception.harvest,
              settledCheck: perception.settlement,
              visionAvailable: getLoopConfig().visionAvailable && shouldUseVision({
                noPlan: true, repeated: repeatSignatureCount > 0,
                visionAttemptsForSignature: visionAttemptsForCurrentPage,
              }),
              visionGrounder: async () => groundPage(client, context, { harvested: perception.harvest }),
            });
            log(`Perception fallback rung: ${ladder.rung}`, { state: perception.state.category, reason: ladder.reason });
            if (ladder.rung === "unhandled") {
              if (perception.state.category === "error_page" || perception.state.category === "screenout_disqualification") {
                log(`Active page is ${perception.state.category}. Navigating to dashboard.`);
                await client.navigate("https://www.swagbucks.com/surveys", context).catch(() => {});
                lastPageSignature = "";
                repeatSignatureCount = 0;
                perceptionRungHandled = true;
                return;
              }
              recordFailure(currentSignature, "perception_unhandled", repeatSignatureCount);
              writeStatus({ last_action: "unhandled page perception" });
              perceptionRungHandled = true;
              return;
            } else if (ladder.rung === "adaptive_reharvest") {
              writeStatus({ last_action: "waiting for adaptive page settlement" });
              if (perception.settlement.reason === "context_lost" || perception.settlement.reason === "deadline_exhausted") {
                const retry = await perceiveActivePage(client, context);
                if (retry.settlement.reason === "context_lost" || retry.settlement.reason === "deadline_exhausted") {
                  recordFailure(currentSignature, "settlement_exhausted", repeatSignatureCount);
                }
              }
              perceptionRungHandled = true;
              return;
            } else if (ladder.rung === "vision") {
              const grounding = ladder.grounding;
              const viewport = await client.evaluate("({ width: innerWidth, height: innerHeight })", context).catch(() => null);
              if (grounding?.coordinate && viewport?.width && viewport?.height) {
                const [nx, ny] = grounding.coordinate;
                await client.evaluate(`(() => { const el = document.elementFromPoint(${Math.round(nx * viewport.width)}, ${Math.round(ny * viewport.height)}); if (el && typeof el.click === 'function') { el.click(); return true; } return false; })()`, context);
                visionAttemptsForCurrentPage++;
                perceptionRungHandled = true;
                return;
              }
              recordFailure(currentSignature, "vision_coordinate_failed", visionAttemptsForCurrentPage);
              perceptionRungHandled = true;
              return;
            }
          }
        });
        if (providerFailed) return stopForProviderError();
        if (perceptionRungHandled) continue;
        const fastRes = await tryExecuteFastPath(port, {
          target: surveyTarget,
          useNeuralLaya: true,
          timeoutMs: 35000,
          repeatAttempt: repeatSignatureCount,
        });

        if (fastRes?.reason === "technical_error") return stopForProviderError();
        if (fastRes && fastRes.handled) {
          const postAction = await withBidiSession(port, {}, async (client, context) => {
            const fresh = await perceiveActivePage(client, context);
            return {
              currentUrl: fresh.meta?.url || "",
              harvest: fresh.harvest,
              state: fresh.state,
            };
          }).catch(() => null);
          if (postAction?.state?.category === "technical_error") return stopForProviderError();
          const isConsent = fastRes.action === "consent_page_submitted";
          questionsAnswered += isConsent || fastRes.decision?.type === "interstitial" ? 0 : (fastRes.questionsAnswered ?? 1);
          writeStatus({
            fsm_state: fsm.currentState,
            state: isConsent ? "consent_page" : "survey_active",
            questions_answered: questionsAnswered,
            last_action: fastRes.action || `answered question: ${fastRes.decision?.type || "clicked option"}`,
          });
          const sigAfter = await getPageSignature(port);
          if (sigAfter === currentSignature) {
            repeatSignatureCount++;
            log(`Fastpath did not advance page. repeatSignatureCount=${repeatSignatureCount}`);
          } else {
            repeatSignatureCount = 0;
          }
          log(`Handled question ${questionsAnswered}: "${fastRes.optionClicked || fastRes.decision?.type}" (paced ${fastRes.pacedMs}ms)`);

          const bounce = postAction && detectProviderBounce({
            originalUrl,
            currentUrl: postAction.currentUrl,
            harvest: postAction.harvest,
            state: postAction.state,
          });
          if (bounce?.isBounce) {
            log(`Provider bounce detected: ${bounce.reason}`, { originalUrl, currentUrl: postAction.currentUrl });
            if (fsm.currentState === STATES.SURVEY_SOLVING) {
              fsm.transition(EVENTS.SURVEY_COMPLETED, { outcome: "bounce", reason: bounce.reason });
            }
            writeStatus({ fsm_state: fsm.currentState, state: "idle", current_question_text: "", last_action: `provider bounce: ${bounce.reason}` });
            lastPageSignature = "";
            repeatSignatureCount = 0;
            visionAttemptsForCurrentPage = 0;
            continue;
          }
          await new Promise((r) => setTimeout(r, 2000)); // Allow DOM transition
          continue;
        }

        // A redirect broker may return this context to the dashboard during
        // harvesting. It is not an unanswered survey or evidence of completion.
        if (fastRes?.reason === 'survey_returned_dashboard') {
          log('Survey returned to dashboard during harvest; re-checking platform state.');
          if (fsm.currentState === STATES.SURVEY_SOLVING) {
            fsm.transition(EVENTS.SURVEY_COMPLETED, { outcome: "returned_to_dashboard" });
          }
          writeStatus({ fsm_state: fsm.currentState, state: 'idle', current_question_text: '', last_action: 'survey returned to dashboard' });
          lastPageSignature = '';
          repeatSignatureCount = 0;
          visionAttemptsForCurrentPage = 0;
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }

        // Check if pure interstitial page (e.g. intro notice or instructions)
        const interstitialClicked = await handleInterstitialIfAny(port);
        if (interstitialClicked) {
          writeStatus({ last_action: "clicked continue on interstitial" });
          repeatSignatureCount = 0;
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }

        // Vision escalation: try Vocaela grounding before giving up
        const noPlan = !fastRes || fastRes.handled === false;
        const repeated = repeatSignatureCount >= 2;
        log(`[debug] vision check: noPlan=${noPlan} repeated=${repeated} attempts=${visionAttemptsForCurrentPage}/5`);
        const visionState = {
          noPlan,
          repeated,
          visionAttemptsForSignature: visionAttemptsForCurrentPage,
          maxVisionAttempts: 5,
        };

        // Check if we've already failed this page pattern before — skip known-dead approach
        const priorFailures = getFailureHistory(currentSignature);
        if (priorFailures.length >= 3) {
          log(`Page pattern has failed ${priorFailures.length} times before. Trying alternative strategy.`);
          // Instead of repeating the same vision approach, try:
          // 1. Scroll to reveal hidden controls
          // 2. Dismiss any overlays
          // 3. If still stuck, record and move on
          await detectAndDismissStallModals(port);
          await withBidiSession(port, {}, async (client, context) => {
            await client.evaluate("window.scrollBy(0, -document.body.scrollHeight)", context);
          }).catch(() => {});
          await new Promise((r) => setTimeout(r, 2000));
          // Re-check after alternative strategy
          const sigAfterAlt = await getPageSignature(port);
          if (sigAfterAlt === currentSignature) {
            recordFailure(currentSignature, "alternative_strategy_failed", repeatSignatureCount);
            log(`Alternative strategy also failed. Moving to next survey.`);
            // Navigate to dashboard and prune stale tabs
            await withBidiSession(port, {}, async (client, context) => {
              await client.navigate("https://www.swagbucks.com/surveys", context);
            }).catch(() => {});
            await pruneExtraneousTabs(port);
            lastPageSignature = "";
            repeatSignatureCount = 0;
            continue;
          }
        }

        if (shouldUseVision(visionState)) {
          visionAttemptsForCurrentPage++;
          log(`Escalating to System 2 reasoner (noPlan=${noPlan}, repeated=${repeated})...`);

          // Priority 1: Multimodal VLM System 2 Reasoning
          if (process.env.OPENROUTER_API_KEY) {
            try {
              const vlmExecution = await withBidiSession(port, {}, async (client, context) => {
                const screenshotBase64 = await client.screenshot(context).catch(() => null);
                if (!screenshotBase64) return null;
                const screenshotBuf = Buffer.from(screenshotBase64, "base64");
                const harvested = await harvestControls(client, { context }).catch(() => ({ controls: [] }));
                const pageText = await client.evaluate('document.body ? document.body.innerText : ""', context).catch(() => "");
                const currentUrl = await client.evaluate('window.location.href', context).catch(() => "");

                const plan = await reasonPageAction({
                  screenshot: screenshotBuf,
                  harvested,
                  pageText,
                  url: currentUrl,
                  apiKey: process.env.OPENROUTER_API_KEY,
                });

                if (plan && Array.isArray(plan.actions) && plan.actions.length > 0) {
                  const execResult = await executePlan(client, context, plan);
                  return { plan, execResult };
                }
                return null;
              });

              if (vlmExecution?.execResult?.success) {
                log(`[system2] Successfully executed plan: ${vlmExecution.plan.understanding}`);
                questionsAnswered++;
                writeStatus({
                  fsm_state: fsm.currentState,
                  questions_answered: questionsAnswered,
                  last_action: `system2: ${vlmExecution.plan.understanding}`,
                });
                visionAttemptsForCurrentPage = 0;
                repeatSignatureCount = 0;
                await new Promise((r) => setTimeout(r, 2000));
                continue;
              }
            } catch (vlmErr) {
              log(`[system2] VLM reasoning error: ${vlmErr.message || vlmErr}`);
            }
          }

          // Priority 2: Coordinate-based grounding (Vocaela or DOM fallback)
          // Build a smart instruction: prioritize form fields over Continue
          const visionInstruction = buildVisionInstruction(fastRes, currentSignature);
          log(`[vision] Instruction: "${visionInstruction}"`);

          const visionResult = await withBidiSession(port, {}, (client, context) =>
            groundPage(client, context, { instruction: visionInstruction }));

          if (visionResult) {
            log(`Vision grounded: ${visionResult.action} at [${visionResult.coordinate}]`);
            let typedValue = null;

            await withBidiSession(port, {}, async (client, context) => {
              const viewport = await client.evaluate(
                "({ cssWidth: window.innerWidth, cssHeight: window.innerHeight })", context);
              const { cssWidth, cssHeight } = viewport || {};
              const x = Math.round(visionResult.coordinate[0] * (cssWidth || 1280));
              const y = Math.round(visionResult.coordinate[1] * (cssHeight || 720));
              // Click to focus the element
              await client.click(x, y, context);
              await new Promise((r) => setTimeout(r, 150));

              // Ensure the nearest text input is focused before typing.
              // Force-focus the nearest input/textarea at that coordinate via JS.
              // A DOM-grounded choice is not a text field: do not steal focus after clicking it.
              const focused = visionResult.source === "dom" && visionResult.control?.role !== "textbox" ? null : await client.evaluate(`(() => {
                  const px = ${x}, py = ${y};
                  // Find all visible text inputs/textareas
                  const candidates = Array.from(document.querySelectorAll('input[type=text], input[type=number], input[type=date], input[type=tel], input:not([type]), textarea'));
                  let best = null, bestDist = Infinity;
                  for (const el of candidates) {
                    const r = el.getBoundingClientRect();
                    if (r.width === 0 || r.height === 0) continue; // not visible
                    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
                    const d = Math.hypot(cx - px, cy - py);
                    if (d < bestDist) { bestDist = d; best = el; }
                  }
                  if (!best) return null;
                  best.focus();
                  // Scroll into view if needed
                  best.scrollIntoView({ block: 'center' });
                  return { tag: best.tagName.toLowerCase(), type: best.type || '', value: best.value, dist: Math.round(bestDist) };
                })()`, context);

              if (focused && (focused.tag === "input" || focused.tag === "textarea")) {
                // Determine what to type based on question context
                let textToType = null;
                const q = (currentSignature || "").toLowerCase();

                if (/born|birth/i.test(q)) {
                  const dobValues = ["04", "10", "1994"];
                  textToType = dobValues[dobFieldIndex];
                } else if (/words|associat|list|write/i.test(q)) {
                  textToType = "health, family, balance";
                } else if (/earn|income|salary|\$/i.test(q)) {
                  textToType = "135000";
                } else if (/zip|postal/i.test(q)) {
                  textToType = "43065";
                } else if (/age|how old/i.test(q)) {
                  textToType = "32";
                } else {
                  textToType = "Yes";
                }

                if (textToType && (!focused.value || focused.value.length === 0)) {
                  await client.type(textToType, context);
                  log(`Typed "${textToType}" into ${focused.tag} (dist=${focused.dist}px, dobIdx=${dobFieldIndex})`);
                  typedValue = textToType;
                } else if (focused.value) {
                  log(`Field already has value "${focused.value}" — skipping type`);
                }
              } else if (!focused) {
                log(`No input found near (${x}, ${y}) — likely a radio/button click`);
              }
            });

            // Advance DOB index after successful type
            if (typedValue && /born|birth/i.test((currentSignature || "").toLowerCase())) {
              dobFieldIndex = (dobFieldIndex + 1) % 3;
            }
            // Always attempt to submit/continue after vision action
            await new Promise((r) => setTimeout(r, 600));
            await withBidiSession(port, {}, async (client, context) => {
              await client.evaluate(`(() => {
                const btn = Array.from(document.querySelectorAll('button, input[type=submit], a, [role=button]')).find(el => {
                  const txt = (el.innerText || el.value || '').trim();
                  return /^(continue|next|submit|see results|close|dismiss)$/i.test(txt) && !el.disabled;
                });
                if (btn) btn.click();
              })()`, context).catch(() => {});
            }).catch(() => {});
            questionsAnswered++;
            writeStatus({
              fsm_state: fsm.currentState,
              questions_answered: questionsAnswered,
              last_action: typedValue ? "typed answer via vision" : "clicked answer via vision",
            });
            visionAttemptsForCurrentPage = 0;
            await new Promise((r) => setTimeout(r, 2000));
            continue;
          } else {
            log(`Vision grounder failed (timeout/invalid). Checking for unhandled textarea/text input fallback...`);
            recordFailure(currentSignature, "vision_coordinate_failed", visionAttemptsForCurrentPage);

            const textFallbackResult = await withBidiSession(port, {}, async (client, context) => {
              return await client.evaluate(`(() => {
                const textEl = document.querySelector('textarea, input[type=text]:not([disabled]):not([readonly]), input:not([type]):not([disabled]):not([readonly])');
                if (!textEl) return null;
                const r = textEl.getBoundingClientRect();
                if (r.width === 0 || r.height === 0) return null;
                textEl.focus();
                textEl.scrollIntoView({ block: 'center' });
                return { tag: textEl.tagName.toLowerCase(), id: textEl.id, hasValue: !!textEl.value };
              })()`, context).catch(() => null);
            });

            if (textFallbackResult && !textFallbackResult.hasValue) {
              const q = (currentSignature || "").toLowerCase();
              let textToType = "Good quality and provides great value for my family.";
              if (/hate|dislike|worst|bad|negative/i.test(q)) {
                textToType = "The winter weather and traffic congestion during daily morning commutes.";
              } else if (/like|best|positive|love|enjoy/i.test(q)) {
                textToType = "The community atmosphere, good school district, and local parks.";
              } else if (/why|explain|reason|opinion/i.test(q)) {
                textToType = "Reliable service, fair pricing, and trustworthy quality for our household.";
              }
              await withBidiSession(port, {}, async (client, context) => {
                await client.type(textToType, context);
                log(`[fallback] Typed "${textToType}" into unhandled ${textFallbackResult.tag}`);
              });
              await new Promise((r) => setTimeout(r, 1000));
              await withBidiSession(port, {}, async (client, context) => {
                await client.evaluate(`(() => {
                  const btn = Array.from(document.querySelectorAll('button, input[type=submit], a, [role=button]')).find(el => {
                    const txt = (el.innerText || el.value || '').trim();
                    return /^(continue|next|submit|proceed|forward)$/i.test(txt) && !el.disabled;
                  });
                  if (btn) btn.click();
                })()`, context).catch(() => {});
              });
              questionsAnswered++;
              writeStatus({
                fsm_state: fsm.currentState,
                questions_answered: questionsAnswered,
                last_action: `typed fallback into ${textFallbackResult.tag}`,
              });
              repeatSignatureCount = 0;
              await new Promise((r) => setTimeout(r, 2000));
              continue;
            }
          }
        }

        log(`Question unhandled (${fastRes?.reason || "unknown"}). Attempting modal dismissal...`);
        await detectAndDismissStallModals(port);
        await new Promise((r) => setTimeout(r, 3000));
      } catch (err) {
        log(`Execution error on active survey: ${err.message || String(err)}`);
        writeStatus({ state: "error", last_action: `execution error: ${err.message || String(err)}` });
        await new Promise((r) => setTimeout(r, 4000));
      }
      continue;
    }

    // 3. No active survey open — classify the page behaviorally.
    if (surveyWasActive && fsm.currentState === STATES.SURVEY_SOLVING) {
      fsm.transition(EVENTS.SURVEY_COMPLETED, { outcome: "survey_closed_or_bounced" });
      surveyWasActive = false;
      await pruneExtraneousTabs(port);
    }
    const pageState = await getCurrentPageState(port);
    log(`Page state: ${pageState.category} (${pageState.reason})`);
    switch (pageState.category) {
      case "technical_error":
        return stopForProviderError();
      case "active_questionnaire":
        log("Questionnaire detected during discovery; retrying survey detection.");
        continue;
      case "loading_interstitial":
        log("Page still loading; retrying discovery.");
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      case "screenout_disqualification":
        log("Survey screenout/disqualification detected; moving on.");
        break;
      case "error_page":
        log("Survey error page detected; skipping.");
        break;
      case "unknown":
        log("Unknown page state; allowing vision fallback before dashboard discovery.");
        break;
      case "dashboard_return":
      default:
        break;
    }

    // 4. Dashboard return — check dashboard balance.
    log("No active survey detected. Checking platform balance...");
    writeStatus({ fsm_state: fsm.currentState, state: "idle", url: "https://www.swagbucks.com/surveys", current_question_text: "", last_action: "checking balance" });
    let balanceInfo = null;
    try {
      balanceInfo = await readSwagbucksBalance(port);
    } catch (e) {
      log(`Failed to read balance: ${e.message}`);
      writeStatus({ fsm_state: fsm.currentState, state: "error", last_action: `balance check failed: ${e.message}` });
    }

    if (Number.isFinite(balanceInfo?.raw)) {
      balanceSb = balanceInfo.raw;
      if (fsm.currentState === STATES.AUTH_GATE) {
        fsm.transition(EVENTS.AUTH_CONFIRMED, { balanceSb });
      }
      if (fsm.currentState === STATES.SURVEY_SETTLING) {
        await dispatchFSMAction({ fsm, portalManager, snapshot: { currentBalanceSb: balanceSb }, handlers: {
          settle: async () => balanceSb,
        }});
      } else if (fsm.currentState !== STATES.PORTAL_DASHBOARD && fsm.currentState !== STATES.AUTH_GATE) {
        fsm.transition(EVENTS.SURVEY_COMPLETED, { outcome: "returned_to_dashboard" });
        fsm.transition(EVENTS.SETTLEMENT_DONE, { newBalanceSb: balanceSb });
      }
      writeStatus({ fsm_state: fsm.currentState, state: "idle", balance_sb: balanceSb, last_action: "checked balance" });
      const currentSb = balanceInfo.raw;
      const netEarnedToday = currentSb - BASELINE_SB;
      log(`Current balance: ${currentSb} SB (Net today: ${netEarnedToday >= 0 ? '+' : ''}${netEarnedToday} SB)`);

      if (currentSb >= TARGET_SB) {
        log(`SUCCESS! Target reached! Balance: ${currentSb} SB >= ${TARGET_SB} SB!`);
        const markerPath = path.join(WS, "status", `target_reached_${port}.json`);
        fs.mkdirSync(path.dirname(markerPath), { recursive: true });
        fs.writeFileSync(markerPath, JSON.stringify({
          port,
          total_usd: currentSb * 0.01,
          total_raw: currentSb,
          ts: new Date().toISOString(),
          achieved: true,
        }, null, 2));
        break;
      }
    }

    // 4. Balance still under target — auto-launch next survey card!
    log("Auto-launching next survey from dashboard...");
    try {
      const dashboardControls = await withBidiSession(port, {}, async (client, context) =>
        harvestControls(client, { context }).then(result => result?.controls || [])).catch(() => []);
      const dispatchResult = await dispatchFSMAction({
        fsm,
        portalManager,
        snapshot: { currentBalanceSb: balanceSb ?? 0, controls: dashboardControls },
        handlers: { launch: () => autoLaunchDashboardSurvey(port) },
      });
      const launchRes = dispatchResult.result || (dispatchResult.action === "LAUNCH_SURVEY" ? {} : null);
      if (launchRes && launchRes.launched) {
        log(`Launched survey via ${launchRes.action} ("${launchRes.targetLabel}")`);
        writeStatus({
          fsm_state: fsm.currentState,
          state: launchRes.action === "dismiss_modal" ? "idle" : "survey_active",
          last_action: launchRes.action === "dismiss_modal" ? "dismissed dashboard modal" : "launched survey",
        });
        if (launchRes.action === "dismiss_modal") {
          log("Dismissed dashboard modal overlay. Re-checking dashboard to launch survey...");
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        for (let w = 0; w < 6; w++) {
          await new Promise((r) => setTimeout(r, 2000));
          if (await isSurveyOpen(port, target => writeStatus({ fsm_state: fsm.currentState, url: target.url }))) {
            log("Survey successfully loaded into active tab!");
            break;
          }
        }
      } else {
        log(`Dashboard launch result: ${launchRes?.reason || "none"}. Waiting 15s before re-checking...`);
        writeStatus({ fsm_state: fsm.currentState, last_action: `survey not launched: ${launchRes?.reason || "none"}` });
        if (process.env.NODE_ENV === "test") break;
        await new Promise((r) => setTimeout(r, 15000));
      }
    } catch (err) {
      log(`Error launching survey: ${err.message}`);
      writeStatus({ fsm_state: fsm.currentState, state: "error", last_action: `launch error: ${err.message}` });
      if (process.env.NODE_ENV === "test") break;
      await new Promise((r) => setTimeout(r, 10000));
    }
  }

  if (options.signal?.aborted) {
    try { balanceSb = (await readSwagbucksBalance(port))?.raw ?? balanceSb; } catch {}
  }
  writeStatus({ state: "completed", balance_sb: balanceSb, last_action: options.signal?.aborted ? "clean exit" : "target reached" });
  log(`Autonomous execution complete on port ${port}.`);
  return { completed: true, questionsAnswered };
  } catch (err) {
    writeStatus({ state: "error", last_action: `fatal error: ${err.message || String(err)}` });
    throw err;
  } finally {
    clearInterval(heartbeat);
    // Drain only on shutdown so the CLI's process.exit cannot drop the final file.
    await writeStatus.flush();
  }
}

if (process.argv[1] && process.argv[1].includes("autonomous_survey_loop.mjs")) {
  const port = Number(process.argv[2] ?? "3014");
  if (![3013,3014].includes(port)) throw Error("Inactive port");
  const shutdown = new AbortController();
  process.once("SIGINT", () => shutdown.abort());
  process.once("SIGTERM", () => shutdown.abort());
  runAutonomousLoop(port, { signal: shutdown.signal }).then(() => {
    process.exit(0);
  }).catch((err) => {
    console.error("Autonomous loop fatal error:", err);
    process.exit(1);
  });
}
