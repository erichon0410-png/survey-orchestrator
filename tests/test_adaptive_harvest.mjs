import { describe, it } from "node:test";
import assert from "node:assert";
import { getSettledScript, isPageSettled, waitForSettlement } from "../scripts/adaptive_harvest.mjs";

describe("adaptive_harvest", () => {
  it("returns a script that installs MutationObserver and reports stability", () => {
    const script = getSettledScript();
    assert.ok(script.includes("MutationObserver"));
    assert.ok(script.includes("settled"));
  });

  it("classifies page as settled when no mutations in window", () => {
    const result = isPageSettled({ lastMutationTime: Date.now() - 5000, thresholdMs: 1000 });
    assert.strictEqual(result.settled, true);
  });

  it("classifies page as NOT settled when recent mutation", () => {
    const result = isPageSettled({ lastMutationTime: Date.now() - 100, thresholdMs: 1000 });
    assert.strictEqual(result.settled, false);
  });

  it("returns context_lost when polling evaluation fails", async () => {
    let calls = 0;
    const result = await waitForSettlement({ evaluate: async () => {
      calls++;
      if (calls === 2) throw new Error("context destroyed");
      return calls === 1 ? { installed: true } : false;
    }, contextId: "frame", maxWaitMs: 100 });
    assert.equal(result.settled, false);
    assert.equal(result.reason, "context_lost");
  });

  it("counts observer installation inside the hard deadline", async () => {
    const result = await waitForSettlement({ evaluate: async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
      return { installed: true };
    }, contextId: "frame", maxWaitMs: 10 });
    assert.equal(result.settled, false);
    assert.equal(result.reason, "deadline_exhausted");
  });
});
