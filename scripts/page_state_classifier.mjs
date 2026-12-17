import { siteForHost } from "./sites.mjs";
import { isDashboardPage } from "./survey_page_state.mjs";
// Behavioral page-state classification based on DOM structure, NOT hostname.
// Replaces URL-based isDashboardPage() with content-aware heuristics.

const DISQUALIFICATION_PATTERNS = [
  /not eligible/i,
  /survey (?:is )?(?:currently )?(?:unavailable|full|closed|ended)/i,
  /survey (?:has )?expired/i,
  /disqualified/i,
  /do not qualify/i,
  /did not qualify/i,
  /quota (?:is |has been )?(?:full|reached|filled)/i,
  /maximum responses/i,
  /screen(?:ed)?[- ]?out/i,
  /didn'?t meet (?:the )?(?:survey'?s )?quality requirements/i,
  /sorry that survey didn'?t work out/i,
];

/**
 * Classify page state from harvest results + minimal page metadata.
 * Pure function — no BiDi, no network. Works on any host.
 *
 * @param {object} harvest - { controls: Array, questionGroups: Array, nextButton?: object, diagnostics: object }
 * @param {object} meta - { url, title, bodyText? }
 * @returns {{category: string, confidence: number, reason: string}}
 */
export function classifyPageState(harvest, meta = {}) {
  const { controls = [], questionGroups = [], diagnostics: rawDiagnostics = {} } = harvest || {};
  const diagnostics = rawDiagnostics || {};
  const nativeFields = diagnostics.nativeFieldCount || 0;
  const readyState = diagnostics.readyState || "complete";

  const isPortalHost = (url) => {
    if (!url) return false;
    try {
      const host = new URL(url).hostname.toLowerCase();
      return !!siteForHost(host);
    } catch {
      return false;
    }
  };

  const answerableRoles = new Set(["radio", "checkbox", "combobox", "textbox", "option"]);
  const answerable = controls.filter(c => answerableRoles.has(c.role) && !c.disabled && c.visible !== false && c.hidden !== true);
  const bodyText = meta.bodyText || "";

  // Forward navigation elements (Next, Continue, Start, Submit)
  const nextBtn = harvest?.nextButton || controls.find(c =>
    c.isSubmitOrNext ||
    (c.role === "button" && /^(?:next|continue|submit|start|begin|proceed|take survey)$/i.test((c.label || c.text || "").trim()))
  );

  const hasLaunchLinks = controls.some(c =>
    !c.obscured &&
    (/^(?:start|take|try)(?:\s+this)?\s+survey/i.test(c.label || "") || /\b\d+\s*min\b.*\b\d+\s*(?:sb|pts)\b/i.test(c.label || ""))
  );
  const isPortalDashboard = isPortalHost(meta.url) && isDashboardPage({ url: meta.url }) && hasLaunchLinks;

  const stop = category => ({category, confidence: 0.95, reason: category, stop: true});
  const text = [meta.title, bodyText].join(" ");
  const dialogText = Array.isArray(harvest?.activeDialogs)
    ? harvest.activeDialogs.map(d => d?.text || "").join("\n")
    : "";
  if (/captcha|verify (?:that )?you(?: are|'re) (?:a )?human|security challenge|not a robot/i.test(text) || harvest?.challenge) return stop("challenge");
  if (/sign in to continue|log in to continue|session (?:has )?expired|authentication required/i.test(text) || harvest?.login) return stop("authentication_required");
  const receipt = /\bsurvey (?:is )?complete[.!\s]*$|thank you for completing (?:the |this |our )?survey|your responses have been recorded/i;
  const completed = receipt.test(bodyText);
  const bodyScreenout = DISQUALIFICATION_PATTERNS.some(pattern => pattern.test(bodyText));
  const dialogScreenout = DISQUALIFICATION_PATTERNS.some(pattern => pattern.test(dialogText));
  // A provider error explains generic unavailability. A secondary resource
  // error alone does not invalidate a receipt.
  const failureText = [bodyText, dialogText, meta.title].join("\n");
  if (!completed && /(?:^|\n)\s*connection timed out\b|\berror reference number:\s*5\d{2}\b|\bHTTP(?: error)?\s+5\d{2}\b|fatal error when executing user-defined code/i.test(failureText)) {
    return stop("technical_error");
  }
  if (dialogScreenout || (!isPortalDashboard && bodyScreenout)) return stop("screenout_disqualification");
  // Dashboard marketing copy alone cannot establish a screenout, but a
  // conflicting receipt is unsafe even if the agent clicked Submit.
  if (completed && bodyScreenout) return stop("unconfirmed_submission");
  if (completed && Array.isArray(harvest?.activeDialogs)) {
    let outside = bodyText.replace(/\s+/g, " ");
    for (const { text } of harvest.activeDialogs) {
      if (!receipt.test(text) || !/\b(?:bonus|special offer|promotion|sweepstakes|take (?:another|a new) survey)\b/i.test(text)) continue;
      const copy = text.replace(/\s+/g, " ").trim();
      if (!outside.includes(copy)) return stop("unconfirmed_submission");
      outside = outside.replace(copy, "");
    }
    if (!receipt.test(outside)) return stop("unconfirmed_submission");
  }
  if (harvest?.errors?.length || /missing answers?|this field is required|please (?:answer|select (?:an |at least one )?(?:option|answer))|invalid response/i.test(bodyText)) return stop("validation_error");
  if (completed) return stop("survey_complete");
  if (isPortalHost(meta.url) && /no (?:more |available )?surveys|check back later/i.test(bodyText) && !answerable.length) return stop("dashboard_empty");
  // Cards can remain visible outside a qualification dialog on the portal.
  if (harvest?.activeDialogs?.length && questionGroups.some(g => g?.isVisible !== false &&
      (g?.control?.inDialog || g?.options?.some(o => o.inDialog)))) {
    return { category: "active_questionnaire", confidence: 0.95, reason: "dialog questions" };
  }
  // A qualifier can replace its question with a handoff in the same overlay.
  // A fresh dashboard offering another survey must still end the attempt.
  if (meta.afterDialogQuestion && harvest?.activeDialogs?.length) {
    if (controls.some(c => c.inDialog && !c.disabled && !c.obscured && c.role === "button")) {
      return { category: "interstitial", confidence: 0.9, reason: "dialog following qualification" };
    }
  }
  if (isPortalDashboard) {
    return { category: "dashboard_return", confidence: 0.85, reason: "launch links present on portal dashboard" };
  }

  const questionPattern = /(?:^|\b)(?:q\s*\d+|question|choose|select|which|how|what|rate|agree|satisfied|gender|age|tell|why|describe|explain|enter|provide)\b/i;
  const questionLabels = answerable.filter(c => questionPattern.test([c.label, c.name, c.ariaLabel, c.groupLabel].filter(Boolean).join(" ")));
  const grouped = new Map();
  for (const c of answerable) {
    const key = c.group || c.name || c.questionGroupId || c.formId || c.sourceContextId || "default";
    grouped.set(key, (grouped.get(key) || 0) + 1);
  }
  const harvestedQuestionGroup = questionGroups.some(group => group?.isVisible !== false &&
    (group.semanticType || (Array.isArray(group.options) && group.options.some(option => !option.disabled && (option.tag === 'textarea' || option.role === 'textbox' || option.type === 'text' || group.options.length >= 2)))));
  const hasQuestionStructure = harvestedQuestionGroup || answerable.length >= 2 && [...grouped.values()].some(count => count >= 2) || questionLabels.length > 0 || (answerable.length > 0 && questionPattern.test(harvest?.question || ""));
  if (hasQuestionStructure) {
    return { category: "active_questionnaire", confidence: 0.95, reason: `nativeFields=${nativeFields}, answerableControls=${answerable.length}` };
  }

  if (readyState !== "complete" || (controls.length === 0 && nativeFields === 0 &&
      /\b(?:please wait|one moment|redirecting|loading survey)\b/i.test(bodyText))) {
    return { category: "loading_interstitial", confidence: 0.7, reason: `readyState=${readyState}` };
  }

  const isPrescreenerNotice = /\/prescreener/i.test(meta.url || '') && /(?:note|notice|reward|delay|follow-up|agree|terms)/i.test(bodyText);
  // The absence of typed inputs says nothing about the purpose of custom controls.
  const unresolved = controls.some(c => c.adaptive && !c.disabled && c.visible !== false && !c.hidden);
  if (nextBtn && !unresolved && answerable.length === 0 && (!isPortalHost(meta.url) || isPrescreenerNotice)) {
    return { category: "interstitial", confidence: 0.9, reason: "forward navigation button present with no answerable controls" };
  }

  if (controls.length > 0 && nativeFields === 0 && hasLaunchLinks) {
    return { category: "dashboard_return", confidence: 0.85, reason: "launch links present, no form" };
  }

  if (controls.length === 0 && nativeFields === 0 && !bodyText.trim()) {
    return { category: "error_page", confidence: 0.6, reason: "near-empty body" };
  }

  return { category: "unknown", confidence: 0.3, reason: "no matching pattern" };
}
