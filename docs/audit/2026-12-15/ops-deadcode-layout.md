# Ops, dead code, tests and layout audit (2026-12-15)

Scope: dead-code verification, ops scripts, Mac breakage, test-suite health, repo junk and layout. Browser layer and decision loop were not deep-reviewed.
Method: reading source, grep across repo + `~/Projects/surveybot-state/dsh` + Hermes skills/SOUL, running each out-of-`npm test` test, and calling pure functions locally. No network, Docker or ssh. Evidence tags: CONFIRMED = observed by running; READ = from reading code.

IMPORTANT SIDE EFFECT OF THIS AUDIT (disclose first): running the tests that are not in `npm test` wrote into the real `reports/` and `logs/` dirs (those tests do not isolate the ledger path). Nothing was edited by hand, but these now exist:
- `reports/spend_ledger.jsonl` line 28: a phantom `_test:<account email>` $2 "leisure" withdrawal (left by `tests/test_earnings_sync_drop.mjs`). The ledger itself has no `_test` rows. Running `node scripts/build_earnings_graph.mjs` regenerates `spend_ledger.jsonl` from the ledger and should remove it; I did not run it.
- `reports/earnings_ledger.jsonl`: extra `daily_sync` heartbeat rows (same balances as the real ones, harmless to totals) at 2026-12-16T03:45Z (8 rows, from the baseline `npm test`) and 03:59Z (4 rows, mine). `reports/daily_earnings.jsonl` +21 lines, `reports/earnings_graph.{html,png}`, `earnings_daily.csv`, `.earnings_sync_seen.json` rewritten.
- `logs/supervisor.log`: a `daily_sync` line from `tests/demonstrate_scheduler.mjs`.
- `reports/.test_inbox_sync-Sg3Mh7/` and `-TeGYOF/` (empty leftover dirs from `test_earnings_sync.mjs`, which crashed before cleanup).
Other agents running tests in parallel also write there (logs were still being appended at 23:01).

---------------------------------------------------------------------

## 1. Dead-code verdicts

Totals over the 85 files in refgraph (65 LIVE + 20 flagged): DEAD 30, MANUAL-TOOL 6, LIVE 49. (Plus extras outside the graph listed at the end of this section.)

### 1a. The 23 files the graph flagged

