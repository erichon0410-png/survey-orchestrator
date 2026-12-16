import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { BidiClient } from "../scripts/bidi_control.mjs";
import { withBidiSession, getPersistentBidi, evictPersistentBidi } from "../scripts/system1_runner.mjs";

class MockWebSocket extends EventEmitter {
  constructor(readyState = 1) {
    super();
    this.readyState = readyState;
    this.sent = [];
    this.closed = false;
    this.terminated = false;
    this.autoRespondTree = false;
  }
  send(data, cb) {
    const parsed = JSON.parse(data);
    this.sent.push(parsed);
    cb?.(null);
    if (parsed.method === "browsingContext.getTree" && this.autoRespondTree) {
      setTimeout(() => {
        this.emit("message", Buffer.from(JSON.stringify({
          type: "success",
          id: parsed.id,
          result: { contexts: [{ context: "ctx-1", url: "about:blank", children: [] }] }
        })));
      }, 5);
    }
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    this.emit("close", 1000, Buffer.from("close"));
  }
  terminate() {
    this.terminated = true;
    this.close();
  }
}

test("bidi timeout terminates websocket and marks client as disconnected", async () => {
  const ws = new MockWebSocket();
  const client = new BidiClient({ wsUrl: "ws://fake", _transport: ws });
  await client.connect();
  assert.equal(client._connected, true);

  await assert.rejects(
    () => client.bidi("browsingContext.getTree", {}, 50),
    /BiDi timeout: browsingContext.getTree \(50ms\)/
  );

  assert.equal(client._connected, false, "Client must be marked as disconnected after timeout");
  assert.equal(ws.terminated, true, "WebSocket must be terminated on timeout");
  assert.equal(ws.readyState, 3, "WebSocket readyState must be CLOSED");
});

test("withBidiSession evicts persistent client from cache on timeout error", async () => {
  const testPort = 3988;
  const ws1 = new MockWebSocket();
  ws1.autoRespondTree = true;
  const client1 = new BidiClient({ wsUrl: "ws://fake1", _transport: ws1 });

  // Pre-seed persistent client
  let clientCreated = 0;
  const clientFactory = () => {
    clientCreated++;
    if (clientCreated === 1) return client1;
    const ws2 = new MockWebSocket();
    ws2.autoRespondTree = true;
    return new BidiClient({ wsUrl: "ws://fake2", _transport: ws2 });
  };

  const fetchFn = async (url) => {
    const route = new URL(url).pathname;
    if (route.endsWith("/status")) {
      return { ok: true, status: 200, json: async () => ({ value: { ready: false, sessionId: "sess-1", webSocketUrl: "ws://localhost:9222/session/sess-1" } }) };
    }
    if (route.endsWith("/sessions")) {
      return { ok: true, status: 200, json: async () => ({ value: [{ sessionId: "sess-1", webSocketUrl: "ws://localhost:9222/session/sess-1" }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ value: {} }) };
  };

  // Attach client1
  const bidi1 = await getPersistentBidi(testPort, { clientFactory, fetchFn });
  assert.equal(clientCreated, 1);

  // Run withBidiSession and trigger a timeout
  await assert.rejects(async () => {
    await withBidiSession(testPort, {
      clientFactory,
      fetchFn,
      persistent: true,
      target: { context: "ctx-1", type: "page" }
    }, async (bidi) => {
      // simulate a command timeout inside the session
      await bidi.bidi("script.evaluate", {}, 30);
    });
  }, /BiDi timeout/);

  // Verify that the persistent client was evicted
  assert.equal(ws1.terminated, true);

  // Subsequent call to getPersistentBidi must create a NEW client
  const bidi2 = await getPersistentBidi(testPort, { clientFactory, fetchFn });
  assert.equal(clientCreated, 2, "A fresh client must be created after timeout eviction");
  assert.notEqual(bidi1, bidi2, "Cached dead client must not be returned");

  // Clean up
  await evictPersistentBidi(testPort);
});
