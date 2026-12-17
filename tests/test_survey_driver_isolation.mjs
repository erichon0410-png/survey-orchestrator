import {logs} from "./lib/isolated_data.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { preparePrompt, buildNudgePrompt, PORT_TO_PLATFORM, pruneExcessTabs } from "../scripts/survey_driver.mjs";
import { cleanupScreenshots } from "../scripts/cleanup_screenshots.mjs";

console.log("Testing survey_driver port isolation & prompt preparation...");

// Image-baked IDs are the fallback; the runtime env is authoritative in both prompts.
const driver = await import("../scripts/survey_driver.mjs");
assert.equal(typeof driver.getBrowserInstanceId, "function", "Driver must expose getBrowserInstanceId");
const savedInstanceId = process.env.BROWSER_INSTANCE_ID;
try {
  delete process.env.BROWSER_INSTANCE_ID;
  assert.equal(driver.getBrowserInstanceId(3013), "d57902d5");
  assert.equal(driver.getBrowserInstanceId(3014), "73ac693e");
  assert.equal(driver.getBrowserInstanceId(9999), "unknown");
  process.env.BROWSER_INSTANCE_ID = "feed1234";
  assert.equal(driver.getBrowserInstanceId(3013), "feed1234");
  assert.ok(preparePrompt({ rawPrompt: "<BROWSER_INSTANCE_ID>", port: 3013 }).includes("BROWSER INSTANCE ID: feed1234"));
  assert.ok(buildNudgePrompt(3014).includes("browser instance feed1234"));
} finally {
  if (savedInstanceId === undefined) delete process.env.BROWSER_INSTANCE_ID;
  else process.env.BROWSER_INSTANCE_ID = savedInstanceId;
}

assert.deepEqual(Object.keys(PORT_TO_PLATFORM), ["3013", "3014"]);
assert.equal(PORT_TO_PLATFORM[3013], "surveyjunkie", "Port 3013 must map to surveyjunkie");
assert.equal(PORT_TO_PLATFORM[3014], "swagbucks", "Port 3014 must map to swagbucks");

// 2. Test preparePrompt for port 3013
const rawPrompt = fs.readFileSync("prompts/survey_agent_prompt.txt", "utf8");
const prepared3013 = preparePrompt({ rawPrompt, port: 3013 });

assert.ok(!prepared3013.includes("<PORT>"), "Must replace all <PORT> with 3013");
assert.ok(prepared3013.includes("driver process owns the BiDi connection for port 3013"), "Must bind BiDi ownership to port 3013");
assert.ok(prepared3013.includes("bidi.targets()"), "Must expose actual BiDi method discovery");
assert.ok(prepared3013.includes("SURVEY_BIDI_RPC_URL"), "Must expose callable driver binding");
assert.ok(!/browser_session|browser_tabs|browser_page|\/cdp\/json|new WebSocket/.test(prepared3013), "Must not advertise obsolete browser tools or raw access");
assert.ok(prepared3013.includes("=== STRICT PORT BINDING & ISOLATION (MANDATORY) ==="), "Must include strict isolation block");
assert.ok(prepared3013.includes("NEVER fetch, scan, query, or connect to port 3015"), "Must forbid connecting to 3015");
assert.ok(prepared3013.includes("Start survey"), "Must include SurveyJunkie Start survey selector");
assert.ok(prepared3013.includes("=== TAB HYGIENE & STRICT 3-TAB CEILING ==="), "Must include tab hygiene block");
assert.ok(prepared3013.includes("Maximum 3 tabs open"), "Must specify max 3 tabs ceiling");
assert.ok(!prepared3013.includes("SB reward cards"), "3013 prompt must not list Swagbucks launch selectors");

// 3. Test preparePrompt for port 3014
const prepared3014 = preparePrompt({ rawPrompt, port: 3014 });
assert.ok(prepared3014.includes("driver process owns the BiDi connection for port 3014"), "Must bind BiDi ownership to port 3014");
assert.ok(prepared3014.includes("bidi.targets()"), "Must expose actual BiDi method discovery");
assert.ok(prepared3014.includes("SURVEY_BIDI_RPC_URL"), "Must expose callable driver binding");
assert.ok(!/browser_session|browser_tabs|browser_page|\/cdp\/json|new WebSocket/.test(prepared3014), "Must not advertise obsolete browser tools or raw access");
assert.ok(prepared3014.includes("Start Survey"), "Must include Swagbucks Start Survey selector");
assert.ok(prepared3014.includes("Issue B Resolution"), "Must include Issue B resolution instructions");
assert.ok(!prepared3014.includes("or survey card"), "3014 prompt must not list SurveyJunkie launch selectors");

