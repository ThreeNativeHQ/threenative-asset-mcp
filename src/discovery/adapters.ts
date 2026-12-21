import approvedAbo from "../curation/abo.approved.json" with { type: "json" };
import { ABO_ROOT, ApprovedAbo, aboGlbUrl } from "../curation/schema.js";
import { AmbientCgClient, type AmbientCgAsset } from "../ambientcg/client.js";
import { ITCH_PACKS } from "../itch/catalog.js";
import unityVfx from "../unity-labs-vfx/catalog.json" with { type: "json" };
import { KenneyClient, type KenneyDetail, type KenneyEntry } from "../kenney/client.js";
import catalog from "../procedural/catalog.json" with { type: "json" };
import { PolyHavenClient, type PolyHavenAsset, type PolyHavenFile } from "../polyhaven/client.js";
import {
  PolyforkClient,
  parsePolyforkIdOrUrl,
  type PolyforkAsset,
  type PolyforkDetail,
} from "../polyfork/client.js";
import { POLYFORK_TERMS, polyforkLicense } from "../polyfork/license.js";
import { PINNED_CLIPS, RIG_CATALOG_SOURCES, type PinnedCatalogClip } from "../rig/catalog.js";
import { SketchfabClient, type SketchfabModel } from "../sketchfab/client.js";
import { SmithsonianClient, type SmithsonianFile } from "../smithsonian/client.js";
import { OPENEMBER_PRESETS, type OpenEmberPreset } from "../openember/openember.js";
import { threenativeAdapter } from "../threenative/adapter.js";
import type { ThreeNativeCatalogClient } from "../threenative/client.js";
import { AcquisitionError, safeRelativePath } from "./acquisition.js";
import {
  assetId,
  AssetSchema,
  CLOSE_MATCH_LIMIT,
  WORD,
  type Asset,
  type AssetAdapter,
  type AssetCloseMatch,
  type AssetDetail,
  type AssetFile,
  type Selection,
} from "./types.js";

const CC0: Asset["license"] = {
  name: "CC0 1.0",
  url: "https://creativecommons.org/publicdomain/zero/1.0/",
  evidence: "Provider supplies this asset under CC0.",
  commercialUse: "yes",
  attributionRequired: "no",
};
const UNKNOWN: Asset["license"] = {
  name: "Unknown item rights",
  evidence: "No item-specific license permission is available in this provider response.",
  commercialUse: "unknown",
  attributionRequired: "unknown",
};
const typeOf = (type: PolyHavenAsset["type"]): Asset["type"] =>
  type === "models" ? "3d-model" : type === "hdris" ? "hdri" : "texture";

function base(
  provider: string,
  nativeId: string,
  sourceUrl: string,
  title: string,
  type: Asset["type"],
  extra: Partial<Asset>,
): Asset {
  return AssetSchema.parse({
    assetId: assetId(provider, nativeId),
    provider,
    nativeId,
    sourceUrl,
    title,
    type,
    itemKind: "asset",
    free: "unknown",
    license: UNKNOWN,
    downloadStatus: "unknown",
    downloadReason: "Current download capability is unconfirmed.",
    canDownloadNow: false,
    providerRank: 0,
    rankingFactors: [],
    ...extra,
  });
}
function ranked(items: Asset[]): Asset[] {
  return items.map((item, providerRank) => ({ ...item, providerRank }));
}
/** Text splits on anything that is not a letter or a digit, so "two-car" is two words. */
/** A candidate sharing at least half the query words is a suggestion, never a result (PRD-063). */
const CLOSE_FLOOR = 0.5;

/** The query splits on the same rule as the fields, so the slug `cul-de-sac` is still one search. */
const queryWords = (query: string): string[] => [
  ...new Set(query.toLowerCase().split(WORD).filter(Boolean)),
];

/**
 * Every query word appears somewhere in the fields, as a substring. This is the rule `wordMatch()`
 * replaced, kept for the one remote provider a word rule cannot serve: Poly Haven names its assets
 * `cobblestone_floor_08`, so "stone" belongs to it as a substring and never as a word. PRD-063's
 * Non-Goal leaves remote providers on their own matching, so this stays exactly as it was.
 */
function everyWordAppears(query: string, fields: string[]): boolean {
  const text = fields.join(" ").toLowerCase();
  return query
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => text.includes(word));
}

/**
 * The fraction of query words that appear in the fields as a whole word or a word prefix, so `car`
 * finds `car` and `cars` and never `scarf`. 1 is a full match, whatever the word order; below 1 the
 * candidate is a suggestion. Word overlap replaced stored synonyms as the match rule (PRD-063),
 * because a synonym table answers one phrase and still answers nothing for the next one.
 */
function wordMatch(
  query: string,
  fields: string[],
): { score: number; matchedWords: string[]; missingWords: string[] } {
  const words = queryWords(query);
  const tokens = fields.join(" ").toLowerCase().split(WORD).filter(Boolean);
  const matchedWords = words.filter((word) => tokens.some((token) => token.startsWith(word)));
  return {
    score: words.length === 0 ? 0 : matchedWords.length / words.length,
    matchedWords,
    missingWords: words.filter((word) => !matchedWords.includes(word)),
  };
}
function nativeId(id: string): void {
  if (!/^[a-z0-9][a-z0-9_-]{0,199}$/i.test(id))
    throw new Error("Invalid provider-native asset ID.");
}
function unavailable(
  asset: Asset,
  alternatives: string[],
  explanation: string,
  termsText = asset.license.evidence,
): AssetDetail {
  return {
    asset: {
      ...asset,
      canDownloadNow: false,
      downloadStatus: asset.downloadStatus === "direct" ? "unsupported" : asset.downloadStatus,
      downloadReason: explanation,
    },
    files: [],
    selectedVariant: "none",
    selectionExplanation: explanation,
    alternatives,
    termsText,
  };
}

