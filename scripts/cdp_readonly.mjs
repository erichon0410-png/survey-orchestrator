// cdp_readonly.mjs — READ-ONLY BiDi "manual look" (legacy filename retained for callers).
//
// The survey-fleet-supervisor calls this per port to LOOK at what is actually on the
// container's screen right now, instead of trusting stored state. It is strictly read-only:
//   - bidi.screenshot(context)  (PNG of the selected page)
//   - bidi.evaluate(expression, context)  (reads title / location / body text)
// No input actions, navigation, activation, or session creation.
//
// Output (stdout): a single JSON object
//   { ok:true,  port, url, title, screenshot_b64, text, error:null }
// or
//   { ok:false, port, url:null, title:"", screenshot_b64:"", text:"", error:"<reason>" }
//
// CLI: node scripts/cdp_readonly.mjs <port> [--host 127.0.0.1] [--preferred-hosts a.com,b.com] [--max-text 6000]

import { writeSync } from "node:fs";
import { BidiClient } from "./bidi_control.mjs";

/** Connect to the bound browser. Only the owning driver may create a WebDriver session. */
export async function connectBidi(port, options = {}) {
  const host = options.host || "127.0.0.1";
  const fetchFn = options.fetchFn || fetch;
  const timeoutMs = options.timeoutMs || 30_000;
  let wsUrl = options.wsUrl || process.env[`BIDI_WS_URL_${port}`] || process.env.BIDI_WS_URL;
  let ownedSessionId = null;
  let releasePromise;
  let bidi;
  const releaseSession = () => {
    if (!ownedSessionId) return Promise.resolve();
    return releasePromise ||= (async () => {
      const res = await fetchFn(`http://${host}:${port}/wd/session/${encodeURIComponent(ownedSessionId)}`, {
        method: "DELETE", signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`BiDi session deletion HTTP ${res.status}`);
    })();
  };
  try {
    if (!wsUrl) {
      if (!options.createSession) throw new Error(`BiDi session unavailable for port ${port}; provide BIDI_WS_URL_${port} or a driver-owned bidi client`);
      const res = await fetchFn(`http://${host}:${port}/wd/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capabilities: { alwaysMatch: { browserName: "firefox", webSocketUrl: true } } }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const session = await res.json();
      if (!res.ok) throw new Error(`BiDi session HTTP ${res.status}: ${JSON.stringify(session)}`);
      ownedSessionId = session.value?.sessionId;
      if (typeof ownedSessionId !== "string" || !ownedSessionId) throw new Error("BiDi session missing sessionId");
      wsUrl = session.value?.capabilities?.webSocketUrl;
      if (!wsUrl) throw new Error(`BiDi session missing webSocketUrl: ${JSON.stringify(session)}`);
    }
    // geckodriver returns its container-local address; retain the session path, not its host/port.
    const returned = new URL(wsUrl);
    if (!/^wss?:$/.test(returned.protocol)) throw new Error("BiDi WebSocket URL must use ws or wss");
    const socketPath = returned.pathname.replace(/^\/cdp(?=\/)/, "");
    wsUrl = `${returned.protocol}//${host}:${port}/cdp${socketPath}${returned.search}`;
    bidi = (options.clientFactory || (config => new BidiClient(config)))({ wsUrl });
    const closeTransport = bidi.close.bind(bidi);
    let closePromise;
    bidi.close = () => closePromise ||= (async () => {
      try { await closeTransport(); }
      finally { await releaseSession(); }
    })();
    await bidi.connect();
    return bidi;
  } catch (error) {
    try { if (bidi) await bidi.close(); else await releaseSession(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], `${error.message}; cleanup failed: ${cleanupError.message}`); }
    throw error;
  }
}

/** Borrow the driver's connection or close a temporary read/control connection in all paths. */
export async function withBidiClient(port, options, run) {
  const bidi = options.bidi || await connectBidi(port, options);
  try { return await run(bidi); }
  finally { if (!options.bidi) await bidi.close(); }
}

export function isPageContext(target) {
  return !!target && (target.type === "page" || (!target.type && target.context != null && target.parent == null));
}

/** Titles are not present in getTree, but driver liveness/selection still requires them. */
export async function bidiPageTargets(bidi) {
  const targets = (await bidi.targets()).filter(isPageContext);
  return Promise.all(targets.map(async target => ({
    ...target, type: "page", id: target.context,
    title: target.title ?? await bidi.evaluate("document.title", target.context).catch(() => ""),
  })));
}

// Temporary adapter for the unchanged System 1/stealth APIs (Tasks 4/5).
// It never creates a CDP socket: ALL commands are dispatched through the owning BidiClient.
export function createBidiSend(bidi, context) {
  return async (method, params = {}) => {
    if (method === "Runtime.evaluate") return { result: { value: await bidi.evaluate(params.expression, context, params.awaitPromise ?? true) } };
    if (method === "Page.navigate") return bidi.navigate(params.url, context);
    if (method === "Page.bringToFront") return bidi.bidi("browsingContext.activate", { context });
    if (method === "Input.insertText") return bidi.type(params.text, context);
    if (method === "Input.dispatchMouseEvent") {
      if (params.type === "mouseMoved") return bidi.pointerMove(params.x, params.y, context);
      // The legacy helper emits press/release separately; BiDi click emits exactly one complete click.
      if (params.type === "mousePressed") return {};
      if (params.type === "mouseReleased") return bidi.click(params.x, params.y, context);
    }
    throw new Error(`Unsupported legacy runner command: ${method} ${params.type || ""}`);
  };
}

export function closeBidiTab(bidi, context) {
  return bidi.bidi("browsingContext.close", { context });
}

// A target counts as a "real page" only if it is type==="page" with an http(s) url.
// This excludes about:blank, devtools://, chrome://, workers, and browser_ui chrome pages.
function isRealHttpUrl(u) {
  const s = String(u || "");
  return /^https?:\/\//i.test(s);
}

// Score a page URL so the balance/account page ranks above transient survey machinery.
// Lower is better. This is what lets us read "current earnings" instead of a mid-survey
// or /callback "no longer available" screen.
function urlScore(u) {
  let s = 0;
  let path = "/";
  try {
    const W = new URL(String(u));
    path = W.pathname || "/";
  } catch {
    return 100;
  }
  if (/\/(callback|surveys|screener|livescreener|control)\b/i.test(u)) s += 2;
  if (/[?&](survey_id|access_key|tid=)/i.test(u)) s += 1;
  if (/dashboard|account|profile|earnings|balance/i.test(u)) s -= 2;
  if (path === "/") s -= 3; // logged-in home — usually where the balance is shown
  return s;
}

// Choose which page target to look at. Prefer the platform's own domain (where the account
// balance/earnings live) over third-party screener/traffic pages; within a candidate set,
// prefer the balance/account page (lowest urlScore). Fall back to the best real http(s) page
// when no preferred host is present.
export function selectPageTarget(targets, opts = {}) {
  if (!Array.isArray(targets) || targets.length === 0) return null;
  const preferredHosts = Array.isArray(opts.preferredHosts) ? opts.preferredHosts : [];
  const pages = targets.filter((t) => isPageContext(t) && isRealHttpUrl(t.url));
  if (pages.length === 0) return null;
  const best = (arr) => [...arr].sort((a, b) => urlScore(a.url) - urlScore(b.url))[0];
  for (const ph of preferredHosts) {
    const needle = String(ph).toLowerCase().trim();
    if (!needle) continue;
    const hits = pages.filter((t) => {
      try {
        return new URL(String(t.url)).hostname.toLowerCase().includes(needle);
      } catch {
        return false;
      }
    });
    if (hits.length) return best(hits);
  }
  return best(pages);
}

// Read-only BiDi round trip against one container. Never throws — always returns an object.
export async function readContainer({
  port,
  host = "127.0.0.1",
  preferredHosts = [],
  maxText = 6000,
  timeoutMs = 5000,
  bidi,
  wsUrl,
  clientFactory,
} = {}) {
  const fail = (error) => ({
    ok: false,
    port,
    url: null,
    title: "",
    screenshot_b64: "",
    text: "",
    error: String(error),
  });

  try {
    // Read-only callers NEVER bootstrap a session (that could launch a browser).
    return await withBidiClient(port, { host, timeoutMs, bidi, wsUrl, clientFactory }, async client => {
      const target = selectPageTarget(await client.targets(), { preferredHosts });
      if (!target) return fail("no real http(s) page target found");
      let screenshot_b64 = "";
      try { screenshot_b64 = await client.screenshot(target.context); } catch {}

      const maxN = Math.max(200, Number(maxText) || 6000);
      const expr = `(function(){try{var t=(document.body&&document.body.innerText)||"";return {title:document.title||"",url:location.href||"",text:t.slice(0,${maxN})};}catch(e){return {title:(document.title||""),url:(location.href||""),text:"",error:String(e)};}})()`;
      let page = {};
      try { page = await client.evaluate(expr, target.context); } catch {}
      return {
        ok: true, port, url: page?.url || target.url, title: page?.title || "",
        screenshot_b64, text: String(page?.text || ""), error: null,
      };
    });
  } catch (error) {
    return fail(`BiDi read failed: ${error.message || error}`);
  }
}

// --- CLI entry point ---------------------------------------------------------------
const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const args = process.argv.slice(2);
  const arg = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
  };
  const port = Number(args[0]) || Number(process.argv[2]) || 3014;
  const host = arg("--host", "127.0.0.1");
  const preferredHosts = (arg("--preferred-hosts", "") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const maxText = Number(arg("--max-text", "6000")) || 6000;

  const out = await readContainer({ port, host, preferredHosts, maxText });
  // Synchronous write so a large base64 payload is fully flushed before exit.
  // (process.stdout to a pipe is async; an immediate process.exit truncated the tail.)
  const s = JSON.stringify(out) + "\n";
  try {
    writeSync(1, s);
  } catch {
    process.stdout.write(s);
  }
  process.exitCode = out.ok ? 0 : 3;
}
