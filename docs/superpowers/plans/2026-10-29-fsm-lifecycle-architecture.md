# SurveyBot FSM Lifecycle Architecture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Transform SurveyBot from an ad-hoc heuristic loop into a strictly bounded Finite State Machine (FSM) that cleanly decouples portal management (Swagbucks) from survey execution (vendor questionnaires), eliminating the reactive regex whack-a-mole.

**Architecture:** 
1. **Domain Boundary Gate**: Explicitly distinguishes portal hosts (`*.swagbucks.com`, `*.surveyjunkie.com`) from survey hosts. Portal pages (`/home`, `/surveys`, `/dashboard`, etc.) are never passed to the survey answering engine.
2. **Dedicated Portal Manager (`scripts/portal_manager.mjs`)**: Handles authentication, dashboard survey discovery (`dashboard_launcher.mjs`), survey launch, and balance settlement.
3. **Dedicated Survey Solver (`scripts/survey_solver.mjs`)**: Pure questionnaire execution engine that only operates on verified survey targets using System 1, System 2, and Vision fallback.
4. **Finite State Machine Orchestrator (`scripts/orchestrator_fsm.mjs`)**: State transition dispatcher (`PREFLIGHT` -> `AUTH_GATE` -> `DASHBOARD_IDLE` -> `SURVEY_LAUNCHING` -> `SURVEY_ACTIVE` -> `SURVEY_TERMINAL` -> `SETTLEMENT`).
5. **Fixture-Driven Offline Tests**: Recorded HTML DOM snapshots (`tests/fixtures/*.html`) to guarantee deterministic classification before running live containers.

**Tech Stack:** Node.js (v20+ ES Modules), WebDriver BiDi, Camoufox anti-detect browser, Vocaela-500M vision server (llama.cpp on port 8081).

**Spec:** `docs/superpowers/specs/2026-10-29-fsm-lifecycle-architecture.md`

## Global Constraints

- Never use URL substring lists or fuzzy regex heuristics to distinguish portal pages from survey pages; use structured URL parsing and domain whitelisting/blacklisting.
- Keep all 84+ existing perception and runner unit tests green (`npm test`).
- Every new module must export pure, testable functions that take mock DOM/targets and return deterministic states without requiring live network or Docker dependencies in unit tests.
- Maintain human pacing and anti-detection delays (human_pacer.mjs, stealth_mouse.mjs) when dispatching browser actions.

## Review Focus

1. **Dashboard URL variations (`/home`, `/home/`, `/`, `/surveys`, `/profile`)**: Portal manager must recognize any Swagbucks route as portal domain, never as an active questionnaire.
2. **Tab proliferation & zombie popups**: Survey launch often opens a new window/tab; the orchestrator must track tab IDs and cleanly close stale survey tabs on completion or screenout.
3. **Premature survey bounce**: If an external survey vendor redirects back to Swagbucks within 3 seconds, classify as early screenout and return to `DASHBOARD_IDLE` without re-running questionnaire heuristics on the dashboard.
4. **Vision server offline resilience**: If port 8081 is unreachable during pre-flight or fallback, gracefully degrade to System 2 / stall recovery without unhandled promise rejections.
5. **Auth cookie expiration**: If session cookies expire mid-run and redirect to `/login` or Google OAuth, the FSM must transition cleanly to `AUTH_GATE` rather than attempting to answer login form fields.

---

### Task 1: Domain Boundary Gate & Target Discrimination

**Files:**
- Modify: `scripts/system1_runner.mjs:145-195` (`selectSurveyTarget`, `isPortalDomain`)
- Test: `tests/test_domain_boundary.mjs`

**Interfaces:**
- Produces: `isPortalDomain(url: string) -> boolean`
- Produces: `isSurveyTarget(target: object) -> boolean`
- Modifies: `selectSurveyTarget(targets: Array<object>, options?: object) -> object | null`

- [ ] **Step 1: Write the failing unit tests for domain boundary and survey target selection**

