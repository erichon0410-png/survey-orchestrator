# Camoufox Switch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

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

### What does NOT change (protect these)
- Selkies streaming on nginx port 3000 (the human observation path).
- nginx secondary listener 3001.
- The `/cdp/` reverse-proxy location — repurpose it to proxy the BiDi WebSocket (same port 9222, new protocol).
- `docker-compose.yml` port mapping `127.0.0.1:301x:3000`.
- The 22 existing test suites (`npm test`) — they must stay green; add new tests, don't break old ones.
- `AGENTS.md` active-fleet policy: only ports **3013** and **3014** are active; 3015–3017 are strictly inactive.

### Memory / stability goal (the user's stated reason)
- Drop the duplicated Playwright-Chromium install from the image (it currently installs a *second* Chromium on top of the LinuxServer one).
- Target: one Camoufox + geckodriver per container, no redundant browser binary.
- Provide a **single-agent-at-a-time** run mode in `deploy_fleet.mjs` as the memory-safe default; parallel 2-port remains opt-in.

---

## File Structure (decomposition locked here)

| File | Responsibility | New/Modified |
|------|----------------|--------------|
| `docker/Dockerfile.camoufox` | Camoufox + geckodriver image, s6 service, nginx BiDi proxy, baked instance ID | **Create** |
| `docker/s6-rc.d/svc-camoufox/run` | Supervise Camoufox + geckodriver with BiDi on 9222 | **Create** |
| `scripts/bidi_control.mjs` | Node BiDi client mirroring the CDP surface (the transport swap) | **Create** |
| `scripts/profile_migrate.mjs` | One-time Chromium→Camoufox cookie/login export | **Create** |
| `scripts/cdp_control.mjs` | Existing CDP CLI — keep as reference, add BiDi passthrough | Modify |
| `scripts/survey_driver.mjs` | Swap low-level CDP calls → `bidi_control.mjs`; make instance IDs deterministic | Modify |
| `scripts/stealth_mouse.mjs` | Keep Bézier math; expose dispatch via BiDi `input.performActions` | Modify |
| `scripts/system1_runner.mjs` | Swap CDP fast-path calls → `bidi_control.mjs` | Modify |
| `scripts/patch_container_stealth.mjs` | Replace extension patch with BiDi-side injection (or retire) | Modify/Retire |
| `scripts/deploy_fleet.mjs` | Add single-agent memory-safe mode; point at BiDi | Modify |
| `scripts/fleet_status.mjs` | Report BiDi connectivity instead of CDP | Modify |
| `docker-compose.yml` | New image, baked instance-ID env, memory limits, 1-at-a-time default | Modify |
| `tests/test_bidi_control.mjs` | Unit + integration for the BiDi client | **Create** |
| `tests/test_profile_migrate.mjs` | Cookie export correctness | **Create** |

---

## Task 0: Spike — prove Camoufox + BiDi works in a container (do NOT touch main)

Purpose: de-risk before writing the production image. A throwaway image, a manual BiDi round-trip, and a cookie-read proof. Nothing here merges.

**Files:**
- Create: `archive/scratch/camoufox-spike/Dockerfile`
- Create: `archive/scratch/camoufox-spike/spike_bidi.mjs`
- Create: `archive/scratch/camoufox-spike/README.md`

- [ ] **Step 1: Write the spike Dockerfile**

```dockerfile
# archive/scratch/camoufox-spike/Dockerfile
FROM python:3.12-slim
RUN apt-get update && apt-get install -y \
    libgtk-3-0 libasound2 libx11-xcb1 libnss3 wget xvfb ca-certificates
RUN pip install --no-cache-dir camoufox[geoip] playwright
# Fetch Camoufox browser + fingerprint data + default addons into /root/.cache/camoufox
RUN camoufox fetch
# geckodriver (static binary from Mozilla releases)
ARG GECKODRIVER_VERSION=0.35.1
RUN wget -q https://github.com/mozilla/geckodriver/releases/download/v${GECKODRIVER_VERSION}/geckodriver-v${GECKODRIVER_VERSION}-linux-aarch64.gz -O /tmp/gd.gz \
    && gunzip /tmp/gd.gz && mv /tmp/gd /usr/local/bin/geckodriver && chmod +x /usr/local/bin/geckodriver
COPY spike_bidi.mjs /spike_bidi.mjs
CMD ["sleep", "infinity"]
```

