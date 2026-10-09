// scripts/patch_container_stealth.mjs
// Deprecated compatibility entry point: stealth now runs at the BiDi layer.

import { getVirtualCursorScript } from "./stealth_mouse.mjs";

/** @deprecated Chrome extension source is no longer patched. */
export function generateBackgroundPatch(src) {
  return src;
}

/** Register before navigation so browser-driven new documents get stealth too. */
export async function registerVirtualCursorPreload(bidi, context) {
  return await bidi.bidi("script.addPreloadScript", {
    functionDeclaration: getVirtualCursorScript(),
    contexts: [context],
  });
}

/** @deprecated Kept so existing callers do not break; never touches containers. */
export function patchContainer(containerName) {
  console.log(`[patch] ${containerName}: stealth now applied at BiDi layer`);
}

if (process.argv[1] && process.argv[1].endsWith("patch_container_stealth.mjs")) {
  const containers = ["SurveyCompleter-gmail-03", "SurveyCompleter-gmail-04"];
  for (const c of containers) {
    patchContainer(c);
  }
}
