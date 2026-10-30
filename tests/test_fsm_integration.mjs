import test from "node:test";
import assert from "node:assert/strict";
import { SurveyOrchestratorFSM, STATES, EVENTS } from "../scripts/orchestrator_fsm.mjs";
import { isPortalDomain, isSurveyTarget, selectSurveyTarget } from "../scripts/system1_runner.mjs";
import { PortalManager } from "../scripts/portal_manager.mjs";
import { dispatchFSMAction } from "../scripts/autonomous_survey_loop.mjs";

test("Integration check: dashboard state does not trigger fastpath answering", async () => {
  const targets = [{ id: "t1", url: "https://www.swagbucks.com/home" }];
  const surveyTarget = selectSurveyTarget(targets, { strict: true });
  assert.equal(surveyTarget, null, "strict survey target selection excludes portal dashboard");

  const pm = new PortalManager();
  const portalState = pm.classifyPortalState({
    url: targets[0].url,
    bodyText: "Answer Surveys and Earn 2,521 SB",
  });
  assert.equal(portalState, "DASHBOARD");

  const fsm = new SurveyOrchestratorFSM({ targetSb: 5000 });
  fsm.transition(EVENTS.PREFLIGHT_OK);
  fsm.transition(EVENTS.AUTH_CONFIRMED, { balanceSb: 2521 });
  assert.equal(fsm.currentState, STATES.PORTAL_DASHBOARD);

  const mockControls = [
    { text: "Earn 100 SB 5 min", className: "survey-card", role: "button", id: "card_1" },
  ];
  const surveys = pm.extractAvailableSurveys(mockControls);
  assert.equal(surveys.length, 1);

  const next = fsm.getNextAction({
    portalState,
    currentBalanceSb: 2521,
    availableSurveys: surveys,
  });
  assert.equal(next.action, "LAUNCH_SURVEY");
  assert.equal(next.survey.id, "card_1");
});

test("Integration check: transition to survey active when external URL opens", async () => {
  const fsm = new SurveyOrchestratorFSM({ targetSb: 5000 });
  fsm.transition(EVENTS.PREFLIGHT_OK);
  fsm.transition(EVENTS.AUTH_CONFIRMED, { balanceSb: 2521 });
  fsm.transition(EVENTS.SURVEY_CLICKED, { surveyId: "card_1" });

  const targets = [
    { id: "t1", url: "https://www.swagbucks.com/home" },
    { id: "t2", url: "https://surveys.prodege.com/s/98765" },
  ];
  const activeSurvey = selectSurveyTarget(targets, { strict: true });
  assert.ok(activeSurvey);
  assert.equal(activeSurvey.id, "t2");
  assert.equal(isSurveyTarget(activeSurvey), true);

  fsm.transition(EVENTS.SURVEY_OPENED, { url: activeSurvey.url });
  assert.equal(fsm.currentState, STATES.SURVEY_SOLVING);

  const next = fsm.getNextAction({});
  assert.equal(next.action, "SOLVE_QUESTIONNAIRE");
});

test("Integration check: dispatchFSMAction executes full state transitions", async () => {
  const fsm = new SurveyOrchestratorFSM({ targetSb: 5000 });
  const pm = new PortalManager();

  // 1. Preflight
  const preflightRes = await dispatchFSMAction({
    fsm,
    portalManager: pm,
    handlers: { preflight: async () => ({ ok: true }) },
  });
  assert.equal(preflightRes.action, "RUN_PREFLIGHT");
  assert.equal(fsm.currentState, STATES.AUTH_GATE);

  // 2. Auth check
  const authRes = await dispatchFSMAction({
    fsm,
    portalManager: pm,
    handlers: { checkLogin: async () => ({ loggedIn: true, balanceSb: 2500 }) },
  });
  assert.equal(authRes.action, "CHECK_LOGIN");
  assert.equal(fsm.currentState, STATES.PORTAL_DASHBOARD);

  // 3. Launch survey from dashboard
  const launchRes = await dispatchFSMAction({
    fsm,
    portalManager: pm,
    snapshot: { currentBalanceSb: 2500, controls: [{ className: "survey-card", text: "100 SB 5 min", role: "button" }] },
    handlers: { launch: async () => ({ launched: true }) },
  });
  assert.equal(launchRes.action, "LAUNCH_SURVEY");
  assert.equal(fsm.currentState, STATES.SURVEY_LAUNCHING);

  // 4. Survey opened
  const waitRes = await dispatchFSMAction({
    fsm,
    portalManager: pm,
    snapshot: { url: "https://survey.example.com" },
    handlers: { waitForSurvey: async () => ({ url: "https://survey.example.com" }) },
  });
  assert.equal(waitRes.action, "WAIT_FOR_SURVEY_LOAD");
  assert.equal(fsm.currentState, STATES.SURVEY_SOLVING);

  // 5. Solve questionnaire step
  const solveRes = await dispatchFSMAction({
    fsm,
    portalManager: pm,
    handlers: { solve: async () => ({ completed: true, questionsAnswered: 5 }) },
  });
  assert.equal(solveRes.action, "SOLVE_QUESTIONNAIRE");
  assert.equal(fsm.currentState, STATES.SURVEY_SETTLING);

  // 6. Settle balance
  const settleRes = await dispatchFSMAction({
    fsm,
    portalManager: pm,
    handlers: { settle: async () => 2600 },
  });
  assert.equal(settleRes.action, "SETTLE_BALANCE");
  assert.equal(fsm.currentState, STATES.PORTAL_DASHBOARD);
  assert.equal(fsm.currentBalanceSb, 2600);
});
