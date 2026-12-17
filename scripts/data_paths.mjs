import path from "node:path";
import { fileURLToPath } from "node:url";

export function dataPaths(root = process.env.SURVEY_ROOT || fileURLToPath(new URL("../", import.meta.url)), env = process.env) {
  const data = path.resolve(env.SURVEY_DATA_DIR || root);
  return {
    reports: path.resolve(env.SURVEY_REPORTS_DIR || path.join(data, "reports")),
    logs: path.resolve(env.SURVEY_LOGS_DIR || path.join(data, "logs")),
  };
}
