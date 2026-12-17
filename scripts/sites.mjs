import { loadEarningsRates } from "./earnings_sync.mjs";

export const sites = {
  3013: {domain:"surveyjunkie.com", dashboard:"https://app.surveyjunkie.com/",
    paths:["","/surveys","/dashboard"], selectors:['[data-testid="points-balance"]','[data-testid="balance-amount"]']},
  3014: {domain:"swagbucks.com", dashboard:"https://www.swagbucks.com/surveys",
    paths:["","/home","/surveys","/dashboard","/g/paid-surveys"],
    selectors:[".toggler_balanceNumber__2bB8k",".toggler_balanceNumber__Wb1N_","[class*='toggler_balanceNumber']","#sbBalance",".sbBalance","[data-testid='balance-amount']"]},
};
export function siteForHost(host) {
  return Object.values(sites).find(s=>host===s.domain || host.endsWith("."+s.domain));
}

function isLoopbackHost(host) {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]" || host === "host.docker.internal";
}

// Balance parsing rule per port: USD display vs points with a configured unit.
// Derived from config/earnings_rates.yaml (conversion/rate/unit) with optional
// per-port env overrides for external portals that use other units. Rates are
// cached for process lifetime; edit the yaml and restart long-running workers.
let cachedRates = null;
function ratesOrDefault() {
  if (cachedRates === null) {
    try { cachedRates = loadEarningsRates(); } catch { cachedRates = {}; }
  }
  return cachedRates;
}

function balanceRuleFor(num, env) {
  const currencyOverride = (env[`SURVEY_BALANCE_CURRENCY_${num}`] || "").trim().toLowerCase();
  const unitOverride = (env[`SURVEY_BALANCE_UNIT_${num}`] || "").trim();
  const rates = ratesOrDefault();
  const account = rates.accounts?.[rates.portMap?.[num]] || null;
  if (currencyOverride === "usd" || (!currencyOverride && account?.conversion === "platform_displayed_usd")) {
    return { kind: "usd", usd: true };
  }
  const unit = unitOverride || account?.unit || (num === 3014 ? "SB" : "points");
  // Legacy parity: the 3013 portal displays USD alongside points when no
  // explicit currency override disables USD; other ports parse their unit only.
  const usd = currencyOverride === "both" || (!currencyOverride && num === 3013);
  return { kind: "points", unit, rate: account?.rate ?? 0.01, usd };
}

function launchHintsFor(num, env) {
  const raw = (env[`SURVEY_LAUNCH_CARD_SELECTOR_${num}`] || "").trim();
  if (!raw) return {};
  try { return { cardClassRegex: new RegExp(raw, "i") }; } catch { return {}; }
}

export function resolveSiteForPort(port, env = process.env, overrideUrl = null) {
  const num = Number(port);
  if (![3013, 3014].includes(num)) throw Error("Inactive port");
  const base = sites[num];
  const rawOverride = (overrideUrl ?? env[`SURVEY_SITE_URL_${num}`] ?? "").trim();
  // An explicit SURVEY_BALANCE_SELECTOR_<port> scopes balance capture to the
  // configured authoritative node(s) instead of appending to the base list.
  const extraSelectors = (env[`SURVEY_BALANCE_SELECTOR_${num}`] || "")
    .split(",").map(s => s.trim()).filter(Boolean);
  const partnerHosts = (env[`SURVEY_AUTHORIZED_PARTNER_HOSTS_${num}`] || "")
    .split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  const authorizedEnv = env.SURVEY_AUTHORIZED_AUTOMATION === "1";
  const balance = balanceRuleFor(num, env);
  const launchHints = launchHintsFor(num, env);

  if (!rawOverride) {
    return {
      ...base,
      port: num,
      origin: new URL(base.dashboard).origin,
      pathPrefix: "",
      selectors: extraSelectors.length ? extraSelectors : base.selectors,
      partnerHosts,
      authorizedDomains: authorizedDomainsFor(num, env, base.domain, partnerHosts),
      balance,
      ...launchHints,
      isOverride: false,
      authorized: authorizedEnv,
    };
  }

  const parsed = new URL(rawOverride);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
    throw Error("Authorized site override must use https (or http on loopback)");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const stripDash = p => p.replace(/\/(?:surveys|dashboard|home)$/i, "");
  const portalPrefix = stripDash(cleanPath);
  const paths = [...new Set([
    cleanPath,
    portalPrefix,
    `${portalPrefix}/surveys`,
    `${portalPrefix}/dashboard`,
  ])];
  const domain = parsed.hostname.toLowerCase();
  return {
    domain,
    dashboard: parsed.href,
    origin: parsed.origin,
    pathPrefix: portalPrefix,
    paths,
    selectors: extraSelectors.length ? extraSelectors : base.selectors,
    partnerHosts,
    authorizedDomains: authorizedDomainsFor(num, env, domain, partnerHosts),
    balance,
    ...launchHints,
    port: num,
    isOverride: true,
    authorized: authorizedEnv,
  };
}

