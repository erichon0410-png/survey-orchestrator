// scripts/system1_runner.mjs — System 1 Fast-Path Execution Engine & BiDi Integration
//
// Combines lightweight in-page control harvesting (<15ms), heuristic demographic decision,
// anti-speeding human pacing regulation, and trusted Bézier mouse kinematics into a single
// non-autoregressive execution pass.

import path from "node:path";
import { harvestControls, harvestMultiContext } from "./harvest_controls.mjs";
import { enumerateContexts } from "./frame_traversal.mjs";
import { evaluateControls, evaluateControlsNeural, MEI_LIN_CHEN_PERSONA } from "./system1_decision.mjs";
import { getPacingSchedule, sleep, enforcePageDwell } from "./human_pacer.mjs";
import { stealthClick, getVirtualCursorScript } from "./stealth_mouse.mjs";
import { selectPageTarget, withBidiClient, createBidiSend, connectBidi } from "./cdp_readonly.mjs";
import { isRewardPortalHost } from "./platform_lock.mjs";
import { browserActions } from "./bidi_control.mjs";
import { executeTypedAnswer, resolveTarget } from "./typed_control_runner.mjs";
import { answerMatchesState } from "./control_answers.mjs";
import { classifyPageState } from "./page_state_classifier.mjs";
export { executeTypedAnswer } from "./typed_control_runner.mjs";

// Legacy injected send functions remain supported for existing callers and unit fixtures.
// Real browser sessions always use BidiClient; no CDP socket is opened here.
function asBidi(client) {
  if (typeof client !== "function") return client;
  return {
    evaluate: (expression, context) => browserActions(client, context).evaluate(expression),
  };
}


/** Preserve existing readiness retries/normalization while evaluating each
 * snapshot across the selected tab's frames. Re-enumerate on every refresh so
 * newly attached frames are visible and detached ones cannot poison the queue.
 */
async function harvestRunnerControls(client, options = {}) {
  if (typeof client === 'function' || typeof client.targets !== 'function') {
    return harvestControls(client, options);
  }
  let rootContextId = options.rootContextId || options.context;
  const rawTargets = await client.targets().catch(() => []);
  const targets = Array.isArray(rawTargets) ? rawTargets : [];
  if (!rootContextId) {
    const root = targets.find(t => t && (t.type === 'tab' || t.type === 'page' || t.parent == null));
    rootContextId = root?.contextId || root?.context || resolveTarget(null, options).contextId;
  }
  const contexts = await enumerateContexts({ targets, rootContextId }).catch(() => []);
  if (!contexts || contexts.length <= 1) {
    return harvestControls(client, options);
  }
  return harvestControls({ evaluate: async () => {
    return harvestMultiContext({ contexts,
      // BidiClient.evaluate accepts the context ID string, not a target object.
      evaluate: (expression, contextId) => client.evaluate(expression, contextId),
    });
  } }, options);
}

function sourceOptions(control, options = {}) {
  return { ...options, context: resolveTarget(control, options).contextId };
}

function clickInSourceContext(client, control, options = {}) {
  return stealthClick(client, control, sourceOptions(control, options));
}

// --- Next-click guard -------------------------------------------------------
// Clicking Next/Continue on a page that did not advance (validation error or
// unanswered required questions) must not be repeated blindly.  We remember the
// page signature of the last Next click; if the page is unchanged we re-scan for
// validation errors / unanswered groups and refuse after MAX_BLIND_NEXT clicks.
export const MAX_BLIND_NEXT = 2;
const nextTracker = { sig: null, clicks: 0 };
export function resetNextGuard() { nextTracker.sig = null; nextTracker.clicks = 0; }

export const SCAN_EXPR = `(() => {
  const vis = (el) => { try { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; } catch (e) { return false; } };
  const text = (document.body && document.body.innerText) || '';
  const errSel = '[role=alert], .has-error, .validation-error, .field-error, .error-message, .cf-error, .alert-danger, [aria-invalid="true"], [class*="error" i], [class*="invalid" i]';
  const title = (document.title || '').trim();
  const notMsg = 'title,head,html,body,h1,h2,h3,h4,h5,h6,header,nav';
  const errors = [...document.querySelectorAll(errSel)].filter((e) => vis(e) && !e.matches(notMsg) && !e.closest('h1,h2,h3,h4,h5,h6,title,header,nav')).map((e) => (e.innerText || '').trim()).filter((t) => t && t.length < 300 && t !== title).slice(0, 5);
  const hit = /please (answer|select|choose|complete|enter|provide|respond)|(this|the) (question|field) is required|required (question|field)|you must (answer|select)|you missed|answer (all|every) question/i.exec(text);
  const groups = {};
  document.querySelectorAll('input[type=radio]').forEach((r) => { if (!r.name) return; const g = groups[r.name] || (groups[r.name] = { v: false, c: false }); if (vis(r) || (r.parentElement && vis(r.parentElement))) g.v = true; if (r.checked) g.c = true; });
  const unansweredRadio = Object.keys(groups).filter((k) => groups[k].v && !groups[k].c);
  const emptyRequired = [...document.querySelectorAll('input[required]:not([type=radio]):not([type=checkbox]):not([type=hidden]), textarea[required], select[required]')].filter((e) => vis(e) && !e.value).map((e) => e.name || e.id || e.tagName);
  const names = [...document.querySelectorAll('input:not([type=hidden]), select, textarea')].filter(vis).map((e) => (e.name || e.id || e.type || e.tagName)).sort().join(',');
  // SPA steps often reuse URL, field IDs and names. Identify the question and
  // option schema as well, but never include checked state or entered answers:
  // answering/retrying the same page must not reset the blind-click budget.
  const prompts = [...document.querySelectorAll('legend, .sg-question-title, .cf-question__text, .cf-question__title, .question-text, [class*="question-title"], [class*="question-text"], [role=heading], h1, h2, h3, h4')].filter(e => vis(e) && !e.closest(errSel + ',header,nav,footer')).map(e => (e.innerText || e.textContent || '').trim());
  const fields = [...document.querySelectorAll('input:not([type=hidden]), select, textarea, [role=radio], [role=checkbox]')]
    .filter(e => vis(e) || [...(e.labels || [])].some(vis))
    .map(e => [e.name || '', e.id || '', e.type || e.tagName,
      [...(e.labels || [])].map(l => (l.innerText || l.textContent || '').trim()).join(' '),
      e.getAttribute('aria-label') || '',
      e.options ? [...e.options].map(o => [o.value, o.textContent]) : null]);
  const sig = location.href + '|' + JSON.stringify([names, prompts, fields, names || fields.length || prompts.length ? '' : text.slice(0, 300)]);
  return { sig, url: location.origin === 'null' ? location.protocol + location.pathname : location.origin + location.pathname, title, errors, textHit: hit ? hit[0] : null, unansweredRadio, emptyRequired };
})()`;

