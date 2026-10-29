import test from "node:test";
import assert from "node:assert/strict";
import { isPortalDomain, isSurveyTarget, selectSurveyTarget } from "../scripts/system1_runner.mjs";

test("isPortalDomain recognizes all Swagbucks and SurveyJunkie routes as portal", () => {
  assert.equal(isPortalDomain("https://www.swagbucks.com/home"), true);
  assert.equal(isPortalDomain("https://www.swagbucks.com/surveys"), true);
  assert.equal(isPortalDomain("https://www.swagbucks.com/dashboard/"), true);
  assert.equal(isPortalDomain("https://swagbucks.com/"), true);
  assert.equal(isPortalDomain("https://www.swagbucks.com/profile?tab=settings"), true);
  assert.equal(isPortalDomain("https://www.surveyjunkie.com/home"), true);
});

test("isPortalDomain returns false for external survey routers and providers", () => {
  assert.equal(isPortalDomain("https://surveys.prodege.com/s/12345"), false);
  assert.equal(isPortalDomain("https://iad1.qualtrics.com/jfe/form/SV_abc123"), false);
  assert.equal(isPortalDomain("https://survey.decipherinc.com/survey/selfserve/9d3/2301"), false);
  assert.equal(isPortalDomain("https://samplicio.us/router/start"), false);
});

test("isSurveyTarget rejects portal routes but accepts external surveys", () => {
  assert.equal(isSurveyTarget({ url: "https://www.swagbucks.com/home" }), false);
  assert.equal(isSurveyTarget({ url: "https://www.swagbucks.com/surveys" }), false);
  assert.equal(isSurveyTarget({ url: "https://surveys.prodege.com/s/98765" }), true);
  assert.equal(isSurveyTarget({ url: "https://www.swagbucks.com/prescreener/survey-1" }), true);
});

test("selectSurveyTarget never picks a Swagbucks portal URL when strict mode is active", () => {
  const targets = [
    { id: "ctx-1", type: "page", url: "https://www.swagbucks.com/home" },
  ];
  const selected = selectSurveyTarget(targets, { strict: true });
  assert.equal(selected, null, "Should return null when only portal dashboard is open");
});

test("selectSurveyTarget picks external survey page over portal dashboard", () => {
  const targets = [
    { id: "ctx-1", type: "page", url: "https://www.swagbucks.com/home" },
    { id: "ctx-2", type: "page", url: "https://surveys.prodege.com/s/98765" },
  ];
  const selected = selectSurveyTarget(targets);
  assert.equal(selected?.id, "ctx-2");
  assert.equal(selected?.url, "https://surveys.prodege.com/s/98765");
});
