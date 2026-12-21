import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OPENEMBER_SOURCE, OpenEmber, OpenEmberError, run, type Provisioner } from "../src/openember/openember.js";
import {
  createOpenEmberGenerateHandler,
  createOpenEmberListPresetsHandler,
} from "../src/tools/openember.js";
import { createAssetListSourcesHandler } from "../src/tools/source-directory.js";
import { configureFakeOpenEmber, createFakeOpenEmber, type FakeOpenEmber } from "./helpers/fake-openember.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup(options: { timeoutMs?: number; sleepMs?: number; corruptStill?: boolean } = {}) {
  const fake = await createFakeOpenEmber(options);
  cleanups.push(fake.cleanup);
  const outputRoot = await mkdtemp(join(tmpdir(), "openember-out-"));
  cleanups.push(() => rm(outputRoot, { recursive: true, force: true }));
  const engine = new OpenEmber({
    environment: {
      PATH: process.env.PATH,
      THREENATIVE_OPENEMBER_CLI_PATH: fake.path,
      THREENATIVE_TOOLCHAIN_AUTOINSTALL: "0",
    },
    outputRoot,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  return { fake, outputRoot, engine };
}

async function calls(fake: FakeOpenEmber): Promise<Array<{ argv: string[]; cpu: string | null }>> {
  const text = await readFile(fake.log, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

const candle = {
  preset: "candle",
  params: {},
  outputs: ["flipbook", "still", "vdb"],
  frames: { start: 1, end: 16 },
  resolution: 64,
  flipbookFrameSize: 64,
  flipbookStep: 1,
  flipbookFit: false,
  stillFrame: 16,
  stillSize: { width: 256, height: 256 },
  backend: "auto",
  acceptLicense: true,
} as const;

/** Fraction of pixels with alpha in one square tile of an RGBA atlas. */
async function tileFill(path: string, tile: number, size: number): Promise<number> {
  const { data, info } = await sharp(path).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const columns = info.width / size;
  const ox = (tile % columns) * size;
  const oy = Math.floor(tile / columns) * size;
  let filled = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (data[((oy + y) * info.width + ox + x) * 4 + 3]! >= 8) filled++;
  return filled / (size * size);
}

describe("OpenEmber presets and parameters", () => {
  it("lists every pinned preset with its real values, the parameter table and the backend", async () => {
    const { engine } = await setup();
    const listed = await engine.listPresets();
    expect(listed.presets.map((preset) => preset.name)).toEqual(["plume", "explosion", "candle", "chimney"]);
    expect(listed.presets.find((preset) => preset.name === "candle")).toMatchObject({
      sim: { buoyancy: 0.015, vorticity: 1.2 },
      render: { emission: 2.2 },
    });
    expect(listed.parameters).toContainEqual(expect.objectContaining({ name: "gravity", type: "[f32; 3]" }));
    expect(listed.backend).toMatchObject({ solver: "gpu", gpuAvailable: true, cpuFallbackResolution: 32 });
    expect(listed.toolchain).toMatchObject({ version: "openember-cli 0.25.0", commit: OPENEMBER_SOURCE.commit });
    expect(listed.license).toMatchObject({ spdx: "MIT" });
  });
});

describe("OpenEmber generation", () => {
  it("generates a hashed, editable, provenance-tagged candle through explicit argv", async () => {
    const { engine, fake, outputRoot } = await setup();
    const result = await engine.generate(candle);

    expect(result.alreadyExisted).toBe(false);
    expect(result.directory.startsWith(outputRoot)).toBe(true);
    for (const file of result.files) {
      expect(sha256(await readFile(file.path))).toBe(file.sha256);
      expect((await readFile(file.path)).length).toBe(file.bytes);
    }
    expect(result.flipbook).toMatchObject({ columns: 4, rows: 4, frames: 16, frameWidth: 64, frameHeight: 64, width: 256, height: 256 });
    expect(result.flipbook?.colour).toMatch(/white/i);
    expect(result.still).toMatchObject({ width: 256, height: 256, renderer: "gpu" });
    expect(result.still?.background).toMatch(/stage/i);
    expect(result.vdb).toMatchObject({ grids: ["density", "temperature"] });
    expect(result.backend).toMatchObject({ solver: "gpu", fallback: false, requestedResolution: 64, actualResolution: 64 });

    const scene = JSON.parse(await readFile(result.scenePath, "utf8"));
    expect(scene).toMatchObject({ version: 1, preset: "candle" });
    const provenance = JSON.parse(await readFile(result.provenancePath, "utf8"));
    expect(provenance).toMatchObject({
      source: { repository: OPENEMBER_SOURCE.repository, commit: OPENEMBER_SOURCE.commit },
      license: { spdx: "MIT" },
    });
    expect(provenance.license.text).toContain("Permission is hereby granted");

    const argv = (await calls(fake)).map((call) => call.argv);
    expect(argv).toContainEqual(["preset", "apply", "candle", "--out", "scene.json", "--json"]);
    expect(argv).toContainEqual(["export", "flipbook", "scene.json", "--range", "1-16", "--out", "flipbook", "--size", "64", "--res", "64", "--json"]);
    expect(argv).toContainEqual(["render", "still", "scene.json", "--frame", "16", "--out", "still.png", "--size", "256x256", "--res", "64", "--json"]);
    expect(argv).toContainEqual(["export", "vdb", "scene.json", "--out", "volume.vdb", "--frames", "16", "--res", "64", "--json"]);
    expect(await readdir(outputRoot)).toEqual([result.directory.slice(outputRoot.length + 1)]);
  });

  it("applies validated nondefault parameters, reads them back and keys the output by them", async () => {
    const { engine, fake } = await setup();
    const base = await engine.generate({ ...candle, outputs: ["still"] });
    const tuned = await engine.generate({
      ...candle,
      outputs: ["still"],
      params: { buoyancy: 2.4, gravity: [0, -4, 0], mac_cormack: true, emission: 3 },
    });
    expect(tuned.directory).not.toBe(base.directory);
    expect(tuned.appliedParams).toEqual({ buoyancy: 2.4, gravity: [0, -4, 0], mac_cormack: true, emission: 3 });
    const scene = JSON.parse(await readFile(tuned.scenePath, "utf8"));
    expect(scene.sim).toMatchObject({ buoyancy: 2.4, gravity: [0, -4, 0], mac_cormack: true });
    expect(scene.render).toMatchObject({ emission: 3 });
    expect((await calls(fake)).map((call) => call.argv)).toContainEqual([
      "set", "scene.json", "buoyancy=2.4", "emission=3", "gravity=0,-4,0", "mac_cormack=true", "--json",
    ]);
  });

  it("reuses a verified output without running the CLI and never returns another preset's files", async () => {
    const { engine, fake } = await setup();
    const first = await engine.generate(candle);
    const before = (await calls(fake)).length;
    const again = await engine.generate(candle);
    expect(again).toMatchObject({ alreadyExisted: true, directory: first.directory });
    expect(again.files).toEqual(first.files);
    expect((await calls(fake)).length).toBe(before);

    const plume = await engine.generate({ ...candle, preset: "plume" });
    expect(plume.directory).not.toBe(first.directory);
    const atlas = await readFile(plume.flipbook!.path, "latin1");
    expect(atlas).toContain("plume");
    expect(atlas).not.toContain("candle");
  });

  it("derives a subject-fitted, strided sprite sheet beside the untouched upstream atlas", async () => {
    const { engine, fake } = await setup();
    const result = await engine.generate({ ...candle, outputs: ["flipbook"], frames: { start: 1, end: 64 }, flipbookStep: 4, flipbookFit: true });
    expect((await calls(fake)).map((call) => call.argv)).toContainEqual([
      "export", "flipbook", "scene.json", "--range", "1-64", "--out", "flipbook", "--size", "256", "--res", "64", "--json",
    ]);
    const flipbook = result.flipbook!;
    expect(flipbook).toMatchObject({ frames: 16, step: 4, columns: 4, rows: 4, frameWidth: 64, width: 256, height: 256, fitted: true });
    expect(flipbook.path.endsWith("sprite.png")).toBe(true);
    expect(flipbook.raw).toMatchObject({ frames: 64, frameWidth: 256, columns: 8 });
    expect(flipbook.crop!.size).toBeLessThan(256);
    const raw = result.files.find((file) => file.role === "flipbook-atlas")!;
    expect(sha256(await readFile(raw.path))).toBe(raw.sha256);
    const sidecar = JSON.parse(await readFile(flipbook.sidecarPath, "utf8"));
    expect(sidecar).toMatchObject({ frames: 16, step: 4, sourceSha256: raw.sha256, crop: flipbook.crop });
    expect(flipbook.secondsPerFrame).toBeCloseTo(4 / 60, 5);
    expect(sidecar.secondsPerFrame).toBeCloseTo(4 / 60, 5);
    // The rects are SpriteAnimator3D's frame input (@threenative/core): top-left pixels plus a duration each.
    expect(sidecar.frameRects).toHaveLength(16);
    expect(sidecar.frameRects[1]).toEqual({ x: flipbook.frameWidth, y: 0, width: flipbook.frameWidth, height: flipbook.frameWidth, duration: sidecar.secondsPerFrame });
    expect(sidecar.frameRects[flipbook.columns]).toMatchObject({ x: 0, y: flipbook.frameWidth });
    expect(flipbook.source).toMatch(/one frame every 4 steps/);
    // The subject fills far more of each fitted frame, and frame order survives the stride.
    expect(await tileFill(flipbook.path, 0, 64)).toBeGreaterThan(4 * (await tileFill(raw.path, 0, 256)));
    expect(await tileFill(flipbook.path, 15, 64)).toBeGreaterThan(await tileFill(flipbook.path, 0, 64));
  });

  it("renders the still and the VDB at stillFrame, independent of the sprite range", async () => {
    const { engine, fake } = await setup();
    const result = await engine.generate({ ...candle, outputs: ["still", "vdb"], frames: { start: 1, end: 128 }, stillFrame: 40 });
    expect(result.still).toMatchObject({ frame: 40 });
    expect(result.vdb).toMatchObject({ frame: 40 });
    const argv = (await calls(fake)).map((call) => call.argv);
    expect(argv).toContainEqual(["render", "still", "scene.json", "--frame", "40", "--out", "still.png", "--size", "256x256", "--res", "64", "--json"]);
    expect(argv).toContainEqual(["export", "vdb", "scene.json", "--out", "volume.vdb", "--frames", "40", "--res", "64", "--json"]);
  });

  it("returns the upstream atlas itself when neither fit nor stride is asked", async () => {
    const { engine } = await setup();
    const result = await engine.generate({ ...candle, outputs: ["flipbook"] });
    expect(result.flipbook).toMatchObject({ fitted: false, step: 1, crop: null });
    expect(result.flipbook!.path.endsWith(join("flipbook", "flipbook.png"))).toBe(true);
    expect(result.files.some((file) => file.role === "sprite")).toBe(false);
  });

  it("warns that render fields change only the still", async () => {
    const { engine } = await setup();
    const result = await engine.generate({ ...candle, outputs: ["flipbook"], params: { emission: 3 } });
    expect(result.warnings.join(" ")).toMatch(/emission.*only the still/);
  });

  it("refuses a cached output whose bytes no longer match the recorded hash", async () => {
    const { engine } = await setup();
    const first = await engine.generate(candle);
    await writeFile(first.still!.path, "poisoned");
    await expect(engine.generate(candle)).rejects.toMatchObject({ code: "OPENEMBER_CACHE_CORRUPT" });
  });

  it("refuses a cached output directory that is a symlink out of the output root", async () => {
    const { engine } = await setup();
    const first = await engine.generate(candle);
    const elsewhere = await mkdtemp(join(tmpdir(), "openember-elsewhere-"));
    cleanups.push(() => rm(elsewhere, { recursive: true, force: true }));
    await rm(first.directory, { recursive: true });
    await symlink(elsewhere, first.directory);
    await expect(engine.generate(candle)).rejects.toMatchObject({ code: "OPENEMBER_CACHE_CORRUPT" });
    expect((await lstat(first.directory)).isSymbolicLink()).toBe(true);
  });

  it("runs one generation for concurrent identical requests", async () => {
    const { engine, fake } = await setup();
    const [a, b] = await Promise.all([engine.generate(candle), engine.generate(candle)]);
    expect(a.directory).toBe(b.directory);
    expect([a.alreadyExisted, b.alreadyExisted].sort()).toEqual([false, true]);
    expect((await calls(fake)).filter((call) => call.argv[1] === "apply")).toHaveLength(1);
  });

  it("keeps a concurrent identical request alive when the first caller cancels", async () => {
    const { engine, outputRoot } = await setup({ sleepMs: 1_500 });
    const first = new AbortController();
    const cancelled = engine.generate({ ...candle, outputs: ["still"] }, { signal: first.signal });
    const kept = engine.generate({ ...candle, outputs: ["still"] }, { signal: new AbortController().signal });
    setTimeout(() => first.abort(), 200);
    await expect(cancelled).rejects.toMatchObject({ code: "OPENEMBER_CANCELLED" });
    const result = await kept;
    expect(result.alreadyExisted).toBe(false);
    expect(await readdir(outputRoot)).toEqual([result.directory.slice(outputRoot.length + 1)]);
  });

  it("regenerates an auto result that fell back to the CPU instead of reusing it", async () => {
    const { engine, fake } = await setup();
    const first = await engine.generate({ ...candle, outputs: ["still"] });
    const provenancePath = first.provenancePath;
    const provenance = JSON.parse(await readFile(provenancePath, "utf8"));
    provenance.result.backend.fallback = true;
    await writeFile(provenancePath, JSON.stringify(provenance));
    const before = (await calls(fake)).length;
    const again = await engine.generate({ ...candle, outputs: ["still"] });
    expect(again).toMatchObject({ alreadyExisted: false, directory: first.directory });
    expect((await calls(fake)).length).toBeGreaterThan(before);
    expect(JSON.parse(await readFile(provenancePath, "utf8")).result.backend.fallback).toBe(false);
  });

  it("keeps the previous CPU-fallback result when its regeneration is cancelled", async () => {
    const { engine, fake } = await setup();
    const first = await engine.generate({ ...candle, outputs: ["still"] });
    const provenance = JSON.parse(await readFile(first.provenancePath, "utf8"));
    provenance.result.backend.fallback = true;
    await writeFile(first.provenancePath, JSON.stringify(provenance));
    await configureFakeOpenEmber(fake.path, { sleepMs: 3_000 });
    const renders = async () => (await calls(fake)).filter((call) => call.argv[0] === "render").length;
    const before = await renders();
    const controller = new AbortController();
    const pending = engine.generate({ ...candle, outputs: ["still"] }, { signal: controller.signal });
    await vi.waitFor(async () => expect(await renders()).toBeGreaterThan(before), { timeout: 10_000 });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "OPENEMBER_CANCELLED" });
    expect(sha256(await readFile(first.still!.path))).toBe(first.still && first.files.find((file) => file.role === "still")!.sha256);
  });

  it("refuses a null provenance file as a corrupt cache", async () => {
    const { engine } = await setup();
    const first = await engine.generate({ ...candle, outputs: ["still"] });
    await writeFile(first.provenancePath, "null");
    await expect(engine.generate({ ...candle, outputs: ["still"] })).rejects.toMatchObject({ code: "OPENEMBER_CACHE_CORRUPT" });
  });

  it("validates its own request fields before running anything", async () => {
    const { engine, fake } = await setup();
    for (const bad of [
      { flipbookStep: 0 },
      { flipbookFrameSize: 1e9 },
      { resolution: Number.NaN },
      { preset: "../../etc" },
      { stillFrame: 241 },
      { outputs: [] },
      { frames: { start: 1, end: 240 }, flipbookStep: 1, outputs: ["flipbook"] },
    ]) {
      await expect(engine.generate({ ...candle, ...bad } as never), JSON.stringify(bad)).rejects.toMatchObject({ code: "OPENEMBER_INVALID_PARAMETER" });
    }
    expect((await calls(fake)).length).toBe(0);
  });

  it("releases a cancelled caller that is still waiting in the queue", async () => {
    const { engine, fake } = await setup({ sleepMs: 2_000 });
    const running = engine.generate({ ...candle, outputs: ["still"] });
    const controller = new AbortController();
    const queued = engine.generate({ ...candle, preset: "plume", outputs: ["still"] }, { signal: controller.signal });
    // The first job is inside its 2 s render, so the second is still queued when it is cancelled.
    await vi.waitFor(async () => expect((await calls(fake)).some((call) => call.argv[0] === "render")).toBe(true), { timeout: 10_000 });
    const started = Date.now();
    controller.abort();
    await expect(queued).rejects.toMatchObject({ code: "OPENEMBER_CANCELLED" });
    expect(Date.now() - started).toBeLessThan(1_500);
    await running;
  });

  it("offers only the parameters the pinned set command accepts", async () => {
    const { engine } = await setup();
    const names = (await engine.listPresets()).parameters.map((field) => field.name);
    expect(names).not.toContain("burner_holes");
    await expect(engine.generate({ ...candle, params: { burner_holes: 2 } })).rejects.toMatchObject({ code: "OPENEMBER_INVALID_PARAMETER" });
  });

  it("reports the CPU fallback, its capped resolution and the projection renderer honestly", async () => {
    const { engine, fake } = await setup();
    const result = await engine.generate({ ...candle, backend: "cpu" });
    // An explicit cpu request is not a fallback, even though the CLI labels every OPENEMBER_CPU=1 run that way.
    expect(result.backend).toMatchObject({ requested: "cpu", solver: "cpu", fallback: false, requestedResolution: 64, actualResolution: 32 });
    expect(result.still).toMatchObject({ renderer: "cpu-projection" });
    expect(result.still?.background).toMatch(/dark/i);
    expect(result.warnings.join(" ")).toMatch(/32\^3/);
    const simulation = (await calls(fake)).filter((call) => ["export", "render"].includes(call.argv[0]!));
    expect(simulation.every((call) => call.cpu === "1")).toBe(true);
  });

  it("rejects unknown, mistyped, injected and over-budget parameters before writing anything", async () => {
    const { engine, fake, outputRoot } = await setup();
    for (const params of [
      { nope: 1 },
      { buoyancy: "2;rm -rf /" },
      { "buoyancy;touch /tmp/x": 1 },
      { gravity: [0, 1] },
      { mac_cormack: 1 },
      { buoyancy: true },
      { substeps: 1000 },
      { substeps: 1.5 },
      { pressure_iterations: 100_000 },
      { buoyancy: 1e9 },
    ]) {
      await expect(engine.generate({ ...candle, params: params as never }), JSON.stringify(params)).rejects.toMatchObject({
        code: "OPENEMBER_INVALID_PARAMETER",
      });
    }
    expect((await calls(fake)).some((call) => call.argv[0] === "set" || call.argv[0] === "export")).toBe(false);
    expect(await readdir(outputRoot)).toEqual([]);
  });

  it("stops a run that exceeds its time budget and leaves nothing behind", async () => {
    const { engine, outputRoot } = await setup({ timeoutMs: 400, sleepMs: 5_000 });
    await expect(engine.generate({ ...candle, outputs: ["still"] })).rejects.toMatchObject({ code: "OPENEMBER_TIMEOUT" });
    expect(await readdir(outputRoot)).toEqual([]);
  });

  it("stops on caller cancellation and leaves nothing behind", async () => {
    const { engine, fake: cli, outputRoot } = await setup({ sleepMs: 5_000 });
    const controller = new AbortController();
    const pending = engine.generate({ ...candle, outputs: ["still"] }, { signal: controller.signal });
    // Abort inside the 5 s render, not on a timer: under load a timer can fire while the shared params job runs.
    await vi.waitFor(async () => expect((await calls(cli)).some((call) => call.argv[0] === "render")).toBe(true), { timeout: 10_000 });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "OPENEMBER_CANCELLED" });
    expect(await readdir(outputRoot)).toEqual([]);
  });

  it("refuses output that does not have the declared format", async () => {
    const { engine, outputRoot } = await setup({ corruptStill: true });
    await expect(engine.generate({ ...candle, outputs: ["still"] })).rejects.toMatchObject({ code: "OPENEMBER_OUTPUT_INVALID" });
    expect(await readdir(outputRoot)).toEqual([]);
  });
});

