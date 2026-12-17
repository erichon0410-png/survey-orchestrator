# Offline verification

Run `npm test` from the repository root with the locked dependencies and Playwright Chromium installed. The [fleet runbook](RUNBOOK_DOCKER_FLEET.md) covers setup and optional integration checks. A native command without an inspection flag or explicit fixture can act on an existing session.

## Historical evidence from 16 December 2026

Both studies used the colour and shape in [the synthetic profile](../scripts/profile.mjs). All amounts below were simulated. The suite counts and source hashes belong to the recorded snapshots.

| Study | Browser and inference | Observed result | Tests at the time |
| --- | --- | --- | --- |
| [Native Basalt](audit/2026-12-16/native-basalt.json) | Chromium through the Playwright BiDi bridge with Basalt | Both attempts completed. The 3014 balance rose from 700 to 800 points. Both 3013 readings were 700, so the ledger retained one entry and credit remained unverified. | 436 passed |
| [Camoufox CLI](audit/2026-12-16/camoufox-cli.json) | Disposable containers with geckodriver and Basalt | One direct run per port and one parallel run across both ports yielded four completions. Each recorded a simulated $1 increase. | 439 passed |

Each record retains the two submitted form bodies, browser events, model response status, receipt presence and balance readings. The published copies omit machine paths, session and receipt identifiers, and raw model decisions. Compare the recorded hashes with the files under test before attributing a result to a revision.

## Reading a result

1. Check the attempt number, final state and quit reason. A screenout consumes an attempt. A provider timeout is a technical failure.
2. Check submission confirmation independently of the balance. A receipt from a previous attempt cannot confirm a new one.
3. Compare opening and closing observations with the ledger. An unchanged balance leaves credit unverified even after completion. See [daily balance accounting](balance-accounting.md).

These checks establish behavior on disposable studies. They do not establish permission to use an external account, the accuracy of a respondent profile or a real payout. See [profile review](profile-review.md).
