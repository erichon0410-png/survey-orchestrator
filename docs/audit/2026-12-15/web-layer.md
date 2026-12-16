# Web layer audit (browser / page / website code) — 2026-12-15

Scope: the "web stuff" listed in the brief. Read-only. Baseline: `DSH_ORCHESTRATOR=... npm test` exits 0 (23 pass, 0 fail in the last node:test batch; whole chain exit 0).
Evidence tags: **CONFIRMED** = I ran a local node snippet / the test suite and saw it. **READ** = code reading only.
Snippets used live in the session scratchpad (`c1.mjs`, `c2.mjs`); nothing in the repo was changed except this file.

## 0. The one-paragraph picture

The Camoufox + BiDi path is the live one: `docker/viewer_server.mjs` (port 3000 in container) fronts geckodriver (`/wd/`) and tunnels BiDi websockets (`/cdp/` upgrade -> Firefox remote agent on 9222). Node drivers connect through `cdp_readonly.mjs` (`connectBidi`) -> `bidi_control.mjs` (`BidiClient`). The harvest -> classify -> typed-answer -> stealth-click chain is all BiDi. What is left from the Chromium era is a ring of small CLI scripts, `fleet.sh`, `Dockerfile.chromium`, `svc-chromium` and `playwright_driver.mjs` that talk **CDP HTTP `/cdp/json`**, which the new viewer does **not serve** (CONFIRMED: `GET /cdp/json` and `/cdp/json/version` -> 404 from `createViewerServer`). Several of those are still wired into `fleet.sh` start/status, so they fail or take wrong "healing" actions today.

---

## 1. Inventory

Legend: transport = CDP / BiDi / PW (Playwright) / none. Era = C (Chromium) / F (Camoufox) / both. Verdicts: KEEP / MERGE-INTO x / DEAD.

### scripts/

| File | What it does | Transport | Era | Called by | Verdict |
|---|---|---|---|---|---|
| cdp_control.mjs | CLI: targets/eval/click/nav/screenshot via raw CDP websocket; fetches `/cdp/json` | CDP | C | agent_control.mjs, DSH survey-cdp skill, 2 tests (usage-only) | MERGE-INTO a single BiDi CLI (see snap.mjs). Broken today (404). |
| cdp_readonly.mjs | **Misnamed BiDi session layer**: geckodriver discovery/bootstrap, `connectBidi`, `withBidiClient`, `selectPageTarget`, `readContainer`, `createBidiSend` (CDP->BiDi shim) | BiDi (+HTTP WebDriver) | F | 12 files (driver, loop, fleet_status, supervisor, platform_lock, runner...) | KEEP (rename to `bidi_session.mjs`; drop the shim when callers are native) |
| bidi_control.mjs | `BidiClient` (ws + id/timeout), `decodeRemoteValue`, `browserActions` (native + legacy-CDP-function dual API) | BiDi | F (legacy branch = C) | everything | KEEP (survivor transport; remove `legacy` branch later) |
| playwright_driver.mjs | Connects Playwright to Chromium `localhost:9222`, navigates, then idles forever | PW/CDP | C | only a `pkill` string in dsh orchestrator.js | DEAD |
| stealth_mouse.mjs | Bezier mouse, `stealthClick`, virtual cursor overlay + navigator overrides, preload script | BiDi (+legacy CDP shape) | both | loop, dashboard_launcher, typed runner, cdp_control, runner | KEEP (needs stealth fixes, section 3) |
| human_pacer.mjs | Reading-time estimate (220 wpm), pacing schedule, `enforcePageDwell` | none | F | system1_runner | KEEP |
| mouse_helper.mjs | Second click implementation (`dispatchMouseClick`: 2 move steps, press/hold/release) | BiDi/legacy | F | tests only (+ utils test) | MERGE-INTO stealth_mouse (duplicate) |
| harvest_controls.mjs | In-page control harvest script, retry loop, multi-context merge, table formatter | BiDi | F | loop, runner, typed runner, vision_grounder | KEEP |
| adaptive_harvest.mjs | MutationObserver "page settled" waiter | BiDi | F | loop | KEEP (or fold into harvest_controls) |
| frame_traversal.mjs | Flatten getTree -> root + iframes | none (pure) | F | loop, runner | KEEP |
| control_metadata.mjs | In-page question-group builder (serialized by `.toString()` into the harvest script) | none (in-page) | F | harvest_controls | KEEP |
| control_answers.mjs | Typed-answer validation/verification, pure | none | F | system1_decision, runner, typed runner | KEEP |
| typed_control_runner.mjs | Apply typed answer (click options / set native value) then re-harvest and verify | BiDi | F | system1_runner | KEEP |
| page_state_classifier.mjs | Pure heuristic page-state classifier | none | F | loop, runner, survey_page_state | KEEP (survivor classifier) |
| survey_page_state.mjs | URL-only `isDashboardPage` (self-labelled DEPRECATED) | none | both | dashboard_launcher, harvest_controls | MERGE-INTO page_state_classifier |
| portal_manager.mjs | `PortalManager`: portal state + survey-card ranking by SB/min | none | F | loop, 4 tests | MERGE-INTO dashboard_launcher (duplicate card ranking) |
| dashboard_launcher.mjs | Finds/clicks dashboard action (modal start, close, survey card, refresh, sort tab), navigates blank pages | BiDi (via CDP shim) | F | loop, survey_driver, portal_manager | KEEP |
| ensure_fleet_navigation.mjs | Navigate each port to its platform dashboard; prune tabs | **CDP** (`/cdp/json` + `Page.navigate`) + BiDi prune | C (half-migrated) | fleet.sh start, autostart_fleet.sh | MERGE-INTO `platform_lock.enforcePlatformLock` (already BiDi, already navigates to dashboard) |
| read_balance.mjs | Swagbucks balance reader | BiDi | F | loop | KEEP |
| navigate_tab.mjs | Hard-coded ports 3013,3015: navigate to SJ | CDP | C | nobody | DEAD |
| check_tabs.mjs | Lists tabs on 3013-3017 | CDP | C | nobody | DEAD |
| close_targets.mjs | Closes non-page CDP targets (workers) | CDP | C | nobody | DEAD (Firefox has no such targets) |
| close_flash.mjs | Closes a `flashsurveys` tab on 3014 (one-off) | BiDi | F | nobody (untracked) | DEAD (generalise as `--match` option in the BiDi CLI) |
| snap.mjs | Screenshot of a port to a file | BiDi | F | `cli.py`, nobody else | MERGE-INTO the BiDi CLI (default path is a Windows path, see bugs) |
| probe_port.mjs | Eval title/url on a port | CDP | C | nobody | DEAD |
| probe_all.mjs | `/cdp/json/version` probe of 3013-3017 | CDP | C | fleet.sh start/probe | MERGE-INTO fleet_status.mjs (BiDi status already exists) |
| patch_container_stealth.mjs | Deprecated no-op stub + `registerVirtualCursorPreload` | BiDi | F | tests | DEAD (move `registerVirtualCursorPreload` into stealth_mouse if wanted) |
| profile_migrate.mjs | One-shot: decrypt old Chromium cookies (Linux v10) -> BiDi `storage.setCookie`; only 3013/3014 | BiDi | migration | tests only | KEEP until migration finished, then archive |

