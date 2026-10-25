# Universal Survey Page Perception — Implementation Plan

> **For Hermes:** Use subagent-driven-development skill to implement this plan task-by-task.

**Goal:** Replace site-specific patches with a universal perception layer that can harvest, classify, and interact with ANY survey host (iframe-embedded, SPA-delayed, shadow-DOM, custom-widget, or provider-bounce) without hostname checks or hardcoded delays.

**Architecture:** Three new modules form the perception stack:
1. `scripts/frame_traversal.mjs` — universal frame/shadow-DOM descent via BiDi context targeting
2. `scripts/page_state_classifier.mjs` — behavioral page classification (replaces URL-based `survey_page_state.mjs`)
3. `scripts/adaptive_harvest.mjs` — DOM-mutation-aware harvest timing + fallback ladder

The existing `harvest_controls.mjs` becomes the "native field" rung of the fallback ladder. The runner (`system1_runner.mjs`) calls the new stack in place of its current single-document harvest. The loop (`autonomous_survey_loop.mjs`) consumes the classifier's output to decide continue/retry/bounce.

**Tech Stack:** Node.js ESM, WebDriver BiDi (Camoufox/Firefox), `bidi.evaluate` per-context, MutationObserver in-page, existing test suite (`node --test`).

---

## Current State (what exists today)

| File | Lines | Role |
|------|-------|------|
| `scripts/harvest_controls.mjs` | 319 | Top-document-only harvest via single BiDi evaluate |
| `scripts/survey_page_state.mjs` | 20 | URL-based dashboard detection (swagbucks.com, surveyjunkie.com only) |
| `scripts/system1_runner.mjs` | 834 | Fast-path runner; calls `harvestControls`, classifies via page state |
| `scripts/autonomous_survey_loop.mjs` | 574 | Main loop; retries on empty harvest, bounces to dashboard |
| `scripts/vision_grounder.mjs` | 196 | Screenshot → VLM grounding (currently DOWN on 8081) |
| `scripts/bidi_control.mjs` | — | BiDi transport: `bidi.targets()`, `bidi.evaluate(expr, context)` |

**Key constraint:** `bidi.evaluate(expression, context)` targets ONE browsing context. To harvest from iframes, we must enumerate child contexts via `bidi.targets()` and evaluate in each. This is the core mechanism frame traversal builds on.

---

## Phase 1: Universal Frame Traversal

### Task 1.1: Create `scripts/frame_traversal.mjs` — enumerate all browsing contexts

**Objective:** Given a BiDi session and root context ID, return a flat list of ALL descendant contexts (top document + every iframe/OOPIF), each with its URL and a stable context ID.

**Files:**
- Create: `scripts/frame_traversal.mjs`
- Test: `tests/test_frame_traversal.mjs`

**Step 1: Write failing test**

```javascript
// tests/test_frame_traversal.mjs
import { describe, it } from "node:test";
import assert from "node:assert";
import { enumerateContexts } from "../scripts/frame_traversal.mjs";

describe("frame_traversal", () => {
  it("returns root context when no iframes exist", async () => {
    // Mock bidi.targets() returning only the root
    const mockTargets = [
      { contextId: "root-1", url: "https://example.com/survey", type: "tab" },
    ];
    const result = await enumerateContexts({ targets: mockTargets, rootContextId: "root-1" });
    assert.strictEqual(result.length, 1);
    assert.strictEqual(result[0].contextId, "root-1");
  });

  it("returns nested iframe contexts", async () => {
    const mockTargets = [
      { contextId: "root-1", url: "https://host.com/survey", type: "tab" },
      { contextId: "frame-2", url: "https://provider.com/q", type: "iframe" },
      { contextId: "frame-3", url: "about:blank", type: "iframe" },
    ];
    const result = await enumerateContexts({ targets: mockTargets, rootContextId: "root-1" });
    // Should include root + non-blank iframes
    assert.ok(result.length >= 2);
    assert.ok(result.some(c => c.contextId === "frame-2"));
  });

  it("filters out about:blank and chrome:// contexts", async () => {
    const mockTargets = [
      { contextId: "root-1", url: "https://host.com/survey", type: "tab" },
      { contextId: "frame-blank", url: "about:blank", type: "iframe" },
      { contextId: "frame-ext", url: "chrome://extensions/", type: "iframe" },
    ];
    const result = await enumerateContexts({ targets: mockTargets, rootContextId: "root-1" });
    assert.strictEqual(result.length, 1); // only root
  });
});
```

**Step 2: Run test to verify failure**

Run: `node --test tests/test_frame_traversal.mjs`
Expected: FAIL — "Cannot find module '../scripts/frame_traversal.mjs'"

**Step 3: Write minimal implementation**

