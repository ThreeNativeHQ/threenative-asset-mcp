import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, openAsBlob } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";

import { BlobReader, SplitDataReader, Uint8ArrayWriter, ZipReader, type FileEntry } from "@zip.js/zip.js";
import { z } from "zod";

import { INSPECT_LIMITS } from "../../src/audio/inspect.js";
import type { AudioInput } from "./ingest.js";

const exec = promisify(execFile);
const FSD = "https://zenodo.org/records/4060432";
const KENNEY = "https://opengameart.org/content/50-rpg-sound-effects";
const TALLBEARD = "https://tallbeard.itch.io/music-loop-bundle";
const FSD_CREDIT = `FSD50K v1.0 by Eduardo Fonseca, Xavier Favory, Jordi Pons, Frederic Font and Xavier Serra. Dataset labels and curation used under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/). Audio transcoded and CC0 subset selected. ${FSD}`;

const FSD_ARCHIVES = {
  "metadata.zip": "b9ea0c829a411c1d42adb9da539ed237",
  "ground_truth.zip": "ca27382c195e37d2269c4c866dd73485",
  "dev_audio.z01": "faa7cf4cc076fc34a44a479a5ed862a3",
  "dev_audio.z02": "8f9b66153e68571164fb1315d00bc7bc",
  "dev_audio.z03": "1196ef47d267a993d30fa98af54b7159",
  "dev_audio.z04": "d088ac4e11ba53daf9f7574c11cccac9",
  "dev_audio.z05": "81356521aa159accd3c35de22da28c7f",
  "dev_audio.zip": "c480d119b8f7a7e32fdb58f3ea4d6c5a",
  "eval_audio.z01": "3090670eaeecc013ca1ff84fe4442aeb",
  "eval_audio.zip": "6fa47636c3a3ad5c7dfeba99f2637982",
};

