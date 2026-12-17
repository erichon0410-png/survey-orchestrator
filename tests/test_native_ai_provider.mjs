import "./lib/isolated_data.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { loadVerifiedRespondentProfile } from "../scripts/respondent_profile.mjs";
import {
  resolveAiProviderConfig,
  sanitizePageForAi,
  validateAiDecision,
  requestAiDecision,
  extractActionControls,
} from "../scripts/native_ai_provider.mjs";

const profile = loadVerifiedRespondentProfile({ now: Date.parse("2026-12-16T12:00:00Z") });
const sampleHarvest = {
  url: "https://survey.example.test/q1?secret_token=abc123",
  title: "Demographics Survey",
  question: "Which state do you reside in?",
  bodyText: "Which state do you reside in? Contact admin@example.org",
  nextButton: { label: "Continue", disabled: false },
  questionGroups: [{
    questionGroupId: "q_state",
    semanticType: "single_choice",
    widgetType: "radio",
    title: "Which state do you reside in?",
    isVisible: true,
    isComplete: false,
    validationConstraints: { required: true },
    options: [
      { optionId: "opt_ca", label: "California", value: "CA", disabled: false, checked: false },
      { optionId: "opt_oh", label: "Ohio", value: "OH", disabled: false, checked: false },
    ],
  }],
};

test("resolveAiProviderConfig requires explicit config and rejects unsafe/missing settings", () => {
  assert.throws(() => resolveAiProviderConfig({ env: {} }), /No AI inference provider/);
  assert.throws(() => resolveAiProviderConfig({ provider: "openrouter", env: {} }), /OPENROUTER_API_KEY/);
  assert.throws(() => resolveAiProviderConfig({ provider: "openrouter", baseUrl: "http://remote.example.com/v1", env: { OPENROUTER_API_KEY: "sk-or-test-123456" } }), /Unsafe AI endpoint/);
  const cfg = resolveAiProviderConfig({ provider: "openrouter", env: { OPENROUTER_API_KEY: "sk-or-test-123456" } });
  assert.equal(cfg.provider, "openrouter");
  assert.equal(cfg.endpoint, "https://openrouter.ai/api/v1/chat/completions");
  assert.ok(cfg.model);
});

test("sanitizePageForAi strips query tokens and emails", () => {
  const sanitized = sanitizePageForAi(sampleHarvest, { category: "active_questionnaire" });
  assert.equal(sanitized.url, "https://survey.example.test/q1");
  assert.doesNotMatch(JSON.stringify(sanitized), /abc123|admin@example\.org/);
});

test("validateAiDecision enforces strict allowlist, typed bounds, and rejects malformed/ambiguous plans", () => {
  const valid = validateAiDecision(JSON.stringify({
    page_understanding: "State question",
    requires_human_input: false,
    human_input_reason: null,
    action: "answer_and_advance",
    answers: [{ questionGroupId: "q_state", answer: { type: "single", optionId: "opt_oh" } }],
    confidence: 0.96,
  }), sampleHarvest, profile);
  assert.equal(valid.action, "answer_and_advance");
  assert.equal(valid.answers[0].answer.optionId, "opt_oh");

  const byRef = validateAiDecision(JSON.stringify({
    page_understanding: "State question by short ref",
    requires_human_input: false,
    human_input_reason: null,
    action: "answer_and_advance",
    answers: [{ questionGroupId: "Q1", answer: { type: "single", optionId: "O2" } }],
    confidence: 0.96,
  }), sampleHarvest, profile);
  assert.equal(byRef.answers[0].questionGroupId, "q_state");
  assert.equal(byRef.answers[0].answer.optionId, "opt_oh");

  const byUniqueValue = validateAiDecision(JSON.stringify({
    page_understanding: "State question by unique value",
    requires_human_input: false,
    human_input_reason: null,
    action: "answer_and_advance",
    answers: [{ questionGroupId: "Q1", answer: { type: "single", optionId: "OH" } }],
    confidence: 0.95,
  }), sampleHarvest, profile);
  assert.equal(byUniqueValue.answers[0].answer.optionId, "opt_oh");

  const dupLabelHarvest = {
    ...sampleHarvest,
    questionGroups: [{
      ...sampleHarvest.questionGroups[0],
      options: [
        { optionId: "opt_1", label: "Same", value: "S", disabled: false, checked: false },
        { optionId: "opt_2", label: "Same", value: "S", disabled: false, checked: false },
      ],
    }],
  };
  assert.throws(() => validateAiDecision(JSON.stringify({
    action: "answer_and_advance",
    answers: [{ questionGroupId: "Q1", answer: { type: "single", optionId: "Same" } }],
  }), dupLabelHarvest, profile), /ambiguous/);

  for (const bad of [
    "not json",
    JSON.stringify({ action: "eval_js", answers: [] }),
    JSON.stringify({ action: "answer_and_advance", answers: [{ questionGroupId: "Q1", answer: { type: "single", optionId: "O2" } }, { questionGroupId: "q_state", answer: { type: "single", optionId: "O1" } }] }),
    JSON.stringify({ action: "answer_and_advance", answers: [{ questionGroupId: "unknown", answer: { type: "single", optionId: "opt_oh" } }] }),
    JSON.stringify({ action: "answer_and_advance", answers: [{ questionGroupId: "q_state", answer: { type: "single", optionId: "opt_missing" } }] }),
  ]) {
    assert.throws(() => validateAiDecision(bad, sampleHarvest, profile));
  }
});