| File | Graph | Verdict | Why |
|---|---|---|---|
| debug_nav.mjs | ORPHAN | DEAD | one-off Swagbucks nav probe, tracked in git at repo root |
| docker/auto_login.mjs | ORPHAN | DEAD | Playwright `chromium`; fleet is Camoufox now (docker-compose.yml image `survey-orchestrator-camoufox-*`); not COPYed by any Dockerfile (grep: only self) |
| scripts/check_cookies.mjs | ORPHAN | DEAD | CDP loop over 3013-3017, `/cdp/json` |
| scripts/check_tabs.mjs | ORPHAN | DEAD | same |
| scripts/close_flash.mjs | ORPHAN | DEAD | hardcodes port 3014 and "flashsurveys"; untracked |
| scripts/close_targets.mjs | ORPHAN | DEAD | Chromium CDP `Target.close` of workers; no Chromium in fleet |
| scripts/diag_vision.mjs | ORPHAN | DEAD | hardcodes 3014, CDP |
| scripts/llama_proxy.py | ORPHAN | DEAD | WSL2 NAT -> Windows gateway proxy; WSL gone |
| scripts/navigate_tab.mjs | ORPHAN | DEAD | hardcodes ports [3013,3015] |
| scripts/probe_port.mjs | ORPHAN | DEAD | `probe_all.mjs` covers it |
| scripts/rag_client.py | ORPHAN | DEAD | WSL->Windows vault RAG client, token path `/mnt/c/...`; nothing in repo, DSH or Hermes skills calls it |
| scripts/snap.mjs | ORPHAN | DEAD | default output `C:/Users/erich/.gemini/...`; `agent_control.mjs screenshot` replaces it; untracked |
| scripts/sync_session.mjs | ORPHAN | DEAD | hardcoded session id `a71ec624-...` and `/home/erich/workspace/...` log path; untracked |
| scripts/test_focus_type.mjs | ORPHAN | DEAD | live-prescreener probe named like a test |
| scripts/autostart_fleet.sh | DOC-ONLY | DEAD | line 2 `exit 0` (AGENTS.md section 5 says leave disabled). Rest is Docker-Desktop-on-Windows logic. Delete the file and update AGENTS.md rather than keep a disabled stub |
| scripts/fleet_watcher.mjs | DOC-ONLY | DEAD | old `codex exec` inbox poller; its only live feature (`--live`) is a 10-line delegate to fleet_watch.mjs |
| scripts/start_vision_server.sh | DOC-ONLY | MANUAL-TOOL | HANDOFF.md tells a human to run it; needs Mac paths (lines 5-11 are `/home/erich/...`, `LD_LIBRARY_PATH`) |
| scripts/mouse_helper.mjs | TEST-ONLY | DEAD | grep: only tests import `dispatchMouseClick`; no DSH/Hermes use. `stealth_mouse.mjs` is the live path |
| scripts/patch_container_stealth.mjs | TEST-ONLY | DEAD | file says "Deprecated compatibility entry point"; `generateBackgroundPatch(src)` returns `src` unchanged |
| scripts/profile_migrate.mjs | TEST-ONLY | MANUAL-TOOL | one-time Chromium->Camoufox cookie export; keep in tools/ until profiles are stable, then archive. NOTE line 133 uses `docker volume inspect ... Mountpoint`, which on Docker Desktop for Mac is inside the VM, not on the host: will not work on Mac |
| scripts/fleet_watch.mjs | UNREACHABLE | MANUAL-TOOL | the real live-stream watcher; only caller was fleet_watcher (dead). A human runs it. Fold into `fleet_status --follow` later |
| scripts/morning_trigger.sh | UNREACHABLE | DEAD | line 3 `exit 0`; designed for Windows Task Scheduler + WSL cron (docs/RUNBOOK_DOCKER_FLEET.md section 6). DSH `scheduler.js` has its own `0 7 * * *` cron |
| scripts/reset_target_markers.sh | UNREACHABLE | MANUAL-TOOL | portable and useful if a human wants to clear markers; its only caller is the dead morning_trigger |

### 1b. False LIVEs found (graph said LIVE, reality is dead or manual)

| File | Why the graph was fooled | Verdict |
|---|---|---|
| scripts/monitor_3h.mjs | only mentioned by a kill-pattern in stop_fleet.mjs:20. It is a third, legacy, regex-based in-page survey solver with hardcoded seed balances (state at line 425: 1849/4124) and a `/mnt/c/...` artifacts dir | DEAD |
| scripts/bsk_relay.mjs | referenced by start_supervisor.sh, stop_fleet, setup_bsk_bridge.sh only. It forwards a Chromium browser-skill extension, which cannot exist in the Camoufox image | DEAD |
| scripts/setup_bsk_bridge.sh | writes `/etc/chromium/policies/managed/...`, reads WSL `eth0` | DEAD |
| fleet.ps1 | `wsl -d Ubuntu bash -c ...` launcher; WSL Ubuntu is gone | DEAD |
| scripts/playwright_driver.mjs | name appears only in DSH `orchestrator.js` ps/pkill patterns (lines 131, 166, 287), never launched; connects to Chromium CDP 9222 | DEAD |
| survey_orchestrator/{cli,config,executor,models,orchestrator,workers}.py (+ `__init__`, `__main__`) | generic file names (`config`, `models`, `orchestrator`) match thousands of docs. The only real importers are each other and `pyproject.toml`. It is the original `codex exec --dangerously-bypass...` Python orchestrator (workers.py:40, shell-interpolated prompt). Nothing in fleet.sh, package.json, DSH or Hermes runs `survey-orch`. Old Hermes `survey-orchestration` skill docs describe it | DEAD (8 py files; also `pyproject.toml`, `requirements.txt`, `build/`, `survey_orchestrator.egg-info/`) |
| scripts/start_presence_surveys.mjs | only referenced by stop_fleet pattern and a test that greps its source. Described as "launch on presence departure", so something external (not in repo) must trigger it | MANUAL-TOOL (ask the owner whether the presence trigger still exists) |
| scripts/deploy_fleet.mjs | only docs + archived Hermes skill; README documents it as the manual launcher | MANUAL-TOOL |
| scripts/survey_page_state.mjs | still imported (dashboard_launcher, harvest_controls) but docs/plans/2026-10-24 says `page_state_classifier.mjs` replaces it | LIVE (legacy; merge into page_state_classifier) |

