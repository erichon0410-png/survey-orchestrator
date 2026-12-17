#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ROOT, FLEET, deployAgent, selectSupervisorPorts } from "./fleet_registry.mjs";

export async function deployFleet(args, {run = execFileSync, deploy = deployAgent, env = process.env} = {}) {
  const results = [];
  for (const port of selectSupervisorPorts(args, env)) {
    const item = FLEET.find(f => f.port === port);
    try {
      run("docker", ["compose","up","-d",item.service], {cwd:ROOT, timeout:60000, stdio:"ignore"});
      results.push({port, ...await deploy(item, ROOT, {args, env})});
    } catch (e) { results.push({port, ok:false, error:e.message}); }
  }
  return results;
}

import { nativeCLI, selectedHarness } from "./native_harness.mjs";
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (selectedHarness()==="native") await nativeCLI(true);
  else {
    const results=await deployFleet(process.argv.slice(2));
    console.log(results);
    if (results.some(result=>!result.ok)) process.exitCode=1;
  }
}
