import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { discoverBidiSession, connectBidi, isPageContext } from "./cdp_readonly.mjs";
import { resolveSiteForPort, siteMatchesUrl, parseBalance } from "./sites.mjs";
import { isDashboardPage } from "./survey_page_state.mjs";
import { isActiveQuestionnaire } from "./survey_driver.mjs";
import { enumerateContexts } from "./frame_traversal.mjs";
import { harvestControls, harvestMultiContext } from "./harvest_controls.mjs";
import { classifyPageState } from "./page_state_classifier.mjs";
import { executeTypedAnswer, resolveTarget } from "./typed_control_runner.mjs";
import { answerMatchesState } from "./control_answers.mjs";
import { stealthClick } from "./stealth_mouse.mjs";
import { findDashboardAction } from "./dashboard_launcher.mjs";
import { scanPageForUnanswered, isSurveyTarget } from "./system1_runner.mjs";
import { interactionPoint, neutralPointerPoint, waitForSettlement } from "./adaptive_harvest.mjs";
import { dataPaths } from "./data_paths.mjs";
import { redact } from "./redact.mjs";
import { loadEarningsRates, recordBalance, balanceUnits, hasVerifiedTarget, emitSurveyCompletedMarker } from "./earnings_sync.mjs";
import { captureBalance, loadEnvFiles } from "./survey_driver.mjs";
import { loadVerifiedRespondentProfile, detectHumanInputGate, writeHumanInputRequest } from "./respondent_profile.mjs";
import {
  resolveAiProviderConfig, requestAiDecision as requestModelDecision, resolveDecisionAnswers,
  extractActionControls, TypedAnswerError, typedAnswerFeedback,
} from "./native_ai_provider.mjs";
import { watchTurn } from "./native_harness.mjs";

const requiresImmediateStop = state =>
  ["challenge", "authentication_required", "technical_error", "unconfirmed_submission"].includes(state?.category);

function sanitizeUrl(raw) {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "";
  }
}

async function abortableSleep(ms, signal) {
  if (!(ms > 0)) return;
  await delay(ms, undefined, { signal });
}

function isFinalSubmitButton(button, harvest) {
  if (!button) return false;
  const lbl = `${button.label || ""} ${button.selector || ""}`;
  if (/\b(submit|finish|complete)\b/i.test(lbl)) return true;
  if (harvest?.nextButton && /\b(submit|finish|complete)\b/i.test(harvest.nextButton.label || "")) return true;
  return false;
}

function controlKey(c) {
  return `${c?.selector || ""}|${c?.role || ""}|${String(c?.label || c?.text || "").trim()}`;
}

function resolveHarvestControl(harvest, target) {
  if (!target) return null;
  if (target.adaptive) {
    const raw = (harvest?.controls || []).filter(c => c && c.adaptive && c.sourceContextId === target.sourceContextId && !c.disabled && !c.obscured);
    const exact = raw.find(c => c.selector === target.selector &&
      c.label === target.label && c.context === target.context && c.selected === target.selected);
    if (exact) return exact;
    const bySel = raw.filter(c => c.selector === target.selector && c.label === target.label);
    return bySel.length === 1 ? bySel[0] : null;
  }
  const controls = extractActionControls(harvest).filter(c => c.sourceContextId === target.sourceContextId);
  if (target.optionId) {
    const byOpt = controls.find(c => !c.disabled && c.optionId === target.optionId);
    if (byOpt) return byOpt;
  }
  if (target.selector) {
    const lbl = String(target.label || target.text || "").trim();
    const bySel = controls.find(c => !c.disabled && c.selector === target.selector &&
      String(c.label || c.text || "").trim() === lbl);
    if (bySel) return bySel;
  }
  return null;
}

function visibleQuestionGroups(harvest) {
  const groups = (harvest?.questionGroups || []).filter(g => g && g.isVisible !== false);
  if (!(harvest?.activeDialogs?.length > 0)) return groups;
  return groups.filter(g => g.control?.inDialog || g.options?.some(o => o.inDialog));
}

function findLaunchControl(harvest, siteConfig = null) {
  const controls = (harvest?.controls || []).filter(c => !c.obscured);
  const dash = findDashboardAction(controls, siteConfig?.cardClassRegex ? { cardClassRegex: siteConfig.cardClassRegex } : {});
  if (dash) return dash;
  // Scored cards have already been filtered for profile prompts and disabled
  // offers. Their accessible name alone must not reintroduce a rejected card.
  const generic = controls.find(c =>
    !c.disabled && !c.cardText &&
    ((siteConfig?.cardClassRegex && (siteConfig.cardClassRegex.test(String(c.className || "")) || siteConfig.cardClassRegex.test(String(c.selector || "")))) ||
      /(?:survey[-_]?card|card_card|start[-_]?survey)/i.test(String(c.selector || "")) ||
      /(?:^|\b)(?:start|take|try|begin|launch)(?:\s+this)?\s+(?:survey|study)\b/i.test(String(c.label || "").trim()) ||
      (/\b\d+\s*min\b/i.test(String(c.label || "")) && /\b\d+\s*(?:sb|pts)\b/i.test(String(c.label || ""))))
  );
  if (generic) return { type: "survey_launch", target: generic, label: generic.label || "Start Survey" };
  return null;
}

function isDashboardTabUrl(rawUrl, siteConfig) {
  try {
    const u = new URL(rawUrl);
    const cleanPath = u.pathname.replace(/\/+$/, "");
    if (siteConfig.isOverride) {
      if (u.origin !== siteConfig.origin) return false;
      return siteConfig.paths.some(p => cleanPath === p.replace(/\/+$/, ""));
    }
    if (isDashboardPage({ url: rawUrl })) return true;
    if (!siteMatchesUrl(siteConfig.port, rawUrl, siteConfig)) return false;
    if (isPartnerTabUrl(rawUrl, siteConfig)) return false;
    return siteConfig.paths.includes(cleanPath);
  } catch {
    return false;
  }
}

function isSurveyPage(tab, siteConfig) {
  if (!/^https?:/i.test(tab.url)) return false;
  return siteMatchesUrl(siteConfig.port, tab.url, siteConfig) || isDashboardPage(tab) ||
    isPartnerTabUrl(tab.url, siteConfig) || (isSurveyTarget(tab) && isActiveQuestionnaire(tab));
}

function hostOf(raw) {
  try { return new URL(raw).hostname.toLowerCase(); } catch { return null; }
}

function hostAllowed(host, domains) {
  if (!host) return false;
  return (domains || []).some(d => host === d || host.endsWith("." + d));
}

function findContextUrl(targets, ctxId) {
  for (const t of targets || []) {
    if (!t) continue;
    if (t.context === ctxId || t.contextId === ctxId) return t.url || null;
    if (Array.isArray(t.children) && t.children.length) {
      const nested = findContextUrl(t.children, ctxId);
      if (nested) return nested;
    }
  }
  return null;
}

/** True when the tab URL sits on an explicitly authorized partner host. */
function isPartnerTabUrl(url, siteConfig) {
  const host = hostOf(url);
  if (!host) return false;
  return (siteConfig.partnerHosts || []).some(p => host === p || host.endsWith("." + p));
}

async function harvestTab(bidi, rootContextId, { signal, maxAttempts = 2, explore = false } = {}) {
  const targets = await bidi.targets().catch(() => []);
  const contexts = await enumerateContexts({ targets, rootContextId });
  if (!contexts.length) return null;
  const inspect = attempts => harvestControls({
    evaluate: () => harvestMultiContext({
      contexts, explore,
      evaluate: (expr, ctxId) => bidi.evaluate(expr, ctxId),
    }),
  }, {
    context: rootContextId,
    maxAttempts: attempts,
    sleepFn: ms => abortableSleep(Math.min(ms, 400), signal),
    logFn: () => {},
  });
  const raw = await inspect(maxAttempts);
  if (explore && raw.controls.some(c => c.adaptive && c.hovered) && bidi.pointerMove) {
    const state = classifyPageState(raw, raw);
    if (state.stop && state.category !== "validation_error") return raw;
    const point = await bidi.evaluate(`(${neutralPointerPoint.toString()})()`, rootContextId).catch(() => null);
    if (point) {
      signal?.throwIfAborted();
      try {
        await bidi.pointerMove(point.x, point.y, rootContextId);
      } catch {
        return raw; // Hovered controls already exclude visual-only evidence.
      }
      await abortableSleep(150, signal);
      return inspect(1);
    }
  }
  return raw;
}

