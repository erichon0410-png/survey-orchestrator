// A verified balance is an absolute observation. Only deltas within one local
// accounting day can establish earnings. Raw units for displayed USD are cents.
import { createHash } from "node:crypto";

export const zone = process.env.SURVEY_TIME_ZONE || Intl.DateTimeFormat().resolvedOptions().timeZone;
const clock = new Intl.DateTimeFormat("en-CA", {
  timeZone: zone, year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", hourCycle:"h23",
});
export function accountingTime(ts = Date.now()) {
  const parts = Object.fromEntries(clock.formatToParts(new Date(ts)).map(p => [p.type, p.value]));
  return { date: [parts.year, parts.month, parts.day].join("-"), hour: Number(parts.hour) };
}

export function cents(amount) {
  const n = Math.round(amount * 100);
  if (typeof amount !== "number" || !Number.isSafeInteger(n) || amount < 0 || n / 100 !== amount)
    throw new Error("Expected a nonnegative USD amount with cent precision");
  return n;
}

export function rawCents(raw, config) {
  if (!Number.isSafeInteger(raw) || raw < 0) throw new Error("Missing or invalid raw balance");
  if (config.conversion === "platform_displayed_usd") return raw;
  if (config.conversion !== "points_to_usd" || !(config.rate > 0)) throw new Error("Unknown conversion");
  const result = raw * cents(config.rate);
  if (!Number.isSafeInteger(result)) throw new Error("Invalid converted balance");
  return result;
}

export function eventId(...fields) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export function observation({ port, raw, ts, withdrawalRaw = 0, verified }, rates, previous) {
  if (verified !== true) throw new Error("Unverified observation");
  const account = rates.portMap[port];
  const config = rates.accounts[account];
  if (!config || !Number.isInteger(port)) throw new Error("Unknown account");
  const balance = rawCents(raw, config);
  rawCents(withdrawalRaw, config);
  const date = accountingTime(ts).date;
  if (previous && (previous.account !== account || Date.parse(ts) <= Date.parse(previous.ts)))
    throw new Error("Out-of-order observation or wrong account");
  const prior = previous?.date === date ? previous : null;
  if (!prior && withdrawalRaw) throw new Error("Withdrawal requires an opening observation");
  const delta = prior ? raw - prior.balance_raw + withdrawalRaw : 0;
  const review = !!prior?.review_required || delta < 0;
  const earned = review ? null : (prior?.earned_today_raw ?? 0) + delta;
  return {
    version: 2, event_id: eventId(account, ts, raw, withdrawalRaw), verified: true,
    port, account, platform: config.platform, ts, date, time_zone: zone,
    balance_raw: raw, balance_usd: balance / 100,
    opening_raw: prior?.opening_raw ?? raw, opening_usd: prior?.opening_usd ?? balance / 100,
    opening_ts: prior?.opening_ts ?? ts, prior_activity_unknown: true,
    withdrawal_raw: withdrawalRaw, withdrawal_usd: rawCents(withdrawalRaw, config) / 100,
    review_required: review, earned_today_raw: earned,
    earned_today_usd: review ? null : rawCents(earned, config) / 100,
  };
}

export function meetsTarget(row, targetUsd = 5, now = Date.now()) {
  return row?.version === 2 && row.verified === true && !row.review_required &&
    row.date === accountingTime(now).date && Date.parse(row.ts) <= +new Date(now) &&
    row.earned_today_usd != null && cents(targetUsd) > 0 && cents(row.earned_today_usd) >= cents(targetUsd);
}
