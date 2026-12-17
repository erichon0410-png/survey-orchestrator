# Adaptive navigation handoff, 17 December 2026

## What the runs established

Two verification efforts used different survey inventories. Their results answer different questions.

| Evidence | Observation | Limit |
| --- | --- | --- |
| Survey Junkie, separate grid run | The agent resumed a nine-row agreement grid with three existing selections, completed the remaining rows and advanced. The partner returned a screenout. | The interaction succeeded. No credit was verified. |
| Swagbucks, separate launch runs | The agent followed prescreener redirects and selected a card from a dashboard with stretched links. Several attempts ended in screenouts. Another reached a provider timeout. | The original timeout was logged as a screenout. The corrected classifier reports a technical error. |
| [Roadmap session 6](handoff-adaptive-nav-s6-2026-12-17.md) | The original grid was unavailable. Moving-layout tests and a local two-layout exercise supplied regression evidence. | Session 6 did not independently repeat the live grid run. |

The separate grid and launch review recorded 467 passing tests at that time. Use `npm test` for the current revision. Earlier session instructions and test totals are historical. The [runbook](RUNBOOK_DOCKER_FLEET.md) governs current operations.

## Recovery behavior

- **Moving controls.** Re-read the page after an interaction. Match a choice to its source frame and current identity before clicking. For a label without a box, measure the rendered child or text and check the hit target. Verify selection again after the click.
- **Validation.** A failed Continue can leave the URL unchanged. Retain the failed action and validation feedback. If a field changes its bounds during input, use the refreshed constraints for the retry.
- **Slow redirects.** A control-less page can finish loading while it still says “Please wait” or “Redirecting”. After a successful advance, the agent allows up to twenty 1.5-second waits for an empty shell in the same tab. A usable page ends that grace period. A fresh dashboard launch gets five one-second waits to render its first controls. An already-open empty unknown page stops after the initial inspection. An explicit loading page still gets up to twelve waits. A provider timeout ends the attempt without clicking a return button.
- **Dashboard cards.** Keep the duration and reward in card metadata. A nearby “Continue reading” caption must not turn a separate information button into Next. A rejected profile card must stay excluded even when its accessible name says “Take survey”.

## Regression coverage from local fixtures

- **Hover after scrolling.** Scrolling a row under a stationary pointer can highlight a choice without selecting it. The agent ignores visual evidence while the pointer is over the choice or its CSS transition is running. Explicit selection state still counts. When a neutral point is available, the agent moves the pointer there without clicking and reads the page again to check for a persistent selection.
- **Conflicting completion messages.** A final Submit click can still lead to a screenout. A recognized screenout dialog takes precedence over promotional copy. Conflicting dashboard text or a receipt found only in a recognized promotion ends the attempt with `unconfirmed_submission`. The agent leaves the offer untouched. An independent receipt outside the promotion can confirm a submitted survey.
- **Initial dashboard loading.** Before launch, a dashboard with no available action and evidence of loading gets up to six half-second waits for cards. A usable card ends the wait. Settled empty inventory, authentication and challenges do not trigger retries. This budget is separate from the post-launch redirect checks.

The [native agent tests](../tests/test_native_agent.mjs), [typed controls](../tests/test_typed_controls.mjs) and [classifier tests](../tests/test_page_state_classifier.mjs) cover these navigation paths. See [daily balance accounting](balance-accounting.md) for separate credit verification.
