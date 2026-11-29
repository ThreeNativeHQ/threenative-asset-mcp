import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SplitDataWriter, Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it } from "vitest";

import { openAudioArchive } from "../scripts/audio-library/sources.js";
import { describeWithTools } from "./helpers/require-tool.js";

const metadata = {
  source: "fsd50k",
  category: ["Wind"],
  title: "Wind",
  description: "",
  tags: ["wind"],
  loop: false,
  sourceUrl: "https://freesound.org/s/123/",
  author: "Fixture author",
  license: "https://creativecommons.org/publicdomain/zero/1.0/",
  attribution: "FSD50K (CC BY 4.0)",
};

function command(script: string, ...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", `scripts/audio-library/${script}.ts`, ...args], {
    encoding: "utf8",
    env: { ...process.env, TSX_DISABLE_CACHE: "1" },
  });
}

it("reads an FSD-style archive entry that crosses volume boundaries", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "audio-library-split-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const volumes: Uint8ArrayWriter[] = [];
  async function* writers(): AsyncGenerator<Uint8ArrayWriter, boolean> {
    for (let i = 0; i < 8; i++) {
      const writer = new Uint8ArrayWriter();
      volumes.push(writer);
      yield writer;
    }
    return false;
  }
  const writer = new ZipWriter(new SplitDataWriter(writers(), 1_024), { useWebWorkers: false });
  const source = randomBytes(2_560);
  const name = "FSD50K.dev_audio/123.wav";
  await writer.add(name, new Uint8ArrayReader(source), { level: 0 });
  await writer.close();
  const paths = await Promise.all(volumes.map(async (volume, i) => {
    const path = join(root, i === volumes.length - 1 ? "audio.zip" : `audio.z0${i + 1}`);
    await writeFile(path, await volume.getData());
    return path;
  }));
  expect(paths.length).toBeGreaterThan(1);
  const archive = await openAudioArchive(paths);
  try {
    expect(Buffer.from(await archive.read(name))).toEqual(source);
  } finally {
    await archive.close();
  }
});

