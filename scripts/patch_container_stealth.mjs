// scripts/patch_container_stealth.mjs
/** @deprecated Chrome extension source is no longer patched. */
export function generateBackgroundPatch(src) {
  return src;
}

export async function registerVirtualCursorPreload() {}

/** @deprecated Kept so existing callers do not break; never touches containers. */
export function patchContainer(containerName) {
  console.log(`[patch] ${containerName}: page overrides disabled`);
}

if (process.argv[1] && process.argv[1].endsWith("patch_container_stealth.mjs")) {
  const containers = ["SurveyCompleter-gmail-03", "SurveyCompleter-gmail-04"];
  for (const c of containers) {
    patchContainer(c);
  }
}