/**
 * A controlled cold start: no cached CLI, auto-install on, and a provisioner that waits until the test releases it
 * (it then publishes the fake CLI into the toolchain cache, as the real cargo build publishes the real one) or until
 * its own signal aborts.
 */
async function coldStart() {
  const fake = await createFakeOpenEmber();
  cleanups.push(fake.cleanup);
  const toolchain = await mkdtemp(join(tmpdir(), "openember-cold-"));
  cleanups.push(() => rm(toolchain, { recursive: true, force: true }));
  const cached = join(toolchain, `openember-${OPENEMBER_SOURCE.commit.slice(0, 12)}`, "bin", "openember-cli");
  const builds: Array<{ signal: AbortSignal }> = [];
  let release!: () => void;
  const released = new Promise<void>((resolvePromise) => (release = resolvePromise));
  const provision: Provisioner = async (_environment, _log, signal) => {
    builds.push({ signal });
    await new Promise<void>((resolvePromise, reject) => {
      signal.addEventListener("abort", () => reject(new OpenEmberError("OPENEMBER_CANCELLED", "build aborted")), { once: true });
      released.then(resolvePromise);
    });
    await mkdir(join(cached, ".."), { recursive: true });
    await copyFile(`${fake.path}.json`, `${cached}.json`);
    await copyFile(fake.path, cached);
    return cached;
  };
  // PATH holds only node (for the fake CLI). Code that ignores the provisioner still reaches the real one, so the
  // RED run of these tests against older code was made with no rustc on that PATH.
  const environment = { PATH: dirname(process.execPath), THREENATIVE_TOOLCHAIN_DIR: toolchain, THREENATIVE_TOOLCHAIN_AUTOINSTALL: "1" };
  const engine = (extra: { provision?: Provisioner } = { provision }) => new OpenEmber({ environment, outputRoot: join(toolchain, "out"), ...extra });
  return { fake, cached, builds, release, engine, log: `${cached}.log` };
}

