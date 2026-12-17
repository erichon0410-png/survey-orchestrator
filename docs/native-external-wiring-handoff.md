# External site configuration for native mode

The external routing and submission checks described in the 16 December implementation notes are in the repository. Use the [runbook](RUNBOOK_DOCKER_FLEET.md) for launch instructions and [profile review](profile-review.md) for data handling.

## Boundaries to verify

| Setting or check | Effect |
| --- | --- |
| `SURVEY_SITE_URL_<port>` | Selects the site for the worker. A URL override alone grants no permission to submit. |
| `SURVEY_AUTHORIZED_PARTNER_HOSTS_<port>` | Identifies partner hosts that may appear during navigation, including in a newly opened tab. |
| `SURVEY_AUTHORIZED_DOMAINS_<port>` | Sets the final submission allowlist. When omitted, the configured site and partner hosts supply the defaults. Matching includes subdomains. |
| `--authorized` or `SURVEY_AUTHORIZED_AUTOMATION=1` | Enables final submission subject to the domain checks. The agent checks both the page host and the target frame host. |
| Provider and profile | Confirm credential containment, permission for the study and the approved data destination before any external run. Keep credentials and respondent data out of diagnostics. |

[Site routing](../scripts/sites.mjs) and [submission checks](../scripts/native_agent.mjs) are separate. When the agent reports `submission_authorization_required` or `submission_domain_not_authorized`, inspect the intended destination and the owner's authorization. A redirect alone is insufficient justification to expand the allowlist.

## What local tests establish

The [agent tests](../tests/test_native_agent.mjs) exercise dashboard launches, blocked submissions, partner popups, redirects, frame checks and independent credit verification. The [fixture evidence](offline-verification.md) covers disposable studies with synthetic answers. The studies do not establish how an external provider will handle a specific session or whether a real reward will post.

For a failure report, record the page category, action, observed outcome and quit reason. Remove account details, query strings, respondent answers and local paths before sharing. Preserve the distinction between a qualification decision, an infrastructure failure and an unconfirmed submission.