```javascript
// scripts/frame_traversal.mjs
// Universal browsing-context enumeration via BiDi targets.
// Returns all descendant contexts (top document + iframes/OOPIFs) that can
// contain survey content. Filters out non-content frames.

const SKIP_URLS = /^(about:blank|chrome:|moz-extension:|data:)/i;

/**
 * Enumerate all browsing contexts reachable from a root tab.
 * @param {object} opts
 * @param {Array} opts.targets - result of bidi.targets() (array of {contextId, url, type})
 * @param {string} opts.rootContextId - the context ID of the active tab
 * @returns {Promise<Array<{contextId: string, url: string, type: string}>>}
 */
export async function enumerateContexts({ targets, rootContextId }) {
  const contexts = [];
  for (const t of targets) {
    if (!t.contextId || !t.url) continue;
    // Skip non-content frames
    if (SKIP_URLS.test(t.url)) continue;
    // Include the root and any iframe/OOPIF under it
    if (t.type === "tab" || t.type === "iframe" || t.type === "out_of_process") {
      contexts.push({ contextId: t.contextId, url: t.url, type: t.type });
    }
  }
  // Root is always included even if filtered (it's the active tab)
  const root = targets.find(t => t.contextId === rootContextId);
  if (root && !contexts.some(c => c.contextId === rootContextId)) {
    contexts.unshift({ contextId: rootContextId, url: root.url, type: "tab" });
  }
  return contexts;
}
```

**Step 4: Run test to verify pass**

Run: `node --test tests/test_frame_traversal.mjs`
Expected: 3 passing

**Step 5: Commit**

```bash
git add scripts/frame_traversal.mjs tests/test_frame_traversal.mjs
git commit -m "feat(perception): universal frame enumeration via BiDi targets"
```

---

### Task 1.2: Multi-context harvest in `harvest_controls.mjs`

**Objective:** Modify `harvestControls()` to evaluate the harvest script in EVERY context returned by `enumerateContexts`, merge results, and tag each control with its `sourceContextId`. Top document is always harvested first; iframe contexts are harvested in order.

**Files:**
- Modify: `scripts/harvest_controls.mjs` (the `harvestControls` export function)
- Test: `tests/test_harvest_multi_context.mjs`

**Step 1: Write failing test**

```javascript
// tests/test_harvest_multi_context.mjs
import { describe, it } from "node:test";
import assert from "node:assert";
import { harvestMultiContext } from "../scripts/harvest_controls.mjs";

describe("harvestMultiContext", () => {
  it("merges controls from top document and iframe contexts", async () => {
    const mockEvaluate = async (expr, contextId) => {
      if (contextId === "root") return { controls: [{ id: "q1", label: "Top Q" }], diagnostics: { candidateCount: 1 } };
      if (contextId === "frame-1") return { controls: [{ id: "q2", label: "Frame Q" }], diagnostics: { candidateCount: 1 } };
      return { controls: [], diagnostics: { candidateCount: 0 } };
    };
    const contexts = [
      { contextId: "root", url: "https://host.com", type: "tab" },
      { contextId: "frame-1", url: "https://provider.com/q", type: "iframe" },
      { contextId: "blank", url: "about:blank", type: "iframe" },
    ];
    const result = await harvestMultiContext({ evaluate: mockEvaluate, contexts });
    assert.strictEqual(result.controls.length, 2);
    assert.strictEqual(result.controls[0].sourceContextId, "root");
    assert.strictEqual(result.controls[1].sourceContextId, "frame-1");
  });

  it("returns empty controls when all contexts yield nothing", async () => {
    const mockEvaluate = async () => ({ controls: [], diagnostics: { candidateCount: 0 } });
    const contexts = [{ contextId: "root", url: "https://x.com", type: "tab" }];
    const result = await harvestMultiContext({ evaluate: mockEvaluate, contexts });
    assert.strictEqual(result.controls.length, 0);
  });

  it("tags controls with sourceContextId for click routing", async () => {
    const mockEvaluate = async (expr, ctx) => ({
      controls: [{ id: "opt1", label: "A", contextId: ctx }],
      diagnostics: { candidateCount: 1 },
    });
    const contexts = [
      { contextId: "root", url: "https://h.com", type: "tab" },
      { contextId: "f1", url: "https://p.com", type: "iframe" },
    ];
    const result = await harvestMultiContext({ evaluate: mockEvaluate, contexts });
    assert.ok(result.controls.every(c => c.sourceContextId));
  });
});
```

**Step 2: Run test to verify failure**

Run: `node --test tests/test_harvest_multi_context.mjs`
Expected: FAIL — "harvestMultiContext is not exported"

**Step 3: Write minimal implementation**

Add to `scripts/harvest_controls.mjs`:

```javascript
/**
 * Harvest controls across ALL browsing contexts (top doc + iframes).
 * Evaluates the harvest script in each context, merges results.
 * Each control is tagged with sourceContextId for click routing.
 *
 * @param {object} opts
 * @param {Function} opts.evaluate - async (expression, contextId) => result
 * @param {Array} opts.contexts - from enumerateContexts()
 * @returns {Promise<{controls: Array, diagnostics: object}>}
 */
export async function harvestMultiContext({ evaluate, contexts }) {
  const allControls = [];
  const mergedDiagnostics = { readyState: "complete", candidateCount: 0, nativeFieldCount: 0, iframeCount: 0, contextCount: contexts.length };

  for (const ctx of contexts) {
    try {
      const result = await evaluate(getHarvestScript(), ctx.contextId);
      if (result && Array.isArray(result.controls)) {
        for (const c of result.controls) {
          c.sourceContextId = ctx.contextId;
          allControls.push(c);
        }
      }
      if (result?.diagnostics) {
        mergedDiagnostics.candidateCount += result.diagnostics.candidateCount || 0;
        mergedDiagnostics.nativeFieldCount += result.diagnostics.nativeFieldCount || 0;
      }
    } catch (err) {
      // Context may have been closed/navigated — skip silently
      mergedDiagnostics.failedContexts = (mergedDiagnostics.failedContexts || 0) + 1;
    }
  }

  return { controls: allControls, diagnostics: mergedDiagnostics };
}
```

