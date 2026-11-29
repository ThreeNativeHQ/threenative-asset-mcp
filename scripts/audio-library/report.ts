import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

export const AUDIO_LIBRARY_DIR = join(homedir(), ".cache", "threenative-asset-mcp", "audio-library");
const R2_BYTES_LIMIT = 10_000_000_000;
const VECTOR_DIMENSIONS_LIMIT = 10_000_000;
const DIMENSIONS_PER_CLIP = 384;

const text = z.string().trim().min(1);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
// Match the upload limits in the Studio Worker's assetCacheAudio.ts.
export const metadataSchema = z.object({
  source: text,
  category: z.array(text.max(128)).min(1).max(64),
  title: text.max(512),
  description: z.string().max(20_000),
  tags: z.array(text.max(128)).max(128),
  loop: z.boolean(),
  sourceUrl: z.url({ protocol: /^https$/ }).max(1024),
  author: text.max(256),
  license: z.literal("cc0"),
  attribution: text.max(2048),
});

export const manifestRowSchema = metadataSchema.extend({
  sha256,
  pcmSha256: sha256,
  sizeBytes: z.number().int().positive().max(25_000_000),
  durationSeconds: z.number().positive().max(60),
  sampleRate: z.number().int().positive(),
  channels: z.number().int().min(1).max(2),
  gainDb: z.number().nonpositive().default(0),
});

export type ManifestRow = z.infer<typeof manifestRowSchema>;

export async function readManifest(path: string): Promise<ManifestRow[]> {
  const lines = (await readFile(path, "utf8")).trim().split("\n").filter((line) => line.trim());
  const seen = new Set<string>();
  return lines.map((line, i) => {
    try {
      const row = manifestRowSchema.parse(JSON.parse(line));
      if (seen.has(row.sha256)) throw new Error("Duplicate audio hash");
      seen.add(row.sha256);
      return row;
    } catch (error) {
      throw new Error(`Invalid manifest row ${i + 1}`, { cause: error });
    }
  });
}

export function reportUsage(rows: ManifestRow[], monthlySearches = 0) {
  if (!Number.isSafeInteger(monthlySearches) || monthlySearches < 0) {
    throw new Error("Monthly searches must be a nonnegative integer.");
  }
  const r2Bytes = rows.reduce((total, row) => total + row.sizeBytes, 0);
  const vectorDimensions = rows.length * DIMENSIONS_PER_CLIP;
  const queriedDimensions = monthlySearches === 0 ? 0 : vectorDimensions + monthlySearches * DIMENSIONS_PER_CLIP;
  // Standard R2 storage, Vectorize storage and queries. AI calls and R2 operations are separate.
  const projectedMonthlyUsd = Math.max(0, r2Bytes - R2_BYTES_LIMIT) / 1e9 * 0.015
    + Math.max(0, vectorDimensions - VECTOR_DIMENSIONS_LIMIT) / 100e6 * 0.05
    + Math.max(0, queriedDimensions - 50_000_000) / 1e6 * 0.01;
  const counts = new Map<string, number>();
  for (const { source } of rows) counts.set(source, (counts.get(source) ?? 0) + 1);
  return { r2Bytes, vectorDimensions, monthlySearches, projectedMonthlyUsd, acceptedBySource: Object.fromEntries(counts) };
}

export function checkSeedBudget(rows: ManifestRow[]): void {
  const { r2Bytes, vectorDimensions } = reportUsage(rows);
  if (r2Bytes > R2_BYTES_LIMIT) throw new Error(`Manifest exceeds 10 GB of R2 storage (${r2Bytes} bytes).`);
  if (vectorDimensions > VECTOR_DIMENSIONS_LIMIT) {
    throw new Error(`Manifest exceeds 10M dimensions in Vectorize (${vectorDimensions} dimensions).`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const path = process.argv[2] ?? join(AUDIO_LIBRARY_DIR, "manifest.jsonl");
  try {
    console.log(JSON.stringify(reportUsage(await readManifest(path), Number(process.argv[3] ?? 0)), null, 2));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
