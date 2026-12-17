import assert from "node:assert/strict";
import vm from "node:vm";
import { isRewardPortalHost, PORT_ALLOWED_HOST } from "../scripts/platform_lock.mjs";
import { SCAN_EXPR } from "../scripts/system1_runner.mjs";
import { isDashboardPage } from "../scripts/dashboard_launcher.mjs";

assert.equal(PORT_ALLOWED_HOST[3013], "surveyjunkie.com");
assert.equal(PORT_ALLOWED_HOST[3014], "swagbucks.com");
for (const url of ["https://www.swagbucks.com/surveys", "https://app.surveyjunkie.com/"]) {
  assert.equal(isDashboardPage({ url }), true);
  assert.equal(isRewardPortalHost(new URL(url).hostname), true);
}
assert.equal(isRewardPortalHost("swagbucks.com.example.org"), false);

// 4. validation scan ignores document.title / headings, still reports real messages
{
  const mkEl = (text, { matchesNot = false, inHeading = false } = {}) => ({
    innerText: text,
    getBoundingClientRect: () => ({ width: 10, height: 10 }),
    matches: () => matchesNot,
    closest: () => (inHeading ? {} : null),
  });
  const run = (els, title) => {
    const ctx = {
      document: {
        title,
        body: { innerText: "hello" },
        querySelectorAll: (sel) => (sel.startsWith("[role=alert]") ? els : []),
      },
      getComputedStyle: () => ({ visibility: "visible", display: "block" }),
      location: { href: "https://x.test/" },
    };
    return vm.runInNewContext(SCAN_EXPR, ctx);
  };
  const T = "Make Money Online with Paid Surveys | Swagbucks";
  assert.equal(JSON.stringify(run([mkEl(T)], T).errors), JSON.stringify([]), "text equal to title is not an error");
  assert.equal(JSON.stringify(run([mkEl("Some Heading", { matchesNot: true })], T).errors), JSON.stringify([]), "headings are not errors");
  assert.equal(JSON.stringify(run([mkEl("Nav-ish", { inHeading: true })], T).errors), JSON.stringify([]));
  assert.equal(JSON.stringify(run([mkEl("Please select an answer")], T).errors), JSON.stringify(["Please select an answer"]));
}
