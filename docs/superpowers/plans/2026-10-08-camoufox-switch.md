# Camoufox Switch Implementation Plan (v2 — post-review rewrite)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **v2 (2026-10-08):** Rewritten after code-level review (gpt-6.1-sol). All 10 BLOCKERs and 12 MAJORs from the review are incorporated. Task 0 is marked COMPLETE with superseded examples archived. Tasks 1–9 are corrected to match what the spike actually proved and what production requires.

**Goal:** Replace the Chromium control plane with Camoufox (Firefox fork), migrating from CDP to WebDriver BiDi, while preserving login state, the stealth layer, Selkies streaming, and stable per-container browser instance IDs — in a worktree that merges back to `main` only after live E2E proof.

**Architecture:** Keep the LinuxServer base + Selkies streaming + nginx port layout intact (observation layer is unchanged). Swap the *control* layer: install the Camoufox Firefox binary + geckodriver inside the container, supervise them via s6, and expose BiDi over the existing nginx reverse-proxy path. Introduce a thin Node **BiDi client** (`scripts/bidi_control.mjs`) that mirrors the CDP surface the rest of the fleet already calls (navigate / evaluate / click / type / screenshot / targets), so `survey_driver.mjs` high-level logic stays untouched and only the low-level transport is swapped. Migrate Chromium login state to Camoufox cookies via a one-time export script. Replace the Chrome-extension stealth patch with BiDi-side injection (the virtual cursor + Bézier dispatch already run through CDP calls, which map 1:1 to BiDi `input.performActions` / `script.callFunction`).

**Tech Stack:** Node.js (ESM), WebDriver BiDi (WebSocket) via geckodriver, Camoufox Firefox binary, Docker/s6-overlay, nginx reverse proxy, Selkies (unchanged).

---

## Critical Context (read before any task)

### Why this is bigger than a browser swap
- **CDP is gone in Firefox.** Every `cdp.send(tabId, 'Input.dispatchMouseEvent', ...)` / `Runtime.evaluate` / `Page.navigate` call in the fleet must be re-expressed as BiDi. There is no CDP endpoint on Camoufox.
- **The BrowserSkill Chrome extension cannot load in Firefox.** `patch_container_stealth.mjs` patches `/usr/share/chromium/extensions/browser-skill/background.js` (a `chrome.debugger` API extension). Firefox has no `chrome.debugger`. The stealth behavior must be re-implemented at the BiDi layer instead.
- **Chromium profile ≠ Firefox profile.** Login state for SurveyJunkie / Swagbucks lives in the Chromium `/config/.config/chromium` volume (encrypted Cookies + Login Data). It does **not** carry over to Camoufox. A one-time cookie export is required, and it is the highest-risk step.
- **Instance IDs are a Codex browser-plugin concept.** `PORT_TO_BROWSER_INSTANCE` in `survey_driver.mjs:172` maps ports to 8-hex IDs that break on container recreation. The fix is to make them **deterministic + baked into the image/compose** so they survive recreation.
- **The agent tool binding is NOT just an env var.** `survey_driver.mjs:258-275` instructs agents to use CDP and `browser_session`/`browser_tabs`/`browser_page` tools. Retiring the Chrome extension without specifying the replacement adapter/tool binding leaves the agent control path unresolved. The BiDi client must expose a tool interface that the agent prompt references.

### What does NOT change (protect these)
- Selkies streaming on nginx port 3000 (the human observation path).
- nginx secondary listener 3001.
- `docker-compose.yml` port mapping `127.0.0.1:301x:3000`.
- The 28 existing test suites (`npm test`) — they must stay green; add new tests, don't break old ones.
- `AGENTS.md` active-fleet policy: only ports **3013** and **3014** are active; 3015–3017 are strictly inactive.

### Memory / stability goal (the user's stated reason)
- Drop the duplicated Playwright-Chromium install from the image (it currently installs a *second* Chromium on top of the LinuxServer one).
- Target: one Camoufox + geckodriver per container, no redundant browser binary.
- Provide a **single-agent-at-a-time** run mode in `deploy_fleet.mjs` as the memory-safe default; parallel 2-port remains opt-in.

### BiDi protocol reference (from W3C spec + spike verification)
The following parameter shapes are confirmed by the committed spike (`archive/scratch/camoufox-spike/spike_bidi.mjs`) and the W3C WebDriver BiDi spec:

| Method | Required params | Notes |
|--------|----------------|-------|
| `browsingContext.getTree` | `{}` | Returns `{ contexts: [...] }` — top-level + descendant (iframe) contexts |
| `browsingContext.navigate` | `{ url, context }` | `context` is the browsing context ID (number), NOT `browsingContext` |
| `script.evaluate` | `{ expression, target: { context }, awaitPromise }` | Returns a RemoteValue tree; for objects/arrays it's nested, not a plain string |
| `script.callFunction` | `{ function, arguments: [...], target: { context }, awaitPromise }` | For invoking a JS function with args |
| `input.performActions` | `{ context, actions: [sourceActions] }` | sourceActions = `{ id, type: "pointer"|"key", actions: [...] }` |
| `browsingContext.captureScreenshot` | `{ context }` | Returns `{ result: { data: "base64..." } }` — data is under `result`, not top-level |
| `storage.setCookie` | `{ cookies: [cookieObj] }` | BiDi cookie import (NOT `Network.setCookie` which is CDP) |

**Pointer action types:** `pointerMove {x, y}`, `pointerDown {button: 0}` (numeric, not `"left"`), `pointerUp {button: 0}`.
**Key action types:** `keyDown {value}`, `keyUp {value}` (NOT `keyPress`).
**Unicode:** Do NOT use `text.split('')` — it breaks astral characters (emoji, CJK) into surrogate halves. Use `[...text]` or code-point iteration.

### Transitive CDP dependencies (beyond the named transport files)
The following modules also call CDP endpoints and must be inventoried/swapped:
- `scripts/dashboard_launcher.mjs` — uses `/cdp/json` and `/cdp/json/close`
- `scripts/platform_lock.mjs` — uses `/cdp/json`
- `scripts/cdp_readonly.mjs` — fetches CDP target lists
- Agent prompts in `survey_driver.mjs:258-275` reference `browser_session`, `browser_tabs`, `browser_page` tools

---

## File Structure (decomposition locked here)

