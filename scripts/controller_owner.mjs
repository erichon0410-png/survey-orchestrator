import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import {fileURLToPath} from "node:url";

const repo=fileURLToPath(new URL("../",import.meta.url));
const scope=createHash("sha256").update(fs.realpathSync(repo)).digest("hex").slice(0,20);

// Acquire the whole selection before launching anything. Hold it until every
// child has closed, even if a sibling failed. A stale lock fails closed.
export async function withOwners(ports,work,{list,dir=os.tmpdir()}={}) {
  const handoffPid=(process.env.SURVEY_OWNER_HANDOFF_PID||"").trim();
  delete process.env.SURVEY_OWNER_HANDOFF_PID;
  const validHandoff=/^\d+$/.test(handoffPid)?handoffPid:null;
  const locks=[];
  try {
    for(const port of [...ports].sort()) {
      if(![3013,3014].includes(port)) throw Error("Inactive port");
      const file=path.join(dir,"survey-owner-"+scope+"-"+port+".lock");
      for(let waitMs=0;;waitMs+=25) {
        try {fs.writeFileSync(file,String(process.pid),{flag:"wx",mode:0o600}); break;}
        catch(e){
          if(e.code==="EEXIST" && validHandoff && waitMs<1500) {
            let owner="";
            try{owner=fs.readFileSync(file,"utf8").trim();}catch{}
            if(!owner || owner===validHandoff) {await new Promise(r=>setTimeout(r,25)); continue;}
          }
          if(e.code==="EEXIST") throw Error("Controller already owns port "+port);
          throw e;
        }
      }
      locks.push(file);
    }
    const processes=(list??(await import("./stop_fleet.mjs")).getFleetProcesses)();
    if(processes.some(p=>["survey_driver","autonomous_survey_loop"].includes(p.name) && ports.includes(+p.port)))
      throw Error("Existing controller detected");
    return await work();
  } finally {for(const file of locks) fs.unlinkSync(file);}
}