// Final-submission domain allowlist: hosts on which an automated final Submit
// click is permitted. Defaults to the port's own domain plus partner hosts;
// SURVEY_AUTHORIZED_DOMAINS_<port> narrows or extends it explicitly.
function authorizedDomainsFor(num, env, domain, partnerHosts) {
  const raw = (env[`SURVEY_AUTHORIZED_DOMAINS_${num}`] || "")
    .split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  if (raw.length) return [...new Set(raw)];
  return [...new Set([domain, ...partnerHosts])];
}

export function siteMatchesUrl(port, raw, siteConfig = resolveSiteForPort(port)) {
  try {
    const url = new URL(raw);
    if (!siteConfig.isOverride) {
      return url.protocol === "https:" && siteForHost(url.hostname) === sites[port];
    }
    if (url.origin === siteConfig.origin) {
      return !siteConfig.pathPrefix || url.pathname === siteConfig.pathPrefix || url.pathname.startsWith(siteConfig.pathPrefix + "/");
    }
    return siteConfig.partnerHosts.some(h => url.hostname.toLowerCase() === h || url.hostname.toLowerCase().endsWith("." + h));
  } catch { return false; }
}

// Currency stays in cents until the accounting layer applies the account rate.
// The port's balance rule (USD display vs points unit) comes from siteConfig,
// derived from config/earnings_rates.yaml — no hardcoded port currency branches.
export function parseBalance(port,text,siteConfig = null) {
  if (!sites[port] || typeof text!=="string") return null;
  const rule = siteConfig?.balance || balanceRuleFor(port, process.env);
  const value=text.trim();
  const usd=/^\$(\d{1,3}(?:,\d{3})*|\d+)\.(\d\d)$/.exec(value);
  if (usd) {
    if (!rule.usd) return null;
    const amount=Number(usd[1].replaceAll(",","")+usd[2]);
    return Number.isSafeInteger(amount) ? {cents:amount} : null;
  }
  if (rule.kind === "usd") return null;
  const m=/^(\d+|\d{1,3}(?:,\d{3})+)(?:\s*([a-zA-Z]+))?$/.exec(value);
  if (!m) return null;
  if (m[2] && !unitMatchesConfigured(m[2], rule.unit)) return null;
  const raw=Number(m[1].replaceAll(",",""));
  return Number.isSafeInteger(raw) ? {raw} : null;
}

function unitMatchesConfigured(found, configuredUnit) {
  const unit = String(configuredUnit || "points").trim().toLowerCase();
  const got = String(found || "").trim().toLowerCase();
  if (unit === "points" || unit === "point" || unit === "pts") return /^(points?|pts)$/.test(got);
  if (got === unit) return true;
  if (unit.length > 3 && got.length > 2) {
    return got.replace(/s$/, "") === unit.replace(/s$/, "");
  }
  return false;
}