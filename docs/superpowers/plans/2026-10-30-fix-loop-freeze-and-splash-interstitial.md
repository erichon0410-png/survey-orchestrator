# Fix Loop Freeze, Landing Interstitials & Viewer Starvation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prevent autonomous loop freezes and viewer black-screen starvations by recognizing survey start/splash interstitials, eliminating infinite zero-delay dashboard return loops, and hardening the vision server payload schema.

**Architecture:** 
1. Expand `isSubmitOrNext` in `harvest_controls.mjs` to recognize `start` and `begin` buttons, allowing single-button landing splash pages to populate `nextButton`.
2. Refine `classifyPageState` in `page_state_classifier.mjs` so `dashboard_return` is only asserted on portal domains (`isPortalDomain`) or when multiple launch cards are present, classifying single-button splash pages on external domains as `interstitial`.
3. Allow `system1_runner.mjs` to execute interstitial advance on splash pages, clicking `Start!` to launch the survey.
4. Add mandatory throttling and tab resolution to `autonomous_survey_loop.mjs` so `survey_returned_dashboard` never triggers a zero-delay hot loop that starves geckodriver and turns the viewer black.
5. Standardize the `body.messages` schema in `vision_grounder.mjs` so `llama-server` does not reject image payloads with HTTP 500 (`key 'text' not found`).

**Tech Stack:** Node.js (ESM), Camoufox / geckodriver WebDriver & BiDi, `llama-server` (Vocaela 500M vision), node:test.

**Spec:** PRD and root-cause analysis from diagnostic investigation of 2026-10-30 session.

## Global Constraints
- All tests must pass: `npm test` must run with 0 failures across the test suite.
- Persona discipline: Mei-Lin Chen (32F, OH 43065, married, household income $135k, healthcare manager).
- No arbitrary external dependencies; stick to native Node.js and existing project utilities.
- Maintain documentation integrity and preserve existing comments.

## Review Focus
1. Survey vendor splash pages with a single `Start!` button must not be misclassified as `dashboard_return`.
2. The autonomous loop must never spin in a zero-delay loop when handling `survey_returned_dashboard`.
3. Geckodriver / viewer server queue must not be starved of screenshot frames.
4. Portal dashboards (`swagbucks.com/surveys`) must still be recognized when returning from completed surveys.
5. `llama-server` must receive valid OpenAI-compatible vision chat completions without throwing JSON parser errors.

---

### Task 1: Recognize Start/Begin Controls & Refine Page State Classification

**Files:**
- Modify: `scripts/harvest_controls.mjs:141-147`
- Modify: `scripts/page_state_classifier.mjs:58-65`
- Test: `tests/test_page_state_classifier.mjs`
- Test: `tests/test_harvest_controls.mjs`

**Interfaces:**
- `isSubmitOrNext`: regex matching button labels for forward progression. Must match `start`, `begin`, `next`, `continue`, `submit`, `proceed`, etc.
- `classifyPageState(harvest, meta)`: returns `{ category, confidence, reason }`. For external survey pages with 0 native fields and a single `Start!` or `Continue` button, returns `{ category: "interstitial", confidence: 0.9, reason: "single advance button on survey host" }`.

- [ ] **Step 1: Write failing unit tests for splash pages and start buttons**

In `tests/test_page_state_classifier.mjs`:
```javascript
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/test_page_state_classifier.mjs`
Expected: FAIL because `state.category` is `"dashboard_return"`.

- [ ] **Step 3: Implement `isSubmitOrNext` enhancement and `classifyPageState` logic**

In `scripts/harvest_controls.mjs`:
Update `isSubmitOrNext` regex to include `start` and `begin`:
```javascript
(label.length <= 40 && /\\b(next|continue|submit|proceed|forward|done|finish|agree|accept|start|begin)\\b/i.test(label))
```

In `scripts/page_state_classifier.mjs`:
1. Import `isPortalDomain` from `./system1_runner.mjs`.
2. If `controls.length > 0 && nativeFields === 0`:
   - If `isPortalDomain(meta.url)` or `meta.url?.includes('/surveys')` and multiple launch links are present: return `dashboard_return`.
   - If on an external survey host (`!isPortalDomain(meta.url)`) and a `nextButton` or single button (`start|begin|continue|next`) is present: return `{ category: "interstitial", confidence: 0.9, reason: "interstitial advance button on survey host" }`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/test_page_state_classifier.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/harvest_controls.mjs scripts/page_state_classifier.mjs tests/test_page_state_classifier.mjs
