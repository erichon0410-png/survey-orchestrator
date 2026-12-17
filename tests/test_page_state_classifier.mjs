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

  it("distinguishes a fatal provider error from an unavailable survey", () => {
    const harvest = { controls: [], diagnostics: { nativeFieldCount: 0 } };
    const state = classifyPageState(harvest, {
      url: "https://nrg.decipherinc.com/survey/selfserve/53b/us123",
      title: "Error",
      bodyText: "Fatal error when executing user-defined code. Sorry, due to an error this survey is currently unavailable."
    });
    assert.strictEqual(state.category, "technical_error");
    assert.strictEqual(classifyPageState(harvest, { bodyText: "This survey is unavailable." }).category, "screenout_disqualification");
  });
});

for (const [bodyText,category] of [
  ["Verify you are human. Survey complete","challenge"],
  ["Sign in to continue","authentication_required"],
  ["We are sorry, unfortunately","interstitial"],
  ["You did not qualify. Survey complete","screenout_disqualification"],
  ["This field is required","validation_error"],
  ["Your responses have been recorded","survey_complete"],
  ["No surveys available","dashboard_empty"],
]) it(bodyText,()=>{
  const result=classifyPageState({nextButton:{}},{url:category==="dashboard_empty"?"https://app.surveyjunkie.com/":"https://fixture.invalid/",bodyText});
  assert.equal(result.category,category);
  assert.equal(!!result.stop,category!=="interstitial");
});

it("classifies portal dashboard with launch links and sidebar pro-tip/radios as dashboard_return", () => {
  const result = classifyPageState({
    controls: [
      { role: "button", label: "Start survey", isSubmitOrNext: true },
      { role: "radio", label: "Points" },
      { role: "radio", label: "USD" },
    ],
    questionGroups: [{ questionGroupId: "g1", semanticType: "single_choice", isVisible: true }],
    diagnostics: { nativeFieldCount: 2 },
  }, {
    url: "https://app.surveyjunkie.com/",
    title: "Survey Junkie",
    bodyText: "Good evening\nStart survey\nPro-tip\nReduce the chances of getting disqualified by making sure your profile information is up to date.",
  });
  assert.strictEqual(result.category, "dashboard_return");
});

it("prioritizes visible qualification questions over background dashboard cards", () => {
  const state = classifyPageState({
    activeDialogs: [{ text: "Choose one" }],
    controls: [{ role: "button", label: "Start survey" }],
    questionGroups: [{ semanticType: "single", options: [{ inDialog: true }, { inDialog: true }] }],
  }, { url: "https://app.surveyjunkie.com/", bodyText: "Pro-tip: avoid getting disqualified. Choose one" });
  assert.equal(state.category, "active_questionnaire");
});

it("keeps a same-page qualification handoff distinct from a new dashboard offer", () => {
  const meta = { url: "https://app.surveyjunkie.com/", bodyText: "Good news! You qualified to enter the survey." };
  const harvest = {
    activeDialogs: [{ text: meta.bodyText }],
    controls: [{ role: "button", inDialog: true, label: "Start Survey", isSubmitOrNext: true },
      { role: "button", label: "Start survey" }],
  };
  assert.equal(classifyPageState(harvest, meta).category, "dashboard_return");
  assert.equal(classifyPageState(harvest, { ...meta, afterDialogQuestion: true }).category, "interstitial");
  assert.equal(classifyPageState({ ...harvest, activeDialogs: [{ text: "You do not qualify" }] },
    { ...meta, afterDialogQuestion: true }).category, "screenout_disqualification");
});

it("leaves unfamiliar interactions open to interpretation even with a forward button", () => {
  const nextButton = { role: "button", isSubmitOrNext: true };
  const custom = { role: "button", adaptive: true };
  const harvest = { nextButton, controls: [custom, nextButton] };
  assert.equal(classifyPageState(harvest).category, "unknown");
  assert.equal(classifyPageState(harvest, {bodyText:"Your responses have been recorded"}).category, "survey_complete");
  assert.equal(classifyPageState({...harvest, controls:[nextButton]}).category, "interstitial");
});