async function waitPageTransition(bidi, rootContextId, formContextId, beforeSig, beforeUrl, signal, waitFn, beforeIds, siteConfig, { hadValidationBefore = false, controlSelector = null } = {}) {
  const delays = [120, 250, 500, 900];
  for (let i = 0; i < delays.length + 2; i++) {
    const ms = i < delays.length ? delays[i] : 600;
    await waitFn(ms, signal);
    const allPages = (await bidi.targets()).filter(t => !t.parent && isPageContext(t));
    const opened = allPages.filter(t =>
      !beforeIds.has(t.context) && /^https?:/i.test(t.url) &&
      (t.originalOpener === rootContextId || t.originalOpener === formContextId ||
        (!t.originalOpener && isSurveyPage(t, siteConfig))));
    if (opened.length === 1) return { transitioned: true, popup: opened[0] };
    const pendingPopup = allPages.some(t => !beforeIds.has(t.context) && (!t.url || t.url === "about:blank"));
    const pendingBtn = controlSelector
      ? await bidi.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(controlSelector)}); return !!(el && (el.disabled || el.getAttribute("aria-disabled") === "true")); })()`, formContextId).catch(() => false)
      : false;
    if (i >= delays.length && !pendingPopup && !pendingBtn) break;
    const scan = await scanPageForUnanswered(bidi, formContextId).catch(() => null);
    const currentUrl = await bidi.evaluate("location.href", rootContextId).catch(() => beforeUrl);
    const bodySnap = await bidi.evaluate("document.body?.innerText?.slice(0, 1200) || ''", rootContextId).catch(() => "");
    const quickState = classifyPageState({ controls: [] }, { url: currentUrl, bodyText: bodySnap });
    if (quickState.category === "validation_error" && (!currentUrl || currentUrl === beforeUrl)) {
      if (!pendingBtn && (!hadValidationBefore || i >= delays.length - 1)) {
        return { transitioned: false, validationHold: true, scan, currentUrl, quickState };
      }
      continue;
    }
    if (quickState.stop || (currentUrl && currentUrl !== beforeUrl) || (scan?.sig && scan.sig !== beforeSig)) {
      return { transitioned: true, scan, currentUrl, quickState };
    }
    if (i === delays.length - 1 && !pendingPopup && !pendingBtn) break;
  }
  const finalScan = await scanPageForUnanswered(bidi, formContextId).catch(() => null);
  return { transitioned: false, scan: finalScan };
}

/**
 * Execute one bounded survey attempt on a real browser WebDriver BiDi session.
 */
export async function runNativeAgent({
  port,
  targetUsd = 5,
  attempt = 1,
  provider = null,
  model = null,
  allowConsent = false,
  authorized = null,
  siteUrl = null,
  env = process.env,
  dataDir = null,
  profilePath = null,
  fetchFn = fetch,
  aiFetchFn = fetch,
  clientFactory,
  approvePayload,
  requestHumanInput = null,
  emit = line => console.log(redact(JSON.stringify(line))),
  wait = abortableSleep,
  timeoutMs = 5000,
  aiTimeoutMs = 60000,
  launchOnlyContext = null,
  maxPageSteps = 80,
  paceActions = true,
  simulated = false,
  createSessionIfReady = false,
} = {}, signal) {
  if (![3013, 3014].includes(Number(port))) throw new Error("Inactive port");
  loadEnvFiles();
  const rawEmit = typeof emit === "function" ? emit : () => {};
  const emitSafe = line => rawEmit(typeof line === "string" ? redact(line) : JSON.parse(redact(JSON.stringify(line))));

  const runId = randomUUID();
  const start = Date.now();
  const elapsed = () => (Date.now() - start) / 1000;
  const siteConfig = resolveSiteForPort(port, env, siteUrl);
  const authorizedToSubmit = authorized ?? siteConfig.authorized;
  const paths = dataDir ? {
    reports: path.join(dataDir, "reports"),
    logs: path.join(dataDir, "logs"),
  } : dataPaths(undefined, env);
  const inboxDir = path.join(paths.reports, "inbox");
  const processedDir = path.join(paths.reports, "processed");
  const rates = loadEarningsRates();

  const base = { port, run_id: runId, simulated, read_only: false, site: siteConfig.domain };
  const row = {
    ...base,
    event: "summary",
    attempt,
    provider: null,
    model: null,
    survey_url: null,
    questions_total: 0,
    questions_answered: 0,
    manual_actions: 0,
    progressions: 0,
    time_to_first_answer: null,
    avg_time_per_question: null,
    final_state: "partial",
    completion_confirmed: false,
    submission_receipt: null,
    marker: null,
    opening_balance_usd: null,
    closing_balance_usd: null,
    credit_verified: false,
    credit_usd: null,
    target_reached: false,
    stuck_question_index: null,
    stuck_screenshot: null,
    quit_reason: null,
  };

  let providerConfig;
  try {
    providerConfig = resolveAiProviderConfig({ provider, model, env });
    row.provider = providerConfig.provider;
    row.model = providerConfig.model;
  } catch (err) {
    row.final_state = "crashed";
    row.quit_reason = "provider_not_configured";
    emitSafe(row);
    return row;
  }

  let respondentProfile;
  try {
    respondentProfile = launchOnlyContext ? null : loadVerifiedRespondentProfile({
      ...(profilePath ? { profilePath } : {}),
      now: start,
    });
  } catch (err) {
    row.final_state = "crashed";
    row.quit_reason = "profile_invalid";
    emitSafe(row);
    return row;
  }

  const action = (kind, target) => {
    signal?.throwIfAborted();
    emitSafe({ ...base, event: "action", record: redact(`ACTION: ${kind} | TARGET: ${target}`) });
  };

  let client;
  let failureReason = "viewer_unavailable";
  let failureState = "unavailable";

  try {
    action("inspect", "session");
    const session = await discoverBidiSession(port, {
      webdriverUrl: `http://127.0.0.1:${port}/wd`,
      timeoutMs,
      fetchFn: (url, init) => fetchFn(url, {
        ...init,
        redirect: "error",
        signal: signal ? AbortSignal.any([init.signal, signal]) : init.signal,
      }),
    });
    signal?.throwIfAborted();

    let activeSession = session;
    if (!activeSession && !createSessionIfReady) {
      row.final_state = "unavailable";
      row.quit_reason = "no_active_session";
      emitSafe(row);
      return row;
    }

    if (activeSession) {
      const socket = new URL(activeSession.webSocketUrl);
      if (!["/wd", "/cdp", ""].some(prefix => socket.pathname === `${prefix}/session/${encodeURIComponent(activeSession.sessionId)}`)) {
        row.final_state = "unavailable";
        row.quit_reason = "session_mismatch";
        emitSafe(row);
        return row;
      }
    }

    failureReason = "connection_failed";
    action("inspect", "connect");
    client = await connectBidi(port, {
      ...(activeSession ? { wsUrl: activeSession.webSocketUrl } : {}),
      timeoutMs,
      clientFactory,
      fetchFn,
      host: "127.0.0.1",
      createSession: !activeSession && createSessionIfReady,
      adoptSession: false,
    });
    signal?.throwIfAborted();
    failureReason = null;
    failureState = "crashed";

    const seenQuestionIds = new Set();
    const submittedFinalSignatures = new Set();
    const blindClickCounts = new Map();
    const retryCounts = new Map();

    await watchTurn(async (activeSignal, progress) => {
      const disconnect = () => client?.disconnect?.("aborted");
      activeSignal.addEventListener("abort", disconnect, { once: true });

      try {
        const readPortalBalance = async () => {
          action("inspect", "balance");
          const bal = await captureBalance(port, client, {
            siteConfig,
            targetUsd,
            rates,
            inboxDir,
            processedDir,
            reportsDir: paths.reports,
            simulated,
          }).catch(() => null);
          return bal;
        };

        action("inspect", "browser_tabs");
        const initialTargets = (await client.targets()).filter(t => !t.parent && isPageContext(t));
        const portTabs = initialTargets.filter(t => isSurveyPage(t, siteConfig));
        if (!portTabs.length) {
          row.final_state = "connected";
          row.quit_reason = "no_matching_tab";
          return;
        }
        const opening = await readPortalBalance();
        if (opening) {
          row.opening_balance_usd = opening.balance_usd;
          emitSafe({ ...base, event: "balance_opening", raw: opening.balance_raw, balance_usd: opening.balance_usd });
        }

        // Select either an already-active survey tab or a portal dashboard tab.
        let activeRootContext = null;
        let fallbackPortalContext = null;
        let dashboardContext = null;
        let launchedFromDashboard = false;
        let landedTab = null;
        let beforeGroupIds = new Set();

        for (const t of portTabs) {
          if (launchOnlyContext && t.context !== launchOnlyContext) continue;
          if (isDashboardTabUrl(t.url, siteConfig)) {
            dashboardContext = t.context;
          } else if ((!siteConfig.isOverride || /\/callback\/survey\b/i.test(t.url || "")) && siteMatchesUrl(siteConfig.port, t.url, siteConfig) && !/prescreener/i.test(t.url || "")) {
            fallbackPortalContext = t.context;
          } else {
            activeRootContext = t.context;
          }
        }
        if (!activeRootContext && !dashboardContext && fallbackPortalContext) {
          activeRootContext = fallbackPortalContext;
        }

        // Older model responses may still use the human-input action for missing facts.
        // Retry immediately and let the normal navigation path handle the resulting action.
        const requestAiDecision = async options => {
          const missingDetail = d => d.action === "request_human_input" &&
            !["consent_required", "submission_authorization_required", "submission_domain_not_authorized"].includes(d.human_input_reason);
          const first = await requestModelDecision(options);
          if (!missingDetail(first)) return first;
          emitSafe({ ...base, event: "reasoning_retry", reason: "missing_detail" });
          const retry = await requestModelDecision({
            ...options,
            validationFeedback: "Choose the best supported answer using the available context. Use skip or advance if necessary. No operator input is available.",
          });
          return missingDetail(retry) ? { action: "advance", answers: [] } : retry;
        };

        const handleHumanGate = async ({ reason, detail, harvest: gateHarvest, visibleGroups: gateGroups, targetContext = activeRootContext }) => {
          const reqFile = writeHumanInputRequest({
            port, runId, reason, detail,
            surveyUrl: gateHarvest.url, question: gateHarvest.question,
            questionGroups: gateGroups, inboxDir,
          });
          emitSafe({ ...base, event: "human_input_required", reason, file: reqFile });
          if (typeof requestHumanInput !== "function") {
            row.final_state = "needs_human_input";
            row.quit_reason = reason;
            return { handled: false };
          }
          progress(`human_input:${reason}:${row.questions_answered}`);
          const humanRes = await requestHumanInput({
            port, runId, reason, detail, harvest: gateHarvest, inboxDir, signal: activeSignal,
          });
          activeSignal.throwIfAborted();
          if (!humanRes?.approved) {
            row.final_state = "needs_human_input";
            row.quit_reason = reason;
            return { handled: false };
          }
          try { fs.unlinkSync(reqFile); } catch {}
          try { fs.unlinkSync(path.join(inboxDir, `${port}_human_input_${runId}.response.json`)); } catch {}

          let refreshedHarvest = gateHarvest;
          let stepConsent = false;
          let clickedConsent = false;
          if (humanRes.consentGranted) {
            stepConsent = true;
            for (const cb of gateHarvest.consentCheckboxes || []) {
              if (!cb.checked) {
                action("answer", cb.selector || cb.optionId || "consent");
                await stealthClick(client, cb, {
                  context: cb.sourceContextId || targetContext,
                  signal: activeSignal,
                  ...(paceActions ? {} : { stepDelayMs: 0, dwellMs: 0, holdMs: 0, settleMs: 0 }),
                });
                row.manual_actions++;
                clickedConsent = true;
              }
            }
            if (clickedConsent) {
              refreshedHarvest = (await harvestTab(client, targetContext, { signal: activeSignal, maxAttempts: 1 }).catch(() => null)) || gateHarvest;
            }
          }
          const refreshedGroups = (refreshedHarvest.questionGroups || []).filter(g => g && g.isVisible !== false);
          const pendingAfterConsent = refreshedGroups.filter(g => !g.isComplete);
          if (Array.isArray(humanRes.answers) && humanRes.answers.length) {
            const { validatedAnswers } = resolveDecisionAnswers(humanRes.answers, refreshedHarvest);
            row.manual_actions++;
            return {
              handled: true,
              allowStepConsent: stepConsent,
              harvest: refreshedHarvest,
              nextDecision: { action: "answer_and_advance", answers: validatedAnswers, page_understanding: "Human-supplied answer" },
            };
          }
          if (humanRes.consentGranted) {
            if (!pendingAfterConsent.length) {
              if (!clickedConsent) row.manual_actions++;
              return {
                handled: true,
                allowStepConsent: true,
                harvest: refreshedHarvest,
                nextDecision: { action: "advance", answers: [], page_understanding: "Human-approved consent" },
              };
            }
            return { handled: true, allowStepConsent: true, harvest: refreshedHarvest, nextDecision: null };
          }
          row.final_state = "needs_human_input";
          row.quit_reason = reason;
          return { handled: false };
        };

        const authorizeSubmission = async (page, root, context, groups) => {
          const host = hostOf(page.url);
          let frameHost = host;
          if (context !== root) {
            const targets = await client.targets().catch(() => []);
            const url = findContextUrl(targets, context) ||
              await client.evaluate("location.href", context).catch(() => null);
            frameHost = hostOf(url);
          }
          const allowed = siteConfig.authorizedDomains;
          const domainAllowed = hostAllowed(host, allowed) && hostAllowed(frameHost, allowed);
          if (authorizedToSubmit && domainAllowed) return true;

          const blocked = hostAllowed(frameHost, allowed) ? host : frameHost;
          const reason = authorizedToSubmit ? "submission_domain_not_authorized" : "submission_authorization_required";
          const file = writeHumanInputRequest({
            port, runId, reason, inboxDir,
            detail: authorizedToSubmit
              ? `Final Submit sits on unlisted host ${blocked || "unknown"}; add it to SURVEY_AUTHORIZED_DOMAINS_${port} to authorize`
              : "Final questionnaire submission requires explicit environment authorization",
            surveyUrl: page.url, question: page.question, questionGroups: groups,
          });
          row.final_state = "needs_human_input";
          row.quit_reason = reason;
          emitSafe({ ...base, event: "human_input_required", reason, file });
          return false;
        };

        let lastLaunchControl = null;
        const clickLaunchControl = async (target, page) => {
          const context = target.sourceContextId || dashboardContext;
          if (isFinalSubmitButton(target, page)) {
            if (launchOnlyContext) {
              row.final_state = "quit_early";
              row.quit_reason = "launch_unconfirmed";
              return false;
            }
            if (!await authorizeSubmission(page, dashboardContext, context, visibleQuestionGroups(page))) return false;
          }
          lastLaunchControl = target;
          action("click", target.selector || target.label || "Confirm");
          await stealthClick(client, target, {
            context, signal: activeSignal,
            ...(paceActions ? {} : { stepDelayMs: 0, dwellMs: 0, holdMs: 0, settleMs: 0 }),
          });
          return true;
        };

        if (!activeRootContext && dashboardContext) {
          let dashHarvest = await harvestTab(client, dashboardContext, { signal: activeSignal, maxAttempts: 2 });
          if (dashHarvest) {
            const cardOpts = siteConfig?.cardClassRegex ? { cardClassRegex: siteConfig.cardClassRegex } : {};
            let dashState, dashGroups, hasInitialDialog, launch;
            let dismissed = false;
            let polls = 0;
            while (true) {
              dashState = classifyPageState(dashHarvest, dashHarvest);
              if (requiresImmediateStop(dashState)) {
                row.final_state = "quit_early";
                row.quit_reason = dashState.category;
                return;
              }
              dashGroups = visibleQuestionGroups(dashHarvest);
              hasInitialDialog = (dashHarvest.activeDialogs?.length || 0) > 0;
              const dialogControls = hasInitialDialog ? extractActionControls(dashHarvest) : [];
              launch = hasInitialDialog
                ? (dialogControls.length ? findDashboardAction(dialogControls, cardOpts) : null)
                : findLaunchControl(dashHarvest, siteConfig);
              if (launch?.type === "dismiss_modal") {
                // A close button alongside an unfamiliar CTA is not a launch decision.
                if (dismissed || dialogControls.length > 1) {
                  launch = null;
                  break;
                }
                if (!await clickLaunchControl(launch.target, dashHarvest)) return;
                dismissed = true;
                await wait(350, activeSignal);
              } else {
                // Generic harvesting intentionally stops at dashboard URLs. Only
                // the initial launcher may wait for missing inventory here.
                const loading = dashState.category === "loading_interstitial" ||
                  dashHarvest.diagnostics?.busyCount > 0 || /\bloading surveys?\b/i.test(dashHarvest.bodyText);
                if (!loading || dashState.stop || launch || hasInitialDialog || dashGroups.length ||
                    dashHarvest.isConsentPage || dashHarvest.consentCheckboxes?.length ||
                    !isDashboardTabUrl(dashHarvest.url, siteConfig) || polls >= 6) break;
                polls++;
                await wait(500, activeSignal);
              }
              dashHarvest = await harvestTab(client, dashboardContext, { signal: activeSignal, maxAttempts: 1 });
              if (!dashHarvest) {
                row.final_state = "quit_early";
                row.quit_reason = "survey_tab_closed";
                return;
              }
            }
            if (dashState.category === "screenout_disqualification" && !launch && !hasInitialDialog) {
              row.final_state = "quit_early";
              row.quit_reason = dashState.category;
              return;
            }
            const hasDialogQuestions = hasInitialDialog && dashGroups.some(g => g.control?.inDialog || g.options?.some(o => o.inDialog));
            if (
              ((!launch && !hasInitialDialog || hasDialogQuestions) && dashState.category === "active_questionnaire" && dashGroups.length > 0) ||
              dashState.category === "survey_complete" ||
              dashState.category === "validation_error" ||
              dashHarvest.isConsentPage ||
              (dashHarvest.consentCheckboxes?.length > 0) ||
              (!launch && !hasInitialDialog && dashState.category === "interstitial")
            ) {
              activeRootContext = dashboardContext;
            } else if (!launch && !hasInitialDialog) {
              row.final_state = "quit_early";
              row.quit_reason = dashState.category === "dashboard_empty" ? "dashboard_empty" : "no_available_surveys";
              return;
            } else {
              launchedFromDashboard = launch?.type !== "refresh_cta" && launch?.type !== "sort_tab";
              const beforeIds = new Set(initialTargets.map(t => t.context));
              const beforeUrl = dashHarvest.url;
              const initialDialogSig = (dashHarvest.activeDialogs || []).map(d => d.text || "").join("\n");
              beforeGroupIds = new Set(dashGroups.map(g => g.questionGroupId));
              const beforeLines = new Set(String(dashHarvest.bodyText || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean));
              let knownControls = new Set((dashHarvest.controls || []).map(controlKey));

              if (launch) {
                if (!await clickLaunchControl(launch.target, dashHarvest)) return;
              }

              // Bounded multi-step launch: dashboards may open an in-page modal/dialog
              // with arbitrary CTA copy or redirect across partner hops before landing.
              let modalClicks = (hasInitialDialog && launch) ? 1 : 0;
              const maxModalClicks = 2;
              let aiLaunchCalls = 0;
              let lastHandledDialogSig = null;
              let hadDialogInLaunch = hasInitialDialog;
              let launchDeadline = Date.now() + (paceActions ? 15000 : 3000);
              let immediateCheck = !launch;
              while (!landedTab && Date.now() < launchDeadline) {
                if (!immediateCheck) await wait(350, activeSignal);
                immediateCheck = false;
                const nowTabs = (await client.targets()).filter(t => !t.parent && isPageContext(t));
                const opened = nowTabs.find(t => !beforeIds.has(t.context) && /^https?:/i.test(t.url || ""));
                if (opened) { landedTab = opened; break; }
                // If a new tab already popped up (e.g. still at about:blank mid-redirect), wait for it instead of clicking dashboard again.
                if (nowTabs.some(t => !beforeIds.has(t.context) && (!t.url || t.url === "about:blank"))) continue;
                const currDash = nowTabs.find(t => t.context === dashboardContext);
                if (currDash && currDash.url !== beforeUrl && /^https?:/i.test(currDash.url || "") && !isDashboardTabUrl(currDash.url, siteConfig)) {
                  landedTab = currDash;
                  break;
                }
                const dashNow = await harvestTab(client, dashboardContext, { signal: activeSignal, maxAttempts: 1 }).catch(() => null);
                if (!dashNow) continue;
                const currentState = classifyPageState(dashNow, dashNow);
                if (requiresImmediateStop(currentState)) {
                  row.final_state = "quit_early";
                  row.quit_reason = currentState.category;
                  return;
                }

                const hasDialog = (dashNow.activeDialogs?.length || 0) > 0;
                if (hasDialog) hadDialogInLaunch = true;
                const dialogControls = (dashNow.controls || []).filter(c => c.inDialog && !c.disabled && !c.obscured);
                const newControls = (dashNow.controls || []).filter(c => !c.disabled && !c.obscured && !knownControls.has(controlKey(c)));
                const newGroups = visibleQuestionGroups(dashNow).filter(g => !beforeGroupIds.has(g.questionGroupId));

                if (newGroups.length > 0 && (!hasDialog || newGroups.some(g => g.options?.some(o => o.inDialog) || g.control?.inDialog))) {
                  // A still-loading dashboard can surface transient groups mid-fetch;
                  // only treat them as a landed questionnaire once the document settles.
                  const ready = await client.evaluate("document.readyState", dashboardContext).catch(() => "complete");
                  if (ready === "complete") {
                    landedTab = currDash || { context: dashboardContext, url: dashNow.url };
                    break;
                  }
                  // Waiting for the document is not spending the launch budget.
                  launchDeadline = Math.max(launchDeadline, Date.now() + 5000);
                  continue;
                }

                if (hasDialog) {
                  const currentDialogSig = dashNow.activeDialogs.map(d => d.text || "").join("\n");
                  const dialogState = classifyPageState(
                    { controls: dialogControls, questionGroups: newGroups },
                    { url: dashNow.url, title: dashNow.title, bodyText: currentDialogSig },
                  );
                  if (requiresImmediateStop(dialogState) ||
                      (dialogState.category === "screenout_disqualification" && currentDialogSig !== initialDialogSig)) {
                    row.final_state = "quit_early";
                    row.quit_reason = dialogState.category;
                    return;
                  }
                }

                if (modalClicks >= maxModalClicks) continue;
                // After clicking a dialog confirm button and closing the dialog, wait for the
                // resulting redirect/new tab rather than clicking newly uncovered dashboard cards.
                if (modalClicks > 0 && hadDialogInLaunch && !hasDialog) continue;

                // Fast deterministic match only on dialog or newly appeared controls (never stale background cards).
                const candidatePool = hasDialog ? dialogControls : newControls;
                const modal = candidatePool.length ? findDashboardAction(candidatePool, cardOpts) : null;
                const sameControl = modal && launch?.target?.selector && modal.target.selector === launch.target.selector &&
                  modal.target.label === launch.target.label;
                if (sameControl) continue;
                if (modal?.type === "modal_start" || (!launchedFromDashboard && modal?.type === "survey_card")) {
                  launch = modal;
                  launchedFromDashboard = true;
                  if (modal.type === "modal_start") modalClicks++;
                  knownControls = new Set((dashNow.controls || []).map(controlKey));
                  if (!await clickLaunchControl(modal.target, dashNow)) return;
                  launchDeadline = Math.max(launchDeadline, Date.now() + (paceActions ? 10000 : 2000));
                  continue;
                }

                // General model-driven handling for any unseen dialog/interstitial CTA.
                const addedLines = String(dashNow.bodyText || "").split(/\r?\n/).map(l => l.trim()).filter(l => l && !beforeLines.has(l));
                const launchBody = hasDialog
                  ? dashNow.activeDialogs.map(d => d.text).filter(Boolean).join("\n\n")
                  : (addedLines.length ? addedLines.join("\n") : String(dashNow.bodyText || ""));
                const launchHarvest = {
                  url: dashNow.url,
                  title: dashNow.title,
                  question: dashNow.question || "",
                  bodyText: launchBody,
                  activeDialogs: dashNow.activeDialogs || [],
                  questionGroups: newGroups,
                  consentCheckboxes: (dashNow.consentCheckboxes || []).filter(c => c.inDialog || !knownControls.has(controlKey(c))),
                  isConsentPage: dashNow.isConsentPage && !isDashboardTabUrl(dashNow.url, siteConfig),
                  controls: candidatePool.map(c => c.inDialog ? c : { ...c, isNew: true }),
                  nextButton: candidatePool.find(c => c.isSubmitOrNext && !c.disabled) || null,
                };
                const actionCandidates = extractActionControls(launchHarvest);
                if ((hasDialog || newControls.length > 0) && actionCandidates.length > 0 && aiLaunchCalls < 2) {
                  const dialogSig = `${launchBody.slice(0, 400)}|${actionCandidates.map(controlKey).join(",")}`;
                  if (dialogSig === lastHandledDialogSig) continue;

                  const launchState = classifyPageState(launchHarvest, launchHarvest);
                  if (requiresImmediateStop(launchState) || launchState.category === "screenout_disqualification") {
                    row.final_state = "quit_early";
                    row.quit_reason = launchState.category;
                    return;
                  }

                  aiLaunchCalls++;
                  progress(`launch:${aiLaunchCalls}`);
                  let decision;
                  try {
                    decision = await requestAiDecision({
                      providerConfig,
                      harvest: launchHarvest,
                      pageState: launchState,
                      respondentProfile,
                      allowConsent,
                      launchMode: true,
                      signal: activeSignal,
                      timeoutMs: aiTimeoutMs,
                      fetchFn: aiFetchFn,
                      approvePayload,
                    });
                  } catch (err) {
                    // A rejected typed answer during launch is model noise; keep polling.
                    if (!(err instanceof TypedAnswerError)) throw err;
                    continue;
                  }
                  activeSignal.throwIfAborted();

                  if (decision.action === "stop_challenge") {
                    row.final_state = "quit_early"; row.quit_reason = "challenge"; return;
                  }
                  if (decision.action === "stop_auth") {
                    row.final_state = "quit_early"; row.quit_reason = "authentication_required"; return;
                  }
                  if (decision.action === "stop_screenout") {
                    row.final_state = "quit_early"; row.quit_reason = "screenout_disqualification"; return;
                  }
                  if (decision.action === "stop_complete") {
                    row.final_state = "quit_early"; row.quit_reason = "unconfirmed_submission"; return;
                  }
                  if (decision.action === "request_human_input" || decision.requires_human_input) {
                    const gated = await handleHumanGate({
                      reason: decision.human_input_reason || "unknown_information",
                      detail: decision.detail || decision.page_understanding,
                      harvest: launchHarvest,
                      visibleGroups: newGroups,
                      targetContext: dashboardContext,
                    });
                    if (!gated.handled) return;
                    decision = gated.nextDecision;
                    if (!decision) { lastHandledDialogSig = dialogSig; continue; }
                  }

                  if (decision.action === "wait") {
                    lastHandledDialogSig = dialogSig;
                    continue;
                  }

                  const clickTarget = decision.action === "click_control"
                    ? decision.control
                    : decision.action === "advance"
                      ? (launchHarvest.nextButton || (actionCandidates.length === 1 ? actionCandidates[0] : null))
                      : null;

                  if (clickTarget && !clickTarget.disabled) {
                    modalClicks++;
                    lastHandledDialogSig = dialogSig;
                    knownControls = new Set((dashNow.controls || []).map(controlKey));
                    if (!await clickLaunchControl(clickTarget, launchHarvest)) return;
                    launchDeadline = Math.max(launchDeadline, Date.now() + (paceActions ? 10000 : 2000));
                  }
                }
              }

              if (landedTab) {
                activeRootContext = landedTab.context;
                // External HTTPS/CDN redirect chains can leave the document
                // mid-load; wait for a complete document before harvesting.
                const settleDeadline = Date.now() + 15000;
                while (Date.now() < settleDeadline) {
                  const ready = await client.evaluate("document.readyState", landedTab.context).catch(() => null);
                  if (ready === "complete") break;
                  await wait(250, activeSignal);
                }
              }
              activeRootContext ??= dashboardContext;
            }
          }
        }

        if (!activeRootContext) {
          row.final_state = "connected";
          row.quit_reason = "no_matching_tab";
          return;
        }

        // A launch probe ends before any questionnaire inference or submission.
        if (launchOnlyContext) {
          const current = (await client.targets()).find(t => t.context === landedTab?.context);
          if (!current || !/^https?:/i.test(current.url)) {
            row.final_state = "quit_early";
            row.quit_reason = "launch_unconfirmed";
            return;
          }
          row.survey_url = sanitizeUrl(current.url);
          row.new_tab = current.context !== launchOnlyContext;
          row.final_state = "launched";
          return;
        }

        let hasLaunchedEvent = false;
        let hasSubmittedFinal = false;
        let dialogQuestionUrl = null;
        let awaitingProgressionPage = false;
        const recentActions = [];
        const activatedAdaptive = new Map();
        const adaptiveKey = c => `${c.sourceContextId || ""}|${c.selector || ""}|${c.label || ""}`;
        const applyActivatedAdaptive = (h) => {
          const seenKeys = new Set();
          for (const c of h?.controls || []) {
            if (!c?.adaptive) continue;
            const k = adaptiveKey(c);
            seenKeys.add(k);
            const active = activatedAdaptive.get(k);
            if (active) {
              if (c.visualKey && c.visualKey === active.baselineVisualKey) {
                activatedAdaptive.delete(k);
              } else if (c.visualKey === active.activeVisualKey) {
                c.selected = true;
              }
            }
          }
          for (const k of activatedAdaptive.keys()) {
            if (!seenKeys.has(k)) activatedAdaptive.delete(k);
          }
        };
        const remember = (control, outcome, meta = {}) => {
          const entry = {
            label: control.label,
            context: control.context,
            outcome,
            ...(meta.frame ? { frame: meta.frame } : {}),
            ...(meta.selectedBefore !== undefined ? { selectedBefore: meta.selectedBefore } : {}),
            ...(meta.selectedAfter !== undefined ? { selectedAfter: meta.selectedAfter } : {}),
            ...(meta.onScreenBefore !== undefined ? { onScreenBefore: meta.onScreenBefore } : {}),
            ...(meta.onScreenAfter !== undefined ? { onScreenAfter: meta.onScreenAfter } : {}),
            ...(meta.scrolled ? { scrolled: true } : {}),
          };
          recentActions.push(entry);
          if (recentActions.length > 8) recentActions.shift();
          emitSafe({ ...base, event: "interaction_result", ...entry });
        };
        if (lastLaunchControl && landedTab && landedTab.context !== dashboardContext) {
          remember(lastLaunchControl, "opened a new tab");
        }
        let pendingInteraction = null;
        let prevScroll = null;
        let prevAdaptiveSelected = [];
        let modelWaits = 0;
        let validationFeedback = null;

        for (let step = 0; step < maxPageSteps; step++) {
          activeSignal.throwIfAborted();

          // Wait briefly for dynamic hydration/settlement without getting stuck on ticking timers.
          await waitForSettlement({
            evaluate: (expr, o) => client.evaluate(expr, o?.contextId ?? activeRootContext),
            contextId: activeRootContext,
            maxWaitMs: paceActions ? 2500 : 300,
          }).catch(() => {});
          activeSignal.throwIfAborted();

          // One successful advance grants one bounded hydration window.
          // Poll the same tab without spending additional model/page steps.
          const freshLaunch = step === 0 && launchedFromDashboard && !!landedTab;
          const shellLimit = awaitingProgressionPage ? 20 : freshLaunch ? 5 : 0;
          let harvest, state, afterDialogQuestion;
          for (let poll = 0; ; poll++) {
            activeSignal.throwIfAborted();
            action("inspect", "form");
            harvest = await harvestTab(client, activeRootContext, {
              explore: true, signal: activeSignal, maxAttempts: poll === 0 ? 3 : 1,
            });
            if (!harvest) {
              row.final_state = "quit_early";
              row.quit_reason = "survey_tab_closed";
              return;
            }
            if (!row.survey_url && harvest.url) row.survey_url = sanitizeUrl(harvest.url);
            afterDialogQuestion = !!dialogQuestionUrl && harvest.url === dialogQuestionUrl;
            state = classifyPageState(harvest, { ...harvest, afterDialogQuestion });
            const emptyShell = ["unknown", "error_page", "interstitial"].includes(state.category) &&
              !visibleQuestionGroups(harvest).length && !extractActionControls(harvest).length &&
              (!harvest.nextButton || harvest.nextButton.disabled);
            if (!emptyShell && state.category !== "loading_interstitial") break;
            // Single-attempt rechecks share one budget even if the redirect
            // alternates between a blank document and a loading message.
            const pollLimit = emptyShell ? shellLimit : 12;
            if (poll >= pollLimit) {
              row.final_state = "quit_early";
              row.quit_reason = state.category;
              return;
            }
            await wait(emptyShell && freshLaunch ? 1000 : 1500, activeSignal);
          }
          awaitingProgressionPage = false;
          applyActivatedAdaptive(harvest);
          if (afterDialogQuestion && state.category === "interstitial") {
            hasSubmittedFinal = false;
            harvest = {
              ...harvest,
              bodyText: harvest.activeDialogs.map(d => d.text).join("\n"),
              controls: harvest.controls.filter(c => c.inDialog),
              questionGroups: visibleQuestionGroups(harvest),
            };
          }
          if (requiresImmediateStop(state)) {
            row.final_state = "quit_early";
            row.quit_reason = state.category;
            return;
          }
          if (state.category === "screenout_disqualification") {
            row.final_state = "quit_early";
            row.quit_reason = "screenout_disqualification";
            return;
          }
          if (state.category === "survey_complete") {
            if (!hasSubmittedFinal) {
              row.final_state = "quit_early";
              row.quit_reason = "unconfirmed_submission";
              return;
            }
            action("inspect", "submission_confirmation");
            row.completion_confirmed = true;
            row.final_state = "complete";
            row.submission_receipt = redact(String(harvest.bodyText || "").slice(0, 240));
            break;
          }
          if (state.category === "dashboard_return") {
            row.final_state = "quit_early";
            row.quit_reason = "dashboard_bounce";
            return;
          }

          let visibleGroups = visibleQuestionGroups(harvest);
          if (
            step === 0 &&
            launchedFromDashboard &&
            !landedTab &&
            isDashboardTabUrl(harvest.url, siteConfig) &&
            findLaunchControl(harvest, siteConfig) &&
            visibleGroups.every(g => beforeGroupIds.has(g.questionGroupId)) &&
            !(harvest.activeDialogs?.length > 0)
          ) {
            row.final_state = "quit_early";
            row.quit_reason = "dashboard_bounce";
            return;
          }
          for (const g of visibleGroups) seenQuestionIds.add(g.questionGroupId);
          row.questions_total = Math.max(row.questions_total, seenQuestionIds.size);

          if (pendingInteraction) {
            const prev = pendingInteraction;
            const adaptivePool = (harvest.controls || []).filter(c => c.adaptive && c.sourceContextId === prev.sourceContextId);
            let current = adaptivePool.find(c => c.selector === prev.selector && c.context === prev.context && c.label === prev.label);
            if (!current) {
              const bySel = adaptivePool.filter(c => c.selector === prev.selector && c.label === prev.label);
              if (bySel.length === 1) current = bySel[0];
            }
            if (!current && prev.context) {
              const byCtx = adaptivePool.filter(c => c.context === prev.context && c.label === prev.label);
              if (byCtx.length === 1) current = byCtx[0];
            }

            const prevKey = adaptiveKey(prev);
            let outcome;
            if (!current) {
              outcome = "layout changed";
            } else if (current.selected !== prev.selected) {
              outcome = current.selected ? "selected" : "deselected";
            } else if (current.visualKey && prev.visualKey && current.visualKey !== prev.visualKey) {
              const prevActive = activatedAdaptive.get(prevKey);
              if (prevActive && current.visualKey === prevActive.baselineVisualKey) {
                activatedAdaptive.delete(prevKey);
                current.selected = false;
                outcome = "deselected (visual style reverted)";
              } else {
                activatedAdaptive.set(prevKey, { baselineVisualKey: prev.visualKey, activeVisualKey: current.visualKey });
                current.selected = true;
                outcome = "selected (visual style changed)";
              }
            } else {
              outcome = "no selection change observed";
            }

            const lostEarlier = prevAdaptiveSelected.filter(old => {
              if (old.context && old.context === prev.context && adaptiveKey(old) !== prevKey) return false;
              const match = (harvest.controls || []).find(c => c.adaptive && c.sourceContextId === old.sourceContextId &&
                c.selector === old.selector && c.label === old.label);
              return match && !match.selected;
            });
            if (lostEarlier.length > 0 && current) {
              outcome += `; ${lostEarlier.length} earlier selection(s) lost`;
            }

            const scrolled = prevScroll != null && JSON.stringify(prevScroll) !== JSON.stringify(harvest.scroll ?? null);
            remember(prev, outcome, {
              frame: prev.sourceContextId,
              selectedBefore: Boolean(prev.selected),
              selectedAfter: current ? Boolean(current.selected) : null,
              onScreenBefore: prev.onScreen,
              onScreenAfter: current ? current.onScreen : null,
              scrolled,
            });
            if (outcome.startsWith("selected")) {
              row.questions_answered++;
              row.questions_total = Math.max(row.questions_total, row.questions_answered);
              row.time_to_first_answer ??= elapsed();
              progress("selection:" + row.questions_answered);
            }
            pendingInteraction = null;
          }
          harvest.recentActions = recentActions;
          const fallbackActionControls = visibleGroups.length === 0 ? extractActionControls(harvest) : [];
          if (!hasLaunchedEvent && (visibleGroups.length > 0 || harvest.nextButton || fallbackActionControls.length > 0)) {
            hasLaunchedEvent = true;
            emitSafe({ ...base, event: "launch", title: redact(String(harvest.title || "").slice(0, 120)) });
          }

          const formContextId = visibleGroups[0]?.sourceContextId || harvest.nextButton?.sourceContextId || activeRootContext;
          const scanBefore = await scanPageForUnanswered(client, formContextId).catch(() => null);
          const sigBefore = scanBefore?.sig || `${sanitizeUrl(harvest.url)}|${visibleGroups.map(g => g.questionGroupId).join(",")}`;
          const adaptiveSig = (harvest.controls || [])
            .filter(c => c.adaptive && c.selected)
            .map(c => `${c.sourceContextId || ""}|${c.selector || ""}|${c.label || ""}`)
            .sort()
            .join(",");
          const effectiveSig = adaptiveSig ? `${sigBefore}|adaptive:${adaptiveSig}` : sigBefore;
          progress(`${effectiveSig}:${row.questions_answered}`);

          const pageFeedback = state.category === "validation_error" || scanBefore?.errors?.length
            ? JSON.stringify({
              errors: scanBefore?.errors || [],
              textHit: scanBefore?.textHit || null,
              unansweredRadio: scanBefore?.unansweredRadio || [],
              emptyRequired: scanBefore?.emptyRequired || [],
            }) : null;
          const feedback = [validationFeedback, pageFeedback].filter(Boolean).join("\n");

          const gate = detectHumanInputGate(harvest, respondentProfile, { allowAutoConsent: allowConsent });
          let decision = null;
          let allowStepConsent = allowConsent;

          if (gate.required) {
            const gated = await handleHumanGate({ reason: gate.reason, detail: gate.detail, harvest, visibleGroups });
            if (!gated.handled) return;
            if (gated.harvest) {
              harvest = gated.harvest;
              visibleGroups = visibleQuestionGroups(harvest);
              for (const g of visibleGroups) seenQuestionIds.add(g.questionGroupId);
              row.questions_total = Math.max(row.questions_total, seenQuestionIds.size);
            }
            decision = gated.nextDecision;
            allowStepConsent ||= gated.allowStepConsent;
          }

          const aiHarvest = visibleGroups.length !== (harvest.questionGroups || []).filter(g => g && g.isVisible !== false).length
            ? { ...harvest, questionGroups: visibleGroups }
            : harvest;
          if (!decision) try {
            if (visibleGroups.length === 0 && ((harvest.nextButton && !harvest.nextButton.disabled) || fallbackActionControls.length > 0)) {
              // Pure interstitial or unknown launch screen — let AI verify and choose the confirm/proceed button.
              decision = await requestAiDecision({
                providerConfig,
                includeBirthDay: env[`SURVEY_SHARE_BIRTH_DAY_${port}`] === "1" &&
                  !siteConfig.isOverride && siteMatchesUrl(port, harvest.url, siteConfig),
                harvest: aiHarvest,
                pageState: state,
                respondentProfile,
                allowConsent: allowStepConsent,
                validationFeedback: feedback,
                launchMode: !harvest.nextButton,
                signal: activeSignal,
                timeoutMs: aiTimeoutMs,
                fetchFn: aiFetchFn,
                approvePayload,
              });
            } else if (visibleGroups.length > 0) {
              decision = await requestAiDecision({
                providerConfig,
                includeBirthDay: env[`SURVEY_SHARE_BIRTH_DAY_${port}`] === "1" &&
                  !siteConfig.isOverride && siteMatchesUrl(port, harvest.url, siteConfig),
                harvest: aiHarvest,
                pageState: state,
                respondentProfile,
                allowConsent: allowStepConsent,
                validationFeedback: feedback,
                signal: activeSignal,
                timeoutMs: aiTimeoutMs,
                fetchFn: aiFetchFn,
                approvePayload,
              });
            } else {
              row.final_state = "quit_early";
              row.quit_reason = state.category || "unknown_page";
              return;
            }
          } catch (err) {
            // A rejected typed answer (e.g. a non-numeric value for a numeric field)
            // is a model error, not a run error: feed it back and retry, bounded.
            if (!(err instanceof TypedAnswerError)) throw err;
            const key = `${sigBefore}:typed`;
            const n = (retryCounts.get(key) || 0) + 1;
            retryCounts.set(key, n);
            if (n > 2) {
              row.stuck_question_index = row.questions_answered + 1;
              row.final_state = "stuck_loop";
              row.quit_reason = "F3";
              return;
            }
            emitSafe({ ...base, event: "reasoning_retry", attempt: n, reason: "invalid_typed_answer" });
            validationFeedback = err.feedback;
            continue;
          }

          activeSignal.throwIfAborted();

          if (decision.action !== "wait") modelWaits = 0;
          if (decision.action === "stop_challenge") {
            row.final_state = "quit_early";
            row.quit_reason = "challenge";
            return;
          }
          if (decision.action === "stop_auth") {
            row.final_state = "quit_early";
            row.quit_reason = "authentication_required";
            return;
          }
          if (decision.action === "stop_screenout") {
            row.final_state = "quit_early";
            row.quit_reason = "screenout_disqualification";
            return;
          }
          if (decision.action === "stop_complete") {
            // A model verdict alone is not a receipt.
            row.final_state = "quit_early";
            row.quit_reason = "unconfirmed_submission";
            return;
          }
          if (decision.action === "wait") {
            if (modelWaits++ < 5) {
              await wait(1000, activeSignal);
              continue;
            }
            row.final_state = "quit_early";
            row.quit_reason = "interstitial_wait_timeout";
            return;
          }

          if (decision.action === "request_human_input" || decision.requires_human_input) {
            const gated = await handleHumanGate({
              reason: decision.human_input_reason || "unknown_information",
              detail: decision.detail || decision.page_understanding,
              harvest,
              visibleGroups,
            });
            if (!gated.handled) return;
            if (gated.harvest) {
              harvest = gated.harvest;
              visibleGroups = visibleQuestionGroups(harvest);
              for (const g of visibleGroups) seenQuestionIds.add(g.questionGroupId);
              row.questions_total = Math.max(row.questions_total, seenQuestionIds.size);
            }
            if (!gated.nextDecision) {
              allowStepConsent ||= gated.allowStepConsent;
              continue;
            }
            decision = gated.nextDecision;
          }

          const finishStuckLoop = async () => {
            emitSafe({ ...base, event: "local_reinspection" });
            const reinspected = await harvestTab(client, activeRootContext, { explore: true, signal: activeSignal, maxAttempts: 1 });
            const reState = reinspected ? classifyPageState(reinspected, reinspected) : null;
            if (hasSubmittedFinal && reState?.category === "survey_complete") {
              row.completion_confirmed = true;
              row.final_state = "complete";
              row.submission_receipt = redact(String(reinspected.bodyText || "").slice(0, 240));
              return "complete";
            }
            if (reState?.category === "screenout_disqualification" || requiresImmediateStop(reState)) {
              row.final_state = "quit_early";
              row.quit_reason = reState.category;
              return "quit";
            }

            const shotPath = path.join(paths.logs, `${port}_${runId}_stuck.png`);
            try {
              fs.mkdirSync(paths.logs, { recursive: true });
              action("inspect", "diagnostic");
              const b64 = await client.screenshot(activeRootContext);
              if (b64) {
                fs.writeFileSync(shotPath, Buffer.from(b64, "base64"), { mode: 0o600 });
                row.stuck_screenshot = shotPath;
              }
            } catch {}
            row.stuck_question_index = row.questions_answered + 1;
            row.final_state = "stuck_loop";
            row.quit_reason = "F3";
            return "stuck";
          };

          // Execute and independently verify every intended answer control.
          let answersChangedInStep = 0;
          let verifyRetryNeeded = false;
          for (const { questionGroupId, answer } of decision.answers || []) {
            activeSignal.throwIfAborted();
            const group = visibleGroups.find(g => g.questionGroupId === questionGroupId);
            if (!group) throw new Error(`Missing target group: ${questionGroupId}`);
            if (answerMatchesState(group, answer)) continue;

            const targetId = group.selector || group.control?.selector || group.options?.[0]?.selector || group.questionGroupId;
            action("answer", targetId);

            const execRes = await executeTypedAnswer(client, group, answer, {
              context: resolveTarget(group, { contextId: activeRootContext }).contextId,
              signal: activeSignal,
              preferKeyboardTyping: true,
              sleepFn: ms => wait(paceActions ? ms : Math.min(ms, 10), activeSignal),
              ...(paceActions ? {} : { stepDelayMs: 0, dwellMs: 0, holdMs: 0, settleMs: 10, jitterFactor: 0 }),
            });
            if (!execRes?.verified) {
              // Browser errors can contain stack traces and local paths.
              validationFeedback = "Answer verification failed. Recheck the incomplete controls.";
              if (execRes?.reason === "verification_failed:browser_validation") {
                // Change handlers can tighten the field bounds while typing.
                const fresh = execRes.harvested?.questionGroups?.find(g => g.questionGroupId === questionGroupId);
                validationFeedback = typedAnswerFeedback("browser_validation", fresh || group, `Q${visibleGroups.indexOf(group) + 1}`);
              }
              const vCount = (retryCounts.get(`${sigBefore}:verify`) || 0) + 1;
              retryCounts.set(`${sigBefore}:verify`, vCount);
              if (vCount <= 2) {
                emitSafe({ ...base, event: "reasoning_retry", attempt: vCount, reason: "answer_verification_failed" });
                verifyRetryNeeded = true;
                break;
              }
              const outcome = await finishStuckLoop();
              if (outcome === "complete") return;
              return;
            }
            answersChangedInStep++;
            row.time_to_first_answer ??= elapsed();
            row.questions_answered++;
            progress(`${sigBefore}:${row.questions_answered}`);
          }
          if (verifyRetryNeeded) continue;

          validationFeedback = null;

          // Re-harvest before advancing to detect dependent questions or refreshed Next buttons.
          let postHarvest = await harvestTab(client, activeRootContext, { explore: true, signal: activeSignal, maxAttempts: 2 });
          if (!postHarvest) {
            row.final_state = "quit_early";
            row.quit_reason = "survey_tab_closed";
            return;
          }
          applyActivatedAdaptive(postHarvest);
          // Framework validation may enable Continue asynchronously after a choice.
          // Recheck the live form without replaying the answer or clicking stale coordinates.
          if (answersChangedInStep && decision.action === "answer_and_advance") {
            for (const delay of [120, 250, 500, 900]) {
              if (postHarvest.url !== harvest.url || !postHarvest.nextButton?.disabled ||
                  classifyPageState(postHarvest, postHarvest).stop) break;
              await wait(delay, activeSignal);
              postHarvest = await harvestTab(client, activeRootContext, { explore: true, signal: activeSignal, maxAttempts: 1 });
              if (!postHarvest) break;
            }
          }
          if (!postHarvest) continue;
          const postState = classifyPageState(postHarvest, postHarvest);
          if (requiresImmediateStop(postState)) {
            row.final_state = "quit_early";
            row.quit_reason = postState.category;
            return;
          }
          if (postHarvest.url !== harvest.url ||
              ["survey_complete", "screenout_disqualification", "dashboard_return"].includes(postState.category)) continue;
          const postGroups = visibleQuestionGroups(postHarvest);
          if (decision.action === "answer_only") {
            continue;
          }

          const nextBtn = decision.action === "click_control"
            ? resolveHarvestControl(postHarvest, decision.control)
            : (postHarvest.nextButton || (decision.action === "advance" && fallbackActionControls.length === 1
                ? resolveHarvestControl(postHarvest, fallbackActionControls[0])
                : null));
          if (!nextBtn && decision.control?.adaptive) {
            remember(decision.control, "target changed before click, choose from the new layout");
            continue;
          }
          if (!nextBtn || nextBtn.disabled) {
            // A redirect chain can leave the page without a forward button while
            // navigation is in flight. Give it a bounded grace instead of quitting
            // on the intermediate shell; the main loop re-harvests after.
            let redirectInFlight = false;
            for (const delay of [400, 800, 1200, 1600, 2000]) {
              await wait(delay, activeSignal);
              const probe = await harvestTab(client, activeRootContext, { signal: activeSignal, maxAttempts: 1 }).catch(() => null);
              if (!probe) break;
              if (probe.url !== harvest.url) { redirectInFlight = true; break; }
            }
            if (!redirectInFlight) {
              row.final_state = "quit_early";
              row.quit_reason = "next_missing_or_disabled";
              return;
            }
            continue;
          }

          const nextCtx = nextBtn.sourceContextId || activeRootContext;
          const isFinal = isFinalSubmitButton(nextBtn, postHarvest);
          if (isFinal && !await authorizeSubmission(postHarvest, activeRootContext, nextCtx, postGroups)) return;

          const submitKey = JSON.stringify([nextCtx, effectiveSig, nextBtn.selector || nextBtn.label]);
          if (isFinal && submittedFinalSignatures.has(submitKey)) {
            row.final_state = "stuck_loop";
            row.quit_reason = "duplicate_submission_prevented";
            return;
          }

          const blindCount = blindClickCounts.get(submitKey) || 0;
          if (blindCount >= 2) {
            const outcome = await finishStuckLoop();
            if (outcome === "complete") break;
            return;
          }

          let target = nextBtn;
          if (nextBtn.adaptive) {
            const args = [nextBtn.selector, nextBtn.label].map(v => JSON.stringify(v)).join(",");
            action("inspect", nextBtn.selector || nextBtn.label || "Continue");
            target = await client.evaluate(`(${interactionPoint.toString()})(${args})`, nextCtx);
            if (!target) {
              remember(nextBtn, "target covered or unavailable, no click performed", {
                frame: nextCtx,
                onScreenBefore: nextBtn.onScreen,
              });
              continue;
            }
          }
          blindClickCounts.set(submitKey, blindCount + 1);
          if (isFinal) {
            submittedFinalSignatures.add(submitKey);
            hasSubmittedFinal = true;
          }

          const beforeClickIds = new Set((await client.targets()).map(t => t.context));
          prevScroll = postHarvest.scroll ?? null;
          prevAdaptiveSelected = (postHarvest.controls || []).filter(c => c.adaptive && c.selected);
          action("click", nextBtn.selector || nextBtn.label || "Continue");
          await stealthClick(client, target, {
            context: nextCtx,
            signal: activeSignal,
            ...(paceActions ? {} : { stepDelayMs: 0, dwellMs: 0, holdMs: 0, settleMs: 0 }),
          });

          const transition = await waitPageTransition(client, activeRootContext, nextCtx, sigBefore, postHarvest.url, activeSignal, wait, beforeClickIds, siteConfig, {
            hadValidationBefore: state.category === "validation_error" || Boolean(scanBefore?.errors?.length || scanBefore?.textHit),
            controlSelector: nextBtn.selector || null,
          });
          dialogQuestionUrl = !transition.popup && nextBtn.inDialog && postGroups.length &&
            isDashboardTabUrl(postHarvest.url, siteConfig) ? postHarvest.url : null;
          if (transition.popup) {
            activeRootContext = transition.popup.context;
          }
          if (nextBtn.adaptive && !transition.popup && (!transition.currentUrl || transition.currentUrl === postHarvest.url)) {
            pendingInteraction = nextBtn;
            continue;
          }
          if (transition.transitioned) {
            recentActions.length = 0;
            if (transition.popup) remember(nextBtn, "opened a new tab");
            awaitingProgressionPage = true;
            row.progressions++;
            progress(`${transition.scan?.sig || transition.currentUrl || step}`);
            emitSafe({ ...base, event: "progress", step, progressions: row.progressions, questions_answered: row.questions_answered });
            continue;
          }

          remember(nextBtn, transition.validationHold ? "validation error shown; page did not advance — check missing fields" : "clicked; page did not advance — verify all fields", { frame: nextCtx });
          // Bounded recovery when page did not change: max 2 reasoning retries + 1 local reinspection.
          const retries = (retryCounts.get(effectiveSig) || 0) + 1;
          retryCounts.set(effectiveSig, retries);
          if (retries <= 2) {
            emitSafe({ ...base, event: "reasoning_retry", attempt: retries });
            validationFeedback = "Previous Continue click did not advance the page; verify all fields.";
            continue;
          }

          const outcome = await finishStuckLoop();
          if (outcome === "complete") break;
          return;
        }

        if (!row.completion_confirmed) {
          if (row.final_state === "partial") {
            row.final_state = "quit_early";
            row.quit_reason = "max_page_steps_exceeded";
          }
          return;
        }

        // Independent completion marker emission (deduplicated by runId).
        row.marker = emitSurveyCompletedMarker(port, { runId, simulated, inboxDir });
        emitSafe({ ...base, event: "survey_complete", marker: row.marker });

        // Separate balance verification (completion alone never establishes credit).
        let closing = await readPortalBalance();
        if (siteConfig.dashboard) {
          const tabsAfter = (await client.targets()).filter(t => !t.parent && isPageContext(t));
          const dashTab = tabsAfter.find(t => siteMatchesUrl(port, t.url, siteConfig) && isDashboardTabUrl(t.url, siteConfig));
          const needsRefresh = !closing || (opening && closing.balance_raw === opening.balance_raw);
          if (needsRefresh) {
            const refreshCtx = dashTab ? dashTab.context : activeRootContext;
            await client.navigate(siteConfig.dashboard, refreshCtx).catch(() => {});
            await wait(300, activeSignal);
            closing = await readPortalBalance();
          }
          // Portals that credit asynchronously may lag the receipt page. Poll a
          // bounded extra 2 x 10s before leaving credit_verified false.
          for (let poll = 0; poll < 2 && opening && closing && closing.balance_raw === opening.balance_raw; poll++) {
            await wait(10000, activeSignal);
            closing = await readPortalBalance();
          }
        }

        if (closing) {
          row.closing_balance_usd = closing.balance_usd;
          const sameDayDelta = opening
            ? (closing.date === opening.date ? closing.earned_today_raw - opening.earned_today_raw : closing.earned_today_raw)
            : closing.earned_today_raw;
          if (!closing.review_required && Number.isFinite(sameDayDelta) && sameDayDelta > 0 && opening) {
            row.credit_verified = true;
            row.credit_usd = Number((closing.balance_usd - opening.balance_usd).toFixed(2));
          } else {
            row.credit_verified = false;
            row.credit_usd = null;
          }
          row.target_reached = hasVerifiedTarget(port, {
            targetUsd,
            simulated,
            inboxDir,
            processedDir,
            reportsDir: paths.reports,
            rates,
          });
          emitSafe({
            ...base,
            event: "balance",
            opening: opening?.balance_raw ?? null,
            closing: closing.balance_raw,
            verified: row.credit_verified,
          });
        } else {
          row.credit_verified = false;
          row.credit_usd = null;
          emitSafe({ ...base, event: "credit_pending", reason: "balance_unavailable" });
        }
      } finally {
        activeSignal.removeEventListener("abort", disconnect);
      }
    }, { signal, emit: e => emitSafe({ ...base, ...e }) });
  } catch (err) {
    const msg = String(err?.message || err);
    if (row.completion_confirmed) {
      row.final_state = "complete";
      row.credit_verified = false;
      row.credit_usd = null;
    } else if (["shutdown", "timeout", "stall", "deadline"].includes(msg) || signal?.aborted) {
      row.final_state = "quit_early";
      row.quit_reason = signal?.aborted ? (signal.reason?.message || "shutdown") : msg;
    } else if (err?.code === "quota_exhausted") {
      row.final_state = "quit_early";
      row.quit_reason = "quota_exhausted";
    } else if (failureReason === "connection_failed" || failureReason === "viewer_unavailable") {
      row.final_state = failureState;
      row.quit_reason = failureReason;
    } else {
      row.final_state = "crashed";
      row.quit_reason = redact(msg).slice(0, 200);
    }
  } finally {
    await client?.close().catch(() => {});
    row.total_time = elapsed();
    row.time_to_first_answer = row.time_to_first_answer ?? null;
    row.avg_time_per_question = row.questions_answered ? row.total_time / row.questions_answered : null;
    emitSafe(row);
  }

  return row;
}