```javascript
// tests/test_domain_boundary.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { isPortalDomain, selectSurveyTarget } from "../scripts/system1_runner.mjs";

test("isPortalDomain recognizes all Swagbucks routes as portal", () => {
  assert.equal(isPortalDomain("https://www.swagbucks.com/home"), true);
  assert.equal(isPortalDomain("https://www.swagbucks.com/surveys"), true);
  assert.equal(isPortalDomain("https://www.swagbucks.com/dashboard/"), true);
  assert.equal(isPortalDomain("https://swagbucks.com/"), true);
  assert.equal(isPortalDomain("https://www.swagbucks.com/profile?tab=settings"), true);
});

test("isPortalDomain returns false for external survey routers and providers", () => {
  assert.equal(isPortalDomain("https://surveys.prodege.com/s/12345"), false);
  assert.equal(isPortalDomain("https://iad1.qualtrics.com/jfe/form/SV_abc123"), false);
  assert.equal(isPortalDomain("https://survey.decipherinc.com/survey/selfserve/9d3/2301"), false);
});

test("selectSurveyTarget never picks a Swagbucks portal URL when no external survey exists", () => {
  const targets = [
    { id: "ctx-1", type: "page", url: "https://www.swagbucks.com/home" },
  ];
  const selected = selectSurveyTarget(targets);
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node tests/test_domain_boundary.mjs`
Expected: FAIL with `isPortalDomain is not a function` or `selectSurveyTarget` picking `/home`.

- [ ] **Step 3: Implement `isPortalDomain` and update `selectSurveyTarget` in `scripts/system1_runner.mjs`**

Implement `isPortalDomain(url)` checking hostnames (`swagbucks.com`, `surveyjunkie.com`). Update `selectSurveyTarget` so any target where `isPortalDomain(t.url)` is `true` is excluded from survey candidates unless explicitly containing `/prescreener` in a specialized modal context.

- [ ] **Step 4: Run test to verify it passes**

Run: `node tests/test_domain_boundary.mjs`
Expected: PASS (4 tests passed).

- [ ] **Step 5: Run existing tests to ensure no regressions**

Run: `node tests/test_typed_controls.mjs && node tests/test_frame_traversal.mjs && node tests/test_adaptive_harvest.mjs`
Expected: All suites PASS.

- [ ] **Step 6: Commit**

```bash
git add scripts/system1_runner.mjs tests/test_domain_boundary.mjs
git commit -m "feat(domain): add explicit portal domain boundary and update selectSurveyTarget"
```

---

### Task 2: Dedicated Swagbucks Portal Manager

**Files:**
- Create: `scripts/portal_manager.mjs`
- Create: `tests/fixtures/swagbucks_dashboard_sample.html`
- Test: `tests/test_portal_manager.mjs`

**Interfaces:**
- Consumes: `findDashboardAction` from `scripts/dashboard_launcher.mjs`
- Consumes: `classifyLoginState` from `scripts/autonomous_survey_loop.mjs`
- Produces: `class PortalManager`:
  - `classifyPortalState(meta: { url: string, bodyText: string }): "LOGGED_OUT" | "DASHBOARD" | "SURVEY_MODAL" | "UNKNOWN"`
  - `extractAvailableSurveys(controls: Array<object>): Array<{ id: string, payoutSb: number, estimatedMinutes: number, target: object }>`
  - `selectBestSurvey(surveys: Array<object>): object | null`

- [ ] **Step 1: Create sample dashboard HTML fixture**

Create `tests/fixtures/swagbucks_dashboard_sample.html` with real Swagbucks dashboard DOM elements: user balance (2,521 SB), survey cards with SB amounts and time estimates, modal overlays.

- [ ] **Step 2: Write the failing unit tests for PortalManager**

```javascript
// tests/test_portal_manager.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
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

test("PortalManager.extractAvailableSurveys parses survey cards and ranks by highest SB/minute", () => {
  const pm = new PortalManager();
  const mockControls = [
    { text: "Earn 50 SB 5 min", className: "survey-card", x: 200, y: 300, w: 150, h: 80 },
    { text: "Earn 150 SB 10 min", className: "survey-card", x: 400, y: 300, w: 150, h: 80 },
    { text: "Earn 25 SB 15 min", className: "survey-card", x: 600, y: 300, w: 150, h: 80 },
  ];
  const surveys = pm.extractAvailableSurveys(mockControls);
  assert.equal(surveys.length, 3);
  const best = pm.selectBestSurvey(surveys);
  assert.equal(best.payoutSb, 150); // 15 SB/min > 10 SB/min > 1.6 SB/min
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node tests/test_portal_manager.mjs`
Expected: FAIL with `Cannot find module '../scripts/portal_manager.mjs'`

- [ ] **Step 4: Implement `PortalManager` in `scripts/portal_manager.mjs`**

Implement `PortalManager` class with `classifyPortalState`, `extractAvailableSurveys`, `selectBestSurvey`. Wire it to consume `findDashboardAction` from `dashboard_launcher.mjs`.

- [ ] **Step 5: Run test to verify it passes**

