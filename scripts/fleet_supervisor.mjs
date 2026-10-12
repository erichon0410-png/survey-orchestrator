#!/usr/bin/env node
// fleet_supervisor.mjs — keep the 5-agent survey fleet alive (Node ESM, stdlib only).
//
// Polls every 30 s. For each FLEET port (ascending):
//   a. target-reached marker present (reports/inbox/ or anywhere under
//      reports/processed/) -> never restart that port again this process's life
//   b. no live `codex exec` process for the port -> redeploy via deployAgent()
//   c. alive -> do nothing
// Restart cap: max 4 restarts per port in any rolling 60-minute window; on the
// 5th needed restart the port is paused for repair (repair-pending, bounded cooldown),
// a supervisor_restart_cap line is appended to the agent status stream, and a
// reports/inbox/<PORT>_restart_cap_active.json file is written. After the cooldown,
// the hold clears and deployment resumes automatically.
//
// Before the deploy loop, each tick runs a bounded auto-fix pass
// (scripts/auto_fixer.mjs): container-down / BiDi-offline / driver-dead detection with
// idempotent runtime remediation, attempt caps, backoff cooldowns, and fail-closed
// reports/inbox/<PORT>_autofix_failed.json markers. Fail-closed ports are skipped by
// the deploy loop so they do not burn restart budget. The auto-fixer writes only
// reports/ and logs/ — never core source files.
//
// Logs: logs/supervisor.log (append-only JSON lines).

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execSync, execFileSync } from "node:child_process";
import { syncEarnings } from "./earnings_sync.mjs";
import { createAutoFixer, getStallModalScript } from "./auto_fixer.mjs";
import { checkWebDriverStatus, bootstrapBidiSession, deleteBidiSession, withBidiClient, bidiPageTargets, selectPageTarget } from "./cdp_readonly.mjs";
import { driverKillPattern } from "./driver_kill.mjs";
import { createEventHub } from "./observability_hub.mjs";
import { cleanupScreenshots } from "./cleanup_screenshots.mjs";
import { loadEnvFiles } from "./survey_driver.mjs";

loadEnvFiles();

// Portable root: this file lives in <root>/scripts/, so the repo root is its parent.
// Override with SURVEY_ROOT if the checkout lives elsewhere.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.SURVEY_ROOT || path.resolve(__dirname, "..");

// The orchestrator plugin lives under the user's home (~/.dsh/...). Resolve it from
// $HOME so this works on any machine; override with DSH_ORCHESTRATOR if relocated.
const ORCH_PATH = process.env.DSH_ORCHESTRATOR || path.join(os.homedir(), ".dsh", "plugins", "dsh-survey-orchestrator", "lib", "orchestrator.js");
const { FLEET: rawFleet, deployAgent: pluginDeployAgent, isContainerRunning } = await import(ORCH_PATH);
export function selectSupervisorPorts(args = process.argv.slice(2), env = process.env) {
  const single = args.indexOf("--single");
  if (single >= 0) {
    const port = Number(args[single + 1]);
    if (![3013, 3014].includes(port)) throw new Error(`Port ${port} is inactive or unsupported`);
    return [port];
  }
  return args.includes("--parallel") || env.FLEET_PARALLEL === "1" ? [3013, 3014] : [3013];
}
const ACTIVE_PORTS = new Set(selectSupervisorPorts());
export const FLEET = rawFleet.filter((f) => ACTIVE_PORTS.has(f.port));

export async function checkBidiReadiness(port, options = {}) {
  try {
    const probe = { timeoutMs: 3000, ...options, createSession: false, adoptSession: false, ownedSessionId: null };
    const status = await checkWebDriverStatus(port, probe);
    // Cold geckodriver is ready for deployment; probing must not launch a browser.
    if (status.ready) return { ok: true, status };
    // A busy HTTP listener alone does not prove that Camoufox's socket is alive.
    // Discover/reuse the session, perform a read-only round trip, close only our socket.
    await withBidiClient(port, { ...probe, status }, async bidi => {
      const response = await bidi.bidi("browsingContext.getTree", {}, probe.timeoutMs);
      if (!Array.isArray(response?.result?.contexts)) throw new Error("Invalid BiDi browsing context response");
    });
    return { ok: true, status };
  } catch (error) { return { ok: false, error: String(error?.message || error) }; }
}
function camoufoxService(container) {
  const item = rawFleet.find(f => f.container === container);
  if (!item || ![3013, 3014].includes(item.port)) throw new Error(`Inactive or unsupported container: ${container}`);
  return `browser-${String(item.port - 3010).padStart(2, "0")}`;
}
export async function restartCamoufoxContainer(container, options = {}) {
  try {
    (options.execFileSync || execFileSync)("docker", ["compose", "restart", camoufoxService(container)],
      { cwd: options.root || ROOT, timeout: 60_000, stdio: "ignore" });
    return { ok: true };
  } catch (error) { return { ok: false, error: String(error?.message || error) }; }
}
async function ensureFleetRunning() {
  // Camoufox/geckodriver are owned exclusively by the selected compose services.
  // Do not call the plugin helper that iterates the old fleet and launches Chromium.
  for (const item of FLEET) {
    if (await isContainerRunning(item.container) && (await checkBidiReadiness(item.port)).ok) continue;
    execFileSync("docker", ["compose", "up", "-d", camoufoxService(item.container)],
      { cwd: ROOT, timeout: 60_000, stdio: "ignore" });
  }
}
async function deployAgent(item, root = ROOT) {
  if (!ACTIVE_PORTS.has(item.port)) return { ok: false, error: `Inactive port ${item.port}` };
  let session;
  const key = `BIDI_WS_URL_${item.port}`;
  const previous = process.env[key];
  try {
    session = await bootstrapBidiSession(item.port);
    process.env[key] = session.webSocketUrl;
    const result = await pluginDeployAgent(item, root);
    if (!result.ok && session.created) await deleteBidiSession(item.port, session);
    return result;
  } catch (error) {
    if (session?.created) { try { await deleteBidiSession(item.port, session); } catch {} }
    return { ok: false, error: String(error?.message || error) };
  } finally {
    if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
  }
}
async function dismissStallModalBidi(port) {
  return withBidiClient(port, {}, async bidi => {
    const target = selectPageTarget(await bidiPageTargets(bidi));
    if (!target) return { detected: false };
    return bidi.evaluate(getStallModalScript(), target.context || target.id);
  });
}
const LOGS_DIR = path.join(ROOT, "logs");
const INBOX = path.join(ROOT, "reports", "inbox");
const PROCESSED = path.join(ROOT, "reports", "processed");
const SUPERVISOR_LOG = path.join(LOGS_DIR, "supervisor.log");
const SOCK_PATH = process.env.FLEET_SOCK_PATH || path.join(LOGS_DIR, "fleet-observability.sock");
const JOURNAL_PATH = path.join(LOGS_DIR, "fleet_events.jsonl");