const PROCEDURAL_PACKAGE = catalog.package;
type ProceduralElement = (typeof catalog.elements)[number] & { alias?: string };
const proceduralAsset = (e: ProceduralElement): Asset => {
  const install = `npm i -D ${PROCEDURAL_PACKAGE}`;
  return base(
    "procedural",
    `${e.kind}-${e.id}`,
    `https://www.npmjs.com/package/${PROCEDURAL_PACKAGE}`,
    `${e.name} (${e.kind}${e.alias ? `, ${e.alias}` : ""})`,
    "3d-model",
    {
      free: "yes",
      license: {
        name: "MIT generator, CC0 scans",
        evidence: `Generated GLB; the generators are MIT and the vendored textures are CC0 Poly Haven scans (${PROCEDURAL_PACKAGE} ${catalog.version}).`,
        commercialUse: "yes",
        attributionRequired: "no",
      },
      author: "ThreeNative",
      downloadStatus: "manual",
      downloadReason: `Not a file download. Run \`${install}\`, then this call in a script: ${e.bake}`.slice(0, 1000),
      bakeCall: e.bake,
      rankingFactors: ["bake-first procedural asset"],
    },
  );
};
const proceduralWords = (e: ProceduralElement) =>
  [e.id, e.name, e.latin ?? "", e.kind, e.category ?? "", e.alias ?? "", ...e.biomes];
/**
 * The normalized form two names are compared in, so ids and queries agree on punctuation.
 */
const nameKey = (value: string): string => queryWords(value).join(" ");
/**
 * True when the element's own catalog id *is* the query, not merely covered by it. `civic-decals`
 * must answer with that element and not its whole family, while `road` must stay in catalog order:
 * a prefix rule promoted `road-grime` over `curve`, and a name rule promoted a "Joshua tree".
 */
const namedExactly = (e: ProceduralElement, key: string): boolean => nameKey(e.id) === key;

/**
 * Close rows for one procedural query (PRD-063). A direct hit shares at least half the query words;
 * the rows rank by score, then by the category that produced the most of them. That category's
 * remaining members then join, ranked at the category's own best score rather than at a score of
 * their own: a sibling shares no query word, so the category is the whole evidence for it.
 *
 * Two consequences the shape is built for. "muscle car" reaches the sedan and the kart parked beside
 * the coupe it matched, and the saguaro (latin *Carnegiea*) drops off the cap of five. And a 3-of-4
 * direct hit still outranks a 2-of-4 sibling set, because inheriting a category's rank can only
 * ever tie it, never beat a better row.
 */
function proceduralCloseItems(
  scored: readonly (ReturnType<typeof wordMatch> & { element: ProceduralElement })[],
): AssetCloseMatch[] {
  const taken = new Set(scored.filter((entry) => entry.score === 1).map((entry) => entry.element.id));
  const rows = scored
    .filter((entry) => entry.score >= CLOSE_FLOOR && entry.score < 1)
    .map((entry) => ({ ...entry }));
  for (const entry of rows) taken.add(entry.element.id);
  const counts = new Map<string, number>();
  for (const { element } of rows)
    if (element.category !== undefined)
      counts.set(element.category, (counts.get(element.category) ?? 0) + 1);
  const [winner] =
    [...counts].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))[0] ?? [];
  if (winner !== undefined) {
    // The weakest member that earned the category its win, not its best: a member with no matched
    // word must never outrank a direct hit that shares one, and inheriting the best would do exactly
    // that whenever the winning category holds one strong row and many weak siblings.
    const rank = Math.min(...rows.filter((e) => e.element.category === winner).map((e) => e.score));
    for (const entry of scored)
      if (entry.element.category === winner && !taken.has(entry.element.id)) {
        taken.add(entry.element.id);
        // A sibling keeps its own matched/missing words, so one that really did share a query word
        // says so instead of reporting no overlap at all.
        rows.push({ ...entry, score: rank });
      }
  }
  return rows
    .sort(
      (left, right) =>
        right.score - left.score ||
        Number(left.element.category !== winner) - Number(right.element.category !== winner),
    )
    .slice(0, CLOSE_MATCH_LIMIT)
    .map(({ element, matchedWords, missingWords }) => ({
      asset: proceduralAsset(element),
      matchedWords,
      missingWords,
    }));
}

