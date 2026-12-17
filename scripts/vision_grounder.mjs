// scripts/vision_grounder.mjs — Vocaela-500M Vision Grounder Client
// Captures BiDi screenshots and queries the llama.cpp server for spatial grounding.
// Pure grounder: receives instruction from Laya, returns coordinates only.

import { withBidiSession } from "./system1_runner.mjs";
import { harvestControls } from "./harvest_controls.mjs";

const VISION_HOST = process.env.VISION_HOST || "127.0.0.1";
const VISION_PORT = parseInt(process.env.VISION_PORT || "8081", 10);
const VISION_TIMEOUT_MS = parseInt(process.env.VISION_TIMEOUT_MS || "60000", 10);

/**
 * Check if the vision server is healthy.
 */
export async function isVisionServerHealthy(host = VISION_HOST, port = VISION_PORT, timeoutMs = 2000) {
  if (host!=="127.0.0.1" || !Number.isInteger(port)) return false;
  try {
    const res = await fetch(`http://${host}:${port}/health`, { redirect:"error", signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Ground an unanswered field from the existing harvester's CSS-pixel centers.
 * Never guess a viewport or click navigation/answered/disabled/offscreen controls.
 */
export function groundFromDom(harvested, viewport, instruction = "") {
  const { cssWidth: width, cssHeight: height } = viewport || {};
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const controls = harvested?.controls || [];
  const groups = harvested?.questionGroups || [];
  const sameControl = (a, b) => (a.id && b.id && a.id === b.id) ||
    (a.selector && b.selector && a.selector === b.selector) ||
    (a.name && b.name && a.name === b.name);
  let candidates = controls.filter(c => {
    if (!c || c.disabled || c.isSubmitOrNext || c.visible === false ||
        ['hidden', 'password', 'file', 'submit', 'reset', 'button', 'image'].includes(c.type)) return false;
    if (!Number.isFinite(c.x) || !Number.isFinite(c.y) || !(c.w > 0 && c.h > 0) ||
        c.x < 0 || c.x >= width || c.y < 0 || c.y >= height) return false;
    const role = c.role || c.type;
    if (!['textbox', 'radio', 'checkbox', 'combobox', 'option'].includes(role)) return false;
    if (c.checked || c.selected) return false;
    if (groups.some(g => (g.hasChecked || g.isVisible === false) &&
        (g.options || []).some(option => sameControl(c, option)))) return false;
    if (role === 'radio' && controls.some(other => other.checked && sameControl(c, other))) return false;
    // Radio values identify options, not whether the user has answered.
    if (['textbox', 'combobox'].includes(role) && String(c.value ?? '').trim() && c.value !== '-1') return false;
    return true;
  });
  // Specific instructions can prefer an input kind; generic instructions list all kinds.
  const wantsText = /text input|textarea|empty input/i.test(instruction);
  const wantsChoice = /radio button|checkbox|selection option/i.test(instruction);
  if (wantsText !== wantsChoice) {
    const preferred = candidates.filter(c => wantsText ? c.role === 'textbox' : ['radio', 'checkbox', 'option', 'combobox'].includes(c.role));
    if (preferred.length) candidates = preferred;
  }
  const label = instruction.match(/(?:labeled|labelled)\s+["']([^"']+)["']/i)?.[1];
  if (label) candidates = candidates.filter(c => (c.label || '').toLowerCase().includes(label.toLowerCase()));
  const control = candidates[0];
  if (!control) return null;
  return { action: 'click', coordinate: [control.x / width, control.y / height], source: 'dom', control };
}

/**
 * Send a screenshot + instruction to Vocaela; retain DOM grounding on any failure.
 */
export async function vocaelaGround({ approvedFixture=false, screenshot, instruction = "Find the next survey question to answer, or the continue/next button to submit.", harvested, viewport, host = VISION_HOST, port = VISION_PORT, timeoutMs = VISION_TIMEOUT_MS }) {
  const fallback = () => {
    const result = groundFromDom(harvested, viewport, instruction);
    if (result) console.error('[vision] Using harvested DOM coordinates');
    return result;
  };
  if (!approvedFixture || host!=="127.0.0.1" || !Number.isInteger(port)) return fallback();
  if (!screenshot?.length) return fallback();
  const startedAt = Date.now();
  if (!await isVisionServerHealthy(host, port, Math.min(2000, timeoutMs))) {
    console.error(`[vision] Server unavailable at ${host}:${port}; skipping inference`);
    return fallback();
  }
  const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
  const base64 = screenshot.toString("base64");
  const promptInstruction = typeof instruction === "string" && instruction.trim()
    ? instruction.trim()
    : "Find the next survey question to answer, or the continue/next button to submit.";

  const body = {
    model: "vocaela-500m",
    messages: [
      {
        role: "system",
        content: "You are a GUI grounding agent for survey web pages. You see a screenshot of a survey form. Find the exact pixel location of the UI element described in the instruction. Output ONLY the coordinates as (x, y) where x and y are values between 0 and 1 representing the position on the image. Do not output anything else."
      },
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:image/png;base64,${base64}` } },
          { type: "text", text: promptInstruction }
        ]
      }
    ],
    max_tokens: 32,
    temperature: 0,
  };

  try {
    const res = await fetch(`http://${host}:${port}/v1/chat/completions`, {
      redirect:"error",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(remainingMs),
    });

    if (!res.ok) {
      console.error(`[vision] API returned HTTP ${res.status}`);
      return fallback();
    }

    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    const raw = typeof content === 'string' ? content : Array.isArray(content)
      ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('') : '';
    console.error(`[vision] Model response: ${JSON.stringify(raw).slice(0, 200)}`);
    if (!raw) return fallback();

    // Try JSON format first: {"action":"click","coordinate":[x,y]}
    const jsonMatch = raw.match(/\{[^}]*\}/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]);
        const { action, coordinate } = parsed;
        if (action === "click" && Array.isArray(coordinate) && coordinate.length === 2
            && coordinate.every((c) => Number.isFinite(c) && c >= 0 && c < 1)) {
          return { action, coordinate };
        }
      } catch { /* fall through to tuple format */ }
    }

    // Try tuple format: (x, y) or [x, y]
    const tupleMatch = raw.match(/^\s*[\[(]?\s*(-?(?:\d+(?:\.\d*)?|\.\d+))\s*,\s*(-?(?:\d+(?:\.\d*)?|\.\d+))\s*[\])]?\s*$/);
    if (tupleMatch) {
      const x = parseFloat(tupleMatch[1]);
      const y = parseFloat(tupleMatch[2]);
      if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x < 1 && y >= 0 && y < 1) {
        console.error(`[vision] Parsed tuple coordinates: (${x}, ${y})`);
        return { action: "click", coordinate: [x, y] };
      }
    }

    console.error(`[vision] No valid format found in response`);
    return fallback();
  } catch (error) {
    console.error(`[vision] Inference failed: ${error.cause?.code || error.name}: ${error.message || error}`);
    return fallback();
  }
}

