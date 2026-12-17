// Runs only as a disposable IPC child. This module has no adapter for live pages.
import { chromium } from "playwright";
import {watchTurn} from "./native_harness.mjs";
import {answerField} from "./fixture_provider.mjs";
import {classifyPageState} from "./page_state_classifier.mjs";
import {parseBalance} from "./sites.mjs";
import {recordBalance,balanceUnits,hasVerifiedTarget,emitSurveyCompletedMarker,latestObservation} from "./earnings_sync.mjs";
import {readAll} from "./earnings_ledger.mjs";
import fs from "node:fs";
import path from "node:path";

const fields=["colour","shape"];
const outcomes={challenge:"Verify you are human",auth:"Sign in to continue",screenout:"You did not qualify"};
const url="https://fixture.invalid/survey";
function formHtml(advance) {
  return `<title>Fixture Survey</title><main></main><script>
const fields=${JSON.stringify(fields)};
let step=0;
function render(){
  const main=document.querySelector("main");
  const key=fields[step];
  if(!key){main.textContent="Survey complete";return}
  main.innerHTML='<label>'+key+'<input id="'+key+'"></label><button disabled>'+(step?'Submit':'Continue')+'</button>';
  const button=main.querySelector('button');
  main.querySelector('input').oninput=e=>button.disabled=!e.target.value;
  button.onclick=()=>{${advance}};
}
render();
</script>`;
}