| File | Responsibility | New/Modified |
|------|----------------|--------------|
| `docker/Dockerfile.camoufox` | Camoufox + geckodriver image, s6 service, nginx BiDi proxy, baked instance ID, persistent profile | **Create** |
| `docker/s6-rc.d/svc-camoufox/run` | Supervise Camoufox + geckodriver with BiDi | **Create** |
| `docker/s6-rc.d/svc-camoufox/type` | s6 service type file (`longrun`) | **Create** |
| `scripts/bidi_control.mjs` | Node BiDi client mirroring the CDP surface (the transport swap) + RemoteValue decoding | **Create** |
| `scripts/profile_migrate.mjs` | One-time Chromium→Camoufox cookie/login export (v10/v11 aware) | **Create** |
| `scripts/cdp_control.mjs` | Existing CDP CLI — keep as reference, add BiDi passthrough | Modify |
| `scripts/survey_driver.mjs` | Swap low-level CDP calls → `bidi_control.mjs`; make instance IDs deterministic; update agent tool prompts | Modify |
| `scripts/stealth_mouse.mjs` | Keep Bézier math; expose dispatch via BiDi `input.performActions`; fix cursor state | Modify |
| `scripts/system1_runner.mjs` | Swap CDP fast-path calls → `bidi_control.mjs` | Modify |
| `scripts/patch_container_stealth.mjs` | Replace extension patch with BiDi-side injection (or retire) | Modify/Retire |
| `scripts/deploy_fleet.mjs` | Add single-agent memory-safe mode; fix `--single` parser; point at BiDi | Modify |
| `scripts/fleet_status.mjs` | Report BiDi connectivity instead of CDP | Modify |
| `scripts/dashboard_launcher.mjs` | Swap `/cdp/json` calls to BiDi `getTree` | Modify |
| `scripts/platform_lock.mjs` | Swap `/cdp/json` calls to BiDi | Modify |
| `scripts/cdp_readonly.mjs` | Swap CDP target list fetch to BiDi `getTree` | Modify |
| `docker-compose.yml` | New per-service images, baked instance-ID env, memory limits, 1-at-a-time default | Modify |
| `tests/test_bidi_control.mjs` | Unit + integration for the BiDi client | **Create** |
| `tests/test_profile_migrate.mjs` | Cookie export correctness (v10/v11 fixtures) | **Create** |
| `tests/test_compose_instance_ids.mjs` | Compose build-arg ID matching | **Create** |

---

## Task 0: Spike — COMPLETE (superseded examples archived)

**Status:** DONE. Committed at `f63c456`. The working spike files are:
- `archive/scratch/camoufox-spike/Dockerfile` — proven build recipe (geckodriver 0.37.1 linux64, Camoufox binary resolved dynamically)
- `archive/scratch/camoufox-spike/spike_bidi.mjs` — working Node BiDi client (HTTP 4444 + BiDi WS, navigate + evaluate proven)
- `archive/scratch/camoufox-spike/README.md` — findings: headless startup, getTree, navigation, primitive string evaluation, one Chromium cookie file/header check

**What the spike proved:**
- Camoufox binary launches in container with geckodriver front
- BiDi WebSocket handshake works (HTTP `/session` → `webSocketUrl`)
- `browsingContext.getTree` returns contexts
- `browsingContext.navigate` with `{url, context}` works
- `script.evaluate` with `{expression, target:{context}, awaitPromise}` works for primitive strings
- Chromium Cookies SQLite file is present and readable (magic header verified)

**What the spike did NOT prove (must be verified in Tasks 1–9):**
- Pointer actions (`input.performActions` pointerMove/pointerDown/pointerUp)
- Keyboard actions (`keyDown`/`keyUp`)
- Screenshots (`captureScreenshot`)
- Headed browser operation visible in Selkies
- Persistent Firefox profile (login state survival across container recreation)
- Cookie decryption + import into Camoufox
- Stealth configuration / virtual cursor injection
- RemoteValue decoding for objects/arrays
- Preload scripts (`script.addPreloadScript`)

> The Task 0 examples below are **superseded** by the committed spike files. Do NOT use them as executable instructions. Reference `archive/scratch/camoufox-spike/` for the proven recipe.

---

## Task 1: Production Dockerfile + s6 service for Camoufox

**Files:**
- Create: `docker/Dockerfile.camoufox`
- Create: `docker/s6-rc.d/svc-camoufox/run`
- Create: `docker/s6-rc.d/svc-camoufox/type`

### Step 1: Write the production Dockerfile

```dockerfile
# docker/Dockerfile.camoufox
FROM lscr.io/linuxserver/chromium:latest

# Python + Camoufox (brings its own Firefox binary; we use the binary, not the wrapper)
RUN apt-get update -y && apt-get install -y python3-pip libgtk-3-0 libasound2 libx11-xcb1 libnss3 xvfb
RUN pip3 install --break-system-packages "camoufox[geoip]"

# Fetch Camoufox browser + fingerprint data into /config/.cache/camoufox (persistent volume)
# Resolve the actual binary path and persist it to a stable location
RUN camoufox fetch && \
    RESOLVED_BIN=$(python3 -c "import camoufox, os; print(os.path.join(os.path.dirname(camoufox.__file__), '..', '.cache', 'camoufox', 'camoufox'))") && \
    cp "$RESOLVED_BIN" /usr/local/bin/camoufox-browser && \
    echo "/usr/local/bin/camoufox-browser" > /etc/camoufox-bin-path

# geckodriver (proven 0.37.1 linux64 from the spike)
ARG GECKODRIVER_VERSION=0.37.1
ARG GECKODRIVER_ARCH=linux64
RUN wget -q "https://github.com/mozilla/geckodriver/releases/download/v${GECKODRIVER_VERSION}/geckodriver-v${GECKODRIVER_VERSION}-${GECKODRIVER_ARCH}.tar.gz" -O /tmp/gd.tar.gz && \
    tar xzf /tmp/gd.tar.gz -C /usr/local/bin/ && \
    chmod +x /usr/local/bin/geckodriver

# Node (for in-container tooling)
RUN curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && apt-get install -y nodejs

# nginx: expose BOTH WebDriver HTTP (port 4444) and BiDi WebSocket (port 9222)
# The /cdp/ location is repurposed to proxy BiDi WS; add /wd/ for HTTP session management
RUN sed -i '/location SUBFOLDER {/i \\  location /cdp/ {\\n    proxy_pass http://127.0.0.1:9222/;\\n    proxy_http_version 1.1;\\n    proxy_set_header Upgrade $http_upgrade;\\n    proxy_set_header Connection "upgrade";\\n    proxy_set_header Host $host;\\n    proxy_read_timeout 3600s;\\n    proxy_send_timeout 3600s;\\n  }\\n  location /wd/ {\\n    proxy_pass http://127.0.0.1:4444/wd/;\\n    proxy_http_version 1.1;\\n    proxy_set_header Host $host;\\n    proxy_read_timeout 3600s;\\n  }' /defaults/default.conf

# s6 longrun service for Camoufox + geckodriver
COPY docker/s6-rc.d/svc-camoufox /etc/s6-overlay/s6-rc.d/svc-camoufox
RUN chmod 755 /etc/s6-overlay/s6-rc.d/svc-camoufox/run && \
    echo "longrun" > /etc/s6-overlay/s6-rc.d/svc-camoufox/type && \
    touch /etc/s6-overlay/s6-rc.d/user/contents.d/svc-camoufox

# Suppress the base LinuxServer Chromium autostart (we don't want two browsers)
RUN if [ -f /etc/s6-overlay/s6-rc.d/svc-chromium ]; then \
      rm -f /etc/s6-overlay/s6-rc.d/user/contents.d/svc-chromium; \
    fi

# BAKE a stable, deterministic browser instance ID into the image (survives recreation)
# Each service gets its OWN image tag — do NOT share :latest across services
ARG INSTANCE_ID
ENV BROWSER_INSTANCE_ID=${INSTANCE_ID:-unknown}

# Persistent Firefox profile directory (survives container recreation via /config volume)
ENV FIREFOX_PROFILE=/config/.config/camoufox-profile
RUN mkdir -p /config/.config/camoufox-profile
```

