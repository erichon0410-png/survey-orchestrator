# Runtime evidence audit (read-only), 2026-12-15

Sources: logs/ (43 files), reports/ (10,496 files), surveybot-state DSH sessions (1,095 transcripts decompressed to scratch, since deleted), Hermes surveybot profile. Emails redacted. No files modified.

## 0. Headline corrections to the brief
- The bot did NOT run 2026-10-31 to 11-02 in any productive sense. Real survey work: 2026-08-26 to ~2026-10-09 (DSH/Codex transcripts and fleet_events.jsonl end 10-09). Last productive turn on 3014: reports/loop_3014.log, 2026-10-30 (loop spinning, 0 survey progress). Last log lines on 2026-11-01 are autofix `start_container_failed` (Docker down) and a `3014_login_required` marker.
- Every "2026-12-15/16" entry in logs/ and reports/ is TEST POLLUTION. `npm test` wrote into the real files: supervisor.log has 8 Dec rows with markers under `/var/folders/.../test_idle_timeout_*`; earnings_ledger.jsonl and daily_earnings.jsonl each have 8-14 Dec rows (fake `daily_sync`); agent_3013_driver.log and agent_3014_driver.log have Dec-16 lines. Tests are not isolated from logs/ and reports/ (see fleet_supervisor.mjs:20-22, hard-coded logs/ and reports/ paths). The supervisor is not running now.
- Ports 3015/3016/3017 (Eureka / PrimeOpinion / Survey Junkie / Swagbucks shared) ran heavily in Aug-Sep and are now "STRICTLY INACTIVE". They are most of the historical volume.
- The ledger for 3013/3014 is stale. Ledger Swagbucks (3014) stays at $40.04 from 09-14 on, but loop logs show the real balance reached 4,379 SB (~$43.79) on 10-01 and 2,522 SB on 10-30 ("Net today: -1708 SB"), so either a cashout or a misread. Spend ledger has 27 `withdraw` rows, all in Sept.

## 1. Timeline

Eras (evidence-based):
| Period | Driver | What ran | Outcome |
|---|---|---|---|
| 08-26 to 09-10 | DSH worker sessions + Codex, 5 ports | big earnings: ledger OpinionOutpost $143, Swagbucks ~$10 to $40, daily CSV 09-06 $22.73, 09-08 $160.12 (Opinion Outpost balance jump), 09-09 $169.88 | ledger jumps are mostly OpinionOutpost balance verification, not automated surveys |
| 09-11 to 09-17 | `codex exec` via survey_driver.mjs, 5 ports, supervisor churn | 171,251 events on 09-16 alone. 98k errors | ChatGPT/Codex usage limit + 403 websocket: ~93% of all fleet_events errors. Almost no surveys. 1,191 redeploys, 288 restart caps |
| 09-17 to 09-30 | `dsh` driver (spawn "dsh", survey_driver.mjs:1325), 3013/3014 only | BrowserSkill (bsk) extension driven | bsk "browser not connected" 3,508 tool errors in 114+92 sessions, 09-21 to 09-29. Nudge budget exhausted 3,503 times |
| 09-30 to 10-02 | autonomous_survey_loop.mjs on 3014 (no LLM, Laya fast path) | 14,449 log lines | 757 clicks on "get new captcha challenge" (MTCaptcha); +149 SB total then stalled |
| 10-05 to 10-09 | driver + supervisor | DOM stalls (521), `browser_not_connected` | last events in fleet_events.jsonl 10-09 |
| 10-23 to 10-31 | driver 3013/3014 + loop 3014 (vision grounder) | reports/loop_3014.log 40,676 lines (10-29, 10-30) | login OK, same prescreener page 2,700 times, balance fell 4,379 to 2,522 SB |
| 11-01 | autofix | 11 failed starts, Docker not running | end |

Weekly (Monday week start), from agent_*_status.jsonl and fleet_events.jsonl:
| Week | surveys done | screened/DQ | tech_issue events | notes |
|---|---|---|---|---|
| 08-31 | 62 (3017) | 82 | 381 | Swagbucks 3017 |
| 09-07 | 57 (3017) + 2 (3015) | 92 | 1,446 | restart caps 193; earned events $94.5 (3017 $84.1) |
| 09-14 | 13 | 300 | 576 | Codex 403/limit week; Eureka 3015 FinishedNoReward spam |
| 09-21 | 0 | 0 | 15 | bsk disconnects; 3013 idle terminate 37 |
| 09-28 | 0 | 0 | 21 | idle_timeout_terminate 90, nudge 88 on 3013 |
| 10-05 | 0 | 2 (3013 screened_out) | 52 | browser not connected |
| 10-19 / 10-26 | 0 | 0 | 4 | idle terminations only |

