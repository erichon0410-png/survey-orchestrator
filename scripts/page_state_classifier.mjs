// Behavioral page-state classification based on DOM structure, NOT hostname.
// Replaces URL-based isDashboardPage() with content-aware heuristics.

const DISQUALIFICATION_PATTERNS = [
  /not eligible/i,
  /survey (?:is )?(?:currently )?(?:unavailable|full|closed|ended)/i,
  /no longer (?:need|accepting|available)/i,
  /fatal error (?:when )?executing/i,
  /there seems to be a problem/i,
  /survey (?:has )?expired/i,
  /disqualified/i,
  /we(?:'?re| are) sorry/i,
  /unfortunately/i,
  /do not qualify/i,
  /did not qualify/i,
  /quota (?:is |has been )?(?:full|reached|filled)/i,
  /maximum responses/i,
  /screen(?:ed)?[- ]?out/i,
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
      return host.endsWith("swagbucks.com") || host === "swagbucks.com" ||
             host.endsWith("surveyjunkie.com") || host === "surveyjunkie.com";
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

  // If there is an active forward navigation button on an external survey host,
  // the page is NEVER a disqualification screenout!
  const hasScreenout = DISQUALIFICATION_PATTERNS.some(pattern => pattern.test(bodyText));
  if (hasScreenout && answerable.length === 0 && !nextBtn) {
    const pattern = DISQUALIFICATION_PATTERNS.find(pattern => pattern.test(bodyText));
    return { category: "screenout_disqualification", confidence: 0.9, reason: `matched: ${pattern.source}` };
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

  if (readyState !== "complete" || (controls.length === 0 && nativeFields === 0 && readyState === "interactive")) {
    return { category: "loading_interstitial", confidence: 0.7, reason: `readyState=${readyState}` };
  }

  if (controls.length === 0 && nativeFields === 0 && !nextBtn) {
    for (const pattern of DISQUALIFICATION_PATTERNS) {
      if (pattern.test(bodyText)) {
        return { category: "screenout_disqualification", confidence: 0.9, reason: `matched: ${pattern.source}` };
      }
    }
  }

  const isPrescreenerNotice = /\/prescreener/i.test(meta.url || '') && /(?:note|notice|reward|delay|follow-up|agree|terms)/i.test(bodyText);
  if (nextBtn && answerable.length === 0 && (!isPortalHost(meta.url) || isPrescreenerNotice)) {
    return { category: "interstitial", confidence: 0.9, reason: "forward navigation button present with no answerable controls" };
  }

  const hasLaunchLinks = controls.some(c => /^(?:start|take|try)(?:\s+this)?\s+survey/i.test(c.label || "") || /\b\d+\s*min\b.*\b\d+\s*sb\b/i.test(c.label || ""));
  if (controls.length > 0 && nativeFields === 0 && hasLaunchLinks) {
    return { category: "dashboard_return", confidence: 0.85, reason: "launch links present, no form" };
  }

  if (controls.length === 0 && nativeFields === 0 && bodyText.length < 50) {
    return { category: "error_page", confidence: 0.6, reason: "near-empty body" };
  }

  return { category: "unknown", confidence: 0.3, reason: "no matching pattern" };
}
