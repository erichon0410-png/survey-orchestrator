import test from "node:test";
import assert from "node:assert/strict";
import { dispatchFSMAction } from "../scripts/autonomous_survey_loop.mjs";
import { SurveyOrchestratorFSM, STATES, EVENTS } from "../scripts/orchestrator_fsm.mjs";
import { PortalManager } from "../scripts/portal_manager.mjs";

test("live dispatcher drives a survey through launch, solve, settle, and back to dashboard", async () => {
  const fsm = new SurveyOrchestratorFSM({ targetSb: 5000 });
  const portalManager = new PortalManager();
  fsm.transition(EVENTS.PREFLIGHT_OK);
  fsm.transition(EVENTS.AUTH_CONFIRMED, { balanceSb: 4200 });
  const events = [];
  const controls = [{ id: "survey-1", text: "Earn 100 SB 5 min", className: "survey-card" }];

  await dispatchFSMAction({ fsm, portalManager, snapshot: { currentBalanceSb: 4200, controls }, handlers: {
    launch: async survey => { events.push(["launch", survey.id]); return { launched: true }; },
  }});
  assert.equal(fsm.currentState, STATES.SURVEY_LAUNCHING);
  assert.deepEqual(events, [["launch", "survey-1"]]);

  await dispatchFSMAction({ fsm, portalManager, snapshot: { currentBalanceSb: 4200, surveyOpen: true }, handlers: {
    waitForSurvey: async () => true,
  }});
  assert.equal(fsm.currentState, STATES.SURVEY_SOLVING);

  await dispatchFSMAction({ fsm, portalManager, snapshot: { currentBalanceSb: 4200 }, handlers: {
    solve: async () => ({ completed: true }),
  }});
  assert.equal(fsm.currentState, STATES.SURVEY_SETTLING);

  await dispatchFSMAction({ fsm, portalManager, snapshot: { currentBalanceSb: 4300 }, handlers: {
    settle: async () => 4300,
  }});
  assert.equal(fsm.currentState, STATES.PORTAL_DASHBOARD);
  assert.deepEqual(fsm.history.map(entry => entry.event), [
    EVENTS.PREFLIGHT_OK, EVENTS.AUTH_CONFIRMED, EVENTS.SURVEY_CLICKED,
    EVENTS.SURVEY_OPENED, EVENTS.SURVEY_COMPLETED, EVENTS.SETTLEMENT_DONE,
  ]);
});

test("live dispatcher stops at target and transitions fatal errors to terminal", async () => {
  const targetFsm = new SurveyOrchestratorFSM({ targetSb: 5000 });
  targetFsm.transition(EVENTS.PREFLIGHT_OK);
  targetFsm.transition(EVENTS.AUTH_CONFIRMED, { balanceSb: 5000 });
  const stopped = await dispatchFSMAction({ fsm: targetFsm, portalManager: new PortalManager(), snapshot: { currentBalanceSb: 5000 } });
  assert.equal(stopped.action, "STOP_TARGET_REACHED");
  assert.equal(targetFsm.currentState, STATES.PORTAL_DASHBOARD);

  const fatalFsm = new SurveyOrchestratorFSM();
  fatalFsm.transition(EVENTS.PREFLIGHT_OK);
  fatalFsm.transition(EVENTS.AUTH_CONFIRMED, { balanceSb: 1 });
  const fatal = await dispatchFSMAction({ fsm: fatalFsm, portalManager: new PortalManager(), snapshot: { currentBalanceSb: 1 }, error: new Error("boom") });
  assert.equal(fatal.action, "FATAL_ERROR");
  assert.equal(fatalFsm.currentState, STATES.TERMINAL);
});