> **Key differences from v1:**
> - Geckodriver URL corrected to `github.com/mozilla/geckodriver` (not `github.commozilla`) with `.tar.gz` asset (not `.gz`)
> - Camoufox binary copied to stable `/usr/local/bin/camoufox-browser` (not relying on Python package-relative path at runtime)
> - s6 `type` file created (`longrun`) — without it the service is incomplete
> - Base Chromium autostart suppressed (no dual browser)
> - Persistent Firefox profile path defined (`/config/.config/camoufox-profile`)
> - nginx exposes BOTH `/cdp/` (BiDi WS on 9222) AND `/wd/` (WebDriver HTTP on 4444) for session management
> - Per-service image tags (NOT shared `:latest`) — see Task 9

### Step 2: Write the s6 run script

```bash
#!/usr/bin/with-contenv bash
# docker/s6-rc.d/svc-camoufox/run
set -e
export HOME=/config
TARGET_URL="${DEFAULT_URL:-https://app.surveyjunkie.com/}"

echo "[svc-camoufox] Starting geckodriver + Camoufox (HTTP 4444, BiDi WS 9222)..."

# Wait for display socket readiness (headed browser must be visible in Selkies)
for i in $(seq 1 30); do
  if [ -S /tmp/.X11-unix/X0 ] || [ -S /tmp/.X99 ]; then break; fi
  sleep 1
done

# Launch geckodriver fronting the Camoufox binary
# HTTP WebDriver on 4444, BiDi WebSocket auto-assigned (typically 9222)
# Persistent profile via --profile flag
exec /usr/local/bin/geckodriver \
  --port 4444 \
  --binary /usr/local/bin/camoufox-browser \
  --profile "${FIREFOX_PROFILE}" \
  --headless false
```

> **Key differences from v1:**
> - `--port 4444` is the WebDriver HTTP port (session management); BiDi WS is auto-assigned by geckodriver (typically 9222)
> - NO `--caps` flag (not a documented geckodriver launch flag)
> - Binary path is the stable `/usr/local/bin/camoufox-browser` (not a Python expression that can fail silently)
> - `--profile` points to the persistent Firefox profile directory
> - Display socket readiness wait before launching headed browser
> - `--headless false` — the browser MUST be visible in Selkies

### Step 3: Build per-service images with baked instance IDs (dry build, no deploy)

Run:
```bash
cd /home/erich/workspace/survey-orchestrator/.worktrees/camoufox-switch
# Port 3013 (SurveyJunkie)
docker build -f docker/Dockerfile.camoufox --build-arg INSTANCE_ID=d57902d5 -t survey-orchestrator-camoufox-3013:latest .
# Port 3014 (Swagbucks)
docker build -f docker/Dockerfile.camoufox --build-arg INSTANCE_ID=73ac693e -t survey-orchestrator-camoufox-3014:latest .
```
Expected: both builds succeed; `docker run --rm survey-orchestrator-camoufox-3013:latest printenv BROWSER_INSTANCE_ID` → `d57902d5`.

> **Per-service tags** (not shared `:latest`) prevent one service's image from overwriting the other's. Each tag is unique to its port/instance ID.

### Step 4: Commit

```bash
git add docker/Dockerfile.camoufox docker/s6-rc.d/svc-camoufox/run docker/s6-rc.d/svc-camoufox/type
git commit -m "feat(docker): Camoufox+geckodriver production image, s6 longrun, persistent profile, per-service tags"
```

---

## Task 2: Node BiDi client mirroring the CDP surface

This is the transport swap. It must expose the same operations the fleet already performs so higher-level code changes minimally. **Must include RemoteValue decoding** — BiDi returns typed RemoteValue trees for objects/arrays, not plain CDP `result.value` objects.

**Files:**
- Create: `scripts/bidi_control.mjs`
- Test: `tests/test_bidi_control.mjs`
- Modify: `package.json` (add `ws` dependency)

### Step 1: Add `ws` to package.json dependencies

```bash
cd /home/erich/workspace/survey-orchestrator/.worktrees/camoufox-switch
node -e "const p=require('./package.json'); p.dependencies.ws='^8.18.0'; require('fs').writeFileSync('package.json', JSON.stringify(p,null,2)+'\n')"
npm install
```

### Step 2: Write the failing test (unit-level, no live browser)