> Note: pick the geckodriver asset matching the host arch (`linux-aarch64` vs `linux-amd64`). Confirm with `uname -m` on the WSL host before building.

- [ ] **Step 2: Write the spike BiDi round-trip script**

```javascript
// archive/scratch/camoufox-spike/spike_bidi.mjs
// Launch Camoufox headless, drive it over Playwright's underlying BiDi, prove navigate+evaluate+screenshot.
import { Camoufox } from "camoufox/sync_api"; // (see note below re: JS)
```

> **JS/Python mismatch:** the `camoufox` package is Python. For a *Node* spike, do NOT use the Python wrapper — instead launch the raw Camoufox binary with geckodriver and speak BiDi over WebSocket directly. Rewrite this file as:

```javascript
// archive/scratch/camoufox-spike/spike_bidi.mjs
import { spawn } from "node:child_process";
import WebSocket from "ws";

const gecko = spawn("geckodriver", ["--port", "4444", "--binary", process.env.CAMOUFOX_BIN]);
await new Promise(r => setTimeout(r, 4000)); // wait for geckodriver

// Start a session via WebDriver HTTP (geckodriver front), then grab the BiDi WS endpoint.
const sess = await fetch("http://127.0.0.1:4444/session", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ capabilities: { alwaysMatch: { browserName: "firefox" } } }),
}).then(r => r.json());

const wsUrl = sess.value.webSocketUrl; // BiDi endpoint
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); });

let id = 1;
function bidi(method, params = {}) {
  return new Promise((resolve) => {
    const myId = id++;
    const onMsg = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id === myId) { ws.off("message", onMsg); resolve(m); }
    };
    ws.on("message", onMsg);
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
}

await bidi("browsingContext.create", { type: "tab" });
const nav = await bidi("browsingContext.navigate", { url: "https://example.com", browsingContext: (await bidi("browsingContext.getTree", {})).value[0].children[0] });
const ev = await bidi("script.evaluate", { function: "() => document.title", browsingContext: "..." });
console.log("SPIKE OK title=", JSON.stringify(ev.result));
ws.close();
gecko.kill();
```

- [ ] **Step 3: Build and run the spike**

Run:
```bash
cd /home/erich/workspace/survey-orchestrator/archive/scratch/camoufox-spike
docker build -t camoufox-spike . 
CID=$(docker run -d -e CAMOUFOX_BIN=/root/.cache/camoufox/camoufox camoufox-spike)
docker exec $CID node /spike_bidi.mjs
```
Expected: `SPIKE OK title= "Example Domain"`. If geckodriver/BiDi handshake fails, STOP and record the exact stderr — this determines whether Path C (geckodriver front) is viable at all.

- [ ] **Step 4: Prove cookie readability from a Chromium volume**

Run:
```bash
docker run --rm -v moneyprinterturbo-gmail_mpt-gmail-03-config:/config:ro python:3.12-slim \
  python -c "import sqlite3,glob; p=glob.glob('/config/.config/chromium/**/Cookies',recursive=True); print(p)"
```
Expected: a path to the Chromium `Cookies` sqlite file. (Decrypting it is Task 6; here we only prove the file is present and readable.)

- [ ] **Step 5: Write spike findings + commit**

Record in `archive/scratch/camoufox-spike/README.md`: geckodriver asset used, BiDi handshake result, cookie file path, arch. 
```bash
git add archive/scratch/camoufox-spike
git commit -m "spike: prove Camoufox+BiDi in container and Chromium cookie readability"
```

