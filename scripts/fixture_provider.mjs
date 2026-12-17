import {fixtureProfile} from "./profile.mjs";

export async function bounded(work, signal, timeoutMs) {
  signal?.throwIfAborted();
  const controller=new AbortController();
  const cancel=()=>controller.abort(signal.reason);
  signal?.addEventListener("abort",cancel,{once:true});
  let timer;
  if (timeoutMs != null) timer=setTimeout(()=>controller.abort(new Error("timeout")),timeoutMs);
  try {
    const stopped=new Promise((_,reject)=>controller.signal.addEventListener("abort",
      ()=>reject(controller.signal.reason),{once:true}));
    return await Promise.race([stopped,work(controller.signal)]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort",cancel);
    controller.abort();
  }
}

function mock({field}) {
  return {action:"answer",target:field,value:fixtureProfile.read(field)};
}

// The model sees only an allowlisted fixture field. Never forward page strings,
// screenshots, credentials or history. Vision is a synthetic mock mode only.
export async function answerField({field, controls, mode="text", provider=mock,
  destination="mock", signal, timeoutMs=5000, apply, inspect}) {
  const value=fixtureProfile.read(field);
  if (destination!=="mock" || !["text","vision"].includes(mode)) throw Error("Egress blocked");
  if (!value || typeof provider!=="function") throw Error("No evidence or provider");
  function target(rows) {
    const matches=rows.filter(c=>c.id===field);
    const c=matches[0];
    if (matches.length!==1 || c.disabled || !c.label || rows.filter(r=>r.label===c.label).length!==1)
      throw Error("Missing or ambiguous target");
    return c;
  }
  if (target(controls).value) throw Error("Already answered");
  const plan=await bounded(s=>provider(Object.freeze({field,mode}),s),signal,timeoutMs);
  if (!plan || Object.getPrototypeOf(plan)!==Object.prototype ||
      Object.keys(plan).sort().join()!=="action,target,value" ||
      plan.action!=="answer" || plan.target!==field || plan.value!==value) throw Error("Invalid plan");
  signal?.throwIfAborted();
  const current=target(await bounded(inspect,signal,timeoutMs));
  if (current.value || current.label!==target(controls).label) throw Error("Stale target");
  await bounded(s=>apply(field,value,s),signal,timeoutMs);
  const after=target(await bounded(inspect,signal,timeoutMs));
  if (after.label!==current.label || after.value!==value) throw Error("Unverified answer");
  return field;
}
