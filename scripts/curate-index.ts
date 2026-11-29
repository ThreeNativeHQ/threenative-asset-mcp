import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import sharp from "sharp";
import { z } from "zod";
// @ts-expect-error gltf-validator ships no declarations.
import { validateBytes } from "gltf-validator";
import {
  ABO_ROOT, ApprovedAbo, aboGlbUrl, Candidate, Hash, Measurements, PIPELINE_VERSION, Verdict,
} from "../src/curation/schema.js";
import { validateGltf } from "../src/discovery/acquisition.js";
import { DirectAssetDownloader, DirectAssetDownloadError } from "../src/download/direct-asset-downloader.js";
import { sizeMeters } from "../src/gltf-size.js";
import { renderTiles } from "../src/unreal/contact-sheet.js";
import { judgeRender } from "../src/unreal/visual-judge.js";

const homeOutput = join(homedir(), "Downloads", "prd-942-abo-curation");
const indexPath = fileURLToPath(new URL("../src/curation/abo.approved.json", import.meta.url));
const views = [[1, 0.75, 1.2], [-1, 0.75, 1.2], [1, 0.6, -1.2], [-1, -0.3, -1.2]] as const;
const batchSize = 5;
const tile = 320;
const maxBytes = 64 * 1024 * 1024;

const Passed = Candidate.extend({ sha256: Hash, measurements: Measurements });
const Rejected = Candidate.extend({ reason: z.string().min(1) });
const Report = z.object({
  pipelineVersion: z.literal(PIPELINE_VERSION),
  passed: z.array(Passed),
  rejected: z.array(Rejected),
});
type Report = z.infer<typeof Report>;
type Candidate = z.infer<typeof Candidate>;
type ListingValue = { language_tag?: string; value: string };

function english(values: ListingValue[] = []): string[] {
  return values.filter((entry) => entry.language_tag?.startsWith("en_"))
    .map((entry) => entry.value.trim()).filter(Boolean);
}