Verified LIVE and not fooled: start_supervisor.sh / stop_supervisor.sh (DSH `orchestrator.js:118`, Hermes SOUL section 6), agent_control.mjs, hermes_fleet_reporter.mjs (SOUL + package.json), fleet_status.mjs (package.json), cleanup_screenshots.mjs / earnings_sync.mjs (supervisor imports at fleet_supervisor.mjs:29,34), ensure_fleet_navigation.mjs and probe_all.mjs (fleet.sh), driver_kill.mjs (supervisor).

### 1c. Other dead things outside the graph
- tests/demonstrate_scheduler.mjs: not a test; it runs a real `syncEarnings({dailyHeartbeat:true})` and appends to the real supervisor.log. DEAD.
- scripts/survey_agent.patch.yml: DSH profile patch (hardcodes `tank.tail576f3e.ts.net:8888`, line 14). Not code; keep, but it is a tank dependency.
- Root junk: see section 5.

---------------------------------------------------------------------

## 2. Ops scripts

Overlap summary: there are 5 "look at the fleet" tools. Keep `fleet_status` (snapshot) + `fleet_watch` (live stream, as a manual tool) + hub/events infrastructure; delete `monitor_3h` and `fleet_watcher`.

| Script | What it does | Verdict |
|---|---|---|
| monitor_3h.mjs (869 lines) | legacy solver + balance poller for 3013/3014, writes the earnings ledger with a hardcoded 0.01 rate under account keys like `swagbucks:erich` (differs from the config accounts, so it double-counts per account; only `latestPlatformBalances` hides it) | DEAD |
| earnings_sync.mjs | marker -> ledger snapshots, daily heartbeat, daily_earnings.jsonl, rebuilds graph; imported by supervisor | KEEP (becomes src/earnings) |
| earnings_ledger.mjs | append-only JSONL ledger API | KEEP (fix CLI self-test, B5) |
| earnings_derive.mjs | pure earn/withdraw event derivation | KEEP |
| build_earnings_graph.mjs | ledger -> CSV/HTML/PNG/spend ledger | KEEP |
| chart_png.mjs | dependency-free PNG chart encoder | KEEP |
| fleet_events.mjs | event envelope + terminal formatter | KEEP |
| observability_hub.mjs | unix-socket EventHub/publisher/subscriber | KEEP |
| fleet_status.mjs | ps/docker/BiDi/marker snapshot, `--json` | KEEP (fix B7) |
| fleet_watch.mjs | live terminal stream from hub socket | MERGE-INTO fleet_status (as `--follow`); until then MANUAL-TOOL |
| fleet_watcher.mjs | one-shot inbox poller + `--live` shim | DEAD |
| hermes_digest.mjs | events -> Discord markdown (pure) | KEEP |
| hermes_fleet_reporter.mjs | 5-min digest sender via `hermes send` | KEEP (fix B9) |
| setup_hermes_fleet.mjs | symlinks skill into ~/.hermes/skills, registers Hermes cron | KEEP as one-time tool; user rule is Hermes hands-off, so do not run it casually (B9, B15) |
| cleanup_screenshots.mjs | purges png in logs/, repo root, os.tmpdir() `shot_*` | KEEP |
| bsk_relay.mjs / setup_bsk_bridge.sh | Chromium extension bridge | DEAD |
| rag_client.py | WSL vault RAG client | DEAD |
| start_supervisor.sh / stop_supervisor.sh | daemon start/stop | KEEP but rewrite (B1, B2) |
| autostart_fleet.sh / morning_trigger.sh | disabled stubs | DEAD |
| reset_target_markers.sh | archive target_reached markers | MANUAL-TOOL |
| fleet.sh | compose start/stop/status/probe | KEEP, fix B3/B7/B8 |
| fleet.ps1 | WSL launcher | DEAD |
| package.json scripts | see below | KEEP/trim |