/** Capture and harvest in the same selected context, without opening a session. */
export async function groundPage(client, context, options = {}) {
  let { harvested, viewport } = options;
  let screenshot;
  try {
    harvested ??= await harvestControls(client, { context });
    viewport ??= await client.evaluate("({ cssWidth: window.innerWidth, cssHeight: window.innerHeight })", context);
  } catch (error) {
    console.error(`[vision] DOM harvest/viewport failed: ${error.message || error}`);
  }
  try {
    screenshot = Buffer.from(await client.screenshot(context) || "", "base64");
  } catch (error) {
    console.error(`[vision] Screenshot failed: ${error.message || error}; trying DOM`);
  }
  return vocaelaGround({ ...options, screenshot, harvested, viewport });
}

/**
 * Capture the active browsing context via BiDi and ground using vision or DOM.
 * options includes instruction, vision host/port/timeout, and session selection.
 */
export async function captureAndGround(port, options = {}) {
  if (typeof options === "string") options = { instruction: options };
  try {
    return await withBidiSession(port, options, (bidi, context) => groundPage(bidi, context, options));
  } catch (err) {
    console.error(`[vision] captureAndGround error: ${err.message || String(err)}`);
    return null;
  }
}

/**
 * Decide whether to escalate to vision grounding.
 */
export function shouldUseVision({ noPlan, repeated, visionAttemptsForSignature = 0, maxVisionAttempts = 1 }) {
  if (visionAttemptsForSignature >= maxVisionAttempts) return false;
  if (noPlan) return true;
  if (repeated) return true;
  return false;
}
