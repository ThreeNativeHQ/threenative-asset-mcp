import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, readdirSync, readFileSync } from "node:fs";
import { access, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import sharp from "sharp";

import { autoInstallEnabled, toolchainCacheDir } from "../unreal/provision.js";
import { publishExecutable, runCandidate } from "../unreal/executable-publish.js";
import { childEnvironment } from "../unreal/toolchain.js";

/**
 * OpenEmber (https://github.com/opencodepers/openember, MIT) authors smoke and fire volumes. This module drives its
 * headless `openember-cli` as an external process with explicit argv. It never copies the solver, the renderer or the
 * desktop UI into this package, and never runs OpenEmber's own MCP server. Every caller value reaches the CLI only
 * after validation; no caller path reaches it at all, because the CLI runs inside a private work directory with fixed
 * relative file names.
 */
export const OPENEMBER_SOURCE = Object.freeze({
  repository: "https://github.com/opencodepers/openember",
  commit: "a9a8de0ae13ac21dcfce3d998b8cc9913f0641f2",
  version: "0.25.0",
  archiveUrl: "https://codeload.github.com/opencodepers/openember/tar.gz/a9a8de0ae13ac21dcfce3d998b8cc9913f0641f2",
  archiveSha256: "54c37271c37c877b8e6a0bb4b83d35aa223a128d92f99fe755fa7a0fa2b5100b",
  archiveMaxBytes: 128 * 1024 * 1024,
  minimumRust: [1, 95] as const,
});

/** The scene presets embedded in the pinned CLI (`openember_io::PRESET_NAMES`). */
export const OPENEMBER_PRESETS = ["plume", "explosion", "candle", "chimney"] as const;
export type OpenEmberPreset = (typeof OPENEMBER_PRESETS)[number];
export const OPENEMBER_OUTPUTS = ["flipbook", "still", "vdb"] as const;
export type OpenEmberOutput = (typeof OPENEMBER_OUTPUTS)[number];

/** Upstream LICENSE at the pinned commit, carried with every output and preset-derived scene file. */
export const OPENEMBER_LICENSE_TEXT = `MIT License

Copyright (c) 2026 The OpenEmber authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

const LICENSE = Object.freeze({
  spdx: "MIT",
  summary:
    "Generated locally by MIT-licensed OpenEmber. The scene JSON derives from an MIT preset: keep the OpenEmber notice (in openember-provenance.json) with redistributed scene files. Upstream states no terms for rendered images or volumes, and this MCP adds none.",
  url: `${OPENEMBER_SOURCE.repository}/blob/${OPENEMBER_SOURCE.commit}/LICENSE`,
});

/** Bumped whenever the files, argv or labels a request produces change, so old outputs stop matching. */
const OUTPUT_CONTRACT = 4;

/** Cost ceilings this MCP adds on top of the CLI's own validation. The CLI accepts any u32 for these. */
const PARAMETER_LIMITS: Record<string, { min: number; max: number }> = {
  dt: { min: 0.001, max: 0.1 },
  substeps: { min: 1, max: 16 },
  pressure_iterations: { min: 1, max: 200 },
};

/**
 * Fields the pinned `set` command really writes (`apply()` in openember-cli's sim_cmds.rs). `params` also lists
 * burner_holes, burner_spacing and confinement, but `set` rejects them, so they are not offered.
 */
const SETTABLE = new Set([
  "dt", "substeps", "buoyancy", "vorticity", "cooling", "ambient_temperature", "density_dissipation", "gravity", "wind",
  "ignition_temperature", "turbulence", "velocity_damping", "pressure_iterations", "mac_cormack", "turbulence_seed",
  "exposure", "smoke_sigma", "emission", "fire_threshold", "zoom",
]);
/** The raw upstream frame size when the sprite is fitted, so the crop keeps detail. */
const FIT_SOURCE_SIZE = 256;
const ALPHA_THRESHOLD = 8;
const STALE_SCRATCH_MS = 60 * 60 * 1000;
const FLOAT_LIMIT = 1_000;
const U32_MAX = 4_294_967_295;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export type OpenEmberErrorCode =
  | "OPENEMBER_CLI_NOT_FOUND"
  | "OPENEMBER_CLI_UNUSABLE"
  | "OPENEMBER_BUILD_FAILED"
  | "OPENEMBER_INVALID_PARAMETER"
  | "OPENEMBER_CLI_FAILED"
  | "OPENEMBER_TIMEOUT"
  | "OPENEMBER_CANCELLED"
  | "OPENEMBER_OUTPUT_INVALID"
  | "OPENEMBER_CACHE_CORRUPT";

export class OpenEmberError extends Error {
  constructor(
    readonly code: OpenEmberErrorCode,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "OpenEmberError";
  }
}

export type ParamValue = number | boolean | readonly [number, number, number];

export interface OpenEmberRequest {
  readonly preset: OpenEmberPreset;
  readonly params: Readonly<Record<string, ParamValue>>;
  readonly outputs: readonly OpenEmberOutput[];
  readonly frames: { readonly start: number; readonly end: number };
  readonly resolution: number;
  readonly flipbookFrameSize: number;
  /** Keep every Nth simulated frame in the sprite sheet. */
  readonly flipbookStep: number;
  /** Crop every frame to the union of the subject's alpha bounds before packing. */
  readonly flipbookFit: boolean;
  /** Simulation step the still and the VDB show. */
  readonly stillFrame: number;
  readonly stillSize: { readonly width: number; readonly height: number };
  readonly backend: "auto" | "cpu";
}

export interface OpenEmberOptions {
  readonly environment?: NodeJS.ProcessEnv;
  /** Defaults to OPENEMBER_OUTPUT_DIR, else ~/Downloads/threenative-asset-mcp/openember. */
  readonly outputRoot?: string;
  /** Per CLI command. */
  readonly timeoutMs?: number;
  readonly log?: (message: string) => void;
  /** Builds the CLI when no cached one exists. Defaults to the pinned cargo build; tests replace it to control cold starts. */
  readonly provision?: Provisioner;
}

export type Provisioner = (environment: NodeJS.ProcessEnv, log: (message: string) => void, signal: AbortSignal) => Promise<string>;

const cancelled = () => new OpenEmberError("OPENEMBER_CANCELLED", "The OpenEmber run was cancelled by the caller.");

/** Waits for shared work without owning it: the caller's abort rejects this wait only, never the work. */
function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise<T>((resolvePromise, reject) => {
    const onAbort = () => reject(cancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolvePromise, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

interface CliReport {
  readonly ok?: boolean;
  readonly backend?: string;
  readonly fallback?: boolean;
  readonly note?: string | null;
  readonly res?: number;
  readonly device?: string;
  readonly renderer?: string;
  readonly render_note?: string | null;
  readonly columns?: number;
  readonly rows?: number;
  readonly frames?: number;
  readonly error?: { code?: string; message?: string };
  readonly [key: string]: unknown;
}

export interface GeneratedFile {
  readonly role: "scene" | "flipbook-atlas" | "flipbook-sidecar" | "flipbook-manifest" | "sprite" | "sprite-sidecar" | "still" | "vdb";
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly format: "json" | "png" | "vdb";
}

export interface OpenEmberResult {
  readonly preset: OpenEmberPreset;
  readonly directory: string;
  readonly scenePath: string;
  readonly provenancePath: string;
  readonly alreadyExisted: boolean;
  readonly appliedParams: Record<string, ParamValue>;
  readonly files: readonly GeneratedFile[];
  readonly flipbook?: {
    readonly path: string;
    readonly sidecarPath: string;
    readonly columns: number;
    readonly rows: number;
    readonly frames: number;
    readonly frameWidth: number;
    readonly frameHeight: number;
    readonly width: number;
    readonly height: number;
    readonly range: readonly [number, number];
    readonly step: number;
    /** Simulated seconds between consecutive sprite frames: dt times step. */
    readonly secondsPerFrame: number;
    readonly fitted: boolean;
    /** Square crop in raw frame pixels, the same for every frame; null when the frame is used whole. */
    readonly crop: { readonly x: number; readonly y: number; readonly size: number } | null;
    readonly source: string;
    readonly raw: { readonly path: string; readonly columns: number; readonly rows: number; readonly frames: number; readonly frameWidth: number };
    readonly projection: string;
    readonly colour: string;
  };
  readonly still?: {
    readonly path: string;
    readonly width: number;
    readonly height: number;
    readonly frame: number;
    readonly renderer: string;
    readonly background: string;
    readonly renderNote: string | null;
  };
  readonly vdb?: { readonly path: string; readonly grids: readonly string[]; readonly frame: number };
  readonly backend: {
    readonly requested: "auto" | "cpu";
    readonly solver: string;
    readonly fallback: boolean;
    readonly device: string | null;
    readonly requestedResolution: number;
    readonly actualResolution: number;
    readonly notes: readonly string[];
  };
  readonly warnings: readonly string[];
  readonly license: typeof LICENSE;
  readonly source: { readonly repository: string; readonly commit: string; readonly cliVersion: string };
}

export interface OpenEmberPresetListing {
  readonly presets: ReadonlyArray<{ name: string; sim: Record<string, unknown>; render: Record<string, unknown> }>;
  readonly parameters: ReadonlyArray<{ name: string; type: string; default: string; help: string; min?: number; max?: number }>;
  readonly outputs: readonly OpenEmberOutput[];
  readonly backend: {
    readonly solver: string;
    readonly gpuAvailable: boolean;
    readonly device: string | null;
    readonly cpuFallbackResolution: number;
    readonly note: string | null;
  };
  readonly toolchain: { readonly path: string; readonly version: string; readonly commit: string };
  readonly license: typeof LICENSE;
  readonly limitations: readonly string[];
}

const LIMITATIONS = [
  "The flipbook comes from OpenEmber's front-view density projection: white RGB with alpha from density, one frame per simulation step (dt, 1/60 s by default). Fire colour is not in it, so tint it in the consumer or use the still or the VDB temperature grid. Render fields (exposure, smoke_sigma, emission, fire_threshold, zoom) change only the still.",
  "By default the sprite sheet keeps every 2nd step of steps 1-128 and crops every frame to the subject's union alpha bounds (flipbookStep, flipbookFit). The untouched upstream atlas stays in flipbook/ beside it. Small presets such as candle still upscale from few voxels and look soft. A flat edge where the subject meets the top or bottom of a frame is the simulation box (emitter at the floor, rising volume at the ceiling), not the crop. Raising buoyancy, vorticity or turbulence on explosion presses the fireball flat against the ceiling (measured with buoyancy 1.5, and with vorticity 1.4 plus turbulence 0.3).",
  "A GPU still is a raymarched render on OpenEmber's studio stage (sky, floor and contact shadow), not a transparent sprite, from a fixed camera aimed at the grid centre: the candle stays small, and zoom 0.3 moved it out of frame. Without a GPU, or with backend cpu, the still is the front-view density projection over a dark background.",
  "The CPU solver caps the grid at 32^3; the result reports the resolution actually used. An auto request that fell back to the CPU is regenerated on the next call instead of being reused.",
  "The VDB holds float density and temperature grids for Blender or Houdini. ThreeNative has no VDB runtime consumer.",
  "Versioned .ember node projects, GIF/MP4/EXR export and the desktop app are not exposed. A first-use cargo build takes minutes; a cancelled caller stops waiting at once, and the build stops when no caller waits for it.",
];

function outputRootFrom(options: OpenEmberOptions, environment: NodeJS.ProcessEnv): string {
  return resolve(
    options.outputRoot ??
      (environment.OPENEMBER_OUTPUT_DIR?.trim() || join(homedir(), "Downloads", "threenative-asset-mcp", "openember")),
  );
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    if (!(await stat(candidate)).isFile()) return false;
    if (process.platform !== "win32") await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Every descendant of a process, read from /proc on Linux (each thread keeps its own children list). */
function descendants(pid: number): number[] {
  const found: number[] = [];
  const visit = (parent: number) => {
    let tasks: string[] = [];
    try {
      tasks = readdirSync(`/proc/${parent}/task`);
    } catch {
      return;
    }
    for (const task of tasks) {
      let children = "";
      try {
        children = readFileSync(`/proc/${parent}/task/${task}/children`, "utf8");
      } catch {
        continue;
      }
      for (const child of children.split(" ").filter(Boolean).map(Number)) {
        found.push(child);
        visit(child);
      }
    }
  };
  visit(pid);
  return found;
}

/**
 * Stops a build command and everything it started. A process group is not enough: some hosts leave a detached
 * child in the parent's group. The root is paused first so it cannot start more while its tree is read.
 * ponytail: /proc walk on Linux only; elsewhere the group kill or the root alone, add pgrep -P if macOS builds matter.
 */
function killTree(pid: number): void {
  const signal = (target: number, name: NodeJS.Signals) => {
    try {
      process.kill(target, name);
    } catch {
      // already gone
    }
  };
  signal(pid, "SIGSTOP");
  const tree = [pid, ...descendants(pid)];
  signal(-pid, "SIGKILL");
  for (const target of tree) signal(target, "SIGKILL");
}

/** execFile with an argv array (never a shell), a hard timeout, an output cap and caller cancellation. */
export function run(
  executable: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs: number; environment: NodeJS.ProcessEnv; signal?: AbortSignal; maxOutputBytes?: number; group?: boolean },
): Promise<RunResult> {
  // A group run (cargo) gets its own process group, so a timeout or an abort also stops the compilers it started.
  const group = options.group === true && process.platform !== "win32";
  let killedGroup: "timeout" | "abort" | undefined;
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      executable,
      [...args],
      {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        killSignal: "SIGKILL",
        maxBuffer: options.maxOutputBytes ?? 4 * 1024 * 1024,
        windowsHide: true,
        shell: false,
        env: options.environment,
        encoding: "utf8",
        ...(group ? { detached: true } : { timeout: options.timeoutMs, ...(options.signal ? { signal: options.signal } : {}) }),
      },
      (error, stdout, stderr) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        if (killedGroup === "abort") return reject(cancelled());
        if (killedGroup === "timeout") {
          return reject(new OpenEmberError("OPENEMBER_TIMEOUT", `${executable} exceeded its ${options.timeoutMs} ms budget and was stopped.`, true));
        }
        if (!error) return resolvePromise({ code: 0, stdout, stderr });
        const failure = error as NodeJS.ErrnoException & { killed?: boolean; code?: unknown };
        if (failure.name === "AbortError" || options.signal?.aborted) {
          return reject(cancelled());
        }
        if (failure.killed) {
          return reject(
            new OpenEmberError("OPENEMBER_TIMEOUT", `openember-cli exceeded its ${options.timeoutMs} ms budget and was stopped.`, true),
          );
        }
        if (failure.code === "ENOENT" || failure.code === "EACCES") {
          return reject(new OpenEmberError("OPENEMBER_CLI_UNUSABLE", `"${executable}" could not be started (${failure.code}).`));
        }
        if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          return reject(new OpenEmberError("OPENEMBER_CLI_FAILED", "openember-cli produced too much output."));
        }
        resolvePromise({ code: typeof failure.code === "number" ? failure.code : 1, stdout, stderr });
      },
    );
    const killGroup = (why: "timeout" | "abort") => {
      killedGroup ??= why;
      if (child.pid === undefined) return;
      // A root that already exited may have a recycled PID: then only its own group, never that PID or its /proc tree.
      if (child.exitCode !== null || child.signalCode !== null) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // no such group
        }
        return;
      }
      killTree(child.pid);
    };
    const onAbort = () => killGroup("abort");
    const timer = group ? setTimeout(() => killGroup("timeout"), options.timeoutMs) : undefined;
    if (group && options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

const VERSION_LINE = `openember-cli ${OPENEMBER_SOURCE.version}`;

async function cliVersion(path: string): Promise<string | undefined> {
  const output = await runCandidate(path, ["--version"]);
  const line = output?.split("\n").map((entry) => entry.trim()).find(Boolean);
  return line === VERSION_LINE ? line : undefined;
}

function rustEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const forwarded = childEnvironment(environment);
  for (const key of ["CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN"]) {
    const value = environment[key];
    if (value !== undefined) forwarded[key] = value;
  }
  return forwarded;
}

const PREREQUISITE =
  `Set THREENATIVE_OPENEMBER_CLI_PATH to an openember-cli ${OPENEMBER_SOURCE.version} built from ${OPENEMBER_SOURCE.repository} at ${OPENEMBER_SOURCE.commit}, ` +
  `or install a user-level Rust toolchain ${OPENEMBER_SOURCE.minimumRust.join(".")}+ (rustup, no root) so the MCP can build the pinned CLI into its toolchain cache on first use.`;

/** One build per toolchain cache, shared by every waiting caller and aborted when the last one stops waiting. */
const builds = new Map<string, { controller: AbortController; waiters: number; promise: Promise<string> }>();

/** Builds the pinned CLI from the hash-pinned source archive with the host's cargo. Nothing is installed globally. */
const provision: Provisioner = async (environment, log, signal) => {
  const cache = join(toolchainCacheDir(environment), `openember-${OPENEMBER_SOURCE.commit.slice(0, 12)}`);
  const executable = join(cache, "bin", process.platform === "win32" ? "openember-cli.exe" : "openember-cli");
  const rust = rustEnvironment(environment);
  const rustc = await run("rustc", ["--version"], { timeoutMs: 30_000, environment: rust, signal }).catch((error: unknown) => {
    if (signal.aborted) throw error;
    return undefined;
  });
  const match = /rustc (\d+)\.(\d+)/.exec(rustc?.stdout ?? "");
  const [major, minor] = OPENEMBER_SOURCE.minimumRust;
  if (!match || Number(match[1]) < major || (Number(match[1]) === major && Number(match[2]) < minor)) {
    throw new OpenEmberError(
      "OPENEMBER_CLI_NOT_FOUND",
      `openember-cli is not installed and Rust ${major}.${minor}+ was not found to build it${match ? ` (found ${match[0]})` : ""}. ${PREREQUISITE}`,
    );
  }
  // A server killed mid-build leaves its build directory (hundreds of MB of target files); clear old ones first.
  for (const name of await readdir(cache).catch(() => [] as string[])) {
    if (!name.startsWith("build-")) continue;
    const info = await lstat(join(cache, name)).catch(() => undefined);
    if (info?.isDirectory() && info.mtimeMs < Date.now() - 2 * STALE_SCRATCH_MS) await rm(join(cache, name), { recursive: true, force: true });
  }
  const work = join(cache, `build-${process.pid}-${randomUUID()}`);
  await mkdir(work, { recursive: true });
  try {
    log(`Downloading OpenEmber ${OPENEMBER_SOURCE.version} source (${OPENEMBER_SOURCE.commit.slice(0, 12)})…`);
    const response = await fetch(OPENEMBER_SOURCE.archiveUrl, {
      headers: { "user-agent": "threenative-asset-mcp" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(600_000)]),
    });
    if (!response.ok || !response.body) {
      throw new OpenEmberError("OPENEMBER_BUILD_FAILED", `Downloading the OpenEmber source failed with HTTP ${response.status}.`, true);
    }
    // codeload sends no Content-Length, so the cap is enforced while streaming.
    const chunks: Buffer[] = [];
    let received = 0;
    for await (const chunk of response.body) {
      if (signal.aborted) throw cancelled();
      received += chunk.byteLength;
      if (received > OPENEMBER_SOURCE.archiveMaxBytes) throw new OpenEmberError("OPENEMBER_BUILD_FAILED", "The OpenEmber source archive is larger than expected.");
      chunks.push(Buffer.from(chunk));
    }
    const archive = Buffer.concat(chunks);
    const digest = createHash("sha256").update(archive).digest("hex");
    if (digest !== OPENEMBER_SOURCE.archiveSha256) {
      throw new OpenEmberError("OPENEMBER_BUILD_FAILED", `The OpenEmber source archive does not match its pinned SHA-256 (got ${digest}).`);
    }
    const archivePath = join(work, "source.tar.gz");
    await writeFile(archivePath, archive);
    const untar = await run("tar", ["xzf", archivePath, "-C", work], { timeoutMs: 300_000, environment: childEnvironment(environment), signal });
    if (untar.code !== 0) throw new OpenEmberError("OPENEMBER_BUILD_FAILED", `Extracting the OpenEmber source failed (tar exit ${untar.code}).`);
    const source = join(work, `openember-${OPENEMBER_SOURCE.commit}`);
    log("Building openember-cli with cargo (one time, a few minutes)…");
    const build = await run(
      "cargo",
      ["build", "--release", "--locked", "-p", "openember-cli", "--manifest-path", join(source, "Cargo.toml")],
      { cwd: source, timeoutMs: 1_800_000, maxOutputBytes: 64 * 1024 * 1024, environment: { ...rust, CARGO_TARGET_DIR: join(work, "target") }, signal, group: true },
    );
    const built = join(work, "target", "release", process.platform === "win32" ? "openember-cli.exe" : "openember-cli");
    if (build.code !== 0 || !(await isExecutableFile(built))) {
      throw new OpenEmberError("OPENEMBER_BUILD_FAILED", `cargo build of openember-cli failed: ${build.stderr.trim().split("\n").slice(-3).join(" | ")}`);
    }
    if (signal.aborted) throw cancelled();
    await publishExecutable(built, executable, async (candidate) => (await cliVersion(candidate)) !== undefined);
    log(`Installed openember-cli at ${executable}`);
    return executable;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};

/** The pinned CLI: the explicit override, the toolchain cache, or a one-time build when auto-install is allowed. */
export async function ensureOpenEmberCli(
  environment: NodeJS.ProcessEnv = process.env,
  log: (message: string) => void = () => {},
  options: { signal?: AbortSignal; provision?: Provisioner } = {},
): Promise<{ path: string; version: string }> {
  if (options.signal?.aborted) throw cancelled();
  const override = environment.THREENATIVE_OPENEMBER_CLI_PATH?.trim();
  if (override) {
    if (!isAbsolute(override)) {
      throw new OpenEmberError("OPENEMBER_CLI_UNUSABLE", "THREENATIVE_OPENEMBER_CLI_PATH must be an absolute path to openember-cli.");
    }
    if (!(await isExecutableFile(override))) {
      throw new OpenEmberError("OPENEMBER_CLI_NOT_FOUND", `THREENATIVE_OPENEMBER_CLI_PATH points at "${override}", which is not an executable file.`);
    }
    const version = await cliVersion(override);
    if (!version) throw new OpenEmberError("OPENEMBER_CLI_UNUSABLE", `"${override}" does not report ${VERSION_LINE}.`);
    return { path: override, version };
  }
  const cached = join(
    toolchainCacheDir(environment),
    `openember-${OPENEMBER_SOURCE.commit.slice(0, 12)}`,
    "bin",
    process.platform === "win32" ? "openember-cli.exe" : "openember-cli",
  );
  if (await isExecutableFile(cached)) {
    const version = await cliVersion(cached);
    if (version) return { path: cached, version };
  }
  if (!autoInstallEnabled(environment)) {
    throw new OpenEmberError("OPENEMBER_CLI_NOT_FOUND", `openember-cli was not found and THREENATIVE_TOOLCHAIN_AUTOINSTALL is off. ${PREREQUISITE}`);
  }
  // The build belongs to its waiters, not to the caller that started it: one caller's cancel only ends its own wait,
  // and the build is aborted (children killed, work directory removed) when no caller is left waiting.
  if (options.signal?.aborted) throw cancelled();
  let build = builds.get(cached);
  if (!build && (await isExecutableFile(cached)) && (await cliVersion(cached))) return { path: cached, version: VERSION_LINE };
  if (options.signal?.aborted) throw cancelled();
  build = builds.get(cached);
  if (!build) {
    const controller = new AbortController();
    const entry = { controller, waiters: 0, promise: Promise.resolve("") };
    entry.promise = (options.provision ?? provision)(environment, log, controller.signal).finally(() => {
      if (builds.get(cached) === entry) builds.delete(cached);
    });
    entry.promise.catch(() => undefined);
    builds.set(cached, entry);
    build = entry;
  }
  build.waiters += 1;
  try {
    const path = await abortable(build.promise, options.signal);
    return { path, version: VERSION_LINE };
  } finally {
    build.waiters -= 1;
    if (build.waiters === 0 && builds.get(cached) === build) {
      builds.delete(cached);
      build.controller.abort();
    }
  }
}

function parseReport(result: RunResult, label: string): CliReport {
  const line = result.stdout.trim().split("\n").reverse().find((entry) => entry.startsWith("{"));
  let report: CliReport | undefined;
  try {
    report = line ? (JSON.parse(line) as CliReport) : undefined;
  } catch {
    report = undefined;
  }
  if (!report || report.ok !== true || result.code !== 0) {
    const code = report?.error?.code ?? `exit ${result.code}`;
    const message = (report?.error?.message ?? result.stderr.trim()).slice(0, 500);
    throw new OpenEmberError("OPENEMBER_CLI_FAILED", `openember-cli ${label} failed (${code}): ${message}`);
  }
  return report;
}

function formatValue(value: ParamValue): string {
  return Array.isArray(value) ? value.map(String).join(",") : String(value);
}

function sameValue(a: unknown, b: ParamValue): boolean {
  if (Array.isArray(b)) return Array.isArray(a) && a.length === b.length && b.every((entry, index) => Math.abs(Number(a[index]) - entry) <= 1e-6 * Math.max(1, Math.abs(entry)));
  if (typeof b === "number") return typeof a === "number" && Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b));
  return a === b;
}

function validateParams(
  params: Readonly<Record<string, ParamValue>>,
  table: ReadonlyArray<{ name: string; type: string }>,
): Array<[string, ParamValue]> {
  const entries = Object.entries(params).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [name, value] of entries) {
    const field = table.find((entry) => entry.name === name);
    const invalid = (reason: string) => new OpenEmberError("OPENEMBER_INVALID_PARAMETER", `Parameter ${JSON.stringify(name).slice(0, 80)} ${reason}.`);
    if (!/^[a-z_]{1,40}$/.test(name) || !field) throw invalid("is not an OpenEmber scene field; call openember_list_presets");
    const limit = PARAMETER_LIMITS[name];
    const number = (entry: unknown, integer: boolean) => {
      if (typeof entry !== "number" || !Number.isFinite(entry)) throw invalid("needs a finite number");
      if (integer && (!Number.isInteger(entry) || entry < 0 || entry > U32_MAX)) throw invalid("needs a whole number from 0 to 4294967295");
      if (!integer && Math.abs(entry) > FLOAT_LIMIT) throw invalid(`must be within ±${FLOAT_LIMIT}`);
      if (limit && (entry < limit.min || entry > limit.max)) throw invalid(`must be from ${limit.min} to ${limit.max}`);
    };
    const type = field.type.replace(/^render\s+/, "");
    if (type === "bool") {
      if (typeof value !== "boolean") throw invalid("needs true or false");
    } else if (type === "[f32; 3]") {
      if (!Array.isArray(value) || value.length !== 3) throw invalid("needs three numbers [x, y, z]");
      for (const entry of value) number(entry, false);
    } else if (type === "f32" || type === "u32") {
      number(value, type === "u32");
    } else {
      throw invalid(`has type ${field.type}, which this MCP does not set`);
    }
  }
  return entries;
}

async function sha256File(path: string): Promise<{ sha256: string; bytes: number }> {
  const bytes = await readFile(path);
  return { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
}

async function readPngSize(path: string): Promise<{ width: number; height: number }> {
  const handle = await open(path, "r");
  try {
    const header = Buffer.alloc(24);
    await handle.read(header, 0, 24, 0);
    if (!header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) || header.toString("latin1", 12, 16) !== "IHDR") {
      throw new OpenEmberError("OPENEMBER_OUTPUT_INVALID", `openember-cli wrote ${path.split(sep).pop()}, which is not a PNG.`);
    }
    return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
  } finally {
    await handle.close();
  }
}

async function assertVdb(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    const magic = Buffer.alloc(4);
    await handle.read(magic, 0, 4, 0);
    // OpenVDB files start with the int32 magic 0x56444220 ("VDB "), little-endian on disk.
    if (magic.readUInt32LE(0) !== 0x56444220) throw new OpenEmberError("OPENEMBER_OUTPUT_INVALID", "openember-cli wrote volume.vdb, which is not an OpenVDB file.");
  } finally {
    await handle.close();
  }
}

/**
 * Packs every `step`th frame of the upstream atlas into a new atlas. With `fit`, every frame is cropped to one square
 * around the union of the picked frames' alpha bounds (so the subject does not jitter), then resized to `frameSize`.
 */
async function deriveSprite(
  atlasPath: string,
  raw: { columns: number; frames: number; frameWidth: number },
  step: number,
  fit: boolean,
  frameSize: number,
  outPath: string,
): Promise<{ columns: number; rows: number; frames: number; crop: { x: number; y: number; size: number } | null }> {
  const { data, info } = await sharp(atlasPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const size = raw.frameWidth;
  const picks = Array.from({ length: Math.floor((raw.frames - 1) / step) + 1 }, (_, index) => index * step);
  const origin = (frame: number) => [(frame % raw.columns) * size, Math.floor(frame / raw.columns) * size] as const;
  let crop: { x: number; y: number; size: number } | null = null;
  if (fit) {
    let minX = size, minY = size, maxX = -1, maxY = -1;
    for (const frame of picks) {
      const [ox, oy] = origin(frame);
      for (let y = 0; y < size; y++) {
        const row = (oy + y) * info.width;
        for (let x = 0; x < size; x++) {
          if (data[(row + ox + x) * 4 + 3]! < ALPHA_THRESHOLD) continue;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX >= 0) {
      const extent = Math.max(maxX - minX + 1, maxY - minY + 1);
      const side = Math.min(size, extent + 2 * Math.max(2, Math.round(extent * 0.06)));
      const clamp = (value: number) => Math.min(size - side, Math.max(0, Math.round(value)));
      crop = { x: clamp((minX + maxX + 1) / 2 - side / 2), y: clamp((minY + maxY + 1) / 2 - side / 2), size: side };
    }
  }
  const region = crop ?? { x: 0, y: 0, size };
  const columns = Math.ceil(Math.sqrt(picks.length));
  const rows = Math.ceil(picks.length / columns);
  const source = { raw: { width: info.width, height: info.height, channels: 4 as const } };
  const tiles = await Promise.all(
    picks.map(async (frame, index) => {
      const [ox, oy] = origin(frame);
      const input = await sharp(data, source)
        .extract({ left: ox + region.x, top: oy + region.y, width: region.size, height: region.size })
        .resize(frameSize, frameSize, { kernel: "lanczos3" })
        .png()
        .toBuffer();
      return { input, left: (index % columns) * frameSize, top: Math.floor(index / columns) * frameSize };
    }),
  );
  await sharp({ create: { width: columns * frameSize, height: rows * frameSize, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite(tiles)
    .png()
    .toFile(outPath);
  return { columns, rows, frames: picks.length, crop };
}

/** The engine's own bounds, so a direct caller gets the same budgets as the MCP tool schema. */
export const REQUEST_LIMITS = Object.freeze({
  resolution: [16, 128],
  frame: [1, 240],
  flipbookFrameSize: [16, 256],
  flipbookStep: [1, 8],
  stillWidth: [16, 1_920],
  stillHeight: [16, 1_080],
  spriteFrames: 64,
});

function validateRequest(request: OpenEmberRequest): void {
  const invalid = (message: string) => new OpenEmberError("OPENEMBER_INVALID_PARAMETER", message);
  const int = (name: string, value: unknown, [min, max]: readonly number[]) => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min! || value > max!) throw invalid(`${name} must be a whole number from ${min} to ${max}.`);
  };
  if (!OPENEMBER_PRESETS.includes(request.preset)) throw invalid(`preset must be one of ${OPENEMBER_PRESETS.join(", ")}.`);
  if (!Array.isArray(request.outputs) || request.outputs.length === 0 || !request.outputs.every((output) => OPENEMBER_OUTPUTS.includes(output))) {
    throw invalid(`outputs must name at least one of ${OPENEMBER_OUTPUTS.join(", ")}.`);
  }
  if (request.backend !== "auto" && request.backend !== "cpu") throw invalid("backend must be auto or cpu.");
  if (typeof request.flipbookFit !== "boolean") throw invalid("flipbookFit must be true or false.");
  int("resolution", request.resolution, REQUEST_LIMITS.resolution);
  int("frames.start", request.frames?.start, REQUEST_LIMITS.frame);
  int("frames.end", request.frames?.end, REQUEST_LIMITS.frame);
  int("stillFrame", request.stillFrame, REQUEST_LIMITS.frame);
  int("flipbookFrameSize", request.flipbookFrameSize, REQUEST_LIMITS.flipbookFrameSize);
  int("flipbookStep", request.flipbookStep, REQUEST_LIMITS.flipbookStep);
  int("stillSize.width", request.stillSize?.width, REQUEST_LIMITS.stillWidth);
  int("stillSize.height", request.stillSize?.height, REQUEST_LIMITS.stillHeight);
  if (request.frames.start > request.frames.end) throw invalid("frames.start must not exceed frames.end.");
  if (request.outputs.includes("flipbook") && Math.floor((request.frames.end - request.frames.start) / request.flipbookStep) + 1 > REQUEST_LIMITS.spriteFrames) {
    throw invalid(`A sprite sheet holds at most ${REQUEST_LIMITS.spriteFrames} frames; raise flipbookStep or narrow frames.`);
  }
}

function canonicalRequest(request: OpenEmberRequest) {
  return {
    preset: request.preset,
    params: Object.fromEntries(Object.entries(request.params).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    outputs: [...new Set(request.outputs)].sort(),
    frames: request.outputs.includes("flipbook") ? { start: request.frames.start, end: request.frames.end } : null,
    resolution: request.resolution,
    flipbook: request.outputs.includes("flipbook")
      ? { frameSize: request.flipbookFrameSize, step: request.flipbookStep, fit: request.flipbookFit }
      : null,
    stillSize: request.outputs.includes("still") ? { width: request.stillSize.width, height: request.stillSize.height } : null,
    stillFrame: request.outputs.includes("still") || request.outputs.includes("vdb") ? request.stillFrame : null,
    backend: request.backend,
  };
}

/** Removes work directories a killed server left behind. A live job's directory is younger than the cutoff. */
async function pruneStaleScratch(root: string): Promise<void> {
  const cutoff = Date.now() - STALE_SCRATCH_MS;
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (!name.startsWith(".tmp-")) continue;
    const info = await lstat(join(root, name)).catch(() => undefined);
    if (info?.isDirectory() && info.mtimeMs < cutoff) await rm(join(root, name), { recursive: true, force: true });
  }
}

function inside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path !== "" && !path.startsWith("..") && !isAbsolute(path);
}

export class OpenEmber {
  private readonly environment: NodeJS.ProcessEnv;
  private readonly outputRoot: string;
  private readonly timeoutMs: number;
  private readonly log: (message: string) => void;
  // ponytail: one OpenEmber job at a time per server (GPU and CPU solver both saturate the host); a pool if users need parallel bakes.
  private queue: Promise<unknown> = Promise.resolve();
  private parameters: Promise<OpenEmberPresetListing["parameters"]> | undefined;
  private resolved: { path: string; version: string } | undefined;
  private readonly provision: Provisioner | undefined;

  constructor(options: OpenEmberOptions = {}) {
    this.environment = options.environment ?? process.env;
    this.outputRoot = outputRootFrom(options, this.environment);
    this.timeoutMs = options.timeoutMs ?? 300_000;
    this.log = options.log ?? (() => {});
    this.provision = options.provision;
  }

  /** Resolved once per server; a failure or a cancel is not remembered, so installing the CLI later needs no restart. */
  private async executable(signal?: AbortSignal): Promise<{ path: string; version: string }> {
    if (signal?.aborted) throw cancelled();
    if (this.resolved) return this.resolved;
    this.resolved = await ensureOpenEmberCli(this.environment, this.log, { ...(signal ? { signal } : {}), ...(this.provision ? { provision: this.provision } : {}) });
    return this.resolved;
  }

  private async cli(args: readonly string[], cwd: string, options: { cpu?: boolean; signal?: AbortSignal } = {}): Promise<CliReport> {
    const { path } = await this.executable();
    const environment = childEnvironment(this.environment);
    if (options.cpu) environment.OPENEMBER_CPU = "1";
    const result = await run(path, args, {
      cwd,
      timeoutMs: this.timeoutMs,
      environment,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return parseReport(result, ["preset", "export", "render"].includes(args[0]!) ? `${args[0]} ${args[1]}` : args[0]!);
  }

  private async scratch<T>(work: (directory: string) => Promise<T>): Promise<T> {
    await mkdir(this.outputRoot, { recursive: true });
    const root = await realpath(this.outputRoot);
    const directory = join(root, `.tmp-${randomUUID()}`);
    await mkdir(directory);
    try {
      return await work(directory);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private parameterTable(): Promise<OpenEmberPresetListing["parameters"]> {
    this.parameters ??= this.scratch(async (directory) => {
      const report = await this.cli(["params", "--json"], directory);
      const fields = Array.isArray(report.fields) ? (report.fields as Array<Record<string, unknown>>) : [];
      return fields.filter((field) => SETTABLE.has(String(field.name))).map((field) => ({
        name: String(field.name),
        type: String(field.type),
        default: String(field.default),
        help: String(field.help ?? ""),
        ...(PARAMETER_LIMITS[String(field.name)] ?? {}),
      }));
    }).catch((error: unknown) => {
      this.parameters = undefined;
      throw error;
    });
    return this.parameters;
  }

  async listPresets(options: { signal?: AbortSignal } = {}): Promise<OpenEmberPresetListing> {
    const signal = options.signal;
    const { path, version } = await this.executable(signal);
    if (signal?.aborted) throw cancelled();
    const parameters = await abortable(this.parameterTable(), signal);
    const cli = (args: readonly string[], directory: string) => this.cli(args, directory, signal ? { signal } : {});
    return await this.scratch(async (directory) => {
      const doctor = await cli(["doctor", "--json"], directory);
      const listed = await cli(["preset", "list", "--json"], directory);
      const names = Array.isArray(listed.presets) ? listed.presets.map(String) : [];
      if (names.join() !== OPENEMBER_PRESETS.join()) {
        throw new OpenEmberError("OPENEMBER_CLI_UNUSABLE", `openember-cli lists presets ${names.join(", ")}, not the pinned ${OPENEMBER_PRESETS.join(", ")}.`);
      }
      const presets = [];
      for (const name of OPENEMBER_PRESETS) {
        await cli(["preset", "apply", name, "--out", `${name}.json`, "--json"], directory);
        const scene = JSON.parse(await readFile(join(directory, `${name}.json`), "utf8")) as { sim?: Record<string, unknown>; render?: Record<string, unknown> };
        presets.push({ name, sim: scene.sim ?? {}, render: scene.render ?? {} });
      }
      return {
        presets,
        parameters,
        outputs: OPENEMBER_OUTPUTS,
        backend: {
          solver: String(doctor.solver ?? "unknown"),
          gpuAvailable: doctor.gpu_available === true,
          device: typeof doctor.device === "string" ? doctor.device : null,
          cpuFallbackResolution: Number(doctor.cpu_fallback_res ?? 32),
          note: typeof doctor.note === "string" ? doctor.note : null,
        },
        toolchain: { path, version, commit: OPENEMBER_SOURCE.commit },
        license: LICENSE,
        limitations: LIMITATIONS,
      };
    });
  }

  async generate(request: OpenEmberRequest, options: { signal?: AbortSignal } = {}): Promise<OpenEmberResult> {
    validateRequest(request);
    // Cancellation covers the cold start too: a cancelled caller stops waiting for the shared build or table.
    const { version } = await this.executable(options.signal);
    if (options.signal?.aborted) throw cancelled();
    const entries = validateParams(request.params, await abortable(this.parameterTable(), options.signal));
    const canonical = canonicalRequest(request);
    const key = createHash("sha256")
      .update(JSON.stringify({ contract: OUTPUT_CONTRACT, commit: OPENEMBER_SOURCE.commit, cli: version, request: canonical }))
      .digest("hex");
    // Jobs run one at a time, so an identical request queued behind a running one finds its verified output and
    // reuses it. Each caller keeps its own signal: cancelling one never cancels another.
    const signal = options.signal;
    let started = false;
    const job = this.queue.then(() => {
      started = true;
      return this.generateOnce(request, entries, canonical, key, version, signal);
    });
    this.queue = job.catch(() => undefined);
    if (!signal) return await job;
    // A caller still waiting in the queue is released at once; a running job stops its child and cleans up first.
    return await new Promise<OpenEmberResult>((resolvePromise, reject) => {
      const onAbort = () => {
        if (!started) reject(cancelled());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      job.then(resolvePromise, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  private async generateOnce(
    request: OpenEmberRequest,
    entries: Array<[string, ParamValue]>,
    canonical: ReturnType<typeof canonicalRequest>,
    key: string,
    version: string,
    signal: AbortSignal | undefined,
  ): Promise<OpenEmberResult> {
    if (signal?.aborted) throw cancelled();
    await mkdir(this.outputRoot, { recursive: true });
    const root = await realpath(this.outputRoot);
    await pruneStaleScratch(root);
    const final = join(root, `${request.preset}-${key.slice(0, 24)}`);
    const reused = await this.reuse(root, final, key, { skipFallback: true });
    if (reused) return reused;

    const work = join(root, `.tmp-${randomUUID()}`);
    await mkdir(work);
    try {
      const cpu = request.backend === "cpu";
      const commands: string[][] = [];
      const reports: Record<string, CliReport> = {};
      const step = async (label: string, args: string[], simulation = false) => {
        commands.push(args);
        reports[label] = await this.cli(args, work, { cpu: cpu && simulation, ...(signal ? { signal } : {}) });
        return reports[label]!;
      };
      await step("preset", ["preset", "apply", request.preset, "--out", "scene.json", "--json"]);
      if (entries.length > 0) await step("set", ["set", "scene.json", ...entries.map(([name, value]) => `${name}=${formatValue(value)}`), "--json"]);

      const scene = JSON.parse(await readFile(join(work, "scene.json"), "utf8")) as { preset?: unknown; sim?: Record<string, unknown>; render?: Record<string, unknown> };
      if (scene.preset !== request.preset) throw new OpenEmberError("OPENEMBER_OUTPUT_INVALID", `scene.json names preset ${String(scene.preset)}, not ${request.preset}.`);
      const parameters = await this.parameterTable();
      const appliedParams: Record<string, ParamValue> = {};
      for (const [name, value] of entries) {
        const render = parameters.find((field) => field.name === name)?.type.startsWith("render") ?? false;
        const stored = (render ? scene.render : scene.sim)?.[name];
        if (!sameValue(stored, value)) {
          throw new OpenEmberError("OPENEMBER_OUTPUT_INVALID", `openember-cli did not store ${name}=${formatValue(value)} (scene has ${JSON.stringify(stored)}).`);
        }
        appliedParams[name] = value;
      }

      const res = String(request.resolution);
      const { start, end } = request.frames;
      const warnings: string[] = [];
      const renderFields = entries.map(([name]) => name).filter((name) => parameters.find((field) => field.name === name)?.type.startsWith("render"));
      if (renderFields.length > 0 && (request.outputs.includes("flipbook") || request.outputs.includes("vdb"))) {
        warnings.push(`Render fields (${renderFields.join(", ")}) change only the still, not the flipbook or the VDB.`);
      }
      const files: GeneratedFile[] = [];
      const record = async (role: GeneratedFile["role"], name: string, format: GeneratedFile["format"]) => {
        const path = join(final, name);
        files.push({ role, path, format, ...(await sha256File(join(work, name))) });
        return path;
      };
      let flipbook: OpenEmberResult["flipbook"];
      let still: OpenEmberResult["still"];
      let vdb: OpenEmberResult["vdb"];
      const simulationReports: CliReport[] = [];
      if (request.outputs.includes("flipbook")) {
        const derive = request.flipbookFit || request.flipbookStep > 1;
        const rawSize = request.flipbookFit ? Math.max(FIT_SOURCE_SIZE, request.flipbookFrameSize) : request.flipbookFrameSize;
        const report = await step("flipbook", ["export", "flipbook", "scene.json", "--range", `${start}-${end}`, "--out", "flipbook", "--size", String(rawSize), "--res", res, "--json"], true);
        simulationReports.push(report);
        const atlasPath = join(work, "flipbook", "flipbook.png");
        const atlas = await readPngSize(atlasPath);
        const sidecar = JSON.parse(await readFile(join(work, "flipbook", "flipbook.json"), "utf8")) as Record<string, unknown>;
        const raw = {
          columns: Number(sidecar.columns),
          rows: Number(sidecar.rows),
          frames: Number(sidecar.count),
          frameWidth: Number(sidecar.frame_width),
          frameHeight: Number(sidecar.frame_height),
        };
        if (raw.frames !== end - start + 1 || atlas.width !== raw.columns * raw.frameWidth || atlas.height !== raw.rows * raw.frameHeight || raw.frameWidth !== rawSize || raw.frameHeight !== rawSize) {
          throw new OpenEmberError("OPENEMBER_OUTPUT_INVALID", "The flipbook atlas does not match its sidecar grid.");
        }
        const rawPath = await record("flipbook-atlas", join("flipbook", "flipbook.png"), "png");
        const rawSidecar = await record("flipbook-sidecar", join("flipbook", "flipbook.json"), "json");
        await record("flipbook-manifest", join("flipbook", "manifest.json"), "json");
        const dt = typeof scene.sim?.dt === "number" ? scene.sim.dt : 1 / 60;
        const common = {
          secondsPerFrame: dt * request.flipbookStep,
          range: [start, end] as const,
          step: request.flipbookStep,
          fitted: request.flipbookFit,
          raw: { path: rawPath, columns: raw.columns, rows: raw.rows, frames: raw.frames, frameWidth: raw.frameWidth },
          projection: "front view (x across, y up, maximum through z)",
          colour: "white RGB with alpha from density; tint fire or smoke colour in the consumer",
        };
        if (!derive) {
          flipbook = {
            ...common,
            path: rawPath, sidecarPath: rawSidecar,
            columns: raw.columns, rows: raw.rows, frames: raw.frames, frameWidth: raw.frameWidth, frameHeight: raw.frameHeight,
            width: atlas.width, height: atlas.height,
            crop: null,
            source: "openember-cli export flipbook, unmodified",
          };
        } else {
          const sprite = await deriveSprite(atlasPath, raw, request.flipbookStep, request.flipbookFit, request.flipbookFrameSize, join(work, "sprite.png"));
          const rawSha = files.find((file) => file.role === "flipbook-atlas")!.sha256;
          await writeFile(
            join(work, "sprite.json"),
            `${JSON.stringify({ atlas: "sprite.png", columns: sprite.columns, rows: sprite.rows, frames: sprite.frames, frameWidth: request.flipbookFrameSize, frameHeight: request.flipbookFrameSize, range: [start, end], step: request.flipbookStep, secondsPerFrame: dt * request.flipbookStep, frameRects: Array.from({ length: sprite.frames }, (_, index) => ({ x: (index % sprite.columns) * request.flipbookFrameSize, y: Math.floor(index / sprite.columns) * request.flipbookFrameSize, width: request.flipbookFrameSize, height: request.flipbookFrameSize, duration: dt * request.flipbookStep })), crop: sprite.crop, alphaThreshold: ALPHA_THRESHOLD, sourceAtlas: "flipbook/flipbook.png", sourceSha256: rawSha }, null, 2)}\n`,
            { flag: "wx" },
          );
          flipbook = {
            ...common,
            path: await record("sprite", "sprite.png", "png"),
            sidecarPath: await record("sprite-sidecar", "sprite.json", "json"),
            columns: sprite.columns, rows: sprite.rows, frames: sprite.frames,
            frameWidth: request.flipbookFrameSize, frameHeight: request.flipbookFrameSize,
            width: sprite.columns * request.flipbookFrameSize, height: sprite.rows * request.flipbookFrameSize,
            crop: sprite.crop,
            source: `derived by this MCP from the upstream atlas: ${request.flipbookStep === 1 ? "every frame" : `one frame every ${request.flipbookStep} steps`}${request.flipbookFit ? ", cropped to the union alpha bounds and resized" : ""}`,
          };
          if (sprite.crop === null && request.flipbookFit) warnings.push("The flipbook has no visible density, so nothing was cropped.");
        }
      }
      if (request.outputs.includes("still")) {
        const { width, height } = request.stillSize;
        const report = await step("still", ["render", "still", "scene.json", "--frame", String(request.stillFrame), "--out", "still.png", "--size", `${width}x${height}`, "--res", res, "--json"], true);
        simulationReports.push(report);
        const size = await readPngSize(join(work, "still.png"));
        if (size.width !== width || size.height !== height) throw new OpenEmberError("OPENEMBER_OUTPUT_INVALID", "The still does not have the requested size.");
        const renderer = String(report.renderer ?? "unknown");
        still = {
          path: await record("still", "still.png", "png"),
          width, height,
          frame: request.stillFrame,
          renderer,
          background: renderer === "gpu" ? "OpenEmber studio stage (sky, floor, contact shadow); not transparent" : "front-view density projection over a dark background; not transparent",
          renderNote: typeof report.render_note === "string" ? report.render_note : null,
        };
      }
      if (request.outputs.includes("vdb")) {
        const report = await step("vdb", ["export", "vdb", "scene.json", "--out", "volume.vdb", "--frames", String(request.stillFrame), "--res", res, "--json"], true);
        simulationReports.push(report);
        await assertVdb(join(work, "volume.vdb"));
        vdb = {
          path: await record("vdb", "volume.vdb", "vdb"),
          grids: Array.isArray(report.grids) ? report.grids.map(String) : [],
          frame: request.stillFrame,
        };
      }
      const scenePath = await record("scene", "scene.json", "json");
      const total = files.reduce((sum, file) => sum + file.bytes, 0);
      if (total > MAX_OUTPUT_BYTES) throw new OpenEmberError("OPENEMBER_OUTPUT_INVALID", `OpenEmber wrote ${total} bytes, above the ${MAX_OUTPUT_BYTES}-byte budget.`);

      const solver = [...new Set(simulationReports.map((report) => String(report.backend ?? "unknown")))].join("+") || "none";
      const actual = simulationReports.length ? Math.min(...simulationReports.map((report) => Number(report.res ?? request.resolution))) : request.resolution;
      const notes = [...new Set(simulationReports.flatMap((report) => [report.note, report.render_note].filter((note): note is string => typeof note === "string")))];
      const backend = {
        requested: request.backend,
        solver,
        // OPENEMBER_CPU=1 makes the CLI say "fallback"; for an explicit cpu request it is the requested path, not a fallback.
        fallback: request.backend === "auto" && simulationReports.some((report) => report.fallback === true),
        device: typeof simulationReports[0]?.device === "string" ? (simulationReports[0].device as string) : null,
        requestedResolution: request.resolution,
        actualResolution: actual,
        notes,
      };
      if (actual < request.resolution) warnings.push(`The solver ran at ${actual}^3, not the requested ${request.resolution}^3 (CPU fallback cap).`);
      if (flipbook) warnings.push(LIMITATIONS[0]!);
      if (still) warnings.push(still.renderer === "gpu" ? LIMITATIONS[2]!.split(". ")[0]! + "." : "The still is a CPU front-view projection, not the GPU raymarched render.");
      if (vdb) warnings.push(LIMITATIONS[4]!);

      const provenancePath = join(final, "openember-provenance.json");
      const result: OpenEmberResult = {
        preset: request.preset,
        directory: final,
        scenePath,
        provenancePath,
        alreadyExisted: false,
        appliedParams,
        files,
        ...(flipbook ? { flipbook } : {}),
        ...(still ? { still } : {}),
        ...(vdb ? { vdb } : {}),
        backend,
        warnings,
        license: LICENSE,
        source: { repository: OPENEMBER_SOURCE.repository, commit: OPENEMBER_SOURCE.commit, cliVersion: version },
      };
      await writeFile(
        join(work, "openember-provenance.json"),
        `${JSON.stringify({ key, contract: OUTPUT_CONTRACT, request: canonical, commands, reports, result, generatedAt: new Date().toISOString(), source: result.source, license: { ...LICENSE, text: OPENEMBER_LICENSE_TEXT } }, null, 2)}\n`,
        { flag: "wx" },
      );
      if (signal?.aborted) throw cancelled();
      try {
        // Same filesystem, so the directory appears whole or not at all; an existing target is never overwritten.
        await rename(work, final);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EISDIR") throw error;
        const winner = await this.reuse(root, final, key, { skipFallback: true });
        if (winner) return winner;
        // The occupant is a verified CPU-fallback result for this key: swap it for the new one.
        const aside = join(root, `.tmp-${randomUUID()}`);
        await rename(final, aside).catch((swap: NodeJS.ErrnoException) => {
          if (swap.code !== "ENOENT") throw swap;
        });
        try {
          await rename(work, final);
        } catch (publish) {
          const again = await this.reuse(root, final, key);
          if (again) return again;
          throw publish;
        } finally {
          await rm(aside, { recursive: true, force: true });
        }
      }
      return result;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /** Returns a previous output only when its directory, provenance and every file hash verify. */
  private async reuse(root: string, final: string, key: string, options: { skipFallback?: boolean } = {}): Promise<OpenEmberResult | undefined> {
    const info = await lstat(final).catch(() => undefined);
    if (!info) return undefined;
    const corrupt = (reason: string) =>
      new OpenEmberError("OPENEMBER_CACHE_CORRUPT", `${final} exists but ${reason}. Delete it to generate again.`);
    if (!info.isDirectory() || info.isSymbolicLink()) throw corrupt("is not a plain directory");
    let provenance: { key?: string; result?: OpenEmberResult };
    try {
      const path = join(final, "openember-provenance.json");
      if (!(await lstat(path)).isFile()) throw new Error("not a file");
      provenance = JSON.parse(await readFile(path, "utf8")) as typeof provenance;
    } catch {
      throw corrupt("has no readable openember-provenance.json");
    }
    const files = provenance?.result?.files;
    if (
      typeof provenance !== "object" || provenance === null || provenance.key !== key || typeof provenance.result !== "object" ||
      provenance.result === null || provenance.result.directory !== final || !Array.isArray(files) ||
      !files.every((file) => typeof file === "object" && file !== null && typeof file.path === "string" && typeof file.sha256 === "string")
    ) {
      throw corrupt("belongs to another request or has a malformed openember-provenance.json");
    }
    for (const file of provenance.result.files) {
      const stats = await lstat(file.path).catch(() => undefined);
      if (!stats?.isFile() || !inside(root, file.path) || !inside(final, file.path) || (await realpath(file.path)) !== file.path) {
        throw corrupt(`has a missing or redirected ${file.role} file`);
      }
      const actual = await sha256File(file.path);
      if (actual.sha256 !== file.sha256 || actual.bytes !== file.bytes) throw corrupt(`has a ${file.role} file whose SHA-256 changed`);
    }
    // An auto request that fell back to the CPU is not what a later GPU run would make: regenerate it. The old
    // directory is swapped out only when the new one is complete, so a failed or cancelled run keeps it.
    if (options.skipFallback && provenance.result.backend?.requested === "auto" && provenance.result.backend.fallback) return undefined;
    return { ...provenance.result, alreadyExisted: true };
  }
}
