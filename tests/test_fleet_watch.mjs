import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { formatWatcherLine, parseWatcherArgs } from "../scripts/fleet_watch.mjs";
import { createEventHub } from "../scripts/observability_hub.mjs";
import test from "node:test";
import { BidiClient } from "../scripts/bidi_control.mjs";
import * as fleetStatus from "../scripts/fleet_status.mjs";

// In-memory transport exercises the real BiDi client without touching the live fleet.
test("fleet status probes session.status on the configured existing BiDi session", async () => {
  const calls = [];
  let closed = false;
  const handlers = {};
  const transport = {
    on(event, handler) { handlers[event] = handler; },
    send(data) {
      const message = JSON.parse(data);
      calls.push(message);
      handlers.message(JSON.stringify({
        id: message.id, type: "success", result: { ready: false, message: "Session already started" },
      }));
    },
    close() { closed = true; },
  };
  const online = await fleetStatus.checkBidiOnline(3013, {
    wsUrl: "ws://127.0.0.1:9222/session/existing",
    clientFactory(config) {
      assert.strictEqual(config.wsUrl, "ws://127.0.0.1:3013/cdp/session/existing");
      return new BidiClient({ ...config, _transport: transport });
    },
    fetchFn() { throw new Error("Status must not create or delete a WebDriver session"); },
  });
  assert.strictEqual(online, true, "ready=false still means the existing session is reachable");
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].method, "session.status");
  assert.deepStrictEqual(calls[0].params, {});
  assert.strictEqual(closed, true);
});

for (const [name, response, expected] of [
  ["ready session", { result: { ready: true } }, true],
  ["malformed status", { result: { message: "missing ready" } }, false],
  ["protocol error", { type: "error", error: "invalid session id", message: "gone" }, false],
  ["command timeout", null, false],
]) {
  test(`fleet status reports BiDi connectivity for ${name}`, async () => {
    let closed = false;
    const handlers = {};
    const transport = {
      on(event, handler) { handlers[event] = handler; },
      send(data) {
        if (response) handlers.message(JSON.stringify({ id: JSON.parse(data).id, ...response }));
      },
      close() { closed = true; },
    };
    const online = await fleetStatus.checkBidiOnline(3014, {
      wsUrl: "ws://127.0.0.1:9222/session/existing", timeoutMs: 10,
      clientFactory: config => new BidiClient({ ...config, _transport: transport }),
      fetchFn() { throw new Error("Status must not create or delete a WebDriver session"); },
    });
    assert.strictEqual(online, expected);
    assert.strictEqual(closed, true, "Temporary BiDi transport must always be closed");
  });
}

test("fleet status reports offline and closes the transport when BiDi connect fails", async () => {
  let closed = false;
  const online = await fleetStatus.checkBidiOnline(3014, {
    wsUrl: "ws://127.0.0.1:9222/session/existing",
    clientFactory: () => ({
      async connect() { throw new Error("Connection refused"); },
      async close() { closed = true; },
    }),
    fetchFn() { throw new Error("Status must not create or delete a WebDriver session"); },
  });
  assert.strictEqual(online, false);
  assert.strictEqual(closed, true);
});

console.log("Testing fleet_watch...");

// 1. Argument parsing
const args1 = parseWatcherArgs(["--port", "3015", "--errors-only"]);
assert.strictEqual(args1.port, 3015);
assert.strictEqual(args1.errorsOnly, true);
assert.strictEqual(args1.noColor, false);

const args2 = parseWatcherArgs(["--replay", "50", "--no-color"]);
assert.strictEqual(args2.replay, 50);
assert.strictEqual(args2.noColor, true);

// 2. Line formatting and filtering
const evNormal = {
  ts: "2026-09-11T04:30:00.000Z",
  source: "codex",
  port: 3015,
  event: "survey_earned",
  message: "port 3015 earned $0.15!",
};
const lineNormal = formatWatcherLine(evNormal, { noColor: true });
assert.ok(lineNormal.includes("[3015]"));
assert.ok(lineNormal.includes("port 3015 earned $0.15!"));

// Error event
const evError = {
  ts: "2026-09-11T04:30:01.000Z",
  source: "codex",
  port: 3013,
  event: "error",
  message: "element not interactable",
};
const lineError = formatWatcherLine(evError, { noColor: true });
assert.ok(lineError.includes("[3013]"));
assert.ok(lineError.includes("element not interactable"));

// 3. Filtering test
function shouldDisplay(event, options) {
  if (options.port && event.port !== options.port) return false;
  if (options.errorsOnly && event.event !== "error" && event.event !== "tech_issue") return false;
  return true;
}

assert.strictEqual(shouldDisplay(evNormal, { port: 3015 }), true);
assert.strictEqual(shouldDisplay(evNormal, { port: 3013 }), false);
assert.strictEqual(shouldDisplay(evNormal, { errorsOnly: true }), false);
assert.strictEqual(shouldDisplay(evError, { errorsOnly: true }), true);

console.log("PASS test_fleet_watch");
