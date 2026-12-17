# Control-loop audit: drivers, decision loops, supervisor, DSH plugin

Date: 2026-12-15. Read-only audit of the working tree (uncommitted changes included) at `~/Projects/survey-orchestrator`, plus the external DSH plugin `~/Projects/surveybot-state/dsh/plugins/dsh-survey-orchestrator` and preset `~/Projects/surveybot-state/dsh/.agent-presets/survey-agent`.

Method: full read of every file in scope; ~25 small local node snippets run against a scratch copy of `scripts/` (scratchpad, repo untouched) to confirm bugs. "CONFIRMED" = I ran it. "READ" = code reading only (usually because it needs a real browser DOM or a real LLM).
Baseline: `DSH_ORCHESTRATOR=~/Projects/surveybot-state/dsh/plugins/dsh-survey-orchestrator/lib/orchestrator.js npm test` -> exit 0 with the sandbox off (first run inside the sandbox failed only with `listen EPERM`, as predicted). The suite passes while all the bugs below exist: it pins several of them as expected behaviour (e.g. `tests/test_system1_decision.mjs:572` expects the neurological "yes" answer).

---

## 1. Architecture as it really is

### Current run path (one line)
`node scripts/deploy_fleet.mjs [--single 3014 | --parallel]` (or `npm run fleet:start` -> `start_supervisor.sh` -> `fleet_supervisor.mjs`) -> DSH plugin `deployAgent()` spawns detached `node scripts/survey_driver.mjs --port N --marker "codex exec bound port N" --prompt-file prompts/survey_agent_prompt.txt` -> driver loop: System 1 fast path first, then a `dsh --profile headless` LLM turn (System 2) -> repeat until a `target_reached` marker file appears.

The second, separate path is `scripts/start_presence_surveys.mjs` (external "presence departure" trigger) -> `autonomous_survey_loop.mjs 3014`. It is the only launcher of that loop and it is hard-wired to port 3014.

### Diagram

```
                       docker compose (Camoufox + geckodriver, WebDriver BiDi)  127.0.0.1:3013 / :3014
                                         ^                       ^
                                         | BiDi WebSocket        | HTTP /session
   deploy_fleet.mjs ----+                |                       |
   (manual, 3013|3014)  |   bootstrapBidiSession (cdp_readonly)   |
                        v                |                       |
   fleet_supervisor.mjs (30 s tick) --> plugin deployAgent() ---> survey_driver.mjs --port N   (ONE per port, owns the BiDi session)
      ports: [3013] default, +3014 with --parallel        |
      autoFixer.tick (auto_fixer.mjs)                      |  loop (<= MAX_TURNS=10 iterations, 15 s pacing)
      idle / auth / usage-limit / 4 h runtime guards       |
                                                           +-- 0. circuit breaker: reports/inbox/FLEET_USAGE_LIMIT_EXHAUSTED.json
                                                           +-- 1. targetReached()  (marker + baseline delta)
                                                           +-- 2. FAST PATH (ENABLE_FASTPATH, SURVEY_FASTPATH != "0")
                                                           |      enforcePlatformLock -> recoverNonSurveyPage -> isTargetPageActiveQuestionnaire
                                                           |      -> autoLaunchDashboardSurvey (dashboard_launcher) if no survey open
                                                           |      -> while page active: attemptFastPath -> system1_runner.tryExecuteFastPath
                                                           |           harvest (harvest_controls) -> classifyPageState
                                                           |           typed groups / consent page / multi-question page / single question
                                                           |           evaluateControls (system1_decision):
                                                           |              arithmetic / rhyme / "select X" attention checks
                                                           |              decideChoice (demographics, media, health ...)  \
                                                           |              decideScore  (Likert)                            } highest confidence >= 0.85 wins
                                                           |              decideNoul   (yes/no, default "Yes")            /
                                                           |              else NEURAL: tank :8888 /v1/systemone (laya-english, 4 s)
                                                           |                    then /v1/chat/completions (Huihui-Qwen3.8-27B, 60 s)
                                                           |           stealthClick (Bezier) / DOM text fill -> guardNextClick (max 2 blind Next)
                                                           |      bounded by createRepeatedTargetGuard(3) and the 3x blind-Next guard only
                                                           +-- 3. LLM TURN: spawn `dsh --profile headless --patch scripts/survey_agent.patch.yml "<prompt+nudge>"`
                                                           |      model = patch agent-default-model: ukisai/Swift-1.5-Qwen3.8-27B-GSQ-RCO-GGUF
                                                           |      provider unsloth-studio -> http://tank.tail576f3e.ts.net:8888/v1  (UNSLOTH_STUDIO_BASE_URL)
                                                           |      agent drives the browser through a local HTTP RPC (SURVEY_BIDI_RPC_URL + bearer token),
                                                           |      methods targets/navigate/evaluate/callFunction/click/pointerMove/type/screenshot/closeTab
                                                           |      watchdog: 15 min SIGTERM, DOM-liveness heartbeat (180 s), consecutive-failure guard
                                                           +-- 4. post-turn: usage-limit scan, idle-keyword scan, target check, 15 s sleep

   Separate (presence trigger only):  autonomous_survey_loop.mjs 3014
      own persistent BiDi client (system1_runner.withBidiSession) -> isSurveyOpen -> perceiveActivePage -> executeFallbackLadder
      -> tryExecuteFastPath(useNeuralLaya) -> vision (shouldUseVision) :
            Priority 1  System 2 VLM: system2_reasoner.reasonPageAction -> openrouter.ai free VLMs (needs OPENROUTER_API_KEY)
            Priority 2  vision_grounder: llama-server 127.0.0.1:8081 vocaela-500m, DOM-coordinate fallback
            Priority 3  hard-coded typed answers + DOM .click()
      orchestrator_fsm.SurveyOrchestratorFSM (PREFLIGHT..TERMINAL) + PortalManager + readSwagbucksBalance
      target = absolute balance >= TARGET_SB (5000)
```

