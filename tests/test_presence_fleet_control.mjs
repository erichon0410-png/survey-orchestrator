#!/usr/bin/env node
import "./lib/isolated_data.mjs";
// tests/test_presence_fleet_control.mjs — Verify presence monitor fleet control contracts
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

console.log("================================================================");
console.log("Running Presence Fleet Control & Stopper Test Suite");
console.log("================================================================");

// Shutdown ownership, including the autonomous loop, is tested by test_fleet_safety.mjs.
// [Test 3] Verify fleet_supervisor.mjs isPortAlive recognizes autonomous_survey_loop.mjs
console.log("\n[Test 3] Verifying fleet_supervisor.mjs isPortAlive recognizes autonomous_survey_loop.mjs...");
{
  const { isPortAlive } = await import("../scripts/fleet_supervisor.mjs");
  assert.strictEqual(typeof isPortAlive, "function", "isPortAlive must be exported");

  const psLinesWithLoop = [
    " 1234 node /home/erich/workspace/survey-orchestrator/scripts/autonomous_survey_loop.mjs 3014"
  ];
  assert.strictEqual(
    isPortAlive(3014, psLinesWithLoop),
    true,
    "isPortAlive(3014) must return true when autonomous_survey_loop.mjs 3014 is running"
  );
  assert.strictEqual(
    isPortAlive(3013, psLinesWithLoop),
    false,
    "isPortAlive(3013) must return false when only port 3014 is running"
  );

  const psLinesWithLegacyDriver = [
    " 5678 /usr/bin/node scripts/survey_driver.mjs --port 3013 --marker codex exec bound port 3013"
  ];
  assert.strictEqual(
    isPortAlive(3013, psLinesWithLegacyDriver),
    true,
    "isPortAlive(3013) must return true when legacy codex exec driver is running"
  );

  const psLinesWithNativeDriver = [
    " 9101 node /Users/erich/Projects/survey-orchestrator/scripts/survey_driver.mjs --port 3014 --harness native --authorized"
  ];
  assert.strictEqual(
    isPortAlive(3014, psLinesWithNativeDriver),
    true,
    "isPortAlive(3014) must return true when native survey_driver.mjs is running on port 3014"
  );
  assert.strictEqual(
    isPortAlive(3013, psLinesWithNativeDriver),
    false,
    "isPortAlive(3013) must return false when native survey_driver.mjs is only on port 3014"
  );
  console.log("  ✓ isPortAlive successfully recognizes autonomous_survey_loop.mjs and native survey_driver.mjs");
}

const {presence}=await import("../scripts/start_presence_surveys.mjs");
const {nativeConfig}=await import("../scripts/native_harness.mjs");
const {selectedHarness}=await import("../scripts/native_harness.mjs");
assert.equal(selectedHarness([],{}),"dsh");
assert.equal(selectedHarness([],{SURVEY_HARNESS:"native"}),"native");
assert.equal(selectedHarness(["--harness","codex"],{SURVEY_HARNESS:"native"}),"codex");
assert.throws(()=>selectedHarness(["--fixture","success"],{}));
assert.throws(()=>selectedHarness(["--harness","unknown"],{}));
await presence(["--harness","native"],async (fleet,argv)=>{
  assert.deepEqual(nativeConfig(argv,{},fleet).ports,[3014]);
},assert.fail);
await presence(["--harness","dsh"],assert.fail,async argv=>{
  assert.deepEqual(argv,["--single","3014","--harness","dsh"]);
});

const {withOwners}=await import("../scripts/controller_owner.mjs");
const {logs}=await import("./lib/isolated_data.mjs");
const ownership={dir:logs,list:()=>[]};
await withOwners([3014],async()=>{
  await assert.rejects(withOwners([3013,3014],assert.fail,ownership),/owns/);
  await withOwners([3013],async()=>{},ownership);
  const {deployAgent,FLEET}=await import("../scripts/fleet_registry.mjs");
  const result=await deployAgent(FLEET[1],ROOT,{ownership,bootstrap:assert.fail});
  assert.match(result.error,/owns/);
},ownership);
await assert.rejects(withOwners([3013],assert.fail,{dir:logs,list:()=>[{port:"3013",name:"survey_driver"}]}),/Existing controller/);
await withOwners([3013,3014],async()=>{},ownership);
