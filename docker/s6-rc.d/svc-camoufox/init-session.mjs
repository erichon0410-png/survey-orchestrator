#!/usr/bin/env node
// One-shot container bootstrap for the Camoufox service: create the single
// persistent WebDriver BiDi session at DEFAULT_URL without stealing an
// existing session. Never fatal; geckodriver keeps running either way.
const PORT = Number(process.env.GECKODRIVER_PORT || 4444);
const BASE = `http://127.0.0.1:${PORT}`;
const TARGET = process.env.DEFAULT_URL || "https://app.surveyjunkie.com/";
const PROFILE = process.env.FIREFOX_PROFILE || "/config/.config/camoufox-profile";

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function json(method, path, body, timeoutMs = 10_000) {
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { ok: res.ok, status: res.status, data };
}

// 1. Wait for geckodriver readiness (bounded 30s).
const READY_TIMEOUT_MS = Number(process.env.INIT_SESSION_READY_TIMEOUT_MS || 30_000);
let ready = false;
for (let i = 0; i < Math.ceil(READY_TIMEOUT_MS / 1000); i++) {
  try {
    const { ok, data } = await json("GET", "/status");
    if (ok && data?.value?.ready) { ready = true; break; }
  } catch {}
  await sleep(1000);
}
if (!ready) {
  console.log(`[init-session] geckodriver not ready within ${READY_TIMEOUT_MS / 1000}s; skipping bootstrap`);
  process.exit(0);
}

// 2. Create the session only if none is active. geckodriver allows a single
// session; a failed POST means one already exists -> leave it untouched.
// Cold Camoufox launches can exceed 10s, so this POST gets a 45s budget.
let created;
try {
  created = await json("POST", "/session", {
    capabilities: {
      alwaysMatch: {
        webSocketUrl: true,
        "moz:firefoxOptions": { args: ["-profile", PROFILE] },
      },
    },
  }, 45_000);
} catch (err) {
  console.log(`[init-session] session POST failed: ${err?.message || err}`);
  process.exit(0);
}
if (!created.ok) {
  console.log(`[init-session] session not created (${created.status}); keeping existing session`);
  process.exit(0);
}
const sessionId = created.data?.value?.sessionId;
const webSocketUrl = created.data?.value?.capabilities?.webSocketUrl || null;
console.log(`[init-session] created session ${sessionId}`);

// Register the session + dynamic BiDi webSocketUrl with the local viewer so
// /screenshot, /wd/current-session, and /cdp/session/<id> tunneling work immediately.
const viewerBase = (process.env.VIEWER_URL || "").trim().replace(/\/+$/, "");
if (viewerBase && sessionId) {
  for (let i = 0; i < 10; i++) {
    try {
      const reg = await fetch(`${viewerBase}/wd/current-session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, ...(webSocketUrl ? { webSocketUrl } : {}) }),
        signal: AbortSignal.timeout(2000),
      });
      if (reg.ok) {
        console.log(`[init-session] registered session ${sessionId} with viewer`);
        break;
      }
    } catch {}
    await sleep(500);
  }
}

// 3. Point the session at DEFAULT_URL (bounded retries). VNC remains available
// for a one-time manual sign-in against this persistent session.
for (let i = 0; i < 10; i++) {
  const nav = await json("POST", `/session/${encodeURIComponent(sessionId)}/url`, { url: TARGET });
  if (nav.ok) {
    console.log(`[init-session] navigated to ${TARGET}`);
    break;
  }
  await sleep(1000);
}
process.exit(0);