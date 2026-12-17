// Attach to a running viewer without starting a session or taking ownership
// of its browser. Only fixed state names leave the browser process.
import {discoverBidiSession, connectBidi} from "./cdp_readonly.mjs";
import {resolveSiteForPort, siteMatchesUrl} from "./sites.mjs";
import {setTimeout as delay} from "node:timers/promises";

const stateExpression = `(() => {
  if (document.readyState === "loading") return "loading";
  if (document.querySelector('iframe[src*="captcha"], iframe[title*="challenge" i]') ||
      /verify (that )?you( are|'re) (a )?human|security challenge|not a robot/i.test(document.body?.innerText || ""))
    return "challenge";
  if (document.querySelector('input[type="password"]') ||
      /sign in to continue|log in to continue|session (has )?expired/i.test(document.body?.innerText || ""))
    return "authentication_required";
  return document.visibilityState === "visible" ? "visible" : "background";
})() `;
const allowed = new Set(["loading","challenge","authentication_required","visible","background"]);

export async function inspectBrowser({port,watch=false,siteUrl=null,env=process.env},signal,{
  fetchFn=fetch,clientFactory,emit=event=>console.log(JSON.stringify(event)),
  wait=delay,timeoutMs=5000,
}={}) {
  if (![3013,3014].includes(port)) throw Error("Inactive port");
  const siteConfig=resolveSiteForPort(port,env,siteUrl);
  const base={port,simulated:false,read_only:true,site:siteConfig.domain};
  const action=target=> {
    signal?.throwIfAborted();
    emit({...base,event:"action",record:"ACTION: inspect | TARGET: "+target});
  };
  const summary=(final_state,quit_reason=null)=>({...base,event:"summary",final_state,quit_reason});
  const deadline=AbortSignal.timeout(watch?900000:timeoutMs*3);
  const active=signal?AbortSignal.any([signal,deadline]):deadline;
  let client;
  const disconnect=()=>client?.disconnect?.();
  let failure="viewer_unavailable";
  try {
    action("session");
    const session=await discoverBidiSession(port,{
      webdriverUrl:"http://127.0.0.1:"+port+"/wd",timeoutMs,
      fetchFn:(url,init)=>fetchFn(url,{...init,redirect:"error",signal:AbortSignal.any([init.signal,active])}),
    });
    active.throwIfAborted();
    if(!session) return summary("unavailable","no_active_session");
    failure="connection_failed";
    const socket=new URL(session.webSocketUrl);
    if(!["/wd","/cdp",""].some(prefix=>socket.pathname===prefix+"/session/"+encodeURIComponent(session.sessionId)))
      return summary("unavailable","session_mismatch");
    action("connect");
    client=await connectBidi(port,{wsUrl:session.webSocketUrl,timeoutMs,clientFactory,
      host:"127.0.0.1",createSession:false,adoptSession:false});
    active.addEventListener("abort",disconnect,{once:true});
    failure="inspection_failed";
    do {
      active.throwIfAborted();
      action("browser_tabs");
      const tree=await client.bidi("browsingContext.getTree",{maxDepth:0},timeoutMs);
      const tabs=tree.result.contexts.filter(t=>!t.parent && siteMatchesUrl(port,t.url,siteConfig));
      if(!tabs.length) return summary("connected","no_matching_tab");
      let state="background";
      for(const tab of tabs) {
        active.throwIfAborted();
        action("page_status");
        const response=await client.bidi("script.evaluate",{
          expression:stateExpression,target:{context:tab.context},awaitPromise:false,
        },timeoutMs);
        const value=response.result?.result?.value;
        if(response.result?.type!=="success" || !allowed.has(value)) return summary("unavailable","invalid_page_status");
        if(value==="challenge" || value==="authentication_required") return summary("stopped",value);
        if(value==="visible" || state==="background") state=value;
      }
      const status={...summary("connected"),page_state:state,matching_tabs:tabs.length};
      if(!watch) return status;
      emit({...status,event:"status"});
      await wait(30000,undefined,{signal:active});
    } while(true);
  } catch {
    if(active.aborted) return summary("stopped",signal?.aborted?"shutdown":"timeout");
    return summary("unavailable",failure);
  } finally {
    active.removeEventListener("abort",disconnect);
    await client?.close();
  }
}