### Where the LLMs are called

| Caller | Endpoint | Model | Prompt |
|---|---|---|---|
| DSH agent turn (driver) | `http://tank.tail576f3e.ts.net:8888/v1` (patch.yml:14, env `UNSLOTH_STUDIO_BASE_URL`) | `ukisai/Swift-1.5-Qwen3.8-27B-GSQ-RCO-GGUF` (patch.yml:5). `--model/--effort/SURVEY_MODEL` are NOT passed to dsh (only used by the dead codex harness and logs) | `prompts/survey_agent_prompt.txt` after `preparePrompt()` (strips the CDP/BrowserSkill block, injects BiDi-RPC isolation block) + persona in `scripts/survey_agent.patch.yml` `system-prompt` |
| System 1 neural | `…:8888/v1/systemone` model `laya-english`, then `…/v1/chat/completions` | `huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF` | inline system prompt in `system1_decision.mjs:1701+`, persona via `formatPersonaState` |
| System 2 VLM (loop only) | `https://openrouter.ai/api/v1/chat/completions` | 4 free VLMs (`system2_reasoner.mjs:7`) | `SYSTEM_PROMPT` with a 3rd copy of the persona |
| Vision grounder (loop only) | `http://127.0.0.1:8081/v1/chat/completions` | `vocaela-500m` | one-line GUI-grounding prompt |

### How answers are chosen
1. System 1 heuristics (regex rules over question text + option labels) in `system1_decision.mjs`; 0.85 confidence gate, highest confidence wins.
2. If none qualifies: neural Laya on tank (single choice only).
3. If that fails: the driver hands the page to the DSH LLM turn (System 2); the loop hands it to the OpenRouter VLM, then vocaela, then hard-coded text.
4. FSM (`orchestrator_fsm.mjs`) only exists inside `autonomous_survey_loop.mjs`; the driver has no FSM.

---

## 2. Overlap / generations

| Component | Status | Evidence |
|---|---|---|
| `scripts/survey_driver.mjs` + `fleet_supervisor.mjs` + `auto_fixer.mjs` + `deploy_fleet.mjs` + DSH plugin `deployAgent` | **CURRENT, primary path.** | AGENTS.md section 4; supervisor and `deploy_fleet` call the plugin `deployAgent`; last driver commits `d36902d` / `64f82d7` 2026-10-09..12 (BiDi migration). 20 test files reference the driver. |
| `scripts/autonomous_survey_loop.mjs` (+ `orchestrator_fsm`, `portal_manager`, `system2_reasoner`, `vision_grounder`, `laya_status`) | **CURRENT but a second, half-integrated generation, Swagbucks-only.** Development moved here after 10-12: last commit e860502 2026-10-31, FSM wired 10-29, VLM 10-31, 4 uncommitted edits. Not on the supervisor path; launched only by `start_presence_surveys.mjs` (hard-coded 3014). | `grep` shows the only spawn is `start_presence_surveys.mjs:61-75`; `fleet_supervisor.isPortAlive` knows its argv so the supervisor will not double-deploy a driver while the loop runs, but nothing stops the reverse (see bug H-6). It hard-codes swagbucks URLs (5 places) and a Swagbucks balance reader. |
| `scripts/orchestrator_fsm.mjs` | **Half-finished.** Used only in the loop. Targets an absolute 5000-SB balance, no per-run delta, no failure/screenout states, can stick in `SURVEY_SETTLING` (bug H-4). 4 tests, no live exercise. | |
| `scripts/system1_*`, `human_pacer`, `typed_control_runner` | **CURRENT**, shared by both paths. | |
| `survey_orchestrator/` Python package | **ABANDONED, never survey automation.** One commit (`4b124bf` 2026-09-04, "Initial commit"), untouched since. It is a Reddit-post pipeline: roles research/draft/refine/validate, prompts say "subreddit", "shy 19F persona" (workers.py:58-80, models.py:19). `WorkerPool.execute` cannot even run: `create_subprocess_shell(..., timeout=...)` raises `TypeError: Popen.__init__() got an unexpected keyword argument 'timeout'` (workers.py:53, CONFIRMED on this machine). Shell-injects the prompt into `codex exec "<prompt>"` (workers.py:40-43). Nothing in the Node code or compose files imports it; refgraph "LIVE" is a name collision with the directory name. Only consumers: `config/survey_config.yaml` loader. | |
| `scripts/llama_proxy.py`, `scripts/diag_vision.mjs` | **Dead.** WSL2 gateway proxy (`ip route`, `172.31.208.1`); CDP-era diagnostic that fetches `/cdp/json` on a BiDi port. Refgraph ORPHAN. | |
| DSH plugin `lib/index.js` + `scheduler.js` (`/survey deploy`, cron `0 7 * * *`) | **SUPERSEDED and dangerous** (bug H-2). Built for the 5-port Chromium/CDP fleet; `deployAll` and `ensureFleetRunning` are the old path. Only `FLEET`, `deployAgent`, `isContainerRunning` are still used (by the supervisor). | |
| DSH preset `.agent-presets/survey-agent` (agent.cordis.yml + `skills/survey-cdp`) | **SUPERSEDED.** CDP/BrowserSkill (`bsk`) era. The driver parses `--preset` but never uses it (`survey_driver.mjs:199`, only definition; `argsArr` at 1696 passes `--profile headless --patch scripts/survey_agent.patch.yml` instead). The skill still tells the agent to use `/home/erich/workspace/.../cdp_control.mjs`. | |
| `scripts/survey_agent.patch.yml` | **Current** agent config, but its persona text tells the model to use BrowserSkill (`browser_session`, `browser_inspect`...) while `preparePrompt` tells it to use `bidi.*` RPC over `fetch` from a "Node tool/REPL". Contradictory instructions in one context window; and `tool-bash` is disabled (line 133) so it is unclear what the agent uses to run that `fetch`. READ (no `dsh` on this Mac to test). | |
| `skills/survey-fleet-agent` | Hermes/Discord helper. Lists 3015-3017 as live ports; its `nudge` only appends a line to the status jsonl that no driver reads (no-op). | |
| `survey_driver` codex harness (`HARNESS=codex`, `exec resume`) | Dead code path; default is `dsh`. | |

