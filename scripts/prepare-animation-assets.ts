import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { NodeIO } from "@gltf-transform/core";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader, type FileEntry } from "@zip.js/zip.js";

import { buildAnimationCatalog, KAYKIT_SOURCE, type RigLibrarySkeleton } from "../src/rig/catalog.js";
import pinnedCatalog from "../src/rig/animation-catalog.json" with { type: "json" };
import { buildDonorGlb } from "../src/rig/donor.js";
import {
  inspectGltfDocument,
  RIG_LIMITS,
  sha256,
} from "../src/rig/inspect.js";

interface LibraryArgument {
  id: string;
  archivePath: string;
  sourceUrl: string;
  archiveSha256?: string;
}

interface CatalogClip {
  id: string;
  library: string;
  name: string;
  variant: "in_place" | "root_motion";
  skeleton: RigLibrarySkeleton;
  entry: string;
  entrySha256: string;
  channels: number;
  durationSeconds: number | null;
  calibration: boolean;
  donor: { url: string; sha256: string; bytes: number; joints: number };
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_");
}

async function withStrafeTravel(io: NodeIO, bytes: Uint8Array, distance: number): Promise<Uint8Array> {
  const document = await io.readBinary(bytes);
  const animation = document.getRoot().listAnimations()[0]!;
  const channel = animation.listChannels().find((entry) =>
    entry.getTargetPath() === "translation" && entry.getTargetNode()?.getName() === "root",
  );
  const sampler = channel?.getSampler();
  const output = sampler?.getOutput();
  const values = output?.getArray();
  if (!sampler || !output || sampler.getInterpolation() !== "LINEAR" ||
      sampler.getInput()?.getCount() !== 2 || values?.length !== 6 ||
      !values.every((value) => value === 0)) {
    throw new Error(`${animation.getName()}: expected the pinned in-place root translation.`);
  }
  const travel = document.createAccessor("derived-strafe-root-translation")
    .setType("VEC3")
    .setBuffer(output.getBuffer())
    .setArray(new Float32Array([0, 0, 0, distance, 0, 0]));
  sampler.setOutput(travel);
  if (output.listParents().every((parent) => parent === document.getRoot())) output.dispose();
  return io.writeBinary(document);
}

