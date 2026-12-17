// Compatibility parser for injected fixture transports. No network fallback.
export async function reasonPageAction({screenshot, models=[], mockResponse, timeoutMs=45000}) {
  if (!screenshot || !models.length || typeof mockResponse!=="function") return null;
  const model=models[0];
  try {
    const res=await mockResponse({model}, AbortSignal.timeout(timeoutMs));
    if (!res.ok) return null;
    const data=await res.json();
    const plan=parsePlan(data.choices?.[0]?.message?.content || "");
    if (Array.isArray(plan?.actions) && plan.actions.length) return {...plan,model};
  } catch {}
  return null;
}

export async function executePlan(bidi, context, plan) {
  if (!plan || !Array.isArray(plan.actions)) {
    return { success: false, reason: 'empty_plan' };
  }

  const executed = [];

  for (const act of plan.actions) {
    console.log(`[system2-exec] Executing action:`, act);

    if (act.action === 'click') {
      let clicked = await bidi.evaluate(`(() => {
        const id = ${JSON.stringify(act.target_id || '')};
        const desc = ${JSON.stringify(act.target_description || '')}.toLowerCase();
        let el = id ? document.getElementById(id) || document.querySelector('[name="' + id + '"]') : null;
        if (!el && desc) {
          const candidates = Array.from(document.querySelectorAll('input[type=radio], input[type=checkbox], label, button, a, [role=radio], [role=checkbox], .answer, .option, select, div, span'));
          el = candidates.find(c => {
            const txt = (c.innerText || c.textContent || c.value || '').toLowerCase().trim();
            return txt === desc || txt.includes(desc) || (desc.includes('yes') && /yes|s[ií]/i.test(txt)) || (desc.includes('no') && /no/i.test(txt));
          });
        }
        if (!el && desc) {
          // If description references a rating digit or option number like "5" or "option 5"
          const numMatch = desc.match(/\\b([1-9]|10)\\b/);
          if (numMatch) {
            const targetDigit = numMatch[1];
            const allElements = Array.from(document.querySelectorAll('button, div, span, label, td, li, [role=button]'));
            el = allElements.find(c => {
              const txt = (c.innerText || c.textContent || '').trim();
              return txt === targetDigit;
            });
          }
        }
        if (!el && ${JSON.stringify(Array.isArray(act.coordinate))}) {
          const coord = ${JSON.stringify(act.coordinate || null)};
          if (coord && typeof window !== 'undefined') {
            const cx = Math.round(coord[0] * window.innerWidth);
            const cy = Math.round(coord[1] * window.innerHeight);
            el = document.elementFromPoint(cx, cy);
          }
        }
        if (el) {
          el.scrollIntoView({ block: 'center' });
          if (el.tagName === 'SELECT') {
            const val = ${JSON.stringify(act.value || '')}.toLowerCase();
            const desc = ${JSON.stringify(act.target_description || '')}.toLowerCase();
            const opts = Array.from(el.options);
            let opt = opts.find(o => {
              const ot = (o.text || '').toLowerCase();
              const ov = (o.value || '').toLowerCase();
              if (val && (ot.includes(val) || ov.includes(val))) return true;
              if ((desc.includes('ohio') || /where do you live/i.test(document.body.innerText)) && (/ohio/i.test(ot) || /ohio/i.test(ov) || ot === 'oh')) return true;
              return false;
            });
            if (opt) {
              el.value = opt.value;
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return { found: true, id: el.id, tag: 'SELECT', selected: opt.text };
            }
          }
          el.click();
          return { found: true, id: el.id, tag: el.tagName };
        }
        return { found: false };
      })()`, context);

      // If DOM element was not found but we have normalized coordinates, use native BiDi click as a robust fallback!
      if (!clicked?.found && Array.isArray(act.coordinate) && typeof bidi.click === 'function') {
        try {
          const dims = await bidi.evaluate(`({ w: window.innerWidth, h: window.innerHeight })`, context).catch(() => ({ w: 1280, h: 800 }));
          const cx = Math.round(act.coordinate[0] * (dims?.w || 1280));
          const cy = Math.round(act.coordinate[1] * (dims?.h || 800));
          await bidi.click(cx, cy, context);
          clicked = { found: true, coordinate: [cx, cy], method: 'bidi_pointer_click' };
        } catch (bidiClickErr) {
          console.warn(`[system2-exec] BiDi pointer click failed:`, bidiClickErr.message);
        }
      }

      console.log(`[system2-exec] Click result:`, clicked);
      executed.push({ action: 'click', result: clicked });
      await new Promise(r => setTimeout(r, 400));
    } else if (act.action === 'type') {
      const typed = await bidi.evaluate(`(() => {
        const id = ${JSON.stringify(act.target_id || '')};
        const val = ${JSON.stringify(act.value || '')};
        let el = id ? document.getElementById(id) || document.querySelector('[name="' + id + '"]') : null;
        if (!el) {
          el = document.querySelector('input[type=text], input[type=number], input[type=tel], input:not([type]), textarea');
        }
        if (el) {
          el.scrollIntoView({ block: 'center' });
          el.focus();
          el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { found: true, id: el.id, tag: el.tagName, value: el.value };
        }
        return { found: false };
      })()`, context);

      console.log(`[system2-exec] Type result:`, typed);
      executed.push({ action: 'type', result: typed });
      await new Promise(r => setTimeout(r, 400));
    } else if (act.action === 'select') {
      const selected = await bidi.evaluate(`(() => {
        const id = ${JSON.stringify(act.target_id || '')};
        const val = ${JSON.stringify(act.value || '')}.toLowerCase();
        let el = id ? document.getElementById(id) || document.querySelector('[name="' + id + '"]') : null;
        if (!el) el = document.querySelector('select');
        if (el && el.tagName === 'SELECT') {
          const opt = Array.from(el.options).find(o => o.text.toLowerCase().includes(val) || o.value.toLowerCase().includes(val));
          if (opt) {
            el.value = opt.value;
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { found: true, selected: opt.text };
          }
        }
        return { found: false };
      })()`, context);

      console.log(`[system2-exec] Select result:`, selected);
      executed.push({ action: 'select', result: selected });
      await new Promise(r => setTimeout(r, 400));
    }
  }

  // Advance to next page if indicated
  if (plan.should_advance !== false) {
    await new Promise(r => setTimeout(r, 600));
    const advanced = await bidi.evaluate(`(() => {
      const candidates = Array.from(document.querySelectorAll('button, input[type=submit], [role=button], a.btn, input[type=button]'));
      const btn = candidates.find(el => {
        if (el.disabled) return false;
        const txt = (el.innerText || el.value || el.getAttribute('aria-label') || el.id || '').toLowerCase();
        return /continue|next|submit|avanzar|continuar|siguiente|weiter|proceed|start|begin/i.test(txt);
      });
      if (btn) {
        btn.scrollIntoView({ block: 'center' });
        btn.click();
        return { clicked: true, text: btn.innerText || btn.value || btn.id };
      }
      return { clicked: false };
    })()`, context);
    console.log(`[system2-exec] Advance click result:`, advanced);
  }

  return { success: true, executed };
}

function parsePlan(raw) {
  if (!raw) return null;
  let cleaned = raw.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/i, '').trim();
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        return JSON.parse(jsonMatch[0]);
      } catch {}
    }
  }
  return null;
}