function polyAsset(item: PolyHavenAsset): Asset {
  return base(
    "polyhaven",
    item.id,
    `https://polyhaven.com/a/${encodeURIComponent(item.id)}`,
    item.name,
    typeOf(item.type),
    {
      free: "yes",
      license: CC0,
      author: Object.keys(item.authors).join(", ").slice(0, 2000),
      apiCredit: "Powered by Poly Haven",
      ...(item.thumbnailUrl ? { thumbnailUrl: item.thumbnailUrl } : {}),
      downloadStatus: "unknown",
      canDownloadNow: false,
      downloadReason:
        "CC0 terms are known; this search candidate's supported files have not yet been checked. asset_get performs that check.",
      rankingFactors: ["known CC0 terms"],
    },
  );
}
function relativePath(path: string): string {
  if (path.split("/").length > 12)
    throw new Error("Provider file path exceeds the dependency depth limit.");
  return safeRelativePath(path);
}
function filename(url: string): string {
  return relativePath(decodeURIComponent(new URL(url).pathname.split("/").at(-1) ?? ""));
}
function extension(url: string): string {
  return filename(url).split(".").at(-1)!.toLowerCase();
}
function resolution(file: PolyHavenFile): string | undefined {
  return file.path
    .split("/")
    .find((part) => /^\d+(?:\.\d+)?k$/i.test(part))
    ?.toLowerCase();
}
function closest(values: string[], preference = "2k"): string | undefined {
  const target = Number.parseFloat(preference);
  return [...new Set(values)].sort(
    (a, b) =>
      Math.abs(Number.parseFloat(a) - target) - Math.abs(Number.parseFloat(b) - target) ||
      Number.parseFloat(a) - Number.parseFloat(b) ||
      a.localeCompare(b),
  )[0];
}
function validatePaths(files: AssetFile[]): void {
  const paths = new Set<string>();
  if (files.length > 128) throw new Error("Provider file plan exceeds the file count limit.");
  for (const file of files) {
    const path = relativePath(file.path).toLowerCase();
    if (
      paths.has(path) ||
      [...paths].some(
        (existing) => existing.startsWith(`${path}/`) || path.startsWith(`${existing}/`),
      )
    )
      throw new Error("Provider file plan contains colliding paths.");
    paths.add(path);
  }
}
function polySelection(asset: Asset, files: PolyHavenFile[], selection: Selection): AssetDetail {
  asset = { ...asset, downloadStatus: "unsupported" };
  const roots = files.filter((file) => !file.dependencyOf);
  const alternatives = [
    ...new Set(roots.map((file) => `${extension(file.url)}/${resolution(file) ?? "original"}`)),
  ].sort();
  let format = selection.format?.toLowerCase().replace(/^\./, "");
  if (format === "jpeg") format = "jpg";
  if (!format)
    format = (
      asset.type === "3d-model"
        ? ["glb", "gltf"]
        : asset.type === "hdri"
          ? ["hdr", "exr"]
          : ["png", "jpg", "exr"]
    ).find((entry) => roots.some((file) => extension(file.url) === entry));
  if (!format)
    return unavailable(asset, alternatives, "No supported original source variant is available.");
  let selected = roots.filter((file) => extension(file.url) === format);
  const resolutions = selected.flatMap((file) => (resolution(file) ? [resolution(file)!] : []));
  const selectedResolution = closest(resolutions, selection.resolution);
  if (
    selection.resolution &&
    resolutions.length &&
    !resolutions.includes(selection.resolution.toLowerCase())
  )
    return unavailable(
      asset,
      alternatives,
      "The requested resolution is unavailable; choose an explicit alternative.",
    );
  selected = selected.filter(
    (file) => !resolution(file) || resolution(file) === selectedResolution,
  );
  if (selection.mapRoles?.length) {
    selected = selected.filter((file) =>
      selection.mapRoles!.some(
        (role) => file.path.split("/")[0]?.toLowerCase() === role.toLowerCase(),
      ),
    );
    if (
      selection.mapRoles.some(
        (role) =>
          !selected.some((file) => file.path.split("/")[0]?.toLowerCase() === role.toLowerCase()),
      )
    )
      return unavailable(
        asset,
        alternatives,
        "At least one explicitly requested map role is unavailable; no partial map set was selected.",
      );
  }
  if (asset.type !== "texture")
    selected = selected
      .sort(
        (a, b) =>
          Number(files.some((file) => file.dependencyOf === b.path)) -
            Number(files.some((file) => file.dependencyOf === a.path)) ||
          a.path.localeCompare(b.path),
      )
      .slice(0, 1);
  if (selected.length === 0)
    return unavailable(
      asset,
      alternatives,
      "The requested format or map roles are unavailable; choose an explicit alternative.",
    );
  const planned: AssetFile[] = [];
  for (const root of selected) {
    const role =
      asset.type === "3d-model"
        ? "main-model"
        : asset.type === "hdri"
          ? "environment"
          : (root.path.split("/")[0] ?? "material");
    planned.push({
      id: root.path,
      path: filename(root.url),
      url: root.url,
      role,
      sizeBytes: root.sizeBytes,
      md5: root.md5,
      ...(asset.type === "texture"
        ? {
            metadata: {
              providerMapRole: role,
              colorSpace: "unknown",
              channel: "unknown",
              normalConvention: "unknown",
            },
          }
        : {}),
    });
    for (const child of files.filter((file) => file.dependencyOf === root.path)) {
      if (!child.relativePath) throw new Error("Provider companion is missing its relative path.");
      planned.push({
        id: child.path,
        path: relativePath(child.relativePath),
        url: child.url,
        role: extension(child.url) === "bin" ? "buffer" : "texture",
        sizeBytes: child.sizeBytes,
        md5: child.md5,
        dependencyOf: root.path,
      });
    }
  }
  validatePaths(planned);
  return {
    asset: {
      ...asset,
      downloadStatus: "direct",
      canDownloadNow: true,
      downloadReason:
        "Selected original files and required companions passed provider metadata checks; acquisition validates the payload before publication.",
    },
    files: planned,
    selectedVariant: `${format}/${selectedResolution ?? "original"}`,
    selectionExplanation: selection.format
      ? "Selected the explicitly requested source format and preserved required companion files."
      : `Preferred ${format.toUpperCase()} original files, then the resolution closest to ${selection.resolution ?? "2k"}; preserved required companions.`,
    alternatives,
    termsText:
      "CC0 1.0 asset license. Poly Haven API requires visible service credit: Powered by Poly Haven.",
  };
}

