import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  execFileSync,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/server";
import { Document, NodeIO } from "@gltf-transform/core";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TtlLruCache } from "../src/fab/cache.js";
import { DirectFabTransport } from "../src/fab/direct-transport.js";
import { createStderrLogger } from "../src/fab/errors.js";
import { prerequisiteById } from "../scripts/prerequisites.js";
import { describeWithTools } from "./helpers/require-tool.js";
import { createFakeOpenEmber } from "./helpers/fake-openember.js";
import { writeProjectFolder } from "./helpers/unity-fixtures.js";
import { assertPinnedPlaywright, pinnedPlaywrightArgument } from "./helpers/packed-consumer.js";
import { SHADERS, materialYaml, modelImporter, writeCubeFbx } from "./helpers/unity-models.js";
import { asset, gameObject, meshFilter, meshRenderer, prefabFile, transform } from "./helpers/unity-prefabs.js";

const packageVersion = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

const children = new Set<ChildProcessWithoutNullStreams>();
const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit").catch(() => []);
    }
  }
  children.clear();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function jsonResponse(
  child: ChildProcessWithoutNullStreams,
  id: number,
  timeoutMs = 25_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolveResponse, reject) => {
    let buffer = "";
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for MCP response ${id}`));
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(line) as Record<string, unknown>;
        } catch {
          cleanup();
          reject(new Error(`Non-JSON stdout from MCP: ${line}`));
          return;
        }
        if (message.id === id) {
          cleanup();
          resolveResponse(message);
          return;
        }
      }
    };
    const cleanup = () => {
      clearTimeout(timeout);
      child.stdout.off("data", onData);
    };
    child.stdout.on("data", onData);
  });
}

async function rigFixtureGlb(): Promise<Uint8Array> {
  const document = new Document();
  const buffer = document.createBuffer();
  const scene = document.createScene("Scene");
  const hips = document.createNode("Hips");
  const hand = document.createNode("hand.R");
  hips.addChild(hand);
  scene.addChild(hips);
  const skin = document.createSkin("Rig").addJoint(hips).addJoint(hand);
  const inverseBind = new Float32Array(32);
  inverseBind[15] = 1;
  inverseBind[31] = 1;
  skin.setInverseBindMatrices(
    document.createAccessor("ibm").setType("MAT4").setArray(inverseBind).setBuffer(buffer),
  );
  const mesh = document.createMesh("Body").addPrimitive(
    document
      .createPrimitive()
      .setAttribute(
        "POSITION",
        document
          .createAccessor("pos")
          .setType("VEC3")
          .setArray(new Float32Array([0, 0, 0]))
          .setBuffer(buffer),
      )
      .setAttribute(
        "JOINTS_0",
        document
          .createAccessor("j")
          .setType("VEC4")
          .setArray(new Uint16Array([0, 1, 0, 0]))
          .setBuffer(buffer),
      )
      .setAttribute(
        "WEIGHTS_0",
        document
          .createAccessor("w")
          .setType("VEC4")
          .setArray(new Float32Array([1, 1, 0, 0]))
          .setBuffer(buffer),
      ),
  );
  scene.addChild(document.createNode("Body").setMesh(mesh).setSkin(skin));
  const input = document
    .createAccessor("time")
    .setType("SCALAR")
    .setArray(new Float32Array([0, 1]))
    .setBuffer(buffer);
  const output = document
    .createAccessor("translation")
    .setType("VEC3")
    .setArray(new Float32Array([0, 0, 0, 0, 0, 0]))
    .setBuffer(buffer);
  const sampler = document
    .createAnimationSampler()
    .setInput(input)
    .setOutput(output)
    .setInterpolation("LINEAR");
  document
    .createAnimation("Walk_Loop")
    .addSampler(sampler)
    .addChannel(
      document
        .createAnimationChannel()
        .setSampler(sampler)
        .setTargetNode(hips)
        .setTargetPath("translation"),
    );
  return await new NodeIO().writeBinary(document);
}

async function rigLibraryZip(): Promise<Uint8Array> {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add(
    "Universal Animation Library[Standard]/Unreal-Godot/UAL1_Standard.glb",
    new Uint8ArrayReader(await rigFixtureGlb()),
  );
  return writer.close();
}

function send(
  child: ChildProcessWithoutNullStreams,
  message: Record<string, unknown>,
): void {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

function requiredSets(schema: unknown): string[][] {
  const found: string[][] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "required" && Array.isArray(child) && child.every((entry) => typeof entry === "string")) {
        found.push(child as string[]);
      }
      visit(child);
    }
  };
  visit(schema);
  return found;
}

async function startInitializedServer(): Promise<{
  child: ChildProcessWithoutNullStreams;
  stdout: string[];
}>;
async function startInitializedServer(options: {
  readonly command?: string;
  readonly cwd?: string;
  readonly environment?: NodeJS.ProcessEnv;
}): Promise<{
  child: ChildProcessWithoutNullStreams;
  stdout: string[];
}>;
async function startInitializedServer({
  command = resolve("dist/index.js"),
  cwd = resolve("."),
  environment,
}: {
  readonly command?: string;
  readonly cwd?: string;
  readonly environment?: NodeJS.ProcessEnv;
} = {}): Promise<{
  child: ChildProcessWithoutNullStreams;
  stdout: string[];
}> {
  const profileDir = await mkdtemp(
    join(tmpdir(), "threenative-asset-mcp-smoke-"),
  );
  temporaryDirectories.push(profileDir);
  const child = spawn(process.execPath, [command], {
    cwd,
    env: {
      ...process.env,
      ...environment,
      FAB_BROWSER_PROFILE_DIR: profileDir,
      FAB_LOG_LEVEL: "debug",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.add(child);
  const stdout: string[] = [];
  child.stdout.on("data", (chunk: Buffer) => {
    stdout.push(chunk.toString("utf8"));
  });
  const initialized = jsonResponse(child, 1);
  send(child, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "threenative-asset-mcp-smoke", version: "1.0.0" },
    },
  });
  expect(await initialized).toMatchObject({
    result: {
      serverInfo: {
        name: "threenative-asset-mcp",
        // Read from the manifest rather than pinned here: the server's advertised version and the
        // published version are one fact, and a literal in a test is how they came apart.
        version: packageVersion,
      },
    },
  });
  send(child, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  return { child, stdout };
}

async function stopServer(
  child: ChildProcessWithoutNullStreams,
): Promise<void> {
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await Promise.race([
    exited,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("MCP did not terminate")), 5_000),
    ),
  ]);
  children.delete(child);
}

async function callTool(
  child: ChildProcessWithoutNullStreams,
  id: number,
  name: string,
  arguments_: Record<string, unknown> = {},
  timeoutMs?: number,
): Promise<Record<string, unknown>> {
  const response = jsonResponse(child, id, timeoutMs);
  send(child, {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: arguments_ },
  });
  return response;
}

function npm(args: readonly string[], cwd: string): string {
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error("npm_execpath is required for packed-package tests");
  return execFileSync(process.execPath, [npmCli, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function installPackedPackage(): Promise<{
  readonly command: string;
  readonly cwd: string;
}> {
  const packageDirectory = await mkdtemp(
    join(tmpdir(), "threenative-asset-mcp-packed-"),
  );
  temporaryDirectories.push(packageDirectory);
  const packed = JSON.parse(
    npm(
      ["pack", "--json", "--pack-destination", packageDirectory],
      resolve("."),
    ),
  ) as Array<{ filename: string }>;
  const tarball = join(packageDirectory, packed[0]?.filename ?? "");
  if (!existsSync(tarball)) throw new Error("npm pack did not create a tarball");

  const consumerDirectory = join(packageDirectory, "consumer");
  npm(
    [
      "install",
      "--ignore-scripts",
      "--no-package-lock",
      "--prefix",
      consumerDirectory,
      tarball,
      // A real game installs the browser it runs; without this npm pulls the newest peer instead.
      pinnedPlaywrightArgument(),
    ],
    resolve("."),
  );
  assertPinnedPlaywright(consumerDirectory);
  const command = join(
    consumerDirectory,
    "node_modules",
    ".bin",
    "threenative-asset-mcp",
  );
  if (!existsSync(command)) throw new Error("installed package did not expose its bin");
  return { command, cwd: consumerDirectory };
}

describe("Phase 5 reliability", () => {
  it("should respect retry-after", async () => {
    let now = 0;
    const requestTimes: number[] = [];
    const sleep = vi.fn(async (milliseconds: number) => {
      now += milliseconds;
    });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => {
        requestTimes.push(now);
        return new Response(null, {
          status: 429,
          headers: { "retry-after": "2" },
        });
      })
      .mockImplementationOnce(async () => {
        requestTimes.push(now);
        return Response.json({ results: [], cursors: {} });
      });
    const transport = new DirectFabTransport({
      fetch,
      now: () => now,
      random: () => 0,
      sleep,
    });

    await transport.search(
      new URL("https://www.fab.com/i/listings/search?q=forest"),
    );

    expect(requestTimes).toEqual([0, 2_000]);
    expect(sleep).toHaveBeenCalledWith(2_000);
  });

  it("should stop after two transient retries", async () => {
    let now = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: "unavailable" }, { status: 503 }),
    );
    const transport = new DirectFabTransport({
      fetch,
      now: () => now,
      random: () => 0,
      sleep: async (milliseconds) => {
        now += milliseconds;
      },
    });

    await expect(
      transport.search(
        new URL("https://www.fab.com/i/listings/search?q=forest"),
      ),
    ).rejects.toMatchObject({
      code: "FAB_UPSTREAM_UNAVAILABLE",
      retryable: true,
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("should evict cache entries at the configured bound", () => {
    const cache = new TtlLruCache<number>({ maxEntries: 999 });
    for (let index = 0; index < 501; index += 1) {
      cache.set(`key-${index}`, index, 60_000);
    }

    expect(cache.size).toBe(500);
    expect(cache.get("key-0")).toBeUndefined();
    expect(cache.get("key-500")).toBe(500);
  });

  it("redacts query text from structured logs by default", () => {
    const lines: string[] = [];
    const logger = createStderrLogger({
      level: "debug",
      logQueries: false,
      write: (line) => lines.push(line),
    });
    logger.log("debug", "search", {
      ...logger.queryFields("private search words"),
    });

    expect(lines.join("")).not.toContain("private search words");
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      queryRedacted: true,
    });
  });
});

describeWithTools(["ffmpeg"], "packed audio library", () => {
  it("imports a filtered library sound and records its source and dataset credit", async () => {
    const { command, cwd } = await installPackedPackage();
    const filename = "a1b2c3d4-1234-4321-8888-0123456789ab";
    const route = `/api/assets/public/${filename}`;
    const audio = execFileSync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-c:a", "libvorbis", "-q:a", "5", "-f", "ogg", "pipe:1",
    ]);
    const sha256 = createHash("sha256").update(audio).digest("hex");
    const sourceUrl = "https://freesound.org/s/123/";
    const attribution = "FSD50K, CC BY 4.0";
    const row = {
      id: filename, prompt: "Gravel walking", tags: "gravel footsteps", type: "audio",
      format: "ogg", origin: "custom", provider: "threenative", hasPreview: false,
      sourceUrl, author: "Fixture author", license: "cc0", attribution,
      durationSeconds: 1, channels: 1, category: ["Footsteps"], loop: true,
      contentHash: sha256, byteSize: audio.length, previewUrl: route,
    };
    const script = join(cwd, "audio-library-fetch.mjs");
    await writeFile(script, `
      const route = ${JSON.stringify(route)};
      const row = ${JSON.stringify(row)};
      globalThis.fetch = async (value, options) => {
        const url = new URL(value);
        if (url.origin !== "https://gateway.threenative.com" || new Headers(options?.headers).has("authorization"))
          throw new Error("Only anonymous public catalog requests are expected");
        if (url.pathname === "/api/assets/cache/search") {
          const fields = { type: "audio", q: "gravel", category: "Footsteps", minDurationSeconds: "0.5", maxDurationSeconds: "2" };
          if (Object.entries(fields).some(([key, expected]) => url.searchParams.get(key) !== expected))
            return Response.json({ error: "Missing search filters" }, { status: 400 });
          return Response.json({ items: [row], scope: "public" });
        }
        if (url.pathname === route + "/metadata") return Response.json(row);
        if (url.pathname === route) return new Response(Buffer.from(${JSON.stringify(audio.toString("base64"))}, "base64"), {
          headers: { "content-type": "audio/ogg" },
        });
        throw new Error("Unexpected fetch " + url);
      };
    `);
    const { child } = await startInitializedServer({
      command, cwd, environment: { NODE_OPTIONS: `--import=${pathToFileURL(script)}`, GATEWAY_URL: "", GATEWAY_TOKEN: "" },
    });
    const assetId = `threenative-${filename}`;
    const found = await callTool(child, 2, "audio_search_assets", {
      source: "threenative", query: "gravel", category: "Footsteps", minDurationSeconds: 0.5, maxDurationSeconds: 2,
    });
    expect(found).toMatchObject({ result: { structuredContent: { items: [{
      id: assetId, category: ["Footsteps"], durationSeconds: 1, channels: 1, loop: true,
      previewUrl: `https://gateway.threenative.com${route}`, fileName: filename + ".ogg",
      redistributionAllowed: true,
    }] } } });
    const saved = await callTool(child, 3, "audio_download_asset", { assetId, acceptLicense: true, projectRoot: cwd });
    const path = join(cwd, "assets", "threenative", filename + ".ogg");
    expect(saved).toMatchObject({ result: { structuredContent: { path, sha256, attributionText: expect.stringContaining(attribution) } } });
    expect(await readFile(path)).toEqual(audio);
    expect(await readFile(join(cwd, "CREDITS.md"), "utf8")).toContain(attribution);
    expect(JSON.parse(await readFile(path + ".license.json", "utf8"))).toMatchObject({ sourceUrl, author: "Fixture author", license: "cc0" });
    await stopServer(child);
  }, 60_000);
});

