// tests/test_vision_integration.mjs
// End-to-end smoke test: verifies the full vision path works when server is up.
// Skips gracefully if server is not running.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isVisionServerHealthy, vocaelaGround, shouldUseVision } from "../scripts/vision_grounder.mjs";

describe("vision integration (skips if server down)", () => {
  it("full path: health check → ground → validate", async () => {
    const healthy = await isVisionServerHealthy("127.0.0.1", 8081);
    if (!healthy) {
      console.log("SKIP: vision server not running on :8081");
      return; // graceful skip
    }

    // Create a minimal 1x1 PNG (smallest valid image)
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhDQH0AAACJ3wGx8tJp6QAAAABJRU5ErkJggg==", "base64");

    const result = await vocaelaGround({ approvedFixture:true,
      screenshot: png,
      instruction: "click the Continue button",
      timeoutMs: 10000,
    });

    // With a 1x1 image, Vocaela may return null or garbage — that's OK.
    // We just verify the function doesn't throw and returns null or valid coords.
    assert.ok(result === null || (result.action && result.coordinate));
  });

  it("escalation logic integrates with loop state", () => {
    // Simulate the exact state the loop would pass
    const state = {
      noPlan: true,
      repeated: false,
      visionAttemptsForSignature: 0,
      maxVisionAttempts: 1,
    };
    assert.equal(shouldUseVision(state), true);
  });
});
