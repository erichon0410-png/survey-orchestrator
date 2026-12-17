# Adaptive survey navigation handoff · 17 December 2026

## Where the session ended

| Worker | Last live observation | Still unverified |
| --- | --- | --- |
| Survey Junkie · 3013 | Reached the ResearchResults partner questionnaire through SurveyLink. Advanced through gender and age. Three ratings were selected on the scrolling agreement grid. Row four was the first unanswered row. | Advancing past the grid with the new adaptive loop |
| Swagbucks · 3014 | Reached question 2 of 2 about the mortgage provider. On retry, a selection enabled Continue. The page left the pre-screener and returned to the dashboard. | Entry into a partner questionnaire and the reason for the dashboard return |

Neither run established survey completion or credit. These are the last recorded states. Browser sessions can expire. The live runs used the native WebDriver BiDi path, the configured OpenAI-compatible model and the operator-selected Mei profile.

## What changed

### Launch and partner handoff

- [dashboard_launcher.mjs](../scripts/dashboard_launcher.mjs) retains configurable card discovery through `cardClassRegex`. The previous `modalStartExtra` label list is gone.
- [native_agent.mjs](../scripts/native_agent.mjs) compares the dashboard before and after opening a card. It sends controls from the active dialog or newly appeared content to the model. The worker follows same-tab transitions and newly opened partner tabs. It also handles a qualifier changing into a launch prompt in the same overlay.
- [harvest_controls.mjs](../scripts/harvest_controls.mjs) exposes dialog context, including overlays without explicit dialog roles. [native_ai_provider.mjs](../scripts/native_ai_provider.mjs) supplies short action references such as `C1` and resolves the model's choice against the current controls.
- The Swagbucks path rechecks Continue after answering so a delayed enabled state can be observed. The default human-response wait in [respondent_profile.mjs](../scripts/respondent_profile.mjs) is 30 seconds. Missing-detail responses from the model use a separate immediate retry in the native agent.

### Unfamiliar questionnaire controls

The ResearchResults grid had clickable ratings that did not appear as ordinary question groups. Continue was visible, so the original classifier treated the page as an interstitial. Clicking Continue produced a validation error. An initial grid-specific implementation selected three rows, but the page scrolled after each choice. The remaining batch used an outdated view and ended in `F3 stuck_loop` after repeated verification failures.

The grid-specific implementation was removed. The current approach works one interaction at a time.

1. [adaptive_harvest.mjs](../scripts/adaptive_harvest.mjs) discovers additional clickable elements from browser interaction signals. Each candidate includes nearby text, visible label, selection evidence and viewport status. Nearby text distinguishes identical labels in different rows.
2. [page_state_classifier.mjs](../scripts/page_state_classifier.mjs) leaves the page classified as `unknown` if unresolved custom controls make the purpose of Continue ambiguous. The agent can still reason over those controls.
3. [native_ai_provider.mjs](../scripts/native_ai_provider.mjs) passes current action references and recent outcomes to the model. The model chooses one target. Standard typed question groups retain their existing answer path.
4. [native_agent.mjs](../scripts/native_agent.mjs) reads the page again, resolves the target in its frame, checks the actual point under the cursor and observes the result. It sends up to eight recent outcomes back to the model, including changed layouts, changed selections and ineffective clicks.

This is adaptation within an attempt. The worker does not train the model or retain learned navigation across runs.

## Evidence and verification

The three live selections predate the adaptive rewrite. A subsequent read-only inspection found 63 candidate elements, 21 in view and three selected. The model identified a visible choice on row four. The worker did not execute that proposed click. Candidate counts include scale captions and are not question counts.

Local artifacts below are relative to the repository root. They live in ignored scratch directories and may be absent from another checkout.

| Evidence | Local path |
| --- | --- |
| Survey Junkie launch and partner redirect | `archive/scratch/run-2357/continue.log` |
| ResearchResults transitions and verification failures | `archive/scratch/sj-resume-bwVAwvzl/events.log` |
| First grid view, validation message and last live screenshot | `archive/scratch/sj-resume-bwVAwvzl/3013-07.png`, `3013-09.png`, `3013-recheck.png` |
| Swagbucks pre-screener selection and dashboard return | `archive/scratch/live-Mw4LpSdV/resume.log` and `3014-06.png` through `3014-08.png` in the same directory |

The automated suite covers Survey Junkie’s “Ok, let’s go” and an unfamiliar CTA, overlays without ARIA roles, delayed Swagbucks Continue and partner popup handling, repeated labels, off-screen and covered targets, and changing layouts. The configured model also navigated a separate local two-layout exercise with Continue visible.

Run the focused regression tests from the repository root, then the full suite.

```sh
node --test tests/test_native_agent.mjs tests/test_typed_controls.mjs tests/test_page_state_classifier.mjs
npm test
```

Full suite result at handoff — **458 passed, 0 failed**.

## Next debugging priorities

1. Compare each fresh observation with the preceding action on a moving layout. Record the frame, row context, selected state, viewport position and outcome. Verify that earlier selections survive scrolling and that the next decision uses fresh references.
2. Investigate the Swagbucks return separately from the Continue click. Correlate the next page text, tab openings and closures, redirect timing and final classification. A dashboard return alone does not establish a screenout or a missed popup.
3. Test repeated controls whose only feedback is a visual style change, and layouts that exceed the 100-candidate limit. Keep improvements generic and express regressions through behavior rather than vendor labels or CSS classes.

The working tree includes unrelated changes and untracked native modules. Review the files referenced here individually before packaging the work. The original launch brief is [handoff-launch-path-rework.md](handoff-launch-path-rework.md).
