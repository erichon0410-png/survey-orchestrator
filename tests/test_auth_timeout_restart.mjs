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

// Idle-timeout must not kill an agent with fresh progress (3013 was killed mid-survey at 22:58Z).
const { getLastStatusActivityMs } = await import("../scripts/fleet_supervisor.mjs");
const os = await import("node:os");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "act-"));
fs.writeFileSync(path.join(dir, "agent_3999_status.jsonl"),
  JSON.stringify({ ts: "2026-10-08T22:00:00.000Z", event: "start" }) + "\n" +
  JSON.stringify({ ts: "2026-10-08T22:50:00.000Z", event: "progress", note: "driver: fast-path handled question (No)" }) + "\n");
assert.equal(getLastStatusActivityMs(3999, { logsDir: dir }), Date.parse("2026-10-08T22:50:00.000Z"));
assert.equal(getLastStatusActivityMs(3998, { logsDir: dir }), 0);
fs.rmSync(dir, { recursive: true });
console.log("PASS idle-activity guard");
