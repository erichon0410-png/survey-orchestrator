import { logs } from "./lib/isolated_data.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { startSupervisor } from "../scripts/start_supervisor.mjs";
import { launchNode, ROOT, isContainerRunning } from "../scripts/fleet_registry.mjs";
import { stopFleet, terminateDriver } from "../scripts/stop_fleet.mjs";

test("start, repeated start, verified stop, stale PID and restart", async () => {
  let processes = [], count = 0;
  const deps = {list:()=>processes, env:{...process.env, FLEET_PARALLEL:"0", DAILY_TARGET_USD:"1.00"},
    async launch(script, args, root, env) {
      assert.equal(script,"fleet_supervisor.mjs");
      assert.equal(env.DAILY_TARGET_USD,"1.00");
      assert.deepEqual(args,count ? ["--parallel"] : []);
      const pid = 7000 + ++count;
      processes = [{pid, started:"test", name:"fleet_supervisor"}];
      return pid;
    }};
  assert.deepEqual((await startSupervisor([],deps)).ports,[3013]);
  assert.equal((await startSupervisor([],deps)).alreadyRunning,true);
  assert.equal(count,1);
  await stopFleet({supervisorOnly:true, list:deps.list, signal(pid,sig) {
    assert.equal(pid,7001);
    assert.equal(sig,"SIGTERM");
    processes = [];
  }});
  assert.deepEqual((await startSupervisor(["--parallel"],deps)).ports,[3013,3014]);
  assert.equal(fs.readFileSync(path.join(logs,"supervisor.pid"),"utf8").trim(),"7002");
  await assert.rejects(startSupervisor(["--single","3016"],deps),/Inactive/);
  assert.equal(count,2);
});

test("failed spawn releases startup lock, verified driver stop rejects reused PID", async () => {
  const stale = path.join(logs,"supervisor.pid.lock");
  fs.writeFileSync(stale,"held");
  await assert.rejects(startSupervisor([], {launch:assert.fail,list:()=>[]}),{code:"EEXIST"});
  assert.equal(fs.readFileSync(stale,"utf8"),"held");
  fs.unlinkSync(stale);
  const launch = () => launchNode("fleet_supervisor.mjs",[],ROOT,process.env,"test", () => {
    const child = new EventEmitter();
    queueMicrotask(()=>child.emit("error",new Error("spawn failed")));
    return child;
  });
  await assert.rejects(startSupervisor([], {launch, list:()=>[]}), /spawn failed/);
  assert.equal(fs.existsSync(stale),false);
  let generation=0;
  terminateDriver(3013,()=>[{name:"survey_driver",port:"3013",pid:49,started:++generation}],()=>assert.fail("reused PID"));
  let calls=0;
  assert.equal(isContainerRunning("unrelated",()=>calls++),false);
  assert.equal(calls,0);
});

test("shell wrapper forwards npm arguments without starting a real supervisor", () => {
  const shim = path.join(logs,"node");
  fs.writeFileSync(shim,'#!/bin/sh\nprintf "%s\\n" "$@"\n',{mode:0o700});
  const result = spawnSync("bash",["scripts/start_supervisor.sh","--parallel"],{
    encoding:"utf8",env:{...process.env,PATH:logs+":"+process.env.PATH}});
  assert.equal(result.status,0);
  assert.equal(result.stdout,"scripts/start_supervisor.mjs\n--parallel\n");
});

test("data root and explicit overrides resolve independently", async () => {
  const { dataPaths } = await import("../scripts/data_paths.mjs");
  assert.deepEqual(dataPaths("/project",{}),{reports:"/project/reports",logs:"/project/logs"});
  assert.deepEqual(dataPaths("/project",{SURVEY_DATA_DIR:"/sandbox",SURVEY_REPORTS_DIR:"/private/reports"}),
    {reports:"/private/reports",logs:"/sandbox/logs"});
  assert.deepEqual(dataPaths("/project",{SURVEY_DATA_DIR:"/sandbox",SURVEY_LOGS_DIR:"/private/logs"}),
    {reports:"/sandbox/reports",logs:"/private/logs"});
});
