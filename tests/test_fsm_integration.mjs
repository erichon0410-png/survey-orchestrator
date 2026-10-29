import test from "node:test";
import assert from "node:assert/strict";
import { SurveyOrchestratorFSM, STATES, EVENTS } from "../scripts/orchestrator_fsm.mjs";
import { isPortalDomain, isSurveyTarget, selectSurveyTarget } from "../scripts/system1_runner.mjs";
import { PortalManager } from "../scripts/portal_manager.mjs";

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
