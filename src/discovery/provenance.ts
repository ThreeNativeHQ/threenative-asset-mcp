import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { type AssetLicense, checkLicense, identifyLicense, LicenseSchema, restrictedLicense } from "./license.js";
import type { Asset } from "./types.js";

const CC0_URL = "https://creativecommons.org/publicdomain/zero/1.0/";

export const ProjectRootSchema = z.string().trim().min(1).max(4096).optional();
export const LicenseEvidenceSchema = z.object({
  name: z.string().trim().min(1).max(200),
  url: z.url().max(2048).optional(),
  author: z.string().trim().max(500).optional(),
  attribution: z.string().trim().max(2000).optional(),
  sourceUrl: z.url().max(2048).optional(),
}).optional();

const SidecarUrlSchema = z.union([z.literal("unknown"), z.url()]);
const OriginSchema = z.enum(["cc0", "cc-by", "user", "ai-generated", "procedural", "marketplace", "unknown"]);
const CommercialUseSchema = z.enum(["yes", "no", "unknown"]);
const SidecarSchema = z.strictObject({
  schema: z.literal("threenative.license/v1"),
  file: z.string().min(1),
  license: LicenseSchema,
  licenseUrl: SidecarUrlSchema,
  author: z.string().min(1),
  attribution: z.string().min(1),
  source: z.string().min(1),
  sourceUrl: SidecarUrlSchema,
  origin: OriginSchema,
  commercialUse: CommercialUseSchema,
  allowNonCommercial: z.boolean(),
  acquiredAt: z.iso.datetime({ offset: true }),
});

export type Provenance = {
  license: AssetLicense;
  source: string;
  licenseUrl?: string | undefined;
  author?: string | undefined;
  attribution?: string | undefined;
  sourceUrl?: string | undefined;
  origin?: z.infer<typeof OriginSchema> | undefined;
  commercialUse?: z.infer<typeof CommercialUseSchema> | undefined;
  allowNonCommercial?: boolean | undefined;
  acquiredAt?: string | undefined;
};

export function fromAsset(asset: Asset, allowNonCommercial?: boolean): Provenance {
  return {
    license: identifyLicense(asset.license.url, asset.license.name),
    licenseUrl: asset.license.url,
    source: asset.provider,
    origin: asset.provider === "threenative" && asset.nativeId.startsWith("studio-procedural-") ? "procedural" : undefined,
    sourceUrl: asset.sourceUrl,
    author: asset.author,
    attribution: [asset.author && `${asset.title} by ${asset.author}`, asset.apiCredit].filter(Boolean).join(". "),
    commercialUse: asset.license.commercialUse,
    allowNonCommercial,
  };
}

export async function gameRoot(explicit?: string): Promise<string | undefined> {
  if (explicit === undefined && !(await lstat(join(process.cwd(), ".threenative")).catch(() => null))?.isDirectory()) {
    return undefined;
  }
  const root = resolve(explicit ?? process.cwd());
  if (!(await lstat(await realpath(root))).isDirectory()) throw new Error("The project root must be a directory.");
  return root;
}

export async function gameAssets(root: string): Promise<string> {
  const assets = join(await realpath(root), "assets");
  await mkdir(assets, { recursive: true, mode: 0o700 });
  const info = await lstat(assets);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe game asset directory.");
  return assets;
}

export function requireWithin(root: string, file: string): void {
  const path = relative(root, file);
  if (!path || path === ".." || path.startsWith(".." + sep) || isAbsolute(path)) {
    throw new Error("The asset destination must be inside the project root.");
  }
}

export async function requireGameOutput(root: string, output: string): Promise<void> {
  const logicalRelative = relative(root, output);
  const base = logicalRelative === ".." || logicalRelative.startsWith(".." + sep) || isAbsolute(logicalRelative)
    ? await realpath(root)
    : root;
  requireWithin(base, output);
  let current = base;
  for (const component of relative(base, output).split(sep)) {
    current = join(current, component);
    const entry = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!entry) return;
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("Unsafe game asset destination.");
  }
}

