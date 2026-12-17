import test from "node:test";
import assert from "node:assert/strict";
import { resolveSiteForPort, parseBalance } from "../scripts/sites.mjs";

test("parseBalance generalizes USD and points rules via siteConfig instead of port branches", () => {
  // USD-display portals parse $X.XX into cents.
  assert.deepEqual(parseBalance(3013, "$1,200.04", { balance: { kind: "usd", usd: true } }), { cents: 120004 });
  assert.deepEqual(parseBalance(3014, "$5.00", { balance: { kind: "usd", usd: true } }), { cents: 500 });
  // A points-only rule rejects USD text.
  assert.equal(parseBalance(3014, "$5.00", { balance: { kind: "points", unit: "SB", usd: false } }), null);

  // Configured unit string governs which suffixed values parse.
  const sbRule = { balance: { kind: "points", unit: "SB", usd: false } };
  assert.deepEqual(parseBalance(3014, "3 SB", sbRule), { raw: 3 });
  assert.deepEqual(parseBalance(3014, "1,250 sb", sbRule), { raw: 1250 });
  assert.deepEqual(parseBalance(3014, "800", sbRule), { raw: 800 });
  assert.equal(parseBalance(3014, "100 pts", sbRule), null);

  const pointsRule = { balance: { kind: "points", unit: "points", usd: false } };
  assert.deepEqual(parseBalance(3013, "550 pts", pointsRule), { raw: 550 });
  assert.deepEqual(parseBalance(3013, "0 points", pointsRule), { raw: 0 });
  assert.equal(parseBalance(3013, "3 SB", pointsRule), null);

  // Legacy defaults without siteConfig keep per-port behavior (3013 USD+points, 3014 SB-only).
  assert.deepEqual(parseBalance(3013, "$1,200.04"), { cents: 120004 });
  assert.deepEqual(parseBalance(3014, "3 SB"), { raw: 3 });
  assert.equal(parseBalance(3014, "100 pts"), null);
  assert.equal(parseBalance(9999, "3 SB"), null);
  assert.equal(parseBalance(3014, null), null);
});

test("resolveSiteForPort derives balance rules from earnings_rates.yaml with env overrides", () => {
  const sb = resolveSiteForPort(3014, {});
  assert.equal(sb.balance.kind, "points");
  assert.equal(sb.balance.unit, "SB");
  assert.equal(sb.balance.rate, 0.01);
  assert.equal(sb.balance.usd, false);

  const sj = resolveSiteForPort(3013, {});
  assert.equal(sj.balance.kind, "points");
  assert.equal(sj.balance.unit, "points");
  assert.equal(sj.balance.usd, true, "3013 keeps legacy USD display parity");

  const custom = resolveSiteForPort(3014, { SURVEY_BALANCE_UNIT_3014: "PP", SURVEY_BALANCE_CURRENCY_3014: "points" });
  assert.equal(custom.balance.unit, "PP");
  assert.equal(custom.balance.kind, "points");
  assert.deepEqual(parseBalance(3014, "500 PP", custom), { raw: 500 });
  assert.equal(parseBalance(3014, "500 SB", custom), null);

  const credits = resolveSiteForPort(3013, { SURVEY_BALANCE_UNIT_3013: "credits", SURVEY_BALANCE_CURRENCY_3013: "points" });
  assert.equal(credits.balance.usd, false, "explicit points override disables USD parsing on 3013");
  assert.deepEqual(parseBalance(3013, "250 credits", credits), { raw: 250 });
  assert.equal(parseBalance(3013, "$2.50", credits), null);

  const usd = resolveSiteForPort(3013, { SURVEY_BALANCE_CURRENCY_3013: "usd" });
  assert.equal(usd.balance.kind, "usd");
  assert.equal(usd.balance.usd, true);
  assert.equal(parseBalance(3013, "100 pts", usd), null);
});

test("resolveSiteForPort scopes balance selectors to an explicit authoritative node", () => {
  const scoped = resolveSiteForPort(3014, { SURVEY_BALANCE_SELECTOR_3014: "#hdr-balance" });
  assert.deepEqual(scoped.selectors, ["#hdr-balance"]);
  const unscoped = resolveSiteForPort(3014, {});
  assert.ok(unscoped.selectors.length > 1, "base selector list remains for unscoped ports");
  assert.ok(!unscoped.selectors.includes("#hdr-balance"));
});

test("authorizedDomains defaults to site domain plus partners and honors explicit env list", () => {
  const base = resolveSiteForPort(3014, {});
  assert.deepEqual(base.authorizedDomains, ["swagbucks.com"]);

  const withPartners = resolveSiteForPort(3014, { SURVEY_AUTHORIZED_PARTNER_HOSTS_3014: "survey.decipherinc.com" });
  assert.deepEqual(withPartners.authorizedDomains, ["swagbucks.com", "survey.decipherinc.com"]);

  const explicit = resolveSiteForPort(3013, { SURVEY_AUTHORIZED_DOMAINS_3013: "portal.example.com, subs.portal.example.com" });
  assert.deepEqual(explicit.authorizedDomains, ["portal.example.com", "subs.portal.example.com"]);
});

test("launch card selector env becomes a cardClassRegex for external dashboards", () => {
  const hinted = resolveSiteForPort(3014, { SURVEY_LAUNCH_CARD_SELECTOR_3014: "ext-survey-card" });
  assert.ok(hinted.cardClassRegex instanceof RegExp);
  assert.ok(hinted.cardClassRegex.test("div ext-survey-card"));
  const plain = resolveSiteForPort(3014, {});
  assert.equal(plain.cardClassRegex, undefined);
});
test("review: an override URL does not grant submission authorization",()=>{
  const env={SURVEY_SITE_URL_3014:"https://example.invalid/dashboard"};
  assert.equal(resolveSiteForPort(3014,env).authorized,false);
  assert.equal(resolveSiteForPort(3014,{...env,SURVEY_AUTHORIZED_AUTOMATION:"1"}).authorized,true);
});
