// scripts/test_focus_type.mjs — Test the JS focus + type logic on live prescreener
import { withCDPSession } from "./system1_runner.mjs";

const port = 3014;
const targets = await (await fetch(`http://127.0.0.1:${port}/cdp/json`)).json();
const survey = targets.find(t => t.type === "page" && t.url && t.url.includes("prescreener"));
if (!survey) { console.log("No prescreener target"); process.exit(1); }
console.log("Target:", survey.url.slice(0, 80));

// Get page state first
const state = await withCDPSession(port, { target: survey }, async (send) => {
  const res = await send("Runtime.evaluate", {
    expression: `(() => {
      const inputs = Array.from(document.querySelectorAll('input[type=text], input[type=number], input[type=date], input[type=tel], input:not([type]), textarea'));
      return JSON.stringify(inputs.map(el => {
        const r = el.getBoundingClientRect();
        return { tag: el.tagName, type: el.type||'', value: el.value, x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2), w: Math.round(r.width), h: Math.round(r.height) };
      }));
    })()`,
    returnByValue: true,
  });
  console.log("Inputs:", res?.result?.value);
  return res?.result?.value;
});

// Test: focus the first input at approximate (547, 244) — where vision said to click
const focusTest = await withCDPSession(port, { target: survey }, async (send) => {
  const px = 547, py = 244;
  const res = await send("Runtime.evaluate", {
    expression: `(() => {
      const candidates = Array.from(document.querySelectorAll('input[type=text], input[type=number], input[type=date], input[type=tel], input:not([type]), textarea'));
      let best = null, bestDist = Infinity;
      for (const el of candidates) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const d = Math.hypot(cx - ${px}, cy - ${py});
        if (d < bestDist) { bestDist = d; best = el; }
      }
      if (!best) return JSON.stringify({ error: 'no input found' });
      best.focus();
      best.scrollIntoView({ block: 'center' });
      const active = document.activeElement === best;
      return JSON.stringify({ tag: best.tagName, type: best.type||'', value: best.value, dist: Math.round(bestDist), focused: active });
    })()`,
    returnByValue: true,
  });
  console.log("Focus result:", res?.result?.value);

  // Now type into it
  await send("Input.insertText", { text: "04" });
  await new Promise(r => setTimeout(r, 200));

  // Verify the value was set
  const verify = await send("Runtime.evaluate", {
    expression: `(() => {
      const el = document.activeElement;
      return JSON.stringify({ tag: el.tagName, type: el.type||'', value: el.value });
    })()`,
    returnByValue: true,
  });
  console.log("After type:", verify?.result?.value);
});

console.log("Done");
process.exit(0);