package.json scripts: `fleet:start` (broken on Mac, B1), `fleet:stop` (dangerous pattern list, B3), `fleet:status`, `fleet:clean-shots`, `setup:hermes`, `report:hermes` (sends real Discord messages without `--dry-run`), `test`, `test:hermes`. `package.json` deps include `@playwright/test` and `playwright`, used only by dead `docker/auto_login.mjs` and `playwright_driver.mjs` (and maybe tests; grep before dropping). `AGENTS.md` still says "22 test suites".

### Bugs (file:line, failure, severity, evidence)

1. HIGH. scripts/start_supervisor.sh:9-11 and 24-27. Detection reads `/proc/<pid>/comm`; macOS has no `/proc`, so a running supervisor is never detected. `setsid` does not exist on macOS (`which setsid` returns nothing), so line 25 fails with "command not found" into logs/supervisor.stderr, yet line 28 prints "Supervisor successfully started" and exits 0. Net: on this Mac the supervisor never starts and the script lies. DSH `orchestrator.js:118` and the Hermes SOUL playbook both call it. CONFIRMED (no /proc, no setsid on this machine; flow READ).
2. HIGH. scripts/stop_supervisor.sh:22. `[ -r /proc/$p/comm ] || continue` skips every pid, so it always prints "not running (nothing to stop)" and exits 0 without stopping anything. Same cause. CONFIRMED (no /proc) + READ.
3. HIGH. scripts/stop_fleet.mjs:17-18 (`/codex exec/`, `/context7/` patterns) and fleet.sh:66 (`pkill -f "codex exec"`). On a dev Mac these match the user's own Codex runs and the Context7 MCP servers started by Claude Code/Codex; `npm run fleet:stop` SIGKILLs them. Also line 20 pattern for dead monitor_3h. READ.
4. MED. scripts/fleet_status.mjs:25-31, scripts/hermes_digest.mjs:3-27, fleet.sh:7-14, stop_fleet.mjs:25-31: include ports 3015-3017 / containers 05-07. AGENTS.md section 2 says never deploy/monitor ports 3015-3017 and compose marks 05-07 `profiles: [inactive]`. fleet_status runs `docker inspect` and a BiDi probe on them every call; the reporter posts to their Discord channels; `fleet.sh status` shows them. READ.
5. MED. fleet.sh:23-37, 44-46. Waits for 5 CDP endpoints (`ready -eq 5`) but `docker compose up -d` now only starts browser-03 (04 is profile `parallel`, 05-07 `inactive`). Every `fleet.sh start` burns the full 30 s, then "heals" by `docker exec ... wrapped-chromium` (a Chromium command, wrong for Camoufox images; errors swallowed by `|| true`). `ensure_fleet_navigation` then fails for the missing ports. READ (compose profiles CONFIRMED by grep).
6. MED. scripts/earnings_ledger.mjs:109-135 (CLI self-test): appends a test row to the REAL ledger, then reads the whole file and rewrites it. A concurrent append (supervisor daily sync) between the read and the write is lost; a crash mid-write truncates the ledger. READ.
7. MED. Test isolation: tests/test_earnings_sync_drop.mjs, tests/demonstrate_scheduler.mjs, test_earnings_sync.mjs go through `earnings_ledger.mjs`'s hardcoded `ROOT/reports/earnings_ledger.jsonl` even when the test passes a private inbox. Result left a phantom `_test:drop` row in spend_ledger.jsonl and extra heartbeat rows. CONFIRMED (see top of report).
8. MED. scripts/setup_hermes_fleet.mjs:70-72 registers the cron command `hermes_fleet_reporter.mjs` with no `--once`. hermes_fleet_reporter.mjs:101-107 treats "not --once" as daemon mode (`setInterval`), so each 5-minute cron tick would spawn a process that never exits (or hang the cron job). `--daemon` is parsed (line 14) but never used. READ.
9. MED. scripts/setup_hermes_fleet.mjs:55-60 `fs.rmSync(TARGET_SKILL, {recursive,force})` deletes a real `~/.hermes/skills/survey-fleet-agent` directory and replaces it with a symlink into the repo. Conflicts with the "Hermes hands-off" rule. READ.
10. LOW (latent). scripts/earnings_sync.mjs:349-355. `points_to_usd` accounts use only `total_raw`, `platform_displayed_usd` only `total_usd`. A marker lacking the field yields $0 and a $0 snapshot, i.e. a phantom full-balance redemption in deriveEvents. CONFIRMED by `computeMarkerEarnings({port:3014,total_usd:40.04})` returning `usd_earned: 0`. All 20 real markers on disk have both fields, so not hit today.
11. LOW. scripts/observability_hub.mjs:44-50. `start()` unlinks an existing socket without checking whether another hub is live. Combined with bug 1 (duplicate supervisors on Mac), a second supervisor steals the socket and silently orphans the first hub's subscribers. READ.
12. LOW. logs/fleet_events.jsonl is 93 MB (Nov 1) with no rotation; logs/ is 105 MB total; reports/inbox has 4,636 files scanned recursively by earnings_sync and fleet_status. CONFIRMED sizes.
13. LOW. scripts/earnings_sync.mjs `--daily-earnings` uses UTC date, so at 23:00 US-Eastern it reports "Today (2026-12-16)". CONFIRMED by running. Also the 7-day summary keys by `platform`, mixing `SurveyJunkie`/`surveyjunkie`/`Swagbucks`/`swagbucks` rows (old and new naming in daily_earnings.jsonl). CONFIRMED output.
14. LOW. scripts/cleanup_screenshots.mjs:35 deletes any `shot_*.png` / `test_shot_*.png` in `os.tmpdir()`, which on macOS is the per-user `$TMPDIR` shared with every app. READ.

