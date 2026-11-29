import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { AUDIO_LIBRARY_DIR, checkSeedBudget, type ManifestRow, readManifest, reportUsage } from "./report.js";

export async function uploadAudio(
  baseUrl: string,
  token: string,
  row: ManifestRow,
  bytes: Buffer,
  fetcher = fetch,
  retryDelaysMs: readonly number[] = [2_000, 8_000, 30_000],
): Promise<string> {
  const endpoint = new URL("/ops/asset-cache/audio", baseUrl);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
  if (endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:")) {
    throw new Error("The seed URL must use HTTPS or loopback HTTP.");
  }
  if (bytes.length !== row.sizeBytes || createHash("sha256").update(bytes).digest("hex") !== row.sha256) {
    throw new Error(`The local file ${row.sha256}.ogg does not match the manifest.`);
  }
  const body = JSON.stringify({ ...row, oggBase64: bytes.toString("base64") });
  // The Worker answers transient 5xx errors under concurrent seeding. Each upload is an idempotent upsert,
  // so a 5xx or a network failure is retried; a 4xx is the caller's error and fails at once.
  let response: Response | undefined;
  for (let attempt = 0; ; attempt++) {
    let failure: string;
    try {
      response = await fetcher(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      });
      if (response.status < 500) break;
      failure = `HTTP ${response.status}`;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    const delay = retryDelaysMs[attempt];
    if (delay === undefined) throw new Error(`Seed failed for ${row.sha256} (${failure}).`);
    await new Promise((done) => setTimeout(done, delay));
  }
  if (!response.ok) throw new Error(`Seed failed for ${row.sha256} (HTTP ${response.status}).`);
  const { id } = await response.json() as { id: unknown };
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/u.test(id)) {
    throw new Error("The Worker did not return a valid audio ID.");
  }
  return id;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [path = join(AUDIO_LIBRARY_DIR, "manifest.jsonl"), mode, url] = process.argv.slice(2);
    const rows = await readManifest(path);
    checkSeedBudget(rows);
    console.log(JSON.stringify(reportUsage(rows), null, 2));
    if (mode !== undefined) {
      if (mode !== "--upload" || !url) throw new Error("Usage: seed.ts [manifest.jsonl] [--upload <Worker URL>]");
      const token = process.env.AUDIO_LIBRARY_OPS_TOKEN;
      if (!token) throw new Error("Set AUDIO_LIBRARY_OPS_TOKEN for the target Worker.");
      for (const row of rows) {
        const bytes = await readFile(join(dirname(path), "audio", row.sha256 + ".ogg"));
        await uploadAudio(url, token, row, bytes);
      }
      console.log(`Seeded ${rows.length} audio files.`);
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
