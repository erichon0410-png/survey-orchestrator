import { withBidiSession } from "./system1_runner.mjs";

await withBidiSession(3014, { allowBlank: true }, async (client) => {
  const tree = await client.bidi("browsingContext.getTree", {});
  const flashTab = (tree.contexts || []).find(c => c.url && c.url.includes("flashsurveys"));
  if (flashTab) {
    console.log("Closing flashsurveys tab:", flashTab.context);
    await client.bidi("browsingContext.close", { context: flashTab.context });
    console.log("Closed flashsurveys tab successfully!");
  } else {
    console.log("No flashsurveys tab found.");
  }
});