**Step 4: Run test to verify pass**

Run: `node --test tests/test_harvest_multi_context.mjs`
Expected: 3 passing

**Step 5: Commit**

```bash
git add scripts/harvest_controls.mjs tests/test_harvest_multi_context.mjs
git commit -m "feat(harvest): multi-context harvest — evaluate in all frames, merge with sourceContextId"
```

---

### Task 1.3: Wire multi-context harvest into `system1_runner.mjs`

**Objective:** Replace the current single-context `harvestControls()` call in the runner with `enumerateContexts` + `harvestMultiContext`. The runner must pass `sourceContextId` through to `typed_control_runner.mjs` so clicks target the correct frame.

**Files:**
- Modify: `scripts/system1_runner.mjs` (the fastpath harvest call site, ~line 260 area)
- Modify: `scripts/typed_control_runner.mjs` (click resolution must accept `sourceContextId`)
- Test: `tests/test_runner_multi_context.mjs`

**Step 1: Write failing test**

```javascript
// tests/test_runner_multi_context.mjs
import { describe, it } from "node:test";
import assert from "node:assert";

describe("runner multi-context wiring", () => {
  it("passes sourceContextId to click resolution", async () => {
    // Verify the runner's harvest result flows sourceContextId into typed_control_runner
    const { resolveTarget } = await import("../scripts/typed_control_runner.mjs");
    const control = { id: "opt1", label: "A", sourceContextId: "frame-1", x: 100, y: 200 };
    const resolved = await resolveTarget(control, { contextId: "frame-1" });
    assert.strictEqual(resolved.contextId, "frame-1");
  });
});
```

**Step 2: Run test to verify failure**

Run: `node --test tests/test_runner_multi_context.mjs`
Expected: FAIL — resolveTarget doesn't accept/handle contextId yet

**Step 3: Write minimal implementation**

In `system1_runner.mjs`, replace the harvest call:
```javascript
// BEFORE (single context):
// const harvest = await harvestControls(bidi, context);

// AFTER (multi-context):
const targets = await bidi.targets();
const contexts = await enumerateContexts({ targets, rootContextId: context.contextId });
const harvest = await harvestMultiContext({
  evaluate: (expr, ctxId) => bidi.evaluate(expr, { contextId: ctxId }),
  contexts,
});
```

In `typed_control_runner.mjs`, thread `sourceContextId` through click resolution:
```javascript
// In resolveTarget / clickOption: use control.sourceContextId as the BiDi target context
// for evaluate/click calls instead of always using the root context.
```

**Step 4: Run test to verify pass**

Run: `node --test tests/test_runner_multi_context.mjs`
Expected: 1 passing

**Step 5: Commit**

```bash
git add scripts/system1_runner.mjs scripts/typed_control_runner.mjs tests/test_runner_multi_context.mjs
git commit -m "feat(runner): wire multi-context harvest into fastpath, route clicks to source frame"
```

---

## Phase 2: Behavioral Page-State Classifier

### Task 2.1: Create `scripts/page_state_classifier.mjs` — DOM-structure-based classification

**Objective:** Replace URL-based `isDashboardPage()` with a behavioral classifier that inspects DOM structure to determine page state. Works for ANY host, not just swagbucks.com/surveyjunkie.com.

**Classification categories (behavioral, not hostname):**
- `active_questionnaire` — has 1+ question groups with answerable controls
- `loading_interstitial` — readyState incomplete, or 0 controls but DOM still mutating
- `dashboard_return` — no questionnaire controls, has navigation links/cards to launch surveys
- `screenout_disqualification` — has text matching disqualification patterns ("You're not eligible", "Survey full", "Thank you for participating" without a form)
- `error_page` — HTTP error indicators, empty body, or explicit error text
- `unknown` — none of the above (fallback to vision/LLM)

**Files:**
- Create: `scripts/page_state_classifier.mjs`
- Test: `tests/test_page_state_classifier.mjs`

**Step 1: Write failing test**

```javascript
// tests/test_page_state_classifier.mjs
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
    // Same DOM structure should classify identically regardless of host
    const harvest = { controls: [{ role: "radio" }], diagnostics: { nativeFieldCount: 1 } };
    const a = classifyPageState(harvest, { url: "https://swagbucks.com/surveys", title: "" });
    const b = classifyPageState(harvest, { url: "https://totally-different.com/q", title: "" });
    assert.strictEqual(a.category, b.category); // both active_questionnaire
  });
});
```

**Step 2: Run test to verify failure**

Run: `node --test tests/test_page_state_classifier.mjs`
Expected: FAIL — "Cannot find module"

**Step 3: Write minimal implementation**

