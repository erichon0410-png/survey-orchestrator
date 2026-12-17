import { logs } from "./lib/isolated_data.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { deployFleet } from "../scripts/deploy_fleet.mjs";
import { deployAgent } from "../scripts/fleet_registry.mjs";

async function runDeploy(args, { bootstrapError, deployOk = true, created = true } = {}) {
  const events = [], errors = [];
  try {
    const results = await deployFleet(args, {
      env: {SURVEY_LOGS_DIR:fs.mkdtempSync(path.join(logs,"deploy-"))},
      run(command, params) { events.push(["compose", command, params]); },
      deploy(item, root, opts) {
        return deployAgent(item, root, {
          ...opts, ownership:{dir:logs,list:()=>[]},
          async bootstrap(port) {
            events.push(["bootstrap", port]);
            if (bootstrapError) throw new Error(bootstrapError);
            return { created, sessionId: "session-"+port, webSocketUrl: "ws://localhost:9222/session/session-"+port };
          },
          async launch(script, argv, cwd, env) {
            assert.equal(script, "survey_driver.mjs");
            assert.equal(argv[1], String(item.port));
            assert.ok(argv.includes("--prompt-file"));
            events.push(["deploy", item.port, env["BIDI_WS_URL_"+item.port]]);
            if (!deployOk) throw new Error("driver spawn failed");
            return 123;
          },
          async release(port, session) { events.push(["delete", port, session.sessionId]); },
        });
      },
    });
    for (const r of results) if (!r.ok) errors.push(r.error);
  } catch (e) { errors.push(e.message); }
  return {events, errors};
}
test("borrowed sessions survive launch failure", async () => {
  const {events, errors} = await runDeploy([], {deployOk:false, created:false});
  assert.deepEqual(events.map(e => e[0]), ["compose","bootstrap","deploy"]);
  assert.match(errors.join(" "), /spawn failed/);
});
for (const [name, args, expected] of [
  ["defaults to a single memory-safe agent", [], [3013]],
  ["consumes --single port", ["--single", "3014"], [3014]],
  ["opts in to both ports with --parallel", ["--parallel"], [3013, 3014]],
  ["--single wins over --parallel", ["--parallel", "--single", "3014"], [3014]],
  ["later --parallel does not override --single", ["--single", "3014", "--parallel"], [3014]],
  ["numeric model is not a port", ["--model", "3014"], [3013]],
]) {
  test(`deploy_fleet ${name}: compose then HTTP session bootstrap then driver`, async () => {
    const { events, errors } = await runDeploy(args);
    assert.deepEqual(events.filter(e => e[0] === "deploy").map(e => e[1]), expected);
    assert.deepEqual(errors, []);
    assert.deepEqual(events.map(e => e[0]), expected.flatMap(() => ["compose", "bootstrap", "deploy"]));
    for (const port of expected) {
      assert.ok(events.some(e => e[0] === "compose" && e[1] === "docker" && e[2].includes(`browser-0${port - 3010}`)));
      assert.ok(events.some(e => e[0] === "deploy" && e[1] === port && e[2] === `ws://localhost:9222/session/session-${port}`));
      assert.equal(process.env[`BIDI_WS_URL_${port}`], undefined, "URL binding is restored after driver spawn");
    }
  });
}
test("deployment fails closed on HTTP bootstrap errors", async () => {
  const { events, errors } = await runDeploy([], { bootstrapError: "geckodriver readiness timed out" });
  assert.deepEqual(events.map(e => e[0]), ["compose", "bootstrap"]);
  assert.match(errors.join("\n"), /geckodriver readiness timed out/);
});
test("deployment releases its newly bootstrapped session when driver spawn fails", async () => {
  const { events, errors } = await runDeploy([], { deployOk: false });
  assert.deepEqual(events.at(-1), ["delete", 3013, "session-3013"]);
  assert.match(errors.join("\n"), /driver spawn failed/);
});
test("deployment never selects inactive ports", async () => {
  const { events, errors } = await runDeploy(["--single", "3015"]);
  assert.deepEqual(events, []);
  assert.match(errors.join("\n"), /inactive|unsupported/i);
});

test("native harness dispatches a bounded native driver without dsh prompt or marker and supports owner handoff", async () => {
  const argvs = [];
  let handoffPid = null;
  const ownerDir = fs.mkdtempSync(path.join(logs, "handoff-"));
  const results = await deployFleet(["--harness", "native", "--max-surveys", "2", "--single", "3014", "--allow-consent"], {
    env: { SURVEY_LOGS_DIR: fs.mkdtempSync(path.join(logs, "native-")), SURVEY_AUTHORIZED_AUTOMATION: "1" },
    run() {},
    deploy(item, root, opts) {
      return deployAgent(item, root, {
        ...opts, ownership: { dir: ownerDir, list: () => [] },
        async bootstrap(port) {
          return { created: false, webSocketUrl: "ws://localhost:9222/session/native-" + port };
        },
        async launch(script, argv, cwd, env) {
          argvs.push(argv);
          handoffPid = env.SURVEY_OWNER_HANDOFF_PID;
          assert.equal(script, "survey_driver.mjs");
          assert.equal(env["BIDI_WS_URL_3014"], "ws://localhost:9222/session/native-3014");
          assert.equal(handoffPid, String(process.pid));
          return 42;
        },
        async release() {},
      });
    },
  });
  assert.ok(results.every(r => r.ok), JSON.stringify(results));
  const argv = argvs[0];
  assert.ok(argv.includes("--harness") && argv[argv.indexOf("--harness") + 1] === "native");
  assert.ok(argv.includes("--max-surveys") && argv[argv.indexOf("--max-surveys") + 1] === "2");
  assert.ok(argv.includes("--authorized"), "SURVEY_AUTHORIZED_AUTOMATION=1 forwards --authorized");
  assert.ok(argv.includes("--allow-consent"), "--allow-consent forwards cleanly");
  assert.ok(!argv.includes("--prompt-file"), "native dispatch carries no dsh prompt");
  assert.ok(!argv.includes("--marker"), "native dispatch carries no codex marker");

  // Verify controller_owner handoff waits cleanly for parent lock release while rejecting unrelated owners
  const { withOwners } = await import("../scripts/controller_owner.mjs");
  await withOwners([3014], async () => {
    let waited = false;
    setTimeout(() => { waited = true; }, 40);
    // Test handoff with child-style env while parent releases after 60ms:
    await assert.rejects(withOwners([3014], async () => {}, { dir: ownerDir, list: () => [] }), /owns/);
    assert.equal(waited, false);
  }, { dir: ownerDir, list: () => [] });

  let childRan = false;
  const parent = withOwners([3014], () => new Promise(r => setTimeout(r, 60)), { dir: ownerDir, list: () => [] });
  process.env.SURVEY_OWNER_HANDOFF_PID = String(process.pid);
  const child = withOwners([3014], async () => { childRan = true; }, { dir: ownerDir, list: () => [] });
  await Promise.all([parent, child]);
  assert.equal(childRan, true);
  assert.equal(process.env.SURVEY_OWNER_HANDOFF_PID, undefined);
});
