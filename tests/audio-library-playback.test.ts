import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";

import { ingestAudio } from "../scripts/audio-library/ingest.js";
import { createBrowserTempDir } from "../src/browser-temp.js";
import { ThreeNativeCatalogClient } from "../src/threenative/client.js";
import { describeWithTools } from "./helpers/require-tool.js";

const rate = 44_100;
const native = process.env.TN_NATIVE_MYSTRAL_BIN;
const exec = promisify(execFile);
let root: string;
let downloaded: string;

function checkWraps(samples: Float32Array, start: number, period: number) {
  expect(period).toBeGreaterThan(rate);
  expect(samples.length).toBeGreaterThan(start + period * 3 + rate / 20);
  expect(samples.slice(start, start + period).some((value) => Math.abs(value) > 0.1)).toBe(true);
  // The inspector compares the seam with the 99th-percentile change in the 50 ms beside it.
  const near = Math.floor(rate * 0.05);
  for (let wrap = 1; wrap <= 3; wrap++) {
    const at = start + period * wrap;
    const steps: number[] = [];
    for (let offset = 1; offset < near; offset++) {
      steps.push(Math.abs(samples[at - offset]! - samples[at - offset - 1]!));
      steps.push(Math.abs(samples[at + offset]! - samples[at + offset - 1]!));
    }
    steps.sort((a, b) => a - b);
    const ratio = Math.abs(samples[at]! - samples[at - 1]!) / steps[Math.floor(steps.length * 0.99)]!;
    expect(ratio).toBeLessThanOrEqual(1.5);
    expect(samples.slice(at, at + 128)).toEqual(samples.slice(start, start + 128));
  }
}

describeWithTools(["ffmpeg"], "downloaded Vorbis loop", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "asset-mcp-audio-playback-"));
    const original = join(root, "loop.wav");
    execFileSync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", `anoisesrc=color=white:amplitude=0.3:duration=2:seed=42:sample_rate=${rate}`,
      "-c:a", "pcm_s16le", original,
    ]);
    const { accepted, rejected } = await ingestAudio(root, [{
      file: "loop.wav", read: () => readFile(original), source: "fixture",
      title: "Looping noise", description: "", category: ["Test"], tags: [], loop: true,
      sourceUrl: "https://example.org/sound", author: "Fixture", license: "cc0", attribution: "Fixture",
    }]);
    expect(rejected).toEqual([]);
    const row = accepted[0]!;
    const bytes = await readFile(join(root, "audio", row.sha256 + ".ogg"));
    const client = new ThreeNativeCatalogClient({
      env: {}, fetch: async () => new Response(new Uint8Array(bytes), { headers: { "content-type": "audio/ogg" } }),
    });
    const result = await client.downloadAudio({
      id: "c6150a58-8ead-4a6d-a0fa-a453b758245a", type: "audio", tier: "public", origin: "custom",
      format: "ogg", author: row.author, license: row.license, prompt: row.title,
      tags: "", hasPreview: true, contentHash: row.sha256,
    }, root);
    expect(result.sha256).toBe(row.sha256);
    downloaded = result.path;
  });
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  describeWithTools(["chromium"], "Chromium", () => {
    it("decodes the file and renders three clean loop wraps", async () => {
      const temp = await createBrowserTempDir();
      try {
        const browser = await chromium.launch({ env: { ...process.env, ...temp.env } });
        try {
          const page = await browser.newPage();
          const result = await page.evaluate(async ({ bytes, rate }) => {
            const decoder = new OfflineAudioContext(1, 1, rate);
            const audio = await decoder.decodeAudioData(new Uint8Array(bytes).buffer);
            const context = new OfflineAudioContext(1, audio.length * 4, rate);
            const source = context.createBufferSource();
            source.buffer = audio;
            source.loop = true;
            source.connect(context.destination);
            source.start();
            const rendered = await context.startRendering();
            return { samples: Array.from(rendered.getChannelData(0)), period: audio.length };
          }, { bytes: Array.from(await readFile(downloaded)), rate });
          checkWraps(new Float32Array(result.samples), 0, result.period);
        } finally {
          await browser.close();
        }
      } finally {
        await temp.remove();
      }
    });
  });

  it.skipIf(!native)("native runtime decodes and plays three clean loop wraps", async () => {
    const bytes = await readFile(downloaded);
    const capture = join(root, "native.f32le");
    const script = join(root, "native-loop.js");
    await writeFile(script, `
      const context = new AudioContext();
      context.decodeAudioData(Uint8Array.from(${JSON.stringify(Array.from(bytes))}).buffer).then((audio) => {
        const head = Array.from(audio.getChannelData(0).slice(0, 32));
        const source = context.createBufferSource();
        source.buffer = audio;
        source.loop = true;
        source.connect(context.destination);
        source.start();
        context.resume();
        const started = context.currentTime;
        const end = () => {
          if (context.currentTime - started < audio.duration * 4.1) {
            setTimeout(end, 10);
            return;
          }
          context.close();
          console.log("TN_AUDIO_LOOP " + JSON.stringify({ period: audio.length, rate: audio.sampleRate, head }));
          process.exit(0);
        };
        setTimeout(end, 10);
      }).catch((error) => { console.error(error); process.exit(1); });
    `);
    const { stdout, stderr } = await exec(native!, ["run", script, "--headless", "--width", "128", "--height", "128"], {
      cwd: root, timeout: 25_000,
      env: {
        ...process.env, XDG_DATA_HOME: root, LLVM_PROFILE_FILE: join(root, "native.profraw"),
        SDL_AUDIO_DRIVER: "disk", SDL_AUDIO_DISK_OUTPUT_FILE: capture,
        SDL_AUDIO_FREQUENCY: String(rate), SDL_AUDIO_FORMAT: "F32LE", SDL_AUDIO_CHANNELS: "2",
        SDL_AUDIO_DISK_TIMESCALE: "0.2",
      },
    });
    const result = stdout.match(/TN_AUDIO_LOOP (\{[^\n]+\})/u)?.[1];
    expect(result, stdout.slice(-2_000) + stderr.slice(-2_000)).toBeDefined();
    const playback = JSON.parse(result!) as { period: number; rate: number; head: number[] };
    expect(playback.rate).toBe(rate);
    const raw = await readFile(capture);
    const samples = Float32Array.from({ length: Math.floor(raw.length / 8) }, (_, i) => raw.readFloatLE(i * 8));
    const start = samples.findIndex((sample, index) =>
      sample === playback.head[0] && playback.head.every((expected, offset) => expected === samples[index + offset]));
    expect(start).toBeGreaterThanOrEqual(0);
    checkWraps(samples, start, playback.period);
  });
});
