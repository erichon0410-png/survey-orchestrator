import {siteForHost} from "./sites.mjs";
export function isDashboardPage(target) {
  try {
    const url=new URL(target.url);
    return !!siteForHost(url.hostname)?.paths.includes(url.pathname.replace(/\/+$/,""));
  } catch { return false; }
}
