import { describe, it } from "node:test";
import assert from "node:assert";
import { classifyLoginState } from "../scripts/autonomous_survey_loop.mjs";

describe("login_state", () => {
  it("detects login wall on landing page with sign-up card", () => {
    const r = classifyLoginState({ url: "https://www.swagbucks.com/", title: "", bodyText: "Making life a little richer Join for free! Continue with Google Continue with Apple Continue with Email" });
    assert.strictEqual(r, "login_wall");
  });

  it("detects logged-in dashboard", () => {
    const r = classifyLoginState({ url: "https://www.swagbucks.com/home", title: "My Dashboard", bodyText: "Your Surveys Start Survey $12.50" });
    assert.strictEqual(r, "logged_in");
  });
});