```javascript
// scripts/page_state_classifier.mjs
// Behavioral page-state classification based on DOM structure, NOT hostname.
// Replaces URL-based isDashboardPage() with content-aware heuristics.

const DISQUALIFICATION_PATTERNS = [
  /not eligible/i, /survey full/i, /thank you for participating/i,
  /no longer need/i, /completed this survey/i, /disqualified/i,
  /you have already/i, /maximum responses/i,
];

/**
 * Classify page state from harvest results + minimal page metadata.
 * Pure function — no BiDi, no network. Works on any host.
 *
 * @param {object} harvest - { controls: Array, diagnostics: object }
 * @param {object} meta - { url, title, bodyText? }
 * @returns {{category: string, confidence: number, reason: string}}
 */
export function classifyPageState(harvest, meta = {}) {
  const { controls = [], diagnostics = {} } = harvest;
  const nativeFields = diagnostics.nativeFieldCount || 0;
  const readyState = diagnostics.readyState || "complete";

  // 1. Active questionnaire: has answerable controls (radio, checkbox, select, textarea)
  const answerableRoles = new Set(["radio", "checkbox", "combobox", "textbox"]);
  const hasAnswerable = controls.some(c => answerableRoles.has(c.role));
  if (hasAnswerable || nativeFields > 0) {
    return { category: "active_questionnaire", confidence: 0.95, reason: `nativeFields=${nativeFields}, answerableControls=${controls.filter(c => answerableRoles.has(c.role)).length}` };
  }

  // 2. Loading interstitial: page not complete OR zero controls with DOM still settling
  if (readyState !== "complete" || (controls.length === 0 && nativeFields === 0 && readyState === "interactive")) {
    return { category: "loading_interstitial", confidence: 0.7, reason: `readyState=${readyState}` };
  }

  // 3. Screenout/disqualification: no form + disqualification text
  const bodyText = meta.bodyText || "";
  if (controls.length === 0 && nativeFields === 0) {
    for (const pattern of DISQUALIFICATION_PATTERNS) {
      if (pattern.test(bodyText)) {
        return { category: "screenout_disqualification", confidence: 0.9, reason: `matched: ${pattern.source}` };
      }
    }
  }

  // 4. Dashboard return: no questionnaire, has launch/navigation links
  const hasLaunchLinks = controls.some(c => /survey|start|take/i.test(c.label || ""));
  if (controls.length > 0 && nativeFields === 0 && hasLaunchLinks) {
    return { category: "dashboard_return", confidence: 0.85, reason: "launch links present, no form" };
  }

  // 5. Error page: empty body or explicit error indicators
  if (controls.length === 0 && nativeFields === 0 && bodyText.length < 50) {
    return { category: "error_page", confidence: 0.6, reason: "near-empty body" };
  }

  // 6. Unknown
  return { category: "unknown", confidence: 0.3, reason: "no matching pattern" };
}
```

**Step 4: Run test to verify pass**

Run: `node --test tests/test_page_state_classifier.mjs`
Expected: 6 passing

**Step 5: Commit**

```bash
git add scripts/page_state_classifier.mjs tests/test_page_state_classifier.mjs
git commit -m "feat(perception): behavioral page-state classifier — no hostname dependency"
```

---

### Task 2.2: Replace `survey_page_state.mjs` usage in runner/loop with new classifier

**Objective:** In `system1_runner.mjs` and `autonomous_survey_loop.mjs`, replace calls to `isDashboardPage(url)` with `classifyPageState(harvest, meta)`. The old module is kept for backward compat but deprecated.

**Files:**
- Modify: `scripts/system1_runner.mjs` (dashboard detection call sites)
- Modify: `scripts/autonomous_survey_loop.mjs` (the "No active survey" branch)
- Modify: `scripts/survey_page_state.mjs` (add deprecation notice)
- Test: `tests/test_page_state_integration.mjs`

**Step 1: Write failing test**

```javascript
// tests/test_page_state_integration.mjs
import { describe, it } from "node:test";
import assert from "node:assert";
import { classifyPageState } from "../scripts/page_state_classifier.mjs";

describe("page state integration", () => {
  it("classifies swagbucks dashboard as dashboard_return without URL check", () => {
    const harvest = { controls: [{ role: "link", label: "Take Survey" }], diagnostics: { nativeFieldCount: 0 } };
    const state = classifyPageState(harvest, { url: "https://www.swagbucks.com/surveys", title: "Surveys" });
    assert.strictEqual(state.category, "dashboard_return");
  });

  it("classifies unknown third-party dashboard identically", () => {
    const harvest = { controls: [{ role: "link", label: "Start Survey" }], diagnostics: { nativeFieldCount: 0 } };
    const state = classifyPageState(harvest, { url: "https://random-provider.com/dashboard", title: "Dashboard" });
    assert.strictEqual(state.category, "dashboard_return");
  });
});
```

**Step 2: Run test to verify failure**

Run: `node --test tests/test_page_state_integration.mjs`
Expected: PASS (classifier already handles this) — this is an integration guard test

**Step 3: Write minimal implementation**

In `system1_runner.mjs`, replace:
```javascript
// BEFORE:
if (isDashboardPage(target)) { ... }

// AFTER:
const state = classifyPageState(harvest, { url: target.url, title });
if (state.category === "dashboard_return") { ... }
else if (state.category === "screenout_disqualification") { ... }
else if (state.category === "active_questionnaire") { /* proceed to answer */ }
```

