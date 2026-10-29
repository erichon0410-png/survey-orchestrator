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

import fs, { writeSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BidiClient } from "./bidi_control.mjs";

// webSocketUrl is the W3C WebDriver BiDi negotiation capability. Do not use
// the unsupported moz:debugger option; geckodriver exposes the returned URL
// only when this standard capability is requested.
export const BIDI_SESSION_CAPABILITIES = Object.freeze({
  browserName: "firefox",
  pageLoadStrategy: "eager",
  webSocketUrl: true,
  // Session owners must use the same durable profile as the viewer; geckodriver
  // otherwise creates /tmp/rust_mozprofile* and ignores the seeded cookies.
  "moz:firefoxOptions": {
    args: ["-profile", process.env.FIREFOX_PROFILE || "/config/.config/camoufox-profile"],
  },
});

// /wd/ proxies the container's geckodriver HTTP listener on 4444.
// webdriverUrl also permits a direct http://host:4444 endpoint in tooling/tests.
export function webdriverBase(port, options = {}) {
  return (options.webdriverUrl || process.env[`WEBDRIVER_URL_${port}`] ||
    `http://${options.host || "127.0.0.1"}:${port}/wd`).replace(/\/$/, "");
}
function sessionRecordPath(port, options = {}) {
  if (options.sessionFile === null) return null;
  return options.sessionFile || path.join(process.env.SURVEY_ROOT ||
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), "logs", `bidi_session_${port}.json`);
}
function readSessionRecord(port, options) {
  const file = sessionRecordPath(port, options);
  if (!file) return null;
  try {
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    return record.port === Number(port) && record.webdriverUrl === webdriverBase(port, options) ? record : null;
  } catch { return null; }
}
function publishSession(port, session, options) {
  const file = sessionRecordPath(port, options);
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ port: Number(port), webdriverUrl: webdriverBase(port, options),
      sessionId: session.sessionId, webSocketUrl: session.webSocketUrl }), { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}
async function webdriverRequest(port, route, options = {}, init = {}) {
  const response = await (options.fetchFn || fetch)(`${webdriverBase(port, options)}${route}`, {
    ...init, method: init.method || "GET", signal: AbortSignal.timeout(options.timeoutMs || 30_000),
  });
  let payload;
  try { payload = await response.json(); }
  catch (error) {
    // Native geckodriver uses plain text for unsupported HTTP methods/routes.
    if (!response.ok) throw new Error(`geckodriver HTTP ${response.status}`);
    throw error;
  }
  if (!response.ok || payload.value?.error) {
    throw new Error(`geckodriver HTTP ${response.status}: ${payload.value?.message || payload.value?.error || JSON.stringify(payload)}`);
  }
  return payload.value;
}
export async function checkWebDriverStatus(port, options = {}) {
  const status = await webdriverRequest(port, "/status", options);
  if (typeof status?.ready !== "boolean") throw new Error("Invalid geckodriver /status response");
  return status;
}
function sessionDetails(value) {
  const sessionId = value?.sessionId || value?.id;
  const webSocketUrl = value?.capabilities?.webSocketUrl || value?.webSocketUrl;
  if (typeof sessionId !== "string" || !sessionId || typeof webSocketUrl !== "string" || !webSocketUrl) return null;
  const socket = new URL(webSocketUrl);
  if (!/^wss?:$/.test(socket.protocol)) throw new Error("BiDi WebSocket URL must use ws or wss");
  return { sessionId, webSocketUrl, created: false };
}
/** GET-only discovery. Never launch a browser from a status/read-only process. */
export async function discoverBidiSession(port, options = {}) {
  const status = options.status || await checkWebDriverStatus(port, options);
  if (status.ready) return null;
  const candidates = [];
  if (status.sessionId) candidates.push(status);
  try {
    const sessions = await webdriverRequest(port, "/sessions", options);
    if (Array.isArray(sessions)) candidates.push(...sessions);
  } catch (error) {
    // Geckodriver need not implement the legacy /sessions route.
    // Tolerate unsupported routes, not failed/auth-denied HTTP access.
    if (!/HTTP (404|405)|unknown command/.test(error.message)) throw error;
  }
  try {
    // The viewer retains ids observed in New Session responses even when native
    // geckodriver cannot list sessions. This endpoint is optional on older viewers.
    const response = await (options.fetchFn || fetch)(`${webdriverBase(port, options)}/current-session`, {
      method: "GET", signal: AbortSignal.timeout(options.timeoutMs || 30_000),
    });
    if (response.ok) {
      const current = await response.json();
      if (typeof current?.sessionId === "string" && current.sessionId) {
        return sessionDetails({ sessionId: current.sessionId,
          webSocketUrl: `ws://${options.host || "127.0.0.1"}:${port}/wd/session/${encodeURIComponent(current.sessionId)}` });
      }
    }
  } catch { /* Keep legacy discovery and the validated session record fallback. */ }
  for (const candidate of candidates) {
    const details = sessionDetails(candidate);
    if (details) return details;
    const id = candidate.sessionId || candidate.id;
    if (id) {
      try {
        const value = await webdriverRequest(port, `/session/${encodeURIComponent(id)}`, options);
        const found = sessionDetails({ sessionId: id, capabilities: value?.capabilities || value });
        if (found) return found;
      } catch {}
    }
  }
  // Independent readers use the published New Session response only after
  // verifying that exact session with a standard GET command.
  const published = readSessionRecord(port, options);
  if (published) {
    try {
      await webdriverRequest(port, `/session/${encodeURIComponent(published.sessionId)}/url`, options);
      return sessionDetails(published);
    } catch { return null; }
  }
  return null;
}
export async function deleteBidiSession(port, session, options = {}) {
  const response = await (options.fetchFn || fetch)(`${webdriverBase(port, options)}/session/${encodeURIComponent(session.sessionId)}`, {
    method: "DELETE", signal: AbortSignal.timeout(options.timeoutMs || 30_000),
  });
  if (!response.ok) throw new Error(`BiDi session deletion HTTP ${response.status}`);
  const record = readSessionRecord(port, options);
  if (record?.sessionId === session.sessionId) fs.rmSync(sessionRecordPath(port, options), { force: true });
}
/** Deployment/owning driver only: HTTP readiness -> reuse or New Session -> publish. */
export async function bootstrapBidiSession(port, options = {}) {
  const deadline = Date.now() + (options.timeoutMs || 30_000);
  let status, lastError;
  do {
    try { status = await checkWebDriverStatus(port, { ...options, timeoutMs: Math.max(1, deadline - Date.now()) }); break; }
    catch (error) { lastError = error; }
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(options.pollMs || 250, Math.max(1, deadline - Date.now()))));
  } while (Date.now() < deadline);
  if (!status) throw new Error(`geckodriver readiness timed out: ${lastError?.message || "unavailable"}`);
  if (!status.ready) {
    const existing = await discoverBidiSession(port, { ...options, status });
    if (!existing) throw new Error(`BiDi session unavailable for port ${port}; geckodriver is busy but no session can be discovered`);
    return existing;
  }
  const value = await webdriverRequest(port, "/session", options, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ capabilities: { alwaysMatch: BIDI_SESSION_CAPABILITIES } }),
  });
  try {
    const details = sessionDetails(value);
    if (!details) throw new Error("BiDi session missing sessionId or webSocketUrl");
    publishSession(port, details, options);
    return { ...details, created: true };
  } catch (error) {
    if (value?.sessionId) await deleteBidiSession(port, { sessionId: value.sessionId }, options);
    throw error;
  }
}