describe("OpenEmber cold-start cancellation", () => {
  it("does no provisioning or CLI work for a caller that is already cancelled", async () => {
    const cold = await coldStart();
    const controller = new AbortController();
    controller.abort();
    await expect(cold.engine().generate(candle, { signal: controller.signal })).rejects.toMatchObject({ code: "OPENEMBER_CANCELLED" });
    await expect(cold.engine().listPresets({ signal: controller.signal })).rejects.toMatchObject({ code: "OPENEMBER_CANCELLED" });
    expect(cold.builds).toHaveLength(0);
    await expect(lstat(cold.cached)).rejects.toThrow();
  });

  it("releases a caller cancelled during the build, and aborts a build nobody waits for", async () => {
    const cold = await coldStart();
    const controller = new AbortController();
    const pending = cold.engine().generate(candle, { signal: controller.signal });
    await vi.waitFor(() => expect(cold.builds).toHaveLength(1));
    const started = Date.now();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "OPENEMBER_CANCELLED" });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(cold.builds[0]!.signal.aborted).toBe(true);
    await expect(lstat(cold.cached)).rejects.toThrow();
  });

  it("does not remember a cancelled build: the next caller starts a fresh one", async () => {
    const cold = await coldStart();
    const controller = new AbortController();
    const engine = cold.engine();
    const first = engine.listPresets({ signal: controller.signal });
    await vi.waitFor(() => expect(cold.builds).toHaveLength(1));
    controller.abort();
    await expect(first).rejects.toMatchObject({ code: "OPENEMBER_CANCELLED" });
    const second = engine.listPresets();
    await vi.waitFor(() => expect(cold.builds).toHaveLength(2));
    expect(cold.builds[0]!.signal.aborted).toBe(true);
    expect(cold.builds[1]!.signal.aborted).toBe(false);
    cold.release();
    expect((await second).toolchain.path).toBe(cold.cached);
  });

  it("runs no CLI for an already-cancelled call once the CLI is resolved", async () => {
    // A failed params run resolves the CLI but leaves no parameter table behind.
    const { engine, fake } = await setup();
    await configureFakeOpenEmber(fake.path, { failParams: true });
    await expect(engine.listPresets()).rejects.toMatchObject({ code: "OPENEMBER_CLI_FAILED" });
    await configureFakeOpenEmber(fake.path, {});
    const before = (await calls(fake)).length;
    const controller = new AbortController();
    controller.abort();
    await expect(engine.generate({ ...candle, preset: "plume" }, { signal: controller.signal })).rejects.toMatchObject({ code: "OPENEMBER_CANCELLED" });
    await expect(engine.listPresets({ signal: controller.signal })).rejects.toMatchObject({ code: "OPENEMBER_CANCELLED" });
    // A spawned params child logs after these calls return, so check the job itself: none was started.
    expect((engine as unknown as { parameters?: unknown }).parameters).toBeUndefined();
    expect((await calls(fake)).length).toBe(before);
  });

  it("keeps the shared build for the callers still waiting, publishes it once, and reuses the cache", async () => {
    const cold = await coldStart();
    const controller = new AbortController();
    const quitter = cold.engine().generate(candle, { signal: controller.signal });
    const stayer = cold.engine().listPresets();
    await vi.waitFor(() => expect(cold.builds).toHaveLength(1));
    controller.abort();
    await expect(quitter).rejects.toMatchObject({ code: "OPENEMBER_CANCELLED" });
    expect(cold.builds[0]!.signal.aborted).toBe(false);
    cold.release();
    const listing = await stayer;
    expect(listing.toolchain.path).toBe(cold.cached);
    expect(cold.builds).toHaveLength(1);
    // A later server finds the published CLI and builds nothing; its own provisioner would throw if called.
    const later = cold.engine({ provision: async () => { throw new Error("must not build again"); } });
    const result = await later.generate({ ...candle, outputs: ["still"] });
    expect(result.files.length).toBeGreaterThan(0);
  });

  it.skipIf(process.platform === "win32")("kills the whole process group of a cancelled or timed-out build command", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "openember-group-"));
    cleanups.push(() => rm(scratch, { recursive: true, force: true }));
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (const mode of ["abort", "timeout"] as const) {
      const pidFile = join(scratch, `${mode}.pid`);
      const controller = new AbortController();
      // A stand-in for cargo: it starts a long-running "compiler" child and waits for it.
      const pending = run("/bin/sh", ["-c", `sleep 60 & echo $! > "${pidFile}"; wait`], {
        // The pid file is written before anything else, so a 3 s budget leaves ample room under load.
        timeoutMs: mode === "timeout" ? 3_000 : 60_000,
        environment: { PATH: process.env.PATH },
        signal: controller.signal,
        group: true,
      });
      await vi.waitFor(async () => expect((await readFile(pidFile, "utf8").catch(() => "")).trim()).not.toBe(""), { timeout: 10_000 });
      const grandchild = Number((await readFile(pidFile, "utf8")).trim());
      if (mode === "abort") controller.abort();
      await expect(pending).rejects.toMatchObject({ code: mode === "abort" ? "OPENEMBER_CANCELLED" : "OPENEMBER_TIMEOUT" });
      await vi.waitFor(() => expect(alive(grandchild)).toBe(false), { timeout: 5_000 });
    }
  });
});

