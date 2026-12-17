// Explicit opt-in only. Use an isolated checkout without .env or account data.
import {dataRoot,logs} from "./lib/isolated_data.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import {randomUUID} from "node:crypto";
import {listen,setupRealBrowserViewer} from "./lib/browser_viewer.mjs";
import {fixtureProfile} from "../scripts/profile.mjs";
import {runNativeAgent} from "../scripts/native_agent.mjs";
import {withOwners} from "../scripts/controller_owner.mjs";
import {readAll} from "../scripts/earnings_ledger.mjs";
import {defaultApprovePayload} from "../scripts/native_ai_provider.mjs";

const endpoint=process.env.BASALT_TEST_URL;
const model="qwen4-35b-a3b-uncensored-nvfp4";
const colour=fixtureProfile.read("colour"), shape=fixtureProfile.read("shape");
for(const [port,award] of [[3014,100],[3013,0]]) {
  test(`native Qwen browser submission on ${port}, award ${award}`,{skip:!endpoint},async t=>{
    const base=new URL(endpoint);
    assert.equal(base.protocol,"http:");
    assert.ok(base.hostname.startsWith("tank.") && base.hostname.endsWith(".ts.net"));
    assert.equal(base.port,"8091");
    assert.equal(endpoint,base.origin+"/v1");
    assert.ok(!fs.existsSync(new URL("../.env",import.meta.url)));
    const dir=fs.mkdtempSync(path.join(dataRoot,"proof-"));
    const profilePath=path.join(dir,"synthetic.json");
    fs.writeFileSync(profilePath,JSON.stringify({interests:[`colour: ${colour}`,`shape: ${shape}`]}));
    const posts=[],calls=[],browserEvents=[],events=[],balances=[];
    const receipt=randomUUID();
    let balance=700;
    const origin=await listen(http.createServer(async(req,res)=>{
      let body="";
      for await(const chunk of req) body+=chunk;
      const html=content=>{
        res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"});
        res.end(`<!doctype html><title>Local study</title><main>${content}</main>`);
      };
      if(req.url==="/study/surveys"){
        balances.push(balance);
        return html(`<header><div id="balance">${balance} ${port===3014?"SB":"pts"}</div></header>
          <h1>Available Surveys</h1><a class="survey-card" href="/study/colour">5 min · 100 SB · Start Survey</a>`);
      }
      if(req.url==="/study/colour") return html(`<form method="post" action="/study/shape">
        <fieldset><legend>Which colour is listed in your interests?</legend>
        <label><input type="radio" name="colour" value="green" required>Green</label>
        <label><input type="radio" name="colour" value="blue" required>Blue</label></fieldset>
        <button type="submit">Continue</button></form>`);
      if(req.method==="POST"){
        posts.push([req.url,body]);
        if(req.url==="/study/shape" && body==="colour="+colour && posts.length===1)
          return html(`<form method="post" action="/study/submit">
            <label for="shape">Type the shape listed in your interests in lowercase</label>
            <input id="shape" name="shape" type="text" required>
            <button type="submit">Submit Survey</button></form>`);
        if(req.url==="/study/submit" && body==="shape="+shape && posts.length===2 && posts[0][1]==="colour="+colour){
          balance+=award;
          return html(`<h1>Thank you for completing the survey!</h1><p>Receipt ID: ${receipt}</p>`);
        }
      }
      res.writeHead(404); res.end();
    }),t);
    const siteUrl=origin+"/study/surveys";
    const {browser,page,fetchFn,clientFactory}=await setupRealBrowserViewer(t,port,"about:blank");
    await page.exposeFunction("observeControl",entry=>browserEvents.push(entry));
    await page.addInitScript(()=>{
      for(const type of ["input","click","submit"]) document.addEventListener(type,e=>{
        if(e.isTrusted) window.observeControl([type,e.target.tagName,e.target.value||""]);
      },true);
    });
    await page.goto(siteUrl);
    const row=await withOwners([port],()=>runNativeAgent({
      port,siteUrl,profilePath,dataDir:dir,authorized:true,provider:"openai-compatible",model,
      env:{SURVEY_AI_BASE_URL:endpoint,[`SURVEY_BALANCE_SELECTOR_${port}`]:"#balance"},
      fetchFn,clientFactory,aiTimeoutMs:120000,
      approvePayload:(url,body)=>url===endpoint+"/chat/completions" &&
        defaultApprovePayload(url,body) && body.includes(origin+"/study/") && !body.includes("@"),
      aiFetchFn:async(url,init)=>{
        assert.equal(init.headers.Authorization,undefined);
        const start=Date.now();
        const response=await fetch(url,init);
        const data=await response.clone().json();
        const msg=data.choices?.[0]?.message?.content;
        calls.push({id:data.id,model:data.model,status:response.status,ms:Date.now()-start,
          tokens:data.usage?.total_tokens,decision:msg?.slice(0,800)});
        return response;
      },
      emit:e=>events.push(e),
    }),{dir:logs,list:()=>[]});
    const reportsDir=path.join(dir,"reports");
    const ledger=readAll({reportsDir,simulated:false}).map(r=>r.balance_raw);
    const markers=fs.readdirSync(path.join(reportsDir,"inbox")).filter(s=>s.includes("survey_completed"));
    const evidence={port,chromium:browser.version(),calls,browserEvents,posts,receipt,balances,ledger,
      markers:markers.length,actions:events.filter(e=>e.record).map(e=>e.record),summary:{
        state:row.final_state,reason:row.quit_reason,answered:row.questions_answered,
        completion:row.completion_confirmed,receipt:row.submission_receipt,verified:row.credit_verified,
        opening:row.opening_balance_usd,closing:row.closing_balance_usd,credit:row.credit_usd}};
    console.log("EVIDENCE "+JSON.stringify(evidence));
    assert.equal(row.final_state,"complete");
    assert.equal(row.questions_answered,2);
    assert.ok(calls.length>=2 && calls.every(c=>c.status===200 && c.decision && c.id && c.model===model));
    assert.ok(browserEvents.some(([type,,value])=>type==="input" && value===colour));
    assert.ok(browserEvents.some(([type,,value])=>type==="input" && value===shape));
    assert.deepEqual(posts,[["/study/shape","colour="+colour],["/study/submit","shape="+shape]]);
    assert.ok(row.submission_receipt.includes(receipt));
    assert.equal(row.completion_confirmed,true);
    assert.equal(markers.length,1);
    const marker=JSON.parse(fs.readFileSync(row.marker,"utf8"));
    assert.equal(marker.run_id,row.run_id);
    assert.equal(marker.port,port);
    assert.equal(marker.earned_usd,null);
    assert.deepEqual(balances,[700,700+award]);
    assert.equal(ledger[0],700);
    assert.equal(ledger.at(-1),700+award);
    assert.equal(row.opening_balance_usd,7);
    assert.equal(row.closing_balance_usd,7+award/100);
    assert.equal(row.credit_verified,award>0);
    assert.equal(row.credit_usd,award?award/100:null);
  });
}
