# Unfinished work: inventory (2026-12-16)

A record of every piece of work that never landed on `main`, written down exactly as it stands today.
Nothing listed here was changed, finished or deleted to write this.

- Full file-level detail: [`docs/audit/2026-12-15/recovery.md`](../audit/2026-12-15/recovery.md).
- Each piece is saved under an `archive/*` git tag. The tags were created on 2026-12-16 by the
  "Save unfinished branches, stashes and worktree changes under archive tags" ticket (local only, not pushed).
  Uncommitted worktree changes and untracked files got a snapshot commit first, so the tag has something to point at.
- Every one of these refs still contains the old Unsloth key fallback. The history wipe rewrites the
  tags and branches as well as `main`, before anything is pushed.

| Tag | Short SHA | What it holds | Files |
|---|---|---|---|
| `archive/wt-control-specs` | `7c9af6f` | Snapshot of `wt-control-specs` uncommitted + untracked work (parent `00f2454`) | 10 (6 modified, 4 new) |
| `archive/stash-2026-10-29` | `7de532b` | `stash@{0}`: wip-main-before-camoufox-switch-merge | 11 |
| `archive/stash-2026-10-19` | `848e276` | `stash@{1}`: port 3020 mapping | 1 |
| `archive/fix-checkbox-validation-loop` | `28a580b` | Tip of `fix/checkbox-validation-loop` (6 commits) | 1 in tip commit |
| `archive/wip-2026-10-04-investigation` | `4ac2b67` | Tip of `wip/2026-10-04-investigation` (1 commit) | 69 |
| `archive/main-untracked-2026-12-16` | `7bdd28a` | Untracked scripts, `compose.deployed.yaml`, Windows workspace leftovers (parent `e860502`) | 30 |

State words used below:

| Word | Meaning |
|---|---|
| **Unfinished** | Real work that `main` does not have. |
| **Overtaken** | `main` later solved the same problem a different way. |
| **Dead end** | Abandoned, or no longer fits `main`. |

## At a glance

| # | Piece | Lives in | Date | State | Planned tag |
|---|---|---|---|---|---|
| 1 | Survey completion tracking | `.worktrees/wt-control-specs` (uncommitted); older copy in `stash@{0}` | 2026-10-22/23 | Unfinished | `archive/wt-control-specs` |
| 2 | Coarse quadrant scroll for vision | `.worktrees/wt-control-specs` (uncommitted) | 2026-10-22/23 | Unfinished | `archive/wt-control-specs` |
| 3 | Control cache | `.worktrees/wt-control-specs` (untracked) | 2026-10-22/23 | Unfinished, low value | `archive/wt-control-specs` |
| 4 | Vision server launcher, tools-mode line, "BiDi RPC" prompt lines | `.worktrees/wt-control-specs` | 2026-10-22/23 | Dead end | `archive/wt-control-specs` |
| 5 | Completions on the earnings graph | `stash@{0}` | 2026-10-29 | Unfinished | `archive/stash-2026-10-29` |
| 6 | Rest of `stash@{0}` | `stash@{0}` | 2026-10-29 | Overtaken / dead end | `archive/stash-2026-10-29` |
| 7 | Port 3020 mapping | `stash@{1}` | 2026-10-19 | Dead end | `archive/stash-2026-10-19` |
| 8 | Checkbox validation-loop fixes | branch `fix/checkbox-validation-loop` (6 commits) | 2026-10-05 | Overtaken | `archive/fix-checkbox-validation-loop` |
| 9 | Adversarial-page harvester test | commit `fec731b` on that branch | 2026-10-05 | Unfinished | `archive/fix-checkbox-validation-loop` |
| 10 | 2026-10-04 investigation dump | branch `wip/2026-10-04-investigation` (1 commit) | 2026-10-04 | Overtaken | `archive/wip-2026-10-04-investigation` |
| 11 | Learned question/answer list | `status/learned_patterns.json` on that branch | 2026-10-02 | Reference only | `archive/wip-2026-10-04-investigation` |
| 12 | Input-harness design doc | `archive/windows-workspace-leftovers/docs/` (untracked) | 2026-11-02 | Doc only | `archive/main-untracked-2026-12-16` |
| 13 | One-off scripts `close_flash`, `snap`, `sync_session` | `scripts/` on `main` (untracked) | 2026-10/11 | Dead end | `archive/main-untracked-2026-12-16` |
| 14 | Deploy file for ports 3015-3017 | `compose.deployed.yaml` on `main` (untracked) | 2026-10/11 | Dead end | `archive/main-untracked-2026-12-16` |

Not unfinished, listed so nothing looks missing:

- **Finished but uncommitted on `main`:** 12 modified code and test files, plus `tests/test_bidi_timeout_recovery.mjs`
  and `data/swagbucks_profile_answers.json`. Tests pass. The "Commit main's finished uncommitted changes as-is" ticket commits them.
- **Already in `main`:** branches `camoufox-driver-wire`, `feat/control-formats`, `feature/vision-assisted-forms`,
  `fix/balance-reader`, `fix/vision-grounder`, `stealth-browser` (0 commits ahead). Their worktrees hold nothing unique.