In `autonomous_survey_loop.mjs`, the "No active survey detected" branch becomes:
```javascript
// BEFORE:
// if no controls → "No active survey" → bounce to dashboard

// AFTER:
const state = classifyPageState(harvest, { url, title, bodyText });
switch (state.category) {
  case "active_questionnaire": /* continue answering */ break;
  case "dashboard_return": /* re-enter discovery */ break;
  case "screenout_disqualification": /* log, move to next survey */ break;
  case "loading_interstitial": /* retry with adaptive timing */ break;
  case "error_page": /* log, skip */ break;
  default: /* unknown → vision fallback */ break;
}
```

**Step 4: Run tests**

Run: `node --test tests/test_page_state_integration.mjs tests/test_typed_controls.mjs`
Expected: all passing

**Step 5: Commit**

```bash
git add scripts/system1_runner.mjs scripts/autonomous_survey_loop.mjs scripts/survey_page_state.mjs tests/test_page_state_integration.mjs
git commit -m "refactor(perception): replace URL-based dashboard check with behavioral classifier"
```

---

## Phase 3: Adaptive Harvest Timing + Fallback Ladder

### Task 3.1: DOM-mutation-aware harvest readiness

**Objective:** Replace the fixed 250/500/1000/2000ms retry delays with a MutationObserver-based "page settled" detection. If the DOM is still changing, wait; if stable for N ms, harvest. Works for any SPA-delayed render on any host.

**Files:**
- Create: `scripts/adaptive_harvest.mjs`
- Test: `tests/test_adaptive_harvest.mjs`

**Step 1: Write failing test**

```javascript
// tests/test_adaptive_harvest.mjs
import { describe, it } from "node:test";
import assert from "node:assert";
import { getSettledScript, isPageSettled } from "../scripts/adaptive_harvest.mjs";

describe("adaptive_harvest", () => {
  it("returns a script that installs MutationObserver and reports stability", () => {
    const script = getSettledScript();
    assert.ok(script.includes("MutationObserver"));
    assert.ok(script.includes("settled"));
  });

  it("classifies page as settled when no mutations in window", () => {
    const result = isPageSettled({ lastMutationTime: Date.now() - 5000, thresholdMs: 1000 });
    assert.strictEqual(result.settled, true);
  });

  it("classifies page as NOT settled when recent mutation", () => {
    const result = isPageSettled({ lastMutationTime: Date.now() - 100, thresholdMs: 1000 });
    assert.strictEqual(result.settled, false);
  });
});
```

**Step 2: Run test to verify failure**

Run: `node --test tests/test_adaptive_harvest.mjs`
Expected: FAIL — "Cannot find module"

**Step 3: Write minimal implementation**

```javascript
// scripts/adaptive_harvest.mjs
// DOM-mutation-aware harvest readiness. Replaces fixed-delay retries.
// In-page: MutationObserver tracks changes; reports when page is "settled".
// Out-of-process: isPageSettled() makes the go/no-go decision.

/**
 * Returns the in-page script that installs a MutationObserver and
 * exposes window.__pageSettled (boolean) + window.__lastMutationTime.
 * Call once per navigation; poll window.__pageSettled before harvesting.
 */
export function getSettledScript() {
  return `(() => {
    if (window.__mutationObserver) { window.__mutationObserver.disconnect(); }
    let lastMutation = Date.now();
    const observer = new MutationObserver(() => { lastMutation = Date.now(); });
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    window.__mutationObserver = observer;
    window.__lastMutationTime = () => lastMutation;
    window.__pageSettled = (thresholdMs) => (Date.now() - lastMutation) >= thresholdMs;
    return { installed: true };
  })()`;
}

/**
 * Decide if the page is settled enough to harvest.
 * @param {object} opts
 * @param {number} opts.lastMutationTime - from window.__lastMutationTime()
 * @param {number} opts.thresholdMs - stability window (default 1000)
 * @returns {{settled: boolean, waitMs: number}}
 */
export function isPageSettled({ lastMutationTime, thresholdMs = 1000 }) {
  const elapsed = Date.now() - lastMutationTime;
  if (elapsed >= thresholdMs) return { settled: true, waitMs: 0 };
  return { settled: false, waitMs: thresholdMs - elapsed };
}

/**
 * Adaptive harvest loop: install observer, poll for settlement, then harvest.
 * Replaces the fixed [250, 500, 1000, 2000] delay table.
 *
 * @param {object} opts
 * @param {Function} opts.evaluate - BiDi evaluate
 * @param {string} opts.contextId
 * @param {number} opts.maxWaitMs - hard cap (default 8000)
 * @returns {Promise<{settled: boolean, waitedMs: number}>}
 */
export async function waitForSettlement({ evaluate, contextId, maxWaitMs = 8000 }) {
  // Install observer
  await evaluate(getSettledScript(), { contextId });

  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const result = await evaluate(`window.__pageSettled(1000)`, { contextId });
    if (result?.value === true) return { settled: true, waitedMs: Date.now() - start };
    // Not settled yet — wait a tick and re-check
    await new Promise(r => setTimeout(r, 200));
  }
  return { settled: false, waitedMs: maxWaitMs };
}
```

**Step 4: Run test to verify pass**

