# Daily balance accounting

The driver records verified readings in the append-only earnings ledger. The ledger is the source of the opening balance after restart. Keep the same data directory and timezone across the driver, supervisor and reporting processes. Set `SURVEY_TIME_ZONE` to an IANA zone such as `America/New_York` to override the host timezone.

## Reading a version 2 record

| Field | Meaning |
| --- | --- |
| `account`, `port`, `platform` | Account mapping from `config/earnings_rates.yaml` |
| `ts`, `date`, `time_zone` | UTC observation timestamp and local accounting day |
| `event_id` | Stable digest of account, timestamp, raw reading and confirmed withdrawal |
| `opening_raw`, `opening_usd`, `opening_ts` | First verified observation for this account and local day |
| `balance_raw`, `balance_usd` | Absolute current balance |
| `withdrawal_raw`, `withdrawal_usd` | Independently confirmed redemption since the previous observation |
| `earned_today_raw`, `earned_today_usd` | Gross change since opening, including confirmed withdrawals in the calculation |
| `prior_activity_unknown` | Activity before the first reading is outside the observed interval |
| `review_required` | A drop remains unexplained. Daily earnings are unknown and cannot satisfy a target. |

Raw units are integer points for points accounts and integer cents for displayed USD. A $20 opening followed by $21 gives $1 earned and a $21 balance. An independently confirmed $2 redemption from $5 to $3 leaves earnings unchanged. The driver currently observes balances only. Without a separate verified withdrawal amount, it flags a drop for review through the end of the accounting day. The next day starts with a fresh observation.

## Reports and recovery

- A completion can precede credit. Only the posted balance changes earnings. No reading means no new observation, even on a scheduler tick.
- A target marker must match the latest verified ledger event for the account and port on the current local day. A copy in the processed directory is equivalent to the original. Moving a file cannot establish a new credit.
- Daily reports are append-only revisions. Use `queryDailyEarnings` to select the latest revision per account and day. Version 2 graph entries use the recorded local day. Legacy graph events keep their original UTC grouping.
- Historical totals are ambiguous. Only unversioned records explicitly labeled `total_kind=absolute_balance` can supply a legacy balance. They cannot establish a verified target. Sync lists rejected records in `reports/accounting_review.json` and preserves the sources. Historical repair requires a separate review.
- The local ledger is trusted. Event IDs support deduplication and do not authenticate a writer. Keep write access restricted and use one driver per account.
