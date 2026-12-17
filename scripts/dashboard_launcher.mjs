// scripts/dashboard_launcher.mjs — Autonomous Dashboard Survey Launcher
import path from "node:path";
import { stealthClick } from "./stealth_mouse.mjs";
import { PORT_ALLOWED_HOST, HOST_DASHBOARD_URL } from "./platform_lock.mjs";
import { getPersistentBidi } from "./system1_runner.mjs";

import { isDashboardPage } from "./survey_page_state.mjs";
export { isDashboardPage };

const throttles = new Map();

export function findDashboardAction(controls = [], {refresh_cta=0,sort_tab=0,cardClassRegex=null}={}, now=Date.now()) {
  if (!Array.isArray(controls) || controls.length === 0) return null;

  // 1. Active Modal Start Buttons (Highest Priority when survey launch modal is open)
  const startModalBtn = controls.find((c) => {
    if (c.disabled || c.obscured || c.cardText) return false;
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
    if (c.disabled || c.obscured) return false;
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

  // 2. Survey Cards (Priority: launch available survey). cardClassRegex lets an
  // external dashboard declare its own card selector instead of Swagbucks/SurveyJunkie classes.
  const cardDescription = c => [c.cardText, c.label || c.text].filter(Boolean).join(" · ").trim();
  const surveyCards = controls.filter((c) => {
    const cls = String(c.className || "");
    const sel = String(c.selector || "");
    const lbl = cardDescription(c);
    const isCard = cardClassRegex instanceof RegExp
      ? (cardClassRegex.test(cls) || cardClassRegex.test(sel))
      : /card_card|survey-card|surveyCard|survey-item/i.test(cls);
    if (!isCard && c.y !== undefined && c.y < 70) return false;
    if (/header|nav|toggler|bonus|disabled|card_disabled/i.test(cls) || (!c.surveyCardLink && /tertiary/i.test(cls))) return false;
    if (c.disabled || c.obscured || /disabled/i.test(String(c.ariaDisabled || ""))) return false;
    if (/& get|\bearn\b.*&|daily goal|survey bonus/i.test(lbl)) return false;

    // NEVER click profile update cards
    if (/complete your profile|survey profile|profiler/i.test(lbl)) return false;

    const hasBothMinAndSb = /\b\d+\s*min\b/i.test(lbl) && /\b\d+\s*(?:sb|pts)\b/i.test(lbl);
    if (!isCard && !hasBothMinAndSb) return false;

    // Filter out 1-2 min micro-payout routers (often 1-2 SB jank)
    const minMatch = lbl.match(/(\d+)\s*min/i);
    const sbMatch = lbl.match(/(\d+)\s*(?:sb|pts)/i);
    const mins = minMatch ? parseInt(minMatch[1], 10) : 0;
    const sb = sbMatch ? parseInt(sbMatch[1], 10) : 0;
    if (minMatch && sbMatch && mins <= 2 && sb <= 10) return false;

    return true;
  });

  if (surveyCards.length > 0) {
    console.log(`[dashboard_launcher] Valid survey cards found (${surveyCards.length}):`, surveyCards.map(c => `[${c.className}] ${c.label}`));
    // Score cards: prefer good SB/min ratio and reasonable duration (5 to 25 mins)
    surveyCards.sort((a, b) => {
      const scoreCard = (c) => {
        const lbl = cardDescription(c);
        const sbM = lbl.match(/(\d+)\s*(?:sb|pts)/i);
        const minM = lbl.match(/(\d+)\s*min/i);
        const sb = sbM ? parseInt(sbM[1], 10) : 10;
        const mins = minM ? Math.max(1, parseInt(minM[1], 10)) : 15;
        
        let score = (sb / mins) * 10; // SB per minute efficiency
        // Bonus for optimal duration sweet spot (8-20 mins)
        if (mins >= 8 && mins <= 20) score += 30;
        // Bonus for higher payout surveys (≥ 50 SB qualifies for bonus)
        if (sb >= 50) score += 40;
        // Penalize 40+ min marathons that frequently screenout late
        if (mins > 30) score -= 30;
        return score;
      };
      return scoreCard(b) - scoreCard(a);
    });

    const chosen = surveyCards[0];
    return {
      type: "survey_card",
      target: chosen,
      label: cardDescription(chosen) || "Survey Card",
    };
  }

  // 3. Refresh CTA ("Check for New Surveys" or refresh icon) — rate-limited to once per 30s
  const refreshCta = controls.find((c) => {
    const lbl = String(c.label || c.text || "").trim();
    const cls = String(c.className || "");
    return /check for new surveys|refresh surveys|^refresh$/i.test(lbl) ||
           /refresh-surveys-cta|refreshCallToAction/i.test(cls);
  });
  if (refreshCta && (now - refresh_cta >= 30000)) {
    return {
      type: "refresh_cta",
      target: refreshCta,
      label: refreshCta.label || refreshCta.text || "Refresh Surveys",
    };
  }

  // 4. Try alternate sorting tabs (Most SB, Max SB/Min, Short Surveys) if current tab has no cards,
  // rate-limited to at most once per 20s to prevent constant tab switching thrashing
  const inactiveSortTab = controls.find((c) => {
    const cls = String(c.className || "");
    const lbl = String(c.label || c.text || "").trim();
    return /sorting-bar_cta/i.test(cls) && !/sorting-bar_active/i.test(cls) &&
           /^(most sb|max sb\/min|short surveys)$/i.test(lbl);
  });
  if (inactiveSortTab && (now - sort_tab >= 20000)) {
    return {
      type: "sort_tab",
      target: inactiveSortTab,
      label: inactiveSortTab.label || inactiveSortTab.text || "Sort Tab",
    };
  }

  return null;
}

import { closeBidiTab, isPageContext } from "./cdp_readonly.mjs";

export async function autoLaunchDashboardSurvey(port, options = {}) {
  try {
    const bidi = options.bidi || (await getPersistentBidi(port, options));
      // If the browser is on a blank page (new session), navigate to the platform dashboard
      const allTargets = (await bidi.targets()).filter(t => isPageContext(t));
      const hasContent = allTargets.some(t => t.url && /^https?:/i.test(t.url) && !t.url.startsWith("about:"));
      if (!hasContent && allTargets.length > 0) {
        const allowedHost = PORT_ALLOWED_HOST[port];
        const dashUrl = HOST_DASHBOARD_URL[allowedHost];
        await bidi.navigate(dashUrl, allTargets[0].context);
        // Give the page time to load
        await new Promise(r => setTimeout(r, 5000));
      } else {
        // Ensure Swagbucks navigates to /surveys if currently on another Swagbucks page (e.g. /account, /home, /)
        const sbTarget = allTargets.find(t => {
          if (!t.url) return false;
          try { return /(^|\.)swagbucks\.com$/i.test(new URL(t.url).hostname); } catch { return false; }
        });
        if (sbTarget && sbTarget.url) {
          try {
            const parsed = new URL(sbTarget.url);
            if (!parsed.pathname.includes("/surveys")) {
              await bidi.navigate(HOST_DASHBOARD_URL[PORT_ALLOWED_HOST[3014]], sbTarget.context);
              await new Promise(r => setTimeout(r, 4000));
            }
          } catch {}
        }
      }

      let dashboardTargets = (await bidi.targets()).filter(t => isPageContext(t) && isDashboardPage(t));
      if (dashboardTargets.length === 0 && allTargets.length > 0) {
        const allowedHost = PORT_ALLOWED_HOST[port];
        const dashUrl = HOST_DASHBOARD_URL[allowedHost];
        await bidi.navigate(dashUrl, allTargets[0].context);
        await new Promise(r => setTimeout(r, 4000));
        dashboardTargets = (await bidi.targets()).filter(t => isPageContext(t) && isDashboardPage(t));
      }
      if (dashboardTargets.length === 0) return { launched: false, reason: "not_on_dashboard" };

      // Prefer dashboard target that has active survey modal query params or the newest tab
      const modalTargets = dashboardTargets.filter((t) => /[?&](m|survey|sid)=/i.test(t.url || ""));
      const dashboardTarget = modalTargets[modalTargets.length - 1] || dashboardTargets[dashboardTargets.length - 1];

      // Prune stale duplicate dashboard tabs
      for (const dt of dashboardTargets) {
        if (dt.context !== dashboardTarget.context && new URL(dt.url).origin === new URL(dashboardTarget.url).origin) {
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
      const action = findDashboardAction(controls,throttles.get(port));
      console.log(`[dashboard_launcher] Action selected: ${action?.type} ("${action?.label}"), total controls: ${controls.length}`);
      const cardCandidates = controls.filter(c => /card|survey/i.test(c.className || ""));
      if (cardCandidates.length > 0) {
        console.log(`[dashboard_launcher] Card candidate elements (${cardCandidates.length}):`, JSON.stringify(cardCandidates.map(c => `[${c.role}|${c.className}] "${(c.label || '').slice(0, 50)}"`)));
      }
      if (!action) {
        console.log(`[dashboard_launcher] No action found. Controls (${controls.length}):`, JSON.stringify(controls.map(c => `[${c.role}|${c.className}] "${(c.label || '').slice(0, 40)}"`)));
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
      await clickFn(bidi, action.target, { context:dashboardTarget.context, isIframe:false });
      if (["sort_tab","refresh_cta"].includes(action.type))
        throttles.set(port,{...throttles.get(port),[action.type]:Date.now()});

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