describe("built stdio package", () => {
  it("should start from the packaged binary and keep stdout protocol-clean", async () => {
    const { child, stdout } = await startInitializedServer();

    const listed = jsonResponse(child, 2);
    send(child, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    const listResponse = await listed;
    expect(
      (listResponse.result as { tools?: Array<{ name: string }> }).tools?.map(
        (tool) => tool.name,
      ),
    ).toEqual([
      "asset_search",
      "asset_get",
      "asset_download",
      "creature_status",
      "creature_guide",
      "asset_inspect_rig",
      "asset_auto_rig",
      "asset_preview_animation",
      "asset_retarget_animations",
      "mesh_optimize",
      "fab_search_assets",
      "fab_get_asset",
      "fab_list_filters",
      "fab_list_limited_time_free",
      "fab_download_free_asset",
      "fab_list_owned",
      "asset_import_unreal",
      "fab_import_asset",
      "unity_list_packages",
      "asset_import_unity",
      "blendkit_status",
      "blendkit_import_asset",
      "polyhaven_search_assets",
      "polyhaven_get_asset",
      "polyhaven_list_categories",
      "polyhaven_list_files",
      "ambientcg_search_assets",
      "ambientcg_get_asset",
      "ambientcg_list_categories",
      "ambientcg_list_files",
      "smithsonian_search_assets",
      "smithsonian_get_asset",
      "smithsonian_list_files",
      "sketchfab_search_models",
      "sketchfab_get_model",
      "sketchfab_list_categories",
      "sketchfab_get_downloads",
      "polyfork_search_models",
      "polyfork_get_model",
      "polyfork_list_files",
      "audio_list_sources",
      "audio_search_assets",
      "audio_download_asset",
      "audio_inspect_asset",
      "audio_generate_sound",
      "itch_list_downloads",
      "itch_download_asset",
      "asset_list_bundle_entries",
      "asset_download_bundle_entry",
      "asset_list_bundle_animations",
      "asset_download_bundle_animation",
      "asset_list_sources",
      "asset_search_sources",
      "asset_download_file",
      "texture_project_quote",
      "texture_project_paint",
      "texture_project_inspect",
      "texture_project_match_materials",
      "openember_list_presets",
      "openember_generate",
    ]);

    const called = jsonResponse(child, 3);
    send(child, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "fab_list_filters", arguments: {} },
    });
    const callResponse = await called;
    expect(callResponse).toHaveProperty("result.structuredContent.filters");

    await stopServer(child);
    const lines = stdout.join("").split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(() => lines.map((line) => JSON.parse(line))).not.toThrow();
  });

  it("should discover OpenEmber presets and generate a flipbook over stdio", async () => {
    const fake = await createFakeOpenEmber();
    temporaryDirectories.push(fake.root);
    const output = await mkdtemp(join(tmpdir(), "asset-mcp-openember-"));
    temporaryDirectories.push(output);
    const { child } = await startInitializedServer({
      environment: { THREENATIVE_OPENEMBER_CLI_PATH: fake.path, OPENEMBER_OUTPUT_DIR: output, THREENATIVE_TOOLCHAIN_AUTOINSTALL: "0" },
    });
    const listed = (await callTool(child, 2, "openember_list_presets")) as {
      result: { isError?: boolean; structuredContent: { presets: Array<{ name: string }> } };
    };
    expect(listed.result.isError).toBeFalsy();
    expect(listed.result.structuredContent.presets.map((preset) => preset.name)).toEqual(["plume", "explosion", "candle", "chimney"]);
    const refused = (await callTool(child, 3, "openember_generate", { preset: "candle" })) as { result: { isError?: boolean } };
    expect(refused.result.isError).toBe(true);
    const generated = (await callTool(child, 4, "openember_generate", {
      preset: "plume", params: { buoyancy: 2.4 }, outputs: ["flipbook"], frames: { start: 1, end: 9 }, flipbookFrameSize: 32, flipbookStep: 1, acceptLicense: true,
    })) as { result: { isError?: boolean; structuredContent: { flipbook: { path: string; columns: number; frames: number }; files: Array<{ path: string; sha256: string }> } } };
    expect(generated.result.isError).toBeFalsy();
    expect(generated.result.structuredContent.flipbook).toMatchObject({ columns: 3, frames: 9 });
    for (const file of generated.result.structuredContent.files) {
      expect(file.path.startsWith(output)).toBe(true);
      expect(createHash("sha256").update(await readFile(file.path)).digest("hex")).toBe(file.sha256);
    }
    await stopServer(child);
  });

  it("should list cached Unity packages over stdio and return an empty list for an empty cache", async () => {
    const cache = await mkdtemp(join(tmpdir(), "asset-mcp-unity-cache-"));
    temporaryDirectories.push(cache);
    const empty = await startInitializedServer({ environment: { ASSETSTORE_CACHE_PATH: cache } });
    const none = (await callTool(empty.child, 2, "unity_list_packages")) as {
      result: { isError?: boolean; structuredContent: { total: number; packages: unknown[]; cacheExists: boolean } };
    };
    expect(none.result.isError).toBeFalsy();
    expect(none.result.structuredContent).toMatchObject({ total: 0, packages: [], cacheExists: true });
    await stopServer(empty.child);

    await mkdir(join(cache, "Publisher", "Category"), { recursive: true });
    await writeFile(join(cache, "Publisher", "Category", "Pack.unitypackage"), "x");
    const populated = await startInitializedServer({ environment: { ASSETSTORE_CACHE_PATH: cache } });
    const some = (await callTool(populated.child, 2, "unity_list_packages")) as {
      result: { structuredContent: { packages: Array<Record<string, unknown>> } };
    };
    expect(some.result.structuredContent.packages).toMatchObject([
      { publisher: "Publisher", category: "Category", name: "Pack", sizeBytes: 1 },
    ]);
    await stopServer(populated.child);
  });

  // Under CI=true a missing Blender must fail, never skip: the workflow provisions it first.
  it.skipIf(!prerequisiteById("blender").check(process.env).ok && process.env.CI !== "true")(
    "should refuse asset_import_unity without the Unity EULA acknowledgement and import a synthetic package with it",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "asset-mcp-unity-import-"));
      temporaryDirectories.push(root);
      const fbx = join(root, "crate.fbx");
      await writeCubeFbx(fbx, ["Wood"]);
      const project = join(root, "project");
      await writeProjectFolder(project, [
        { path: "Assets" },
        { path: "Assets/Models" },
        {
          path: "Assets/Models/crate.fbx",
          data: readFileSync(fbx),
          importer: modelImporter({ globalScale: 2, externalObjects: { Wood: "Assets/Models/wood.mat" } }),
        },
        {
          path: "Assets/Models/wood.mat",
          content: materialYaml({ name: "wood", shader: SHADERS.standard, colors: { _Color: [1, 0, 0, 1] } }),
        },
        {
          path: "Assets/Models/crate.prefab",
          content: prefabFile(
            gameObject(10, "Crate", { components: [11, 12, 13] }),
            transform(11, 10, { position: [0, 1, 2] }),
            meshFilter(12, 10, asset("Assets/Models/crate.fbx", 4300000)),
            meshRenderer(13, 10, []),
          ),
        },
      ]);
      const outputDir = join(root, "out");
      const { child } = await startInitializedServer();

      const refused = (await callTool(child, 2, "asset_import_unity", { source: project, outputDir })) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      expect(refused.result.isError).toBe(true);
      expect(refused.result.content[0]?.text).toMatch(/acceptUnityAssetStoreEula/);
      expect(existsSync(outputDir)).toBe(false);

      const imported = (await callTool(
        child,
        3,
        "asset_import_unity",
        { source: project, outputDir, acceptUnityAssetStoreEula: true },
        120_000,
      )) as {
        result: {
          isError?: boolean;
          structuredContent: {
            counts: { models: number; prefabs: number; boundSlots: number; failed: number };
            models: Array<{ glb: string; sizeMeters: { x: number }; slots: Array<{ binding: string }> }>;
            prefabs: Array<{ glb: string; nodes: number; meshNodes: number; unresolved: unknown[] }>;
          };
        };
      };
      expect(imported.result.isError).toBeFalsy();
      const summary = imported.result.structuredContent;
      expect(summary.counts).toMatchObject({ models: 1, prefabs: 1, boundSlots: 1, failed: 0 });
      expect(summary.prefabs).toMatchObject([{ nodes: 1, meshNodes: 1, unresolved: [] }]);
      expect(existsSync(join(outputDir, summary.prefabs[0]!.glb))).toBe(true);
      expect(summary.models[0]?.slots).toMatchObject([{ binding: "externalObjects" }]);
      expect(summary.models[0]?.sizeMeters.x).toBeCloseTo(2, 2);
      expect(existsSync(join(outputDir, summary.models[0]!.glb))).toBe(true);
      expect(existsSync(join(outputDir, "import-report.json"))).toBe(true);
      await stopServer(child);
    },
    180_000,
  );

  it("should inspect a rig and its local library over stdio", async () => {
    const { child } = await startInitializedServer();
    const directory = await mkdtemp(join(tmpdir(), "asset-mcp-rig-stdio-"));
    temporaryDirectories.push(directory);
    const target = join(directory, "aether-02.glb");
    await writeFile(target, await rigFixtureGlb());
    const library = join(directory, "UAL1_Standard.zip");
    await writeFile(library, await rigLibraryZip());

    const response = await callTool(child, 3, "asset_inspect_rig", {
      target,
      libraries: [library],
    });

    expect(response).toMatchObject({
      result: {
        structuredContent: {
          target: { report: { skins: [{ joints: 2 }] } },
          catalog: [{ id: "ual1/Walk_Loop", variant: "in_place" }],
        },
      },
    });
    const catalog = (
      response.result as {
        structuredContent: { catalog: Array<{ donor: { url: string | null } }> };
      }
    ).structuredContent.catalog;
    expect(catalog[0]?.donor.url).toContain("animation-assets-v0.8.0");

    await stopServer(child);
  });

  it("should terminate cleanly", async () => {
    const { child } = await startInitializedServer();
    const startedAt = Date.now();

    await stopServer(child);

    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(child.exitCode).toBe(0);
  });

  it("should return pinned creature syntax when the client calls creature_guide", async () => {
    const { child } = await startInitializedServer();

    const response = await callTool(child, 3, "creature_guide", {
      section: "syntax",
    });

    expect(response).toMatchObject({
      result: {
        structuredContent: {
          section: "syntax",
          guide: expect.stringContaining("Spec JSON — the whole language on one page"),
          upstream: {
            version: "1.3.1",
            commit: "44e1abc2c7fe083f19f989c8437c44a141adc7f3",
          },
          integrity: {
            archiveSha256: "cc25c9a9c170d43741803d5531f853bc89ebfd58a98d9fdda90834c53822084d",
          },
        },
      },
    });

    await stopServer(child);
  });

  it("should report unavailable tooling when an optional executable is absent", async () => {
    const { child } = await startInitializedServer({
      environment: { PATH: "" },
    });

    const response = await callTool(child, 3, "creature_status");

    expect(response).toMatchObject({
      result: {
        structuredContent: {
          operations: {
            creature_status: { available: true },
            creature_guide: { available: true },
            creature_compile: { available: false },
          },
          tooling: {
            pythonSilhouettes: {
              available: false,
              executable: "python3",
            },
          },
        },
      },
    });

    await stopServer(child);
  });

  if (process.platform !== "win32") {
    it("should not report a non-executable PATH candidate as optional tooling", async () => {
      const executableDirectory = await mkdtemp(
        join(tmpdir(), "threenative-asset-mcp-noexec-"),
      );
      temporaryDirectories.push(executableDirectory);
      const candidate = join(executableDirectory, "python3");
      await writeFile(candidate, "#!/bin/sh\nexit 0\n");
      await chmod(candidate, 0o644);
      const { child } = await startInitializedServer({
        environment: { PATH: executableDirectory },
      });

      const response = await callTool(child, 3, "creature_status");

      expect(response).toMatchObject({
        result: {
          structuredContent: {
            tooling: {
              pythonSilhouettes: {
                available: false,
                executable: "python3",
              },
            },
          },
        },
      });

      await stopServer(child);
    });

    it("should probe NumPy and Pillow instead of trusting an executable bit", async () => {
      const executableDirectory = await mkdtemp(
        join(tmpdir(), "threenative-asset-mcp-python-no-deps-"),
      );
      temporaryDirectories.push(executableDirectory);
      const candidate = join(executableDirectory, "python3");
      await writeFile(
        candidate,
        "#!/bin/sh\nprintf '%s\\n' 'ModuleNotFoundError: No module named numpy' >&2\nexit 1\n",
      );
      await chmod(candidate, 0o755);
      const { child } = await startInitializedServer({
        environment: { PATH: executableDirectory },
      });

      const response = await callTool(child, 3, "creature_status");

      expect(response).toMatchObject({
        result: {
          structuredContent: {
            tooling: {
              pythonSilhouettes: {
                available: false,
                executable: "python3",
                reason: expect.stringMatching(/NumPy|Pillow/u),
              },
            },
          },
        },
      });

      await stopServer(child);
    });

    it("should probe Chromium launch availability in an active creature project", async () => {
      const projectRoot = await mkdtemp(
        join(tmpdir(), "threenative-asset-mcp-no-chromium-"),
      );
      temporaryDirectories.push(projectRoot);
      await mkdir(join(projectRoot, ".threenative"), { recursive: true });
      const emptyHome = join(projectRoot, "empty-home");
      const emptyBrowsers = join(projectRoot, "empty-browsers");
      const cache = join(projectRoot, "cache");
      await mkdir(emptyHome, { recursive: true });
      await mkdir(emptyBrowsers, { recursive: true });
      const { child } = await startInitializedServer({
        cwd: projectRoot,
        environment: {
          HOME: emptyHome,
          XDG_CACHE_HOME: cache,
          PLAYWRIGHT_BROWSERS_PATH: emptyBrowsers,
          PW_CHROMIUM_PATH: join(projectRoot, "missing-chromium"),
        },
      });

      const response = await callTool(child, 3, "creature_status");

      expect(response).toMatchObject({
        result: {
          structuredContent: {
            operations: {
              creature_compile: { available: true },
              creature_preview: { available: true },
            },
            tooling: {
              chromiumRender: {
                available: false,
                reason: expect.stringMatching(/playwright install chromium|Chromium/u),
              },
            },
          },
        },
      });

      await stopServer(child);
    }, 30_000);
  }

  it(
    "should serve creature discovery from the installed package bin",
    async () => {
      const installed = await installPackedPackage();
      const { child } = await startInitializedServer({
        command: installed.command,
        cwd: installed.cwd,
      });

      const status = await callTool(child, 3, "creature_status");
      const guide = await callTool(child, 4, "creature_guide", {
        section: "syntax",
      });

      expect(status).toMatchObject({
        result: {
          structuredContent: {
            operations: {
              creature_status: { available: true },
              creature_guide: { available: true },
              creature_compile: { available: false },
            },
          },
        },
      });
      expect(guide).toMatchObject({
        result: {
          structuredContent: {
            guide: expect.stringContaining("Spec JSON — the whole language on one page"),
          },
        },
      });

      await stopServer(child);
    },
    30_000,
  );

  it(
    "should register creature_preview for an installed package launched from a creature project",
    async () => {
      const installed = await installPackedPackage();
      await mkdir(join(installed.cwd, ".threenative", "creatures"), {
        recursive: true,
      });
      const { child } = await startInitializedServer({
        command: installed.command,
        cwd: installed.cwd,
      });

      const listed = jsonResponse(child, 3);
      send(child, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
        params: {},
      });
      const names = (
        (await listed).result as { tools?: Array<{ name: string }> }
      ).tools?.map((tool) => tool.name);

      expect(names).toContain("creature_compile");
      expect(names).toContain("creature_preview");
      expect(names).toContain("creature_check");
      await stopServer(child);
    },
    30_000,
  );

  it(
    "should expose the check schema and adapted guide from an active creature project",
    async () => {
      const projectRoot = await mkdtemp(
        join(tmpdir(), "threenative-asset-mcp-check-schema-"),
      );
      temporaryDirectories.push(projectRoot);
      await mkdir(join(projectRoot, ".threenative"), { recursive: true });
      const { child } = await startInitializedServer({ cwd: projectRoot });

      try {
        const listed = jsonResponse(child, 3);
        send(child, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/list",
          params: {},
        });
        const tools = (
          (await listed).result as {
            tools?: Array<{
              name: string;
              inputSchema?: Record<string, unknown>;
              outputSchema?: Record<string, unknown>;
            }>;
          }
        ).tools ?? [];
        const check = tools.find((tool) => tool.name === "creature_check");
        expect(check).toBeDefined();
        expect(JSON.stringify(check?.inputSchema)).toContain("claimsPath");
        expect(JSON.stringify(check?.inputSchema)).toContain("stage");
        expect(check?.outputSchema).toEqual(expect.any(Object));
        const inputRequired = requiredSets(check?.inputSchema);
        expect(inputRequired).toEqual(
          expect.arrayContaining([
            expect.arrayContaining(["glbPath", "mode"]),
            expect.arrayContaining(["glbPath", "mode", "claimsPath", "stage"]),
          ]),
        );
        const outputSchemaText = JSON.stringify(check?.outputSchema);
        expect(outputSchemaText).toContain("claims");
        expect(outputSchemaText).toContain("observations");
        expect(outputSchemaText).toContain("metricsPath");
        expect(requiredSets(check?.outputSchema)).toEqual(
          expect.arrayContaining([
            expect.arrayContaining(["mode", "claims", "observations"]),
          ]),
        );

        const guide = await callTool(child, 4, "creature_guide", {
          section: "overview",
        });
        expect(guide).toMatchObject({
          result: {
            structuredContent: {
              guide: expect.stringMatching(
                /creature_check[\s\S]*glbPath[\s\S]*claimsPath[\s\S]*stage[\s\S]*part_exists[\s\S]*tri_budget[\s\S]*metricsPath[\s\S]*notReviewed/u,
              ),
            },
          },
        });
      } finally {
        await stopServer(child);
      }
    },
    30_000,
  );
});