const AMBIENT_TYPES = ["3d-model", "material", "hdri"];
const AMBIENT_FORMATS = ["zip", "glb", "hdr", "exr", "png", "jpg"];
function ambientAsset(item: AmbientCgAsset): Asset {
  const type: Asset["type"] =
    item.type === "3d-model" ? "3d-model" : item.type === "hdri" ? "hdri" : "texture";
  const supported = item.downloads.some((file) =>
    AMBIENT_FORMATS.includes(file.extension.toLowerCase()),
  );
  return base(
    "ambientcg",
    item.id,
    `https://ambientcg.com/a/${encodeURIComponent(item.id)}`,
    item.title,
    type,
    {
      free: "yes",
      license: CC0,
      ...(item.thumbnailUrl ? { thumbnailUrl: item.thumbnailUrl } : {}),
      downloadStatus: supported ? "direct" : "unsupported",
      canDownloadNow: supported,
      downloadReason: supported
        ? "An official CC0 original download variant is present; archives require extraction by the caller."
        : "No supported original download variant was supplied by the item API.",
      rankingFactors: ["known CC0 terms", ...(supported ? ["original download"] : [])],
    },
  );
}
function smithsonianAsset(item: SmithsonianFile): Asset {
  return base(
    "smithsonian",
    item.modelId,
    `https://3d.si.edu/object/3d/${encodeURIComponent(item.modelId)}`,
    item.title,
    "3d-model",
    {
      downloadStatus: "manual",
      downloadReason:
        "The file API does not establish this item's rights; verify its item rights through the specialized Smithsonian tools.",
      rankingFactors: ["item rights require verification"],
    },
  );
}
function sketchfabAsset(item: SketchfabModel): Asset {
  const slug = item.license?.slug?.toLowerCase();
  const recognized = ["by", "by-sa", "by-nd", "by-nc", "by-nc-sa", "by-nc-nd", "cc0"].includes(
    slug ?? "",
  );
  const license: Asset["license"] = item.license
    ? {
        name: item.license.label,
        ...(item.license.url ? { url: item.license.url } : {}),
        evidence:
          `Item API license: ${item.license.label}. ${item.license.requirements ?? ""}`.slice(
            0,
            2000,
          ),
        commercialUse: recognized ? (slug!.includes("nc") ? "no" : "yes") : "unknown",
        attributionRequired: recognized ? (slug === "cc0" ? "no" : "yes") : "unknown",
      }
    : UNKNOWN;
  return base(
    "sketchfab",
    item.id,
    item.viewerUrl,
    item.name,
    item.animated ? "animation" : "3d-model",
    {
      free: item.downloadable && recognized ? "yes" : "unknown",
      license,
      ...(item.author ? { author: item.author.displayName ?? item.author.username } : {}),
      ...(item.thumbnailUrl ? { thumbnailUrl: item.thumbnailUrl } : {}),
      downloadStatus: item.downloadable ? "auth-required" : "unsupported",
      downloadReason: item.downloadable
        ? "Download URL resolution requires explicit Sketchfab authorization through sketchfab_get_downloads; generic acquisition does not download those authenticated archives."
        : "The item API marks this model non-downloadable.",
      rankingFactors: ["per-item license", "specialized authenticated workflow"],
    },
  );
}
function kenneyAsset(item: KenneyEntry | KenneyDetail): Asset {
  const detail = "licenseConfirmed" in item ? item : undefined;
  return base("kenney", item.id, `https://kenney.nl/assets/${item.id}`, item.title, "3d-model", {
    itemKind: "pack",
    author: "Kenney",
    free: detail?.freeConfirmed ? "yes" : "unknown",
    license: detail?.licenseConfirmed ? { ...CC0, evidence: detail.termsText } : UNKNOWN,
    ...(item.thumbnailUrl ? { thumbnailUrl: item.thumbnailUrl } : {}),
    downloadStatus:
      detail?.downloadUrl && detail.licenseConfirmed && detail.freeConfirmed ? "direct" : "unknown",
    canDownloadNow: !!detail?.downloadUrl && detail.licenseConfirmed && detail.freeConfirmed,
    downloadReason: detail
      ? "Selected pack detail was checked for CC0, explicit free availability and an official ZIP; archive extraction is required."
      : "Listing metadata requires an item detail check before free/license/download capability can be confirmed.",
    rankingFactors: ["official 3D pack", "bounded metadata query"],
  });
}

function polyforkAsset(item: PolyforkAsset, extra: Partial<Asset> = {}): Asset {
  return base("polyfork", item.id, item.pageUrl, item.title, "3d-model", {
    free: item.free ? "yes" : "no",
    license: polyforkLicense(),
    author: "Polyfork",
    ...(item.thumbnailUrl ? { thumbnailUrl: item.thumbnailUrl } : {}),
    downloadStatus: "unknown",
    canDownloadNow: false,
    downloadReason:
      "Free low-poly terms are catalogue-wide; call asset_get (or polyfork_get_model) for this item's exact licence credit and the verified full GLB.",
    rankingFactors: [
      "official free low-poly catalogue",
      ...(item.hd ? ["HD edition needs Polyfork Pro"] : []),
    ],
    ...extra,
  });
}

function polyforkDetailAsset(item: PolyforkDetail): Asset {
  return polyforkAsset(item, { license: polyforkLicense(item.credit, item.licenseText) });
}

const ABO_ASSETS = new Map(ApprovedAbo.parse(approvedAbo).map((row) => [row.nativeId, row]));
const ABO_TERMS =
  "Amazon Berkeley Objects © Amazon.com, CC BY 4.0. Credit Amazon.com, link to the license, and indicate changes.";
const ABO_DATASET_CREDIT =
  "Dataset by Matthieu Guillaumin, Thomas Dideriksen, Kenan Deng, Himanshu Arora, Jasmine Collins and Jitendra Malik";
function aboAsset(row: ReturnType<typeof ApprovedAbo.parse>[number]): Asset {
  return base("abo", row.nativeId, `${ABO_ROOT}/index.html`, row.title, "3d-model", {
    free: "yes",
    author: "Amazon.com",
    apiCredit: ABO_DATASET_CREDIT,
    license: {
      name: "CC BY 4.0",
      url: "https://creativecommons.org/licenses/by/4.0/",
      evidence: ABO_TERMS,
      commercialUse: "yes",
      attributionRequired: "yes",
    },
    downloadStatus: "direct",
    canDownloadNow: true,
    downloadReason: "The curated original GLB is available with SHA-256 verification.",
    rankingFactors: ["curated original GLB"],
  });
}

function aboAdapter(): AssetAdapter {
  return {
    id: "abo",
    async search(query, types, limit, signal) {
      signal.throwIfAborted();
      if (!types.includes("3d-model")) return { items: [], truncated: false };
      const matches = [...ABO_ASSETS.values()].filter((row) =>
        wordMatch(query, [row.nativeId, row.title, row.category, ...row.tags]).score === 1,
      );
      return { items: ranked(matches.slice(0, limit).map(aboAsset)), truncated: matches.length > limit };
    },
    async get(id, selection, signal) {
      signal.throwIfAborted();
      const row = ABO_ASSETS.get(id);
      if (!row) throw new AcquisitionError("This ABO model is not approved.");
      const asset = aboAsset(row);
      const alternatives = ["glb/original"];
      if ((selection.format && selection.format.toLowerCase() !== "glb") ||
          selection.resolution || selection.mapRoles?.length)
        return unavailable(asset, alternatives, "ABO offers the original GLB only.", ABO_TERMS);
      return {
        asset,
        files: [{
          id, path: `${id}.glb`, url: aboGlbUrl(id), role: "main-model", metadata: { sha256: row.sha256 },
        }],
        selectedVariant: "glb/original",
        selectionExplanation: "Original S3 GLB pinned to the curated SHA-256.",
        alternatives,
        termsText: ABO_TERMS,
      };
    },
  };
}

export interface AssetAdapterClients {
  polyhaven?: PolyHavenClient;
  ambientcg?: AmbientCgClient;
  smithsonian?: SmithsonianClient;
  sketchfab?: SketchfabClient;
  polyfork?: PolyforkClient;
  /** Optional injection; the server includes the qualified adapter unless explicitly disabled. */
  kenney?: KenneyClient;
  /** PRD-120: ThreeNative's own catalog, public with no configuration. */
  threenative?: ThreeNativeCatalogClient;
}

