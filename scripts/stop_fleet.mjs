#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { FLEET } from "./fleet_registry.mjs";
const root = fileURLToPath(new URL("../", import.meta.url));
export const FLEET_CONTAINERS = Object.freeze(FLEET.map(f => f.container));
const scripts = new Set(["fleet_supervisor", "survey_driver", "autonomous_survey_loop",
  "auto_fixer", "monitor_3h", "start_presence_surveys", "bsk_relay"]);

export function getFleetProcesses({
  psOutput = execFileSync("ps", ["-axww", "-o", "pid=,lstart=,comm=,args="], { encoding: "utf8" }),
  currentPid = process.pid, supervisorOnly = false,
  cwdOf = pid => execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"],
    { encoding: "utf8" }).match(/^n(.+)$/m)?.[1],
} = {}) {
  const matches = [];
  for (const line of psOutput.split("\n")) {
    const row = line.trim().match(/^(\d+)\s+((?:\S+\s+){4}\S+)\s+(\S+)\s+(\S+)\s+(.+)$/);
    if (!row) continue;
    const [, id, started, comm, executable, args] = row;
    const pid = Number(id);
    if (pid <= 1 || pid === currentPid || pid === process.ppid ||
        path.basename(comm) !== "node" || path.basename(executable) !== "node") continue;
    const match = args.match(/^(.*?scripts\/([\w]+)\.mjs)(?:\s+(.*))?$/);
    if (!match || !scripts.has(match[2])) continue;
    const [, script, name, flags = ""] = match;
    if (script !== path.join(root, "scripts", name + ".mjs") && !/^(?:\.\/)?scripts\/\w+\.mjs$/.test(script)) continue;
    if (supervisorOnly && name !== "fleet_supervisor") continue;
    if (name === "survey_driver" && !/^--port 301[34](?: |$)/.test(flags)) continue;
    if (name === "autonomous_survey_loop" && !/^301[34](?: |$)/.test(flags)) continue;
    let resolved;
    try { resolved = path.isAbsolute(script) ? script : path.resolve(cwdOf(pid), script); }
    catch { continue; }
    if (resolved !== path.join(root, "scripts", name + ".mjs")) continue;
    matches.push({ pid, started, name, port: flags.match(/^(?:--port )?(301[34])\b/)?.[1] });
  }
  return matches;
}

export function terminateDriver(port, list = getFleetProcesses, signal = process.kill) {
  for (const p of list()) {
    if (p.name !== "survey_driver" || p.port !== String(port)) continue;
    if (list().some(q => q.pid === p.pid && q.started === p.started && q.name === p.name && q.port === p.port))
      signal(p.pid, "SIGTERM");
  }
}

export async function stopFleet({ timeoutMs = 1200, supervisorOnly = false,
  stopContainers = !supervisorOnly, list = () => getFleetProcesses({ supervisorOnly }),
  signal = process.kill, docker = args => execFileSync("docker", args, {stdio:"ignore"}) } = {}) {
  const initial = list();
  const stillOwned = p => list().some(q => q.pid === p.pid && q.started === p.started &&
    q.name === p.name && q.port === p.port);
  for (const sig of ["SIGTERM", "SIGKILL"]) {
    const live = initial.filter(stillOwned);
    if (!live.length) break;
    for (const p of live) {
      if (!stillOwned(p)) continue;
      try { signal(p.pid, sig); } catch (e) { if (e.code !== "ESRCH") throw e; }
    }
    const until = Date.now() + timeoutMs;
    while (Date.now() < until && live.some(stillOwned)) await delay(100);
  }
  const remainingPids = initial.filter(stillOwned).map(p => p.pid);
  const failedContainers = [];
  if (stopContainers) for (const container of FLEET_CONTAINERS) {
    try { docker(["stop", "-t", "2", container]); } catch { failedContainers.push(container); }
  }
  return { ok: !remainingPids.length && !failedContainers.length, remainingPids, failedContainers };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await stopFleet({ supervisorOnly: process.argv.includes("--supervisor-only") });
  console.log(result);
  if (!result.ok) process.exitCode = 1;
}
