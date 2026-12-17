import { sites, parseBalance } from "./sites.mjs";
import { withBidiSession } from "./system1_runner.mjs";

export async function readSwagbucksBalance(port = 3014) {
  return await withBidiSession(port, { match: "swagbucks" }, async (bidi, context) => {
    const expression = String.raw`(() => {
        const host = typeof location !== "undefined" ? location.hostname : "";
        if ((host && !/(^|\.)swagbucks\.com$/i.test(host)) || (typeof document !== "undefined" && document.readyState === "loading")) return null;
        const selList = ${JSON.stringify(sites[3014].selectors)};
        for (const sel of selList) {
          const el = document.querySelector(sel);
          if (el && el.innerText.trim()) {
            return {text:el.innerText.trim(),selector:sel};
          }
        }
        return null;
      })()`;
    // Returning from a survey can leave /home mid-navigation or awaiting hydration.
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await bidi.evaluate(expression, context);
      if (res) {
        const amount=parseBalance(3014,res.text);
        return amount ? {...amount,...res} : null;
      }
      if (attempt < 4) await new Promise(resolve => setTimeout(resolve, 500));
    }
    return null;
  });
}

if (process.argv[1] && process.argv[1].includes("read_balance.mjs")) {
  const port = parseInt(process.argv[2] || "3014", 10);
  readSwagbucksBalance(port).then(b => {
    console.log("Balance:", JSON.stringify(b, null, 2));
    process.exit(0);
  }).catch(e => {
    console.error("Error reading balance:", e);
    process.exit(1);
  });
}
