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
import { bootstrapBidiSession, deleteBidiSession } from "./cdp_readonly.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ORCH_PATH = process.env.DSH_ORCHESTRATOR || path.join(os.homedir(), ".dsh", "plugins", "dsh-survey-orchestrator", "lib", "orchestrator.js");
const { FLEET, deployAgent } = await import(ORCH_PATH);
import { execFileSync } from "node:child_process";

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
  if (![3013, 3014].includes(Number(port))) {
    console.warn(`Port ${port} is inactive or unsupported. Skipping.`);
    continue;
  }
  if (!item) {
    console.warn(`⚠️  Port ${port} not found in fleet configuration. Skipping.`);
    continue;
  }
  let session;
  const binding = `BIDI_WS_URL_${port}`;
  const previous = process.env[binding];
  try {
    // Start only the selected service. Explicit service selection permits 3014's
    // compose profile without bringing up inactive ports or an entire old fleet.
    const service = `browser-${String(Number(port) - 3010).padStart(2, "0")}`;
    execFileSync("docker", ["compose", "up", "-d", service], { cwd: ROOT, timeout: 60_000, stdio: "ignore" });
    session = await bootstrapBidiSession(port, { timeoutMs: 30_000 });
    // deployAgent inherits the environment for its detached survey_driver child.
    // Publish also supports independent status/read-only processes, not just children.
    process.env[binding] = session.webSocketUrl;
    const res = await deployAgent(item, ROOT);
    if (!res.ok) throw new Error(res.error || "Driver deployment failed");
    console.log(`✅ [Port ${port}] Deployed ${item.platform} (${item.container}) -> Driver PID: ${res.pid}`);
  } catch (e) {
    if (session?.created) {
      try { await deleteBidiSession(port, session); }
      catch (cleanup) { console.error(`❌ [Port ${port}] Bootstrap cleanup error:`, cleanup.message); }
    }
    console.error(`❌ [Port ${port}] Deployment error:`, e.message);
  } finally {
    if (previous === undefined) delete process.env[binding];
    else process.env[binding] = previous;
  }
}

console.log("\nFleet deployment completed.");
