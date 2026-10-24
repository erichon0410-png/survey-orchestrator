# prdgforward empty harvest diagnosis

## Evidence and scope

Source: `logs/test_run_20261023_094616.log` (October 23, 2026).

- Lines 31–33 show the third answered prescreener step and `nextAdvanced: true`.
- Lines 34–36 show **three**, not five, empty harvests on `portal.prdgforward.com/r/...`: `readyState: complete`, zero candidates, zero native fields, zero iframes.
- Line 37 is attempt four in the **same browsing context**, now at `https://www.swagbucks.com/surveys`. It contains nine controls but zero question groups and was incorrectly logged as `recovered`.
- Lines 38–44 show unnecessary vision escalation, the unavailable model endpoint, modal recovery, and then normal dashboard discovery. No balance increase is recorded there.
- Lines 52–58 are a different host, `api.survata.net`, with an iframe and five-attempt exhaustion. Do not conflate that separate frame case with prdgforward.

The available evidence establishes a redirect back to the reward portal, not a questionnaire hidden in a prdgforward iframe. It does **not** establish why the provider returned the respondent (screenout, routing failure, network error, or another reason). A dashboard redirect alone does not prove paid completion.

## Investigation decisions

Memory retrieval returned no relevant domain context or learnings. The investigation and minimal repair were therefore anchored to the log above and these directly read sources:

1. `scripts/harvest_controls.mjs`: candidate selector includes anchors, buttons, native fields, and role-bearing elements; metadata grouping happens after visibility filtering. It evaluates only the selected document; it does not recurse through iframes or shadow roots.
2. `scripts/system1_runner.mjs`: `withBidiSession` already flattens the BiDi context tree, and target selection can prefer known survey iframe URLs. This is separate from per-document harvesting, not universal iframe traversal.
3. `scripts/autonomous_survey_loop.mjs`: prdgforward is accepted as an external HTTP(S) survey host and is absent from the non-survey domain list. The `No active survey` branch follows dashboard discovery; it is not evidence that this host was URL-blocked. The loop does have explicit dashboard navigation after prolonged stalls, but that is not what the cited prdgforward sequence shows.
4. Empty snapshots already retry on **all hosts** using 250, 500, 1000, and 2000 ms delays. Only prescreener *readiness* has a special question-group requirement. Increasing the wait cannot stop an already-observed provider redirect.
5. Reproduce the exact three-empty-snapshots/dashboard-on-fourth sequence in an offline browser fixture, then repair terminal dashboard classification rather than inventing controls or adding speculative iframe traversal.

## Repair

- Share a pure, hostname-boundary-aware `isDashboardPage` classifier in `scripts/survey_page_state.mjs`; keep the existing dashboard-launcher export compatible.
- Mark dashboard harvests `pageState: dashboard`, `harvestReady: false`, log `dashboard_return`, and stop retrying instead of reporting questionnaire recovery. Preserve harvested controls for diagnostic consumers.
- Return `survey_returned_dashboard` from fast-path initial harvest, post-answer refresh, and pre-submit refresh.
- Re-enter normal loop discovery without survey/interstitial clicks, vision calls, modal dismissal, or failure-memory recording for that outcome. Do not claim paid completion.

## Verification and limits

- Baseline focused suite actually contained 48 passing tests, not the 49 stated in the request.
- `node --test tests/test_typed_controls.mjs`: 53 passing after changes. New cases cover the recorded redirect sequence, redirects after an answer and during submit dwell, delayed third-party native controls with verified interaction, and bounded truly empty snapshots.
- `node --test tests/test_autonomous_loop_bidi.mjs tests/test_harvest_controls.mjs tests/test_dashboard_launcher.mjs tests/test_platform_lock.mjs tests/test_driver_bidi_transport.mjs`: 34 passing. Includes prdgforward target acceptance, native frame identity, and bypass of fallback on a dashboard return.
- Read-only live BiDi discovery on port 3014 found only `about:blank`. There was no retained prdgforward questionnaire to inspect. No survey was launched, no container/session restarted, and no `/wd/` proxy behavior changed.
- This repair fixes incorrect handling of the demonstrated redirect; it cannot claim discovery or completion of a live prdgforward questionnaire. If a future run remains on that host with zero controls, capture sanitized DOM structure, frame tree, screenshot, and network/console failures while it is present before choosing a renderer/iframe fix.