/** Connect to the bound browser. Only the owning driver may create a WebDriver session. */
export async function connectBidi(port, options = {}) {
  const host = options.host || "127.0.0.1";
  const fetchFn = options.fetchFn || fetch;
  const timeoutMs = options.timeoutMs || 30_000;
  let wsUrl = options.wsUrl || process.env[`BIDI_WS_URL_${port}`] || process.env.BIDI_WS_URL;
  let ownedSessionId = options.ownedSessionId || null;
  let releasePromise;
  let bidi;
  const releaseSession = () => {
    if (!ownedSessionId) return Promise.resolve();
    return releasePromise ||= (async () => {
      await deleteBidiSession(port, { sessionId: ownedSessionId }, options);
    })();
  };
  try {
    if (!wsUrl) {
      if (!options.createSession || options.discoverSession || options.persistent) {
        const existing = await discoverBidiSession(port, options);
        if (existing) {
          wsUrl = existing.webSocketUrl;
          if (options.adoptSession) ownedSessionId = existing.sessionId;
        }
        if (!wsUrl && options.createSession === false) throw new Error(`BiDi session unavailable for port ${port}; no active geckodriver session`);
      }
      if (!wsUrl) {
        const res = await fetchFn(`${webdriverBase(port, options)}/session`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ capabilities: { alwaysMatch: BIDI_SESSION_CAPABILITIES } }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const session = await res.json();
        if (!res.ok) throw new Error(`BiDi session HTTP ${res.status}: ${JSON.stringify(session)}`);
        ownedSessionId = session.value?.sessionId;
        if (typeof ownedSessionId !== "string" || !ownedSessionId) throw new Error("BiDi session missing sessionId");
        wsUrl = session.value?.capabilities?.webSocketUrl;
        if (!wsUrl) throw new Error(`BiDi session missing webSocketUrl: ${JSON.stringify(session)}`);
        publishSession(port, { sessionId: ownedSessionId, webSocketUrl: wsUrl }, options);
        // persistent: keep the geckodriver session alive after WS close (don't delete it)
        if (options.persistent) ownedSessionId = null;
      }
    }
    // geckodriver returns its container-local address; retain the session path, not its host/port.
    const returned = new URL(wsUrl);
    if (options.adoptSession && !ownedSessionId) {
      const record = readSessionRecord(port, options);
      if (record?.webSocketUrl === wsUrl) ownedSessionId = record.sessionId;
    }
    if (!/^wss?:$/.test(returned.protocol)) throw new Error("BiDi WebSocket URL must use ws or wss");
    const socketPath = returned.pathname.replace(/^\/(?:cdp|wd)(?=\/)/, "");
    wsUrl = `${returned.protocol}//${host}:${port}/cdp${socketPath}${returned.search}`;
    bidi = (options.clientFactory || (config => new BidiClient(config)))({ wsUrl, timeoutMs });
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
  fetchFn, webdriverUrl, sessionFile,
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
    return await withBidiClient(port, { host, timeoutMs, bidi, wsUrl, clientFactory, fetchFn, webdriverUrl, sessionFile, createSession: false }, async client => {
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
