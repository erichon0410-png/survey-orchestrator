# Agent Guidelines: Survey Orchestrator

## 1. Overview and scope
The default driver uses dsh. Native mode executes by default on existing local browsers. Use --read-only or --watch for inspection. Simulations require an explicit fixture. Confirm credential containment before any external run. Keep automatic startup disabled. See [the runbook](docs/RUNBOOK_DOCKER_FLEET.md).
The synthetic facts in `scripts/profile.mjs` are the only approved fixture source.

## 2. Active Fleet Policy (CRITICAL)
- **Active Ports**:
  - `3013`: Survey Junkie (`SurveyCompleter-gmail-03`)
  - `3014`: Swagbucks (`SurveyCompleter-gmail-04`)
- **Inactive / Reserved Ports**:
  - Ports `3015`, `3016`, and `3017` are **STRICTLY INACTIVE**.
  - **Rule**: Never deploy, monitor, or attempt to auto-repair ports 3015–3017.

---

## 3. Directory Layout
```
survey-orchestrator/
├── AGENTS.md                  # This file: Architecture, guidelines, and cheatsheet
├── README.md                  # Human-facing project overview
├── config/                    # Configuration (conversion rates, earnings targets)
│   └── earnings_rates.yaml    # Authoritative point-to-USD conversion rates
├── docker/                    # Dockerfile and container startup scripts
│   ├── Dockerfile.chromium    # Container image definition
│   └── entrypoint.sh          # Container entrypoint
├── docker-compose.yml         # Container definitions for ports 3013–3017
├── docs/                      # Architectural designs, specs, and implementation plans
│   └── superpowers/           # SDD design specs and implementation plans
├── personas/                  # Unreviewed historical profile data
│   └── mei_lin_chen.yaml      # Historical, excluded from fixtures
├── prompts/                   # Model system prompts and directives
│   └── survey_agent_prompt.txt# Core system prompt with anti-refusal and navigation rules
├── reports/                   # Earnings telemetry, reports, and target markers
│   ├── inbox/                 # Incoming status, tech_issue, and target_reached markers
│   └── processed/             # Archived reports
├── scripts/                   # Core operational scripts (see Section 4)
├── tests/                     # Automated unit and integration test suite
└── archive/                   # Preserved historical scratch files & exploratory probes
    ├── scratch/               # One-off test scripts and manual solvers (git-ignored)
    └── data/                  # Heavy binary artifacts (e.g. OCR model weights)
```

---

## 4. Entry points
- Run `node scripts/survey_driver.mjs --harness native --port 3014 --fixture success --max-surveys 1` for one local fixture.
- Run `npm run fleet:start -- --harness native --parallel --read-only` to inspect existing browsers on 3013 and 3014. Replace `--read-only` with `--fixture success` for a simulation.
- Manual and supervisor launchers use the selected harness. Presence targets 3014. The launchers share a per-port ownership check to prevent competing workers.

## 5. Operational Constraints & Autostart Rules
1. **No Automated Autostarts**:
   - `scripts/morning_trigger.sh` and `scripts/autostart_fleet.sh` are intentionally disabled with early `exit 0` guards. Do not remove these guards unless specifically instructed by the operator.
   - All Windows Task Scheduler tasks and WSL crontabs for morning startup have been deleted.
2. **Always Run Tests**:
   - Before finishing any task, run `npm test` to verify the active suites pass.
3. **Keep the Workspace Clean**:
   - Never create scratch scripts in the root directory or directly under `scripts/`. Place any temporary debugging experiments in `archive/scratch/`.

---

## 6. Turn contract and ownership
1. Every interaction emits `ACTION: <inspect|click|answer> | TARGET: <selector>` first. Check progress every 30 seconds, warn at 180 seconds without progress and cancel at 270 seconds. A separate 15-minute deadline bounds each turn.
2. Count each questionnaire attempt including screenouts. Authentication and challenges stop the run. Never automatically replace a single attempt.
3. A driver alone can act on its local fixture. Keep supervisor and auto-fixer ticks free of page actions. Standby lasts up to 15 minutes or the earliest cooldown. Restarts share a rolling four-per-hour limit per port.
4. Keep balance verification separate from completion and preserve both disabled startup guards.

## Agent skills

### Issue tracker

Issues live in GitHub Issues on `erichon0410-png/survey-orchestrator` (public repo), via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
