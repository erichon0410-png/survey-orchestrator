// scripts/dashboard_launcher.mjs — Autonomous Dashboard Survey Launcher
import path from "node:path";
import { stealthClick } from "./stealth_mouse.mjs";
import { isWrongPortal, enforcePlatformLock, PORT_ALLOWED_HOST, HOST_DASHBOARD_URL } from "./platform_lock.mjs";
import { getPersistentBidi } from "./system1_runner.mjs";

import { isDashboardPage } from "./survey_page_state.mjs";
export { isDashboardPage };

export function findDashboardAction(controls = []) {
  if (!Array.isArray(controls) || controls.length === 0) return null;

  // 1. Active Modal Start Buttons (Highest Priority when survey launch modal is open)
  const startModalBtn = controls.find((c) => {
    const lbl = String(c.label || c.text || "").trim();
    return /^(start survey|take survey|try this survey|start|take this survey|start next survey)$/i.test(lbl) ||
           /start-survey-cta/i.test(c.className || "");
  });
  if (startModalBtn) {
    return {
      type: "modal_start",
      target: startModalBtn,
      label: startModalBtn.label || startModalBtn.text || "Start Survey",
    };
  }

  // 2. Active Modal Dismiss / Close Buttons (Only when NO start button exists, e.g. feedback dialogs)
  const modalCloseBtn = controls.find((c) => {
    const lbl = String(c.label || c.text || "").trim();
    const cls = String(c.className || "");
    return (
      (/^close$/i.test(lbl) && /modal|dialog|cta|feedback/i.test(cls)) ||
      /feedback-modal_cta/i.test(cls) ||
      (lbl === "Close" && c.w > 0 && c.h > 0)
    );
  });
  if (modalCloseBtn) {
    return {
      type: "dismiss_modal",
      target: modalCloseBtn,
      label: modalCloseBtn.label || "Close Modal",
    };
  }

  // 2. Survey Cards (Priority: launch available survey)
  const surveyCards = controls.filter((c) => {
    const cls = String(c.className || "");
    const lbl = String(c.label || c.text || "").trim();
    if (c.y !== undefined && c.y < 120) return false;
    if (/header|nav|toggler|tertiary|bonus/i.test(cls)) return false;
    if (/& get|\bearn\b.*&|daily goal|survey bonus/i.test(lbl)) return false;

    const isCard = /card_card|survey-card|surveyCard|survey-item/i.test(cls);
    const hasBothMinAndSb = /\b\d+\s*min\b/i.test(lbl) && /\b\d+\s*(?:sb|pts)\b/i.test(lbl);
    return isCard || hasBothMinAndSb;
  });
  if (surveyCards.length > 0) {
    surveyCards.sort((a, b) => {
      const getSb = (c) => {
        const m = String(c.label || c.text || "").match(/(\d+)\s*(?:sb|pts)/i);
        return m ? parseInt(m[1], 10) : 0;
      };
      return getSb(b) - getSb(a);
    });
    const chosen = surveyCards[0];
    return {
      type: "survey_card",
      target: chosen,
      label: chosen.label || chosen.text || "Survey Card",
    };
  }

  // 3. Refresh CTA ("Check for New Surveys")
  const refreshCta = controls.find((c) => {
    const lbl = String(c.label || c.text || "").trim();
    return /check for new surveys|refresh surveys/i.test(lbl) ||
           /refresh-surveys-cta/i.test(c.className || "");
  });
  if (refreshCta) {
    return {
      type: "refresh_cta",
      target: refreshCta,
      label: refreshCta.label || refreshCta.text || "Check for New Surveys",
    };
  }

  return null;
}

import { withBidiClient, closeBidiTab, isPageContext, createBidiSend } from "./cdp_readonly.mjs";

