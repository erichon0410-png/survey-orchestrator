import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import { PORT_TO_BROWSER_INSTANCE } from "../scripts/survey_driver.mjs";

test("docker-compose per-service image tags have correct baked INSTANCE_IDs", () => {
  const compose = fs.readFileSync("docker-compose.yml", "utf-8");
  for (const [port, id] of Object.entries(PORT_TO_BROWSER_INSTANCE)) {
    assert.ok(compose.includes(`INSTANCE_ID=${id}`), `missing baked ID ${id} for port ${port}`);
  }
  assert.ok(compose.includes("survey-orchestrator-camoufox-3013"), "missing per-service tag for 3013");
  assert.ok(compose.includes("survey-orchestrator-camoufox-3014"), "missing per-service tag for 3014");
});
