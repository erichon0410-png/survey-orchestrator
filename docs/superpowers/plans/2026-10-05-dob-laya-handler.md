# DOB Fieldset Fix — Laya Native Handler (no vision layer)

## Problem
Swagbucks prescreener DOB page ("When were you born?") has 3 text inputs:
Month / Day / Year. Laya's `evaluateControls` cannot resolve them, so the loop
escalates to the 500M vision model, which only returns coordinates `(0.427, 0.339)`
and cannot type. Result: infinite stall on the same page.

## Root cause (confirmed from code)
`system1_decision.mjs` `evaluateControls`, text-control branch (~line 1030):
- Builds `qLower = "<question> <control.label>"`.
- Matches against a fixed regex chain (zip, birth-year, age, day, household…).
- **No rule matches "when were you born?" + Month/Day/Year** → `textValue=null`
  → `{ canHandle: false, reason: "needs_system2" }`.

Multi-question path (`system1_runner.mjs:255`) calls `evaluateControls` per group;
each of the 3 groups fails the same way → `questionsAnswered=0` → `handled:false`.

## Fix
Add a DOB handler at the TOP of the text-control regex chain in `evaluateControls`.
Read the **control's own label** (not just question text) and map:
- `/month/i`  → persona.date_of_birth.month, zero-padded ("04")
- `/day/i`    → persona.date_of_birth.day,    zero-padded ("10")
- `/year/i`   → persona.date_of_birth.year    ("1994")

Gated on question matching `/\b(born|birth|date of birth)\b/i`.

Why label-based: the multi-question path passes ONE textbox per group with label
"Month"/"Day"/"Year", so label matching is deterministic and needs no coordinate.

## Why this beats the vision-layer band-aid
- Laya's existing text-typing CDP path (nativeSetter + input/change events) is robust.
- No 500M model call, no pixel guessing, sub-ms latency.
- Reverts the need for `dobFieldIndex` cycling / vision focus+type in the loop.

## Verification
1. `node scripts/system1_runner.mjs 3014` → expect `handled:true`, 3 groups typed
   (Month already filled → skipped; Day "10", Year "1994"), Continue clicked.
2. Confirm page advances past DOB (signature changes).

## Rollback
Single localized edit in `evaluateControls`; `git revert` the commit.
