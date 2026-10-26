import { describe, it } from "node:test";
import assert from "node:assert";
import { detectProviderBounce } from "../scripts/autonomous_survey_loop.mjs";

describe("provider_bounce", () => {
  it("detects bounce when external URL redirects to dashboard with no form", () => {
    const result = detectProviderBounce({
      originalUrl: "https://external-provider.com/survey/xyz",
      currentUrl: "https://swagbucks.com/surveys",
      harvest: { controls: [{ role: "link", label: "Start" }], diagnostics: { nativeFieldCount: 0 } },
      state: { category: "dashboard_return" },
    });
    assert.strictEqual(result.isBounce, true);
    assert.strictEqual(result.reason, "external_host_redirected_to_dashboard");
  });

  it("does NOT flag as bounce when we're still on the external host with a form", () => {
    const result = detectProviderBounce({
      originalUrl: "https://external-provider.com/survey/xyz",
      currentUrl: "https://external-provider.com/survey/xyz",
      harvest: { controls: [{ role: "radio" }], diagnostics: { nativeFieldCount: 1 } },
      state: { category: "active_questionnaire" },
    });
    assert.strictEqual(result.isBounce, false);
  });

  it("does NOT flag as bounce for same-host navigation", () => {
    const result = detectProviderBounce({
      originalUrl: "https://swagbucks.com/surveys/prescreener-v2",
      currentUrl: "https://swagbucks.com/surveys/prescreener-v2/step2",
      harvest: { controls: [{ role: "radio" }], diagnostics: { nativeFieldCount: 1 } },
      state: { category: "active_questionnaire" },
    });
    assert.strictEqual(result.isBounce, false);
  });
});
