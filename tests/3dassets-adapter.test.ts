import { expect, it } from "vitest";
import { Approved3dAssets } from "../src/curation/schema.js";
import { createAssetAdapters } from "../src/discovery/adapters.js";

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
  for (const invalid of [{ ...row, verdict: undefined }, { ...row, verdict: { ...row.verdict, quality: 3 } }, { ...row, license: "cc-by-4.0" }])
    expect(Approved3dAssets.safeParse([invalid]).success).toBe(false);
});

it("refuses unapproved asset ids", async () => {
  const adapter = createAssetAdapters().find(({ id }) => id === "3dassets")!;
  expect(adapter).toBeDefined();
  const signal = new AbortController().signal;
  expect((await adapter.search("unapproved-example", ["3d-model"], 50, signal)).items).toEqual([]);
  await expect(adapter.get("unapproved-example", {}, signal)).rejects.toThrow(/not approved/i);
});