describe("OpenEmber toolchain resolution", () => {
  it("names the prerequisite when the CLI is missing and auto-install is off", async () => {
    const toolchain = await mkdtemp(join(tmpdir(), "openember-toolchain-"));
    cleanups.push(() => rm(toolchain, { recursive: true, force: true }));
    const engine = new OpenEmber({
      environment: { PATH: "", THREENATIVE_TOOLCHAIN_DIR: toolchain, THREENATIVE_TOOLCHAIN_AUTOINSTALL: "0" },
      outputRoot: toolchain,
    });
    const error = await engine.listPresets().then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(OpenEmberError);
    expect(error).toMatchObject({ code: "OPENEMBER_CLI_NOT_FOUND" });
    expect((error as Error).message).toMatch(/THREENATIVE_OPENEMBER_CLI_PATH/);
    expect((error as Error).message).toMatch(/Rust/);
  });

  it("rejects a relative, missing or wrong-version override", async () => {
    const fake = await createFakeOpenEmber({ version: "openember-cli 0.24.0" });
    cleanups.push(fake.cleanup);
    for (const [override, code] of [
      ["openember-cli", "OPENEMBER_CLI_UNUSABLE"],
      [join(fake.root, "missing"), "OPENEMBER_CLI_NOT_FOUND"],
      [fake.path, "OPENEMBER_CLI_UNUSABLE"],
    ] as const) {
      const engine = new OpenEmber({
        environment: { PATH: process.env.PATH, THREENATIVE_OPENEMBER_CLI_PATH: override, THREENATIVE_TOOLCHAIN_AUTOINSTALL: "0" },
        outputRoot: fake.root,
      });
      await expect(engine.listPresets(), override).rejects.toMatchObject({ code });
    }
    await configureFakeOpenEmber(fake.path, {});
  });
});