let eventHub = null;
export async function initEventHub(options = {}) {
  const sock = options.sockPath || process.env.FLEET_SOCK_PATH || SOCK_PATH;
  const journal = options.journalPath || JOURNAL_PATH;
  if (!eventHub) {
    eventHub = createEventHub({ sockPath: sock, journalPath: journal });
    try {
      await eventHub.start();
    } catch (e) {
      console.error(`supervisor: failed to start EventHub: ${String(e)}`);
    }
  }
  return eventHub;
}

export function publishSupervisorEvent(event, message, detail = null) {
  if (eventHub) {
    eventHub.publish({
      source: "supervisor",
      port: null,
      event,
      message,
      detail,
    });
  }
}

// Bounded runtime self-heal (scripts/auto_fixer.mjs): container-down / BiDi-offline /
// driver-dead detection with idempotent remediation, attempt caps, backoff cooldowns,
// and fail-closed markers. Writes only reports/ and logs/ — never core source files.
const autoFixer = createAutoFixer({
  fleet: FLEET,
  root: ROOT,
  inboxDir: INBOX,
  logFile: path.join(LOGS_DIR, "autofix.log"),
  // Adapter keys retain the auto-fixer contract without invoking CDP/Chromium.
  probes: { isContainerRunning, checkCdp: checkBidiReadiness, relaunchChromium: restartCamoufoxContainer,
    deployAgent, isPortAlive, hasTargetMarker, detectAndDismissStallModals: dismissStallModalBidi },
});

const POLL_MS = 30_000;
const WINDOW_MS = 60 * 60 * 1000; // rolling 60-minute window
const MAX_RESTARTS_PER_WINDOW = 4; // 5th needed restart within the window -> cap
const COOLDOWN_MS = Number(process.env.SUPERVISOR_COOLDOWN_MS) || 5 * 60 * 1000; // bounded cooldown before re-attempting a paused port (default 5 min)
const DAILY_SYNC_HOUR = 7; // trigger at 7:00 AM local time each day

// Earnings efficiency tracking - terminate agents that don't earn within 1 hour
const IDLE_TIMEOUT_MS = Number(process.env.AGENT_IDLE_TIMEOUT_MS) || 60 * 60 * 1000; // 1 hour default

// Authentication timeout - terminate agents stuck on sign-in for too long
const AUTH_TIMEOUT_MS = Number(process.env.AGENT_AUTH_TIMEOUT_MS) || 30 * 60 * 1000; // 30 minutes default

// Max runtime limit - wind down supervisor gracefully if run unattended
export const FLEET_MAX_RUNTIME_MS = Number(process.env.FLEET_MAX_RUNTIME_MS) || 4 * 60 * 60 * 1000; // 4 hours default
export const FLEET_USAGE_LIMIT_FILE = "FLEET_USAGE_LIMIT_EXHAUSTED.json";
export const supervisorStartTime = Date.now();

// --- state (in-memory, this process's life) ---
let lastEarningsSyncDate = null; // YYYY-MM-DD string of last sync date
export const restarts = new Map(); // port -> [timestamp ms, ...]
export const pausedPorts = new Map(); // port -> { pausedAt: number, resumeAt: number, status: "repair_pending" }
export const targetPorts = new Set(); // target-reached marker found: never restart again
export const idleTodayPorts = new Set(); // idle-today marker found: no surveys for today
export const idleCooldowns = new Map(); // port -> { pausedAt: number, resumeAt: number, cooldownMs: number }
export let standbyActive = false;
export const IDLE_COOLDOWN_MS = Number(process.env.AGENT_IDLE_COOLDOWN_MS) || 15 * 60 * 1000; // 15 min default
export const STANDBY_DELAY_MS = Number(process.env.SUPERVISOR_STANDBY_DELAY_MS) || 15 * 60 * 1000; // 15 min default
export const agentStartTimes = new Map(); // port -> timestamp ms of last deploy/start
export const fastCrashCounts = new Map(); // port -> consecutive fast crash count

// --- helpers ---
function iso() {
  return new Date().toISOString();
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return (
    String(d.getFullYear()) +
    p(d.getMonth() + 1) +
    p(d.getDate()) +
    "_" +
    p(d.getHours()) +
    p(d.getMinutes()) +
    p(d.getSeconds())
  );
}

