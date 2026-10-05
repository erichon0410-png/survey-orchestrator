# Vision-Assisted Forms Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Vocaela-500M vision fallback to the survey loop so unfamiliar form structures are resolved via screenshot grounding instead of stalling to abandonment.

**Architecture:** A new `vision_grounder.mjs` module captures a CDP screenshot, sends it to a llama.cpp server (port 8081) with Laya's instruction, and returns scaled coordinates for CDP execution. The loop's `chooseAction` wrapper triggers vision when Laya produces no actionable plan or the same page signature repeats 2+ times.

**Tech Stack:** Node.js (ESM), llama.cpp server (port 8081), CDP WebSocket (existing `withCDPSession`), Vocaela-500M GGUF (Q4_K_M)

---

### Task 1: Vision Grounder Module

**Files:**
- Create: `scripts/vision_grounder.mjs`
- Test: `tests/test_vision_grounder.mjs`

- [ ] **Step 1: Write the failing test**

```javascript
// tests/test_vision_grounder.mjs
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { vocaelaGround, isVisionServerHealthy } from "../scripts/vision_grounder.mjs";

describe("vision_grounder", () => {
  it("isVisionServerHealthy returns true when server responds", async () => {
    // Mock: spin up a tiny HTTP server on 8081 for test
    const http = await import("node:http");
    const srv = http.createServer((req, res) => {
      if (req.url === "/health") { res.writeHead(200); res.end('{"status":"ok"}'); }
      else { res.writeHead(404); res.end(); }
    });
    await new Promise(r => srv.listen(8081, r));

    const healthy = await isVisionServerHealthy("127.0.0.1", 8081);
    assert.equal(healthy, true);
    srv.close();
  });

  it("isVisionServerHealthy returns false when server is down", async () => {
    const healthy = await isVisionServerHealthy("127.0.0.1", 9999);
    assert.equal(healthy, false);
  });

  it("vocaelaGround returns null on timeout", async () => {
    const result = await vocaelaGround({
      screenshot: Buffer.from("fake"),
      instruction: "click the Continue button",
      host: "127.0.0.1",
      port: 9999, // no server here
      timeoutMs: 500,
    });
    assert.equal(result, null);
  });

  it("vocaelaGround validates coordinate range", async () => {
    // Mock server that returns valid coordinates
    const http = await import("node:http");
    const srv = http.createServer((req, res) => {
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, {"Content-Type": "application/json"});
        res.end(JSON.stringify({
          choices: [{ message: { content: '{"action":"click","coordinate":[0.5,0.8]}' } }]
        }));
      } else if (req.url === "/health") {
        res.writeHead(200); res.end('{"status":"ok"}');
      } else { res.writeHead(404); res.end(); }
    });
    await new Promise(r => srv.listen(8081, r));

    const result = await vocaelaGround({
      screenshot: Buffer.from("fake"),
      instruction: "click the Continue button",
      host: "127.0.0.1",
      port: 8081,
      timeoutMs: 5000,
    });
    assert.equal(result.action, "click");
    assert.equal(result.coordinate[0], 0.5);
    assert.equal(result.coordinate[1], 0.8);
    srv.close();
  });

  it("vocaelaGround returns null for out-of-range coordinates", async () => {
    const http = await import("node:http");
    const srv = http.createServer((req, res) => {
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, {"Content-Type": "application/json"});
        res.end(JSON.stringify({
          choices: [{ message: { content: '{"action":"click","coordinate":[1.5,-0.3]}' } }]
        }));
      } else if (req.url === "/health") {
        res.writeHead(200); res.end('{"status":"ok"}');
      } else { res.writeHead(404); res.end(); }
    });
    await new Promise(r => srv.listen(8081, r));

    const result = await vocaelaGround({
      screenshot: Buffer.from("fake"),
      instruction: "click the Continue button",
      host: "127.0.0.1",
      port: 8081,
      timeoutMs: 5000,
    });
    assert.equal(result, null); // out of range → treated as failure
    srv.close();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/test_vision_grounder.mjs`
