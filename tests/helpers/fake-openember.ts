import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A stand-in `openember-cli` that speaks the pinned 0.25.0 JSON contract (verified against the real binary on
 * 2026-12-20): `--version`, `doctor`, `params`, `preset list|apply`, `set`, `export flipbook|vdb` and `render still`.
 * The MCP hands a child only an allow-listed environment, so the fake reads its knobs from `<script>.json` beside it,
 * never from environment variables. It appends every argv and the OPENEMBER_CPU value to `<script>.log`.
 */
export interface FakeOpenEmberOptions {
  /** Version line printed for `--version`. */
  readonly version?: string;
  /** Milliseconds every simulation command sleeps before writing, to exercise timeouts and cancellation. */
  readonly sleepMs?: number;
  /** Writes a `still.png` that is not a PNG, to exercise output validation. */
  readonly corruptStill?: boolean;
}

export interface FakeOpenEmber {
  readonly root: string;
  readonly path: string;
  readonly log: string;
  cleanup(): Promise<void>;
}

const SCRIPT = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const config = JSON.parse(fs.readFileSync(__filename + ".json", "utf8"));
const argv = process.argv.slice(2);
fs.appendFileSync(__filename + ".log", JSON.stringify({ argv, cpu: process.env.OPENEMBER_CPU ?? null, cwd: process.cwd() }) + "\n");
const PRESETS = {
  plume: { buoyancy: 1.2, vorticity: 0.3, emission: 0 },
  explosion: { buoyancy: 2.5, vorticity: 0.8, emission: 1.5 },
  candle: { buoyancy: 0.015, vorticity: 1.2, emission: 2.2 },
  chimney: { buoyancy: 0.6, vorticity: 0.2, emission: 0 },
};
const FIELDS = [
  ["dt", "f32", "0.016666668"], ["substeps", "u32", "8"], ["buoyancy", "f32", "1.0"], ["vorticity", "f32", "0.2"],
  ["gravity", "[f32; 3]", "0,-9.81,0"], ["mac_cormack", "bool", "false"], ["burner_holes", "u32", "1"],
  ["pressure_iterations", "u32", "20"], ["turbulence_seed", "u32", "2654435769"],
  ["emission", "render f32", "0.0"], ["exposure", "render f32", "1.2"],
];
const cpu = process.env.OPENEMBER_CPU === "1";
const flag = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
const out = (value) => { process.stdout.write(JSON.stringify({ version: 1, ok: true, ...value }) + "\n"); process.exit(0); };
const fail = (command, code, message) => { process.stdout.write(JSON.stringify({ version: 1, ok: false, command, error: { code, message } }) + "\n"); process.exit(1); };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const backend = (requested) => {
  const res = cpu ? Math.min(32, requested) : requested;
  return { backend: cpu ? "cpu" : "gpu", fallback: cpu, res, device: cpu ? "CPU reference solver" : "Fake GPU",
    note: cpu && requested > 32 ? "OPENEMBER_CPU=1: CPU solver at 32^3 instead of " + requested + "^3" : cpu ? "OPENEMBER_CPU=1: CPU solver at " + res + "^3" : null };
};
function png(width, height) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write("IHDR", 12, "latin1"); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  b[24] = 8; b[25] = 6;
  return b;
}
function scene() { return JSON.parse(fs.readFileSync(argv[2], "utf8")); }
if (argv[0] === "--version") { process.stdout.write(config.version + "\n"); process.exit(0); }
const command = argv[0] === "preset" || argv[0] === "export" || argv[0] === "render" ? argv[0] + " " + argv[1] : argv[0];
if (!argv.includes("--json")) fail(command, "usage", "fake requires --json");
if (command === "doctor") out({ command, gpu_available: !cpu, solver: cpu ? "cpu" : "gpu", fallback: cpu, cpu_fallback_res: 32, voxel_limit: 2097152, presets: Object.keys(PRESETS), build: "0.25.0", note: null });
if (command === "params") out({ command, count: FIELDS.length, fields: FIELDS.map(([name, type, def]) => ({ name, type, default: def, help: name })) });
if (command === "preset list") out({ command, presets: Object.keys(PRESETS), count: 4 });
if (command === "preset apply") {
  const name = argv[2];
  if (!PRESETS[name]) fail(command, "unknown_preset", "unknown preset " + name);
  const p = PRESETS[name];
  const file = { version: 1, preset: name, sim: { dt: 0.016666668, substeps: 2, buoyancy: p.buoyancy, vorticity: p.vorticity, gravity: [0, -9.81, 0], mac_cormack: false, burner_holes: 1, pressure_iterations: 20, turbulence_seed: 7 }, render: { exposure: 1.2, emission: p.emission } };
  fs.writeFileSync(flag("--out", "scene.json"), JSON.stringify(file, null, 2));
  out({ command, path: flag("--out"), preset: name });
}
if (command === "set") {
  const file = JSON.parse(fs.readFileSync(argv[1], "utf8"));
  const names = [];
  for (const assignment of argv.slice(2).filter((a) => a !== "--json")) {
    const [key, value] = assignment.split("=");
    const field = FIELDS.find((f) => f[0] === key);
    if (!field) fail(command, "usage", "unknown field " + JSON.stringify(key));
    const parsed = field[1] === "bool" ? value === "true" : field[1] === "[f32; 3]" ? value.split(",").map(Number) : Number(value);
    (field[1].startsWith("render") ? file.render : file.sim)[key] = parsed;
    names.push(key);
  }
  fs.writeFileSync(argv[1], JSON.stringify(file, null, 2));
  out({ command, set: names });
}
if (config.sleepMs) sleep(config.sleepMs);
const res = Number(flag("--res", "32"));
if (command === "export flipbook") {
  const s = scene();
  const [start, end] = flag("--range", "1-120").split("-").map(Number);
  const size = Number(flag("--size", "192"));
  const count = end - start + 1;
  const columns = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / columns);
  const dir = flag("--out", "flip");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, dir + ".png"), Buffer.concat([png(columns * size, rows * size), Buffer.from(s.preset + JSON.stringify(s.sim))]));
  fs.writeFileSync(path.join(dir, dir + ".json"), JSON.stringify({ frame_width: size, frame_height: size, count, columns, rows, atlas: dir + ".png", start, end, step: 1, pass: "beauty" }));
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ name: dir, format: "flipbook", files: [] }));
  out({ command, ...backend(res), atlas: "./" + dir + "/" + dir + ".png", out: "./" + dir, frames: count, columns, rows, range: [start, end] });
}
if (command === "render still") {
  const s = scene();
  const [width, height] = flag("--size", "1280x720").split("x").map(Number);
  fs.writeFileSync(flag("--out", "still.png"), config.corruptStill ? Buffer.from("not a png") : Buffer.concat([png(width, height), Buffer.from(s.preset + JSON.stringify(s.render))]));
  out({ command: "render", ...backend(res), renderer: cpu ? "cpu-projection" : "gpu", render_note: cpu ? "OPENEMBER_CPU=1: front-view CPU image used" : null, width, height, frame: Number(flag("--frame", "1")) });
}
if (command === "export vdb") {
  const s = scene();
  fs.writeFileSync(flag("--out", "plume.vdb"), Buffer.concat([Buffer.from([0x20, 0x42, 0x44, 0x56, 0, 0, 0, 0]), Buffer.from(s.preset)]));
  out({ command, ...backend(res), grids: ["density", "temperature"], frames: Number(flag("--frames", "120")) });
}
fail(command, "usage", "fake does not know " + command);
`;

export async function createFakeOpenEmber(options: FakeOpenEmberOptions = {}): Promise<FakeOpenEmber> {
  const root = await mkdtemp(join(tmpdir(), "fake-openember-"));
  const path = join(root, "openember-cli");
  await writeFile(path, SCRIPT);
  await chmod(path, 0o755);
  await configureFakeOpenEmber(path, options);
  return { root, path, log: `${path}.log`, cleanup: () => rm(root, { recursive: true, force: true }) };
}

export async function configureFakeOpenEmber(path: string, options: FakeOpenEmberOptions): Promise<void> {
  await writeFile(`${path}.json`, JSON.stringify({ version: "openember-cli 0.25.0", ...options }));
}
