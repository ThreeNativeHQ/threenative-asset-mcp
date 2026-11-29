import { join } from "node:path";

import { AUDIO_LIBRARY_DIR, checkSeedBudget, readManifest, reportUsage } from "./report.js";

try {
  const rows = await readManifest(process.argv[2] ?? join(AUDIO_LIBRARY_DIR, "manifest.jsonl"));
  checkSeedBudget(rows);
  console.log(JSON.stringify(reportUsage(rows), null, 2));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
