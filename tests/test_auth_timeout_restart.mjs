import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sup = fs.readFileSync(path.join(ROOT, "scripts", "fleet_supervisor.mjs"), "utf-8");
const drv = fs.readFileSync(path.join(ROOT, "scripts", "survey_driver.mjs"), "utf-8");

console.log("Testing auth-timeout does not kill restarted/progressing agents...");
// Regression: a stale cached start time + old auth notes killed 3013 every minute mid-survey.
assert.ok(sup.includes("agentStartTimes.delete(port);\n    const runStartMs = getAgentStartTime(port);"), "start time must be re-read each tick");
assert.ok(sup.includes("entryMs < runStartMs) break;"), "auth issues before the current run must be ignored");
assert.ok(sup.includes("lastProgressMs <= lastAuthIssueMs"), "progress after the last auth issue must block termination");
// DOM-stall killer must not cut a live dsh turn at 12 minutes.
assert.ok(drv.includes("turnStartTime < 30 * 60 * 1000 && dshSessionRecentlyActive()"));
// Fast-path stuck handoff must bypass the re-entry loop and carry the look-back instruction.
assert.ok(drv.includes('fastRes.reason === "validation_unanswered"'));
assert.ok(drv.includes("LOOK BACK AT THE SURVEY PAGE AND ANALYZE WHAT IT HAS NOT COMPLETED"));
console.log("PASS test_auth_timeout_restart");