### docker/ and compose

| File | What | Era | Verdict |
|---|---|---|---|
| docker/Dockerfile.camoufox | Camoufox 0.5.8 binary + geckodriver 0.37.1 on top of linuxserver/chromium base; swaps nginx for Node viewer | F | KEEP |
| docker/viewer_server.mjs | Screenshot page, `/wd/` WebDriver proxy, `/wd/current-session`, ws tunnels `/cdp/` and `/wd/session/` | F | KEEP |
| docker/s6-rc.d/svc-camoufox | Xvfb :99 + x11vnc 5900 + geckodriver 4444 on camoufox-browser | F | KEEP |
| docker/s6-rc.d/svc-viewer | `node /docker/viewer_server.mjs` | F | KEEP |
| docker/s6-rc.d/svc-chromium | Waits for Wayland, launches wrapped-chromium on 9222 | C | DEAD (only `Dockerfile.chromium` copies it; camoufox image removes it from the bundle) |
| docker/Dockerfile.chromium | Chromium image with nginx `/cdp/` proxy + Playwright install | C | DEAD (AGENTS.md still documents it) |
| docker/auto_login.mjs | Playwright launches `/usr/bin/chromium`, goes to a URL, does nothing else; wrong port->platform map | C | DEAD (not COPY'd by any Dockerfile) |
| docker-compose.yml | 5 services; 03 default, 04 `parallel` profile, 05-07 `inactive` profile | F | KEEP (fix item in bugs) |
| compose.deployed.yaml (untracked) | Defines **browser-05/06/07 = ports 3015-3017** from a pinned image sha, external `...-v0` volumes | C/F? | DEAD (inactive fleet, Windows-era snapshot; reading `.envs/*.env` was skipped) |
| deployments/camoufox-switch/compose.yaml (untracked) | browser-04 (3014) from pinned image sha, `restart: 'no'` | F | MERGE-INTO docker-compose.yml (pin by tag, not sha) |

### Out-of-list web leftovers I found while tracing (not in scope but dead and web-related)
`scripts/sync_session.mjs` (hard-coded session id + `/home/erich/workspace/...` path; DEAD), `scripts/check_cookies.mjs` (CDP `/cdp/json`, loops 3013-3017; DEAD), `debug_nav.mjs` (one-off; DEAD), `scripts/test_focus_type.mjs` (CDP `/cdp/json`, ORPHAN; DEAD). Also `package.json` deps `playwright` and `@playwright/test` are used only by the two DEAD Chromium files.

**Counts (38 inventory rows):** KEEP 19 (14 scripts + 4 docker + 1 compose), MERGE 8, DEAD 11. Plus 4 extra DEAD out-of-list files. Files actually opened: 28 scripts + 7 docker files + 3 compose files + `fleet.sh`, `platform_lock.mjs`, `survey_driver.mjs` (relevant parts), `system1_runner.mjs` (session helpers), `autonomous_survey_loop.mjs` (perceive adapter) = about 46.

---

## 2. Duplication map

| Job | Implementations today | Survivor | Why |
|---|---|---|---|
| Talk to the browser | (a) `BidiClient` in bidi_control; (b) raw CDP websockets in cdp_control, close_targets, probe_port, ensure_fleet_navigation, check_cookies, test_focus_type; (c) Playwright over CDP in playwright_driver, auto_login; (d) the `createBidiSend` shim that fakes CDP calls over BiDi (cdp_readonly) | (a) | Only (a) works against Camoufox. (d) hides a real behaviour change (below). |
| List tabs / targets | `/cdp/json` in 7 scripts + `fleet.sh`; `bidi.targets()`; `bidiPageTargets`; `withBidiSession` flatten + `selectSurveyTarget`; `selectPageTarget` | `bidiPageTargets` + one selector | Two selectors with different preferences (`selectPageTarget` prefers balance/home page; `selectSurveyTarget` prefers survey frames) already coexist in system1_runner. |
| Click | `stealthClick` (stealth_mouse), `dispatchMouseClick` (mouse_helper), `BidiClient.click` (zero-hold click), `stealthBezierDispatchBidi`, legacy iframe `el.click()` branch in stealthClick, plus ~50 in-page `el.click()` calls in monitor_3h / auto_fixer / system1_runner / system2_reasoner / autonomous_survey_loop | `stealthClick` | Only one that does move -> dwell -> press -> hold -> release. `dispatchMouseClick` and `stealthBezierDispatchBidi` (unused outside tests) should go. |
| Type text | `BidiClient.type` (real key events), `setNativeValue` in typed runner (value setter + synthetic input/change), in-page value setting in system2 / loop | Real key events for text inputs; setter only for `<select>`/range | See stealth bug S4. |
| Page-state classification | `classifyPageState` (content-aware), `isDashboardPage` (URL), `PortalManager.classifyPortalState`, `harvestControls.pageState`, `isPortalDomain` (system1_runner), `isPortalHost` (inside classifier), `portalOf/isRewardPortalHost` (platform_lock), `isSurveyTarget` (runner) | `classifyPageState` + one `hostOf(url)->portal` table in platform_lock | Three copies of the "swagbucks.com / surveyjunkie.com" hostname test; four dashboard-path lists that already disagree (`/g/paid-surveys` appears only in survey_page_state). |
| Dashboard survey choice | `findDashboardAction` scoring (bonuses for 8-20 min, >=50 SB), `PortalManager.extractAvailableSurveys` (pure SB/min), harvest `isSubmitOrNext` | `findDashboardAction` | Used live; PortalManager ranking is never consulted by the launcher. |
| Navigate to dashboard | `ensure_fleet_navigation` (CDP), `navigate_tab`, `enforcePlatformLock` (BiDi), `autoLaunchDashboardSurvey` inline navigation (twice), `HOST_DASHBOARD_URL`, `PLATFORM_DASHBOARD_URLS`, `PORT_TO_URL` (survey_driver), `PLATFORM_URLS` (playwright_driver, auto_login) | `platform_lock` + `HOST_DASHBOARD_URL` | Four URL tables; the Playwright/auto_login table maps 3013 -> opinionoutpost, contradicting AGENTS.md. |
| Port -> platform map | `PORT_TO_PLATFORM` in survey_driver, playwright_driver, auto_login (the two Chromium copies disagree with the first), `PORT_ALLOWED_HOST` in platform_lock | one in platform_lock | 3015-3017 are still listed everywhere. |
| Screenshot | viewer `/screenshot` (classic WebDriver), `BidiClient.screenshot`, `snap.mjs`, `cdp_control screenshot`, `readContainer` | `BidiClient.screenshot` (+ viewer for humans) | |
| Session discovery | `discoverBidiSession` (status, /sessions, /current-session, record file) with a second implementation of "which session is live" inside viewer `capture()` | keep viewer `/wd/current-session` as the single source | |
| Stealth init | preload script in `stealth_mouse.getVirtualCursorScript`; `patch_container_stealth.registerVirtualCursorPreload`; `injectVirtualCursor`; re-evaluation at every `stealthMove` | one `installStealth(bidi, context)` | |
| Fleet health | `fleet.sh` curl `/cdp/json/version`, `probe_all`, `fleet_status.mjs` (BiDi) | `fleet_status.mjs` | |

---

## 3. Bugs

Format: ID, `file:line`, what goes wrong, severity, evidence.

### High

**H1. `fleet.sh:27,43,46,89` — every health check hits `/cdp/json/version`, which 404s; "healing" then launches Chromium inside the Camoufox containers.** (high, CONFIRMED the 404 via `createViewerServer`; the heal path is READ)
`./fleet.sh start`: waits for all 5 ports (`PORTS=(3013..3017)`, line 7) to answer `/cdp/json/version`, never gets 5, then for each of the 5 containers runs `docker exec ... wrapped-chromium --remote-debugging-port=9222`. Result: an unmanaged Chromium process started next to Camoufox in the active containers (3013/3014 if running), and attempts on 3015-3017 in violation of the "never deploy/repair 3015-3017" rule (those `docker exec`s fail harmlessly only if the containers do not exist). `fleet.sh status` always prints OFFLINE. `fleet.sh start` also runs `ensure_fleet_navigation.mjs` and `probe_all.mjs` (see H4). Fix: delete the CDP checks, use geckodriver `/wd/status` via `fleet_status.mjs`, restrict `PORTS` to 3013 3014.

**H2. `dashboard_launcher.mjs:243` (uncommitted diff) — added `el.click()` inside the "refresh coordinates" evaluate, then `stealthClick` clicks again at line 263.** (high; code is CONFIRMED present, runtime effect READ)
Every dashboard action (survey card, modal Start, refresh, sort tab, dismiss) now gets a programmatic click (`isTrusted: false`, no pointer events, no mouse path) first, then the humanised click lands on whatever is under the old coordinates. Effects: double launch / double toggle (a card opens its modal, the second click can hit "Start" or the backdrop), and a straight automation tell for any site that checks `event.isTrusted`. This undoes the whole stealth layer for the one step that touches the reward portal. Remove the line.

**H3. `stealth_mouse.mjs:117-118` — `Object.defineProperty(navigator, 'webdriver'/'languages', {get})` on the instance.** (high stealth, CONFIRMED)
Snippet: on a `Navigator` whose prototype has the getter, `Object.getOwnPropertyDescriptor(navigator,'webdriver')` is `undefined` before and an own accessor after (`hasOwn` true). Real browsers never have an own `webdriver` property, so `Object.hasOwn(navigator,'webdriver')` is a one-line detector; the override also does not touch `Navigator.prototype`, `navigator.__proto__` checks, or Worker/iframe realms. Same for `languages`. It runs in the page's main world on every document via preload. Camoufox already handles webdriver natively; remove these two lines (and do not layer JS patches on top of it).

**H4. `ensure_fleet_navigation.mjs:35-37`, `cdp_control.mjs:68`, `check_cookies/check_tabs/navigate_tab/close_targets/probe_port/probe_all` — all call `GET /cdp/json`.** (high for ensure_fleet_navigation, since `fleet.sh` and `autostart_fleet.sh` run it; CONFIRMED 404)
`ensure_fleet_navigation` returns `CDP HTTP 404` for every port, so the fleet is never navigated to its dashboard by this path, and the default `ports` (line 91) is `[3013..3017]`, so it also touches the inactive ports (against AGENTS.md section 2). It also imports the 1,900-line `survey_driver.mjs` just for a port map and `pruneExcessTabs`. `agent_control.mjs:74` (the Hermes/DSH skill bridge) has the same `/cdp/json` fetch, so its "is the port alive" probe fails too. `cdp_control.mjs` is the documented tool for non-Codex workers in `dsh/.agent-presets/survey-agent/skills/survey-cdp/SKILL.md`; it cannot work against the current viewer.

**H5. `page_state_classifier.mjs:12-13,59` (uncommitted) — `/unfortunately/` and `/we(?:'?re| are) sorry/` as screenout patterns over the whole body.** (high-medium, CONFIRMED)
Snippet A: Swagbucks `/surveys` page, links only, text "Unfortunately there are no surveys right now. Check back later" -> `screenout_disqualification` 0.9 (real state: empty dashboard). The loop treats that as a bounce (`isBounce: provider_screenout` in autonomous_survey_loop.mjs:225) and the dashboard-empty case becomes "survey failed". "Sorry/unfortunately" also appears in cookie banners, maintenance notices and error toasts. Conversely, snippet D: "Thank you for participating ... you have already completed this survey" now classifies as `unknown` because the old patterns `completed this survey`, `you have already`, `survey full`, `thank you for participating` were deleted. Snippet C: a real screenout ("We are sorry, you do not qualify") with a "Continue" button now returns `interstitial`, so the screenout signal is lost whenever the provider shows a return button (this one is intentional per the new test, but it means screenouts are only recognised on button-less pages). Suggest: restrict the broad patterns to non-portal hosts and require no portal dashboard URL, and restore the specific "already completed / survey full" patterns.

**H6. `svc-camoufox/run:~29` + `Dockerfile.camoufox:5-6` — Camoufox started as a bare `camoufox-browser` binary under geckodriver; none of Camoufox's fingerprint config is supplied.** (high stealth, READ; needs a live check)
The Dockerfile comment says "use the binary, not the Python launch wrapper", but the Python wrapper is what generates `CAMOU_CONFIG_*` (navigator, screen, WebGL, fonts, timezone/locale from `geoip`, humanize). Nothing in `docker/`, `docker-compose.yml` or `scripts/` sets `CAMOU_CONFIG*` (grep: only the pip extra `camoufox[geoip]` mentions it). So the container gets whatever the binary does with no config, with a fixed Xvfb 1920x1080, `TZ=America/New_York` from compose, no per-port fingerprint (both ports share the same OS/screen/GL stack, only the persistent profile differs). Check on a live container: `navigator.webdriver`, WebGL vendor/renderer, `screen`, font list, `Intl` timezone vs IP geo. The `geoip` extra is installed but unused.

**H7. `docker/viewer_server.mjs` (uncommitted diff) — screenshot error fallback removed.** (medium-high, READ)
The old code returned `lastGoodPng` when a capture failed; the new `path === '/screenshot'` branch just `await serialized(capture)` and falls to the 503 catch. `lastGoodPng` is still assigned (line 119/195) but never read (dead). The new HTML page keeps polling every 800 ms, so during any geckodriver hiccup (navigation, session adoption) the human view goes to "Syncing frame..." instead of a stale frame. Also `GET /screenshot` still **creates a browser session** (capture() -> POST /session) if none exists, so any stray request (health check, a second viewer tab, a scanner on localhost:3013) launches the browser and navigates it to the placeholder page.

### Medium

**M1. `dashboard_launcher.mjs:160-172` — "ensure Swagbucks /surveys" branch ignores the port.** (medium, READ)
In the `else` (page has content) branch it finds any tab on `swagbucks.com` and navigates it to `/surveys` if the path does not contain `/surveys`. On port 3013 (Survey Junkie) a Swagbucks tab should be closed by `enforcePlatformLock` first, but this code instead navigates it to Swagbucks. On 3014 it also navigates away from `isDashboardPage`-valid routes such as `/g/paid-surveys`, `/home`, and from non-survey pages like `/account` mid-flow (4 s sleep each). Gate on `PORT_ALLOWED_HOST[port] === 'swagbucks.com'`.

**M2. `dashboard_launcher.mjs:263` — dashboard clicks go through `createBidiSend` -> `legacy` path.** (medium stealth, CONFIRMED by snippet)
Because the client is a function, `browserActions().legacy === true`; `press` becomes a no-op (`mousePressed -> {}`) and `release` becomes `bidi.click()` = pointerMove + pointerDown + pointerUp in one actions batch with **zero hold**, after the human-looking dwell/hold sleeps (which now elapse with nothing pressed). Measured with a fake client: total 177 ms for a full click, one `click` call, no separate down/up. The real pointer-down/up gap is 0 ms. Pass the `BidiClient` directly (`stealthClick(bidi, target, {context})`), not the shim. Same shim is used by `cdp_readonly.createBidiSend` callers elsewhere (`withCDPSession`).

**M3. `dashboard_launcher.mjs:10-11,113,130` — module-level rate limiters mutated inside the pure `findDashboardAction`.** (medium, CONFIRMED)
Snippet: `findDashboardAction([refreshCta])` returns `refresh_cta` the first time and `undefined` the second (same input). The timestamp is set when the action is *chosen*, not when it is *executed*, so a failed click still burns the 30 s window, and tests / dry runs poison each other. It is also shared by every port handled in one process. Move the throttle to the caller (or key by port) and set it after a successful click.

**M4. `harvest_controls.mjs:130` — `isBack` includes `/back/i.test(el.id)`.** (medium, CONFIRMED regex)
Any id containing "back" (`feedbackSubmit`, `callbackBtn`, `backdropClose`, `fallbackNext`) is treated as Back, so a real Next/Submit button loses `isSubmitOrNext`. Use `\b(back|prev)\b` like the class test.

**M5. `harvest_controls.mjs:145` — `isAuthSocialLogin` marks any control under an ancestor whose id/class contains the word `account`/`auth`/`login`.** (medium, READ)
`\baccount\b` matches `account-page`, `my-account`, `account_wrapper`. If a portal wraps its survey list or the Swagbucks home (`<body class="account">`) in such a container, no button inside can ever be Next/Start. The test is also run on every control with a full ancestor walk (O(depth)), fine for speed but not for precision. Limit to forms/dialogs, not arbitrary ancestors.

**M6. `typed_control_runner.mjs:137-176` (uncommitted diff) — text, select and range values are written with the native setter plus synthetic `input`/`change` events.** (medium stealth, READ)
No keydown/keypress/keyup, no focus click, `isTrusted: false` events, instantaneous value. Open-ended answers appear in one frame. `BidiClient.type()` already produces real key events (but sends the entire string as one `performActions` with no inter-key delay, so speed is also inhuman: see M7). For `<select>` use a real click + keyboard selection where possible. The diff also relaxes the widget/element check (`!nativeSelect && !nativeInput`), so a `widget==='input'` group that resolves to a `<select>` now gets its value set instead of being rejected.

**M7. `bidi_control.mjs:type()` — whole string is one `performActions` key sequence with no delay.** (medium stealth, READ)
Even if callers use it, 0 ms between keys is not human. Add per-key `pause` actions with jittered 60-180 ms.

**M8. `stealth_mouse.mjs:89,102,415` — mouse timing is far too fast.** (medium stealth, CONFIRMED)
`generateBezierTrajectory` for a 900 px move gives 14 points and 106 ms in total (6-10 ms per step, ~1 event per 8 ms = 125 Hz uniform), hold 30-45 ms, dwell 35-65 ms, settle 25-40 ms. Real mouse movement over 900 px takes 400-900 ms with variable velocity, and click holds are 70-150 ms. Uniform delay noise, smoothstep only, no overshoot/correction, and `pointerMove` with no `duration`. AGENTS.md advertises these as "humanized"; they are not detectable by themselves but the combination with H2/H3 is.

**M9. `stealth_mouse.mjs:126-133,163-183` — visible overlay DOM + globals injected into the page.** (medium stealth, READ)
Adds `#codex-virtual-cursor-host`/`#codex-virtual-cursor`/`#codex-cursor-ripple` to `document.body` with `z-index: 2147483647`, window globals `__codex_cursor_installed` / `__codex_cursor_position`, and a capture-phase `mousemove`/`mousedown` listener on `window`. A site (or a screen recorder script in a survey iframe) can find the element by id, and `elementFromPoint` / honeypot scans see a max-z-index node. It exists only to make the viewer screenshots show a cursor; the screenshot proxy could draw the pointer itself (it already knows `currentCursorPos`). `adaptive_harvest` likewise leaves `window.__mutationObserver` / `__pageSettled` in the page.

**M10. `stealth_mouse.mjs:stealthClick` selector resolution with shared `name`/class selectors.** (medium, READ)
Harvest emits selectors like `input[name="q1"]` (radios of one question share a name) or `.answer`. `stealthClick` then picks the target among matches by (a) label equality on the *input's* own text (an input has no `innerText`, so this never matches radios) and (b) distance to the harvested `x,y`. After an earlier click's `scrollIntoView`, those harvested coordinates are stale, so the nearest-to-stale-point rule can pick the wrong radio. The typed runner avoids this by resolving by optionId first; legacy callers that pass `{selector,x,y}` do not.

**M11. `cdp_readonly.mjs:connectBidi` / `bidi_control.mjs:184` — `bidi()` throws synchronously (`Not connected`) instead of returning a rejected promise.** (low-medium, CONFIRMED)
Snippet: `new BidiClient({...}).bidi('x')` throws before returning. `bidi.evaluate(...).catch(...)` patterns (e.g. `dashboard_launcher.mjs:250 .catch(() => null)`) only catch it because `evaluate` is `async`; direct `bidi.bidi(...).catch()` callers (`closeBidiTab`, `close_flash`, `stealthBezierDispatchBidi`, `browserActions.activate`) get an uncaught sync throw when the socket was just dropped.

**M12. `bidi_control.mjs:192-198` (uncommitted) — a single command timeout now terminates the whole socket and rejects every in-flight command, default lowered 30 s -> 20 s.** (medium, READ)
Intended to stop reusing dead sockets, and `getPersistentBidi` does reconnect. But a legitimately slow `script.evaluate` with `awaitPromise` (survey page hydration, `captureScreenshot` on a heavy page) now kills the persistent connection used by the loop, the supervisor probes (3 s), and any concurrent action. There is no distinction between "socket dead" and "one slow command". Consider a ping (`session.status`) after a timeout and only disconnect if that also fails. Also `getPersistentBidi` reads `bidi._ws.readyState !== 1` which is now `null` after `_disconnect` (works only because `_connected === false` is checked first).

**M13. `read_balance.mjs:31-32` — fallback regex `^([0-9,]{3,7})\s*SB$`.** (medium, CONFIRMED)
`45 SB` -> no match (needs >= 3 chars before `SB`), so a balance under 100 SB (fresh or just-cashed-out account) returns `null`; `12,345,678` is also out. The primary selectors are CSS-module hashes (`toggler_balanceNumber__2bB8k`, `__Wb1N_`), which change on every Swagbucks deploy; only the `[class*=...]` and `#sbBalance` entries are stable. A `null` balance feeds the earnings target logic.

**M14. `profile_migrate.mjs` — all-or-nothing; one v11 cookie aborts the whole import; domain handling.** (medium, READ)
`decryptCookieValue` throws on any `v11` row, so the migration fails entirely instead of skipping that cookie. `domain: host_key.replace(/^\./,'')` drops the leading dot so BiDi may create host-only cookies for domain cookies (`.swagbucks.com`), which changes cookie scope; `sameSite` `-1` maps to `undefined`. Chromium's `Cookies` DB may be locked/WAL while the container runs (it opens read-only but on the live volume path). The script targets `docker volume inspect` mountpoints, which on Docker Desktop (macOS) is inside the VM and not readable from the host, so `--cookies-path` is effectively required.

**M15. `docker-compose.yml` — `browser-06` uses `INSTANCE_ID=a16b6f08`, the same as `browser-05`; Selkies/Wayland desktop from the base image still runs.** (medium-low, READ)
Duplicate instance id (test_compose_instance_ids passes only because 05/06 are inactive-profile; check what it asserts). The linuxserver base still starts Selkies + labwc + its own web server; Camoufox runs on a separate Xvfb :99, so Selkies shows an empty desktop and burns RAM inside the 2 GB `mem_limit`. The Dockerfile comment "retain LinuxServer/Selkies streaming" is stale: the real stream is the screenshot poller (viewer) and x11vnc on 5900 (mapped to 127.0.0.1:5903/5904).

**M16. `compose.deployed.yaml` (untracked) — defines browser-05/06/07 = ports 3015/3016/3017.** (medium policy, READ)
`docker compose -f compose.deployed.yaml up` would deploy exactly the ports AGENTS.md forbids. `restart: 'no'`, external `...-v0` volumes. It also references `.envs/browser-0{5,6,7}.env` (world-writable `-rw-rw-rw-`, contents not read). Archive or delete.

**M17. `ensure_fleet_navigation.mjs` -> `survey_driver.pruneExcessTabs` (cross-layer) — auto-closes every `about:blank` tab before checking the count.** (medium, READ)
survey_driver.mjs:563. A fresh geckodriver session that has only one `about:blank` window (new profile) gets its **last** window closed; Firefox then closes the session/browser. Check count first, or never close the last context.

### Low

- **L1** `snap.mjs:5` default output is a Windows path `C:/Users/erich/.gemini/...` (on Mac this becomes a relative `C:` directory, `writeFileSync` throws ENOENT), and `process.exit(0)` inside the `withBidiSession` callback skips cleanup. READ.
- **L2** `close_targets.mjs:48` `webSocketDebuggerUrl.replace("ws://","wss://").replace("wss://","ws://")` is a no-op pair; irrelevant on Firefox. DEAD anyway.
- **L3** `playwright_driver.mjs` maps 3013 -> opinionoutpost and 3016 -> surveyjunkie (contradicts AGENTS.md), calls `finishClean()` without awaiting, and loops forever after `goto`. DEAD.
- **L4** `dashboard_launcher.mjs:49-70` — cards whose label has neither "N min" nor SB/pts text (`Take survey`, or a dollar-only Survey Junkie label) hit `mins<=2 && sb<=10` and are dropped; a Survey Junkie card showing "$1.25 / 12 min" parses as 12 min, 0 SB and passes. The scoring is SB-only, so Survey Junkie (3013) never gets a payout-aware ranking. Also `"take survey"`/`"start"` labels are matched as `modal_start` anywhere on the page (first rule), even on a card. READ.
- **L5** `dashboard_launcher.mjs:219-226` logs card labels, control lists and class names to stdout each cycle (noise, and labels can contain account/payout details). Low.
- **L6** `viewer_server.mjs` — binds `0.0.0.0:3000` inside the container with no auth and proxies full WebDriver (`/wd/`), BiDi and screenshots; only protected by compose publishing to `127.0.0.1`. `svc-camoufox/run:11` runs `x11vnc -nopw -listen 0.0.0.0`. Fine while compose keeps `127.0.0.1:` bindings; any change to `0.0.0.0:` exposes cookies/sessions. READ.
- **L7** `human_pacer.mjs` — all dwell values are uniform on a fixed range and the reading time is clamped to 3.5-15 s regardless of question length; the 3.5 s floor applies even to a one-word screen. Page-dwell only enforced if the caller passes `pageStartTime`. READ.
- **L8** `adaptive_harvest.mjs:getSettledScript` observes `attributes: true` on the whole document; a page with a ticking countdown/animation never settles (waits the full `maxWaitMs` every page). READ.
- **L9** `isSurveyTarget` (system1_runner.mjs:171) excludes any URL containing "amazon", "target.com", "walmart.com", "netflix.com", "facebook.com"... anywhere in the URL, including query strings (a survey link with `?ref=amazon-panel` is skipped). READ.
- **L10** `sync_session.mjs`, `check_cookies.mjs` (untracked/orphan) contain a hard-coded session UUID and `/home/erich/workspace` path. DEAD.
- **L11** `cdp_readonly.mjs` default `BIDI_SESSION_CAPABILITIES.moz:firefoxOptions.args` reads `process.env.FIREFOX_PROFILE` of the *host* process, silently falling back to the in-container path. Works because both use the same default; breaks if the container env changes. READ.
- **L12** Docker build is not reproducible: base `lscr.io/linuxserver/chromium:latest`, `apt-get install` unpinned, geckodriver tarball fetched with no checksum, `curl | bash` NodeSource script. READ.

### What the uncommitted diffs change (summary, per request)

| File | Behavioural change |
|---|---|
| bidi_control.mjs | Command timeout now disconnects/terminates the socket (was: reject one command); default 30 s -> 20 s; adds `disconnect()`; `_disconnect` nulls and terminates `_ws`. New test `tests/test_bidi_timeout_recovery.mjs` covers it. |
| harvest_controls.mjs | Label/container fallback now tries 4 candidates incl. `td/th` (matrix cells); new `isNotice` lets a prescreener notice with a Next button count as "ready". |
| page_state_classifier.mjs | Pattern list widened (see H5); a visible forward button now suppresses screenout and routes portal pages with a prescreener notice to `interstitial`; `hasLaunchLinks` tightened to `Start/Take/Try (this) survey` or `N min ... N sb`. |
| typed_control_runner.mjs | `setNativeValue` descends into a wrapper to find `select/input/textarea`, matches select options by value or visible text, and no longer requires widgetType to match element type. |
| dashboard_launcher.mjs | Card filter (disabled, profile-update cards, micro-payout), scoring, refresh + sort-tab actions with module-level throttles, `/surveys` redirect, re-navigate if no dashboard tab, **`el.click()` (H2)**, verbose logging. |
| viewer_server.mjs | New HTML status bar, no-cache headers, **screenshot fallback removed (H7)**, `/wd/session/` websocket upgrade route added (so a BiDi URL returned by `/wd/current-session` can be used directly). |

---

## 4. Site-specific knowledge and where it lives

### Survey Junkie (port 3013, `app.surveyjunkie.com`)
- URLs: dashboard `https://app.surveyjunkie.com/` (platform_lock `HOST_DASHBOARD_URL`, dashboard_launcher, ensure_fleet_navigation `PLATFORM_DASHBOARD_URLS`, survey_driver `PORT_TO_URL`, docker-compose `DEFAULT_URL`, svc-camoufox default `TARGET_URL`); `survey_driver.mjs:695` also uses `/dashboard`; `isCorrectUrl` rejects `/404` and `/rewards`.
- Dashboard path rules: `isDashboardPage` treats `""`, `/surveys`, `/dashboard` as dashboard (survey_page_state.mjs); PortalManager duplicates this.
- Selectors / classes: control_metadata `.sg-question`, `.sg-question-title` (SurveyGizmo/Alchemer-style question markup), harvest `answerClick`/`answer--click` as "checked" classes. dashboard_launcher knows `card_card__*`, `survey-card`, `feedback-modal_cta`, `start-survey-cta`.
- Nothing models SJ payout (dollars/points) in the launcher; ranking is SB-only.

### Swagbucks (port 3014, `www.swagbucks.com`)
- URLs: `https://www.swagbucks.com/surveys`; dashboard paths `""`, `/home`, `/surveys`, `/dashboard`, `/g/paid-surveys` (the last only in survey_page_state); prescreener `/surveys/prescreener-v2` (harvest_controls:320, system1_runner `isSurveyTarget` allows portal-domain only if path contains `prescreener`); consent page `/consent/` (harvest `isConsentPage`).
- Selectors/classes: balance `.toggler_balanceNumber__<hash>`, `[class*='toggler_balanceNumber']`, `#sbBalance`, `.sbBalance`, `[data-testid='balance-amount']` (read_balance); header/nav exclusions `#sbHeader`, `.sb-header`, `.site-header`, `.main-nav`; social login `singleSignOnBox`, `appleid-signin`, "Join Swagbucks" (harvest); dashboard cards `card_card`, `sorting-bar_cta` / `sorting-bar_active` tabs "Most SB", "Max SB/Min", "Short Surveys"; `refresh-surveys-cta`, `refreshCallToAction`; label patterns `N min` + `N SB`; "Daily Goal", "Survey Bonus", "Complete your profile" cards (never click).
- Other: `flashsurveys` tab (close_flash), `researchsurv.com` / "does not include the proper information" dead tab (survey_driver prune), `survey_driver.mjs:689` fallback URL.

### Opinion Outpost / Prime Opinion / Eureka
- Only a URL table, copied in `playwright_driver.mjs`, `docker/auto_login.mjs`, and `survey_driver.mjs` (`opinionoutpost: https://www.opinionoutpost.com`, `primeopinion: https://app.primeopinion.com/app-login`, `eureka: https://eurekapoints.com/`) plus `REWARD_PORTAL_HOSTS` in platform_lock and `config/earnings_rates.yaml`. No selectors, no flows, no tests of behaviour; all inactive. `survey_driver.mjs:355` prompt text tells the agent never to leave its own portal.

### Survey routers / providers
- URL substrings hard-coded in `survey_driver.mjs:655-660` (samplicio, decipher, qualtrics, purespectrum, dynata, cint), `system1_runner.isSurveyTarget` (iframe preference regex `survey|screener|decipher|qualtrics|samplicio|compassrose`; ad/pixel denylist: recaptcha, doubleclick, googlesyndication, rokt, criteo, rubiconproject, impact.com, ...), `platform_lock` comment (prdgforward). Screenout URL words: `unqualified, disqualified, screenout, quotafull, quota_full, not-eligible` (isSurveyTarget). Provider markup: Decipher/FocusVision `.cf-question`, `.cf-question__text`, `.cf-grid__row`, `.cf-desktop-grid__answer`, `.cf-selected`; `.fir-choice`, `.clickableCell`, `.matrix__answer`, `[class*=card-outer]`, `QuestionOuter`; provider failure text "Fatal error when executing user-defined code", "There seems to be a problem".

### Where the knowledge is scattered (and a proposal)
Hostnames/dashboards/classes appear in about 12 files (platform_lock, survey_page_state, page_state_classifier `isPortalHost`, system1_runner `isPortalDomain`/`isSurveyTarget`, harvest_controls, control_metadata, dashboard_launcher, portal_manager, read_balance, ensure_fleet_navigation, survey_driver, playwright_driver/auto_login). A single `scripts/sites.mjs` (or `config/sites.yaml`) per platform with `{host, dashboardUrl, dashboardPaths, balanceSelectors, cardClasses, checkedClasses, screenoutUrlWords, providerHosts}` would remove the 4 URL tables, 3 host tests and make the SJ/SB differences explicit. Add recorded-HTML fixtures per site so selector drift (CSS-module hashes) is caught by tests instead of on the live account.

---

## 5. Recommended order of work

1. Fix fleet.sh health/heal (H1), drop 3015-3017 from every default list; delete `compose.deployed.yaml`.
2. Remove `el.click()` (H2), the `navigator` overrides (H3), the overlay (M9) or move it to the screenshot layer; pass the BidiClient to `stealthClick` (M2); slow mouse/click timing (M8); real key events for text (M6/M7).
3. Verify Camoufox fingerprint config in a live container (H6).
4. Classifier: restore specific patterns, scope the broad ones (H5).
5. Replace the CDP CLI ring with one BiDi CLI (`targets|eval|click|nav|shot|close --match`), delete the 11 DEAD files and the Chromium Docker path, drop the Playwright dependencies.
6. Consolidate site knowledge (section 4).