Totals: 138 `survey_earned` events (all 09-11 to 09-17 Codex era, $148 summed, ports 3017 $90, 3014 $48.7, 3013 $9.6, 3015 $0). status.jsonl `survey_done`: 132 (3017 123, 3015 9). Disqualified 63, screened_out 415, tech_issue_reported 2,497 (3017 1,978). Success rate (survey_done / (done + screened + DQ)) = 132 / 610 = ~22%. Since 09-17: 0 verified completions.
Earnings (reports/daily_earnings.jsonl, 2,368 rows): 09-05..09-25 CSV sum $225 (mostly balance jumps). Post-09-26 daily delta = 0. Real-money earned by automation is likely under $100.

## 2. Failure catalogue (ranked by frequency x impact)

1. **Codex ChatGPT quota/403 storm** (~96k events, 09-11 to 09-17, all 5 ports). "You've hit your usage limit ... try again at Sep 15th", `wss://chatgpt.com/backend-api/codex/responses 403 Forbidden`, "Reconnecting... N/5". Example: logs/fleet_events.jsonl `2026-09-11T12:37:21Z port 3017 ... 403 Forbidden`. Burned the whole fleet week. Code: scripts/survey_driver.mjs:1337 (`spawn("codex")`), breaker at scripts/fleet_supervisor.mjs:460, 717-725 (`fleet_usage_limit`). Breaker fired too late/not per-port.
2. **Nudge-budget loop -> tech_issue marker spam** (3,503 `nudge_budget_exhausted` markers in reports/inbox, 11,975 nudges, 09-05 to 09-30; 3017: 1,788, 3016: 1,649, 3015: 1,088). Agent ends turn without target, driver nudges 3/8 times then fails closed and writes a marker, supervisor redeploys, repeat. Example: logs/agent_3013_status.jsonl 09-27, "still no target_reached after 8 nudges". Code: scripts/survey_driver.mjs:1658-1720 (`writeTechIssue("nudge_budget_exhausted")`), restart cap scripts/fleet_supervisor.mjs:281-334. Related: REL-20260925-001 (reports/tickets), still Open.
3. **Supervisor/autofix thrash** (8,621 `autofix_repaired` from driver_dead, 3,271 failed, 7,502 `autofix_skipped_idle_today`, 6,533 `restarted`, 1,614 `cap_paused`, 09-07 to 09-21). 3,247 `start_container_failed` (autofix.log; supervisor.stderr "failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine" x2,740, "No such container: SurveyCompleter-gmail-03" x338: Docker Desktop on Windows dead). Code: scripts/auto_fixer.mjs:458 (`start_container_failed`), :517 (idle skip), scripts/fleet_supervisor.mjs:438 (`auth_timeout_terminate`, 679 + 449 `auth_kill_failed`).
4. **BrowserSkill (bsk) extension not connected** (3,508 tool errors in 150+ DSH worker sessions, 09-21 to 09-29; also 70 status tech_issues 10-05 to 10-23). "bsk session start failed: requested browser is not connected" x1,756, "no browser is currently connected" x1,752. Agents then spent turns retrying. Example: tech_issue 3014 `2026-10-23T20:27Z ... persistent across Oct 5, Oct 9`. Also "bsk click failed: element not visible" x374, "bsk screenshot ... RPC timed out" x239, "tab_close ... not in Agent Window" x97, stale ref errors x247. Code: outside repo (bsk plugin); relay scripts/bsk_relay.mjs, scripts/setup_bsk_bridge.sh.
5. **Vision/fast-path loops in autonomous_survey_loop** (09-30 to 10-02 and 10-29/30; failure_memory.json: 154 pages, 239 `vision_coordinate_failed`, 67 `alternative_strategy_failed`, 45 `perception_unhandled`, 22 `settlement_exhausted`, 8 `stall_timeout`). Examples: logs/autonomous_loop_3014.log "Handled question 979: 'get new captcha challenge.'" 757x (clicking the MTCaptcha refresh button, a bot-like pattern); reports/loop_3014.log: 2,682 identical `ensureLoggedIn meta ... prescreener-v2` + vision click (0.5, 0.203) 2,679x, never advanced. 817 "Question unhandled" in the 3014 loop. Code: scripts/autonomous_survey_loop.mjs:619 (repeat-page 40-attempt cap), :724 and :999 (`vision_coordinate_failed`), :1050 (modal dismissal), scripts/system1_runner.mjs, scripts/vision_grounder.mjs. The vision model returns the same fixed coordinate, so the per-signature budget (1 call) does not stop repetition.
6. **DOM stall -> SIGTERM of agent** (521 events 09-29 to 10-09; 3013: 183, 3014: 241). Code: scripts/survey_driver.mjs:1361-1374.
7. **Survey provider dead ends** (Eureka/Pollfish/PureSpectrum: 317 screened_out + 36 DQ on 3015; `FinishedNoReward` ~250; "Provider questionnaire did not render" 36 markers; "Next control does not advance" 13). Dates 09-11 to 09-16.
8. **Bootstrap failures** (small but fatal): `ctx.systemPrompt.getSectionOrder is not a function` and `prompt_file_unreadable` (4 markers, 3013, 09-24/25: survey_driver.mjs:1494); dsh plugin incompatibility `@wxg-prc-cpg/browser-skill-dsh-plugin@0.3.0 incompatible with dsh 0.2.0-rc.2` (41 lines 09-30); `fast_crash` 16 (survey_driver.mjs:1774); `consecutive_turn_failures` 114 (survey_driver.mjs:1836).
9. **Hermes noise**: `TERMINAL_CWD does not exist: /home/erich/workspace` x3,960 (errors.log 10-07), Discord websocket unhealthy/reconnects (~200, 10-11, 10-15, 10-18). No survey-specific cron results (executions.db empty).

