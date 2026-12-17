#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, launchNode, selectSupervisorPorts } from "./fleet_registry.mjs";
import { getFleetProcesses } from "./stop_fleet.mjs";
import { dataPaths } from "./data_paths.mjs";

export async function startSupervisor(args, {env = process.env, launch = launchNode,
  list = () => getFleetProcesses({supervisorOnly:true})} = {}) {
  const ports = selectSupervisorPorts(args, env);
  const {logs} = dataPaths(ROOT, env);
  fs.mkdirSync(logs, {recursive:true});
  const file = path.join(logs, "supervisor.pid");
  const lock = file + ".lock";
  const fd = fs.openSync(lock, "wx", 0o600);
  try {
    const current = list()[0];
    const pid = current?.pid ?? await launch("fleet_supervisor.mjs", args, ROOT, env, "supervisor");
    fs.writeFileSync(file, String(pid)+"\n", {mode:0o600});
    return current ? {pid, alreadyRunning:true} : {pid, ports};
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

import { nativeCLI, selectedHarness } from "./native_harness.mjs";
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (selectedHarness()==="native") await nativeCLI(true);
  else console.log(await startSupervisor(process.argv.slice(2)));
}
