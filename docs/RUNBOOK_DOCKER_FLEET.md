# Fleet runbook

Use Node 26, npm and a locally installed Playwright Chromium build. Install locked dependencies with `npm ci --ignore-scripts` and run `npm test`. Browser tests require Chromium in the Playwright cache or PLAYWRIGHT_BROWSERS_PATH. No Docker daemon, provider, account or profile is needed.

## Native browser connection

Selecting `--harness native` runs the agent by default. It can click and answer questions. Final submission requires `--authorized` or `SURVEY_AUTHORIZED_AUTOMATION=1`. Authentication and challenges end the attempt.

Before execution, confirm containment with `SURVEY_CREDENTIALS_CONTAINED=1`, specify an owner-approved file with `SURVEY_PROFILE_PATH_3013` and/or `SURVEY_PROFILE_PATH_3014` (shared fallback `SURVEY_PROFILE_PATH`), and explicitly select the provider. For Basalt use `SURVEY_AI_PROVIDER=openai-compatible`, `SURVEY_AI_BASE_URL` pointing at the existing tank v1 endpoint and `SURVEY_MODEL` set to the served model. Use `SURVEY_SKIP_ENV_FILES=1` in a clean environment to exclude unrelated credentials.

The configured portal provides the default dashboard and balance source. A worker can follow links to other portals in its own browser. The native driver honors model navigation decisions even when visible questions remain unanswered. The site can still disable Continue or display validation errors. Final submissions remain subject to the configured domain allowlist.

## Human input

Missing profile details trigger one immediate model retry without an operator request. If the retry also defers, the worker attempts normal advancement using the page’s enabled controls. Explicit consent requests retain the 30-second response window. Final submission still requires authorization.

## Inspection only

With `--read-only` or `--watch`, native mode reads the existing browser sessions through the local viewer on 3013 (Survey Junkie) and 3014 (Swagbucks). The default selection is 3013. Use parallel mode to inspect both. Sessions must already be running. The command does not launch containers, sign in, change tabs, answer questions or submit anything.

```sh
npm run fleet:start -- --harness native --parallel --read-only
node scripts/survey_driver.mjs --port 3014 --harness native --watch
```

The first command reports once. With `--watch`, the connection checks every 30 seconds for up to 15 minutes. Ctrl-C disconnects the observer. Authentication or a challenge stops inspection of that port. The per-port ownership safeguards apply throughout.

Each summary has `simulated: false` and `read_only: true`. A connected browser may have no tab for the expected site. `viewer_unavailable` means the local viewer could not be reached. `no_active_session` means the viewer has no discoverable browser session. An unavailable port exits with a failure status. No browser failure starts a simulation. This path sends no page data to a provider and records no earnings.

## Explicit offline fixtures

```sh
node scripts/survey_driver.mjs --port 3014 --harness native --fixture success --max-surveys 1
SURVEY_HARNESS=native node scripts/deploy_fleet.mjs --single 3013 --fixture currency
DAILY_TARGET_USD=1 npm run fleet:start -- --harness native --parallel --fixture success --max-surveys 1
```

The fixture wrapper defaults to 3013 and one attempt. The target defaults to $5 per account. Simulations intercept the fixture URL locally and write only in a fresh temporary directory shown in the JSON summary. Completion below target exits cleanly. Check final_state, quit_reason and credit_verified independently. Ctrl-C requests shutdown of owned workers. Ownership, supervisor startup and repair locks protect against duplicate workers.

## Camoufox integration with Basalt

The explicit `camoufox` fixture runs the native agent through the real viewer and geckodriver. It needs the local Docker CLI, the two prebuilt `survey-orchestrator-camoufox-<port>:latest` images, free loopback ports and the already running Basalt service on tank. Set `BASALT_TEST_URL` to the tank Tailscale HTTP base URL on port 8091 ending in `/v1`. On OrbStack set `DOCKER_HOST=unix://$HOME/.orbstack/run/docker.sock` if the default socket is absent. The test sends the local study and synthetic facts to Qwen. It never loads a model or changes Basalt settings.

```sh
node scripts/survey_driver.mjs --harness native --port 3013 --fixture camoufox --authorized --max-surveys 1
node scripts/survey_driver.mjs --harness native --port 3014 --fixture camoufox --authorized --max-surveys 1
npm run fleet:start -- --harness native --parallel --fixture camoufox --authorized --max-surveys 1
```

Each command starts fresh disposable containers, binds only the viewer on loopback, uses a memory-backed browser profile and removes its containers on exit. Leave existing fleet sessions alone if the ports are occupied. This route accepts one attempt per port. It requires `--authorized` and uses the fixed model with no fallback. The worker checks the unique local study URL before running and sends no account data. The study server checks both POST bodies and generates a new receipt. Each `proof` event contains model call IDs, trusted browser events, form submissions and independent balance and ledger readings. All test balances and markers are tagged simulated. See the [recorded CLI evidence](audit/2026-12-16/camoufox-cli.json).

## Controller inventory and migration

DSH is the default. The supervisor launcher starts the resident supervisor unless native mode is selected. It reuses a verified running supervisor. The presence entry point targets 3014. The standalone loop, Playwright driver and System 1 runner entry points are available again. Neither disabled autostart script was changed.

The supervisor serializes startup and repairs. The shared restart history limits attempts to four per hour per port. Confirm credential containment and profile review before external use.

The tracked entry-point search covered scripts, package scripts, tests, HANDOFF and historical design docs. No external scheduler migration or live parity is verified. Keep the untracked Camoufox compose deployment unchanged. Playwright remains required by the typed-control and multi-context tests and the standalone fixture itself. Never enable automatic starts. No release to real accounts is approved.
