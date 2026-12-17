import {logs,reports} from "./lib/isolated_data.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {limitedRestart,wakeDelay} from "../scripts/lifecycle.mjs";
import {checkAuthTimeouts,checkFleetUsageLimit,FLEET_USAGE_LIMIT_FILE,idleCooldowns,rollAccountingDay,targetPorts} from "../scripts/fleet_supervisor.mjs";

test("repairs serialize and a fifth attempt stays blocked through cooldown and restart",async()=>{
  const at=10000000;
  let release;
  const first=limitedRestart(3013,logs,()=>new Promise(r=>release=r),at);
  assert.equal((await limitedRestart(3013,logs,assert.fail,at)).error,"repair in progress");
  release(true);
  await first;
  for(let i=1;i<=3;i++) assert.ok(await limitedRestart(3013,logs,()=>true,at+i));
  const fresh=await import("../scripts/lifecycle.mjs?restart");
  assert.equal((await fresh.limitedRestart(3013,logs,assert.fail,at+900000)).error,"restart cap");
  assert.ok(await fresh.limitedRestart(3014,logs,()=>true,at+900000));
  assert.ok(await fresh.limitedRestart(3013,logs,()=>true,at+3600000));
});
test("quota markers prove provider and expiry across midnight",()=>{
  const now=Date.parse("2026-05-05T23:59:00Z"), dir=path.join(reports,"inbox");
  const marker={port:3014,type:"usage_limit_exhausted",ts:new Date(now),expires_at:new Date(now+120000),
    source:"provider_response",scope:"fleet",provider:"mock"};
  fs.writeFileSync(path.join(dir,FLEET_USAGE_LIMIT_FILE),JSON.stringify(marker));
  assert.equal(checkFleetUsageLimit(dir,"mock",now+61000).exhausted,true);
  assert.equal(checkFleetUsageLimit(dir,"mock",now+120000).exhausted,false);
  assert.equal(checkFleetUsageLimit(dir,"other",now).exhausted,false);
  targetPorts.add(3013); rollAccountingDay(now+86400000);
  assert.equal(targetPorts.size,0);
});
test("authentication timeout is run scoped and standby uses earliest wake",()=>{
  const now=100000000;
  const write=start=>fs.writeFileSync(path.join(logs,"agent_3013_status.jsonl"),[
    {ts:new Date(start),event:"start"},...[3,2,1].map(i=>({ts:new Date(now-i*1000),note:"login page"}))
  ].map(row=>JSON.stringify({...row,port:3013})).join("\n"));
  const ps=["1 node scripts/survey_driver.mjs --port 3013 --marker codex exec bound port 3013"];
  const killed=[];
  write(now-10000);
  checkAuthTimeouts(ps,{now,kill:p=>killed.push(p)});
  assert.deepEqual(killed,[]);
  write(now-1900000);
  checkAuthTimeouts(ps,{now,kill:p=>killed.push(p)});
  assert.deepEqual(killed,[3013]);
  assert.equal(wakeDelay(now,900000,idleCooldowns,new Map([[3014,now+20]])),20);
});