async function attempt({port,runId,fixture,dir,targetUsd,attempt},signal) {
  const start=Date.now();
  const emit=data=>process.send({port,run_id:runId,simulated:true,...data});
  const row={event:"summary",attempt,dir,survey_url:url,questions_total:0,questions_answered:0,
    manual_actions:0,progressions:0,time_to_first_answer:null,avg_time_per_question:null,final_state:"partial",
    credit_usd:null,stuck_question_index:null,stuck_screenshot:null,quit_reason:null,credit_verified:false,target_reached:false};
  const elapsed=()=>(Date.now()-start)/1000;
  let browser,first;
  try {
    await watchTurn(async (active,progress)=>{
      function action(kind,id) {
        active.throwIfAborted();
        emit({event:"action",record:"ACTION: "+kind+" | TARGET: "+id});
      }
      const baseline=latestObservation(port,undefined,readAll({simulated:true}))?.balance_raw??(port===3013?300:700);
      const display=raw=>fixture==="currency"?"$"+(raw/100).toFixed(2):raw+(port===3014?" SB":" points");
      const initial=fixture==="missing"?"":'<output id="balance">'+display(baseline)+'</output>';
      const post=fixture==="missing"?"":'document.getElementById("balance").textContent='+JSON.stringify(display(baseline+100));
      const form=formHtml(fixture==="stuck"?"return":
        'step++;render();if(step===fields.length){'+(fixture==="delayed"?'window.postCredit=()=>{'+post+'}':post)+'}');
      action("inspect","launch");
      browser=await chromium.launch({headless:true});
      active.throwIfAborted();
      const page=await browser.newPage({serviceWorkers:"block"});
      await page.route("**/*",route=>route.request().url()===url?
        route.fulfill({contentType:"text/html",body:initial+(outcomes[fixture]||form)}):route.abort());
      action("inspect",url);
      await page.goto(url);
      const observe=async()=>{
        action("inspect","balance");
        const text=await page.evaluate(()=>document.getElementById("balance")?.textContent);
        active.throwIfAborted();
        const raw=balanceUnits(port,parseBalance(port,text));
        if(raw==null) return null;
        return recordBalance({port,raw,verified:true,simulated:true},{targetUsd});
      };
      const opening=await observe();
      const inspect=async()=>{
        action("inspect","form");
        return page.evaluate(()=>({
          title:document.title,bodyText:document.body.innerText,total:typeof fields==="undefined"?0:fields.length,
          controls:[...document.querySelectorAll("input")].map(el=>({id:el.id,label:el.labels[0].innerText,
            value:el.value,disabled:el.disabled,role:"textbox",visible:!!el.offsetWidth})),
          enabled:document.querySelector("button")?.disabled===false
        }));
      };
      let snapshot=await inspect();
      row.questions_total=snapshot.total;
      const reason=classifyPageState(snapshot,snapshot);
      if(reason.stop){row.final_state="quit_early";row.quit_reason=reason.reason;return;}
      if(!snapshot.title.includes("Survey")||!snapshot.controls[0]?.visible) throw Error("launch_failed");
      emit({event:"launch",title:snapshot.title});
      for(const field of fields) {
        const index=row.questions_answered;
        if(snapshot.controls[0]?.id!==field) throw Error("unexpected_question");
        progress(field);
        await answerField({field,controls:snapshot.controls,signal:active,
          ...(fixture==="timeout"?{provider:()=>new Promise(()=>{}),timeoutMs:20}:{}),
          inspect:async()=> (await inspect()).controls,
          apply:async(id,value)=>{
            action("answer",id);
            await page.locator("#"+id).fill(value);
          }});
        first??=elapsed();
        row.questions_answered++;
        snapshot=await inspect();
        if(!snapshot.enabled) throw Error("validation");
        action("click",snapshot.bodyText.includes("Submit")?"Submit":"Continue");
        await page.locator("button").click();
        snapshot=await inspect();
        const nextState=classifyPageState(snapshot,snapshot);
        if(nextState.stop && nextState.category!=="survey_complete"){
          row.final_state="quit_early"; row.quit_reason=nextState.reason; return;
        }
        // Re-evaluate the same signature without repeating a submission.
        for(let retry=1;retry<=2 && snapshot.controls[0]?.id===field;retry++) {
          emit({event:"reasoning_retry",field,retry});
          snapshot=await inspect();
          const state=classifyPageState(snapshot,snapshot);
          if(state.stop && state.category!=="survey_complete") {
            row.final_state="quit_early"; row.quit_reason=state.reason; return;
          }
        }
        if(snapshot.controls[0]?.id===field) {
          emit({event:"local_reinspection",field});
          snapshot=await inspect();
          if(snapshot.controls[0]?.id===field) {
            row.stuck_screenshot=path.join(dir,runId+".png");
            action("inspect","diagnostic");
            await page.screenshot({path:row.stuck_screenshot});
            row.stuck_question_index=index+1;
            row.final_state="stuck_loop";
            row.quit_reason="F3";
            return;
          }
        }
        row.progressions++;
        emit({event:"progress",field,index});
      }
      if(classifyPageState(snapshot,snapshot).category!=="survey_complete") throw Error("completion_missing");
      active.throwIfAborted();
      row.final_state="complete";
      row.marker=emitSurveyCompletedMarker(port,{runId,simulated:true});
      emit({event:"survey_complete",marker:row.marker});
      if(opening) {
        if(fixture==="delayed") {
          emit({event:"credit_pending",raw:(await observe()).balance_raw});
          action("inspect","fixture-clock");
          await page.evaluate(()=>window.postCredit());
        }
        const closing=await observe();
        if(!closing) return;
        row.credit_verified=closing.earned_today_raw-opening.earned_today_raw===100 && closing.date===opening.date;
        row.credit_usd=row.credit_verified?closing.earned_today_usd-opening.earned_today_usd:null;
        row.target_reached=hasVerifiedTarget(port,{targetUsd,simulated:true});
        emit({event:"balance",opening:opening.balance_raw,closing:closing.balance_raw,verified:row.credit_verified});
      }
    },{signal,emit});
  } catch(error) {
    row.quit_reason=["timeout","shutdown","stall","deadline"].includes(error.message)?error.message:"fixture_error";
    row.final_state=row.quit_reason==="fixture_error"?"crashed":"quit_early";
  } finally {
    await browser?.close().catch(()=>{});
    row.total_time=elapsed();
    row.time_to_first_answer=first??null;
    row.avg_time_per_question=row.questions_answered?row.total_time/row.questions_answered:null;
    emit(row);
  }
}
if(process.send) process.once("message",async config=>{
  if(config.dir!==process.env.SURVEY_DATA_DIR || !fs.existsSync(config.dir)) process.exit(2);
  const ctrl=new AbortController();
  process.once("SIGTERM",()=>ctrl.abort(Error("shutdown")));
  await attempt(config,ctrl.signal);
  process.disconnect();
});
