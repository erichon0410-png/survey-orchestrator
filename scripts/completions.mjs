import fs from "node:fs";
import path from "node:path";
import { accountingTime, cents, eventId } from "./balance_accounting.mjs";
import { dataPaths } from "./data_paths.mjs";

export function emitSurveyCompletedMarker(port, { runId, ts = new Date().toISOString(), earned_usd = null,
  inboxDir = path.join(dataPaths().reports,"inbox"), simulated = false }) {
  if (![3013,3014].includes(port) || typeof runId !== "string" || !runId.trim()) throw Error("Missing run identity");
  if (earned_usd !== null) cents(earned_usd);
  const id = eventId("completion",port,runId);
  const row = {version:2, type:"survey_completed", status:"completed", event_id:id, port, run_id:runId,
    ts, date:accountingTime(ts).date, earned_usd, simulated};
  fs.mkdirSync(inboxDir,{recursive:true});
  const file = path.join(inboxDir,port+"_survey_completed_"+id+".json");
  const temp = file+"."+process.pid+".tmp";
  fs.writeFileSync(temp,JSON.stringify(row)+"\n",{mode:0o600,flag:"wx"});
  try { fs.linkSync(temp,file); }
  catch(e) { if (e.code !== "EEXIST") throw e; }
  finally { fs.unlinkSync(temp); }
  return file;
}

export function scanSurveyCompletionMarkers(inboxDir, processedDir, {simulated=false}={}) {
  const days = new Map(), seen = new Set();
  function visit(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      const file = path.join(dir,entry.name);
      if (entry.isDirectory()) { visit(file); continue; }
      if (!entry.isFile() || !/^301[34]_survey_completed_.*\.json$/.test(entry.name)) continue;
      try {
        const r=JSON.parse(fs.readFileSync(file,"utf8"));
        if (r.type!=="survey_completed" || r.status!=="completed" || r.simulated!==simulated ||
            !r.run_id || ![3013,3014].includes(r.port) || !entry.name.startsWith(r.port+"_") ||
            r.event_id!==eventId("completion",r.port,r.run_id) || seen.has(r.event_id) ||
            !/^\d{4}-\d\d-\d\d$/.test(r.date)) continue;
        const value = r.earned_usd == null ? null : cents(r.earned_usd);
        seen.add(r.event_id);
        const key = r.port+"/"+r.date;
        const day = days.get(key) ?? {port:r.port,date:r.date,count:0,totalCents:0};
        day.count++;
        day.totalCents = day.totalCents===null || value===null ? null : day.totalCents+value;
        days.set(key,day);
      } catch { /* Ignore malformed or concurrently moved files. */ }
    }
  }
  visit(processedDir);
  visit(inboxDir);
  return days;
}
