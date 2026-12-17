# Handoff: Session 2 (adaptive-loop verification on moving layouts) · 17 December 2026

Roadmap: `~/.opencode/plan/survey-orchestrator-adaptive-navigation-roadmap.md`
Branch: `adaptive-navigation` in worktree `~/Projects/survey-orchestrator/.worktrees/adaptive-nav`.

## T2.1/T2.2 — the two red baseline tests, diagnosed and green

1. **`tests/test_native_agent.mjs:1278` (scrolling visual grid / failed Continue)** — real code gap.
   In `waitPageTransition` (`scripts/native_agent.mjs`), a failed Continue that raises a validation
   banner without a URL change hit `quickState.stop` → `transitioned: true` → the caller cleared
   `recentActions`, so the failed-click outcome never reached the next model prompt. Fix: a
   `validationHold` branch returns `transitioned: false` for validation-error-with-same-URL, the
   caller remembers `"validation error shown; page did not advance — check missing fields"`, and
   `pendingBtn`/`hadValidationBefore` guards keep a disabled-button POST from being cut off early.
   Mirrors the proven fix in the main checkout's working tree.
2. **`tests/test_native_agent.mjs:1398` (partner tab vs callback tab)** — test encoded a wrong
   expectation. A partner tab at bare `/study` on an unconfigured host matches no generic
   survey-tab rule (`isSurveyPage` needs a survey-ish URL/title keyword or
   `SURVEY_AUTHORIZED_PARTNER_HOSTS_<port>`), so the agent correctly ignored it, fell back to the
   dashboard (whose non-interactive `div` card is not a launch control) and quit
   `no_available_surveys`. Fixture corrected to realistic semantics: partner URL
   `/survey/selfserve/study`, `SURVEY_AUTHORIZED_PARTNER_HOSTS_3013=127.0.0.1`, button card, and
   the canonical `{ type: "single", optionId }` answer shape. No code change.

## T2.1/T2.3 — new behavior regressions (both in `tests/test_native_agent.mjs`)

- **"moving layout: selections survive scroll and re-render, next decision uses fresh
  references, no stale clicks"** — 6-row list, each pick scrolls the container and re-renders the
  row's options as fresh nodes (selection preserved). Asserts: prior selections survive every
  scroll/re-render, each click lands on its intended fresh row (page-side click log equals the
  plan — a stale-coordinate click would land on the wrong row), and an off-screen pick reports
  `scrolled: true` in `recentActions`.
- **"feedback loop carries changed-layout, changed-selection and ineffective-click outcomes to
  the model"** — synthetic page producing all four outcome kinds deterministically (no timers):
  control removed on click → `layout changed`; mutual-exclusive toggle → `earlier selection(s)
  lost`; dead control → `no selection change observed`; no-op button → `did not advance`. Asserts
  every kind appears in later prompts' `recentActions`.

## Evidence (this session, worktree)

- Red baseline reproduced at session start (2 failures, isolated).
- After fixes: both baseline tests green; both new tests green.
- Focused suites `node --test tests/test_native_agent.mjs tests/test_typed_controls.mjs
  tests/test_page_state_classifier.mjs`: **107 pass, 0 fail**.
- Full `npm test`: **467 pass, 0 fail, 0 skipped** (baseline 463 + 2 fixed + 2 new).

## Notes for Session 3

- `scripts/adaptive_harvest.mjs` untouched this session; S3's T3.2 (100-candidate cap) and T3.1
  (visual-only feedback) edits are unblocked. The outlier/visualKey machinery the new tests rely
  on lives in `discoverInteractions` (`markOutliers`, `visualKey`).
- `waitPageTransition` now takes an options arg (`hadValidationBefore`, `controlSelector`); the
  main checkout additionally has the 12-poll `loading_interstitial` limit and the stretched-link
  card-label extraction in `harvest_controls.mjs` — neither is in this branch and neither is
  needed by the current reds.
- Uncommitted by design (commit only when asked): `scripts/native_agent.mjs`,
  `tests/test_native_agent.mjs`, plus untracked `docs/handoff-adaptive-nav-s1-2026-12-17.md` and
  this file.