---------------------------------------------------------------------

## 3. Mac breakage (hardcoded Windows/WSL/host assumptions)

Code and scripts in scope:
- scripts/start_supervisor.sh:6-11,19,25 `/proc`, `setsid`; stop_supervisor.sh:16-23 `/proc`.
- scripts/setup_bsk_bridge.sh:4,9-10 WSL `eth0` via `ip` (not on macOS); scripts/bsk_relay.mjs:6-19,27 `eth0`/`172.*` WSL IP detection (falls back to 127.0.0.1:52800 and would collide with the bsk daemon on the same port).
- scripts/monitor_3h.mjs:33 `/mnt/c/Users/erich/.gemini/antigravity-cli/brain/...`.
- scripts/snap.mjs:5 `C:/Users/erich/...`; scripts/sync_session.mjs:16 `/home/erich/workspace/...`.
- scripts/rag_client.py:30 `/mnt/c/Users/erich/OneDrive/...`, WSL gateway logic; scripts/llama_proxy.py (WSL NAT).
- scripts/start_vision_server.sh:5,6,10,11 `/home/erich/models`, `/home/erich/.local/bin/llama-server`, `LD_LIBRARY_PATH`.
- scripts/profile_migrate.mjs:133 Docker volume `Mountpoint` (VM-internal on Docker Desktop Mac).
- fleet.ps1:8,10 `/home/erich/workspace/...`, `wsl -d Ubuntu`.
- fleet.sh:45 `wrapped-chromium` Wayland launch (Chromium image); fleet.sh uses `docker compose` (fine, but Docker Desktop must be running); `pkill -f "codex exec"` (bug 3).
- scripts/autostart_fleet.sh:2,9 "Docker Desktop auto-starts at logon" (disabled stub).
- scripts/morning_trigger.sh:1,14,... `date -Iseconds`, PATH `/usr/local/bin` (disabled stub).
- scripts/survey_agent.patch.yml:14 `tank.tail576f3e.ts.net:8888` (tank dependency).
- prompts/survey_agent_prompt.txt:94 mentions `C:\Users\<you>` (documentation text only).
- No Docker Desktop named pipe, systemd or crontab references were found in code. Windows Task Scheduler / WSL cron appear only in docs/RUNBOOK_DOCKER_FLEET.md:88-98 and AGENTS.md section 5.

Docs and external callers: AGENTS.md (all `file:///home/erich/workspace/...` links, section 5), README.md, HANDOFF.md, docs/RUNBOOK_DOCKER_FLEET.md; Hermes SOUL.md ("Execute under `/home/erich/workspace/survey-orchestrator`", ~line 112).

