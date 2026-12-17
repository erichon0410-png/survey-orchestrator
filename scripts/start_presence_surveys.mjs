#!/usr/bin/env node
import {fileURLToPath} from "node:url";
import {nativeCLI, selectedHarness} from "./native_harness.mjs";
import {deployFleet} from "./deploy_fleet.mjs";

export async function presence(args,run=nativeCLI,deploy=deployFleet) {
  if(args.includes("--parallel") || args.includes("--single")) throw Error("Presence uses port 3014");
  const argv=["--single","3014",...args];
  if(selectedHarness(args)==="native") return run(true,argv);
  return deploy(argv);
}
if(process.argv[1]===fileURLToPath(import.meta.url)) {
  try {
    const results=await presence(process.argv.slice(2));
    if(results?.some(r=>!r.ok)) { console.error(results); process.exitCode=1; }
  } catch(e){console.error(e.message);process.exitCode=2;}
}