export async function scanPageForUnanswered(bidi, context) {
  return await asBidi(bidi).evaluate(SCAN_EXPR, context) || null;
}

/**
 * Decide whether a Next/Continue click may proceed.
 * @returns {Promise<{allow: boolean, reason?: string, scan?: Object}>}
 */
export async function guardNextClick(bidi, { strict = false, context } = {}) {
  let scan = null;
  try { scan = await scanPageForUnanswered(bidi, context); } catch {}
  if (!scan || typeof scan.sig !== "string") return { allow: true };
  const prior = scan.sig === nextTracker.sig ? nextTracker.clicks : 0;
  if (scan.sig !== nextTracker.sig) { nextTracker.sig = scan.sig; nextTracker.clicks = 0; }
  const flagged = (scan.errors?.length || 0) + (scan.unansweredRadio?.length || 0) + (scan.emptyRequired?.length || 0) > 0 || !!scan.textHit;
  const missing = (scan.unansweredRadio?.length || 0) + (scan.emptyRequired?.length || 0) > 0;
  if ((prior >= 1 && missing) || (strict && missing)) {
    console.log(`[fastpath] NOT clicking Next: page unchanged/unanswered. errors=${JSON.stringify(scan.errors)} unansweredRadio=${JSON.stringify(scan.unansweredRadio)} emptyRequired=${JSON.stringify(scan.emptyRequired)} hit=${scan.textHit}`);
    return { allow: false, reason: "validation_unanswered", scan };
  }
  if (prior >= MAX_BLIND_NEXT) {
    console.log(`[fastpath] NOT clicking Next: ${prior} clicks did not advance the page`);
    return { allow: false, reason: "next_not_advancing", scan };
  }
  nextTracker.clicks++;
  return { allow: true, scan };
}

function buildInstruction(decision, control) {
  if (!decision || !control) return "";
  const label = control.label || control.text || control.name || "the button";
  switch (decision.type) {
    case "click":
      return `click the element labeled "${label}"`;
    case "type":
      return `type "${decision.value}" in the field labeled "${label}"`;
    case "select":
      return `select "${decision.value}" from the dropdown labeled "${label}"`;
    default:
      return `interact with the element labeled "${label}"`;
  }
}

/**
 * Selects an active survey questionnaire or prescreener target from the target list,
 * preferring questionnaire pages over account dashboards.
 */
/**
 * Checks if a URL belongs to a known reward portal domain (e.g. Swagbucks, SurveyJunkie).
 * @param {string} url
 * @returns {boolean}
 */
export function isPortalDomain(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    return host.endsWith("swagbucks.com") || host === "swagbucks.com" ||
           host.endsWith("surveyjunkie.com") || host === "surveyjunkie.com";
  } catch {
    return false;
  }
}

/**
 * Checks if a target represents a genuine external survey questionnaire or prescreener.
 * @param {object} target
 * @returns {boolean}
 */
