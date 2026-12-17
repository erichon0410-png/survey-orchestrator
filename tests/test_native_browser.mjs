import {logs} from "./lib/isolated_data.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {WebSocketServer} from "ws";
import {chromium} from "playwright";
import {BidiClient} from "../scripts/bidi_control.mjs";
import {nativeConfig,runNative} from "../scripts/native_harness.mjs";
import {inspectBrowser} from "../scripts/native_browser.mjs";
import {withOwners} from "../scripts/controller_owner.mjs";

const ownership={dir:logs,list:()=>[]};
const args=["--parallel","--harness","native"];
const config=nativeConfig(args,{},true);
const events=[];
const emit=message=>events.push(message);
function viewer(port,ready=false) {
  return async (url,init)=>{
    assert.equal(init.method,"GET");
    assert.equal(init.redirect,"error");
    const base="http://127.0.0.1:"+port+"/wd/";
    assert.ok(url.startsWith(base));
    const route=url.slice(base.length);
    if(route==="status") return Response.json({value:{ready}});
    if(route==="sessions") return new Response("",{status:405});
    assert.equal(route,"current-session");
    return Response.json({sessionId:"session-"+port});
  };
}

test("native binds by port and reads Chromium through a local WebSocket bridge without page actions",async t=>{
  assert.equal(config.fixture,null);
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const pages=new Map();
  for(const port of config.ports) {
    const page=await browser.newPage();
    await page.setContent(port===3013?'<input type="password">':'<button onclick="window.clicked=true">Next</button>');
    pages.set(port,page);
  }
  const server=new WebSocketServer({host:"127.0.0.1",port:0});
  await once(server,"listening");
  t.after(()=>new Promise(resolve=>{ for(const socket of server.clients) socket.terminate(); server.close(resolve); }));
  const calls=[];
  server.on("connection",(socket,req)=>{
    const port=Number(req.url.split("-").at(-1));
    socket.on("message",async raw=>{
      const {id,method,params}=JSON.parse(raw);
      calls.push([port,method]);
      let result;
      if(method==="browsingContext.getTree") {
        assert.equal(params.maxDepth,0);
        result={contexts:[
          {context:"junkie",url:"https://app.surveyjunkie.com/?private=secret"},
          {context:"bucks",url:"https://www.swagbucks.com/surveys"},
          {context:"other",url:"https://notswagbucks.com/"},
        ]};
      } else {
        assert.equal(method,"script.evaluate");
        assert.equal(params.target.context,port===3013?"junkie":"bucks");
        const value=await pages.get(port).evaluate(params.expression);
        result={type:"success",result:{type:"string",value}};
      }
      socket.send(JSON.stringify({type:"success",id,result}));
    });
  });
  const rows=await runNative(config,undefined,{ownership,emit,fixture:assert.fail,
    inspect:(opts,signal)=>inspectBrowser(opts,signal,{emit,fetchFn:viewer(opts.port),
      clientFactory:({wsUrl})=>{
        assert.equal(wsUrl,"ws://127.0.0.1:"+opts.port+"/cdp/session/session-"+opts.port);
        return new BidiClient({wsUrl:"ws://127.0.0.1:"+server.address().port+new URL(wsUrl).pathname});
      }})});
  assert.equal(rows[0][0].quit_reason,"authentication_required");
  assert.equal(rows[1][0].final_state,"connected");
  assert.equal(rows[1][0].matching_tabs,1);
  assert.ok(rows.flat().every(r=>r.read_only && !r.simulated && !r.credit_verified));
  assert.equal(calls.length,4);
  assert.equal(await pages.get(3014).evaluate(()=>window.clicked),undefined);
  assert.doesNotMatch(JSON.stringify(events),/secret|session-301|password/);
});

test("cold and unreachable viewers never fall back to samples",async()=>{
  const rows=await runNative(config,undefined,{ownership,emit,fixture:assert.fail,
    inspect:(opts,signal)=>inspectBrowser(opts,signal,{emit,clientFactory:assert.fail,
      fetchFn:opts.port===3013?viewer(3013,true):async()=>{throw Error("unreachable");}})});
  assert.deepEqual(rows.flat().map(r=>r.quit_reason),["no_active_session","viewer_unavailable"]);
  assert.ok(rows.flat().every(r=>!r.simulated));
  await assert.rejects(inspectBrowser({port:42},undefined,{fetchFn:assert.fail}),/Inactive/);
  assert.throws(()=>nativeConfig([...args,"--watch","--fixture","success"],{},true));
});

test("watch stops on challenge or shutdown and leaves session ownership alone",async()=>{
  for(const challenge of [true,false]) {
    const ctrl=new AbortController();
    let closes=0,reads=0;
    const result=await inspectBrowser({port:3013,watch:true},ctrl.signal,{
      emit,fetchFn:viewer(3013),clientFactory:()=>({
        async connect(){}, async close(){closes++;},
        async bidi(method){
          if(method==="browsingContext.getTree") return {result:{contexts:[{context:"tab",url:"https://app.surveyjunkie.com/"}]}};
          assert.equal(method,"script.evaluate");
          reads++;
          return {result:{type:"success",result:{value:challenge?"challenge":"visible"}}};
        }
      }),
      wait:async ms=>{assert.equal(ms,30000); assert.equal(challenge,false);ctrl.abort();}
    });
    assert.equal(result.quit_reason,challenge?"challenge":"shutdown");
    assert.equal(closes,1);
    assert.equal(reads,1);
  }
});

test("native keeps the entire selection locked until both peers finish",async()=>{
  await withOwners([3014],async()=>{
    await assert.rejects(runNative(config,undefined,{ownership,inspect:assert.fail,fixture:assert.fail}),/owns/);
  },ownership);
  await withOwners([3013,3014],async()=>{},ownership);
});
