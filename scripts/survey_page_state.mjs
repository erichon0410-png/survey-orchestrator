// DEPRECATED: use classifyPageState() from page_state_classifier.mjs for runtime
// page-state decisions. Kept for backward compatibility with dashboard launchers.
// Pure URL classification shared by harvesting and dashboard launching.
// Keep this independent of the runner/browser modules to avoid import cycles.
export function isDashboardPage(target) {
  if (!target || !target.url) return false;
  try {
    const parsed = new URL(target.url);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.replace(/\/+$/, "");
    const belongsTo = domain => host === domain || host.endsWith('.' + domain);
    if (belongsTo('swagbucks.com')) {
      return pathname === "" || pathname === "/home" || pathname === "/surveys" || pathname === "/dashboard" || pathname === "/g/paid-surveys";
    }
    if (belongsTo('surveyjunkie.com')) {
      return pathname === "" || pathname === "/surveys" || pathname === "/dashboard";
    }
    return false;
  } catch {
    return false;
  }
}
