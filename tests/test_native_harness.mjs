import {logs,reports,dataRoot} from "./lib/isolated_data.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import fs from "node:fs";
import {nativeConfig,watchTurn,runConfigured} from "../scripts/native_harness.mjs";

test("strict CLI and environment, per-account target and single launch",async()=>{
  const args=["--port","3014","--harness","native"];
  const config=nativeConfig(args);
  assert.equal(config.targetUsd,5);
  assert.deepEqual(nativeConfig(["--port","3014"],{SURVEY_HARNESS:"native"}),config);
  for(const target of ["0","-1","5.012","NaN",""]) assert.throws(()=>nativeConfig(args,{DAILY_TARGET_USD:target}));
  for(const extra of [["--bad"],["--max-surveys","0"],["--port","3013"],["--max-surveys","1.1"]])
    assert.throws(()=>nativeConfig([...args,...extra]));
  assert.throws(()=>nativeConfig(["--port","42","--harness","native"]));
  for(const final_state of ["complete","quit_early","crashed","stuck_loop"]) {
    let calls=0;
    await runConfigured(config,()=>{calls++;return {final_state};});
    assert.equal(calls,1);
  }
  const fleet=nativeConfig(["--parallel"],{SURVEY_HARNESS:"native",DAILY_TARGET_USD:"1"},true);
  assert.deepEqual(fleet.ports,[3013,3014]);
  assert.equal(fleet.targetUsd,1);
});

for(const mode of ["browser","provider","progress","shutdown"]) test("wall clock "+mode,async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout","setInterval"],now:0});
  const ctrl=new AbortController(),events=[];
  let progress,active,resolve;
  const result=watchTurn((s,p)=>{
    progress=p;active=s;return new Promise(r=>resolve=r);
  },{signal:ctrl.signal,emit:x=>events.push(x)});
  if(mode==="shutdown") ctrl.abort(Error("shutdown"));
  else if(mode==="progress") {
    for(let i=0;i<30;i++) {progress(i); t.mock.timers.tick(30000);}
    assert.equal(events.filter(e=>e.event==="stall_warning").length,0);
  } else {
    for(let i=0;i<6;i++) t.mock.timers.tick(30000);
    assert.equal(events.at(-1).event,"stall_warning");
    assert.equal(active.aborted,false);
    for(let i=0;i<3;i++) t.mock.timers.tick(30000);
    assert.equal(events.filter(e=>e.event==="heartbeat").length,9);
  }
  await assert.rejects(result,mode==="progress"?/deadline/:mode==="shutdown"?/shutdown/:/stall/);
  assert.equal(active.aborted,true);
  const size=events.length;
  resolve("late"); t.mock.timers.tick(1000000);
  assert.equal(events.length,size);
});

test("supervised repeated page stops after two retries and one local inspection",()=>{
  const child=spawnSync(process.execPath,["scripts/fleet_supervisor.mjs","--single","3014","--fixture","stuck"],
    {encoding:"utf8",env:{...process.env,SURVEY_HARNESS:"native"},timeout:15000});
  assert.equal(child.status,0,child.stderr);
  const rows=child.stdout.trim().split("\n").map(x=>JSON.parse(x));
  const last=rows.at(-1);
  assert.equal(last.quit_reason,"F3");
  assert.ok(fs.statSync(last.stuck_screenshot).size);
  for(const [type,n] of [["reasoning_retry",2],["local_reinspection",1],["summary",1],["launch",1]])
    assert.equal(rows.filter(r=>r.event===type).length,n);
  assert.equal(rows.filter(r=>r.record?.startsWith("ACTION: click")).length,1);
  fs.rmSync(last.dir,{recursive:true});
});

