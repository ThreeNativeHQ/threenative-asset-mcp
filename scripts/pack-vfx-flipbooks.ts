import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { repairUnityExr } from "./unity-vfx-exr.js";
import catalog from "../src/unity-labs-vfx/catalog.json" with { type: "json" };

const release = "https://github.com/ThreeNativeHQ/threenative-asset-mcp/releases/download/vfx-flipbooks-v1/";
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
type Entry = { id: string; columns: number; rows: number; frames: number; file: string; sha256: string; ktx2?: { file: string; sha256: string } };

async function main() {
  if (process.argv[2] === "--verify") {
    if (!catalog.length) throw new Error("VFX catalog is empty");
    for (const item of catalog as Entry[]) {
      for (const asset of [item, ...(item.ktx2 ? [item.ktx2] : [])]) {
        const response = await fetch(release + asset.file);
        if (!response.ok) throw new Error(`${asset.file}: HTTP ${response.status}`);
        if (hash(new Uint8Array(await response.arrayBuffer())) !== asset.sha256) throw new Error(`${asset.file}: SHA-256 mismatch`);
        console.log(`${asset.file}: SHA-256 OK`);
      }
    }
    return;
  }
  const [input, output] = process.argv.slice(2);
  if (!input || !output) throw new Error("Usage: tsx scripts/pack-vfx-flipbooks.ts <source-zip-dir> <output-dir> | --verify");
  await mkdir(output, { recursive: true });
  const entries: Entry[] = [];
  const hasToktx = spawnSync("toktx", ["--version"], { stdio: "ignore" }).status === 0;
  const zips = (await readdir(input)).filter((name) => name.endsWith(".zip")).sort();
  if (!zips.length) throw new Error("No source ZIPs found");
  const scratch = await mkdtemp(join(tmpdir(), "unity-vfx-"));
  try {
    for (const zip of zips) {
      const path = resolve(input, zip);
      const names = execFileSync("unzip", ["-Z1", path], { encoding: "utf8" }).trim().split("\n");
      const tga = names.filter((name) => /_\d+x\d+\.tga$/i.test(name));
      if (tga.length !== 1) throw new Error(`${zip}: expected exactly one TGA flipbook`);
      const extraExr = names.filter((name) => /_\d+x\d+\.exr$/i.test(name) && !tga.some((item) => item.slice(0, -4).toLowerCase() === name.slice(0, -4).toLowerCase()));
      for (const name of [...tga, ...extraExr]) {
        const match = /^([a-z0-9-]+)_(\d+)x(\d+)\.(tga|exr)$/i.exec(basename(name));
        if (!match) throw new Error(`Invalid flipbook name: ${name}`);
        const columns = Number(match[2]), rows = Number(match[3]);
        const id = match[1]!.toLowerCase();
        const file = `${id}.webp`;
        if (entries.some((entry) => entry.id === id)) throw new Error(`Duplicate atlas: ${id}`);
        const temp = join(scratch, `${id}.${match[4]!.toLowerCase()}`);
        try {
          const bytes = execFileSync("unzip", ["-p", path, name], { maxBuffer: 100_000_000 });
          await writeFile(temp, match[4]!.toLowerCase() === "exr" ? repairUnityExr(bytes) : bytes);
          execFileSync("magick", [temp, "-colorspace", "sRGB", "-resize", "2048x2048", "-define", "webp:lossless=true", join(output, file)]);
          if (hasToktx) {
            const png = join(scratch, `${id}.png`);
            try {
              execFileSync("magick", [temp, "-colorspace", "sRGB", "-resize", "2048x2048", png]);
              execFileSync("toktx", ["--t2", "--encode", "uastc", "--assign_oetf", "srgb", join(output, `${id}.ktx2`), png]);
            } finally { await rm(png, { force: true }); }
          }
        } finally { await rm(temp, { force: true }); }
        const ktxFile = `${id}.ktx2`;
        entries.push({ id, columns, rows, frames: columns * rows, file, sha256: hash(await readFile(join(output, file))),
          ...(hasToktx ? { ktx2: { file: ktxFile, sha256: hash(await readFile(join(output, ktxFile))) } } : {}),
        });
        console.log(file);
      }
    }
    await writeFile(join(output, "catalog.json"), JSON.stringify(entries, null, 2) + "\n");
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
await main();
