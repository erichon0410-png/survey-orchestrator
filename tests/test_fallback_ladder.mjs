import { describe, it } from "node:test";
import assert from "node:assert";
import { executeFallbackLadder } from "../scripts/autonomous_survey_loop.mjs";

describe("fallback_ladder", () => {
  it("returns native controls when harvest succeeds", async () => {
    const result = await executeFallbackLadder({
      harvestResult: { controls: [{ role: "radio" }], diagnostics: { nativeFieldCount: 1 } },
      visionAvailable: false,
    });
    assert.strictEqual(result.rung, "native");
    assert.strictEqual(result.controls.length, 1);
  });

  it("escalates to adaptive re-harvest when page is loading", async () => {
    const result = await executeFallbackLadder({
      harvestResult: { controls: [], diagnostics: { nativeFieldCount: 0, readyState: "interactive" } },
      settledCheck: { settled: true },
      visionAvailable: false,
    });
    assert.strictEqual(result.rung, "adaptive_reharvest");
  });

  it("escalates to vision when no native controls and page is settled", async () => {
    const result = await executeFallbackLadder({
      harvestResult: { controls: [], diagnostics: { nativeFieldCount: 0, readyState: "complete" } },
      settledCheck: { settled: true },
      visionAvailable: true,
      visionResult: { plan: [{ action: "click", x: 100, y: 200 }] },
    });
    assert.strictEqual(result.rung, "vision");
  });

  it("reports unhandled when all rungs fail", async () => {
    const result = await executeFallbackLadder({
      harvestResult: { controls: [], diagnostics: { nativeFieldCount: 0, readyState: "complete" } },
      settledCheck: { settled: true },
      visionAvailable: false,
    });
    assert.strictEqual(result.rung, "unhandled");
  });

  it("does not invoke fast-path work after unhandled", async () => {
    let fastPathCalls = 0;
    const result = await executeFallbackLadder({
      harvestResult: { controls: [], diagnostics: { readyState: "complete" } },
      settledCheck: { settled: true }, visionAvailable: false,
      executeFastPath: async () => { fastPathCalls++; },
    });
    assert.equal(result.rung, "unhandled");
    assert.equal(fastPathCalls, 0);
  });

  it("calls the live grounder for the vision rung", async () => {
    let calls = 0;
    const result = await executeFallbackLadder({
      harvestResult: { controls: [], diagnostics: { readyState: "complete" } },
      settledCheck: { settled: true }, visionAvailable: true,
      visionGrounder: async () => { calls++; return { action: "click", coordinate: [0.2, 0.3] }; },
    });
    assert.equal(result.rung, "vision");
    assert.equal(calls, 1);
    assert.deepEqual(result.grounding.coordinate, [0.2, 0.3]);
  });
});