function runSingle(t,port,fixture) {
  const child=spawnSync(process.execPath,["scripts/survey_driver.mjs","--port",String(port),"--harness","native",
    "--max-surveys","1","--fixture",fixture],{encoding:"utf8",timeout:20000,env:{...process.env,DAILY_TARGET_USD:"5"}});
  assert.equal(child.status,0,child.stderr+child.stdout.slice(-500));
  assert.equal(child.stderr,"");
  const lines=child.stdout.trim().split("\n");
  assert.doesNotMatch(lines.slice(-5).join("\n"),/unhandled|\bat .+\.mjs:\d+|Error:/i);
  const rows=lines.map(line=>JSON.parse(line));
  const summary=rows.at(-1);
  assert.equal(summary.event,"summary");
  assert.equal(summary.attempt,1);
  assert.ok(summary.dir.startsWith(os.tmpdir()+path.sep+"survey-simulation-"));
  t.after(()=>fs.rmSync(summary.dir,{recursive:true,force:true}));
  const events=type=>rows.filter(row=>row.event===type);
  assert.equal(events("summary").length,1);
  assert.ok(rows.every(r=>r.simulated===true && r.port===port && r.run_id===summary.run_id));
  assert.equal(events("action").filter(r=>r.record==="ACTION: inspect | TARGET: launch").length,1);
  assert.ok(events("action").every(r=>/^ACTION: (inspect|answer|click) \| TARGET: .+/.test(r.record)));
  const reports=path.join(summary.dir,"reports");
  const ledger=fs.existsSync(path.join(reports,"earnings_ledger.jsonl"))?
    fs.readFileSync(path.join(reports,"earnings_ledger.jsonl"),"utf8").trim().split("\n").map(x=>JSON.parse(x)):[];
  const inbox=path.join(reports,"inbox");
  const markers=fs.existsSync(inbox)?fs.readdirSync(inbox).filter(f=>f.includes("survey_completed")):[];
  assert.equal(summary.manual_actions,0);
  assert.equal(summary.target_reached,false);
  assert.ok(summary.total_time>=0 && summary.total_time<600);
  for(const key of ["survey_url","questions_total","questions_answered","time_to_first_answer","avg_time_per_question",
    "total_time","final_state","stuck_question_index","stuck_screenshot","quit_reason"]) assert.ok(Object.hasOwn(summary,key),key);
  const reason={screenout:"screenout_disqualification",challenge:"challenge",auth:"authentication_required",timeout:"timeout"}[fixture];
  if(reason) {
    assert.equal(summary.quit_reason,reason);
    assert.equal(summary.final_state,"quit_early");
    assert.equal(summary.credit_verified,false);
    assert.equal(events("survey_complete").length,0);
    assert.deepEqual(markers,[]);
    assert.equal(ledger.length,1);
    assert.equal(events("action").filter(r=>!r.record.startsWith("ACTION: inspect")).length,0);
    assert.equal(events("reasoning_retry").length,0);
    return;
  }
  assert.equal(summary.final_state,"complete");
  assert.equal(summary.quit_reason,null);
  assert.equal(new URL(summary.survey_url).hostname,"fixture.invalid");
  assert.equal(events("launch").length,1);
  assert.match(events("launch")[0].title,/Survey/);
  assert.deepEqual(events("action").map(e=>e.record).filter(r=>!r.includes("inspect")),[
    "ACTION: answer | TARGET: colour","ACTION: click | TARGET: Continue",
    "ACTION: answer | TARGET: shape","ACTION: click | TARGET: Submit"]);
  assert.equal(summary.questions_total,2);
  assert.equal(summary.questions_answered,2);
  assert.equal(summary.progressions,2);
  assert.deepEqual(events("progress").map(r=>r.index),[0,1]);
  assert.ok(Number.isFinite(summary.time_to_first_answer) && summary.time_to_first_answer<=summary.total_time);
  assert.equal(summary.avg_time_per_question,summary.total_time/2);
  assert.equal(events("survey_complete").length,1);
  assert.deepEqual(markers,[path.basename(summary.marker)]);
  const marker=JSON.parse(fs.readFileSync(path.join(inbox,markers[0]),"utf8"));
  assert.equal(marker.simulated,true);
  assert.equal(marker.run_id,summary.run_id);
  assert.equal(marker.port,port);
  assert.equal(marker.earned_usd,null);
  if(fixture==="missing"){
    assert.equal(summary.credit_verified,false);
    assert.ok(summary.credit_usd==null);
    assert.equal(ledger.length,0);
    assert.equal(events("balance").length,0);
    return {summary,marker,ledger};
  }
  assert.equal(ledger.length,2);
  assert.ok(ledger.every(row=>row.port===port && row.simulated && row.verified));
  assert.equal(ledger[1].balance_raw-ledger[0].balance_raw,100);
  assert.equal(ledger[1].earned_today_usd,1);
  assert.equal(summary.credit_verified,true);
  assert.equal(summary.credit_usd,1);
  if(fixture==="delayed"){
    assert.equal(events("credit_pending")[0].raw,ledger[0].balance_raw);
    assert.ok(rows.indexOf(events("credit_pending")[0])<rows.indexOf(events("balance")[0]));
  }
  return {summary,ledger,marker};
}
import path from "node:path";
import os from "node:os";
const cases=["success","screenout","challenge","auth","timeout","delayed"];
for(const fixture of cases) test("3014 standalone "+fixture,t=>{runSingle(t,3014,fixture);});