describe("packed animation library", () => {
  it("finds KayKit's left strafe first and downloads the catalog-pinned GLB", async () => {
    const installed = await installPackedPackage();
    const { child } = await startInitializedServer({
      ...installed,
      environment: { ASSET_DOWNLOAD_DIR: join(installed.cwd, "downloads") },
    });
    const search = await callTool(child, 2, "asset_search", {
      query: "strafe left", types: ["animation"],
    }) as { result: { structuredContent: { results: Array<{ assetId: string }> } } };
    const [hit] = search.result.structuredContent.results;
    const { pinnedDonorFor } = await import("../src/rig/catalog.js");
    const clip = pinnedDonorFor("kaykit/Running_Strafe_Left", "in_place");
    expect(hit).toMatchObject({
      provider: "animation-library", type: "animation", title: "Running_Strafe_Left",
      canDownloadNow: true, license: { name: "CC0 1.0" }, sourceUrl: clip?.donor.url,
    });
    expect(clip).not.toBeNull();

    const detail = await callTool(child, 3, "asset_get", { assetId: hit!.assetId }) as {
      result: { structuredContent: { plan: { planToken: string } } };
    };
    expect(detail).toMatchObject({
      result: { structuredContent: { plan: { planToken: expect.any(String) } } },
    });
    const download = await callTool(child, 4, "asset_download", {
      planToken: detail.result.structuredContent.plan.planToken, acceptLicense: true,
    }) as { result: { structuredContent: { directory: string; files: [{ path: string }] } } };
    expect(download).toMatchObject({
      result: { structuredContent: { files: [{ sha256: clip!.donor.sha256 }] } },
    });
    const { directory, files } = download.result.structuredContent;
    const bytes = readFileSync(join(directory, files[0].path));
    const { createHash } = await import("node:crypto");
    expect(bytes.toString("ascii", 0, 4)).toBe("glTF");
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(clip!.donor.sha256);
    await stopServer(child);
  }, 120_000);
});