test("requestAiDecision enforces payload approval, cancellation, timeout, and quota classification without fallback", async () => {
  const cfg = resolveAiProviderConfig({
    provider: "openai-compatible",
    baseUrl: "http://127.0.0.1:8080",
    model: "local-model",
    env: {},
  });

  let fetchCalls = 0;
  await assert.rejects(requestAiDecision({
    providerConfig: cfg,
    harvest: sampleHarvest,
    respondentProfile: profile,
    approvePayload: () => false,
    fetchFn: async () => { fetchCalls++; throw new Error("should not call"); },
  }), /Unapproved/);
  assert.equal(fetchCalls, 0);

  // Late response after abort must throw abort and not return an action
  let resolveFetch;
  let fetchCalled;
  const fetchStarted = new Promise(r => { fetchCalled = r; });
  const ctrl = new AbortController();
  const pending = requestAiDecision({
    providerConfig: cfg,
    harvest: sampleHarvest,
    respondentProfile: profile,
    signal: ctrl.signal,
    fetchFn: () => {
      fetchCalled();
      return new Promise(r => { resolveFetch = r; });
    },
  });
  await fetchStarted;
  ctrl.abort(new Error("shutdown"));
  resolveFetch({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: JSON.stringify({ action: "answer_and_advance", answers: [{ questionGroupId: "q_state", answer: { type: "single", optionId: "opt_oh" } }] }) } }],
    }),
  });
  await assert.rejects(pending, /shutdown/);

  // Timeout check
  await assert.rejects(requestAiDecision({
    providerConfig: cfg,
    harvest: sampleHarvest,
    respondentProfile: profile,
    timeoutMs: 10,
    fetchFn: (_url, init) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    }),
  }), /timeout/);

  // Quota detection
  await assert.rejects(requestAiDecision({
    providerConfig: cfg,
    harvest: sampleHarvest,
    respondentProfile: profile,
    fetchFn: async () => new Response("insufficient_quota: purchase more credits", { status: 429 }),
  }), err => err.code === "quota_exhausted");
});

