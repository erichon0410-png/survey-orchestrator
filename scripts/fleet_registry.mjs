import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { bootstrapBidiSession, deleteBidiSession } from "./cdp_readonly.mjs";
import { dataPaths } from "./data_paths.mjs";
import { redact } from "./redact.mjs";

export const ROOT = process.env.SURVEY_ROOT || fileURLToPath(new URL("../", import.meta.url));
export const FLEET = Object.freeze([
  Object.freeze({port:3013, platform:"SurveyJunkie", container:"SurveyCompleter-gmail-03", service:"browser-03"}),
  Object.freeze({port:3014, platform:"Swagbucks", container:"SurveyCompleter-gmail-04", service:"browser-04"}),
]);

export function selectSupervisorPorts(args = process.argv.slice(2), env = process.env) {
  const single = args.indexOf("--single");
  if (single >= 0) {
    const port = Number(args[single + 1]);
    if (!FLEET.some(item => item.port === port)) throw new Error("Inactive or unsupported port");
    return [port];
  }
  return args.includes("--parallel") || env.FLEET_PARALLEL === "1" ? [3013, 3014] : [3013];
}

export function isContainerRunning(container, run = execFileSync) {
  if (!FLEET.some(item => item.container === container)) return false;
  try {
    return run("docker", ["inspect", "-f", "{{.State.Running}}", container],
      {encoding:"utf8", timeout:5000, stdio:["ignore","pipe","ignore"]}).trim() === "true";
  } catch { return false; }
}

export async function launchNode(script, args, root, env, logName, spawnFn = spawn) {
  const {logs} = dataPaths(root, env);
  fs.mkdirSync(logs, {recursive:true});
  const fds = [];
  try {
    for (const ext of ["stdout","stderr"]) fds.push(fs.openSync(path.join(logs, logName+"."+ext), "a", 0o600));
    const child = spawnFn(process.execPath, [path.join(root, "scripts", script), ...args],
      {cwd:root, env, detached:true, stdio:["ignore", ...fds]});
    await once(child, "spawn");
    child.unref();
    return child.pid;
  } finally { for (const fd of fds) fs.closeSync(fd); }
}

import {withOwners} from "./controller_owner.mjs";
import {limitedRestart} from "./lifecycle.mjs";
export async function deployAgent(item, root=ROOT, options={}) {
  if (!FLEET.some(f=>f.port===item.port && f.container===item.container)) return {ok:false,error:"Inactive port or mismatched container"};
  try {
    return await withOwners([item.port],()=>limitedRestart(item.port,dataPaths(root,options.env).logs,
      ()=>startDriver(item,root,options)),options.ownership);
  } catch(e) {return {ok:false,error:redact(e.message)};}
}
async function startDriver(item, root, {
  bootstrap = bootstrapBidiSession, release = deleteBidiSession, launch = launchNode,
  env = process.env, args = [],
} = {}) {
  const {port} = item;
  if (!FLEET.some(f => f.port === port && f.container === item.container))
    return {ok:false, error:"Inactive port or mismatched container"};
  const harnessIndex = args.indexOf("--harness");
  const harness = harnessIndex >= 0 && args[harnessIndex + 1]
    ? args[harnessIndex + 1]
    : (env.SURVEY_HARNESS || "dsh");
  let session;
  try {
    let options;
    let extraEnv = {};
    if (harness === "native") {
      // Continuous native execution: survey_driver routes to nativeCLI, which
      // attaches to the container's existing BiDi session (no session stealing).
      // Bounded by --max-surveys and the supervisor's restart cap.
      options = ["--port", String(port), "--harness", "native"];
      for (const flag of ["--max-surveys","--provider","--model"]) {
        const i = args.indexOf(flag);
        if (i >= 0 && args[i+1] && !args[i+1].startsWith("--")) options.push(flag, args[i+1]);
      }
      if (args.includes("--authorized") || env.SURVEY_AUTHORIZED_AUTOMATION === "1") options.push("--authorized");
      if (args.includes("--allow-consent") || env.SURVEY_ALLOW_CONSENT === "1") options.push("--allow-consent");
      extraEnv = { SURVEY_OWNER_HANDOFF_PID: String(process.pid) };
    } else {
      const prompt = path.join(root, "prompts", "survey_agent_prompt.txt");
      fs.accessSync(prompt, fs.constants.R_OK);
      options = ["--port", String(port), "--marker", "codex exec bound port "+port, "--prompt-file", prompt];
      for (const flag of ["--harness","--provider","--model","--preset","--effort"]) {
        const i = args.indexOf(flag);
        if (i >= 0 && args[i+1] && !args[i+1].startsWith("--")) options.push(flag, args[i+1]);
      }
    }
    session = await bootstrap(port, {timeoutMs:30000});
    const pid = await launch("survey_driver.mjs", options, root,
      {...env, ...extraEnv, ["BIDI_WS_URL_"+port]:session.webSocketUrl}, "agent_"+port+"_driver");
    if (!pid) throw new Error("Driver spawn failed");
    return {ok:true, pid};
  } catch (error) {
    let message = error.message;
    if (session?.created) {
      try { await release(port, session); }
      catch (cleanup) { message += " (session cleanup failed: "+cleanup.message+")"; }
    }
    return {ok:false, error:redact(message)};
  }
}
