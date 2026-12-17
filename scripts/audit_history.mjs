// Read-only inventory. All candidate removals are simulated on a disposable copy.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {createHash} from "node:crypto";
import {fileURLToPath} from "node:url";
import {dataPaths} from "./data_paths.mjs";

const hash = data => createHash("sha256").update(data).digest("hex");
const knownFixtures = new Set(["_test:drop@example.com","_test:sync_test@example.com",
  "_test:double_count@example.com","_test:selftest@example.com"]);
function inspect(bytes) {
  const balances = new Map(), candidates = [], retained = [];
  const lines = bytes.toString("utf8").match(/[^\n]*\n|[^\n]+$/g) ?? [];
  for (const [index,line] of lines.entries()) {
    let row;
    try { row = JSON.parse(line); } catch {}
    if (row?.account && Number.isFinite(row.balance_usd)) balances.set(row.account,row.balance_usd);
    if (knownFixtures.has(row?.account) && row.platform === "_test" && [9998,9999].includes(row.port)) {
      candidates.push({line:index+1, sha256:hash(line), evidence:"Known test account, synthetic platform and fixture port"});
    } else retained.push(line);
  }
  return {candidates, retained:Buffer.from(retained.join("")), rows:lines.length,
    latestBalanceCents:balances.size ? [...balances.values()].reduce((n,b)=>n+Math.round(b*100),0) : null};
}
export function auditFile(file) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),"audit-"));
  try {
    const backup = path.join(tmp,"backup"), copy = path.join(tmp,"restore");
    const original = hash(fs.readFileSync(file));
    fs.copyFileSync(file, backup);
    fs.copyFileSync(backup,copy);
    if (hash(fs.readFileSync(copy)) !== original) throw Error("Backup verification failed");
    const before = inspect(fs.readFileSync(copy));
    fs.writeFileSync(copy, before.retained);
    const after = inspect(fs.readFileSync(copy));
    if (after.candidates.length || hash(after.retained)!==hash(before.retained) ||
        hash(fs.readFileSync(file))!==original || hash(fs.readFileSync(backup))!==original)
      throw Error("Dry run failed or source changed");
    return {file:path.basename(file), sha256:original, restored:true, candidates:before.candidates,
      rows:[before.rows,after.rows], latestBalanceCents:[before.latestBalanceCents,after.latestBalanceCents], secondPass:0};
  } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
}
if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const {reports,logs}=dataPaths();
  const files=["earnings_ledger.jsonl","daily_earnings.jsonl","spend_ledger.jsonl"].map(n=>path.join(reports,n));
  console.log(JSON.stringify([...files,path.join(logs,"supervisor.log")].map(auditFile),null,2));
}