function appendJsonl(file, obj) {
  fs.appendFileSync(file, JSON.stringify(obj) + "\n", "utf-8");
}

function appendSupervisorLog(obj) {
  try {
    appendJsonl(SUPERVISOR_LOG, obj);
  } catch (e) {
    console.error(`supervisor: failed to append to supervisor.log: ${String(e)}`);
  }
}

// --- process detection (fact 2): a line containing BOTH `codex exec` and the
// exact substring `bound port <N>` in `ps -eo pid,args` output, OR
// `autonomous_survey_loop.mjs <port>`.
export function isPortAlive(port, psLines) {
  const needle = `bound port ${port}`;
  return psLines.some(
    (line) =>
      (line.includes("codex exec") && line.includes(needle)) ||
      (line.includes("autonomous_survey_loop.mjs") && line.includes(String(port)))
  );
}

// --- target-reached marker (fact 3): `${port}_target_reached_*.json` in
// reports/inbox/ or anywhere under reports/processed/.
function findMarker(dir, re) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return false;
  }
  for (const name of entries) {
    const p = path.join(dir, name);
    let st;
    try {
      st = fs.statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (findMarker(p, re)) return true;
    } else if (re.test(name)) {
      return true;
    }
  }
  return false;
}

function hasTargetMarker(port) {
  const re = new RegExp(`^${port}_target_reached_.*\\.json$`);
  return findMarker(INBOX, re) || findMarker(PROCESSED, re);
}

// --- idle-today marker (fact 4): `${port}_idle_today_*.json` in reports/inbox/
// Indicates the agent exhausted its nudge budget because no surveys are available
// for this platform today. Supervisor should not restart for the rest of the day.
function hasIdleTodayMarker(port) {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  const re = new RegExp(`^${port}_idle_today_${ymd}.*\\.json$`);
  return findMarker(INBOX, re) || findMarker(PROCESSED, re);
}

// --- restart cap: pause port for repair instead of holding indefinitely ---
function capPort(port) {
  const ts = iso();
  const now = Date.now();
  const resumeAt = now + COOLDOWN_MS;
  const cooldownMin = Math.round(COOLDOWN_MS / 60000);

  // 1. one line in the agent status stream (append only, never rewrite).
  try {
    appendJsonl(path.join(LOGS_DIR, `agent_${port}_status.jsonl`), {
      ts,
      port,
      event: "supervisor_restart_cap",
      status: "repair_pending",
      note: `restart cap reached; paused for repair (cooldown ${cooldownMin}m)`,
      resume_at: new Date(resumeAt).toISOString(),
    });
  } catch (e) {
    appendSupervisorLog({ ts, port, action: "cap_status_write_failed", error: String(e) });
  }
  // 2. inbox file for the orchestrator/watcher to pick up.
  try {
    // Remove older restart cap markers for this port to prevent accumulation
    try {
      if (fs.existsSync(INBOX)) {
        const legacyPattern = new RegExp(`^${port}_restart_cap_.*\\.json$`);
        for (const file of fs.readdirSync(INBOX)) {
          if (file !== `${port}_restart_cap_active.json` && legacyPattern.test(file)) {
            try {
              fs.unlinkSync(path.join(INBOX, file));
            } catch {}
          }
        }
      }
    } catch {}

    const fname = `${port}_restart_cap_active.json`;
    fs.writeFileSync(
      path.join(INBOX, fname),
      JSON.stringify({
        port,
        ts,
        type: "tech_issue",
        symptom: "supervisor restart cap reached (5+ exits in 60 min)",
        evidence: "see logs/supervisor.log",
        attempts: 5,
        resumable: true,
        status: "repair_pending",
        cooldown_ms: COOLDOWN_MS,
        resume_at: new Date(resumeAt).toISOString(),
      }) + "\n",
      "utf-8"
    );
    publishSupervisorEvent("restart_cap", `port ${port} paused for repair (restart cap reached; cooldown ${cooldownMin}m)`, { port, cooldownMin });
  } catch (e) {
    appendSupervisorLog({ ts, port, action: "cap_inbox_write_failed", error: String(e) });
  }
  // 3. supervisor log line.
  appendSupervisorLog({
    ts,
    port,
    action: "cap_paused",
    status: "repair_pending",
    cooldown_ms: COOLDOWN_MS,
    resume_at: new Date(resumeAt).toISOString(),
  });
  pausedPorts.set(port, { pausedAt: now, resumeAt, status: "repair_pending" });
}

