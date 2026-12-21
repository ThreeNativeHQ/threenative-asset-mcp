import { describe, expect, it, vi } from "vitest";
import { createAssetAdapters } from "../src/discovery/adapters.js";
import { PolyHavenClient } from "../src/polyhaven/client.js";
import { AmbientCgClient } from "../src/ambientcg/client.js";
import { SmithsonianClient } from "../src/smithsonian/client.js";
import { SketchfabClient } from "../src/sketchfab/client.js";
import { KenneyClient, parseKenneyDetail, parseKenneyListing } from "../src/kenney/client.js";

const signal = () => new AbortController().signal;
const model = { name: "Chair", type: 2, tags: ["wood"], authors: { Artist: "all" } };
const file = (name: string) => ({
  url: `https://dl.polyhaven.org/file/${name}`,
  size: 100,
  md5: "a".repeat(32),
});
const poly = (files: unknown, type = 2) =>
  new PolyHavenClient(
    vi.fn<typeof fetch>(async (input) => {
      const path = new URL(String(input)).pathname;
      return Response.json(
        path.startsWith("/files/")
          ? files
          : path === "/assets"
            ? { chair: { ...model, type } }
            : { ...model, type },
      );
    }),
  );
const adapter = (client: PolyHavenClient) =>
  createAssetAdapters({ polyhaven: client }).find((entry) => entry.id === "polyhaven")!;

/** A catalogue of Poly Haven ids, so a query is answered from what the provider actually calls things. */
const polyCatalogue = (assets: Record<string, unknown>) =>
  new PolyHavenClient(
    vi.fn<typeof fetch>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/assets") return Response.json(assets);
      if (path.startsWith("/files/")) return Response.json({});
      const id = decodeURIComponent(path.slice(1));
      return Response.json(assets[id] ?? model);
    }),
  );

