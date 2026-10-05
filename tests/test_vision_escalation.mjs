// tests/test_vision_escalation.mjs
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { shouldUseVision } from "../scripts/vision_grounder.mjs";

describe("vision escalation logic", () => {
  it("returns true when noPlan is true", () => {
    const state = {
      noPlan: true,
      repeated: false,
      visionAttemptsForSignature: 0,
      maxVisionAttempts: 1,
    };
    assert.equal(shouldUseVision(state), true);
  });

  it("returns true when repeated and vision not yet tried", () => {
    const state = {
      noPlan: false,
      repeated: true,
      visionAttemptsForSignature: 0,
      maxVisionAttempts: 1,
    };
    assert.equal(shouldUseVision(state), true);
  });

  it("returns false when noPlan is false and not repeated", () => {
    const state = {
      noPlan: false,
      repeated: false,
      visionAttemptsForSignature: 0,
      maxVisionAttempts: 1,
    };
    assert.equal(shouldUseVision(state), false);
  });

  it("returns false when vision budget exhausted", () => {
    const state = {
      noPlan: false,
      repeated: true,
      visionAttemptsForSignature: 1,
      maxVisionAttempts: 1,
    };
    assert.equal(shouldUseVision(state), false);
  });

  it("returns true when noPlan even if budget exhausted (noPlan always fires)", () => {
    const state = {
      noPlan: true,
      repeated: true,
      visionAttemptsForSignature: 1,
      maxVisionAttempts: 1,
    };
    assert.equal(shouldUseVision(state), true);
  });
});
