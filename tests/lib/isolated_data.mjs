// Import before any application module that resolves paths at module initialization.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "survey-test-"));
export const reports = path.join(dataRoot, "reports");
export const logs = path.join(dataRoot, "logs");
Object.assign(process.env, { SURVEY_DATA_DIR: dataRoot, SURVEY_REPORTS_DIR: reports,
  SURVEY_LOGS_DIR: logs, FLEET_SOCK_PATH: path.join(logs, "test.sock") });
for (const dir of [logs, path.join(reports,"inbox"), path.join(reports,"processed")])
  fs.mkdirSync(dir, { recursive: true });
process.once("exit", () => fs.rmSync(dataRoot, { recursive: true, force: true }));