describeWithTools(["ffmpeg"], "audio library ingest", () => {
  it("preserves full-scale and quiet sources and ignores drift in empty bands", async ({ onTestFinished }) => {
    const { ingestAudio } = await import("../scripts/audio-library/ingest.js");
    const root = await mkdtemp(join(tmpdir(), "audio-library-gain-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const fixtures = [
      ["full-scale.wav", "anoisesrc=color=white:amplitude=1:duration=2:seed=42:sample_rate=44100"],
      ["empty-bands.wav", "aevalsrc=0.3*sin(2*PI*997*t):s=44100:d=2"],
      ["quiet.wav", "aevalsrc=0.03*sin(2*PI*997*t):s=44100:d=2"],
    ];
    for (const [file, signal] of fixtures) {
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", signal!, "-c:a", "pcm_s16le", join(root, file!)]);
    }
    const result = await ingestAudio(root, fixtures.map(([file]) => ({
      ...metadata, file: file!, title: file!, read: () => readFile(join(root, file!)),
    })));
    expect(result.rejected).toEqual([]);
    const [fullScale, quietBands, quiet] = result.accepted;
    expect(fullScale?.gainDb).toBeLessThan(0);
    expect(quietBands?.gainDb).toBe(0);
    expect(quiet?.gainDb).toBe(0);
    const pcm = execFileSync("ffmpeg", [
      "-v", "error", "-i", join(root, "audio", fullScale!.sha256 + ".ogg"), "-f", "f32le", "-c:a", "pcm_f32le", "pipe:1",
    ]);
    let peak = 0;
    for (let i = 0; i < pcm.length; i += 4) peak = Math.max(peak, Math.abs(pcm.readFloatLE(i)));
    expect(peak).toBeLessThanOrEqual(0.98);
  });

  it("retries only previous CC0 refusals and preserves the accepted bytes", async ({ onTestFinished }) => {
    const { ingestAudio, retryRefused } = await import("../scripts/audio-library/ingest.js");
    const root = await mkdtemp(join(tmpdir(), "audio-library-retry-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const input = (file: string, seed: number) => {
      const path = join(root, file);
      execFileSync("ffmpeg", [
        "-v", "error", "-f", "lavfi", "-i", `anoisesrc=amplitude=0.3:duration=2:seed=${seed}:sample_rate=44100`,
        "-c:a", "pcm_s16le", path,
      ]);
      return { ...metadata, file, title: file, read: () => readFile(path) };
    };
    const existing = input("existing.wav", 42);
    const next = input("next.wav", 17);
    const nonCc0 = { ...next, file: "by.wav", license: "https://creativecommons.org/licenses/by/4.0/" };
    const first = await ingestAudio(root, [existing, nonCc0]);
    expect(first.accepted, JSON.stringify(first.rejected)).toHaveLength(1);
    await writeFile(join(root, "rejected.jsonl"), [
      ...first.rejected, { file: next.file, source: next.source, reason: "headroom: clip.ogg peak 1.05 exceeds 0.980" },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n");
    function unread(): never { throw new Error("This input should be skipped"); }
    const inputs = [{ ...existing, read: unread }, { ...nonCc0, read: unread }, next];
    const acceptedPath = join(root, "audio", first.accepted[0]!.sha256 + ".ogg");
    const originalBytes = await readFile(acceptedPath);
    const manifestPath = join(root, "manifest.jsonl");
    const originalManifest = await readFile(manifestPath);
    await rm(acceptedPath);
    await expect(retryRefused(root, inputs)).rejects.toThrow(/ENOENT/);
    await writeFile(acceptedPath, Buffer.alloc(originalBytes.length));
    await expect(retryRefused(root, inputs)).rejects.toThrow(/does not match the manifest/);
    expect(await readFile(manifestPath)).toEqual(originalManifest);

    await writeFile(acceptedPath, originalBytes);
    const retried = await retryRefused(root, inputs);
    expect(retried.rejected).toEqual(first.rejected);
    expect(retried.accepted).toHaveLength(2);
    expect(retried.accepted[0]).toEqual(first.accepted[0]);
    expect(await readFile(acceptedPath)).toEqual(originalBytes);
    expect(retried.accepted[1]?.title).toBe("next.wav");
  });

  it("keeps clean CC0 audio and logs each refusal", async ({ onTestFinished }) => {
    const { ingestAudio } = await import("../scripts/audio-library/ingest.js");
    const root = await mkdtemp(join(tmpdir(), "audio-library-ingest-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const make = (name: string, input: string, extra: string[] = []) =>
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", input, ...extra, join(root, name)]);
    const noise = "anoisesrc=color=white:amplitude=0.3:duration=2:seed=42:sample_rate=44100";
    make("clean.wav", noise, ["-c:a", "pcm_s16le"]);
    make("same.flac", noise, ["-sample_fmt", "s16"]);
    make("lossy.wav", noise.replace("seed=42", "seed=17"), ["-c:a", "pcm_s16le"]);
    make("silent.wav", "anullsrc=r=44100:cl=mono", ["-t", "0.5"]);
    make("clipped.wav", "aevalsrc=2*sin(2*PI*440*t):s=44100:d=0.5");
    make("dc.wav", "aevalsrc=0.1+0.2*sin(2*PI*440*t):s=44100:d=0.5");
    await writeFile(join(root, "playlist.wav"), "ffconcat version 1.0\nfile /dev/zero\n");
    const clips = ["playlist.wav", "credited.wav", "false-grant.wav", "silent.wav", "clipped.wav", "dc.wav", "clean.wav", "same.flac"].map(
      (file) => ({
        ...metadata, file,
        license: file === "credited.wav" ? "https://creativecommons.org/licenses/by/4.0/" : file === "false-grant.wav"
          ? "https://creativecommons.org/licenses/cc0/1.0/" : file === "clean.wav"
          ? `This asset bundle is licensed as Public Domain (CC-0 - ${metadata.license})\nAvailable for commercial and non-commercial use.`
          : metadata.license,
        read: () => readFile(join(root, file)),
      }),
    );
    const output = join(root, "output");
    const result = await ingestAudio(output, clips);
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0]).toMatchObject({ author: metadata.author, license: "cc0", channels: 1, sampleRate: 44100 });
    expect(result.rejected).toMatchObject([
      { file: "playlist.wav", reason: expect.stringMatching(/file signature/) },
      { file: "credited.wav", reason: expect.stringMatching(/cc-by/) },
      { file: "false-grant.wav", reason: expect.stringMatching(/explicit CC0/) },
      { file: "silent.wav", reason: expect.stringMatching(/silence/) },
      { file: "clipped.wav", reason: expect.stringMatching(/source clipping/i) },
      { file: "dc.wav", reason: expect.stringMatching(/dc/) },
      { file: "same.flac", reason: expect.stringMatching(/duplicate PCM/i) },
    ]);
    expect((await ingestAudio(output, clips)).accepted).toEqual(result.accepted);
    const lossy = await ingestAudio(join(root, "lossy"), [{
      ...metadata, file: "lossy.wav", read: () => readFile(join(root, "lossy.wav")),
    }], { vorbisArgs: ["-b:a", "32k"] });
    expect(lossy.accepted).toHaveLength(0);
    expect(lossy.rejected).toMatchObject([{ file: "lossy.wav", reason: expect.stringMatching(/spectrum .* dB/) }]);
  });
});

it("rejects an invalid late manifest row before seeding", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "audio-library-preflight-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "manifest.jsonl");
  const row = {
    ...metadata, license: "cc0", sha256: "a".repeat(64), pcmSha256: "b".repeat(64),
    sampleRate: 44100, channels: 1, durationSeconds: 1, sizeBytes: 1,
  };
  const invalid = { ...row, sha256: "c".repeat(64), tags: ["x".repeat(129)] };
  await writeFile(path, [row, invalid].map((entry) => JSON.stringify(entry)).join("\n"));
  const seed = command("seed", path);
  expect(seed.status).toBe(1);
  expect(seed.stderr).toMatch(/Invalid manifest row 2/);
  expect(seed.stdout).toBe("");
});

it("reports usage and refuses either limit before opening audio files", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "audio-library-report-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "manifest.jsonl");
  const row = {
    ...metadata, license: "cc0", sha256: "a".repeat(64), pcmSha256: "b".repeat(64),
    sampleRate: 44100, channels: 1, durationSeconds: 1, sizeBytes: 25_000_000,
  };
  await writeFile(path, Array.from({ length: 401 }, (_, i) => JSON.stringify({
    ...row, sha256: i.toString(16).padStart(64, "0"),
  })).join("\n"));
  const report = command("report", path);
  expect(report.status, report.stderr).toBe(0);
  expect(JSON.parse(report.stdout)).toMatchObject({
    r2Bytes: 10_025_000_000, vectorDimensions: 401 * 384, projectedMonthlyUsd: expect.any(Number),
    acceptedBySource: { fsd50k: 401 },
  });
  const bytes = command("seed", path);
  expect(bytes.status).toBe(1);
  expect(bytes.stderr).toMatch(/10 GB/);
  await writeFile(path, Array.from({ length: 26_042 }, (_, i) => JSON.stringify({
    ...row, sha256: i.toString(16).padStart(64, "0"), sizeBytes: 1,
  })).join("\n"));
  const vectors = command("seed", path);
  expect(vectors.status).toBe(1);
  expect(vectors.stderr).toMatch(/10M dimensions/);
});

it("retries a transient Worker error during seeding and fails fast on a client error", async () => {
  const { uploadAudio } = await import("../scripts/audio-library/seed.js");
  const bytes = Buffer.from("OggS test");
  const row = {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.length,
  } as Parameters<typeof uploadAudio>[2];
  const id = "0b5c1f0e-6c1e-4d63-9d2f-2b7f4f5c7a10";
  const answers = (statuses: number[]) => {
    const calls: number[] = [];
    const fetcher = (async () => {
      const status = statuses[calls.length] ?? 200;
      calls.push(status);
      return status === 200 ? Response.json({ id }) : new Response("no", { status });
    }) as typeof fetch;
    return { calls, fetcher };
  };

  const transient = answers([500, 503]);
  await expect(uploadAudio("https://studio.example", "t", row, bytes, transient.fetcher, [0, 0, 0])).resolves.toBe(id);
  expect(transient.calls).toEqual([500, 503, 200]);

  const client = answers([400]);
  await expect(uploadAudio("https://studio.example", "t", row, bytes, client.fetcher, [0, 0, 0])).rejects.toThrow("HTTP 400");
  expect(client.calls).toEqual([400]);

  const down = answers([500, 500, 500, 500]);
  await expect(uploadAudio("https://studio.example", "t", row, bytes, down.fetcher, [0, 0, 0])).rejects.toThrow("HTTP 500");
  expect(down.calls).toHaveLength(4);
});
