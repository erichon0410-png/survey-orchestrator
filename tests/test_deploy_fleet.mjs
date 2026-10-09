import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { EventEmitter } from "node:events";
import { BidiClient } from "../scripts/bidi_control.mjs";
import { withBidiClient } from "../scripts/cdp_readonly.mjs";

const deployUrl = new URL("../scripts/deploy_fleet.mjs", import.meta.url).href;
let invocation = 0;

// Execute the actual CLI module, but intercept every process-spawning import.
// No test may deploy an agent, start a relay, or contact the live fleet.
async function runDeploy(args, { status = { ready: false, message: "Session already running" }, protocolError, disconnected = false } = {}) {
  const events = [];
  const errors = [];
  const originalArgv = process.argv;
  const originalConsole = { ...console };
  const state = {
    FLEET: [3013, 3014, 3015, 3016, 3017].map(port => ({ port, platform: "test", container: `test-${port}` })),
    async deployAgent(item) {
      events.push(["deploy", item.port]);
      return { ok: true, pid: 123 };
    },
    async withBidiClient(port, options, run) {
      return withBidiClient(port, {
        ...options,
        wsUrl: "ws://localhost:9222/session/existing",
        clientFactory() {
          events.push(["connect", Number(port)]);
          const transport = new EventEmitter();
          if (disconnected) transport.readyState = 3;
          transport.send = data => {
            const request = JSON.parse(data);
            events.push(["probe", Number(port), request.method, request.params]);
            transport.emit("message", JSON.stringify(protocolError
              ? { id: request.id, type: "error", error: "unknown error", message: protocolError }
              : { id: request.id, type: "success", result: status }));
          };
          transport.close = () => events.push(["close", Number(port)]);
          return new BidiClient({ wsUrl: "ws://fake", _transport: transport });
        },
      }, run);
    },
  };
  globalThis.__deployFleetTest = state;
  process.argv = [process.execPath, new URL(deployUrl).pathname, ...args];
  console.log = () => {};
  console.warn = (...values) => errors.push(values.join(" "));
  console.error = (...values) => errors.push(values.join(" "));
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(deployUrl)) {
        if (specifier === "node:child_process") return { url: "deploy-test:process", shortCircuit: true };
        if (specifier === "./cdp_readonly.mjs") return { url: "deploy-test:bidi", shortCircuit: true };
        if (specifier.endsWith("orchestrator.js")) return { url: `deploy-test:orchestrator?test=${invocation}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const sources = {
        "deploy-test:process": `export const execSync = () => "already-running"; export const spawn = () => { throw new Error("Test must not spawn a process"); };`,
        "deploy-test:orchestrator": `export const { FLEET, deployAgent } = globalThis.__deployFleetTest;`,
        "deploy-test:bidi": `export const withBidiClient = (...args) => globalThis.__deployFleetTest.withBidiClient(...args);`,
      };
      const source = sources[url.split("?")[0]];
      if (source) return { format: "module", source, shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  try {
    await import(`${deployUrl}?test=${++invocation}`);
  } finally {
    hooks.deregister();
    process.argv = originalArgv;
    Object.assign(console, originalConsole);
    delete globalThis.__deployFleetTest;
  }
  return { events, errors };
}

for (const [name, args, expected] of [
  ["defaults to a single memory-safe agent", [], [3013]],
  ["consumes the separate --single port argument", ["--single", "3014"], [3014]],
  ["deploys both active ports only with --parallel", ["--parallel"], [3013, 3014]],
  ["--single takes precedence over earlier --parallel", ["--parallel", "--single", "3014"], [3014]],
  ["--single takes precedence over later --parallel", ["--single", "3014", "--parallel"], [3014]],
  ["numeric model arguments are not deployment ports", ["--model", "3014"], [3013]],
]) {
  test(`deploy_fleet ${name}`, async () => {
    const { events, errors } = await runDeploy(args);
    assert.deepEqual(events.filter(event => event[0] === "deploy").map(event => event[1]), expected);
    assert.deepEqual(errors, []);
    for (const port of expected) {
      assert.deepEqual(events.filter(event => event[1] === port), [
        ["connect", port],
        ["probe", port, "session.status", {}],
        ["close", port],
        ["deploy", port],
      ]);
    }
  });
}

test("deploy_fleet skips deployment and closes transport on BiDi protocol errors", async () => {
  const { events, errors } = await runDeploy(["--single", "3013"], { protocolError: "readiness probe failed" });
  assert.deepEqual(events.map(event => event[0]), ["connect", "probe", "close"]);
  assert.match(errors.join("\n"), /readiness probe failed/);
});

test("deploy_fleet skips deployment when BiDi connection fails", async () => {
  const { events, errors } = await runDeploy([], { disconnected: true });
  assert.deepEqual(events.map(event => event[0]), ["connect", "close"]);
  assert.match(errors.join("\n"), /WebSocket closed before connect/);
});

test("deploy_fleet rejects malformed session.status responses", async () => {
  const { events, errors } = await runDeploy([], { status: {} });
  assert.deepEqual(events.map(event => event[0]), ["connect", "probe", "close"]);
  assert.match(errors.join("\n"), /Invalid BiDi session.status response/);
});
