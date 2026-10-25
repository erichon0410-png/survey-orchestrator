import { describe, it } from "node:test";
import assert from "node:assert";
import { classifyPageState } from "../scripts/page_state_classifier.mjs";

describe("page state integration", () => {
  it("classifies swagbucks dashboard as dashboard_return without URL check", () => {
    const harvest = { controls: [{ role: "link", label: "Take Survey" }], diagnostics: { nativeFieldCount: 0 } };
    const state = classifyPageState(harvest, { url: "https://www.swagbucks.com/surveys", title: "Surveys" });
    assert.strictEqual(state.category, "dashboard_return");
  });

  it("classifies unknown third-party dashboard identically", () => {
    const harvest = { controls: [{ role: "link", label: "Start Survey" }], diagnostics: { nativeFieldCount: 0 } };
    const state = classifyPageState(harvest, { url: "https://random-provider.com/dashboard", title: "Dashboard" });
    assert.strictEqual(state.category, "dashboard_return");
  });
});
