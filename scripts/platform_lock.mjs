// scripts/platform_lock.mjs — hard per-port reward-portal lock.
// Port 3013 may only sit on surveyjunkie.com (or an external survey partner), never swagbucks.com, etc.
export const PORT_ALLOWED_HOST = {
  3013: "surveyjunkie.com",
  3014: "swagbucks.com",
  3015: "surveyjunkie.com",
  3016: "surveyjunkie.com",
  3017: "swagbucks.com",
};
export const HOST_DASHBOARD_URL = {
  "surveyjunkie.com": "https://app.surveyjunkie.com/",
  "swagbucks.com": "https://www.swagbucks.com/surveys",
};
// Reward portals: first-party platforms. External survey partners (decipherinc, qualtrics,
// samplicio, purespectrum, dynata, cint, prdgforward ...) are deliberately NOT listed.
export const REWARD_PORTAL_HOSTS = [
  "swagbucks.com", "surveyjunkie.com", "primeopinion.com", "opinionoutpost.com", "inboxdollars.com",
  "mypoints.com", "toluna.com", "brandedsurveys.com", "ysense.com", "prolific.com", "pollpay.com",
  "lifepoints.com", "panelpolls.com", "mintvine.com", "freecash.com", "cashrewards.com",
];
const hostMatches = (host, d) => host === d || host.endsWith("." + d);

export function portalOf(host) {
  const h = String(host || "").toLowerCase();
  return REWARD_PORTAL_HOSTS.find((d) => hostMatches(h, d)) || null;
}
export function isRewardPortalHost(host) { return portalOf(host) !== null; }

/** True when `url` is a reward portal that is NOT this port's own platform. */
export function isWrongPortal(port, url) {
  const allowed = PORT_ALLOWED_HOST[port];
  if (!allowed) return false;
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  const portal = portalOf(host);
  return portal !== null && portal !== allowed;
}

/**
 * Close wrong-portal tabs (when other tabs exist) or navigate the lone tab to the port's own dashboard.
 * @returns {{recovered:boolean, hosts:string[]}}
 */
export async function enforcePlatformLock(port, options = {}) {
  const host = options.host || "127.0.0.1";
  const allowed = PORT_ALLOWED_HOST[port];
  if (!allowed) return { recovered: false, hosts: [] };
  const logFn = options.log || ((m) => console.log(m));
  const hosts = [];
  try {
    const res = await fetch(`http://${host}:${port}/cdp/json`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { recovered: false, hosts };
    const pages = (await res.json()).filter((t) => t && (t.type === "page" || !t.type) && /^https?:/i.test(t.url || ""));
    const wrong = pages.filter((t) => isWrongPortal(port, t.url));
    let remaining = pages.length;
    for (const t of wrong) {
      const h = new URL(t.url).hostname.toLowerCase();
      if (remaining > 1) {
        await fetch(`http://${host}:${port}/cdp/json/close/${t.id}`, { signal: AbortSignal.timeout(2000) }).catch(() => {});
        remaining--;
      } else {
        const navigate = options.navigate || (async (target, url) => {
          const { withCDPSession } = await import("./system1_runner.mjs");
          await withCDPSession(port, { host, target }, (send) => send("Page.navigate", { url }));
        });
        await navigate(t, HOST_DASHBOARD_URL[allowed]);
      }
      hosts.push(h);
      logFn(`platform-lock: wrong portal ${h} on port ${port} -> recovered`);
    }
  } catch {}
  return { recovered: hosts.length > 0, hosts };
}