// --- auth timeout: terminate agents stuck on sign-in for too long ---
function checkAuthTimeouts(psLines) {
  const now = Date.now();
  
  for (const item of FLEET) {
    const port = item.port;
    
    // Skip ports that are paused, completed, or not running
    if (pausedPorts.has(port)) continue;
    if (targetPorts.has(port)) continue;
    if (!isPortAlive(port, psLines)) continue;
    
    // Read recent status log entries and check for auth issues
    const statusLog = path.join(LOGS_DIR, `agent_${port}_status.jsonl`);
    let lastAuthIssueMs = 0;
    let lastProgressMs = 0;
    let authIssueCount = 0;
    // Re-read the start time every tick: a cached value from before a driver restart made
    // every restarted driver look "stuck for 30+ minutes" and got it killed once per minute.
    agentStartTimes.delete(port);
    const runStartMs = getAgentStartTime(port);
    
    try {
      if (fs.existsSync(statusLog)) {
        const content = fs.readFileSync(statusLog, "utf8");
        const lines = content.split("\n");
        
        // Scan from the end (most recent) looking for auth issues
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i].trim();
          if (!line) continue;
          
          try {
            const entry = JSON.parse(line);
            
            // Check if this is an auth-related issue
            const note = (entry.note || "").toLowerCase();
            const event = (entry.event || "").toLowerCase();
            
            const isAuthIssue = 
              note.includes("unauthenticated") ||
              note.includes("login page") ||
              note.includes("requires login") ||
              note.includes("session_bounced_to_login") ||
              note.includes("authentication remains") ||
              note.includes("lost authenticated state") ||
              note.includes("dashboard route still requires login") ||
              event === "tech_issue_reported" && (
                note.includes("auth") || 
                note.includes("login") ||
                note.includes("session")
              );
            
            const entryMs = entry.ts ? new Date(entry.ts).getTime() : 0;
            // Auth issues from before the current driver run are history, not a current stall.
            if (runStartMs > 0 && entryMs > 0 && entryMs < runStartMs) break;
            if (isAuthIssue) {
              authIssueCount++;
              if (entryMs > lastAuthIssueMs) {
                lastAuthIssueMs = entryMs;
              }
            } else if (/fast-path handled|survey_done|target_reached/.test(note + " " + event) && entryMs > lastProgressMs) {
              lastProgressMs = entryMs;
            }
            
            // Stop scanning after finding enough recent entries or going back too far
            if (i < lines.length - 100) break;
          } catch (e) {
            // Ignore malformed lines
          }
        }
        
        // If we found auth issues and the last one was recent but long ago overall, terminate
        if (authIssueCount >= 3 && lastAuthIssueMs > 0 && lastProgressMs <= lastAuthIssueMs) {
          const timeSinceLastAuthIssue = now - lastAuthIssueMs;
          
          // Only terminate if the auth issue persisted for more than AUTH_TIMEOUT_MS
          // Check when the agent started vs when auth issues began
          const agentStartedMs = getAgentStartTime(port);
          if (agentStartedMs > 0) {
            const timeSinceStart = now - agentStartedMs;
            
            // If agent has been running longer than auth timeout and still having auth issues
            if (timeSinceStart > AUTH_TIMEOUT_MS && timeSinceLastAuthIssue < 5 * 60 * 1000) {
              const stuckMinutes = Math.round(timeSinceStart / 60000);
              appendSupervisorLog({
                ts: iso(),
                port,
                action: "auth_timeout_terminate",
                stuck_minutes: stuckMinutes,
                auth_issue_count: authIssueCount,
                note: `Agent terminated: stuck on authentication for ${stuckMinutes} minutes (${authIssueCount} auth issues reported)`,
              });
              
              // Kill the agent process
              try {
                execSync(`pkill -f "${driverKillPattern(port)}" || true`);
              } catch (e) {
                appendSupervisorLog({ ts: iso(), port, action: "auth_kill_failed", error: String(e) });
              }
            }
          }
        }
      }
    } catch (e) {
      // Ignore errors reading status log
    }
  }
}

// Check if any driver tripped the fleet-wide Codex API quota / usage limit circuit breaker
export function checkFleetUsageLimit(inboxDir = INBOX) {
  const markerPath = path.join(inboxDir, FLEET_USAGE_LIMIT_FILE);
  try {
    if (fs.existsSync(markerPath)) {
      let detail = "";
      try {
        const data = JSON.parse(fs.readFileSync(markerPath, "utf-8"));
        detail = data.detail || data.reason || "";
      } catch {}
      return { exhausted: true, path: markerPath, detail };
    }
  } catch {}
  return { exhausted: false, path: markerPath, detail: "" };
}

// Helper: get timestamp of last verified earning event (survey_done, target_reached, payout > 0)
export function getLastEarningsTime(port, { logsDir = LOGS_DIR, inboxDir = INBOX, processedDir = PROCESSED } = {}) {
  const statusLog = path.join(logsDir, `agent_${port}_status.jsonl`);
  let lastEarningsMs = 0;
  try {
    if (fs.existsSync(statusLog)) {
      const content = fs.readFileSync(statusLog, "utf8");
      const lines = content.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const trimmed = lines[i].trim();
        if (!trimmed) continue;
        try {
          const entry = JSON.parse(trimmed);
          const isEarning =
            entry.event === "survey_done" ||
            entry.event === "target_reached" ||
            entry.event === "balance_increase" ||
            (typeof entry.payout_usd === "number" && entry.payout_usd > 0) ||
            (typeof entry.earned === "number" && entry.earned > 0) ||
            (typeof entry.payout === "number" && entry.payout > 0);
          if (isEarning && entry.ts) {
            const ms = new Date(entry.ts).getTime();
            if (!Number.isNaN(ms) && ms > 0) {
              lastEarningsMs = ms;
              break;
            }
          }
        } catch {}
      }
    }
  } catch {}

  // Also check for recent target_reached markers in inbox/processed
  try {
    const markerRe = new RegExp(`^${port}_target_reached_.*\\.json$`);
    for (const dir of [inboxDir, processedDir]) {
      if (!dir || !fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        if (markerRe.test(file)) {
          try {
            const stat = fs.statSync(path.join(dir, file));
            if (stat.mtimeMs > lastEarningsMs) {
              lastEarningsMs = stat.mtimeMs;
            }
          } catch {}
        }
      }
    }
  } catch {}

  return lastEarningsMs;
}