Tests that break on Mac: tests/test_autofix_respects_idle_today.mjs:10 (`/home/erich/workspace/...` default ROOT, CONFIRMED fail). Fixture strings only (harmless): test_driver_kill.mjs:20, test_presence_fleet_control.mjs:52,53,73, test_laya_status.mjs:8 (fallback only; TMPDIR is set).

Fine on Mac: `ps -eo pid,args` (stop_fleet, fleet_status, fleet_watcher), `mv -n`, `find -name`, `date -u +%FT%TZ`, bash 3.2 `{1..30}` and `${x//\//_}`, unix socket path length (current longest 69 chars, limit 104).

---------------------------------------------------------------------

## 4. Test suite health

`npm test` baseline (given): exit 0. Files NOT in `npm test`: 46 in tests/ by name match (2 helpers + 43 `.mjs` tests + 1 `.py`), plus 2 more that only run under `npm run test:hermes` (test_setup_hermes_fleet, test_live_hermes_dispatch). Each was run individually (`node --test` if it imports node:test, else `node`), 100 s cap, `DSH_ORCHESTRATOR` set. Five tests got `listen EPERM` in the sandbox and passed when rerun unsandboxed (marked *).

Result for the 46 real tests (44 outside npm test + 2 hermes-only): 36 pass, 5 fail (genuine), 5 need live services. Plus 2 non-test helpers.

Pass (36): test_agent_bezier_click*, test_auth_timeout_restart, test_auto_fixer, test_balance_delta_tracking, test_bidi_persistent_profile, test_bidi_timeout_recovery, test_build_earnings_graph, test_cdp_readonly, test_chart_png, test_deploy_fleet, test_domain_boundary, test_driver_kill, test_earnings_derive, test_earnings_sync_drop (but pollutes data), test_ensure_logged_in, test_fleet_events, test_fleet_watch, test_laya_instruction, test_next_click_guard, test_observability_hub*, test_page_state_integration, test_performance_optimizations, test_platform_dedupe, test_platform_lock, test_profile_migrate_cli, test_provider_bounce, test_restart_recovery, test_runner_multi_context*, test_server_health, test_supervisor_observability*, test_survey_driver_observability, test_system1_persistent_bidi, test_vision_escalation, test_vision_grounder*, test_vision_integration, test_setup_hermes_fleet (calls the live local `hermes` CLI: `hermes --version`, `hermes send --list discord`).

Fail (5, genuine, one-line reason):
- test_autofix_respects_idle_today: ERR_MODULE_NOT_FOUND, default ROOT is `/home/erich/workspace/survey-orchestrator` (Mac breakage; set `SURVEY_ROOT` or fix the default).
- test_earnings_sync: stale assertion, expects `portMap[3013]` = `opinionoutpost:<account email>`; config/earnings_rates.yaml now maps 3013 to `surveyjunkie:<account email>`. Also leaks `reports/.test_inbox_sync-*` dirs when it dies.
- test_geckodriver_bootstrap: 7 of 8 fail on a deep-equal mismatch of the New Session capabilities (tests lag the current `bidi_control` bootstrap; the repo has uncommitted edits to bidi_control.mjs).
- test_harvest_auth_buttons: regex `/continue with (google|facebook|apple|twitter)/i` no longer matches the harvest script (uncommitted change in harvest_controls.mjs).
- test_orchestrator_lifecycle: expects port 3015 platform "Eureka", gets "Survey Junkie" (test lags config/compose after the Eureka migration; port 3015 is inactive anyway).

Need live services (5): test_ensure_fleet_navigation (assertion fails: needs CDP on 127.0.0.1:3013), test_live_stealth_cursor and test_live_trusted_click (print "Port 3013 not reachable, skipping" and exit 0, so they pass without testing anything), test_supervisor_report.py (needs `~/.hermes/scripts/survey_fleet_supervisor.py`), test_live_hermes_dispatch (needs the skill installed at `~/.hermes/skills/survey-fleet-agent`).

Not tests: tests/bidi_transport_fixture.mjs (helper, imported by 2 tests, fine); tests/demonstrate_scheduler.mjs (writes real data, DEAD).

