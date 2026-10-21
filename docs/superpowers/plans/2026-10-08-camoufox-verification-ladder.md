# Camoufox Verification Ladder — what "working" means

> Companion to `2026-10-08-camoufox-switch.md`. This is the **acceptance contract**: a browser is not "done" until it passes every rung below, in order. A browser that only passes unit tests is NOT working. The whole point of this ladder is to *watch the agent actually connect, click, and type* against real survey pages.

**Principle:** each rung is a *watched, observable* behavior with a concrete pass signal (a screenshot, a DOM read-back, a state change). No rung may be skipped, and a lower rung failing means stop — do not proceed to higher rungs.

---

## Rung 0 — Connectivity (already proven by Task 0 spike)
- **Pass signal:** `SPIKE OK title= "Example Domain"` over BiDi.
- **Status: ✅ DONE** (commit `f63c456`).
- This proves the transport exists. It does NOT prove the fleet can drive a survey.

---

## Rung 1 — Connect to a REAL survey site, logged in
The agent must reach an actual survey portal and be recognized as logged in (no login wall).

- **Test A — navigate + auth check (SurveyJunkie, port 3013):**
  - Navigate to the SurveyJunkie dashboard.
  - Read back a logged-in-only DOM element (e.g., account name / "My Surveys" heading) via `script.evaluate`.
  - **Pass signal:** the logged-in element is present; no login form appears.
- **Test B — Swagbucks (port 3014):** same shape, Swagbucks-specific logged-in marker.
- **Why it matters:** this is where cookie migration (Task 6) gets its first real test. If the agent sees a login page, cookies did not migrate and we stop here.
- **Watch:** screenshot at each step; the human can see the dashboard, not a login form.

## Rung 2 — READ: evaluate DOM state reliably
The agent must read interactive elements the way the driver does today.

- **Test — enumerate + inspect:** on a live survey page, `evaluate` to list buttons/inputs/radio groups and read their `id`/`name`/`value`.
- **Pass signal:** the read-back matches what is visibly on screen (cross-check with a screenshot). Repeated calls are stable (no flapping / stale reads).
- **Why it matters:** every click/type in Rungs 3–4 targets come from these reads. If reads are wrong, everything downstream is wrong.

## Rung 3 — CLICK: real pointer input lands on the target
The agent must move the cursor and click an actual element, and the page must react.

- **Test A — radio select:** click a radio button; read back `checked === true`.
- **Test B — dropdown:** open a `<select>`, choose an option; read back the selected value.
- **Test C — next/continue button:** click it; assert the page advanced (URL change or new section visible).
- **Pass signal:** DOM state changed as a *result* of the click (not a forced set), confirmed by screenshot + read-back.
- **Stealth sub-check:** the cursor must arrive via the Bézier path (`stealthBezierDispatchBidi`), not an instant teleport — verify the dispatch produced multiple `pointerMove` steps, and that no bot-detection flag fired on the page.
- **Why it matters:** this is the "watch it actually click" rung. A click that doesn't change state = failure.

## Rung 4 — TYPE: real keyboard input lands in a field
The agent must type into an input, and the value must appear.

- **Test A — text field:** type a known string; read back `input.value === <string>`.
- **Test B — character-by-character fidelity:** type a multi-char string; assert every character is present (no dropped/duplicated keys from `keyPress` mapping).
- **Pass signal:** read-back equals the typed string, confirmed by screenshot.
- **Why it matters:** this is the "watch it actually type" rung. BiDi `input.performActions` key actions are the most likely to drop characters — this catches it.

## Rung 5 — SCROLL: reach below-the-fold elements
The agent must scroll a long survey into view and interact with elements that were initially off-screen.

- **Test — scroll + click:** scroll a long page, then click an element that was not in the initial viewport; assert it became clickable and the click landed.
- **Pass signal:** the previously-offscreen element is now in-view (getBoundingClientRect within viewport) AND the click registered.
- **Why it matters:** surveys are long; the driver's descendant scroll-into-view must work over BiDi.

## Rung 6 — FULL SURVEY, END TO END (tracked separately — NOT the browser gate)
The agent completes one real survey start-to-finish, unassisted.

- **Test:** run `deploy_fleet.mjs --single <port>` against a live survey; let it complete a full survey (all questions → submit).
- **Pass signal:** the survey reaches the completion/thank-you state; points/reward credited on the portal; no human intervention.
- **Watch:** Selkies stream shows the whole thing; a screenshot at start, mid, and end.

### Known issue (2026-10-21, Laya test run on port 3014)
First autonomous end-to-end attempt. Laya navigated into a survey, answered ~8 questions correctly via System1 fastpath with human pacing, then **stalled in a loop on a `/consent/` page**: the fastpath kept re-clicking the same "I want to continue…" radio and misread the consent Continue button's long label text as an answer option. Page never advanced (attempt 1/40 repeated). This is a **decision-engine / fastpath classification bug, not a browser defect** — consistent with Rung 6 being model-quality-gated. Open fix: consent pages need their own handling (detect consent layout, click the real Continue control, do not treat heading text as an option).

> **Why this is NOT the "browser works" gate:** full-survey completion is blocked by **model quality**, not by the browser. The original infrastructure never reliably finished a survey because the model cannot answer a few questions properly — that failure mode exists independent of Chromium vs Camoufox. Gating the browser switch on full-survey completion would mean we can never declare the transport "working" even when it is perfect. So Rung 6 is tracked as its own, separate goal (the *final* objective) and is **not** a precondition for merging the Camoufox switch. A browser that passes Rungs 1–5 + 7 is "working" for our purposes; Rung 6 progress is reported alongside it, honestly attributed to model quality when it stalls.

## Rung 7 — STABILITY + MEMORY (the user's original reason)
The switch must actually be *lighter* and *stable*, not just functional.

- **Test A — memory:** `docker stats` on the Camoufox container vs the old Chromium container. **Pass signal:** no redundant second browser; RSS at or below the Chromium baseline (target: measurably lower).
- **Test B — soak:** run the agent for a fixed window (e.g., 30 min / N surveys) with no crash, no OOM, no BiDi socket drop.
- **Test C — recreation survival:** recreate the container; the baked `BROWSER_INSTANCE_ID` is unchanged and the agent reconnects without re-login.
- **Why it matters:** this is why we're switching at all. If Camoufox is not lighter/stabler, the switch has no justification even if it "works."

---

## Execution notes
- **Ordering is mandatory.** Rungs run 0→7; a failure stops the ladder and is diagnosed before moving on.
- **Every interactive rung (3,4,5,6) requires a screenshot** so a human can *see* the click/type/scroll happen — this is the explicit "watch it work" requirement.
- **Login migration (Rung 1) is the highest-risk rung.** If it fails, the operator re-logs in manually on Camoufox as the fallback; nothing is lost (Chromium volume is never written).
- **Active-fleet policy:** only ports 3013/3014 are exercised. 3015–3017 stay strictly inactive.
- **A browser is "working" when Rungs 1–5 pass on BOTH active ports AND Rung 7 shows it is lighter/stabler.** That is the merge criterion for the Camoufox switch. Rung 6 (full-survey completion) is a separate, final goal tracked in parallel — its progress is reported honestly and attributed to model quality when it stalls, but it does not block the browser merge.
