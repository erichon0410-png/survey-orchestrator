# Auto-Fixer BiDi Implementation Plan

> **For agentic workers:** Execute inline in the assigned Camoufox worktree; keep all verification offline.

**Goal:** Replace the auto-fixer's raw CDP evaluation and standalone legacy Chromium probes without changing modal detection results or injectable repair APIs.

**Architecture:** Reuse `withBidiSession` for context selection and connection lifetime. Send native `script.evaluate` through `BidiClient.bidi` with an explicit context and timeout, then decode its RemoteValue. Keep `cdpEvaluate` and repair-probe names as compatibility hooks. Standalone connectivity uses `checkWebDriverStatus` and a no-op legacy relaunch hook.

**Tech Stack:** Node ESM, Node test runner, in-memory BiDi transport.

## Grounding

- RAG returned `episodes/2026-09-16_172611_9.md`; it identifies `scripts/auto_fixer.mjs` but contains no transport contract.
- `scripts/system1_runner.mjs:149-159` provides `withBidiSession` and survey/iframe context selection.
- `scripts/bidi_control.mjs:171-211` provides timeout-controlled native calls and `script.evaluate` RemoteValue handling.
- `scripts/cdp_readonly.mjs:70-74,225-229` provides status checking and borrowed-versus-owned connection cleanup.
- `tests/test_autofix_modal_unstuck.mjs` covers the legacy injected evaluator and modal actions.

## Tasks

- [x] Create `tests/test_auto_fixer_bidi.mjs` with an in-memory strict BiDi peer. Assert native evaluation parameters, decoded results, iframe selection, failure fallback, timeout cleanup, injected legacy evaluation, and standalone status/no-op relaunch wiring. Run `node --test tests/test_auto_fixer_bidi.mjs` and observe migration failures before implementation.
- [x] Modify `scripts/auto_fixer.mjs`: import the native session/decoder/status helpers; replace the raw WebSocket evaluator; preserve host, timeout, public signatures, and legacy injection behavior; remove legacy Chromium imports in the standalone block. Run focused tests and existing modal tests.
- [x] Modify `package.json` to include the new regression file in `npm test`. Run the full suite with live fleet network access denied, then inspect `git diff --check` and the exact change diff.
- [ ] Re-query RAG after the material change. Commit with `git add -A && git commit -m 'fix(auto_fixer): convert CDP WebSocket evaluator to BiDi transport'`. Verify the commit and remaining worktree status. Attempt required session distillation without touching fleet ports.

## Acceptance

No CDP discovery or raw socket handling remains in the auto-fixer. Modal return shapes and existing injected hooks remain compatible. No session creation or browser relaunch occurs in the default repair path. Focused and full tests pass offline. Ports 3013/3014 remain untouched.
