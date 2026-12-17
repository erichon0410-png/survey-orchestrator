import {runNativeAgent} from "./native_agent.mjs";
import {inspectBrowser} from "./native_browser.mjs";
import {waitForHumanInputResponse} from "./respondent_profile.mjs";
import {withOwners} from "./controller_owner.mjs";
import {fork} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {bounded} from "./fixture_provider.mjs";

// Route before any browser, Docker or supervisor startup.
export function selectedHarness(argv=process.argv.slice(2),env=process.env) {
  const i=argv.indexOf("--harness");
  const name=i<0 ? env.SURVEY_HARNESS || "dsh" : argv[i+1];
  if(!["native","dsh","codex"].includes(name) || i!==argv.lastIndexOf("--harness") ||
     argv.some(arg=>arg.startsWith("--harness="))) throw Error("Invalid harness selection");
  if(name!=="native" && (argv.includes("--fixture") || argv.includes("--max-surveys") || argv.includes("--watch") ||
     argv.includes("--read-only") || argv.includes("--authorized") || argv.includes("--allow-consent")))
    throw Error("Native options require --harness native");
  if(name==="native" && argv.includes("--supervisor"))
    throw Error("Native mode does not support --supervisor");
  return name;
}

export const LIMIT_MS=900_000;
export function nativeConfig(argv,env={},fleet=false) {
  const args=new Map();
  for(let i=0;i<argv.length;i++) {
    const flag=argv[i];
    if(args.has(flag)) throw Error("Duplicate flag");
    if(flag==="--watch" || flag==="--read-only" || flag==="--authorized" || flag==="--allow-consent" || (fleet && flag==="--parallel")) {args.set(flag,true); continue;}
    if(!["--harness","--fixture","--max-surveys","--provider","--model",fleet?"--single":"--port"].includes(flag) ||
       !argv[i+1] || argv[i+1].startsWith("--")) throw Error("Unknown or incomplete option");
    args.set(flag,argv[++i]);
  }
  if((args.get("--harness")??env.SURVEY_HARNESS)!=="native") throw Error("Expected native mode");
  const single=args.get(fleet?"--single":"--port");
  const parallel=fleet && (args.has("--parallel") || (!single && env.FLEET_PARALLEL==="1"));
  if(single && parallel || !(["3013","3014"].includes(single) || (fleet && !single))) throw Error("Invalid port selection");
  const limit=args.get("--max-surveys")??"1";
  const target=env.DAILY_TARGET_USD??"5";
  if(!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(+limit) ||
    !/^\d+(?:\.\d{1,2})?$/.test(target) || !(+target>0) || !Number.isSafeInteger(Math.round(+target*100)))
    throw Error("Invalid limit or target");
  const fixture=args.get("--fixture")??null;
  const watch=args.has("--watch");
  const readOnly=args.has("--read-only");
  if ((watch || readOnly) && fixture) throw Error("--watch is only available for existing browsers");
  if ((watch || readOnly) && +limit!==1) throw Error("Browser inspection supports one attachment per port");
  if(fixture==="camoufox" && (+limit!==1 || !args.has("--authorized") ||
      args.has("--allow-consent") || args.has("--provider") || args.has("--model")))
    throw Error("Camoufox requires --authorized, one attempt and the fixed Basalt provider");
  if(fixture && !["camoufox","success","screenout","challenge","auth","timeout","delayed","missing","currency","stuck"].includes(fixture))
    throw Error("Unknown fixture");
  const out={ports:parallel?[3013,3014]:[Number(single??3013)],targetUsd:+target,maxSurveys:+limit,fixture,watch};
  if (readOnly) out.readOnly=true;
  if (args.has("--authorized")) out.authorized=true;
  if (args.has("--allow-consent")) out.allowConsent=true;
  if (args.has("--provider")) out.provider=args.get("--provider");
  if (args.has("--model")) out.model=args.get("--model");
  return out;
}

export async function watchTurn(work,{signal,now=Date.now,clock=globalThis,emit=()=>{}}={}) {
  const stop=new AbortController();
  const abort=()=>stop.abort(signal.reason);
  signal?.throwIfAborted();
  signal?.addEventListener("abort",abort,{once:true});
  let last=now(), signature, warned=false;
  const progress=key=>{
    if(key!==signature) {signature=key; last=now(); warned=false;}
  };
  const heartbeat=clock.setInterval(()=>{
    const elapsed=now()-last;
    emit({event:"heartbeat",elapsed});
    if(elapsed>=270000) stop.abort(Error("stall"));
    else if(elapsed>=180000 && !warned) {warned=true;emit({event:"stall_warning"});}
  },30000);
  const deadline=clock.setTimeout(()=>stop.abort(Error("deadline")),LIMIT_MS);
  try {return await bounded(s=>work(s,progress),stop.signal);}
  finally {
    clock.clearTimeout(deadline);
    clock.clearInterval(heartbeat);
    signal?.removeEventListener("abort",abort);
  }
}

export async function runConfigured(config,launch,signal) {
  const outcomes=await Promise.allSettled(config.ports.map(async port=>{
    const results=[];
    for(let n=0;n<config.maxSurveys;n++){
      signal?.throwIfAborted();
      const row=await launch({...config,port,attempt:n+1},signal);
      results.push(row);
      if(row.final_state!=="complete" || row.target_reached) break;
    }
    return results;
  }));
  const failure=outcomes.find(r=>r.status==="rejected");
  if(failure) throw failure.reason;
  return outcomes.map(r=>r.value);
}

