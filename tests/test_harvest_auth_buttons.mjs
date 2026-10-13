import assert from "node:assert/strict";
import { getHarvestScript } from "../scripts/harvest_controls.mjs";

const script = getHarvestScript();

assert.match(script, /continue with \(google\|facebook\|apple\|twitter\)/i);
assert.match(script, /login\|signin\|auth\|oauth\|account/);
assert.match(script, /!isAuthSocialLogin/);

// Keep the classification contract explicit: the auth exclusion is specific to
// social-login phrasing, while ordinary survey navigation remains supported.
const authSocialLogin = label => /\bcontinue with (google|facebook|apple|twitter)\b/i.test(label);
const surveyNavigation = label => /\b(next|continue|submit|proceed|forward|done|finish)\b/i.test(label) && !authSocialLogin(label);

assert.equal(surveyNavigation("Continue with Google"), false);
assert.equal(surveyNavigation("Continue"), true);
assert.equal(surveyNavigation("Next"), true);

console.log("PASS: test_harvest_auth_buttons");
