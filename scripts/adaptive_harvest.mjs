// DOM-mutation-aware harvest readiness. Replaces fixed-delay retries.

export function getSettledScript() {
  return `(() => {
    if (window.__mutationObserver) window.__mutationObserver.disconnect();
    let lastMutation = Date.now();
    const observer = new MutationObserver(() => { lastMutation = Date.now(); });
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    window.__mutationObserver = observer;
    window.__lastMutationTime = () => lastMutation;
    window.__settled = (thresholdMs) => (Date.now() - lastMutation) >= thresholdMs;
    window.__pageSettled = (thresholdMs) => (Date.now() - lastMutation) >= thresholdMs;
    return { installed: true };
  })()`;
}

export function isPageSettled({ lastMutationTime, thresholdMs = 1000 }) {
  const elapsed = Date.now() - lastMutationTime;
  if (elapsed >= thresholdMs) return { settled: true, waitMs: 0 };
  return { settled: false, waitMs: thresholdMs - elapsed };
}

export async function waitForSettlement({ evaluate, contextId, maxWaitMs = 8000 }) {
  await evaluate(getSettledScript(), { contextId });
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const result = await evaluate("window.__pageSettled(1000)", { contextId });
    if (result?.value === true || result === true) {
      return { settled: true, waitedMs: Date.now() - start };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return { settled: false, waitedMs: maxWaitMs };
}
