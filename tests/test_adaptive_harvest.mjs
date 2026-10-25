import { describe, it } from "node:test";
import assert from "node:assert";
import { getSettledScript, isPageSettled } from "../scripts/adaptive_harvest.mjs";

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
});
