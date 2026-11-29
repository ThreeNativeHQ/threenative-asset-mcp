import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DirectAssetDownloader } from "../src/download/direct-asset-downloader.js";
import { createDirectAssetDownloadHandler } from "../src/tools/direct-download.js";

it("puts the asset and its exact licence contract inside the game, with one credit on retry", async ({ onTestFinished }) => {
  const projectRoot = await mkdtemp(join(tmpdir(), "asset-licence-"));
  onTestFinished(() => rm(projectRoot, { recursive: true, force: true }));
  const download = createDirectAssetDownloadHandler(new DirectAssetDownloader({
    downloadDir: join(projectRoot, "cache"),
    fetch: async () => new Response("asset"),
  }));
  const request = {
    provider: "polyhaven" as const,
    url: "https://dl.polyhaven.org/rock.bin",
    fileName: "rock.bin",
    acceptLicense: true as const,
    projectRoot,
  };
  const result = await download(request);
  if ("isError" in result) throw new Error(JSON.stringify(result));
  expect(result.structuredContent.path).toContain(join(projectRoot, "assets"));
  const sidecar = JSON.parse(await readFile(result.structuredContent.path + ".license.json", "utf8"));
  expect(sidecar).toEqual({
    schema: "threenative.license/v1",
    file: "rock.bin",
    license: "cc0",
    licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
    author: "unknown",
    attribution: "unknown",
    source: "polyhaven",
    sourceUrl: request.url,
    origin: "cc0",
    commercialUse: "yes",
    allowNonCommercial: false,
    acquiredAt: expect.any(String),
  });
  expect(await download(request)).not.toHaveProperty("isError");
  expect(await readFile(join(projectRoot, "CREDITS.md"), "utf8"))
    .toBe(`- rock.bin: unknown (cc0, ${request.url})\n`);
});

it("records a Sketchfab override alongside the saved archive and preserves the public source URL", async ({ onTestFinished }) => {
  const { SketchfabClient } = await import("../src/sketchfab/client.js");
  const { createSketchfabGetDownloadsHandler } = await import("../src/tools/sketchfab.js");
  const projectRoot = await mkdtemp(join(tmpdir(), "sketchfab-licence-"));
  onTestFinished(() => rm(projectRoot, { recursive: true, force: true }));
  const modelId = "9aea3b516d3e4e169710049b32282670";
  const viewerUrl = `https://sketchfab.com/3d-models/rock-${modelId}`;
  const client = new SketchfabClient(async (request) => {
    if (String(request).endsWith("/download")) {
      return Response.json({ gltf: { url: "https://media.sketchfab.com/archive.zip?signature=private", size: 7 } });
    }
    return Response.json({
      uid: modelId, name: "Rock", viewerUrl,
      license: {
        label: "CC BY-NC", slug: "by-nc",
        url: "https://creativecommons.org/licenses/by-nc/4.0/",
      },
      user: { username: "ada", displayName: "Ada" },
    });
  }, { token: "test" });
  const handler = createSketchfabGetDownloadsHandler(client, new DirectAssetDownloader({
    fetch: async () => new Response("archive"),
  }));
  const result = await handler({ modelId, projectRoot, allowNonCommercial: true });
  if ("isError" in result) throw new Error(JSON.stringify(result));
  const saved = result.structuredContent.saved!;
  expect(saved.path).toContain(join(projectRoot, "assets"));
  expect(result.structuredContent.downloads).toEqual([]);
  expect(JSON.parse(await readFile(saved.path + ".license.json", "utf8"))).toMatchObject({
    license: "cc-by-nc", commercialUse: "no", allowNonCommercial: true,
    sourceUrl: viewerUrl, author: "Ada", attribution: "Rock by Ada",
  });
  const credits = await readFile(join(projectRoot, "CREDITS.md"), "utf8");
  expect(credits).toBe(`- ${modelId}-gltf.zip: Rock by Ada [allowNonCommercial: true] (cc-by-nc, ${viewerUrl})\n`);
  expect(JSON.stringify(result)).not.toContain("signature");
});

it("accepts a symlinked project root but rejects a symlink under it", async ({ onTestFinished }) => {
  const { gameRoot, requireGameOutput, writeLicenseSidecars } = await import("../src/discovery/provenance.js");
  const dir = await mkdtemp(join(tmpdir(), "asset-project-alias-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const physical = join(dir, "physical");
  const alias = join(dir, "alias");
  await mkdir(physical);
  await symlink(physical, alias, "junction");
  const root = (await gameRoot(alias))!;
  await expect(requireGameOutput(root, join(alias, "converted"))).resolves.toBeUndefined();
  const file = join(alias, "asset.glb");
  await writeFile(file, "asset");
  await expect(writeLicenseSidecars(alias, [file], { source: "unity", license: "unknown" }))
    .resolves.toHaveLength(1);
  await symlink(dir, join(alias, "outside"), "junction");
  await expect(requireGameOutput(root, join(alias, "outside", "converted"))).rejects.toThrow(/Unsafe/);
});

it("reports a conflicting direct file sidecar by name", async ({ onTestFinished }) => {
  const projectRoot = await mkdtemp(join(tmpdir(), "conflicting-licence-"));
  onTestFinished(() => rm(projectRoot, { recursive: true, force: true }));
  const handler = createDirectAssetDownloadHandler(new DirectAssetDownloader({
    fetch: async () => new Response("asset"),
  }));
  const input = {
    provider: "polyhaven" as const, url: "https://dl.polyhaven.org/rock.bin",
    acceptLicense: true as const, fileName: "rock.bin", projectRoot,
  };
  const saved = await handler(input);
  if ("isError" in saved) throw new Error(JSON.stringify(saved));
  await writeFile(saved.structuredContent.path + ".license.json", "bad sidecar");
  const retry = await handler(input);
  expect(JSON.parse(retry.content[0]!.text)).toMatchObject({
    code: "ASSET_PROVENANCE_INVALID", message: expect.stringContaining("rock.bin.license.json"),
  });
});
