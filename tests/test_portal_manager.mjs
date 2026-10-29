import test from "node:test";
import assert from "node:assert/strict";
import { PortalManager } from "../scripts/portal_manager.mjs";

test("PortalManager.classifyPortalState identifies logged-in dashboard", () => {
  const pm = new PortalManager();
  const state = pm.classifyPortalState({
    url: "https://www.swagbucks.com/home",
    bodyText: "Answer Surveys and Earn 2,521 SB Daily Bonus",
  });
  assert.equal(state, "DASHBOARD");
});

test("PortalManager.classifyPortalState identifies login wall", () => {
  const pm = new PortalManager();
  const state = pm.classifyPortalState({
    url: "https://www.swagbucks.com/",
    bodyText: "Sign in with Google Continue with Google Agree to Terms",
  });
  assert.equal(state, "LOGGED_OUT");
});

test("PortalManager.classifyPortalState identifies modal open", () => {
  const pm = new PortalManager();
  const state = pm.classifyPortalState({
    url: "https://www.swagbucks.com/home",
    bodyText: "Start Survey Modal You are about to enter a 10 min survey",
    hasModal: true,
  });
  assert.equal(state, "SURVEY_MODAL");
});

test("PortalManager.extractAvailableSurveys parses survey cards and ranks by highest SB/minute", () => {
  const pm = new PortalManager();
  const mockControls = [
    { text: "Earn 50 SB 5 min", className: "survey-card", x: 200, y: 300, w: 150, h: 80, role: "button" },
    { text: "Earn 150 SB 10 min", className: "survey-card", x: 400, y: 300, w: 150, h: 80, role: "button" },
    { text: "Earn 25 SB 15 min", className: "survey-card", x: 600, y: 300, w: 150, h: 80, role: "button" },
  ];
  const surveys = pm.extractAvailableSurveys(mockControls);
  assert.equal(surveys.length, 3);
  const best = pm.selectBestSurvey(surveys);
  assert.equal(best.payoutSb, 150); // 15 SB/min > 10 SB/min > 1.6 SB/min
  assert.equal(best.estimatedMinutes, 10);
});