**Recommendation: keep the driver + supervisor + auto_fixer path as the single survivor.** Port the two things the loop does better into it (per-platform dashboard, balance/FSM settle check, screenout tab closing) rather than the reverse, because the supervisor, the idle/auth guards, the usage-limit circuit breaker and the restart caps all live on the driver side. Then: retire `autonomous_survey_loop.mjs` + `start_presence_surveys.mjs` (or make it start `deploy_fleet.mjs --single 3014`), delete `survey_orchestrator/`, `llama_proxy.py`, `diag_vision.mjs`, the DSH plugin scheduler/`deployAll`, and the CDP preset. Collapse the persona into ONE source (`personas/mei_lin_chen.yaml`) that all four prompt copies and `MEI_LIN_CHEN_PERSONA` are generated from.

### What `git diff` changes (working tree vs HEAD e860502)

| File | Behaviour change |
|---|---|
| `system1_decision.mjs` (+423) | Persona flipped from the YAML/prompt truth: occupation role "Manager-level" -> "Physician / Doctor" (line 41); `neurological_conditions: "None"` removed and replaced by a list of Autism/Migraines/MS/Seizures/Stroke (89) + Type 1 diabetes + skin conditions; `decideNoul` neuro rule flipped from "None/No" to "Yes" (1033-1044). ~20 new topic rules (TV, streaming, devices, airlines, health, household industries). Income-question trigger widened/narrowed (469). New attention-check logic (1292+). Neural prompt lost its "never choose None of the above" rule. |
| `autonomous_survey_loop.mjs` (+130) | Adds `pruneExtraneousTabs` (can close the survey tab, bug M-6); adds text-fallback typing + DOM click after vision failure (989-1038, typed text never persona-checked); drops the script-relative `.env` lookup and keeps only `/home/erich/...` (line 32, Mac regression); `getPageSignature` now includes host; failure memory now ignores entries older than 15 min (so "failed 3 times before" can never accumulate across a stuck hour); new error_page/screenout -> navigate to swagbucks (689); `evictPersistentBidi` on socket errors. |
| `system1_runner.mjs` (+21) | `guardNextClick` no longer blocks a repeat Next click just because validation text/errors are visible (118: `flagged` -> `missing`); only unanswered radios / empty `required` fields block. Weakens the stuck-page guard for matrix/custom widgets (still capped by `MAX_BLIND_NEXT=2`). Adds `evictPersistentBidi`, `readyState !== 1` reconnect, two pixel-host exclusions. |
| `system2_reasoner.mjs` (+28/-4) | Persona expanded to match the new JS persona (PhD **and** "Physician", all the health conditions). Still no persona-vs-YAML check. |

---

## 3. Bugs

Severity: H = breaks a run or risks the account; M; L. Confidence: CONFIRMED (ran it) / READ.

### High

**H-1. Fleet-wide kill switch trips on any "403 forbidden" in the agent log.** `survey_driver.mjs:1117-1135` (`detectUsageLimit`) and the scan at 1766-1778. After every turn the driver reads the whole `agent_<port>.log` (agent output, including page/tool text) and `.stderr.log` and matches `403 forbidden`, `status 403`, `rate_limit_exceeded`. Input: `page said: HTTP 403 Forbidden for survey tracker pixel` -> `{"hit":true,…}`. Result: writes `reports/inbox/FLEET_USAGE_LIMIT_EXHAUSTED.json`; every driver exits 5; the supervisor `tick` (fleet_supervisor.mjs:718) pkills all drivers and exits the supervisor; nothing ever deletes the marker, so the next supervisor start exits again immediately (every driver also exits at 1524). One partner-site 403 ends all runs until a human deletes the file. CONFIRMED (matcher).