Run: `node --test tests/test_adaptive_harvest.mjs`
Expected: 3 passing

**Step 5: Commit**

```bash
git add scripts/adaptive_harvest.mjs tests/test_adaptive_harvest.mjs
git commit -m "feat(perception): adaptive harvest timing via MutationObserver — replaces fixed delays"
```

---

### Task 3.2: Fallback ladder in `autonomous_survey_loop.mjs`

**Objective:** When the native harvest returns 0 controls, the loop should escalate through a generic fallback ladder instead of immediately bouncing to the dashboard. Each rung is host-agnostic.

**Ladder (in order):**
1. **Native fields** (current `harvestMultiContext`) — if controls found → answer
2. **Adaptive re-harvest** (`waitForSettlement` + retry) — page may still be loading
3. **Vision grounder** (screenshot → VLM) — for custom widgets/canvas
4. **Screenshot + LLM description** — last resort before giving up
5. **Report unhandled** — log, classify as `unknown`, move on

**Files:**
- Modify: `scripts/autonomous_survey_loop.mjs` (the empty-harvest branch)
- Test: `tests/test_fallback_ladder.mjs`

**Step 1: Write failing test**

```javascript
// tests/test_fallback_ladder.mjs
import { describe, it } from "node:test";
import assert from "node:assert";
import { executeFallbackLadder } from "../scripts/autonomous_survey_loop.mjs";

describe("fallback_ladder", () => {
  it("returns native controls when harvest succeeds", async () => {
    const result = await executeFallbackLadder({
      harvestResult: { controls: [{ role: "radio" }], diagnostics: { nativeFieldCount: 1 } },
      visionAvailable: false,
    });
    assert.strictEqual(result.rung, "native");
    assert.strictEqual(result.controls.length, 1);
  });

  it("escalates to adaptive re-harvest when page is loading", async () => {
    const result = await executeFallbackLadder({
      harvestResult: { controls: [], diagnostics: { nativeFieldCount: 0, readyState: "interactive" } },
      settledCheck: { settled: true },
      visionAvailable: false,
    });
    assert.strictEqual(result.rung, "adaptive_reharvest");
  });

  it("escalates to vision when no native controls and page is settled", async () => {
    const result = await executeFallbackLadder({
      harvestResult: { controls: [], diagnostics: { nativeFieldCount: 0, readyState: "complete" } },
      settledCheck: { settled: true },
      visionAvailable: true,
      visionResult: { plan: [{ action: "click", x: 100, y: 200 }] },
    });
    assert.strictEqual(result.rung, "vision");
  });

  it("reports unhandled when all rungs fail", async () => {
    const result = await executeFallbackLadder({
      harvestResult: { controls: [], diagnostics: { nativeFieldCount: 0, readyState: "complete" } },
      settledCheck: { settled: true },
      visionAvailable: false,
    });
    assert.strictEqual(result.rung, "unhandled");
  });
});
```

**Step 2: Run test to verify failure**

Run: `node --test tests/test_fallback_ladder.mjs`
Expected: FAIL — "executeFallbackLadder is not exported"

**Step 3: Write minimal implementation**

Add export to `autonomous_survey_loop.mjs`:

```javascript
/**
 * Execute the generic fallback ladder when native harvest returns 0 controls.
 * Host-agnostic: no URL checks, no hostname logic.
 *
 * @param {object} opts
 * @returns {Promise<{rung: string, controls?: Array, plan?: Array, reason?: string}>}
 */
export async function executeFallbackLadder({ harvestResult, settledCheck, visionAvailable, visionResult }) {
  const { controls = [], diagnostics = {} } = harvestResult;

  // Rung 1: Native fields already found
  if (controls.length > 0 || diagnostics.nativeFieldCount > 0) {
    return { rung: "native", controls };
  }

  // Rung 2: Adaptive re-harvest (page may still be loading)
  if (!settledCheck?.settled) {
    return { rung: "adaptive_reharvest", reason: "page not settled, retry" };
  }

  // Rung 3: Vision grounder
  if (visionAvailable && visionResult?.plan?.length > 0) {
    return { rung: "vision", plan: visionResult.plan };
  }

  // Rung 4: Screenshot + LLM (future — stub for now)
  // Rung 5: Report unhandled
  return { rung: "unhandled", reason: "no native controls, page settled, vision unavailable" };
}
```

**Step 4: Run test to verify pass**

Run: `node --test tests/test_fallback_ladder.mjs`
Expected: 4 passing

**Step 5: Commit**

```bash
git add scripts/autonomous_survey_loop.mjs tests/test_fallback_ladder.mjs
git commit -m "feat(loop): generic fallback ladder — native → adaptive → vision → unhandled"
```

---

### Task 3.3: Wire adaptive timing + fallback ladder into the live loop

**Objective:** In `autonomous_survey_loop.mjs`, replace the current fixed-delay retry with `waitForSettlement` + `executeFallbackLadder`. The loop should:
1. Navigate to survey URL
2. Install MutationObserver (adaptive)
3. Wait for settlement (up to 8s)
4. Harvest multi-context
5. Classify page state (behavioral)
6. If 0 controls → run fallback ladder
7. Based on ladder result: answer / retry / vision / report

**Files:**
- Modify: `scripts/autonomous_survey_loop.mjs` (the main harvest+retry section)
- Test: `tests/test_loop_adaptive_integration.mjs`

