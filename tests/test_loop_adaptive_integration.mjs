import { describe, it } from "node:test";
import assert from "node:assert";

describe("loop adaptive integration", () => {
  it("uses waitForSettlement before first harvest", async () => {
    const { getLoopConfig } = await import("../scripts/autonomous_survey_loop.mjs");
    const config = getLoopConfig();
    assert.strictEqual(config.useAdaptiveTiming, true);
    assert.strictEqual(config.maxSettlementWaitMs, 8000);
  });

  it("uses classifyPageState instead of isDashboardPage", async () => {
    const { getLoopConfig } = await import("../scripts/autonomous_survey_loop.mjs");
    const config = getLoopConfig();
    assert.strictEqual(config.useBehavioralClassifier, true);
  });
});
