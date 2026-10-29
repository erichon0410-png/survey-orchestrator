import test from "node:test";
import assert from "node:assert/strict";
import { SurveyOrchestratorFSM, STATES, EVENTS } from "../scripts/orchestrator_fsm.mjs";

test("FSM initial state is PREFLIGHT", () => {
  const fsm = new SurveyOrchestratorFSM();
  assert.equal(fsm.currentState, STATES.PREFLIGHT);
});

test("FSM transitions PREFLIGHT -> AUTH_GATE on preflight success", () => {
  const fsm = new SurveyOrchestratorFSM();
  fsm.transition(EVENTS.PREFLIGHT_OK);
  assert.equal(fsm.currentState, STATES.AUTH_GATE);
});

test("FSM transitions AUTH_GATE -> PORTAL_DASHBOARD when logged in", () => {
  const fsm = new SurveyOrchestratorFSM();
  fsm.transition(EVENTS.PREFLIGHT_OK);
  fsm.transition(EVENTS.AUTH_CONFIRMED, { balanceSb: 2521 });
  assert.equal(fsm.currentState, STATES.PORTAL_DASHBOARD);
});

test("FSM transitions PORTAL_DASHBOARD -> SURVEY_LAUNCHING -> SURVEY_SOLVING when survey opens", () => {
  const fsm = new SurveyOrchestratorFSM();
  fsm.transition(EVENTS.PREFLIGHT_OK);
  fsm.transition(EVENTS.AUTH_CONFIRMED);
  fsm.transition(EVENTS.SURVEY_CLICKED, { surveyId: "123" });
  assert.equal(fsm.currentState, STATES.SURVEY_LAUNCHING);
  
  fsm.transition(EVENTS.SURVEY_OPENED, { url: "https://surveys.prodege.com/s/123" });
  assert.equal(fsm.currentState, STATES.SURVEY_SOLVING);
});

test("FSM transitions SURVEY_SOLVING -> SURVEY_SETTLING on completion or bounce", () => {
  const fsm = new SurveyOrchestratorFSM();
  fsm.transition(EVENTS.PREFLIGHT_OK);
  fsm.transition(EVENTS.AUTH_CONFIRMED);
  fsm.transition(EVENTS.SURVEY_CLICKED);
  fsm.transition(EVENTS.SURVEY_OPENED);
  
  fsm.transition(EVENTS.SURVEY_COMPLETED, { outcome: "screenout" });
  assert.equal(fsm.currentState, STATES.SURVEY_SETTLING);
  
  fsm.transition(EVENTS.SETTLEMENT_DONE, { newBalanceSb: 2522 });
  assert.equal(fsm.currentState, STATES.PORTAL_DASHBOARD);
});

test("FSM getNextAction returns LAUNCH_SURVEY on PORTAL_DASHBOARD when below target", () => {
  const fsm = new SurveyOrchestratorFSM({ targetSb: 5000 });
  fsm.transition(EVENTS.PREFLIGHT_OK);
  fsm.transition(EVENTS.AUTH_CONFIRMED, { balanceSb: 2521 });
  
  const next = fsm.getNextAction({
    portalState: "DASHBOARD",
    currentBalanceSb: 2521,
    availableSurveys: [{ id: "s1", payoutSb: 100, rate: 10 }],
  });
  assert.equal(next.action, "LAUNCH_SURVEY");
  assert.equal(next.survey?.id, "s1");
});

test("FSM getNextAction returns STOP_TARGET_REACHED when balance meets target", () => {
  const fsm = new SurveyOrchestratorFSM({ targetSb: 5000 });
  fsm.transition(EVENTS.PREFLIGHT_OK);
  fsm.transition(EVENTS.AUTH_CONFIRMED, { balanceSb: 5020 });
  
  const next = fsm.getNextAction({
    portalState: "DASHBOARD",
    currentBalanceSb: 5020,
    availableSurveys: [{ id: "s1", payoutSb: 100, rate: 10 }],
  });
  assert.equal(next.action, "STOP_TARGET_REACHED");
});