async function metadata(path: string): Promise<string> {
  const url = `${ABO_ROOT}/${path}`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(45_000), redirect: "error" });
    if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
    return gunzipSync(Buffer.from(await response.arrayBuffer())).toString("utf8");
  } catch (error) {
    throw new Error(`${url}: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
}

async function candidates(limit: number): Promise<Candidate[]> {
  const models = new Set((await metadata("3dmodels/metadata/3dmodels.csv.gz")).split("\n").flatMap((line) => {
    const [id, path] = line.split(",");
    return id && aboGlbUrl(id) === `${ABO_ROOT}/3dmodels/original/${path}` ? [id] : [];
  }));
  const office = new Map<string, Candidate>();
  const other = new Map<string, Candidate>();
  const officeLimit = Math.ceil(limit / 2);
  for (let part = 0; part < 16 && (office.size < officeLimit || other.size < limit - officeLimit); part++) {
    for (const line of (await metadata(`listings/metadata/listings_${part}.json.gz`)).split("\n")) {
      if (!line) continue;
      const row = JSON.parse(line);
      const id = row["3dmodel_id"];
      if (!models.has(id) || office.has(id) || other.has(id) ||
          !row.product_type?.some((type: ListingValue) => type.value === "CHAIR")) continue;
      const [title] = english(row.item_name);
      if (!title) continue;
      const subtype = /\b(?:office|desk|task|gaming)\b/iu.test(title) ? "office" : "other";
      const group = subtype === "office" ? office : other;
      group.set(id, Candidate.parse({
        nativeId: id, title: title.slice(0, 500), category: "chair", subtype,
        tags: [...new Set([...english(row.material), ...english(row.color), ...english(row.style)])],
      }));
    }
  }
  const chosenOffice = [...office.values()].slice(0, officeLimit);
  const chosenOther = [...other.values()].slice(0, limit - chosenOffice.length);
  const chosen = [...chosenOffice, ...chosenOther, ...[...office.values()].slice(officeLimit)].slice(0, limit);
  if (chosen.length !== limit) throw new Error(`Official ABO metadata yielded ${chosen.length}/${limit} chairs.`);
  return chosen;
}

async function measure(path: string, candidate: Candidate) {
  const url = aboGlbUrl(candidate.nativeId);
  const file = `${candidate.nativeId}.glb`;
  await validateGltf(dirname(path), [{ id: candidate.nativeId, path: file, role: "main-model", url }]);
  const bytes = await readFile(path);
  const validation = await validateBytes(bytes, { maxIssues: 8 });
  if (validation.issues.numErrors) {
    const errors = validation.issues.messages.filter(({ severity }: { severity: number }) => severity === 0);
    throw new Error(`Invalid glTF: ${errors.map(({ code }: { code: string }) => code).join(", ")}`);
  }
  const root = (await new NodeIO().registerExtensions(ALL_EXTENSIONS).readBinary(bytes)).getRoot();
  const size = await sizeMeters(path);
  if (!size) throw new Error("No measurable default scene.");
  const bounds = candidate.subtype === "office"
    ? { minHeight: 0.55, maxHeight: 1.65, maxWidth: 1.25, maxTriangles: 100_000 }
    : { minHeight: 0.35, maxHeight: 1.65, maxWidth: 1.6, maxTriangles: 80_000 };
  if (size.y < bounds.minHeight || size.y > bounds.maxHeight ||
      Math.min(size.x, size.z) < 0.25 || Math.max(size.x, size.z) > bounds.maxWidth)
    throw new Error(`Bounds outside ${candidate.subtype} chair scale: ${Object.values(size).map((n) => n.toFixed(3)).join(" × ")} m`);
  let triangles = 0;
  const scene = root.getDefaultScene() ?? root.listScenes()[0]!;
  scene.traverse((node) => {
    for (const primitive of node.getMesh()?.listPrimitives() ?? []) {
      const count = primitive.getIndices()?.getCount() ?? primitive.getAttribute("POSITION")?.getCount() ?? 0;
      const mode = primitive.getMode();
      if (mode === 4) triangles += count / 3;
      else if (mode === 5 || mode === 6) triangles += Math.max(0, count - 2);
      else throw new Error(`Unsupported chair primitive mode: ${mode}`);
    }
  });
  if (triangles < 1 || triangles > bounds.maxTriangles)
    throw new Error(`Triangle budget exceeded or empty: ${triangles} (1–${bounds.maxTriangles})`);
  let texturePixels = 0;
  for (const texture of root.listTextures()) {
    const { width, height } = await sharp(texture.getImage()!, { limitInputPixels: 4096 ** 2 }).metadata();
    if (Math.max(width, height) > 4096) throw new Error(`Texture exceeds 4096px: ${width} × ${height}`);
    texturePixels += width * height;
  }
  const maxTexturePixels = (candidate.subtype === "office" ? 4 : 3) * 4096 ** 2;
  if (texturePixels > maxTexturePixels) throw new Error(`Texture budget exceeded: ${texturePixels} > ${maxTexturePixels} texels`);
  return Measurements.parse({ triangles, texturePixels, sizeMeters: size });
}

async function curate(output: string, limit: number): Promise<void> {
  const batch = await candidates(limit);
  await mkdir(output, { recursive: true });
  const report: Report = { pipelineVersion: PIPELINE_VERSION, passed: [], rejected: [] };
  for (let start = 0; start < batch.length; start += batchSize) {
    const directory = await mkdtemp(join(tmpdir(), "abo-curation-"));
    try {
      const downloader = new DirectAssetDownloader({ downloadDir: directory, maxDownloadBytes: maxBytes, downloadTimeoutMs: 90_000 });
      const ready = new Map<string, { path: string; record: z.infer<typeof Passed> }>();
      const rows = batch.slice(start, start + batchSize);
      for (const candidate of rows) {
        const url = aboGlbUrl(candidate.nativeId);
        const download = await downloader.download({
          provider: "abo", url, fileName: `${candidate.nativeId}.glb`, identity: candidate.nativeId,
        }).catch((error: unknown) => {
          if (error instanceof DirectAssetDownloadError && error.code === "ASSET_DOWNLOAD_TOO_LARGE") {
            report.rejected.push({ ...candidate, reason: error.message });
            return undefined;
          }
          throw new Error(`${url}: ${error instanceof Error ? error.message : error}`, { cause: error });
        });
        if (!download) continue;
        try {
          const measurements = await measure(download.path, candidate);
          ready.set(candidate.nativeId, {
            path: download.path, record: { ...candidate, sha256: download.sha256, measurements },
          });
        } catch (error) {
          report.rejected.push({ ...candidate, reason: error instanceof Error ? error.message : String(error) });
        }
      }

      const captions: string[] = [];
      const panels: Parameters<ReturnType<typeof sharp>["composite"]>[0] = [];
      for (const [row, candidate] of rows.entries()) {
        const top = row * (tile + 32);
        const entry = ready.get(candidate.nativeId);
        if (entry) {
          const render = () => renderTiles({
            glbPaths: views.map(() => entry.path),
            neutralViewDirections: views,
            tile,
            sampling: views.map(() => undefined),
          });
          // Limit a browser to one model so a batch cannot retain several models' decoded textures.
          const rendered = await render().catch((error: unknown) => {
            if (!(error instanceof Error) || !/page crashed|has been closed/i.test(error.message)) throw error;
            console.warn(`${candidate.nativeId}: ${error.message}. Retrying in a fresh browser.`);
            return render();
          });
          const failures: string[] = [];
          for (const [view, image] of rendered.tiles.entries()) {
            const judged = judgeRender(image);
            if (!rendered.rendered[view] || judged.stats.coverage < 0.002)
              failures.push(`view ${view + 1}: ${rendered.failures?.[view] || judged.reasons.join(", ") || "render failed"}`);
            panels.push({
              input: Buffer.from(image.data), raw: { width: tile, height: tile, channels: 4 },
              top, left: view * tile,
            });
          }
          const { record } = entry;
          if (failures.length) report.rejected.push({ ...record, reason: failures.join("; ") });
          else report.passed.push(record);
        }
        const status = report.rejected.some(({ nativeId }) => nativeId === candidate.nativeId) ? "deterministic rejection (see checks.json)" : candidate.subtype;
        captions.push(`<text x="8" y="${top + tile + 22}" fill="white" font-size="18">${candidate.nativeId} · ${status}</text>`);
      }
      const width = tile * views.length;
      const height = rows.length * (tile + 32);
      panels.push({ input: Buffer.from(`<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">${captions.join("")}</svg>`) });
      const path = join(output, `chairs-${String(start / batchSize + 1).padStart(2, "0")}.jpg`);
      await sharp({ create: { width, height, channels: 3, background: "#202020" } }).composite(panels).jpeg({ quality: 91 }).toFile(path);
      console.log(`${start + rows.length}/${limit}: ${path}`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  await writeJson(join(output, "checks.json"), Report.parse(report));
  await writeJson(join(output, "verdicts.template.json"), Object.fromEntries(
    report.passed.map(({ nativeId }) => [nativeId, { quality: null, branding: null, defects: [] }]),
  ));
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2) + "\n");
}

