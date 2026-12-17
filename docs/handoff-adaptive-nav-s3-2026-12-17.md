# Handoff: Session 3 (feedback edge cases) · 17 December 2026

Roadmap: `~/.opencode/plan/survey-orchestrator-adaptive-navigation-roadmap.md`
Branch: `adaptive-navigation` in worktree `~/Projects/survey-orchestrator/.worktrees/adaptive-nav`.
Antigravity's version lives in the main checkout `~/Projects/survey-orchestrator` — never edit it
from this session.

## Objective

Close the three known generic feedback gaps — visual-only feedback, the 100-candidate cap, and
outcome delivery for validation errors — with behavior tests, no site-specific regex/selectors/
adapters. All four tasks (T3.1–T3.4) turned out to be **verification**: the existing machinery
already handles each case, so no `scripts/` edits were required. Four new behavior tests pin them.

## What each task found (all in `tests/test_native_agent.mjs`)

- **T3.1 — visual-only feedback, no outlier group + revert.** New test *"visual-only selection
  feedback works with no outlier group and reports a reverted toggle"*. A row of three options each
  with a UNIQUE base style, so `markOutliers` (needs a dominant peer group) can never fire;
  selection is reported purely from the before/after `visualKey` diff in the `pendingInteraction`
  path (`native_agent.mjs:947`). Asserts: first pick → `selected (visual style changed)`; siblings
  B/C never marked selected (no false positives); toggling the same option back off → a
  `deselect` outcome. Confirms the visualKey path is independent of the outlier heuristic.
- **T3.2 — >100-candidate cap.** New test *"over-100-candidate layout keeps on-screen unanswered
  rows visible and summarizes the capped tail"*. 22 rows × 5 options = 110 adaptive candidates
  (rows 1–3 pre-selected). Asserts: an on-screen unanswered row (Q8) survives the 100-item budget;
  an off-screen unanswered row (Q18) is still reachable and flagged `onScreen:false`;
  `adaptiveSummary.total > shown` is present. The prioritization in `extractActionControls`
  (`native_ai_provider.mjs:60-98`) keeps on-screen unanswered first, then off-screen, then selected;
  the tail is surfaced via `adaptiveSummary` (the paging mechanism). No gap → no fix. Note: the
  pre-existing `test_typed_controls.mjs:924` test covers harvest discovery of >100 candidates, not
  the prompt-budget prioritization; this test covers the latter.
- **T3.3 — validation outcomes reach the model.** New test *"validation errors reach the model on
  fresh-error and pre-existing-banner pages"*. Two runs: (1) fresh error — Continue raises the
  banner; the next prompt carries both the `validation error shown; page did not advance` recentAction
  and the `Previous validation feedback on this page:` line (S2's `validationHold` + the
  `scanBefore`→`validationFeedback` path at `native_agent.mjs:1007`). (2) pre-existing banner — the
  very first prompt already carries the validation-feedback line. Both complete.
- **T3.4 — input-context sufficiency.** New test *"per-candidate payload picks the right control on
  an unfamiliar card layout"*. Five stacked cards, identical `Keep`/`Discard` span labels, title in
  an ancestor so `context` captures it. Asserts: the model picks Card 3's `Keep` by nearby-text
  context; the below-the-fold Card 5 control is present with `onScreen:false`; after the click the
  card carries selection evidence (`aria-pressed` → `selected`) in the next prompt. Mirrors the
  *"model explores unfamiliar controls"* style with a new layout shape.

## Evidence (this session, worktree)

- Four new tests green in isolation.
- Focused suites `node --test tests/test_native_agent.mjs tests/test_typed_controls.mjs
  tests/test_page_state_classifier.mjs tests/test_native_ai_provider.mjs`: **120 pass, 0 fail**.
- Full `npm test`: **471 pass, 0 fail, 0 skipped** (baseline 467 + 4 new).

## Notes for Session 4 / 5

- No `scripts/` changes this session; `adaptive_harvest.mjs` and `native_ai_provider.mjs` remain
  untouched by S2+S3. The S2 uncommitted edits (`scripts/native_agent.mjs` validationHold,
  `tests/test_native_agent.mjs`) are still uncommitted by design — commit only when asked.
- T3.2 caveat: when on-screen unanswered rows are numerous, some OFF-screen unanswered rows can be
  dropped by the 100-cap; they are summarized by `adaptiveSummary`, not shown. On-screen unanswered
  are never dropped. If S4/S5 need every off-screen row individually, that is a paging change in
  `extractActionControls`, not a test regression.
- The `deselected (visual style reverted)` branch (`native_agent.mjs:949`) is defensive and hard to
  reach deterministically; T3.1 pins the reachable `deselected` outcome on toggle-off instead.
- Live runs (S4 Swagbucks 3014, S5 SJ 3013) follow the turn contract and the Mei profile per
  handoff-launch-path-rework §6. Ports 3013/3014 only; autostart guards stay disabled.

## Rollback

Per-file revert of `tests/test_native_agent.mjs` (the four appended tests) and this doc. No script
edits to undo.