// scripts/portal_manager.mjs — Dedicated Reward Portal Controller
import { sites } from "./sites.mjs";
import { isDashboardPage } from "./survey_page_state.mjs";
import { findDashboardAction } from "./dashboard_launcher.mjs";
import { isPortalDomain } from "./system1_runner.mjs";

export class PortalManager {
  constructor(options = {}) {
    this.portalHost = options.portalHost || sites[options.port ?? 3014].domain;
  }

  /**
   * Classify the state of a reward portal page.
   * @param {{ url?: string, bodyText?: string, hasModal?: boolean }} meta
   * @returns {"LOGGED_OUT" | "DASHBOARD" | "SURVEY_MODAL" | "UNKNOWN"}
   */
  classifyPortalState(meta = {}) {
    const { url = "", bodyText = "", hasModal = false } = meta;
    if (hasModal) return "SURVEY_MODAL";

    const text = String(bodyText || "").toLowerCase();
    if (text.includes("continue with google") || text.includes("sign in with google")) {
      return "LOGGED_OUT";
    }

    try {
      const u = new URL(url);
      if (u.hostname!==this.portalHost && !u.hostname.endsWith("."+this.portalHost)) return "UNKNOWN";
      if (isDashboardPage({url}) || text.includes("daily bonus") || text.includes("answer surveys and earn")) {
        return "DASHBOARD";
      }
    } catch {}

    if (text.includes("your surveys") || text.includes("available surveys")) {
      return "DASHBOARD";
    }

    return "UNKNOWN";
  }

  /**
   * Parses available survey cards or buttons from harvested dashboard controls.
   * @param {Array<object>} controls
   * @returns {Array<{ id: string, payoutSb: number, estimatedMinutes: number, rate: number, target: object }>}
   */
  extractAvailableSurveys(controls = []) {
    if (!Array.isArray(controls)) return [];

    const candidates = [];
    for (let i = 0; i < controls.length; i++) {
      const c = controls[i];
      const text = String(c.text || c.label || c.ariaLabel || "").trim();
      const cls = String(c.className || "").toLowerCase();

      // Check if control represents a survey card/launch button
      const isCard = cls.includes("survey-card") || cls.includes("start-survey") ||
                     /start survey|take survey|earn\s+\d+\s+sb/i.test(text);

      if (!isCard && !/\b\d+\s*sb\b/i.test(text)) continue;

      // Extract SB amount
      const sbMatch = text.match(/(\d+)\s*sb/i);
      const payoutSb = sbMatch ? parseInt(sbMatch[1], 10) : (c.dataSb ? parseInt(c.dataSb, 10) : 0);
      if (payoutSb <= 0) continue;

      // Extract estimated duration in minutes
      const minMatch = text.match(/(\d+)\s*(?:min|mins|minutes)\b/i);
      const estimatedMinutes = minMatch ? Math.max(1, parseInt(minMatch[1], 10)) : (c.dataTime ? parseInt(c.dataTime, 10) : 10);

      const rate = payoutSb / estimatedMinutes;
      const id = c.id || c.dataSurveyId || `survey_${i}_${payoutSb}sb`;

      candidates.push({
        id: String(id),
        payoutSb,
        estimatedMinutes,
        rate,
        target: c,
      });
    }

    // Sort by highest rate (SB per minute) descending
    candidates.sort((a, b) => b.rate - a.rate);
    return candidates;
  }

  /**
   * Selects the highest ROI survey card to launch.
   * @param {Array<object>} surveys
   * @returns {object | null}
   */
  selectBestSurvey(surveys = []) {
    if (!Array.isArray(surveys) || surveys.length === 0) return null;
    return surveys[0];
  }
}
