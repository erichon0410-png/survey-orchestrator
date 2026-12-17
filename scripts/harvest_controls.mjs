import { classifyPageState } from "./page_state_classifier.mjs";
// scripts/harvest_controls.mjs — System 1 Fast Control Harvester
//
// In-page atomic control harvesting inspired by jev-ultrafast/snapshot.js.
// Extracts visible, actionable controls via one BiDi script.evaluate on a ready page,
// retrying empty/loading snapshots instead of serializing the full accessibility tree.

import { setTimeout as sleep } from "node:timers/promises";
import { browserActions } from "./bidi_control.mjs";
import { discoverInteractions } from "./adaptive_harvest.mjs";
import { collectQuestionGroups } from "./control_metadata.mjs";
import { isDashboardPage } from "./survey_page_state.mjs";

/**
 * Returns a standalone JavaScript snippet that extracts actionable visible controls
 * directly in the browser context.
 */
export function getHarvestScript({ explore = false } = {}) {
  return `(() => {
  const elements = Array.from(document.querySelectorAll("a, button, input, select, textarea, [role]"));
  const visibleControls = [];
  const controlElements = new Map();
  // Counts only: enough to distinguish loading, CSS filtering, and wrong contexts
  // without logging respondent values, DOM contents, or callback query strings.
  const diagnostics = {
    readyState: document.readyState,
    busyCount: document.querySelectorAll('[aria-busy="true"]').length,
    candidateCount: elements.length,
    nativeFieldCount: elements.filter(el => el.matches('input:not([type="hidden"]), select, textarea')).length,
    iframeCount: document.querySelectorAll('iframe').length,
    hiddenTypeCount: 0, invisibleCount: 0, invalidGeometryCount: 0, labelFallbackCount: 0,
  };

  function getLabel(el) {
    if (el.getAttribute("aria-label")) return el.getAttribute("aria-label").trim();
    if (el.getAttribute("aria-labelledby")) {
      const labelledBy = document.getElementById(el.getAttribute("aria-labelledby"));
      if (labelledBy) return (labelledBy.innerText || labelledBy.textContent || "").trim();
    }
    if (el.labels && el.labels.length > 0) {
      const texts = Array.from(el.labels).map(l => (l.innerText || l.textContent || "").trim()).filter(Boolean);
      if (texts.length > 0) return texts.join(" ");
    }
    const parentLabel = el.closest("label");
    if (parentLabel) {
      const txt = (parentLabel.innerText || parentLabel.textContent || "").trim();
      if (txt) return txt;
    }
    if (el.id) {
      try {
        const siblingLabel = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (siblingLabel) {
          const txt = (siblingLabel.innerText || siblingLabel.textContent || "").trim();
          if (txt) return txt;
        }
      } catch {}
    }
    const container = el.closest(".clickableCell, .fir-choice, label, [class*='card-outer'], [class*='option'], [class*='choice'], [class*='item']") || (el.type === "radio" || el.type === "checkbox" ? el.parentElement : null);
    if (container) {
      const txt = (container.innerText || container.textContent || "").trim();
      if (txt) return txt.slice(0, 100);
    }
    if (el.placeholder) return el.placeholder.trim();
    if (el.value && (el.type === "submit" || el.type === "button")) return el.value.trim();
    if (el.innerText && el.innerText.trim()) return el.innerText.trim().slice(0, 100);
    if (el.title) return el.title.trim();
    return "";
  }

  function getRole(el) {
    const roleAttr = el.getAttribute("role");
    if (roleAttr) return roleAttr.toLowerCase();
    const tag = el.tagName.toLowerCase();
    if (tag === "button") return "button";
    if (tag === "a") return "link";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const type = (el.type || "text").toLowerCase();
      if (type === "hidden") return "hidden";
      if (type === "radio") return "radio";
      if (type === "checkbox") return "checkbox";
      if (type === "submit" || type === "button" || type === "reset") return "button";
      return "textbox";
    }
    return tag;
  }

  const isBoxVis = el => {
    if (!el) return false;
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const dialogSet = new Set(
    Array.from(document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')).filter(isBoxVis)
  );
  if (dialogSet.size === 0 && typeof document.elementFromPoint === "function" && innerWidth > 0 && innerHeight > 0) {
    for (const py of [Math.floor(innerHeight / 2), Math.floor(innerHeight * 0.35)]) {
      let cur = document.elementFromPoint(Math.floor(innerWidth / 2), py);
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (!cur.matches("header, nav, main, [role='navigation']") && !cur.querySelector("header, nav, [role='navigation']")) {
          const s = window.getComputedStyle(cur);
          const r = cur.getBoundingClientRect();
          const btns = cur.querySelectorAll("button, a, input[type='submit'], input[type='button'], [role='button']").length;
          const isOverlayPos = s.position === "fixed" || (s.position === "absolute" && parseInt(s.zIndex, 10) >= 10);
          if (isOverlayPos && isBoxVis(cur) && r.width >= 180 && r.height >= 80 && btns >= 1 && btns <= 10) {
            dialogSet.add(cur);
            break;
          }
        }
        cur = cur.parentElement;
      }
      if (dialogSet.size > 0) break;
    }
  }
  const dialogEls = Array.from(dialogSet);

  for (const el of elements) {
    const tag = el.tagName.toLowerCase();
    const type = (el.type || "").toLowerCase();
    if (type === "hidden") { diagnostics.hiddenTypeCount++; continue; }

    const style = window.getComputedStyle(el);
    const cssVisible = style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
    let isVisible = cssVisible;
    if (typeof el.checkVisibility === "function") {
      isVisible = el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || cssVisible;
    }

    let rect = el.getBoundingClientRect();
    // Fallback for custom checkboxes / radio buttons styled off-screen (e.g. left: -9999px) or zero/micro-sized (e.g. 1x1px)
    if (!isVisible || rect.width <= 10 || rect.height <= 10 || rect.left < 0 || rect.top < 0) {
      const lbl = el.id ? (document.querySelector('label[for="' + CSS.escape(el.id) + '"]') || document.querySelector('label[for="' + el.id + '"]')) : null;
      const candidates = [
        lbl,
        el.closest("label, .clickableCell, .fir-choice, [class*='option'], [class*='choice'], [class*='item'], [class*='card-outer']"),
        el.parentElement && (el.role === "radio" || type === "radio" || type === "checkbox") ? el.parentElement : null,
        el.closest("td, th"),
      ];
      for (const parent of candidates) {
        if (!parent) continue;
        const pRect = parent.getBoundingClientRect();
        if (pRect.width > 0 && pRect.height > 0 && pRect.left >= 0 && pRect.top >= 0) {
          rect = pRect;
          isVisible = true;
          diagnostics.labelFallbackCount++;
          break;
        }
      }
    }
    if (!isVisible) { diagnostics.invisibleCount++; continue; }
    if (rect.width <= 0 || rect.height <= 0 || rect.left < 0) { diagnostics.invalidGeometryCount++; continue; }

    const role = getRole(el);
    if (role === "hidden") continue;

    const surveyCard = tag === "a" && el.pathname === "/survey-click/v2" && el.origin === location.origin
      ? el.closest('[class*="surveyCardWrapper"]') : null;
    // Keep card details separate from the accessible action name. Surrounding
    // text such as "Continue reading" must never create a forward control.
    let cardText = "";
    if (!surveyCard && (tag === "a" || tag === "button") && !(el.innerText || "").trim()) {
      for (let p = el.parentElement, d = 0; p && p !== document.body && d < 2; p = p.parentElement, d++) {
        const pr = p.getBoundingClientRect();
        if (pr.width <= 0 || pr.width > 700 || pr.height <= 0 || pr.height > 320) continue;
        if (rect.width < pr.width * 0.7 || rect.height < pr.height * 0.7) continue;
        if (p.querySelectorAll('a,button,[role="button"],[role="link"]').length !== 1) break;
        const txt = (p.innerText || "").replace(/\\s+/g, " ").trim();
        if (txt.length <= 160 && /\\b\\d+\\s*min\\b/i.test(txt) && /\\b\\d+\\s*(?:sb|pts)\\b/i.test(txt)) {
          cardText = txt;
          break;
        }
      }
    }
    const label = surveyCard ? surveyCard.innerText.trim().slice(0, 120) : getLabel(el);
    const checked = !!el.checked || el.getAttribute("aria-checked") === "true" || (typeof el.className === "string" && (el.className.includes("answerClick") || el.className.includes("cf-selected") || el.className.includes("answer--click")));
    const value = el.value || "";
    const disabled = el.disabled || el.getAttribute("aria-disabled") === "true";
    const clsStr = typeof el.className === "string" ? el.className.trim() : (typeof el.className?.baseVal === "string" ? el.className.baseVal.trim() : "");
    const isBack = /\\b(back|prev|previous)\\b/i.test(label) || /\\b(back|prev)\\b/i.test(clsStr) || label === "<" || /(?:^|[-_])(back|prev|previous)(?:[-_]|$)/i.test(el.id || "");
    const headerEl = el.closest("header, nav, #header, #sbHeader, [role='navigation'], .sb-header, .site-header, .main-nav");
    const isInHeaderOrNav = !!headerEl && !['BODY', 'HTML', 'MAIN'].includes(headerEl.tagName) && !headerEl.className?.includes?.('without-');
    const isButtonLike = role === "button" || tag === "button" || (tag === "input" && (type === "submit" || type === "button")) || role === "link" || tag === "a";
    const isNotOptionOrInput = role !== "radio" && type !== "radio" && role !== "checkbox" && type !== "checkbox" && role !== "textbox" && tag !== "textarea";
    const authAncestors = [];
    let authAncestor = el.parentElement;
    while (authAncestor) {
      authAncestors.push(authAncestor);
      authAncestor = authAncestor.parentElement;
    }
    // This code runs inside a template literal: preserve regexp word boundaries
    // rather than emitting backspace characters into the page-side script.
    const isAuthSocialLogin = /\\bcontinue with (google|facebook|apple|twitter|microsoft|email)\\b/i.test(label) ||
      /^(log[ -]?in|sign[ -]?(in|up)|join swagbucks|create (an? )?account)\\b/i.test(label) ||
      authAncestors.some(ancestor => /\\b(login|signin|auth|oauth|singleSignOnBox|appleid-signin)\\b/i.test(
        (ancestor.id || "") + " " + (typeof ancestor.className === "string" ? ancestor.className : "")
      ));
    const isSubmitOrNext = isButtonLike && isNotOptionOrInput && !isBack && !isInHeaderOrNav && !isAuthSocialLogin && (
      (label.length <= 40 && /\\b(next|continue|submit|proceed|forward|done|finish|agree|accept|start|begin)\\b/i.test(label)) ||
      /^[➔→>»▶\\s]+$/.test(label) ||
      /\\b(next|continue|arrow|submit|forward|agree|accept|start|begin)\\b/i.test(clsStr) ||
      /\\b(next|continue|submit|forward|agree|accept|start|begin)\\b/i.test(el.id || "") ||
      (type === "submit" && (el.form || el.getAttribute("type") === "submit") && !/^(chat|shop|search|earn|menu|cancel|close|help|support|faq|more)$/i.test(label.trim()))
    );

    const safeId = el.id ? (window.CSS && CSS.escape ? "#" + CSS.escape(el.id) : '[id="' + el.id.replace(/"/g, '\\"') + '"]') : "";
    const safeName = el.name ? tag + '[name="' + el.name.replace(/"/g, '\\"') + '"]' : "";
    const safeCls = clsStr ? "." + clsStr.trim().split(/\\s+/).filter(c => c && !c.includes(":") && !c.includes("[") && !c.includes("]")).join(".") : "";
    const elSelector = safeId || safeName || safeCls;

    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);

    // Covered dashboard buttons must not outrank a modal's disabled Next.
    let obscured = false;
    if (x >= 0 && y >= 0 && x < innerWidth && y < innerHeight && document.elementFromPoint) {
      const hit = document.elementFromPoint(x, y);
      if (hit && !el.contains(hit) && !hit.contains(el) &&
          !(el.labels && Array.from(el.labels).some(l => l === hit || l.contains(hit)))) {
        obscured = true;
      }
      if (isSubmitOrNext && hit && !el.contains(hit) && !disabled) continue;
    }
    const inDialog = dialogEls.some(d => d.contains(el));
    const inNav = isInHeaderOrNav || !!el.closest("footer");
    const control = {
      role,
      label,
      tag,
      type,
      id: el.id || "",
      name: el.name || "",
      x,
      y,
      left: Math.round(rect.left),
      top: Math.round(rect.top),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      isCenter: true,
      checked,
      value,
      className: clsStr,
      selector: elSelector,
      isSubmitOrNext,
      ...(inDialog ? { inDialog: true } : {}),
      ...(inNav ? { inNav: true } : {}),
      ...(obscured ? { obscured: true } : {}),
      ...(surveyCard ? { surveyCardLink:true } : {}),
      ...(cardText ? { cardText } : {}),
      disabled: !!disabled,
    };
    visibleControls.push(control);
    controlElements.set(control, el);
  }

  function extractQuestion() {
    const headings = Array.from(document.querySelectorAll("h1, h2, h3, [role='heading'], legend, .question-text, [class*='question'], [class*='prompt'], [class*='title']"));
    for (const h of headings) {
      const text = (h.innerText || h.textContent || "").trim();
      if (text && text.length > 5 && !/^(answer|play|shop|surveys|swagbucks|welcome)/i.test(text)) {
        return text;
      }
    }
    return "";
  }

  // Add typed metadata without removing legacy coordinates, values or checked state.
  const questionGroups = (${collectQuestionGroups.toString()})(controlElements, visibleControls, getLabel, extractQuestion);
  const consentCheckboxes = visibleControls.filter(c => c.widgetType === "checkbox" && !c.disabled && /consent|terms|privacy|agree|certify|confirm/i.test(c.label || ""));

  const activeDialogs = dialogEls.map(d => {
    const r = d.getBoundingClientRect();
    return {
      role: d.getAttribute("role") || d.tagName.toLowerCase(),
      text: (d.innerText || d.textContent || "").trim().slice(0, 2000),
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
  });

  ${explore ? `visibleControls.push(...(${discoverInteractions.toString()})(dialogEls));` : ""}
  const scroll = {
    x: Math.round(window.scrollX || 0),
    y: Math.round(window.scrollY || 0),
    containers: Array.from(document.querySelectorAll("*"))
      .filter(e => e.scrollHeight > e.clientHeight + 5 && (e.scrollTop > 0 || ["auto", "scroll"].includes(getComputedStyle(e).overflowY)))
      .slice(0, 12)
      .map(e => Math.round(e.scrollTop || 0)),
  };
  const snapshot = {
    url: location.href,
    title: document.title,
    bodyText: (document.body?.innerText || "").slice(0, 12000),
    challenge: !!document.querySelector?.('iframe[src*="captcha"]'),
    login: !!document.querySelector?.('input[type="password"]'),
    isConsentPage: /[/]consent[/]/i.test(location.href),
    question: extractQuestion(),
    controls: visibleControls,
    activeDialogs,
    questionGroups,
    consentCheckboxes,
    scroll,
    diagnostics: { ...diagnostics, visibleCount: visibleControls.length, questionGroupCount: questionGroups.length }
  };
  // Options, matrix rows and consent lists reuse controls in memory. Firefox BiDi
  // emits internalId-only references for those aliases; our value decoder would
  // see empty objects and lose optionId. Return a plain value tree instead, while
  // keeping the legacy evaluate result shape and all targeting metadata intact.
  return JSON.parse(JSON.stringify(snapshot));
})()`;
}

