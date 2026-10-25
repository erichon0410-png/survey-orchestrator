// Behavioral page-state classification based on DOM structure, NOT hostname.
// Replaces URL-based isDashboardPage() with content-aware heuristics.

const DISQUALIFICATION_PATTERNS = [
  /not eligible/i, /survey full/i, /thank you for participating/i,
  /no longer need/i, /completed this survey/i, /disqualified/i,
  /you have already/i, /maximum responses/i,
];

/**
 * Classify page state from harvest results + minimal page metadata.
 * Pure function — no BiDi, no network. Works on any host.
 *
 * @param {object} harvest - { controls: Array, diagnostics: object }
 * @param {object} meta - { url, title, bodyText? }
 * @returns {{category: string, confidence: number, reason: string}}
 */
export function classifyPageState(harvest, meta = {}) {
  const { controls = [], diagnostics: rawDiagnostics = {} } = harvest || {};
  const diagnostics = rawDiagnostics || {};
  const nativeFields = diagnostics.nativeFieldCount || 0;
  const readyState = diagnostics.readyState || "complete";

  const answerableRoles = new Set(["radio", "checkbox", "combobox", "textbox"]);
  const hasAnswerable = controls.some(c => answerableRoles.has(c.role));
  if (hasAnswerable || nativeFields > 0) {
    return { category: "active_questionnaire", confidence: 0.95, reason: `nativeFields=${nativeFields}, answerableControls=${controls.filter(c => answerableRoles.has(c.role)).length}` };
  }

  if (readyState !== "complete" || (controls.length === 0 && nativeFields === 0 && readyState === "interactive")) {
    return { category: "loading_interstitial", confidence: 0.7, reason: `readyState=${readyState}` };
  }

  const bodyText = meta.bodyText || "";
  if (controls.length === 0 && nativeFields === 0) {
    for (const pattern of DISQUALIFICATION_PATTERNS) {
      if (pattern.test(bodyText)) {
        return { category: "screenout_disqualification", confidence: 0.9, reason: `matched: ${pattern.source}` };
      }
    }
  }

  const hasLaunchLinks = controls.some(c => /survey|start|take/i.test(c.label || ""));
  if (controls.length > 0 && nativeFields === 0 && hasLaunchLinks) {
    return { category: "dashboard_return", confidence: 0.85, reason: "launch links present, no form" };
  }

  if (controls.length === 0 && nativeFields === 0 && bodyText.length < 50) {
    return { category: "error_page", confidence: 0.6, reason: "near-empty body" };
  }

  return { category: "unknown", confidence: 0.3, reason: "no matching pattern" };
}