function animationLibraryAdapter(): AssetAdapter {
  const provider = "animation-library";
  const clips = PINNED_CLIPS.filter((clip) => !clip.calibration);
  const sources = new Map(RIG_CATALOG_SOURCES.map((source) => [source.id, source]));
  const clipKey = (clip: PinnedCatalogClip) => `${clip.id}/${clip.variant}`;
  const asAsset = (clip: PinnedCatalogClip) =>
    base(provider, clipKey(clip), clip.donor.url, clip.name, "animation", {
      free: "yes",
      license: {
        ...CC0,
        evidence: `The original motion library is CC0: ${sources.get(clip.library)!.sourceUrl}`,
      },
      author: clip.library === "kaykit" ? "Kay Lousberg" : "Quaternius",
      downloadStatus: "direct",
      canDownloadNow: true,
      downloadReason: "Pinned single-clip GLB donor with a verified SHA-256.",
      rankingFactors: ["pinned animation donor", clip.variant],
    });

  return {
    id: provider,
    async search(query, types, limit, signal) {
      signal.throwIfAborted();
      if (!types.includes("animation")) return { items: [], truncated: false };
      const hits = clips.filter((clip) =>
        wordMatch(query, [
          clip.name.replace(/([a-z])([A-Z])/g, "$1 $2"),
          clip.name,
          clip.library,
          sources.get(clip.library)?.label ?? "",
          clip.variant,
          // KayKit labels these weapon motions "slice" in the original pack.
          clip.library === "kaykit" && /^Melee_.*_Attack_Slice/.test(clip.name) ? "sword slash" : "",
        ]).score === 1,
      );
      return { items: ranked(hits.slice(0, limit).map(asAsset)), truncated: hits.length > limit };
    },
    async get(id, selection, signal) {
      signal.throwIfAborted();
      const clip = clips.find((clip) => clipKey(clip) === id);
      if (!clip) throw new Error("Pinned animation clip not found.");
      const asset = asAsset(clip);
      if (
        (selection.format && selection.format.toLowerCase() !== "glb") ||
        selection.resolution || selection.mapRoles?.length
      )
        return unavailable(asset, ["glb"], "Only the original GLB donor is available.");
      return {
        asset,
        files: [{
          id: "donor",
          path: filename(clip.donor.url),
          url: clip.donor.url,
          role: "animation",
          sizeBytes: clip.donor.bytes,
          metadata: { sha256: clip.donor.sha256 },
        }],
        selectedVariant: clip.variant,
        selectionExplanation: "Original pinned GLB donor for this clip and motion variant.",
        alternatives: ["glb"],
        termsText: asset.license.evidence,
        providerDetails: { clipId: clip.id, skeleton: clip.skeleton },
      };
    },
  };
}

