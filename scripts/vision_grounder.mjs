// scripts/vision_grounder.mjs — Vocaela-500M Vision Grounder Client
// Captures BiDi screenshots and queries the llama.cpp server for spatial grounding.
// Pure grounder: receives instruction from Laya, returns coordinates only.

import { withBidiSession } from "./system1_runner.mjs";

const VISION_HOST = process.env.VISION_HOST || "127.0.0.1";
const VISION_PORT = parseInt(process.env.VISION_PORT || "8081", 10);
const VISION_TIMEOUT_MS = parseInt(process.env.VISION_TIMEOUT_MS || "60000", 10);

/**
 * Check if the vision server is healthy.
 */
export async function isVisionServerHealthy(host = VISION_HOST, port = VISION_PORT) {
  try {
    const res = await fetch(`http://${host}:${port}/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Send a screenshot + instruction to Vocaela and return grounded coordinates.
 */
export async function vocaelaGround({ screenshot, instruction, host = VISION_HOST, port = VISION_PORT, timeoutMs = VISION_TIMEOUT_MS }) {
  const base64 = screenshot.toString("base64");

  const body = {
    model: "vocaela-500m",
    messages: [
      {
        role: "system",
        content: [
          { type: "text", text: "You are a GUI grounding agent for survey web pages. You see a screenshot of a survey form. Find the exact pixel location of the UI element described in the instruction. Output ONLY the coordinates as (x, y) where x and y are values between 0 and 1 representing the position on the image. Do not output anything else." }
        ]
      },
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:image/png;base64,${base64}` } },
          { type: "text", text: instruction }
        ]
      }
    ],
    max_tokens: 32,
    temperature: 0,
  };

  try {
    const res = await fetch(`http://${host}:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      console.error(`[vision] API returned HTTP ${res.status}`);
      return null;
    }

    const data = await res.json();
    const raw = data?.choices?.[0]?.message?.content;
    console.error(`[vision] Model response: ${JSON.stringify(raw)?.slice(0, 200)}`);
    if (!raw) return null;

    // Try JSON format first: {"action":"click","coordinate":[x,y]}
    const jsonMatch = raw.match(/\{[^}]*\}/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]);
        const { action, coordinate } = parsed;
        if (typeof action === "string" && Array.isArray(coordinate) && coordinate.length === 2
            && coordinate.every((c) => Number.isFinite(c) && c >= 0 && c < 1)) {
          return { action, coordinate };
        }
      } catch { /* fall through to tuple format */ }
    }

    // Try tuple format: (x, y) or [x, y]
    const tupleMatch = raw.match(/\(?([\d.]+)\s*,\s*([\d.]+)\)?/);
    if (tupleMatch) {
      const x = parseFloat(tupleMatch[1]);
      const y = parseFloat(tupleMatch[2]);
      if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x < 1 && y >= 0 && y < 1) {
        console.error(`[vision] Parsed tuple coordinates: (${x}, ${y})`);
        return { action: "click", coordinate: [x, y] };
      }
    }

    console.error(`[vision] No valid format found in response`);
    return null;
  } catch {
    return null;
  }
}

/**
 * Capture the active browsing context via BiDi and send its PNG to Vocaela.
 * options includes instruction, vision host/port/timeout, and session selection.
 */
export async function captureAndGround(port, options = {}) {
  if (typeof options === "string") options = { instruction: options };
  const { instruction } = options;
  try {
    return await withBidiSession(port, options, async (bidi, context) => {
      const screenshot = await bidi.screenshot(context);
      const buffer = Buffer.from(screenshot || "", "base64");
      if (buffer.length === 0) {
        console.error("[vision] Screenshot captured but empty buffer");
        return null;
      }
      console.error(`[vision] Screenshot captured: ${buffer.length} bytes, instruction: "${instruction.slice(0, 80)}"`);
      const result = await vocaelaGround({ ...options, screenshot: buffer, instruction });
      if (!result) {
        console.error("[vision] vocaelaGround returned null");
      }
      return result;
    });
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
