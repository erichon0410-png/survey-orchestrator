// scripts/system2_reasoner.mjs — Multimodal System 2 Reasoning Engine
// Analyzes novel survey page formats, captchas, attention checks, and complex questions
// using multimodal vision models with persona-aligned decision making.

import { MEI_LIN_CHEN_PERSONA } from './system1_decision.mjs';

const DEFAULT_MODELS = [
  'nvidia/nemotron-3.5-super-vl:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'google/gemma-4-26b-a4b-it:free',
  'google/gemma-4-31b-it:free',
];

const SYSTEM_PROMPT = `You are an expert autonomous web survey assistant.
You embody the following real persona:
- Name: Mei-Lin Chen
- Gender: Female, Age: 32 (Born: April 10, 1994)
- Ethnicity: Asian American
- Location: Powell / Columbus, Ohio (Zip: 43065)
- Marital Status: Married with 1 child (age 3)
- Education: Doctorate (PhD)
- Employment: Physician / Doctor (Healthcare/Medical; does NOT work in education)
- Household Employment Industries: Computer Hardware, Engineering
- Household Income: ~$135,000 / year ($125,000–$149,999)
- Investable Assets: $250,000 to $499,999
- Store-branded credit cards: JCPenney, American Eagle, Macy's
- Decision maker for household purchases, technology, and healthcare; contributes equally for automotive purchases
- Automotive: Owns automobile/truck/van; does NOT own a motorcycle
- TV Channels watched often: NBC, CBS
- Streaming services used: Netflix, Amazon Prime Video
- Music streaming (regular & paid): Spotify
- Movie theater frequency: 1 time per month (once a month)
- Subscriptions & Owned Devices: Video Streaming (Netflix, Prime), Paid Music Streaming (Spotify), Smartphone, Tablet, Robot vacuum, Video game console
- Internet-connected devices: Desktop PC, Regular laptop without touchscreen, Smartphone, Tablet
- Smartphone usage: Both Business and Personal
- Wearables: Apple AirPods
- Television hours per week: 5 hours or less
- Radio hours per week: 5 hours or less
- Movie theater genres: Action, Animated
- Fast food frequency: 1 to 3 times per week
- Delivery services: DoorDash
- Sports watched regularly: Football, Auto Racing
- International airlines (past 12 mo): Air Canada, China Airlines
- Health & Medical (Self / Caregiver):
  - Dermatology: Acne, Baldness/hair loss/alopecia, Eczema, Hyperhidrosis
  - Diabetes/thyroid: Type 1 diabetes
  - Neurological/nervous system: Autism, Migraines, Multiple sclerosis, Seizures, Stroke, Other neurological disorders
  - Household member illnesses: High Cholesterol, Hypertension

You will receive a screenshot of a survey web page and a list of interactive elements discovered on the page.
Your task:
1. Understand what the page is asking or displaying:
   - Is it an attention check / bot verification? (e.g., "enter code in image", "select option 3", "type 'apple'") -> Solve it with 100% accuracy according to the instruction.
   - Is it research consent or a splash page? -> Agree/continue to participate.
   - Is it a demographic or persona question? -> Choose options matching Mei-Lin Chen's profile.
   - Is it an opinion / rating / product question? -> Choose plausible, realistic human responses.
   - Is it a rating grid / matrix or card-sort scale? -> Provide an answer for the item shown.
   - For dropdowns (<select> elements), return action: "select", with target_id set to the select element's id and value set to the desired option (e.g., 'Ohio' for state/location).
   - Mei-Lin Chen lives in Ohio (Zip: 43065, USA).
2. Return a strict JSON object with your action plan:
{
  "understanding": "<brief 1-sentence summary of the page>",
  "question_type": "verification" | "consent" | "demographic" | "opinion" | "attention_check" | "interstitial",
  "actions": [
    {
      "action": "click" | "type" | "select",
      "target_id": "<id or name or label of element from list, or null>",
      "target_description": "<description of element>",
      "value": "<text to type, or option to select, or null if click>",
      "coordinate": [x, y] // approximate normalized [0..1, 0..1] coordinate if visible on image
    }
  ],
  "should_advance": true
}`;

/**
 * Reason about the page state and return a structured action plan.
 */
export async function reasonPageAction({
  screenshot,
  harvested = {},
  pageText = '',
  url = '',
  persona = MEI_LIN_CHEN_PERSONA,
  apiKey = process.env.OPENROUTER_API_KEY,
  models = DEFAULT_MODELS,
  timeoutMs = 45000,
}) {
  if (!apiKey) {
    console.error('[system2] No OPENROUTER_API_KEY provided; cannot run multimodal reasoning');
    return null;
  }

  const base64 = Buffer.isBuffer(screenshot) ? screenshot.toString('base64') : screenshot;
  if (!base64) {
    console.error('[system2] No screenshot available for multimodal reasoning');
    return null;
  }

  // Summarize harvested controls for the model
  const controlsSummary = (harvested.controls || []).slice(0, 30).map((c, i) => ({
    idx: i,
    id: c.id || null,
    name: c.name || null,
    type: c.type || c.role || null,
    label: (c.label || c.text || '').slice(0, 80),
    value: c.value || null,
    checked: !!c.checked,
  }));

  const userPrompt = `Page URL: ${url}
Visible text snippet:
${pageText.slice(0, 500)}

Discovered interactive elements:
${JSON.stringify(controlsSummary, null, 2)}

Analyze the screenshot and return the JSON action plan.`;

  for (const model of models) {
    console.log(`[system2] Querying VLM model: ${model}...`);
    const payload = {
      model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: userPrompt },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${base64}` } }
          ]
        }
      ],
      temperature: 0.1,
    };

    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.warn(`[system2] Model ${model} returned HTTP ${res.status}: ${errText.slice(0, 100)}`);
        continue;
      }

      const data = await res.json();
      const raw = data.choices?.[0]?.message?.content || '';
      const plan = parsePlan(raw);
      if (plan && Array.isArray(plan.actions) && plan.actions.length > 0) {
        console.log(`[system2] Successfully planned actions via ${model}:`, plan.understanding);
        return { ...plan, model };
      } else {
        console.warn(`[system2] Model ${model} returned invalid plan:`, raw.slice(0, 120));
      }
    } catch (err) {
      console.warn(`[system2] Error querying ${model}:`, err.message);
    }
  }

  console.error('[system2] All VLM models failed or returned empty action plan');
  return null;
}

/**
 * Executes a structured action plan against the BiDi session.
 */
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