describe("OpenEmber MCP tools", () => {
  it("validates the generate request at the tool boundary", async () => {
    const { engine } = await setup();
    const handler = createOpenEmberGenerateHandler(engine);
    for (const bad of [
      { ...candle, preset: "volcano" },
      { ...candle, acceptLicense: false },
      { ...candle, out: "/etc/passwd" },
      { ...candle, resolution: 256 },
      { ...candle, frames: { start: 1, end: 400 } },
      { ...candle, frames: { start: 1, end: 100 } },
      { ...candle, frames: { start: 10, end: 2 } },
      { ...candle, flipbookFrameSize: 512 },
      { ...candle, stillSize: { width: 8000, height: 10 } },
      { ...candle, outputs: [] },
      { ...candle, outputs: ["gif"] },
      { ...candle, flipbookStep: 9 },
      { ...candle, frames: { start: 1, end: 240 }, flipbookStep: 1 },
    ]) {
      const result = await handler(bad as never);
      expect(result, JSON.stringify(bad)).toMatchObject({ isError: true });
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({ code: "OPENEMBER_INVALID_INPUT" });
    }
  });

  it("returns structured presets and generation results", async () => {
    const { engine } = await setup();
    const listed = await createOpenEmberListPresetsHandler(engine)({});
    if ("isError" in listed) throw new Error(listed.content[0]!.text);
    expect(listed.structuredContent).toMatchObject({ presets: expect.any(Array), parameters: expect.any(Array) });
    const generated = await createOpenEmberGenerateHandler(engine)({ ...candle, outputs: ["flipbook"] });
    if ("isError" in generated) throw new Error(generated.content[0]!.text);
    expect(generated.structuredContent).toMatchObject({ preset: "candle", flipbook: { frames: 16 } });
  });

  it("lists OpenEmber as an agent-ready local generator in the source directory", async () => {
    const result = await createAssetListSourcesHandler()({});
    if ("isError" in result) throw new Error("unexpected error");
    expect(result.structuredContent.sources.find((source) => source.id === "openember")).toMatchObject({
      agentReady: true,
      categories: expect.arrayContaining(["vfx"]),
      searchTool: "openember_list_presets",
      downloadTool: "openember_generate",
      licenseTags: ["mit"],
    });
  });
});