describe("federated provider adapters", () => {
  it("answers a Poly Haven query whose word is only part of the asset's name", async () => {
    // `cobblestone_floor_08` is one id, so "stone" is a substring and never a word. PRD-063's
    // Non-Goal keeps remote providers on their own matching, and a word rule would return nothing.
    const provider = createAssetAdapters({
      polyhaven: polyCatalogue({
        cobblestone_floor_08: {
          name: "Cobblestone Floor 08",
          type: 1,
          tags: ["outdoor"],
          authors: { Artist: "all" },
        },
        wooden_chair: { name: "Wooden Chair", type: 2, tags: ["wood"], authors: { Artist: "all" } },
      }),
    }).find((entry) => entry.id === "polyhaven")!;
    const { items } = await provider.search("stone", ["texture"], 10, signal());
    expect(items.map((item) => item.nativeId)).toEqual(["cobblestone_floor_08"]);
    // A word still has to appear somewhere, and "scarf" is in no name, tag or category.
    expect((await provider.search("scarf", ["texture"], 10, signal())).items).toEqual([]);
  });

  it("prefers GLB at 2k and returns an honest unavailable-format alternative", async () => {
    const provider = adapter(
      poly({
        glb: { "1k": { glb: file("chair_1k.glb") }, "2k": { glb: file("chair_2k.glb") } },
        gltf: { "2k": { gltf: file("chair.gltf") } },
      }),
    );
    const detail = await provider.get("chair", {}, signal());
    expect(detail.files.map((entry) => entry.path)).toEqual(["chair_2k.glb"]);
    expect(detail.asset.canDownloadNow).toBe(true);
    const unavailable = await provider.get("chair", { format: "fbx" }, signal());
    expect(unavailable.files).toEqual([]);
    expect(unavailable.asset.canDownloadNow).toBe(false);
    expect(unavailable.alternatives).toContain("glb/2k");
  });

  it("preserves exact glTF companions and rejects unsafe companions rather than silently dropping them", async () => {
    const provider = adapter(
      poly({
        gltf: {
          "2k": {
            gltf: {
              ...file("chair.gltf"),
              include: { "textures/diff.jpg": file("diff.jpg"), "chair.bin": file("chair.bin") },
            },
          },
        },
      }),
    );
    const detail = await provider.get("chair", { format: "gltf" }, signal());
    expect(detail.files.map((entry) => entry.path)).toEqual([
      "chair.gltf",
      "textures/diff.jpg",
      "chair.bin",
    ]);
    expect(detail.files[1]?.dependencyOf).toBe(detail.files[0]?.id);
    for (const path of [
      "../escape.bin",
      "/escape.bin",
      "textures\\escape.bin",
      "%2e%2e/escape.bin",
    ]) {
      await expect(
        adapter(
          poly({
            gltf: {
              "2k": { gltf: { ...file("chair.gltf"), include: { [path]: file("escape.bin") } } },
            },
          }),
        ).get("chair", {}, signal()),
      ).rejects.toThrow();
    }
    await expect(
      adapter(
        poly({
          gltf: {
            "2k": {
              gltf: {
                ...file("chair.gltf"),
                include: {
                  "chair.bin": { ...file("chair.bin"), url: "https://evil.example/secret" },
                },
              },
            },
          },
        }),
      ).get("chair", {}, signal()),
    ).rejects.toThrow();
    await expect(
      adapter(
        poly({
          gltf: {
            "2k": {
              gltf: { ...file("chair.gltf"), include: { "chair.gltf": file("conflict.gltf") } },
            },
          },
        }),
      ).get("chair", {}, signal()),
    ).rejects.toThrow("colliding paths");
  });

  it("requires every explicitly requested material map role", async () => {
    const provider = adapter(poly({ diffuse: { "2k": { png: file("diff.png") } } }, 1));
    const detail = await provider.get("chair", { mapRoles: ["diffuse", "normal"] }, signal());
    expect(detail.files).toEqual([]);
    expect(detail.selectionExplanation).toContain("map role is unavailable");
  });

  it("checks only three Poly Haven search candidates and leaves unchecked capability unknown", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) =>
      new URL(String(input)).pathname === "/assets"
        ? Response.json(
            Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`chair${i}`, model])),
          )
        : Response.json({ glb: { "2k": { glb: file("chair.glb") } } }),
    );
    const result = await adapter(new PolyHavenClient(fetchMock)).search(
      "chair",
      ["3d-model"],
      5,
      signal(),
    );
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(result.items.slice(0, 3).every((item) => item.canDownloadNow)).toBe(true);
    expect(result.items[3]).toMatchObject({ downloadStatus: "unknown", canDownloadNow: false });
  });

  it("keeps Smithsonian rights unknown and Sketchfab acquisition authenticated", async () => {
    const smithsonian = new SmithsonianClient(async () =>
      Response.json({
        rows: [
          {
            title: "Apollo",
            content: {
              model_url: "3d_package:apollo",
              file_type: "glb",
              uri: "https://3d-api.si.edu/content/document/3d_package:apollo/a.glb",
            },
          },
        ],
        rowCount: 1,
      }),
    );
    const sketchfab = new SketchfabClient(
      async () =>
        Response.json({
          uid: "chair",
          name: "Chair",
          viewerUrl: "https://sketchfab.com/models/chair",
          isDownloadable: true,
          license: {
            label: "CC Attribution",
            slug: "by",
            url: "https://creativecommons.org/licenses/by/4.0/",
          },
        }),
      { token: null },
    );
    const providers = createAssetAdapters({ smithsonian, sketchfab });
    const museum = await providers
      .find((entry) => entry.id === "smithsonian")!
      .get("apollo", {}, signal());
    expect(museum.asset.free).toBe("unknown");
    expect(museum.asset.license.commercialUse).toBe("unknown");
    expect(museum.files).toEqual([]);
    const model = await providers
      .find((entry) => entry.id === "sketchfab")!
      .get("chair", {}, signal());
    expect(model.asset.downloadStatus).toBe("auth-required");
    expect(model.files).toEqual([]);
    expect(model.asset.license.attributionRequired).toBe("yes");
  });

  it("keeps generic Sketchfab metadata anonymous even when an environment token exists", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({
        uid: "chair",
        name: "Chair",
        viewerUrl: "https://sketchfab.com/models/chair",
        isDownloadable: true,
      }),
    );
    vi.stubEnv("SKETCHFAB_API_TOKEN", "private-token");
    vi.stubGlobal("fetch", fetchMock);
    try {
      await createAssetAdapters()
        .find((entry) => entry.id === "sketchfab")!
        .get("chair", {}, signal());
      expect(fetchMock.mock.calls[0]?.[1]?.headers).not.toHaveProperty("authorization");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("selects ambientCG archives without mislabeling them as GLB", async () => {
    const ambientcg = new AmbientCgClient(async () =>
      Response.json({
        assets: [
          {
            id: "Apple",
            title: "Apple",
            type: "3d-model",
            url: "https://ambientcg.com/a/Apple",
            downloads: [
              {
                attributes: "HQ-2K-PNG",
                extension: "zip",
                size: 100,
                url: "https://ambientcg.com/get?file=Apple_HQ-2K-PNG.zip",
              },
            ],
          },
        ],
        totalResults: 1,
      }),
    );
    const provider = createAssetAdapters({ ambientcg }).find((entry) => entry.id === "ambientcg")!;
    expect((await provider.get("Apple", {}, signal())).files[0]).toMatchObject({
      path: "Apple_HQ-2K-PNG.zip",
      role: "archive",
    });
    expect((await provider.get("Apple", { format: "glb" }, signal())).files).toEqual([]);
  });
});