test("requestAiDecision applies bounded exponential backoff to transient 429s without masking quota or abort", async () => {
  const cfg = resolveAiProviderConfig({
    provider: "openai-compatible",
    baseUrl: "http://127.0.0.1:8080",
    model: "local-model",
    env: {},
  });
  const okBody = JSON.stringify({
    choices: [{ message: { content: JSON.stringify({
      action: "answer_and_advance",
      answers: [{ questionGroupId: "q_state", answer: { type: "single", optionId: "opt_oh" } }],
    }) } }],
  });
  const sleeps = [];
  const sleepFn = async (ms, sig) => { sleeps.push(ms); sig?.throwIfAborted(); };

  // Transient 429 then success: retries with growing backoff and returns the decision.
  let calls = 0;
  const res = await requestAiDecision({
    providerConfig: cfg,
    harvest: sampleHarvest,
    respondentProfile: profile,
    sleepFn,
    fetchFn: async () => {
      calls++;
      return calls === 1 ? new Response("slow down", { status: 429 }) : Response.json(JSON.parse(okBody));
    },
  });
  assert.equal(calls, 2);
  assert.equal(res.action, "answer_and_advance");
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] >= 1000 && sleeps[0] < 2000, `first backoff in [1000,2000): ${sleeps[0]}`);

  // Persistent transient 429: exactly 1 initial + 3 retries, then HTTP 429 error.
  sleeps.length = 0;
  let n = 0;
  await assert.rejects(requestAiDecision({
    providerConfig: cfg,
    harvest: sampleHarvest,
    respondentProfile: profile,
    sleepFn,
    fetchFn: async () => { n++; return new Response("rate limited", { status: 429 }); },
  }), /HTTP 429/);
  assert.equal(n, 4);
  assert.equal(sleeps.length, 3);
  assert.ok(sleeps[1] > sleeps[0] && sleeps[2] > sleeps[1], "backoff grows exponentially");

  // Quota-classified 429 never retries.
  n = 0;
  await assert.rejects(requestAiDecision({
    providerConfig: cfg,
    harvest: sampleHarvest,
    respondentProfile: profile,
    sleepFn,
    fetchFn: async () => { n++; return new Response("quota exceeded", { status: 429 }); },
  }), err => err.code === "quota_exhausted");
  assert.equal(n, 1);

  // Abort during backoff propagates immediately.
  const ctrl = new AbortController();
  const pending = requestAiDecision({
    providerConfig: cfg,
    harvest: sampleHarvest,
    respondentProfile: profile,
    signal: ctrl.signal,
    sleepFn: async (_ms, sig) => { sig.throwIfAborted(); await new Promise(r => { if (sig.aborted) r(); sig.addEventListener("abort", () => r(), { once: true }); }); sig.throwIfAborted(); },
    fetchFn: async () => new Response("slow down", { status: 429 }),
  });
  await new Promise(r => setImmediate(r));
  ctrl.abort(new Error("shutdown"));
  await assert.rejects(pending, /shutdown/);
});

test("birth day is only included for an explicitly approved birth date question",async()=>{
  const {buildAiPromptMessages}=await import("../scripts/native_ai_provider.mjs");
  const harvest={url:"https://www.swagbucks.com/surveys/prescreener",question:"When were you born?"};
  const prompt=(h,includeBirthDay)=>buildAiPromptMessages({harvest:h,respondentProfile:profile,includeBirthDay})[0].content;
  assert.doesNotMatch(prompt(harvest,false),/birth_day/);
  assert.doesNotMatch(prompt(sampleHarvest,true),/birth_day/);
  assert.match(prompt(harvest,true),/birth_day/);
});

test("sanitizePageForAi and validateAiDecision handle launch dialogs via click_control with optional unanswered fields", () => {
  const dialogHarvest = {
    url: "https://app.surveyjunkie.com/",
    title: "Survey Junkie",
    bodyText: "Dashboard background",
    activeDialogs: [{ role: "dialog", text: "Before you begin... Contact admin@example.org" }],
    controls: [
      { role: "button", label: "Start survey", obscured: true, selector: "#bg-start" },
      { role: "link", label: "Home", inNav: true, selector: "#nav-home" },
      { role: "button", label: "Close", inDialog: true, selector: "#dlg-close" },
      { role: "button", label: "Count me in!", inDialog: true, selector: "#dlg-go" },
    ],
    questionGroups: [],
  };
  const sanitized = sanitizePageForAi(dialogHarvest, { category: "unknown" }, { includeActionControls: true });
  assert.equal(sanitized.activeDialogs.length, 1);
  assert.doesNotMatch(sanitized.activeDialogs[0].text, /admin@example\.org/);
  assert.deepEqual(sanitized.actionControls.map(c => [c.ref, c.label]), [
    ["C1", "Close"],
    ["C2", "Count me in!"],
  ]);

  const picked = validateAiDecision(JSON.stringify({
    page_understanding: "Confirmation dialog before third-party survey",
    requires_human_input: false,
    human_input_reason: null,
    action: "click_control",
    controlId: "C2",
    answers: [],
    confidence: 0.96,
  }), dialogHarvest, profile);
  assert.equal(picked.action, "click_control");
  assert.equal(picked.control.selector, "#dlg-go");

  for (const bad of [
    JSON.stringify({ action: "click_control", controlId: "C99", answers: [] }),
    JSON.stringify({ action: "click_control", controlId: "#bg-start", answers: [] }),
    JSON.stringify({ action: "click_control", answers: [] }),
  ]) {
    assert.throws(() => validateAiDecision(bad, dialogHarvest, profile));
  }

  const questionWithButton = {
    ...sampleHarvest,
    controls: [{ role: "button", label: "Ok, let's go", selector: "#go" }],
  };
  for (const action of ["click_control", "wait", "advance"]) {
    const decision = validateAiDecision(JSON.stringify({ action, controlId: "C1", answers: [] }), questionWithButton, profile);
    assert.equal(decision.action, action);
  }
  const partial = validateAiDecision(JSON.stringify({
    action: "answer_and_advance",
    answers: [{ questionGroupId: "Q1", answer: { type: "single", optionId: "O1" } }],
  }), { ...sampleHarvest, questionGroups: [
    ...sampleHarvest.questionGroups, { ...sampleHarvest.questionGroups[0], questionGroupId: "extra" },
  ] }, profile);
  assert.equal(partial.action, "answer_and_advance");

});