async function matches(path: string, expected: string): Promise<boolean> {
  const hash = createHash(expected.length === 32 ? "md5" : "sha256");
  try {
    for await (const bytes of createReadStream(path)) hash.update(bytes);
    return hash.digest("hex") === expected;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function download(path: string, expected: string, getUrl: () => Promise<string> | string): Promise<void> {
  if (await matches(path, expected)) return;
  console.log(`Downloading ${basename(path)}`);
  const url = await getUrl();
  const partial = path + ".partial";
  try {
    await exec("curl", [
      "--fail", "--silent", "--show-error", "--location", "--proto", "=https", "--proto-redir", "=https",
      "--retry", "4", "--retry-delay", "3", "--connect-timeout", "30", "--speed-time", "90", "--speed-limit", "1024",
      "--max-filesize", "3300000000", "--continue-at", "-", "--output", partial, url,
    ]);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Partial downloads from an interrupted request will resume on the next run.
    throw new Error(`Download failed for ${basename(path)} (curl exit ${String(code)}).`);
  }
  if (!await matches(partial, expected)) {
    await rm(partial);
    throw new Error(`Checksum mismatch for ${basename(path)}.`);
  }
  await rename(partial, path);
}

async function tallbeardUrl(): Promise<string> {
  const page = await fetch(`${TALLBEARD}/purchase`, { signal: AbortSignal.timeout(30_000) });
  if (!page.ok) throw new Error(`Tallbeard pack page returned HTTP ${page.status}.`);
  const token = /name="csrf_token" value="([^"]+)"/.exec(await page.text())?.[1];
  if (!token) throw new Error("Tallbeard pack page did not return a download token.");
  const cookie = page.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
  // The 2024 Q2 collection has loops that pass the full quality gate. The hash pins the grant and files.
  const response = await fetch(`${TALLBEARD}/file/16957572?source=view_game&as_props=1`, {
    method: "POST",
    headers: { "X-Requested-With": "XMLHttpRequest", cookie },
    body: new URLSearchParams({ csrf_token: token }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Tallbeard pack download returned HTTP ${response.status}.`);
  return z.object({ url: z.url({ protocol: /^https$/ }) }).parse(await response.json()).url;
}

export async function openAudioArchive(paths: string[]) {
  const readers = await Promise.all(paths.map(async (path) => new BlobReader(await openAsBlob(path))));
  const reader = new ZipReader(readers.length === 1 ? readers[0]! : new SplitDataReader(readers), {
    useWebWorkers: false, checkSignature: true,
  });
  try {
    const files = new Map<string, FileEntry>();
    for await (const entry of reader.getEntriesGenerator()) {
      if (entry.directory) continue;
      if (files.has(entry.filename)) throw new Error("Duplicate archive entry.");
      // Archive paths are only lookup keys. Ingest writes to hash-based paths.
      files.set(entry.filename, entry);
    }
    return {
      files,
      close: () => reader.close(),
      async read(file: string) {
        const entry = files.get(file);
        if (!entry) throw new Error(`Missing archive entry ${file}.`);
        if (entry.uncompressedSize > INSPECT_LIMITS.maxBytes || entry.encrypted) {
          throw new Error("Archive entry is too large or encrypted.");
        }
        return entry.getData(new Uint8ArrayWriter());
      },
    };
  } catch (error) {
    await reader.close();
    throw error;
  }
}

const fsdMetadata = z.record(z.string().regex(/^\d+$/), z.object({
  title: z.string(),
  description: z.string(),
  tags: z.array(z.string()),
  license: z.string(),
  uploader: z.string(),
}));

const sources = {
  kenney: { title: "Kenney RPG Sounds", url: KENNEY, author: "Kenney Vleugels", loop: false },
  tallbeard: { title: "Tallbeard Music Loops", url: TALLBEARD, author: "Abstraction", loop: true },
};

async function* packClips(dir: string, source: keyof typeof sources): AsyncGenerator<AudioInput> {
  const pack = sources[source];
  const zip = await openAudioArchive([join(dir, source === "tallbeard" ? "tallbeard-2024-q2.zip" : "kenney.zip")]);
  try {
    const licenseFile = [...zip.files.keys()].find((name) => /^_?license\.txt$/i.test(basename(name)));
    const license = licenseFile ? new TextDecoder().decode(await zip.read(licenseFile)) : "";
    for (const file of zip.files.keys()) {
      if (!/\.(?:ogg|wav|flac)$/i.test(file) || file.startsWith("__MACOSX/")) continue;
      yield {
        file, source, title: basename(file, extname(file)), category: [pack.title],
        description: "", tags: [], loop: pack.loop, sourceUrl: pack.url, author: pack.author,
        attribution: `${pack.title} by ${pack.author} (${pack.url})`,
        license, read: () => zip.read(file),
      };
    }
  } finally {
    await zip.close();
  }
}

export async function* sourceClips(root: string, packsOnly = false): AsyncGenerator<AudioInput> {
  const dir = join(root, "archives");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await download(join(dir, "kenney.zip"), "3ae398ad63e293f9c450bda22d5d81c3af69c74df66fc1400f33c012c0bbc231",
    () => "https://opengameart.org/sites/default/files/RPGsounds_Kenney.zip");
  await download(join(dir, "tallbeard-2024-q2.zip"), "825b696477e62e3efeade024649c459b138144b06afc177148ed2b5553e518bd", tallbeardUrl);
  yield* packClips(dir, "kenney");
  yield* packClips(dir, "tallbeard");
  if (packsOnly) return;

  const fsdPaths = Object.keys(FSD_ARCHIVES).map((file) => `FSD50K.${file}`);
  const downloads = await Promise.allSettled(Object.entries(FSD_ARCHIVES).map(([file, checksum]) => {
    const name = `FSD50K.${file}`;
    return download(join(dir, name), checksum, () => `${FSD}/files/${name}?download=1`);
  }));
  const failures = downloads.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
  if (failures.length) throw new AggregateError(failures, "FSD50K download failed.");
  const metadata = await openAudioArchive([join(dir, "FSD50K.metadata.zip")]);
  try {
    const truth = await openAudioArchive([join(dir, "FSD50K.ground_truth.zip")]);
    try {
      for (const split of ["dev", "eval"]) {
        const info = fsdMetadata.parse(JSON.parse(new TextDecoder().decode(
          await metadata.read(`FSD50K.metadata/${split}_clips_info_FSD50K.json`),
        )));
        const csv = new TextDecoder().decode(await truth.read(`FSD50K.ground_truth/${split}.csv`));
        const categories = new Map<string, string[]>();
        // Only the first two FSD50K columns are used. The labels field is one label or a quoted list.
        for (const line of csv.trim().split(/\r?\n/).slice(1)) {
          const match = /^(\d+),(?:"([^"]+)"|([^,]+)),/.exec(line);
          if (!match) throw new Error(`Invalid FSD50K ${split} label record.`);
          categories.set(match[1]!, (match[2] ?? match[3]!).split(",").map((label) => label.replaceAll("_", " ")));
        }
        const clips = await openAudioArchive(fsdPaths.filter((name) => name.startsWith(`FSD50K.${split}_audio.`)).map((name) => join(dir, name)));
        try {
          for (const [id, clip] of Object.entries(info)) {
            const file = `FSD50K.${split}_audio/${id}.wav`;
            yield {
              file, source: "fsd50k", category: categories.get(id) ?? [], title: clip.title || `Freesound ${id}`,
              description: clip.description.replace(/<[^>]*>/g, " ").trim(),
              tags: clip.tags.filter((tag) => tag.trim()), loop: false,
              sourceUrl: `https://freesound.org/s/${id}/`, author: clip.uploader,
              license: clip.license, attribution: FSD_CREDIT, read: () => clips.read(file),
            };
          }
        } finally {
          await clips.close();
        }
      }
    } finally {
      await truth.close();
    }
  } finally {
    await metadata.close();
  }
}