/**
 * Evaluate the native harvester in root-first context order. Keep DOM identities
 * unchanged: sourceContextId disambiguates identical IDs in different frames.
 * Returns a raw snapshot compatible with harvestControls' readiness/formatting.
 * @param {{evaluate: Function, contexts: Array}} options
 */
export async function harvestMultiContext({ evaluate, contexts, explore = false }) {
  const merged = { controls: [], activeDialogs: [], questionGroups: [], consentCheckboxes: [],
    question: '', url: '', title: '', bodyText: '', isConsentPage: false, scroll: [],
    diagnostics: { readyState: 'complete', candidateCount: 0, nativeFieldCount: 0,
      iframeCount: 0, contextCount: contexts.length, failedContexts: [] } };
  const script = getHarvestScript({ explore });
  const tag = (unit, contextId) => {
    const tagged = { ...unit, sourceContextId: contextId };
    if (Array.isArray(unit.options)) tagged.options = unit.options.map(option => tag(option, contextId));
    if (Array.isArray(unit.rows)) tagged.rows = unit.rows.map(row => tag(row, contextId));
    if (unit.control) tagged.control = tag(unit.control, contextId);
    return tagged;
  };
  const texts = [];
  for (const { contextId } of contexts) {
    try {
      const raw = await evaluate(script, contextId);
      const controls = Array.isArray(raw) ? raw : (raw?.controls || []);
      merged.controls.push(...controls.map(control => tag(control, contextId)));
      merged.activeDialogs.push(...(raw?.activeDialogs || []).map(dialog => tag(dialog, contextId)));
      merged.questionGroups.push(...(raw?.questionGroups || []).map(group => tag(group, contextId)));
      merged.consentCheckboxes.push(...(raw?.consentCheckboxes || []).map(control => tag(control, contextId)));
      if (raw?.scroll) merged.scroll.push({ contextId, ...raw.scroll });
      const stateHere = classifyPageState(raw,raw || {});
      if (stateHere.category === "challenge") return raw;
      if (stateHere.stop) merged.terminal = raw;
      merged.url ||= raw?.url || '';
      merged.title ||= raw?.title || '';
      if (raw?.bodyText) texts.push(raw.bodyText);
      merged.question ||= raw?.question || '';
      merged.isConsentPage ||= raw?.isConsentPage === true;
      for (const [key, value] of Object.entries(raw?.diagnostics || {})) {
        if (key === 'contextCount' || key === 'failedContexts') continue;
        if (typeof value === 'number' && Number.isFinite(value)) {
          merged.diagnostics[key] = (merged.diagnostics[key] || 0) + value;
        }
      }
      const state = raw?.diagnostics?.readyState;
      if (state === 'loading' || (state === 'interactive' && merged.diagnostics.readyState !== 'loading')) {
        merged.diagnostics.readyState = state;
      }
    } catch (error) {
      const message = String(error?.message || error);
      const reason = /closed|detached|no such frame|context/i.test(message) ? 'context_closed' : `script_error: ${message}`;
      merged.diagnostics.failedContexts.push({ contextId, reason });
    }
  }
  merged.bodyText = texts.join('\n').slice(0, 12000);
  return merged.terminal || merged;
}