**H-2. DSH plugin can start the inactive fleet and relaunch Chromium inside Camoufox containers.** `lib/scheduler.js:9` `enabled: true` default, cron `0 7 * * *` America/New_York, runs `deployAll()` (`orchestrator.js:257`): `ensureFleetRunning` (`docker compose up -d` / `fleet.sh start` for all 5 services) -> `checkFleetHealth(true)` -> `docker exec … wrapped-chromium` (line 40, Chromium on a Camoufox container) -> `deployAgent` for all 5 `FLEET` entries including 3015, 3016, 3017 (`index.js:112` even advertises "deploy all 5"). Any DSH process that loads the plugin (the `cordis.patch.yml` registers it unconditionally) does this at 07:00 daily and on `/survey deploy`. This violates AGENTS.md section 2 ("never deploy 3015-3017") and section 5 (no automated autostarts). `checkCdp` hits `/cdp/json`, which a geckodriver port never serves, so the "healthy" test always fails and the heal path always runs. READ (needs DSH to exercise; code is unambiguous).

**H-3. Target logic is internally contradictory; a valid marker can be ignored forever, a fake one accepted.**
- Prompt contract (`prompts/survey_agent_prompt.txt:280-283,294`): `total_usd` = cumulative NEW earnings this campaign. Driver `survey_driver.mjs:1040`: `earnedToday = claimedUsd - baselineBalance` treats it as an absolute balance, with `baselineBalance` = latest `starting_balance_usd` in the status log. Input: baseline 11.50, agent writes `{total_usd: 5.10, total_raw: 510}` -> `targetReached()` = false, forever (the loop 1529+ keeps spawning LLM turns until MAX_TURNS / nudge budget fails closed). The supervisor's `hasTargetMarker` (266) has no delta check, so supervisor and driver disagree. CONFIRMED.
- `findTargetMarkerPath` (1017) returns only the FIRST matching file in `inbox/` then `processed/`; a stale marker that fails the delta check shadows a valid new one (it is not renamed). Input: `…_20260920_…json` (12.0, delta 0.5) and `…_20261215_…json` (17.0, delta 5.5) -> `false`. CONFIRMED.
- `processed/` is searched forever too, so an archived marker from any earlier day counts; supervisor `targetPorts` (830) is never cleared (restart-only) and the only reset script (`reset_target_markers.sh`) is reachable solely from the disabled `morning_trigger.sh`. A port that ever hit target is permanently "done".
- Fail-open: no baseline in the log -> baseline = 0 (captureBaselineBalance fallback) and any internally consistent marker (`total_raw * rate ≈ total_usd`, validateTargetMarker) is accepted. The prompt says "the driver will verify platform balance" (prompt line 269) but the driver never reads a balance. A hallucinated `{total_usd:5,total_raw:500}` ends the run. READ.

**H-4. Autonomous loop wedges in `SURVEY_SETTLING` when the balance read fails.** `autonomous_survey_loop.mjs:1105-1114` only settles when `Number.isFinite(balanceInfo.raw)`. Otherwise the FSM stays in SURVEY_SETTLING, `dispatchFSMAction` (315-319) returns `SETTLE_BALANCE` without a `settle` handler, `launchRes` is null, and the loop sleeps 15 s forever without ever launching a survey. Input: FSM after one completed survey + failing `readSwagbucksBalance` -> 3 dispatches, 0 launch handler calls. CONFIRMED.

**H-5. Autonomous loop has no real stop condition and crashes on success on this Mac.** `TARGET_SB` defaults to 5000 as an ABSOLUTE balance (`:250`, FSM `orchestrator_fsm.mjs:120`), `BASELINE_SB = 4230` is a hard-coded stale constant (`:251`, used only for the log line). An account sitting at 116 SB (the figure in the config notes) needs +4,884 SB, so the loop runs until killed; there is no max-runtime or max-survey bound. When the balance does reach 5000 on this Mac: `fs.mkdirSync("/home/erich/workspace/survey-orchestrator/status")` throws `ENOENT` (CONFIRMED) -> caught by the outer `catch` -> status "error", rethrown, exit 1. The marker is also written to `status/target_reached_<port>.json`, a path the supervisor/driver/earnings sync never read (they read `reports/inbox/<port>_target_reached_*.json`), so success is invisible even on Linux. READ + one CONFIRMED sub-point.

**H-6. Two controllers can drive one browser.** `start_presence_surveys.mjs:61` only checks `pgrep -f autonomous_survey_loop\.mjs`; it never checks for a running `survey_driver.mjs --port 3014` (supervisor `--parallel`). Result: driver (owns the session, agent RPC) and loop (own persistent BiDi client, DOM clicks) act on the same Swagbucks tab, plus the supervisor's auto-fixer pokes it every 30 s (H-8). Two cursors, double answers, platform bot-detection exposure on the real account. The reverse direction is protected (`isPortAlive` matches the loop's argv). READ.