Tests that test dead code: test_container_stealth_patch.mjs and test_mouse_helper.mjs (both in `npm test`; delete with their targets; `test_utils_bidi.mjs` also has mouse_helper cases to trim); test_fleet_watch.mjs and test_profile_migrate*.mjs (manual tools, move with them); test_deploy_fleet.mjs and test_presence_fleet_control.mjs (manual tools).
Recommended `npm test` change: add the 36 passing tests that are not already there (after isolating the ledger path so earnings tests stop touching real `reports/`), fix or delete the 5 failures, and move live-dependent ones to a separate `npm run test:live`.

---------------------------------------------------------------------

## 5. Repo junk and layout

### Root clutter
| Item | State | Action |
|---|---|---|
| debug_nav.mjs | tracked, orphan | delete |
| build/ | stale setuptools output (`bdist.linux-x86_64`, from WSL), 44 KB, ignored | delete locally |
| survey_orchestrator.egg-info/ | ignored, 24 KB | delete locally |
| coverage/ | 3.3 MB, ignored, untracked | delete locally |
| output/ | empty except `.gitkeep` (tracked) | delete dir and the `.gitignore` entries |
| .patch-stage/ | ignored; 4 files (DSH preset patch drafts, `probe.sh`) | move to archive/ or delete |
| .scratch_probe/ | ignored; 2.4 MB of login probes, agy briefs, logs, png | move to archive/scratch or delete |
| .superpowers/ | ignored, 496 KB | keep ignored (tooling state) |
| .worktrees/ | ignored, 6 worktrees, 10 MB | review and prune |
| archive/windows-workspace-leftovers/ | untracked and NOT ignored | decide: delete or ignore |
| data/, deployments/, compose.deployed.yaml | untracked, not ignored (data/ holds `swagbucks_profile_answers.json`, a persona answers file) | track or ignore on purpose; compose.deployed.yaml references `.envs/browser-05.env` and a raw image sha |
| HANDOFF.md | tracked, stale | fold into docs/ then delete |
| .claude/ | empty dir | delete |

### .gitignore gaps
- `logs/`, `reports/`, `output/`, `coverage/`, `build/`, `*.egg-info/` are ignored (reports/logs with `.gitkeep` exceptions). OK.
- `.envs/` is NOT in `.gitignore`. It is only protected by the local, untracked `.git/info/exclude` line `.envs/`. On a fresh clone or another machine, `.envs/browser-05.env` etc. would show as untracked and could be committed. Add `/.envs/` and `*.env` to `.gitignore`.
- `package-lock.json` is both tracked (`git ls-files` shows it) and listed in `.gitignore`: the ignore does nothing and the intent is unclear. Pick one (tracking it is better for reproducible installs).
- `reports/.test_inbox_sync-*` leftovers are covered by `/reports/*`.
- Missing: `.DS_Store` (this is now a Mac repo), `data/` and `deployments/` decisions, `docs/audit/` (decide if audits are tracked).
- Python packaging files (pyproject, requirements, egg-info, build) all belong to the dead Python package.

### Proposed target layout

```
survey-orchestrator/
  AGENTS.md  README.md  package.json  package-lock.json  .gitignore
  config/        earnings_rates.yaml  (survey_config.yaml stays ignored)
  personas/  prompts/                  (unchanged)
  docker/        Dockerfile.camoufox  Dockerfile.chromium(delete if unused)  s6-rc.d/  viewer_server.mjs
                 docker-compose.yml  compose.deployed.yaml  deployments/camoufox-switch/
  bin/           fleet.sh  (start|stop|status|probe)   start_supervisor.sh  stop_supervisor.sh  (rewritten portable)
  src/
    browser/     bidi_control  cdp_readonly  cdp_control  stealth_mouse  harvest_controls
                 control_metadata  control_answers  frame_traversal  page_state_classifier
                 survey_page_state(merge)  adaptive_harvest  typed_control_runner  read_balance
                 dashboard_launcher  platform_lock  portal_manager  ensure_fleet_navigation
                 vision_grounder  human_pacer  laya_status
    brain/       system1_decision  system1_runner  system2_reasoner  orchestrator_fsm
                 autonomous_survey_loop  survey_driver
    fleet/       fleet_supervisor  auto_fixer  driver_kill  stop_fleet  fleet_status  probe_all
                 fleet_events  observability_hub  cleanup_screenshots
    earnings/    earnings_ledger  earnings_derive  earnings_sync  build_earnings_graph  chart_png
    hermes/      hermes_digest  hermes_fleet_reporter  setup_hermes_fleet
  skills/survey-fleet-agent/   SKILL.md + scripts/agent_control.mjs   (path pinned by Hermes SOUL)
  tools/         deploy_fleet  start_presence_surveys  fleet_watch  reset_target_markers.sh
                 start_vision_server.sh  profile_migrate
  tests/         mirrors src/ (tests/browser, tests/brain, tests/fleet, tests/earnings, tests/hermes)
                 tests/lib  tests/fixtures  tests/live/ (needs-live tests)
  docs/          RUNBOOK_DOCKER_FLEET.md (rewrite for Mac)  audit/  superpowers/  plans/  (HANDOFF folded in)
  archive/       scratch/ (ignored)  windows-workspace-leftovers (if kept)
  logs/  reports/  data/                                   (runtime, ignored except .gitkeep)
```