Run: `node tests/test_portal_manager.mjs`
Expected: PASS (all tests passed).

- [ ] **Step 6: Commit**

```bash
git add scripts/portal_manager.mjs tests/test_portal_manager.mjs tests/fixtures/swagbucks_dashboard_sample.html
git commit -m "feat(portal): add dedicated PortalManager with survey card ranking and state classification"
```

---

### Task 3: Orchestrator Finite State Machine (FSM)

**Files:**
- Create: `scripts/orchestrator_fsm.mjs`
- Test: `tests/test_orchestrator_fsm.mjs`

**Interfaces:**
- Consumes: `isPortalDomain`, `selectSurveyTarget` from `scripts/system1_runner.mjs`
- Consumes: `PortalManager` from `scripts/portal_manager.mjs`
- Produces: `class SurveyOrchestratorFSM`:
  - `constructor(config: object)`
  - `currentState: string` ("PREFLIGHT" | "AUTH_GATE" | "PORTAL_DASHBOARD" | "SURVEY_LAUNCHING" | "SURVEY_SOLVING" | "SURVEY_SETTLING" | "TERMINAL")
  - `transition(event: string, context?: object): string`
  - `evaluateNextStep(browserState: object): { state: string, action: string, payload?: any }`

- [ ] **Step 1: Write the failing unit tests for FSM transitions**

```javascript
// tests/test_orchestrator_fsm.mjs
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node tests/test_orchestrator_fsm.mjs`
Expected: FAIL with `Cannot find module '../scripts/orchestrator_fsm.mjs'`

- [ ] **Step 3: Implement `SurveyOrchestratorFSM` in `scripts/orchestrator_fsm.mjs`**

Implement deterministic state machine with strict state transitions, transition guards, and transition logging.

- [ ] **Step 4: Run test to verify it passes**

Run: `node tests/test_orchestrator_fsm.mjs`
Expected: PASS (all tests passed).

- [ ] **Step 5: Commit**

```bash
git add scripts/orchestrator_fsm.mjs tests/test_orchestrator_fsm.mjs
git commit -m "feat(fsm): implement discrete state machine for survey lifecycle orchestration"
```

---

### Task 4: Integrate FSM into Autonomous Survey Loop & Validate

**Files:**
- Modify: `scripts/autonomous_survey_loop.mjs`
- Test: `tests/test_fsm_integration.mjs`

**Interfaces:**
- Consumes: `SurveyOrchestratorFSM` from `scripts/orchestrator_fsm.mjs`
- Consumes: `PortalManager` from `scripts/portal_manager.mjs`

- [ ] **Step 1: Write integration test validating loop dispatch behavior against mocked browser**

```javascript
// tests/test_fsm_integration.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { SurveyOrchestratorFSM, STATES, EVENTS } from "../scripts/orchestrator_fsm.mjs";
import { isPortalDomain, selectSurveyTarget } from "../scripts/system1_runner.mjs";

test("Integration check: dashboard state does not trigger fastpath answering", async () => {
  const targets = [{ id: "t1", url: "https://www.swagbucks.com/home" }];
  const surveyTarget = selectSurveyTarget(targets);
  assert.equal(surveyTarget, null);
  
  const fsm = new SurveyOrchestratorFSM();
  fsm.transition(EVENTS.PREFLIGHT_OK);
  fsm.transition(EVENTS.AUTH_CONFIRMED);
  assert.equal(fsm.currentState, STATES.PORTAL_DASHBOARD);
  // Verify next step is survey launch, NOT answering
  const next = fsm.getNextAction({ targets });
  assert.equal(next.action, "LAUNCH_SURVEY");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node tests/test_fsm_integration.mjs`
Expected: FAIL on `getNextAction`.

- [ ] **Step 3: Refactor `runAutonomousLoop` in `scripts/autonomous_survey_loop.mjs` to use FSM**

Replace the monolithic `while` loop logic with `fsm.evaluateNextStep(...)`. When in `PORTAL_DASHBOARD`, call `portalManager.launchBestSurvey()`. When in `SURVEY_SOLVING`, call `tryExecuteFastPath()`. When bounce/completion is detected, transition to `SURVEY_SETTLING`.

- [ ] **Step 4: Run full project test suite**

Run: `npm test`
Expected: All suites PASS with 0 failures.

- [ ] **Step 5: Commit**

```bash
git add scripts/autonomous_survey_loop.mjs scripts/orchestrator_fsm.mjs tests/test_fsm_integration.mjs
git commit -m "refactor(loop): integrate FSM dispatcher and portal manager into autonomous survey loop"
```