async function readArchiveGlbs(
  library: LibraryArgument,
): Promise<{ archiveBytes: Uint8Array; entries: Array<{ path: string; bytes: Uint8Array }> }> {
  const archiveBytes = new Uint8Array(await readFile(library.archivePath));
  if (library.archiveSha256 && sha256(archiveBytes) !== library.archiveSha256)
    throw new Error(`${library.id}: expected source archive SHA-256 ${library.archiveSha256}.`);
  const reader = new ZipReader(new Uint8ArrayReader(archiveBytes), { strictness: "strict" });
  try {
    const all = await reader.getEntries();
    const entries: Array<{ path: string; bytes: Uint8Array }> = [];
    for (const entry of all as FileEntry[]) {
      if (entry.directory || !entry.filename.toLowerCase().endsWith(".glb")) continue;
      if (library.id === KAYKIT_SOURCE.id &&
          !/\/Animations\/gltf\/Rig_Medium\/Rig_Medium_[^/]+\.glb$/.test(entry.filename)) continue;
      entries.push({
        path: entry.filename,
        bytes: await entry.getData(new Uint8ArrayWriter()),
      });
    }
    return { archiveBytes, entries };
  } finally {
    await reader.close();
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      ual1: { type: "string" },
      ual2: { type: "string" },
      kaykit: { type: "string" },
      out: { type: "string" },
      "base-url": { type: "string" },
    },
  });
  const outputDir = values.out;
  const baseUrl = values["base-url"];
  if (!outputDir || !baseUrl) {
    throw new Error("Usage: prepare-animation-assets --out <dir> --base-url <release-url> [--ual1 <zip>] [--ual2 <zip>] [--kaykit <zip>]");
  }

  const libraries: LibraryArgument[] = [];
  if (values.ual1) {
    libraries.push({
      id: "ual1",
      archivePath: values.ual1,
      sourceUrl: "https://quaternius.itch.io/universal-animation-library",
    });
  }
  if (values.ual2) {
    libraries.push({
      id: "ual2",
      archivePath: values.ual2,
      sourceUrl: "https://quaternius.itch.io/universal-animation-library-2",
    });
  }
  if (values.kaykit) {
    libraries.push({
      id: KAYKIT_SOURCE.id,
      archivePath: values.kaykit,
      sourceUrl: KAYKIT_SOURCE.sourceUrl,
      archiveSha256: KAYKIT_SOURCE.sha256,
    });
  }
  if (libraries.length === 0) {
    throw new Error("At least one of --ual1, --ual2 or --kaykit is required.");
  }

  const io = new NodeIO();
  const clips: CatalogClip[] = [];
  const librarySummaries: Array<{
    id: string;
    sourceUrl: string;
    archiveSha256: string;
  }> = [];
  const exporterVersion = (
    JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as {
      version: string;
    }
  ).version;

  for (const library of libraries) {
    const { archiveBytes, entries } = await readArchiveGlbs(library);
    const archiveSha256 = sha256(archiveBytes);
    librarySummaries.push({
      id: library.id,
      sourceUrl: library.sourceUrl,
      archiveSha256,
    });
    for (const entry of entries) {
      const document = await io.readBinary(entry.bytes);
      const report = inspectGltfDocument(document, RIG_LIMITS);
      if (report.animations.length === 0) continue;
      const variant = /_rm\.glb$/i.test(entry.path) ? "root_motion" : "in_place";
      const entrySha256 = sha256(entry.bytes);
      const descriptors = buildAnimationCatalog({
        libraryId: library.id, variant, entryPath: entry.path, entrySha256, animations: report.animations,
      });
      for (const [index, clip] of descriptors.entries()) {
        const kaykit = library.id === KAYKIT_SOURCE.id;
        // The same T-pose appears in all eight files. Keep General as the calibration source.
        if (kaykit && clip.calibration && !entry.path.endsWith("/Rig_Medium_General.glb")) continue;
        const donor = await buildDonorGlb(entry.bytes, report.animations[index]!.index, io);
        if (kaykit && donor.joints !== 23) throw new Error(`${clip.name}: expected 23 Rig_Medium joints.`);
        const fileName = `${library.id}__${variant}__${sanitize(clip.name)}.glb`;
        const outputPath = join(outputDir, fileName);
        await mkdir(dirname(outputPath), { recursive: true });
        await writeFile(outputPath, donor.bytes);

        const reloaded = await io.readBinary(donor.bytes);
        const reloadedJoints = reloaded
          .getRoot()
          .listSkins()
          .reduce((sum, skin) => sum + skin.listJoints().length, 0);
        if (reloadedJoints !== donor.joints) {
          throw new Error(`${fileName}: donor joints ${reloadedJoints} != ${donor.joints}.`);
        }
        if (reloaded.getRoot().listAnimations().length !== 1) {
          throw new Error(`${fileName}: donor must carry exactly one animation.`);
        }
        if (reloaded.getRoot().listSkins()[0]?.getInverseBindMatrices() === null) {
          throw new Error(`${fileName}: donor lost its inverse-bind matrices.`);
        }

        clips.push({
          ...clip,
          skeleton: kaykit ? "kaykit-rig-medium" : "ual",
          donor: {
            url: `${baseUrl.replace(/\/$/, "")}/${fileName}`,
            sha256: sha256(donor.bytes),
            bytes: donor.bytes.byteLength,
            joints: donor.joints,
          },
        });
        if (kaykit && /^(Running_Strafe_Left|Running_Strafe_Right)$/.test(clip.name)) {
          // Opposite-foot travel measured over one 0.8 s cycle gives about 0.68 m along X.
          const distance = clip.name.endsWith("_Left") ? 0.68 : -0.68;
          const bytes = await withStrafeTravel(io, donor.bytes, distance);
          const name = `kaykit__root_motion__${sanitize(clip.name)}.glb`;
          await writeFile(join(outputDir, name), bytes);
          clips.push({
            ...clips.at(-1)!,
            variant: "root_motion",
            donor: {
              url: `${baseUrl.replace(/\/$/, "")}/${name}`,
              sha256: sha256(bytes),
              bytes: bytes.byteLength,
              joints: donor.joints,
            },
          });
        }
      }
    }
  }

  clips.sort((left, right) => left.id.localeCompare(right.id) || left.variant.localeCompare(right.variant));
  const selected = new Set(libraries.map((library) => library.id));
  const retainedClips = values.kaykit
    ? pinnedCatalog.clips.filter((clip) => !selected.has(clip.library)).map(
        (clip) => ({ ...clip, skeleton: "ual" as const }),
      )
    : [];
  const allClips = [...retainedClips, ...clips];
  const keys = new Set(allClips.map((clip) => `${clip.id}/${clip.variant}`));
  if (keys.size !== allClips.length) throw new Error("Duplicate pinned clip ID/variant.");
  const catalog = {
    exporterVersion,
    generatedBy: "scripts/prepare-animation-assets.ts",
    libraries: [
      ...(values.kaykit ? pinnedCatalog.libraries.filter((library) => !selected.has(library.id)) : []),
      ...librarySummaries,
    ],
    clips: allClips,
    donorBytes: allClips.reduce((sum, clip) => sum + clip.donor.bytes, 0),
  };
  await writeFile(join(outputDir, "animation-catalog.json"), `${JSON.stringify(catalog)}\n`);

  console.log(
    `Prepared ${clips.length} donor GLBs (${clips.reduce((sum, clip) => sum + clip.donor.bytes, 0)} bytes) from ${libraries.length} libraries.`,
  );
  console.log(`Catalog: ${join(outputDir, "animation-catalog.json")}`);
}

await main();
