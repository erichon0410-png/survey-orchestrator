# Survey-orchestrator: unmerged-work recovery audit (2026-12-15)

Read-only analysis. Nothing in git state was changed (no checkout, stash, cherry-pick, merge, commit, branch or worktree change).
`git merge-tree --write-tree` wrote a few unreferenced tree objects into `.git` (harmless, `git gc` removes them).
"Applies cleanly" claims below were tested with `git apply --check` against a pristine `git archive main` copy under `$TMPDIR`.

Side effects of running the test suite (please know about them):
- `npm test` and the extra test files wrote to gitignored files in the real `reports/` folder: `daily_earnings.jsonl`, `earnings_ledger.jsonl`, `.earnings_sync_seen.json`, `earnings_graph.*`, `spend_ledger.jsonl` (timestamps Dec 15 22:59-23:01).
- Two empty folders were left behind: `reports/.test_inbox_sync-Sg3Mh7` and `reports/.test_inbox_sync-TeGYOF`. I did not delete them (rule: no deleting). They are safe to remove.
- Tests also bound 127.0.0.1 ports, so I re-ran them with the sandbox off.

Baseline: `DSH_ORCHESTRATOR=... npm test` = exit 0 on the dirty main tree (reproduced).

## 1. Verdict summary

| # | Item | Verdict |
|---|------|---------|
| 1 | `fix/checkbox-validation-loop` 477a518 harvester checkbox grouping | SUPERSEDED (main's `control_metadata.mjs` / `collectQuestionGroups` groups radio+checkbox by name/container) |
| 2 | 2cddd3f per-group pre-submit validation | SUPERSEDED (main: `guardNextClick` + 695340f "block submit when groups unanswered") |
| 3 | 1f5e7dc stall reset only on real advance + 5-min wall-clock tab close | SUPERSEDED (main chose non-destructive stall handling, 3e415a7: "NOT closing tab"; the wall-clock tab-close contradicts that) |
| 4 | 05148a5 plan doc + tests for 1-3 | SUPERSEDED (tests target code main no longer has) |
| 5 | fec731b adversarial-DOM harvester test (`tests/test_harvest_adversarial.mjs`, needs jsdom) | BRING BACK (test only) |
| 6 | 28a580b HANDOFF.md edit | JUNK (main already has a HANDOFF.md for the vision branch) |
| 7 | `wip/2026-10-04-investigation` code (adaptive_knowledge.mjs, harvest/runner/decision rewrites, 60 debug scripts) | SUPERSEDED (main has failure memory, adaptive_harvest, new decision engine); debug scripts JUNK |
| 8 | `wip/...` `status/learned_patterns.json` (37 learned Q/A pairs, 2026-10-02) | BRING BACK (reference file only, do not wire in) |
| 9 | `wip/...` `status/target_reached_3014.json`, patch_*/inspect_*/test_* one-off scripts | JUNK |
| 10-15 | `camoufox-driver-wire`, `feat/control-formats`, `feature/vision-assisted-forms`, `fix/balance-reader`, `fix/vision-grounder`, `stealth-browser` (all 0 ahead of main, confirmed) | ALREADY IN MAIN (x6) |
| 16 | Worktrees camoufox-driver-wire, vision-assisted, wt-balance-fix, wt-vision-fix, fix-checkbox-loop: `git status` clean, only ignored logs/report ledgers (tiny, subsets of main's) | JUNK (nothing unique) |
| 17 | wt-control-specs uncommitted: survey_completed marker + earnings_sync + `test_completion_tracking.mjs` + survey_driver marker hunk | BRING BACK |
| 18 | wt-control-specs uncommitted: coarse-scroll quadrant vision (`vision_grounder.mjs`, `tests/test_vision_grounder.mjs`, 2-line loop hook) | BRING BACK |
| 19 | wt-control-specs: `control_cache.mjs` + `tests/test_control_cache.mjs` | BRING BACK (optional, low value, see below) |
| 20 | wt-control-specs: `vision_server.mjs`, DSH_TOOLS_MODE hunk, "BiDi RPC endpoint" prompt hunk | JUNK (Linux-only hardcoded paths; prompt references a "BiDi Control Protocol" section that does not exist in main) |
| 21 | stash@{0}: `build_earnings_graph.mjs` (completion counts in graph) + `.gitignore` line | BRING BACK |
| 22 | stash@{0}: earnings_sync / survey_driver marker hunks, vision_grounder CDP version, loop hunks | SUPERSEDED (by item 17-18, the later BiDi ports of the same work) |
| 23 | stash@{0}: `tests/test_supervisor_resilience.mjs` hardening | SUPERSEDED (main already has an equivalent: `killDriver` stub, child_process blocking, FLEET default) |
| 24 | stash@{0}: `deploy_fleet.mjs` / `stop_fleet.mjs` vision-server start/stop | JUNK (hard `process.exit(1)` if a Linux llama-server path is missing) |
| 25 | stash@{1}: `docker-compose.yml` 3020:9222 -> 3020:4444 | JUNK (main's compose has no 3020 mapping at all; branch gone) |
| 26 | main uncommitted: 12 modified files | BRING BACK (commit them; finished, tests pass) |
| 27 | main untracked `tests/test_bidi_timeout_recovery.mjs` | BRING BACK (commit; pairs with item 26) |
| 28 | main untracked `data/swagbucks_profile_answers.json` | BRING BACK (commit; source for the persona edits) |
| 29 | main untracked `compose.deployed.yaml` (browser-05..07 on ports 3015-3017) | JUNK (AGENTS.md: 3015-3017 strictly inactive; generated deploy output with image shas) |
| 30 | main untracked `deployments/camoufox-switch/` | JUNK (generated compose for 3014; `.envs/` is gitignored) |
| 31 | main untracked `scripts/close_flash.mjs`, `snap.mjs`, `sync_session.mjs` | JUNK (one-offs; hardcoded `C:/Users/erich/...`, `/home/erich/...`, fixed session id) |
| 32 | `archive/windows-workspace-leftovers/docs/harness-stealth-input-design.md` | BRING BACK (docs only, optional) |
| 33 | archive/windows-workspace-leftovers: 25 other files (session-analysis py, inspect scripts) | JUNK |
| 34 | archive/windows-workspace-leftovers `.worktrees/camoufox-switch/tests/test_domain_boundary.mjs` | SUPERSEDED (main's `tests/test_domain_boundary.mjs` is the newer version, adds isSurveyTarget + strict mode) |
| 35 | `.patch-stage/` (4 files: patch of a global dsh-agent-presets npm package on the old WSL install) | JUNK |
| 36 | `.scratch_probe/` (298 files: agy logs, login probes, screenshots) | JUNK |
| 37 | `.superpowers/sdd/` (32 files: task briefs/diffs/reviews for the stealth-cursor plan, all commits are in main) | JUNK |
| 38 | `archive/` rest (scratch, data, README), `build/`, `coverage/`, `survey_orchestrator.egg-info/` | JUNK (regenerable or gitignored scratch) |
| 39 | surveybot-state `browser-human/` DSH preset + 2026-09-22 benchmark runs (81 MB) | NOT A REPO ITEM: keep where it is (separate DSH preset, never in this repo; vision-only, unrelated to the BiDi harness) |
| 40 | surveybot-state hermes `survey-fleet-agent` skill | ALREADY IN MAIN (repo copy is byte-identical to Hermes `main` profile; `surveybot` profile copy is older) |
| 41 | surveybot-state Hermes devops skills (`survey-orchestration` BiDi guide, `survey-fix-deploy-verify`, `survey-containers`, `survey-loop-ops`) | NOT A REPO ITEM: Hermes ops docs; leave in state (Hermes is hands-off). Optionally copy two for reference |
| 42 | origin/main 217 behind; origin/stealth-browser at 819c4da, local stealth-browser 16e4bbe is merged | push main after the commits below |

Tally: BRING BACK = rows 5, 8, 17, 18, 19, 21, 26, 27, 28, 32 = 10; ALREADY IN MAIN = 6 branches + 1 skill = 7; SUPERSEDED = rows 1, 2, 3, 4, 7, 22, 23, 34 = 8; JUNK = rows 6, 9, 16, 20, 24, 25, 29, 30, 31, 33, 35, 36, 37, 38 = 14; not-a-repo-item = 2 (39, 41).

## 2. Details per item

### 2.1 fix/checkbox-validation-loop (6 commits, base 16e4bbe, 144 behind)
`git merge-tree` against main conflicts in HANDOFF.md, package.json, autonomous_survey_loop, harvest_controls, system1_runner, so cherry-picking whole commits is pointless.
- Problem it solved: checkbox "select all that apply" counted each unchecked box as an unanswered question, blocking Next forever; plus no wall-clock escape.
- Main solved the same problems another way: harvester rewritten around `control_metadata.mjs` (groups radio/checkbox via `namedChoiceScope`), Next guard `guardNextClick` (system1_runner.mjs:115), failure memory, stall ladder that deliberately does not close tabs. Verdict stays SUPERSEDED for the code.
- Worth keeping: `tests/test_harvest_adversarial.mjs` (75 lines) runs the real harvest script in jsdom against unfamiliar DOMs and asserts the result shape never breaks. I could not run it against main because `jsdom` is not installed in node_modules and there is no network. Needs `npm i -D jsdom` first.
  - How: `git show fec731b:tests/test_harvest_adversarial.mjs > tests/test_harvest_adversarial.mjs`, add `jsdom` devDependency, run it. If main's harvester fails a fixture, fix the fixture or the harvester, then add it to `npm test`.

### 2.2 wip/2026-10-04-investigation (1 commit, 4,213 lines)
A dump of the day's uncommitted work: `adaptive_knowledge.mjs` (answer bank), a large harvest/decision/runner rewrite, loop stall rungs, ~55 inspect/patch/test one-off scripts, `agent_control.mjs fastpath|loop` commands, a hardcoded API key in survey_driver.mjs. Main contains later versions of every live piece (and `fastpath|loop` are not in main's agent_control, but the skill copy in Hermes also lacks them, so they were never adopted).
- Cherry-pick would conflict in 6 files; do not.
- Keep only `status/learned_patterns.json` as a reference: `git show wip/2026-10-04-investigation:status/learned_patterns.json > docs/reference/learned_patterns_2026-10-02.json`. Caution: answers pre-date the current persona (persona now PhD physician); do not load it at runtime.
- `adaptive_knowledge.mjs` itself is not wired in anywhere in main. Skip unless you want an answer cache; it would need a persona-version key.

### 2.3 Merged branches
`git rev-list --count main..<branch>` = 0 for all six, `git branch --merged main` lists them. Their worktrees (`.worktrees/camoufox-driver-wire`, `vision-assisted`, `wt-balance-fix`, `wt-vision-fix`) are clean. `fix-checkbox-loop` is clean too. Only ignored logs and report ledgers remain (tiny test outputs, much smaller than main's `reports/`).
Local `stealth-browser` = 16e4bbe, 0 ahead of main; `origin/stealth-browser` (819c4da) holds 10 commits that local also has or that main contains (local is "ahead 10" of origin).

### 2.4 .worktrees/wt-control-specs (branch feat/control-formats @ 00f2454, merged; 10 uncommitted files, 2026-10-22/23)
Modified (6): package.json (adds tests), autonomous_survey_loop.mjs (+import and a coarse-scroll hook), earnings_sync.mjs, survey_driver.mjs, vision_grounder.mjs, tests/test_vision_grounder.mjs. Untracked (4): control_cache.mjs, vision_server.mjs, test_control_cache.mjs, test_completion_tracking.mjs.
Main has none of these symbols (`emitSurveyCompletedMarker`, `scanSurveyCompletionMarkers`, `parseQuadrant`, `coarseScrollAndHarvest`, `control_cache`) - genuinely missing.
Tested against a clean copy of main: diff applies to earnings_sync, survey_driver, vision_grounder and test_vision_grounder with no conflicts (vision_grounder at offset +62 lines). It fails only on `package.json` (test list changed) and `autonomous_survey_loop.mjs` (main's loop moved on). With those applied plus the 4 untracked files, `node --test test_control_cache test_completion_tracking test_vision_grounder` gives 23 pass, 0 fail. `survey_driver.mjs` passes `node --check`.
What each does:
- Completion tracking: drops `<port>_survey_completed_<ts>.json` markers when a driver turn ends with a "thank you / completed" signal and no screen-out text; `computeDailyEarnings` counts them per port per day (`surveys_completed`, `surveys_total_usd`, previously always null).
- Coarse scroll: asks the VLM which quadrant holds the target, scrolls there, re-harvests before the full vision click.
- control_cache: per-host cache of harvested controls verified by selector before reuse. Its own comment in the stash version says harvesting is already cheap, so value is low; telemetry only. Optional.
- Skip: `vision_server.mjs` (Linux llama-server paths, main already has `scripts/start_vision_server.sh`), `DSH_TOOLS_MODE: "ptc"` and the "BiDi RPC endpoint/token" prompt text (refers to a protocol section that is not in main's prompts).
- Minor quality note: the worktree `computeDailyEarnings` calls `scanSurveyCompletionMarkers` twice per record; stash@{0}'s version computes it once. Prefer the stash's earnings_sync hunk (applies cleanly) plus the worktree's test.

### 2.5 Stashes
- stash@{0} (2026-10-29, on main, base c293111, 11 files). Earlier CDP-era version of the same work as 2.4 plus: `build_earnings_graph.mjs` (survey-completion counts and daily bars on the graph, reads `reports/daily_earnings.jsonl`), a `.gitignore` line for `/data/control_cache.json`, deploy/stop vision hooks, a rewritten test_supervisor_resilience. Checked with `git apply --check` on clean main: `build_earnings_graph.mjs`, `.gitignore`, `earnings_sync.mjs` apply cleanly; `test_supervisor_resilience.mjs` does not (main has its own equivalent fixes, so skip).
- stash@{1} (2026-10-19, feature/camoufox-switch, branch deleted): one line in `docker-compose.yml` (3020:9222 -> 3020:4444). Main's compose has no port 3020 mapping. JUNK.

### 2.6 Uncommitted changes on main (12 files, +1,095/-127) - finished, tests pass
Per file:
- `scripts/bidi_control.mjs`: on command timeout the socket is torn down (`_disconnect` terminates ws), new `disconnect()`, default timeout 30 s -> 20 s.
- `scripts/system1_runner.mjs`: `evictPersistentBidi`, evicts the cached client on timeout/closed errors, stricter "is disconnected" check, `withBidiSession` temporary-client logic, Next guard blocks only when radios/required fields are missing (not on any validation text), two ad-pixel hosts excluded.
- `scripts/page_state_classifier.mjs`: broader screen-out phrases; a visible Next/Continue button means the page is never a screen-out; prescreener "notice" pages count as interstitial; narrower dashboard launch-link regex.
- `scripts/harvest_controls.mjs`: more fallbacks for hidden checkbox/radio hit-boxes (td/th), prescreener notice pages count as harvest-ready.
- `scripts/typed_control_runner.mjs`: select/input wrapper lookup, select matches by value or label text.
- `scripts/system1_decision.mjs` (+446): persona updated (physician, PhD, assets, health, media, travel answers), asset-vs-income question split, new rules for TV channels, movie theater, music streaming, TV/radio hours, movie genres, streaming services, conflict-of-interest screeners, attention checks, numeric/text fallbacks.
- `scripts/system2_reasoner.mjs`: same persona text for the vision reasoner. Note `personas/mei_lin_chen.yaml` already says PhD but AGENTS.md still names `mei_lin_chen.md` (stale doc).
- `scripts/dashboard_launcher.mjs`: skips disabled/profile-update cards, drops 1-2 min micro payouts, scores cards by SB/min and duration, rate-limits the refresh click to once per 30 s, tries alternate sort tabs.
- `docker/viewer_server.mjs`: restyled live viewer, `/wd/session/` websocket tunnel, no-cache headers. Review note: the `lastGoodPng` fallback (serve last good frame when capture fails) was removed, leaving `lastGoodPng` assigned but unused (line ~119/195).
- `scripts/autonomous_survey_loop.mjs` (+130): evicts BiDi client on timeouts, tab pruner (closes stale background tabs), login-state check navigates to /surveys when unknown, error/screen-out page goes back to dashboard, per-host page signature, 15-min expiry on failure memory, typed canned-text fallback when vision fails. Review notes: the new fallback types stock sentences into unknown text boxes and clicks Next (behaviour risk), and the `.env` search list still hardcodes `/home/erich/workspace/survey-orchestrator/.env`.
- Tests: `test_page_state_classifier.mjs` (+24), `test_system1_decision.mjs` (+253, includes test 11 "20 Swagbucks profile answers match decisions").
Evidence (run this turn, sandbox off for local ports):
- `npm test` with `DSH_ORCHESTRATOR=...`: exit 0.
- Run individually, all rc=0: page_state_classifier 14/14, system1_decision, bidi_timeout_recovery 2/2 (untracked), page_state_integration 2/2, next_click_guard, harvest_controls, harvest_multi_context 3/3, viewer_server 16/16, dashboard_launcher 9/9, typed_controls 54/54, bidi_control 30/30, runner_multi_context, system1_persistent_bidi, system1_runner 12/12, autonomous_loop_bidi 16/16, supervisor_resilience (with DSH_ORCHESTRATOR) rc=0.
- Pre-existing failure, not caused by the dirty tree: `tests/test_harvest_auth_buttons.mjs` fails identically on a clean `git archive main` copy (stale regex expectation, and it is not in `npm test`).
- 46 test files are not in `npm test` (list: `comm` of `tests/` vs package.json). Consider wiring in at least `test_bidi_timeout_recovery.mjs`, `test_page_state_integration.mjs`, `test_next_click_guard.mjs`, `test_supervisor_resilience.mjs`.
Untracked on main:
- `tests/test_bidi_timeout_recovery.mjs` (111 lines, passes): commit with the bidi/runner changes.
- `data/swagbucks_profile_answers.json`: the manual profile answers (2026-10-31) behind the persona edits; commit.
- `compose.deployed.yaml`, `deployments/`, `close_flash.mjs`, `snap.mjs`, `sync_session.mjs`: see table; do not commit.

### 2.7 Hidden folders
- `.patch-stage/`: patch drafts for `@deepseek-ai/dsh-agent-presets` inside the old WSL global node_modules plus a `probe.sh` with `\\wsl.localhost` paths. Not needed (DSH now lives in surveybot-state).
- `.scratch_probe/` (298 files): agy briefs/logs, login-flow probes (`acop_*`), screenshots, PowerShell. A regex scan for API keys/passwords/private keys found nothing in it, `.patch-stage`, `.superpowers` or `archive`. Not needed.
- `.superpowers/sdd/`: subagent-driven-dev ledger for the stealth-cursor plan; every commit it mentions is in main. Not needed.
- `archive/` (122 files, 4 tracked): scratch scripts (gitignored), OCR data (gitignored), the Windows leftovers. Keep `harness-stealth-input-design.md` if you want the CDP-harness design (verified 2026-11-02; HeadlessChrome has no BiDi). Everything else is expendable. `archive/scratch/codex_handoff_control_cache.md` is the brief behind control_cache.
- `build/`, `coverage/`, `survey_orchestrator.egg-info/`: regenerable.

### 2.8 surveybot-state imports
- `browser-human/`: a DSH preset (one `browser_control` tool, screenshots and coordinate clicks, no DOM). Self-contained with tests and benchmark; its two 2026-09-22 runs show a model blocked at a signup wall. Not wired to this repo and not needed by it. Keep as is; the 81 MB is nearly all screenshots/videos.
- `hermes-survey-skills/`: `survey-fleet-agent` in the repo equals Hermes `main` (byte-identical SKILL.md and agent_control.mjs); the `surveybot` profile copy is older (maps 3013 to OpinionOutpost). Newer material exists only as Hermes ops skills (`survey-orchestration` with the Camoufox/BiDi migration guard, `survey-fix-deploy-verify`), not in the repo. Hermes is hands-off, so leave them; copy to `docs/ops/` only if you want them versioned.

### 2.9 Security note
`sk-unsloth-<redacted>...` is hardcoded as a fallback in committed main (`scripts/survey_driver.mjs:1331`, `scripts/system1_decision.mjs:1268`) and in the stash and wip branch. `origin` is a GitHub repo and main is 217 commits ahead of it. Before pushing, either confirm the repo is private or replace those fallbacks with env-only and rotate the key. (This audit did not push anything.)

## 3. Recovery plan (ordered, least conflict first)

Do everything on `main` in the primary worktree. Run `DSH_ORCHESTRATOR=~/Projects/surveybot-state/dsh/plugins/dsh-survey-orchestrator/lib/orchestrator.js npm test` after each step (run on tank if you want it off the Mac battery; it is a 2 s suite).

1. Commit what is already on main (no conflicts, tests green). Four commits so history is reviewable:
   a. `git add scripts/bidi_control.mjs scripts/system1_runner.mjs tests/test_bidi_timeout_recovery.mjs` and add `node --test tests/test_bidi_timeout_recovery.mjs` to the `npm test` script; message "fix(bidi): terminate stalled sockets, evict dead persistent clients".
   b. `scripts/page_state_classifier.mjs tests/test_page_state_classifier.mjs scripts/harvest_controls.mjs scripts/typed_control_runner.mjs` ("fix(perception): notice pages, screen-out vs forward button, select typing").
   c. `scripts/system1_decision.mjs scripts/system2_reasoner.mjs tests/test_system1_decision.mjs data/swagbucks_profile_answers.json` ("feat(persona): physician profile answers + new decision rules").
   d. `scripts/dashboard_launcher.mjs docker/viewer_server.mjs scripts/autonomous_survey_loop.mjs` ("feat(loop): tab pruning, card scoring, viewer refresh"). Before this one, decide on the canned-text fallback and the `lastGoodPng` removal flagged in 2.6.
   Do not add: `compose.deployed.yaml`, `deployments/`, `scripts/close_flash.mjs`, `snap.mjs`, `sync_session.mjs`.
2. Bring back completion tracking + coarse vision from wt-control-specs (applies on top of step 1d except for the loop and package.json hunks):
   ```
   cd ~/Projects/survey-orchestrator
   git -C .worktrees/wt-control-specs diff -- scripts/earnings_sync.mjs scripts/survey_driver.mjs scripts/vision_grounder.mjs tests/test_vision_grounder.mjs | git apply
   cp .worktrees/wt-control-specs/tests/test_completion_tracking.mjs tests/
   ```
   Then edit by hand: (a) drop the `DSH_TOOLS_MODE` line and the "BiDi RPC endpoint/token" lines from the survey_driver hunk; (b) in `scripts/autonomous_survey_loop.mjs` change the import to `{ shouldUseVision, vocaelaGround, coarseScrollAndHarvest }` and insert the 3-line `coarseScrollAndHarvest` call before the vision capture (copy from the worktree diff); (c) append `node --test tests/test_completion_tracking.mjs tests/test_vision_grounder.mjs` to `npm test`. Optional: replace the worktree `earnings_sync.mjs` hunk by stash@{0}'s (cleaner, computes the scan once): `git diff stash@{0}^ stash@{0} -- scripts/earnings_sync.mjs | git apply`.
   Commit: "feat(earnings): survey_completed markers + per-day counts; feat(vision): coarse quadrant scroll".
3. Graph display of completions: `git diff stash@{0}^ stash@{0} -- scripts/build_earnings_graph.mjs .gitignore | git apply`; run `tests/test_build_earnings_graph.mjs`; commit "feat(reports): show survey completions on earnings graph".
4. Optional control cache (only if you want hit/miss telemetry): `cp` `scripts/control_cache.mjs` and `tests/test_control_cache.mjs` from wt-control-specs, no loop wiring. I would skip it.
5. Adversarial harvester test: `npm i -D jsdom` (needs network), `git show fec731b:tests/test_harvest_adversarial.mjs > tests/test_harvest_adversarial.mjs`, run, fix, add to `npm test`, commit.
6. Reference docs (no code risk): `mkdir -p docs/reference docs/design`; `git show wip/2026-10-04-investigation:status/learned_patterns.json > docs/reference/learned_patterns_2026-10-02.json`; `cp archive/windows-workspace-leftovers/docs/harness-stealth-input-design.md docs/design/`. Commit.
7. Update AGENTS.md persona path (`mei_lin_chen.md` -> `.yaml`) while you are there.
8. Remove the hardcoded API-key fallbacks (or confirm the GitHub repo is private), then `git push origin main` (217 commits) and `git push origin stealth-browser` only if you still want that branch remote.

## 4. Safe to delete afterwards (after steps 1-6 are committed and green)

- Branches (all fully merged into main): `camoufox-driver-wire`, `feat/control-formats`, `feature/vision-assisted-forms`, `fix/balance-reader`, `fix/vision-grounder`, `stealth-browser`.
- Branches with unique commits, delete after step 5-6 (the useful bits are extracted): `fix/checkbox-validation-loop`, `wip/2026-10-04-investigation`.
- Worktrees (clean, or all useful content extracted): `.worktrees/camoufox-driver-wire`, `fix-checkbox-loop`, `vision-assisted`, `wt-balance-fix`, `wt-vision-fix`, and `wt-control-specs` only after step 2-4 (it holds the 10 uncommitted files). Remove worktrees before deleting their branches.
- Stashes: `stash@{0}` after step 3, `stash@{1}` any time.
- Untracked on main: `compose.deployed.yaml`, `deployments/`, `scripts/close_flash.mjs`, `scripts/snap.mjs`, `scripts/sync_session.mjs`.
- Folders: `.patch-stage/`, `.scratch_probe/`, `.superpowers/`, `archive/windows-workspace-leftovers/` (after step 6), `build/`, `coverage/`, `survey_orchestrator.egg-info/`, plus the two empty `reports/.test_inbox_sync-*` dirs left by my test run.
- Keep: `~/Projects/surveybot-state/tank-imports/*` untouched.