git commit -m "fix(classifier): treat external start buttons as interstitial instead of dashboard_return"
```

---

### Task 2: Enable Fast-Path Interstitial Execution for Survey Splash Pages

**Files:**
- Modify: `scripts/system1_runner.mjs:467-470, 689-715`
- Test: `tests/test_system1_runner.mjs` or `tests/test_typed_controls.mjs`

**Interfaces:**
- `runFastPath(client, options)`: when `pageState.category === 'interstitial'`, it must not exit with `reason: 'page_not_questionnaire'`. Instead, it routes to the pure interstitial advance handler to stealth-click `nextButton` (the `Start!` button).

- [ ] **Step 1: Write failing unit test for interstitial page handling in fast-path**

In `tests/test_typed_controls.mjs`:
Verify that a harvest categorized as `interstitial` with a `nextButton` triggers `interstitial_advance`.

- [ ] **Step 2: Run test to verify behavior**

Run: `node --test tests/test_typed_controls.mjs`
Expected: FAIL without interstitial handling.

- [ ] **Step 3: Update `system1_runner.mjs` to handle `interstitial` category**

In `scripts/system1_runner.mjs`:
```javascript
const pageState = classifyPageState(harvested, { url: harvested.url, title: harvested.title, bodyText: harvested.bodyText });
if (pageState.category !== 'active_questionnaire' && pageState.category !== 'interstitial' && !harvested.isConsentPage) {
  return { handled: false, reason: pageState.category === 'dashboard_return' ? 'survey_returned_dashboard' : 'page_not_questionnaire', pageState };
}
```
And ensure that when `pageState.category === 'interstitial'` and `harvested.nextButton` is present with `actionableCount === 0`, it triggers `interstitial_advance`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/test_typed_controls.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/system1_runner.mjs tests/test_typed_controls.mjs
git commit -m "feat(fastpath): handle interstitial splash pages by stealth-clicking start/next button"
```

---

### Task 3: Prevent Infinite Zero-Delay Hot Loops in `autonomous_survey_loop.mjs`

**Files:**
- Modify: `scripts/autonomous_survey_loop.mjs:685-695`
- Test: `tests/test_autonomous_loop_bidi.mjs`

**Interfaces:**
- Cooldown dwell: `await new Promise((r) => setTimeout(r, 2500))`

- [ ] **Step 1: Write test verifying dashboard return throttling**

In `tests/test_autonomous_loop_bidi.mjs`:
Assert that when `survey_returned_dashboard` is returned, a non-zero pause occurs and loop state transitions cleanly.

- [ ] **Step 2: Implement throttling in `autonomous_survey_loop.mjs`**

In `scripts/autonomous_survey_loop.mjs`:
```javascript
if (fastRes?.reason === 'survey_returned_dashboard') {
  log('Survey returned to dashboard during harvest; re-checking platform state.');
  if (fsm.currentState === STATES.SURVEY_SOLVING) {
    fsm.transition(EVENTS.SURVEY_COMPLETED, { outcome: "returned_to_dashboard" });
  }
  writeStatus({ fsm_state: fsm.currentState, state: 'idle', current_question_text: '', last_action: 'survey returned to dashboard' });
  lastPageSignature = '';
  repeatSignatureCount = 0;
  visionAttemptsForCurrentPage = 0;
  // Prevent hot-loop CPU spinning and geckodriver starvation:
  await new Promise((r) => setTimeout(r, 2500));
  continue;
}
```

- [ ] **Step 3: Run unit tests**

Run: `npm test`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add scripts/autonomous_survey_loop.mjs tests/test_autonomous_loop_bidi.mjs
git commit -m "fix(loop): add throttling delay to survey_returned_dashboard to prevent hot loop"
```

---

### Task 4: Standardize OpenAI / Llama.cpp Message Payload in `vision_grounder.mjs`

**Files:**
- Modify: `scripts/vision_grounder.mjs:83-100`
- Test: `tests/test_vision_grounder.mjs`

**Interfaces:**
- `groundPage(client, context, options)`: sends POST to `http://127.0.0.1:8081/v1/chat/completions`.
- Request body: `system` content must be a plain string. `user` content array must include `text` on each item.

- [ ] **Step 1: Write test for vision payload schema**

In `tests/test_vision_grounder.mjs`:
Verify that payload generation outputs schema accepted by `llama-server`.

- [ ] **Step 2: Update payload construction in `scripts/vision_grounder.mjs`**

```javascript
const body = {
  model: "vocaela-500m",
  messages: [
    {
      role: "system",
      content: "You are a GUI grounding agent for survey web pages. You see a screenshot of a survey form. Find the exact pixel location of the UI element described in the instruction. Output ONLY the coordinates as (x, y) where x and y are values between 0 and 1 representing the position on the image. Do not output anything else."
    },
    {
      role: "user",
      content: [
        { type: "image_url", image_url: { url: `data:image/png;base64,${base64}` }, text: "" },
        { type: "text", text: instruction }
      ]
    }
  ],
  max_tokens: 32,
  temperature: 0.1,
};
```

- [ ] **Step 3: Run tests to verify**

Run: `node --test tests/test_vision_grounder.mjs`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add scripts/vision_grounder.mjs tests/test_vision_grounder.mjs
git commit -m "fix(vision): provide standard message payload schema compatible with llama-server"
```

---

### Task 5: End-to-End Live Verification on Active Port 3014

**Files:**
- Live verify on container port 3014

- [ ] **Step 1: Verify all unit tests pass**
Run `npm test` in the workspace to confirm clean suite.

- [ ] **Step 2: Run single-step fast-path against port 3014**
Test `node scripts/system1_runner.mjs 3014` against the active `dkr1.ssisurveys.com` page.
Verify that it detects the `Start!` button, performs a human-paced stealth click, and advances past the splash screen.

- [ ] **Step 3: Confirm live viewer responsiveness**
Verify `http://localhost:3014/screenshot` serves fresh screenshots showing the survey advancing.

- [ ] **Step 4: Commit and finalize**
Commit changes and log telemetry.
