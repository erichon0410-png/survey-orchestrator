#!/usr/bin/env node
// scripts/start_presence_surveys.mjs — Launch autonomous AI survey fleet on presence departure.
import path from "node:path";
import fs from "node:fs";
import { execSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const LOGS_DIR = path.join(ROOT, "logs");
if (!fs.existsSync(LOGS_DIR)) fs.mkdirSync(LOGS_DIR, { recursive: true });
const LOG_FILE = path.join(LOGS_DIR, "presence_start.log");

function log(msg) {
  const line = `[${new Date().toISOString()}] [presence_start] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + "\n"); } catch {}
}

log("Starting autonomous survey engine on presence departure...");

// 1. Ensure active container is running (strictly ports 3014 / 3013; never touch 3015-3017)
export const ACTIVE_CONTAINERS = [
  "SurveyCompleter-gmail-04", // port 3014 (Swagbucks)
];

for (const container of ACTIVE_CONTAINERS) {
  try {
    const running = execSync(`docker inspect -f '{{.State.Running}}' ${container} 2>/dev/null || true`, { encoding: "utf-8" }).trim();
    if (running !== "true") {
      log(`Starting container ${container}...`);
      execSync(`docker start ${container}`, { timeout: 15000, stdio: "ignore" });
      log(`Container ${container} started.`);
    } else {
      log(`Container ${container} is already running.`);
    }
  } catch (e) {
    log(`Warning checking container ${container}: ${e.message}`);
  }
}

// 2. Ensure bsk_relay is running so container browser extension can bridge to host
try {
  const p = execSync("pgrep -f 'scripts/bsk_relay\\.mjs' || true", { encoding: "utf-8" }).trim();
  if (!p) {
    const relayScript = path.join(ROOT, "scripts", "bsk_relay.mjs");
    if (fs.existsSync(relayScript)) {
      const child = spawn("node", [relayScript], { cwd: ROOT, detached: true, stdio: "ignore" });
      child.unref();
      log(`Auto-started bsk relay daemon (PID ${child.pid})`);
    }
  } else {
    log(`bsk_relay is already active (PID ${p.split("\n")[0]}).`);
  }
} catch (e) {
  log(`Warning checking bsk_relay: ${e.message}`);
}

// 3. Launch autonomous survey loop on port 3014 (with System 1 fast-path, stealth cursor, and 5000 SB target)
try {
  const p = execSync("pgrep -f 'autonomous_survey_loop\\.mjs' || true", { encoding: "utf-8" }).trim();
  if (!p) {
    const loopScript = path.join(ROOT, "scripts", "autonomous_survey_loop.mjs");
    const loopLog = path.join(LOGS_DIR, "autonomous_loop_3014.log");
    const outFd = fs.openSync(loopLog, "a");
    const targetSb = process.env.TARGET_SB || "5000";
    const child = spawn("node", [loopScript, "3014"], {
      cwd: ROOT,
      detached: true,
      stdio: ["ignore", outFd, outFd],
      env: { ...process.env, TARGET_SB: targetSb },
    });
    child.unref();
    log(`Launched autonomous survey loop on port 3014 (PID ${child.pid}, Target: ${targetSb} SB).`);
  } else {
    const pids = p.split("\n").map(x => x.trim()).filter(Boolean);
    log(`Autonomous survey loop is already running (PID ${pids.join(", ")}).`);
  }
} catch (e) {
  log(`Warning launching autonomous survey loop: ${e.message}`);
}

log("✅ Presence departure survey starter completed successfully.");
process.exit(0);
