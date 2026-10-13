import assert from "node:assert/strict";
import test from "node:test";
import { getPersistentBidi } from "../scripts/system1_runner.mjs";

test("getPersistentBidi reuses an already-started BiDi session without creating another", async () => {
  const requests = [];
  const existing = {
    sessionId: "vnc-session",
    webSocketUrl: "ws://localhost:9222/session/vnc-session",
  };
  const client = {
    wsUrl: null,
    async connect() {},
    async close() {},
  };
  const fetchFn = async (url, options = {}) => {
    requests.push([url, options.method || "GET"]);
    const route = new URL(url).pathname;
    if (route.endsWith("/status")) {
      return { ok: true, status: 200, json: async () => ({ value: { ready: false, sessionId: existing.sessionId, webSocketUrl: existing.webSocketUrl } }) };
    }
    if (route.endsWith("/sessions")) {
      return { ok: true, status: 200, json: async () => [existing] };
    }
    if (route.endsWith("/session/vnc-session/url")) {
      return { ok: true, status: 200, json: async () => ({ value: "about:blank" }) };
    }
    assert.fail(`unexpected request: ${options.method || "GET"} ${route}; prior=${JSON.stringify(requests)}`);
  };

  const bidi = await getPersistentBidi(3914, {
    fetchFn,
    clientFactory: ({ wsUrl }) => {
      client.wsUrl = wsUrl;
      return client;
    },
  });

  assert.equal(bidi, client);
  assert.equal(client.wsUrl, "ws://127.0.0.1:3914/cdp/session/vnc-session");
  assert.ok(requests.some(([, method]) => method === "GET"));
  assert.equal(requests.some(([, method]) => method === "POST"), false);
});