for(const fixture of [...cases,"currency","missing"]) test("3013 standalone "+fixture,t=>{
  const result=runSingle(t,3013,fixture);
  if(result?.ledger.length) {
    assert.deepEqual(result.ledger.map(r=>r.balance_raw),[300,400]);
    assert.deepEqual(result.ledger.map(r=>r.balance_usd),[3,4]);
  }
});
test("standalone sessions, markers and accounts cannot cross ports",t=>{
  const a=runSingle(t,3013,"currency"),b=runSingle(t,3014,"success");
  assert.notEqual(a.summary.dir,b.summary.dir);
  assert.notEqual(a.summary.run_id,b.summary.run_id);
  assert.notEqual(a.ledger[0].account,b.ledger[0].account);
  assert.notEqual(a.marker.event_id,b.marker.event_id);
  assert.equal(b.ledger[0].balance_raw,700);
});

const soakArgs=["--harness","native","--parallel","--max-surveys","1","--fixture","success"];
function preflight(argv,env) {
  const config=nativeConfig(argv,env,true);
  assert.deepEqual(config.ports,[3013,3014]);
  assert.equal(config.targetUsd,1);
  assert.equal(config.maxSurveys,1);
  return config;
}

test("npm wrapper forwards the two-port soak settings before launching",async t=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),"mock-wrapper-"));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  // Invoke npm with the real node binary, intercept only the shell wrapper's node.
  fs.writeFileSync(path.join(temp,"node"),'#!/bin/sh\nprintf "%s\\n" "$DAILY_TARGET_USD" "$@"\n',{mode:0o700});
  const npm=process.env.npm_execpath || fs.realpathSync(path.join(path.dirname(process.execPath),"npm"));
  const child=spawnSync(process.execPath,[npm,"run","--silent","fleet:start","--",...soakArgs],
    {encoding:"utf8",env:{...process.env,PATH:temp+":"+process.env.PATH,DAILY_TARGET_USD:"1.00",npm_config_update_notifier:"false"}});
  assert.equal(child.status,0,child.stderr);
  const [target,script,...argv]=child.stdout.trim().split("\n");
  assert.equal(script,"scripts/start_supervisor.mjs");
  assert.deepEqual(argv,soakArgs);
  const env={DAILY_TARGET_USD:target};
  assert.throws(()=>preflight(argv.filter(a=>a!=="--parallel"),env));
  assert.throws(()=>preflight(argv,{}));
  const config=preflight(argv,env);
  const received=[];
  await runConfigured(config,async opts=>{
    received.push([opts.port,opts.targetUsd]);
    await Promise.resolve();
    assert.equal(received.length,2);
    return {final_state:"complete",target_reached:true};
  });
  assert.deepEqual(received,[[3013,1],[3014,1]]);
});

import {withOwners} from "../scripts/controller_owner.mjs";
import {launchFixture} from "../scripts/native_harness.mjs";
import {limitedRestart,wakeDelay} from "../scripts/lifecycle.mjs";
import {recordBalance,hasVerifiedTarget,computeDailyEarnings,scanSurveyCompletionMarkers} from "../scripts/earnings_sync.mjs";
import {readAll} from "../scripts/earnings_ledger.mjs";
import {accountingTime} from "../scripts/balance_accounting.mjs";
import {isFleetTerminal,rollAccountingDay} from "../scripts/fleet_supervisor.mjs";
import {stopFleet,getFleetProcesses} from "../scripts/stop_fleet.mjs";

