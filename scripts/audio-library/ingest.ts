import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { AUDIO_BAND_NAMES, AudioInspector, INSPECT_LIMITS } from "../../src/audio/inspect.js";
import { identifyLicense } from "../../src/discovery/license.js";
import { AUDIO_LIBRARY_DIR, type ManifestRow, manifestRowSchema, metadataSchema } from "./report.js";

const exec = promisify(execFile);
const VORBIS_ARGS = ["-q:a", "5"];
const SIGNATURES: Record<string, (bytes: Buffer) => boolean> = {
  ".wav": (bytes) => ["RIFF", "RF64"].includes(bytes.toString("ascii", 0, 4)) && bytes.toString("ascii", 8, 12) === "WAVE",
  ".ogg": (bytes) => bytes.toString("ascii", 0, 4) === "OggS",
  ".oga": (bytes) => bytes.toString("ascii", 0, 4) === "OggS",
  ".flac": (bytes) => bytes.toString("ascii", 0, 4) === "fLaC",
};
const hash = (buffer: Buffer | Uint8Array | string) => createHash("sha256").update(buffer).digest("hex");

export type AudioInput = Omit<ManifestRow, "sha256" | "pcmSha256" | "sizeBytes" | "durationSeconds" | "sampleRate" | "channels" | "license"> & {
  file: string;
  license: string;
  read(): Promise<Uint8Array>;
};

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

export async function ingestAudio(
  root: string,
  inputs: AsyncIterable<AudioInput> | Iterable<AudioInput>,
  options: { vorbisArgs?: string[]; progress?: (summary: string) => void } = {},
) {
  const originals = join(root, "originals");
  const objects = join(root, "audio");
  const checkpoints = join(root, "checkpoints");
  for (const dir of [originals, objects, checkpoints]) await mkdir(dir, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(root, ".ingest-"));
  const inspector = new AudioInspector({ audioDir: scratch, inspectRoots: [originals, scratch], spectrograms: false });
  const seenPcm = new Set<string>();
  const seenObjects = new Set<string>();
  const accepted: ManifestRow[] = [];
  const rejected: { file: string; source: string; reason: string }[] = [];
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
        const inspect = async (path: string) => {
          const result = await inspector.inspect({ path, loop: input.loop });
          if (result.technicalStatus !== "pass" || !result.measured) {
            throw new Error(result.findings.map(({ name, reason }) => `${name}: ${reason}`).join("; ")
              || `Inspection ${result.technicalStatus}.`);
          }
          return result.measured;
        };

        const before = await inspect(original);
        const { stdout: pcm } = await exec("ffmpeg", [
          "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", original, "-map", "0:a:0",
          "-c:a", "pcm_f32le", "-f", "f32le", "pipe:1",
        ], { encoding: "buffer", maxBuffer: pcmBufferLimit, timeout: 120_000 });
        const pcmSha256 = createHash("sha256").update(`${before.sampleRate}/${before.channels}/`).update(pcm).digest("hex");
        if (seenPcm.has(pcmSha256)) throw new Error("Duplicate PCM.");
        await exec("ffmpeg", [
          "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", original, "-map", "0:a:0",
          "-map_metadata", "-1", "-c:a", "libvorbis", ...vorbisArgs, encoded,
        ], { timeout: 120_000 });
        const after = await inspect(encoded);
        if (before.sampleRate !== after.sampleRate || before.channels !== after.channels) {
          throw new Error("Transcode changed the sample rate or channel count.");
        }
        for (const band of AUDIO_BAND_NAMES) {
          const drift = bandDrift(before.bands[band], after.bands[band]);
          if (drift > 1.5) throw new Error(`Transcode spectrum ${band} changed by ${drift.toFixed(2)} dB (limit 1.5 dB).`);
        }
        const ogg = await readFile(encoded);
        row = {
          ...metadata, sha256: hash(ogg), pcmSha256, sizeBytes: ogg.length,
          channels: after.channels, sampleRate: after.sampleRate, durationSeconds: after.durationSeconds,
        };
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
      const count = accepted.length + rejected.length;
      if (count % 500 === 0) options.progress?.(`${count} files checked. ${accepted.length} accepted, ${rejected.length} refused.`);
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
    await atomicWrite(join(root, "rejected.jsonl"), jsonl(rejected));
    await atomicWrite(join(root, "manifest.jsonl"), jsonl(accepted));
    return { accepted, rejected };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const command = process.argv[2];
    if (command !== "--all" && command !== "--packs") throw new Error("Usage: ingest.ts --all|--packs");
    const { sourceClips } = await import("./sources.js");
    const packsOnly = command === "--packs";
    const output = packsOnly ? join(AUDIO_LIBRARY_DIR, "pack-ingest") : AUDIO_LIBRARY_DIR;
    const result = await ingestAudio(output, sourceClips(AUDIO_LIBRARY_DIR, packsOnly), { progress: console.log });
    console.log(`Accepted ${result.accepted.length} clips. Refused ${result.rejected.length} clips.`);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