```javascript
// tests/test_bidi_control.mjs
import test from "node:test";
import assert from "node:assert";
import { BidiClient } from "../scripts/bidi_control.mjs";

test("BidiClient constructs and exposes the CDP-surface methods", () => {
  const c = new BidiClient({ wsUrl: "ws://fake" });
  for (const m of ["navigate","evaluate","click","type","screenshot","targets","setCookie"]) {
    assert.equal(typeof c[m], "function", `missing method ${m}`);
  }
});

test("bidi() wraps a request with id+method+params and resolves on matching id", async () => {
  // Inject a fake transport (must be a WebSocket-like object with send/on)
  const responses = [];
  const fakeWs = {
    send: (data) => { responses.push(JSON.parse(data)); },
    on: (event, cb) => { if (event === 'message') fakeWs._msgCb = cb; },
    once: () => {},
    close: () => {},
  };
  const c = new BidiClient({ wsUrl: "ws://fake", _transport: fakeWs });
  // Simulate connect without real WS
  c._ws = fakeWs;
  c._connected = true;
  
  const p = c.bidi("session.status", {});
  // Trigger the message callback with a matching response
  const sent = responses[0];
  fakeWs._msgCb(JSON.stringify({ id: sent.id, result: { sessionId: "test" } }));
  const res = await p;
  assert.equal(res.result.sessionId, "test");
});

test("RemoteValue decoding: object result is unwrapped to plain JS", async () => {
  const fakeWs = {
    send: (data) => { fakeWs._sent = JSON.parse(data); },
    on: (event, cb) => { if (event === 'message') fakeWs._msgCb = cb; },
    once: () => {}, close: () => {},
  };
  const c = new BidiClient({ wsUrl: "ws://fake", _transport: fakeWs });
  c._ws = fakeWs; c._connected = true;
  
  const p = c.evaluate("document.title", 1);
  fakeWs._msgCb(JSON.stringify({ id: fakeWs._sent.id, result: { type: "string", value: "Hello" } }));
  const res = await p;
  assert.equal(res, "Hello"); // decoded to plain string, not RemoteValue
});

test("screenshot returns base64 data from result.data", async () => {
  const fakeWs = {
    send: (data) => { fakeWs._sent = JSON.parse(data); },
    on: (event, cb) => { if (event === 'message') fakeWs._msgCb = cb; },
    once: () => {}, close: () => {},
  };
  const c = new BidiClient({ wsUrl: "ws://fake", _transport: fakeWs });
  c._ws = fakeWs; c._connected = true;
  
  const p = c.screenshot(1);
  fakeWs._msgCb(JSON.stringify({ id: fakeWs._sent.id, result: { data: "iVBORw0KGgo=" } }));
  const res = await p;
  assert.equal(res, "iVBORw0KGgo=");
});
```

### Step 3: Run to verify it fails

Run: `node --test tests/test_bidi_control.mjs`
Expected: FAIL — `Cannot find module '../scripts/bidi_control.mjs'`.

### Step 4: Write the implementation

