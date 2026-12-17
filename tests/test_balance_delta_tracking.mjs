import { reports } from "./lib/isolated_data.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";

process.env.SURVEY_TIME_ZONE = "America/New_York";
const { accountingTime, observation, meetsTarget } = await import("../scripts/balance_accounting.mjs");
const { recordBalance, latestObservation, syncEarnings, queryDailyEarnings, scanMarkerFiles } = await import("../scripts/earnings_sync.mjs");
const { readAll } = await import("../scripts/earnings_ledger.mjs");
const { captureBalance, targetReached } = await import("../scripts/survey_driver.mjs");
const { hasTargetMarker, rollAccountingDay, targetPorts } = await import("../scripts/fleet_supervisor.mjs");
const { computeArtifacts } = await import("../scripts/build_earnings_graph.mjs");
const inbox = path.join(reports,"inbox"), processed = path.join(reports,"processed");
const now = Date.parse("2026-03-08T07:10:00Z");
const opts = {now, targetUsd:1};
const read = (port,raw,ms,withdrawalRaw=0) => recordBalance({port,raw,ts:now+ms,withdrawalRaw,verified:true}, {...opts,now:now+ms});
const browser = (...texts) => ({
  targets:async () => [{context:"page",url:"https://www.swagbucks.com/home"}],
  evaluate:async () => texts,
});

test("real driver and supervisor agree on delayed credit across a fresh process", async () => {
  assert.equal(await captureBalance(3014,browser(),opts),null);
  assert.equal(await captureBalance(3014,browser("20 SB","100 SB"),opts),null);
  assert.equal(await captureBalance(3014,browser("Earn 500 SB"),opts),null);
  assert.equal(readAll().length,0);
  const first = await captureBalance(3014,browser("2,000 SB"),{...opts,now:now-3600000});
  assert.equal(first.opening_usd,20);
  assert.ok(first.prior_activity_unknown);
  assert.equal(await targetReached(3014,browser("2,000 SB"),{...opts,now:now-1000}),false);
  assert.equal(await targetReached(3014,browser("2,100 SB"),opts),true);
  assert.ok(hasTargetMarker(3014,opts));
  assert.equal(hasTargetMarker(3014,{...opts,targetUsd:1.01}),false);
  const output = execFileSync(process.execPath,["--input-type=module","-e",`
    import {recordBalance} from "./scripts/earnings_sync.mjs";
    console.log(JSON.stringify(recordBalance({port:3014, raw:2100, verified:true}, {now:${now+1}, targetUsd:1})));
  `],{encoding:"utf8"});
  const current = JSON.parse(output);
  assert.deepEqual([current.opening_raw,current.balance_raw,current.balance_usd,current.earned_today_raw,current.earned_today_usd],[2000,2100,21,100,1]);
  assert.equal(readAll().length,2);
  assert.equal(await targetReached(3014,browser(),opts),false);
  assert.equal(hasTargetMarker(3013,opts),false);
  assert.equal(hasTargetMarker(3014,{...opts,now:now-1}),false);
});

test("moved, renamed, ambiguous, forged and repeated evidence", () => {
  const [file] = scanMarkerFiles(inbox, processed);
  const marker = JSON.parse(fs.readFileSync(file));
  const copy = path.join(processed,"3014_target_reached_copy.json");
  fs.copyFileSync(file,copy);
  const old = path.join(inbox,"3014_target_reached_old.json");
  const text = JSON.stringify({type:"target_reached",port:3014,total_raw:500,ts:marker.ts});
  fs.writeFileSync(old,text);
  const run = () => syncEarnings({silent:true});
  const result = run();
  assert.equal(result.markersProcessed,1);
  assert.equal(result.quarantined.length,1);
  assert.equal(fs.readFileSync(old,"utf8"),text);
  fs.unlinkSync(file);
  assert.ok(hasTargetMarker(3014,opts));
  assert.equal(run().markersProcessed,0);
  assert.equal(readAll().length,2);
  assert.equal(queryDailyEarnings({port:3014})[0].daily_earnings_usd,1);
  assert.equal(computeArtifacts(readAll()).csv,"day,amount_earned\n2026-03-08,1.00\n");
  fs.writeFileSync(copy,JSON.stringify({...marker,earned_today_usd:99}));
  assert.equal(hasTargetMarker(3014,opts),false);
  assert.equal(run().quarantined.length,2);
  assert.throws(()=>read(3014,2900,-100),/Out-of-order/);
  assert.equal(latestObservation(3014).balance_usd,21);
});

test("redemption, independent account, unknown drop and midnight", () => {
  read(3013,500,-500);
  const drop = read(3013,300,0,200);
  assert.equal(drop.balance_usd,3);
  assert.equal(drop.earned_today_usd,0);
  assert.equal(latestObservation(3014).balance_usd,21);
  assert.equal(JSON.parse(computeArtifacts(readAll()).spendLedger).usd,2);
  assert.equal(read(3013,350,100).earned_today_usd,0.50);
  const unknown = read(3013,150,200);
  assert.ok(unknown.review_required);
  assert.equal(unknown.earned_today_usd,null);
  assert.equal(read(3013,700,300).earned_today_usd,null);
  assert.equal(hasTargetMarker(3013,{...opts,now:now+300}),false);
  const midnight = Date.parse("2026-03-09T04:00:00Z");
  rollAccountingDay(now);
  read(3014,2600,500);
  assert.equal(hasTargetMarker(3014,{now:now+501}),true);
  targetPorts.add(3014);
  rollAccountingDay(midnight-1);
  assert.ok(targetPorts.has(3014));
  rollAccountingDay(midnight);
  assert.equal(targetPorts.size,0);
  assert.equal(hasTargetMarker(3014,{now:midnight}),false);
  const opening = read(3013,800,midnight-now);
  assert.equal(opening.opening_usd,8);
  assert.equal(opening.earned_today_usd,0);
  assert.equal(meetsTarget(latestObservation(3014),1,midnight),false);
  assert.equal(accountingTime("2026-11-01T05:30:00Z").date,accountingTime("2026-11-01T06:30:00Z").date);
  syncEarnings({silent:true});
  assert.deepEqual(queryDailyEarnings({port:3013}).map(r=>r.daily_earnings_usd),[null,0]);
  assert.equal(computeArtifacts(readAll()).csv,"day,amount_earned\n2026-03-08,6.00\n");
  read(3014,2500,midnight-now);
  read(3014,3000,midnight-now+100);
  assert.equal(hasTargetMarker(3014,{now:midnight+100}),true);
  targetPorts.add(3014);
  read(3014,2900,midnight-now+200);
  rollAccountingDay(midnight+201);
  assert.equal(targetPorts.size,0);
  assert.equal(hasTargetMarker(3014,{now:midnight+201}),false);
});

test("displayed dollars use cents and reject missing or invalid balances", () => {
  const rates = {accounts:{cash:{platform:"cash",conversion:"platform_displayed_usd"}},portMap:{1:"cash"}};
  const input = {port:1,raw:508,ts:"2026-01-02T11:00:00Z",verified:true};
  const first = observation({...input,raw:458,ts:"2026-01-02T10:00:00Z"},rates);
  const current = observation(input,rates,first);
  assert.equal(current.balance_usd,5.08);
  assert.equal(current.earned_today_usd,0.50);
  assert.equal(meetsTarget(current,5,Date.parse(input.ts)),false);
  for (const raw of [null, undefined, NaN, -1, 5.1]) assert.throws(()=>observation({...input,raw},rates));
  assert.throws(()=>observation({...input,verified:false},rates));
});
