# Vision-Assisted Survey Loop — Design Spec

**Branch:** `feature/vision-assisted-forms`  
**Date:** 2026-10-15  
**Status:** Approved

## Problem

The survey loop's DOM harvester (`harvestControls`) fails on unfamiliar form structures:
- Text inputs with no `name`, `id`, or matchable label
- Unrecognized question types (matrix grids, ranking tables, custom dropdowns)
- New platform DOM patterns not yet encoded in Laya's heuristics

When these occur, the loop stalls, burns iterations, and eventually hits the 40-attempt wall-clock escape — abandoning a recoverable survey.

## Solution

Add a **vision fallback layer** using Vocaela-500M (500M-param VLM) served via llama.cpp. The model is a pure spatial grounder: given a screenshot + instruction ("click the Continue button"), it returns `{"action":"click","coordinate":[0.5,0.8]}` (scaled 0-1).

**Key principle:** Laya decides *what*, Vocaela decides *where*. Clean separation of semantic reasoning from spatial grounding.

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│ autonomous_survey_loop.mjs                                  │
│                                                             │
│  harvestControls() ──→ Laya.decide() ──→ CDP action        │
│       │                    │                               │
│       │ noPlan             │ repeated (2+ same signature)  │
│       ▼                    ▼                               │
│  ┌──────────────────────────────────────┐                  │
│  │  captureScreenshot() → Vocaela-500M  │  (port 8081)     │
│  │  instruction: "click the X button"   │                  │
│  │  → {action, coordinate:[x,y]}       │                  │
│  │  → CDP click at (x*vw, y*vh)        │                  │
│  └──────────────────────────────────────┘                  │
└─────────────────────────────────────────────────────────────┘
```

## Serving Infrastructure

| Component | Detail |
|---|---|
| Model | `vocaela/Vocaela-500M-GGUF` (Q4_K_M, ~350MB) |
| Server | `llama-server -m model.gguf --port 8081 --threads 4 --ctx-size 2048` |
| API | OpenAI-compatible `/v1/chat/completions` (screenshot as base64 in message content) |
| RAM budget | ~400MB (isolated process) |
| CPU budget | 4 threads, idle when not called |
| Health check | `GET http://localhost:8081/health` — loop verifies before first vision call per session |

## Escalation Logic

```js
const NO_PROGRESS_VISION_THRESHOLD = 2;
const MAX_VISION_ATTEMPTS_PER_SIGNATURE = 1;

async function chooseAction(state) {
  const plan = laya.decide(state.controls, state.instruction);
  const signature = pageSignature(state); // URL + title + stable DOM/control hash
  const repeated = (signature === state.previousSignature
                    && state.attemptsSinceProgress >= NO_PROGRESS_VISION_THRESHOLD);
  const noPlan = !plan || plan.actionable !== true;

  const shouldUseVision = noPlan
    || (repeated && state.visionAttemptsForSignature < MAX_VISION_ATTEMPTS_PER_SIGNATURE);

  if (!shouldUseVision) return plan;

  state.visionAttemptsForSignature++;
  const screenshot = await captureScreenshot();
  return await vocaelaGround({
    screenshot,
    instruction: plan?.instruction ?? state.instruction
  });
}
```

### Trigger Conditions

| Condition | Fires at | Rationale |
|---|---|---|
| `noPlan` | Attempt 1 (immediate) | Unrecognized format — DOM is useless |
| `repeated` | Attempt 2 | Same page, no progress — "confident but wrong" catch |

### Design Decisions

1. **Vision fires at attempt 2, not attempt 40** — the existing 40-attempt recovery stays as final safety net.
2. **No confidence gate on repeat trigger** — a high-confidence DOM action can still be spatially wrong (hidden duplicate, overlaid control). Vision overrides confidence.
3. **"Text input" alone is NOT a trigger** — first try semantic DOM evidence (label, placeholder, `aria-*`, nearby text, input type). Only escalate if those fail OR page repeats.
4. **Per-signature budget: max 1 vision attempt** — if vision also fails, fall through to existing recovery. Prevents infinite loops.
5. **Vocaela is strictly a spatial grounder** — Laya's instruction is passed through. Vocaela never decides *what* answer to give.

## Integration Points

| File | Change |
|---|---|
| `autonomous_survey_loop.mjs` | Add `chooseAction()` wrapper; screenshot + vision fallback path |
| `system1_runner.mjs` | Expose `plan.actionable` flag; add `plan.instruction` string for Vocaela |
| New: `vision_grounder.mjs` | HTTP client to llama.cpp :8081; CDP screenshot capture; coordinate scaling |
| New: llama-server process | Managed via docker-compose or systemd; health check on :8081 |

## Failure Handling

| Failure | Response |
|---|---|
| Vocaela server down / timeout (>5s) | Log warning, fall through to existing recovery |
| Vision returns invalid coordinates (out of 0-1 range) | Treat as noPlan, next iteration retries DOM |
| Vision succeeds but page doesn't advance | Counts toward `attemptsSinceProgress`; 40-attempt escape fires |
| Screenshot capture fails (CDP timeout) | Skip vision this iteration, retry next loop |

## Resource Budget

| Component | RAM | CPU | Latency |
|---|---|---|---|
| Laya (JS) | ~50MB | event loop | <15ms |
| Vocaela-500M (Q4) | ~400MB | 4 threads | 1-3s (fallback only) |
| hermes3:8b (existing) | ~6GB | 8 threads | not in survey path |

**Total new cost: ~400MB RAM, 4 CPU threads, idle 90% of the time.**

## Out of Scope

- Fine-tuning Vocaela on survey-specific data
- Multi-page vision (only current viewport)
- Video input
- Replacing DOM harvest entirely (vision is fallback, not replacement)
- High-resolution screens (>2048px longest edge — model limitation)