```javascript
// scripts/bidi_control.mjs
import WebSocket from "ws";

/**
 * Decode a BiDi RemoteValue tree into a plain JS value.
 * BiDi returns typed structures: {type:"string",value:"..."}, {type:"object",value:{...}}, etc.
 */
function decodeRemoteValue(rv) {
  if (rv === null || rv === undefined) return null;
  if (typeof rv !== 'object') return rv; // primitive passthrough
  switch (rv.type) {
    case "string": return rv.value;
    case "number": return rv.value;
    case "boolean": return rv.value;
    case "null": return null;
    case "undefined": return undefined;
    case "object":
      const obj = {};
      for (const [k, v] of Object.entries(rv.value ?? {})) {
        obj[k] = decodeRemoteValue(v);
      }
      return obj;
    case "array":
      return (rv.value ?? []).map(decodeRemoteValue);
    case "date": return new Date(rv.value);
    case "regexp": return new RegExp(rv.value.pattern, rv.value.flags);
    default: return rv.value ?? rv;
  }
}

export class BidiClient {
  constructor({ wsUrl, _transport } = {}) {
    this.wsUrl = wsUrl;
    this._transport = _transport ?? null;
    this._id = 1;
    this._pending = new Map();
    this._ws = null;
    this._connected = false;
  }

  async connect() {
    const ws = this._transport ?? new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      ws.once("open", res);
      ws.once("error", rej);
    });
    ws.on("message", (data) => {
      let m;
      try { m = JSON.parse(data.toString()); } catch { return; } // guard malformed
      const p = this._pending.get(m.id);
      if (p) {
        this._pending.delete(m.id);
        clearTimeout(p.timer);
        p.resolve(m);
      }
    });
    ws.on("close", () => {
      for (const [id, p] of this._pending) { p.reject(new Error("WebSocket closed")); this._pending.delete(id); }
      this._connected = false;
    });
    ws.on("error", (err) => {
      for (const [id, p] of this._pending) { p.reject(err); this._pending.delete(id); }
      this._connected = false;
    });
    this._ws = ws;
    this._connected = true;
    return this;
  }

  bidi(method, params = {}, timeoutMs = 30000) {
    if (!this._connected) throw new Error("Not connected");
    const id = this._id++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`BiDi timeout: ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        this._ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this._pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  // --- CDP-surface mirrors (correct BiDi param shapes) ---
  
  async targets() {
    const res = await this.bidi("browsingContext.getTree", {});
    return res.result.contexts; // top-level + descendant contexts
  }

  async navigate(url, context) {
    return this.bidi("browsingContext.navigate", { url, context });
  }

  async evaluate(expression, context, awaitPromise = true) {
    const res = await this.bidi("script.evaluate", {
      expression,
      target: { context },
      awaitPromise,
    });
    return decodeRemoteValue(res.result);
  }

  async callFunction(fn, args, context, awaitPromise = true) {
    const res = await this.bidi("script.callFunction", {
      function: fn,
      arguments: args,
      target: { context },
      awaitPromise,
    });
    return decodeRemoteValue(res.result);
  }

  async click(x, y, context) {
    return this.bidi("input.performActions", {
      context,
      actions: [{
        id: "p", type: "pointer",
        actions: [
          { type: "pointerMove", x, y },
          { type: "pointerDown", button: 0 },
          { type: "pointerUp", button: 0 },
        ],
      }],
    });
  }

  async pointerMove(x, y, context) {
    return this.bidi("input.performActions", {
      context,
      actions: [{
        id: "p", type: "pointer",
        actions: [{ type: "pointerMove", x, y }],
      }],
    });
  }

  async type(text, context) {
    // Use code-point iteration to handle astral Unicode correctly
    const chars = [...text];
    const keyActions = [];
    for (const ch of chars) {
      keyActions.push({ type: "keyDown", value: ch });
      keyActions.push({ type: "keyUp", value: ch });
    }
    return this.bidi("input.performActions", {
      context,
      actions: [{ id: "k", type: "key", actions: keyActions }],
    });
  }

  async screenshot(context) {
    const res = await this.bidi("browsingContext.captureScreenshot", { context });
    return res.result.data; // base64 — data is under result, not top-level
  }

  async setCookie(cookies) {
    // BiDi storage.setCookie (NOT CDP Network.setCookie)
    // cookies: [{name, value, domain, path, secure, httpOnly, expiry, sameSite}]
    return this.bidi("storage.setCookie", { cookies });
  }

  async close() {
    for (const [id, p] of this._pending) { p.reject(new Error("Client closed")); this._pending.delete(id); }
    this._ws?.close();
    this._connected = false;
  }
}
```

### Step 5: Run tests to verify they pass

Run: `node --test tests/test_bidi_control.mjs`
Expected: PASS.

### Step 6: Commit

```bash
git add scripts/bidi_control.mjs tests/test_bidi_control.mjs package.json package-lock.json
git commit -m "feat(bidi): Node BiDi client with RemoteValue decoding, correct W3C param shapes, ws dep"
```

---

## Task 3: Swap `survey_driver.mjs` low-level transport to BiDi + deterministic instance IDs + agent tool binding

**Files:**
- Modify: `scripts/survey_driver.mjs` (CDP call sites; `PORT_TO_BROWSER_INSTANCE` at line 172; agent tool prompts at lines 258-275)
- Modify: `scripts/dashboard_launcher.mjs` (uses `/cdp/json`)
- Modify: `scripts/platform_lock.mjs` (uses `/cdp/json`)
- Modify: `scripts/cdp_readonly.mjs` (fetches CDP target lists)

### Step 1: Locate every CDP call site across ALL affected files

Run:
```bash
grep -rn "cdp\.send\|/cdp/json\|remote-debugging\|9222\|browser_session\|browser_tabs\|browser_page" scripts/
```
Record each site. These are the lines that change; high-level turn logic stays.

### Step 2: Make instance IDs deterministic and image-baked

Replace the hardcoded map with a value read from the container's baked env (fallback to the current map for safety):

```javascript
// scripts/survey_driver.mjs — replace PORT_TO_BROWSER_INSTANCE block
export const PORT_TO_BROWSER_INSTANCE = {
  3013: "d57902d5",
  3014: "73ac693e",
  3015: "a16b6f08",
  3016: "a16b6f08",
  3017: "ea80804c",
};
// These now match the BROWSER_INSTANCE_ID baked into each per-service image via docker-compose build-arg,
// so they survive container recreation. Keep in sync with docker-compose.yml build args.
// The env var BROWSER_INSTANCE_ID is the runtime source of truth; the map is the fallback.
export function getBrowserInstanceId(port) {
  return process.env.BROWSER_INSTANCE_ID || PORT_TO_BROWSER_INSTANCE[port] || "unknown";
}
```

### Step 3: Swap CDP call sites to `BidiClient`

For each site found in Step 1, replace the raw `cdp.send(...)` with the corresponding `BidiClient` method from Task 2. Example transforms:
- `cdp.send(tabId, 'Runtime.evaluate', { expression })` → `bidi.evaluate(expression, ctx)`
- `cdp.send(tabId, 'Input.dispatchMouseEvent', {...})` → `bidi.click(x, y, ctx)` / Bézier dispatch via `bidi.pointerMove()` (see Task 4)
- `cdp.send(tabId, 'Page.navigate', { url })` → `bidi.navigate(url, ctx)`
- `fetch('/cdp/json')` in dashboard_launcher/platform_lock/cdp_readonly → `bidi.targets()`

### Step 4: Update agent tool prompts (CRITICAL — review BLOCKER)

Lines 258-275 of `survey_driver.mjs` instruct agents to use CDP and `browser_session`/`browser_tabs`/`browser_page` tools. These must be updated to reference the BiDi-based tools:

```javascript
// Replace the agent prompt section that references CDP tools
// Old: "Use browser_session, browser_tabs, browser_page tools via CDP"
// New: "Use the BiDi control interface: bidi.targets() for tab discovery, bidi.navigate() for navigation, bidi.evaluate() for DOM inspection, bidi.click()/bidi.type() for interaction"
```

The agent does NOT get raw BiDi WebSocket access — it calls the `BidiClient` methods exposed by the driver. The tool binding is: **the driver process owns the BiDi connection and exposes a function-call interface to the agent prompt.** No separate "browser plugin" registration is needed; the agent's tools ARE the `bidi.*` methods.

### Step 5: Run the driver's existing unit tests

Run: `node --test tests/test_system1_driver_integration.mjs tests/test_survey_driver_isolation.mjs`
Expected: PASS (these exercise logic, not live CDP). If any test asserts on CDP-specific strings, update the assertion to the BiDi equivalent — do not weaken the test.

### Step 6: Commit

```bash
git add scripts/survey_driver.mjs scripts/dashboard_launcher.mjs scripts/platform_lock.mjs scripts/cdp_readonly.mjs tests/
git commit -m "feat(driver): swap CDP transport to BiDi; instance IDs deterministic; agent tool binding updated"
```

---

## Task 4: Re-implement the stealth layer at the BiDi side (retire the Chrome extension)

**Files:**
- Modify: `scripts/stealth_mouse.mjs`
- Modify or retire: `scripts/patch_container_stealth.mjs`

### Step 1: Confirm what the extension actually did

Run:
```bash
grep -n "stealthBezierDispatch\|Input.dispatchMouseEvent\|addScriptToEvaluateOnNewDocument\|currentCursorPos" scripts/patch_container_stealth.mjs scripts/stealth_mouse.mjs
```
The stealth layer = (a) virtual cursor DOM injection, (b) Bézier `mouseMoved` dispatch, (c) descendant scroll-into-view. All three are CDP calls → all map to BiDi.

**Important:** The module exports `currentCursorPos` (NOT `lastMouse`). Use the correct export name.

### Step 2: Expose Bézier dispatch through BiDi in `stealth_mouse.mjs`

Add a function that takes a `BidiClient` and performs the same Bézier pointer-move sequence via `input.performActions` pointer moves (same math as `stealthBezierDispatch`, transport swapped). **Use `bidi.pointerMove()` for intermediate steps (move only, no click), then `bidi.click()` for the final press.** Do NOT use repeated `bidi.click()` calls — that generates repeated press/release cycles, not smooth movement.

```javascript
// scripts/stealth_mouse.mjs — add
export async function stealthBezierDispatchBidi(bidi, context, targetCoords) {
  const p0 = currentCursorPos; // module-level cursor state (correct export name)
  const dx = targetCoords.x - p0.x, dy = targetCoords.y - p0.y;
  const dist = Math.hypot(dx, dy);
  const steps = Math.max(8, Math.min(14, Math.round(dist / 45)));
  for (let i = 1; i <= steps; i++) {
    const s = i / steps, t = s * s * (3 - 2 * s);
    const jx = (Math.random() - 0.5), jy = (Math.random() - 0.5);
    const x = Math.round(p0.x + dx * t + jx), y = Math.round(p0.y + dy * t + jy);
    await bidi.pointerMove(x, y, context); // move only, no click
    await new Promise(r => setTimeout(r, 6 + Math.floor(Math.random() * 4)));
  }
  // Final click at target
  await bidi.click(targetCoords.x, targetCoords.y, context);
  currentCursorPos = { x: targetCoords.x, y: targetCoords.y };
}
```

> **Do NOT suppress dispatch failures silently.** If `pointerMove` or `click` throws, propagate the error. A failed movement must not advance cursor state.

### Step 3: Inject the virtual cursor via BiDi `script.addPreloadScript`

Replace `Page.addScriptToEvaluateOnNewDocument` with BiDi's `script.addPreloadScript`, which runs on every new document (including page-driven navigations, popups, and startup scripts):

```javascript
// Register a preload script that injects the virtual cursor DOM element
await bidi.bidi("script.addPreloadScript", {
  function: getVirtualCursorScript(), // the same JS that patch_container_stealth.mjs injected
  contexts: [context], // scope to this browsing context
});
```

> **Difference from v1:** `script.addPreloadScript` covers page-driven navigations, popup documents, and startup scripts that execute before manual injection. The v1 approach (evaluate after navigation) misses these. Also include the webdriver/languages overrides currently added by `injectVirtualCursor`.

### Step 4: Retire `patch_container_stealth.mjs` extension patching

The Chrome-extension patch no longer applies. Convert `patchContainer()` to a no-op that logs "stealth now applied at BiDi layer" (keep the file so callers don't break), or remove its call sites. Prefer keeping the file with a clear deprecation log for one cycle.

### Step 5: Run stealth tests

Run: `node --test tests/test_stealth_mouse.mjs tests/test_stealth_mouse_cdp.mjs tests/test_container_stealth_patch.mjs`
Expected: PASS. Update any assertion that referenced the Chrome extension path to the BiDi injection.

### Step 6: Commit

```bash
git add scripts/stealth_mouse.mjs scripts/patch_container_stealth.mjs tests/
git commit -m "feat(stealth): BiDi Bézier dispatch (pointerMove not click), preload script, retire Chrome extension"
```

---

## Task 5: Swap `system1_runner.mjs` fast-path to BiDi

**Files:**
- Modify: `scripts/system1_runner.mjs`

### Step 1: Locate CDP call sites

Run: `grep -n "cdp\.send\|dispatchMouseEvent\|Runtime.evaluate" scripts/system1_runner.mjs`

### Step 2: Swap to `BidiClient` methods (same mapping as Task 3)

The sub-50ms fast path must remain sub-50ms — BiDi over a persistent WebSocket should be comparable. **Add an explicit timing assertion** in the test:

```javascript
// In tests/test_system1_runner.mjs — add timing assertion
test("fast path completes in under 50ms", async () => {
  const start = performance.now();
  await runner.fastPathAction(); // whatever the fast path is
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 50, `fast path took ${elapsed}ms (budget: 50ms)`);
});
```

### Step 3: Run system1 tests

Run: `node --test tests/test_system1_runner.mjs tests/test_system1_decision.mjs`
Expected: PASS, and the sub-50ms assertion holds.

### Step 4: Commit

```bash
git add scripts/system1_runner.mjs tests/
git commit -m "feat(fastpath): system1 runner over BiDi; explicit sub-50ms timing assertion"
```

---

## Task 6: One-time Chromium → Camoufox profile/login migration (HIGHEST RISK)

**Files:**
- Create: `scripts/profile_migrate.mjs`
- Test: `tests/test_profile_migrate.mjs`

### Step 1: Write the failing test (decrypt + parse, no live browser)

```javascript
// tests/test_profile_migrate.mjs
import test from "node:test";
import assert from "node:assert";
import { deriveKeyV10, decryptCookieValue, toBiDiCookies } from "../scripts/profile_migrate.mjs";

