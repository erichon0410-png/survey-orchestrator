# Survey Run: Failure Classifications

This document defines each distinct failure mode. Each is separately actionable and requires a different fix strategy.

---

## F1 — CRASH (Hard Failure)

**Definition:** The process or container dies during the survey.

**Indicators (any one):**
- Container exits / OOM-killed during survey
- BiDi WebSocket disconnects mid-survey and does not reconnect within 30 seconds
- Node process throws unhandled exception / unhandledRejection that kills the loop
- Log signature: `uncaughtException`, `ECONNRESET`, `SIGKILL`, container status changes to "Exited"

**Action:**
- Check memory limits (container is capped at 2g)
- Verify BiDi keepalive mechanism
- Add error handling / retry in the loop
- Check if geckodriver crashed (inspect container logs)

---

## F2 — PREMATURE QUIT (Soft Failure)

**Definition:** Bot decides to abandon before reaching completion.

**Indicators (any one):**
- LLM outputs a "refusal" or "I cannot continue" response
- Bot navigates AWAY from the survey URL to a different page (dashboard, home) before completing
- Bot clicks a "Skip survey" / "Decline" / "Exit" button
- Log signature: `tech_issue` recorded, process exits with non-zero code, OR navigation to non-survey URL before completion signal

**Sub-types:**
- F2a: Model refusal (LLM says it won't answer — alignment/safety trigger)
- F2b: Navigation away (bot gets confused and goes to dashboard/home)
- F2c: Explicit decline (bot clicks a skip/decline button)

**Action:**
- Tighten abort conditions in the LLM prompt
- Require minimum 3 retries on hard questions before bailing
- Add "push through" instructions for difficult questions
- If F2a: model alignment issue — need different model or restructured prompt
- If F2b/F2c: add guardrails that prevent navigation away from survey URL

---

## F3 — STUCK LOOP (The "Continue" Trap)

**Definition:** Bot clicks "Continue" 3+ times on the SAME page with NO visible change.

**Indicators:**
- Same question text visible after 3 consecutive Continue clicks
- Page DOM hash (question text + input states) is identical across 3 actions
- Bot is cycling between the same two states (e.g., click Continue → validation error → click Continue → same error)
- Log signature: repeated `clicked_continue` with no `page_changed` event between them, 3+ in a row

**Sub-types:**
- **F3a — Validation error not addressed:** Bot clicks Continue without fixing the visible error message. The error stays, bot clicks again.
- **F3b — CAPTCHA/interstitial:** A CAPTCHA or interstitial page appears and bot can't solve it, just keeps clicking the same button.
- **F3c — Question reset loop:** Bot answers a question, clicks Continue, the field resets (validation fails silently), bot fills again, clicks Continue, repeats.

**Action:**
- Add no-progress detector: if page state unchanged after 3 actions, escalate
- Escalation ladder: try different selector → scroll → re-navigate to current URL → skip the question → mark as F3 and move on
- For F3b: detect CAPTCHA specifically, log it, mark run as failed (can't solve CAPTCHAs)
- For F3a: read the validation error text, attempt to fix the specific field mentioned

---

## F4 — ZOMBIE HANG (Silent Failure)

**Definition:** Process is alive but doing nothing.

**Indicators (any one):**
- No log output for 60+ seconds while process is running
- BiDi WebSocket is connected but no commands are being sent
- Bot is "waiting" for a page load that never completes
- Log signature: last log line is `navigating` or `waiting_for_page` with no follow-up for 60s+

**Action:**
- Add a global inactivity timeout: if no progress event in 90 seconds, force-kill and log `zombie_hang`
- Check if page load timeout is too long (network issue in container)
- Verify BiDi session is actually responsive (send a ping/evaluate)

---

## F5 — PARTIAL COMPLETION (Degraded Success)

**Definition:** Bot answers SOME questions but not all, then gets stuck or quits.

**Indicators:**
- 1+ questions answered (confirmed by DOM state changes)
- Completion signal never reached
- Ends in F2, F3, or F4
- Log signature: `questions_answered: N` where N < total, no `survey_complete` event

**Action:**
- This is the most common "real world" failure
- Track which question index it dies at — that's where to focus prompt/model improvements
- If consistent at the same index across multiple runs: that question TYPE needs a specific fix
- If random indices: general model quality issue, not a specific bug

---

## Classification Decision Tree

```
Run ends
├── Completion signal reached?
│   ├── YES → SUCCESS (verify all 7 criteria)
│   └── NO → Continue
├── Process died?
│   ├── YES → F1 (CRASH)
│   └── NO → Continue
├── 60s+ silence with no log output?
│   ├── YES → F4 (ZOMBIE HANG)
│   └── NO → Continue
├── 3+ identical page states in a row?
│   ├── YES → F3 (STUCK LOOP) — identify sub-type a/b/c
│   └── NO → Continue
├── Navigated away from survey / refused / declined?
│   ├── YES → F2 (PREMATURE QUIT) — identify sub-type a/b/c
│   └── NO → Continue
└── Some questions answered but no completion?
    └── F5 (PARTIAL COMPLETION)
```
