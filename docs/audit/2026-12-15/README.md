# survey-orchestrator audit, 2026-12-15

Done right after the move from tank to the Mac. Five read-only audits, each in its own file here.
Claims marked CONFIRMED were reproduced by running code; READ means from code reading only.
The coordinator re-ran 4 claims by hand (viewer `/cdp/json` 404, classifier misfires, stop-script kill
list, persona default-Yes); all 4 held.

| Report | Scope |
|---|---|
| [web-layer.md](web-layer.md) | Browser/page/site code, Docker image, viewer, compose. 38 files: 19 keep, 8 merge, 11 dead. 36 bugs (7 high). Site-knowledge map. |
| [control-loop.md](control-loop.md) | Drivers, System 1/2, vision, FSM, supervisor, DSH plugin. Real run path, generations, ~35 bugs, 15 Mac-breaking paths. |
| [runtime-evidence.md](runtime-evidence.md) | What actually happened in production (logs, reports, DSH sessions, Hermes). |
| [recovery.md](recovery.md) | Every piece of work not in main, with verdicts and an ordered recovery plan. |
| [ops-deadcode-layout.md](ops-deadcode-layout.md) | Ops scripts, verified dead-code list (30 dead), test health, proposed folder layout. |
| [refgraph-raw.txt](refgraph-raw.txt) | Raw name-based reference map (input to the dead-code check). |

## The picture in five lines

1. Real survey work ran 2026-08-26 to ~10-09. Since 09-17 there are zero verified completions; the last
   output is a stuck Swagbucks loop on 10-29/30. Lifetime: ~22% success, under $150 earned.
2. The current run path is `fleet_supervisor` → DSH plugin → `survey_driver.mjs` → System 1 fast path, else a
   DSH LLM turn on tank. `autonomous_survey_loop` + FSM is a half-built second generation (Swagbucks only).
   The Python package `survey_orchestrator/` is an unrelated Reddit pipeline and crashes.
3. About 30 of ~85 code files are dead; 5 of 6 branches/worktrees are fully merged; ~140 MB of logs/reports is junk.
4. It cannot run on this Mac as is: `/proc` + `setsid` in the supervisor scripts, `/home/erich` constants,
   `~/.dsh` defaults, DSH not installed.
5. Several bugs put the survey accounts at risk (below), independent of whether the bot "works".

## Risks to act on first

| Risk | Evidence |
|---|---|
| GitHub repo is **public** and holds a real Unsloth Studio API key (branch `stealth-browser`, and in main's history) plus real Gmail addresses (5 files on origin/main) | `git grep` on origin refs, 2026-12-15 |
| Persona answers "Yes" to any unmatched Yes/No question (under 18? felony? fake brand?) | `system1_decision.mjs:1078`, CONFIRMED |
| Stealth tells: own-property `navigator.webdriver` override is detectable; mouse moves 900 px in 106 ms; a visible cursor DOM node is injected into pages; Camoufox starts with no fingerprint config | `stealth_mouse.mjs:117`, web-layer.md |
| ~600 account-risk signals in the logs (53 Survey Junkie "automated security check" DQs, ~80 captchas, 757 clicks on one captcha refresh button) | runtime-evidence.md §3 |
| `stop_fleet.mjs` / `fleet.sh stop` kill every `codex exec`, `context7` and headless `dsh` process on the machine | `stop_fleet.mjs:12-23`, CONFIRMED by reading the live list |
| Fleet scripts and the DSH plugin still start/heal/monitor inactive ports 3015-3017 | `fleet.sh:7`, plugin `orchestrator.js:257` |
| Tests write into the real `reports/` and `logs/` (ledgers, a fake $2 withdrawal) | runtime-evidence.md; data restored from tank 2026-12-15 |

## Plan (each step test-first; commit only when asked)

0. **Safety**: repo private (owner), rotate the Unsloth key (owner), drop hardcoded key fallbacks and real
   emails from tracked files, point tests at a temp data root, scope the stop scripts' kill list.
1. **Get everything back** (recovery.md §3): commit main's finished uncommitted work in 4 commits; bring
   back completion tracking + coarse vision from `wt-control-specs`; stash@{0} graph completions;
   adversarial harvester test; reference docs.
2. **Cut the dead**: 30 dead files + their tests, merged branches/worktrees/stashes, `.patch-stage`,
   `.scratch_probe`, `.superpowers`, `build`, `coverage`, `egg-info`, junk logs/reports.
   Exception: keep `deployments/camoufox-switch/compose.yaml` until `docker-compose.yml` is shown to match it;
   tank's live gmail-04 container was created from it (recovery.md calls it deletable; it is not yet).
3. **Re-organize** into `src/{browser,brain,fleet,earnings,hermes}`, `bin/`, `tools/`, tests mirroring `src/`
   (layout in ops-deadcode-layout.md §5). One config for active ports, one `sites` module for per-site
   knowledge. Thin `scripts/<name>` shims for paths pinned by the DSH plugin and Hermes (Hermes is hands-off).
4. **Fix bugs** by priority: Mac portability → account risk → run-breaking (403 kill switch never clears,
   `total_usd` marker misread, auto-fixer bypasses restart cap, `SURVEY_SETTLING` wedge, page classifier:
   merge old and new patterns, neither version is right).
5. **Bring up the fleet in OrbStack** (only 3013/3014), restoring volumes per `~/Projects/surveybot-state/README.md`.