## 3. Account-risk signals

| Signal | Count | Dates | Where |
|---|---|---|---|
| Survey Junkie "automated security check ended your session ... quality requirements" | 53 tool results in 18 sessions in DSH; 2 files in logs/reports | 09-20 to 09-28; 10-09 (3013 screened_out, agent_3013_status.jsonl) | e.g. reports/inbox/3016_tech_issue_20260916_180200.json |
| Agent text: "disqualified by the security check / flagged" (survey of 2 questions) | repeated, session bf1731a6 | 09-20 | DSH |
| CAPTCHA/reCAPTCHA/MTCaptcha encountered | status.jsonl 28 events (3015: 11, 3017: 17), DSH tool results 371 (79 sessions), autonomous_loop_3014.log 3,026 lines (755 refresh-clicks on MTCaptcha) | 08-27 to 10-02 | 3014 Swagbucks loop |
| Cloudflare/"checking browser"/human verification | 20 tool results, 5 sessions | 08-27 to 09-03 | DSH |
| Attention checks seen | status.jsonl "Upsiide attention-check survey" 09-05; "Quality check survey" 09-05 DQ; DSH ~195 agent mentions | 09-04 to 09-25 | |
| Logged-out/login required | `reports/inbox/3014_login_required.json` (2026-11-01, reason unknown_state); DSH ~71 login-page tool results, 14 sessions | 08-26 to 09-23, 11-01 | |
| Account bans/suspension | none found. One "Survey deactivated by owner" (not account) | | |
| Indirect: identical fixed-coordinate clicks, 757 captcha refresh clicks in 1 day, 2,700 identical page loads | pattern-level | 10-01/02, 10-29/30 | |
**Total explicit risk signals: ~600** (53 security-check + ~80 captcha status/DQ + 20 Cloudflare + ~450 flagged mentions), no ban evidence. Risk is highest on Swagbucks 3014 (captcha loop) and Survey Junkie 3013/3016 (security-check DQs). Anti-detection tools in repo (stealth_mouse, human_pacer) are bypassed by the vision loop's fixed clicks.

## 4. What the operators kept fixing