test("a loading dialog never exposes background actions to the model", () => {
  const page = sanitizePageForAi({
    activeDialogs: [{ text: "Loading" }],
    controls: [
      { role: "button", label: "Start survey" },
      { role: "button", label: "Continue", inDialog: true, disabled: true },
    ],
  }, {}, { includeActionControls: true });
  assert.deepEqual(page.actionControls ?? [], []);
});

test("extractActionControls and sanitizePageForAi prioritize unanswered rows and emit adaptiveSummary beyond 100 items", () => {
  const adaptiveControls = [];
  for (let row = 0; row < 27; row++) {
    const context = `Statement row ${row + 1}`;
    const isAnswered = row < 15;
    const onScreen = row >= 15 && row < 20;
    for (let col = 0; col < 5; col++) {
      adaptiveControls.push({
        role: "button",
        tag: "div",
        label: String(col + 1),
        context,
        adaptive: true,
        selected: isAnswered && col === 0,
        onScreen,
      });
    }
  }
  const continueBtn = { role: "button", tag: "button", label: "Continue", isSubmitOrNext: true };
  const harvest = {
    url: "https://survey.example.test/grid",
    title: "Agreement Grid",
    question: "Rate each statement",
    bodyText: "Rate each statement",
    nextButton: { label: "Continue", disabled: false },
    controls: [...adaptiveControls, continueBtn],
    recentActions: [{
      label: "1",
      context: "Statement row 16",
      outcome: "selected",
      frame: "frame-1",
      selectedBefore: false,
      selectedAfter: true,
      onScreenBefore: false,
      onScreenAfter: true,
      scrolled: true,
    }],
  };

  const extracted = extractActionControls(harvest);
  assert.equal(extracted.length, 100);
  assert.equal(extracted[0].label, "Continue");
  const onScreenRows = new Set(extracted.filter(c => c.adaptive && c.onScreen).map(c => c.context));
  assert.deepEqual([...onScreenRows], ["Statement row 16", "Statement row 17", "Statement row 18", "Statement row 19", "Statement row 20"]);
  const offScreenUnanswered = extracted.filter(c => c.adaptive && !c.onScreen && !c.selected);
  assert.ok(offScreenUnanswered.length >= 30, `expected >=30 off-screen unanswered controls, got ${offScreenUnanswered.length}`);

  const sanitized = sanitizePageForAi(harvest, { category: "unknown" }, { includeActionControls: true });
  assert.equal(sanitized.actionControls.length, 100);
  assert.deepEqual(sanitized.adaptiveSummary, {
    total: 135,
    shown: 99,
    selected: 15,
    onScreen: 25,
  });
  assert.deepEqual(sanitized.recentActions[0], {
    label: "1",
    context: "Statement row 16",
    outcome: "selected",
    frame: "frame-1",
    selectedBefore: false,
    selectedAfter: true,
    onScreenBefore: false,
    onScreenAfter: true,
    scrolled: true,
  });
});

test("ordinary buttons cannot crowd unanswered adaptive rows out of the prompt", () => {
  const buttons = Array.from({ length: 101 }, (_, i) => ({ role: "button", label: "Button " + i }));
  const next = { tag: "button", label: "Continue", isSubmitOrNext: true };
  const rows = [true, false].map(onScreen => ({
    role: "button", adaptive: true, label: "Agree", context: onScreen ? "First" : "Second", onScreen,
  }));
  const controls = [...buttons, next, ...rows];
  const shown = extractActionControls({ controls });
  assert.equal(shown.length, 100);
  assert.ok(shown.includes(next));
  assert.deepEqual(shown.filter(c => c.adaptive), rows);
});