it("classifies quality-requirements callback and portal apology dialogs as screenout without regressing interstitials or portal footer", () => {
  assert.equal(
    classifyPageState(
      {
        controls: [{ role: "button", label: "Try This Survey", inDialog: true }, { role: "button", label: "50 SB" }],
        activeDialogs: [{ role: "dialog", text: "We're sorry that survey didn't work out. Top match for you: 137 SB / 41 Minutes / Try This Survey" }],
      },
      { url: "https://www.swagbucks.com/surveys?m=1&ls=7&s=1876561", bodyText: "Available Surveys\n50 SB\nTry This Survey" },
    ).category,
    "screenout_disqualification",
  );
  assert.equal(
    classifyPageState(
      { controls: [] },
      { url: "https://app.surveyjunkie.com/callback/survey?survey-status=9", bodyText: "Sorry, you didn't meet the survey's quality requirements." },
    ).category,
    "screenout_disqualification",
  );
  assert.equal(
    classifyPageState(
      { nextButton: { role: "button", label: "Continue", isSubmitOrNext: true }, controls: [{ role: "button", label: "Continue", isSubmitOrNext: true }] },
      { url: "https://partner.example/start", bodyText: "We are sorry, unfortunately there will not be enough questions today. Click Continue." },
    ).category,
    "interstitial",
  );
  assert.equal(
    classifyPageState(
      { controls: [{ role: "button", label: "Start Survey" }] },
      { url: "https://app.surveyjunkie.com/surveys", bodyText: "Start Survey\nReduce the chances of getting disqualified." },
    ).category,
    "dashboard_return",
  );
});

it("recognizes a control-less redirect after the document has loaded", () => {
  assert.equal(
    classifyPageState(
      { controls: [], diagnostics: { readyState: "complete", nativeFieldCount: 0 } },
      { url: "https://partner.example/redirect", bodyText: "Please wait one more moment..." },
    ).category,
    "loading_interstitial",
  );
});

describe("apology-modal-on-dashboard mask (S6 decision: stays as-is)", () => {
  it("keeps an on-dashboard apology modal as dashboard_return because the body-text gate is load-bearing", () => {
    // S4 found the Swagbucks apology modal is an overlay harvest does not expose as
    // activeDialogs, so its text rides the body path, which is gated by !isPortalDashboard.
    // Exit behaviour is identical either way (quit_early); only the quit_reason label
    // differs. S6 decided the mask stays: the clean seam would be harvest dialog
    // detection for overlay containers, which is broader than this telemetry gain.
    const result = classifyPageState(
      { controls: [{ role: "button", label: "Start survey", isSubmitOrNext: true }, { role: "button", label: "137 SB" }] },
      {
        url: "https://www.swagbucks.com/surveys",
        bodyText: "Available Surveys\nWe're sorry that survey didn't work out. Here's another opportunity to earn…\n137 SB\nStart survey",
      },
    );
    assert.equal(result.category, "dashboard_return");
  });
});

it("stops on infrastructure errors without masking completion or genuine screenouts", () => {
  const classify = bodyText => classifyPageState(
    { controls: [{ role: "button", label: "Take me back" }] },
    { url: "https://partner.example/t/abc", bodyText },
  );
  for (const text of ["Connection timed out", "HTTP 502 Bad Gateway", "Error reference number: 503",
    "We tried, but something broke. Sorry.\nConnection timed out\nError reference number: 522\nTake me back"]) {
    const state = classify(text);
    assert.equal(state.category, "technical_error");
    assert.equal(state.stop, true);
  }
  assert.equal(classify("Thank you for completing the survey!\nError reference number: 522").category, "survey_complete");
  assert.equal(classify("You do not qualify for this survey.").category, "screenout_disqualification");
  assert.equal(classify("Error reference number: 5220").category, "unknown");
});

it("does not accept promotional completion copy over a dashboard screenout", () => {
  const controls = [{ role: "button", label: "Take survey" }];
  const meta = {
    url: "https://app.surveyjunkie.com/surveys",
    bodyText: "You did not qualify.\nThank you for completing the survey!\nTake survey",
  };
  const masked = classifyPageState({ controls }, meta);
  assert.equal(masked.category, "unconfirmed_submission");
  assert.equal(masked.stop, true);
  const dialog = { text: "You did not qualify." };
  assert.equal(classifyPageState({ controls, activeDialogs: [dialog] }, meta).category, "screenout_disqualification");
  assert.equal(classifyPageState({ controls }, { ...meta, bodyText: "Your responses have been recorded" }).category, "survey_complete");
});

it("accepts an independent receipt outside a promotional dialog", () => {
  const text = "Thank you for completing the survey! Claim your bonus";
  const harvest = { activeDialogs: [{ text }] };
  assert.equal(classifyPageState(harvest, { bodyText: text }).category, "unconfirmed_submission");
  assert.equal(classifyPageState(harvest, {
    bodyText: "Your responses have been recorded.\n" + text,
  }).category, "survey_complete");
});