/**
 * Formats an array of harvested controls into a compact, human/LLM-readable table.
 */
export function formatControlsTable(controls) {
  if (!controls || controls.length === 0) return "No actionable controls found.";
  return controls
    .map(
      (c, i) =>
        `[${i + 1}] role=${c.role} label="${c.label}" pos=(${c.x},${c.y}) size=${c.w}x${c.h}${
          c.checked ? " checked" : ""
        }${c.isSubmitOrNext ? " [NEXT/SUBMIT]" : ""}`
    )
    .join("\n");
}

/**
 * Harvests visible, actionable controls in the selected browsing context.
 *
 * @param {Object|Function} client - BidiClient or legacy injected send function
 * @param {Object} options - BiDi context plus optional maxAttempts (default 5,
 *   clamped to 1..10), sleepFn and logFn hooks. Empty snapshots use capped
 *   exponential backoff; evaluation errors propagate without retry.
 * @returns {Promise<{
 *   harvestAttempts: number,
 *   harvestReady: boolean,
 *   diagnostics: Object|null,
 *   question: string,
 *   controls: Array,
 *   nextButton: Object|null,
 *   radios: Array,
 *   checkboxes: Array,
 *   inputs: Array,
 *   totalCount: number,
 *   table: string
 * }>}
 */
