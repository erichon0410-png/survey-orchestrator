import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import * as patcher from "../scripts/patch_container_stealth.mjs";
import { getVirtualCursorScript, injectVirtualCursor } from "../scripts/stealth_mouse.mjs";

test("legacy background patch generator leaves Chrome extension source untouched", () => {
  for (const source of [
    "await r.cdp.send(e,'Input.dispatchMouseEvent',{type:'mouseMoved',...t,modifiers:s})",
    "await r.cdp.send(e,`Input.dispatchMouseEvent`,{type:`mouseMoved`,...t,modifiers:s})",
    "const viewportWidth = window.innerWidth; if (this instanceof Element) pushElement(this);",
  ]) {
    assert.equal(patcher.generateBackgroundPatch(source), source);
  }
});

test("patchContainer and its CLI are deprecated no-ops with no Docker operations", t => {
  // Guard before invoking the legacy implementation: the fleet is live.
  const implementation = patcher.patchContainer.toString();
  assert.ok(implementation.includes("page overrides disabled"));
  assert.ok(!implementation.includes("execSync"));
  const logs = [];
  t.mock.method(console, "log", (...args) => logs.push(args.join(" ")));
  assert.equal(patcher.patchContainer("not-a-real-container"), undefined);
  assert.ok(logs.some(line => line.includes("page overrides disabled")));
  const output = execFileSync(process.execPath, [
    new URL("../scripts/patch_container_stealth.mjs", import.meta.url).pathname,
  ], { encoding: "utf8" });
  assert.equal(output.match(/page overrides disabled/g)?.length, 2);
});

for (const transport of ["BiDi","CDP"]) test(transport+" never installs preload or overrides",async()=>{
  const fail=()=>assert.fail("Unexpected transport call");
  const client=transport==="CDP"?fail:{bidi:fail,evaluate:fail};
  await patcher.registerVirtualCursorPreload(client,"fixture");
  await injectVirtualCursor(client);
  for (const page of ["initial","navigated"]) {
    const navigator=Object.freeze({webdriver:true,languages:["fixture"]});
    const realm=vm.createContext({navigator,document:Object.freeze({title:page})});
    vm.runInContext("("+getVirtualCursorScript()+")()",realm);
    assert.equal(realm.navigator.webdriver,true);
    assert.deepEqual(realm.navigator.languages,["fixture"]);
    assert.deepEqual(Object.keys(realm),["navigator","document"]);
  }
});