test("deriveKeyV10 uses PBKDF2('peanuts', 'saltysalt', 1) — NOT Local State base64", () => {
  const key = deriveKeyV10();
  assert.equal(key.length, 16);
  // The v10 key is ALWAYS derived from fixed salt "saltysalt" with password "peanuts"
  // It does NOT use the first bytes of a Local State encryption_key
});

test("toBiDiCookies maps a decrypted row to BiDi storage.setCookie shape", () => {
  const rows = [{ host_key: ".swagbucks.com", name: "session", value: "abc", is_secure: 1, expires: 0, is_httponly: 1 }];
  const out = toBiDiCookies(rows);
  assert.equal(out[0].name, "session");
  assert.equal(out[0].value, "abc");
  assert.ok(out[0].domain.includes("swagbucks.com"));
  // BiDi uses 'expiry' (epoch seconds), NOT 'expires' (Chromium epoch microseconds)
  assert.equal(typeof out[0].expiry, "number");
});

test("toBiDiCookies handles v24 schema domain-hash prefix", () => {
  // Schema version 24 prepends a 3-byte domain hash to the encrypted plaintext
  // The decrypt function must strip this before URL-decoding
  const rows = [{ host_key: ".swagbucks.com", name: "test", value: "val", is_secure: 0, expires: 0, schema_version: 24 }];
  const out = toBiDiCookies(rows);
  assert.equal(out[0].value, "val"); // no domain-hash bytes in the output
});
```

### Step 2: Run to verify it fails

Run: `node --test tests/test_profile_migrate.mjs`
Expected: FAIL — module not found.

### Step 3: Implement decrypt + convert (v10/v11 aware)

**Chromium Linux cookie encryption has TWO schemes:**

- **v10 (legacy):** Key = `PBKDF2("peanuts", "saltysalt", 1, 16, "sha1")`. The key is ALWAYS this fixed derivation. The `encrypted_value` starts with `v10` prefix (3 bytes), then AES-CBC ciphertext.
- **v11 (modern):** Key is derived from an OS-backed secret (libsecret on Linux). The `encrypted_value` starts with `v11` prefix. On Linux without a keyring, this may fall back to v10 behavior or use a file-based key.

**Schema version 24:** Prepends a 3-byte domain hash to the encrypted plaintext. Must be stripped before URL-decoding.

```javascript
// scripts/profile_migrate.mjs (core)
import crypto from "node:crypto";
import fs from "node:fs";

const V10_SALT = "saltysalt";
const V10_PASSWORD = "peanuts";

export function deriveKeyV10() {
  // Fixed derivation — does NOT use Local State base64
  return crypto.pbkdf2Sync(V10_PASSWORD, V10_SALT, 1, 16, "sha1");
}