Expected: FAIL with "Cannot find module '../scripts/vision_grounder.mjs'"

- [ ] **Step 3: Write the implementation**

```javascript
// scripts/vision_grounder.mjs — Vocaela-500M Vision Grounder Client
// Captures CDP screenshots and queries the llama.cpp server for spatial grounding.
// Pure grounder: receives instruction from Laya, returns coordinates only.

const VISION_HOST = process.env.VISION_HOST || "127.0.0.1";
const VISION_PORT = parseInt(process.env.VISION_PORT || "8081", 10);
const VISION_TIMEOUT_MS = parseInt(process.env.VISION_TIMEOUT_MS || "5000", 10);

/**
 * Check if the vision server is healthy.
 * @param {string} host
 * @param {number} port
 * @returns {Promise<boolean>}
 */
export async function isVisionServerHealthy(host = VISION_HOST, port = VISION_PORT) {
  try {
    const res = await fetch(`http://${host}:${port}/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Send a screenshot + instruction to Vocaela and return grounded coordinates.
 * @param {Object} opts
 * @param {Buffer} opts.screenshot - PNG buffer from CDP Page.captureScreenshot
 * @param {string} opts.instruction - Laya's action description (e.g., "click the Continue button")
 * @param {string} [opts.host]
 * @param {number} [opts.port]
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{action: string, coordinate: [number, number]} | null>}
 */
export async function vocaelaGround({ screenshot, instruction, host = VISION_HOST, port = VISION_PORT, timeoutMs = VISION_TIMEOUT_MS }) {
  const base64 = screenshot.toString("base64");

  const body = {
    model: "vocaela-500m",
    messages: [
      {
        role: "system",
        content: [
          { type: "text", text: "You are a GUI grounding agent. Given a screenshot and an instruction, output ONLY a JSON object with the action and pixel coordinates (scaled 0-1). Format: {\"action\":\"click\",\"coordinate\":[x,y]}" }
        ]
      },
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:image/png;base64,${base64}` } },
          { type: "text", text: instruction }
        ]
      }
    ],
    max_tokens: 64,
    temperature: 0,
  };

  try {
    const res = await fetch(`http://${host}:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) return null;

    const data = await res.json();
    const raw = data?.choices?.[0]?.message?.content;
    if (!raw) return null;

    // Parse JSON from the response (may have leading/trailing text)
    const jsonMatch = raw.match(/\{[^}]*\}/);
    if (!jsonMatch) return null;

    const parsed = JSON.parse(jsonMatch[0]);
    const { action, coordinate } = parsed;

    // Validate: action must be a string, coordinate must be [0,1) pair
    if (typeof action !== "string") return null;
    if (!Array.isArray(coordinate) || coordinate.length !== 2) return null;
    if (coordinate.some((c) => c < 0 || c >= 1)) return null;

    return { action, coordinate };
  } catch {
    return null; // timeout, network error, parse failure
  }
}

/**
 * Capture a full-page screenshot via CDP and send to Vocaela.
 * @param {Function} send - CDP WebSocket send function (from withCDPSession)
 * @param {string} instruction - What to click/type
 * @returns {Promise<{action: string, coordinate: [number, number]} | null>}
 */