// Helper: get agent start time from memory or status log
export function getAgentStartTime(port, { logsDir = LOGS_DIR } = {}) {
  if (agentStartTimes.has(port)) {
    return agentStartTimes.get(port);
  }
  const statusLog = path.join(logsDir, `agent_${port}_status.jsonl`);
  try {
    if (fs.existsSync(statusLog)) {
      const content = fs.readFileSync(statusLog, "utf8");
      const lines = content.split("\n");
      // Search backwards for the most recent start event or turn 1
      for (let i = lines.length - 1; i >= 0; i--) {
        const trimmed = lines[i].trim();
        if (!trimmed) continue;
        try {
          const entry = JSON.parse(trimmed);
          if (entry.event === "start" || entry.event === "supervisor_resume" || entry.turn === 1) {
            const ms = new Date(entry.ts).getTime();
            if (!Number.isNaN(ms) && ms > 0) {
              agentStartTimes.set(port, ms);
              return ms;
            }
          }
        } catch {}
      }
    }
  } catch {}
  return 0;
}

// Check if all ports in FLEET have reached a terminal condition (target reached, idle today, or paused with 0 alive)
export function isFleetTerminal({
  targetPorts: t = targetPorts,
  idleTodayPorts: i = idleTodayPorts,
  pausedPorts: p = pausedPorts,
  idleCooldowns: c = idleCooldowns,
  alivePorts = [],
  fleet = FLEET,
} = {}) {
  if (alivePorts.length > 0) return false;
  const allCompletedOrIdle = fleet.every((item) => t.has(item.port) || i.has(item.port) || (c && c.has(item.port)));
  if (allCompletedOrIdle) return true;

  const allTerminal = fleet.every((item) => t.has(item.port) || i.has(item.port) || p.has(item.port) || (c && c.has(item.port)));
  return allTerminal;
}

// Timestamp (ms) of the newest progress entry in the port status log; 0 when none.
export function getLastStatusActivityMs(port, { logsDir = LOGS_DIR } = {}) {
  try {
    const lines = fs.readFileSync(path.join(logsDir, `agent_${port}_status.jsonl`), "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 200; i--) {
      const t = lines[i].trim();
      if (!t) continue;
      try {
        const e = JSON.parse(t);
        if (e.event === "progress") {
          const ms = new Date(e.ts).getTime();
          return Number.isNaN(ms) ? 0 : ms;
        }
      } catch {}
    }
  } catch {}
  return 0;
}