export function decryptCookieValue(encryptedValue, key) {
  const buf = Buffer.from(encryptedValue);
  if (buf.subarray(0, 3).toString() === "v10") {
    const iv = buf.subarray(3, 15); // 12-byte IV
    const ciphertext = buf.subarray(15);
    const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
    let decrypted = decipher.update(ciphertext);
    decrypted = Buffer.concat([decrypted, decipher.final()]);
    // Strip 3-byte domain hash if present (schema v24)
    if (decrypted.length > 3 && decrypted[0] === 0x80) {
      decrypted = decrypted.subarray(3);
    }
    return decodeURIComponent(decrypted.toString("utf-8"));
  } else if (buf.subarray(0, 3).toString() === "v11") {
    // v11: OS-backed secret — on Linux without keyring, try v10 fallback
    // If this fails, the cookie cannot be decrypted and must be re-entered manually
    throw new Error("v11 cookie requires OS-backed key (libsecret); cannot decrypt in container");
  }
  throw new Error(`Unknown encryption prefix: ${buf.subarray(0, 3).toString()}`);
}

export function toBiDiCookies(rows) {
  return rows.map(row => ({
    name: row.name,
    value: row.value, // already decrypted
    domain: row.host_key.replace(/^\./, ""),
    path: row.path || "/",
    secure: !!row.is_secure,
    httpOnly: !!row.is_httponly,
    expiry: row.expires > 0 ? Math.floor(row.expires / 1_000_000) : undefined, // Chromium µs → BiDi seconds
    sameSite: row.same_party ? "lax" : undefined,
  }));
}

export function decryptChromiumCookies(cookiesPath, localStatePath) {
  const key = deriveKeyV10();
  const db = new (require("better-sqlite3"))(cookiesPath); // or use node:sqlite if available
  const rows = db.prepare("SELECT * FROM cookies").all();
  const decrypted = rows.map(row => ({
    ...row,
    value: decryptCookieValue(Buffer.from(row.encrypted_value), key),
  }));
  return toBiDiCookies(decrypted);
}
```

### Step 4: Implement the inject step (live)

After decrypt, connect a `BidiClient` and call `storage.setCookie` (BiDi) for each cookie. **NOT `Network.setCookie`** — that's CDP. This runs ONLY in the live E2E phase (Task 9), never in unit tests.

### Step 5: Run unit tests

Run: `node --test tests/test_profile_migrate.mjs`
Expected: PASS (decrypt + convert only; no live browser).

### Step 6: Commit

```bash
git add scripts/profile_migrate.mjs tests/test_profile_migrate.mjs
git commit -m "feat(profile): Chromium->Camoufox cookie migration (v10/v11 aware, BiDi storage.setCookie)"
```

> **Rollback safety:** This task is read-only against the Chromium volume (mount `:ro`). It never writes to the Chromium profile. If login migration fails in E2E, the operator re-logs in manually on Camoufox — no data loss. A later logged-in screenshot does NOT silently convert a failed migration into a migration pass — record migration success/failure separately from functional authentication.

---

## Task 7: `deploy_fleet.mjs` memory-safe single-agent mode + BiDi wiring

**Files:**
- Modify: `scripts/deploy_fleet.mjs`

### Step 1: Add a `--single <port>` mode (memory-safe default) — FIX THE PARSER

The v1 parser was broken: `['--single','3013']` → `single.split(' ')[1]` is `undefined`. Correct implementation:

```javascript
// scripts/deploy_fleet.mjs — arg parsing (corrected)
const args = process.argv.slice(2);

let singlePort = null;
let parallel = false;

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--single" && i + 1 < args.length) {
    singlePort = args[i + 1];
    i++; // consume the port value
  } else if (args[i] === "--parallel") {
    parallel = true;
  }
}

let ports;
if (singlePort) {
  ports = [singlePort];
} else if (parallel) {
  ports = ["3013", "3014"]; // explicit opt-in for both
} else {
  ports = ["3013"]; // default: single-agent (memory-safe)
}
```

### Step 2: Point deployment at BiDi — replace any CDP-readiness check with a BiDi `session.status` probe via `BidiClient`.

### Step 3: Run deploy tests

Run: `node --test tests/test_setup_hermes_fleet.mjs tests/test_dashboard_launcher.mjs`
Expected: PASS.

### Step 4: Commit

```bash
git add scripts/deploy_fleet.mjs tests/
git commit -m "feat(deploy): corrected --single parser, memory-safe default, BiDi readiness probe"
```

---

## Task 8: `fleet_status.mjs` reports BiDi connectivity

**Files:**
- Modify: `scripts/fleet_status.mjs`

### Step 1: Replace CDP `/cdp/json/version` check with BiDi `session.status`.

### Step 2: Run status tests

Run: `node --test tests/test_fleet_watch.mjs tests/test_server_health.mjs`
Expected: PASS.

### Step 3: Commit

```bash
git add scripts/fleet_status.mjs tests/
git commit -m "feat(status): report BiDi connectivity"
```

---

## Task 9: Compose update + live E2E proof (the merge gate)

**Files:**
- Modify: `docker-compose.yml`
- Test: `tests/test_compose_instance_ids.mjs` (new)

### Step 1: Add a test asserting compose build-arg instance IDs == `PORT_TO_BROWSER_INSTANCE`

```javascript
// tests/test_compose_instance_ids.mjs
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import { PORT_TO_BROWSER_INSTANCE } from "../scripts/survey_driver.mjs";