export async function harvestControls(client, options = {}) {
  let raw;
  let harvestAttempts = 0;
  let harvestReady = false;
  // DOMContentLoaded/readyState cannot guarantee an asynchronously hydrated form.
  // Keep the populated fast path to one evaluation; only retry missing fields.
  const maxAttempts = Math.max(1, Math.min(10, Math.trunc(options.maxAttempts ?? 5) || 1));
  const sleepFn = options.sleepFn || sleep;
  const logFn = options.logFn || console.log;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    harvestAttempts = attempt;
    try {
      raw = await browserActions(client, options.context).evaluate(getHarvestScript());
    } catch (error) {
      // Do not disguise script/protocol errors as an empty/loading DOM.
      if (typeof client !== "function") throw error;
      throw new Error(`harvestControls evaluation failed: ${error.message || error}`);
    }
    const controls = Array.isArray(raw) ? raw : (raw?.controls || []);
    const groups = Array.isArray(raw?.questionGroups) ? raw.questionGroups : [];
    const url = typeof raw?.url === 'string' ? raw.url : '';
    // A prescreener shell may already have header links and Continue, but no form.
    const isPrescreener = /\/surveys\/prescreener-v2(?:[/?#]|$)/i.test(url);
    // Redirect brokers can return to a reward dashboard while this same context
    // is being retried. Dashboard links are not a recovered questionnaire.
    const isDashboard = isDashboardPage({ url });
    const isNotice = !isDashboard && !groups.length && /note|notice|reward|important|delay|terms|agree/i.test(typeof raw?.question === 'string' ? raw.question : '');
    if (classifyPageState(raw, raw || {}).stop) break;
    harvestReady = !isDashboard && controls.length > 0 && (!isPrescreener || groups.length > 0 || isNotice);
    if (!harvestReady || attempt > 1) {
      const state = isDashboard ? 'dashboard_return'
        : harvestReady ? 'recovered' : attempt < maxAttempts ? 'retry' : 'exhausted';
      logFn(`[harvest] ${state} ${JSON.stringify({
        attempt, maxAttempts, context: options.context ?? null,
        url: url.replace(/[?#].*$/, ''), controls: controls.length,
        questionGroups: groups.length, diagnostics: raw?.diagnostics ?? null,
      })}`);
    }
    if (isDashboard || harvestReady || attempt === maxAttempts) break;
    await sleepFn(Math.min(250 * 2 ** (attempt - 1), 2000));
  }
  const controls = Array.isArray(raw) ? raw : (raw?.controls || []);
  const question = typeof raw?.question === "string" ? raw.question : "";
  const url = typeof raw?.url === "string" ? raw.url : "";
  const isRealButton = (c) => c && (
    c.role === "button" || c.tag === "button" ||
    (c.tag === "input" && (c.type === "submit" || c.type === "button")) ||
    (c.tag === "a" && (/(?:btn|button)/i.test(c.selector || "") || c.role === "button"))
  );
  const visibleButtons = controls.filter(c => !c.obscured);
  const pool = visibleButtons.length ? visibleButtons : controls;
  const dialogPool = pool.filter(c => c.inDialog);
  const pickNext = list => list.find((c) => c.isSubmitOrNext && !c.disabled && isRealButton(c)) ||
                         list.find((c) => c.isSubmitOrNext && isRealButton(c)) ||
                         list.find((c) => c.isSubmitOrNext && !c.disabled) || null;
  const nextButton = raw?.activeDialogs?.length ? pickNext(dialogPool) : pickNext(pool);
  const radios = controls.filter((c) => c.role === "radio");
  const checkboxes = controls.filter((c) => c.role === "checkbox");
  const inputs = controls.filter((c) => c.role === "textbox");
  const activeDialogs = Array.isArray(raw?.activeDialogs) ? raw.activeDialogs : [];
  const questionGroups = Array.isArray(raw?.questionGroups) ? raw.questionGroups : [];
  const consentCheckboxes = Array.isArray(raw?.consentCheckboxes) ? raw.consentCheckboxes : [];
  const table = formatControlsTable(controls);

  return {
    question,
    title:raw?.title, bodyText:raw?.bodyText, challenge:raw?.challenge, login:raw?.login,
    url,
    isConsentPage: raw?.isConsentPage === true,
    pageState: isDashboardPage({ url }) ? 'dashboard' : harvestReady ? 'ready' : 'unready',
    controls,
    activeDialogs,
    nextButton,
    radios,
    checkboxes,
    inputs,
    questionGroups,
    consentCheckboxes,
    scroll: raw?.scroll ?? null,
    totalCount: controls.length,
    diagnostics: raw?.diagnostics ?? null,
    harvestAttempts,
    harvestReady,
    table,
  };
}
