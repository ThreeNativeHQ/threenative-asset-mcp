import { expect, it } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { Approved3dAssets } from "../src/curation/schema.js";
import { createAssetAdapters } from "../src/discovery/adapters.js";
import { acquire } from "../src/discovery/acquisition.js";
import { DirectAssetDownloader } from "../src/download/direct-asset-downloader.js";
import { ASSET_SOURCES } from "../src/tools/source-directory.js";

it("rejects unscored, low-quality and non-CC0 rows at the curation boundary", () => {
  const row = {
    nativeId: "crate", title: "Crate", category: "props", subtype: "props", tags: [],
    sourceUrl: "https://3dassets.dev/assets/crate", cdnUrl: "https://cdn.3dassets.dev/assets/123/v1/model.glb",
    license: "cc0-1.0", aiGenerated: true, sha256: "a".repeat(64),
    measurements: { triangles: 12, texturePixels: 0, sizeMeters: { x: 1, y: 1, z: 1 } },
    pipelineVersion: 1, verdict: { quality: 4, branding: false, defects: [] },
  };
  expect(Approved3dAssets.safeParse([row]).success).toBe(true);
  expect(Approved3dAssets.safeParse([{ ...row, nativeId: "crate--123", sourceUrl: "https://3dassets.dev/assets/crate--123" }]).success).toBe(true);
  expect(Approved3dAssets.safeParse([{ ...row, cdnUrl: "https://user@cdn.3dassets.dev/assets/123/v1/model.glb" }]).success).toBe(false);
  for (const invalid of [{ ...row, verdict: undefined }, { ...row, verdict: { ...row.verdict, quality: 3 } }, { ...row, license: "cc-by-4.0" }])
    expect(Approved3dAssets.safeParse([invalid]).success).toBe(false);
});

it("refuses altered CDN bytes before publishing", async () => {
  const adapter = createAssetAdapters().find(({ id }) => id === "3dassets")!;
  const signal = new AbortController().signal;
  const { items } = await adapter.search("crate", ["3d-model"], 1, signal);
  expect(items).toHaveLength(1);
  const detail = await adapter.get(items[0]!.nativeId, {}, signal);
  const directory = await mkdtemp(join(tmpdir(), "3dassets-test-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const downloader = new DirectAssetDownloader({ downloadDir: directory, fetch: async () => new Response("altered") });
  await expect(acquire(detail, downloader, 64 * 1024 * 1024, "test", signal)).rejects.toThrow(/hash mismatch/i);
  expect(await readdir(join(directory, "acquisitions"))).toEqual([]);
});

it("refuses unapproved asset ids", async () => {
  const adapter = createAssetAdapters().find(({ id }) => id === "3dassets")!;
  expect(adapter).toBeDefined();
  const signal = new AbortController().signal;
  expect((await adapter.search("unapproved-example", ["3d-model"], 50, signal)).items).toEqual([]);
  await expect(adapter.get("unapproved-example", {}, signal)).rejects.toThrow(/not approved/i);
});

it("lists 3DAssets as an agent-ready curated CC0 source", () => {
  expect(ASSET_SOURCES.find(({ id }) => id === "3dassets")).toMatchObject({
    access: "mcp-curated", agentReady: true, searchTool: "asset_search", downloadTool: "asset_download", licenseTags: ["cc0"],
  });
});