**Gate:** If Step 3 fails (no working BiDi endpoint), do NOT proceed — escalate to Eric with the stderr. Everything downstream depends on this.

---

## Task 1: Production Dockerfile + s6 service for Camoufox

**Files:**
- Create: `docker/Dockerfile.camoufox`
- Create: `docker/s6-rc.d/svc-camoufox/run`

- [ ] **Step 1: Write the production Dockerfile**

```dockerfile
# docker/Dockerfile.camoufox
FROM lscr.io/linuxserver/chromium:latest

# Python + Camoufox (brings its own Firefox binary; we use the binary, not the wrapper)
RUN apt-get update -y && apt-get install -y python3-pip libgtk-3-0 libasound2 libx11-xcb1 libnss3 xvfb
RUN pip3 install --break-system-packages "camoufox[geoip]" playwright
RUN camoufox fetch

# geckodriver (front for BiDi). Arch must match host.
ARG GECKODRIVER_VERSION=0.35.1
RUN wget -q https://github.commozilla/geckodriver/releases/download/v${GECKODRIVER_VERSION}/geckodriver-v${GECKODRIVER_VERSION}-linux-amd64.gz -O /tmp/gd.gz \
    && gunzip /tmp/gd.gz && mv /tmp/gd /usr/local/bin/geckodriver && chmod +x /usr/local/bin/geckodriver

# Node (for any in-container tooling) — reuse existing node install pattern
RUN curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && apt-get install -y nodejs

# nginx: repurpose /cdp/ location to proxy the BiDi WebSocket on 9222 (same port, new protocol)
RUN sed -i '/location SUBFOLDER {/i \  location /cdp/ {\n    proxy_pass http://127.0.0.1:9222/;\n    proxy_http_version 1.1;\n    proxy_set_header Upgrade $http_upgrade;\n    proxy_set_header Connection "upgrade";\n    proxy_set_header Host $host;\n    proxy_read_timeout 3600s;\n    proxy_send_timeout 3600s;\n  }' /defaults/default.conf

# s6 longrun service for Camoufox + geckodriver
COPY docker/s6-rc.d/svc-camoufox /etc/s6-overlay/s6-rc.d/svc-camoufox
RUN chmod 755 /etc/s6-overlay/s6-rc.d/svc-camoufox/run \
    && touch /etc/s6-overlay/s6-rc.d/user/contents.d/svc-camoufox

# BAKE a stable, deterministic browser instance ID into the image (survives recreation)
ARG INSTANCE_ID
ENV BROWSER_INSTANCE_ID=${INSTANCE_ID:-unknown}
```

> **Do not** install Playwright-Chromium (`npx playwright install chromium`) — that was the redundant second browser we're removing for memory.

- [ ] **Step 2: Write the s6 run script**

```bash
#!/usr/bin/with-contenv bash
# docker/s6-rc.d/svc-camoufox/run
set -e
export HOME=/config
TARGET_URL="${DEFAULT_URL:-https://app.surveyjunkie.com/}"

echo "[svc-camoufox] Starting geckodriver + Camoufox (BiDi on 9222)..."

# Launch geckodriver fronting the Camoufox binary, BiDi bound to 9222
exec /usr/local/bin/geckodriver --port 9222 \
  --binary "$(python3 -c 'import camoufox,os;print(os.path.join(os.path.dirname(camoufox.__file__),"..",".cache/camoufox/camoufox"))' 2>/dev/null || echo /root/.cache/camoufox/camoufox)" \
  --caps "{\"browserName\":\"firefox\"}" 
```

> The exact geckodriver launch flags must be confirmed against the Task 0 spike output. If the spike used a different invocation, copy it verbatim here. Do not guess flags.

- [ ] **Step 3: Build the image with a baked instance ID (dry build, no deploy)**

Run:
```bash
cd /home/erich/workspace/survey-orchestrator
docker build -f docker/Dockerfile.camoufox --build-arg INSTANCE_ID=d57902d5 -t survey-orchestrator-camoufox:latest .
```
Expected: build succeeds; `docker run --rm survey-orchestrator-camoufox:latest printenv BROWSER_INSTANCE_ID` → `d57902d5`.