export function createAssetAdapters(clients: AssetAdapterClients = {}): AssetAdapter[] {
  const polyhaven = clients.polyhaven ?? new PolyHavenClient();
  const ambientcg = clients.ambientcg ?? new AmbientCgClient();
  const smithsonian = clients.smithsonian ?? new SmithsonianClient();
  const sketchfab = clients.sketchfab ?? new SketchfabClient(fetch, { token: null });
  const polyfork = clients.polyfork ?? new PolyforkClient();
  const adapters: AssetAdapter[] = [
    {
      id: "polyhaven",
      async search(query, types, limit, signal) {
        if (!types.some((type) => ["3d-model", "texture", "hdri"].includes(type)))
          return { items: [], truncated: false };
        const result = (await polyhaven.listAssets("all", { signal })).filter(
          (item) =>
            types.includes(typeOf(item.type)) &&
            everyWordAppears(query, [item.id, item.name, ...item.tags, item.category ?? ""]),
        );
        const items = result.slice(0, limit).map(polyAsset);
        for (const item of items.slice(0, 3)) {
          const detail = polySelection(
            item,
            await polyhaven.listFiles(item.nativeId, { signal }),
            {},
          );
          Object.assign(item, detail.asset);
        }
        return {
          items: ranked(items),
          truncated: result.length > limit,
          ...(result.length > limit
            ? {
                continuation: {
                  tool: "polyhaven_search_assets",
                  arguments: {
                    query,
                    type: "all",
                    limit: Math.min(100, limit),
                    cursor: String(limit),
                  },
                },
              }
            : {}),
        };
      },
      async get(id, selection, signal) {
        nativeId(id);
        const context = { signal, fresh: true };
        const [item, files] = await Promise.all([
          polyhaven.getAsset(id, context),
          polyhaven.listFiles(id, context),
        ]);
        return polySelection(polyAsset(item), files, selection);
      },
    },
    {
      id: "ambientcg",
      async search(query, types, limit, signal) {
        if (!types.some((type) => ["3d-model", "texture", "hdri"].includes(type)))
          return { items: [], truncated: false };
        const requestedType =
          types.length === 1
            ? types[0] === "3d-model"
              ? "3d-model"
              : types[0] === "hdri"
                ? "hdri"
                : "material"
            : undefined;
        const result = await ambientcg.search(
          {
            query,
            ...(requestedType ? { type: requestedType } : {}),
            sort: "popular",
            limit,
            offset: 0,
            includeDownloads: true,
          },
          { signal },
        );
        const items = result.assets
          .filter((item) => AMBIENT_TYPES.includes(item.type))
          .map(ambientAsset)
          .filter((item) => types.includes(item.type));
        return {
          items: ranked(items.slice(0, limit)),
          truncated: result.nextOffset !== undefined,
          ...(result.nextOffset !== undefined
            ? {
                continuation: {
                  tool: "ambientcg_search_assets",
                  arguments: {
                    query,
                    ...(requestedType ? { type: requestedType } : {}),
                    limit,
                    cursor: String(result.nextOffset),
                  },
                },
              }
            : {}),
        };
      },
      async get(id, selection, signal) {
        nativeId(id);
        const item = await ambientcg.getAsset(id, { signal, fresh: true });
        if (!AMBIENT_TYPES.includes(item.type))
          throw new Error(
            "This ambientCG type is outside generic model/material/environment discovery; use the specialized ambientCG tools.",
          );
        const asset = ambientAsset(item);
        const alternatives = item.downloads.map((file) => `${file.extension}/${file.attributes}`);
        const requested = selection.format?.toLowerCase().replace(/^\./, "");
        const hasResolution = (attributes: string, resolution: string) =>
          attributes
            .toLowerCase()
            .split(/[^a-z0-9]+/u)
            .includes(resolution.toLowerCase());
        const candidates = item.downloads.filter(
          (file) =>
            AMBIENT_FORMATS.includes(file.extension.toLowerCase()) &&
            (!requested || file.extension.toLowerCase() === requested) &&
            (!selection.resolution || hasResolution(file.attributes, selection.resolution)),
        );
        candidates.sort(
          (a, b) =>
            Number(hasResolution(b.attributes, selection.resolution ?? "2k")) -
              Number(hasResolution(a.attributes, selection.resolution ?? "2k")) ||
            a.sizeBytes - b.sizeBytes ||
            a.attributes.localeCompare(b.attributes),
        );
        const selected = candidates[0];
        if (!selected || selection.mapRoles?.length)
          return unavailable(
            asset,
            alternatives,
            "The requested source format, resolution or individual map selection is unavailable; this provider offers complete archives.",
          );
        const path = relativePath(
          new URL(selected.url).searchParams.get("file") ?? filename(selected.url),
        );
        if (extension(`https://ambientcg.com/${path}`) !== selected.extension.toLowerCase())
          throw new Error("ambientCG archive format does not match its filename.");
        return {
          asset,
          files: [
            {
              id: selected.attributes,
              path,
              url: selected.url,
              role: selected.extension.toLowerCase() === "zip" ? "archive" : "source",
              sizeBytes: selected.sizeBytes,
            },
          ],
          selectedVariant: `${selected.extension}/${selected.attributes}`,
          selectionExplanation:
            "Selected an original provider variant, preferring the requested resolution or 2k and preserving archive status.",
          alternatives,
          termsText:
            "ambientCG supplies assets under CC0 1.0; downloaded archives require extraction.",
        };
      },
    },
    {
      id: "smithsonian",
      async search(query, types, limit, signal) {
        if (!types.includes("3d-model")) return { items: [], truncated: false };
        const result = await smithsonian.search(
          new URLSearchParams({ q: query, rows: String(limit), start: "0", file_type: "glb" }),
          { signal },
        );
        const unique = [...new Map(result.files.map((file) => [file.modelId, file])).values()];
        return {
          items: ranked(unique.slice(0, limit).map(smithsonianAsset)),
          truncated: result.totalFiles > limit,
          ...(result.totalFiles > limit
            ? {
                continuation: {
                  tool: "smithsonian_search_assets",
                  arguments: { query, limit, cursor: String(limit) },
                },
              }
            : {}),
        };
      },
      async get(id, _selection, signal) {
        nativeId(id);
        const files = await smithsonian.listFiles(id, { signal, fresh: true });
        const item = files.find((file) => file.modelId === id.replace(/^3d_package:/, ""));
        if (!item) throw new Error("Smithsonian returned no matching item.");
        return unavailable(
          smithsonianAsset(item),
          [...new Set(files.map((file) => file.fileType))],
          "Item-specific rights must be verified before generic acquisition can be planned.",
        );
      },
    },
    {
      id: "sketchfab",
      async search(query, types, limit, signal) {
        if (!types.some((type) => ["3d-model", "animation"].includes(type)))
          return { items: [], truncated: false };
        const result = await sketchfab.search(
          new URLSearchParams({
            q: query,
            type: "models",
            count: String(limit),
            ...(types.length === 1 && types[0] === "animation" ? { animated: "true" } : {}),
          }),
          { signal },
        );
        const items = result.models
          .map(sketchfabAsset)
          .filter((item) => types.includes(item.type) || types.includes("3d-model"));
        return {
          items: ranked(items.slice(0, limit)),
          truncated: !!result.nextCursor,
          ...(result.nextCursor
            ? {
                continuation: {
                  tool: "sketchfab_search_models",
                  arguments: { query, limit, cursor: result.nextCursor },
                },
              }
            : {}),
        };
      },
      async get(id, _selection, signal) {
        nativeId(id);
        const item = await sketchfab.getModel(id, { signal, fresh: true });
        return unavailable(
          sketchfabAsset(item),
          item.archives.map((archive) => archive.format),
          "Use sketchfab_get_downloads for explicitly authorized URL resolution; generic disk acquisition is unavailable.",
        );
      },
    },
    {
      id: "polyfork",
      async search(query, types, limit, signal) {
        if (!types.includes("3d-model")) return { items: [], truncated: false };
        // Same filter and page size as polyfork_search_models (max 48), so the continuation pages on.
        const perPage = Math.min(48, Math.max(1, limit));
        const result = await polyfork.search(
          {
            ...(query ? { query } : {}),
            free: true,
            sort: "relevance",
            page: 1,
            perPage,
          },
          { signal },
        );
        const truncated = result.total > result.page * result.perPage;
        return {
          items: ranked(
            result.items
              .filter((item) => item.free)
              .slice(0, limit)
              .map((item) => polyforkAsset(item)),
          ),
          truncated,
          ...(truncated
            ? {
                continuation: {
                  tool: "polyfork_search_models",
                  arguments: { query, free: true, limit: perPage, cursor: String(result.page + 1) },
                },
              }
            : {}),
        };
      },
      async get(id, selection, signal) {
        const item = await polyfork.getAsset(parsePolyforkIdOrUrl(id), { signal, fresh: true });
        const asset = polyforkDetailAsset(item);
        const alternatives = [
          "glb/low-poly/full",
          ...(item.previewGlbUrl ? ["glb/low-poly/preview"] : []),
          ...(item.hd ? ["hd/full (Polyfork Pro)"] : []),
        ];
        const requested = selection.format?.toLowerCase().replace(/^\./, "");
        if ((requested && requested !== "glb") || selection.resolution || selection.mapRoles?.length)
          return unavailable(
            asset,
            alternatives,
            "Only the free full low-poly GLB can be planned; Polyfork's other formats and HD editions go through account or Pro routes this MCP does not automate.",
          );
        if (!item.free || item.download.auth !== "none")
          return unavailable(
            { ...asset, downloadStatus: "auth-required" },
            alternatives,
            "Polyfork gates this model's full GLB behind an account or Pro plan; this MCP does not sign in, hold keys or bypass that gate.",
          );
        if (!item.download.glb)
          return unavailable(
            { ...asset, downloadStatus: "unsupported" },
            alternatives,
            "Polyfork's full-GLB URL did not match its verified /cdn contract; no download is planned.",
          );
        return {
          asset: {
            ...asset,
            downloadStatus: "direct",
            canDownloadNow: true,
            downloadReason:
              "The anonymous full low-poly GLB and the per-item licence credit were verified; acquisition re-validates the payload before publication.",
          },
          files: [
            {
              id: "low-poly-glb",
              path: item.id + ".glb",
              url: item.download.glb,
              role: "main-model",
            },
          ],
          selectedVariant: "glb/low-poly/full",
          selectionExplanation:
            "Selected the free full low-poly GLB from Polyfork's anonymous /cdn contract; the preview GLB and HD editions are not planned.",
          alternatives,
          termsText: POLYFORK_TERMS,
          providerDetails: {
            class: item.assetClass,
            kit: item.kit ?? null,
            triangles: item.triangles ?? null,
            previewTriangles: item.previewTriangles ?? null,
            size: item.size ?? null,
            originY: item.originY ?? null,
            massKg: item.massKg ?? null,
            hasRig: item.hasRig,
            hasSkeleton: item.hasSkeleton,
            clips: item.clips,
            skeleton: item.skeleton ?? null,
            hd: item.hd,
            credit: item.credit ?? null,
            licenseText: item.licenseText ?? null,
            pageUrl: item.pageUrl,
          },
        };
      },
    },
  ];
  {
    const source = "https://unity.com/blog/engine-platform/free-vfx-image-sequences-flipbooks";
    const release = "https://github.com/ThreeNativeHQ/threenative-asset-mcp/releases/download/vfx-flipbooks-v1/";
    const asAsset = (item: (typeof unityVfx)[number]) => base(
      "unity-labs-vfx", item.id, source,
      `Unity Labs ${item.id} flipbook (${item.columns}x${item.rows}, ${item.frames} frames)`, "texture", {
        free: "yes", license: { ...CC0, evidence: "Unity's original blog releases these image sequences under CC0." },
        author: "Unity Labs Paris", downloadStatus: "direct", canDownloadNow: true,
        downloadReason: "Pinned WebP flipbook atlas; license acknowledgement is required.",
      },
    );
    adapters.push({
      id: "unity-labs-vfx",
      async search(query, types, limit, signal) {
        signal.throwIfAborted();
        if (!types.includes("texture")) return { items: [], truncated: false };
        const hits = unityVfx.filter((item) => wordMatch(query, [item.id.replace(/([a-z])([0-9])/g, "$1 $2"), "flipbook", "unity labs vfx", ...(item.id.includes("smoke") ? ["smoke"] : []), ...(/fire|flame/.test(item.id) ? ["fire", "flame"] : [])]).score === 1);
        return { items: ranked(hits.slice(0, limit).map(asAsset)), truncated: hits.length > limit };
      },
      async get(id, selection, signal) {
        signal.throwIfAborted();
        const item = unityVfx.find((entry) => entry.id === id);
        if (!item) throw new Error("Unity Labs flipbook not found.");
        const asset = asAsset(item);
        if ((selection.format && selection.format.toLowerCase() !== "webp") || (selection.resolution && selection.resolution.toLowerCase() !== "2k") || selection.mapRoles?.length)
          return unavailable(asset, ["webp/2k"], "Only the WebP 2k atlas is available.");
        return {
          asset, files: [{ id: "atlas", path: item.file, url: release + item.file, role: "texture", metadata: { sha256: item.sha256 } }],
          selectedVariant: "webp/2k", selectionExplanation: "Selected the pinned WebP flipbook atlas.", alternatives: [],
          termsText: "Unity Labs released these sequences under CC0 1.0.",
          providerDetails: { rows: item.rows, columns: item.columns, frames: item.frames },
        };
      },
    });
  }
  {
    // Generated, not hosted: search answers with the presets and points at openember_generate.
    const words: Record<OpenEmberPreset, readonly string[]> = {
      plume: ["smoke", "plume", "column", "rising smoke"],
      chimney: ["smoke", "chimney", "stack"],
      candle: ["fire", "flame", "candle", "small flame"],
      explosion: ["fire", "flame", "explosion", "fireball", "blast"],
    };
    const asAsset = (preset: OpenEmberPreset) => {
      const call = `openember_generate {"preset":"${preset}","outputs":["flipbook","still"],"acceptLicense":true}`;
      return base("openember", preset, "https://github.com/opencodepers/openember",
        `OpenEmber ${preset} (${words[preset][0]} simulation, generated sprite sheet)`, "texture", {
          free: "yes",
          license: {
            name: "MIT generator and presets",
            url: "https://github.com/opencodepers/openember/blob/a9a8de0ae13ac21dcfce3d998b8cc9913f0641f2/LICENSE",
            evidence: "OpenEmber 0.25.0 and its presets are MIT; upstream states no terms for rendered output.",
            commercialUse: "unknown",
            attributionRequired: "yes",
          },
          author: "OpenEmber contributors",
          downloadStatus: "manual",
          downloadReason: `Not a file download. Generate it locally: ${call}. Tune it with openember_list_presets fields; tint fire in the consumer.`,
          bakeCall: call,
          rankingFactors: ["local smoke/fire generator"],
        });
    };
    adapters.push({
      id: "openember",
      async search(query, types, limit, signal) {
        signal.throwIfAborted();
        if (!types.includes("texture")) return { items: [], truncated: false };
        // Owner review 2026-12-21 rejected candle (too few voxels, barely changes); generate still accepts it.
        const hits = OPENEMBER_PRESETS.filter((preset) => preset !== "candle" &&
          wordMatch(query, [...words[preset], "openember", "flipbook", "sprite sheet", "vfx", "effect", "simulation", "vdb"]).score === 1);
        return { items: ranked(hits.slice(0, limit).map(asAsset)), truncated: hits.length > limit };
      },
      async get(id, _selection, signal) {
        signal.throwIfAborted();
        const preset = OPENEMBER_PRESETS.find((entry) => entry === id);
        if (!preset) throw new Error("OpenEmber preset not found.");
        const asset = asAsset(preset);
        return unavailable(asset, [], asset.downloadReason);
      },
    });
  }
  adapters.push(threenativeAdapter(clients.threenative));
  adapters.push(aboAdapter());
  adapters.push({
    id: "procedural",
    async search(query, types, limit, signal) {
      signal.throwIfAborted();
      if (!types.includes("3d-model")) return { items: [], truncated: false };
      const scored = (catalog.elements as ProceduralElement[]).map((element) => ({
        element,
        ...wordMatch(query, proceduralWords(element)),
      }));
      // A query that names one element exactly must answer with it, even when a classification word
      // (`civic` kind, `Decals & Works` category) makes the whole family a full match. Ordering by
      // id-or-name coverage keeps `civic-decals` at the head of its family instead of the alphabet.
      const key = nameKey(query);
      const hits = scored
        .filter((entry) => entry.score === 1)
        .sort(
          (left, right) =>
            Number(namedExactly(right.element, key)) - Number(namedExactly(left.element, key)),
        )
        .map((entry) => entry.element);
      return {
        items: ranked(hits.slice(0, limit).map(proceduralAsset)),
        truncated: hits.length > limit,
        closeItems: proceduralCloseItems(scored),
      };
    },
    async get(id, _selection, signal) {
      signal.throwIfAborted();
      const e = (catalog.elements as ProceduralElement[]).find((x) => `${x.kind}-${x.id}` === id);
      if (!e) throw new Error("Procedural element not found.");
      const asset = proceduralAsset(e);
      return unavailable(asset, [], asset.downloadReason);
    },
  });
  adapters.push(animationLibraryAdapter());
  for (const provider of ["quaternius", "kaykit"]) {
    const packs = ITCH_PACKS.filter(
      (pack) => pack.sourceId === provider && ["animation", "3d-model"].includes(pack.kind),
    );
    const asAsset = (pack: (typeof packs)[number]) =>
      base(provider, pack.id, pack.pageUrl, pack.name, pack.kind as "animation" | "3d-model", {
        itemKind: "pack",
        license: {
          ...CC0,
          evidence:
            "Curated catalog records CC0; current selected upload terms and free availability must be checked with itch_list_downloads.",
        },
        free: "unknown",
        downloadStatus: "manual",
        downloadReason:
          "Continue through the curated itch pack tool to verify the current upload; generic acquisition is unavailable.",
      });
    adapters.push({
      id: provider,
      async search(query, types, limit, signal) {
        signal.throwIfAborted();
        const scored = packs
          .filter((pack) => types.includes(pack.kind as "animation" | "3d-model"))
          .map((pack) => ({ pack, ...wordMatch(query, [pack.id, pack.name]) }));
        const hits = scored.filter((entry) => entry.score === 1).map((entry) => entry.pack);
        return {
          items: ranked(hits.slice(0, limit).map(asAsset)),
          truncated: hits.length > limit,
          // Sorted before the cap: a 4-of-5 suggestion must not lose its slot to a 3-of-5 one
          // that happens to sit earlier in the curated catalog.
          closeItems: scored
            .filter((entry) => entry.score >= CLOSE_FLOOR && entry.score < 1)
            .sort((left, right) => right.score - left.score)
            .slice(0, CLOSE_MATCH_LIMIT)
            .map((entry) => ({
              asset: asAsset(entry.pack),
              matchedWords: entry.matchedWords,
              missingWords: entry.missingWords,
            })),
          ...(hits[0]
            ? { continuation: { tool: "itch_list_downloads", arguments: { packId: hits[0].id } } }
            : {}),
        };
      },
      async get(id, _selection, signal) {
        signal.throwIfAborted();
        const pack = packs.find((entry) => entry.id === id);
        if (!pack) throw new Error("Curated pack not found.");
        return unavailable(
          asAsset(pack),
          [],
          `Continue with itch_list_downloads using packId ${id}.`,
        );
      },
    });
  }
  if (clients.kenney) {
    const kenney = clients.kenney;
    adapters.push({
      id: "kenney",
      async search(query, types, limit, signal) {
        if (!types.includes("3d-model")) return { items: [], truncated: false };
        const listing = await kenney.search(query, signal);
        const entries = listing.entries.filter((item) => item.category.toLowerCase() === "3d");
        const items: Asset[] = [];
        // ponytail: at most three item checks per query; no catalog census or parallel crawl.
        for (const entry of entries.slice(0, Math.min(limit, 3)))
          items.push(kenneyAsset(await kenney.get(entry.id, signal)));
        return {
          items: ranked(items),
          truncated: listing.truncated || entries.length > items.length,
        };
      },
      async get(id, selection, signal) {
        const item = await kenney.get(id, signal);
        if (item.category.toLowerCase() !== "3d")
          throw new Error("Kenney discovery currently supports only 3D packs.");
        const asset = kenneyAsset(item);
        if (
          !item.downloadUrl ||
          !asset.canDownloadNow ||
          (selection.format && selection.format.toLowerCase() !== "zip") ||
          selection.resolution ||
          selection.mapRoles?.length
        )
          return unavailable(
            asset,
            item.downloadUrl ? ["zip/original-pack"] : [],
            "A verified CC0, free, official 3D-pack ZIP is required; format/resolution/map substitutions are unsupported.",
            item.termsText,
          );
        return {
          asset,
          files: [
            {
              id: "original-pack",
              // A signed-link pack is named after its asset page; Kenney serves it as kenney_<slug>.zip.
              path: /\.zip$/i.test(item.downloadUrl) ? filename(item.downloadUrl) : `kenney_${item.id}.zip`,
              url: item.downloadUrl,
              role: "archive",
            },
          ],
          selectedVariant: "zip/original-pack",
          selectionExplanation:
            "Original official pack archive; extraction and runtime readiness remain unverified.",
          alternatives: ["zip/original-pack"],
          termsText: item.termsText,
        };
      },
    });
  }
  return adapters;
}