Mapping of every non-dead file to its new home: the table above lists each by folder. Files not in a folder list: `survey_agent.patch.yml` -> `config/dsh/survey_agent.patch.yml`; `docker/viewer_server.mjs` stays; `fleet.sh` -> `bin/fleet.sh`.

Delete outright (30 DEAD): debug_nav, docker/auto_login, check_cookies, check_tabs, close_flash, close_targets, diag_vision, llama_proxy.py, navigate_tab, probe_port, rag_client.py, snap, sync_session, test_focus_type, autostart_fleet.sh, fleet_watcher, mouse_helper, patch_container_stealth, morning_trigger.sh, monitor_3h, bsk_relay, setup_bsk_bridge.sh, fleet.ps1, playwright_driver, and the 6 graph-listed Python modules (cli, config, executor, models, orchestrator, workers); also `survey_orchestrator/__init__.py`/`__main__.py`, pyproject/requirements/build/egg-info, tests/demonstrate_scheduler.mjs, test_container_stealth_patch, test_mouse_helper.

### Migration cautions (path pins outside this repo)
Moving files breaks these external references unless updated or shimmed:
- DSH plugin `orchestrator.js`: `scripts/start_supervisor.sh` (118), `scripts/survey_driver.mjs` (222), ps/pkill patterns `scripts/fleet_supervisor.mjs` (111, 280) and `scripts/survey_driver.mjs` (284).
- Hermes SOUL (and archived skills): `scripts/hermes_fleet_reporter.mjs`, `scripts/start_supervisor.sh`, `scripts/stop_supervisor.sh`, `skills/survey-fleet-agent/scripts/agent_control.mjs`, and the stale `/home/erich/workspace/survey-orchestrator` working dir. Hermes is hands-off for the user, so keep `skills/` where it is and leave thin `scripts/<name>` shims (one-line `import`) for the five entry points above until the DSH plugin and Hermes docs are updated.
- Process-name matching in `stop_fleet`, `fleet_status`, `driver_kill`, `fleet_supervisor` (`survey_driver.mjs --port N`, `codex exec bound port N`) depends on those file names and argv markers; update the regexes with the move.
- `tests/` import `../scripts/...` in ~100 files; do the move with a scripted rewrite and run `npm test` after.

---------------------------------------------------------------------

## 6. Suggested fix order
1. Rewrite start/stop_supervisor as portable (`pgrep -f` + `ps -p $pid -o comm=`, a pidfile, `nohup`/node `spawn({detached:true})` instead of `setsid`; no `/proc`). Without this the supervisor cannot run on this Mac.
2. Remove `codex exec` and `context7` from stop_fleet's kill list (and from `fleet.sh stop`'s pkill), scoping by repo path or pidfile.
3. Isolate test data (env var for ledger/reports root) and clean the `_test:drop` row via `node scripts/build_earnings_graph.mjs`.
4. Restrict fleet_status/hermes_digest/fleet.sh/stop_fleet to the active ports from one shared config.
5. Delete the 30 DEAD files and stale tests, then restructure.
