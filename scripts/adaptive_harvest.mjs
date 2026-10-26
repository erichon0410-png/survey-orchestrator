// DOM-mutation-aware harvest readiness. Replaces fixed-delay retries.

export function getSettledScript() {
  return `(() => {
    if (window.__mutationObserver) window.__mutationObserver.disconnect();
    let lastMutation = Date.now();
    const observer = new MutationObserver(() => { lastMutation = Date.now(); });
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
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
  const start = Date.now();
  try {
    await evaluate(getSettledScript(), { contextId });
    while (Date.now() - start < maxWaitMs) {
      let result;
      try {
        result = await evaluate("window.__pageSettled(1000)", { contextId });
      } catch {
        return { settled: false, reason: "context_lost", waitedMs: Date.now() - start };
      }
      if (result?.value === true || result === true) {
        return { settled: true, waitedMs: Date.now() - start };
      }
      const remaining = maxWaitMs - (Date.now() - start);
      if (remaining <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(200, remaining)));
    }
  } catch {
    return { settled: false, reason: "context_lost", waitedMs: Date.now() - start };
  }
  return { settled: false, reason: "deadline_exhausted", waitedMs: Date.now() - start };
}
