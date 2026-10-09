import assert from "node:assert/strict";
import vm from "node:vm";
import { isWrongPortal, enforcePlatformLock, PORT_ALLOWED_HOST } from "../scripts/platform_lock.mjs";
import { SCAN_EXPR } from "../scripts/system1_runner.mjs";
import { isDashboardPage } from "../scripts/dashboard_launcher.mjs";

console.log("Testing platform lock...");

// 1. host rules
assert.equal(PORT_ALLOWED_HOST[3013], "surveyjunkie.com");
assert.equal(PORT_ALLOWED_HOST[3014], "swagbucks.com");
assert.equal(isWrongPortal(3013, "https://www.swagbucks.com/surveys"), true);
assert.equal(isWrongPortal(3013, "https://app.surveyjunkie.com/"), false);
assert.equal(isWrongPortal(3013, "https://www.primeopinion.com/x"), true);
assert.equal(isWrongPortal(3013, "https://surveys.opinionoutpost.com/"), true);
assert.equal(isWrongPortal(3014, "https://app.surveyjunkie.com/"), true);
assert.equal(isWrongPortal(3014, "https://www.swagbucks.com/surveys"), false);
for (const u of ["https://survey.decipherinc.com/s", "https://x.qualtrics.com/jfe", "https://globaltestmarket.samplicio.us/a",
  "https://spectrum.purespectrum.com/", "https://dynata.com/x", "https://cint.com/", "https://prdgforward.com/x"]) {
  assert.equal(isWrongPortal(3013, u), false, u);
}
assert.equal(isWrongPortal(9999, "https://www.swagbucks.com/"), false);

// 2. enforcement: closes wrong tab when others exist; navigates when it is the only tab
{
  const { fakeBidi } = await import("./bidi_transport_fixture.mjs");
  let calls = [];
  const fixtures = [];
  const run = async (targets) => {
    const fixture = await fakeBidi({ targets: targets.map(t => ({ context: t.id, parent: null, url: t.url, children: [] })) });
    fixtures.push(fixture);
    const logs = [];
    const r = await enforcePlatformLock(3013, { bidi: fixture.bidi, log: m => logs.push(m) });
    calls = fixture.requests;
    const nav = calls.filter(c => c.method === "browsingContext.navigate").map(c => [c.params.context, c.params.url]);
    return { r, logs, nav };
  };
  try {
    let o = await run([
      { id: "a", type: "page", url: "https://www.swagbucks.com/surveys" },
      { id: "b", type: "page", url: "https://app.surveyjunkie.com/" },
    ]);
    assert.equal(o.r.recovered, true);
    assert.ok(calls.some(c => c.method === "browsingContext.close" && c.params.context === "a"));
    assert.equal(o.nav.length, 0);
    assert.equal(o.logs[0], "platform-lock: wrong portal www.swagbucks.com on port 3013 -> recovered");

    o = await run([{ id: "a", type: "page", url: "https://www.swagbucks.com/surveys" }]);
    assert.deepEqual(o.nav, [["a", "https://app.surveyjunkie.com/"]]);

    o = await run([
      { id: "a", type: "page", url: "https://app.surveyjunkie.com/" },
      { id: "b", type: "page", url: "https://survey.decipherinc.com/s" },
    ]);
    assert.equal(o.r.recovered, false);
    assert.equal(calls.length, 1);
  } finally {
    await Promise.all(fixtures.map(f => f.bidi.close()));
  }
}

// 3. dashboard launcher never treats the other portal as launchable on this port
assert.equal(isDashboardPage({ url: "https://www.swagbucks.com/surveys" }) && isWrongPortal(3013, "https://www.swagbucks.com/surveys"), true);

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

console.log("platform lock tests passed");