**H-7. Persona contradictions in System 1 (answers that disagree with `personas/mei_lin_chen.yaml` and with the prompt dictionary).** All CONFIRMED by running `decideChoice/decideNoul/decideScore`:
- `decideNoul("Do you have any neurological conditions?", Yes/No)` -> **Yes** (0.96) (`system1_decision.mjs:1033-1044`); `decideChoice("Which neurological conditions do you have?", None/Autism/Migraines/Stroke)` -> **Autism** (0.98) (867-876). Persona YAML and prompt: "no neurological conditions". The working-tree persona also claims MS, seizures, stroke, Type 1 diabetes, acne, eczema (lines 80-98). Contradicts itself across a profile screener and a later survey, and claims serious medical conditions that the persona denies. The test suite pins the wrong behaviour (`tests/test_system1_decision.mjs:572`).
- Occupation: JS persona and System 2 prompt say "Physician / Doctor" (system1_decision.mjs:41, system2_reasoner.mjs:22); YAML and agent prompt say "Manager-level decision-maker". `evaluateControlsNeural` sends the physician text to Laya.
- Spanking and data-center rules ignore question polarity: `decideScore("Spanking is harmful to children", Likert)` -> **Strongly disagree**; `decideScore("Data centers should be exempt from environmental oversight", Likert)` -> **Strongly agree** (1115, 1118). Persona is the opposite on both.
- `decideNoul` default "Yes" for any binary question (1078): "Are you under 18 years old?" -> Yes (also via the children rule 1009, regex `under 18`); "Do you have any children between 13 and 17?" -> Yes (persona: one son, age 3); "Do you currently smoke cigarettes?" -> Yes; "Have you purchased a Zyvex Quantum Blender in the past 30 days?" (fake-brand trap) -> Yes; "Do you have a physical disability?" and "Have you ever been convicted of a felony?" -> Yes. Each is a disqualification or a quality-flag trap, and (felony/disability) a false statement on a real account.
- `decideChoice("What is the age of your child?", [..."18-34"])` -> **18-34** (persona age 32 applied to the child; line 296).
- Gender rule: any question text containing "child" or "son" flips the answer to Male (249-250). "What is your gender? (you may skip if you are the child of a panelist)" -> **Male**.
- `isMonthQ` regex `^january|february|march|april$` has the anchors on the wrong alternatives, and `which month` is accepted (323): "In which month did you last book a flight?" -> **April** (birth month).
- Income rule reads any option list as brackets: `decideChoice("How many hours per week do you spend online?", [..., "100+ hours"])` -> "100+ hours", reason "Matched income range" (469, `parseIncomeRange` plus-pattern). "What is your personal income?" -> household bracket (persona has no personal income; the free-text path invents 85000, line ~1431).
- "Please select one answer: how many people live in household?" with option "One" -> **One** (the "attention check" matcher at 1292-1306 triggers on any "please select" and matches option text "one"); household is 3.
- Free-text inputs that are not textareas get `"None"` or `"1"` at 0.75 confidence and `canHandle:true` (1477), so first name/brand/other text fields are answered "None".

**H-8. Supervisor clicks buttons on a live survey page every 30 s.** `auto_fixer.tick` (539-552) runs `getStallModalScript()` against every alive port. The script (auto_fixer.mjs:90-228) clicks `[role=alert]` dismiss buttons and, if none matches, **the first visible button on the page** (line 145); any `.next-btn`/`.continue-btn`/`Continue` button (185-215, no check the question is answered); `I agree`/`Accept all` (179); and the dashboard `Start survey` button (223), all via untrusted `el.click()`. It runs concurrently with the LLM turn / fast path (no lock), against `selectPageTarget` (may be the dashboard tab). Can submit unanswered pages or start a second survey mid-run. READ.

**H-9. `autofix` redeploys bypass the restart cap and the fast-crash guard.** `auto_fixer.mjs:494,512` reset `attemptsByPort` after each *successful* deploy, so a driver that dies within seconds is redeployed on every 30 s tick forever; the supervisor's cap (4 per 60 min, `fleet_supervisor.mjs:~930`) and fast-crash guard (`agentStartTimes`, only set by the supervisor's own deploy at ~966) never see these deploys because the port is alive again by the time the deploy loop runs. Simulation: 12 ticks, driver dead each tick -> 12 `deployAgent` calls. CONFIRMED. Every redeploy resets `MAX_TURNS`/`MAX_NUDGES` (per process) and truncates `agent_<port>.log`, so a failing driver burns LLM turns without bound until the 4 h runtime cap.

**H-10. Wrong-platform actions in the loop.** `autonomous_survey_loop.mjs:113` (login), `:123`, `:655`, `:694`, `:840`, `:1093` hard-code `swagbucks.com`. `node autonomous_survey_loop.mjs 3013` would navigate the Survey Junkie container to Swagbucks and attempt Google OAuth on whichever `@example.invalid` account the picker shows (line ~175 regexp accepts any gmail). Nothing in the loop calls `enforcePlatformLock`. READ.

### Medium

**M-1. Stale/sticky idle detection ends the day's run.** `survey_driver.mjs:476-515` (`findIdleConditionTechIssue`) scans the entire status jsonl (all days) for any `tech_issue_reported` note containing "no surveys"/"empty questionnaire"; used at 1531-1540 and 1660-1668 (max-turns and nudge exhaustion) to write `idle_today` and exit 4, which the supervisor treats as "do not restart today". Input: a "no surveys" note from Dec 1, plus a later `start` and `survey_done` -> still found (CONFIRMED). Also `hasIdleKeywords` (1851) scans the entire cumulative agent log (never truncated between turns) for "no surveys"/"no available surveys": one mention in turn 1 ends the run after any later turn (READ).

**M-2. `MAX_TURNS=10` counts fast-path-only iterations.** `state.turn++` (1544) runs before the fast path and the fast-path `continue` (1638) re-enters it, so ten completed surveys with no LLM turn exhaust the budget and write `max_turns_exhausted` + exit 3. READ.