Operator (human-driven) DSH sessions are few: 28 of 1,095 (rest are automated worker sessions, 604 "browser worker" + 464 "survey completion agent"). Repeated themes:
1. Browser control for Codex agents (08-25 first and largest session, 89 MB, 2,126 tool calls); never fully resolved: replaced by bsk (09-20) then bidi/vision loop, each failing differently.
2. "Status of codebase / changes in last 3 days" (09-08, 09-09 x3) and `/survey schedule` (08-27, 09-03, 09-04 x2): manual fleet check.
3. Auto-fixer design (09-10 session d250b8fc): scripts/auto_fixer.mjs exists, but 8.6k "repairs" are mostly driver restarts, not fixes.
4. Idle/restart race (reports/tickets/REL-20260925-001, Open, severity High): idle_today marker written then driver restarts seconds later. Unresolved; tests exist (tests/test_autofix_respects_idle_today.mjs).
5. Vision-assisted forms (HANDOFF.md, branch feature/vision-assisted-forms, Oct 15): added vision fallback; produced the 10-29/30 loop of 2,700 identical clicks.
6. Model/endpoint pings (09-16, 09-23, 09-28: "ping/pong", "respond with OK") = endpoint health testing around Codex outage.
7. Hermes ran surveybot profile (Discord gateway, 16 cron-less agent runs of `skills/survey-fleet-agent/...`, 9 runs of autonomous_survey_loop.mjs, llama-server and vision server start). It was retired 2026-12-14. No survey-specific fixes recorded.
Never resolved: nudge-budget/idle loops, bsk disconnects, captcha handling, earnings sync (ledger stale), test pollution.

## 5. Data hygiene (apparent sizes; `du` counts 4 KB blocks)

logs/ 110 MB apparent (105 MB du):
- logs/fleet_events.jsonl 93.3 MB (84% of logs): 279k events, 171k on 09-16 alone; 95% is Codex error spam. JUNK, keep a 1 MB sample.
- supervisor.log 6.4 MB, autofix.log 3.2 MB, supervisor.stdout/.stderr 2.1 MB (docker errors): junk but small, 8 test-polluted rows in the first two.
- agent_3017_status.jsonl 1.9 MB, 3015 0.7 MB, 3014 0.2 MB, 3013 0.07 MB, 3016 0.015 MB: WORTH KEEPING (survey outcomes 08-31 to 10-23).
- autonomous_loop_3014.log 1.4 MB, monitor_3h.log 0.5 MB, presence_start.log, morning_trigger.log: transient, compress.
- .prompt_30*.txt (5 x 22 KB), bidi_session_3014.json (188 B, sessionId, stale): junk.

reports/ 8.7 MB apparent, 46 MB du (10,496 files, mostly 4 KB-block waste):
- reports/inbox/: 8,116 tiny JSON markers = 2.5 MB real, 32 MB du; 4,616 tech_issue markers (nudge_budget_exhausted dominant). JUNK except 3014_login_required.json and recent idle_today/restart_cap markers.
- reports/archive/: 2,364 JSON, 0.7 MB real, 9.5 MB du. JUNK (old markers 09-05, 09-08).
- reports/loop_3014.log 4.1 MB (10-29/30 loop): evidence of the vision loop bug; compress, then drop.
- KEEP: earnings_ledger.jsonl 250 KB (truncate the Dec test rows), daily_earnings.jsonl 467 KB, earnings_daily.csv, spend_ledger.jsonl 3.6 KB, failure_memory.json 78 KB, tickets/REL-20260925-001.md. earnings_graph.* 210 KB and live_3013/3014.png 285 KB are regenerable.
- Only 3 screenshots exist (reports/*.png); the "old screenshot" cleanup (scripts/cleanup_screenshots.mjs) already ran.

Rough junk total: ~100 MB of the 110 MB in logs/ plus ~40 MB (du) of reports/ = ~140 MB; the data worth keeping is under 4 MB.
surveybot-state: dsh/sessions 332 MB and dsh-recovery 112 MB of zstd transcripts; only ~28 are operator sessions, the rest are worker logs; keep one compressed copy.

## 6. Caveats
- Counts are by event-type aggregation; "success rate" uses status.jsonl terminal events (done vs screened/DQ), not platform payouts.
- Ledger earnings cannot be reconciled to survey_earned events (OpinionOutpost balance jumps were operator-verified).
- Hermes cron DB is empty; Hermes shows no evidence of survey monitoring output.
