# Handoff: Session 1 (baseline + live inspection) · 17 December 2026

Roadmap: `~/.opencode/plan/survey-orchestrator-adaptive-navigation-roadmap.md`
Branch: `adaptive-navigation` in worktree `~/Projects/survey-orchestrator/.worktrees/adaptive-nav`.
Antigravity's competing version lives in the main checkout `~/Projects/survey-orchestrator` — do not
edit files there from this session; the two trees never mix.

## Baseline commits (this branch)

- `87d00d9` seed previous-session native agent baseline (native stack, 18 test files, both handoffs)
- `705a0cd` baseline previous-session tracked changes (supervisor rework, test list, configs)
- `2e304b3` fix: baseline seed missed docker init-session.mjs

## T1.1 — test baseline

`npm test`: **465 tests, 463 pass, 2 fail**. The handoff's "458 passed, 0 failed" predates the
current tree. The two failures are genuine and are Session 2's red baseline:

1. `tests/test_native_agent.mjs:1278` — "adaptive loop handles scrolling visual grid, 2-option style
   toggle, validation failure, and surviving selections": `expected failed Continue recorded in
   recentActions` (actual false).
2. `tests/test_native_agent.mjs:1398` — "startup keeps active partner tab ahead of portal callback
   screenout tab": `final_state` `quit_early` (`quit_reason: no_available_surveys`) instead of
   `complete`.

Both reproduce in isolation (not flaky, not concurrency). They map to handoff priorities 1 and 2.

## T1.2 — live inspection (read-only, `scripts/cdp_readonly.mjs`)

Evidence in `archive/scratch/roadmap-s1/` (`3013.json/.png`, `3014.json/.png`, `npm-test-full.log`).

- **3013 Survey Junkie**: back at dashboard `app.surveyjunkie.com` with a NEW qualification modal
  ("1/1 Do you own an at home coffee maker?"). The ResearchResults grid session EXPIRED.
- **3014 Swagbucks**: on the survey list `swagbucks.com/surveys`. The pre-screener session EXPIRED.
- Containers up 4h/3h; both ports HTTP 200.

## T1.3 — relaunch decision

No relaunch this session. A `survey_driver --port 3013 --fixture screenout` process (not ours,
presumably Antigravity's) holds 3013; the per-port ownership lock (`scripts/controller_owner.mjs`)
blocks a second controller. 3014 is idle. Relaunch per the env block in
`docs/handoff-launch-path-rework.md` §6 (Mei profile yaml) at the start of S4/S5.

## T1.4 — tree hygiene

Worktree clean at handoff except this untracked handoff doc. The main checkout keeps its own dirty
tree; never stage its files from here.

## Next: Session 2

Verify the adaptive loop on moving layouts (roadmap S2, tasks T2.1–T2.4). Start by making the two
red tests green or by proving they encode wrong expectations; then pin the moving-layout behavior
with a behavior regression test (no vendor labels). Focused suites:
`node --test tests/test_native_agent.mjs tests/test_typed_controls.mjs tests/test_page_state_classifier.mjs`,
then full `npm test` (must stay ≥ 463 pass).