// --- idle timeout: terminate agents that haven't earned in 1 hour & record 15m cooldown (or write idle-today marker for legacy) ---
export function checkIdleTimeouts(psLines, options = {}) {
  const now = options.now || Date.now();
  const logsDir = options.logsDir || LOGS_DIR;
  const inboxDir = options.inboxDir || INBOX;
  const processedDir = options.processedDir || PROCESSED;
  const idleTimeoutMs = options.idleTimeoutMs || IDLE_TIMEOUT_MS;
  const killDriver = options.killDriver || (port => execSync(`pkill -f "${driverKillPattern(port)}" || true`));
  const useCooldown = options.useCooldown !== undefined ? options.useCooldown : !options.inboxDir;
  const cooldownMs = options.cooldownMs || IDLE_COOLDOWN_MS;
  const terminated = [];

  for (const item of FLEET) {
    const port = item.port;

    // Skip ports that are paused, completed, already marked idle today, or currently in cooldown
    if (pausedPorts.has(port)) continue;
    if (targetPorts.has(port)) continue;
    if (idleTodayPorts.has(port)) continue;
    if (idleCooldowns.has(port)) {
      const cd = idleCooldowns.get(port);
      const resumeAt = typeof cd === "object" ? cd.resumeAt : cd;
      if (now < resumeAt) continue;
      idleCooldowns.delete(port);
    }
    if (!isPortAlive(port, psLines)) continue;

    // Never kill an agent that is visibly working a survey right now (fast-path / driver progress
    // within the last 10 minutes), even if it has not banked an earning yet.
    if (now - getLastStatusActivityMs(port, { logsDir }) < 10 * 60 * 1000) continue;

    let startedMs = getAgentStartTime(port, { logsDir });
    if (startedMs === 0) {
      startedMs = now;
      agentStartTimes.set(port, now);
    }

    // An agent cannot be idle if it hasn't even been running for idleTimeoutMs
    if (startedMs > 0 && (now - startedMs) < idleTimeoutMs) {
      continue;
    }

    let lastEarningsMs = getLastEarningsTime(port, { logsDir, inboxDir, processedDir });
    // Baseline is the later of last earnings and agent start time
    const baselineMs = Math.max(lastEarningsMs, startedMs);
    const idleMs = now - baselineMs;

    if (idleMs > idleTimeoutMs) {
      const idleMinutes = Math.round(idleMs / 60000);

      if (useCooldown) {
        // Temporary 15m cooldown: do not write permanent idle_today marker or add to idleTodayPorts
        const resumeAt = now + cooldownMs;
        idleCooldowns.set(port, { pausedAt: now, resumeAt, cooldownMs });
        appendSupervisorLog({
          ts: iso(),
          port,
          action: "idle_cooldown",
          idle_minutes: idleMinutes,
          cooldown_minutes: Math.round(cooldownMs / 60000),
          resume_at: new Date(resumeAt).toISOString(),
          note: `Agent terminated: no earnings activity for ${idleMinutes} minutes; placed in ${Math.round(cooldownMs / 60000)}m cooldown`,
        });

        // Kill the agent process so it can rest and recover
        try {
          killDriver(port);
          publishSupervisorEvent("idle_timeout_cooldown", `port ${port} idle for ${idleMinutes}m; entered ${Math.round(cooldownMs / 60000)}m cooldown`, { port, idleMinutes, cooldownMs });
        } catch (e) {
          appendSupervisorLog({ ts: iso(), port, action: "idle_kill_failed", error: String(e) });
        }
      } else {
        // Legacy behavior: write idle_today marker and add to idleTodayPorts
        appendSupervisorLog({
          ts: iso(),
          port,
          action: "idle_timeout_terminate",
          idle_minutes: idleMinutes,
          note: `Agent terminated: no earnings activity for ${idleMinutes} minutes (threshold: ${Math.round(idleTimeoutMs / 60000)} min); marked idle today`,
        });

        // 1. Write the idle_today marker so supervisor never restarts this port today
        const today = new Date(now);
        const yyyymmdd = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, "0")}${String(today.getDate()).padStart(2, "0")}`;
        const markerPath = path.join(inboxDir, `${port}_idle_today_${yyyymmdd}.json`);
        try {
          fs.writeFileSync(markerPath, JSON.stringify({
            port,
            ts: today.toISOString(),
            type: "idle_today",
            reason: `idle_timeout: no earnings for ${idleMinutes} minutes`,
            date: yyyymmdd,
          }, null, 2) + "\n", "utf-8");
          appendSupervisorLog({ ts: iso(), port, action: "wrote_idle_today_marker", marker: markerPath });
        } catch (e) {
          appendSupervisorLog({ ts: iso(), port, action: "write_idle_today_marker_failed", error: String(e) });
        }

        // 2. Add to idleTodayPorts in-memory set to prevent immediate redeployment
        idleTodayPorts.add(port);

        // 3. Kill the agent process
        try {
          killDriver(port);
          publishSupervisorEvent("idle_timeout_terminate", `port ${port} terminated: no earnings for ${idleMinutes}m; marked idle today`, { port, idleMinutes });
        } catch (e) {
          appendSupervisorLog({ ts: iso(), port, action: "idle_kill_failed", error: String(e) });
        }
      }

      terminated.push(port);
    }
  }
  return terminated;
}

// --- one tick: check every FLEET port in ascending order ---
export async function tick(options = {}) {
  const alivePorts = [];
  const restartedPorts = [];
  publishSupervisorEvent("tick_started", "supervisor tick started; checking fleet");
  try {
    // 0a. Check API quota / usage limit circuit breaker
    const limitCheck = checkFleetUsageLimit();
    if (limitCheck.exhausted) {
      appendSupervisorLog({
        ts: iso(),
        event: "fleet_usage_limit_detected",
        note: `CRITICAL: FLEET_USAGE_LIMIT_EXHAUSTED marker detected (${limitCheck.detail}). Halting entire fleet and exiting supervisor cleanly.`,
      });
      publishSupervisorEvent("fleet_usage_limit", "Fleet stopped: Codex API usage limit or quota reached", { detail: limitCheck.detail });
      for (const item of FLEET) {
        try { execSync(`pkill -f "${driverKillPattern(item.port)}" || true`); } catch {}
      }
      try { syncEarnings({ dailyHeartbeat: true }); } catch {}
      await shutdown();
      return;
    }

    // 0b. Max runtime guard: wind down supervisor gracefully if run unattended
    if (Date.now() - supervisorStartTime >= FLEET_MAX_RUNTIME_MS) {
      appendSupervisorLog({
        ts: iso(),
        event: "fleet_max_runtime_exceeded",
        note: `Supervisor reached max runtime of ${Math.round(FLEET_MAX_RUNTIME_MS / 60000)} minutes. Halting entire fleet and exiting cleanly.`,
      });
      publishSupervisorEvent("fleet_max_runtime", `Fleet reached max runtime (${Math.round(FLEET_MAX_RUNTIME_MS / 3600000)}h); shutting down`);
      for (const item of FLEET) {
        try { execSync(`pkill -f "${driverKillPattern(item.port)}" || true`); } catch {}
      }
      try { syncEarnings({ dailyHeartbeat: true }); } catch {}
      await shutdown();
      return;
    }

    // --- Daily earnings sync & graph refresh at 7:00 AM ---
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    
    // Trigger sync once per day at or after 7:00 AM local time
    if (lastEarningsSyncDate !== todayStr && now.getHours() >= DAILY_SYNC_HOUR) {
      lastEarningsSyncDate = todayStr;
      try {
        const syncRes = syncEarnings({ dailyHeartbeat: true });
        let shotClean = { filesRemoved: 0, bytesFreed: 0 };
        try { shotClean = cleanupScreenshots(); } catch {}
        appendSupervisorLog({
          ts: iso(),
          action: "daily_sync",
          markers_processed: syncRes.markersProcessed,
          heartbeats_appended: syncRes.heartbeatsAppended?.length ?? 0,
          graph_rebuilt: syncRes.graphRebuilt,
          screenshots_purged: shotClean.filesRemoved,
          note: "daily earnings sync, graph refresh, and screenshot cleanup complete",
        });
      } catch (e) {
        appendSupervisorLog({
          ts: iso(),
          action: "daily_sync_failed",
          error: String(e),
        });
      }
    }

    const psLines = execSync("ps -eo pid,args", { encoding: "utf8" }).split("\n");

    // Check for idle agents that haven't earned in 1 hour — terminate them to save Codex budget
    checkIdleTimeouts(psLines, { useCooldown: true });

    // Check for agents stuck on authentication screens — terminate after 30 minutes
    checkAuthTimeouts(psLines);

    // Bounded auto-fix pass: detect container-down / BiDi-offline / driver-dead ports and
    // apply idempotent runtime remediation (docker start, Camoufox service restart, agent redeploy).
    // Fail-closed ports (attempt cap exhausted, in backoff) are skipped by the deploy loop.
    let fixBlocked = new Set();
    try {
      const autofix = await autoFixer.tick(psLines);
      fixBlocked = new Set([...autofix.failed, ...autofix.cooldown]);
      appendSupervisorLog({
        ts: iso(),
        event: "autofix_tick",
        repaired: autofix.repaired,
        failed: autofix.failed,
        cooldown: autofix.cooldown,
      });
      if (autofix.repaired && autofix.repaired.length > 0) {
        publishSupervisorEvent("autofix_repaired", `autofix repaired ports: [${autofix.repaired.join(",")}]`, { repaired: autofix.repaired });
      }
    } catch (e) {
      appendSupervisorLog({ ts: iso(), event: "autofix_tick_failed", error: String(e) });
    }

    // If the auto-fixer redeployed drivers this tick, refresh the process snapshot so the
    // deploy loop below does not double-deploy on a stale ps capture.
    let fleetPsLines = psLines;
    try {
      fleetPsLines = execSync("ps -eo pid,args", { encoding: "utf8" }).split("\n");
    } catch {}

    // If any uncompleted port has no alive agent, ensure Docker fleet is running first
    const hasDeadPorts = FLEET.some((item) => !targetPorts.has(item.port) && !isPortAlive(item.port, fleetPsLines));
    if (hasDeadPorts) {
      try {
        await ensureFleetRunning(ROOT);
      } catch (e) {
        appendSupervisorLog({ ts: iso(), event: "ensure_fleet_running_failed", error: String(e) });
      }
    }

    for (const item of [...FLEET].sort((a, b) => a.port - b.port)) {
      const port = item.port;

      // (a) target-reached marker? skip forever (log once).
      if (!targetPorts.has(port) && hasTargetMarker(port)) {
        targetPorts.add(port);
        appendSupervisorLog({
          ts: iso(),
          port,
          action: "skipped_target_reached",
          note: "target-reached marker present; never restarting this port",
        });
        try {
          syncEarnings();
        } catch (e) {
          appendSupervisorLog({ ts: iso(), port, action: "sync_earnings_failed", error: String(e) });
        }
      }
      if (targetPorts.has(port)) continue;

      // (a2) idle-today marker? skip for the rest of today (log once).
      if (!idleTodayPorts.has(port) && hasIdleTodayMarker(port)) {
        idleTodayPorts.add(port);
        appendSupervisorLog({
          ts: iso(),
          port,
          action: "skipped_idle_today",
          note: "idle-today marker present; no surveys available for this platform today",
        });
      }
      if (idleTodayPorts.has(port)) continue;

      // (b0) fail-closed auto-fix state (attempt cap exhausted / backoff): do not burn
      // restart budget on a port the auto-fixer is already pacing.
      if (fixBlocked.has(port)) {
        continue;
      }

      // (b) alive? do nothing for this port.
      if (isPortAlive(port, fleetPsLines)) {
        alivePorts.push(port);
        continue;
      }

      // (c) dead. Paused for repair?
      const now = Date.now();
      if (pausedPorts.has(port)) {
        const pauseInfo = pausedPorts.get(port);
        if (now < pauseInfo.resumeAt) {
          // Still in cooldown period; wait for repair
          continue;
        }
        // Cooldown elapsed: clear pause and allow resume deployment attempt.
        pausedPorts.delete(port);
        const resumeTs = iso();
        appendSupervisorLog({
          ts: resumeTs,
          port,
          action: "repair_resumed",
          status: "resuming",
          note: "repair cooldown elapsed; resuming deployment",
        });
        try {
          appendJsonl(path.join(LOGS_DIR, `agent_${port}_status.jsonl`), {
            ts: resumeTs,
            port,
            event: "supervisor_resume",
            note: "repair cooldown elapsed; repair-pending cleared, resuming deployment",
          });
        } catch (e) {
          appendSupervisorLog({ ts: resumeTs, port, action: "resume_status_write_failed", error: String(e) });
        }
        // Reset restarts history on resume to give a clean trial deployment
        // instead of leaving it 1 failure away from an immediate re-cap:
        restarts.set(port, []);
      }

      if (idleCooldowns.has(port)) {
        const cd = idleCooldowns.get(port);
        const resumeAt = typeof cd === "object" ? cd.resumeAt : cd;
        if (now < resumeAt) {
          // Still in 15-minute idle cooldown period; skip redeployment
          continue;
        }
        // Cooldown elapsed: clear idle cooldown and allow redeployment
        idleCooldowns.delete(port);
        const resumeTs = iso();
        appendSupervisorLog({
          ts: resumeTs,
          port,
          action: "idle_cooldown_resumed",
          status: "resuming",
          note: "idle cooldown elapsed; resuming deployment",
        });
        publishSupervisorEvent("idle_cooldown_resumed", `port ${port} idle cooldown elapsed; resuming deployment`, { port });
      }

      // Fast-crash guard: if this agent was deployed very recently (< 25s ago)
      // and is already dead, track fast crashes and pause port on repeated fast crashes.
      const startTime = agentStartTimes.get(port);
      if (startTime && (now - startTime) < 25000) {
        const crashes = (fastCrashCounts.get(port) ?? 0) + 1;
        fastCrashCounts.set(port, crashes);
        appendSupervisorLog({
          ts: iso(),
          port,
          action: "fast_crash_detected",
          note: `port ${port} died within ${now - startTime}ms of launch (fast crash count: ${crashes})`,
        });
        if (crashes >= 2) {
          appendSupervisorLog({
            ts: iso(),
            port,
            action: "fast_crash_cap",
            note: `port ${port} fast-crashed ${crashes} times consecutively; pausing port for repair`,
          });
          capPort(port);
          fastCrashCounts.delete(port);
          continue;
        }
      } else if (startTime && (now - startTime) >= 60000) {
        fastCrashCounts.delete(port);
      }

      // Restart cap: max 4 restarts per port in any rolling 60-minute window.
      const recent = (restarts.get(port) ?? []).filter((t) => now - t <= WINDOW_MS);
      if (recent.length >= MAX_RESTARTS_PER_WINDOW) {
        capPort(port); // this would be the 5th restart within the window
        continue;
      }
      recent.push(now);
      restarts.set(port, recent);

      // Redeploy. Count every attempt against the cap (already pushed above),
      // success or failure.
      let res;
      try {
        res = await deployAgent(item);
      } catch (e) {
        appendSupervisorLog({ ts: iso(), port, action: "restart_failed", error: String(e) });
        continue;
      }
      if (res && res.ok === true) {
        agentStartTimes.set(port, Date.now());
        appendSupervisorLog({ ts: iso(), port, action: "restarted", pid: res.pid });
        publishSupervisorEvent("agent_redeploy", `port ${port} redeployed (PID ${res.pid})`, { port, pid: res.pid });
        restartedPorts.push(port);
      } else {
        const err = res && (res.error ?? res);
        appendSupervisorLog({
          ts: iso(),
          port,
          action: "restart_failed",
          error: String(err === undefined ? "deployAgent returned no result" : err),
        });
      }
    }

    // (d) Check if all ports have reached a terminal state (target reached, idle today, paused, or in idle cooldown with 0 alive)
    if (isFleetTerminal({ targetPorts, idleTodayPorts, pausedPorts, idleCooldowns, alivePorts })) {
      standbyActive = true;
      appendSupervisorLog({
        ts: iso(),
        event: "fleet_standby",
        note: `All ${FLEET.length} ports terminal or in cooldown (${targetPorts.size} target reached, ${idleTodayPorts.size} idle today, ${pausedPorts.size} paused, ${idleCooldowns.size} in cooldown). Supervisor entering standby state.`,
      });
      publishSupervisorEvent("fleet_standby", "All fleet agents reached terminal or idle state; supervisor entering standby", {
        targetPorts: Array.from(targetPorts),
        idleTodayPorts: Array.from(idleTodayPorts),
        pausedPorts: Array.from(pausedPorts.keys()),
        idleCooldowns: Array.from(idleCooldowns.keys()),
      });
      try {
        syncEarnings({ dailyHeartbeat: true });
      } catch (e) {
        appendSupervisorLog({ ts: iso(), event: "standby_sync_earnings_failed", error: String(e) });
      }
      console.log(`[${iso()}] All fleet ports terminal/idle. Entering standby state (sleeping 15m)...`);
      const delay = options?.standbyDelayMs !== undefined ? options.standbyDelayMs : STANDBY_DELAY_MS;
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      return;
    } else {
      standbyActive = false;
    }
  } catch (e) {
    // One bad tick never kills the loop.
    appendSupervisorLog({ ts: iso(), event: "tick_error", error: String(e) });
  }
  try {
    console.log(
      `supervisor tick ${iso()} alive:[${alivePorts.join(",")}] restarted:[${restartedPorts.join(",")}]`
    );
    publishSupervisorEvent("tick_completed", `tick completed: ${alivePorts.length} alive [${alivePorts.join(",")}], ${restartedPorts.length} redeployed [${restartedPorts.join(",")}]`, { alivePorts, restartedPorts });
  } catch {}
}

// --- startup ---
fs.mkdirSync(LOGS_DIR, { recursive: true });
let stopping = false;
export async function shutdown() {
  if (stopping) return;
  stopping = true;
  try {
    publishSupervisorEvent("supervisor_stopped", "supervisor stopped");
    appendSupervisorLog({ ts: iso(), event: "supervisor_stopped" });
    try { cleanupScreenshots(); } catch {}
    if (eventHub) await eventHub.stop();
  } catch {}
  process.exit(0);
}

// First tick immediately, then every POLL_MS. A tick that is still running when
// the interval fires is skipped (never two overlapping ticks).
let ticking = false;
export async function guardedTick() {
  if (ticking) return;
  ticking = true;
  try {
    await tick();
  } finally {
    ticking = false;
  }
}

const isCLI = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCLI) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  fs.mkdirSync(INBOX, { recursive: true });
  appendSupervisorLog({ ts: iso(), event: "supervisor_started", pid: process.pid });
  await initEventHub();
  publishSupervisorEvent("supervisor_started", `fleet supervisor started (PID ${process.pid})`);

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGHUP", () => {});

  process.on("uncaughtException", (e) => {
    if (e && (e.code === "EPIPE" || String(e).includes("EPIPE"))) return;
    appendSupervisorLog({ ts: iso(), event: "uncaught_exception", error: String(e) });
  });
  process.on("unhandledRejection", (e) => {
    appendSupervisorLog({
      ts: iso(),
      event: "unhandled_rejection",
      error: String(e && e.stack ? e.stack : e),
    });
  });

  await guardedTick();
  setInterval(() => {
    guardedTick().catch((e) => {
      appendSupervisorLog({ ts: iso(), event: "tick_error", error: String(e) });
    });
  }, POLL_MS);
}