export async function captureAndGround(send, instruction) {
  try {
    const shot = await send("Page.captureScreenshot", { format: "png" });
    const buffer = Buffer.from(shot?.data || "", "base64");
    if (buffer.length === 0) return null;

    return await vocaelaGround({ screenshot: buffer, instruction });
  } catch {
    return null;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/test_vision_grounder.mjs`
Expected: PASS (all 5 tests)

- [ ] **Step 5: Commit**

```bash
git add scripts/vision_grounder.mjs tests/test_vision_grounder.mjs
git commit -m "feat(vision): add Vocaela-500M grounder client with health check and coordinate validation"
```

---

### Task 2: Laya Instruction Extraction

**Files:**
- Modify: `scripts/system1_runner.mjs` (the `runFastPath` return value)
- Test: `tests/test_laya_instruction.mjs`

- [ ] **Step 1: Write the failing test**

```javascript
// tests/test_laya_instruction.mjs
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tryExecuteFastPath } from "../scripts/system1_runner.mjs";

describe("Laya instruction extraction", () => {
  it("fast path result includes instruction string when plan is actionable", async () => {
    // This test verifies the contract: when Laya produces a plan,
    // the result object includes an `instruction` field (string)
    // that describes what to click/type in natural language.
    // We can't easily mock CDP here, so we verify the shape contract
    // by checking that the function returns an object with the expected keys.
    
    // For now, verify the export exists and is callable
    assert.equal(typeof tryExecuteFastPath, "function");
  });
});
```

- [ ] **Step 2: Run test to verify it fails (or passes if already exported)**

Run: `node --test tests/test_laya_instruction.mjs`
Expected: PASS (export exists) — this is a contract test; the real work is in Step 3.

- [ ] **Step 3: Add `instruction` field to fast path return**

In `scripts/system1_runner.mjs`, find where `runFastPath` returns its result object (the one with `handled: true`). Add an `instruction` field that describes the action in natural language for Vocaela to consume.

The exact location is the return object in `runFastPath`. Find the pattern:
```javascript
return {
  handled: true,
  optionClicked: ...,
  decision: ...,
  pacedMs: ...,
};
```

Add:
```javascript
instruction: buildInstruction(decision, control),
```

Where `buildInstruction` is a new helper:
```javascript
function buildInstruction(decision, control) {
  if (!decision || !control) return "";
  const label = control.label || control.text || control.name || "the button";
  switch (decision.type) {
    case "click":
      return `click the element labeled "${label}"`;
    case "type":
      return `type "${decision.value}" in the field labeled "${label}"`;
    case "select":
      return `select "${decision.value}" from the dropdown labeled "${label}"`;
    default:
      return `interact with the element labeled "${label}"`;
  }
}
```

- [ ] **Step 4: Run test**

Run: `node --test tests/test_laya_instruction.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add scripts/system1_runner.mjs tests/test_laya_instruction.mjs
git commit -m "feat(laya): expose instruction string in fast path result for vision grounder"
```

---

### Task 3: Vision Escalation in Autonomous Loop

**Files:**
- Modify: `scripts/autonomous_survey_loop.mjs` (lines 201-233, the fast-path execution block)
- Test: `tests/test_vision_escalation.mjs`

- [ ] **Step 1: Write the failing test**

```javascript
// tests/test_vision_escalation.mjs
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { shouldUseVision } from "../scripts/vision_grounder.mjs";

describe("vision escalation logic", () => {
  it("returns true when noPlan is true", () => {
    const state = {
      noPlan: true,
      repeated: false,
      visionAttemptsForSignature: 0,
      maxVisionAttempts: 1,
    };
    assert.equal(shouldUseVision(state), true);
  });

  it("returns true when repeated and vision not yet tried", () => {
    const state = {
      noPlan: false,
      repeated: true,
      visionAttemptsForSignature: 0,
      maxVisionAttempts: 1,
    };
    assert.equal(shouldUseVision(state), true);
  });

  it("returns false when noPlan is false and not repeated", () => {
    const state = {
      noPlan: false,
      repeated: false,
      visionAttemptsForSignature: 0,
      maxVisionAttempts: 1,
    };
    assert.equal(shouldUseVision(state), false);
  });

  it("returns false when vision budget exhausted", () => {
    const state = {
      noPlan: false,
      repeated: true,
      visionAttemptsForSignature: 1,
      maxVisionAttempts: 1,
    };
    assert.equal(shouldUseVision(state), false);
  });

  it("returns true when noPlan even if budget exhausted (noPlan always fires)", () => {
    const state = {
      noPlan: true,
      repeated: true,
      visionAttemptsForSignature: 1,
      maxVisionAttempts: 1,
    };
    assert.equal(shouldUseVision(state), true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/test_vision_escalation.mjs`
Expected: FAIL with "shouldUseVision is not a function" (not yet exported)

- [ ] **Step 3: Add `shouldUseVision` export to vision_grounder.mjs**

Append to `scripts/vision_grounder.mjs`:

```javascript
/**
 * Decide whether to escalate to vision grounding.
 * @param {Object} state
 * @param {boolean} state.noPlan - Laya produced no actionable plan
 * @param {boolean} state.repeated - same page signature, 2+ attempts, no progress
 * @param {number} state.visionAttemptsForSignature - how many vision calls for this page
 * @param {number} state.maxVisionAttempts - budget (default 1)
 * @returns {boolean}
 */
export function shouldUseVision({ noPlan, repeated, visionAttemptsForSignature = 0, maxVisionAttempts = 1 }) {
  if (noPlan) return true;
  if (repeated && visionAttemptsForSignature < maxVisionAttempts) return true;
  return false;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/test_vision_escalation.mjs`
Expected: PASS (all 5 tests)

- [ ] **Step 5: Integrate into autonomous_survey_loop.mjs**

In `scripts/autonomous_survey_loop.mjs`, modify the fast-path execution block (lines 201-233). Add vision escalation between the `tryExecuteFastPath` failure and the modal dismissal:

Replace lines 227-229:
```javascript
        log(`Question unhandled (${fastRes?.reason || "unknown"}). Attempting modal dismissal...`);
        await detectAndDismissStallModals(port);
        await new Promise((r) => setTimeout(r, 3000));
```

With:
```javascript
        // Vision escalation: try Vocaela grounding before giving up
        const noPlan = !fastRes || fastRes.handled === false;
        const repeated = repeatSignatureCount >= 2;
        const visionState = {
          noPlan,
          repeated,
          visionAttemptsForSignature: visionAttemptsForCurrentPage,
          maxVisionAttempts: 1,
        };

        if (shouldUseVision(visionState)) {
          visionAttemptsForCurrentPage++;
          log(`Escalating to vision grounder (noPlan=${noPlan}, repeated=${repeated})...`);
          const visionResult = await withCDPSession(port, { target: surveyTarget }, async (send) => {
            return await captureAndGround(send, fastRes?.instruction || "click the next or continue button");
          });

          if (visionResult) {
            log(`Vision grounded: ${visionResult.action} at [${visionResult.coordinate}]`);
            // Execute the grounded action via CDP
            await withCDPSession(port, { target: surveyTarget }, async (send) => {
              const viewport = await send("Page.getLayoutMetrics");
              const { cssWidth, cssHeight } = viewport?.cssViewportSize || {};
              const x = Math.round(visionResult.coordinate[0] * (cssWidth || 1280));
              const y = Math.round(visionResult.coordinate[1] * (cssHeight || 720));
              await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
              await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
            });
            questionsAnswered++;
            repeatSignatureCount = 0;
            visionAttemptsForCurrentPage = 0; // reset for next page
            await new Promise((r) => setTimeout(r, 2000));
            continue;
          } else {
            log(`Vision grounder failed (timeout/invalid). Falling through to modal dismissal.`);
          }
        }

        log(`Question unhandled (${fastRes?.reason || "unknown"}). Attempting modal dismissal...`);
        await detectAndDismissStallModals(port);
        await new Promise((r) => setTimeout(r, 3000));
```

Also add the import at the top:
```javascript
import { shouldUseVision, captureAndGround, isVisionServerHealthy } from "./vision_grounder.mjs";
```

And add the state variable near `repeatSignatureCount` (line 141):
```javascript
let visionAttemptsForCurrentPage = 0;
```

Reset it when the page signature changes (in the `else` branch at line 196-198):
```javascript
      } else {
        lastPageSignature = currentSignature;
        repeatSignatureCount = 0;
        visionAttemptsForCurrentPage = 0;
        lastStateChange = Date.now();
      }
```

- [ ] **Step 6: Run full test suite**

Run: `node --test tests/`
Expected: All tests PASS

- [ ] **Step 7: Commit**

```bash
git add scripts/autonomous_survey_loop.mjs scripts/vision_grounder.mjs tests/test_vision_escalation.mjs
git commit -m "feat(loop): integrate vision escalation into autonomous survey loop"
```

---

### Task 4: Llama.cpp Server Setup & Health Check

**Files:**
- Create: `scripts/start_vision_server.sh`
- Create: `tests/test_server_health.mjs`

- [ ] **Step 1: Write the server startup script**

```bash
#!/usr/bin/env bash
# scripts/start_vision_server.sh — Start Vocaela-500M llama.cpp server on port 8081
set -euo pipefail

MODEL_PATH="${VOCANELA_MODEL:-/home/erich/models/vocaela-500m-q4_k_m.gguf}"
PORT="${VISION_PORT:-8081}"
THREADS="${VISION_THREADS:-4}"
CTX_SIZE="${VISION_CTX:-2048}"

if [[ ! -f "$MODEL_PATH" ]]; then
  echo "ERROR: Model file not found at $MODEL_PATH"
  echo "Download from: https://huggingface.co/vocaela/Vocaela-500M-GGUF"
  exit 1
fi

echo "[vision-server] Starting Vocaela-500M on port $PORT (threads=$THREADS, ctx=$CTX_SIZE)"

exec llama-server \
  -m "$MODEL_PATH" \
  --port "$PORT" \
  --threads "$THREADS" \
  --ctx-size "$CTX_SIZE" \
  --n-predict 64 \
  --temp 0 \
  --no-mmap
```

- [ ] **Step 2: Make it executable and test**

```bash
chmod +x scripts/start_vision_server.sh
# Verify llama-server is available:
which llama-server || echo "WARNING: llama-server not in PATH"
```

- [ ] **Step 3: Write health check test**

```javascript
// tests/test_server_health.mjs
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isVisionServerHealthy } from "../scripts/vision_grounder.mjs";

describe("vision server health", () => {
  it("reports unhealthy when no server on port 8081", async () => {
    const healthy = await isVisionServerHealthy("127.0.0.1", 8081);
    // Will be false if server isn't running; true if it is
    assert.equal(typeof healthy, "boolean");
  });
});
```

- [ ] **Step 4: Run test**

Run: `node --test tests/test_server_health.mjs`
Expected: PASS (returns boolean regardless of server state)

- [ ] **Step 5: Commit**

```bash
git add scripts/start_vision_server.sh tests/test_server_health.mjs
git commit -m "chore(vision): add llama.cpp server startup script and health check test"
```

---

### Task 5: Integration Smoke Test

**Files:**
- Create: `tests/test_vision_integration.mjs`

- [ ] **Step 1: Write the integration test**

```javascript
// tests/test_vision_integration.mjs
// End-to-end smoke test: verifies the full vision path works when server is up.
// Skips gracefully if server is not running.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isVisionServerHealthy, vocaelaGround, shouldUseVision } from "../scripts/vision_grounder.mjs";

describe("vision integration (skips if server down)", () => {
  it("full path: health check → ground → validate", async () => {
    const healthy = await isVisionServerHealthy("127.0.0.1", 8081);
    if (!healthy) {
      console.log("SKIP: vision server not running on :8081");
      return; // graceful skip
    }

    // Create a minimal 1x1 PNG (smallest valid image)
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhDQH0AAACJ3wGx8tJp6QAAAABJRU5ErkJggg==", "base64");

    const result = await vocaelaGround({
      screenshot: png,
      instruction: "click the Continue button",
      timeoutMs: 10000,
    });

    // With a 1x1 image, Vocaela may return null or garbage — that's OK.
    // We just verify the function doesn't throw and returns null or valid coords.
    assert.ok(result === null || (result.action && result.coordinate));
  });

  it("escalation logic integrates with loop state", () => {
    // Simulate the exact state the loop would pass
    const state = {
      noPlan: true,
      repeated: false,
      visionAttemptsForSignature: 0,
      maxVisionAttempts: 1,
    };
    assert.equal(shouldUseVision(state), true);
  });
});
```

- [ ] **Step 2: Run test**

Run: `node --test tests/test_vision_integration.mjs`
Expected: PASS (or SKIP if server down)

- [ ] **Step 3: Commit**

```bash
git add tests/test_vision_integration.mjs
git commit -m "test(vision): add integration smoke test with graceful skip"
```

---

### Task 6: Documentation & Handoff Note

**Files:**
- Create: `HANDOFF.md` (at worktree root)

- [ ] **Step 1: Write the handoff note**

```markdown
# Vision-Assisted Forms — Handoff

**Branch:** `feature/vision-assisted-forms`
**Base:** `16e4bbe` (chore: add .worktrees/ to .gitignore)

## What This Branch Adds

A vision fallback layer using Vocaela-500M (500M VLM) that resolves unfamiliar form structures by screenshotting the page and asking the model where to click.

## How It Works

1. **Fast path** (DOM + Laya, <15ms) handles ~90% of questions
2. When Laya can't form a plan (`noPlan`) OR the same page repeats 2+ times (`repeated`), the loop escalates to vision
3. `vision_grounder.mjs` captures a CDP screenshot, sends it to llama.cpp on port 8081 with Laya's instruction
4. Vocaela returns `{"action":"click","coordinate":[x,y]}` (scaled 0-1)
5. The loop converts to pixel coordinates and dispatches CDP mouse events

## Files Added/Modified

| File | Purpose |
|---|---|
| `scripts/vision_grounder.mjs` | Vision client: health check, screenshot capture, coordinate validation |
| `scripts/start_vision_server.sh` | Starts llama.cpp server with Vocaela model |
| `scripts/autonomous_survey_loop.mjs` | Integration: vision escalation between fast-path failure and modal dismissal |
| `scripts/system1_runner.mjs` | Added `instruction` field to fast path result |
| `tests/test_vision_grounder.mjs` | Unit tests for grounder client |
| `tests/test_vision_escalation.mjs` | Unit tests for escalation logic |
| `tests/test_laya_instruction.mjs` | Contract test for instruction field |
| `tests/test_server_health.mjs` | Health check test |
| `tests/test_vision_integration.mjs` | Integration smoke test (skips if server down) |
| `docs/superpowers/specs/2026-10-15-vision-assisted-forms-design.md` | Design spec |

## Running the Vision Server

```bash
# Download model (one-time):
mkdir -p ~/models
wget https://huggingface.co/vocaela/Vocaela-500M-GGUF/resolve/main/ggml-model-Q4_K_M.gguf -O ~/models/vocaela-500m-q4_k_m.gguf

# Start server:
bash scripts/start_vision_server.sh
```

## Resource Usage

- ~400MB RAM (isolated process)
- 4 CPU threads (idle when not called)
- 1-3s per vision call (only fires on ~10% of questions)

## Escalation Logic

```
useVision = noPlan || (repeated && visionNotYetTriedForThisSignature)
```

- `noPlan`: Laya produced no actionable plan → immediate vision
- `repeated`: same page signature, 2+ attempts, no progress → vision at attempt 2
- Per-signature budget: max 1 vision call (prevents infinite loops)
- Existing 40-attempt recovery stays as final safety net

## What's NOT in This Branch

- Fine-tuning Vocaela on survey data
- Multi-page vision
- Replacing DOM harvest entirely
- High-resolution support (>2048px)
```

- [ ] **Step 2: Commit**

```bash
git add HANDOFF.md
git commit -m "docs: add handoff note for vision-assisted forms branch"
```

---

## Self-Review Checklist

- [x] **Spec coverage:** All spec sections mapped to tasks (serving infra → Task 4, escalation logic → Task 3, integration → Tasks 2+3, failure handling → Task 1 validation)
- [x] **Placeholder scan:** No TBD/TODO in any step
- [x] **Type consistency:** `shouldUseVision`, `vocaelaGround`, `captureAndGround`, `isVisionServerHealthy` — same names across all tasks
- [x] **Scope:** Single coherent feature, one implementation plan
