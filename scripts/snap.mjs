import fs from "fs";
import { withBidiSession } from "./system1_runner.mjs";

const port = Number(process.argv[2] ?? "3014");
if (![3013, 3014].includes(port)) throw Error("Inactive port");
const outPath = process.argv[3] || "C:/Users/erich/.gemini/antigravity-cli/brain/99a5506f-ec5c-4428-9622-d6afb244946c/profile_update_screen.png";

try {
  await withBidiSession(port, { allowBlank: true }, async (client, context, meta) => {
    console.log("Current URL:", meta.target?.url);
    const b64 = await client.screenshot(context);
    fs.writeFileSync(outPath, Buffer.from(b64, "base64"));
    console.log(`Saved screenshot to ${outPath}`);
    process.exit(0);
  });
} catch (err) {
  console.error("SNAP ERR:", err.message);
  process.exit(1);
}