async function readSidecar(path: string) {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 32 * 1024) throw new Error("Invalid size or file type.");
      return SidecarSchema.parse(JSON.parse(await handle.readFile("utf8")));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ProvenanceError(`Invalid licence sidecar: ${basename(path)}.`);
  }
}

export class ProvenanceError extends Error {
  readonly code = "ASSET_PROVENANCE_INVALID";
  readonly retryable = false;
}

async function writeSidecar(path: string, sidecar: Record<string, string | boolean>): Promise<void> {
  const temporary = join(dirname(path), `.license-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(sidecar, null, 2)}\n`, { flag: "wx", mode: 0o644 });
    try {
      await link(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await readSidecar(path);
      if (!existing || Object.entries(sidecar).some(([key, value]) =>
        key !== "acquiredAt" && existing[key as keyof typeof existing] !== value)) {
        throw new ProvenanceError(`Conflicting licence sidecar: ${basename(path)}.`);
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

function publicSource(value: string | undefined): string {
  if (!value || value === "unknown") return "unknown";
  const url = new URL(value);
  url.username = "";
  url.password = "";
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (/token|secret|signature|credential|auth|api[_-]?key|^x-amz-/iu.test(key)) url.searchParams.delete(key);
  }
  return url.toString();
}

function oneLine(value: string | undefined): string {
  return value?.replace(/[\u0000-\u001f\u007f]/gu, " ").trim() || "unknown";
}

const creditsUpdates = new Map<string, Promise<void>>();

export async function writeCredits(root: string, lines: readonly string[]): Promise<void> {
  if (!lines.length) return;
  const path = join(await realpath(root), "CREDITS.md");
  const previousUpdate = creditsUpdates.get(path);
  const update = (async () => {
    await previousUpdate?.catch(() => undefined);
    const handle = await open(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error("Invalid CREDITS.md.");
      const existing = await handle.readFile("utf8");
      const recorded = new Set(existing.split(/\r?\n/u));
      const added = [...new Set(lines)].filter((line) => !recorded.has(line));
      if (added.length) {
        const separator = existing && !existing.endsWith("\n") ? "\n" : "";
        await handle.writeFile(`${separator}${added.join("\n")}\n`);
      }
    } finally {
      await handle.close();
    }
  })();
  creditsUpdates.set(path, update);
  try {
    await update;
  } finally {
    if (creditsUpdates.get(path) === update) creditsUpdates.delete(path);
  }
}

export async function writeLicenseSidecars(root: string, files: readonly string[], provenance: Provenance): Promise<string[]> {
  const lines: string[] = [];
  const canonicalRoot = await realpath(root);
  const { license } = provenance;
  const origin = provenance.origin ??
    (license === "cc0" ? "cc0" : license.startsWith("cc-by") ? "cc-by" :
      license === "ai-generated" ? "ai-generated" : "unknown");
  const commercialUse = restrictedLicense(license)
    ? "no"
    : license === "unknown" ? "unknown" : provenance.commercialUse ??
      (["cc0", "cc-by", "cc-by-sa", "mit", "ofl"].includes(license) ? "yes" : "unknown");

  for (const path of files) {
    requireWithin(canonicalRoot, await realpath(path));
    if (!(await lstat(path)).isFile()) throw new Error("Invalid asset for licence sidecar.");
    const sidecar = {
      schema: "threenative.license/v1",
      file: basename(path),
      license,
      licenseUrl: publicSource(provenance.licenseUrl ?? (license === "cc0" ? CC0_URL : undefined)),
      author: oneLine(provenance.author),
      attribution: oneLine(provenance.attribution),
      source: oneLine(provenance.source),
      sourceUrl: publicSource(provenance.sourceUrl),
      origin,
      commercialUse,
      allowNonCommercial: provenance.allowNonCommercial === true,
      acquiredAt: provenance.acquiredAt ?? new Date().toISOString(),
    };
    await writeSidecar(`${path}.license.json`, sidecar);
    const override = sidecar.allowNonCommercial ? " [allowNonCommercial: true]" : "";
    lines.push(`- ${oneLine(sidecar.file)}: ${sidecar.attribution}${override} (${license}, ${sidecar.sourceUrl})`);
  }
  return lines;
}

export async function recordProvenance(root: string, files: readonly string[], provenance: Provenance): Promise<void> {
  await writeCredits(root, await writeLicenseSidecars(root, files, provenance));
}

export async function importedFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await importedFiles(path));
    if (entry.isFile() && entry.name !== "import-report.json" && entry.name !== "CREDITS.md" &&
        !entry.name.endsWith(".license.json")) files.push(path);
  }
  return files;
}