const listing = `<h1>Assets</h1><div class='asset'><h2><a href='https://kenney.nl/assets/nature-kit'>Nature Kit</a></h2><a href='/assets/category:3D'>3D</a></div><a href='/assets/page:2'>2</a>`;
/** kenney.nl/assets?search=sword, 2026-11-30, 10,705 bytes: a match-less search is HTTP 200 with no asset
 * card and the site's own paragraph saying so. Trimmed to the parts the parser reads. */
const emptyListing = `<h1>Assets</h1>
		<div class='row margin-top'>
			<p class='text-center lato'>Unfortunately, no results were found for your search</p>
		</div>
		<div class='row text-center margin-top'>
			<div class='col'>`;
const detail = `<h1>Nature Kit</h1><table><tr><td>Category</td><td><a href='/assets/category:3D'>3D</a></td></tr><tr><td>License</td><td><a href='https://creativecommons.org/publicdomain/zero/1.0/'>Creative Commons CC0</a></td></tr></table><p>The game assets you're about to download are available for free.</p><a id='donate-text' href='https://kenney.nl/media/pages/assets/nature-kit/abc-123/kenney_nature-kit.zip'>Continue without donating...</a>`;

describe("bounded Kenney metadata", () => {
  it("parses one listing and item-specific license/free/download evidence", () => {
    expect(parseKenneyListing(listing)).toMatchObject({
      entries: [{ id: "nature-kit", title: "Nature Kit" }],
      truncated: true,
    });
    expect(parseKenneyDetail(detail, "nature-kit")).toMatchObject({
      licenseConfirmed: true,
      freeConfirmed: true,
      downloadUrl: expect.stringContaining("kenney_nature-kit.zip"),
    });
    // kenney.nl since 2026-11: the button carries the pack id, and the downloader asks for a signed link.
    const signedMarkup = detail.replace(
      "href='https://kenney.nl/media/pages/assets/nature-kit/abc-123/kenney_nature-kit.zip'",
      `href='#' data-download-id='${Buffer.from("assets/nature-kit").toString("hex")}' onclick='return initiateDownload(this)'`,
    );
    expect(parseKenneyDetail(signedMarkup, "nature-kit")).toMatchObject({
      freeConfirmed: true,
      downloadUrl: "https://kenney.nl/assets/nature-kit",
    });
    expect(
      parseKenneyDetail(
        detail
          .replace("Creative Commons CC0", "Unknown terms")
          .replace(
            "https://creativecommons.org/publicdomain/zero/1.0/",
            "https://example.com/terms",
          ),
        "nature-kit",
      ).licenseConfirmed,
    ).toBe(false);
    expect(() =>
      parseKenneyDetail(
        detail.replace("https://kenney.nl/media/", "https://evil.example/media/"),
        "nature-kit",
      ),
    ).toThrow();
    expect(() => parseKenneyListing("<html>Different page layout</html>")).toThrow();
  });
  it("answers a search with no match as an empty page, not a changed schema", () => {
    // A query Kenney does not stock is an answer, not an incident: read literally, the missing card made
    // every such search an `error` report, and the federation rendered that as "Provider request failed"
    // for 6 of 9 ordinary prop words.
    expect(parseKenneyListing(emptyListing)).toEqual({ entries: [], truncated: false });
    // A page that neither lists an asset nor says the search was empty is still a schema change.
    expect(() => parseKenneyListing("<html>Different page layout</html>")).toThrow();
  });
  it("makes one listing request, no catalog crawl, and rejects redirect responses", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(listing));
    await new KenneyClient(fetchMock, { minimumIntervalMs: 0 }).search("nature", signal());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("error");
    await expect(
      new KenneyClient(
        async () =>
          new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
        { minimumIntervalMs: 0 },
      ).search("nature", signal()),
    ).rejects.toThrow();
  });

  it("returns rate-limit evidence and prevents another fetch before Retry-After", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 429, headers: { "retry-after": "60" } }),
    );
    const client = new KenneyClient(fetchMock, { minimumIntervalMs: 0 });
    await expect(client.search("nature", signal())).rejects.toMatchObject({
      code: "KENNEY_RATE_LIMITED",
      retryAfter: "60",
    });
    const controller = new AbortController();
    const next = client.search("tree", controller.signal);
    controller.abort();
    await expect(next).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("unity-labs-vfx", () => {
  it("finds a CC0 explosion flipbook with a pinned downloadable atlas and frame grid", async () => {
    const provider = createAssetAdapters({ polyhaven: poly({}) }).find((entry) => entry.id === "unity-labs-vfx");
    expect(provider).toBeDefined();
    const result = await provider!.search("explosion flipbook", ["texture"], 20, signal());
    expect(result.items.length).toBeGreaterThan(0);
    expect((await provider!.search("smoke flipbook", ["texture"], 20, signal())).items.length).toBeGreaterThan(0);
    expect((await provider!.search("fire flipbook", ["texture"], 20, signal())).items.length).toBeGreaterThan(0);
    expect(result.items[0]).toMatchObject({ license: { name: "CC0 1.0" }, canDownloadNow: true });
    expect(result.items[0]!.title).toMatch(/\d+x\d+.*\d+ frames/i);
    const detail = await provider!.get(result.items[0]!.nativeId, {}, signal());
    expect(detail.files[0]!.metadata?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect((await provider!.get("smallflame01-mini-temperature", {}, signal())).files[0]?.path).toBe("smallflame01-mini-temperature.webp");
    expect(detail.providerDetails).toMatchObject({ rows: expect.any(Number), columns: expect.any(Number), frames: expect.any(Number) });
  });
});

describe("openember", () => {
  it("finds the smoke and fire presets and points at openember_generate", async () => {
    const provider = createAssetAdapters({}).find((entry) => entry.id === "openember")!;
    const ids = async (query: string) => (await provider.search(query, ["texture"], 20, signal())).items.map((item) => item.nativeId);
    expect(await ids("smoke")).toEqual(["plume", "chimney"]);
    expect(await ids("fire flipbook")).toEqual(["explosion"]);
    expect(await ids("candle flame")).toEqual([]);
    expect(await ids("explosion vfx")).toEqual(["explosion"]);
    expect(await ids("grass")).toEqual([]);
    expect((await provider.search("smoke", ["3d-model"], 20, signal())).items).toEqual([]);
    const detail = await provider.get("explosion", {}, signal());
    expect(detail.asset).toMatchObject({ canDownloadNow: false, downloadStatus: "manual", bakeCall: expect.stringContaining('"preset":"explosion"') });
    expect(detail.asset.downloadReason).toMatch(/openember_generate/);
    await expect(provider.get("../x", {}, signal())).rejects.toThrow(/not found/);
  });
});

describe("itch curated model packs", () => {
  it("finds each new CC0 pack and offers the itch continuation", async () => {
    const adapters = createAssetAdapters({});
    for (const [provider, query, id] of [
      ["kaykit", "dungeon", "kaykit-dungeon-pack"],
      ["kaykit", "adventurers", "kaykit-adventurers"],
      ["kaykit", "city builder", "kaykit-city-builder-bits"],
      ["kaykit", "forest", "kaykit-forest"],
      ["kaykit", "prototype", "kaykit-prototype-bits"],
      ["quaternius", "nature", "quaternius-ultimate-nature"],
      ["quaternius", "sci fi", "quaternius-modular-sci-fi-megakit"],
    ] as const) {
      const result = await adapters.find((entry) => entry.id === provider)!.search(query, ["3d-model"], 20, signal());
      expect(result.items.find((item) => item.nativeId === id)).toMatchObject({
        nativeId: id, itemKind: "pack", license: { name: "CC0 1.0" },
      });
      expect(result.continuation).toMatchObject({ tool: "itch_list_downloads" });
    }
  });
});

describe("animation-library", () => {
  it("searches UAL jump donors and resolves the exact variant to its pinned file", async () => {
    const provider = createAssetAdapters().find((adapter) => adapter.id === "animation-library");
    expect(provider).toBeDefined();
    const { items } = await provider!.search("jump", ["animation"], 50, signal());
    expect(items.filter((item) => item.nativeId.startsWith("ual"))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: expect.stringMatching(/jump/i), canDownloadNow: true }),
      ]),
    );
    const { nativeId, sourceUrl } = items.find((item) => item.nativeId.startsWith("ual"))!;
    const result = await provider!.get(nativeId, { format: "glb" }, signal());
    expect(result.files).toMatchObject([
      { url: sourceUrl, metadata: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) } },
    ]);
    expect((await provider!.get(nativeId, { format: "fbx" }, signal())).files).toEqual([]);
    expect((await provider!.search("jump", ["3d-model"], 50, signal())).items).toEqual([]);
  });

  it("finds directional walking and offers the KayKit melee slices for sword slash", async () => {
    const provider = createAssetAdapters().find((adapter) => adapter.id === "animation-library")!;
    const search = (query: string) => provider.search(query, ["animation"], 10, signal());
    expect((await search("walk backwards")).items[0]?.title).toBe("Walking_Backwards");
    expect((await search("sword slash")).items.map((item) => item.title)).toContain(
      "Melee_1H_Attack_Slice_Horizontal",
    );
    expect((await search("kaykit strafe left in place")).items.map((item) => item.nativeId))
      .toEqual(["kaykit/Running_Strafe_Left/in_place"]);
    expect((await search("kaykit strafe left root motion")).items).toEqual([]);
  });
});
