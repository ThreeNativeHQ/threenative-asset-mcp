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