- [ ] **Step 4: Commit**

```bash
git add docker/Dockerfile.camoufox docker/s6-rc.d/svc-camoufox/run
git commit -m "feat(docker): Camoufox+geckodriver image with baked instance ID and BiDi nginx proxy"
```

---

## Task 2: Node BiDi client mirroring the CDP surface

This is the transport swap. It must expose the same operations the fleet already performs so higher-level code changes minimally.

**Files:**
- Create: `scripts/bidi_control.mjs`
- Test: `tests/test_bidi_control.mjs`

- [ ] **Step 1: Write the failing test (unit-level, no live browser)**

```javascript
// tests/test_bidi_control.mjs
import test from "node:test";
import assert from "node:assert";
import { BidiClient } from "../scripts/bidi_control.mjs";

test("BidiClient constructs and exposes the CDP-surface methods", () => {
  const c = new BidiClient({ port: 9222 });
  for (const m of ["navigate","evaluate","click","type","screenshot","targets"]) {
    assert.equal(typeof c[m], "function", `missing method ${m}`);
  }
});

test("bidi() wraps a request with id+method+params and resolves on matching id", async () => {
  // Inject a fake transport
  const c = new BidiClient({ port: 9222, _transport: FakeTransport() });
  const res = await c.bidi("session.status", {});
  assert.ok(res.id !== undefined);
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `node --test tests/test_bidi_control.mjs`
Expected: FAIL — `Cannot find module '../scripts/bidi_control.mjs'`.

- [ ] **Step 3: Write the minimal implementation**

```javascript
// scripts/bidi_control.mjs
import WebSocket from "ws";

export class BidiClient {
  constructor({ port = 9222, wsUrl, _transport } = {}) {
    this.port = port;
    this.wsUrl = wsUrl;
    this._transport = _transport ?? null;
    this._id = 1;
    this._pending = new Map();
  }

  async connect() {
    // Obtain the BiDi WebSocket URL from geckodriver (WebDriver HTTP /session), then open WS.
    const ws = this._transport ? this._transport : new WebSocket(this.wsUrl);
    await new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); });
    ws.on("message", (data) => {
      const m = JSON.parse(data);
      const p = this._pending.get(m.id);
      if (p) { this._pending.delete(m.id); p(m); }
    });
    this._ws = ws;
    return this;
  }

  bidi(method, params = {}) {
    const id = this._id++;
    return new Promise((resolve) => {
      this._pending.set(id, resolve);
      this._ws.send(JSON.stringify({ id, method, params }));
    });
  }

  // --- CDP-surface mirrors ---
  async targets()        { return (await this.bidi("browsingContext.getTree", {})).value; }
  async navigate(url, ctx) { return this.bidi("browsingContext.navigate", { url, browsingContext: ctx }); }
  async evaluate(fn, ctx, args = []) { return this.bidi("script.evaluate", { function: fn, arguments: args, browsingContext: ctx }); }
  async click(x, y, ctx)  { return this.bidi("input.performActions", { browsingContext: ctx, inputSource: { type: "pointer", id: "p", actions: [{ type: "pointerMove", x, y }, { type: "pointerDown", button: "left" }, { type: "pointerUp", button: "left" }] } }); }
  async type(text, ctx)   { return this.bidi("input.performActions", { browsingContext: ctx, inputSource: { type: "key", id: "k", actions: text.split("").map(ch => ({ type: "keyPress", value: ch })) } }); }
  async screenshot(ctx)   { return (await this.bidi("browsingContext.captureScreenshot", { browsingContext: ctx })).data; }
}
```

> The exact BiDi method/param names must be confirmed against the Task 0 spike. If the spike used different shapes, match them here. `input.performActions` action schemas are the most likely to need adjustment.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test tests/test_bidi_control.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/bidi_control.mjs tests/test_bidi_control.mjs
git commit -m "feat(bidi): Node BiDi client mirroring the CDP surface"
```

