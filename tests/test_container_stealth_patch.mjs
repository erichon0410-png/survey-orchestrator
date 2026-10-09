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
  assert.ok(implementation.includes("stealth now applied at BiDi layer"));
  assert.ok(!implementation.includes("execSync"));
  const logs = [];
  t.mock.method(console, "log", (...args) => logs.push(args.join(" ")));
  assert.equal(patcher.patchContainer("not-a-real-container"), undefined);
  assert.ok(logs.some(line => line.includes("stealth now applied at BiDi layer")));
  const output = execFileSync(process.execPath, [
    new URL("../scripts/patch_container_stealth.mjs", import.meta.url).pathname,
  ], { encoding: "utf8" });
  assert.equal(output.match(/stealth now applied at BiDi layer/g)?.length, 2);
});

test("registerVirtualCursorPreload registers the shared callback for the requested context", async () => {
  assert.equal(typeof patcher.registerVirtualCursorPreload, "function");
  const calls = [];
  const response = { result: { script: "preload-03" } };
  const bidi = {
    async bidi(method, params) { calls.push({ method, params }); return response; },
    evaluate() { assert.fail("evaluate-after-navigation is not a preload"); },
  };
  assert.strictEqual(await patcher.registerVirtualCursorPreload(bidi, "tab-03"), response);
  assert.deepEqual(calls, [{
    method: "script.addPreloadScript",
    params: { functionDeclaration: getVirtualCursorScript(), contexts: ["tab-03"] },
  }]);
});

function newDocument() {
  const elements = new Map();
  const windowListeners = new Map();
  const documentListeners = new Map();
  const frames = [];
  const window = { addEventListener(name, callback) { windowListeners.set(name, callback); } };
  const document = {
    readyState: "loading",
    body: null,
    getElementById(id) { return elements.get(id); },
    createElement() {
      return {
        style: {},
        children: [],
        appendChild(child) { this.children.push(child); elements.set(child.id, child); },
      };
    },
    addEventListener(name, callback) { documentListeners.set(name, callback); },
  };
  const realm = vm.createContext({
    window, document, navigator: {},
    requestAnimationFrame(callback) { frames.push(callback); },
    setTimeout() {},
  });
  return { realm, window, document, elements, windowListeners, documentListeners, frames };
}

test("preload is callable and installs cursor and navigator overrides on each fresh document", async () => {
  assert.equal(typeof patcher.registerVirtualCursorPreload, "function");
  let source;
  await patcher.registerVirtualCursorPreload({
    async bidi(_method, params) { source = params.functionDeclaration; return {}; },
  }, "tab-03");
  // Simulate the browser invoking the registered callback for navigation,
  // popup and startup documents; no driver-side navigation/evaluate hook.
  for (const name of ["navigation", "popup", "startup"]) {
    const page = newDocument();
    const callback = vm.runInContext(`(${source})`, page.realm);
    assert.equal(typeof callback, "function", `${name}: preload must be a callable, not an IIFE`);
    assert.equal(page.window.__codex_cursor_installed, undefined, "evaluating function must not install it");
    callback();
    assert.equal(vm.runInContext("navigator.webdriver", page.realm), undefined);
    assert.equal(vm.runInContext("JSON.stringify(navigator.languages)", page.realm), '["en-US","en"]');
    assert.equal(page.elements.size, 0, "do not access body before it exists");
    assert.ok(page.documentListeners.has("DOMContentLoaded"));
    page.documentListeners.get("DOMContentLoaded")();
    assert.equal(page.frames.length, 1, "wait for body readiness");
    page.document.body = page.document.createElement("body");
    page.frames.shift()();
    const cursor = page.elements.get("codex-virtual-cursor");
    assert.ok(cursor, `${name}: missing cursor overlay`);
    assert.ok(cursor.style.cssText.includes("pointer-events: none"));
    assert.ok(cursor.innerHTML.includes("codex-cursor-ripple"));
    page.windowListeners.get("mousemove")({ clientX: 250, clientY: 175 });
    assert.equal(cursor.style.transform, "translate3d(250px, 175px, 0)");
    assert.ok(page.windowListeners.has("mousedown"));
    callback();
    assert.equal(page.document.body.children.length, 1, "preload must be idempotent");
  }
});

test("legacy CDP injection still executes the callable cursor script immediately and on new documents", async () => {
  const page = newDocument();
  page.document.readyState = "complete";
  page.document.body = page.document.createElement("body");
  let preloadSource;
  await injectVirtualCursor(async (method, params) => {
    if (method === "Page.addScriptToEvaluateOnNewDocument") {
      preloadSource = params.source;
    } else if (method === "Runtime.evaluate") {
      vm.runInContext(params.expression, page.realm);
    } else {
      assert.fail(`unexpected CDP method ${method}`);
    }
    return {};
  });
  assert.ok(page.elements.has("codex-virtual-cursor"), "immediate injection must invoke the callback");
  const navigated = newDocument();
  navigated.document.readyState = "complete";
  navigated.document.body = navigated.document.createElement("body");
  vm.runInContext(preloadSource, navigated.realm);
  assert.ok(navigated.elements.has("codex-virtual-cursor"), "CDP new-document source must also invoke it");
  assert.equal(vm.runInContext("navigator.webdriver", navigated.realm), undefined);
});

test("preload registration propagates synchronous and asynchronous BiDi errors unchanged", async () => {
  assert.equal(typeof patcher.registerVirtualCursorPreload, "function");
  const failure = new Error("script.addPreloadScript failed");
  for (const bidi of [
    { bidi() { throw failure; } },
    { async bidi() { throw failure; } },
  ]) {
    await assert.rejects(patcher.registerVirtualCursorPreload(bidi, "tab-03"), error => error === failure);
  }
});
