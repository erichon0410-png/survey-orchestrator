// scripts/diag_vision.mjs — Diagnose vision grounding issues
import fs from "node:fs";
import { withCDPSession } from "./system1_runner.mjs";

const port = 3014;
const targets = await (await fetch(`http://127.0.0.1:${port}/cdp/json`)).json();
const survey = targets.find(t => t.type === "page" && t.url && (t.url.includes("survey") || t.url.includes("prescreener")));
if (!survey) { console.log("No survey target"); process.exit(1); }
console.log("Target:", survey.url.slice(0, 80));

// 1. Capture screenshot and check size
const shot = await withCDPSession(port, { target: survey }, async (send) => {
  const s = await send("Page.captureScreenshot", { format: "png" });
  const buf = Buffer.from(s?.data || "", "base64");
  console.log(`Screenshot: ${buf.length} bytes`);
  if (buf.length > 0) fs.writeFileSync("/tmp/diag_shot.png", buf);
  return buf.length;
});

// 2. Get viewport metrics
const vp = await withCDPSession(port, { target: survey }, async (send) => {
  const m = await send("Page.getLayoutMetrics");
  console.log(`Viewport: ${m?.cssViewportSize?.cssWidth}x${m?.cssViewportSize?.cssHeight}`);
  return m;
});

// 3. Check what's on the page — harvest controls
const controls = await withCDPSession(port, { target: survey }, async (send) => {
  const res = await send("Runtime.evaluate", {
    expression: `(() => {
      const inputs = document.querySelectorAll('input, textarea, select');
      const radios = document.querySelectorAll('input[type=radio]');
      const buttons = document.querySelectorAll('button, input[type=submit], a.btn, [class*=next], [class*=continue]');
      return JSON.stringify({
        inputs: inputs.length,
        textInputs: Array.from(inputs).filter(i => i.tagName==='INPUT' && ['text','number','date','tel',''].includes(i.type)).length,
        radios: radios.length,
        buttons: Array.from(buttons).slice(0,5).map(b => (b.textContent||b.value||'').trim().slice(0,30)),
        activeEl: document.activeElement ? document.activeElement.tagName : 'none',
        bodyText: document.body.innerText.slice(0, 200)
      });
    })()`,
    returnByValue: true,
  });
  console.log("Page state:", res?.result?.value);
  return res?.result?.value;
});

// 4. Try clicking a coordinate and check focus
const clickResult = await withCDPSession(port, { target: survey }, async (send) => {
  const x = Math.round(0.427 * (vp?.cssViewportSize?.cssWidth || 1280));
  const y = Math.round(0.339 * (vp?.cssViewportSize?.cssHeight || 720));
  console.log(`Clicking at pixel (${x}, ${y})`);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  await new Promise(r => setTimeout(r, 300));
  const focus = await send("Runtime.evaluate", {
    expression: `(() => {
      const el = document.activeElement;
      if (!el) return 'no active element';
      return el.tagName + ' type=' + (el.type||'') + ' class=' + (el.className||'').slice(0,50);
    })()`,
    returnByValue: true,
  });
  console.log("After click, activeElement:", focus?.result?.value);
  return focus?.result?.value;
});

console.log("Done");
process.exit(0);