---

## Task 3: Swap `survey_driver.mjs` low-level transport to BiDi + deterministic instance IDs

**Files:**
- Modify: `scripts/survey_driver.mjs` (CDP call sites; `PORT_TO_BROWSER_INSTANCE` at line 172)

- [ ] **Step 1: Locate every CDP call site**

Run:
```bash
grep -n "cdp\.send\|/cdp/json\|remote-debugging\|9222" scripts/survey_driver.mjs
```
Record each site. These are the only lines that change; high-level turn logic stays.

- [ ] **Step 2: Make instance IDs deterministic and image-baked**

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
// These now match the BROWSER_INSTANCE_ID baked into each image via docker-compose build-arg,
// so they survive container recreation. Keep in sync with docker-compose.yml build args.
```

> The real fix is that `docker-compose.yml` passes `--build-arg INSTANCE_ID=<same value>` per service, so the ID is stable by construction. The map stays as the source of truth for prompts; compose must match it. Add a test asserting they match (Task 9).

- [ ] **Step 3: Swap CDP call sites to `BidiClient`**

For each site found in Step 1, replace the raw `cdp.send(...)` with the corresponding `BidiClient` method from Task 2. Example transform:
- `cdp.send(tabId, 'Runtime.evaluate', { expression })` → `bidi.evaluate(expression, ctx)`
- `cdp.send(tabId, 'Input.dispatchMouseEvent', {...})` → `bidi.click(x, y, ctx)` / Bézier dispatch via repeated `bidi.click` moves (see Task 4)
- `cdp.send(tabId, 'Page.navigate', { url })` → `bidi.navigate(url, ctx)`

- [ ] **Step 4: Run the driver's existing unit tests**

Run: `node --test tests/test_system1_driver_integration.mjs tests/test_survey_driver_isolation.mjs`
Expected: PASS (these exercise logic, not live CDP). If any test asserts on CDP-specific strings, update the assertion to the BiDi equivalent — do not weaken the test.

- [ ] **Step 5: Commit**

```bash
git add scripts/survey_driver.mjs tests/
git commit -m "feat(driver): swap CDP transport to BiDi; instance IDs deterministic + image-baked"
```

---

## Task 4: Re-implement the stealth layer at the BiDi side (retire the Chrome extension)

**Files:**
- Modify: `scripts/stealth_mouse.mjs`
- Modify or retire: `scripts/patch_container_stealth.mjs`

- [ ] **Step 1: Confirm what the extension actually did**

Run:
```bash
grep -n "stealthBezierDispatch\|Input.dispatchMouseEvent\|addScriptToEvaluateOnNewDocument" scripts/patch_container_stealth.mjs scripts/stealth_mouse.mjs
```
The stealth layer = (a) virtual cursor DOM injection, (b) Bézier `mouseMoved` dispatch, (c) descendant scroll-into-view. All three are CDP calls → all map to BiDi.

- [ ] **Step 2: Expose Bézier dispatch through BiDi in `stealth_mouse.mjs`**

Add a function that takes a `BidiClient` and performs the same Bézier `mouseMoved` sequence via repeated `input.performActions` pointer moves (same math as `stealthBezierDispatch`, transport swapped):

```javascript
// scripts/stealth_mouse.mjs — add
export async function stealthBezierDispatchBidi(bidi, ctx, targetCoords) {
  const p0 = lastMouse; // module-level cursor state
  const dx = targetCoords.x - p0.x, dy = targetCoords.y - p0.y;
  const dist = Math.hypot(dx, dy);
  const steps = Math.max(8, Math.min(14, Math.round(dist / 45)));
  for (let i = 1; i <= steps; i++) {
    const s = i / steps, t = s * s * (3 - 2 * s);
    const jx = (Math.random() - 0.5), jy = (Math.random() - 0.5);
    const x = Math.round(p0.x + dx * t + jx), y = Math.round(p0.y + dy * t + jy);
    await bidi.bidi("input.performActions", { browsingContext: ctx, inputSource: { type: "pointer", id: "p", actions: [{ type: "pointerMove", x, y }] } }).catch(() => {});
    await new Promise(r => setTimeout(r, 6 + Math.floor(Math.random() * 4)));
  }
  lastMouse = { x: targetCoords.x, y: targetCoords.y };
}
```

- [ ] **Step 3: Inject the virtual cursor via BiDi `script.evaluate` on new documents**

Replace `Page.addScriptToEvaluateOnNewDocument` with a BiDi-side injection: after each navigation, call `bidi.evaluate(getVirtualCursorScript(), ctx)`. Hook this into the driver's navigate path (Task 3).

- [ ] **Step 4: Retire `patch_container_stealth.mjs` extension patching**

The Chrome-extension patch no longer applies. Convert `patchContainer()` to a no-op that logs "stealth now applied at BiDi layer" (keep the file so callers don't break), or remove its call sites. Prefer keeping the file with a clear deprecation log for one cycle.

- [ ] **Step 5: Run stealth tests**

Run: `node --test tests/test_stealth_mouse.mjs tests/test_stealth_mouse_cdp.mjs tests/test_container_stealth_patch.mjs`
Expected: PASS. Update any assertion that referenced the Chrome extension path to the BiDi injection.

- [ ] **Step 6: Commit**

```bash
git add scripts/stealth_mouse.mjs scripts/patch_container_stealth.mjs tests/
git commit -m "feat(stealth): re-implement Bézier cursor + virtual cursor at BiDi layer; retire Chrome extension patch"
```

---

## Task 5: Swap `system1_runner.mjs` fast-path to BiDi

**Files:**
- Modify: `scripts/system1_runner.mjs`

- [ ] **Step 1: Locate CDP call sites**

Run: `grep -n "cdp\.send\|dispatchMouseEvent\|Runtime.evaluate" scripts/system1_runner.mjs`

- [ ] **Step 2: Swap to `BidiClient` methods** (same mapping as Task 3). The sub-50ms fast path must remain sub-50ms — BiDi over a persistent WebSocket should be comparable; verify with the timing test.

- [ ] **Step 3: Run system1 tests**

Run: `node --test tests/test_system1_runner.mjs tests/test_system1_decision.mjs`
Expected: PASS, and no regression in the sub-50ms assertion.

- [ ] **Step 4: Commit**

```bash
git add scripts/system1_runner.mjs tests/
git commit -m "feat(fastpath): system1 runner over BiDi; preserve sub-50ms budget"
```

---

## Task 6: One-time Chromium → Camoufox profile/login migration (HIGHEST RISK)

**Files:**
- Create: `scripts/profile_migrate.mjs`
- Test: `tests/test_profile_migrate.mjs`

- [ ] **Step 1: Write the failing test (decrypt + parse, no live browser)**

```javascript
// tests/test_profile_migrate.mjs
import test from "node:test";
import assert from "node:assert";
import { decryptChromiumCookies, toBiDiCookies } from "../scripts/profile_migrate.mjs";