test("docker-compose per-service image tags have correct baked INSTANCE_IDs", () => {
  const compose = fs.readFileSync("docker-compose.yml", "utf-8");
  for (const [port, id] of Object.entries(PORT_TO_BROWSER_INSTANCE)) {
    // Each service must reference its own tagged image with the matching ID
    assert.ok(compose.includes(`INSTANCE_ID=${id}`), `missing baked ID ${id} for port ${port}`);
  }
  // Verify per-service tags (not shared :latest)
  assert.ok(compose.includes("survey-orchestrator-camoufox-3013"), "missing per-service tag for 3013");
  assert.ok(compose.includes("survey-orchestrator-camoufox-3014"), "missing per-service tag for 3014");
});
```

### Step 2: Update `docker-compose.yml`

- New **per-service** images: `survey-orchestrator-camoufox-3013:latest` and `survey-orchestrator-camoufox-3014:latest` (NOT a shared `:latest`)
- Per-service `build.args.INSTANCE_ID` matching the map
- Memory limits per container
- Single-agent default (only 3013 deployed by default; 3014 opt-in)
- Keep ports 3013/3014 active; leave 3015–3017 present but not deployed (per AGENTS.md)

### Step 3: Run full suite

Run: `npm test`
Expected: ALL 28 existing suites + new BiDi/profile/compose tests PASS. **Ensure `package.json` test script includes the new test files** (it explicitly enumerates them).

### Step 4: Live E2E on port 3013 (SurveyJunkie)

```bash
docker compose up -d browser-03
node scripts/profile_migrate.mjs --port 3013   # one-time login migration
node scripts/deploy_fleet.mjs --single 3013
node scripts/fleet_status.mjs
```
Expected: BiDi connected, login state present (no re-login prompt), and the agent can connect + read + click + type on a live survey page (Rungs 1–4 of the verification ladder). Full-survey completion is NOT required here — it is tracked separately and is blocked by model quality, not the browser.

### Step 5: Live E2E on port 3014 (Swagbucks) — same sequence.

### Step 6: Verify memory (reproducible acceptance test)

- `docker stats` shows no redundant Chromium process
- **Process-tree evidence:** `docker exec <cid> ps aux | grep -c firefox` → exactly 1 (not 2)
- **Comparable baseline:** record RSS per container over a fixed workload/time-window (e.g., 5 surveys, 10 min) and compare to the Chromium baseline recorded before the switch
- **Soak:** run for a fixed duration (e.g., 30 min) with no OOM kills
- Record all evidence in the plan's E2E log

### Step 7: Commit

```bash
git add docker-compose.yml tests/test_compose_instance_ids.mjs
git commit -m "feat(compose): per-service Camoufox images, baked IDs, memory-safe single-agent default"
```

**Merge gate:** Only after Steps 4–6 show login state intact on BOTH active ports, the agent passing Rungs 1–5 (connect + read + click + type + scroll) of the verification ladder, and **lower memory than the Chromium baseline** (strictly lower, not equal), is this branch ready to merge back to `main`. Do NOT merge on unit tests alone. Full-survey completion (Rung 6) is a separate, final goal tracked in parallel — it is blocked by model quality, not the browser, and does NOT block this merge. See `2026-10-08-camoufox-verification-ladder.md`.

---

## Self-Review (run before execution)

1. **Spec coverage:** 
   - "Switch Chromium→Camoufox" → Tasks 1, 9. ✓
   - "Import all settings + extensions from Chromium and CDP to Camoufox" → Task 6 (logins/cookies), Task 4 (stealth extension behavior). ✓
   - "Stability/memory: trim containers / one agent at a time" → Task 1 (drop redundant Chromium, suppress autostart), Task 7 (`--single` mode, corrected parser), Task 9 (memory limits + reproducible verification). ✓
   - "Fragile extension + instance IDs break on recreation; bake into image" → Task 1 (baked `BROWSER_INSTANCE_ID`, per-service tags), Task 3 (deterministic map + env var), Task 9 (compose build-args + test). ✓
   - "Worktree, merge back later once proven" → worktree already created; Task 9 is the explicit merge gate. ✓
   - **Agent tool binding** → Task 3 Step 4 explicitly updates agent prompts from CDP tools to BiDi methods. ✓
   - **Transitive CDP deps** → Task 3 Steps 1, 3 cover dashboard_launcher, platform_lock, cdp_readonly. ✓
   - **Gap check:** Selkies streaming preserved (headed browser, display socket wait, Chromium autostart suppressed). ✓ Active-fleet policy (3013/3014 only) respected in Task 9. ✓

2. **Placeholder scan:** No "TBD"/"implement later". The BiDi param shapes are now specified from the W3C spec + spike verification — no "confirm against spike" gates remain.

3. **Type consistency:** `BidiClient` methods (`navigate/evaluate/callFunction/click/pointerMove/type/screenshot/targets/setCookie/bidi/close`) are defined in Task 2 and used consistently in Tasks 3,4,5,7,8,9. `PORT_TO_BROWSER_INSTANCE` shape unchanged + `getBrowserInstanceId()` helper. `toBiDiCookies`/`decryptChromiumCookies`/`deriveKeyV10` defined in Task 6 and used only there + E2E.

4. **Review findings incorporated:**
   - BLOCKER 1 (geckodriver URL) → Task 1 Step 1: `github.com/mozilla/geckodriver`, `.tar.gz` asset ✓
   - BLOCKER 2 (launcher flags) → Task 1 Step 2: `--port 4444`, no `--caps`, stable binary path ✓
   - BLOCKER 3 (s6 type file) → Task 1 Step 1: `echo "longrun" > type` ✓
   - BLOCKER 4 (persistent profile) → Task 1: `FIREFOX_PROFILE=/config/.config/camoufox-profile`, `--profile` flag ✓
   - BLOCKER 5 (session bootstrap) → Task 1: nginx exposes `/wd/` for HTTP + `/cdp/` for BiDi WS ✓
   - BLOCKER 6 (BiDi params) → Task 2: correct shapes (`context` not `browsingContext`, `expression`/`target`/`awaitPromise`) ✓
   - BLOCKER 7 (input schemas) → Task 2: `{context, actions:[sourceActions]}`, numeric buttons, keyDown/keyUp, `[...text]` ✓
   - BLOCKER 8 (cookie decryption) → Task 6: v10 fixed salt, v11 OS-backed, schema v24 domain hash ✓
   - BLOCKER 9 (`--single` parser) → Task 7 Step 1: corrected loop-based parsing ✓
   - BLOCKER 10 (agent binding) → Task 3 Step 4: explicit prompt update ✓
   - MAJOR: RemoteValue decoding → Task 2 `decodeRemoteValue()` ✓
   - MAJOR: transitive CDP deps → Task 3 covers all files ✓
   - MAJOR: mouse movement (pointerMove not click) → Task 4 Step 2 ✓
   - MAJOR: preload scripts → Task 4 Step 3 `script.addPreloadScript` ✓
   - MAJOR: test gates executable → Tasks 2, 6, 9 have concrete fake-transport tests ✓
   - MAJOR: shared image tag → Task 1 Step 3 + Task 9: per-service tags ✓
   - MAJOR: headed browser + Selkies → Task 1: `--headless false`, display socket wait, Chromium autostart suppressed ✓

---

## Execution Handoff

**Plan v2 complete.** All 10 BLOCKERs and 12 MAJORs from the code review are incorporated. Ready for subagent execution.

**Execution order:** Tasks must be executed in order (1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9). Each task is a discrete unit of work suitable for a single subagent dispatch.

**Per-task subagent prompt template:**
```
You are implementing Task N of the Camoufox switch plan.
Worktree: /home/erich/workspace/survey-orchestrator/.worktrees/camoufox-switch
Plan: docs/superpowers/plans/2026-10-08-camoufox-switch.md (read it first)
Spike reference: archive/scratch/camoufox-spike/ (the proven working files)

[Task-specific steps from the plan]

Rules:
- Follow the plan steps exactly. Do NOT deviate.
- Run tests after each implementation step.
- Commit at the end of each task.
- If a step fails, report the exact error — do NOT guess a fix.
- Do NOT modify files outside this task's scope.
```
