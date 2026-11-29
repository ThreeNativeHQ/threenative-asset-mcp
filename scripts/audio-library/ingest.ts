import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { AUDIO_BAND_NAMES, AudioInspector, INSPECT_LIMITS, type AudioInspectResult } from "../../src/audio/inspect.js";
import { identifyLicense } from "../../src/discovery/license.js";
import { AUDIO_LIBRARY_DIR, type ManifestRow, manifestRowSchema, metadataSchema, readManifest } from "./report.js";

const exec = promisify(execFile);
const VORBIS_ARGS = ["-q:a", "5"];
const PEAK_MAX = 0.98;
const MIN_BAND_RATIO = 10 ** (-30 / 20);
const SIGNATURES: Record<string, (bytes: Buffer) => boolean> = {
  ".wav": (bytes) => ["RIFF", "RF64"].includes(bytes.toString("ascii", 0, 4)) && bytes.toString("ascii", 8, 12) === "WAVE",
  ".ogg": (bytes) => bytes.toString("ascii", 0, 4) === "OggS",
  ".oga": (bytes) => bytes.toString("ascii", 0, 4) === "OggS",
  ".flac": (bytes) => bytes.toString("ascii", 0, 4) === "fLaC",
};
const hash = (buffer: Buffer | Uint8Array | string) => createHash("sha256").update(buffer).digest("hex");

export type AudioInput = Omit<ManifestRow, "sha256" | "pcmSha256" | "sizeBytes" | "durationSeconds" | "sampleRate" | "channels" | "license" | "gainDb"> & {
  file: string;
  license: string;
  read(): Promise<Uint8Array>;
};

type Refusal = { file: string; source: string; reason: string };
type IngestOptions = { vorbisArgs?: string[]; progress?: (summary: string) => void };
type IngestResult = { accepted: ManifestRow[]; rejected: Refusal[] };

function validCc0(value: string): boolean {
  // Read the grant line. A CC0 pack can mention commercial and non-commercial uses in its prose.
  const grants = value.split(/\r?\n/u).map((line) => {
    const text = line.trim().replace(/^license\s*:?\s*/iu, "");
    return /^this asset bundle is licensed as public domain \(cc-0 - (https:\/\/creativecommons\.org\/publicdomain\/zero\/1\.0\/)\)$/iu.exec(text)?.[1] ?? text;
  });
  const cc0 = /^(?:https?:\/\/(?:www\.)?creativecommons\.org\/publicdomain\/zero\/1\.0\/?|(?:creative commons )?(?:cc[ -]?0|zero)(?: 1\.0(?: universal)?)?(?: \(public domain\))?|\(cc0\))$/iu;
  const otherDeclarations = /^(?:https?:\/\/(?:www\.)?creativecommons\.org\/(?:licenses|publicdomain)\/\S+|(?:creative commons )?cc[ -]?by(?:[ -].+)?)$/iu;
  const explicit = grants.filter((line) => cc0.test(line) || otherDeclarations.test(line));
  return explicit.length > 0 && explicit.every((grant) => cc0.test(grant) && identifyLicense(grant) === "cc0");
}

