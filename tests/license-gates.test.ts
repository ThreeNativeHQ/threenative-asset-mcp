import { expect, it, vi } from "vitest";
import { SketchfabClient } from "../src/sketchfab/client.js";
import { createSketchfabGetDownloadsHandler } from "../src/tools/sketchfab.js";

const modelId = "9aea3b516d3e4e169710049b32282670";

it.each(["by-nc", "by-nd", "editorial"])("checks Sketchfab %s before requesting downloads", async (slug) => {
  const client = new SketchfabClient(undefined, { token: "test" });
  vi.spyOn(client, "getModel").mockResolvedValue({
    license: { slug, label: slug },
  } as Awaited<ReturnType<SketchfabClient["getModel"]>>);
  const download = vi.spyOn(client, "getDownloads").mockResolvedValue([]);
  const invoke = createSketchfabGetDownloadsHandler(client);
  const refused = await invoke({ modelId });
  expect(refused).toMatchObject({ isError: true });
  expect(JSON.stringify(refused)).toContain("ASSET_LICENSE_RESTRICTED");
  expect(download).not.toHaveBeenCalled();

  const allowed = await invoke({ modelId, allowNonCommercial: true } as Parameters<typeof invoke>[0]);
  expect(allowed).not.toHaveProperty("isError");
  expect(download).toHaveBeenCalledOnce();
});

it.each(["CC BY-NC 4.0", "CC BY-ND 4.0", "Editorial Use Only"])(
  "refuses %s before transferring a direct file or converting a local asset",
  async (name) => {
    const { DirectAssetDownloader } = await import("../src/download/direct-asset-downloader.js");
    const { createDirectAssetDownloadHandler } = await import("../src/tools/direct-download.js");
    const { createAssetImportUnityHandler } = await import("../src/tools/import-unity.js");
    const { createAssetImportUnrealHandler } = await import("../src/tools/import-unreal.js");
    const fetch = vi.fn();
    const importPackage = vi.fn();
    const importDirectory = vi.fn();
    const direct = createDirectAssetDownloadHandler(new DirectAssetDownloader({ fetch }));
    const unity = createAssetImportUnityHandler({ importPackage });
    const unreal = createAssetImportUnrealHandler({ importDirectory });
    const license = { name };
    const results = await Promise.all([
      direct({ provider: "smithsonian", url: "https://3d-api.si.edu/content/document/3d_package:test", fileName: "asset.glb", acceptLicense: true, license }),
      unity({ source: "test.unitypackage", outputDir: "out", acceptUnityAssetStoreEula: true, license }),
      unreal({ sourceDir: "in", outputDir: "out", license }),
    ]);
    expect(results.map((entry) => JSON.parse(entry.content[0]!.text).code))
      .toEqual(Array(3).fill("ASSET_LICENSE_RESTRICTED"));
    expect(fetch).not.toHaveBeenCalled();
    expect(importPackage).not.toHaveBeenCalled();
    expect(importDirectory).not.toHaveBeenCalled();
  },
);

it("checks the free Fab entitlement and preserves the Unreal-only restriction", async () => {
  const { createDownloadFreeAssetHandler } = await import("../src/tools/download-free-asset.js");
  const { requirePermittedLicense } = await import("../src/tools/import-unreal.js");
  const { detailFixture } = await import("./fixtures/fab-contracts.js");
  const getListing = vi.fn(async () => ({
    transport: "direct" as const,
    payload: { ...detailFixture, licenses: [
      { name: "CC BY-NC", slug: "cc-by-nc", price: { amount: 0, currency: "USD" } },
      { name: "Fab Standard", slug: "professional", price: { amount: 10, currency: "USD" } },
    ] },
  }));
  const downloadFreeAsset = vi.fn();
  const result = await createDownloadFreeAssetHandler({ getListing, downloadFreeAsset })({
    listingIdOrUrl: detailFixture.uid, format: "glb", acceptFabEula: true,
  });
  expect(JSON.parse(result.content[0]!.text).code).toBe("ASSET_LICENSE_RESTRICTED");
  expect(downloadFreeAsset).not.toHaveBeenCalled();
  await expect(requirePermittedLicense(detailFixture.uid, async () => ["cc-by-nd"]))
    .rejects.toMatchObject({ code: "ASSET_LICENSE_RESTRICTED" });
  await expect(requirePermittedLicense(detailFixture.uid, async () => ["cc-by-nd"], true))
    .resolves.toMatchObject({ verdict: "allowed" });
  await expect(requirePermittedLicense(detailFixture.uid, async () => ["ue-only-non-commercial"], true))
    .rejects.toMatchObject({ code: "FABCLI_LICENSE_NOT_PERMITTED" });
});

it("reads local package licence documents before conversion", async ({ onTestFinished }) => {
  const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createAssetImportUnityHandler } = await import("../src/tools/import-unity.js");
  const { createAssetImportUnrealHandler } = await import("../src/tools/import-unreal.js");
  const root = await mkdtemp(join(tmpdir(), "prd-931-restricted-pack-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const assets = join(root, "Assets");
  await mkdir(assets);
  await writeFile(join(assets, "LICENSE.txt"), "Creative Commons Attribution-NoDerivatives 4.0 International");
  await writeFile(join(assets, "LICENSE.txt.meta"), "guid: c12b3133af6475ad9dbe2231d277a891\n");
  const outputDir = join(root, "converted");
  const unity = await createAssetImportUnityHandler()({ source: root, outputDir, acceptUnityAssetStoreEula: true });
  const unreal = await createAssetImportUnrealHandler()({ sourceDir: assets, outputDir });
  expect(JSON.parse(unity.content[0]!.text).code).toBe("ASSET_LICENSE_RESTRICTED");
  expect(JSON.parse(unreal.content[0]!.text).code).toBe("ASSET_LICENSE_RESTRICTED");
});

it("keeps an adjacent source sidecar's restriction and refuses malformed sidecars", async ({ onTestFinished }) => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createAssetImportUnityHandler } = await import("../src/tools/import-unity.js");
  const { recordProvenance } = await import("../src/discovery/provenance.js");
  const root = await mkdtemp(join(tmpdir(), "prd-931-source-sidecar-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "asset.unitypackage");
  await writeFile(source, "test source");
  await recordProvenance(root, [source], { source: "fab", license: "editorial", allowNonCommercial: true });
  const importPackage = vi.fn();
  const handler = createAssetImportUnityHandler({ importPackage });
  const args = { source, outputDir: join(root, "converted"), acceptUnityAssetStoreEula: true as const };
  const denied = await handler({ ...args, license: { name: "CC0" } });
  expect(JSON.parse(denied.content[0]!.text).code).toBe("ASSET_LICENSE_RESTRICTED");
  await writeFile(source + ".license.json", JSON.stringify({ schema: "broken" }));
  const malformed = await handler({ ...args, allowNonCommercial: true });
  expect(JSON.parse(malformed.content[0]!.text)).toMatchObject({
    code: "ASSET_PROVENANCE_INVALID",
    message: expect.stringContaining("asset.unitypackage.license.json"),
  });
  expect(importPackage).not.toHaveBeenCalled();
});