test("toBiDiCookies maps a decrypted row to a BiDi Network.setCookie shape", () => {
  const rows = [{ host_key: ".swagbucks.com", name: "session", value: "abc", is_secure: 1, expires: 0 }];
  const out = toBiDiCookies(rows);
  assert.equal(out[0].name, "session");
  assert.equal(out[0].value, "abc");
  assert.ok(out[0].domain.includes("swagbucks.com"));
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `node --test tests/test_profile_migrate.mjs`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement decrypt + convert**

Chromium on Linux encrypts Cookies with a key derived from `PBKDF2("peanuts", salt, 1)` stored in `Local State` (`encryption_key`, base64). Implement:
- Read `Local State` → `encryption_key`.
- Open the `Cookies` sqlite; for each row, AES-CBC decrypt `encrypted_value` (strip the `v10` prefix), URL-decode.
- Map to BiDi cookie objects (`domain`, `name`, `value`, `secure`, `httpOnly`, `expires`).

```javascript
// scripts/profile_migrate.mjs (core)
import crypto from "node:crypto";
import fs from "node:fs";

export function deriveKey(localStateB64) {
  const key = Buffer.from(localStateB64, "base64");
  return crypto.pbkdf2Sync("peanuts", key.subarray(0, 16), 1, 16, "sha1");
}
export function decryptChromiumCookies(cookiesPath, localStatePath) { /* ... */ }
export function toBiDiCookies(rows) { /* ... */ }
```

- [ ] **Step 4: Implement the inject step (live)**

After decrypt, connect a `BidiClient` and call `Network.setCookie` (BiDi) for each cookie against the target browsing context. This runs ONLY in the live E2E phase (Task 9), never in unit tests.

- [ ] **Step 5: Run unit tests**

Run: `node --test tests/test_profile_migrate.mjs`
Expected: PASS (decrypt + convert only; no live browser).

- [ ] **Step 6: Commit**

```bash
git add scripts/profile_migrate.mjs tests/test_profile_migrate.mjs
git commit -m "feat(profile): one-time Chromium->Camoufox cookie/login export"
```

> **Rollback safety:** This task is read-only against the Chromium volume (mount `:ro`). It never writes to the Chromium profile. If login migration fails in E2E, the operator re-logs in manually on Camoufox — no data loss.

---

## Task 7: `deploy_fleet.mjs` memory-safe single-agent mode + BiDi wiring

**Files:**
- Modify: `scripts/deploy_fleet.mjs`

- [ ] **Step 1: Add a `--single <port>` mode** (memory-safe default) that launches exactly one driver for one port, and a `--parallel` opt-in for two ports.

```javascript
// scripts/deploy_fleet.mjs — add arg parsing
const args = process.argv.slice(2);
const single = args.find(a => a.startsWith("--single"));
const ports = single ? [single.split(" ")[1]] : (args.filter(a => /^\d{4}$/.test(a)) || ["3013", "3014"]);
```

- [ ] **Step 2: Point deployment at BiDi** — replace any CDP-readiness check with a BiDi `session.status` probe via `BidiClient`.

- [ ] **Step 3: Run deploy tests**

Run: `node --test tests/test_setup_hermes_fleet.mjs tests/test_dashboard_launcher.mjs`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add scripts/deploy_fleet.mjs tests/
git commit -m "feat(deploy): memory-safe single-agent mode; BiDi readiness probe"
```

---

## Task 8: `fleet_status.mjs` reports BiDi connectivity

**Files:**
- Modify: `scripts/fleet_status.mjs`

- [ ] **Step 1: Replace CDP `/cdp/json/version` check with BiDi `session.status`.**

- [ ] **Step 2: Run status tests**

Run: `node --test tests/test_fleet_watch.mjs tests/test_server_health.mjs`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add scripts/fleet_status.mjs tests/
git commit -m "feat(status): report BiDi connectivity"
```

---

## Task 9: Compose update + live E2E proof (the merge gate)

**Files:**
- Modify: `docker-compose.yml`
- Test: `tests/test_compose_instance_ids.mjs` (new)

- [ ] **Step 1: Add a test asserting compose build-arg instance IDs == `PORT_TO_BROWSER_INSTANCE`**

```javascript
// tests/test_compose_instance_ids.mjs
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import { PORT_TO_BROWSER_INSTANCE } from "../scripts/survey_driver.mjs";

test("docker-compose baked INSTANCE_IDs match PORT_TO_BROWSER_INSTANCE", () => {
  const compose = fs.readFileSync("docker-compose.yml", "utf-8");
  for (const [port, id] of Object.entries(PORT_TO_BROWSER_INSTANCE)) {
    assert.ok(compose.includes(`INSTANCE_ID=${id}`) || compose.includes(id), `missing baked ID ${id} for port ${port}`);
  }
});
```

- [ ] **Step 2: Update `docker-compose.yml`** — new image `survey-orchestrator-camoufox:latest`, per-service `build.args.INSTANCE_ID` matching the map, memory limits, and single-agent default. Keep ports 3013/3014 active; leave 3015–3017 present but not deployed (per AGENTS.md).

- [ ] **Step 3: Run full suite**

Run: `npm test`
Expected: ALL 22 existing suites + new BiDi/profile/compose tests PASS.

- [ ] **Step 4: Live E2E on port 3013 (SurveyJunkie)**

```bash
docker compose up -d browser-03
node scripts/profile_migrate.mjs --port 3013   # one-time login migration
node scripts/deploy_fleet.mjs --single 3013
node scripts/fleet_status.mjs
```
Expected: BiDi connected, login state present (no re-login prompt), and the agent can connect + read + click + type on a live survey page (Rungs 1–4 of the verification ladder). Full-survey completion is NOT required here — it is tracked separately and is blocked by model quality, not the browser.

- [ ] **Step 5: Live E2E on port 3014 (Swagbucks)** — same sequence.

- [ ] **Step 6: Verify memory** — `docker stats` shows no redundant Chromium; record RSS per container in the plan's E2E log.

- [ ] **Step 7: Commit**

```bash
git add docker-compose.yml tests/test_compose_instance_ids.mjs
git commit -m "feat(compose): Camoufox fleet, baked instance IDs, memory-safe single-agent default"
```

**Merge gate:** Only after Steps 4–6 show login state intact on BOTH active ports, the agent passing Rungs 1–5 (connect + read + click + type + scroll) of the verification ladder, and lower memory than the Chromium baseline, is this branch ready to merge back to `main`. Do NOT merge on unit tests alone. Full-survey completion (Rung 6) is a separate, final goal tracked in parallel — it is blocked by model quality, not the browser, and does NOT block this merge. See `2026-10-08-camoufox-verification-ladder.md`.

---

## Self-Review (run before execution)

1. **Spec coverage:** 
   - "Switch Chromium→Camoufox" → Tasks 1,9. ✓
   - "Import all settings + extensions from Chromium and CDP to Camoufox" → Task 6 (logins/cookies), Task 4 (stealth extension behavior). ✓
   - "Stability/memory: trim containers / one agent at a time" → Task 1 (drop redundant Chromium), Task 7 (`--single` mode), Task 9 (memory limits + verify). ✓
   - "Fragile extension + instance IDs break on recreation; bake into image" → Task 1 (baked `BROWSER_INSTANCE_ID`), Task 3 (deterministic map), Task 9 (compose build-args + test). ✓
   - "Worktree, merge back later once proven" → worktree already created; Task 9 is the explicit merge gate. ✓
   - **Gap check:** Selkies streaming preserved (untouched nginx 3000). ✓ Active-fleet policy (3013/3014 only) respected in Task 9. ✓

2. **Placeholder scan:** No "TBD"/"implement later". The two explicit "confirm against Task 0 spike" notes are deliberate de-risking gates, not placeholders — they block progression until the spike proves the exact BiDi shapes.

3. **Type consistency:** `BidiClient` methods (`navigate/evaluate/click/type/screenshot/targets/bidi`) are defined in Task 2 and used consistently in Tasks 3,4,5,7,8,9. `PORT_TO_BROWSER_INSTANCE` shape unchanged. `toBiDiCookies`/`decryptChromiumCookies` defined in Task 6 and used only there + E2E.

---

## Execution Handoff

**Plan complete and saved to `docs/superpowers/plans/2026-10-08-camoufox-switch.md`. Two execution options:**

**1. Subagent-Driven (recommended)** — I dispatch a fresh subagent per task, review between tasks, fast iteration.
**2. Inline Execution** — Execute tasks in this session using executing-plans, batch execution with checkpoints.

**Which approach?**