// Runs only against a real pinned openember-cli: THREENATIVE_OPENEMBER_LIVE_CLI=/abs/path/openember-cli.
describe.skipIf(!process.env.THREENATIVE_OPENEMBER_LIVE_CLI)("OpenEmber against the real pinned CLI", () => {
  it("sets and reads back every offered parameter, and derives a fitted sprite", async () => {
    const outputRoot = await mkdtemp(join(tmpdir(), "openember-live-"));
    cleanups.push(() => rm(outputRoot, { recursive: true, force: true }));
    const engine = new OpenEmber({
      environment: { PATH: process.env.PATH, THREENATIVE_OPENEMBER_CLI_PATH: process.env.THREENATIVE_OPENEMBER_LIVE_CLI, THREENATIVE_TOOLCHAIN_AUTOINSTALL: "0" },
      outputRoot,
    });
    const listed = await engine.listPresets();
    expect(listed.presets.map((preset) => preset.name)).toEqual(["plume", "explosion", "candle", "chimney"]);
    const params = Object.fromEntries(
      listed.parameters.map((field) => [
        field.name,
        field.type === "bool" ? true : field.type === "[f32; 3]" ? (field.default.split(",").map(Number) as [number, number, number]) : Number(field.default),
      ]),
    );
    const result = await engine.generate({
      ...candle, preset: "plume", params, outputs: ["flipbook"], frames: { start: 1, end: 16 }, resolution: 16,
      flipbookFrameSize: 32, flipbookStep: 2, flipbookFit: true, backend: "cpu",
    });
    expect(Object.keys(result.appliedParams).sort()).toEqual(Object.keys(params).sort());
    expect(result.flipbook).toMatchObject({ frames: 8, fitted: true, step: 2 });
  });
});
