// Portal metadata for dashboard defaults and survey recognition.
import { sites } from "./sites.mjs";
export const PORT_ALLOWED_HOST = Object.fromEntries(Object.entries(sites).map(([port,s])=>[port,s.domain]));
export const HOST_DASHBOARD_URL = Object.fromEntries(Object.values(sites).map(s=>[s.domain,s.dashboard]));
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