- **Kept on purpose:** `deployments/camoufox-switch/compose.yaml` (tank's 3014 container was created from it).

## Each piece

### 1. Survey completion tracking

- **What it is:** when a driver turn ends on a "thank you / completed" page with no screen-out text, the driver drops a
  `<port>_survey_completed_<timestamp>.json` marker. The daily earnings report counts those markers per port per day,
  filling the `surveys_completed` and `surveys_total_usd` fields that are always empty today.
- **Files:** `scripts/survey_driver.mjs`, `scripts/earnings_sync.mjs` (modified), `tests/test_completion_tracking.mjs` (new).
- **How far it got:** code and tests written. On a clean copy of `main` the tests pass (part of 23 pass / 0 fail across
  pieces 1-3). Never committed. The `package.json` and `autonomous_survey_loop.mjs` edits no longer apply, because `main` has moved on.
- **Note:** `stash@{0}` holds an earlier version of the same `earnings_sync` change that scans the markers once
  per record instead of twice.

### 2. Coarse quadrant scroll for vision

- **What it is:** before a full vision click, it asks the vision model which quarter of the page holds the target,
  scrolls there and re-reads the page's controls.
- **Files:** `scripts/vision_grounder.mjs`, `tests/test_vision_grounder.mjs` (modified), plus a 2-line hook in the loop.
- **How far it got:** code and tests written, passing on a clean copy of `main`. The loop hook no longer applies. Never committed.

### 3. Control cache

- **What it is:** a per-site cache of page controls, checked by selector before reuse.
- **Files:** `scripts/control_cache.mjs`, `tests/test_control_cache.mjs` (new).
- **How far it got:** written and tested, never wired into the loop. Its own comments say reading controls is already
  cheap, so it would only add hit/miss statistics.

### 4. Vision server launcher and two prompt/config lines

- **What it is:** `scripts/vision_server.mjs`, a `DSH_TOOLS_MODE` setting, and prompt lines about a "BiDi RPC endpoint".
- **Why dead end:** hard-coded Linux paths (`main` already has `scripts/start_vision_server.sh`). The prompt lines point
  at a prompt section that does not exist in `main`.

### 5. Completions on the earnings graph

- **What it is:** `scripts/build_earnings_graph.mjs` shows per-day survey-completion counts and bars on the graph,
  plus a `.gitignore` line for the control cache file.
- **How far it got:** applies cleanly to today's `main`. Never committed. Depends on piece 1 for its data.

### 6. Rest of `stash@{0}`

- Earlier, pre-BiDi versions of pieces 1-2 (overtaken by the worktree versions).
- A rewritten supervisor test (overtaken: `main` has its own equivalent).
- Vision-server start/stop hooks in the deploy and stop scripts. Dead end: they exit the whole script if one Linux path is missing.

### 7. Port 3020 mapping (`stash@{1}`)

One line in `docker-compose.yml` changing a 3020 port mapping. Dead end: `main`'s compose has no 3020 mapping at all,
and the branch it was made on is gone.

### 8. Checkbox validation-loop fixes

- **What it was for:** "select all that apply" questions counted every unticked box as unanswered, so Next stayed
  blocked forever; also a wall-clock tab close after 5 minutes.
- **Why overtaken:** `main` rewrote control grouping and the Next guard, and chose not to close tabs on stalls.
  Cherry-picking now conflicts in 5 files.

### 9. Adversarial-page harvester test

- **What it is:** `tests/test_harvest_adversarial.mjs` (75 lines) runs the real control harvester against odd page
  layouts in jsdom and checks that its output shape never breaks.
- **How far it got:** test only. It needs `jsdom`, which is not installed, so it has never run against `main`.

### 10. 2026-10-04 investigation dump

- **What it is:** one 4,213-line commit of a day's work: an answer-bank module (`adaptive_knowledge.mjs`), rewrites of the
  harvester, decision engine and runner, loop stall handling, `agent_control.mjs fastpath|loop` commands, and about
  55 one-off inspect/patch/test scripts.
- **Why overtaken:** `main` has later versions of every live piece. Cherry-picking conflicts in 6 files. The
  answer-bank module was never wired into `main`.

### 11. Learned question/answer list

37 question/answer pairs from 2026-10-02. They predate the current profile answers, so the list is a reference
file only and was never loaded at runtime.

### 12. Input-harness design doc

`harness-stealth-input-design.md`, design notes for the older CDP-based input harness, last checked 2026-11-02.
It came from tank's old workspace folder and was never in git.

### 13. One-off scripts

`scripts/close_flash.mjs`, `scripts/snap.mjs`, `scripts/sync_session.mjs`. Dead end: hard-coded machine paths and one fixed session id.

### 14. Deploy file for ports 3015-3017

`compose.deployed.yaml`, generated deploy output for browsers on ports 3015-3017, which `AGENTS.md` marks inactive.

## Loose ends in the finished work

Found in review, not fixed. They ride along when the finished changes are committed as-is.

- `docker/viewer_server.mjs`: the "serve the last good frame" fallback was removed, leaving `lastGoodPng` set but unused.
- `scripts/autonomous_survey_loop.mjs`: when vision fails, a new fallback types stock sentences into unknown text boxes and clicks Next.
- `scripts/autonomous_survey_loop.mjs`: the `.env` search list still hard-codes a Linux home path.
- `scripts/page_state_classifier.mjs`: the new version calls an empty dashboard a screen-out.
- `AGENTS.md` points at a profile file under `personas/` with a `.md` extension; the real file is `.yaml`.
- `tests/test_harvest_auth_buttons.mjs` fails on clean `main` (stale expectation) and is not in `npm test`.
  46 test files in `tests/` are not in `npm test` at all.

The wider bug list (about 85 items) is in `docs/audit/2026-12-15/`.