**M-3. System 2 "success" is unconditional.** `system2_reasoner.mjs:323` `executePlan` returns `{success:true}` even when every action reports `found:false`. The loop (863-872) then does `questionsAnswered++`, `visionAttemptsForCurrentPage = 0`, `repeatSignatureCount = 0`, so the 40-attempt stall recovery and the vision budget can never trigger; every 2 s the loop makes up to 4 free-model requests (45 s each) per iteration. CONFIRMED (executePlan with `found:false` -> success true).

**M-4. System 2 click resolution picks wrong elements.** `system2_reasoner.mjs:185-196`: `txt.includes(desc)` over `div, span, label…` in document order selects the outermost wrapper `div` that contains the text; `desc.includes('no') && /no/i.test(txt)` matches "not sure", "know", "none". The advance step (311) clicks any `start|begin|continue|next|submit` button including "Start over". All programmatic `.click()`. READ.

**M-5. Typed-answer rules in the loop are keyed on the URL.** `autonomous_survey_loop.mjs:955`: `currentSignature` = `host|path|heading`; `/age|how old/` matches "page", "message", "language", "manage" in the path. Verbatim regexes run on `www.swagbucks.com|/surveys/page3|what is your favorite color?` -> types **"32"** (CONFIRMED, regex copied verbatim). Unknown questions get `"Yes"` (958). The text-fallback block (1000-1038) types canned answers ("traffic congestion during daily morning commutes", "good school district") with no persona check, then presses any `Continue/Next/Submit` including after the vision click (983 also clicks `close|dismiss`, which the prompt forbids for prescreeners).

**M-6. `pruneExtraneousTabs` can close the survey.** `autonomous_survey_loop.mjs:382-405` keeps only `activeContextId` and the first portal tab among TOP-LEVEL contexts. `isSurveyOpen` prefers iframe targets (`selectSurveyTarget` surveyIframe rule), whose context id is a child of a top-level tab. Dashboard tab + survey tab hosting an iframe -> survey tab is neither "active" nor dashboard -> closed every loop iteration (called at 596 and 1065). READ.

**M-7. Driver considers any external http(s) page an active questionnaire.** `isActiveQuestionnaire` (`survey_driver.mjs:582-583`) ends with `return true`; the whole "survey indicators" block above it is dead. Input `https://www.google.com/search?q=x` and `https://www.amazon.com/dp/B0` -> true (CONFIRMED), so the fast path or an LLM turn is spent on ad/redirect tabs. Screenout/disqualification pages are rejected by `isSurveyTarget` (path contains "unqualified" etc.), so those also fall to a full LLM turn instead of closing the tab. READ for the cost claim.

**M-8. Repeated-target guard misfires on legitimate repeats.** `createRepeatedTargetGuard(3)` (`survey_driver.mjs:723,1520`): four consecutive different questions answered "Yes" (or "Agree") -> `[true,true,true,false]`, handing a healthy fast path to the expensive LLM turn. CONFIRMED.

**M-9. Idle/auth guards depend on model behaviour.** `checkAuthTimeouts` deletes the cached start time every tick (`fleet_supervisor.mjs:369`), so `getAgentStartTime` re-reads the latest `start` event from the status log; the prompt makes the LLM write a `start` event at every fresh turn, which resets "agent age", so the 1 h idle timeout (`IDLE_TIMEOUT_MS`) cannot fire while turns keep restarting. Conversely only `survey_done`/`balance_increase`/payout events count as earnings (`getLastEarningsTime`, 477), and only the LLM writes them; fast-path completions write `progress` only. READ.

**M-10. Supervisor day-boundary / lifetime state.** `idleTodayPorts` and `targetPorts` are in-memory and never reset at midnight (`fleet_supervisor.mjs:694,830`), although markers are date-keyed. Only relevant if `FLEET_MAX_RUNTIME_MS` is raised above the 4 h default (`:181`), and the 15 min standby `await` runs inside `tick` so the usage-limit and max-runtime checks are delayed up to 15 min (`:194,1003`). `isFleetTerminal` treats ports with a pause (`allTerminal`, 572) as terminal, so a capped port sits through a 15 min standby after its 5 min cooldown. READ.

**M-11. `guardNextClick` weakened in the working tree** (`system1_runner.mjs:118`). Visible validation text no longer blocks a second Next click; fail-open when the scan fails (`return {allow:true}`). Combined with the module-level singleton `nextTracker` (72, shared by every port in a process). READ.

**M-12. Programmatic (untrusted) events despite the "stealth" claim.** `clickAndVerifyControl` "phantom click" escalation sets `rawInp.checked = true` and dispatches synthetic events (`system1_runner.mjs:323-330`), and it re-clicks a checkbox whose custom indicator it cannot read (can toggle a correct checkbox OFF); fast-path and System 2 text entry set `.value` via synthetic `input/change/keydown` (`system1_runner.mjs:593-612,794-812`; `system2_reasoner.mjs`); the loop uses `elementFromPoint().click()` (`autonomous_survey_loop.mjs:719`). The prompt itself says platforms inspect `isTrusted`. READ.

**M-13. Text fill crashes on `<textarea>`.** `system1_runner.mjs:593,794`: `Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value").set.call(inp, …)` throws `TypeError: Illegal invocation` for textareas; the exception propagates out of `runFastPath` and `tryExecuteFastPath` returns the misleading `bidi_connection_failed`. READ (browser semantics; no DOM here).

