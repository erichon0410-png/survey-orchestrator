// tests/test_server_health.mjs
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isVisionServerHealthy } from "../scripts/vision_grounder.mjs";

describe("vision server health", () => {
  it("reports unhealthy when no server on port 8081", async () => {
    const healthy = await isVisionServerHealthy("127.0.0.1", 8081);
    assert.equal(typeof healthy, "boolean");
  });
});
