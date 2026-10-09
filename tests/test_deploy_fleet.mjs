import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const deployUrl = new URL("../scripts/deploy_fleet.mjs", import.meta.url).href;
let invocation = 0;
async function runDeploy(args, { bootstrapError, deployOk = true } = {}) {
  const events = [], errors = [];
  const originalArgv = process.argv, originalConsole = { ...console };
  globalThis.__deployFleetTest = {
    FLEET: [3013, 3014, 3015].map(port => ({ port, platform: "test", container: `test-${port}` })),
    execFileSync(command, args) { events.push(["compose", command, args]); },
    async bootstrapBidiSession(port) {
      events.push(["bootstrap", Number(port)]);
      if (bootstrapError) throw new Error(bootstrapError);
      return { created: true, sessionId: `session-${port}`, webSocketUrl: `ws://localhost:9222/session/session-${port}` };
    },
    async deployAgent(item) {
      events.push(["deploy", item.port, process.env[`BIDI_WS_URL_${item.port}`]]);
      return { ok: deployOk, pid: 123, error: "driver spawn failed" };
    },
    async deleteBidiSession(port, session) { events.push(["delete", Number(port), session.sessionId]); },
  };
  process.argv = [process.execPath, new URL(deployUrl).pathname, ...args];
  console.log = () => {};
  console.warn = console.error = (...values) => errors.push(values.join(" "));
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(deployUrl)) {
        if (specifier === "node:child_process") return { url: "deploy-test:process", shortCircuit: true };
        if (specifier === "./cdp_readonly.mjs") return { url: "deploy-test:bidi", shortCircuit: true };
        if (specifier.endsWith("orchestrator.js")) return { url: `deploy-test:orchestrator?test=${invocation}`, shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      const sources = {
        "deploy-test:process": `export const execSync = () => "already-running"; export const execFileSync = (...args) => globalThis.__deployFleetTest.execFileSync(...args); export const spawn = () => { throw new Error("Test must not spawn a process"); };`,
        "deploy-test:orchestrator": `export const { FLEET, deployAgent } = globalThis.__deployFleetTest;`,
        "deploy-test:bidi": `export const withBidiClient = async () => { throw new Error("Old WebSocket-only bootstrap requires an existing session"); }; export const bootstrapBidiSession = (...args) => globalThis.__deployFleetTest.bootstrapBidiSession(...args); export const deleteBidiSession = (...args) => globalThis.__deployFleetTest.deleteBidiSession(...args);`,
      };
      const source = sources[url.split("?")[0]];
      return source ? { format: "module", source, shortCircuit: true } : next(url, context);
    },
  });
  try { await import(`${deployUrl}?test=${++invocation}`); }
  finally {
    hooks.deregister(); process.argv = originalArgv; Object.assign(console, originalConsole);
    delete globalThis.__deployFleetTest;
  }
  return { events, errors };
}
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
