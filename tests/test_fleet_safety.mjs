import assert from "node:assert/strict";
import { getFleetProcesses, stopFleet } from "../scripts/stop_fleet.mjs";
import { redact } from "../scripts/redact.mjs";
import { queryUnslothSystemOne } from "../scripts/system1_decision.mjs";
import { createAutoFixer } from "../scripts/auto_fixer.mjs";

const table = [
  "node node scripts/fleet_supervisor.mjs",
  "node node scripts/autonomous_survey_loop.mjs 3014",
  "node node scripts/survey_driver.mjs --port 3013",
  "node node scripts/survey_driver.mjs --port 3016",
  "node node /another/scripts/fleet_supervisor.mjs",
  "node node scripts/fleet_supervisor.mjs",
  "bash bash -c node scripts/fleet_supervisor.mjs",
  "codex codex exec", "dsh dsh --profile headless", "node node context7",
].map((line, i) => (100001+i)+" Wed Dec 16 08:30:15 2026 "+line).join("\n");
const rows = getFleetProcesses({psOutput:table, cwdOf:pid => pid === 100006 ? "/elsewhere" : process.cwd()});
assert.deepEqual(rows.map(p => p.pid), [100001,100002,100003]);
const signals = [], calls = [];
let actual = rows;
const result = await stopFleet({timeoutMs:0, list:()=>actual, signal(pid,sig) {
  signals.push([pid,sig]);
  actual = [{...rows[0], started:"changed"}];
}, docker:args=>calls.push(args.at(-1))});
assert.ok(result.ok);
assert.deepEqual(signals, [[100001,"SIGTERM"]]);
assert.deepEqual(calls, ["SurveyCompleter-gmail-03","SurveyCompleter-gmail-04"]);
const fixer = createAutoFixer({root:process.cwd(),fleet:[3015,3016,3017].map(port=>({port})),
  probes:{isContainerRunning(){throw Error("inactive probe");}}});
assert.deepEqual((await fixer.tick([])).healthy, []);
await assert.rejects(fixer.fixPort({port:3015}), /Inactive/);
delete process.env.UNSLOTH_STUDIO_API_KEY;
await assert.rejects(queryUnslothSystemOne({},{}), /UNSLOTH_STUDIO_API_KEY/);
assert.equal(redact('{"password":"sample","user":"foo@example.invalid"}'), '{"password":"[redacted]","user":"[email]"}');
console.log("PASS fleet safety");

import {fixtureProfile, reviewFixture} from "../scripts/profile.mjs";
assert.equal(fixtureProfile.read("colour"), "blue");
assert.equal(fixtureProfile.read("eligibility"), null);
assert.throws(()=>reviewFixture([["shape","circle"],["shape","square"]]), /review/);
assert.throws(()=>reviewFixture([["diagnosis","yes"]]), /review/);