// 4. Test buildNudgePrompt
const nudge3013 = buildNudgePrompt(3013);
assert.ok(nudge3013.includes("Port 3013"), "Nudge must mention Port 3013");
assert.ok(nudge3013.includes("driver-owned BiDi"), "Nudge must carry the driver-owned binding");
assert.ok(!nudge3013.includes("/cdp/json"), "Nudge must not carry a legacy endpoint");
assert.ok(nudge3013.includes("NEVER connect to other ports (3014)"), "Nudge must reinforce isolation");

// 5. Test tab pruning against an in-memory BiDi transport, never the running fleet.
const { fakeBidi } = await import("./bidi_transport_fixture.mjs");
const pruneFixture = await fakeBidi({ targets: [
  { context: "dashboard", parent: null, url: "https://app.surveyjunkie.com/", children: [] },
  { context: "stale", parent: null, url: "https://partner.example/survey/old", children: [] },
  { context: "recent", parent: null, url: "https://partner.example/survey/recent", children: [] },
  { context: "latest", parent: null, url: "https://partner.example/survey/latest", children: [] },
] });
try {
  const pruneResult = await pruneExcessTabs(3013, 3, { bidi: pruneFixture.bidi });
  assert.deepEqual(pruneResult, { closed: 1, remaining: 3 });
  assert.deepEqual(pruneFixture.requests.filter(r => r.method === "browsingContext.close").map(r => r.params.context), ["stale"]);
  assert.equal(pruneFixture.closed, 0, "Must not close the driver's borrowed connection");
} finally {
  await pruneFixture.bidi.close();
}

// 6. Test cleanupScreenshots
const testTmpShot = path.join(logs, "shot_test.png");
const outsideShot = path.join(os.tmpdir(), `shot_test_${process.pid}.png`);
fs.writeFileSync(outsideShot, "sentinel", {flag:"wx"});
fs.writeFileSync(testTmpShot, "dummy-png");
let cleanRes;
try {
  cleanRes = cleanupScreenshots({ olderThanMs: 0 });
  assert.ok(fs.existsSync(outsideShot), "isolated cleanup must preserve shared temporary files");
} finally {
  fs.rmSync(outsideShot, {force:true});
}
assert.ok(!fs.existsSync(testTmpShot), "cleanupScreenshots must purge temporary shot files");
assert.ok(cleanRes.filesRemoved >= 1, "cleanupScreenshots must report at least 1 removed file");

// 7. Test loadEnvFiles
import { loadEnvFiles } from "../scripts/survey_driver.mjs";
const tmpEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), "env-test-"));
const tmpEnvPath = path.join(tmpEnvDir, ".env");
fs.writeFileSync(tmpEnvPath, `
# Test Comment
TEST_OR_KEY="sk-or-test-key-12345"
TEST_OR_EMPTY=
TEST_OR_PLAIN=unquoted_value
`);
const origCwd = process.cwd();
try {
  process.chdir(tmpEnvDir);
  delete process.env.SURVEY_ENV_FILE;
  loadEnvFiles();
  assert.equal(process.env.TEST_OR_KEY, undefined);
  process.env.SURVEY_ENV_FILE = tmpEnvPath;
  loadEnvFiles();
  assert.equal(process.env.TEST_OR_KEY, "sk-or-test-key-12345", "Must load quoted env var");
  assert.equal(process.env.TEST_OR_PLAIN, "unquoted_value", "Must load unquoted env var");
  assert.equal(process.env.TEST_OR_EMPTY, undefined, "Must skip empty env var");
} finally {
  process.chdir(origCwd);
  fs.rmSync(tmpEnvDir, { recursive: true, force: true });
}

console.log("PASS survey_driver port isolation, tab pruning, cleanup, and env loading tests passed successfully!");


const {isActiveQuestionnaire}=await import("../scripts/survey_driver.mjs");
assert.equal(isActiveQuestionnaire({url:"https://unknown.invalid/other"}),false);
const framed=await fakeBidi({targets:[
  {context:"parent",url:"about:blank",parent:null,children:[{context:"frame",parent:"parent",url:"https://fixture.invalid/q"}]},
  {context:"last",url:"https://fixture.invalid/",parent:null,children:[]},
]});
try {
  assert.equal((await pruneExcessTabs(3013,1,{bidi:framed.bidi})).remaining,2);
  assert.ok(!framed.requests.some(r=>r.method==="browsingContext.close"));
} finally {await framed.bidi.close();}
