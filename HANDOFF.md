> **Current work** — See the [fleet runbook](docs/RUNBOOK_DOCKER_FLEET.md) for native execution, inspection and explicit simulations. The [native agent handoff](docs/native-mode-handoff.md) documents earlier experiments. The notes below are historical.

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