export function launchFixture(config,signal) {
  return new Promise((resolve,reject)=>{
    signal?.throwIfAborted();
    const {port,dir}=config;
    const env={SURVEY_DATA_DIR:dir,HOME:dir,PATH:process.env.PATH};
    const camoufox=config.fixture==="camoufox";
    if(camoufox) {
      const socket=process.env.DOCKER_HOST || "unix:///var/run/docker.sock";
      if(!socket.startsWith("unix:///")) throw Error("Camoufox requires a local Docker socket");
      env.DOCKER_HOST=socket;
      env.BASALT_TEST_URL=process.env.BASALT_TEST_URL || "";
      env.SURVEY_SKIP_ENV_FILES="1";
    } else {
      env.PLAYWRIGHT_BROWSERS_PATH=process.env.PLAYWRIGHT_BROWSERS_PATH ||
        path.join(os.homedir(),process.platform==="darwin"?"Library/Caches/ms-playwright":".cache/ms-playwright");
    }
    const worker=fork(new URL(camoufox?"./camoufox_fixture.mjs":"./native_fixture.mjs",import.meta.url),[],{env,execArgv:[],silent:true});
    worker.stdout.resume();
    worker.stderr.resume();
    let result,termination;
    const kill=()=>worker.kill("SIGKILL");
    function stop() {
      if(termination) return;
      worker.kill("SIGTERM");
      termination=setTimeout(kill,camoufox?15000:1000);
    }
    const timeout=setTimeout(stop,LIMIT_MS);
    signal?.addEventListener("abort",stop,{once:true});
    worker.on("message",msg=>{
      if(msg.event==="summary") result=msg;
      else console.log(JSON.stringify(msg));
    });
    worker.once("error",()=>{ result=null; });
    worker.once("close",()=>{
      clearTimeout(timeout);
      clearTimeout(termination);
      signal?.removeEventListener("abort",stop);
      const summary=result??{event:"summary",port,simulated:true,final_state:"crashed",quit_reason:"worker_terminated"};
      console.log(JSON.stringify(summary));
      resolve(summary);
    });
    worker.send({...config,runId:randomUUID()});
  });
}

export async function runNative(config,signal,{inspect,execute,fixture=launchFixture,emit=console.log,ownership,env=process.env}={}) {
  return withOwners(config.ports,()=>{
    if(config.fixture) {
      const dir=fs.mkdtempSync(path.join(os.tmpdir(),"survey-simulation-"));
      return runConfigured({...config,dir},fixture,signal);
    }
    if(config.watch || config.readOnly || typeof inspect==="function") {
      const runInspect=inspect??inspectBrowser;
      return runConfigured(config,async ({port,watch},active)=>{
        const result=await runInspect({port,watch},active);
        emit(JSON.stringify(result));
        return result;
      },signal);
    }
    if(!execute) {
      if(env.SURVEY_CREDENTIALS_CONTAINED!=="1") throw Error("Confirm credential containment before live execution");
      const profiles=new Map();
      for(const port of config.ports) {
        const file=env["SURVEY_PROFILE_PATH_"+port] || env.SURVEY_PROFILE_PATH;
        if(!file || !fs.statSync(file,{throwIfNoEntry:false})?.isFile())
          throw Error("Missing approved respondent profile for "+port);
        profiles.set(port,file);
      }
      if(!config.provider && !env.SURVEY_AI_PROVIDER && !env.SURVEY_MODEL_PROVIDER)
        throw Error("Select an explicit live AI provider");
      execute=(opts,active)=>runNativeAgent({...opts,env,profilePath:profiles.get(opts.port)},active);
    }
    // Wait up to 30 seconds by default for the operator to answer
    // via <port>_human_input_<runId>.response.json instead of the run exiting.
    const resumeHumanInput = env.SURVEY_HUMAN_INPUT_RESUME !== "0";
    return runConfigured(config,(opts,active)=>execute({
      ...opts,
      ...(resumeHumanInput ? {
        requestHumanInput: req => waitForHumanInputResponse({
          port: opts.port,
          runId: req.runId,
          ...(req.inboxDir ? { inboxDir: req.inboxDir } : {}),
          signal: req.signal ?? active,
        }),
      } : {}),
      emit: line => emit(typeof line === "string" ? line : JSON.stringify(line)),
    },active),signal);
  },ownership);
}

export async function nativeCLI(fleet=false,argv=process.argv.slice(2)) {
  const stop=new AbortController();
  const cancel=()=>stop.abort(Error("shutdown"));
  try {
    const config=nativeConfig(argv,process.env,fleet);
    if(config.fixture==="currency" && config.ports.includes(3014)) throw Error("Unsupported currency fixture");

    process.once("SIGTERM",cancel);
    process.once("SIGINT",cancel);
    const results=await runNative(config,stop.signal);
    if(results.flat().some(r=>["crashed","unavailable"].includes(r.final_state) || (r.read_only && r.quit_reason==="timeout"))) process.exitCode=1;
  } catch(error) {console.error(error.message);process.exitCode=2;}
  finally {process.off("SIGTERM",cancel);process.off("SIGINT",cancel);}
}
