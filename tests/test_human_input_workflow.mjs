import { dataRoot, reports } from "./lib/isolated_data.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { writeHumanInputRequest, scanHumanInputRequests, waitForHumanInputResponse } from "../scripts/respondent_profile.mjs";

const inbox = path.join(reports, "inbox");

test("human-input workflow: scan lists pending markers and response wait resolves operator answers", async () => {
  fs.mkdirSync(inbox, { recursive: true });
  const marker = writeHumanInputRequest({
    port: 3014,
    runId: "wf-run-1",
    reason: "consent_required",
    detail: "consent page",
    inboxDir: inbox,
  });
  assert.ok(fs.existsSync(marker));

  const scanned = scanHumanInputRequests(inbox);
  const found = scanned.find(m => m.name === path.basename(marker));
  assert.ok(found, "marker must be listed");
  assert.equal(found.port, 3014);
  assert.equal(found.run_id, "wf-run-1");
  assert.equal(found.reason, "consent_required");

  // No response yet -> null after a short timeout.
  const early = await waitForHumanInputResponse({
    port: 3014, runId: "wf-run-1", inboxDir: inbox, pollMs: 20, timeoutMs: 60,
  });
  assert.equal(early, null);

  // Operator writes the response file -> wait resolves with it, and scan skips .response.json.
  const respFile = path.join(inbox, "3014_human_input_wf-run-1.response.json");
  fs.writeFileSync(respFile, JSON.stringify({ approved: true, answers: [{ questionGroupId: "Q1", answer: { type: "text", value: "yes" } }] }));
  assert.equal(scanHumanInputRequests(inbox).some(m => m.name.endsWith(".response.json")), false, "response files must never appear as pending requests");
  const resolved = await waitForHumanInputResponse({
    port: 3014, runId: "wf-run-1", inboxDir: inbox, pollMs: 20, timeoutMs: 2000,
  });
  assert.equal(resolved.approved, true);
  assert.equal(resolved.answers.length, 1);

  // Cancellation propagates.
  const ctrl = new AbortController();
  const pending = waitForHumanInputResponse({
    port: 3014, runId: "wf-run-2", inboxDir: inbox, pollMs: 20, timeoutMs: 5000, signal: ctrl.signal,
  });
  setTimeout(() => ctrl.abort(new Error("shutdown")), 30);
  await assert.rejects(pending, /shutdown/);

  fs.unlinkSync(respFile);
  fs.unlinkSync(marker);
});
test("review: successive requests in the same run each notify once",async()=>{
  const {scanHumanInputMarkers}=await import("../scripts/fleet_supervisor.mjs");
  for(const reason of ["consent_required","unknown_information"]){
    writeHumanInputRequest({port:3014,runId:"repeat",reason,inboxDir:inbox});
    assert.deepEqual(scanHumanInputMarkers().map(m=>m.reason),[reason]);
    assert.deepEqual(scanHumanInputMarkers(),[]);
  }
});