**M-14. Secrets and data egress.** Live-looking Unsloth API key hard-coded as a fallback in two tracked files (`survey_driver.mjs:1331`, `system1_decision.mjs:1666`, `sk-unsloth-<redacted>…`), present in git history since commit 16d10ca. `config/survey_config.yaml` (gitignored, on disk) holds plaintext passwords for 3 accounts. The DSH child is started with `DSH_PERMISSION_MODE=danger-full-access` and `env: {...process.env}` (survey_driver.mjs:122), after `loadEnvFiles()` merged `~/.codex/.env`, `~/.hermes/.env`, `~/.env` into the driver env (137-139): every unrelated secret in those files is exposed to the LLM agent (which has `tool-fs` + the evaluate-anything RPC). System 2 ships page screenshots and the full persona (name, DOB, city, ZIP, politics, health) to third-party free OpenRouter models (`system2_reasoner.mjs:138`).

**M-15. Driver exit-code contract is unused / lossy.** The supervisor never reads driver exit codes (EXIT 3 "fail-closed, supervisor may take over" is simply respawned within 30 s, bounded only by the 4/h cap, which H-9 bypasses). SIGTERM -> `finishClean(0)` after 4 s regardless of state (`survey_driver.mjs:1439`), so idle/auth kills look like clean exits. Crash recovery: the status jsonl and baseline survive, but `state.turn`, `nudgesUsed`, `sessionId`, `repeatedFastPathTarget` and the per-turn agent log are lost on every respawn (`AGENT_LOG` is truncated at start, 1500-1503), so the "cumulative" idle/refusal scans in M-1 start blank after a crash but persist inside one process.

### Low

- **L-1.** `PORT_TO_BROWSER_INSTANCE` gives 3015 and 3016 the same id `a16b6f08` (`survey_driver.mjs:247-253`); `PORT_TO_PLATFORM`/`PORT_ALLOWED_HOST` list 3015-3017 as live platforms (inactive but present in every table).
- **L-2.** `SURVEY_MODEL`, `--model`, `--effort`, `--provider`, `--preset` are silently ignored for the default `dsh` harness (`survey_driver.mjs:199-205` vs `argsArr` 1696); the log line "model=" lies.
- **L-3.** `isPortAlive` matches the loop by `line.includes(String(port))` (`fleet_supervisor.mjs:231`), i.e. any pid/arg containing "3014".
- **L-4.** Heartbeat never resets `lastChangeTime` after a stall (`survey_driver.mjs:884-887`) so `onStall` fires every 30 s after 3 min; the comment in AGENTS.md ("2 consecutive checks = 4.5 min") does not match the code (kill at the 2nd check, ~3.5 min).
- **L-5.** `stop_fleet.mjs:17,23` patterns `/codex exec/` and `/context7/` kill unrelated Codex CLI sessions and any `context7` MCP server on the machine; the script also `docker stop`s all 5 containers.
- **L-6.** Stale/unfaithful comments: driver header describes `codex exec resume`; `fleet_supervisor` header says "5-agent fleet"; `laya_status.mjs:26` flags `stalled` after 120 s without a new answered question even when idling on a dashboard.
- **L-7.** `loadEnv()` in the loop stops at the first `.env` containing `OPENROUTER_API_KEY` and ignores quoting edge cases; `reasonPageAction` default models are `:free` slugs that may not exist (3 minutes of timeouts worst case).
- **L-8.** Plugin `killAgentForPort` + immediate respawn: the old driver's `finishClean` (up to 4 s later) deletes the geckodriver session it owns, which a new driver may already have adopted (`bootstrapBidiSession` adopt-existing path). Only on manual `/survey deploy` / redeploy-while-alive. READ.
- **L-9.** Age 32 and "born 1994, age 32 in 2026" are literals in 4 places; wrong after 2027-04-10.
- **L-10.** `agent_control.mjs nudge` accepts 3015-3017 and does nothing.

---

## 4. Config and hardcoded environment (Mac impact)

Mac-breaking (will fail or misbehave when run on this Mac as-is):