export function isSurveyTarget(target) {
  if (!target || !target.url || !/^https?:\/\//i.test(target.url)) return false;
  try {
    const u = new URL(target.url);
    const path = u.pathname.replace(/\/+$/, "").toLowerCase();
    if (isPortalDomain(target.url) && !path.includes("prescreener")) {
      return false;
    }
    if (path.includes("unqualified") || path.includes("disqualified") ||
        path.includes("screenout") || path.includes("quotafull") ||
        path.includes("quota_full") || path.includes("not-eligible")) {
      return false;
    }
    const low = target.url.toLowerCase();
    if (low.includes("recaptcha") || low.includes("doubleclick") || low.includes("googlesyndication") ||
        low.includes("service-worker") || low.includes("amazon") || low.includes("adsystem") ||
        low.includes("rokt.com") || low.includes("facebook.com") || low.includes("criteo") ||
        low.includes("partnerpixels") || low.includes("pixel.rubiconproject") ||
        low.includes("disneyplus") || low.includes("microad") || low.includes("impact.com") ||
        low.includes("target.com") || low.includes("walmart.com") || low.includes("netflix.com")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function selectSurveyTarget(targets, options = {}) {
  if (options.target) return options.target;
  if (!Array.isArray(targets) || targets.length === 0) return null;
  const pages = targets.filter((t) => t && (t.type === "page" || t.type === "iframe" || !t.type) && /^https?:\/\//i.test(t.url));
  if (pages.length === 0) {
    if (options.allowBlank) {
      const topPage = targets.find((t) => t && (t.type === "page" || !t.type));
      if (topPage) return topPage;
    }
    return null;
  }

  if (options.match) {
    const matched = pages.filter((t) => (t.url || "").toLowerCase().includes(options.match.toLowerCase()));
    if (matched.length > 0) return matched[matched.length - 1];
  }

  const surveyPages = pages.filter(isSurveyTarget);
  if (surveyPages.length > 0) {
    const surveyIframe = surveyPages.find((t) => t.type === "iframe" && /(?:survey|screener|decipher|qualtrics|samplicio|compassrose)/i.test(t.url || ""));
    if (surveyIframe) return surveyIframe;
    const pageTargets = surveyPages.filter((t) => t.type === "page" || !t.type);
    if (pageTargets.length > 0) return pageTargets[pageTargets.length - 1];
    return surveyPages[surveyPages.length - 1];
  }

  // If strict mode requested, do not fall back to portal dashboard pages
  if (options.strict) {
    return null;
  }

  return selectPageTarget(targets, options);
}

// Module-level persistent BiDi clients per port (one WebSocket for the loop's lifetime)
const _persistentClients = new Map();

/** Forcefully evict and close the persistent client for a port */
export async function evictPersistentBidi(port) {
  const bidi = _persistentClients.get(port);
  if (bidi) {
    _persistentClients.delete(port);
    try { await bidi.close(); } catch {}
  }
}

/** Get or create the persistent BiDi client for a port. */
export async function getPersistentBidi(port, options = {}) {
  let bidi = _persistentClients.get(port);
  const isDisconnected = bidi && (bidi._connected === false || (bidi._ws && bidi._ws.readyState !== 1));
  if (!bidi || isDisconnected) {
    if (bidi) {
      try { await bidi.close(); } catch {}
      _persistentClients.delete(port);
    }
    bidi = await connectBidi(port, { ...options, persistent: true });
    _persistentClients.set(port, bidi);
  }
  return bidi;
}

/** Borrow the driver's BiDi client, or attach to an existing session on this port. */
export async function withBidiSession(port, options = {}, fn) {
  const isTemporary = !options.bidi && (options.persistent === false || options.temporary === true || (!!options.clientFactory && options.persistent !== true));
  const bidi = options.bidi || (isTemporary ? await connectBidi(port, options) : await getPersistentBidi(port, options));
  try {
    const flatten = (contexts, parent = null) => contexts.flatMap(target => [
      { ...target, id: target.context, type: parent == null ? "page" : "iframe", parent },
      ...flatten(target.children || [], target.context),
    ]);
    const allTargets = flatten(await bidi.targets());
    let target = options.target || selectSurveyTarget(allTargets, options);
    if (!target && options.allowBlank) {
      target = allTargets.find((t) => t && (t.type === "page" || !t.type));
    }
    if (!target || target.context == null) throw new Error(`No active page target found on port ${port}`);
    const isIframe = target.type === "iframe" || target.parent != null;
    return await fn(bidi, target.context, { target, isIframe });
  } catch (err) {
    if (!isTemporary && /timeout|closed|not connected|EPIPE|ECONNRESET/i.test(err?.message || "")) {
      await evictPersistentBidi(port);
    }
    throw err;
  } finally {
    if (isTemporary) {
      await bidi.close().catch(() => {});
    }
    // Never close the persistent client — it stays open for the loop's lifetime
  }
}

/** Compatibility export: legacy callers receive a send adapter backed only by BiDi. */
export async function withCDPSession(port, options = {}, fn) {
  return withBidiSession(port, options, (bidi, context, meta) =>
    fn(createBidiSend(bidi, context), bidi._ws, meta));
}

export async function clickAndVerifyControl(client, ctrl, options = {}) {
  const bidi = asBidi(client);
  options = sourceOptions(ctrl, options);
  const context = options.context;
  await clickInSourceContext(client, ctrl, options);
  if (ctrl && (ctrl.role === "checkbox" || ctrl.role === "radio" || ctrl.type === "checkbox" || ctrl.type === "radio" || ctrl.tag === "div" || ctrl.role === "button" || ctrl.role === "option")) {
    try {
      const verifyRes = await bidi.evaluate(`(() => {
          const sel = ${JSON.stringify(ctrl.selector)};
          let el = null;
          try { el = sel ? document.querySelector(sel) : null; } catch {}
          if (!el && ${JSON.stringify(ctrl.x)} > 0) el = document.elementFromPoint(${ctrl.x}, ${ctrl.y});
          if (!el && ${JSON.stringify(ctrl.label || "")}) {
            const clean = ${JSON.stringify(ctrl.label || "")}.trim().toLowerCase();
            const candidates = Array.from(document.querySelectorAll('.matrix__answer, .answer, [role="radio"], [role="button"], label, input'));
            el = candidates.find(c => (c.innerText || c.textContent || '').trim().toLowerCase() === clean);
          }
          if (!el) return { checked: false, notFound: true };
          const isChecked = !!(el.checked || el.getAttribute("aria-checked") === "true" || el.classList.contains("cf-selected") || el.classList.contains("answerClick") || el.classList.contains("answer--click") || el.classList.contains("selected") || el.querySelector('.answer--click, .answerClick'));
          if (!isChecked) {
            const lblFor = ${JSON.stringify(ctrl.id || "")} ? (document.querySelector('label[for="' + ${JSON.stringify(ctrl.id || "")} + '"]') || (window.CSS && CSS.escape ? document.querySelector('label[for="' + CSS.escape(${JSON.stringify(ctrl.id || "")}) + '"]') : null)) : null;
            if (lblFor) {
              lblFor.click();
            }
            const rawInp = ${JSON.stringify(ctrl.id || "")} ? document.getElementById(${JSON.stringify(ctrl.id || "")}) : null;
            if (rawInp && (rawInp.tagName === "INPUT" || rawInp.type === "radio" || rawInp.type === "checkbox")) {
              rawInp.click();
              rawInp.checked = true;
              rawInp.dispatchEvent(new Event("input", { bubbles: true }));
              rawInp.dispatchEvent(new Event("change", { bubbles: true }));
            }
            const lblId = el ? el.getAttribute("aria-labelledby") : null;
            const textEl = lblId ? document.getElementById(lblId) : (el ? (el.closest('.cf-checkbox-answer, .cf-radio-answer, .cf-list__item, label')?.querySelector('.cf-checkbox-answer__text, .cf-radio-answer__text, [class*="text"], label') || el.closest('label')) : null);
            if (textEl) {
              textEl.click();
            } else if (typeof el.click === "function") {
              el.click();
            }
            const recheck = !!((rawInp && rawInp.checked) || (el && (el.checked || el.getAttribute("aria-checked") === "true" || el.classList.contains("cf-selected") || el.classList.contains("answerClick") || el.classList.contains("answer--click") || el.classList.contains("selected") || el.querySelector('.answer--click, .answerClick'))));
            return { checked: recheck, escalated: true };
          }
          return { checked: isChecked, escalated: false };
        })()`, context);
      if (verifyRes?.escalated) {
        console.log(`[fastpath] Post-click verification: escalated phantom click to text label for "${ctrl.label}" (checked: ${verifyRes.checked})`);
      }
    } catch {}
  }
}


/** Typed pages use a fresh work queue so dependent questions cannot be skipped. */
async function runTypedGroups(client, harvested, options, persona, enableNeuralLaya) {
  const sleepFn = options.sleepFn || sleep;
  const completed = new Map();
  let questionsAnswered = 0;
  let pacedMs = 0;
  const decisions = [];
  const answeredLabels = [];
  const pendingGroups = snapshot => (snapshot.questionGroups || []).filter(g => {
    if (g.isVisible === false) return false;
    const prior = completed.get(JSON.stringify([g.sourceContextId, g.questionGroupId]));
    return prior ? !answerMatchesState(g, prior) : !g.isComplete;
  });
  for (let iteration = 0; iteration < 50; iteration++) {
    if (harvested.pageState === 'dashboard') {
      return { handled:false, reason:'survey_returned_dashboard', questionsAnswered };
    }
    // A formerly answered question can become invalid when another answer changes it.
    const pending = pendingGroups(harvested);
    if (!pending.length) {
      let nextClicked = false;
      if (harvested.nextButton && !harvested.nextButton.disabled && options.allowSubmit !== false) {
        if (options.pageStartTime && options.minPageDwellMs) {
          const dwell = await enforcePageDwell(options.pageStartTime, options.minPageDwellMs, sleepFn);
          pacedMs += dwell.remainingMs || 0;
        }
        await sleepFn(1500);
        pacedMs += 1500;
        // Dependencies/animations can finish during the submit dwell. Verify
        // every answer again and use the newly harvested navigation target.
        harvested = await harvestRunnerControls(client, { context:options.context });
        if (harvested.controls.length === 0) return { handled:false,
          reason:harvested.pageState === 'dashboard' ? 'survey_returned_dashboard' : 'no_question_groups',
          questionsAnswered };
        if (pendingGroups(harvested).length) continue;
        if (!harvested.nextButton || harvested.nextButton.disabled) {
          return { handled:false, reason:'next_missing_or_disabled', questionsAnswered };
        }
        const nextOptions = sourceOptions(harvested.nextButton, options);
        const guard = await guardNextClick(client, { ...nextOptions, strict: true });
        if (!guard.allow) return { handled: false, reason: guard.reason, scan: guard.scan, questionsAnswered };
        await clickInSourceContext(client, harvested.nextButton, options);
        nextClicked = true;
        // A pointer click is not proof of submission. Wait for a URL or question
        // schema change (including same-URL SPA steps), without clicking again.
        let after = null;
        for (const delay of [100, 250, 500, 1000]) {
          await sleepFn(delay);
          pacedMs += delay;
          try { after = await scanPageForUnanswered(client, nextOptions.context); } catch { continue; }
          if (after?.sig && (after.sig !== guard.scan?.sig || after.errors?.length || after.textHit)) break;
        }
        const validationErrorCount = after?.errors?.length || 0;
        const nextAdvanced = !!(guard.scan?.sig && after?.sig && after.sig !== guard.scan.sig && !validationErrorCount);
        (options.logFn || console.log)(`[fastpath] next_result ${JSON.stringify({
          context:nextOptions.context ?? null,
          target:{ tag:harvested.nextButton.tag, selector:harvested.nextButton.selector },
          before:{ url:guard.scan?.url, title:guard.scan?.title },
          after:{ url:after?.url, title:after?.title }, nextAdvanced, validationErrorCount,
          validationTextHit:!!after?.textHit, unansweredRadioCount:after?.unansweredRadio?.length || 0,
          emptyRequiredCount:after?.emptyRequired?.length || 0,
        })}`);
        if (!nextAdvanced) return { handled:false,
          reason:validationErrorCount || after?.textHit ? 'validation_unanswered' : after?.sig ? 'next_not_advancing' : 'next_advance_unverified',
          nextClicked, nextAdvanced:false, scan:after, questionsAnswered, pacedMs };
      }
      return { handled: true, action: nextClicked ? 'typed_answers_submitted' : 'typed_answers_verified',
        decision: decisions.length === 1 ? decisions[0] : { type:'multi_question', count:questionsAnswered },
        decisions, questionsAnswered, answeredLabels, optionClicked:answeredLabels.join(', '), nextClicked, nextAdvanced:nextClicked, pacedMs };
    }
    const group = pending[0];
    if (!group.semanticType) return { handled: false, reason:'unsupported_question_group', questionsAnswered };
    let decision = evaluateControls(group, persona);
    if (!decision.canHandle && enableNeuralLaya) decision = await evaluateControlsNeural(group, persona, options);
    if (!decision.canHandle || !decision.answer) {
      console.log(`[fastpath] typed fallback semantic=${group.semanticType} widget=${group.widgetType} reason=${decision.reason}`);
      return { handled:false, reason:decision.reason || 'needs_system2', questionsAnswered, remainingCount:pending.length };
    }
    console.log(`[fastpath] typed answer semantic=${group.semanticType} widget=${group.widgetType} type=${decision.answer.type}`);
    const schedule = getPacingSchedule(group.title || '', group.options || [], options.pacingConfig || {});
    const delay = Math.min(schedule.readingMs, 3000) + Math.min(schedule.preClickDwellMs, 1000);
    await sleepFn(delay);
    pacedMs += delay;
    const result = await executeTypedAnswer(client, group, decision.answer, options);
    if (!result.verified) return { handled:false, reason:result.reason || 'verification_failed', questionsAnswered };
    harvested = result.harvested;
    completed.set(JSON.stringify([group.sourceContextId, group.questionGroupId]), decision.answer);
    decisions.push(decision);
    answeredLabels.push(decision.answer.type === 'single'
      ? group.options.find(o => o.optionId === decision.answer.optionId)?.label || decision.answer.optionId
      : decision.answer.type === 'set' ? group.options.filter(o => decision.answer.optionIds.includes(o.optionId)).map(o => o.label).join(', ')
      : String(decision.answer.value ?? 'matrix'));
    questionsAnswered++;
    const postDwell = Math.min(schedule.postClickDwellMs, 1000);
    await sleepFn(postDwell);
    pacedMs += postDwell;
    // Re-read after post-action dwell to catch asynchronous dependencies/reverts.
    harvested = await harvestRunnerControls(client, { context: options.context });
  }
  return { handled:false, reason:'dependent_question_limit', questionsAnswered };
}

/**
 * Runs fast-path decision and human-paced execution on an active BiDi session.
 *
 * @param {Object|Function} client - BidiClient, or a legacy injected send function
 * @param {Object} [options={}]
 * @returns {Promise<Object>} Execution result object
 */
async function runFastPath(client, options = {}) {
  const bidi = asBidi(client);
  const context = options.context;
  const persona = options.persona || MEI_LIN_CHEN_PERSONA;
  const sleepFn = options.sleepFn || sleep;

  // 1. Harvest in-page controls
  let harvested;
  try {
    harvested = await harvestRunnerControls(client, {
      context, sleepFn, logFn: options.logFn, maxAttempts: options.harvestMaxAttempts,
    });
  } catch (err) {
    return {
      handled: false,
      reason: `harvest_error: ${err.message || String(err)}`,
    };
  }

  if (!harvested || !Array.isArray(harvested.controls) || harvested.controls.length === 0) {
    const state = classifyPageState(harvested || {}, { url: harvested?.url, title: harvested?.title, bodyText: harvested?.bodyText });
    return {
      handled: false,
      reason: state.category === 'dashboard_return' ? 'survey_returned_dashboard'
        : harvested?.controls?.length ? "no_question_groups" : "no_controls",
      pageState: state,
      harvestAttempts: harvested?.harvestAttempts,
      diagnostics: harvested?.diagnostics,
    };
  }

  const pageState = classifyPageState(harvested, { url: harvested.url, title: harvested.title, bodyText: harvested.bodyText });
  if (pageState.category !== 'active_questionnaire' && pageState.category !== 'interstitial' && !harvested.isConsentPage) {
    return { handled: false, reason: pageState.category === 'dashboard_return' ? 'survey_returned_dashboard' : 'page_not_questionnaire', pageState };
  }

  // If local heuristic cannot handle it and neural Laya is enabled (Tier 2: Unsloth Studio Laya ~100ms)
  const enableNeuralLaya = options.useNeuralLaya ?? (
    options.fetchFn != null ||
    process.env.SURVEY_NEURAL_LAYA === "1" ||
    process.env.ENABLE_NEURAL_LAYA === "true" ||
    (!options.send && process.env.SURVEY_NEURAL_LAYA !== "0")
  );

  if (harvested.questionGroups?.some(g => g.semanticType)) {
    return runTypedGroups(client, harvested, options, persona, enableNeuralLaya);
  }

  // Consent pages have a deliberately simple layout: one answer control followed
  // by a real Continue/Next/Submit button. Their descriptive heading is often
  // associated with the radio label, so never send this layout through the
  // generic question parser.
  const consentAnswerControls = harvested.controls.filter((c) =>
    !c.isSubmitOrNext && (c.role === "radio" || c.type === "radio" || c.role === "checkbox" || c.type === "checkbox")
  );
  const isConsentPage = harvested.isConsentPage === true ||
    /\/consent\//i.test(harvested.url || "") ||
    (consentAnswerControls.length === 1 && !!harvested.nextButton);
  if (isConsentPage && harvested.nextButton) {
    const consentControl = consentAnswerControls[0];
    if (!consentControl) return { handled: false, reason: "consent_missing_answer" };
    if (!consentControl.checked) {
      await clickAndVerifyControl(client, consentControl, { ...options, isIframe: options.isIframe });
    }
    const consentDwell = 500 + Math.floor(Math.random() * 500);
    await sleepFn(consentDwell);
    const guard = await guardNextClick(bidi, sourceOptions(harvested.nextButton, options));
    if (!guard.allow) return { handled: false, reason: guard.reason, scan: guard.scan };
    console.log(`[fastpath] Consent page: clicking actual next button: "${harvested.nextButton.label}"`);
    await clickInSourceContext(client, harvested.nextButton, { ...options, isIframe: options.isIframe });
    return {
      handled: true,
      action: "consent_page_submitted",
      optionClicked: consentControl.label,
      nextClicked: true,
      pacedMs: consentDwell,
    };
  }

  // Multi-Question Page Fast-Path:
  // If multiple question groups exist on the page (e.g. SurveyGizmo, Qualtrics, Decipher),
  // sequentially evaluate and answer all visible, unanswered groups before submitting.
  if (Array.isArray(harvested.questionGroups) && harvested.questionGroups.length > 1) {
    const unanswered = harvested.questionGroups.filter(g => g.isVisible !== false && !g.hasChecked);
    console.log(`[fastpath] Detected ${harvested.questionGroups.length} question groups, ${unanswered.length} unanswered`);
    let totalPacedMs = 0;
    let questionsAnswered = 0;
    const answeredLabels = [];

    for (const grp of unanswered) {
      const miniHarvest = {
        question: grp.title,
        controls: grp.options,
        radios: grp.options.filter(o => o.role === "radio" || o.type === "radio"),
        checkboxes: grp.options.filter(o => o.role === "checkbox" || o.type === "checkbox"),
      };

      let groupDecision = evaluateControls(miniHarvest, persona);
      if ((!groupDecision || !groupDecision.canHandle) && enableNeuralLaya) {
        groupDecision = await evaluateControlsNeural(miniHarvest, persona, options);
      }

      if (groupDecision && groupDecision.canHandle && groupDecision.targetControl) {
        const schedule = getPacingSchedule(grp.title, grp.options, options.pacingConfig || {});
        const readDwell = Math.min(schedule.readingMs, 3000);
        if (readDwell > 0) {
          await sleepFn(readDwell);
          totalPacedMs += readDwell;
        }
        const preClickDwell = Math.min(schedule.preClickDwellMs, 1000);
        if (preClickDwell > 0) {
          await sleepFn(preClickDwell);
          totalPacedMs += preClickDwell;
        }

        console.log(`[fastpath] Answering multi-question ${questionsAnswered + 1}/${unanswered.length}: "${grp.title.slice(0, 50)}..." -> "${groupDecision.type === 'text' ? groupDecision.textValue : groupDecision.targetControl.label}"`);
        if (groupDecision.type === "text") {
          const textVal = groupDecision.textValue;
          const sel = groupDecision.targetControl.selector;
          await bidi.evaluate(`(() => {
              let inp = null;
              try {
                inp = ${sel ? `document.querySelector(${JSON.stringify(sel)})` : `null`};
              } catch (e) {}
              if (!inp && ${JSON.stringify(groupDecision.targetControl?.id || "")}) {
                inp = document.getElementById(${JSON.stringify(groupDecision.targetControl?.id || "")});
              }
              if (!inp && ${JSON.stringify(groupDecision.targetControl?.name || "")}) {
                inp = document.querySelector('input[name="' + ${JSON.stringify(groupDecision.targetControl?.name || "")} + '"], textarea[name="' + ${JSON.stringify(groupDecision.targetControl?.name || "")} + '"]');
              }
              if (!inp && ${JSON.stringify(groupDecision.targetControl.x)} > 0) inp = document.elementFromPoint(${groupDecision.targetControl.x}, ${groupDecision.targetControl.y});
              if (inp && (inp.tagName !== "INPUT" && inp.tagName !== "TEXTAREA")) {
                inp = inp.querySelector("input, textarea") || inp.closest("form, .question, [class*='question']")?.querySelector("input:not([type=hidden]):not([type=submit]):not([type=button]), textarea");
              }
              if (!inp) inp = document.querySelector('input[type=text], input[type=number], input:not([type=hidden]):not([type=radio]):not([type=checkbox]):not([type=submit]):not([type=button]), textarea');
              if (!inp) return false;
              inp.focus();
              const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
              if (nativeSetter) nativeSetter.call(inp, ${JSON.stringify(textVal)});
              else inp.value = ${JSON.stringify(textVal)};
              const k = Object.keys(inp).find(x => x.startsWith('__reactProps') || x.startsWith('__reactEventHandlers'));
              if (k && inp[k] && typeof inp[k].onChange === 'function') {
                try { inp[k].onChange({ target: inp, currentTarget: inp, persist: () => {}, preventDefault: () => {}, stopPropagation: () => {} }); } catch {}
              }
              inp.dispatchEvent(new Event("input", { bubbles: true }));
              inp.dispatchEvent(new Event("change", { bubbles: true }));
              return true;
            })()`, resolveTarget(groupDecision.targetControl, options).contextId);
        } else if (groupDecision.targetControl?.role === "option" || groupDecision.targetControl?.tag === "option") {
          const optVal = groupDecision.targetControl.value;
          const selCss = groupDecision.targetControl.selector || grp.selector;
          await bidi.evaluate(`(() => {
              const sel = document.querySelector(${JSON.stringify(selCss)});
              if (!sel) return false;
              sel.value = ${JSON.stringify(optVal)};
              sel.dispatchEvent(new Event("input", { bubbles: true }));
              sel.dispatchEvent(new Event("change", { bubbles: true }));
              return true;
            })()`, resolveTarget(groupDecision.targetControl, options).contextId);
        } else {
          await clickAndVerifyControl(client, groupDecision.targetControl, { ...options, isIframe: options.isIframe });
        }
        questionsAnswered++;
        answeredLabels.push(groupDecision.type === "text" ? groupDecision.textValue : groupDecision.targetControl.label);

        const postDwell = 500 + Math.floor(Math.random() * 400);
        await sleepFn(postDwell);
        totalPacedMs += postDwell;
      }
    }

    // Re-harvest to verify ALL groups are now answered before submitting.
    let postHarvest = null;
    try {
      postHarvest = await harvestRunnerControls(client, { context });
    } catch (e) {
      console.log(`[fastpath] Post-action re-harvest failed: ${e.message}`);
    }

    if (postHarvest?.questionGroups) {
      const stillUnanswered = postHarvest.questionGroups.filter(
        g => g.isVisible !== false && !g.hasChecked
      );
      if (stillUnanswered.length > 0) {
        console.log(`[fastpath] Post-harvest: ${stillUnanswered.length} group(s) still unanswered. NOT clicking Next.`);
        return {
          handled: false,
          reason: "partial_completion",
          questionsAnswered,
          answeredLabels,
          remainingCount: stillUnanswered.length,
        };
      }
    } else if (unanswered.length > 0 && questionsAnswered === 0) {
      return { handled: false, reason: "needs_system2" };
    }

    // Auto-check any unselected consent/GDPR checkboxes (from fresh harvest)
    const consentCbs = postHarvest?.consentCheckboxes || harvested.consentCheckboxes;
    if (Array.isArray(consentCbs)) {
      for (const cb of consentCbs) {
        if (!cb.checked) {
          await sleepFn(400);
          await clickInSourceContext(client, cb, { ...options, isIframe: options.isIframe });
          totalPacedMs += 400;
        }
      }
    }

    // Click next button from the FRESH harvest (not stale)
    let nextButton = postHarvest?.nextButton || harvested.nextButton;
    if (!nextButton && options.allowSubmit !== false) {
      try {
        const refreshed = await harvestRunnerControls(client, { context });
        if (refreshed?.nextButton) nextButton = refreshed.nextButton;
      } catch {}
    }

    let nextClicked = false;
    if (nextButton && options.allowSubmit !== false) {
      if (questionsAnswered > 0) resetNextGuard();
      const g = await guardNextClick(bidi, sourceOptions(nextButton, options));
      if (!g.allow) return { handled: false, reason: g.reason, scan: g.scan, questionsAnswered, answeredLabels };
      const preSubmitDwell = 1500 + Math.floor(Math.random() * 1000);
      await sleepFn(preSubmitDwell);
      totalPacedMs += preSubmitDwell;
      await clickInSourceContext(client, nextButton, { ...options, isIframe: options.isIframe });
      nextClicked = true;
    }

    return {
      handled: true,
      action: nextClicked ? "multi_question_submitted" : "multi_question_answered_no_submit",
      decision: { type: "multi_question", count: questionsAnswered },
      questionsAnswered,
      answeredLabels,
      optionClicked: answeredLabels.join(", ") || (nextButton ? nextButton.label : "next"),
      nextClicked,
      pacedMs: totalPacedMs,
    };
  }

  // 2. Fast-path decision evaluation (Tier 1: local heuristic <0.01ms)
  let decision = evaluateControls(harvested, persona);

  if ((!decision || !decision.canHandle) && enableNeuralLaya) {
    const neuralRes = await evaluateControlsNeural(harvested, persona, options);
    if (neuralRes && neuralRes.canHandle) {
      decision = neuralRes;
    }
  }

  if (!decision || !decision.canHandle) {
    // Handle interstitial/transition pages that have ONLY a next/submit button (ignoring passive links/headings/containers)
    const nextBtn = harvested.nextButton;
    const actionableCount = harvested.controls?.filter((c) =>
      !c.isSubmitOrNext &&
      !/\b(back|prev|previous)\b/i.test(c.label || "") &&
      (c.role === "radio" || c.type === "radio" || c.role === "checkbox" || c.type === "checkbox" ||
       c.role === "textbox" || c.tag === "textarea" || c.role === "combobox" || c.role === "option" ||
       (c.tag === "input" && c.type !== "hidden") ||
       ((c.role === "button" || c.tag === "button") && !c.isSubmitOrNext))
    ).length || 0;
    if (nextBtn && actionableCount === 0) {
      // Pure interstitial page — but re-scan first: a "Continue" with hidden/unharvested
      // unanswered questions or a validation error must not be clicked blindly.
      const ig = await guardNextClick(bidi, { ...sourceOptions(nextBtn, options), strict: true });
      if (!ig.allow) return { handled: false, reason: ig.reason, scan: ig.scan };
      const interstitialDwell = 2000 + Math.floor(Math.random() * 2000);
      await sleepFn(interstitialDwell);
      await clickInSourceContext(client, nextBtn, { ...options, isIframe: options.isIframe });
      return {
        handled: true,
        action: "interstitial_advance",
        decision: { type: "interstitial", reason: "Only submit/next button present" },
        pacedMs: interstitialDwell,
        optionClicked: nextBtn.label,
        nextClicked: true,
      };
    }
    return {
      handled: false,
      reason: decision?.reason || "needs_system2",
    };
  }

  const targetControl = decision.targetControl;
  if (!targetControl) {
    return {
      handled: false,
      reason: "missing_target_control",
    };
  }

  // 3. Compute pacing schedule
  const questionText = harvested.question || harvested.questionText || targetControl.label || "";
  const candidateOptions = harvested.radios?.length
    ? harvested.radios
    : harvested.controls.filter((c) => !c.isSubmitOrNext && (c.role === "radio" || c.role === "checkbox" || c.role === "option"));

  const schedule = getPacingSchedule(questionText, candidateOptions, options.pacingConfig || {});

  console.log(`[fastpath] Single question: "${questionText.slice(0, 50)}..." -> "${targetControl.label}" (reading: ${schedule.readingMs}ms)`);
  // 4. Reading delay
  if (schedule.readingMs > 0) {
    await sleepFn(schedule.readingMs);
  }

  // 5. Pre-click hover / deliberation dwell
  if (schedule.preClickDwellMs > 0) {
    await sleepFn(schedule.preClickDwellMs);
  }

  let totalPacedMs = schedule.readingMs + schedule.preClickDwellMs;

  // 6. Dispatch action: text entry or stealth click
  if (decision.type === "text") {
    const textVal = decision.textValue;
    const sel = targetControl.selector;
    console.log(`[fastpath] Entering text: "${textVal}"`);
    await bidi.evaluate(`(() => {
        let inp = null;
        try {
          inp = ${sel ? `document.querySelector(${JSON.stringify(sel)})` : `null`};
        } catch (e) {}
        if (!inp && ${JSON.stringify(targetControl.id || "")}) {
          inp = document.getElementById(${JSON.stringify(targetControl.id || "")});
        }
        if (!inp && ${JSON.stringify(targetControl.name || "")}) {
          inp = document.querySelector('input[name="' + ${JSON.stringify(targetControl.name || "")} + '"], textarea[name="' + ${JSON.stringify(targetControl.name || "")} + '"]');
        }
        if (!inp && ${JSON.stringify(targetControl.x)} > 0) inp = document.elementFromPoint(${targetControl.x}, ${targetControl.y});
        if (inp && (inp.tagName !== "INPUT" && inp.tagName !== "TEXTAREA")) {
          inp = inp.querySelector("input, textarea") || inp.closest("form, .question, [class*='question']")?.querySelector("input:not([type=hidden]):not([type=submit]):not([type=button]), textarea");
        }
        if (!inp) inp = document.querySelector('input[type=text], input[type=number], input:not([type=hidden]):not([type=radio]):not([type=checkbox]):not([type=submit]):not([type=button]), textarea');
        if (!inp) return false;
        inp.focus();
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        if (nativeSetter) nativeSetter.call(inp, ${JSON.stringify(textVal)});
        else inp.value = ${JSON.stringify(textVal)};
        const k = Object.keys(inp).find(x => x.startsWith('__reactProps') || x.startsWith('__reactEventHandlers'));
        if (k && inp[k] && typeof inp[k].onChange === 'function') {
          try { inp[k].onChange({ target: inp, currentTarget: inp, persist: () => {}, preventDefault: () => {}, stopPropagation: () => {} }); } catch {}
        }
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        inp.dispatchEvent(new Event("change", { bubbles: true }));
        inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
        return true;
      })()`, resolveTarget(targetControl, options).contextId);
  } else if (targetControl.role === "option" || targetControl.tag === "option") {
    const optVal = targetControl.value;
    const selCss = targetControl.selector;
    console.log(`[fastpath] Selecting dropdown option: "${targetControl.label}" (value=${optVal}) on ${selCss}`);
    await bidi.evaluate(`(() => {
        const sel = document.querySelector(${JSON.stringify(selCss)});
        if (!sel) return false;
        sel.value = ${JSON.stringify(optVal)};
        sel.dispatchEvent(new Event("input", { bubbles: true }));
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`, resolveTarget(targetControl, options).contextId);
  } else {
    const targetsToClick = Array.isArray(decision.targetControls) && decision.targetControls.length > 0
      ? decision.targetControls
      : [targetControl];

    for (let ci = 0; ci < targetsToClick.length; ci++) {
      const ctrl = targetsToClick[ci];
      const isCheckbox = ctrl.role === "checkbox" || ctrl.type === "checkbox";
      if (isCheckbox && ctrl.checked) {
        console.log(`[fastpath] Checkbox "${ctrl.label}" already checked, skipping click.`);
      } else {
        console.log(`[fastpath] Clicking option (${ci + 1}/${targetsToClick.length}): "${ctrl.label}" at (${ctrl.x}, ${ctrl.y})`);
        await clickAndVerifyControl(client, ctrl, { ...options, isIframe: options.isIframe });
        if (ci < targetsToClick.length - 1) {
          const interOptionDwell = 350 + Math.floor(Math.random() * 400);
          await sleepFn(interOptionDwell);
          totalPacedMs += interOptionDwell;
        }
      }
    }
  }

  // 7. Post-click dwell
  if (schedule.postClickDwellMs > 0) {
    await sleepFn(schedule.postClickDwellMs);
    totalPacedMs += schedule.postClickDwellMs;
  }

  // 8. If next button present and submission allowed, advance page
  let nextClicked = false;

  let nextButton = harvested.nextButton;
  if ((!nextButton || nextButton.disabled) && options.allowSubmit !== false) {
    try {
      const refreshed = await harvestRunnerControls(client, { context });
      if (refreshed?.nextButton && !refreshed.nextButton.disabled) {
        nextButton = refreshed.nextButton;
      }
    } catch {}
  }

  if (nextButton && options.allowSubmit !== false) {
    resetNextGuard();
    if (schedule.preSubmitDwellMs > 0) {
      await sleepFn(schedule.preSubmitDwellMs);
      totalPacedMs += schedule.preSubmitDwellMs;
    }
    const sg = await guardNextClick(bidi, sourceOptions(nextButton, options));
    if (!sg.allow) return { handled: false, reason: sg.reason, scan: sg.scan };
    console.log(`[fastpath] Clicking next button: "${nextButton.label}"`);
    await clickInSourceContext(client, nextButton, { ...options, isIframe: options.isIframe });
    nextClicked = true;
  }

  // Optional page dwell enforcement if pageStartTime is provided
  if (options.pageStartTime && options.minPageDwellMs) {
    const dwellRes = await enforcePageDwell(options.pageStartTime, options.minPageDwellMs, sleepFn);
    if (dwellRes.waited) {
      totalPacedMs += dwellRes.remainingMs;
    }
  }

  const clickedLabels = Array.isArray(decision.targetControls) && decision.targetControls.length > 0
    ? decision.targetControls.map((c) => c.label).join(", ")
    : (targetControl.label || "");

  return {
    handled: true,
    action: "fastpath_completed",
    decision,
    instruction: buildInstruction(decision, targetControl),
    pacedMs: totalPacedMs,
    optionClicked: clickedLabels,
    nextClicked,
    dwellMilestones: {
      readingMs: schedule.readingMs,
      preClickDwellMs: schedule.preClickDwellMs,
      postClickDwellMs: schedule.postClickDwellMs,
      preSubmitDwellMs: schedule.preSubmitDwellMs,
      totalDwellMs: schedule.totalDwellMs,
    },
  };
}

/**
 * Attempts fast-path execution against a remote browser port or pre-connected session.
 *
 * @param {number} port - Browser proxy port (ignored for an injected client + context)
 * @param {Object} [options={}]
 * @returns {Promise<Object>}
 */
export async function tryExecuteFastPath(port, options = {}) {
  try {
    if (typeof options.send === "function") {
      return await runFastPath(options.send, options);
    }

    if (options.bidi && options.context != null) {
      return await runFastPath(options.bidi, options);
    }

    return await withBidiSession(port, options, async (bidi, context, meta) => {
      if (!meta?.isIframe) {
        const cursor = getVirtualCursorScript();
        await bidi.bidi("script.addPreloadScript", { functionDeclaration: cursor, contexts: [context] });
        await bidi.evaluate(`(${cursor})()`, context);
      }
      return await runFastPath(bidi, { ...options, context, isIframe: meta?.isIframe });
    });
  } catch (err) {
    return {
      handled: false,
      reason: `bidi_connection_failed: ${err.message || String(err)}`,
    };
  }
}

if (process.argv[1] && path.basename(process.argv[1]) === "system1_runner.mjs") {
  const port = parseInt(process.argv[2] || "3014", 10);
  tryExecuteFastPath(port).then((res) => {
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.handled ? 0 : 1);
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
