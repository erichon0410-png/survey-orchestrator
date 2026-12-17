// Runs only inside a disposable Camoufox container. No host profile or ledger.
import http from "node:http";
import {randomUUID} from "node:crypto";
import fs from "node:fs";

const {STUDY_PATH:root,STUDY_COLOUR:colour,STUDY_SHAPE:shape,STUDY_PORT:port}=process.env;
if(!root || !colour || !shape || !["3013","3014"].includes(port)) throw Error("Missing study settings");
const unit=port==="3013"?"pts":"SB";
const audit={posts:[],balances:[],events:[],receipt:null};
let balance=port==="3013"?500:700;
http.createServer(async(req,res)=>{
  const send=(status,content)=>{
    fs.writeFileSync("/tmp/study.json",JSON.stringify(audit));
    res.writeHead(status,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"});
    res.end(`<!doctype html><title>Local study</title><main>${content}</main>
      <script>
        for(const type of ["click","input","submit"]) document.addEventListener(type,event=>{
          if(event.isTrusted) navigator.sendBeacon("${root}/event",JSON.stringify([type,event.target.tagName,event.target.value||""]));
        });
      </script>`);
  };
  let body="";
  for await(const chunk of req) body+=chunk;
  if(req.method==="POST" && req.url===root+"/event"){
    audit.events.push(JSON.parse(body));
    return send(200,"");
  }
  if(req.url===root+"/surveys"){
    audit.balances.push(balance);
    return send(200,`<div id="balance">${balance} ${unit}</div><h1>Available Surveys</h1>
      <a class="survey-card" href="${root}/colour">5 min · 100 ${unit} · Start Survey</a>`);
  }
  if(req.url===root+"/colour") return send(200,`<form method="post" action="${root}/shape">
    <fieldset><legend>Which colour is listed in your interests?</legend>
    <label><input type="radio" name="colour" value="green" required>Green</label>
    <label><input type="radio" name="colour" value="blue" required>Blue</label></fieldset>
    <button type="submit">Continue</button></form>`);
  if(req.method==="POST"){
    audit.posts.push([req.url.slice(root.length),body]);
    if(req.url===root+"/shape" && body==="colour="+colour && audit.posts.length===1)
      return send(200,`<form method="post" action="${root}/submit">
        <label for="shape">Type the shape listed in your interests in lowercase</label>
        <input id="shape" name="shape" type="text" required>
        <button type="submit">Submit Survey</button></form>`);
    if(req.url===root+"/submit" && body==="shape="+shape && audit.posts.length===2 &&
       audit.posts[0][0]==="/shape" && audit.posts[0][1]==="colour="+colour){
      audit.receipt=randomUUID();
      balance+=100;
      return send(200,`<h1>Thank you for completing the survey!</h1><p>Receipt ID: ${audit.receipt}</p>`);
    }
  }
  send(404,"Unavailable");
}).listen(8199,"127.0.0.1");