async function atomicWrite(path: string, data: Uint8Array | string): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data, { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

function bandDrift(before: number, after: number): number {
  return before === after ? 0 : Math.abs(20 * Math.log10(after / before));
}

function checked(result: AudioInspectResult, ignorePeak: boolean) {
  const measured = result.measured;
  // A low peak describes the mix level. The silence check still decides whether the clip has signal.
  const findings = result.findings.filter(({ name, severity }) =>
    name !== "headroom" || (!ignorePeak && severity === "error"));
  if (!measured || result.technicalStatus === "unverified" || findings.length > 0) {
    throw new Error(findings.map(({ name, reason }) => `${name}: ${reason}`).join("; ")
      || `Inspection ${result.technicalStatus}.`);
  }
  return measured;
}

function clippedPcm(pcm: Buffer, channels: number): boolean {
  // Three equal samples at the PCM rail indicate a flat top. An isolated full-scale sample has no plateau.
  const frame = channels * 4;
  for (let offset = 2 * frame; offset < pcm.length; offset += 4) {
    const value = pcm.readFloatLE(offset);
    if (Math.abs(value) >= 32767 / 32768 &&
        pcm.readFloatLE(offset - frame) === value && pcm.readFloatLE(offset - 2 * frame) === value) return true;
  }
  return false;
}

export async function ingestAudio(
  root: string,
  inputs: AsyncIterable<AudioInput> | Iterable<AudioInput>,
  options: IngestOptions = {},
  preserved: IngestResult = { accepted: [], rejected: [] },
): Promise<IngestResult> {
  const originals = join(root, "originals");
  const objects = join(root, "audio");
  const checkpoints = join(root, "checkpoints");
  for (const dir of [originals, objects, checkpoints]) await mkdir(dir, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(root, ".ingest-"));
  const inspector = new AudioInspector({ audioDir: scratch, inspectRoots: [originals, scratch], spectrograms: false });
  const accepted = [...preserved.accepted];
  const rejected = [...preserved.rejected];
  const seenPcm = new Set(accepted.map((row) => row.pcmSha256));
  const seenObjects = new Set(accepted.map((row) => row.sha256));
  const previousCount = accepted.length + rejected.length;
  const vorbisArgs = options.vorbisArgs ?? VORBIS_ARGS;
  const pcmBufferLimit = INSPECT_LIMITS.maxSeconds * INSPECT_LIMITS.maxSampleRate * INSPECT_LIMITS.maxChannels * 4;
  async function prepare(input: AudioInput): Promise<{ row: ManifestRow; checkpoint: string; encoded?: string }> {
    let encoded: string | undefined;
    try {
      if (!validCc0(input.license)) {
        throw new Error(`License ${identifyLicense(input.license)} is not an explicit CC0 grant.`);
      }
      const metadata = metadataSchema.parse({ ...input, license: "cc0" });
      const extension = extname(input.file).toLowerCase();
      const checkSignature = SIGNATURES[extension];
      if (!checkSignature) throw new Error("Unsupported audio extension.");
      const bytes = Buffer.from(await input.read());
      if (bytes.length > INSPECT_LIMITS.maxBytes) throw new Error("Audio exceeds the inspector size limit.");
      if (!checkSignature(bytes)) throw new Error("Audio file signature does not match its extension.");
      const inputHash = hash(bytes);
      const original = join(originals, inputHash + extension);
      const key = hash(JSON.stringify({ version: 1, inputHash, extension, vorbisArgs, loop: input.loop }));
      const checkpoint = join(checkpoints, key + ".json");
      const saved = await readFile(checkpoint, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      let row = saved === undefined ? undefined : manifestRowSchema.parse({ ...JSON.parse(saved), ...metadata });
      if (row) {
        const published = await readFile(join(objects, row.sha256 + ".ogg")).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        });
        if (!published || hash(published) !== row.sha256) row = undefined;
      }
      if (!row) {
        encoded = join(scratch, randomUUID() + ".ogg");
        await atomicWrite(original, bytes);
        const inspect = (path: string) => inspector.inspect({ path, loop: input.loop });
        const before = checked(await inspect(original), true);
        const { stdout: pcm } = await exec("ffmpeg", [
          "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", original, "-map", "0:a:0",
          "-c:a", "pcm_f32le", "-f", "f32le", "pipe:1",
        ], { encoding: "buffer", maxBuffer: pcmBufferLimit, timeout: 120_000 });
        if ([".wav", ".flac"].includes(extension) && before.peak >= 32767 / 32768 && clippedPcm(pcm, before.channels)) {
          throw new Error("Source clipping: PCM has a flat top at full scale.");
        }
        const pcmSha256 = createHash("sha256").update(`${before.sampleRate}/${before.channels}/`).update(pcm).digest("hex");
        if (seenPcm.has(pcmSha256)) throw new Error("Duplicate PCM.");
        const encode = async (path: string, gainDb: number) => {
          await exec("ffmpeg", [
            "-nostdin", "-y", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", original, "-map", "0:a:0",
            "-map_metadata", "-1", ...(gainDb === 0 ? [] : ["-af", `volume=${gainDb}dB`]),
            "-c:a", "libvorbis", ...vorbisArgs, path,
          ], { timeout: 120_000 });
          return inspect(path);
        };
        let gainDb = before.peak > PEAK_MAX ? -1 - 20 * Math.log10(before.peak) : 0;
        let result = await encode(encoded, gainDb);
        if (result.measured && result.measured.peak > PEAK_MAX) {
          gainDb += 20 * Math.log10(0.95 / result.measured.peak);
          result = await encode(encoded, gainDb);
        }
        const after = checked(result, false);
        if (before.sampleRate !== after.sampleRate || before.channels !== after.channels) {
          throw new Error("Transcode changed the sample rate or channel count.");
        }
        const bandFloor = Math.max(...Object.values(before.bands)) * MIN_BAND_RATIO;
        for (const band of AUDIO_BAND_NAMES) {
          if (before.bands[band] < bandFloor) continue;
          const drift = bandDrift(before.bands[band], after.bands[band]);
          if (drift > 1.5) throw new Error(`Transcode spectrum ${band} changed by ${drift.toFixed(2)} dB (limit 1.5 dB).`);
        }
        const ogg = await readFile(encoded);
        row = manifestRowSchema.parse({
          ...metadata, sha256: hash(ogg), pcmSha256, sizeBytes: ogg.length,
          channels: after.channels, sampleRate: after.sampleRate, durationSeconds: after.durationSeconds, gainDb,
        });
      }
      return { row, checkpoint, ...(encoded === undefined ? {} : { encoded }) };
    } catch (error) {
      if (encoded) await rm(encoded, { force: true });
      throw error;
    }
  }

  async function finish(batch: AudioInput[]) {
    // Preserve source order when selecting the first of two equivalent clips.
    const results = await Promise.allSettled(batch.map(prepare));
    for (const [index, result] of results.entries()) {
      try {
        if (result.status === "rejected") throw result.reason;
        const { row, checkpoint, encoded } = result.value;
        try {
          if (seenPcm.has(row.pcmSha256)) throw new Error("Duplicate PCM.");
          if (seenObjects.has(row.sha256)) throw new Error("Duplicate encoded audio.");
          if (encoded) {
            await rename(encoded, join(objects, row.sha256 + ".ogg"));
            await atomicWrite(checkpoint, JSON.stringify(row));
          }
          seenPcm.add(row.pcmSha256);
          seenObjects.add(row.sha256);
          accepted.push(row);
        } finally {
          if (encoded) await rm(encoded, { force: true });
        }
      } catch (error) {
        if (["ENOSPC", "EACCES", "EROFS", "EMFILE", "EIO"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        const { file, source } = batch[index]!;
        rejected.push({ file, source, reason: error instanceof Error ? error.message : String(error) });
      }
      const count = accepted.length + rejected.length - previousCount;
      if (count % 500 === 0) options.progress?.(`${count} files checked this run. ${accepted.length} accepted, ${rejected.length} refused overall.`);
    }
  }

  try {
    inspector.resolveInspectorBin();
    await exec("ffmpeg", ["-version"]);
    const batch: AudioInput[] = [];
    for await (const input of inputs) {
      batch.push(input);
      if (batch.length < 8) continue;
      await finish(batch);
      batch.length = 0;
    }
    await finish(batch);
    const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row) + "\n").join("");
    await atomicWrite(join(root, "manifest.jsonl"), jsonl(accepted));
    await atomicWrite(join(root, "rejected.jsonl"), jsonl(rejected));
    return { accepted, rejected };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function retryRefused(
  root: string,
  inputs: AsyncIterable<AudioInput> | Iterable<AudioInput>,
  options: IngestOptions = {},
  baseline = root,
): Promise<IngestResult> {
  const accepted = await readManifest(join(baseline, "manifest.jsonl"));
  for (const row of accepted) {
    const file = row.sha256 + ".ogg";
    const bytes = await readFile(join(root, "audio", file));
    if (bytes.length !== row.sizeBytes || hash(bytes) !== row.sha256) {
      throw new Error(`The local file ${file} does not match the manifest.`);
    }
  }
  const previous = (await readFile(join(baseline, "rejected.jsonl"), "utf8")).trim().split("\n")
    .filter(Boolean).map((line) => JSON.parse(line) as Refusal);
  const rejected = previous.filter(({ reason }) => reason.startsWith("License "));
  const key = ({ source, file }: Pick<Refusal, "source" | "file">) => JSON.stringify([source, file]);
  const pending = new Set(previous.filter(({ reason }) => !reason.startsWith("License ")).map(key));
  async function* selected() {
    for await (const input of inputs) {
      if (pending.delete(key(input))) yield input;
    }
    if (pending.size) throw new Error(`${pending.size} previously refused files are missing from the sources.`);
  }
  return ingestAudio(root, selected(), options, { accepted, rejected });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const command = process.argv[2];
    if (command !== "--all" && command !== "--packs" && command !== "--retry-refused") {
      throw new Error("Usage: ingest.ts --all|--packs|--retry-refused [baseline-directory]");
    }
    const { sourceClips } = await import("./sources.js");
    const packsOnly = command === "--packs";
    const output = packsOnly ? join(AUDIO_LIBRARY_DIR, "pack-ingest") : AUDIO_LIBRARY_DIR;
    const inputs = sourceClips(AUDIO_LIBRARY_DIR, packsOnly);
    const options = { progress: console.log };
    const result = command === "--retry-refused"
      ? await retryRefused(output, inputs, options, process.argv[3])
      : await ingestAudio(output, inputs, options);
    console.log(`Accepted ${result.accepted.length} clips. Refused ${result.rejected.length} clips.`);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
