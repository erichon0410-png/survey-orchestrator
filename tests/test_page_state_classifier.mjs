import { describe, it } from "node:test";
import assert from "node:assert";
import { classifyPageState } from "../scripts/page_state_classifier.mjs";

describe("page_state_classifier", () => {
  it("classifies active questionnaire by control presence", () => {
    const harvest = { controls: [{ role: "radio" }, { role: "checkbox" }], diagnostics: { nativeFieldCount: 2 } };
    const state = classifyPageState(harvest, { url: "https://any-host.com/survey", title: "Survey" });
    assert.strictEqual(state.category, "active_questionnaire");
  });

  it("classifies dashboard return by absence of questionnaire + presence of launch cards", () => {
    const harvest = { controls: [{ role: "link", label: "Start Survey" }], diagnostics: { nativeFieldCount: 0 } };
    const state = classifyPageState(harvest, { url: "https://any-host.com/surveys", title: "Surveys" });
    assert.strictEqual(state.category, "dashboard_return");
  });

  it("classifies screenout by disqualification text without form", () => {
    const harvest = { controls: [], diagnostics: { nativeFieldCount: 0 } };
    const state = classifyPageState(harvest, { url: "https://provider.com/r/xyz", title: "", bodyText: "You are not eligible for this survey." });
    assert.strictEqual(state.category, "screenout_disqualification");
  });

  it("classifies loading when readyState is incomplete and no controls", () => {
    const harvest = { controls: [], diagnostics: { nativeFieldCount: 0, readyState: "interactive" } };
    const state = classifyPageState(harvest, { url: "https://x.com/q", title: "" });
    assert.strictEqual(state.category, "loading_interstitial");
  });

  it("returns unknown for unclassifiable pages", () => {
    const harvest = { controls: [{ role: "button" }], diagnostics: { nativeFieldCount: 0 } };
    const state = classifyPageState(harvest, { url: "https://x.com/weird", title: "Something" });
    assert.strictEqual(state.category, "unknown");
  });

  it("does NOT use hostname for classification", () => {
    const harvest = { controls: [{ role: "radio" }], diagnostics: { nativeFieldCount: 1 } };
    const a = classifyPageState(harvest, { url: "https://swagbucks.com/surveys", title: "" });
    const b = classifyPageState(harvest, { url: "https://totally-different.com/q", title: "" });
    assert.strictEqual(a.category, b.category);
  });

  it("does not classify a dashboard search textbox as a questionnaire", () => {
    const state = classifyPageState({ controls: [{ role: "textbox", label: "Search surveys" }], diagnostics: { nativeFieldCount: 1 } }, { title: "Surveys" });
    assert.notEqual(state.category, "active_questionnaire");
  });

  it("does not classify a disabled radio as a questionnaire", () => {
    const state = classifyPageState({ controls: [{ role: "radio", disabled: true, visible: true }], diagnostics: { nativeFieldCount: 1 } });
    assert.notEqual(state.category, "active_questionnaire");
  });

  it("prioritizes screenout text over a return link", () => {
    const state = classifyPageState({ controls: [{ role: "link", label: "Return to surveys" }], diagnostics: {} }, { bodyText: "You are not eligible for this survey. Return to surveys" });
    assert.equal(state.category, "screenout_disqualification");
  });

  it("accepts an iframe questionnaire with a parent navigation button", () => {
    const state = classifyPageState({ controls: [{ role: "radio", label: "Yes", visible: true }, { role: "radio", label: "No", visible: true }, { role: "button", label: "Next" }], diagnostics: { nativeFieldCount: 0 } }, {});
    assert.equal(state.category, "active_questionnaire");
  });

  it("classifies single start button on external survey host as interstitial, not dashboard_return", () => {
    const harvest = {
      controls: [{ role: "button", label: "Start!", isSubmitOrNext: true }],
      nextButton: { role: "button", label: "Start!", isSubmitOrNext: true },
      diagnostics: { nativeFieldCount: 0 }
    };
    const state = classifyPageState(harvest, {
      url: "https://dkr1.ssisurveys.com/projects/rex?execution=e1s1",
      title: "Take a new survey",
      bodyText: "We have some exciting survey opportunities available. Simply click on 'start'."
    });
    assert.strictEqual(state.category, "interstitial");
  });

  it("still classifies portal dashboard with survey launch cards as dashboard_return", () => {
    const harvest = {
      controls: [
        { role: "link", label: "Start Survey" },
        { role: "link", label: "Start Survey" }
      ],
      diagnostics: { nativeFieldCount: 0 }
    };
    const state = classifyPageState(harvest, {
      url: "https://www.swagbucks.com/surveys",
      title: "Surveys for Money - Swagbucks"
    });
    assert.strictEqual(state.category, "dashboard_return");
  });

  it("never classifies intro page with thank you and Next button as screenout", () => {
    const harvest = {
      controls: [{ role: "button", label: "Next", isSubmitOrNext: true }],
      nextButton: { role: "button", label: "Next", isSubmitOrNext: true },
      diagnostics: { nativeFieldCount: 0 }
    };
    const state = classifyPageState(harvest, {
      url: "https://survey.marketresearch.com/start",
      title: "Research Survey",
      bodyText: "Thank you for participating in this important research study. Your answers are confidential. Click Next to proceed."
    });
    assert.strictEqual(state.category, "interstitial");
  });

  it("classifies provider server error / unavailable survey as screenout_disqualification", () => {
    const harvest = { controls: [], diagnostics: { nativeFieldCount: 0 } };
    const state = classifyPageState(harvest, {
      url: "https://nrg.decipherinc.com/survey/selfserve/53b/us123",
      title: "Error",
      bodyText: "Fatal error when executing user-defined code. Sorry, due to an error this survey is currently unavailable."
    });
    assert.strictEqual(state.category, "screenout_disqualification");
  });
});
