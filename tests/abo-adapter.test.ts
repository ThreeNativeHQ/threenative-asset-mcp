import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createAssetAdapters } from "../src/discovery/adapters.js";
import { AssetFederation } from "../src/discovery/federation.js";
import { acquire } from "../src/discovery/acquisition.js";
import { DirectAssetDownloader } from "../src/download/direct-asset-downloader.js";

const signal = new AbortController().signal;
const adapter = () => createAssetAdapters().find(({ id }) => id === "abo")!;

it("only searches and resolves approved ABO chairs", async () => {
  const abo = adapter();
  expect((await abo.search("office chair", ["3d-model"], 100, signal)).items.length).toBeGreaterThan(0);
  const federation = new AssetFederation([abo], new DirectAssetDownloader(), { toolVersion: "test" });
  for (const id of ["B01N2PLWIL", "B07DC168ZT"]) {
    expect((await abo.search(id, ["3d-model"], 100, signal)).items).toEqual([]);
    await expect(federation.get({ assetId: `abo:${id}` }, signal)).rejects.toThrow(/not approved/i);
  }
});

it("refuses changed upstream bytes before publishing the GLB or its credits", async () => {
  const abo = adapter();
  const { items } = await abo.search("office chair", ["3d-model"], 1, signal);
  const detail = await abo.get(items[0]!.nativeId, {}, signal);
  const storageDirectory = await mkdtemp(join(tmpdir(), "abo-acquisition-"));
  onTestFinished(() => rm(storageDirectory, { recursive: true, force: true }));
  const downloader = new DirectAssetDownloader({
    downloadDir: storageDirectory,
    fetch: async () => new Response("changed bytes"),
  });
  await expect(acquire(detail, downloader, 64 * 1024 * 1024, "test", signal)).rejects.toThrow(/hash mismatch/i);
  expect(await readdir(join(storageDirectory, "acquisitions"))).toEqual([]);
  await expect(readFile(join(storageDirectory, "CREDITS.md"))).rejects.toMatchObject({ code: "ENOENT" });
});