test("supervised two-port simulation reconciles midnight, restart, replay, redemption, standby and stop",async()=>{
  const config=preflight(soakArgs,{DAILY_TARGET_USD:"1.00"});
  const fleet=config.ports.map(port=>({port}));
  const at=Date.now(),yesterday=at-26*3600000;
  const opening=new Map([[3013,300],[3014,700]]);
  const cooldowns=new Map();
  for(const {port} of fleet) {
    recordBalance({port,raw:opening.get(port)-100,ts:yesterday,verified:true,simulated:true},{now:yesterday,targetUsd:1});
    recordBalance({port,raw:opening.get(port),ts:yesterday+1,verified:true,simulated:true},{now:yesterday+1,targetUsd:1});
    assert.equal(hasVerifiedTarget(port,{simulated:true,now:yesterday+2,targetUsd:1}),true);
    assert.equal(hasVerifiedTarget(port,{simulated:true,now:at,targetUsd:1}),false);
    const failed=await limitedRestart(port,logs,()=>({ok:false}),at-1000000);
    assert.equal(failed.ok,false);
    cooldowns.set(port,{resumeAt:at-(port===3013?100000:50000)});
  }
  rollAccountingDay(at);
  assert.equal(wakeDelay(at-1000000,900000,cooldowns),900000);
  assert.ok(isFleetTerminal({fleet,idleCooldowns:cooldowns}));
  const results=await withOwners(config.ports,()=>runConfigured({...config,dir:dataRoot},async (item,signal)=>{
    assert.ok(cooldowns.get(item.port).resumeAt<=at);
    cooldowns.delete(item.port);
    return limitedRestart(item.port,logs,()=>launchFixture(item,signal),at);
  }),{dir:logs,list:()=>[]});
  assert.equal(cooldowns.size,0);
  const ids=new Set(),targets=new Set();
  const inbox=path.join(reports,"inbox"),processed=path.join(reports,"processed");
  for(const [row] of results) {
    assert.equal(row.final_state,"complete");
    assert.ok(row.target_reached && row.credit_verified);
    const {port}=row;
    assert.equal(JSON.parse(fs.readFileSync(path.join(logs,"restart-"+port+".json"))).length,2);
    const marker=JSON.parse(fs.readFileSync(row.marker));
    assert.equal(marker.run_id,row.run_id);
    ids.add(marker.event_id);
    fs.copyFileSync(row.marker,path.join(processed,path.basename(row.marker)));
    const now=Date.now()+5000;
    const withdrawalRaw=port===3013?25:50;
    const raw=opening.get(port)+100-withdrawalRaw;
    const payment={port,raw,withdrawalRaw,ts:now,verified:true,simulated:true};
    for(let i=0;i<2;i++) recordBalance(payment,{now,targetUsd:1});
    assert.ok(hasVerifiedTarget(port,{simulated:true,now,targetUsd:1}));
    assert.ok(!hasVerifiedTarget(port,{simulated:true,now,targetUsd:5}));
    assert.equal(hasVerifiedTarget(port,{now,targetUsd:1}),false);
    targets.add(port);
    const rows=readAll({simulated:true}).filter(r=>r.port===port && r.date===accountingTime(at).date);
    assert.equal(rows.length,3);
    assert.equal(rows[0].earned_today_raw,0);
    assert.equal(rows.at(-1).opening_raw,opening.get(port));
    assert.equal(rows.at(-1).earned_today_raw,100);
    assert.equal(rows.at(-1).balance_raw+rows.at(-1).withdrawal_raw-rows[0].balance_raw,100);
    assert.equal(isFleetTerminal({fleet,targetPorts:targets}),targets.size===2);
  }
  assert.deepEqual(readAll(),[]);
  assert.equal(computeDailyEarnings().recordsWritten,0);
  assert.equal(ids.size,2);
  assert.equal(new Set(readAll({simulated:true}).map(r=>r.event_id)).size,10);
  assert.equal(scanSurveyCompletionMarkers(inbox,processed).size,0);
  const daily=computeDailyEarnings({simulated:true}).dailyRecords.filter(r=>r.date===accountingTime(at).date);
  assert.equal(daily.length,2);
  assert.ok(daily.every(r=>r.surveys_completed===1 && r.daily_earnings_usd===1));
  assert.equal(computeDailyEarnings({simulated:true}).recordsWritten,0);
  const unrelated="9999 Wed Dec 16 08:30:15 2026 node node unrelated.mjs";
  const result=await stopFleet({list:()=>getFleetProcesses({psOutput:unrelated}),signal:assert.fail,stopContainers:false,docker:assert.fail});
  assert.ok(result.ok);
});

import {runNative,selectedHarness} from "../scripts/native_harness.mjs";