export const LICENSE_DOCUMENT = /^(licen[sc]e|copying|notice|third[-_ ]?party[-_ ]?notices?)(\.[a-z0-9]+)?$/i;

export async function localProvenance(
  path: string,
  source: string,
  allowNonCommercial: boolean | undefined,
  evidence: z.output<typeof LicenseEvidenceSchema>,
): Promise<Provenance> {
  const declared = identifyLicense(evidence?.url, evidence?.name);
  checkLicense(declared, allowNonCommercial);
  const existing = await readSidecar(`${path}.license.json`);
  if (existing && existing.file !== basename(path)) throw new ProvenanceError(`Licence sidecar file mismatch: ${basename(path)}.license.json.`);
  if (existing) checkLicense(existing.license, allowNonCommercial);
  return {
    source: existing?.source ?? source,
    license: existing?.license ?? declared,
    licenseUrl: existing?.licenseUrl ?? evidence?.url,
    sourceUrl: existing?.sourceUrl ?? evidence?.sourceUrl,
    author: existing?.author ?? evidence?.author,
    attribution: existing?.attribution ?? evidence?.attribution,
    origin: existing?.origin ?? "user",
    commercialUse: existing?.commercialUse,
    allowNonCommercial,
  };
}

export function applyLicenseDocuments(provenance: Provenance, documents: string[]): Provenance {
  const documentUrls = documents.flatMap((document) =>
    [...document.matchAll(/https?:\/\/creativecommons\.org\/(?:licenses|publicdomain)\/[a-z0-9.-]+\/\d+(?:\.\d+)?\//giu)]
      .map(([url]) => url),
  );
  const identified = documentUrls.map((url) => identifyLicense(url));
  for (const document of documents) {
    // A restrictive title or clause is evidence. Mentions of editorial work or
    // permission for both commercial and non-commercial use are ordinary prose.
    if (/\beditorial(?:[-\s]+use)?[-\s]+only\b|\bfor[-\s]+editorial[-\s]+use[-\s]+only\b/iu.test(document)) {
      identified.push("editorial");
    } else if (/\b(?:cc[-\s]*)?by[-\s]+nc\b|\battribution[-\s]+non[-\s]?commercial\b|\bnon[-\s]?commercial[-\s]+(?:use[-\s]+)?only\b/iu.test(document)) {
      identified.push("cc-by-nc");
    } else if (/\b(?:cc[-\s]*)?by[-\s]+nd\b|\battribution[-\s]+no[-\s]?derivatives\b|\bno derivatives(?: allowed| permitted)\b/iu.test(document)) {
      identified.push("cc-by-nd");
    } else {
      const title = document.split(/\r?\n/u).find((line) => line.trim());
      const tag = identifyLicense(title);
      if (!restrictedLicense(tag)) identified.push(tag);
    }
  }
  const license = identified.find(restrictedLicense) ??
    (provenance.license === "unknown" ? identified.find((tag) => tag !== "unknown") : provenance.license) ??
    "unknown";
  checkLicense(license, provenance.allowNonCommercial);
  const documentUrl = documentUrls.find((url) => identifyLicense(url) === license);
  return { ...provenance, license, licenseUrl: documentUrl ?? (license === provenance.license ? provenance.licenseUrl : undefined) };
}
