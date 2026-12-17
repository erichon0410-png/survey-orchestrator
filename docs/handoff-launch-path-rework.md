# Handoff: Rework the survey LAUNCH path (kill the label-regex band-aids)

Repo: `/Users/erich/Projects/survey-orchestrator` (git, Node 26, npm test = 446 tests).
Owner of this task: a smarter agent. You are NOT constrained to "no code changes" — you may edit.

## 1. The problem in one paragraph

The survey pipeline has two halves. The **answering** half is LLM-driven (Qwen on Basalt reads the
page and decides clicks/answers). The **launch** half is deterministic pattern-matching:
`findDashboardAction()` in `scripts/dashboard_launcher.mjs` is a fixed list of label regexes
("Start survey", "Start", "Take survey", …). Every new launch screen — a modal, a different CTA
label, an interstitial — is a new regex somebody has to remember to add. That is an infinite-bugs
factory. A concrete instance: SurveyJunkie's "Start survey" opens a **"Before you begin…"** modal
whose only CTA is **"Ok, let's go"**; the matcher didn't know that label, so the launch never
fired, the agent harvested the bare dashboard, counted two controls as "unanswered questions", the
model said `advance`, and a guard crashed the run. A band-aid (`modalStartExtra`) was patched in
(§3) but it is still a label list. **Your job: make the launch path handle unknown screens without
new per-label regexes** — either by handing the modal/interstitial to the model, or by a generic
"confirm the prominent CTA in any dialog" rule.

## 2. Where the code lives (exact)

- `scripts/dashboard_launcher.mjs`
  - `findDashboardAction(controls, {refresh_cta, sort_tab, cardClassRegex, modalStartExtra}, now)`
    - lines ~12-27: **modal_start** matcher — `/^(start survey|take survey|try this survey|start|take this survey|start next survey)$/i` OR `/start-survey-cta/i`. ← the brittle part.
    - lines ~29-45: **dismiss_modal** matcher (Close buttons).
    - lines ~47+: **survey cards** matcher (`cardClassRegex` / `card_card|survey-card|…`).
  - line ~219: a second caller (`findDashboardAction(controls, throttles.get(port))`).
- `scripts/native_agent.mjs`
  - line ~48 `findLaunchControl(harvest, siteConfig)` → calls `findDashboardAction`.
  - lines ~388-432: the **launch loop**: `stealthClick` the launch target, then poll ≤15s
    (`paceActions`) / ≤3s for a new tab / URL change / `questionGroups`, and click **one** modal via
    `findDashboardAction(dashNow.controls, modalOpts)` guarded by `modalClicks < 1`.
  - lines ~419-424: the band-aid — builds `modalOpts` and passes
    `modalStartExtra: /^ok,?\s*let's\s*go$/i` only when `siteConfig.domain.includes("surveyjunkie")`.
- `scripts/native_ai_provider.mjs` line ~426: the guard that threw
  `AI attempted advance with unanswered visible questions` when the model said `advance` with
  incomplete visible groups. (Keep this guard; it's a good safety net.)
- `scripts/stealth_mouse.mjs` `stealthClick` — trusted-bezier click used by the launch loop.
- `scripts/platform_lock.mjs` `isWrongPortal`, `PORT_ALLOWED_HOST` — portal isolation used in the loop.

## 3. The band-aid to remove/generalize (do not just extend it)

Current patch (in `native_agent.mjs` launch loop):
```js
const modalOpts = {
  ...(siteConfig.cardClassRegex ? { cardClassRegex: siteConfig.cardClassRegex } : {}),
  ...(siteConfig?.domain?.includes("surveyjunkie") ? { modalStartExtra: /^ok,?\s*let's\s*go$/i } : {}),
};
const modal = dashNow ? findDashboardAction(dashNow.controls || [], modalOpts) : null;
```
and the matching `modalStartExtra` param in `dashboard_launcher.mjs`. Replace this mechanism with
either (a) model-driven modal handling, or (b) a generic dialog-CTA rule. Keep `cardClassRegex`
(per-site card selector) — that one is legitimately configurable.

## 4. Observed real screens (ground truth for testing)

- **SurveyJunkie launch modal** (port 3013, dashboard `https://app.surveyjunkie.com/`):
  button "Start survey" → dialog text:
  `"Before you begin... You'll be taken to a third-party site which will ask screening questions to
  determine your eligibility for their survey. Once your participation is complete, you'll be
  redirected back to us. Please remember to take your time and be honest."` with a single button
  **"Ok, let's go"**. Clicking it opens the partner survey in a **new tab**
  (`https://survey2.us.quantilope.com/...`).
- **Quantilope start gate**: after landing, clicking "Start" can end the session *before any answer*
  with "Either an automated security check ended your session before it began, or a response didn't
  meet the survey's quality requirements." This is a platform start-check (bot/session/timing), NOT
  a wrong answer — we had answered nothing. Do not chase it as a content bug.
- **Swagbucks prescreener stall** (port 3014, `https://www.swagbucks.com/surveys/prescreener-v2`):
  run sat 300s with 0 answers then quit on the stall timer. Separate open bug; you may fix it or
  leave it, but don't regress it further.

## 5. Constraints (from AGENTS.md / runbook — do not violate)

- Active ports **3013** (SurveyJunkie) and **3014** (Swagbucks) only. 3015-3017 STRICTLY inactive.
- No automated autostarts (`morning_trigger.sh`, `autostart_fleet.sh` keep their `exit 0` guards).
- Per-port controller ownership lock (`scripts/controller_owner.mjs`) — don't run two controllers on
  a port. Watchdog: 30s heartbeat, 180s stall warn, 270s stall cancel, 15m turn deadline.
- Scratch/debug scripts go in `archive/scratch/`, never repo root or `scripts/`.
- `npm test` must stay green (currently 446 pass). There is a `tests/test_dashboard_launcher.mjs`.
- Keep portal isolation (`isWrongPortal`) and the answered-questions guard.

## 6. Live-run env (for verification)

```sh
SURVEY_SKIP_ENV_FILES=1 SURVEY_CREDENTIALS_CONTAINED=1 \
SURVEY_AI_PROVIDER=openai-compatible \
SURVEY_AI_BASE_URL=http://tank.tail576f3e.ts.net:8091/v1 \
SURVEY_MODEL=qwen4-35b-a3b-uncensored-nvfp4 \
SURVEY_PROFILE_PATH=personas/mei_lin_chen.yaml \
node scripts/survey_driver.mjs --harness native --port 3013 --authorized --max-surveys 1
```
(Basalt is keyless; no OpenRouter. `personas/mei_lin_chen.reconciled.json` was DELETED — point
`SURVEY_PROFILE_PATH` at the yaml or a fresh profile. SurveyJunkie is logged into the CORRECT
account now; Swagbucks 3014 is logged in.)

## 7. Acceptance criteria

1. A launch screen the matcher has never seen (any dialog CTA label) is handled — by the model or a
   generic confirm rule — with **no new per-label regex** added.
2. The SurveyJunkie "Ok, let's go" modal still launches (regression).
3. Swagbucks launch path unchanged / not regressed.
4. `npm test` green (446+).
5. Live 3013 run launches through the modal to the partner tab (may still end on the Quantilope
   start-check; that's acceptable — the launch itself must succeed, not crash on "unanswered").

## 8. Suggested approach (not mandatory)

Give the launch loop the dialog's harvested controls + text and let the existing model decide the
confirm click (it already answers questionnaires), OR add a single generic rule: "if a dialog/overlay
is present and has exactly one prominent primary button, click it." Prefer reusing the model so you
add zero screen-specific knowledge.