test("explicit read-only mode inspects without an injected inspector",async t=>{
  t.mock.method(globalThis,"fetch",async()=>{throw Error("offline");});
  const config=nativeConfig(["--harness","native","--port","3014","--read-only"]);
  const [[row]]=await runNative(config,undefined,{ownership:{dir:logs,list:()=>[]},emit:()=>{}});
  assert.equal(row.read_only,true);
  assert.equal(row.quit_reason,"viewer_unavailable");
});

test("review: supervisor cannot bypass native fixture routing",()=>{
  assert.throws(()=>selectedHarness(["--harness","native","--fixture","success","--supervisor"]),/supervisor/);
});

test("review: human response polling uses the turn cancellation signal",async t=>{
  process.env.SURVEY_HUMAN_INPUT_RESUME="1"; t.after(()=>delete process.env.SURVEY_HUMAN_INPUT_RESUME);
  const config=nativeConfig(["--harness","native","--port","3014"]);
  await runNative(config,undefined,{
    ownership:{dir:logs,list:()=>[]},
    execute:async ({requestHumanInput})=>{
      const signal=AbortSignal.abort(Error("stall"));
      fs.writeFileSync(reports+"/inbox/3014_human_input_cancel.response.json","{}");
      await assert.rejects(requestHumanInput({runId:"cancel",signal}),/stall/);
      return {final_state:"stopped"};
    }
  });
});

test("Camoufox CLI requires explicit authorization and a single fixed-provider attempt",()=>{
  const args=["--harness","native","--port","3014","--fixture","camoufox"];
  assert.throws(()=>nativeConfig(args),/authorized/);
  args.push("--authorized");
  assert.equal(nativeConfig(args).fixture,"camoufox");
  for(const flags of [["--model","other"],["--provider","other"],["--watch"],["--read-only"],
    ["--allow-consent"],["--max-surveys","2"]]) assert.throws(()=>nativeConfig([...args,...flags]));
});

test("fixture workers can suppress environment file loading",async t=>{
  const {loadEnvFiles}=await import("../scripts/survey_driver.mjs");
  const file=dataRoot+"/env-test";
  fs.writeFileSync(file,"SURVEY_TEST_SENTINEL=unexpected\n");
  const saved={...process.env};
  t.after(()=>{
    for(const key of ["SURVEY_ENV_FILE","SURVEY_SKIP_ENV_FILES","SURVEY_TEST_SENTINEL"]){
      if(saved[key]===undefined) delete process.env[key]; else process.env[key]=saved[key];
    }
  });
  process.env.SURVEY_ENV_FILE=file;
  process.env.SURVEY_SKIP_ENV_FILES="1";
  loadEnvFiles();
  assert.equal(process.env.SURVEY_TEST_SENTINEL,undefined);
});

test("native CLI selects execution and checks all live prerequisites before browser access",async t=>{
  const args=["--harness","native","--port","3014"];
  const options={ownership:{dir:logs,list:()=>[]},emit:()=>{},env:{}};
  const network=t.mock.method(globalThis,"fetch",async()=>{throw Error("offline");});
  await assert.rejects(runNative(nativeConfig(args),undefined,options),/containment/);
  options.env.SURVEY_CREDENTIALS_CONTAINED="1";
  await assert.rejects(runNative(nativeConfig(args),undefined,options),/profile/i);
  const profile=dataRoot+"/approved.json";
  fs.writeFileSync(profile,JSON.stringify({interests:["colour: "+fixtureProfile.read("colour")]}));
  options.env.SURVEY_PROFILE_PATH_3014=profile;
  await assert.rejects(runNative(nativeConfig(args),undefined,options),/provider/i);
  options.env.SURVEY_AI_PROVIDER="openai-compatible";
  options.env.SURVEY_AI_BASE_URL="http://127.0.0.1:8080/v1";
  options.env.SURVEY_MODEL="test-model";
  await assert.rejects(runNative(nativeConfig(["--harness","native","--parallel"],{},true),undefined,options),/3013/);
  assert.equal(network.mock.callCount(),0);
  const [[row]]=await runNative(nativeConfig(args),undefined,options);
  assert.equal(row.read_only,false);
  assert.equal(row.provider,"openai-compatible");
  assert.equal(row.quit_reason,"viewer_unavailable");
  assert.ok(network.mock.callCount()>0);
});
import {fixtureProfile} from "../scripts/profile.mjs";
