import fs from "node:fs";
import path from "node:path";

export async function limitedRestart(port,logs,start,now=Date.now()) {
  if(![3013,3014].includes(port)) throw Error("Inactive port");
  fs.mkdirSync(logs,{recursive:true});
  const file=path.join(logs,"restart-"+port+".json");
  const lock=file+".lock";
  let fd;
  try { fd=fs.openSync(lock,"wx",0o600); }
  catch(e){ if(e.code==="EEXIST") return {ok:false,error:"repair in progress"}; throw e; }
  try {
    const attempts=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,"utf8")):[];
    if(!Array.isArray(attempts)||!attempts.every(Number.isFinite)) throw Error("Invalid restart history");
    const recent=attempts.filter(t=>now-t<3600000);
    if(recent.length>=4) return {ok:false,error:"restart cap",resumeAt:recent[0]+3600000};
    const tmp=file+"."+process.pid+".tmp";
    fs.writeFileSync(tmp,JSON.stringify([...recent,now]),{mode:0o600});
    fs.renameSync(tmp,file);
    return await start();
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

export function wakeDelay(now,limit,...maps) {
  let ms=limit;
  for(const map of maps) for(const value of map.values()) {
    const at=value?.resumeAt??value;
    if(Number.isFinite(at)) ms=Math.min(ms,Math.max(0,at-now));
  }
  return ms;
}

export function validQuota(data,provider,now=Date.now()) {
  const from=Date.parse(data?.ts),until=Date.parse(data?.expires_at);
  return data?.type==="usage_limit_exhausted" && data.source==="provider_response" &&
    data.scope==="fleet" && !!provider && data.provider===provider &&
    [3013,3014].includes(data.port) && from<=now && now<until;
}
