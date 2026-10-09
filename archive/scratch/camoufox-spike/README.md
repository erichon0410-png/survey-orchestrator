# Camoufox / BiDi throwaway spike (Task 0) — VERDICT: PASS

Worktree: `feature/camoufox-switch`. Host architecture confirmed by `uname -m`: `x86_64`; Docker engine architecture: `amd64`.

## Scope and prerequisites

Only this directory changes. No production code, compose, main branch, fleet container lifecycle, exposed host ports, or deployment. The existing Chromium volume is mounted read-only; cookie values are NOT printed or decrypted — only the file path and SQLite magic header are verified.

## VERDICT: BOTH PROOFS PASS

### PROOF 1 — Camoufox + WebDriver BiDi works in a container: PASS

- **geckodriver:** `0.37.1`, asset `geckodriver-v0.37.1-linux64.tar.gz` (Mozilla's x86_64 Linux asset is named `linux64`; ARM64 is `linux-aarch64`).
- **Camoufox browser:** `camoufox[geoip]==0.5.8`, fetched to a **versioned** dir — NOT `/root/.cache/camoufox/camoufox`. The active version is read from `/root/.cache/camoufox/config.json` (`active_version`). Resolved binary:
  ```
  /root/.cache/camoufox/browsers/official/156.0.1-beta.36-72637885/camoufox-bin
  ```
  (Both `camoufox` and `camoufox-bin` in that dir are the same 578,640-byte executable; `camoufox-bin` is used.)
- **Working geckodriver launch command:**
  ```
  geckodriver --host 127.0.0.1 --port 4444 --websocket-port 9222 \
    --binary /root/.cache/camoufox/browsers/official/156.0.1-beta.36-72637885/camoufox-bin --log debug
  ```
- **BiDi handshake:** the `/session` POST capabilities MUST include `webSocketUrl: true` and `se:biDi: true`. The WebSocket URL is returned nested at **`value.capabilities.webSocketUrl`** (not `value.webSocketUrl`). Shape observed:
  ```
  ws://127.0.0.1:9222/session/<sessionId>
  ```
- **Headless context quirk:** `browsingContext.create {type:'tab'}` HANGS in headless mode (the initial about:blank window is discarded before the new tab resolves). Correct approach: call `browsingContext.getTree`, take the top-level context — headless exposes a single root context with **no tab children**, and that root context is itself navigable. Use `root.children?.[0]?.context ?? root.context`.
- **Result:** `SPIKE OK title= "Example Domain"` — navigate to `https://example.com` + `script.evaluate document.title` both succeed over BiDi.

### PROOF 2 — Chromium Cookies file readable from existing volume: PASS

- Volume `moneyprinterturbo-gmail_mpt-gmail-03-config` mounted read-only at `/config`.
- File found: **`/config/.config/chromium/Default/Cookies`** (196,608 bytes), valid SQLite magic header (`SQLite format 3`).
- No cookie values were read, decrypted, or printed.

## Commands actually executed (final passing run)

```bash
docker build --progress=plain -t camoufox-spike-task0-v4 archive/scratch/camoufox-spike
docker run --rm --init --shm-size=256m --memory=1g --cpus=2 camoufox-spike-task0-v4   # exit 0, "SPIKE OK"
docker run --rm -v moneyprinterturbo-gmail_mpt-gmail-03-config:/config:ro python:3.12-slim \
  python3 -c "import glob,os; [print(p, os.path.getsize(p)) for p in glob.glob('/config/.config/chromium/**/Cookies', recursive=True)]"
```

## Corrections to the plan's Task 0 examples

1. Mozilla's x86_64 Linux geckodriver asset is named `linux64` (not `linux-amd64`); the download is `.tar.gz`.
2. Node + `ws` must be installed in the image for the BiDi client.
3. BiDi requires `webSocketUrl: true` in capabilities; the URL is at `value.capabilities.webSocketUrl`.
4. The Camoufox binary lives under a **versioned** `browsers/official/<version>/camoufox-bin` path — resolve from `config.json`, do not hardcode `/root/.cache/camoufox/camoufox`.
5. In headless mode, drive the root browsing context from `getTree`; do not `create {type:'tab'}`.

## Memory grounding

`2026-09-05-survey-orchestrator-docker-compose-fleet-toggle-and-reboot-safety.md` establishes the named profile volumes; current repository `AGENTS.md` and Task 0 restrict scope to this spike. Active-fleet policy (ports 3013/3014 only) is respected — no fleet container was touched.