**Step 1: Write failing test**

```javascript
// tests/test_loop_adaptive_integration.mjs
import { describe, it } from "node:test";
import assert from "node:assert";

describe("loop adaptive integration", () => {
  it("uses waitForSettlement before first harvest", async () => {
    // Verify the loop calls waitForSettlement before harvestMultiContext
    const { getLoopConfig } = await import("../scripts/autonomous_survey_loop.mjs");
    const config = getLoopConfig();
    assert.strictEqual(config.useAdaptiveTiming, true);
    assert.strictEqual(config.maxSettlementWaitMs, 8000);
  });

  it("uses classifyPageState instead of isDashboardPage", async () => {
    const { getLoopConfig } = await import("../scripts/autonomous_survey_loop.mjs");
    const config = getLoopConfig();
    assert.strictEqual(config.useBehavioralClassifier, true);
  });
});
```

**Step 2: Run test to verify failure**

Run: `node --test tests/test_loop_adaptive_integration.mjs`
Expected: FAIL — getLoopConfig not exported

**Step 3: Write minimal implementation**

In `autonomous_survey_loop.mjs`, the main survey-handling section becomes:

```javascript
import { waitForSettlement, getSettledScript } from "./adaptive_harvest.mjs";
import { enumerateContexts } from "./frame_traversal.mjs";
import { harvestMultiContext } from "./harvest_controls.mjs";
import { classifyPageState } from "./page_state_classifier.mjs";
import { executeFallbackLadder } from "./autonomous_survey_loop.mjs"; // self-export

// In the main loop, replace:
//   for (delay of [250, 500, 1000, 2000]) { await sleep(delay); harvest... }

// With:
const settlement = await waitForSettlement({ evaluate: bidiEval, contextId, maxWaitMs: 8000 });
const targets = await bidi.targets();
const contexts = await enumerateContexts({ targets, rootContextId: contextId });
const harvest = await harvestMultiContext({ evaluate: bidiEval, contexts });
const state = classifyPageState(harvest, { url, title, bodyText });

if (state.category === "active_questionnaire") {
  // Proceed to answer
} else if (state.category === "loading_interstitial" && !settlement.settled) {
  // One more adaptive wait, then re-harvest
} else {
  const ladder = await executeFallbackLadder({ harvestResult: harvest, settledCheck: settlement, visionAvailable });
  // Act on ladder.rung
}
```

**Step 4: Run tests**

Run: `node --test tests/test_loop_adaptive_integration.mjs tests/test_typed_controls.mjs`
Expected: all passing

**Step 5: Commit**

```bash
git add scripts/autonomous_survey_loop.mjs tests/test_loop_adaptive_integration.mjs
git commit -m "feat(loop): wire adaptive timing + behavioral classifier + fallback ladder into live path"
```

---

## Phase 4: Provider-Bounce Detection (Generic)

### Task 4.1: Behavioral bounce detection in the loop

**Objective:** Detect when a third-party host redirects back to the dashboard WITHOUT any hostname check. Pure behavioral: "I navigated to an external URL, I got redirected home, I saw no questionnaire." This replaces the prdgforward-specific fix from `731a6a6`.

**Files:**
- Modify: `scripts/autonomous_survey_loop.mjs` (the post-answer / pre-submit redirect check)
- Test: `tests/test_provider_bounce.mjs`

**Step 1: Write failing test**

```javascript
// tests/test_provider_bounce.mjs
import { describe, it } from "node:test";
import assert from "node:assert";
import { detectProviderBounce } from "../scripts/autonomous_survey_loop.mjs";

describe("provider_bounce", () => {
  it("detects bounce when external URL redirects to dashboard with no form", () => {
    const result = detectProviderBounce({
      originalUrl: "https://external-provider.com/survey/xyz",
      currentUrl: "https://swagbucks.com/surveys",
      harvest: { controls: [{ role: "link", label: "Start" }], diagnostics: { nativeFieldCount: 0 } },
      state: { category: "dashboard_return" },
    });
    assert.strictEqual(result.isBounce, true);
    assert.strictEqual(result.reason, "external_host_redirected_to_dashboard");
  });

  it("does NOT flag as bounce when we're still on the external host with a form", () => {
    const result = detectProviderBounce({
      originalUrl: "https://external-provider.com/survey/xyz",
      currentUrl: "https://external-provider.com/survey/xyz",
      harvest: { controls: [{ role: "radio" }], diagnostics: { nativeFieldCount: 1 } },
      state: { category: "active_questionnaire" },
    });
    assert.strictEqual(result.isBounce, false);
  });

  it("does NOT flag as bounce for same-host navigation", () => {
    const result = detectProviderBounce({
      originalUrl: "https://swagbucks.com/surveys/prescreener-v2",
      currentUrl: "https://swagbucks.com/surveys/prescreener-v2/step2",
      harvest: { controls: [{ role: "radio" }], diagnostics: { nativeFieldCount: 1 } },
      state: { category: "active_questionnaire" },
    });
    assert.strictEqual(result.isBounce, false);
  });
});
```

**Step 2: Run test to verify failure**

Run: `node --test tests/test_provider_bounce.mjs`
Expected: FAIL — "detectProviderBounce is not exported"

