#!/usr/bin/env node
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

// [Test 1] Verify stop_fleet.mjs TARGET_PATTERNS includes autonomous_survey_loop.mjs
console.log("\n[Test 1] Verifying stop_fleet.mjs TARGET_PATTERNS contains autonomous_survey_loop.mjs...");
{
  const stopFleetModule = await import("../scripts/stop_fleet.mjs");
  assert.ok(Array.isArray(stopFleetModule.TARGET_PATTERNS), "TARGET_PATTERNS must be exported as an array");
  
  const matchesAutonomousLoop = stopFleetModule.TARGET_PATTERNS.some((pat) =>
    pat.test("node scripts/autonomous_survey_loop.mjs 3014")
  );
  assert.strictEqual(
    matchesAutonomousLoop,
    true,
    "TARGET_PATTERNS must match 'node scripts/autonomous_survey_loop.mjs 3014'"
  );
  
  const matchesSupervisor = stopFleetModule.TARGET_PATTERNS.some((pat) =>
    pat.test("node scripts/fleet_supervisor.mjs")
  );
  assert.strictEqual(matchesSupervisor, true, "TARGET_PATTERNS must match fleet_supervisor.mjs");

  const matchesDriver = stopFleetModule.TARGET_PATTERNS.some((pat) =>
    pat.test("node scripts/survey_driver.mjs 3014")
  );
  assert.strictEqual(matchesDriver, true, "TARGET_PATTERNS must match survey_driver.mjs");

  console.log("  ✓ stop_fleet.mjs TARGET_PATTERNS cleanly covers autonomous_survey_loop.mjs, supervisor, and drivers");
}

// [Test 2] Verify getFleetProcesses matches autonomous_survey_loop process
console.log("\n[Test 2] Verifying getFleetProcesses filters and detects autonomous loop...");
{
  const { getFleetProcesses } = await import("../scripts/stop_fleet.mjs");
  assert.strictEqual(typeof getFleetProcesses, "function", "getFleetProcesses must be an exported function");

  const mockPsOutput = [
    "  101     1 /sbin/init",
    "  552     1 /usr/bin/containerd",
    " 1234  1000 node /home/erich/workspace/survey-orchestrator/scripts/autonomous_survey_loop.mjs 3014",
    " 1235  1000 node /home/erich/workspace/survey-orchestrator/scripts/fleet_supervisor.mjs",
    " 9999  1000 /usr/bin/bash -c ls -la"
  ].join("\n");

  const matches = getFleetProcesses({ psOutput: mockPsOutput, currentPid: 99999 });
  const pids = matches.map((m) => m.pid);
  assert.ok(pids.includes(1234), "Must detect PID 1234 (autonomous_survey_loop.mjs)");
  assert.ok(pids.includes(1235), "Must detect PID 1235 (fleet_supervisor.mjs)");
  assert.ok(!pids.includes(101), "Must NOT match /sbin/init");
  assert.ok(!pids.includes(9999), "Must NOT match unrelated bash process");
  console.log("  ✓ getFleetProcesses correctly identifies autonomous survey loop and supervisor processes");
}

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
  console.log("  ✓ isPortAlive successfully recognizes autonomous_survey_loop.mjs and avoids duplicate drivers");
}

// [Test 4] Verify start_presence_surveys.mjs targets active ports and autonomous loop
console.log("\n[Test 4] Verifying start_presence_surveys.mjs configuration and safety bounds...");
{
  const scriptContent = fs.readFileSync(path.join(ROOT, "scripts/start_presence_surveys.mjs"), "utf8");
  assert.ok(
    scriptContent.includes("SurveyCompleter-gmail-04"),
    "start_presence_surveys.mjs must manage SurveyCompleter-gmail-04 (port 3014)"
  );
  assert.ok(
    !scriptContent.includes("SurveyCompleter-gmail-05") &&
    !scriptContent.includes("SurveyCompleter-gmail-06") &&
    !scriptContent.includes("SurveyCompleter-gmail-07"),
    "start_presence_surveys.mjs must NEVER touch unassigned containers 05, 06, 07"
  );
  assert.ok(
    scriptContent.includes("autonomous_survey_loop.mjs"),
    "start_presence_surveys.mjs must launch or ensure autonomous_survey_loop.mjs on port 3014"
  );
  console.log("  ✓ start_presence_surveys.mjs strictly isolated to active ports with autonomous loop support");
}

// [Test 5] Verify autonomous_survey_loop.mjs defaults to TARGET_SB = 5000
console.log("\n[Test 5] Verifying autonomous_survey_loop.mjs TARGET_SB default...");
{
  const loopContent = fs.readFileSync(path.join(ROOT, "scripts/autonomous_survey_loop.mjs"), "utf8");
  assert.ok(
    /TARGET_SB\s*=\s*parseInt\(process\.env\.TARGET_SB\s*\|\|\s*"5000"/.test(loopContent),
    "autonomous_survey_loop.mjs must default TARGET_SB to 5000"
  );
  console.log("  ✓ autonomous_survey_loop.mjs defaults to TARGET_SB = 5000");
}

console.log("\n================================================================");
console.log("PASS: All presence fleet control tests passed!");
console.log("================================================================");