async function finalize(output: string): Promise<void> {
  const checks = Report.parse(JSON.parse(await readFile(join(output, "checks.json"), "utf8")));
  const verdicts = z.record(z.string(), Verdict).parse(JSON.parse(await readFile(join(output, "verdicts.json"), "utf8")));
  const checkedIds = new Set(checks.passed.map(({ nativeId }) => nativeId));
  if (Object.keys(verdicts).length !== checkedIds.size ||
      Object.keys(verdicts).some((id) => !checkedIds.has(id)))
    throw new Error("Verdicts must cover each deterministic pass exactly once.");
  const reviewed = checks.passed.map((row) => ({
    ...row, pipelineVersion: PIPELINE_VERSION, verdict: Verdict.parse(verdicts[row.nativeId]),
  }));
  const approved = ApprovedAbo.parse(reviewed.filter(({ verdict }) => verdict.quality >= 4 && !verdict.branding));
  const rejected = [
    ...checks.rejected,
    ...reviewed.filter(({ verdict }) => verdict.quality < 4 || verdict.branding)
      .map((row) => ({ ...row, reason: row.verdict.branding ? "Visible branding" : "Quality below 4" })),
  ];
  await writeJson(join(output, "rejected.json"), rejected);
  const staging = await mkdtemp(join(dirname(indexPath), ".abo-index-"));
  try {
    const next = join(staging, "abo.approved.json");
    await writeJson(next, approved);
    await rename(next, indexPath);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  console.log(`Reviewed ${approved.length + rejected.length} chairs: ${approved.length} approved, ${rejected.length} rejected.`);
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    category: { type: "string", default: "chair" },
    limit: { type: "string", default: "50" },
    output: { type: "string", default: homeOutput },
  },
});
const [provider, action] = positionals;
const limit = Number(values.limit);
if (provider !== "abo" || (action !== undefined && action !== "finalize") || positionals.length > 2 ||
    values.category !== "chair" || !Number.isSafeInteger(limit) || limit < 1 || limit > 50)
  throw new Error("Usage: curate-index.ts abo [finalize] [--category chair] [--limit 1–50] [--output DIR]");

if (action === "finalize") await finalize(values.output);
else await curate(values.output, limit);