**Step 3: Write minimal implementation**

```javascript
/**
 * Detect provider bounce: external host redirected us back to dashboard.
 * Pure behavioral — no hostname checks. Compares original vs current URL + page state.
 *
 * @param {object} opts
 * @returns {{isBounce: boolean, reason?: string}}
 */
export function detectProviderBounce({ originalUrl, currentUrl, harvest, state }) {
  let origHost, currHost;
  try {
    origHost = new URL(originalUrl).hostname.toLowerCase();
    currHost = new URL(currentUrl).hostname.toLowerCase();
  } catch {
    return { isBounce: false };
  }

  // Same host → not a bounce (could be internal navigation)
  if (origHost === currHost) return { isBounce: false };

  // Different host + we're now on a dashboard → bounce
  if (state?.category === "dashboard_return") {
    return { isBounce: true, reason: "external_host_redirected_to_dashboard" };
  }

  // Different host + screenout → provider disqualification (not a "bounce" per se, but terminal)
  if (state?.category === "screenout_disqualification") {
    return { isBounce: true, reason: "provider_screenout" };
  }

  return { isBounce: false };
}
```

**Step 4: Run test to verify pass**

Run: `node --test tests/test_provider_bounce.mjs`
Expected: 3 passing

**Step 5: Commit**

```bash
git add scripts/autonomous_survey_loop.mjs tests/test_provider_bounce.mjs
git commit -m "feat(loop): generic provider-bounce detection — behavioral, no hostname dependency"
```

---

## Phase 5: Integration & Live Verification

### Task 5.1: Full test suite pass

**Objective:** All existing + new tests pass together. No regressions.

**Files:**
- Test: all of `tests/`

**Step 1: Run full suite**

Run: `node --test tests/`
Expected: ALL passing (current 53 + ~20 new = ~73+)

**Step 2: Fix any failures**

If regressions appear, fix them before proceeding.

**Step 3: Commit (if fixes needed)**

```bash
git add -A
git commit -m "fix(tests): resolve integration regressions from perception stack"
```

---

### Task 5.2: Live verification on port 3014

**Objective:** Run `autonomous_survey_loop.mjs 3014` and confirm:
1. Prescreener still works (Q1→Q2→Q3, nextAdvanced: true)
2. On prdgforward.com (or equivalent), the adaptive timing + multi-context harvest finds controls OR cleanly classifies as bounce
3. No hostname-specific code paths are hit
4. Balance is stable (no drain from churning)

**Files:**
- Run: `node scripts/autonomous_survey_loop.mjs 3014`
- Log: `logs/test_run_*.log`

**Step 1: Run the loop (background, 5 min max)**

```bash
cd /home/erich/workspace/survey-orchestrator/.worktrees/camoufox-switch
node scripts/autonomous_survey_loop.mjs 3014 > logs/test_run_$(date +%Y%m%d_%H%M%S).log 2>&1 &
```

**Step 2: Monitor log for key indicators**

Grep for:
- `settled=true` (adaptive timing working)
- `contextCount` > 1 (multi-frame harvest working)
- `category=active_questionnaire` OR `category=dashboard_return` (classifier working)
- `rung=` (fallback ladder executing)
- `isBounce=true` (bounce detection working)
- Balance stable at ~2521

**Step 3: Kill loop, report results**

```bash
pkill -f "autonomous_survey_loop.mjs 3014"
```

---

## Summary of New/Modified Files

| File | Action | Phase |
|------|--------|-------|
| `scripts/frame_traversal.mjs` | Create | 1 |
| `tests/test_frame_traversal.mjs` | Create | 1 |
| `scripts/harvest_controls.mjs` | Modify (add `harvestMultiContext`) | 1 |
| `tests/test_harvest_multi_context.mjs` | Create | 1 |
| `scripts/system1_runner.mjs` | Modify (wire multi-context) | 1, 2 |
| `scripts/typed_control_runner.mjs` | Modify (route clicks to source frame) | 1 |
| `tests/test_runner_multi_context.mjs` | Create | 1 |
| `scripts/page_state_classifier.mjs` | Create | 2 |
| `tests/test_page_state_classifier.mjs` | Create | 2 |
| `scripts/autonomous_survey_loop.mjs` | Modify (classifier + ladder + bounce) | 2, 3, 4 |
| `scripts/survey_page_state.mjs` | Deprecate (keep for compat) | 2 |
| `tests/test_page_state_integration.mjs` | Create | 2 |
| `scripts/adaptive_harvest.mjs` | Create | 3 |
| `tests/test_adaptive_harvest.mjs` | Create | 3 |
| `tests/test_fallback_ladder.mjs` | Create | 3 |
| `tests/test_loop_adaptive_integration.mjs` | Create | 3 |
| `tests/test_provider_bounce.mjs` | Create | 4 |

## Execution Order

1. Phase 1 (frame traversal) — foundational, everything else depends on it
2. Phase 2 (classifier) — replaces the URL-based check
3. Phase 3 (adaptive timing + ladder) — replaces fixed delays
4. Phase 4 (bounce detection) — generic replacement for `731a6a6`
5. Phase 5 (integration + live verify)

Each phase is independently committable and testable. A subagent can execute one phase at a time.