export async function autoLaunchDashboardSurvey(port, options = {}) {
  const host = options.host || "127.0.0.1";
  try {
    const bidi = options.bidi || (await getPersistentBidi(port, options));
      const lock = await enforcePlatformLock(port, { ...options, host, bidi });
      // If platform lock recovered (was on wrong/blank page), fall through to navigate to dashboard

      // If the browser is on a blank page (new session), navigate to the platform dashboard
      const allTargets = (await bidi.targets()).filter(t => isPageContext(t));
      const hasContent = allTargets.some(t => t.url && /^https?:/i.test(t.url) && !t.url.startsWith("about:"));
      if (!hasContent && allTargets.length > 0) {
        const allowedHost = PORT_ALLOWED_HOST[port];
        const dashUrl = HOST_DASHBOARD_URL[allowedHost] || "https://www.swagbucks.com/surveys";
        await bidi.navigate(dashUrl, allTargets[0].context);
        // Give the page time to load
        await new Promise(r => setTimeout(r, 5000));
      }

      const dashboardTargets = (await bidi.targets()).filter(t => isPageContext(t) && isDashboardPage(t) && !isWrongPortal(port, t.url));
      if (dashboardTargets.length === 0) return { launched: false, reason: "not_on_dashboard" };

      // Prefer dashboard target that has active survey modal query params or the newest tab
      const modalTargets = dashboardTargets.filter((t) => /[?&](m|survey|sid)=/i.test(t.url || ""));
      const dashboardTarget = modalTargets[modalTargets.length - 1] || dashboardTargets[dashboardTargets.length - 1];

      // Prune stale duplicate dashboard tabs
      for (const dt of dashboardTargets) {
        if (dt.context !== dashboardTarget.context) {
          try { await closeBidiTab(bidi, dt.context); }
          catch (error) { if (!/no such context/i.test(String(error?.message || error))) throw error; }
        }
      }

      const controls = await bidi.evaluate(`(() => {
          function isVis(el) {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          }
          return Array.from(document.querySelectorAll("button, a, div[role=button], div[class*='card']")).filter(isVis).map(el => {
            const r = el.getBoundingClientRect();
            return {
              role: el.getAttribute("role") || el.tagName.toLowerCase(),
              label: (el.innerText || el.textContent || "").trim().substring(0, 100),
              className: typeof el.className === "string" ? el.className : "",
              x: Math.round(r.left + r.width / 2),
              y: Math.round(r.top + r.height / 2),
              w: Math.round(r.width),
              h: Math.round(r.height),
              id: el.id
            };
          });
        })()`, dashboardTarget.context);
      const action = findDashboardAction(controls);
      if (!action) {
        return { launched: false, reason: "no_dashboard_action_found" };
      }

      // Ensure the target element is scrolled into view and refresh its coordinates
      const freshTarget = await bidi.evaluate(`(() => {
          const tgt = ${JSON.stringify(action.target)};
          let el = tgt.id ? document.getElementById(tgt.id) : null;
          if (!el && tgt.label) {
            const clean = tgt.label.trim().toLowerCase();
            const all = Array.from(document.querySelectorAll("button, a, div[role=button], div[class*='card']"));
            el = all.find(c => {
              const text = (c.innerText || c.textContent || '').trim().toLowerCase();
              return text === clean || (clean.length > 5 && text.includes(clean));
            });
          }
          if (el) {
            el.scrollIntoView({ behavior: 'instant', block: 'center' });
            const r = el.getBoundingClientRect();
            return {
              x: Math.round(r.left + r.width / 2),
              y: Math.round(r.top + r.height / 2),
              w: Math.round(r.width),
              h: Math.round(r.height),
            };
          }
          return null;
      })()`, dashboardTarget.context).catch(() => null);

      if (freshTarget && freshTarget.y > 0 && freshTarget.x > 0) {
        action.target.x = freshTarget.x;
        action.target.y = freshTarget.y;
        action.target.w = freshTarget.w;
        action.target.h = freshTarget.h;
      }

      const clickFn = options.stealthClick || stealthClick;
      await clickFn(createBidiSend(bidi, dashboardTarget.context), action.target, { isIframe: false });

      return {
        launched: true,
        action: action.type,
        targetLabel: action.label,
      };
  } catch (err) {
    return { launched: false, reason: err.message || String(err) };
  }
}

if (process.argv[1] && path.basename(process.argv[1]) === "dashboard_launcher.mjs") {
  const port = parseInt(process.argv[2] || "3014", 10);
  autoLaunchDashboardSurvey(port).then((res) => {
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.launched ? 0 : 1);
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}