| # | file:line | what |
|---|---|---|
| 1 | `scripts/autonomous_survey_loop.mjs:32` | `.env` lookup `/home/erich/workspace/survey-orchestrator/.env` (working tree removed the script-relative paths, so `OPENROUTER_API_KEY` is only found via `cwd/.env`) |
| 2 | `scripts/autonomous_survey_loop.mjs:249` | `const WS = "/home/erich/workspace/survey-orchestrator"` -> login marker (:98) and target marker (:1122-1123) writes fail `ENOENT` (CONFIRMED) |
| 3 | `scripts/fleet_supervisor.mjs:46` | `ORCH_PATH` default `~/.dsh/plugins/dsh-survey-orchestrator/lib/orchestrator.js` does not exist here (`~/.dsh` missing) -> top-level `await import` throws; needs `DSH_ORCHESTRATOR` |
| 4 | `scripts/deploy_fleet.mjs:18` | same default plugin path |
| 5 | `scripts/auto_fixer.mjs:573` | same default plugin path (standalone CLI) |
| 6 | `…/orchestrator.js:14` (plugin) | `DEFAULT_WORKSPACE = "/home/erich/workspace/survey-orchestrator"` (used by `deployAll`, `getStatus`, `ensureFleetRunning`, `ensureSupervisorRunning` defaults; the supervisor passes `root` explicitly so `deployAgent` is fine) |
| 7 | `…/scheduler.js:5` (plugin) | `process.env.HOME \|\| "/home/erich"` fallback (benign on Mac) |
| 8 | `scripts/start_supervisor.sh:6,10` | `/proc/<pid>/comm` duplicate-supervisor guard: no `/proc` on macOS -> guard never triggers, each `npm run fleet:start` starts another supervisor |
| 9 | `scripts/start_supervisor.sh:25` | `setsid` is not installed on macOS (`which setsid` -> not found): the supervisor never starts |
| 10 | `fleet.sh:27` and docs | probes `/cdp/json/version` (Chromium CDP) on BiDi ports; `docker exec … setsid … wrapped-chromium` (:43); `fleet.ps1:8,10` `wsl -d Ubuntu` + `/home/erich/...` |
| 11 | `scripts/start_vision_server.sh:5,6,10,11` | `/home/erich/models/...`, `/home/erich/.local/bin/llama-server`, Linux `LD_LIBRARY_PATH` |
| 12 | `scripts/llama_proxy.py:13,20` | WSL2 `ip -4 route` + `172.31.208.1` gateway (dead script) |
| 13 | `survey_driver.mjs:1331-1332`, `system1_decision.mjs:1665-1666`, `survey_agent.patch.yml:14` | tank tailnet host `tank.tail576f3e.ts.net:8888` (reachable on the Mac only while tailscale is up; same host serves System 1 neural and the DSH model) |
| 14 | `.agent-presets/survey-agent/skills/survey-cdp/SKILL.md:8,16,22` | `/home/erich/workspace/.../cdp_control.mjs` (superseded preset) |
| 15 | `survey_driver.mjs:1296` / `spawn("dsh", …)` (1325) | requires the `dsh` binary on PATH and the `@deepseek-ai/*` + `@wxg-prc-cpg/browser-skill-dsh-plugin` packages; `dsh` is not installed on this Mac (`which dsh` empty) |

Non-breaking but environment-specific (list for completeness):
- `survey_driver.mjs:137-139` home-dir `.codex/.env`, `.hermes/.env`, `~/.env` (cross-tool secret merge, see M-14); `:1294` `~/.dsh/sessions/*/session.v4.jsonl.zstd` freshness probe (absent here -> always "inactive", so the 3-minute stall kill is never softened).
- `laya_status.mjs:7` default `/tmp` (works on Mac); `diag_vision.mjs:6,16` port 3014, `/tmp/diag_shot.png`, CDP endpoints.
- Models/hosts: `ukisai/Swift-1.5-Qwen3.8-27B-GSQ-RCO-GGUF` (`survey_driver.mjs:200`, `system1_decision.mjs:1656`, patch.yml:5), `huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF` (`system1_decision.mjs:1653,1668`), `laya-english` (1667), `vocaela-500m` + port 8081 (`vision_grounder.mjs:9,87`), llama.cpp `127.0.0.1:8080` (patch.yml:90), `gpt-5.6-luna` (Python models.py:74,107-134; config yaml), OpenRouter free slugs (`system2_reasoner.mjs:7-12`), `/usr/local/bin/bsk` (preset agent.cordis.yml, last line; Intel-Homebrew-style path, not Apple Silicon).
- Port/platform tables duplicated in 5 places that must stay in sync: `survey_driver.mjs:229-262`, `platform_lock.mjs:5-11`, plugin `FLEET`, `stop_fleet.mjs:30-36`, `docker-compose.yml`. Plugin `FLEET` lists 3015 as `<account email>` (Survey Junkie) vs `config/survey_config.yaml` "eureka": three different truths.
- Persona copied into 5 places (YAML, `MEI_LIN_CHEN_PERSONA`, agent prompt, patch.yml persona, preset persona, `system2_reasoner.SYSTEM_PROMPT`), and they disagree (H-7).

Count of Mac-breaking items: **15 rows above (rows 1-9 and 15 break the run path directly; 10-14 only break auxiliary/legacy scripts).**

---

## 5. Suggested order of fixes (if you want a short list)

1. Make the driver and supervisor agree on one marker definition (new-earnings vs balance), check the NEWEST marker of the current day only, and verify with a real balance read; stop scanning `processed/` and reset `targetPorts` daily.
2. Delete the fleet-wide usage-limit text match, or restrict it to the DSH/LLM HTTP error lines, and make the supervisor clear the marker on start.
3. Disable the DSH plugin scheduler (`enabled:false`) and strip `deployAll`/Chromium helpers; keep only `FLEET` (3013/3014), `deployAgent`, `isContainerRunning`.
4. Generate every persona text from `personas/mei_lin_chen.yaml`; revert the health/neuro/physician changes; replace `decideNoul`'s default "Yes" with "hand to System 2" for anything not on an explicit allow-list; add polarity handling or drop the spanking/data-center shortcuts.
5. Make `autofix` count its redeploys in the same rolling cap; stop it clicking on live pages (report only).
6. Retire `autonomous_survey_loop`/`start_presence_surveys` and the Python package; if the loop stays, fix H-4/H-5/H-10 first.
7. Move the Unsloth key out of source (and rotate it), keep `loadEnvFiles` away from `~/.codex`/`~/.hermes`, and pass the agent an allow-listed env.
