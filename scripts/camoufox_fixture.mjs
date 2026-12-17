// Explicit CLI integration run. Create a fresh browser before allowing any actions.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {fixtureProfile} from "./profile.mjs";
import {runNativeAgent} from "./native_agent.mjs";
import {defaultApprovePayload} from "./native_ai_provider.mjs";
import {readAll} from "./earnings_ledger.mjs";

const model="qwen4-35b-a3b-uncensored-nvfp4";
const docker=(...args)=>execFileSync("docker",args,{encoding:"utf8",timeout:12000,stdio:["ignore","pipe","pipe"]}).trim();

async function verify({port,dir,authorized,attempt},signal){
  assert.ok([3013,3014].includes(port) && authorized && attempt===1 && dir===process.env.SURVEY_DATA_DIR);
  const endpoint=process.env.BASALT_TEST_URL;
  if(!/^http:\/\/tank\.[a-z0-9-]+\.ts\.net:8091\/v1$/.test(endpoint)) throw Error("Set BASALT_TEST_URL to the tank Basalt v1 endpoint");
  assert.equal(process.env.SURVEY_SKIP_ENV_FILES,"1");
  const colour=fixtureProfile.read("colour"),shape=fixtureProfile.read("shape");
  const profilePath=path.join(dir,port+"-study.json");
  fs.writeFileSync(profilePath,JSON.stringify({interests:["colour: "+colour,"shape: "+shape]}));
  const root="/study-"+randomUUID();
  const siteUrl="http://127.0.0.1:8199"+root+"/surveys";
  const image="survey-orchestrator-camoufox-"+port+":latest";
  const study=fs.readFileSync(new URL("./camoufox_study.mjs",import.meta.url),"utf8");
  const name="survey-proof-"+randomUUID();
  const calls=[];
  let id;
  try {
    signal.throwIfAborted();
    id=docker("run","--pull=never","--rm","-d","--name",name,"--shm-size=1g",
      "--tmpfs","/config:rw,size=512m","-p","127.0.0.1:"+port+":3000",
      "-e","DEFAULT_URL="+siteUrl,"-e","STUDY_PATH="+root,"-e","STUDY_PORT="+port,
      "-e","STUDY_COLOUR="+colour,"-e","STUDY_SHAPE="+shape,"-e","STUDY_SOURCE="+study,
      "--entrypoint","/bin/sh",image,"-c",'node --input-type=module -e "$STUDY_SOURCE" & exec /init');
    const imageId=docker("inspect","--format","{{.Image}}",id);
    const viewer="http://127.0.0.1:"+port+"/wd";
    let session;
    for(let i=0;i<90;i++){
      await sleep(1000,undefined,{signal});
      try{
        const get=async suffix=>(await fetch(viewer+suffix,{redirect:"error",signal:AbortSignal.timeout(2000)})).json();
        const current=await get("/current-session");
        const sid=current.sessionId??current.value?.sessionId;
        if(sid && (await get("/session/"+encodeURIComponent(sid)+"/url")).value===siteUrl){
          session=sid;
          break;
        }
      }catch{}
    }
    if(!session) throw Error("Camoufox did not open the isolated study");
    const version=docker("exec",id,"geckodriver","--version").split("\n")[0];
    const binary=docker("exec",id,"node","-e",`
      const fs=require("node:fs");
      for(const pid of fs.readdirSync("/proc").filter(s=>/^\\d+$/.test(s))){
        try{
          const exe=fs.readFileSync("/proc/"+pid+"/cmdline","utf8").split("\\0")[0];
          if(exe.endsWith("/camoufox-browser")){ console.log(exe); break; }
        }catch{}
      }`);
    assert.equal(binary,"/usr/local/bin/camoufox-browser");
    process.send({event:"container",port,id,imageId,version,binary,simulated:true});
    const row=await runNativeAgent({
      port,siteUrl,profilePath,dataDir:dir,authorized,simulated:true,provider:"openai-compatible",model,
      env:{SURVEY_AI_BASE_URL:endpoint,[`SURVEY_BALANCE_SELECTOR_${port}`]:"#balance"},
      approvePayload:(url,body)=>url===endpoint+"/chat/completions" && defaultApprovePayload(url,body)
        && body.includes("http://127.0.0.1:8199"+root+"/") && !body.includes("@"),
      aiFetchFn:async(url,init)=>{
        assert.equal(init.headers.Authorization,undefined);
        const response=await fetch(url,init);
        const data=await response.clone().json();
        calls.push({model:data.model,id:data.id,status:response.status,tokens:data.usage?.total_tokens});
        return response;
      },
      emit:event=>{if(event.event!=="summary") process.send(event);}
    },signal);
    const audit=JSON.parse(docker("exec",id,"cat","/tmp/study.json"));
    const ledger=readAll({simulated:true}).filter(r=>r.port===port).map(r=>r.balance_raw);
    process.send({event:"proof",port,simulated:true,calls,audit,ledger,state:row.final_state,reason:row.quit_reason});
    assert.equal(row.final_state,"complete",row.quit_reason||"Incomplete");
    assert.ok(calls.length>=2 && calls.every(c=>c.status===200 && c.model===model && c.id));
    assert.deepEqual(audit.posts,[["/shape","colour="+colour],["/submit","shape="+shape]]);
    assert.ok(audit.receipt && row.submission_receipt.includes(audit.receipt));
    assert.ok(row.completion_confirmed && row.credit_verified && row.credit_usd===1);
    assert.equal(row.questions_answered,2);
    assert.equal(row.manual_actions,0);
    for(const value of [colour,shape])
      assert.ok(audit.events.some(([type,,v])=>type==="input" && v===value));
    assert.equal(audit.events.filter(([type])=>type==="submit").length,2);
    const opening=port===3013?500:700;
    assert.deepEqual(ledger,[opening,opening+100]);
    assert.deepEqual(audit.balances,ledger);
    assert.equal(row.opening_balance_usd,opening/100);
    assert.equal(row.closing_balance_usd,opening/100+1);
    assert.equal(readAll().length,0);
    const marker=JSON.parse(fs.readFileSync(row.marker,"utf8"));
    assert.ok(marker.simulated && marker.run_id===row.run_id && marker.port===port);
    return {...row,dir};
  } finally {
    if(id) docker("rm","-f",id);
  }
}

if(process.send) process.once("message",async config=>{
  const stop=new AbortController();
  process.once("SIGTERM",()=>stop.abort(Error("shutdown")));
  try{process.send(await verify(config,stop.signal));}
  catch(error){
    process.send({event:"summary",port:config.port,simulated:true,final_state:"crashed",
      quit_reason:String(error.stderr||error.message).slice(0,350)});
  }finally{process.disconnect();}
});
