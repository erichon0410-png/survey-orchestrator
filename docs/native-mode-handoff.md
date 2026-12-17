# Native browser handoff

The native agent connects to existing browser sessions. Use the [fleet runbook](RUNBOOK_DOCKER_FLEET.md) for current commands. Native mode can act immediately. Use `--read-only` or `--watch` for inspection and an explicit `--fixture` for simulation.

## Where to investigate

| Symptom | First checks |
| --- | --- |
| A worker cannot start | Check the selected harness and port, then [controller ownership](../scripts/controller_owner.mjs). A competing driver must not take over an active session. |
| The agent picks the wrong tab | Check [site configuration](../scripts/sites.mjs) and [the native agent](../scripts/native_agent.mjs). Compare the dashboard, callback and active partner contexts. |
| The wrong field is selected | Trace the group and option from [harvesting](../scripts/harvest_controls.mjs) through [typed execution](../scripts/typed_control_runner.mjs). Verify the source frame and the fresh state after the action. |
| The same answer fails repeatedly | Check the field reference and constraints in the retry feedback. The agent allows two retries per signature for invalid typed answers. |
| A page appears stuck | Check [page classification](../scripts/page_state_classifier.mjs) before retrying. Authentication, challenges and provider failures stop the attempt. Screenouts count as attempts. |
| Submission succeeded but earnings did not change | Compare the submission receipt and the independent [balance observations](balance-accounting.md). A completion marker alone cannot prove credit. |

The turn watchdog checks progress every 30 seconds, warns after 180 seconds without progress and cancels after 270 seconds. A 15-minute deadline covers the entire turn. Keep page actions in the driver and both automatic startup scripts disabled.

## Evidence and follow-up

The [16 December fixture records](offline-verification.md) cover disposable Chromium and Camoufox studies. The [17 December navigation notes](handoff-adaptive-navigation-2026-12-17.md) describe separate partner observations and remaining uncertainty. Review [external configuration and permissions](native-external-wiring-handoff.md) before using an external account.
