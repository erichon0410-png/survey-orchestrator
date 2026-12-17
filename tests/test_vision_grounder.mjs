// tests/test_vision_grounder.mjs
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { vocaelaGround, isVisionServerHealthy, shouldUseVision } from "../scripts/vision_grounder.mjs";

describe("vision_grounder", () => {
  it("isVisionServerHealthy returns true when server responds", async () => {
    const http = await import("node:http");
    const srv = http.createServer((req, res) => {
      if (req.url === "/health") { res.writeHead(200); res.end('{"status":"ok"}'); }
      else { res.writeHead(404); res.end(); }
    });
    await new Promise(r => srv.listen(8081, r));

    const healthy = await isVisionServerHealthy("127.0.0.1", 8081);
    assert.equal(healthy, true);
    srv.close();
  });

  it("isVisionServerHealthy returns false when server is down", async () => {
    const healthy = await isVisionServerHealthy("127.0.0.1", 9999);
    assert.equal(healthy, false);
  });

  it("vocaelaGround returns null on timeout", async () => {
    const result = await vocaelaGround({ approvedFixture:true,
      screenshot: Buffer.from("fake"),
      instruction: "click the Continue button",
      host: "127.0.0.1",
      port: 9999,
      timeoutMs: 500,
    });
    assert.equal(result, null);
  });

  it("vocaelaGround validates coordinate range (valid)", async () => {
    const http = await import("node:http");
    const srv = http.createServer((req, res) => {
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, {"Content-Type": "application/json"});
        res.end(JSON.stringify({
          choices: [{ message: { content: '{"action":"click","coordinate":[0.5,0.8]}' } }]
        }));
      } else if (req.url === "/health") {
        res.writeHead(200); res.end('{"status":"ok"}');
      } else { res.writeHead(404); res.end(); }
    });
    await new Promise(r => srv.listen(8081, r));

    const result = await vocaelaGround({ approvedFixture:true,
      screenshot: Buffer.from("fake"),
      instruction: "click the Continue button",
      host: "127.0.0.1",
      port: 8081,
      timeoutMs: 5000,
    });
    assert.equal(result.action, "click");
    assert.equal(result.coordinate[0], 0.5);
    assert.equal(result.coordinate[1], 0.8);
    srv.close();
  });

  it("vocaelaGround returns null for out-of-range coordinates", async () => {
    const http = await import("node:http");
    const srv = http.createServer((req, res) => {
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, {"Content-Type": "application/json"});
        res.end(JSON.stringify({
          choices: [{ message: { content: '{"action":"click","coordinate":[1.5,-0.3]}' } }]
        }));
      } else if (req.url === "/health") {
        res.writeHead(200); res.end('{"status":"ok"}');
      } else { res.writeHead(404); res.end(); }
    });
    await new Promise(r => srv.listen(8081, r));

    const result = await vocaelaGround({ approvedFixture:true,
      screenshot: Buffer.from("fake"),
      instruction: "click the Continue button",
      host: "127.0.0.1",
      port: 8081,
      timeoutMs: 5000,
    });
    assert.equal(result, null);
    srv.close();
  });

  it("shouldUseVision returns true when noPlan", () => {
    assert.equal(shouldUseVision({ noPlan: true, repeated: false, visionAttemptsForSignature: 0, maxVisionAttempts: 1 }), true);
  });

  it("shouldUseVision returns true when repeated and budget not exhausted", () => {
    assert.equal(shouldUseVision({ noPlan: false, repeated: true, visionAttemptsForSignature: 0, maxVisionAttempts: 1 }), true);
  });

  it("shouldUseVision returns false when not repeated and noPlan is false", () => {
    assert.equal(shouldUseVision({ noPlan: false, repeated: false, visionAttemptsForSignature: 0, maxVisionAttempts: 1 }), false);
  });

  it("shouldUseVision returns false when budget exhausted and noPlan is false", () => {
    assert.equal(shouldUseVision({ noPlan: false, repeated: true, visionAttemptsForSignature: 1, maxVisionAttempts: 1 }), false);
  });
});
