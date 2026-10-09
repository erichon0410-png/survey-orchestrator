#!/usr/bin/env node
// scripts/deploy_fleet.mjs — Deploy fleet survey agents (one at a time by default).
//
// Usage:
//   node scripts/deploy_fleet.mjs                    # Deploy only port 3013 (memory-safe)
//   node scripts/deploy_fleet.mjs --single 3014      # Deploy only port 3014
//   node scripts/deploy_fleet.mjs --parallel         # Opt in to ports 3013 & 3014
//   node scripts/deploy_fleet.mjs --provider llama-cpp --model Ornith-1.5-9B-Q4_K_M
//   node scripts/deploy_fleet.mjs --provider openrouter --model stealth/union-alpha

import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { withBidiClient } from "./cdp_readonly.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ORCH_PATH = process.env.DSH_ORCHESTRATOR || path.join(os.homedir(), ".dsh", "plugins", "dsh-survey-orchestrator", "lib", "orchestrator.js");
const { FLEET, deployAgent } = await import(ORCH_PATH);
import fs from "node:fs";
import { execSync, spawn } from "node:child_process";

// Ensure bsk_relay is running so container browser extensions can bridge to bsk daemon
try {
  const p = execSync("pgrep -f 'scripts/bsk_relay.mjs' || true", { encoding: "utf-8" }).trim();
  if (!p) {
    const relayScript = path.join(ROOT, "scripts", "bsk_relay.mjs");
    if (fs.existsSync(relayScript)) {
      const child = spawn("node", [relayScript], { detached: true, stdio: "ignore" });
      child.unref();
      console.log(`[bsk_relay] Auto-started bsk relay daemon (PID ${child.pid})`);
    }
  }
} catch {}

const args = process.argv.slice(2);
let singlePort = null;
let parallel = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--single" && i + 1 < args.length) {
    singlePort = args[i + 1];
    i++;
  } else if (args[i] === "--parallel") {
    parallel = true;
  }
}
let ports;
if (singlePort) {
  ports = [singlePort];
} else if (parallel) {
  ports = ["3013", "3014"];
} else {
  ports = ["3013"]; // default: single-agent (memory-safe)
}

console.log(`🚀 Deploying ${ports.length} survey agent(s): [${ports.join(", ")}]...`);

for (const port of ports) {
  const item = FLEET.find(f => f.port === Number(port));
  if (!item) {
    console.warn(`⚠️  Port ${port} not found in fleet configuration. Skipping.`);
    continue;
  }
  try {
    // Read-only probe via BidiClient; attach to the configured existing session.
    // Do not create/delete sessions or launch a browser from deployment readiness.
    await withBidiClient(port, { timeoutMs: 5000 }, async bidi => {
      const status = await bidi.bidi("session.status", {}, 5000);
      if (typeof status.result?.ready !== "boolean") {
        throw new Error("Invalid BiDi session.status response");
      }
      // ready=false is normal for an existing session: no new session can be created.
    });
    const res = await deployAgent(item, ROOT);
    if (res.ok) {
      console.log(`✅ [Port ${port}] Deployed ${item.platform} (${item.container}) -> Driver PID: ${res.pid}`);
    } else {
      console.error(`❌ [Port ${port}] Deployment failed:`, res.error);
    }
  } catch (e) {
    console.error(`❌ [Port ${port}] Deployment error:`, e.message);
  }
}

console.log("\nFleet deployment completed.");