describe("abo provider in the packed MCP", () => {
  it("finds an approved office chair and writes its CC BY 4.0 sidecar", async () => {
    const packed = await installPackedPackage();
    const downloadDir = await mkdtemp(join(tmpdir(), "abo-smoke-"));
    temporaryDirectories.push(downloadDir);
    const { child } = await startInitializedServer({
      ...packed,
      environment: { ASSET_DOWNLOAD_DIR: downloadDir },
    });
    const search = (await callTool(child, 2, "asset_search", { query: "office chair" })) as {
      result: { structuredContent: { results: Array<{ provider: string; assetId: string; license: unknown }> } };
    };
    const chair = search.result.structuredContent.results.find(({ provider }) => provider === "abo");
    expect(chair).toBeDefined();
    expect(chair?.license).toMatchObject({ name: "CC BY 4.0", commercialUse: "yes", attributionRequired: "yes" });

    const detail = (await callTool(child, 3, "asset_get", { assetId: chair!.assetId })) as {
      result: { structuredContent: { plan: { planToken: string; files: Array<{ metadata: { sha256: string } }> } } };
    };
    const plan = detail.result.structuredContent.plan;
    expect(plan.files[0]?.metadata.sha256).toMatch(/^[a-f0-9]{64}$/u);
    const download = (await callTool(child, 4, "asset_download", {
      planToken: plan.planToken,
      acceptLicense: true,
    }, 60_000)) as {
      result: { structuredContent: { directory: string; files: Array<{ path: string; sha256: string }> } };
    };
    const { directory, files } = download.result.structuredContent;
    const file = join(directory, files[0]!.path);
    expect(files[0]?.sha256).toBe(plan.files[0]?.metadata.sha256);
    expect(createHash("sha256").update(readFileSync(file)).digest("hex")).toBe(files[0]!.sha256);
    const sidecar = JSON.parse(readFileSync(file + ".license.json", "utf8"));
    expect(sidecar).toMatchObject({
      license: "cc-by",
      licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
      source: "abo",
      author: "Amazon.com",
      attribution: expect.stringMatching(/Amazon\.com.*Matthieu Guillaumin.*Jitendra Malik/u),
    });
    await stopServer(child);
  }, 120_000);
});
