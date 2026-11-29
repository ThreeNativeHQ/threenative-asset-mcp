import { applyLicenseDocuments, importedFiles, LICENSE_DOCUMENT, type Provenance, recordProvenance, writeCredits, writeLicenseSidecars } from "../discovery/provenance.js";
import { createHash } from "node:crypto";
import { copyFile, readdir, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createReadStream, readFileSync, statfs } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { BufferUtils, Document, NodeIO, TextureInfo, VertexLayout, type Material, type Primitive, type Root, type Texture } from "@gltf-transform/core";
import { EXTMeshGPUInstancing, KHRLightsPunctual, KHRMaterialsSpecular, KHRMaterialsUnlit } from "@gltf-transform/extensions";
import { attachPsaAnimations, parsePsa, type AttachedPsaClip, type AttachedPsaUnresolved, type PsaFile } from "./psa.js";
import {
  attachGameplayData,
  convertPhysics,
  parseCueSidecar,
  parseGameplaySidecar,
  resolveCueWaves,
  resolvedCueWaveLeaves,
  wavePackageSelector,
  type AttachedGameplay,
  type ConvertedCollision,
  type ConvertedPhysics,
  type RawGameplaySidecar,
  type RawPhysics,
} from "./gameplay-data.js";
import { animationArtifactPackage, animationArtifactPath, buildAnimationLogic, canonicalAnimationPath, canonicalPackagePath, parseAnimationDescriptor, type ExportedClip, type RawAnimationAsset } from "./animation-data.js";

import {
  type MaterialTextureBinding,
  type UnsupportedTexture,
  type ResolvedMaterial,
  type ResolveMaterialRequest,
  type TextureTransform,
  isColourTexture,
  parsePropsFile,
  resolveMaterial,
} from "./materials.js";
import { readPackageCooking, readPackageObjectNames } from "./cooking.js";
import { decodeMaterialPackage, type SourcePackage } from "./source-material-package.js";
import { reduceSourceMaterial, sameSourceCoordinates, type SourceMaterial } from "./source-material.js";
import { promoteRgba16fDataTexture } from "./data-texture-promotion.js";
import { decodeGroomPayload, groomSidecar, type GroomStrands } from "./grooms.js";
import { ImportError } from "./errors.js";
import { dumpEngineArg } from "../fab/routes.js";
import { extractUnrealFonts } from "./fonts.js";
import { parseOfflineFontDescriptor, writeOfflineFont } from "./bitmap-fonts.js";
import {
  paperObjectPathToPackage,
  parsePaperFlipbookDescriptor,
  parsePaperSpriteDescriptor,
  writePaperSpriteGlb,
  type PaperFlipbookDescriptor,
  type PaperSpriteDescriptor,
} from "./paper2d.js";
import {
  parsePaperTileMapDescriptor,
  parsePaperTileSetDescriptor,
  writePaperTileMapGlb,
  type PaperTileMapDescriptor,
  type PaperTileSetDescriptor,
} from "./paper-tilemaps.js";
import { createGraphBaker, textureIsSrgb, texturePackageKey, type GraphBakeRequest, type GraphBaker, type GraphPbrFactors, type GraphTextureSource } from "./graph-baker.js";
import { dumpMaterialGraphs } from "./graph-dump.js";
import { effectsDumpSchema, writeUnrealEffects, type EffectsDump, type ImportedEffect } from "./effects-dump.js";
import { gamePackageKey } from "./game-path.js";
import { assertEngineContentDirectory, canonicalEngineReference, engineContentFromEnvironment, isEngineReference, type EngineContentConfig } from "./engine-content.js";
import { readPackageBuildScale3D } from "./mesh-build-scale.js";
import { ensureModernConverter, ensureUncookedConverter, ensureUmodel } from "./provision.js";
import {
  assembleSceneGlb,
  type ImportedScene,
  parseUnrealSceneSource,
} from "./scenes.js";
import { viewDependentNodes, type NormalDependencies } from "./material-graph.js";
import { rasteriseSurfaceNormals, type SurfaceNormals, type SurfaceTriangles } from "./surface-normals.js";
import { readMeshMaterialPackages, remapMeshFileSectionMaterials } from "./static-mesh-sections.js";
import { type ExternalTool, ToolchainError, assertSupportedHost, runBounded } from "./toolchain.js";
import { runUmodelExport } from "./umodel-export.js";

const statfsAsync = promisify(statfs);

/** Bumped whenever the conversion contract changes; it participates in the reuse cache key. */
export const IMPORTER_VERSION = 124;

/** First and last UE4 object versions whose uncooked StaticMesh source models are FMeshDescription
 * bulk data (UE4.25–4.27), which only the engine-free converter reads. Below that window UE Viewer
 * reads uncooked source geometry itself, static and skeletal alike: verified on FAB packs saved at
 * object versions 401–516 (UE4.0–4.20), where it matched or beat every hand-written decoder. */
const MESH_DESCRIPTION_FIRST_VERSION = 517;
const MESH_DESCRIPTION_LAST_VERSION = 522;

/** Which tool decodes an uncooked mesh package, or undefined when it must be refused. */
export function uncookedMeshRoute(
  meshKind: "static" | "skeletal",
  fileVersionUE4: number | undefined,
): "umodel" | "mesh-description" | "modern" | undefined {
  if (fileVersionUE4 !== undefined && fileVersionUE4 < MESH_DESCRIPTION_FIRST_VERSION) return "umodel";
  if (meshKind === "skeletal") return "modern";
  return fileVersionUE4 !== undefined && fileVersionUE4 <= MESH_DESCRIPTION_LAST_VERSION ? "mesh-description" : undefined;
}

/** One line per mesh the modern converter could not write: `threenative-mesh-failure<TAB>name<TAB>cause`. */
const MODERN_MESH_FAILURE = /^threenative-mesh-failure\t([^\t]+)\t(.+)$/;

/** Why the modern converter wrote no GLB for each mesh it named, keyed by package basename. */
export function parseModernMeshFailures(stderr: string): Map<string, string> {
  const failures = new Map<string, string>();
  for (const line of stderr.split(/\r?\n/)) {
    const match = MODERN_MESH_FAILURE.exec(line.trim());
    if (match?.[1] && match[2] && !failures.has(match[1])) failures.set(match[1], match[2].trim());
  }
  return failures;
}

/** One line per animation asset the modern converter could not decode: `threenative-animation-failure name reason`. */
const MODERN_ANIMATION_FAILURE = /^threenative-animation-failure\s+(\S+)\s+(.+)$/;

/** Why the modern converter produced no clip for each animation it named, keyed by object name. */
export function parseModernAnimationFailures(stderr: string): Map<string, string> {
  const failures = new Map<string, string>();
  for (const line of stderr.split(/\r?\n/)) {
    const match = MODERN_ANIMATION_FAILURE.exec(line.trim());
    if (match?.[1] && match[2] && !failures.has(match[1])) failures.set(match[1], match[2].trim());
  }
  return failures;
}

/**
 * Whether UE Viewer is worth trying on a mesh the modern converter could not write. A UE5 package
 * is beyond UE Viewer, and a UE4 static mesh already has its own route; the case this admits is a
 * UE4 skeletal mesh, which UE Viewer reads for the object versions it decodes.
 */
function umodelCanRetry(meshKind: "static" | "skeletal" | undefined, legacyFileVersion: number | undefined): boolean {
  return meshKind !== undefined && legacyFileVersion !== undefined && legacyFileVersion >= -7;
}

export { ImportError, type ImportErrorCode } from "./errors.js";

/**
 * Why a section is legitimately without albedo. A visual judge or the parity scorer reads this to tell "the source has
 * no base colour here" from "the importer failed to find it".
 */
export interface ImportedMaterialEffect {
  /**
   * `emissive`: the material wires only Emissive (an unlit or additive effect), so its colour is emitted light.
   * `engine-default-material`: the slot holds Unreal's default material (WorldGridMaterial, an engine asset outside the
   * pack); a particle emitter or placing actor supplies the real material at runtime.
   * `particle`: the BaseColor path reads a per-particle value (DynamicParameter) and could not be baked; the emitter sets
   * the colour at runtime.
   * `additive-blend`: the material's BlendMode is Additive or Modulate, so the renderer draws its Emissive only (added to,
   * or multiplied with, the scene) and BaseColor is never read.
   * `no-base-colour`: the material's graph wires no BaseColor, MaterialAttributes or Emissive (a normal or roughness
   * overlay), so Unreal shades it with the default BaseColor, black.
   */
  readonly kind: "emissive" | "engine-default-material" | "particle" | "additive-blend" | "no-base-colour";
  readonly reason: string;
}

export interface ImportedMaterialSection {
  readonly name: string;
  /** False when UE Viewer could not resolve a material for the section at all. */
  readonly resolved: boolean;
  readonly bindings: readonly {
    readonly slot: string;
    readonly texture: string;
    readonly secondaryTexture?: string;
    readonly source: string;
    readonly confidence: string;
    readonly transform: TextureTransform;
    /** The texture the source named when this binding is its Summer sibling instead. */
    readonly substitutedFrom?: string;
  }[];
  readonly unsupported: readonly { readonly texture: string; readonly reason: string }[];
  readonly alphaMode: string;
  readonly alphaCutoff?: number;
  readonly limitations: readonly string[];
  readonly doubleSided: boolean;
  readonly factors: {
    readonly baseColor: readonly [number, number, number, number];
    readonly emissive: readonly [number, number, number];
    readonly metallic: number;
    readonly roughness: number;
  };
  readonly textured: boolean;
  /** Present when the source has no albedo for this section by design (see `ImportedMaterialEffect`). */
  readonly effect?: ImportedMaterialEffect;
  /** Textures written beside the GLB because no glTF slot honestly fits them. */
  readonly sidecarTextures: readonly string[];
  /** Present only when a material-graph bake was attempted for the section (PRD-538). */
  readonly graph?: {
    readonly status: "baked" | "unsupported" | "unavailable";
    readonly confidence?: "exact" | "heuristic";
    readonly unsupportedNodes: readonly string[];
    readonly approximations: readonly string[];
    readonly reason?: string;
    /** True when the bake lowered a direct BaseColor->VertexColor graph to a neutral white residual (see the limitation). */
    readonly vertexColorResidual?: boolean;
  };
}

export interface ImportedModel {
  readonly name: string;
  readonly package: string;
  readonly kind: "static" | "skeletal";
  /** Path relative to the promoted output directory. */
  readonly glb: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly vertices: number;
  readonly primitives: number;
  readonly skins: number;
  readonly joints: number;
  readonly morphTargets: number;
  readonly animations: number;
  readonly boundsMetres: readonly [number, number, number];
  readonly materials: readonly ImportedMaterialSection[];
  /** The embedded DNA asset promoted beside the GLB, for a MetaHuman skeletal mesh. */
  readonly dna?: { readonly path: string; readonly bytes: number; readonly sha256: string };
  /** PRD-582 socket node names attached under the joints (or the mesh node for a static socket). */
  readonly sockets?: readonly string[];
  /** Socket bones no joint matched; reported, never dropped silently. */
  readonly missingBones?: readonly string[];
  /** Static simple collision attached to the mesh node's extras and written to `Collision/<mesh>.json`. */
  readonly collision?: ConvertedCollision;
  /** The linked PhysicsAsset, written to `Physics/<asset>.json` and referenced from the mesh node. */
  readonly physics?: {
    readonly asset: string;
    readonly bodies: number;
    readonly constraints: number;
    readonly missingBones: readonly string[];
    readonly missingBodies?: number;
    readonly missingConstraints?: number;
  };
}

export interface ImportedTexture {
  readonly name: string;
  readonly package: string;
  /** Collision-free path relative to the promoted output directory. */
  readonly png: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
}

/** A TextureCube decoded to the equirectangular layout consumed by Three.js environments. */
export interface ImportedCubemap {
  readonly name: string;
  readonly package: string;
  readonly file: string;
  readonly mimeType: "image/png" | "image/vnd.radiance";
  readonly bytes: number;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly dynamicRange: "ldr" | "hdr";
  readonly mapping: "EquirectangularReflectionMapping";
}

/** One standalone Unreal material exposed through a shared, directly loadable glTF library. */
export interface ImportedMaterialAsset extends ImportedMaterialSection {
  readonly name: string;
  readonly package: string;
  /** Path to the shared material-swatch GLB, relative to the promoted output directory. */
  readonly glb: string;
  /** Unique material name inside the GLB; use this when Unreal packages share a basename. */
  readonly libraryName: string;
}

export interface ImportedAudio {
  readonly name: string;
  readonly package: string;
  /** Collision-free, Three.js AudioLoader-compatible path relative to the output directory. */
  readonly file: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly durationSeconds: number | undefined;
  readonly channels: number | undefined;
  readonly sampleRate: number | undefined;
}

/** One SoundCue graph promoted beside the audio it plays (PRD-582). */
export interface ImportedSoundCue {
  readonly name: string;
  readonly package: string;
  /** Collision-free path to the cue JSON, relative to the output directory. */
  readonly file: string;
  readonly bytes: number;
  readonly sha256: string;
  /** Exported audio file names the cue's WavePlayer leaves resolved to. */
  readonly waves: readonly string[];
  /** WavePlayer leaves whose wave no exported audio file matched. */
  readonly missingWaves: readonly string[];
}

/** One PhysicsAsset promoted to a metre-scale sidecar (PRD-582). */
export interface ImportedPhysicsAsset {
  readonly name: string;
  readonly package: string;
  readonly file: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly bodies: number;
  readonly constraints: number;
  /** Bodies whose bone a linked skinned mesh does not name, from `CollisionDisableTable`-free bodies. */
  readonly missingBones: readonly string[];
}

export interface ImportedDataAsset {
  readonly name: string;
  readonly package: string;
  readonly className: string;
  /** Collision-free JSON path relative to the output directory. */
  readonly json: string;
  readonly bytes: number;
  readonly sha256: string;
}

/**
 * A standalone Texture2D whose source is RGBA16F. The binary holds the stored little-endian half-float R, G, B, A samples,
 * unchanged, and the manifest names the source package and its hashes. `threenative-asset-mcp/data-texture` loads the pair:
 * it checks the manifest against the binary before it builds the texture.
 */
export interface ImportedDataTexture {
  readonly name: string;
  readonly package: string;
  /** Raw binary, relative to the promoted output directory. */
  readonly data: string;
  /** Manifest beside the binary: source identity, layout and hashes. */
  readonly manifest: string;
  readonly format: "RGBA16F";
  readonly threeTexture: "DataTexture";
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly sha256: string;
  /** SHA-256 of the source package file set. A consumer that expects a given source pins this value. */
  readonly sourceSha256: string;
}

export interface ImportedTextureStack {
  readonly name: string;
  readonly package: string;
  readonly kind: "array" | "cube-array" | "volume";
  readonly data: string;
  readonly manifest: string;
  readonly format: "RGBA8";
  readonly threeTexture: "DataArrayTexture" | "Data3DTexture";
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ImportedFont {
  readonly name: string;
  readonly package: string;
  /** Browser FontFace-compatible TTF/OTF path relative to the output directory. */
  readonly file: string;
  readonly mimeType: "font/ttf" | "font/otf";
  readonly family: string;
  readonly style: string;
  readonly weight: number;
  readonly fontStyle: "normal" | "italic";
  readonly bytes: number;
  readonly sha256: string;
}

export interface ImportedBitmapFont {
  readonly name: string;
  readonly package: string;
  /** BMFont-compatible metrics and atlas references, relative to the output directory. */
  readonly manifest: string;
  readonly pages: readonly string[];
  readonly glyphs: number;
  readonly distanceField: boolean;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ImportedSprite {
  readonly name: string;
  readonly package: string;
  readonly glb: string;
  readonly vertices: number;
  readonly widthMetres: number;
  readonly heightMetres: number;
  readonly textureWidth: number;
  readonly textureHeight: number;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ImportedFlipbook {
  readonly name: string;
  readonly package: string;
  readonly manifest: string;
  readonly framesPerSecond: number;
  readonly frames: number;
  readonly durationSeconds: number;
  readonly unresolvedSprites: readonly string[];
}

/** Renderable hair strands promoted beside the models, in metres and glTF's Y-up frame. */
export interface ImportedGroom {
  readonly name: string;
  readonly package: string;
  /** Path to the `.strands.bin`, relative to the promoted output directory. */
  readonly path: string;
  /** The `.strands.json` sidecar describing the same strands, relative to the output directory. */
  readonly sidecar: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly strandCount: number;
  readonly pointCount: number;
  /** Guide strands the payload carried and this format leaves out. */
  readonly excludedGuides: number;
}

/** One exported blend space, aim offset, montage or composite (PRD-583). */
export interface ImportedAnimationLogic {
  readonly name: string;
  readonly package: string;
  readonly kind: "blendSpace" | "montage" | "composite";
  /** The normalized descriptor, relative to the output directory. */
  readonly json: string;
  readonly bytes: number;
  readonly sha256: string;
  /** Clip names this asset references and that resolve to exactly one exported animation. */
  readonly resolvedClips: readonly string[];
  /** Clip references that do not resolve; a consumer must not bind them to the wrong clip. */
  readonly unresolvedClips: readonly { readonly clip: string; readonly reason: string }[];
}

/** Notifies, curves and sync markers for one exported clip, pulled from the source package (PRD-583). */
export interface ImportedAnimationClip {
  readonly name: string;
  readonly package: string;
  readonly json: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly curves: number;
  readonly notifies: number;
}

export interface ImportReport {
  readonly importer: { readonly name: string; readonly version: number };
  readonly source: {
    readonly kind: "local-directory" | "fab-listing";
    readonly path: string;
    readonly listingId: string | undefined;
    readonly engine: string | undefined;
    readonly fileCount: number;
    readonly totalBytes: number;
    readonly sourceHash: string;
  };
  readonly entitlement: {
    readonly provider: string;
    /** Whether an authenticated entitlement was used. Never a token, cookie, or account name. */
    readonly authenticatedDownload: boolean;
    readonly acquisition: "none";
    /** The licence the listing is offered under, and why it was accepted. */
    readonly license:
      | { readonly verdict: string; readonly slugs: readonly string[]; readonly reason: string }
      | undefined;
  };
  readonly toolchain: {
    readonly umodel: string;
    readonly fabcli: string | undefined;
    readonly uncookedConverter: string | undefined;
    readonly modernConverter: string | undefined;
  };
  readonly cacheKey: string;
  readonly reused: boolean;
  readonly materials: "complete" | "degraded";
  readonly counts: {
    readonly packages: number;
    readonly exported: number;
    readonly textures: number;
    readonly cubemaps: number;
    readonly materialAssets: number;
    readonly audio: number;
    readonly dataAssets: number;
    readonly textureStacks: number;
    readonly dataTextures: number;
    readonly fonts: number;
    readonly bitmapFonts: number;
    readonly sprites: number;
    readonly flipbooks: number;
    readonly scenes: number;
    readonly strands: number;
    readonly soundCues: number;
    readonly physicsAssets: number;
    readonly animationLogic: number;
    readonly animationClips: number;
    /** Cascade and Niagara effect descriptors written under `Effects/` (PRD-584). */
    readonly effects: number;
    readonly skipped: number;
    readonly failed: number;
  };
  readonly models: readonly ImportedModel[];
  readonly textures: readonly ImportedTexture[];
  readonly cubemaps: readonly ImportedCubemap[];
  readonly materialAssets: readonly ImportedMaterialAsset[];
  readonly audio: readonly ImportedAudio[];
  readonly dataAssets: readonly ImportedDataAsset[];
  readonly textureStacks: readonly ImportedTextureStack[];
  readonly dataTextures: readonly ImportedDataTexture[];
  readonly fonts: readonly ImportedFont[];
  readonly bitmapFonts: readonly ImportedBitmapFont[];
  readonly sprites: readonly ImportedSprite[];
  readonly flipbooks: readonly ImportedFlipbook[];
  readonly scenes: readonly ImportedScene[];
  readonly strands: readonly ImportedGroom[];
  readonly soundCues: readonly ImportedSoundCue[];
  readonly physicsAssets: readonly ImportedPhysicsAsset[];
  readonly animationLogic: readonly ImportedAnimationLogic[];
  readonly animationClips: readonly ImportedAnimationClip[];
  /** Cascade and Niagara effect descriptors (PRD-584). */
  readonly effects: readonly ImportedEffect[];
  readonly skipped: readonly { readonly package: string; readonly reason: string }[];
  readonly failed: readonly { readonly package: string; readonly reason: string }[];
  readonly materialCoverage: {
    readonly sections: number;
    readonly textured: number;
    readonly exact: number;
    readonly heuristic: number;
    readonly unsupported: number;
    /** Sections UE Viewer left as `dummy_material_*`; renamed on output and never called textured. */
    readonly unresolved: number;
    /** Sections whose base colour was baked from the Unreal material graph (PRD-538). */
    readonly graphBaked?: number;
    /** Sections with no albedo by design (emissive-only effects, engine default material); they carry `effect` with the reason. */
    readonly effect?: number;
  };
  readonly transforms: Readonly<Record<string, number>>;
  /** Relative paths of textures written beside the models because no glTF slot fits them. */
  readonly sidecarTextures: readonly string[];
  readonly warnings: readonly string[];
  readonly durationMs: number;
}

export interface ImportUnrealRequest {
  readonly projectRoot?: string | undefined;
  readonly provenance?: Provenance;
  readonly sourceDir: string;
  readonly outputDir: string;
  readonly listingId?: string | undefined;
  readonly engine?: string | undefined;
  /**
   * The `UE_x.y` a Fab artifact's packages are read as: its oldest listed engine, a guess at the format rather than the
   * saved tag. Every modern converter decode of the pack, graph dump included, tries it first when it names a fallback
   * profile, and the cache key carries that profile. An `engine` the request names still wins on the routes that take one.
   * Engine content keeps its own configured version.
   */
  readonly formatHint?: string | undefined;
  readonly sourceKind?: "local-directory" | "fab-listing";
  readonly authenticatedDownload?: boolean;
  readonly fabcliVersion?: string | undefined;
  /** Longest edge for embedded textures. Undefined keeps UE Viewer's own resolution. */
  readonly maxTextureSize?: number | undefined;
  /** Limits the run to packages whose name is in this set. Used by tests and partial imports. */
  readonly onlyPackages?: readonly string[] | undefined;
  /** Source-model LODs to export for a skeletal mesh. Defaults to `[0]`; existing GLBs are unchanged. */
  readonly lods?: readonly number[] | undefined;
  /** Warnings raised before the import started, carried into the report the caller keeps. */
  readonly extraWarnings?: readonly string[] | undefined;
  readonly license?:
    | { readonly verdict: string; readonly slugs: readonly string[]; readonly reason: string }
    | undefined;
  readonly concurrency?: number;
  readonly keepStaging?: boolean;
  readonly environment?: NodeJS.ProcessEnv;
  /** Free bytes reported for every volume the pre-flight measures. Injected by tests. */
  readonly freeSpaceBytes?: number | undefined;
  readonly log?: (message: string) => void;
  readonly umodel?: ExternalTool;
  /** Injected by tests or advanced installations; production provisions the pinned converter. */
  readonly uncookedConverter?: ExternalTool;
  /** Modern UE5 editor-package decoder; production provisions the pinned CUE4Parse adapter. */
  readonly modernConverter?: ExternalTool;
  /** Bake base colour from the Unreal material graph when no colour texture binds. Default true. */
  readonly graphBake?: boolean;
  /** Receives each material's resolver request, for metadata capture. Production leaves it unset. */
  readonly onMaterialResolved?: ((request: ResolveMaterialRequest) => void) | undefined;
  /**
   * Called once after the output is promoted and before the staging directory is deleted, with the
   * exporter's source PNG of every texture embedded without a pixel transform: GLB path (relative
   * to the output directory) -> texture name -> source path(s). More than one path for a name means
   * the name is ambiguous inside that GLB. The paths are valid only until the callback returns.
   * It also receives the report. Not called when the import is served from the cache. Used by the
   * texture-identity proof.
   */
  readonly proofSources?: (
    sources: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>,
    report: ImportReport,
  ) => void | Promise<void>;
}

const UNSUPPORTED_EXTENSIONS = new Map<string, string>();

export const HLOD_PROXY_REASON =
  "HLOD proxy package: the editor's generated hierarchical-LOD stand-ins for a level (merged, reduced copies of the level's own meshes with a baked material), build output rather than an asset; the level's meshes are imported themselves";
export const WORLD_PARTITION_EXTERNAL_REASON = "World Partition external actor/object package (level data, not an asset)";

/** True when a package path has a `__ExternalActors__` or `__ExternalObjects__` segment. */
export function isWorldPartitionExternalPackage(path: string): boolean {
  return path
    .replace(/\\/g, "/")
    .split("/")
    .some((segment) => /^__external(actors|objects)__$/i.test(segment));
}

/** Returns the `.umap` owning an external actor package, or undefined for external objects/malformed paths. */
export function worldPartitionExternalActorMap(path: string): string | undefined {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  const marker = parts.findIndex((part) => part.toLowerCase() === "__externalactors__");
  if (marker < 0 || !parts.at(-1)?.toLowerCase().endsWith(".uasset") || parts.length - marker < 5) return undefined;
  const mapParts = parts.slice(marker + 1, -3);
  if (mapParts.length === 0) return undefined;
  return `${[...parts.slice(0, marker), ...mapParts].join("/")}.umap`;
}

/** External actors are level data: only an actor package owned by an imported map is consumed by the level export. */
export function shouldSkipWorldPartitionExternalPackage(path: string, importedMapPackages: Iterable<string>): boolean {
  if (!isWorldPartitionExternalPackage(path)) return false;
  const owner = worldPartitionExternalActorMap(path);
  if (owner === undefined) return true;
  const normalizedOwner = owner.toLowerCase();
  for (const imported of importedMapPackages) {
    if (imported.replace(/\\/g, "/").toLowerCase() === normalizedOwner) return false;
  }
  return true;
}

const UNSUPPORTED_CLASSES = new Map<string, string>([
  ["Blueprint", "Blueprint graph"],
  ["BlueprintGeneratedClass", "Blueprint class"],
  ["NiagaraSystem", "Niagara system"],
  ["NiagaraEmitter", "Niagara emitter"],
  ["ParticleSystem", "Cascade particle system"],
  ["LandscapeComponent", "landscape component"],
  ["FoliageType_InstancedStaticMesh", "foliage placement type"],
  ["World", "level"],
  ["MapBuildDataRegistry", "baked level lighting"],
]);

/** Effect classes that leave the skipped list once a portable descriptor is written (PRD-584). */
const EFFECT_CLASSES = new Set<string>(["ParticleSystem", "NiagaraSystem", "NiagaraEmitter"]);

const DATA_ASSET_CLASSES = new Set([
  "DataTable",
  "CurveTable",
  "StringTable",
  "CurveFloat",
  "CurveVector",
  "CurveLinearColor",
]);

/**
 * Classes PRD-582 extracts that UE Viewer cannot decode, so a package that holds one routes to
 * CUE4Parse for every engine version. `BodySetup`/`SkeletalBodySetup` are deliberately absent here: every
 * static mesh and PhysicsAsset lists them, and forcing those packages to CUE4Parse would replace the
 * verified UE Viewer route for ordinary UE4 meshes. Their data is instead taken through
 * `GAMEPLAY_METADATA_CLASSES`, which adds the package to the converter input without moving its geometry.
 */
const GAMEPLAY_CLASSES = new Set([
  "SkeletalMeshSocket",
  "StaticMeshSocket",
  "PhysicsAsset",
  "SoundCue",
]);

/**
 * Classes whose gameplay data lives inside a normal mesh package, not a package of its own. The mesh keeps
 * its verified UE Viewer / MeshDescription geometry route; only its `BodySetup` collision, sockets or
 * cross-package PhysicsAsset/Skeleton reference goes to CUE4Parse (PRD-582). `SkeletalBodySetup` and
 * `SkeletalMesh` are named because a skeletal mesh resolves its PhysicsAsset and Skeleton across packages.
 */
const GAMEPLAY_METADATA_CLASSES = new Set(["BodySetup", "SkeletalBodySetup", "SkeletalMesh"]);

const TEXTURE_STACK_CLASSES = new Set(["Texture2DArray", "TextureCubeArray", "VolumeTexture"]);

/** A material package lists hundreds of expression classes; the reason names a few and counts the rest. */
export function summarizeClasses(classes: readonly string[], keep = 4): string {
  const unique = [...new Set(classes)];
  if (unique.length <= keep) return unique.join(", ");
  return `${unique.slice(0, keep).join(", ")} and ${unique.length - keep} more`;
}

/** Staging older than this belongs to an import that was killed before its `finally` ran. */
const STALE_STAGING_MS = 24 * 60 * 60 * 1000;

/** Removes `run-*` staging left by killed imports. One such run can hold gigabytes, and they
 * accumulate until the cache volume fills and every later import fails its free-space check. */
export async function sweepStaleStaging(root: string, now = Date.now()): Promise<void> {
  for (const key of await readdir(root).catch(() => [] as string[])) {
    for (const run of await readdir(join(root, key)).catch(() => [] as string[])) {
      if (!run.startsWith("run-")) continue;
      const path = join(root, key, run);
      const modified = (await stat(path).catch(() => undefined))?.mtimeMs;
      if (modified !== undefined && now - modified > STALE_STAGING_MS) {
        await rm(path, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}

function cacheRoot(environment: NodeJS.ProcessEnv): string {
  return (
    environment.THREENATIVE_UNREAL_CACHE_DIR?.trim() ||
    join(
      environment.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache"),
      "threenative-asset-mcp",
      "unreal-import",
    )
  );
}

async function listFiles(root: string): Promise<{ path: string; size: number }[]> {
  const found: { path: string; size: number }[] = [];
  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(directory, entry.name);
      // Symlinks are never followed: a link inside the pack could otherwise read or, after
      // promotion, write outside the directory the caller named.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      found.push({ path: full, size: (await stat(full)).size });
    }
  };
  await walk(root);
  found.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return found;
}

/** Identity of the input tree: every relative path, size, and byte, in a stable order. */
export async function hashSourceTree(
  root: string,
  files: readonly { path: string; size: number }[],
): Promise<string> {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(relative(root, file.path).split(sep).join("/"));
    hash.update("\0");
    hash.update(String(file.size));
    hash.update("\0");
    for await (const chunk of createReadStream(file.path)) hash.update(chunk);
    hash.update("\n");
  }
  return `sha256:${hash.digest("hex")}`;
}

/**
 * The identity of an explicitly configured engine content root: its path, its Unreal version, and every byte under it.
 * Adding, changing or moving an engine body changes the fingerprint, so a cached import cannot reuse stale graph bakes.
 */
export async function engineContentIdentity(config: EngineContentConfig): Promise<{ root: string; version: string; fingerprint: string }> {
  await assertEngineContentDirectory(config);
  return { root: config.dir, version: config.version, fingerprint: await hashSourceTree(config.dir, await listFiles(config.dir)) };
}

/** Rejects any generated name that would escape the directory it is written into. */
export function assertContained(root: string, candidate: string): string {
  const full = resolve(root, candidate);
  const inside = relative(root, full);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
    throw new ImportError(
      "UNREAL_OUTPUT_INVALID",
      `Refusing to write "${candidate}": it resolves outside the import output directory.`,
    );
  }
  return full;
}

/** An RGBA16F texture the raw route wrote: the isolated run that holds its manifest and binary, and the package's own key. */
interface DataTextureSource {
  readonly converterOutput: string;
  readonly selector: string;
  /** The PNG failure the raw route answers, as the report states it. */
  readonly pngFailure: string;
}

/** The raw route's answer for one package: the texture it wrote, or the failure with the PNG cause first. */
type RawFallback =
  | { readonly entry: PackageClassification; readonly reason: string }
  | { readonly entry: PackageClassification; readonly dataTexture: DataTextureSource };

interface PackageClassification {
  readonly package: string;
  readonly selector: string;
  readonly file: string;
  readonly classes: readonly string[];
  readonly meshKind: "static" | "skeletal" | undefined;
  readonly hasAnimation: boolean;
  /** A blend space, aim offset, montage or composite: UE Viewer exports none of these, at any engine version. */
  readonly hasAnimationLogic: boolean;
  readonly hasTexture: boolean;
  readonly hasCubemap: boolean;
  readonly hasMaterial: boolean;
  readonly hasSound: boolean;
  readonly dataClass: string | undefined;
  readonly textureStackClass: string | undefined;
  readonly hasFont: boolean;
  readonly hasBlueprintPrefab: boolean;
  readonly paperClass: "PaperSprite" | "PaperFlipbook" | "PaperTileMap" | "PaperTileSet" | undefined;
  readonly hasGroom: boolean;
  /** Sockets, static simple collision, a PhysicsAsset or a SoundCue: decoded by CUE4Parse for every engine version. */
  readonly hasGameplay: boolean;
  /**
   * Gameplay metadata only CUE4Parse can read, either from a package of its own (`hasGameplay`) or from a
   * normal mesh whose `BodySetup`/`SkeletalBodySetup` or cross-package PhysicsAsset/Skeleton reference
   * carries it. A metadata-only package joins the converter input for its sidecar but keeps its verified
   * geometry route, so it is never added to `needsModernConverter` for geometry.
   */
  readonly hasGameplayMetadata: boolean;
  readonly needsModernConverter: boolean;
  /** A texture package whose mip generation setting is `TMGS_NoMipmaps` (see `PackageCooking.noMipmapsHint`). */
  readonly noMipmaps?: boolean;
  /**
   * Texture2D exports beside a package-named World. They are not the package's texture, and the native list gives no outer
   * that would name the object owning them, so they are reported by name and never exported.
   */
  readonly auxiliaryTextures?: readonly string[];
  readonly error: string | undefined;
}

const LIST_LINE = /^\s*\d+\s+[0-9A-F]+\s+[0-9A-F]+\s+(\S+)\s+(\S+)\s*$/;

/** One `-list` row. Its object name tells a package's own object (named after the package) from an auxiliary export. */
export interface UmodelListEntry {
  readonly className: string;
  readonly objectName: string;
}

export function parseUmodelList(stdout: string): { classes: string[]; objects: string[]; entries: UmodelListEntry[] } {
  const classes: string[] = [];
  const objects: string[] = [];
  const entries: UmodelListEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = LIST_LINE.exec(line);
    if (!match?.[1] || !match[2]) continue;
    classes.push(match[1]);
    objects.push(match[2]);
    entries.push({ className: match[1], objectName: match[2] });
  }
  return { classes, objects, entries };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      const item = items[index];
      if (index >= items.length || item === undefined) return;
      results[index] = await worker(item, index);
    }
  });
  await Promise.all(runners);
  return results;
}

interface ExportedAssets {
  readonly gltf: Map<string, string>;
  readonly psa: Map<string, string>;
  readonly mat: Map<string, string>;
  readonly props: Map<string, string>;
  /**
   * Every `.mat` / `.props.txt` written for a basename, in index order. `mat` and `props` keep only the last one, so two
   * packages that share an object name (`MI_Rock_Inst` in two folders) would silently share one file; `scopeMaterialFiles`
   * uses these to pick the copy that sits beside the mesh being packaged.
   */
  readonly matAll?: ReadonlyMap<string, readonly string[]>;
  readonly propsAll?: ReadonlyMap<string, readonly string[]>;
  readonly png: Map<string, string>;
  /**
   * Every physical PNG file that carried a basename, in index order. `png` is the chosen representative;
   * `ambiguousPng` names only the basenames whose files hold different bytes.
   */
  readonly pngAll?: ReadonlyMap<string, readonly string[]>;
  /** Basenames with multiple physical PNG producers cannot establish an exact source binding. */
  readonly ambiguousPng?: ReadonlySet<string>;
  readonly audio: Map<string, string>;
  /** Embedded MetaHuman DNA blobs, keyed by the mesh whose export promoted them. */
  readonly dna: Map<string, string>;
}

/** Content hash of a PNG, or a per-path sentinel when it cannot be read (so unreadable files never look identical). */
async function pngDigest(path: string): Promise<string> {
  try {
    return createHash("sha256").update(await readFile(path)).digest("hex");
  } catch {
    return `unreadable:${path}`;
  }
}

/**
 * True when every path exists and holds the same bytes. One unreadable or absent copy means identity cannot be
 * proven, so the duplicate stays ambiguous; only a proof of identical bytes makes it one source.
 */
async function identicalByContent(paths: readonly string[]): Promise<boolean> {
  let digest: string | undefined;
  for (const path of paths) {
    const current = await pngDigest(path);
    if (current.startsWith("unreadable:")) return false;
    if (digest === undefined) { digest = current; continue; }
    if (current !== digest) return false;
  }
  return digest !== undefined;
}

/**
 * One deterministic path among same-named PNG exports, or undefined unless they hold the same bytes. Identity is proven
 * on the exported pixels only: source package files can match while their texture data differs.
 */
async function representativeWhenIdentical(paths: readonly string[]): Promise<string | undefined> {
  const sorted = [...new Set(paths)].sort();
  if (sorted.length === 0) return undefined;
  if (sorted.length === 1) return sorted[0];
  return (await identicalByContent(sorted)) ? sorted[0] : undefined;
}

/**
 * Chooses one path per PNG basename and reports a basename `ambiguous` only when its candidate files hold
 * different bytes. Several folders can export one source texture (UE Viewer writes it once per material);
 * those copies are one source, not a conflict. The representative is the first path in sorted order, so the
 * pick is deterministic across hosts.
 */
async function resolvePngByContent(candidates: ReadonlyMap<string, readonly string[]>): Promise<{ png: Map<string, string>; ambiguousPng: Set<string> }> {
  const png = new Map<string, string>();
  const ambiguousPng = new Set<string>();
  for (const [name, paths] of candidates) {
    const sorted = [...new Set(paths)].sort();
    const first = sorted[0];
    if (first === undefined) continue;
    png.set(name, first);
    if (sorted.length > 1 && !(await identicalByContent(sorted))) ambiguousPng.add(name);
  }
  return { png, ambiguousPng };
}

async function indexExported(root: string): Promise<ExportedAssets> {
  const gltf = new Map<string, string>();
  const psa = new Map<string, string>();
  const mat = new Map<string, string>();
  const props = new Map<string, string>();
  const matAll = new Map<string, string[]>();
  const propsAll = new Map<string, string[]>();
  const pngAll = new Map<string, string[]>();
  const audio = new Map<string, string>();
  const dna = new Map<string, string>();
  const collect = (all: Map<string, string[]>, key: string, path: string): void => {
    const list = all.get(key) ?? [];
    list.push(path);
    all.set(key, list);
  };
  for (const file of await listFiles(root).catch(() => [])) {
    const name = basename(file.path);
    if (name.endsWith(".props.txt")) { const key = name.slice(0, -".props.txt".length); props.set(key, file.path); collect(propsAll, key, file.path); }
    else if (name.endsWith(".mat")) { const key = name.slice(0, -".mat".length); mat.set(key, file.path); collect(matAll, key, file.path); }
    else if (name.endsWith(".gltf")) gltf.set(name.slice(0, -".gltf".length), file.path);
    else if (name.endsWith(".psa")) psa.set(name.slice(0, -".psa".length), file.path);
    else if (name.endsWith(".png")) collect(pngAll, name.slice(0, -".png".length), file.path);
    else if (name.endsWith(".dna")) dna.set(name.slice(0, -".dna".length), file.path);
    else if (/\.(?:wav|ogg|mp3|flac)$/i.test(name)) audio.set(name.slice(0, name.lastIndexOf(".")), file.path);
  }
  const { png, ambiguousPng } = await resolvePngByContent(pngAll);
  return { gltf, psa, mat, props, matAll, propsAll, png, pngAll, ambiguousPng, audio, dna };
}

function mergeCandidates(
  left: ReadonlyMap<string, readonly string[]> | undefined,
  right: ReadonlyMap<string, readonly string[]> | undefined,
): Map<string, string[]> {
  const merged = new Map<string, string[]>();
  for (const source of [left, right]) {
    for (const [name, paths] of source ?? []) {
      const list = merged.get(name) ?? [];
      for (const path of paths) if (!list.includes(path)) list.push(path);
      merged.set(name, list);
    }
  }
  return merged;
}

const scopedMaterialFiles = new WeakMap<ExportedAssets, Map<string, ExportedAssets>>();

/**
 * UE Viewer keeps the package folders, but the importer indexes `.mat` / `.props.txt` by basename, so `MI_X_Inst` in two
 * folders collapses to whichever was indexed last and a mesh gets another package's textures. The mesh's own import table
 * (`materialPackages`, object name -> package path) is exact evidence of which copy it uses: a Winter tree imports the
 * Winter instances that share every name with the Summer ones. Without it, the copy beside the mesh wins (the Landscape
 * Pro rocks each have a same-named instance beside them). Returns `assets` itself when nothing needs choosing.
 */
export function scopeMaterialFiles(
  assets: ExportedAssets,
  meshDirectory: string,
  materialPackages?: ReadonlyMap<string, string>,
): ExportedAssets {
  const byDirectory = scopedMaterialFiles.get(assets) ?? new Map<string, ExportedAssets>();
  scopedMaterialFiles.set(assets, byDirectory);
  const cacheKey = materialPackages && materialPackages.size > 0
    ? `${meshDirectory}\0${[...materialPackages].map(([name, path]) => `${name}=${path}`).sort().join("\0")}`
    : meshDirectory;
  const known = byDirectory.get(cacheKey);
  if (known) return known;
  const choose = (all: ReadonlyMap<string, readonly string[]> | undefined, current: Map<string, string>): Map<string, string> => {
    let chosen: Map<string, string> | undefined;
    for (const [name, paths] of all ?? []) {
      if (paths.length < 2) continue;
      const imported = materialPackages?.get(name.toLowerCase());
      const pick = (imported !== undefined ? copyInPackage(paths, imported) : undefined) ?? paths.find((path) => dirname(path) === meshDirectory);
      if (pick === undefined || current.get(name) === pick) continue;
      chosen ??= new Map(current);
      chosen.set(name, pick);
    }
    return chosen ?? current;
  };
  const mat = choose(assets.matAll, assets.mat);
  const props = choose(assets.propsAll, assets.props);
  const scoped = mat === assets.mat && props === assets.props ? assets : { ...assets, mat, props };
  byDirectory.set(cacheKey, scoped);
  return scoped;
}

/** How many trailing directory names of `file` equal those of the package a `Parent =` reference names. */
function packageDirectoryOverlap(file: string, packagePath: string): number {
  const wanted = packagePath.replace(/\\/g, "/").toLowerCase().split("/").slice(0, -1);
  const held = dirname(file).replace(/\\/g, "/").toLowerCase().split("/");
  let overlap = 0;
  while (overlap < wanted.length && overlap < held.length && wanted[wanted.length - 1 - overlap] === held[held.length - 1 - overlap]) overlap += 1;
  return overlap;
}

/**
 * The one copy that shares the most trailing directories with the named package; undefined on no overlap or a tie. This is
 * a heuristic that orders material copies, not proof of which package is named: graph textures match whole package paths
 * (`gamePackageOfSource`).
 */
function copyInPackage(copies: readonly string[], packagePath: string): string | undefined {
  const scored = copies.map((copy) => ({ copy, overlap: packageDirectoryOverlap(copy, packagePath) })).sort((a, b) => b.overlap - a.overlap);
  const [best, next] = scored;
  return best !== undefined && best.overlap > 0 && best.overlap > (next?.overlap ?? 0) ? best.copy : undefined;
}

/**
 * The `/Game` mount prefixes a source root holds, relative to that root. The pack's `Content` folder mounts as `/Game`,
 * so `<root>/Content/...` is `Content`, `<root>/X/Content/...` is a single wrapped project's `X/Content`, and a root that
 * is itself `Content` is the empty prefix. A deeper `Content` (a plugin or nested package) is not a Game mount. A Fab
 * staging download dir often wraps the project, so this finds `Paragon/Content` rather than requiring `Content` at the
 * top; several wrapped projects give several prefixes, which a reference cannot tell apart (see `gamePackageOfSource`).
 */
function contentMounts(root: string, files: readonly string[]): string[] {
  if (basename(root).toLowerCase() === "content") return [""];
  const mounts = new Set<string>();
  for (const file of files) {
    const segments = relative(root, file).split(sep);
    const index = segments.findIndex((segment) => segment.toLowerCase() === "content");
    if (index === 0) mounts.add("Content");
    else if (index === 1) mounts.add(`${segments[0]}/Content`);
  }
  return [...mounts];
}

/**
 * The `/Game` package a source file holds under `mount`, in the form `texturePackageKey` gives: with mount `Content`,
 * `<root>/Content/A/T_X.uasset` is `game/a/t_x`. A file outside the mount names no package: undefined.
 */
function gamePackageOfSource(root: string, file: string, mount: string): string | undefined {
  const within = relative(root, file).split(sep).join("/");
  const prefix = mount.toLowerCase();
  if (prefix === "") {
    // The root itself is the `Content` folder: only a path that stays inside it names a package.
    if (within === ".." || within.startsWith("../")) return undefined;
  } else if (!within.toLowerCase().startsWith(`${prefix}/`)) {
    // The file must sit under the mount, not merely share its leading characters: `Derived/A/T_X` is not
    // `Content/A/T_X`, however the old fixed-length slice would fall.
    return undefined;
  }
  const after = prefix === "" ? within : within.slice(mount.length + 1);
  const stem = after.slice(0, after.length - extname(after).length);
  return stem.length > 0 ? `game/${stem.toLowerCase()}` : undefined;
}

const parentScoped = new WeakMap<ExportedAssets, Map<string, ExportedAssets>>();

/**
 * A parent material is named by basename in the sidecar maps, so two packages that share one (`MI_Leafs_Inst` under
 * `DeadTrees/` and `GreenTrees/`) collapse onto whichever was indexed last. The instance's `Parent =` line names the
 * package it really inherits from; this follows the chain from `startName` and points each ambiguous ancestor at the
 * `.mat` / `.props.txt` that sits in that package's directory. Anything it cannot place keeps the existing pick.
 */
export function scopeParentChain(assets: ExportedAssets, startName: string): ExportedAssets {
  if (assets.propsAll === undefined) return assets;
  const known = parentScoped.get(assets) ?? new Map<string, ExportedAssets>();
  parentScoped.set(assets, known);
  const cached = known.get(startName);
  if (cached) return cached;
  let mat: Map<string, string> | undefined;
  let props: Map<string, string> | undefined;
  const visited = new Set<string>();
  let path = assets.props.get(startName);
  for (let depth = 0; path !== undefined && depth < 8; depth += 1) {
    const text = readMaterialSidecar(path);
    if (!text) break;
    const { parent, parentPackage } = parsePropsFile(text);
    if (parent === undefined || visited.has(parent)) break;
    visited.add(parent);
    const copies = assets.propsAll.get(parent) ?? [];
    const matching = parentPackage !== undefined && copies.length > 1 ? copyInPackage(copies, parentPackage) : undefined;
    if (matching !== undefined && matching !== (props ?? assets.props).get(parent)) {
      props ??= new Map(assets.props);
      props.set(parent, matching);
      const sibling = (assets.matAll?.get(parent) ?? []).find((copy) => dirname(copy) === dirname(matching));
      if (sibling !== undefined) {
        mat ??= new Map(assets.mat);
        mat.set(parent, sibling);
      }
    }
    path = (props ?? assets.props).get(parent);
  }
  const scoped = mat === undefined && props === undefined ? assets : { ...assets, mat: mat ?? assets.mat, props: props ?? assets.props };
  known.set(startName, scoped);
  return scoped;
}

function mergeExported(left: ExportedAssets, right: ExportedAssets): ExportedAssets {
  const merge = (first: Map<string, string>, second: Map<string, string>): Map<string, string> =>
    new Map([...first, ...second]);
  const ambiguousPng = new Set([...(left.ambiguousPng ?? []), ...(right.ambiguousPng ?? [])]);
  for (const [name, file] of right.png) if (left.png.has(name) && left.png.get(name) !== file) ambiguousPng.add(name);
  return {
    gltf: merge(left.gltf, right.gltf),
    psa: merge(left.psa, right.psa),
    mat: merge(left.mat, right.mat),
    props: merge(left.props, right.props),
    matAll: mergeCandidates(left.matAll, right.matAll),
    propsAll: mergeCandidates(left.propsAll, right.propsAll),
    png: merge(left.png, right.png),
    pngAll: mergeCandidates(left.pngAll, right.pngAll),
    ambiguousPng,
    audio: merge(left.audio, right.audio),
    dna: merge(left.dna, right.dna),
  };
}

/**
 * Re-resolves the PNG index from every candidate a merge collected: byte-identical copies of one basename
 * collapse to a single representative, while copies holding different bytes stay `ambiguous`. Without this a
 * texture exported into two folders would be a conflict even when both copies are the very same image.
 */
async function refreshPngIndex(assets: ExportedAssets): Promise<ExportedAssets> {
  if (assets.pngAll === undefined) return assets;
  const { png, ambiguousPng } = await resolvePngByContent(assets.pngAll);
  return { ...assets, png, ambiguousPng };
}

// Some material exports carry editor previews, and the converter ships no image at all for a package whose source it cannot decode.
// Prefer a larger export from the unique source package, and take it when the material exports have none,
// preserving existing choices when a name is ambiguous.
async function preferStandaloneResolution(assets: ExportedAssets, standalone: ReadonlyMap<string, string>): Promise<ExportedAssets> {
  const sharp = (await import("sharp")).default;
  const pixels = async (path: string): Promise<number> => {
    // An unreadable PNG counts as empty: it never wins, and the packager reports it where it binds it.
    const metadata = await sharp(path, { limitInputPixels: 268_435_456, unlimited: true }).metadata().catch(() => undefined);
    return (metadata?.width ?? 0) * (metadata?.height ?? 0);
  };
  let png: Map<string, string> | undefined;
  for (const [name, exported] of standalone) {
    const indexed = assets.png.get(name);
    if (indexed === exported || assets.ambiguousPng?.has(name)) continue;
    if (indexed === undefined || (await pixels(exported)) > (await pixels(indexed))) (png ??= new Map(assets.png)).set(name, exported);
  }
  return png === undefined ? assets : { ...assets, png };
}

async function indexGlbs(root: string): Promise<Map<string, string>> {
  const glbs = new Map<string, string>();
  for (const file of await listFiles(root).catch(() => [])) {
    const name = basename(file.path);
    if (name.toLowerCase().endsWith(".glb")) glbs.set(name.slice(0, -4), file.path);
  }
  return glbs;
}

function indexMeshLodGlbs(glbs: ReadonlyMap<string, string>, name: string): Map<number, string> {
  const lods = new Map<number, string>();
  const base = name.toLowerCase();
  for (const [stem, path] of glbs) {
    const lower = stem.toLowerCase();
    if (lower === base) {
      lods.set(0, path);
      continue;
    }
    const prefix = `${base}_lod`;
    if (!lower.startsWith(prefix)) continue;
    const lod = Number(lower.slice(prefix.length));
    if (Number.isInteger(lod) && lod >= 0) lods.set(lod, path);
  }
  return lods;
}

/**
 * The adapter's `Gameplay/<selector>.json` sidecars, by lower-cased selector (the package path
 * without its extension, the same `entry.selector` the importer uses). PRD-582.
 */
async function indexGameplaySidecars(root: string): Promise<Map<string, string>> {
  const sidecars = new Map<string, string>();
  const gameplayRoot = join(root, "Gameplay");
  for (const file of await listFiles(gameplayRoot).catch(() => [])) {
    if (!file.path.toLowerCase().endsWith(".json")) continue;
    const selector = relative(gameplayRoot, file.path).split(sep).join("/").slice(0, -".json".length);
    sidecars.set(selector.toLowerCase(), file.path);
  }
  return sidecars;
}

/** A raw SoundCue sidecar with the source package selector it came from. PRD-582. */
interface CueSidecar {
  readonly path: string;
  /** True only for the old flat raw Audio/<name>.cue.json layout. */
  readonly legacyFlat: boolean;
  /** The cue's own package selector, e.g. `Content/Audio/SC_Footstep`. */
  readonly selector: string;
  /** The cue asset name, e.g. `SC_Footstep`. */
  readonly name: string;
}

/**
 * The adapter's `Audio/<selector>/<cue>.cue.json` sidecars, keyed by the full selector
 * (`<package-selector>/<cue-name>`). A flattened `Audio/<cue>.cue.json` from an older build is
 * still accepted, with its bare name standing in for the package selector. PRD-582.
 */
async function indexCueSidecars(root: string): Promise<Map<string, CueSidecar>> {
  const cues = new Map<string, CueSidecar>();
  const audioRoot = join(root, "Audio");
  for (const file of await listFiles(audioRoot).catch(() => [])) {
    const rel = relative(audioRoot, file.path).split(sep).join("/");
    if (!rel.toLowerCase().endsWith(".cue.json")) continue;
    const withoutExt = rel.slice(0, -".cue.json".length);
    const slash = withoutExt.lastIndexOf("/");
    const selector = slash >= 0 ? withoutExt.slice(0, slash) : withoutExt;
    const name = slash >= 0 ? withoutExt.slice(slash + 1) : withoutExt;
    cues.set(withoutExt.toLowerCase(), { path: file.path, selector, name, legacyFlat: slash < 0 });
  }
  return cues;
}

/** Raw GroomAsset editor payloads by asset name, largest first: only one of a package's compressed
 * trailers is the hair description, and the decoder recognises it by consuming all of it. */
async function indexGroomPayloads(root: string): Promise<Map<string, string[]>> {
  const payloads = new Map<string, { readonly path: string; readonly size: number }[]>();
  for (const file of await listFiles(root).catch(() => [])) {
    const name = basename(file.path);
    const match = /^(.*)\.payload\d+\.bin$/i.exec(name);
    if (!match?.[1]) continue;
    const forName = payloads.get(match[1]) ?? [];
    forName.push(file);
    payloads.set(match[1], forName);
  }
  return new Map(
    [...payloads].map(([name, files]) => [
      name,
      files.sort((left, right) => right.size - left.size).map((file) => file.path),
    ]),
  );
}

const MODERN_ENGINE_FALLBACKS = ["5.7", "5.6", "5.5", "5.4", "5.3", "5.2", "5.1", "5.0"] as const;

function isEngineProfileMismatch(output: string): boolean {
  return /CUE4Parse could not decode|ParserException|Invalid FString length|UnknownEngineVersion|No StaticMesh, SkeletalMesh, Texture2D, TextureCube, SoundWave, or structured-data output was produced/i.test(output);
}

/**
 * The `--engine` profile a `UE_x.y` format hint names, when it is one of the modern converter's fallback profiles. The selector is
 * parsed as every other one is (`dumpEngineArg`), so a padded hint is the hint it names and a malformed one is no hint at all.
 */
function modernHintProfile(formatHint: string | undefined): string | undefined {
  const profile = formatHint === undefined ? undefined : dumpEngineArg(formatHint);
  return profile !== undefined && (MODERN_ENGINE_FALLBACKS as readonly string[]).includes(profile) ? profile : undefined;
}

/**
 * The graph dump under a format hint: the hinted profile first, then the one unhinted run the dump made before hints existed, and
 * only after a profile mismatch. An engine the request names is the one profile the dump runs, and the hint does not override it.
 */
function dumpGraphsUnderHint(profile: string): typeof dumpMaterialGraphs {
  return async (sourceDir, options = {}) => {
    if (options.engine !== undefined) return dumpMaterialGraphs(sourceDir, options);
    try {
      return await dumpMaterialGraphs(sourceDir, { ...options, engine: profile });
    } catch (error) {
      if (!isEngineProfileMismatch(error instanceof Error ? error.message : String(error))) throw error;
      return dumpMaterialGraphs(sourceDir, options);
    }
  };
}

/**
 * The converter explains a texture it could not write on stderr (`threenative-texture-failure
 * <name>: <reason>; <evidence>`), ahead of the generic "no output" exception. Surfacing that line
 * turns a bare exit code into a stated pack limitation, such as pixel data that is not in the pack.
 */
export function modernConverterFailureCause(output: { readonly stdout: string; readonly stderr: string }): string | undefined {
  const lines = `${output.stderr}\n${output.stdout}`.split(/\r?\n/);
  const explained = lines.find((line) => line.startsWith("threenative-texture-failure "));
  const cause = explained?.slice("threenative-texture-failure ".length)
    ?? lines.find((line) => /^Unhandled exception\. /.test(line))?.replace(/^Unhandled exception\. [\w.]+: /, "");
  const trimmed = cause?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > 800 ? `${trimmed.slice(0, 800)}…` : trimmed;
}

/**
 * The converter's "no decodable pixel data" for this texture, on an RGBA16F source (`sourceFormat=` evidence, with or
 * without the enum's type prefix). That is the one PNG failure the raw RGBA16F route answers; any other format is not.
 */
function isRgba16fPngFailure(cause: string | undefined, name: string): boolean {
  return cause !== undefined && cause.startsWith(`${name}: no decodable pixel data`) && /sourceFormat=(?:\w+::)?TSF_RGBA16F\b/.test(cause);
}

/**
 * Unversioned UE5.6 and UE5.7 packages both use LegacyFileVersion -9, so the package header alone
 * cannot select the serializer. Each attempt writes to a private sibling and only a complete exit
 * zero is renamed into the caller's staging path; failed partial exports never leak forward.
 */
/**
 * Per-axis glTF scale for a mesh: `unit` (centimetres to metres for the MeshDescription converter) times the source
 * model's BuildScale3D, moved from Unreal axes (X, Y, Z) to the exporter's glTF axes. UE Viewer writes (X, Z, Y); the
 * CUE4Parse and MeshDescription converters write (Y, Z, X), both with Unreal's up axis on glTF Y.
 */
export function geometryScaleFor(
  exporter: "umodel" | "converter",
  unit: number,
  buildScale: readonly [number, number, number] | undefined,
): number | readonly [number, number, number] {
  if (!buildScale || buildScale.every((factor) => factor === 1)) return unit;
  const [x, y, z] = buildScale;
  const axes = exporter === "umodel" ? [x, z, y] : [y, z, x];
  return [unit * axes[0]!, unit * axes[1]!, unit * axes[2]!] as const;
}

/** The entries whose package basename another entry shares (case-insensitive), in input order. */
export function sharedBasenames<T extends { readonly package: string }>(entries: readonly T[]): T[] {
  const counts = new Map<string, number>();
  const key = (entry: T): string => basename(entry.package, extname(entry.package)).toLowerCase();
  for (const entry of entries) counts.set(key(entry), (counts.get(key(entry)) ?? 0) + 1);
  return entries.filter((entry) => (counts.get(key(entry)) ?? 0) > 1);
}

export { gamePackageKey };

interface ModernMeshLodMetadata {
  readonly lod: number;
  readonly status: "payload" | "generated" | "unreadable";
  readonly reason?: string;
}

interface ModernMeshMetadata {
  readonly buildScale3D?: readonly [number, number, number];
  readonly lods: readonly ModernMeshLodMetadata[];
}

async function readConverterMeshMetadata(path: string): Promise<ModernMeshMetadata | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const raw = parsed as Record<string, unknown>;
    if (raw.format !== "threenative-static-mesh-metadata" || raw.version !== 1 || !Array.isArray(raw.lods)) return undefined;
    const scale = raw.buildScale3D;
    const buildScale3D = Array.isArray(scale) && scale.length === 3 && scale.every((value) => typeof value === "number" && Number.isFinite(value) && value > 0)
      ? [scale[0] as number, scale[1] as number, scale[2] as number] as const
      : undefined;
    const lods: ModernMeshLodMetadata[] = [];
    for (const item of raw.lods) {
      if (typeof item !== "object" || item === null) continue;
      const row = item as Record<string, unknown>;
      const lod = row.lod;
      const status = row.status;
      if (typeof lod !== "number" || !Number.isInteger(lod) || lod < 0 || (status !== "payload" && status !== "generated" && status !== "unreadable")) continue;
      lods.push({ lod, status, ...(typeof row.reason === "string" ? { reason: row.reason } : {}) });
    }
    return { ...(buildScale3D === undefined ? {} : { buildScale3D }), lods };
  } catch {
    return undefined;
  }
}

async function indexMeshMetadata(root: string): Promise<Map<string, ModernMeshMetadata>> {
  const metadata = new Map<string, ModernMeshMetadata>();
  for (const file of await listFiles(join(root, "Meshes")).catch(() => [])) {
    if (!file.path.toLowerCase().endsWith(".metadata.json")) continue;
    const name = basename(file.path, ".metadata.json");
    const parsed = await readConverterMeshMetadata(file.path);
    if (parsed) metadata.set(name, parsed);
  }
  return metadata;
}

/** The modern converter's `<mesh>.materials.json` (slot material name -> package path), lower-cased; undefined without one. */
async function readConverterMaterialPackages(path: string): Promise<ReadonlyMap<string, string> | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const packages = new Map<string, string>();
    for (const [name, value] of Object.entries(parsed)) if (typeof value === "string" && value.startsWith("/")) packages.set(name.toLowerCase(), value);
    return packages;
  } catch {
    return undefined;
  }
}

async function runModernConverter(
  executable: string,
  sourceDir: string,
  outputDir: string,
  tailArgs: readonly string[],
  limits: { readonly timeoutMs: number; readonly maxOutputBytes: number },
  hintProfile?: string,
) {
  // The hinted profile goes first, and the Set drops the repeat the fallbacks would otherwise run again.
  const attempts = [...new Set<string | undefined>([hintProfile, undefined, ...MODERN_ENGINE_FALLBACKS])];
  let last: Awaited<ReturnType<typeof runBounded>> | undefined;
  for (const engine of attempts) {
    const attempt = `${outputDir}.engine-${engine ?? "auto"}`;
    await rm(attempt, { recursive: true, force: true });
    await mkdir(dirname(attempt), { recursive: true });
    const args = [sourceDir, "--export-dir", attempt, ...tailArgs];
    if (engine) args.push("--engine", engine);
    const converted = await runBounded(executable, args, limits);
    if (converted.code === 0) {
      await rm(outputDir, { recursive: true, force: true });
      await rename(attempt, outputDir);
      return converted;
    }
    last = converted;
    await rm(attempt, { recursive: true, force: true });
    if (!isEngineProfileMismatch(`${converted.stdout}\n${converted.stderr}`)) return converted;
  }
  return last!;
}

/**
 * Rebuilds one Unreal texture into the channel layout the target glTF slot expects. Every branch
 * is a named transform declared by `materials.ts` and asserted over synthetic pixels in the tests;
 * nothing here guesses at runtime.
 */
export async function applyTextureTransform(
  input: Buffer,
  transform: TextureTransform,
  maxTextureSize: number | undefined,
  secondaryInput?: Buffer,
): Promise<{ data: Buffer; mimeType: string }> {
  const { default: sharp } = await import("sharp");
  sharp.cache(false);
  const base = () => {
    const pipeline = sharp(input, { limitInputPixels: 268_435_456, unlimited: true });
    return maxTextureSize
      ? pipeline.resize({
          width: maxTextureSize,
          height: maxTextureSize,
          fit: "inside",
          withoutEnlargement: true,
        })
      : pipeline;
  };

  if (transform === "none") {
    // Re-encoding an untouched image would cost minutes across a full pack and change nothing.
    if (maxTextureSize === undefined) return { data: input, mimeType: "image/png" };
    return { data: await base().png({ compressionLevel: 6 }).toBuffer(), mimeType: "image/png" };
  }

  const { data, info } = await base()
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pixels = info.width * info.height;
  if (transform === "roughnessToOne") {
    for (let index = 0; index < pixels; index += 1) data[index * 4 + 1] = 255;
    return { data: await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).png({ compressionLevel: 6 }).toBuffer(), mimeType: "image/png" };
  }
  if (transform === "redToBaseColorAlpha" || transform === "blueToBaseColorAlpha") {
    if (!secondaryInput) throw new Error("Opacity source is missing for base-colour alpha composition.");
    const colourMetadata = await sharp(input).metadata();
    const opacityMetadata = await sharp(secondaryInput).metadata();
    // The same UV layout at another resolution is fine (the mask is resized to the colour); another aspect is not.
    const colourAspect = (colourMetadata.width ?? 1) / (colourMetadata.height ?? 1);
    const opacityAspect = (opacityMetadata.width ?? 1) / (opacityMetadata.height ?? 1);
    if (Math.abs(colourAspect / opacityAspect - 1) > 0.01) {
      throw new Error("Opacity and base-colour source dimensions do not match.");
    }
    const mask = await sharp(secondaryInput, { limitInputPixels: 268_435_456, unlimited: true })
      .resize(info.width, info.height, { fit: "fill" })
      .ensureAlpha().raw().toBuffer();
    const channel = transform === "blueToBaseColorAlpha" ? 2 : 0;
    for (let index = 0; index < pixels; index += 1) data[index * 4 + 3] = mask[index * 4 + channel] ?? 0;
    return {
      data: await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).png({ compressionLevel: 6, adaptiveFiltering: true }).toBuffer(),
      mimeType: "image/png",
    };
  }
  const output = Buffer.alloc(pixels * 3);
  let secondary: Buffer | undefined;
  if (transform === "redRoughnessRedMetalness") {
    if (!secondaryInput) throw new Error("Metalness source is missing for metallic-roughness packing.");
    secondary = await sharp(secondaryInput, { limitInputPixels: 268_435_456, unlimited: true })
      .resize(info.width, info.height, { fit: "fill" })
      .removeAlpha()
      .raw()
      .toBuffer();
  }
  for (let index = 0; index < pixels; index += 1) {
    const source = index * 4;
    const target = index * 3;
    const red = data[source] ?? 0;
    const alpha = data[source + 3] ?? 255;
    // glTF metallicRoughness: R is free, G is roughness, B is metalness. Nothing in an Unreal
    // photoscan pack is a metal, so B stays 0 rather than inheriting an unrelated channel.
    const roughness =
      transform === "alphaToRoughness"
        ? alpha
        : transform === "redToRoughness" || transform === "redRoughnessRedMetalness"
          ? red
          : 255 - red;
    output[target] = 255;
    output[target + 1] = roughness;
    output[target + 2] = secondary?.[source - Math.floor(source / 4)] ?? 0;
  }
  return {
    data: await sharp(output, {
      raw: { width: info.width, height: info.height, channels: 3 },
    })
      .png({ compressionLevel: 6 })
      .toBuffer(),
    mimeType: "image/png",
  };
}

const SLOT_ORDER = ["baseColor", "normal", "metallicRoughness", "emissive", "occlusion"] as const;

/**
 * Whether an image can plausibly be a base colour map.
 *
 * Unreal's larger materials do not ship an albedo texture at all: a rock master blends tiling
 * detail materials through a packed mask, and umodel resolves that mask into its `Diffuse` slot
 * because it is where the diffuse chain begins. Binding it as base colour is what turns a
 * limestone cave magenta — the channels are three unrelated masks, not a photograph.
 *
 * A photographed albedo has strongly correlated RGB and low saturation; the pack's masks measure
 * 0.02–0.16 correlation at 0.78–0.84 saturation against 0.97–1.00 at 0.09–0.13 for its real
 * albedos. The thresholds sit in the gap, and the decision is recorded rather than silent.
 */
export interface IAlbedoVerdict {
  readonly isAlbedo: boolean;
  readonly saturation: number;
  readonly channelCorrelation: number;
  readonly spatialVariation: number;
}

const MASK_SATURATION = 0.45;
const ALBEDO_CORRELATION = 0.55;

export async function classifyAlbedo(image: Buffer): Promise<IAlbedoVerdict> {
  const { default: sharp } = await import("sharp");
  const { data, info } = await sharp(image, { limitInputPixels: 268_435_456, unlimited: true })
    .resize(96, 96, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pixels = info.width * info.height;
  let saturation = 0;
  let meanRed = 0;
  let meanGreen = 0;
  let meanBlue = 0;
  for (let index = 0; index < pixels; index += 1) {
    const red = (data[index * 3] ?? 0) / 255;
    const green = (data[index * 3 + 1] ?? 0) / 255;
    const blue = (data[index * 3 + 2] ?? 0) / 255;
    const high = Math.max(red, green, blue);
    const low = Math.min(red, green, blue);
    saturation += high === 0 ? 0 : (high - low) / high;
    meanRed += red;
    meanGreen += green;
    meanBlue += blue;
  }
  saturation /= pixels;
  meanRed /= pixels;
  meanGreen /= pixels;
  meanBlue /= pixels;
  let covariance = 0;
  let varianceRed = 0;
  let varianceGreen = 0;
  let varianceBlue = 0;
  for (let index = 0; index < pixels; index += 1) {
    const red = (data[index * 3] ?? 0) / 255 - meanRed;
    const green = (data[index * 3 + 1] ?? 0) / 255 - meanGreen;
    const blue = (data[index * 3 + 2] ?? 0) / 255 - meanBlue;
    covariance += red * green;
    varianceRed += red * red;
    varianceGreen += green * green;
    varianceBlue += blue * blue;
  }
  const channelCorrelation = covariance / Math.sqrt(varianceRed * varianceGreen || 1e-9);
  const spatialVariation = Math.sqrt(
    (varianceRed + varianceGreen + varianceBlue) / Math.max(1, pixels * 3),
  );
  return {
    // A solid swatch can be fully saturated but is still a legitimate base colour. Packed masks
    // vary spatially; accepting near-uniform images avoids classifying red/blue palette textures
    // as channel masks.
    isAlbedo:
      spatialVariation < 0.03 ||
      saturation < MASK_SATURATION ||
      channelCorrelation > ALBEDO_CORRELATION,
    saturation,
    channelCorrelation,
    spatialVariation,
  };
}

/**
 * Transformed images, shared across every mesh in one import. A ground-tile texture is bound by
 * dozens of meshes and an 8K resize costs seconds, so without this the full pack pays for the same
 * decode over and over. Bounded by bytes rather than entries: one 8K image is worth thousands of
 * small ones.
 */
const TRANSFORMED_IMAGE_BUDGET_BYTES = 1_500_000_000;

export class TransformedImageCache {
  readonly #entries = new Map<string, { data: Buffer; mimeType: string }>();
  #bytes = 0;

  async get(
    key: string,
    produce: () => Promise<{ data: Buffer; mimeType: string }>,
  ): Promise<{ data: Buffer; mimeType: string }> {
    const cached = this.#entries.get(key);
    if (cached) return cached;
    const produced = await produce();
    while (this.#bytes + produced.data.length > TRANSFORMED_IMAGE_BUDGET_BYTES) {
      const oldest = this.#entries.keys().next();
      if (oldest.done) break;
      this.#bytes -= this.#entries.get(oldest.value)?.data.length ?? 0;
      this.#entries.delete(oldest.value);
    }
    this.#entries.set(key, produced);
    this.#bytes += produced.data.length;
    return produced;
  }
}

/** Resolution of the UV-space normal map a surface-reading graph bake is given. */
const SURFACE_MAP_SIZE = 1024;
const surfaceMaps = new WeakMap<Material, SurfaceNormals | null>();

/** The vertex normals of every primitive that uses `material`, laid out in UV space; undefined when there are none to use. */
function surfaceOf(root: Root, material: Material): SurfaceNormals | undefined {
  const known = surfaceMaps.get(material);
  if (known !== undefined) return known ?? undefined;
  const triangles: SurfaceTriangles[] = [];
  for (const mesh of root.listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      if (primitive.getMaterial() !== material) continue;
      const uv = primitive.getAttribute("TEXCOORD_0")?.getArray();
      const normal = primitive.getAttribute("NORMAL")?.getArray();
      if (!uv || !normal) continue;
      triangles.push({ uv, normal, indices: primitive.getIndices()?.getArray() ?? undefined });
    }
  }
  const surface = triangles.length > 0 ? rasteriseSurfaceNormals(triangles, SURFACE_MAP_SIZE) : undefined;
  surfaceMaps.set(material, surface ?? null);
  return surface;
}

/**
 * The mesh's bounding-sphere radius in Unreal units (centimetres), what `ObjectRadius` reads for an unscaled instance: the
 * largest distance of a vertex from the centre of the bounding box. `geometryScale` is the factor still to be applied to the
 * glTF positions (they are metres once it is applied).
 */
function objectRadiusOf(root: Root, geometryScale: number | readonly [number, number, number] | undefined): number | undefined {
  const factors = typeof geometryScale === "number" ? [geometryScale, geometryScale, geometryScale] : geometryScale ?? [1, 1, 1];
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const positions: ArrayLike<number>[] = [];
  for (const mesh of root.listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      const array = primitive.getAttribute("POSITION")?.getArray();
      if (!array) continue;
      positions.push(array);
      for (let at = 0; at + 2 < array.length; at += 3) {
        for (let axis = 0; axis < 3; axis++) {
          const value = array[at + axis]! * factors[axis]!;
          if (value < min[axis]!) min[axis] = value;
          if (value > max[axis]!) max[axis] = value;
        }
      }
    }
  }
  if (positions.length === 0 || !Number.isFinite(min[0]!)) return undefined;
  const centre = [0, 1, 2].map((axis) => (min[axis]! + max[axis]!) / 2);
  let radius = 0;
  for (const array of positions) {
    for (let at = 0; at + 2 < array.length; at += 3) {
      const distance = Math.hypot(array[at]! * factors[0]! - centre[0]!, array[at + 1]! * factors[1]! - centre[1]!, array[at + 2]! * factors[2]! - centre[2]!);
      if (distance > radius) radius = distance;
    }
  }
  return radius * 100;
}

function attachTexture(
  material: Material,
  binding: MaterialTextureBinding,
  texture: Texture,
): void {
  switch (binding.slot) {
    case "baseColor":
      material.setBaseColorTexture(texture);
      material.setBaseColorFactor([1, 1, 1, 1]);
      return;
    case "normal":
      material.setNormalTexture(texture);
      return;
    case "emissive":
      material.setEmissiveTexture(texture);
      material.setEmissiveFactor([1, 1, 1]);
      return;
    case "metallicRoughness":
      material.setMetallicRoughnessTexture(texture);
      material.setMetallicFactor(0);
      material.setRoughnessFactor(1);
      return;
    case "occlusion":
      material.setOcclusionTexture(texture);
      return;
  }
}

export interface PackagedModel {
  readonly vertices: number;
  readonly primitives: number;
  readonly skins: number;
  readonly joints: number;
  readonly morphTargets: number;
  readonly animations: number;
  readonly attachedPsa: readonly string[];
  readonly existingPsa: readonly string[];
  readonly incompatiblePsa: readonly string[];
  /** A clip that was not attached, with the precise reason, so it is never silently dropped. */
  readonly unresolvedPsa: readonly AttachedPsaUnresolved[];
  /** Provenance for every attached or existing clip, so exported-clip identities carry their package. */
  readonly psaClips: readonly AttachedPsaClip[];
  readonly bounds: [number, number, number];
  readonly sections: ImportedMaterialSection[];
  readonly prunedUvSets: number;
  readonly droppedTangents: number;
  /** UV components stored as the half-float saturation value (|x| >= 65504), reset to 0 so none reaches glTF. */
  readonly saturatedUvs: number;
  /** Seam-duplicated render vertices given the morph delta their twin already carried. */
  readonly repairedMorphDeltas: number;
  /** Co-located vertices whose morph deltas disagreed in a way no single value could repair. */
  readonly conflictingMorphDeltas: number;
  /** PRD-582 sockets, collision and physics reference attached to this document, when one was supplied. */
  readonly gameplay?: AttachedGameplay;
}

/** Two co-located vertices are the same source vertex when their positions agree to this far. */
const SEAM_POSITION_EPSILON = 1e-6;
/** A delta at or below this is a value no renderer can see, so it is not a delta. */
const SEAM_DELTA_EPSILON = 1e-6;

/**
 * A glTF export splits one render vertex into a copy per UV and normal seam, and Unreal's morph
 * export writes a source vertex's delta to a single one of those copies. The skin then tears open
 * along the seam: one copy moves, its identical twin stays put. Every co-located copy that shares a
 * skin has to carry the same delta, so a group of them is given the value its delta-carrying
 * member already has. Two members that disagree are left exactly as exported — picking either would
 * move a vertex the source data put somewhere else — and counted.
 */
function repairSeamMorphDeltas(primitive: Primitive): { readonly repaired: number; readonly conflicting: number } {
  const targets = primitive.listTargets();
  const position = primitive.getAttribute("POSITION");
  const joints = primitive.getAttribute("JOINTS_0");
  const weights = primitive.getAttribute("WEIGHTS_0");
  if (targets.length === 0 || !position || !joints || !weights) return { repaired: 0, conflicting: 0 };

  const positionArray = position.getArray();
  const jointArray = joints.getArray();
  const weightArray = weights.getArray();
  const positionSize = position.getElementSize();
  const jointSize = joints.getElementSize();
  const weightSize = weights.getElementSize();
  if (!positionArray || !jointArray || !weightArray) return { repaired: 0, conflicting: 0 };

  // The seams belong to the mesh, not to a morph, so the groups are built once and reused for
  // every target. Two vertices join a group only when they are co-located AND bound to the same
  // joints with the same weights, because a vertex on a different skin is a different vertex no
  // matter how close it lies to this one.
  const groups = new Map<string, number[]>();
  for (let index = 0; index < position.getCount(); index += 1) {
    let key = "";
    for (let axis = 0; axis < positionSize; axis += 1) {
      key += `${Math.round((positionArray[index * positionSize + axis] ?? 0) / SEAM_POSITION_EPSILON)},`;
    }
    for (let slot = 0; slot < jointSize; slot += 1) key += `/${jointArray[index * jointSize + slot]}`;
    for (let slot = 0; slot < weightSize; slot += 1) key += `/${weightArray[index * weightSize + slot]}`;
    const group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  }

  let repaired = 0;
  let conflicting = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const target of targets) {
      for (const delta of target.listAttributes()) {
        const array = delta.getArray();
        if (!array) continue;
        const size = delta.getElementSize();
        // The first member carrying a delta is the value the rest of the group has to take, unless
        // a second member carries a different one — then neither is right, and neither is moved.
        let carrier = -1;
        let agreed = true;
        for (const member of group) {
          let magnitude = 0;
          for (let axis = 0; axis < size; axis += 1) {
            magnitude = Math.max(magnitude, Math.abs(array[member * size + axis] ?? 0));
          }
          if (magnitude <= SEAM_DELTA_EPSILON) continue;
          if (carrier === -1) {
            carrier = member;
            continue;
          }
          for (let axis = 0; axis < size; axis += 1) {
            if (
              Math.abs((array[member * size + axis] ?? 0) - (array[carrier * size + axis] ?? 0)) >
              SEAM_DELTA_EPSILON
            ) {
              agreed = false;
            }
          }
          if (!agreed) break;
        }
        if (carrier === -1) continue;
        if (!agreed) {
          conflicting += 1;
          continue;
        }
        for (const member of group) {
          if (member === carrier) continue;
          let written = false;
          for (let axis = 0; axis < size; axis += 1) {
            const value = array[carrier * size + axis] ?? 0;
            if (array[member * size + axis] === value) continue;
            array[member * size + axis] = value;
            written = true;
          }
          if (written) repaired += 1;
        }
      }
    }
  }
  return { repaired, conflicting };
}

/**
 * Reads one UE Viewer glTF, replaces its debug-colour materials with the reconstructed PBR ones,
 * embeds every bound image, and writes a self-contained GLB.
 */
/**
 * glTF-Transform interleaves vertex attributes by default. ThreeNative's native host rejects an
 * interleaved buffer view outright — `createRenderPipeline` fails on every mesh that uses one — so
 * an interleaved GLB is a source asset that renders on the web and cannot be packaged for desktop
 * or mobile at all. Separate is the only layout this importer writes.
 */
function separateLayoutIO(): NodeIO {
  return new NodeIO()
    .registerExtensions([KHRLightsPunctual, EXTMeshGPUInstancing, KHRMaterialsUnlit, KHRMaterialsSpecular])
    .setVertexLayout(VertexLayout.SEPARATE);
}

/** Builds a tiny swatch mesh per material so GLTFLoader returns normal Three.js materials. */
async function writeMaterialLibrarySource(
  path: string,
  entries: readonly { readonly libraryName: string; readonly package: string }[],
): Promise<void> {
  const document = new Document();
  const buffer = document.createBuffer();
  const position = document
    .createAccessor("POSITION")
    .setType("VEC3")
    .setArray(new Float32Array([-0.45, -0.45, 0, 0.45, -0.45, 0, 0.45, 0.45, 0, -0.45, 0.45, 0]))
    .setBuffer(buffer);
  const normal = document
    .createAccessor("NORMAL")
    .setType("VEC3")
    .setArray(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]))
    .setBuffer(buffer);
  const uv = document
    .createAccessor("TEXCOORD_0")
    .setType("VEC2")
    .setArray(new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]))
    .setBuffer(buffer);
  const indices = document
    .createAccessor("indices")
    .setType("SCALAR")
    .setArray(new Uint16Array([0, 1, 2, 0, 2, 3]))
    .setBuffer(buffer);
  const scene = document.createScene("Unreal Material Library");
  const columns = Math.max(1, Math.ceil(Math.sqrt(entries.length)));
  for (const [index, entry] of entries.entries()) {
    const material = document.createMaterial(entry.libraryName);
    const primitive = document
      .createPrimitive()
      .setIndices(indices)
      .setAttribute("POSITION", position)
      .setAttribute("NORMAL", normal)
      .setAttribute("TEXCOORD_0", uv)
      .setMaterial(material);
    const mesh = document.createMesh(entry.libraryName).addPrimitive(primitive);
    const node = document
      .createNode(entry.libraryName)
      .setMesh(mesh)
      .setTranslation([index % columns, -Math.floor(index / columns), 0])
      .setExtras({ unrealPackage: entry.package, materialSwatch: true });
    scene.addChild(node);
  }
  await mkdir(dirname(path), { recursive: true });
  await separateLayoutIO().write(path, document);
}

/**
 * Drops COLOR_0 from the primitives that render with `material` when the material's dumped graph shows its BaseColor
 * path does not read VertexColor; returns the limitation to record, or undefined when nothing was dropped (no colour
 * buffer, no graph baker, or a graph that is unknown or reads VertexColor).
 */
export async function dropUnreadVertexColours(
  root: ReturnType<Document["getRoot"]>,
  material: Material,
  graphBaker: GraphBaker | undefined,
  probe: () => GraphBakeRequest,
): Promise<string | undefined> {
  if (!graphBaker || !usesVertexColors(root, material)) return undefined;
  const outcome = await graphBaker(probe());
  if (outcome.vertexColorOnBaseColor !== false) return undefined;
  const dropped = dropVertexColours(root, material);
  return dropped === 0
    ? undefined
    : `Vertex colours (COLOR_0) dropped from ${dropped} primitive(s): ${outcome.graphMaterial ?? "the material"}'s BaseColor does not read VertexColor, so Unreal ignores them, while a glTF client would multiply them into the base colour.`;
}

/** Removes COLOR_0 from every primitive that renders with `material`; returns how many primitives lost it. */
function dropVertexColours(root: ReturnType<Document["getRoot"]>, material: Material): number {
  let dropped = 0;
  for (const mesh of root.listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      if (primitive.getMaterial() !== material) continue;
      const colour = primitive.getAttribute("COLOR_0");
      if (!colour) continue;
      primitive.setAttribute("COLOR_0", null);
      dropped += 1;
      if (colour.listParents().every((parent) => parent.propertyType === "Root")) colour.dispose();
    }
  }
  return dropped;
}

/** True when any primitive that renders with `material` carries a COLOR_0 attribute. */
function usesVertexColors(root: ReturnType<Document["getRoot"]>, material: Material): boolean {
  return root
    .listMeshes()
    .some((mesh) => mesh.listPrimitives().some((primitive) => primitive.getMaterial() === material && primitive.getAttribute("COLOR_0") !== null));
}

/** Glass, mirror and light sections keep their named PBR fallbacks; no graph bake is attempted for them. */
/**
 * What the exported instance chain from `name` says about static switches. `overridden`: a link overrides one. `incomplete`: a
 * parent the chain names has no exported props, so the switches it inherits are not in the export; the graph baker reads them
 * from the qualified instance records, and the caller probes it. `clean`: every link read and none overrides a switch.
 */
function chainSwitchEvidence(name: string, readProps: (name: string) => string | undefined): "overridden" | "incomplete" | "clean" {
  const visited = new Set<string>();
  let current: string | undefined = name;
  // The package the previous link's `Parent =` line named, when it names one.
  let named: string | undefined;
  for (let depth = 0; current && visited.size < 16 && !visited.has(current); depth += 1) {
    visited.add(current);
    const text = readProps(current);
    // The material's own props are optional evidence. A parent without props makes the chain incomplete only when the pack could hold
    // it: an engine master has no qualified record to read, so a probe could not settle its switches either.
    if (!text) return depth === 0 || (named !== undefined && isEngineReference(named)) ? "clean" : "incomplete";
    const props = parsePropsFile(text);
    if (props.switchOverrides.length > 0) return "overridden";
    current = props.parent;
    named = props.parentPackage;
  }
  return "clean";
}

function hasNamedFallback(materialName: string): boolean {
  const lower = materialName.toLowerCase();
  return lower.includes("glass") || lower.includes("mirror") || /(?:^|_)light(?:_|$)/.test(lower);
}

/**
 * Whether the graph's active Normal proves the flattened normal maps stale: a known proof that names none of them (a namesake in another
 * package counts as the same texture). The input glTF material's own normal map is judged on its own identity (`inputNormalVerdict`).
 */
function normalProvenStale(proof: NormalDependencies | undefined, flattened: readonly string[]): boolean {
  if (proof?.status !== "known" || flattened.length === 0) return false;
  return flattened.every((name) => proof.textures.every((texture) => texture.name.toLowerCase() !== name.toLowerCase()));
}

/** The basename of a glTF texture's name or URI, without its image extension: the only part of a source name the match uses. */
function textureBaseName(value: string | null | undefined): string {
  return (value ?? "").split(/[\\/]/).pop()!.replace(/\.(png|jpe?g|tga|dds|webp|bmp)$/i, "");
}

/**
 * The input glTF material's own normal map, judged on its identity (its name and URI, by basename) against the graph's active Normal
 * and the flattened normal the proof dropped (`dropped`). A known proof that reads no texture clears it. A name the graph reads keeps
 * it, matched by basename only. The name of a dropped flattened normal clears it, since that texture is proved absent. Any other name,
 * or none, keeps it unverified.
 */
function inputNormalVerdict(proof: NormalDependencies | undefined, names: readonly string[], dropped: readonly string[]): { readonly cleared: boolean; readonly note: string } {
  const identities = names.map(textureBaseName).filter((name) => name !== "");
  const label = identities[0] ?? "The input glTF normal";
  if (proof?.status !== "known") return { cleared: false, note: `${label} kept as the normal map, unverified: ${proof?.reason ?? "the graph's active Normal was not read"}.` };
  if (proof.textures.length === 0) return { cleared: true, note: `${label} is omitted: the graph's active Normal reads no texture.` };
  const reads = proof.textures.map((texture) => texture.name).join(", ");
  const lower = identities.map((identity) => identity.toLowerCase());
  if (proof.textures.some((texture) => lower.includes(texture.name.toLowerCase()))) {
    return { cleared: false, note: `${label} kept as the input normal map: the graph's active Normal reads a texture of that name (matched by basename only, so a namesake in another package would match too).` };
  }
  if (dropped.some((name) => lower.includes(name.toLowerCase()))) {
    return { cleared: true, note: `${label} is omitted with the stale flattened normal: the graph's active Normal reads ${reads}.` };
  }
  return { cleared: false, note: `${label} kept as the normal map, unverified: it matches neither a texture the graph's active Normal reads (${reads}) nor the dropped flattened normal.` };
}

/**
 * Embeds an identical texture once. The importer keys a file-backed texture by its absolute source path, so the same PNG
 * exported into two isolated folders became two images. glTF-Transform's `dedup` compares bytes and MIME type (names only
 * under `keepUniqueNames`) but never extras or extensions, so this keeps a narrow index per document: a texture merges only
 * into a texture with the same name, MIME type and extras, no extensions, and byte-equal content. Only textures move;
 * TextureInfo samplers, texCoords and factors stay with their materials.
 */
function embedIdenticalTextures(document: Document): void {
  const firstByKey = new Map<string, Texture>();
  const duplicates: [duplicate: Texture, survivor: Texture][] = [];
  for (const texture of document.getRoot().listTextures()) {
    const image = texture.getImage();
    if (!image || texture.listExtensions().length > 0) continue;
    const key = [texture.getName(), texture.getMimeType(), JSON.stringify(texture.getExtras()), createHash("sha256").update(image).digest("hex")].join("\0");
    const first = firstByKey.get(key);
    if (!first) firstByKey.set(key, texture);
    else if (BufferUtils.equals(first.getImage()!, image)) duplicates.push([texture, first]);
  }
  for (const [duplicate, survivor] of duplicates) {
    for (const parent of duplicate.listParents()) if (parent.propertyType !== "Root") parent.swap(duplicate, survivor);
    duplicate.dispose();
  }
}

export async function packageGlb(options: {
  readonly gltfPath: string;
  /** The mesh package's material imports, object name (lower case) -> package path; see `scopeMaterialFiles`. */
  readonly materialPackages?: ReadonlyMap<string, string> | undefined;
  /**
   * Sidecars of the exact material package a section imports, by lower-cased object name, for names several packages
   * share. Merged over the mesh's own index, so the material's parents still resolve.
   */
  readonly importedMaterialAssets?: ReadonlyMap<string, ExportedAssets> | undefined;
  /**
   * The source package of a section, by the section's glTF material name, when the caller knows it exactly (a material library's
   * sections, each named by its own package path). The graph walk opens there before the lookup-name table; never a basename guess.
   */
  readonly sectionMaterialPackages?: ReadonlyMap<string, string> | undefined;
  readonly glbPath: string;
  readonly assets: ExportedAssets;
  readonly maxTextureSize: number | undefined;
  readonly keepAllUvSets: boolean;
  readonly imageCache?: TransformedImageCache;
  /** Written into the glTF `asset.copyright`, so the entitlement travels with the file. */
  readonly copyright?: string | undefined;
  /** Collects textures no glTF slot fits, to be written beside the GLBs. */
  readonly sidecars?: Map<string, string>;
  /**
   * Multiplies positions before writing; uncooked MeshDescription coordinates are centimetres. A triple scales the
   * glTF x, y and z axes separately (UE Viewer's `BuildScale3D`, see `mesh-build-scale.ts`).
   */
  readonly geometryScale?: number | readonly [number, number, number];
  /** Standalone ActorX animations exported by UE Viewer and matched to this model's joints. */
  readonly psaFiles?: readonly PsaFile[];
  /**
   * The canonical package path of this mesh's skeleton. A clip whose own skeleton provenance names a
   * different package is not attached, so two rigs that share bone names but not a skeleton never
   * receive each other's clips. Absent when the mesh's skeleton package is unknown (legacy route).
   */
  readonly skeleton?: string;
  /**
   * Whether a clip that names a canonical skeleton may attach by bone name to this mesh when its own
   * skeleton package is unknown. The importer sets this only when this is the sole skeletal candidate,
   * so a modern clip is never cross-attached to an arbitrary same-bone rig.
   */
  readonly allowUnknownSkeleton?: boolean;
  /**
   * PRD-582 gameplay data for this package: the adapter's `Gameplay/<selector>.json`, plus the linked
   * PhysicsAsset when the mesh names one. Attached to the document as socket nodes, collision extras
   * and a physics-asset reference before the GLB is written.
   */
  readonly gameplay?: { readonly data: RawGameplaySidecar; readonly physics?: { readonly asset: string; readonly physics: ConvertedPhysics } } | undefined;
  /**
   * The factor gameplay data is converted by. The CUE4Parse adapter writes centimetres, while the
   * GLB it writes beside them is already metres, so this is 0.01 even when the mesh's own
   * `geometryScale` is 1.
   */
  readonly gameplayScale?: number | readonly [number, number, number];
  /** Unique library material name -> Unreal object basename used for sidecar lookup. */
  readonly materialLookupNames?: ReadonlyMap<string, string>;
  /** Per-material isolated exports, required when two packages share an object basename. */
  readonly materialAssets?: ReadonlyMap<string, ExportedAssets>;
  /** Scoped authored source lookup; library names are resolved to exact source packages. */
  readonly sourceMaterial?: (name: string, lookupName: string) => SourceMaterial | undefined | Promise<SourceMaterial | undefined>;
  /** Bakes the Unreal material graph for a section no texture binding gave a base colour (PRD-538). */
  readonly graphBaker?: GraphBaker | undefined;
  /** Lazily answers whether the mesh package names the engine default material; asked only for an unresolved section. */
  readonly namesEngineDefaultMaterial?: (() => Promise<boolean>) | undefined;
  readonly onMaterialResolved?: ((request: ResolveMaterialRequest) => void) | undefined;
  /** Collects texture name -> source PNG path for every texture embedded without a pixel transform. */
  readonly proofSources?: Map<string, string[]> | undefined;
  /** Source textures with no mip chain in Unreal; a cut-out card sampling one keeps an unmipped sampler. */
  readonly noMipmapTextures?: ReadonlySet<string> | undefined;
}): Promise<PackagedModel> {
  const io = separateLayoutIO();
  const document = await io.read(options.gltfPath);
  const root = document.getRoot();
  const psa = attachPsaAnimations(document, options.psaFiles ?? [], {
    ...(options.skeleton === undefined ? {} : { skeleton: options.skeleton }),
    ...(options.allowUnknownSkeleton === undefined ? {} : { allowUnknownSkeleton: options.allowUnknownSkeleton }),
  });
  const gameplay = options.gameplay
    ? attachGameplayData(document, options.gameplay.data, {
        meshName: basename(options.glbPath, ".glb"),
        geometryScale: options.gameplayScale ?? options.geometryScale ?? 1,
        ...(options.gameplay.physics === undefined ? {} : { physics: options.gameplay.physics }),
      })
    : undefined;
  // A provenance record that lives only in a sibling report is one `cp` away from being lost.
  // ThreeNative's own asset health check reads this field, so an imported asset that cannot say
  // where it came from is reported as unknown rather than quietly assumed fine.
  // glTF-Transform owns `generator` on write, so the provenance rides in `copyright` alone.
  if (options.copyright) root.getAsset().copyright = options.copyright;
  const sections: ImportedMaterialSection[] = [];
  const cache = new Map<string, Texture>();
  const scalarRoughnessTextures = new Map<Texture, Texture>();
  let prunedUvSets = 0;
  let droppedTangents = 0;
  let saturatedUvs = 0;
  let repairedMorphDeltas = 0;
  let conflictingMorphDeltas = 0;
  const rejectedMasks: UnsupportedTexture[] = [];
  const sharedGraphs = new Map<ExportedAssets, Map<string, Set<string>>>();
  const meshAssets = scopeMaterialFiles(options.assets, dirname(options.gltfPath), options.materialPackages);
  const importedAssets = new Map<string, ExportedAssets>();
  const assetsFor = (name: string, lookup: string): ExportedAssets => {
    const own = options.materialAssets?.get(name);
    if (own) return own;
    const isolated = options.importedMaterialAssets?.get(lookup.toLowerCase());
    if (!isolated) return meshAssets;
    const known = importedAssets.get(lookup.toLowerCase());
    if (known) return known;
    const merged = mergeExported(meshAssets, isolated);
    importedAssets.set(lookup.toLowerCase(), merged);
    return merged;
  };
  // Computed on the first bake that reads ObjectRadius; null when the mesh has no positions.
  let meshRadius: number | null | undefined;
  for (const material of root.listMaterials()) {
    const name = material.getName();
    const lookup = options.materialLookupNames?.get(name) ?? name;
    const assets = assetsFor(name, lookup);
    const path = assets.mat.get(lookup);
    if (!path) continue;
    const text = readMaterialSidecar(path);
    if (!text) continue;
    const graphs = sharedGraphs.get(assets) ?? new Map<string, Set<string>>();
    const names = graphs.get(text) ?? new Set<string>();
    names.add(lookup);
    graphs.set(text, names);
    sharedGraphs.set(assets, graphs);
  }

  for (const [index, material] of root.listMaterials().entries()) {
    const name = material.getName();
    const lookupName = options.materialLookupNames?.get(name) ?? name;
    const unscopedAssets = assetsFor(name, lookupName);
    const materialAssets = scopeParentChain(unscopedAssets, lookupName);
    const availableTextures = new Set(materialAssets.png.keys());
    const graphPath = materialAssets.mat.get(lookupName);
    const graphText = graphPath ? readMaterialSidecar(graphPath) : undefined;
    const graphNames = graphText ? sharedGraphs.get(unscopedAssets)?.get(graphText) : undefined;
    // UE Viewer names a section it could not resolve `dummy_material_<n>` and paints it a debug
    // colour. Shipping that name would put a placeholder into a game asset and let a reader
    // mistake it for a real material, so it is renamed to something that says what it is.
    // CUE4Parse names a section whose slot holds no material `None` (a null package index); Unreal draws it with the
    // engine default material.
    const emptySlot = name === "None";
    const unresolvedSection = emptySlot || /^dummy_material(_\d+)?$/i.test(name);
    if (unresolvedSection && !emptySlot) {
      material.setName(`${basename(options.glbPath, ".glb")}_unresolved_section_${index}`);
    }
    const materialRequest: ResolveMaterialRequest = {
      name: lookupName,
      readMat: (materialName) => {
        const path = materialAssets.mat.get(materialName);
        return path === undefined ? undefined : readMaterialSidecar(path);
      },
      readProps: (materialName) => {
        const path = materialAssets.props.get(materialName);
        return path === undefined ? undefined : readMaterialSidecar(path);
      },
      availableTextures,
      ...(graphNames ? { sharedGraphMaterialNames: graphNames } : {}),
    };
    let resolved: ResolvedMaterial = resolveMaterial(materialRequest);
    options.onMaterialResolved?.(materialRequest);
    {
      // Same-named exports in several folders and none beside the mesh: the pick is the last indexed, not evidence.
      const copies = materialAssets.matAll?.get(lookupName) ?? [];
      const chosen = materialAssets.mat.get(lookupName);
      const imported = options.materialPackages?.get(lookupName.toLowerCase());
      const byImport =
        options.importedMaterialAssets?.has(lookupName.toLowerCase()) === true ||
        (imported !== undefined && copies.length > 1 && copyInPackage(copies, imported) === chosen);
      if (!options.materialAssets?.has(name) && copies.length > 1 && chosen !== undefined && !byImport && dirname(chosen) !== dirname(options.gltfPath)) {
        const folders = [...new Set(copies.map((path) => basename(dirname(path))))].join(", ");
        resolved = {
          ...resolved,
          limitations: [...resolved.limitations, `Material ${lookupName} was exported from ${copies.length} folders (${folders}) and none beside this mesh; the one in ${basename(dirname(chosen))} was used, which may not be the package the mesh references.`],
        };
      }
    }
    let effect: ImportedMaterialEffect | undefined;
    if (emptySlot) {
      effect = {
        kind: "engine-default-material",
        reason: "the mesh assigns no material to this slot (None), so Unreal draws it with its default material (/Engine/EngineMaterials/WorldGridMaterial), an engine asset outside the pack; a Blueprint or component override that supplies the real material at runtime is not part of the mesh",
      };
    } else if (unresolvedSection && (await options.namesEngineDefaultMaterial?.())) {
      effect = {
        kind: "engine-default-material",
        reason: "the mesh package names Unreal's default material (/Engine/EngineMaterials/WorldGridMaterial) and no pack material for this slot; the engine's default is not part of the pack, and a particle emitter or placing actor supplies the real material at runtime",
      };
    } else if (resolved.sourceBlendMode === "BLEND_Additive" || resolved.sourceBlendMode === "BLEND_Modulate") {
      // Evidence from the material itself, not its name or its nodes: an Additive or Modulate material is drawn from its
      // Emissive alone (inferred from the engine's shading model; the shader source is not in the pack), so no albedo exists.
      effect = {
        kind: "additive-blend",
        reason: `${lookupName} has BlendMode ${resolved.sourceBlendMode.slice("BLEND_".length)}: the renderer draws its Emissive only (${resolved.sourceBlendMode === "BLEND_Additive" ? "added to" : "multiplied with"} the scene), so BaseColor is never read and the package has no albedo for it`,
      };
    }
    // The package the section's own source names (a library section), else the mesh's import table: the graph walk opens there
    // (see `GraphBakeRequest.materialPackage`).
    const importedPackage = options.sectionMaterialPackages?.get(name) ?? options.materialPackages?.get(lookupName.toLowerCase());
    const graphRequest = (probe: boolean): GraphBakeRequest => ({
      materialName: material.getName(),
      lookupName,
      ...(importedPackage !== undefined ? { materialPackage: importedPackage } : {}),
      assets: materialAssets,
      probe,
      // A translucent or masked section keeps its cut-out in the graph's Opacity or OpacityMask pin.
      ...(resolved.alphaMode === "BLEND" ? { alpha: "opacity" as const } : resolved.alphaMode === "MASK" ? { alpha: "opacityMask" as const } : {}),
      // Unreal feeds white to VertexColor for a mesh without a colour buffer. One painted primitive using the
      // section makes that claim false, so then VertexColor stays unsupported and is named in the report.
      ...(usesVertexColors(root, material) ? {} : { vertexColor: [1, 1, 1, 1] as const }),
      // A painted, OPAQUE section keeps its COLOR_0: the mesh carries the colour the graph's VertexColor reads. The
      // flag lets the baker accept a graph whose BaseColor is that node's RGB exactly, baking a neutral white residual
      // while COLOR_0 stays authoritative. A translucent section may blend vertex alpha, so it is not flagged.
      ...(resolved.alphaMode === "OPAQUE" && usesVertexColors(root, material) ? { directVertexColor: true } : {}),
      surface: () => surfaceOf(root, material),
      objectRadius: () => {
        if (meshRadius === undefined) meshRadius = objectRadiusOf(root, options.geometryScale) ?? null;
        return meshRadius ?? undefined;
      },
      readProps: (propsName) => {
        const propsPath = materialAssets.props.get(propsName);
        return propsPath === undefined ? undefined : readMaterialSidecar(propsPath);
      },
    });
    // Unreal applies vertex colours only where the material reads VertexColor, but a glTF client multiplies COLOR_0 into
    // the base colour of every primitive that has it. Skeletal meshes often carry black or mask vertex colours a
    // material never reads, which rendered whole characters black. When the material's graph is known and its BaseColor
    // path does not read VertexColor, the attribute is dropped.
    // WorldGridMaterial does not read VertexColor either: a MetaHuman face's RGB region-mask vertex colours turned its
    // empty slots saturated green and cyan in a glTF viewer.
    const defaultMaterialDropped = effect?.kind === "engine-default-material" ? dropVertexColours(root, material) : 0;
    const vertexColourLimitation =
      defaultMaterialDropped > 0
        ? `Vertex colours (COLOR_0) dropped from ${defaultMaterialDropped} primitive(s): Unreal's default material (WorldGridMaterial) does not read VertexColor, so Unreal ignores them, while a glTF client would multiply them into the base colour.`
        : await dropUnreadVertexColours(root, material, options.graphBaker, () => graphRequest(true));
    // A translucent section with a base-colour texture is not otherwise looked at by the graph baker, yet an unlit or
    // additive effect names its emissive mask `Diffuse`. Ask the graph whether Emissive is its only colour output.
    if (
      options.graphBaker &&
      resolved.alphaMode === "BLEND" &&
      resolved.bindings.some((binding) => binding.slot === "baseColor") &&
      !hasNamedFallback(material.getName())
    ) {
      const probed = await options.graphBaker(graphRequest(true));
      if (probed.effect) {
        effect = { kind: "emissive", reason: probed.effect.reason };
        const emissiveMask = resolved.bindings.find((binding) => binding.slot === "baseColor" && probed.effect!.textures.includes(binding.texture));
        resolved = {
          ...resolved,
          bindings: [
            ...resolved.bindings
              // An unlit effect has no specular: the `SpecPower` the exporter read from the same mask is not roughness.
              .filter((binding) => !(emissiveMask && binding.slot === "metallicRoughness" && binding.texture === emissiveMask.texture))
              .map((binding) => (binding === emissiveMask ? { ...binding, slot: "emissive" as const } : binding)),
            // glTF has no additive blending, so the mask also drives alpha: bright where the effect emits, clear where it
            // does not, instead of an opaque sheet. An approximation, named by source "effect" and by the limitation below.
            ...(emissiveMask
              ? [{ slot: "baseColor" as const, texture: emissiveMask.texture, secondaryTexture: emissiveMask.texture, source: "effect" as const, confidence: "heuristic" as const, transform: "redToBaseColorAlpha" as const }]
              : []),
          ],
          limitations: [
            ...resolved.limitations,
            ...(emissiveMask ? [`${emissiveMask.texture} is an emissive mask: it is bound as emissive, and its red channel also drives alpha because glTF has no additive blending.`] : []),
          ],
        };
      }
    }
    // The flattened `.mat` lists the first texture of each class, which is not the branch the instance's parameters pick: a
    // winter spruce's trunk, branch and leaf instances all flattened to the bark atlas, and a recovered parent's texture override
    // moves the active texture with no switch involved. When the probe proves the graph's active BaseColor path does not sample
    // the bound texture, the binding is stale. It is replaced only by a bake of that path that succeeds (its cut-out included,
    // through the graph block below). A bake that fails keeps the flattened binding and reports it unverified: nothing here claims
    // a replacement it did not make.
    let graphReport: ImportedMaterialSection["graph"];
    const switchEvidence = options.graphBaker && !hasNamedFallback(material.getName()) ? chainSwitchEvidence(lookupName, graphRequest(true).readProps) : "clean";
    if (options.graphBaker && switchEvidence !== "clean") {
      const staleBase = resolved.bindings.find((binding) => binding.slot === "baseColor" && binding.source !== "graph");
      // Only the primary albedo decides staleness. The secondary texture is the flattened opacity map, which can share a name
      // with a texture the active branch blends into its base colour; that match would keep the wrong albedo.
      const probed = staleBase ? await options.graphBaker(graphRequest(true)) : undefined;
      const active = probed?.baseColourTextures?.map((texture) => texture.toLowerCase());
      // A known active path decides alone, whatever the switches: a bound texture it does not sample is stale, and one it samples stands
      // with no note. The probe settled that path with the whole chain's parameters (a recovered parent's included), so it proves the
      // exclusion without any switch override. Only an unknown path is judged by the switches; with none overridden it stands unjudged.
      const bound = staleBase?.texture.toLowerCase();
      const stale = bound !== undefined && (active ? !active.includes(bound) : probed?.switchOverridden !== false);
      // A bound texture the path does sample is still only part of the colour when a switch the chain itself overrides picks a branch
      // that blends it with other textures (a tint-by-mask lerp): the flattened binding is that albedo alone. Without an override the
      // path is the master's default and the binding stands as before.
      const partial = bound !== undefined && active !== undefined && active.length > 1 && active.includes(bound) && probed?.switchOverridden === true;
      if (staleBase && (stale || partial)) {
        const baked = await options.graphBaker(graphRequest(false));
        if (baked.status === "baked") {
          // texturesUsed lists the base colour's samples only (the cut-out compiles separately), so the same primary test applies.
          if (partial || !baked.texturesUsed.some((used) => used.toLowerCase() === staleBase.texture.toLowerCase())) {
            resolved = {
              ...resolved,
              bindings: resolved.bindings.filter((binding) => binding.slot !== "baseColor"),
              limitations: [
                ...resolved.limitations,
                `${staleBase.texture} dropped as base colour: the instance's parameters (static switches and texture overrides, a recovered parent's included) select a graph branch that samples ${baked.texturesUsed.join(", ")}, so the colour is baked from the graph.`,
              ],
            };
          }
        } else {
          graphReport =
            baked.status === "unsupported"
              ? { status: "unsupported", unsupportedNodes: [...baked.unsupported], approximations: [], reason: baked.reason }
              : { status: "unavailable", unsupportedNodes: [], approximations: [], reason: baked.reason };
          resolved = {
            ...resolved,
            limitations: [
              ...resolved.limitations,
              `${staleBase.texture} kept as base colour, unverified: the instance's parameters (static switches or texture overrides) may select a graph branch the flattened .mat does not show, and that branch could not be baked (${baked.reason}).`,
            ],
          };
        }
      }
    }
    const authored = await options.sourceMaterial?.(name, lookupName);
    let authoredAoCoordinatesMatch = false;
    let authoredAoBaseBinding: ResolvedMaterial["bindings"][number] | undefined;
    let authoredAoCoordinateLimitation: string | undefined;
    if (authored) {
      const limitations = [...resolved.limitations, ...authored.limitations];
      let roughnessFactor = resolved.roughnessFactor;
      const roughness = authored.channels.Roughness;
      if (roughness?.kind === "scalar") {
        roughnessFactor = Math.min(1, Math.max(0, roughness.value));
        limitations.push(`Source authored Roughness ${roughness.value}; glTF factor normalized to ${roughnessFactor}, without a claim about Unreal shader saturation.`);
      } else if (roughness) limitations.push(`Source Roughness texture ${roughness.path}: channel/product packaging unsupported.`);
      const metallic = authored.channels.Metallic;
      if (metallic) limitations.push(`Source Metallic ${metallic.kind === "scalar" ? metallic.value : `${metallic.path}.${"RGBA"[metallic.channel]}`}: recovered authored value is not applied by this bounded packaging subset; prior metallic reconstruction retained.`);
      const bindings = [...resolved.bindings];
      const ao = authored.channels.AmbientOcclusion;
      if (ao?.kind === "texture") {
        bindings.splice(0, bindings.length, ...bindings.filter((binding) => binding.slot !== "occlusion"));
        material.setOcclusionTexture(null);
        const aoName = ao.path.slice(ao.path.lastIndexOf(".") + 1);
        const base = bindings.find((binding) => binding.slot === "baseColor");
        const samples = base ? authored.baseColorSamples.filter((s) => s.path.slice(s.path.lastIndexOf(".") + 1) === base.texture) : [];
        const exactTexturePaths = new Set(samples.map((s) => s.path));
        const matching = samples.length > 0 && exactTexturePaths.size === 1 && samples.every((s) => sameSourceCoordinates(ao.coordinates, s.coordinates));
        if (ao.sampling.status !== "linear") limitations.push(`Source AmbientOcclusion ${ao.path}.R withheld: ${ao.sampling.reason}. Raw linear glTF AO would invent source color interpretation; filename AO bindings were withheld too.`);
        else if (ao.factor !== 1) limitations.push(`Source AmbientOcclusion ${ao.path}.RGBA[${ao.channel}] multiplied by ${ao.factor}: nonidentity pixel multiplication unsupported; occlusionStrength is not equivalent.`);
        else if (ao.channel !== 0) limitations.push(`Source AmbientOcclusion ${ao.path}: channel ${ao.channel} packing unsupported.`);
        else if (materialAssets.ambiguousPng?.has(aoName) || (base && materialAssets.ambiguousPng?.has(base.texture))) limitations.push(`Source AmbientOcclusion ${ao.path}: ambiguous exported PNG basename ${materialAssets.ambiguousPng?.has(aoName) ? aoName : base!.texture}; exact source pixels cannot be selected.`);
        else if (!matching) limitations.push(`Source AmbientOcclusion ${ao.path}: coordinates do not establish identity with the currently bound source albedo sampler.`);
        else if (ao.coordinates.kind === "explicit" && (ao.coordinates.u !== 1 || ao.coordinates.v !== 1)) limitations.push(`Source AmbientOcclusion ${ao.path}: explicit UV tiling requires an established consumer transform; unsupported.`);
        else if (!availableTextures.has(aoName)) limitations.push(`Source AmbientOcclusion exact texture ${ao.path} was not exported.`);
        else {
          // TextureInfo is applied after the existing base-colour binding has established its
          // consumer coordinate. An omitted Unreal default is never converted into native UV0.
          authoredAoCoordinatesMatch = true;
          authoredAoBaseBinding = base;
          bindings.splice(0, bindings.length, ...bindings.filter((binding) => binding.slot !== "occlusion"));
          bindings.push({ slot: "occlusion", texture: aoName, source: "authored-source", confidence: "exact", transform: "none" });
          if (ao.coordinates.kind === "implicit") authoredAoCoordinateLimitation = `Source AmbientOcclusion coordinates match the bound albedo's same-class omitted coordinate descriptor; effective Unreal coordinate default remains unresolved. Reused existing glTF albedo TextureInfo.`;
          else if (ao.coordinates.kind === "explicit") authoredAoCoordinateLimitation = `Source AmbientOcclusion matches albedo source coordinate ${ao.coordinates.index}; reused existing glTF albedo mapping. Applying that Unreal index to the consumer albedo is unsupported.`;
        }
      } else if (ao) limitations.push(`Source AmbientOcclusion constant ${ao.value}: scalar occlusion packaging unsupported.`);
      resolved = { ...resolved, bindings, roughnessFactor, limitations };
    }

    // UE Viewer's exporter writes a per-section debug colour. Whether or not a texture replaces
    // it, it never survives into the output: a red/green/blue tint reported as a material is the
    // exact false success this importer exists to prevent.
    material.setBaseColorFactor([1, 1, 1, 1]);
    material.setMetallicFactor(0);
    material.setRoughnessFactor(0.8);
    material.setAlphaMode(resolved.alphaMode);
    if (resolved.alphaMode === "MASK") material.setAlphaCutoff(resolved.alphaCutoff ?? 0.333);
    material.setDoubleSided(resolved.doubleSided);

    // The resolver promotes the parent's EmissiveColor vector and binds any Emissive texture whether or not the graph's Emissive
    // switch reaches them. The input glTF material can also carry its own emissive factor or texture (the converter's, not the
    // resolver's), so both sources trigger the probe. Unreal draws none of them when the graph's emission is zero, so they are
    // dropped on that source proof alone (`proveEmissionZero`, on the instance's overrides). An effect keeps its emission, a named
    // fallback keeps its own, and an unknown proof leaves the material as it came. Clearing the section's own slots before the
    // bindings are attached also keeps the factor from being set again by an emissive texture's attachment.
    const staleEmission =
      resolved.bindings.some((binding) => binding.slot === "emissive") ||
      (resolved.emissiveFactor?.some((channel) => channel > 0) ?? false) ||
      material.getEmissiveTexture() !== null ||
      material.getEmissiveFactor().some((channel) => channel > 0);
    if (staleEmission && effect === undefined && options.graphBaker && !hasNamedFallback(material.getName())) {
      const probed = await options.graphBaker(graphRequest(true));
      const proof = probed.emissionZero;
      if (proof?.zero === true && probed.effect === undefined && probed.noAlbedo === undefined) {
        resolved = {
          ...resolved,
          emissiveFactor: undefined,
          bindings: resolved.bindings.filter((binding) => binding.slot !== "emissive"),
          limitations: [...resolved.limitations, `source-proven zero emission: ${proof.summary}; the stale emissive factor and emissive bindings are dropped.`],
        };
        // The resolver metadata never saw the input material's own emissive slots, so remove those explicitly.
        material.setEmissiveFactor([0, 0, 0]);
        material.setEmissiveTexture(null);
      }
    }

    // The flattened `.mat` normal map is the first normal texture of its class, and a switch-driven material does not always read it: a
    // foliage material's branch and leaf instances can all flatten to the bark normal. The graph's active Normal proves it stale only when
    // the textures it reads name none of it (`normalDependencies`). That proof drops the binding; an unknown proof keeps the map and says it
    // is unverified. The input glTF material's own normal map is judged on its identity (`inputNormalVerdict`), so a stale binding does not
    // take a valid input map with it. An input map is judged only when no flattened normal stays attached to the normal slot.
    const flattenedNormals = resolved.bindings.filter((binding) => binding.slot === "normal").map((binding) => binding.texture);
    const inputNormal = material.getNormalTexture();
    if ((flattenedNormals.length > 0 || inputNormal !== null) && options.graphBaker && !hasNamedFallback(material.getName())) {
      const proof = (await options.graphBaker(graphRequest(true))).normalDependencies;
      const stale = normalProvenStale(proof, flattenedNormals) ? flattenedNormals : [];
      const attached = flattenedNormals.length > 0 && stale.length === 0;
      const input = inputNormal !== null && !attached ? inputNormalVerdict(proof, [inputNormal.getName(), inputNormal.getURI()], stale) : undefined;
      if (input?.cleared) material.setNormalTexture(null);
      if (stale.length > 0) {
        const reads = proof?.status === "known" && proof.textures.length > 0 ? proof.textures.map((texture) => texture.name).join(", ") : "no texture";
        const kept = input !== undefined && !input.cleared ? "; the section keeps its input glTF normal map" : ", so the section has no normal map";
        resolved = {
          ...resolved,
          bindings: resolved.bindings.filter((binding) => binding.slot !== "normal"),
          limitations: [
            ...resolved.limitations,
            `${stale.join(", ")} is a stale flattened normal, omitted: the graph's active Normal reads ${reads}. The authored normal composition is not reconstructed${kept}.`,
          ],
        };
      } else if (flattenedNormals.length > 0 && proof?.status === "unknown") {
        resolved = {
          ...resolved,
          limitations: [...resolved.limitations, `${flattenedNormals.join(", ")} kept as the normal map, unverified: ${proof.reason}.`],
        };
      }
      if (input) resolved = { ...resolved, limitations: [...resolved.limitations, input.note] };
    }

    const ordered = [...resolved.bindings].sort(
      (left, right) => SLOT_ORDER.indexOf(left.slot) - SLOT_ORDER.indexOf(right.slot),
    );
    const packagingLimitations = [...resolved.limitations, ...(vertexColourLimitation ? [vertexColourLimitation] : [])];
    let authoredAoApplied = false;
    let authoredAoBaseAttached = false;
    const sidecarTextures: string[] = [];
    for (const unsupported of resolved.unsupported) {
      const source = materialAssets.png.get(unsupported.texture);
      if (!source) continue;
      sidecarTextures.push(unsupported.texture);
      options.sidecars?.set(unsupported.texture, source);
    }
    for (const binding of ordered) {
      const source = materialAssets.png.get(binding.texture);
      if (!source) continue;
      // A vivid, uncorrelated leaf atlas (a fern frond with green blades and red-brown tips) fails the albedo statistics, but
      // a texture named as a colour map and cut out through a packed opacity map of its own set is the leaf colour (UE Viewer
      // wired it, or the filename rule paired it): the packed masks this check exists for are never masked foliage cards.
      const namedColourCutout =
        binding.source !== "effect" && binding.secondaryTexture !== undefined && resolved.alphaMode !== "OPAQUE" && isColourTexture(binding.texture);
      if (binding.slot === "baseColor" && binding.source !== "effect" && !namedColourCutout) {
        const verdict = await classifyAlbedo(await readFile(source));
        if (!verdict.isAlbedo) {
          // Not a photograph of a surface. Leave the slot on its neutral fallback and hand the
          // pixels to the game instead of painting the model with a mask.
          rejectedMasks.push({
            texture: binding.texture,
            reason: `packed mask, not a base colour (saturation ${verdict.saturation.toFixed(2)}, channel correlation ${verdict.channelCorrelation.toFixed(2)})`,
          });
          if (!sidecarTextures.includes(binding.texture)) sidecarTextures.push(binding.texture);
          options.sidecars?.set(binding.texture, source);
          continue;
        }
      }
      const secondarySource = binding.secondaryTexture
        ? materialAssets.png.get(binding.secondaryTexture)
        : undefined;
      const key = `${source}|${secondarySource ?? ""}|${binding.transform}`;
      let texture = cache.get(key);
      if (!texture) {
        const produce = async (transform: TextureTransform, secondary: string | undefined) => {
          const read = async () => applyTextureTransform(await readFile(source), transform, options.maxTextureSize, secondary ? await readFile(secondary) : undefined);
          return options.imageCache ? options.imageCache.get(`${source}|${secondary ?? ""}|${transform}`, read) : read();
        };
        let image: { data: Buffer; mimeType: string };
        try {
          image = await produce(binding.transform, secondarySource);
        } catch (error) {
          // An inferred opacity map that cannot be composed (other aspect, unreadable) must not cost the model its colour.
          if ((binding.transform !== "redToBaseColorAlpha" && binding.transform !== "blueToBaseColorAlpha") || binding.source === "effect") throw error;
          image = await produce("none", undefined);
          packagingLimitations.push(`Opacity map ${binding.secondaryTexture ?? "?"} could not be composed into ${binding.texture}'s alpha (${error instanceof Error ? error.message : String(error)}); the base colour is bound without it.`);
        }
        texture = document
          .createTexture(`${binding.texture}${binding.transform === "none" ? "" : `_${binding.transform}`}`)
          .setImage(new Uint8Array(image.data))
          .setMimeType(image.mimeType);
        cache.set(key, texture);
      }
      attachTexture(material, binding, texture);
      // Thin cut-outs (needles, grass) lose coverage as mips average the mask toward its mean, and the averaged edge pixels
      // pull in the off-leaf colour around the cut-out. Unreal does neither for a mask with no mip chain, so neither do we.
      if (
        binding.slot === "baseColor" &&
        resolved.alphaMode !== "OPAQUE" &&
        (options.noMipmapTextures?.has(binding.secondaryTexture ?? "") === true || (binding.secondaryTexture === undefined && options.noMipmapTextures?.has(binding.texture) === true))
      ) {
        const info = material.getBaseColorTextureInfo();
        info?.setMinFilter(TextureInfo.MinFilter.LINEAR as 9729);
        info?.setMagFilter(TextureInfo.MagFilter.LINEAR as 9729);
        packagingLimitations.push(`${binding.secondaryTexture ?? binding.texture} has no mip chain in Unreal (TMGS_NoMipmaps): the base colour sampler is unmipmapped so the cut-out keeps its coverage.`);
      }
      if (options.proofSources && binding.transform === "none") {
        const paths = options.proofSources.get(binding.texture) ?? [];
        if (!paths.includes(source)) paths.push(source);
        options.proofSources.set(binding.texture, paths);
      }
      if (binding === authoredAoBaseBinding) authoredAoBaseAttached = true;
      if (binding.source === "authored-source" && binding.slot === "occlusion") {
        const baseInfo = material.getBaseColorTextureInfo();
        if (authoredAoBaseAttached && baseInfo && authoredAoCoordinatesMatch) {
          material.getOcclusionTextureInfo()?.setTexCoord(baseInfo.getTexCoord());
          material.setOcclusionStrength(1);
          authoredAoApplied = true;
          if (authoredAoCoordinateLimitation) packagingLimitations.push(authoredAoCoordinateLimitation);
        } else {
          material.setOcclusionTexture(null);
          packagingLimitations.push("Source AmbientOcclusion refused: its albedo reference was not bound, so relative coordinate identity cannot be applied.");
        }
      }
    }

    // PRD-538: colour that exists only in the material graph. Glass, mirrors and lights keep their named
    // fallbacks; everything else that has no base-colour texture asks the graph baker.
    const graphBindings: MaterialTextureBinding[] = [];
    // The literal Roughness/Metallic of a proved residual bake (see `sourceScalarFactors`), applied once the factors below are set.
    let sourceFactors: GraphPbrFactors | undefined;
    if (material.getBaseColorTexture() === null && options.graphBaker && !hasNamedFallback(material.getName())) {
      const outcome = await options.graphBaker(graphRequest(false));
      if (outcome.effect && !effect) effect = { kind: "emissive", reason: outcome.effect.reason };
      if (outcome.particle && !effect && outcome.status !== "baked") effect = { kind: "particle", reason: outcome.particle };
      if (outcome.noAlbedo && !effect) effect = { kind: "no-base-colour", reason: outcome.noAlbedo };
      if (outcome.status === "baked") {
        const binding: MaterialTextureBinding = {
          slot: "baseColor",
          texture: `${material.getName()}_graph_baseColor`,
          source: "graph",
          confidence: outcome.confidence,
          transform: "none",
        };
        // Sections with the same graph and parameters bake to the same PNG buffer, so they share one texture.
        const key = `graph|${createHash("sha256").update(outcome.png).digest("hex")}`;
        let texture = cache.get(key);
        if (!texture) {
          texture = document.createTexture(binding.texture).setImage(new Uint8Array(outcome.png)).setMimeType("image/png");
          cache.set(key, texture);
        }
        attachTexture(material, binding, texture);
        graphBindings.push(binding);
        packagingLimitations.push(...outcome.approximations);
        if (outcome.vertexColorResidual) {
          // The mesh's COLOR_0 supplies the colour; the white PNG only makes glTF's product reproduce Unreal exactly.
          // baseColorFactor stays white, so the residual is the identity and no tint or 0.8 fallback is applied.
          packagingLimitations.push(
            `${material.getName()}'s graph wires BaseColor directly to VertexColor: the mesh's COLOR_0 supplies the base colour and the baked white graph base colour is a neutral residual factor, so a glTF client reproduces Unreal's colour.`,
          );
          sourceFactors = outcome.pbrFactors;
        }
        const viewDependent = viewDependentNodes(outcome.approximations);
        if (viewDependent.length > 0) {
          packagingLimitations.push(
            `view-dependent: approximated (${viewDependent.join(", ")}): Unreal shades these per view or per frame and has no flat-colour bake of its own, so this base colour is a recorded stand-in, not engine parity`,
          );
        }
        if (outcome.alpha?.binary && material.getAlphaMode() === "BLEND") {
          // A translucent material whose Opacity is a leaf-shaped mask is a cut-out. Sorted blending smears overlapping
          // cards over each other and the backdrop (grey, washed-out foliage), so it is exported as a masked card.
          material.setAlphaMode("MASK");
          material.setAlphaCutoff(0.5);
          packagingLimitations.push(
            `Opacity is a binary cut-out (${(outcome.alpha.opaqueShare * 100).toFixed(0)}% of texels opaque): exported as alphaMode MASK instead of BLEND, because blended overlapping cards render grey and unsorted.`,
          );
        }
        graphReport = {
          status: "baked",
          confidence: outcome.confidence,
          unsupportedNodes: [],
          approximations: [...outcome.approximations],
          ...(outcome.vertexColorResidual ? { vertexColorResidual: true } : {}),
        };
      } else if (outcome.status === "unsupported") {
        graphReport = { status: "unsupported", unsupportedNodes: [...outcome.unsupported], approximations: [], reason: outcome.reason };
      } else {
        graphReport = { status: "unavailable", unsupportedNodes: [], approximations: [], reason: outcome.reason };
      }
    }

    const boundBaseColour = material.getBaseColorTexture() !== null;
    // An effect's emissive mask also drives alpha (above); the instance's colour factor has nothing to tint there.
    const effectBinding = ordered.some((binding) => binding.source === "effect");
    if (!boundBaseColour) {
      const materialName = material.getName().toLowerCase();
      if (materialName.includes("glass")) {
        material.setBaseColorFactor([0.65, 0.8, 0.95, 0.22]);
        material.setRoughnessFactor(0.1);
        material.setMetallicFactor(0);
        material.setAlphaMode("BLEND");
        material.setDoubleSided(true);
      } else if (materialName.includes("mirror")) {
        material.setBaseColorFactor([0.95, 0.95, 0.95, 1]);
        material.setRoughnessFactor(0.03);
        material.setMetallicFactor(1);
      } else if (/(?:^|_)light(?:_|$)/.test(materialName)) {
        material.setBaseColorFactor([1, 1, 0.9, 1]);
        material.setEmissiveFactor([1, 1, 0.85]);
      } else {
        // Explicit neutral fallback, never the exporter's debug colour.
        material.setBaseColorFactor([0.8, 0.8, 0.8, 1]);
      }
    }
    if (resolved.baseColorFactor && graphBindings.length === 0 && !effectBinding) {
      material.setBaseColorFactor([...resolved.baseColorFactor]);
      if (resolved.baseColorFactor[3] < 1 && material.getAlphaMode() === "OPAQUE") {
        material.setAlphaMode("BLEND");
      }
    } else if (resolved.baseColorFactor && resolved.baseColorFactor[3] < 1 && graphReport?.vertexColorResidual !== true) {
      // A baked graph already contains its tints (multiplying the instance's colour in again would apply them twice)
      // and an emissive effect has no albedo tint to apply, but the instance's opacity still holds. Only alpha carries over.
      // A direct VertexColor residual is the exception: the graph wires no opacity path, so an unused instance scalar
      // Opacity (or tint alpha) must not lower an OPAQUE section to BLEND — that would make COLOR_0's alpha decide
      // visibility. The mesh's COLOR_0 stays authoritative and the factor stays the identity white.
      const [r, g, b] = material.getBaseColorFactor();
      material.setBaseColorFactor([r, g, b, resolved.baseColorFactor[3]]);
      if (material.getAlphaMode() === "OPAQUE") material.setAlphaMode("BLEND");
    }
    if (effect) packagingLimitations.push(effect.reason);
    if (resolved.emissiveFactor) material.setEmissiveFactor([...resolved.emissiveFactor]);
    if (resolved.metallicFactor !== undefined) material.setMetallicFactor(resolved.metallicFactor);
    if (authored?.channels.Roughness?.kind === "scalar") {
      const previous = material.getMetallicRoughnessTexture();
      const image = previous?.getImage();
      if (previous && image) {
        let texture = scalarRoughnessTextures.get(previous);
        if (!texture) {
          const transformed = await applyTextureTransform(Buffer.from(image), "roughnessToOne", undefined);
          texture = document.createTexture(`${previous.getName()}_roughnessToOne`).setImage(new Uint8Array(transformed.data)).setMimeType(transformed.mimeType);
          scalarRoughnessTextures.set(previous, texture);
        }
        material.setMetallicRoughnessTexture(texture);
        packagingLimitations.push("Source authored scalar roughness: prior roughness texture contribution replaced with G=1; packed metallic channel retained.");
      }
    }
    if (resolved.roughnessFactor !== undefined) material.setRoughnessFactor(resolved.roughnessFactor);
    if (sourceFactors) {
      // The graph's own constant replaces the instance scalar and the neutral fallback. A bound metallicRoughness texture would
      // be multiplied by a factor, so there the constant is not applied and the texture's own values stand.
      const constants = [
        ...(sourceFactors.roughness !== undefined ? [`Roughness ${sourceFactors.roughness}`] : []),
        ...(sourceFactors.metallic !== undefined ? [`Metallic ${sourceFactors.metallic}`] : []),
      ].join(", ");
      if (material.getMetallicRoughnessTexture() === null) {
        if (sourceFactors.metallic !== undefined) material.setMetallicFactor(sourceFactors.metallic);
        if (sourceFactors.roughness !== undefined) material.setRoughnessFactor(sourceFactors.roughness);
        packagingLimitations.push(
          `Source graph ${constants}: literal Constant(s) wired straight to the output; the glTF factor(s) are set to them, and no packed metallicRoughness texture is bound to multiply.`,
        );
      } else {
        packagingLimitations.push(
          `Source graph ${constants}: a literal Constant, but this section binds a packed metallicRoughness texture, so the constant is not applied and that texture's values stand. They are not claimed to match Unreal.`,
        );
      }
    }
    // Unreal's `Specular` input is a dielectric F0 of 0.08 x Specular (0.5 gives the glTF default 0.04). A matte foliage
    // master with Specular 0.1 has F0 0.008, a fifth of glTF's default, so leaving the default adds a pale sheen that
    // washes the green out. Only a constant is applied; 0.5 (the engine default) changes nothing.
    const specular = authored?.channels.Specular;
    if (specular?.kind === "scalar" && Number.isFinite(specular.value) && specular.value >= 0) {
      const factor = Math.min(1, (0.08 * specular.value) / 0.04);
      if (Math.abs(factor - 1) > 1e-6) {
        const extension = document.createExtension(KHRMaterialsSpecular);
        material.setExtension("KHR_materials_specular", extension.createSpecular().setSpecularFactor(factor));
      }
    }

    sections.push({
      name: material.getName(),
      resolved: !unresolvedSection,
      sidecarTextures,
      bindings: [...ordered.filter((binding) => binding.source !== "authored-source" || binding.slot !== "occlusion" || authoredAoApplied), ...graphBindings].map((binding) => ({
        slot: binding.slot,
        texture: binding.texture,
        ...(binding.secondaryTexture ? { secondaryTexture: binding.secondaryTexture } : {}),
        source: binding.source,
        confidence: binding.confidence,
        transform: binding.transform,
        ...(binding.substitutedFrom ? { substitutedFrom: binding.substitutedFrom } : {}),
      })),
      unsupported: [...resolved.unsupported.map((entry) => ({ ...entry })), ...rejectedMasks.splice(0)],
      alphaMode: material.getAlphaMode(),
      ...(material.getAlphaMode() === "MASK" ? { alphaCutoff: material.getAlphaCutoff() } : {}),
      limitations: packagingLimitations,
      doubleSided: material.getDoubleSided(),
      factors: {
        baseColor: material.getBaseColorFactor(),
        emissive: material.getEmissiveFactor(),
        metallic: material.getMetallicFactor(),
        roughness: material.getRoughnessFactor(),
      },
      textured: boundBaseColour && !effectBinding,
      ...(effect ? { effect } : {}),
      ...(graphReport ? { graph: graphReport } : {}),
    });
  }

  let vertices = 0;
  let primitives = 0;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const mesh of root.listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      primitives += 1;
      const position = primitive.getAttribute("POSITION");
      if (!position) continue;
      const scale = options.geometryScale;
      const factors = typeof scale === "number" ? [scale, scale, scale] : scale;
      if (factors && factors.some((factor) => factor !== 1)) {
        const element = [0, 0, 0];
        for (let index = 0; index < position.getCount(); index += 1) {
          position.getElement(index, element);
          element[0] = (element[0] ?? 0) * factors[0]!;
          element[1] = (element[1] ?? 0) * factors[1]!;
          element[2] = (element[2] ?? 0) * factors[2]!;
          position.setElement(index, element);
        }
      }
      vertices += position.getCount();
      for (let axis = 0; axis < 3; axis += 1) {
        min[axis] = Math.min(min[axis] ?? Infinity, position.getMin([0, 0, 0])[axis] ?? 0);
        max[axis] = Math.max(max[axis] ?? -Infinity, position.getMax([0, 0, 0])[axis] ?? 0);
      }
      // UE Viewer writes a TANGENT accessor for these UE4 static meshes whose every element is
      // (0,0,0,1). glTF requires unit-length tangents, and a renderer handed a zero tangent
      // produces NaN under any normal map — the failure looks like a broken material, not a
      // broken attribute. Dropping the attribute is correct rather than lossy: three.js derives
      // the tangent frame from UV derivatives when none is supplied.
      const tangent = primitive.getAttribute("TANGENT");
      if (tangent) {
        const element = [0, 0, 0, 0];
        let degenerate = 0;
        for (let index = 0; index < tangent.getCount(); index += 1) {
          tangent.getElement(index, element);
          if (Math.hypot(element[0] ?? 0, element[1] ?? 0, element[2] ?? 0) < 1e-6) degenerate += 1;
        }
        if (degenerate > 0) {
          primitive.setAttribute("TANGENT", null);
          tangent.dispose();
          droppedTangents += degenerate;
        }
      }

      // UE stores an unused or clamped half-float UV as -MAX_FLT16 (-65504). It is not a coordinate, and
      // a renderer that wraps it samples an arbitrary texel, so the component is reset to 0.
      for (const semantic of primitive.listSemantics().filter((name) => name.startsWith("TEXCOORD_"))) {
        const attribute = primitive.getAttribute(semantic);
        if (!attribute) continue;
        const element = [0, 0];
        for (let index = 0; index < attribute.getCount(); index += 1) {
          attribute.getElement(index, element);
          const u = element[0] ?? 0;
          const v = element[1] ?? 0;
          if (Math.abs(u) < 65504 && Math.abs(v) < 65504) continue;
          if (Math.abs(u) >= 65504) { element[0] = 0; saturatedUvs += 1; }
          if (Math.abs(v) >= 65504) { element[1] = 0; saturatedUvs += 1; }
          attribute.setElement(index, element);
        }
      }

      const seams = repairSeamMorphDeltas(primitive);
      repairedMorphDeltas += seams.repaired;
      conflictingMorphDeltas += seams.conflicting;

      if (options.keepAllUvSets) continue;
      // The lossy policy, for a caller that wants a runtime-only copy. UE Viewer emits every Unreal UV channel, including
      // lightmap sets no bound material reads; the importer keeps them as authored source data (`keepAllUvSets: true`).
      for (let set = 1; set < 8; set += 1) {
        const material = primitive.getMaterial();
        const usedInfos = material ? [material.getBaseColorTextureInfo(), material.getNormalTextureInfo(), material.getMetallicRoughnessTextureInfo(), material.getEmissiveTextureInfo(), material.getOcclusionTextureInfo()] : [];
        if (usedInfos.some((info) => info?.getTexCoord() === set)) continue;
        const semantic = `TEXCOORD_${set}`;
        const attribute = primitive.getAttribute(semantic);
        if (!attribute) continue;
        primitive.setAttribute(semantic, null);
        attribute.dispose();
        prunedUvSets += 1;
      }
    }
  }

  embedIdenticalTextures(document);
  await mkdir(dirname(options.glbPath), { recursive: true });
  await io.write(options.glbPath, document);

  return {
    vertices,
    primitives,
    skins: root.listSkins().length,
    joints: root.listSkins().reduce((sum, skin) => sum + skin.listJoints().length, 0),
    morphTargets: root.listMeshes().reduce(
      (sum, mesh) => sum + mesh.listPrimitives().reduce((count, primitive) => count + primitive.listTargets().length, 0),
      0,
    ),
    animations: root.listAnimations().length,
    attachedPsa: psa.attached,
    existingPsa: psa.existing,
    incompatiblePsa: psa.incompatible,
    unresolvedPsa: psa.unresolved,
    psaClips: psa.clips,
    bounds: [
      Number.isFinite(max[0]) ? max[0] - (min[0] ?? 0) : 0,
      Number.isFinite(max[1]) ? max[1] - (min[1] ?? 0) : 0,
      Number.isFinite(max[2]) ? max[2] - (min[2] ?? 0) : 0,
    ],
    sections,
    prunedUvSets,
    droppedTangents,
    saturatedUvs,
    repairedMorphDeltas,
    conflictingMorphDeltas,
    ...(gameplay === undefined ? {} : { gameplay }),
  };
}

/** The material sidecars are a few kilobytes each and `resolveMaterial` is synchronous by design:
 * the parent chain it walks is only known one file at a time. */
const textCache = new Map<string, string>();
function readMaterialSidecar(path: string): string | undefined {
  const cached = textCache.get(path);
  if (cached !== undefined) return cached;
  try {
    const text = readFileSync(path, "utf8");
    textCache.set(path, text);
    return text;
  } catch {
    return undefined;
  }
}

/**
 * A buffer view is interleaved when more than one attribute semantic reads from it — the same
 * definition ThreeNative's own native asset preflight uses. Byte stride alone is not the defect:
 * a one-attribute view may carry a stride and packages fine.
 */
export function interleavedBufferViews(glb: Buffer): number {
  const json = JSON.parse(
    glb.subarray(20, 20 + glb.readUInt32LE(12)).toString("utf8"),
  ) as {
    accessors?: { bufferView?: number }[];
    meshes?: { primitives?: { attributes?: Record<string, number> }[] }[];
  };
  const semanticsPerView = new Map<number, Set<string>>();
  for (const mesh of json.meshes ?? []) {
    for (const primitive of mesh.primitives ?? []) {
      for (const [semantic, accessorIndex] of Object.entries(primitive.attributes ?? {})) {
        const view = json.accessors?.[accessorIndex]?.bufferView;
        if (view === undefined) continue;
        const seen = semanticsPerView.get(view) ?? new Set<string>();
        seen.add(semantic);
        semanticsPerView.set(view, seen);
      }
    }
  }
  let interleaved = 0;
  for (const seen of semanticsPerView.values()) if (seen.size > 1) interleaved += 1;
  return interleaved;
}

/** Re-reads a written GLB and fails the artifact when it does not hold up. */
export async function validateGlb(
  path: string,
  options: { readonly allowEmptyScene?: boolean } = {},
): Promise<{ bytes: number; sha256: string }> {
  const bytes = await readFile(path);
  if (bytes.length < 20 || bytes.readUInt32LE(0) !== 0x46546c67) {
    throw new ImportError("UNREAL_GLB_INVALID", `${basename(path)} is not a glTF binary container.`);
  }
  if (bytes.readUInt32LE(8) !== bytes.length) {
    throw new ImportError(
      "UNREAL_GLB_INVALID",
      `${basename(path)} declares ${bytes.readUInt32LE(8)} bytes but is ${bytes.length}.`,
    );
  }
  const io = separateLayoutIO();
  const document = await io.readBinary(new Uint8Array(bytes));
  const root = document.getRoot();
  const meshes = root.listMeshes();
  if (meshes.length === 0 && !options.allowEmptyScene) {
    throw new ImportError("UNREAL_GLB_INVALID", `${basename(path)} contains no mesh.`);
  }
  const hasVertices = meshes.length === 0 || meshes.some((mesh) =>
    mesh.listPrimitives().some((primitive) => (primitive.getAttribute("POSITION")?.getCount() ?? 0) > 0),
  );
  if (!hasVertices) {
    throw new ImportError("UNREAL_GLB_INVALID", `${basename(path)} contains no vertices.`);
  }
  const interleaved = interleavedBufferViews(bytes);
  if (interleaved > 0) {
    throw new ImportError(
      "UNREAL_GLB_INVALID",
      `${basename(path)} holds ${interleaved} interleaved buffer view${interleaved === 1 ? "" : "s"}; ThreeNative's native host fails createRenderPipeline on every mesh that uses one.`,
    );
  }
  for (const texture of root.listTextures()) {
    if ((texture.getImage()?.byteLength ?? 0) === 0) {
      throw new ImportError(
        "UNREAL_GLB_INVALID",
        `${basename(path)} references texture "${texture.getName()}" with no embedded image.`,
      );
    }
  }
  return { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export interface AudioInspection {
  readonly extension: "wav" | "ogg" | "mp3" | "flac";
  readonly mimeType: string;
  readonly durationSeconds: number | undefined;
  readonly channels: number | undefined;
  readonly sampleRate: number | undefined;
}

export interface RadianceInspection {
  readonly width: number;
  readonly height: number;
  readonly pixelOffset: number;
}

/** Reads the ASCII envelope shared by flat and scanline-RLE Radiance RGBE files. */
export function inspectRadiance(data: Buffer): RadianceInspection | undefined {
  if (data.length < 32 || !data.subarray(0, 10).toString("ascii").startsWith("#?RADIANCE")) return undefined;
  const head = data.subarray(0, Math.min(data.length, 8_192)).toString("ascii");
  if (!/^FORMAT=32-bit_rle_rgbe$/m.test(head)) return undefined;
  const match = /(?:^|\n)-Y\s+(\d+)\s+\+X\s+(\d+)\r?\n/.exec(head);
  if (!match?.[1] || !match[2]) return undefined;
  const height = Number(match[1]);
  const width = Number(match[2]);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return undefined;
  return { width, height, pixelOffset: match.index + match[0].length };
}

/** Recognizes formats browser AudioContext decoders commonly accept; parses WAV metadata exactly. */
export function inspectWebAudio(data: Buffer): AudioInspection | undefined {
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WAVE") {
    let at = 12;
    let channels: number | undefined;
    let sampleRate: number | undefined;
    let byteRate: number | undefined;
    let sampleBytes: number | undefined;
    while (at + 8 <= data.length) {
      const id = data.subarray(at, at + 4).toString("ascii");
      const size = data.readUInt32LE(at + 4);
      const body = at + 8;
      if (body + size > data.length) return undefined;
      if (id === "fmt " && size >= 16) {
        channels = data.readUInt16LE(body + 2);
        sampleRate = data.readUInt32LE(body + 4);
        byteRate = data.readUInt32LE(body + 8);
      } else if (id === "data") sampleBytes = size;
      at = body + size + (size % 2);
    }
    if (!channels || !sampleRate || !byteRate || sampleBytes === undefined) return undefined;
    return {
      extension: "wav",
      mimeType: "audio/wav",
      durationSeconds: sampleBytes / byteRate,
      channels,
      sampleRate,
    };
  }
  if (data.length >= 4 && data.subarray(0, 4).toString("ascii") === "OggS") {
    return { extension: "ogg", mimeType: "audio/ogg", durationSeconds: undefined, channels: undefined, sampleRate: undefined };
  }
  if (
    data.length >= 3 &&
    (data.subarray(0, 3).toString("ascii") === "ID3" || (data[0] === 0xff && ((data[1] ?? 0) & 0xe0) === 0xe0))
  ) {
    return { extension: "mp3", mimeType: "audio/mpeg", durationSeconds: undefined, channels: undefined, sampleRate: undefined };
  }
  if (data.length >= 4 && data.subarray(0, 4).toString("ascii") === "fLaC") {
    return { extension: "flac", mimeType: "audio/flac", durationSeconds: undefined, channels: undefined, sampleRate: undefined };
  }
  return undefined;
}

async function freeBytes(path: string, override?: number): Promise<number> {
  if (override !== undefined) return override;
  try {
    const info = await statfsAsync(path);
    return Number(info.bavail) * Number(info.bsize);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** `Foo.uasset` is accompanied by `Foo.uexp`, `Foo.ubulk`, and `Foo.uptnl`; a partial import
 * reads every file of the stem it converts, and only files of that stem. */
function packageStem(file: string): string {
  return join(dirname(file), basename(file, extname(file)));
}

/** Source bytes a filtered import will actually read: the requested packages, their sidecars, and
 * the packages they name in their import tables — a mesh's materials and textures are separate
 * packages and hold most of a pack's bytes. Counting the whole tree instead refuses every
 * partial import on a full volume, and counting only the requested `.uasset` would let an import
 * start that cannot finish. */
async function importedPackageBytes(
  files: readonly { readonly path: string; readonly size: number }[],
  wanted: ReadonlySet<string>,
): Promise<number> {
  const groups = new Map<string, { primary: string; bytes: number }>();
  for (const file of files) {
    const stem = packageStem(file.path);
    const group = groups.get(stem) ?? { primary: file.path, bytes: 0 };
    group.bytes += file.size;
    if ([".uasset", ".umap"].includes(extname(file.path).toLowerCase())) group.primary = file.path;
    groups.set(stem, group);
  }
  const stemsByName = new Map<string, string[]>();
  for (const stem of groups.keys()) {
    const name = basename(stem);
    stemsByName.set(name, [...(stemsByName.get(name) ?? []), stem]);
  }
  let total = 0;
  const counted = new Set<string>();
  let frontier = [...groups.keys()].filter((stem) => wanted.has(basename(stem)));
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const stem of frontier) {
      counted.add(stem);
      total += groups.get(stem)!.bytes;
      // ponytail: a bounded byte scan for names, not a parsed import table. A name that merely
      // shares a string with the package counts its bytes; a name in another encoding does not.
      for (const name of await readPackageObjectNames(groups.get(stem)!.primary)) {
        for (const referenced of stemsByName.get(name) ?? []) {
          if (counted.has(referenced)) continue;
          next.push(referenced);
        }
      }
    }
    frontier = next;
  }
  return total;
}

/**
 * Why the modern converter produced nothing, in the terms that decide the next move: what it
 * printed (its last lines, not only the one it exits on), which engine wrote the package, and
 * whether the mesh is Nanite — the commonest reason a UE5 editor mesh has no render data.
 */
function describeModernFailure(
  stderr: string,
  packages: readonly {
    readonly entry: PackageClassification;
    readonly legacyFileVersion: number | undefined;
    readonly fileVersionUE4: number | undefined;
    readonly fileVersionUE5: number | undefined;
    readonly naniteHint: boolean;
  }[],
): string {
  const lines = stderr.trim().split(/\r?\n/).filter((line) => line.trim()).slice(-20);
  const versions = packages.map(
    ({ entry, legacyFileVersion, fileVersionUE4, fileVersionUE5, naniteHint }) =>
      `${entry.package} is ${legacyFileVersion !== undefined && legacyFileVersion <= -8 ? "UE5" : "UE4"} (legacy file version ${legacyFileVersion ?? "unknown"}), UE4 object version ${fileVersionUE4 ?? "unknown"}, UE5 object version ${fileVersionUE5 ?? "unknown"}; Nanite: ${naniteHint ? "likely (NaniteSettings present)" : "not detected"}`,
  );
  return [
    ...versions,
    ...(lines.length > 0 ? [`Converter output (last ${lines.length} lines):`, ...lines.map((line) => `  ${line.trim()}`)] : []),
  ].join(" ");
}

/**
 * Converts a local Unreal asset directory into self-contained source GLBs plus a provenance
 * report. Provider-independent: a pack downloaded by FabCLI and one unzipped by hand take the
 * same path, which is what makes an already-downloaded pack re-runnable.
 */
/**
 * The per-glTF-axis factor a mesh GLB is multiplied by. The uncooked MeshDescription converter writes centimetres with
 * glTF x, y, z = Unreal y, z, x; UE Viewer writes metres with glTF x, y, z = Unreal x, z, y. Either way the source
 * model's BuildScale3D (Unreal axes) is what Unreal multiplies the render data by.
 */
export function meshGeometryScale(
  fromMeshDescription: boolean,
  buildScale: readonly [number, number, number] | undefined,
): number | readonly [number, number, number] {
  return geometryScaleFor(fromMeshDescription ? "converter" : "umodel", fromMeshDescription ? 0.01 : 1, buildScale);
}

/**
 * Records the mesh a clip attached to, keyed by clip name. The value is the mesh identity, not the clip
 * name: all LODs of one mesh share the base name, so they collapse to one rig.
 */
export function recordAttachedPsa(
  byModel: Map<string, Set<string>>,
  meshName: string,
  clips: readonly string[],
): void {
  for (const clip of clips) {
    const models = byModel.get(clip.toLowerCase()) ?? new Set<string>();
    models.add(meshName);
    byModel.set(clip.toLowerCase(), models);
  }
}

/**
 * A clip that attached to more than one mesh by bone name alone may have crossed from its real
 * skeleton to a rig that merely shares bone names; surface it instead of shipping it twice.
 */
export function duplicateBoneNameWarnings(byModel: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  const warnings: string[] = [];
  for (const [clip, models] of byModel) {
    if (models.size > 1) {
      warnings.push(`Animation clip "${clip}" attached to ${models.size} skeletal models by bone name (${[...models].join(", ")}); a duplicate bone-name rig may have received a clip that belongs to another skeleton.`);
    }
  }
  return warnings;
}

export async function importUnrealDirectory(
  request: ImportUnrealRequest,
): Promise<ImportReport> {
  const started = Date.now();
  assertSupportedHost();
  const environment = request.environment ?? process.env;
  const log = request.log ?? (() => {});
  const warnings: string[] = [...(request.extraWarnings ?? [])];

  let sourceDir: string;
  try {
    sourceDir = await realpath(resolve(request.sourceDir));
    if (!(await stat(sourceDir)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new ImportError(
      "UNREAL_SOURCE_NOT_FOUND",
      `"${request.sourceDir}" is not a readable directory of Unreal assets.`,
    );
  }
  const outputDir = resolve(request.outputDir);
  if (!isAbsolute(outputDir)) {
    throw new ImportError("UNREAL_OUTPUT_INVALID", "The import output directory must be absolute.");
  }
  // The converter's own default is LOD0 only; only a non-default request is forwarded to it.
  const requestedLods = [...new Set(request.lods ?? [0])].filter((lod) => lod >= 0).sort((a, b) => a - b);
  if (requestedLods.length === 0) requestedLods.push(0);
  const lodsArg = requestedLods.length === 1 && requestedLods[0] === 0 ? undefined : requestedLods.join(",");

  const files = await listFiles(sourceDir);
  const provenance = request.provenance && applyLicenseDocuments(request.provenance,
    await Promise.all(files.filter((file) => file.size <= 64 * 1024 && LICENSE_DOCUMENT.test(basename(file.path)))
      .map((file) => readFile(file.path, "utf8"))));
  const packages = files.filter((file) => [".uasset", ".umap"].includes(extname(file.path).toLowerCase()));
  if (packages.length === 0) {
    throw new ImportError(
      "UNREAL_SOURCE_EMPTY",
      `"${sourceDir}" contains no .uasset or .umap files.`,
    );
  }
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  // Only a single-package request is actually filtered: both converters take `--filter` for one
  // package alone and convert the whole tree otherwise, so two or more still need the whole tree.
  const neededBytes =
    request.onlyPackages?.length === 1 && request.onlyPackages[0]
      ? await importedPackageBytes(files, new Set(request.onlyPackages))
      : totalBytes;
  const sourceHash = await hashSourceTree(sourceDir, files);

  const umodel = request.umodel ?? (await ensureUmodel(environment, log));
  // Engine content decides what a pack's /Engine/ function bodies evaluate to, so its root, version and bytes key the cache.
  // Read only when graph baking can use it; without it the key is the one it was before engine content existed.
  const engineContent = request.graphBake !== false ? engineContentFromEnvironment(environment) : undefined;
  const engineContentKey = engineContent ? await engineContentIdentity(engineContent) : undefined;
  // The format hint picks the profile every modern decode tries first, so a supported one is part of the identity. A missing or
  // unsupported hint is no hint at all: its key is the one it had before the hint existed.
  const formatProfile = modernHintProfile(request.formatHint);
  const cacheKey = createHash("sha256")
    .update(
      JSON.stringify({
        sourceHash,
        umodel: umodel.version,
        fabcli: request.fabcliVersion ?? null,
        importer: IMPORTER_VERSION,
        graphBake: request.graphBake !== false,
        engine: request.engine ?? null,
        listingId: request.listingId ?? null,
        maxTextureSize: request.maxTextureSize ?? null,
        only: request.onlyPackages ? [...request.onlyPackages].sort() : null,
        lods: lodsArg ?? null,
        ...(engineContentKey ? { engineContent: engineContentKey } : {}),
        ...(formatProfile ? { formatProfile } : {}),
        uncookedConverter: request.uncookedConverter?.version ?? null,
        modernConverter: request.modernConverter?.version ?? null,
      }),
    )
    .digest("hex");

  const existingReportPath = join(outputDir, "import-report.json");
  const existing = await readFile(existingReportPath, "utf8").catch(() => undefined);
  if (existing !== undefined) {
    const parsed = JSON.parse(existing) as ImportReport;
    if (parsed.cacheKey === cacheKey) {
      log(`Reusing the existing import at ${outputDir}.`);
      if (provenance) await recordProvenance(request.projectRoot ?? outputDir, await importedFiles(outputDir), provenance);
      return { ...parsed, reused: true };
    }
    throw new ImportError(
      "UNREAL_OUTPUT_COLLISION",
      `${outputDir} already holds a different import (cache key ${parsed.cacheKey.slice(0, 12)}…). Choose a new output directory; this importer never overwrites one.`,
    );
  }
  if (await stat(outputDir).then(() => true, () => false)) {
    const entries = await readdir(outputDir);
    if (entries.length > 0) {
      throw new ImportError(
        "UNREAL_OUTPUT_COLLISION",
        `${outputDir} is not empty and holds no import report. Choose a new output directory.`,
      );
    }
  }

  await sweepStaleStaging(cacheRoot(environment));
  const stagingRoot = join(cacheRoot(environment), cacheKey);
  await mkdir(stagingRoot, { recursive: true });
  // The cache key identifies reusable results, not ownership of mutable scratch space. Give every
  // invocation its own directory so identical concurrent imports cannot delete or mix each
  // other's converter output.
  const staging = await mkdtemp(join(stagingRoot, "run-"));
  const raw = join(staging, "raw");
  await mkdir(raw, { recursive: true });
  const promotionParent = dirname(outputDir);
  await mkdir(promotionParent, { recursive: true });
  // Unbounded scene assembly can temporarily hold model GLBs plus a source-sized aggregate GLB.
  // Staging and output may be different volumes, so checking only the cache volume is insufficient.
  const minimum = 2 * 1024 ** 3;
  const stagingRequired = neededBytes;
  const outputRequired = neededBytes * (request.maxTextureSize === undefined ? 2 : 1);
  const stagingDevice = (await stat(staging)).dev;
  const outputDevice = (await stat(promotionParent)).dev;
  const required = Math.max(
    stagingDevice === outputDevice ? stagingRequired + outputRequired : outputRequired,
    minimum,
  );
  const available = await freeBytes(promotionParent, request.freeSpaceBytes);
  if (available < required) {
    throw new ImportError(
      "UNREAL_DISK_SPACE",
      `The import needs about ${Math.ceil(required / 1024 ** 3)} GiB on the output volume; ${Math.floor(available / 1024 ** 3)} GiB is free at ${promotionParent}. Use --max-texture-size or choose an output on a larger volume.`,
    );
  }
  if (stagingDevice !== outputDevice) {
    const stagingAvailable = await freeBytes(staging, request.freeSpaceBytes);
    const separateStagingRequired = Math.max(stagingRequired, minimum);
    if (stagingAvailable < separateStagingRequired) {
      throw new ImportError(
        "UNREAL_DISK_SPACE",
        `The import needs about ${Math.ceil(separateStagingRequired / 1024 ** 3)} GiB of staging space; ${Math.floor(stagingAvailable / 1024 ** 3)} GiB is free at ${staging}.`,
      );
    }
  }

  const wanted = request.onlyPackages ? new Set(request.onlyPackages) : undefined;
  const candidates = packages
    .map((file) => ({
      file: file.path,
      package: basename(file.path, extname(file.path)),
      relative: relative(sourceDir, file.path).split(sep).join("/"),
      selector: relative(sourceDir, file.path).split(sep).join("/").slice(0, -extname(file.path).length),
      extension: extname(file.path).toLowerCase(),
    }))
    .filter((entry) => !wanted || wanted.has(entry.package));

  log(`Classifying ${candidates.length} Unreal packages…`);
  const concurrency = request.concurrency ?? Math.min(8, Math.max(2, candidates.length));
  const classifiedAll = await mapWithConcurrency<
    (typeof candidates)[number],
    PackageClassification
  >(candidates, concurrency, async (entry) => {
    const unsupported = UNSUPPORTED_EXTENSIONS.get(entry.extension);
    if (unsupported) {
      return {
        package: entry.relative,
        selector: entry.selector,
        file: entry.file,
        classes: [],
        meshKind: undefined,
        hasAnimation: false,
        hasAnimationLogic: false,
        hasTexture: false,
        hasCubemap: false,
        hasMaterial: false,
        hasSound: false,
        dataClass: undefined,
        textureStackClass: undefined,
        hasFont: false,
        hasBlueprintPrefab: false,
        paperClass: undefined,
        hasGroom: false,
        hasGameplay: false,
        hasGameplayMetadata: false,
        needsModernConverter: false,
        error: unsupported,
      };
    }
    try {
      const run = await runBounded(
        umodel.path,
        [`-path=${sourceDir}`, "-list", entry.selector],
        { timeoutMs: 300_000, maxOutputBytes: 16 * 1024 * 1024 },
      );
      const { classes, entries } = parseUmodelList(run.stdout);
      const cooking = await readPackageCooking(entry.file);
      if (cooking?.materialHint && !classes.some((className) => className === "Material" || className === "MaterialInstanceConstant")) classes.push("Material");
      if (cooking?.levelHint && !classes.includes("Level")) classes.push("Level");
      const meshKind =
        classes.includes("SkeletalMesh")
          ? "skeletal"
          : classes.includes("StaticMesh")
            ? "static"
            : cooking?.meshKindHint;
      const isMapBuildData = classes.includes("MapBuildDataRegistry");
      // The name-table hints stand in for a listing UE Viewer could not produce. When it did list
      // the package, its classes win: a material instance names Texture2D and carries
      // AssetImportData too, and reading that as a texture drops the material entirely.
      const listed = run.code === 0 && classes.length > 0;
      // A UE5 package UE Viewer cannot list keeps its gameplay classes invisible, so a PhysicsAsset or
      // SoundCue package reads as a listing failure and its decoded sidecar is dropped. The name table
      // names them: recover every PRD-582 gameplay class so classification routes it to CUE4Parse.
      if (!listed) for (const className of cooking?.gameplayClasses ?? []) if (!classes.includes(className)) classes.push(className);
      // A World named after its package is that package's own object, so it decides what the package is. The Texture2D
      // exports beside it are auxiliaries (see `auxiliaryTextures`), never this package's texture. The match is exact on the
      // package's own name, so a World with any other name does not claim the package.
      const ownsWorld = run.code === 0 && entries.some((item) => item.className === "World" && item.objectName === entry.package);
      const auxiliaryTextures = ownsWorld ? entries.filter((item) => item.className === "Texture2D").map((item) => item.objectName) : [];
      const hasTexture = !isMapBuildData && !ownsWorld && (classes.includes("Texture2D") || (!listed && cooking?.textureHint === true));
      // MapBuildDataRegistry owns transient reflection-capture cubes that are tied to baked level
      // lighting. They are not standalone environment assets and cannot be meaningfully reused.
      const hasCubemap =
        !isMapBuildData && (classes.includes("TextureCube") || (!listed && cooking?.cubemapHint === true));
      const hasMaterial = classes.some((className) =>
        ["Material", "Material3", "MaterialInstance", "MaterialInstanceConstant"].includes(className),
      );
      const hasSound = classes.includes("SoundWave") || (!listed && cooking?.soundHint === true);
      const dataClass = classes.find((className) => DATA_ASSET_CLASSES.has(className)) ?? cooking?.dataClassHint;
      const textureStackClass =
        classes.find((className) => TEXTURE_STACK_CLASSES.has(className)) ?? cooking?.textureStackClassHint;
      const hasFont = classes.some((className) => className === "Font" || className === "FontFace") || cooking?.fontHint === true;
      const paperClass = classes.includes("PaperSprite") ? "PaperSprite"
        : classes.includes("PaperFlipbook") ? "PaperFlipbook"
        : classes.includes("PaperTileMap") ? "PaperTileMap"
        : classes.includes("PaperTileSet") ? "PaperTileSet"
        : undefined;
      // A hair description is editor-only bulk data, so it is decoded by the modern converter
      // whatever UE Viewer can say about the package.
      const hasGroom = classes.includes("GroomAsset") || cooking?.groomHint === true;
      const modernHeader = cooking.legacyFileVersion !== undefined && cooking.legacyFileVersion <= -8;
      const hasBlueprintPrefab = classes.includes("BlueprintGeneratedClass") || cooking?.blueprintPrefabHint === true;
      // PRD-582 classes are decoded only by CUE4Parse, so a package that holds one forces the modern route whatever
      // the engine version (a UE4 socket package would otherwise be handled by UE Viewer, which cannot read them).
      const hasGameplay = classes.some((className) => GAMEPLAY_CLASSES.has(className));
      // A normal mesh carries gameplay metadata (BodySetup collision, or a cross-package PhysicsAsset or
      // Skeleton reference) that only CUE4Parse reads. It joins the converter input for that sidecar, but
      // not `needsModernConverter`, so its geometry keeps the verified UE Viewer / MeshDescription route.
      const hasGameplayMetadata =
        hasGameplay || classes.some((className) => GAMEPLAY_METADATA_CLASSES.has(className));
      const hasAnimation =
        classes.some((className) => ["AnimSequence", "AnimSet", "MeshAnimation"].includes(className)) ||
        (classes.includes("Skeleton") && !classes.includes("SkeletalMesh")) ||
        cooking?.animationHint === true;
      // Blend spaces, aim offsets, montages and composites: UE Viewer exports none of them at any version,
      // so they always take the CUE4Parse route. The adapter classifies the exact kind from the typed fields.
      const hasAnimationLogic =
        cooking?.animationLogicHint === true ||
        classes.some((className) =>
          className === "AnimMontage" || className === "AnimComposite" ||
          className.startsWith("BlendSpace") || className.startsWith("AimOffset"),
        );
      // Gameplay classes and animation logic force the modern route at any version; animation clips do so
      // for a modern (UE5) header. A UE4 clip stays on UE Viewer's ActorX PSA route (legacyAnimationPackages).
      const needsModernConverter =
        hasGameplay ||
        hasAnimationLogic ||
        (modernHeader && (
          hasMaterial ||
          hasBlueprintPrefab ||
          hasAnimation ||
          (run.code !== 0 && (meshKind !== undefined || hasTexture || hasCubemap || hasSound || dataClass !== undefined || textureStackClass !== undefined || hasGroom || hasAnimation))
        ));
      // UE Viewer cannot list UE5 packages at all; when the name table shows an editor-only class
      // with nothing to import, report that class instead of a listing failure.
      const nonImportableClass = run.code !== 0 && !needsModernConverter ? cooking?.nonImportableClassHint : undefined;
      if (nonImportableClass && !classes.includes(nonImportableClass)) classes.push(nonImportableClass);
      return {
        package: entry.relative,
        selector: entry.selector,
        file: entry.file,
        classes,
        meshKind,
        hasAnimation,
        hasAnimationLogic,
        hasTexture,
        hasCubemap,
        hasMaterial,
        hasSound,
        dataClass,
        textureStackClass,
        hasFont,
        hasBlueprintPrefab,
        paperClass,
        hasGroom,
        hasGameplay,
        hasGameplayMetadata,
        needsModernConverter,
        ...(hasTexture && cooking?.noMipmapsHint === true ? { noMipmaps: true } : {}),
        ...(auxiliaryTextures.length > 0 ? { auxiliaryTextures } : {}),
        error:
          run.code === 0 || needsModernConverter || nonImportableClass !== undefined || hasFont || paperClass !== undefined || cooking?.levelHint === true
            ? undefined
            : `UE Viewer could not list the package (exit ${run.code}).`,
      };
    } catch (error) {
      return {
        package: entry.relative,
        selector: entry.selector,
        file: entry.file,
        classes: [],
        meshKind: undefined,
        hasAnimation: false,
        hasAnimationLogic: false,
        hasTexture: false,
        hasCubemap: false,
        hasMaterial: false,
        hasSound: false,
        dataClass: undefined,
        textureStackClass: undefined,
        hasFont: false,
        hasBlueprintPrefab: false,
        paperClass: undefined,
        hasGroom: false,
        hasGameplay: false,
        hasGameplayMetadata: false,
        needsModernConverter: false,
        error: error instanceof ToolchainError ? error.message : "UE Viewer failed to list the package.",
      };
    }
  });

  // World Partition keeps per-actor level data under __ExternalActors__/__ExternalObjects__. Those
  // packages can list mesh-class exports but are never standalone assets, so they are skipped
  // up front instead of being sent to a mesh converter and failing.
  const externalActorEntries = classifiedAll.filter((entry) => isWorldPartitionExternalPackage(entry.package));
  const externalActorFiles = new Set(externalActorEntries.map((entry) => entry.file));
  const classified = classifiedAll.filter((entry) => !externalActorFiles.has(entry.file));
  // Auxiliaries of a package-named World are never exported, whichever route the level takes, so the report names them.
  for (const entry of classified) {
    if (entry.auxiliaryTextures === undefined) continue;
    const count = entry.auxiliaryTextures.length;
    warnings.push(
      `${entry.package} carries ${count} auxiliary Texture2D export${count === 1 ? "" : "s"} (${summarizeClasses(entry.auxiliaryTextures)}) that ${count === 1 ? "is" : "are"} not exported: the native list does not give ${count === 1 ? "its" : "their"} owner, so ownership stays unverified.`,
    );
  }
  /** Texture basenames the editor builds no mip chain for; their sampler must not average them either. */
  const noMipmapTextures: ReadonlySet<string> = new Set(
    classified.filter((entry) => entry.noMipmaps === true).map((entry) => basename(entry.package, extname(entry.package))),
  );

  // HLOD proxies are level build output (see HLOD_PROXY_REASON): reported as skipped, never routed to a mesh decoder.
  const hlodProxyFiles = new Set(
    (await mapWithConcurrency(classified.filter((entry) => entry.meshKind !== undefined && !entry.error), concurrency, async (entry) =>
      (await readPackageCooking(entry.file)).hlodProxyHint ? entry.file : undefined,
    )).filter((file): file is string => file !== undefined),
  );
  const meshPackages = classified.filter((entry) => entry.meshKind !== undefined && !entry.error && !hlodProxyFiles.has(entry.file));
  // UE4 clips retain UE Viewer's ActorX PSA route. All clips also request CUE4Parse sidecars, even
  // without a logic asset in the pack, so legacy notifies and authored curves reach the public output.
  const legacyAnimationPackages = classified.filter(
    (entry) => entry.hasAnimation && !entry.hasAnimationLogic && !entry.needsModernConverter && !entry.error,
  );
  const modernAnimationPackages = classified.filter(
    (entry) => !entry.error && (entry.hasAnimationLogic || entry.hasAnimation),
  );
  // A Texture2D export nested in an offline UFont is its glyph atlas, not a standalone texture
  // asset. It is promoted with metrics below so it cannot produce a duplicate false failure.
  const texturePackages = classified.filter((entry) => entry.hasTexture && !entry.hasFont && !entry.error);
  const cubemapPackages = classified.filter((entry) => entry.hasCubemap && !entry.error);
  const materialPackages = classified.filter((entry) => entry.hasMaterial && !entry.error);
  // The Content directory defines a /Game namespace. Absolute roots separate downloaded
  // projects even when their canonical object paths and basenames happen to be identical.
  const sourceLocation = (file: string): { namespace: string; path: string } | undefined => {
    const parts = file.split(sep); const content = parts.lastIndexOf("Content");
    if (content < 0 || content >= parts.length - 1) return undefined;
    const namespace = parts.slice(0, content + 1).join(sep);
    const packageName = parts.slice(content + 1).join("/").slice(0, -extname(file).length);
    return { namespace, path: `/Game/${packageName}` };
  };
  // Exact canonical identity -> its source entry (relative package path). Two packages that share a
  // basename are not collapsed to a last-write winner; a basename that names several packages is a
  // precise ambiguity, and every artifact resolves to the exact package it came from. Shared by the
  // legacy UE Viewer route (flat PSAs) and the modern converter route (nested artifacts).
  const animationPackageByCanonical = new Map<string, { entry: string; canonical: string; object: string }>();
  const animationCanonicalsByBasename = new Map<string, string[]>();
  for (const entry of [...legacyAnimationPackages, ...modernAnimationPackages]) {
    const canonical = canonicalPackagePath(sourceLocation(entry.file)?.path ?? entry.package);
    const object = basename(entry.package, extname(entry.package));
    animationPackageByCanonical.set(canonical.toLowerCase(), { entry: entry.package, canonical, object });
    const base = object.toLowerCase();
    const canonicals = animationCanonicalsByBasename.get(base) ?? [];
    if (!canonicals.includes(canonical)) canonicals.push(canonical);
    animationCanonicalsByBasename.set(base, canonicals);
  }
  // Resolve a canonical package path to its exact source entry, or a bare basename to the single
  // entry that carries it. A canonical path never falls back to a same-basename entry; a basename
  // that names several packages is never guessed.
  const resolveAnimationPackage = (reference: string): { entry: string; canonical: string } | { ambiguous: readonly string[] } | { missing: string } => {
    const trimmed = reference.replace(/\\/g, "/").trim();
    if (trimmed.startsWith("/")) {
      const canonical = canonicalPackagePath(trimmed).toLowerCase();
      const exact = animationPackageByCanonical.get(canonical);
      if (exact) return { entry: exact.entry, canonical: exact.canonical };
      return { missing: canonicalPackagePath(trimmed) };
    }
    const base = trimmed.toLowerCase();
    const candidates = animationCanonicalsByBasename.get(base) ?? [];
    if (candidates.length === 1) {
      const resolved = animationPackageByCanonical.get(candidates[0]!.toLowerCase())!;
      return { entry: resolved.entry, canonical: resolved.canonical };
    }
    if (candidates.length > 1) return { ambiguous: candidates };
    return { missing: reference };
  };
  /** The exact clip identity: its canonical package and object name, never a bare basename. */
  const identityKey = (packagePath: string, object: string): string =>
    `${canonicalPackagePath(packagePath).toLowerCase()}\0${object.toLowerCase()}`;
  // Export selection does not remove source dependencies. Index filenames from the existing
  // inventory, then read only the chosen material, exact parents and selected AO texture.
  const sourceFiles = new Map<string, Map<string, { file: string; size: number }[]>>();
  for (const entry of packages) {
    if (extname(entry.path).toLowerCase() !== ".uasset") continue;
    const location = sourceLocation(entry.path); if (!location) continue;
    const namespace = sourceFiles.get(location.namespace) ?? new Map<string, { file: string; size: number }[]>();
    const files = namespace.get(location.path) ?? []; files.push({ file: entry.path, size: entry.size });
    namespace.set(location.path, files); sourceFiles.set(location.namespace, namespace);
  }
  const sourcePackages = new Map<string, Map<string, SourcePackage>>();
  const sourcePackageLoads = new Map<string, Promise<SourcePackage>>();
  const loadSourcePackage = (namespaceName: string, path: string): Promise<SourcePackage> => {
    const key = `${namespaceName}\0${path}`; const cached = sourcePackageLoads.get(key); if (cached) return cached;
    const pending = (async (): Promise<SourcePackage> => {
      const matches = sourceFiles.get(namespaceName)?.get(path) ?? [];
      const entry = matches[0];
      const decoded: SourcePackage = matches.length !== 1 || !entry
        ? { status: "unsupported", path, reason: "Exact source package namespace unavailable or ambiguous" }
        : entry.size > 32 * 1024 * 1024
          ? { status: "unsupported", path, reason: "Source package exceeds bounded 32 MiB metadata reader" }
          : decodeMaterialPackage(await readFile(entry.file), path);
      const namespace = sourcePackages.get(namespaceName) ?? new Map<string, SourcePackage>();
      namespace.set(path, decoded); sourcePackages.set(namespaceName, namespace); return decoded;
    })();
    sourcePackageLoads.set(key, pending); return pending;
  };
  const sourceMaterialCache = new Map<string, Promise<SourceMaterial>>();
  const sourceForFile = async (file: string, objectPath?: string): Promise<SourceMaterial | undefined> => {
    const location = sourceLocation(file); if (!location) return undefined;
    const key = `${location.namespace}\0${location.path}\0${objectPath ?? ""}`; const cached = sourceMaterialCache.get(key); if (cached) return cached;
    const pending = (async () => {
      const source = await loadSourcePackage(location.namespace, location.path);
      const namespace = sourcePackages.get(location.namespace)!;
      let path = objectPath ?? `${location.path}.${basename(file, extname(file))}`;
      if (source.status === "decoded") {
        const roots = source.exports.filter((e) => (e.className === "Material" || e.className === "MaterialInstanceConstant") && (!objectPath || e.path === objectPath));
        if (roots.length !== 1) return { channels: {}, baseColorSamples: [], limitations: [`Authored source ${location.path}: material object unavailable or ambiguous; prior reconstruction retained.`] };
        let current = roots[0]!; path = current.path; const seen = new Set<string>();
        while (current.className === "MaterialInstanceConstant") {
          if (seen.has(current.path) || seen.size >= 64) throw new Error("Source parent cycle/depth"); seen.add(current.path);
          const parent = current.properties.find((p) => p.name === "Parent" && p.arrayIndex === 0);
          const reference = parent?.value as { path?: unknown } | undefined;
          if (parent?.unsupported || typeof reference?.path !== "string") break;
          const pkg = await loadSourcePackage(location.namespace, reference.path.split(".")[0]!);
          if (pkg.status !== "decoded") break;
          const next = pkg.exports.find((e) => e.path === reference.path); if (!next) break; current = next;
        }
      }
      let material = reduceSourceMaterial(namespace, path);
      const ao = material.channels.AmbientOcclusion;
      if (ao?.kind === "texture") {
        const texturePath = ao.path.split(".")[0]!;
        await loadSourcePackage(location.namespace, texturePath);
        material = reduceSourceMaterial(namespace, path);
      }
      return material;
    })();
    sourceMaterialCache.set(key, pending); return pending;
  };
  const sourceForMeshUnguarded = (file: string): ((name: string, lookup: string) => Promise<SourceMaterial | undefined>) => async (_name, lookup) => {
    const location = sourceLocation(file); if (!location) return undefined;
    const mesh = await loadSourcePackage(location.namespace, location.path);
    const references = mesh.status === "decoded" ? [...new Set(mesh.imports.filter((ref) => (ref.className === "Material" || ref.className === "MaterialInstanceConstant") && ref.name === lookup && ref.path?.startsWith("/Game/")).map((ref) => ref.path!))] : [];
    if (references.length > 1) return { channels: {}, baseColorSamples: [], limitations: [`Authored source material ${lookup}: ambiguous mesh material import references; prior reconstruction retained.`] };
    if (references.length === 1) {
      const objectPath = references[0]!;
      const files = sourceFiles.get(location.namespace)?.get(objectPath.split(".")[0]!) ?? [];
      if (files.length !== 1) return { channels: {}, baseColorSamples: [], limitations: [`Authored source material ${objectPath}: exact mesh import package unavailable or ambiguous; prior reconstruction retained.`] };
      return sourceForFile(files[0]!.file, objectPath);
    }
    const matches = [...(sourceFiles.get(location.namespace)?.values() ?? [])].flat().filter((entry) => basename(entry.file, extname(entry.file)) === lookup);
    if (matches.length === 0) return undefined;
    if (matches.length !== 1) return { channels: {}, baseColorSamples: [], limitations: [`Authored source material ${lookup}: ambiguous exact package namespace; prior reconstruction retained.`] };
    const material = await sourceForFile(matches[0]!.file);
    return material ? { ...material, limitations: [...material.limitations, `Authored source material ${lookup}: unique source basename fallback used because an exact mesh material import was not recovered${mesh.status === "unsupported" ? ` (${mesh.reason})` : ""}; canonical mesh routing remains unresolved.`] } : undefined;
  };
  // The authored-source reader only refines roughness/AO. A malformed, cyclic or oversized source
  // package must never abort a mesh import: it degrades to "no authored source" plus a limitation
  // on the section and one warning per import. This is the single boundary for every call site.
  let unreadableSourceWarned = false;
  const guardSource = async (read: () => Promise<SourceMaterial | undefined>): Promise<SourceMaterial | undefined> => {
    try { return await read(); } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 160);
      if (!unreadableSourceWarned) {
        unreadableSourceWarned = true;
        warnings.push(`Source material unreadable (${message}); authored roughness/AO not applied. Affected materials keep their prior reconstruction.`);
      }
      return { channels: {}, baseColorSamples: [], limitations: [`Source material unreadable (${message}); authored roughness/AO not applied`] };
    }
  };
  const sourceForMesh = (file: string): ((name: string, lookup: string) => Promise<SourceMaterial | undefined>) => {
    const read = sourceForMeshUnguarded(file);
    return (name, lookup) => guardSource(() => read(name, lookup));
  };
  const sourceForLibraryFile = (file: string): Promise<SourceMaterial | undefined> => guardSource(() => sourceForFile(file));
  // PRD-538: colour textures that only a material function references were never exported with the mesh.
  // Export exactly one such package on demand, serially, into the import's own staging directory.
  let textureIndex: Map<string, string[]> | undefined;
  let textureExports: Promise<unknown> = Promise.resolve();
  let textureExportCount = 0;
  let graphTextureConverter: Promise<ExternalTool> | undefined;
  const exportedTextures = new Map<string, Promise<GraphTextureSource | undefined>>();
  // Standalone Texture2D exports already on disk (duplicate names exported into isolated folders, and the modern
  // converter's group), keyed by the source package each came from. The graph baker reuses one instead of
  // re-exporting it. The key is the source file, never the export folder: UE Viewer's folder layout does not say
  // which package an output holds. Filled by the standalone texture phases, which run before any graph bake.
  const standaloneBySource = new Map<string, GraphTextureSource>();
  // The `/Game` mounts the source root holds; resolved once, since a pack with several of them cannot say which one a
  // `/Game/...` reference means. A Fab staging dir wraps a single project (`Paragon/Content`), which is one mount.
  let graphMounts: string[] | undefined;
  const exportTexture = (name: string, reference?: string): Promise<GraphTextureSource | undefined> => {
    // Two graphs can name different packages of one object name, so an answer belongs to the name and package together.
    // An /Engine/ reference keys by its own spelling: the folded package key would make two spellings of it one answer.
    const engine = reference !== undefined && isEngineReference(reference) ? reference : undefined;
    const wanted = reference === undefined ? undefined : (engine ?? texturePackageKey(reference));
    const cacheKey = `${name}\0${wanted ?? ""}`;
    const known = exportedTextures.get(cacheKey);
    if (known) return known;
    const nextDirectory = (): string => join(staging, "graph-textures", String(textureExportCount++).padStart(5, "0"));
    // The isolated export's own `.props.txt` is the exact source's metadata, never a same-named package's: the sRGB decode then
    // follows the selector this call resolved. `indexExported` reads it if the exporter wrote one.
    const indexedSource = async (isolated: string): Promise<GraphTextureSource | undefined> => {
      const exported = await indexExported(isolated);
      const path = exported.png.get(name);
      if (!path) return undefined;
      const propsPath = exported.props.get(name);
      const properties = propsPath === undefined ? undefined : readMaterialSidecar(propsPath);
      return properties === undefined ? { path } : { path, properties };
    };
    // PRD-538: an /Engine/ reference is answered by the configured engine content, exactly, or not at all. It never falls back to a
    // pack package (a namesake, or a same-named PNG the mesh export carried, is another texture). The converter runs once, on the
    // configured root and version rather than the pack's label, so no version fallback can decode the package under another engine.
    const exportEngineTexture = async (reference: string): Promise<GraphTextureSource | undefined> => {
      const canonical = canonicalEngineReference(reference);
      if (canonical === undefined || canonical.object !== name) {
        log(`Graph texture ${name}: ${reference} is not an exact /Engine/ texture reference; not exported.`);
        return undefined;
      }
      if (engineContent === undefined || engineContentKey === undefined) {
        log(`Graph texture ${name}: ${canonical.package} is engine content, and no engine content is configured; not exported.`);
        return undefined;
      }
      // One converter run per engine package. The key carries the engine's own bytes, so another engine's export never answers it.
      const sourceKey = `engine:${engineContentKey.fingerprint}:${canonical.package}`;
      const reused = standaloneBySource.get(sourceKey);
      if (reused !== undefined) return reused;
      const isolated = nextDirectory();
      try {
        graphTextureConverter ??= request.modernConverter ? Promise.resolve(request.modernConverter) : ensureModernConverter(environment, log);
        const converter = await graphTextureConverter;
        // One run, never runModernConverter's version fallbacks: the configured root and version are the only inputs.
        const converted = await runBounded(
          converter.path,
          [engineContent.dir, "--export-dir", isolated, "--exact-reference", canonical.reference, "--engine", engineContent.version],
          { timeoutMs: 1_800_000, maxOutputBytes: 32 * 1024 * 1024 },
        );
        if (converted.code !== 0) {
          const cause = modernConverterFailureCause(converted);
          log(`Graph texture ${name}: the Engine content converter exited ${converted.code}${cause ? `: ${cause}` : "."}`);
          return undefined;
        }
        const source = await indexedSource(isolated);
        if (!source) {
          log(`Graph texture ${name}: the Engine content converter wrote no PNG.`);
          return undefined;
        }
        const sourced: GraphTextureSource = { ...source, engine: { version: engineContent.version, package: canonical.package } };
        standaloneBySource.set(sourceKey, sourced);
        return sourced;
      } catch (error) {
        log(`Graph texture ${name}: Engine content export failed (${error instanceof Error ? error.message : String(error)}).`);
        return undefined;
      }
    };
    const run = textureExports.then(async (): Promise<GraphTextureSource | undefined> => {
      if (engine !== undefined) return exportEngineTexture(engine);
      if (!textureIndex) {
        textureIndex = new Map();
        for (const file of packages) {
          if (extname(file.path).toLowerCase() !== ".uasset") continue;
          const stem = basename(file.path, extname(file.path));
          textureIndex.set(stem, [...(textureIndex.get(stem) ?? []), file.path]);
        }
      }
      const sorted = [...new Set(textureIndex.get(name) ?? [])].sort();
      if (sorted.length === 0) {
        log(`Graph texture ${name}: no source package; not exported.`);
        return undefined;
      }
      if (wanted === undefined && sorted.length > 1) {
        // Nothing names a package: several same-named packages are one source only if every one exported the
        // same bytes AND every one's own sidecar decodes them the same way. Equal PNGs under different sRGB
        // flags sample differently, so an arbitrary pick is invalid; a duplicate with no sidecar at all leaves
        // its flag unknown, which cannot prove equality either. `textureIsSrgb` is the baker's own flag parser,
        // so a sidecar that states no override reads as Unreal's default (true) on both sides.
        const exports = sorted.map((source) => standaloneBySource.get(source));
        const paths = exports.map((source) => source?.path);
        const first = exports[0]?.properties;
        const sameDecode =
          first !== undefined && exports.every((source) => source?.properties !== undefined && textureIsSrgb(source.properties) === textureIsSrgb(first));
        const identical =
          sameDecode && paths.every((png): png is string => png !== undefined) ? await representativeWhenIdentical(paths) : undefined;
        if (identical === undefined) log(`Graph texture ${name}: ${sorted.length} source packages and no package reference; not exported.`);
        return identical === undefined ? undefined : exports[0];
      }
      // A package reference names one package, found by its path in the pack, and nothing else answers for it: a namesake or
      // identical bytes elsewhere may be a different texture, and the reference may name a package this pack does not hold.
      // A root that wraps several Game mounts cannot say which one a reference means, so `qualified` names none of them.
      graphMounts ??= contentMounts(sourceDir, packages.map((entry) => entry.path));
      const qualified = (source: string): string | undefined =>
        graphMounts!.length === 1 ? gamePackageOfSource(sourceDir, source, graphMounts![0]!) : undefined;
      const exact = wanted === undefined ? sorted : sorted.filter((source) => qualified(source) === wanted);
      if (exact.length !== 1) {
        log(`Graph texture ${name}: ${exact.length === 0 ? `no source package is ${wanted}` : `${exact.length} source packages are ${wanted}`}; not exported.`);
        return undefined;
      }
      const chosen = exact[0]!;
      const reused = standaloneBySource.get(chosen);
      if (reused !== undefined) return reused;
      const selector = relative(sourceDir, chosen).split(sep).join("/").slice(0, -extname(chosen).length);
      const viaUmodel = async (): Promise<GraphTextureSource | undefined> => {
        const isolated = nextDirectory();
        // Exported from inside `isolated` with `-out=./`, so a deep staging path cannot cost the files (runUmodelExport).
        try {
          await mkdir(isolated, { recursive: true });
          const exportRun = await runUmodelExport(umodel.path, sourceDir, isolated, ["-png"], selector, {
            timeoutMs: 300_000,
            maxOutputBytes: 32 * 1024 * 1024,
          });
          if (exportRun.code !== 0) {
            log(`Graph texture ${name}: UE Viewer exited ${exportRun.code}.`);
            return undefined;
          }
          const source = await indexedSource(isolated);
          if (!source) log(`Graph texture ${name}: UE Viewer wrote no PNG.`);
          return source;
        } catch (error) {
          log(`Graph texture ${name}: export failed (${error instanceof Error ? error.message : String(error)}).`);
          return undefined;
        }
      };
      // UE5 packages are unreadable to UE Viewer: the modern converter decodes the one package into
      // its own staging directory (it names every texture Textures/<name>.png, hence the isolation).
      const viaConverter = async (): Promise<GraphTextureSource | undefined> => {
        try {
          graphTextureConverter ??= request.modernConverter ? Promise.resolve(request.modernConverter) : ensureModernConverter(environment, log);
          const converter = await graphTextureConverter;
          const isolated = nextDirectory();
          const converted = await runModernConverter(converter.path, sourceDir, isolated, ["--filter", selector], {
            timeoutMs: 1_800_000,
            maxOutputBytes: 32 * 1024 * 1024,
          }, formatProfile);
          if (converted.code !== 0) {
            const cause = modernConverterFailureCause(converted);
            log(`Graph texture ${name}: the modern converter exited ${converted.code}${cause ? `: ${cause}` : "."}`);
            return undefined;
          }
          const source = await indexedSource(isolated);
          if (!source) log(`Graph texture ${name}: the modern converter wrote no PNG.`);
          return source;
        } catch (error) {
          log(`Graph texture ${name}: modern export failed (${error instanceof Error ? error.message : String(error)}).`);
          return undefined;
        }
      };
      const modernHeader = (await readPackageCooking(chosen)).legacyFileVersion;
      if (modernHeader !== undefined && modernHeader <= -8) return viaConverter();
      return (await viaUmodel()) ?? viaConverter();
    });
    textureExports = run;
    exportedTextures.set(cacheKey, run);
    return run;
  };
  // PRD-538: lazy, so a run that never meets a colourless section never provisions or spawns the converter.
  // The same engine content the cache key was computed from, so the bake can never read a different root than the one keyed.
  const graphBaker = request.graphBake === false ? undefined : createGraphBaker({
    exportTexture,
    sourceDir,
    engine: request.engine,
    environment,
    log,
    modernConverter: request.modernConverter,
    maxTextureSize: request.maxTextureSize,
    engineContent,
    ...(formatProfile ? { dumpGraphs: dumpGraphsUnderHint(formatProfile) } : {}),
  });
  const soundPackages = classified.filter((entry) => entry.hasSound && !entry.error);
  const dataPackages = classified.filter((entry) => entry.dataClass !== undefined && !entry.error);
  const textureStackPackages = classified.filter((entry) => entry.textureStackClass !== undefined && !entry.error);
  const fontPackages = classified.filter((entry) => entry.hasFont && !entry.error);
  const offlineFontPackages = fontPackages.filter((entry) => entry.classes.includes("Font") && entry.classes.includes("Texture2D"));
  const paperPackages = classified.filter((entry) => entry.paperClass !== undefined && !entry.error);
  const groomPackages = classified.filter((entry) => entry.hasGroom && !entry.error);
  // Sockets, static simple collision, PhysicsAsset and SoundCue packages (PRD-582). They route to CUE4Parse for every
  // engine version; a mesh package that also holds sockets or collision is already covered by the mesh classification.
  const gameplayPackages = classified.filter((entry) => entry.hasGameplay && !entry.error);
  const levelCandidates = classified.filter(
    (entry) =>
      entry.file.toLowerCase().endsWith(".umap") &&
      entry.classes.includes("Level") &&
      !entry.error,
  );
  const levelCooking = await mapWithConcurrency(levelCandidates, concurrency, async (entry) => ({
    entry,
    ...(await readPackageCooking(entry.file)),
  }));
  const mapPackages = levelCooking
    .filter(
      ({ legacyFileVersion, fileVersionUE4 }) =>
        legacyFileVersion !== undefined && legacyFileVersion >= -7 && fileVersionUE4 !== undefined && fileVersionUE4 >= 517 && fileVersionUE4 <= 522,
    )
    .map(({ entry }) => entry);
  const modernMapPackages = levelCooking
    .filter(({ legacyFileVersion }) => legacyFileVersion !== undefined && legacyFileVersion <= -8)
    .map(({ entry }) => entry);
  const blueprintCandidates = classified.filter((entry) =>
    entry.file.toLowerCase().endsWith(".uasset") && entry.hasBlueprintPrefab && !entry.error,
  );
  const blueprintCooking = await mapWithConcurrency(blueprintCandidates, concurrency, async (entry) => ({
    entry,
    ...(await readPackageCooking(entry.file)),
  }));
  const modernPrefabPackages = blueprintCooking
    .filter(({ legacyFileVersion }) => legacyFileVersion !== undefined && legacyFileVersion <= -8)
    .map(({ entry }) => entry);
  const prefabFiles = new Set(modernPrefabPackages.map((entry) => entry.file));
  const unsupportedMaps = new Map<string, string>(
    levelCooking
      .filter(({ legacyFileVersion, fileVersionUE4 }) =>
        !(legacyFileVersion !== undefined && legacyFileVersion <= -8) &&
        (fileVersionUE4 === undefined || fileVersionUE4 < 517 || fileVersionUE4 > 522))
      .map(({ entry, fileVersionUE4 }): [string, string] => [
        entry.file,
        `Unreal level uses object version ${fileVersionUE4 ?? "unknown"}; engine-free scene reconstruction is verified for versions 517–522.`,
      ]),
  );
  const mapFiles = new Set([...mapPackages, ...modernMapPackages].map((entry) => entry.file));
  const importedMapPackages = new Set([...mapPackages, ...modernMapPackages].map((entry) => entry.package.toLowerCase()));
  // A World Partition .umap may embed UStaticMesh exports for landscape/HLOD cells. Those are
  // level dependencies, not a second standalone mesh package for the map itself.
  const assetMeshPackages = meshPackages.filter((entry) => !mapFiles.has(entry.file));
  const skipped: { package: string; reason: string }[] = [];
  const failed: { package: string; reason: string }[] = [];
  for (const entry of externalActorEntries) {
    if (shouldSkipWorldPartitionExternalPackage(entry.package, importedMapPackages))
      skipped.push({ package: entry.package, reason: WORLD_PARTITION_EXTERNAL_REASON });
  }
  for (const entry of classified) if (hlodProxyFiles.has(entry.file)) skipped.push({ package: entry.package, reason: HLOD_PROXY_REASON });
  for (const entry of classified) {
    if (
      (entry.meshKind !== undefined && !entry.error) ||
      (entry.hasAnimation && !entry.error) ||
      (entry.hasTexture && !entry.error) ||
      (entry.hasCubemap && !entry.error) ||
      (entry.hasMaterial && !entry.error) ||
      (entry.hasSound && !entry.error) ||
      (entry.dataClass !== undefined && !entry.error) ||
      (entry.textureStackClass !== undefined && !entry.error) ||
      (entry.hasFont && !entry.error) ||
      (entry.paperClass !== undefined && !entry.error) ||
      (entry.hasGroom && !entry.error) ||
      (entry.hasGameplay && !entry.error) ||
      (entry.classes.some((className) => EFFECT_CLASSES.has(className)) && !entry.error) ||
      prefabFiles.has(entry.file) ||
      mapFiles.has(entry.file)
    ) continue;
    if (entry.error && !UNSUPPORTED_EXTENSIONS.has(extname(entry.file).toLowerCase())) {
      failed.push({ package: entry.package, reason: entry.error });
      continue;
    }
    const unsupportedClass = entry.classes.find((className) => UNSUPPORTED_CLASSES.has(className));
    skipped.push({
      package: entry.package,
      reason:
        entry.error ?? unsupportedMaps.get(entry.file) ??
        (extname(entry.file).toLowerCase() === ".umap"
          ? "Unreal level has no supported Level export to reconstruct"
          : unsupportedClass
          ? `unsupported Unreal-only content: ${UNSUPPORTED_CLASSES.get(unsupportedClass)}`
          : entry.classes.length === 0
            ? "no exportable object"
            : `carries no directly importable mesh, texture, or level (${summarizeClasses(entry.classes)})`),
    });
  }

  // Cascade and Niagara packages are exported to descriptors once staging exists; only a
  // successful export removes them from the skipped list, so a failed one still reports its reason.
  const effectPackages = classified.filter((entry) => !entry.error && entry.classes.some((className) => EFFECT_CLASSES.has(className)));

  if (
    assetMeshPackages.length === 0 &&
    mapPackages.length === 0 &&
    modernMapPackages.length === 0 &&
    modernPrefabPackages.length === 0 &&
    texturePackages.length === 0 &&
    cubemapPackages.length === 0 &&
    materialPackages.length === 0 &&
    soundPackages.length === 0
    && dataPackages.length === 0 &&
    textureStackPackages.length === 0
    && fontPackages.length === 0
    && paperPackages.length === 0
    && groomPackages.length === 0
    && gameplayPackages.length === 0
    // Blend spaces, aim offsets, montages and composites are content on their own and are decoded by the
    // CUE4Parse animation route even when no mesh is present, so they must not trip the empty guard.
    && modernAnimationPackages.length === 0
    && effectPackages.length === 0
  ) {
    const animationCount = legacyAnimationPackages.length;
    const animationOnly = animationCount > 0
      ? ` Found ${animationCount} animation package${animationCount === 1 ? "" : "s"}, but no compatible SkeletalMesh to receive those tracks.`
      : "";
    throw new ImportError(
      "UNREAL_EXPORT_EMPTY",
      `No package under "${sourceDir}" contains a supported StaticMesh, SkeletalMesh, Texture2D, TextureCube, multidimensional texture, Material, SoundWave, Font, PaperSprite, PaperFlipbook, GroomAsset, structured data, or Level, so there is nothing to convert.${animationOnly}`,
    );
  }

  // An uncooked package lists as a StaticMesh and exports as nothing, so this has to be checked
  // before the export loop rather than inferred from its silence afterwards. Only a unanimous
  // verdict fails the import: one odd package among many is a package to skip, not a broken pack.
  const cooking = await mapWithConcurrency(assetMeshPackages, concurrency, async (entry) => ({
    entry,
    package: entry.package,
    ...(await readPackageCooking(entry.file)),
  }));
  const cookingFiles = new Set(cooking.map(({ entry }) => entry.file));
  const modernPackages = [
    ...cooking.filter(
      ({ entry, state, fileVersionUE4 }) =>
        entry.needsModernConverter ||
        (entry.meshKind === "skeletal" && state === "uncooked" && uncookedMeshRoute("skeletal", fileVersionUE4) === "modern"),
    ),
    // A hair description is editor-only bulk data in the package trailer, so its package goes
    // through the same converter run as the meshes.
    ...(await mapWithConcurrency(groomPackages, concurrency, async (entry) => ({
      entry,
      package: entry.package,
      ...(await readPackageCooking(entry.file)),
    }))),
    // Gameplay-only packages (a skeleton's sockets, a PhysicsAsset, a SoundCue) are not meshes but the same converter
    // run writes their Gameplay/*.json and Audio/*.cue.json. A mesh package already in the run is not repeated.
    ...(await mapWithConcurrency(
      gameplayPackages.filter((entry) => !cookingFiles.has(entry.file)),
      concurrency,
      async (entry) => ({
        entry,
        package: entry.package,
        ...(await readPackageCooking(entry.file)),
      }),
    )),
  ];
  // PRD-582: a mesh whose gameplay metadata (BodySetup, a PhysicsAsset/Skeleton reference) only CUE4Parse
  // reads. It joins the converter input for its sidecar, but is deliberately kept out of `modernPackages`
  // so its geometry still comes from the verified UE Viewer / MeshDescription route.
  const modernMetadataPackages = cooking.filter(
    ({ entry, state, fileVersionUE4 }) =>
      entry.hasGameplayMetadata &&
      !entry.needsModernConverter &&
      !(entry.meshKind === "skeletal" && state === "uncooked" && uncookedMeshRoute("skeletal", fileVersionUE4) === "modern"),
  );
  const converterInputCount = modernPackages.length + modernMetadataPackages.length;
  const converterInputPackages = [...modernPackages, ...modernMetadataPackages];
  const modernTexturePackages = texturePackages.filter((entry) => entry.needsModernConverter);
  const modernMaterialPackages = materialPackages.filter((entry) => entry.needsModernConverter);
  const modernSoundPackages = soundPackages.filter((entry) => entry.needsModernConverter);
  const modernFiles = new Set(modernPackages.map(({ entry }) => entry.file));
  const exportableMeshPackages = assetMeshPackages.filter(
    (entry) => !modernFiles.has(entry.file),
  );
  const uncooked = cooking.filter(
    ({ entry, state }) => entry.meshKind === "static" && state === "uncooked" && !entry.needsModernConverter,
  );
  const uncookedMeshDescription = uncooked.filter(
    (entry) => uncookedMeshRoute("static", entry.fileVersionUE4) === "mesh-description",
  );
  const unsupportedUncooked = uncooked.filter((entry) => uncookedMeshRoute("static", entry.fileVersionUE4) === undefined);
  if (unsupportedUncooked.length > 0) {
    const versions = [...new Set(unsupportedUncooked.map((entry) => entry.fileVersionUE4 ?? "unknown"))];
    throw new ImportError(
      "UNREAL_SOURCE_UNSUPPORTED",
      `${unsupportedUncooked.length} uncooked static-mesh package${unsupportedUncooked.length === 1 ? " uses" : "s use"} UE4 object version ${versions.join(", ")}. UE Viewer reads versions below 517 and the engine-free MeshDescription path reads 517–522 (UE4.25–4.27-era source assets); refusing to guess at a different binary layout.`,
    );
  }

  /** UE Viewer's mesh export, in one place: the primary route for a mesh package, and the retry
   * for one the modern converter could not read. Returns the reason it failed, or undefined. */
  const exportMeshWithUmodel = async (
    entry: PackageClassification,
    out: string,
  ): Promise<string | undefined> => {
    const run = () =>
      runUmodelExport(umodel.path, sourceDir, out, ["-gltf", "-png", "-nooverwrite"], entry.selector, {
        timeoutMs: 1_800_000,
        maxOutputBytes: 32 * 1024 * 1024,
      });
    try {
      // UE Viewer occasionally exits non-zero for one package under filesystem pressure even
      // though the same read-only export succeeds immediately afterward. One bounded retry keeps
      // a transient process failure from silently removing a mesh from an otherwise valid pack.
      let outcome = await run();
      if (outcome.code !== 0) outcome = await run();
      if (outcome.code !== 0) return `UE Viewer export exited ${outcome.code}.`;
      // UE Viewer names each section's material by raw index; the mesh's SectionInfoMap says which slot the editor used.
      if (entry.meshKind === "static") {
        const exported = join(out, `${entry.selector.replace(/^Content\//i, "")}.gltf`);
        const remapped = await remapMeshFileSectionMaterials(exported, entry.file);
        if (remapped > 0) log(`${basename(entry.selector)}: ${remapped} section material(s) taken from SectionInfoMap instead of UE Viewer's raw index.`);
      }
      return undefined;
    } catch (error) {
      return error instanceof ToolchainError ? error.message : "UE Viewer export failed.";
    }
  };

  // Packages share textures, so two exporters can write the same PNG at once and `-nooverwrite`
  // would see a half-written file as done. Listing is read-only and parallel; exporting is not.
  log(`Exporting ${exportableMeshPackages.length} static/skeletal mesh packages with UE Viewer…`);
  const exportFailures = await mapWithConcurrency(exportableMeshPackages, 1, async (entry) => {
    const reason = await exportMeshWithUmodel(entry, raw);
    return reason ? { package: entry.package, reason } : undefined;
  });
  for (const failure of exportFailures) if (failure) failed.push(failure);

  let assets = await indexExported(raw);
  log(`UE Viewer wrote ${assets.gltf.size} glTF meshes and ${assets.png.size} textures.`);

  // Mesh exports often bring their materials along, but a material-only pack has no mesh to
  // trigger that side effect. Export missing materials explicitly. Duplicate basenames are kept
  // in isolated directories so UE Viewer and our indexes cannot silently conflate packages.
  const materialNameCounts = new Map<string, number>();
  for (const entry of materialPackages) {
    const name = basename(entry.package, extname(entry.package));
    materialNameCounts.set(name, (materialNameCounts.get(name) ?? 0) + 1);
  }
  const materialAssetsByFile = new Map<string, ExportedAssets>();
  // UE Viewer exit 0 exports that carry no sidecar named after the package they were asked for. Kept
  // isolated so that, only if the modern converter also has nothing to say, the package can still be
  // promoted as a truthful named/neutral fallback instead of dropped.
  const legacyEmptyMaterialExports = new Map<string, ExportedAssets>();
  const materialFallbackPackages: PackageClassification[] = [];
  const materialsNeedingExport = materialPackages.filter((entry) => {
    if (entry.needsModernConverter) return false;
    const name = basename(entry.package, extname(entry.package));
    const reusable = materialNameCounts.get(name) === 1 && assets.mat.has(name) && assets.props.has(name);
    if (reusable) materialAssetsByFile.set(entry.file, assets);
    return !reusable;
  });
  if (materialsNeedingExport.length > 0) {
    const standaloneRaw = join(staging, "standalone-materials");
    await mkdir(standaloneRaw, { recursive: true });
    log(
      `Exporting ${materialsNeedingExport.length} standalone or duplicate-named Material package${materialsNeedingExport.length === 1 ? "" : "s"}…`,
    );
    const results = await mapWithConcurrency(materialsNeedingExport, 1, async (entry, index) => {
      const isolated = join(standaloneRaw, String(index).padStart(5, "0"));
      await mkdir(isolated, { recursive: true });
      try {
        const run = await runUmodelExport(umodel.path, sourceDir, isolated, ["-png"], entry.selector, {
          timeoutMs: 1_800_000,
          maxOutputBytes: 32 * 1024 * 1024,
        });
        if (run.code !== 0) return { entry, reason: `UE Viewer material export exited ${run.code}.` };
        const exported = await indexExported(isolated);
        // UE Viewer intentionally ignores a Material whose graph has no texture parameters.
        // It is still useful as a named glass/light/mirror/neutral PBR swatch, and packageGlb's
        // explicit fallback makes that approximation visible instead of failing the whole pack.
        return { entry, exported };
      } catch (error) {
        return {
          entry,
          reason: error instanceof ToolchainError ? error.message : "UE Viewer material export failed.",
        };
      }
    });
    for (const result of results) {
      const name = basename(result.entry.package, extname(result.entry.package));
      // UE Viewer exits 0 for a Material whose graph it cannot express (an instance with no
      // recognised parameters, for example) while writing no `.mat`/`.props.txt` for the package
      // it was asked to export. An unrelated sibling's metadata does not prove this package
      // succeeded, so require evidence keyed by the material's own basename before accepting it;
      // otherwise let the modern converter try, exactly as for a failed export.
      if (result.exported && (result.exported.mat.has(name) || result.exported.props.has(name))) {
        materialAssetsByFile.set(result.entry.file, result.exported);
        // A unique material exported here may also be referenced by a mesh whose export omitted
        // it. Duplicate names deliberately remain package-local.
        if (materialNameCounts.get(name) === 1) assets = mergeExported(assets, result.exported);
      } else {
        // UE Viewer exited 0 but wrote no sidecar named after this package. Remember its isolated
        // export; if the modern converter is also empty, that is the only honest evidence the pack
        // has no PBR metadata, and the package can still become a named/neutral fallback.
        if (result.exported) legacyEmptyMaterialExports.set(result.entry.file, result.exported);
        materialFallbackPackages.push(result.entry);
      }
    }
  }

  // Preserve standalone textures as first-class outputs. Reuse images already emitted while
  // walking meshes when the package basename is unique; duplicate names must be exported into
  // isolated directories or UE Viewer's basename lookup would silently select the first one.
  const textureSources = new Map<string, string>();
  const dataTextureSources = new Map<string, DataTextureSource>();
  // The raw route for an RGBA16F texture whose PNG export failed to encode it. Both the UE Viewer path and the modern path
  // come here, and only for that encoding failure: the caller decides which failures qualify, and this keeps the PNG cause
  // in front of whatever the raw route says. A run that cannot start is a failure too, with its own message.
  const rgba16fFallback = async (
    entry: PackageClassification,
    outputDir: string,
    pngFailure: string,
    run: (outputDir: string) => Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>,
  ): Promise<RawFallback> => {
    try {
      const converted = await run(outputDir);
      if (converted.code !== 0) {
        const cause = modernConverterFailureCause(converted);
        return { entry, reason: `${pngFailure} The raw RGBA16F route refused it${cause ? `: ${cause}` : "."}` };
      }
      return { entry, dataTexture: { converterOutput: outputDir, selector: entry.selector, pngFailure } };
    } catch (error) {
      return { entry, reason: `${pngFailure} The raw RGBA16F route could not run: ${error instanceof Error ? error.message : "unknown error"}` };
    }
  };
  const cubemapSources = new Map<string, string>();
  const audioSources = new Map<string, string>();
  const dataSources = new Map<string, string>();
  const textureStackSources = new Map<string, string>();
  const offlineFontSources = new Map<string, string>();
  const paperSpriteSources: { entry: PackageClassification; descriptor: string }[] = [];
  const paperFlipbookSources = new Map<string, string>();
  const paperTileSources: { entry: PackageClassification; descriptor: string }[] = [];
  const textureNameCounts = new Map<string, number>();
  for (const entry of texturePackages) {
    if (entry.needsModernConverter) continue;
    const name = basename(entry.package, extname(entry.package));
    textureNameCounts.set(name, (textureNameCounts.get(name) ?? 0) + 1);
  }
  const texturesNeedingExport: PackageClassification[] = [];
  for (const entry of texturePackages) {
    if (entry.needsModernConverter) continue;
    const name = basename(entry.package, extname(entry.package));
    const shared = assets.png.get(name);
    if (textureNameCounts.get(name) === 1 && shared) textureSources.set(entry.file, shared);
    else texturesNeedingExport.push(entry);
  }
  if (texturesNeedingExport.length > 0) {
    const standaloneRaw = join(staging, "standalone-textures");
    await mkdir(standaloneRaw, { recursive: true });
    log(
      `Exporting ${texturesNeedingExport.length} standalone or duplicate-named Texture2D package${texturesNeedingExport.length === 1 ? "" : "s"}…`,
    );
    // UE Viewer uses process-global image codecs that can intermittently leave empty PNGs when
    // several exporter processes run together. Keep this narrow phase serial; packaging remains
    // concurrent and deterministic after all source images are complete.
    // A legacy PNG export that cannot encode a texture is retried once on the raw data route, which exports RGBA16F as
    // stored. Only a PNG failure earns that retry: a toolchain error or any other failure stays a failure.
    const rawFallback = (entry: PackageClassification, index: number, pngFailure: string): Promise<RawFallback> =>
      rgba16fFallback(entry, join(standaloneRaw, `${String(index).padStart(5, "0")}-rgba16f`), pngFailure, async (converterOutput) => {
        await mkdir(converterOutput, { recursive: true });
        graphTextureConverter ??= request.modernConverter ? Promise.resolve(request.modernConverter) : ensureModernConverter(environment, log);
        const converter = await graphTextureConverter;
        const limits = { timeoutMs: 1_800_000, maxOutputBytes: 16 * 1024 * 1024 };
        // With no engine named, a hint that names a fallback profile is tried first and the fallbacks follow, as on the other modern
        // decodes. An engine the request names is the one profile this route runs, and the hint does not override it. With neither,
        // the single run is unchanged.
        if (request.engine === undefined && formatProfile !== undefined) {
          return runModernConverter(converter.path, sourceDir, converterOutput, ["--data-texture", entry.selector], limits, formatProfile);
        }
        // The CUE4Parse route reads a UE4 package as the latest UE4 unless its engine is named: the request's `UE_4.19` selector.
        const engineArgs = request.engine === undefined ? [] : ["--engine", request.engine.slice("UE_".length)];
        return runBounded(converter.path, [sourceDir, "--export-dir", converterOutput, "--data-texture", entry.selector, ...engineArgs], limits);
      });
    const results = await mapWithConcurrency(texturesNeedingExport, 1, async (entry, index) => {
      const name = basename(entry.package, extname(entry.package));
      const isolated = join(standaloneRaw, String(index).padStart(5, "0"));
      await mkdir(isolated, { recursive: true });
      try {
        const run = await runUmodelExport(umodel.path, sourceDir, isolated, ["-png"], entry.selector, {
          timeoutMs: 1_800_000,
          maxOutputBytes: 16 * 1024 * 1024,
        });
        if (run.code !== 0) {
          return await rawFallback(entry, index, `UE Viewer texture export exited ${run.code}.`);
        }
        const files = await listFiles(isolated);
        const emitted = files.find(
          (file) => basename(file.path).toLowerCase() === `${name}.png`.toLowerCase(),
        );
        if (!emitted) return await rawFallback(entry, index, "UE Viewer recognized Texture2D but produced no PNG.");
        // UE Viewer writes the texture's own `.props.txt` beside the PNG; its `SRGB` is the exact source's metadata.
        const propsFile = files.find((file) => basename(file.path).toLowerCase() === `${name}.props.txt`.toLowerCase());
        const properties = propsFile === undefined ? undefined : readMaterialSidecar(propsFile.path);
        return { entry, source: emitted.path, ...(properties === undefined ? {} : { properties }) };
      } catch (error) {
        return {
          entry,
          reason: error instanceof ToolchainError ? error.message : "UE Viewer texture export failed.",
        };
      }
    });
    for (const result of results) {
      if ("source" in result) {
        textureSources.set(result.entry.file, result.source);
        standaloneBySource.set(result.entry.file, result.properties === undefined ? { path: result.source } : { path: result.source, properties: result.properties });
      } else if ("dataTexture" in result) {
        dataTextureSources.set(result.entry.file, result.dataTexture);
      } else failed.push({ package: result.entry.package, reason: result.reason ?? "Texture export failed." });
    }
  }

  const legacySoundPackages = soundPackages.filter((entry) => !entry.needsModernConverter);
  if (legacySoundPackages.length > 0) {
    const standaloneRaw = join(staging, "standalone-audio");
    await mkdir(standaloneRaw, { recursive: true });
    log(`Exporting ${legacySoundPackages.length} SoundWave package${legacySoundPackages.length === 1 ? "" : "s"}…`);
    const results = await mapWithConcurrency(legacySoundPackages, Math.min(4, concurrency), async (entry, index) => {
      const name = basename(entry.package, extname(entry.package));
      const isolated = join(standaloneRaw, String(index).padStart(5, "0"));
      await mkdir(isolated, { recursive: true });
      try {
        const run = await runUmodelExport(umodel.path, sourceDir, isolated, ["-sounds"], entry.selector, {
          timeoutMs: 1_800_000,
          maxOutputBytes: 16 * 1024 * 1024,
        });
        if (run.code !== 0) return { entry, reason: `UE Viewer sound export exited ${run.code}.` };
        const emitted = (await listFiles(isolated)).find(
          (file) => basename(file.path, extname(file.path)).toLowerCase() === name.toLowerCase() &&
            [".wav", ".ogg", ".mp3", ".flac"].includes(extname(file.path).toLowerCase()),
        );
        return emitted
          ? { entry, source: emitted.path }
          : { entry, reason: "UE Viewer recognized SoundWave but produced no web-decodable audio file." };
      } catch (error) {
        return {
          entry,
          reason: error instanceof ToolchainError ? error.message : "UE Viewer sound export failed.",
        };
      }
    });
    for (const result of results) {
      if (result.source) audioSources.set(result.entry.file, result.source);
      else failed.push({ package: result.entry.package, reason: result.reason ?? "Sound export failed." });
    }
  }

  const psaFiles: PsaFile[] = [];
  if (legacyAnimationPackages.length > 0) {
    const animationRaw = join(staging, "animations");
    await mkdir(animationRaw, { recursive: true });
    log(`Exporting ${legacyAnimationPackages.length} standalone animation packages as ActorX PSA…`);
    const animationFailures = await mapWithConcurrency(legacyAnimationPackages, 1, async (entry) => {
      try {
        const run = await runUmodelExport(umodel.path, sourceDir, animationRaw, ["-psk", "-nooverwrite"], entry.selector, {
          timeoutMs: 1_800_000,
          maxOutputBytes: 32 * 1024 * 1024,
        });
        if (run.code === 0) return undefined;
        // UE Viewer prints its reason last; without it every failure reads the same.
        const diagnostic = `${run.stdout}\n${run.stderr}`.trim().split(/\r?\n/).filter((line) => line.trim()).at(-1)?.trim();
        return {
          package: entry.package,
          reason: `UE Viewer animation export exited ${run.code}.${diagnostic ? ` ${diagnostic.slice(0, 300)}` : ""}`,
        };
      } catch (error) {
        return {
          package: entry.package,
          reason: error instanceof ToolchainError ? error.message : "UE Viewer animation export failed.",
        };
      }
    });
    for (const failure of animationFailures) if (failure) failed.push(failure);
    const animationAssets = await indexExported(animationRaw);
    for (const [name, path] of animationAssets.psa) {
      // The legacy UE Viewer route exports flat, so a PSA names its package only by its basename. Two
      // legacy packages that share a basename are a precise ambiguity, never a first-match assignment.
      const resolved = resolveAnimationPackage(name);
      if ("ambiguous" in resolved) {
        failed.push({ package: name, reason: `The ActorX PSA ${name}.psa matches ${resolved.ambiguous.length} animation packages; refusing to assign one.` });
        continue;
      }
      const legacyPackage = "canonical" in resolved ? resolved.canonical : undefined;
      try {
        const parsed = parsePsa(await readFile(path));
        psaFiles.push({ ...parsed, embeddedGlbSource: true, ...(legacyPackage === undefined ? {} : { sequences: parsed.sequences.map((sequence) => ({ ...sequence, package: legacyPackage })) }) });
        if (parsed.hasScaleKeys) {
          warnings.push(
            `${name}.psa contains ActorX scale keys; translation and rotation were converted, while per-frame bone scale remains unsupported.`,
          );
        }
      } catch (error) {
        failed.push({
          package: legacyPackage ?? name,
          reason: `ActorX PSA conversion failed: ${error instanceof Error ? error.message : "unknown error"}`,
        });
      }
    }
    if (animationAssets.psa.size === 0 && animationFailures.every((entry) => entry === undefined)) {
      for (const entry of legacyAnimationPackages) {
        failed.push({
          package: entry.package,
          reason: "UE Viewer recognized animation content but produced no ActorX PSA output.",
        });
      }
    }
  }

  let uncookedConverter: ExternalTool | undefined;
  let uncookedGlbs = new Map<string, string>();
  let modernConverter: ExternalTool | undefined;
  let modernGlbs = new Map<string, string>();
  let modernMeshMetadata = new Map<string, ModernMeshMetadata>();
  let modernGroomPayloads = new Map<string, string[]>();
  /** The adapter's PRD-582 sidecars, by selector and cue name. */
  let modernGameplaySidecars = new Map<string, string>();
  let modernCueSidecars = new Map<string, CueSidecar>();
  /** Mesh packages whose basename another routed package shares, decoded on their own: entry file -> GLB (undefined: failed). */
  const isolatedMeshGlbs = new Map<string, string | undefined>();
  const isolatedMeshLodGlbs = new Map<string, Map<number, string>>();
  const isolatedMeshMetadata = new Map<string, ModernMeshMetadata | undefined>();
  /** Meshes UE Viewer exported after the modern converter failed on them. */
  const recoveredByUmodel = new Set<string>();
  /** Why a mesh the modern converter ran on still has no GLB, by package basename. */
  const modernMeshFailureReasons = new Map<string, string>();
  const modernSceneModelSources: {
    readonly entry: PackageClassification;
    readonly name: string;
    readonly glb: string;
    readonly assets: ExportedAssets;
  }[] = [];
  const sceneSources = join(staging, "scene-sources");
  const sceneSourcePaths = new Map<string, string>();
  const sceneSourcePathFor = (entry: PackageClassification): string =>
    assertContained(sceneSources, `${entry.package.slice(0, -extname(entry.package).length)}.scene-source.json`);
  if (uncookedMeshDescription.length > 0 || mapPackages.length > 0) {
    uncookedConverter = request.uncookedConverter ?? (await ensureUncookedConverter(environment, log));
    const uncookedRaw = join(staging, "uncooked");
    // Meshes and levels run as separate invocations. The Python tool parses every .umap under the
    // source tree while exporting scenes, so one level it cannot read (a UE5 package the header
    // check did not catch) must not take the meshes down with it.
    if (uncookedMeshDescription.length > 0) {
      const args = [sourceDir, "--export-dir", uncookedRaw, "--skip-textures"];
      if (request.onlyPackages?.length === 1 && request.onlyPackages[0]) {
        args.push("--filter", request.onlyPackages[0]);
      }
      log(`Decoding ${uncookedMeshDescription.length} uncooked MeshDescription package${uncookedMeshDescription.length === 1 ? "" : "s"}…`);
      const converted = await runBounded(uncookedConverter.path, args, {
        timeoutMs: 1_800_000,
        maxOutputBytes: 64 * 1024 * 1024,
      });
      if (converted.code !== 0) {
        throw new ToolchainError(
          "UNREAL_TOOL_FAILED",
          `The uncooked MeshDescription converter exited ${converted.code}; no partial output was promoted.`,
        );
      }
      uncookedGlbs = await indexGlbs(uncookedRaw);
      // The converter writes Meshes/<name>.glb, so two packages that share a name leave one GLB for both. Each
      // such package is decoded again on its own, from an input tree that holds only it.
      const duplicates = sharedBasenames(uncookedMeshDescription.map(({ entry }) => entry));
      await mapWithConcurrency(duplicates, 1, async (entry, index) => {
        const isolated = join(staging, "uncooked-duplicates", String(index).padStart(5, "0"));
        const input = join(isolated, "input");
        const linked = join(input, entry.package);
        await mkdir(dirname(linked), { recursive: true });
        await symlink(entry.file, linked);
        const out = join(isolated, "out");
        const run = await runBounded(uncookedConverter!.path, [input, "--export-dir", out, "--skip-textures"], {
          timeoutMs: 1_800_000,
          maxOutputBytes: 64 * 1024 * 1024,
        });
        const glb = run.code === 0 ? (await indexGlbs(out)).get(basename(entry.package, extname(entry.package))) : undefined;
        if (glb) isolatedMeshGlbs.set(entry.file, glb);
        else isolatedMeshGlbs.set(entry.file, undefined);
      });
      warnings.push(
        `Decoded ${uncookedMeshDescription.length} requested uncooked UE4 MeshDescription GLB${uncookedMeshDescription.length === 1 ? "" : "s"} without Unreal Engine; UE Viewer supplied their source textures and material metadata.`,
      );
    }
    if (mapPackages.length > 0) {
      const args = [sourceDir, "--export-dir", uncookedRaw, "--skip-export", "--scene-json-dir", sceneSources];
      log(`Decoding ${mapPackages.length} Unreal level${mapPackages.length === 1 ? "" : "s"}…`);
      const converted = await runBounded(uncookedConverter.path, args, {
        timeoutMs: 1_800_000,
        maxOutputBytes: 64 * 1024 * 1024,
      });
      if (converted.code === 0) {
        for (const entry of mapPackages) {
          sceneSourcePaths.set(entry.file, join(sceneSources, `${basename(entry.package, extname(entry.package))}.scene-source.json`));
        }
      } else {
        const detail = `${converted.stderr}\n${converted.stdout}`
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .pop();
        const reason = `The uncooked scene converter exited ${converted.code}${detail ? `: ${detail.slice(0, 160)}` : ""}`;
        warnings.push(
          `Scene reconstruction failed (${reason}); ${mapPackages.length} level${mapPackages.length === 1 ? "" : "s"} skipped.`,
        );
        for (const entry of mapPackages) failed.push({ package: entry.package, reason: `Scene reconstruction failed: ${reason}` });
      }
    }
  }
  const uncookedNames = new Set(uncookedMeshDescription.map((entry) => basename(entry.package, extname(entry.package))));
  const modernAssetCount = converterInputCount;
  if (modernAssetCount > 0) {
    modernConverter = request.modernConverter ?? (await ensureModernConverter(environment, log));
    const modernRaw = join(staging, "modern");
    const args: string[] = [];
    if (request.onlyPackages?.length === 1 && request.onlyPackages[0]) {
      args.push("--filter", request.onlyPackages[0]);
    }
    if (lodsArg) args.push("--lods", lodsArg);
    log(`Decoding ${modernAssetCount} modern UE5 asset package${modernAssetCount === 1 ? "" : "s"}…`);
    const converted = await runModernConverter(modernConverter.path, sourceDir, modernRaw, args, {
      timeoutMs: 1_800_000,
      maxOutputBytes: 64 * 1024 * 1024,
    }, formatProfile);
    if (converted.code !== 0) {
      // A static mesh old enough for UE Viewer never needed the modern converter, so one
      // converter crash must not take a mesh UE Viewer can read down with it. That fallback is only
      // honest when it covers everything: recovering part of the request would drop the rest
      // silently, so anything UE Viewer cannot supply reports the converter's own diagnostic.
      const retryable = modernPackages.filter(
        ({ entry, legacyFileVersion, fileVersionUE4 }) =>
          (entry.meshKind === "static" && uncookedMeshRoute("static", fileVersionUE4) === "umodel") ||
          (entry.meshKind === "skeletal" && umodelCanRetry(entry.meshKind, legacyFileVersion)),
      );
      const retried = await mapWithConcurrency(retryable, 1, async ({ entry }) => ({
        entry,
        reason: await exportMeshWithUmodel(entry, raw),
      }));
      const incomplete = retried.find((result) => result.reason !== undefined);
      if (retryable.length !== converterInputCount || incomplete) {
        throw new ToolchainError(
          "UNREAL_TOOL_FAILED",
          `The modern UE5 asset converter exited ${converted.code}; no partial output was promoted. ${describeModernFailure(converted.stderr, converterInputPackages)}`,
        );
      }
      for (const result of retried) {
        recoveredByUmodel.add(basename(result.entry.package, extname(result.entry.package)));
      }
      assets = mergeExported(assets, await indexExported(raw));
      warnings.push(
        `The modern UE5 asset converter exited ${converted.code}; UE Viewer decoded ${recoveredByUmodel.size} mesh package${recoveredByUmodel.size === 1 ? "" : "s"} it could read itself.`,
      );
    } else {
      modernGlbs = await indexGlbs(modernRaw);
      modernMeshMetadata = await indexMeshMetadata(modernRaw);
      modernGroomPayloads = await indexGroomPayloads(modernRaw);
      modernGameplaySidecars = await indexGameplaySidecars(modernRaw);
      modernCueSidecars = await indexCueSidecars(modernRaw);
      assets = mergeExported(assets, await indexExported(modernRaw));
      // Same-named mesh packages share Meshes/<name>.glb in one run; each is decoded again on its own, filtered by
      // its relative path.
      const duplicates = sharedBasenames(modernPackages.filter(({ entry }) => entry.meshKind !== undefined).map(({ entry }) => entry));
      await mapWithConcurrency(duplicates, 1, async (entry, index) => {
        const isolated = join(staging, "modern-duplicates", String(index).padStart(5, "0"));
        await mkdir(dirname(isolated), { recursive: true });
        const isolatedArgs = ["--filter", entry.selector];
        if (lodsArg) isolatedArgs.push("--lods", lodsArg);
        const run = await runModernConverter(modernConverter!.path, sourceDir, isolated, isolatedArgs, {
          timeoutMs: 1_800_000,
          maxOutputBytes: 64 * 1024 * 1024,
        }, formatProfile);
        const name = basename(entry.package, extname(entry.package));
        const glbs = run.code === 0 ? await indexGlbs(isolated) : new Map<string, string>();
        const glb = glbs.get(name);
        isolatedMeshGlbs.set(entry.file, glb);
        isolatedMeshLodGlbs.set(entry.file, indexMeshLodGlbs(glbs, name));
        isolatedMeshMetadata.set(entry.file, run.code === 0 ? await readConverterMeshMetadata(join(isolated, "Meshes", `${name}.metadata.json`)) : undefined);
      });
      // Only a package decoded for its geometry earns this warning; a metadata-only package writes a
      // sidecar and no GLB, so UE Viewer is still the route that rendered it.
      if (modernPackages.length > 0) {
        warnings.push(
          `Decoded ${modernPackages.length} requested modern UE5 asset package${modernPackages.length === 1 ? "" : "s"} without Unreal Engine.`,
        );
      }
      // The converter exits zero when it wrote other packages, so a mesh it could not read is
      // only visible as a missing GLB. Name its cause, and give UE Viewer the chance to read it.
      const converterCauses = parseModernMeshFailures(converted.stderr);
      const missingMeshes = modernPackages.filter(
        ({ entry }) => entry.meshKind !== undefined && !modernGlbs.has(basename(entry.package, extname(entry.package))),
      );
      for (const { entry, legacyFileVersion } of missingMeshes) {
        const name = basename(entry.package, extname(entry.package));
        const cause = converterCauses.get(name);
        if (!umodelCanRetry(entry.meshKind, legacyFileVersion)) {
          if (cause) modernMeshFailureReasons.set(name, cause);
          continue;
        }
        const retried = await exportMeshWithUmodel(entry, raw);
        if (retried === undefined && (await indexExported(raw)).gltf.has(name)) {
          recoveredByUmodel.add(name);
        } else {
          modernMeshFailureReasons.set(
            name,
            [cause, `UE Viewer retry: ${retried ?? "it wrote no glTF"}`].filter(Boolean).join("; "),
          );
        }
      }
      if (recoveredByUmodel.size > 0) {
        assets = mergeExported(assets, await indexExported(raw));
        warnings.push(
          `The modern UE5 asset converter wrote no GLB for ${recoveredByUmodel.size} mesh package${recoveredByUmodel.size === 1 ? "" : "s"}; UE Viewer decoded ${recoveredByUmodel.size === 1 ? "it" : "them"} instead.`,
        );
      }
    }
  }
  // PRD-583: UE5 clips and every blend space, aim offset, montage and composite come from the pinned
  // CUE4Parse adapter's animation route. UE5 clips join `psaFiles`, so the existing skeletal attach
  // binds them to the matching GLB; the logic assets become normalized JSON descriptors.
  const animationDescriptors: RawAnimationAsset[] = [];
  if (modernAnimationPackages.length > 0) {
    modernConverter ??= request.modernConverter ?? (await ensureModernConverter(environment, log));
    const modernAnimationRaw = join(staging, "modern-animations");
    await mkdir(modernAnimationRaw, { recursive: true });
    log(`Decoding ${modernAnimationPackages.length} animation package${modernAnimationPackages.length === 1 ? "" : "s"} with the modern converter…`);
    const converted = await runModernConverter(
      modernConverter.path,
      sourceDir,
      modernAnimationRaw,
      ["--animations"],
      { timeoutMs: 1_800_000, maxOutputBytes: 64 * 1024 * 1024 },
      formatProfile,
    );
    if (converted.code !== 0) {
      const cause = modernConverterFailureCause(converted);
      for (const entry of modernAnimationPackages) {
        failed.push({ package: entry.package, reason: `The modern animation converter exited ${converted.code}${cause ? `: ${cause}` : "."}` });
      }
      warnings.push(`The modern animation converter exited ${converted.code}; no animation was decoded.`);
    } else {
      const produced = new Set<string>();
      const animationRoot = join(modernAnimationRaw, "Animation");
      const files = await listFiles(animationRoot).catch(() => []);
      const relativeArtifact = (path: string): string => relative(animationRoot, path).split(sep).join("/");
      // Resolve an artifact's package to its exact source entry and record the entry as produced.
      // Two source packages that share a basename are a precise ambiguity, never a last-write or
      // first-match fallback; a canonical artifact path never falls back to a same-basename entry.
      const sourcePackageFor = (reference: string, label: string): string | undefined => {
        const resolved = resolveAnimationPackage(reference);
        if ("ambiguous" in resolved) {
          failed.push({ package: reference.startsWith("/") ? canonicalPackagePath(reference) : reference, reason: `The animation artifact ${label} names ${reference}, which matches ${resolved.ambiguous.length} source packages; refusing to pick one.` });
          return undefined;
        }
        if ("missing" in resolved) {
          failed.push({ package: reference.startsWith("/") ? resolved.missing : reference, reason: `The animation artifact ${label} names ${reference}, which no source animation package in this import matches.` });
          return undefined;
        }
        produced.add(resolved.entry.toLowerCase());
        return resolved.canonical;
      };
      // The canonical identity to report a malformed artifact under, from its package provenance.
      const reportIdentity = (reference: string): string => {
        const resolved = resolveAnimationPackage(reference);
        return "canonical" in resolved ? resolved.canonical : reference;
      };
      // Descriptors are read first, so a PSA can inherit its clip's exact skeleton provenance.
      const clipDescriptors = new Map<string, RawAnimationAsset>();
      for (const file of files) {
        if (!file.path.toLowerCase().endsWith(".json")) continue;
        const artifactPackage = animationArtifactPackage(relativeArtifact(file.path));
        const stem = basename(file.path).replace(/\.json$/i, "").replace(/\.clip$/i, "");
        try {
          const parsed = parseAnimationDescriptor(JSON.parse(await readFile(file.path, "utf8")) as unknown);
          if (!parsed.descriptor) {
            // Valid JSON of the wrong shape is a converter defect, reported for its package rather
            // than silently dropped by buildAnimationLogic's unknown-kind guard.
            failed.push({ package: artifactPackage ?? reportIdentity(stem), reason: `The animation descriptor ${basename(file.path)} is not a threenative-unreal-animation descriptor: ${parsed.reason}.` });
            continue;
          }
          const declared = canonicalPackagePath(parsed.descriptor.package ?? "");
          // The artifact's directory is its provenance; a descriptor that declares a different
          // package is refused, never silently overwritten with the directory's package.
          if (artifactPackage !== undefined && declared.length > 0 && declared.toLowerCase() !== artifactPackage.toLowerCase()) {
            failed.push({ package: declared, reason: `The animation descriptor ${basename(file.path)} declares package ${declared} but was written under ${artifactPackage}; refusing the mismatch.` });
            continue;
          }
          const identity = artifactPackage ?? (declared.length > 0 ? declared : stem);
          const source = sourcePackageFor(identity, basename(file.path));
          if (source === undefined) continue;
          const descriptor = artifactPackage === undefined && declared.length === 0 ? { ...parsed.descriptor, package: source } : parsed.descriptor;
          const descriptorPackage = canonicalPackagePath(descriptor.package ?? source);
          if (descriptor.kind === "clip") {
            clipDescriptors.set(`${descriptorPackage.toLowerCase()}\0${(descriptor.name ?? "").toLowerCase()}`, descriptor);
          }
          animationDescriptors.push(descriptor);
        } catch {
          failed.push({ package: artifactPackage ?? reportIdentity(stem), reason: `The animation descriptor ${basename(file.path)} is not valid JSON; the package produced no usable animation.` });
        }
      }
      for (const file of files) {
        if (!file.path.toLowerCase().endsWith(".psa")) continue;
        const artifactPackage = animationArtifactPackage(relativeArtifact(file.path));
        const stem = basename(file.path).replace(/\.psa$/i, "");
        const reference = artifactPackage ?? stem;
        try {
          const parsed = parsePsa(await readFile(file.path));
          const source = sourcePackageFor(reference, basename(file.path));
          if (source === undefined) continue;
          const packagePath = source;
          const clip = clipDescriptors.get(`${canonicalPackagePath(packagePath).toLowerCase()}\0${stem.toLowerCase()}`);
          const skeleton = clip?.skeleton ?? undefined;
          psaFiles.push({
            ...parsed,
            sequences: parsed.sequences.map((sequence) => ({ ...sequence, package: packagePath, ...(skeleton === undefined ? {} : { skeleton }) })),
          });
          if (parsed.hasScaleKeys) warnings.push(`${stem}.psa carries ActorX scale keys; per-frame bone scale remains unsupported.`);
        } catch (error) {
          failed.push({ package: artifactPackage ?? reportIdentity(stem), reason: `ActorX PSA conversion failed: ${error instanceof Error ? error.message : "unknown error"}` });
        }
      }
      const reported = parseModernAnimationFailures(converted.stderr);
      for (const [name, reason] of reported) {
        const resolved = resolveAnimationPackage(name);
        const reportPackage = "canonical" in resolved ? resolved.canonical : name;
        if ("entry" in resolved) produced.add(resolved.entry.toLowerCase());
        failed.push({ package: reportPackage, reason });
      }
      // A package the converter was asked for but wrote nothing for is reported, not left silent.
      for (const entry of modernAnimationPackages) {
        const stem = basename(entry.package, extname(entry.package));
        if (produced.has(entry.package.toLowerCase()) || reported.has(stem)) continue;
        failed.push({ package: entry.package, reason: "The modern animation converter reported success but wrote no clip or descriptor for this package." });
      }
      warnings.push(`Decoded ${modernAnimationPackages.length} animation package${modernAnimationPackages.length === 1 ? "" : "s"} with the modern converter.`);
    }
  }
  // Every clip reference is resolved later, after the skeletal GLBs exist: a PSA that no compatible
  // mesh accepted is reported then, never resolved against a parsed file that produced no glTF animation.
  if (modernTexturePackages.length > 0) {
    modernConverter ??= request.modernConverter ?? (await ensureModernConverter(environment, log));
    const modernTextureRoot = join(staging, "modern-textures");
    await mkdir(modernTextureRoot, { recursive: true });
    log(`Decoding ${modernTexturePackages.length} modern UE5 texture package${modernTexturePackages.length === 1 ? "" : "s"}…`);
    // The converter writes every texture to Textures/<name>.png, so one run holding two packages
    // that share a basename leaves both pointing at whichever was exported last. Isolated
    // directories and a relative-path filter are the only way each entry gets its own pixels.
    const results = await mapWithConcurrency(modernTexturePackages, Math.min(4, concurrency), async (entry, index) => {
      const name = basename(entry.package, extname(entry.package));
      const isolated = join(modernTextureRoot, String(index).padStart(5, "0"));
      await mkdir(isolated, { recursive: true });
      const converted = await runModernConverter(
        modernConverter!.path,
        sourceDir,
        isolated,
        ["--filter", entry.selector],
        { timeoutMs: 1_800_000, maxOutputBytes: 32 * 1024 * 1024 },
        formatProfile,
      );
      // The raw route answers one failure: the converter could not encode this texture as a PNG. That is its own "no decodable
      // pixel data" for this package, or an exit with no PNG at all. Any other failure is reported as it is, without a retry.
      const rawRoute = (pngFailure: string): Promise<RawFallback> =>
        rgba16fFallback(entry, join(modernTextureRoot, `${String(index).padStart(5, "0")}-rgba16f`), pngFailure, (converterOutput) =>
          runModernConverter(modernConverter!.path, sourceDir, converterOutput, ["--data-texture", entry.selector], {
            timeoutMs: 1_800_000,
            maxOutputBytes: 32 * 1024 * 1024,
          }, formatProfile),
        );
      if (converted.code !== 0) {
        const cause = modernConverterFailureCause(converted);
        const reason = `The modern UE5 texture converter exited ${converted.code}${cause ? `: ${cause}` : "."}`;
        return isRgba16fPngFailure(cause, name) ? await rawRoute(reason) : { entry, reason };
      }
      const exported = await indexExported(isolated);
      const source = exported.png.get(name);
      if (!source) return await rawRoute("The modern UE5 texture converter produced no PNG for this package.");
      const propsPath = exported.props.get(name);
      const properties = propsPath === undefined ? undefined : readMaterialSidecar(propsPath);
      return { entry, source, exported, ...(properties === undefined ? {} : { properties }) };
    });
    for (const result of results) {
      if ("exported" in result) {
        // Material texture bindings resolve by name, so the isolated exports still feed the
        // shared index exactly as the batched run used to.
        assets = mergeExported(assets, result.exported);
        textureSources.set(result.entry.file, result.source);
        standaloneBySource.set(result.entry.file, result.properties === undefined ? { path: result.source } : { path: result.source, properties: result.properties });
      } else if ("dataTexture" in result) {
        dataTextureSources.set(result.entry.file, result.dataTexture);
      } else {
        failed.push({ package: result.entry.package, reason: result.reason ?? "Modern texture conversion failed." });
      }
    }
    warnings.push(
      `Decoded ${modernTexturePackages.length} requested modern UE5 texture package${modernTexturePackages.length === 1 ? "" : "s"} without Unreal Engine.`,
    );
  }
  if (modernMapPackages.length > 0) {
    modernConverter ??= request.modernConverter ?? (await ensureModernConverter(environment, log));
    const mapRoot = join(staging, "modern-scenes");
    await mkdir(mapRoot, { recursive: true });
    await mkdir(sceneSources, { recursive: true });
    log(`Decoding ${modernMapPackages.length} modern Unreal level${modernMapPackages.length === 1 ? "" : "s"}…`);
    const results = await mapWithConcurrency(modernMapPackages, Math.min(2, concurrency), async (entry, index) => {
      const name = basename(entry.package, extname(entry.package));
      const isolated = join(mapRoot, String(index).padStart(5, "0"));
      await mkdir(isolated, { recursive: true });
      const converted = await runModernConverter(
        modernConverter!.path,
        sourceDir,
        isolated,
        ["--filter", entry.selector],
        { timeoutMs: 1_800_000, maxOutputBytes: 64 * 1024 * 1024 },
        formatProfile,
      );
      if (converted.code !== 0) return { entry, spriteDescriptors: [] as string[], modelSources: [] as { name: string; glb: string }[], reason: `The modern level converter exited ${converted.code}.` };
      const emitted = await listFiles(isolated);
      const scene = emitted.find((file) => basename(file.path).toLowerCase() === `${name}.scene-source.json`.toLowerCase())?.path;
      const spriteDescriptors = emitted.filter((file) => file.path.toLowerCase().endsWith(".sprite.json")).map((file) => file.path);
      const glbs = await indexGlbs(isolated);
      const modelSources = [...glbs].map(([modelName, glb]) => ({ name: modelName, glb }));
      const exported = await indexExported(isolated);
      return scene ? { entry, scene, spriteDescriptors, modelSources, exported } : { entry, spriteDescriptors, modelSources, exported, reason: "The modern level converter produced no scene descriptor." };
    });
    for (const result of results) {
      for (const descriptor of result.spriteDescriptors) paperSpriteSources.push({ entry: result.entry, descriptor });
      if (result.exported) {
        for (const model of result.modelSources) modernSceneModelSources.push({ entry: result.entry, ...model, assets: result.exported });
      }
      if (result.scene) {
        const target = sceneSourcePathFor(result.entry);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, await readFile(result.scene));
        sceneSourcePaths.set(result.entry.file, target);
      }
      else failed.push({ package: result.entry.package, reason: result.reason ?? "Modern level conversion failed." });
    }
    warnings.push(`Decoded ${modernMapPackages.length} modern Unreal level${modernMapPackages.length === 1 ? "" : "s"} without Unreal Engine.`);
  }
  if (modernPrefabPackages.length > 0) {
    modernConverter ??= request.modernConverter ?? (await ensureModernConverter(environment, log));
    const prefabRoot = join(staging, "modern-prefabs");
    await mkdir(prefabRoot, { recursive: true });
    await mkdir(sceneSources, { recursive: true });
    log(`Decoding ${modernPrefabPackages.length} serialized Blueprint prefab${modernPrefabPackages.length === 1 ? "" : "s"}…`);
    const results = await mapWithConcurrency(modernPrefabPackages, Math.min(2, concurrency), async (entry, index) => {
      const name = basename(entry.package, extname(entry.package));
      const isolated = join(prefabRoot, String(index).padStart(5, "0"));
      const converted = await runModernConverter(
        modernConverter!.path,
        sourceDir,
        isolated,
        ["--filter", entry.selector],
        { timeoutMs: 1_800_000, maxOutputBytes: 64 * 1024 * 1024 },
        formatProfile,
      );
      // A logic-only Blueprint (event graph, no mesh or light components) converts to nothing;
      // the converter says so explicitly, and that is content with nothing to place, not a failure.
      const empty = converted.code !== 0 && /No StaticMesh, SkeletalMesh/.test(converted.stderr);
      if (converted.code !== 0) return { entry, empty, modelSources: [] as { name: string; glb: string }[], reason: `The Blueprint prefab converter exited ${converted.code}.` };
      const emitted = await listFiles(isolated);
      const scene = emitted.find((file) => basename(file.path).toLowerCase() === `${name}.prefab-source.json`.toLowerCase())?.path;
      const glbs = await indexGlbs(isolated);
      const modelSources = [...glbs].map(([modelName, glb]) => ({ name: modelName, glb }));
      const exported = await indexExported(isolated);
      return scene ? { entry, scene, modelSources, exported } : { entry, modelSources, exported, reason: "The Blueprint converter produced no prefab descriptor." };
    });
    for (const result of results) {
      if (result.exported) {
        for (const model of result.modelSources) modernSceneModelSources.push({ entry: result.entry, ...model, assets: result.exported });
      }
      if (result.scene) {
        const target = sceneSourcePathFor(result.entry);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, await readFile(result.scene));
        sceneSourcePaths.set(result.entry.file, target);
      }
      else if ("empty" in result && result.empty) skipped.push({ package: result.entry.package, reason: "unsupported Unreal-only content: Blueprint class with no mesh or light components" });
      else failed.push({ package: result.entry.package, reason: result.reason ?? "Blueprint prefab conversion failed." });
    }
    warnings.push(`Decoded ${modernPrefabPackages.length} serialized Blueprint prefab${modernPrefabPackages.length === 1 ? "" : "s"} without executing Unreal bytecode.`);
  }
  const modernMaterialCandidates = [...new Map(
    [...modernMaterialPackages, ...materialFallbackPackages].map((entry) => [entry.file, entry]),
  ).values()];
  if (modernMaterialCandidates.length > 0) {
    modernConverter ??= request.modernConverter ?? (await ensureModernConverter(environment, log));
    const materialRoot = join(staging, "modern-materials");
    await mkdir(materialRoot, { recursive: true });
    log(`Decoding ${modernMaterialCandidates.length} modern/fallback Material package${modernMaterialCandidates.length === 1 ? "" : "s"}…`);
    const results = await mapWithConcurrency(modernMaterialCandidates, Math.min(4, concurrency), async (entry, index) => {
      const name = basename(entry.package, extname(entry.package));
      const isolated = join(materialRoot, String(index).padStart(5, "0"));
      await mkdir(isolated, { recursive: true });
      const converted = await runModernConverter(
        modernConverter!.path,
        sourceDir,
        isolated,
        ["--filter", entry.selector],
        { timeoutMs: 1_800_000, maxOutputBytes: 32 * 1024 * 1024 },
        formatProfile,
      );
      if (converted.code !== 0) return { entry, reason: `The modern Material converter exited ${converted.code}.` };
      const exported = await indexExported(isolated);
      return exported.mat.has(name) || exported.props.has(name)
        ? { entry, exported }
        : { entry, empty: true as const };
    });
    for (const result of results) {
      if ("exported" in result) {
        materialAssetsByFile.set(result.entry.file, result.exported);
        const name = basename(result.entry.package, extname(result.entry.package));
        if (materialNameCounts.get(name) === 1) assets = mergeExported(assets, result.exported);
      } else if ("empty" in result && result.empty) {
        // Both exporters ran and neither supplied a sidecar for this package. Promote the original
        // isolated UE Viewer export as-is: it carries no sidecar named after the package, so
        // resolveMaterial honestly reports resolved:false and falls back to a named or neutral
        // swatch rather than claiming a decoded parent.
        const prior = legacyEmptyMaterialExports.get(result.entry.file);
        if (prior) {
          const name = basename(result.entry.package, extname(result.entry.package));
          materialAssetsByFile.set(result.entry.file, prior);
          warnings.push(
            `Both the modern converter and UE Viewer supplied no PBR metadata for ${name}; it is kept as a named or neutral reusable fallback without a decoded parent.`,
          );
        } else {
          failed.push({
            package: result.entry.package,
            reason: "The modern Material converter produced no metadata and UE Viewer had no successful export for this package.",
          });
        }
      } else {
        failed.push({ package: result.entry.package, reason: result.reason ?? "Modern Material conversion failed." });
      }
    }
    warnings.push(`Decoded ${modernMaterialCandidates.length} modern or UE Viewer-incompatible Unreal Material package${modernMaterialCandidates.length === 1 ? "" : "s"} without Unreal Engine.`);
  }
  if (modernSoundPackages.length > 0) {
    modernConverter ??= request.modernConverter ?? (await ensureModernConverter(environment, log));
    const modernAudioRoot = join(staging, "modern-audio");
    await mkdir(modernAudioRoot, { recursive: true });
    log(`Decoding ${modernSoundPackages.length} modern UE5 SoundWave package${modernSoundPackages.length === 1 ? "" : "s"}…`);
    const results = await mapWithConcurrency(modernSoundPackages, Math.min(4, concurrency), async (entry, index) => {
      const name = basename(entry.package, extname(entry.package));
      const isolated = join(modernAudioRoot, String(index).padStart(5, "0"));
      const converted = await runModernConverter(
        modernConverter!.path,
        sourceDir,
        isolated,
        ["--filter", entry.selector],
        { timeoutMs: 1_800_000, maxOutputBytes: 32 * 1024 * 1024 },
        formatProfile,
      );
      if (converted.code !== 0) return { entry, reason: `The modern UE5 sound converter exited ${converted.code}.` };
      const exported = await indexExported(isolated);
      const source = exported.audio.get(name);
      return source
        ? { entry, source }
        : { entry, reason: "The modern UE5 sound converter produced no web-decodable audio file." };
    });
    for (const result of results) {
      if (result.source) audioSources.set(result.entry.file, result.source);
      else failed.push({ package: result.entry.package, reason: result.reason ?? "Modern sound conversion failed." });
    }
    warnings.push(
      `Decoded ${modernSoundPackages.length} requested modern UE5 SoundWave package${modernSoundPackages.length === 1 ? "" : "s"} without Unreal Engine.`,
    );
  }
  if (cubemapPackages.length > 0) {
    modernConverter ??= request.modernConverter ?? (await ensureModernConverter(environment, log));
    const cubemapRoot = join(staging, "cubemaps");
    await mkdir(cubemapRoot, { recursive: true });
    log(`Decoding ${cubemapPackages.length} TextureCube package${cubemapPackages.length === 1 ? "" : "s"} to equirectangular environment maps…`);
    // Isolate each package: Unreal permits duplicate object names in separate content paths, while
    // the converter names its image after the object. A shared directory would silently collide.
    const results = await mapWithConcurrency(cubemapPackages, Math.min(4, concurrency), async (entry, index) => {
      const name = basename(entry.package, extname(entry.package));
      const isolated = join(cubemapRoot, String(index).padStart(5, "0"));
      await mkdir(isolated, { recursive: true });
      const converted = await runModernConverter(
        modernConverter!.path,
        sourceDir,
        isolated,
        ["--filter", entry.selector],
        { timeoutMs: 1_800_000, maxOutputBytes: 32 * 1024 * 1024 },
        formatProfile,
      );
      if (converted.code !== 0) return { entry, reason: `The TextureCube converter exited ${converted.code}.` };
      const source = (await listFiles(isolated)).find((file) =>
        basename(file.path, extname(file.path)).toLowerCase() === name.toLowerCase() &&
          [".png", ".hdr"].includes(extname(file.path).toLowerCase()),
      )?.path;
      return source
        ? { entry, source }
        : { entry, reason: "The TextureCube converter produced no equirectangular PNG." };
    });
    for (const result of results) {
      if (result.source) cubemapSources.set(result.entry.file, result.source);
      else failed.push({ package: result.entry.package, reason: result.reason ?? "TextureCube conversion failed." });
    }
    warnings.push(
      `Decoded ${cubemapPackages.length} requested TextureCube package${cubemapPackages.length === 1 ? "" : "s"} to Three.js equirectangular environment map${cubemapPackages.length === 1 ? "" : "s"} without Unreal Engine.`,
    );
  }
  if (dataPackages.length > 0) {
    modernConverter ??= request.modernConverter ?? (await ensureModernConverter(environment, log));
    const dataRoot = join(staging, "data-assets");
    await mkdir(dataRoot, { recursive: true });
    log(`Decoding ${dataPackages.length} structured-data package${dataPackages.length === 1 ? "" : "s"} to JSON…`);
    const results = await mapWithConcurrency(dataPackages, Math.min(4, concurrency), async (entry, index) => {
      const name = basename(entry.package, extname(entry.package));
      const isolated = join(dataRoot, String(index).padStart(5, "0"));
      await mkdir(isolated, { recursive: true });
      const converted = await runModernConverter(
        modernConverter!.path,
        sourceDir,
        isolated,
        ["--filter", entry.selector],
        { timeoutMs: 1_800_000, maxOutputBytes: 32 * 1024 * 1024 },
        formatProfile,
      );
      if (converted.code !== 0) {
        const diagnostic = converted.stderr.trim().split(/\r?\n/).find((line) => /exception:|\.usmap/i.test(line));
        return { entry, reason: `The structured-data converter exited ${converted.code}.${diagnostic ? ` ${diagnostic.trim()}` : ""}` };
      }
      const source = (await listFiles(isolated)).find((file) =>
        basename(file.path).toLowerCase() === `${name}.json`.toLowerCase(),
      )?.path;
      return source
        ? { entry, source }
        : { entry, reason: "The structured-data converter produced no JSON." };
    });
    for (const result of results) {
      if (result.source) dataSources.set(result.entry.file, result.source);
      else failed.push({ package: result.entry.package, reason: result.reason ?? "Structured-data conversion failed." });
    }
    warnings.push(
      `Decoded ${dataPackages.length} requested Unreal structured-data package${dataPackages.length === 1 ? "" : "s"} to reusable JSON without Unreal Engine.`,
    );
  }
  if (textureStackPackages.length > 0) {
    modernConverter ??= request.modernConverter ?? (await ensureModernConverter(environment, log));
    const stackRoot = join(staging, "texture-stacks");
    await mkdir(stackRoot, { recursive: true });
    log(`Decoding ${textureStackPackages.length} multidimensional texture package${textureStackPackages.length === 1 ? "" : "s"}…`);
    const results = await mapWithConcurrency(textureStackPackages, Math.min(4, concurrency), async (entry, index) => {
      const name = basename(entry.package, extname(entry.package));
      const isolated = join(stackRoot, String(index).padStart(5, "0"));
      await mkdir(isolated, { recursive: true });
      const converted = await runModernConverter(
        modernConverter!.path,
        sourceDir,
        isolated,
        ["--filter", entry.selector],
        { timeoutMs: 1_800_000, maxOutputBytes: 32 * 1024 * 1024 },
        formatProfile,
      );
      if (converted.code !== 0) {
        const diagnostic = converted.stderr.trim().split(/\r?\n/).find((line) => /exception:|\.usmap/i.test(line));
        return { entry, reason: `The multidimensional texture converter exited ${converted.code}.${diagnostic ? ` ${diagnostic.trim()}` : ""}` };
      }
      const descriptor = (await listFiles(isolated)).find((file) =>
        basename(file.path).toLowerCase() === `${name}.texture.json`.toLowerCase(),
      )?.path;
      return descriptor
        ? { entry, descriptor }
        : { entry, reason: "The multidimensional texture converter produced no descriptor." };
    });
    for (const result of results) {
      if (result.descriptor) textureStackSources.set(result.entry.file, result.descriptor);
      else failed.push({ package: result.entry.package, reason: result.reason ?? "Multidimensional texture conversion failed." });
    }
    warnings.push(
      `Decoded ${textureStackPackages.length} requested multidimensional texture package${textureStackPackages.length === 1 ? "" : "s"} without Unreal Engine.`,
    );
  }
  if (offlineFontPackages.length > 0) {
    modernConverter ??= request.modernConverter ?? (await ensureModernConverter(environment, log));
    const fontRoot = join(staging, "offline-fonts");
    await mkdir(fontRoot, { recursive: true });
    log(`Decoding ${offlineFontPackages.length} offline bitmap font package${offlineFontPackages.length === 1 ? "" : "s"}…`);
    const results = await mapWithConcurrency(offlineFontPackages, Math.min(4, concurrency), async (entry, index) => {
      const name = basename(entry.package, extname(entry.package));
      const isolated = join(fontRoot, String(index).padStart(5, "0"));
      await mkdir(isolated, { recursive: true });
      const converted = await runModernConverter(
        modernConverter!.path,
        sourceDir,
        isolated,
        ["--filter", entry.selector],
        { timeoutMs: 1_800_000, maxOutputBytes: 32 * 1024 * 1024 },
        formatProfile,
      );
      if (converted.code !== 0) return { entry, reason: `The offline font converter exited ${converted.code}.` };
      const descriptor = (await listFiles(isolated)).find((file) =>
        basename(file.path).toLowerCase() === `${name}.font.json`.toLowerCase(),
      )?.path;
      return descriptor ? { entry, descriptor } : { entry, reason: "The offline Font converter produced no atlas descriptor." };
    });
    for (const result of results) {
      if (result.descriptor) offlineFontSources.set(result.entry.file, result.descriptor);
    }
    warnings.push(`Decoded ${offlineFontPackages.length} offline Unreal font package${offlineFontPackages.length === 1 ? "" : "s"} without Unreal Engine.`);
  }
  if (paperPackages.length > 0) {
    modernConverter ??= request.modernConverter ?? (await ensureModernConverter(environment, log));
    const paperRoot = join(staging, "paper2d");
    await mkdir(paperRoot, { recursive: true });
    log(`Decoding ${paperPackages.length} Paper2D asset package${paperPackages.length === 1 ? "" : "s"}…`);
    const results = await mapWithConcurrency(paperPackages, Math.min(4, concurrency), async (entry, index) => {
      const name = basename(entry.package, extname(entry.package));
      const isolated = join(paperRoot, String(index).padStart(5, "0"));
      await mkdir(isolated, { recursive: true });
      const converted = await runModernConverter(
        modernConverter!.path,
        sourceDir,
        isolated,
        ["--filter", entry.selector],
        { timeoutMs: 1_800_000, maxOutputBytes: 32 * 1024 * 1024 },
        formatProfile,
      );
      if (converted.code !== 0) {
        const diagnostic = converted.stderr.trim().split(/\r?\n/).find((line) => /exception:|\.usmap/i.test(line));
        return { entry, spriteDescriptors: [] as string[], reason: `The Paper2D converter exited ${converted.code}.${diagnostic ? ` ${diagnostic.trim()}` : ""}` };
      }
      const emitted = await listFiles(isolated);
      const spriteDescriptors = emitted.filter((file) => file.path.toLowerCase().endsWith(".sprite.json")).map((file) => file.path);
      const flipbookDescriptor = emitted.find((file) => basename(file.path).toLowerCase() === `${name}.flipbook.json`.toLowerCase())?.path;
      const tileDescriptor = emitted.find((file) => basename(file.path).toLowerCase() === `${name}.tile.json`.toLowerCase())?.path;
      const primarySprite = emitted.find((file) => basename(file.path).toLowerCase() === `${name}.sprite.json`.toLowerCase())?.path;
      const valid = entry.paperClass === "PaperSprite" ? primarySprite !== undefined
        : entry.paperClass === "PaperFlipbook" ? flipbookDescriptor !== undefined
        : tileDescriptor !== undefined;
      return valid
        ? { entry, spriteDescriptors, flipbookDescriptor, tileDescriptor }
        : { entry, spriteDescriptors, reason: `The Paper2D converter produced no ${entry.paperClass} descriptor.` };
    });
    for (const result of results) {
      for (const descriptor of result.spriteDescriptors) paperSpriteSources.push({ entry: result.entry, descriptor });
      if (result.flipbookDescriptor) paperFlipbookSources.set(result.entry.file, result.flipbookDescriptor);
      if (result.tileDescriptor) paperTileSources.push({ entry: result.entry, descriptor: result.tileDescriptor });
      if (result.reason) failed.push({ package: result.entry.package, reason: result.reason });
    }
    warnings.push(`Decoded ${paperPackages.length} requested Paper2D package${paperPackages.length === 1 ? "" : "s"} without Unreal Engine.`);
  }
  const modernNames = new Set(
    modernPackages
      .map(({ entry }) => basename(entry.package, extname(entry.package)))
      .filter((name) => !recoveredByUmodel.has(name)),
  );

  const promotion = await mkdtemp(join(promotionParent, ".threenative-import-"));
  /** GLB path (relative to the output) -> texture name -> source PNG paths; see `ImportUnrealRequest.proofSources`. */
  const proofByGlb = new Map<string, Map<string, string[]>>();
  const proofFor = (glbPath: string): Map<string, string[]> | undefined => {
    if (!request.proofSources) return undefined;
    const key = relative(promotion, glbPath).split(sep).join("/");
    const sources = proofByGlb.get(key) ?? new Map<string, string[]>();
    proofByGlb.set(key, sources);
    return sources;
  };

  // Only a verified entitlement earns a copyright line. A local pack whose licence nobody
  // checked stays blank so the game's asset health check keeps saying "unknown".
  const copyright =
    request.license && request.license.verdict === "allowed"
      ? `${request.license.slugs.join(", ")} (Fab listing ${request.listingId ?? "unknown"}) via threenative-asset-mcp`
      : undefined;
  const models: ImportedModel[] = [];
  const textures: ImportedTexture[] = [];
  const cubemaps: ImportedCubemap[] = [];
  const standaloneMaterials: ImportedMaterialAsset[] = [];
  const audio: ImportedAudio[] = [];
  const dataAssets: ImportedDataAsset[] = [];
  const textureStacks: ImportedTextureStack[] = [];
  const dataTextures: ImportedDataTexture[] = [];
  const fonts: ImportedFont[] = [];
  const bitmapFonts: ImportedBitmapFont[] = [];
  const sprites: ImportedSprite[] = [];
  const flipbooks: ImportedFlipbook[] = [];
  const scenes: ImportedScene[] = [];
  const strands: ImportedGroom[] = [];
  const effects: ImportedEffect[] = [];
  // Cascade and Niagara descriptors (PRD-584): the tagged dump is mapped to portable JSON under Effects/.
  // A package only leaves the skipped list when its descriptor is written and validated.
  if (effectPackages.length > 0) {
    modernConverter ??= request.modernConverter ?? (await ensureModernConverter(environment, log));
    const converter = modernConverter;
    const dumpPath = join(staging, "effects-dump.json");
    const attempts = [...new Set<string | undefined>([formatProfile, undefined, ...MODERN_ENGINE_FALLBACKS])];
    let dumped: { readonly stdout: string; readonly stderr: string; readonly code: number } | undefined;
    for (const engine of attempts) {
      const args = [sourceDir, "--dump-effects", dumpPath];
      if (engine) args.push("--engine", engine);
      const run = await runBounded(converter.path, args, { timeoutMs: 1_800_000, maxOutputBytes: 64 * 1024 * 1024 });
      if (run.code === 0) {
        dumped = run;
        break;
      }
      dumped = run;
      if (!isEngineProfileMismatch(`${run.stdout}\n${run.stderr}`)) break;
    }
    let parsed: EffectsDump | undefined;
    if (dumped?.code === 0) {
      try {
        parsed = effectsDumpSchema.parse(JSON.parse(await readFile(dumpPath, "utf8")));
      } catch (error) {
        warnings.push(`The effect dump was not usable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (parsed !== undefined) {
      const result = await writeUnrealEffects(parsed, promotion);
      const written = result.written;
      // Match on the canonical package key, never a raw basename: two packages that share a system name
      // stay distinguishable, so a package whose descriptor collided is not cleared from the skip list.
      const writtenKeys = new Set(written.map((effect) => gamePackageKey(effect.package)));
      effects.push(...written);
      for (let index = skipped.length - 1; index >= 0; index--) {
        if (writtenKeys.has(gamePackageKey(skipped[index]!.package))) skipped.splice(index, 1);
      }
      // A descriptor that could not be written leaves its package skipped with the reason; the others still export.
      for (const failure of result.failures) {
        skipped.push({
          package: failure.package,
          reason: `effect descriptor was not written${failure.system.length > 0 ? ` (${failure.system})` : ""}: ${failure.error}`,
        });
      }
      warnings.push(
        `Exported ${written.length} effect descriptor${written.length === 1 ? "" : "s"} to Effects/ (PRD-584); each names the modules it does not carry.`,
      );
      // A package the compiled adapter could not load must not disappear: it stays skipped and names the error.
      for (const failure of parsed.errors ?? []) {
        warnings.push(`Effect package ${failure.path} could not be dumped: ${failure.error}`);
      }
    } else {
      for (const entry of effectPackages) {
        skipped.push({ package: entry.package, reason: "unsupported Unreal-only content: effect package (descriptor export failed)" });
      }
    }
  }
  const modernSceneModelsByFile = new Map<string, ImportedModel[]>();
  const modernSceneModelPackages = new Set<string>();
  const imageCache = new TransformedImageCache();
  // Textures the importer refused to bind, kept so the game can rebuild the surface Unreal
  // composed in its material graph. Written once, beside the models that name them.
  const sidecars = new Map<string, string>();
  const transforms: Record<string, number> = {};
  let prunedUvSets = 0;
  let droppedTangents = 0;
  let saturatedUvs = 0;
  let repairedMorphDeltas = 0;
  let conflictingMorphDeltas = 0;
  const rejectedMasks: UnsupportedTexture[] = [];
  const attachedPsa = new Set<string>();
  const existingPsa = new Set<string>();
  const incompatiblePsa = new Set<string>();
  // Every attached or existing clip with its exact package provenance, so the exported-clip identity a
  // logic reference resolves against is not a basename that another package can steal.
  const attachedPsaClips: AttachedPsaClip[] = [];
  // Clip name -> the skeletal models it attached to, to catch a duplicate bone-name rig silently
  // receiving a clip that belongs to another skeleton.
  const attachedPsaByModel = new Map<string, Set<string>>();
  // A clip the attachment pass refused with a precise reason, so it is reported once and never also
  // blamed on bone coverage.
  const unresolvedPsa: AttachedPsaUnresolved[] = [];
  const unresolvedPsaIdentities = new Set<string>();
  // The legacy bone-name fallback for a clip that names a canonical skeleton is safe only when this is
  // the sole skeletal mesh candidate; two same-bone rigs also match, so the clip must stay unresolved.
  const skeletalCandidateCount = new Set(
    meshPackages.filter((entry) => entry.meshKind === "skeletal").map((entry) => entry.package),
  ).size;
  const allowUnknownSkeleton = skeletalCandidateCount <= 1;
  const animationLogic: ImportedAnimationLogic[] = [];
  const animationSidecars: ImportedAnimationClip[] = [];
  // A clip's descriptor and sidecar are written after the skeletal GLBs exist, so a reference resolves
  // only against an animation that actually landed (see the attach pass below).

  // Copies of one texture name that separate exports wrote collapse to one source when their bytes match, so a
  // texture exported into two folders is not a conflict when both copies are the very same image.
  assets = await refreshPngIndex(assets);
  // A Texture2D package whose name no other package shares is one source: its own export is the full-resolution decode.
  const standalonePng = new Map<string, string>();
  for (const entry of texturePackages) {
    const name = basename(entry.package, extname(entry.package));
    const exported = textureSources.get(entry.file);
    if (exported !== undefined && textureNameCounts.get(name) === 1) standalonePng.set(name, exported);
  }
  assets = await preferStandaloneResolution(assets, standalonePng);

  // Material packages by `/Game/...` path, for names several packages share: their isolated exports are the only
  // copy of each that no other package overwrote.
  const materialFileByGamePath = new Map<string, string>();
  for (const entry of materialPackages) materialFileByGamePath.set(gamePackageKey(entry.package), entry.file);
  const isolatedMaterialsFor = (imports: ReadonlyMap<string, string> | undefined): Map<string, ExportedAssets> | undefined => {
    let found: Map<string, ExportedAssets> | undefined;
    for (const [name, path] of imports ?? []) {
      const file = materialFileByGamePath.get(gamePackageKey(path));
      if (file === undefined || (materialNameCounts.get(basename(file, extname(file))) ?? 0) < 2) continue;
      const isolated = materialAssetsByFile.get(file);
      if (!isolated) continue;
      (found ??= new Map()).set(name, isolated);
    }
    return found;
  };

  // PRD-582: the adapter's per-package gameplay sidecars. A selector is read and validated once, so
  // one malformed sidecar is reported once rather than per LOD. The physics assets are indexed by name
  // across every sidecar, so a skeletal mesh resolves the asset its own package points at.
  const gameplayCache = new Map<string, RawGameplaySidecar | null>();
  const readGameplay = async (selector: string): Promise<RawGameplaySidecar | undefined> => {
    const key = selector.toLowerCase();
    if (gameplayCache.has(key)) return gameplayCache.get(key) ?? undefined;
    const path = modernGameplaySidecars.get(key);
    if (path === undefined) {
      gameplayCache.set(key, null);
      return undefined;
    }
    try {
      const parsed = parseGameplaySidecar(await readFile(path, "utf8"));
      gameplayCache.set(key, parsed);
      return parsed;
    } catch (error) {
      gameplayCache.set(key, null);
      failed.push({ package: selector, reason: `Unreal gameplay data could not be read: ${error instanceof Error ? error.message : "unknown error"}` });
      return undefined;
    }
  };
  // Physics assets are indexed by their full source package selector and, as a fallback only, by
  // their bare asset name when that name is unique. Two same-named assets in different folders keep
  // distinct selectors, so a mesh attaches the one its own reference names; a bare legacy reference
  // that matches more than one asset is reported unresolved rather than resolved arbitrarily.
  const normalizePackageSelector = (value: string): string =>
    value.replace(/\\/g, "/").replace(/\.uasset$/i, "").replace(/^\/+/, "").toLowerCase();
  // Each entry keeps the source package identity beside the asset, so a mesh can reference the
  // selected package (not just its basename) when two folders hold a same-named PhysicsAsset.
  interface SelectedPhysics {
    readonly selector: string;
    readonly physics: RawPhysics;
  }
  const physicsBySelector = new Map<string, SelectedPhysics>();
  const physicsByAssetName = new Map<string, SelectedPhysics | "ambiguous">();
  for (const [selector, path] of modernGameplaySidecars) {
    try {
      const parsed = parseGameplaySidecar(await readFile(path, "utf8"));
      if (!parsed.physics) continue;
      const selected: SelectedPhysics = { selector: parsed.package ?? selector, physics: parsed.physics };
      if (parsed.package) physicsBySelector.set(normalizePackageSelector(parsed.package), selected);
      const assetKey = parsed.physics.asset.toLowerCase();
      physicsByAssetName.set(assetKey, physicsByAssetName.has(assetKey) ? "ambiguous" : selected);
    } catch {
      // An unreadable sidecar is reported when a mesh asks for it; it is not a physics asset here.
    }
  }
  const meshSelectors = new Set(assetMeshPackages.map((entry) => entry.selector.toLowerCase()));
  const collisionSidecars: { readonly selector: string; readonly collision: ConvertedCollision }[] = [];
  const physicsAssets: ImportedPhysicsAsset[] = [];
  const soundCues: ImportedSoundCue[] = [];

  try {
    for (const entry of assetMeshPackages) {
      const name = basename(entry.package, extname(entry.package));
      const fromMeshDescription = uncookedNames.has(name);
      const fromModernConverter = modernNames.has(name);
      const modernMetadata = fromModernConverter
        ? isolatedMeshGlbs.has(entry.file)
          ? isolatedMeshMetadata.get(entry.file)
          : modernMeshMetadata.get(name)
        : undefined;
      const isolatedLodGlbs = isolatedMeshGlbs.has(entry.file) ? isolatedMeshLodGlbs.get(entry.file) ?? new Map<number, string>() : undefined;
      const defaultPath = isolatedMeshGlbs.has(entry.file)
        ? isolatedMeshGlbs.get(entry.file)
        : fromMeshDescription
          ? uncookedGlbs.get(name)
          : fromModernConverter
            ? modernGlbs.get(name)
            : assets.gltf.get(name);
      // Only the modern converter emits more than LOD0, and only when asked. Every other route
      // keeps its single existing GLB. Extra LODs come out of the same run under the writer's own
      // `_LOD<n>` suffix, so the base mesh name plus that suffix finds them.
      const lodPaths: { lod: number; path: string }[] = [];
      if (fromModernConverter && lodsArg !== undefined) {
        for (const lod of requestedLods) {
          const path = isolatedLodGlbs
            ? isolatedLodGlbs.get(lod)
            : lod === 0 ? defaultPath : modernGlbs.get(`${name}_LOD${lod}`);
          if (path) lodPaths.push({ lod, path });
        }
      } else if (defaultPath) {
        lodPaths.push({ lod: 0, path: defaultPath });
      }
      if (fromModernConverter && lodsArg !== undefined && modernMetadata) {
        for (const lod of requestedLods) {
          if (lodPaths.some(candidate => candidate.lod === lod)) continue;
          const disposition = modernMetadata.lods.find(candidate => candidate.lod === lod);
          if (disposition?.status === "generated") {
            warnings.push(`${name}_LOD${lod}: ${disposition.reason ?? "generated by Unreal at build time; not decoded"}.`);
          } else if (disposition?.status === "unreadable") {
            warnings.push(`${name}_LOD${lod}: ${disposition.reason ?? "the source payload could not be decoded"}.`);
          }
        }
      }
      if (lodPaths.length === 0) {
        failed.push({
          package: entry.package,
          reason: isolatedMeshGlbs.has(entry.file)
            ? "Another mesh package shares this name, so it was decoded on its own, and that run produced no GLB (the shared one belongs to either package)."
            : fromMeshDescription
            ? "The uncooked MeshDescription converter produced no GLB for this package."
            : fromModernConverter
              ? `The modern UE5 mesh converter produced no GLB for this package${
                  modernMeshFailureReasons.has(name) ? `: ${modernMeshFailureReasons.get(name)}` : "."
                }`
            : "UE Viewer produced no glTF for this package.",
        });
        continue;
      }
      const dnaSource = fromModernConverter ? assets.dna.get(name) : undefined;
      // UE Viewer's raw mesh is not multiplied by the source model's BuildScale3D; Unreal's render data is.
      // Modern UE5 packages carry the authoritative value from CUE4Parse's SourceModels metadata; the byte scanner
      // remains for the UE4/uncooked routes where UE Viewer or the old converter has no typed metadata.
      const buildScale = fromModernConverter
        ? modernMetadata?.buildScale3D
        : entry.meshKind !== "skeletal" ? await readPackageBuildScale3D(entry.file) : undefined;
      if (buildScale && buildScale.some((factor) => factor !== 1)) {
        warnings.push(`${name}: the source mesh carries BuildScale3D (${buildScale.join(", ")}); the decoded source geometry was scaled by it${new Set(buildScale).size > 1 ? " (non-uniform: normals are not adjusted)" : ""}.`);
      }
      // Material sidecars are found by object name; the mesh names the package of each: its import table (UE4
      // packages), or the converter's `<mesh>.materials.json` (UE5).
      const materialPackages = fromModernConverter && defaultPath
        ? await readConverterMaterialPackages(join(dirname(defaultPath), `${name}.materials.json`))
        : await readMeshMaterialPackages(entry.file);
      const importedMaterialAssets = isolatedMaterialsFor(materialPackages);
      const geometryScale = geometryScaleFor(fromMeshDescription || fromModernConverter ? "converter" : "umodel", fromMeshDescription ? 0.01 : 1, buildScale);
      // The adapter writes gameplay data in Unreal centimetres with the source model's raw values, beside a
      // GLB the geometry scale has already put in metres. Gameplay must carry the same conversion, so it
      // uses the mesh's own BuildScale3D (in the gameplay module's glTF (x, z, y) basis) times the
      // centimetre-to-metre unit, never a bare 0.01 that would drop a scaled mesh's collision.
      const gameplayScale = geometryScaleFor("umodel", 0.01, buildScale);
      const gameplayRaw = modernGameplaySidecars.has(entry.selector.toLowerCase()) ? await readGameplay(entry.selector) : undefined;
      let gameplayPhysics: { readonly asset: string; readonly physics: ConvertedPhysics } | undefined;
      if (gameplayRaw?.physicsAssetRef) {
        const reference = gameplayRaw.physicsAssetRef;
        let rawPhysics = physicsBySelector.get(normalizePackageSelector(reference));
        let ambiguousBareName = false;
        if (rawPhysics === undefined && !reference.includes("/")) {
          const byName = physicsByAssetName.get(reference.toLowerCase());
          if (byName === "ambiguous") ambiguousBareName = true;
          else if (byName) rawPhysics = byName;
        }
        if (rawPhysics) {
          const converted = convertPhysics(rawPhysics.physics, gameplayScale);
          if (converted) {
            // When another PhysicsAsset in this import shares the basename, reference the selected
            // source package so the GLB extras and the model report are unambiguous. A unique bare
            // name keeps its old form for backward compatibility.
            const shared = physicsByAssetName.get(rawPhysics.physics.asset.toLowerCase()) === "ambiguous";
            gameplayPhysics = { asset: shared ? rawPhysics.selector : rawPhysics.physics.asset, physics: converted };
          }
        } else if (ambiguousBareName) {
          // A bare legacy reference that matches two assets is never resolved arbitrarily.
          warnings.push(`${name}: the mesh references physics asset ${reference} by bare name, which matches more than one PhysicsAsset sidecar in this import, so it is left unresolved; name the asset's package to disambiguate.`);
        } else {
          // The mesh points at a PhysicsAsset no sidecar in this import decoded: name it rather than
          // leaving the reference silently unresolved.
          warnings.push(`${name}: the mesh references physics asset ${reference}, but no PhysicsAsset sidecar in this import matched it, so its bodies and constraints are missing.`);
        }
      }
      for (const { lod, path: gltfPath } of lodPaths) {
        // A name another package shares keeps its package folders, or the two would overwrite one Models/<name>.glb.
        const modelStem = isolatedMeshGlbs.has(entry.file)
          ? `Models/${entry.package.replace(/\\/g, "/").replace(/^Content\//i, "").slice(0, -extname(entry.package).length)}`
          : `Models/${name}`;
        const relativeGlb = fromMeshDescription || fromModernConverter
          ? lod === 0 ? `${modelStem}.glb` : `${modelStem}_LOD${lod}.glb`
          : `${relative(raw, gltfPath).split(sep).join("/").slice(0, -".gltf".length)}.glb`;
        const glbPath = assertContained(promotion, relativeGlb);
        try {
          const packaged = await packageGlb({
            gltfPath,
            materialPackages,
            importedMaterialAssets,
            glbPath,
            assets,
            maxTextureSize: request.maxTextureSize,
            keepAllUvSets: true,
            imageCache,
            copyright,
            sidecars,
            geometryScale,
            gameplayScale,
            psaFiles: entry.meshKind === "skeletal" ? psaFiles : [],
            allowUnknownSkeleton,
            ...(gameplayRaw?.skeletonRef ? { skeleton: gameplayRaw.skeletonRef } : {}),
            ...(lod === 0 && gameplayRaw
              ? { gameplay: { data: gameplayRaw, ...(gameplayPhysics === undefined ? {} : { physics: gameplayPhysics }) } }
              : {}),
            sourceMaterial: sourceForMesh(entry.file),
            graphBaker,
            noMipmapTextures,
            namesEngineDefaultMaterial: async () => (await readPackageObjectNames(entry.file)).has("WorldGridMaterial"),
            onMaterialResolved: request.onMaterialResolved,
            proofSources: proofFor(glbPath),
          });
          prunedUvSets += packaged.prunedUvSets;
          droppedTangents += packaged.droppedTangents;
          saturatedUvs += packaged.saturatedUvs;
          repairedMorphDeltas += packaged.repairedMorphDeltas;
          conflictingMorphDeltas += packaged.conflictingMorphDeltas;
          recordAttachedPsa(attachedPsaByModel, name, packaged.attachedPsa);
          for (const clip of packaged.attachedPsa) attachedPsa.add(clip);
          for (const clipName of packaged.existingPsa) existingPsa.add(clipName);
          for (const clipName of packaged.incompatiblePsa) incompatiblePsa.add(clipName);
          for (const clip of packaged.unresolvedPsa) {
            unresolvedPsa.push(clip);
            const resolved = clip.package === undefined ? resolveAnimationPackage(clip.name) : undefined;
            const packagePath = clip.package ?? (resolved && "canonical" in resolved ? resolved.canonical : clip.name);
            unresolvedPsaIdentities.add(identityKey(packagePath, clip.name));
          }
          for (const clip of packaged.psaClips) attachedPsaClips.push(clip);
          const validated = await validateGlb(glbPath);
          for (const section of packaged.sections) {
            for (const binding of section.bindings) {
              transforms[binding.transform] = (transforms[binding.transform] ?? 0) + 1;
            }
          }
          const attached = packaged.gameplay;
          const model: ImportedModel = {
            name: lod === 0 ? name : `${name}_LOD${lod}`,
            package: entry.package,
            kind: entry.meshKind ?? "static",
            glb: relativeGlb,
            bytes: validated.bytes,
            sha256: validated.sha256,
            vertices: packaged.vertices,
            primitives: packaged.primitives,
            skins: packaged.skins,
            joints: packaged.joints,
            morphTargets: packaged.morphTargets,
            animations: packaged.animations,
            boundsMetres: packaged.bounds,
            materials: packaged.sections,
            ...(attached === undefined
              ? {}
              : {
                  sockets: attached.sockets,
                  missingBones: attached.missingBones,
                  ...(attached.collision === undefined ? {} : { collision: attached.collision }),
                  ...(gameplayPhysics === undefined
                    ? {}
                    : {
                        physics: {
                          asset: gameplayPhysics.asset,
                          bodies: gameplayPhysics.physics.bodies.length,
                          constraints: gameplayPhysics.physics.constraints.length,
                          missingBones: attached.physicsMissingBones,
                          ...(gameplayPhysics.physics.missingBodies === undefined ? {} : { missingBodies: gameplayPhysics.physics.missingBodies }),
                          ...(gameplayPhysics.physics.missingConstraints === undefined ? {} : { missingConstraints: gameplayPhysics.physics.missingConstraints }),
                        },
                      }),
                }),
          };
          if (lod === 0 && attached?.collision) collisionSidecars.push({ selector: entry.selector, collision: attached.collision });
          if (attached && attached.missingBones.length > 0) {
            warnings.push(`${name}: ${attached.missingBones.length} socket bone${attached.missingBones.length === 1 ? "" : "s"} no joint matched (${attached.missingBones.join(", ")}); those sockets were not attached.`);
          }
          if (gameplayPhysics && attached && attached.physicsMissingBones.length > 0) {
            warnings.push(`${name}: the physics asset ${gameplayPhysics.asset} names ${attached.physicsMissingBones.length} bone${attached.physicsMissingBones.length === 1 ? "" : "s"} this mesh does not have (${attached.physicsMissingBones.join(", ")}).`);
          }
          // The DNA belongs to the mesh, not to one LOD, so it rides with LOD0.
          let dna: ImportedModel["dna"];
          if (lod === 0 && dnaSource) {
            const dnaTarget = assertContained(promotion, `Models/${name}.dna`);
            await mkdir(dirname(dnaTarget), { recursive: true });
            await copyFile(dnaSource, dnaTarget);
            const dnaBytes = await readFile(dnaTarget);
            dna = {
              path: `Models/${name}.dna`,
              bytes: dnaBytes.byteLength,
              sha256: createHash("sha256").update(dnaBytes).digest("hex"),
            };
          }
          models.push(dna ? { ...model, dna } : model);
          log(`Packaged ${relativeGlb} (${(validated.bytes / 1024 ** 2).toFixed(1)} MiB).`);
        } catch (error) {
          await rm(glbPath, { force: true });
          failed.push({
            package: entry.package,
            reason: error instanceof Error ? error.message : "GLB packaging failed.",
          });
        }
      }
    }

    // PRD-582: gameplay packages with no render mesh, chiefly a PhysicsAsset. Its sidecar carries the
    // bodies and constraints; the linked mesh, packaged above, references the asset by name. A package
    // whose sidecar is absent is reported, not dropped. This is also what lets a descriptor-only import
    // succeed: a pack of only a physics asset or a SoundCue still promotes output.
    //
    // The converter scans every package, so it writes a physics sidecar for a PhysicsAsset a mesh pulled
    // in as a dependency even when that package's own classification failed. Promote by what the
    // converter actually wrote, not by classification: a decoded sidecar is the authoritative evidence.
    const gameplaySelectors = new Map<string, { readonly selector: string; readonly package: string }>();
    for (const entry of gameplayPackages) gameplaySelectors.set(entry.selector.toLowerCase(), {
      selector: entry.selector,
      package: entry.package,
    });
    for (const selector of modernGameplaySidecars.keys()) {
      if (gameplaySelectors.has(selector)) continue;
      const entry = classified.find((candidate) => candidate.selector.toLowerCase() === selector);
      gameplaySelectors.set(selector, { selector: entry?.selector ?? selector, package: entry?.package ?? selector });
    }
    // A SoundCue-only package has no Gameplay sidecar; its selector is the cue sidecar's package
    // selector (or, for a flattened legacy sidecar, its bare name), so a package this build already
    // converted is never also reported as skipped.
    const cuePackageSelectors = new Set<string>();
    const legacyCueNames = new Set<string>();
    for (const cue of modernCueSidecars.values()) {
      cuePackageSelectors.add(cue.selector.toLowerCase());
      // A new root-level package can also have selector === name. Only the actual flat raw
      // layout may claim a package by basename; keep those names separate from exact selectors.
      if (cue.legacyFlat) legacyCueNames.add(cue.name.toLowerCase());
    }
    for (const [key, { selector, package: packagePath }] of gameplaySelectors) {
      if (meshSelectors.has(key)) continue;
      const raw = await readGameplay(key);
      if (!raw) {
        // A SoundCue-only package has no `Gameplay/` sidecar; its graph was already promoted from
        // `modernCueSidecars`. Report it skipped only when no cue claimed it, so a descriptor-only
        // import never lists a package it actually converted.
        const cueName = basename(packagePath, extname(packagePath)).toLowerCase();
        if (cuePackageSelectors.has(key) || legacyCueNames.has(cueName)) continue;
        skipped.push({
          package: packagePath,
          reason: "Gameplay package produced no Gameplay sidecar; it holds no socket, collision, physics asset or SoundCue this build decoded.",
        });
        continue;
      }
      if (!raw.physics) continue;
      try {
        // The adapter writes centimetres; the sidecar is metre-scale like the mesh it links to.
        const converted = convertPhysics(raw.physics, 0.01);
        if (!converted) continue;
        const relativePhysics = `Physics/${selector}.json`;
        const output = assertContained(promotion, relativePhysics);
        await mkdir(dirname(output), { recursive: true });
        const body = `${JSON.stringify(converted, null, 2)}\n`;
        await writeFile(output, body);
        physicsAssets.push({
          name: converted.asset,
          package: packagePath,
          file: relativePhysics,
          bytes: Buffer.byteLength(body),
          sha256: createHash("sha256").update(body).digest("hex"),
          bodies: converted.bodies.length,
          constraints: converted.constraints.length,
          missingBones: [],
        });
        // One authoritative package outcome: a package whose sidecar is now promoted stops being
        // reported as an unlistable package, so a decoded asset is never both a success and a failure.
        for (let index = failed.length - 1; index >= 0; index--) {
          if (failed[index]!.package.toLowerCase() === packagePath.toLowerCase() && failed[index]!.reason.startsWith("UE Viewer could not list")) failed.splice(index, 1);
        }
        if (converted.missingBodies) warnings.push(`${converted.asset}: ${converted.missingBodies} body sub-export${converted.missingBodies === 1 ? "" : "s"} could not be loaded and were omitted.`);
        if (converted.missingConstraints) warnings.push(`${converted.asset}: ${converted.missingConstraints} constraint sub-export${converted.missingConstraints === 1 ? "" : "s"} could not be loaded and were omitted.`);
      } catch (error) {
        failed.push({ package: packagePath, reason: `Physics asset packaging failed: ${error instanceof Error ? error.message : "unknown error"}` });
      }
    }

    // Static simple collision is a property of the mesh package itself, so it is promoted as a
    // metre-scale sidecar beside the mesh GLB (the mesh node also carries it in `extras.unrealCollision`).
    for (const { selector, collision } of collisionSidecars) {
      try {
        const relative = `Collision/${selector}.json`;
        const output = assertContained(promotion, relative);
        await mkdir(dirname(output), { recursive: true });
        await writeFile(output, `${JSON.stringify(collision, null, 2)}\n`);
      } catch (error) {
        failed.push({ package: selector, reason: `Collision sidecar packaging failed: ${error instanceof Error ? error.message : "unknown error"}` });
      }
    }

    for (const entry of groomPackages) {
      const name = basename(entry.package, extname(entry.package));
      const relativeBinary = `Models/${name}.strands.bin`;
      const binaryPath = assertContained(promotion, relativeBinary);
      const candidates = modernGroomPayloads.get(name) ?? [];
      let decoded: GroomStrands | undefined;
      let reason = "The modern UE5 asset converter produced no hair description for this package.";
      for (const candidate of candidates) {
        try {
          decoded = decodeGroomPayload(await readFile(candidate));
          break;
        } catch (error) {
          // A package carries more than one compressed trailer and only one of them is the hair
          // description. A payload that decodes into strands this build refuses is not a different
          // candidate, so that verdict stands instead of being retried against the next one.
          reason = error instanceof Error ? error.message : "Groom decoding failed.";
          if (error instanceof ImportError && error.code === "UNREAL_GROOM_UNSUPPORTED") break;
        }
      }
      if (!decoded) {
        failed.push({ package: entry.package, reason });
        continue;
      }
      try {
        const sidecarRelative = `Models/${name}.strands.json`;
        const sidecarPath = assertContained(promotion, sidecarRelative);
        await mkdir(dirname(binaryPath), { recursive: true });
        await writeFile(binaryPath, decoded.binary);
        await writeFile(sidecarPath, `${JSON.stringify(groomSidecar(decoded, entry.package), null, 2)}\n`);
        strands.push({
          name,
          package: entry.package,
          path: relativeBinary,
          sidecar: sidecarRelative,
          bytes: decoded.binary.byteLength,
          sha256: createHash("sha256").update(decoded.binary).digest("hex"),
          strandCount: decoded.strandCount,
          pointCount: decoded.pointCount,
          excludedGuides: decoded.excludedGuides,
        });
        log(`Wrote ${relativeBinary} (${decoded.strandCount} strands, ${decoded.pointCount} points).`);
      } catch (error) {
        await rm(binaryPath, { force: true });
        failed.push({
          package: entry.package,
          reason: `Groom strand packaging failed: ${error instanceof Error ? error.message : "unknown error"}`,
        });
      }
    }

    for (const source of modernSceneModelSources) {
      const packageStem = source.entry.package.slice(0, -extname(source.entry.package).length).split(sep).join("/");
      const ownerDirectory = extname(source.entry.package).toLowerCase() === ".umap" ? "__maps" : "__prefabs";
      const relativeGlb = `Models/${ownerDirectory}/${packageStem}/${source.name}.glb`;
      const glbPath = assertContained(promotion, relativeGlb);
      const dependencyPackage = `${source.entry.package}#${source.name}`;
      try {
        const packaged = await packageGlb({
          gltfPath: source.glb,
          glbPath,
          assets: source.assets,
          maxTextureSize: request.maxTextureSize,
          keepAllUvSets: true,
          imageCache,
          copyright,
          sidecars,
          geometryScale: 1,
          sourceMaterial: sourceForMesh(source.entry.file),
          graphBaker,
          noMipmapTextures,
          onMaterialResolved: request.onMaterialResolved,
          proofSources: proofFor(glbPath),
        });
        prunedUvSets += packaged.prunedUvSets;
        droppedTangents += packaged.droppedTangents;
        saturatedUvs += packaged.saturatedUvs;
        repairedMorphDeltas += packaged.repairedMorphDeltas;
        conflictingMorphDeltas += packaged.conflictingMorphDeltas;
        const validated = await validateGlb(glbPath);
        const model: ImportedModel = {
          name: source.name,
          package: dependencyPackage,
          kind: packaged.skins > 0 ? "skeletal" : "static",
          glb: relativeGlb,
          bytes: validated.bytes,
          sha256: validated.sha256,
          vertices: packaged.vertices,
          primitives: packaged.primitives,
          skins: packaged.skins,
          joints: packaged.joints,
          morphTargets: packaged.morphTargets,
          animations: packaged.animations,
          boundsMetres: packaged.bounds,
          materials: packaged.sections,
        };
        models.push(model);
        modernSceneModelPackages.add(dependencyPackage);
        const scoped = modernSceneModelsByFile.get(source.entry.file) ?? [];
        scoped.push(model);
        modernSceneModelsByFile.set(source.entry.file, scoped);
      } catch (error) {
        await rm(glbPath, { force: true });
        failed.push({
          package: dependencyPackage,
          reason: `Scene-referenced mesh packaging failed: ${error instanceof Error ? error.message : "unknown error"}`,
        });
      }
    }
    if (modernSceneModelSources.length > 0) {
      warnings.push(`Promoted ${[...modernSceneModelsByFile.values()].reduce((count, entries) => count + entries.length, 0)} mesh dependencies emitted from modern Unreal levels and Blueprint prefabs.`);
    }

    if (attachedPsa.size > 0) {
      warnings.push(
        `Attached ${attachedPsa.size} standalone ActorX animation clip${attachedPsa.size === 1 ? "" : "s"} to compatible skeletal GLBs by joint name.`,
      );
    }
    if (existingPsa.size > 0) {
      warnings.push(
        `Kept ${existingPsa.size} animation clip${existingPsa.size === 1 ? "" : "s"} already present in UE Viewer's skeletal GLB instead of duplicating the matching PSA clip.`,
      );
    }
    // A clip reference resolves only against an animation that actually landed on a GLB: `attachedPsa`
    // are the PSAs a compatible mesh accepted, `existingPsa` those UE Viewer's GLB already carried. A
    // PSA that no mesh accepted is reported below, never resolved against a parsed file with no output.
    // Identity is the exact (canonical package, object), never a bare basename, so a supported A/Walk
    // cannot hide a missing B/Walk.
    const exportedClipIdentities = new Set<string>();
    // Identity is the actual glTF name plus the exact package the clip came from, so two same-named
    // clips from different packages never collapse into one basename. The source object name is kept so
    // a canonical reference resolves against the sequence it names even when the glTF name was
    // disambiguated.
    const exportedClips: ExportedClip[] = [];
    const exportedClipsSeen = new Set<string>();
    for (const clip of attachedPsaClips) {
      const resolved = clip.package === undefined ? resolveAnimationPackage(clip.source) : undefined;
      const packagePath = clip.package ?? (resolved && "canonical" in resolved ? resolved.canonical : clip.source);
      exportedClipIdentities.add(identityKey(packagePath, clip.name));
      exportedClipIdentities.add(identityKey(packagePath, clip.source));
      const key = `${clip.name.toLowerCase()}\0${canonicalPackagePath(packagePath).toLowerCase()}`;
      if (exportedClipsSeen.has(key)) continue;
      exportedClipsSeen.add(key);
      exportedClips.push({ name: clip.name, object: clip.source, package: packagePath });
    }
    const animationResult = buildAnimationLogic(animationDescriptors, exportedClips, undefined);
    for (const issue of animationResult.unresolved) {
      warnings.push(`${issue.asset}: ${issue.kind} reference "${issue.clip}" is unresolved (${issue.reason}).`);
    }
    for (const entry of animationResult.unsupported) failed.push({ package: entry.package, reason: entry.reason });
    for (const asset of animationResult.assets) {
      const json = `${JSON.stringify(asset.value, null, 2)}\n`;
      const relativeJson = animationArtifactPath(asset.package, asset.name, ".json");
      const target = assertContained(promotion, relativeJson);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, json);
      const resolvedClips = asset.value.kind === "blendSpace"
        ? asset.value.samples.filter((sample) => sample.unresolved === undefined).map((sample) => sample.clip)
        : asset.value.slots.flatMap((slot) => slot.segments.filter((segment) => segment.unresolved === undefined).map((segment) => segment.clip));
      animationLogic.push({
        name: asset.name,
        package: asset.package,
        kind: asset.value.kind,
        json: relativeJson,
        bytes: Buffer.byteLength(json),
        sha256: createHash("sha256").update(json).digest("hex"),
        resolvedClips: [...new Set(resolvedClips)],
        unresolvedClips: animationResult.unresolved
          .filter((issue) => issue.asset === asset.name && canonicalPackagePath(issue.package) === canonicalPackagePath(asset.package))
          .map((issue) => ({ clip: issue.clip, reason: issue.reason })),
      });
    }
    for (const sidecar of animationResult.sidecars) {
      // A sidecar for a clip that produced no glTF animation is metadata only; say so rather than let a
      // consumer bind notifies to a clip that does not exist. The match is the exact (package, object)
      // identity, and the sidecar is recorded under the actual glTF name it resolves to.
      const matched = exportedClipIdentities.has(identityKey(sidecar.package, sidecar.clip ?? sidecar.name))
        || exportedClipIdentities.has(identityKey(sidecar.package, sidecar.name));
      const actualName = sidecar.clip ?? sidecar.name;
      const value = matched || sidecar.value.unsupportedReason !== undefined
        ? { ...sidecar.value, clip: actualName, ...(actualName === sidecar.name ? {} : { source: sidecar.name }) }
        : { ...sidecar.value, unsupportedReason: "no exported glTF animation carries this clip's name" };
      const json = `${JSON.stringify(value, null, 2)}\n`;
      const relativeJson = animationArtifactPath(sidecar.package, actualName, ".clip.json");
      const target = assertContained(promotion, relativeJson);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, json);
      animationSidecars.push({
        name: actualName,
        package: sidecar.package,
        json: relativeJson,
        bytes: Buffer.byteLength(json),
        sha256: createHash("sha256").update(json).digest("hex"),
        curves: sidecar.value.curves.length,
        notifies: sidecar.value.notifies.length,
      });
    }
    if (animationLogic.length > 0 || animationSidecars.length > 0) {
      log(`Wrote ${animationLogic.length} animation descriptor${animationLogic.length === 1 ? "" : "s"} and ${animationSidecars.length} clip sidecar${animationSidecars.length === 1 ? "" : "s"}.`);
    }
    // A decoded PSA that attached to no compatible mesh has no exported animation, so its package is
    // reported rather than left to look resolved. This covers modern clips as well as legacy ones, and
    // the check is the exact (package, object) identity so one package's clip never masks another's.
    for (const file of psaFiles) {
      for (const sequence of file.sequences) {
        const resolved = sequence.package === undefined ? resolveAnimationPackage(sequence.name) : undefined;
        const packagePath = sequence.package ?? (resolved && "canonical" in resolved ? resolved.canonical : sequence.name);
        if (exportedClipIdentities.has(identityKey(packagePath, sequence.name))) continue;
        // A clip refused for an ambiguous skeleton is already reported with its precise reason.
        if (unresolvedPsaIdentities.has(identityKey(packagePath, sequence.name))) continue;
        failed.push({
          package: sequence.package ?? packagePath,
          reason: `ActorX PSA clip "${sequence.name}" was decoded, but no imported SkeletalMesh matched at least 80% of its bone names.`,
        });
      }
    }
    const reportedUnresolvedPsa = new Set<string>();
    for (const clip of unresolvedPsa) {
      const resolved = clip.package === undefined ? resolveAnimationPackage(clip.name) : undefined;
      const packagePath = clip.package ?? (resolved && "canonical" in resolved ? resolved.canonical : clip.name);
      const identity = identityKey(packagePath, clip.name);
      if (exportedClipIdentities.has(identity) || reportedUnresolvedPsa.has(identity)) continue;
      reportedUnresolvedPsa.add(identity);
      failed.push({ package: packagePath, reason: `ActorX PSA clip "${clip.name}" was not attached: ${clip.reason}.` });
    }
    // A funny clip landing on two rigs by bone name alone may have crossed from its real skeleton to a rig
    // that merely shares bone names; surface it instead of silently shipping it twice.
    for (const warning of duplicateBoneNameWarnings(attachedPsaByModel)) warnings.push(warning);
    if (incompatiblePsa.size > 0) {
      warnings.push(
        `${incompatiblePsa.size} ActorX animation clip${incompatiblePsa.size === 1 ? " was" : "s were"} not attached to at least one skeletal model because fewer than 80% of bone names matched.`,
      );
    }

    const materialEntries = materialPackages
      .filter((entry) => materialAssetsByFile.has(entry.file))
      .map((entry) => ({
        entry,
        libraryName: entry.package.slice(0, -extname(entry.package).length),
      }));
    if (materialEntries.length > 0) {
      const source = join(staging, "material-library.gltf");
      const relativeGlb = "Materials/UnrealMaterialLibrary.glb";
      const glbPath = assertContained(promotion, relativeGlb);
      try {
        await writeMaterialLibrarySource(
          source,
          materialEntries.map(({ entry, libraryName }) => ({ libraryName, package: entry.package })),
        );
        const lookupNames = new Map(
          materialEntries.map(({ entry, libraryName }) => [
            libraryName,
            basename(entry.package, extname(entry.package)),
          ]),
        );
        const isolatedAssets = new Map(
          materialEntries.map(({ entry, libraryName }) => [
            libraryName,
            materialAssetsByFile.get(entry.file) ?? assets,
          ]),
        );
        // Each section's own package, from its file's `Content` folder (the mapping the source reader uses). A file outside one names no
        // package, so its section keeps the by-name lookup: a basename is never promoted to a package here.
        const sectionMaterialPackages = new Map(
          materialEntries.flatMap(({ entry, libraryName }) => {
            const location = sourceLocation(entry.file);
            return location ? [[libraryName, location.path] as const] : [];
          }),
        );
        const packaged = await packageGlb({
          gltfPath: source,
          glbPath,
          assets,
          maxTextureSize: request.maxTextureSize,
          keepAllUvSets: true,
          imageCache,
          copyright,
          materialLookupNames: lookupNames,
          materialAssets: isolatedAssets,
          sectionMaterialPackages,
          sourceMaterial: (name) => {
            const entry = materialEntries.find((e) => e.libraryName === name)?.entry;
            return entry ? sourceForLibraryFile(entry.file) : undefined;
          },
          graphBaker,
          noMipmapTextures,
          onMaterialResolved: request.onMaterialResolved,
          proofSources: proofFor(glbPath),
        });
        await validateGlb(glbPath);
        const sections = new Map(packaged.sections.map((section) => [section.name, section]));
        for (const { entry, libraryName } of materialEntries) {
          const section = sections.get(libraryName);
          if (!section) throw new Error(`Material library omitted ${libraryName}.`);
          standaloneMaterials.push({
            ...section,
            resolved:
              (isolatedAssets.get(libraryName)?.mat.has(lookupNames.get(libraryName) ?? "") ?? false) ||
              (isolatedAssets.get(libraryName)?.props.has(lookupNames.get(libraryName) ?? "") ?? false),
            name: basename(entry.package, extname(entry.package)),
            package: entry.package,
            glb: relativeGlb,
            libraryName,
          });
          for (const binding of section.bindings) {
            transforms[binding.transform] = (transforms[binding.transform] ?? 0) + 1;
          }
        }
        log(`Packaged ${relativeGlb} with ${standaloneMaterials.length} reusable material swatches.`);
        const approximated = standaloneMaterials.filter((material) => !material.resolved).length;
        if (approximated > 0) {
          warnings.push(
            `${approximated} standalone Material package${approximated === 1 ? " had" : "s had"} no UE Viewer PBR metadata and use named glass/light/mirror or neutral fallbacks in the material library.`,
          );
        }
      } catch (error) {
        await rm(glbPath, { force: true });
        for (const { entry } of materialEntries) {
          failed.push({
            package: entry.package,
            reason: `Material library packaging failed: ${error instanceof Error ? error.message : "unknown error"}`,
          });
        }
      }
    }

    if (sidecars.size > 0) {
      const directory = join(promotion, "textures");
      await mkdir(directory, { recursive: true });
      for (const [name, source] of sidecars) {
        await writeFile(assertContained(directory, `${name}.png`), await readFile(source));
      }
      warnings.push(
        `Wrote ${sidecars.size} unmappable textures to textures/ — they are extra Unreal material inputs with no single glTF PBR slot. Use the per-section report to rebuild layered or custom surfaces.`,
      );
    }

    for (const entry of texturePackages) {
      const source = textureSources.get(entry.file);
      if (!source) continue;
      const name = basename(entry.package, extname(entry.package));
      const relativePng = `textures/${entry.package.slice(0, -extname(entry.package).length)}.png`;
      const output = assertContained(promotion, relativePng);
      try {
        const transformed = await applyTextureTransform(
          await readFile(source),
          "none",
          request.maxTextureSize,
        );
        await mkdir(dirname(output), { recursive: true });
        await writeFile(output, transformed.data);
        const metadata = await (await import("sharp")).default(transformed.data).metadata();
        if (!metadata.width || !metadata.height) throw new Error("PNG dimensions are missing.");
        textures.push({
          name,
          package: entry.package,
          png: relativePng,
          bytes: transformed.data.byteLength,
          sha256: createHash("sha256").update(transformed.data).digest("hex"),
          width: metadata.width,
          height: metadata.height,
        });
      } catch (error) {
        await rm(output, { force: true });
        failed.push({
          package: entry.package,
          reason: `Texture packaging failed: ${error instanceof Error ? error.message : "unknown error"}`,
        });
      }
    }
    if (textures.length > 0) log(`Promoted ${textures.length} standalone Texture2D PNGs.`);

    // RGBA16F textures the PNG exporters could not encode: the binary and its manifest move together, under the qualified path.
    for (const entry of texturePackages) {
      const source = dataTextureSources.get(entry.file);
      if (!source) continue;
      const relativeBase = `data-textures/${entry.package.slice(0, -extname(entry.package).length)}`;
      try {
        dataTextures.push(await promoteRgba16fDataTexture({
          converterOutput: source.converterOutput,
          sourceDir,
          selector: source.selector,
          promotionDir: promotion,
          relativeBase,
          package: entry.package,
        }));
      } catch (error) {
        failed.push({
          package: entry.package,
          reason: `RGBA16F data texture packaging failed (${source.pngFailure}): ${error instanceof Error ? error.message : "unknown error"}`,
        });
      }
    }
    if (dataTextures.length > 0) {
      log(`Promoted ${dataTextures.length} RGBA16F data texture${dataTextures.length === 1 ? "" : "s"}.`);
      warnings.push(
        `${dataTextures.length} RGBA16F texture${dataTextures.length === 1 ? " was" : "s were"} kept as raw half-float data, because the PNG exporters cannot encode the format. ` +
          "Their values are stored, not decoded: no PivotPainter, classifier, source UV, graph or WPO semantics are applied, and no material is bound to them.",
      );
    }

    for (const entry of cubemapPackages) {
      const source = cubemapSources.get(entry.file);
      if (!source) continue;
      const name = basename(entry.package, extname(entry.package));
      const extension = extname(source).toLowerCase();
      const relativeFile = `cubemaps/${entry.package.slice(0, -extname(entry.package).length)}${extension}`;
      const output = assertContained(promotion, relativeFile);
      try {
        const input = await readFile(source);
        let width: number;
        let height: number;
        let data = input;
        if (extension === ".hdr") {
          const inspected = inspectRadiance(input);
          if (!inspected) throw new Error("converter output is not a valid Radiance RGBE file");
          ({ width, height } = inspected);
          if (request.maxTextureSize !== undefined && width > request.maxTextureSize) {
            warnings.push(
              `${entry.package} is HDR and remains ${width}x${height}; maxTextureSize is not applied because lossy 8-bit resizing would destroy environment-light intensity.`,
            );
          }
        } else if (extension === ".png") {
          const { default: sharp } = await import("sharp");
          const sourceMetadata = await sharp(input, { limitInputPixels: 268_435_456, unlimited: true }).metadata();
          if (!sourceMetadata.width || !sourceMetadata.height) throw new Error("PNG dimensions are missing");
          width = sourceMetadata.width;
          height = sourceMetadata.height;
          const cappedWidth = request.maxTextureSize !== undefined && width > request.maxTextureSize
            ? Math.max(2, request.maxTextureSize - (request.maxTextureSize % 2))
            : width;
          if (cappedWidth !== width) {
            data = await sharp(input, { limitInputPixels: 268_435_456, unlimited: true })
              .resize(cappedWidth, cappedWidth / 2, { fit: "fill" })
              .png({ compressionLevel: 6 })
              .toBuffer();
            width = cappedWidth;
            height = cappedWidth / 2;
          }
        } else {
          throw new Error(`unsupported converter extension ${extension}`);
        }
        if (width !== height * 2) {
          throw new Error(
            `converter output must be a 2:1 equirectangular image, got ${width}x${height}`,
          );
        }
        await mkdir(dirname(output), { recursive: true });
        await writeFile(output, data);
        cubemaps.push({
          name,
          package: entry.package,
          file: relativeFile,
          mimeType: extension === ".hdr" ? "image/vnd.radiance" : "image/png",
          bytes: data.byteLength,
          sha256: createHash("sha256").update(data).digest("hex"),
          width,
          height,
          dynamicRange: extension === ".hdr" ? "hdr" : "ldr",
          mapping: "EquirectangularReflectionMapping",
        });
      } catch (error) {
        await rm(output, { force: true });
        failed.push({
          package: entry.package,
          reason: `Cubemap packaging failed: ${error instanceof Error ? error.message : "unknown error"}`,
        });
      }
    }
    if (cubemaps.length > 0) log(`Promoted ${cubemaps.length} equirectangular TextureCube environment maps.`);

    for (const entry of soundPackages) {
      const source = audioSources.get(entry.file);
      if (!source) continue;
      const name = basename(entry.package, extname(entry.package));
      try {
        const data = await readFile(source);
        const inspected = inspectWebAudio(data);
        if (!inspected) throw new Error("output is not a supported WAV, Ogg, MP3, or FLAC stream");
        const relativeAudio = `audio/${entry.package.slice(0, -extname(entry.package).length)}.${inspected.extension}`;
        const output = assertContained(promotion, relativeAudio);
        await mkdir(dirname(output), { recursive: true });
        await writeFile(output, data);
        audio.push({
          name,
          package: entry.package,
          file: relativeAudio,
          mimeType: inspected.mimeType,
          bytes: data.byteLength,
          sha256: createHash("sha256").update(data).digest("hex"),
          durationSeconds: inspected.durationSeconds,
          channels: inspected.channels,
          sampleRate: inspected.sampleRate,
        });
      } catch (error) {
        failed.push({
          package: entry.package,
          reason: `Audio packaging failed: ${error instanceof Error ? error.message : "unknown error"}`,
        });
      }
    }
    if (audio.length > 0) log(`Promoted ${audio.length} standalone SoundWave audio file${audio.length === 1 ? "" : "s"}.`);

    // PRD-582: every SoundCue the adapter decoded, validated and promoted. Each WavePlayer leaf is
    // rewritten to the exported audio file it names, or reported when no exported wave matched it.
    if (modernCueSidecars.size > 0) {
      // The cue sidecar names a package selector, not its catalogue identity. Resolve it to the
      // classified entry's package path (with `.uasset`, like every other report) so a consumer can
      // tie the cue back to its source. Fall back to the sidecar selector only when nothing classified.
      const cueSourcePackage = (selector: string): string =>
        classified.find((candidate) => candidate.selector.toLowerCase() === selector.toLowerCase())?.package ?? selector;
      // Qualified leaves resolve only by source package. Bare legacy names have their own
      // unique-name index, so an alias cannot impersonate a missing folder or root-level wave.
      const audioExportIndex = new Map<string, string>();
      const legacyWaveNames = new Map<string, string>();
      const waveNameCounts = new Map<string, number>();
      for (const file of audio) {
        const selector = wavePackageSelector(file.package);
        if (selector !== undefined) audioExportIndex.set(selector, file.file);
        const lower = file.name.toLowerCase();
        waveNameCounts.set(lower, (waveNameCounts.get(lower) ?? 0) + 1);
      }
      for (const file of audio) {
        const lower = file.name.toLowerCase();
        if ((waveNameCounts.get(lower) ?? 0) === 1) legacyWaveNames.set(lower, file.file);
      }
      const cueNameCounts = new Map<string, number>();
      for (const sidecar of modernCueSidecars.values()) {
        const lower = sidecar.name.toLowerCase();
        cueNameCounts.set(lower, (cueNameCounts.get(lower) ?? 0) + 1);
      }
      for (const sidecar of modernCueSidecars.values()) {
        try {
          const cue = parseCueSidecar(await readFile(sidecar.path, "utf8"));
          const { cue: resolved, missing } = resolveCueWaves(cue, audioExportIndex, legacyWaveNames);
          // A globally unique cue name keeps the simple `Audio/<cue>.cue.json`; a duplicate keeps its
          // package selector, so two same-named cues in different folders both survive.
          const relative = (cueNameCounts.get(cue.name.toLowerCase()) ?? 0) > 1
            ? `Audio/${sidecar.selector}/${cue.name}.cue.json`
            : `Audio/${cue.name}.cue.json`;
          const output = assertContained(promotion, relative);
          await mkdir(dirname(output), { recursive: true });
          const body = `${JSON.stringify(resolved, null, 2)}\n`;
          await writeFile(output, body);
          soundCues.push({
            name: cue.name,
            package: cueSourcePackage(sidecar.selector),
            file: relative,
            bytes: Buffer.byteLength(body),
            sha256: createHash("sha256").update(body).digest("hex"),
            waves: resolvedCueWaveLeaves(resolved),
            missingWaves: missing,
          });
          for (const wave of missing) {
            warnings.push(`${cue.name}: WavePlayer names ${wave}, which no exported SoundWave in this import matched; the soft asset path is kept and the wave is reported as missing.`);
          }
        } catch (error) {
          failed.push({ package: cueSourcePackage(sidecar.selector), reason: `SoundCue packaging failed: ${error instanceof Error ? error.message : "unknown error"}` });
        }
      }
      if (soundCues.length > 0) log(`Promoted ${soundCues.length} SoundCue graph${soundCues.length === 1 ? "" : "s"}.`);
    }

    for (const entry of dataPackages) {
      const source = dataSources.get(entry.file);
      if (!source) continue;
      const name = basename(entry.package, extname(entry.package));
      const relativeJson = `data/${entry.package.slice(0, -extname(entry.package).length)}.json`;
      const output = assertContained(promotion, relativeJson);
      try {
        if ((await stat(source)).size > 256 * 1024 * 1024) throw new Error("JSON exceeds the 256 MiB safety limit");
        const data = await readFile(source);
        const parsed: unknown = JSON.parse(data.toString("utf8"));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("converter output must be a JSON object");
        }
        await mkdir(dirname(output), { recursive: true });
        await writeFile(output, data);
        dataAssets.push({
          name,
          package: entry.package,
          className: entry.dataClass ?? "Unknown",
          json: relativeJson,
          bytes: data.byteLength,
          sha256: createHash("sha256").update(data).digest("hex"),
        });
      } catch (error) {
        await rm(output, { force: true });
        failed.push({
          package: entry.package,
          reason: `Structured-data packaging failed: ${error instanceof Error ? error.message : "unknown error"}`,
        });
      }
    }
    if (dataAssets.length > 0) log(`Promoted ${dataAssets.length} reusable structured-data JSON file${dataAssets.length === 1 ? "" : "s"}.`);

    for (const entry of textureStackPackages) {
      const descriptorPath = textureStackSources.get(entry.file);
      if (!descriptorPath) continue;
      const name = basename(entry.package, extname(entry.package));
      const relativeBase = `textures3d/${entry.package.slice(0, -extname(entry.package).length)}`;
      const relativeData = `${relativeBase}.rgba`;
      const relativeManifest = `${relativeBase}.texture.json`;
      const outputData = assertContained(promotion, relativeData);
      const outputManifest = assertContained(promotion, relativeManifest);
      try {
        const descriptor = JSON.parse(await readFile(descriptorPath, "utf8")) as Record<string, unknown>;
        const sourceClass = descriptor.Class;
        const sourceWidth = descriptor.Width;
        const sourceHeight = descriptor.Height;
        const sourceDepth = descriptor.Depth;
        const layout = descriptor.Layout;
        const layers = descriptor.Layers;
        if (!TEXTURE_STACK_CLASSES.has(String(sourceClass)) || sourceClass !== entry.textureStackClass) {
          throw new Error(`descriptor class ${String(sourceClass)} does not match ${entry.textureStackClass ?? "the package"}`);
        }
        if (![sourceWidth, sourceHeight, sourceDepth].every((value) =>
          typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 65_536,
        )) throw new Error("descriptor dimensions are invalid");
        if ((layout !== "layers" && layout !== "vertical-atlas") || !Array.isArray(layers) ||
          layers.some((layer) => typeof layer !== "string" || !/^[-A-Za-z0-9_.]+\.(?:png|hdr)$/i.test(layer))) {
          throw new Error("descriptor layer layout is invalid");
        }
        if (layers.some((layer) => extname(String(layer)).toLowerCase() !== ".png")) {
          throw new Error("HDR multidimensional textures require a floating-point output path that is not yet available");
        }
        const width = sourceWidth as number;
        const height = sourceHeight as number;
        const depth = sourceDepth as number;
        if (layout === "layers" && layers.length !== depth) {
          throw new Error(`descriptor declares ${depth} layers but contains ${layers.length}`);
        }
        if (layout === "vertical-atlas" && layers.length !== 1) {
          throw new Error("vertical atlas must contain exactly one image");
        }
        if (sourceClass === "TextureCubeArray" && depth % 6 !== 0) {
          throw new Error(`cube-array depth ${depth} is not divisible by six faces`);
        }
        const scale = request.maxTextureSize === undefined
          ? 1
          : Math.min(1, request.maxTextureSize / Math.max(width, height));
        const outputWidth = Math.max(1, Math.round(width * scale));
        const outputHeight = Math.max(1, Math.round(height * scale));
        const expectedBytes = outputWidth * outputHeight * depth * 4;
        if (!Number.isSafeInteger(expectedBytes) || expectedBytes > 1024 ** 3) {
          throw new Error("decoded RGBA8 texture stack would exceed the 1 GiB safety limit");
        }
        const { default: sharp } = await import("sharp");
        const rawLayers: Buffer[] = [];
        if (layout === "layers") {
          for (const layer of layers as string[]) {
            const layerPath = assertContained(dirname(descriptorPath), layer);
            const image = sharp(await readFile(layerPath), { limitInputPixels: 268_435_456, unlimited: true });
            const metadata = await image.metadata();
            if (metadata.width !== width || metadata.height !== height) {
              throw new Error(`${layer} is ${metadata.width ?? "?"}x${metadata.height ?? "?"}; expected ${width}x${height}`);
            }
            rawLayers.push(await image
              .resize(outputWidth, outputHeight, { fit: "fill" })
              .ensureAlpha()
              .raw()
              .toBuffer());
          }
        } else {
          const atlasName = layers[0] as string;
          const atlasPath = assertContained(dirname(descriptorPath), atlasName);
          const atlasData = await readFile(atlasPath);
          const metadata = await sharp(atlasData, { limitInputPixels: 268_435_456, unlimited: true }).metadata();
          if (metadata.width !== width || metadata.height !== height * depth) {
            throw new Error(`${atlasName} is ${metadata.width ?? "?"}x${metadata.height ?? "?"}; expected ${width}x${height * depth}`);
          }
          for (let layer = 0; layer < depth; layer += 1) {
            rawLayers.push(await sharp(atlasData, { limitInputPixels: 268_435_456, unlimited: true })
              .extract({ left: 0, top: layer * height, width, height })
              .resize(outputWidth, outputHeight, { fit: "fill" })
              .ensureAlpha()
              .raw()
              .toBuffer());
          }
        }
        const data = Buffer.concat(rawLayers);
        if (data.byteLength !== expectedBytes) throw new Error(`decoded ${data.byteLength} bytes; expected ${expectedBytes}`);
        const kind = sourceClass === "VolumeTexture" ? "volume" : sourceClass === "TextureCubeArray" ? "cube-array" : "array";
        const threeTexture = kind === "volume" ? "Data3DTexture" : "DataArrayTexture";
        await mkdir(dirname(outputData), { recursive: true });
        await writeFile(outputData, data);
        await writeFile(outputManifest, `${JSON.stringify({
          name,
          kind,
          format: "RGBA8",
          width: outputWidth,
          height: outputHeight,
          depth,
          data: basename(relativeData),
          threeTexture,
        }, null, 2)}\n`);
        textureStacks.push({
          name,
          package: entry.package,
          kind,
          data: relativeData,
          manifest: relativeManifest,
          format: "RGBA8",
          threeTexture,
          width: outputWidth,
          height: outputHeight,
          depth,
          bytes: data.byteLength,
          sha256: createHash("sha256").update(data).digest("hex"),
        });
      } catch (error) {
        await rm(outputData, { force: true });
        await rm(outputManifest, { force: true });
        failed.push({
          package: entry.package,
          reason: `Multidimensional texture packaging failed: ${error instanceof Error ? error.message : "unknown error"}`,
        });
      }
    }
    if (textureStacks.length > 0) log(`Promoted ${textureStacks.length} Three.js multidimensional texture stack${textureStacks.length === 1 ? "" : "s"}.`);

    for (const entry of fontPackages) {
      const sourceStem = entry.file.slice(0, -extname(entry.file).length);
      try {
        const payloads: Buffer[] = [];
        let sourceBytes = 0;
        for (const path of [entry.file, `${sourceStem}.uexp`, `${sourceStem}.ubulk`, `${sourceStem}.uptnl`]) {
          const info = await stat(path).catch(() => undefined);
          if (!info?.isFile()) continue;
          sourceBytes += info.size;
          if (sourceBytes > 1024 ** 3) throw new Error("font package payloads exceed the 1 GiB safety limit");
          payloads.push(await readFile(path));
        }
        const extracted = extractUnrealFonts(payloads);
        if (extracted.length === 0 && offlineFontSources.has(entry.file)) {
          const descriptorPath = offlineFontSources.get(entry.file)!;
          const descriptor = parseOfflineFontDescriptor(JSON.parse(await readFile(descriptorPath, "utf8")));
          const relativeDirectory = `bitmap-fonts/${entry.package.slice(0, -extname(entry.package).length)}`;
          const outputDirectory = assertContained(promotion, relativeDirectory);
          const packaged = await writeOfflineFont({ descriptor, descriptorPath, outputDirectory });
          const manifest = `${relativeDirectory}/${packaged.manifest}`;
          const pagePaths = packaged.pages.map((page) => `${relativeDirectory}/${page}`);
          const hash = createHash("sha256").update(await readFile(assertContained(promotion, manifest)));
          for (const page of pagePaths) hash.update(await readFile(assertContained(promotion, page)));
          bitmapFonts.push({
            name: descriptor.name,
            package: entry.package,
            manifest,
            pages: pagePaths,
            glyphs: packaged.glyphs,
            distanceField: descriptor.isDistanceField,
            bytes: packaged.bytes,
            sha256: hash.digest("hex"),
          });
          continue;
        }
        if (extracted.length === 0) throw new Error("no validated embedded TTF/OTF face or offline glyph atlas was found");
        const relativeDirectory = `fonts/${entry.package.slice(0, -extname(entry.package).length)}`;
        for (const [index, font] of extracted.entries()) {
          const fallbackName = `${font.family}-${font.style}`;
          const faceName = (font.postscriptName ?? fallbackName)
            .normalize("NFKD")
            .replace(/[^-A-Za-z0-9_.]+/g, "-")
            .replace(/^-+|-+$/g, "") || `face-${index + 1}`;
          const relativeFile = `${relativeDirectory}/${String(index + 1).padStart(2, "0")}-${faceName}.${font.extension}`;
          const output = assertContained(promotion, relativeFile);
          await mkdir(dirname(output), { recursive: true });
          await writeFile(output, font.data);
          const normalizedStyle = `${font.style} ${font.postscriptName ?? ""}`.toLowerCase();
          const weight = normalizedStyle.includes("black") ? 900
            : normalizedStyle.includes("extra bold") || normalizedStyle.includes("extrabold") ? 800
            : normalizedStyle.includes("bold") ? 700
            : normalizedStyle.includes("semi") ? 600
            : normalizedStyle.includes("medium") ? 500
            : normalizedStyle.includes("light") ? 300
            : normalizedStyle.includes("thin") ? 100
            : 400;
          fonts.push({
            name: font.postscriptName ?? fallbackName,
            package: entry.package,
            file: relativeFile,
            mimeType: font.mimeType,
            family: font.family,
            style: font.style,
            weight,
            fontStyle: normalizedStyle.includes("italic") || normalizedStyle.includes("oblique") ? "italic" : "normal",
            bytes: font.data.byteLength,
            sha256: font.sha256,
          });
        }
      } catch (error) {
        failed.push({
          package: entry.package,
          reason: `Font packaging failed: ${error instanceof Error ? error.message : "unknown error"}`,
        });
      }
    }
    if (fonts.length > 0) log(`Promoted ${fonts.length} browser-loadable font face${fonts.length === 1 ? "" : "s"}.`);
    if (bitmapFonts.length > 0) log(`Promoted ${bitmapFonts.length} Three.js bitmap font atlas${bitmapFonts.length === 1 ? "" : "es"}.`);

    const spriteRecords = new Map<string, { descriptor: PaperSpriteDescriptor; source: string }>();
    for (const source of paperSpriteSources) {
      try {
        const descriptor = parsePaperSpriteDescriptor(JSON.parse(await readFile(source.descriptor, "utf8")));
        const packagePath = paperObjectPathToPackage(descriptor.packagePath, descriptor.name);
        const key = packagePath.toLowerCase();
        if (!spriteRecords.has(key)) spriteRecords.set(key, { descriptor, source: source.descriptor });
      } catch (error) {
        failed.push({
          package: source.entry.package,
          reason: `PaperSprite descriptor failed: ${error instanceof Error ? error.message : "unknown error"}`,
        });
      }
    }
    const spriteByPackage = new Map<string, ImportedSprite>();
    const spritesByName = new Map<string, ImportedSprite[]>();
    for (const [packageKey, record] of spriteRecords) {
      const packagePath = paperObjectPathToPackage(record.descriptor.packagePath, record.descriptor.name);
      const relativeGlb = `Sprites/${packagePath.slice(0, -extname(packagePath).length)}.glb`;
      const output = assertContained(promotion, relativeGlb);
      try {
        await mkdir(dirname(output), { recursive: true });
        const packaged = await writePaperSpriteGlb({
          descriptor: record.descriptor,
          texturePath: assertContained(dirname(record.source), record.descriptor.texture),
          outputPath: output,
          maxTextureSize: request.maxTextureSize,
        });
        await validateGlb(output);
        const data = await readFile(output);
        const imported: ImportedSprite = {
          name: record.descriptor.name,
          package: packagePath,
          glb: relativeGlb,
          vertices: packaged.vertices,
          widthMetres: packaged.widthMetres,
          heightMetres: packaged.heightMetres,
          textureWidth: packaged.textureWidth,
          textureHeight: packaged.textureHeight,
          bytes: packaged.bytes,
          sha256: createHash("sha256").update(data).digest("hex"),
        };
        sprites.push(imported);
        spriteByPackage.set(packageKey, imported);
        const sameName = spritesByName.get(imported.name.toLowerCase()) ?? [];
        sameName.push(imported);
        spritesByName.set(imported.name.toLowerCase(), sameName);
      } catch (error) {
        await rm(output, { force: true });
        failed.push({ package: packagePath, reason: `PaperSprite packaging failed: ${error instanceof Error ? error.message : "unknown error"}` });
      }
    }
    if (sprites.length > 0) log(`Promoted ${sprites.length} PaperSprite GLB${sprites.length === 1 ? "" : "s"}.`);

    for (const entry of paperPackages.filter((candidate) => candidate.paperClass === "PaperFlipbook")) {
      const source = paperFlipbookSources.get(entry.file);
      if (!source) continue;
      const relativeManifest = `Flipbooks/${entry.package.slice(0, -extname(entry.package).length)}.flipbook.json`;
      const output = assertContained(promotion, relativeManifest);
      try {
        const descriptor: PaperFlipbookDescriptor = parsePaperFlipbookDescriptor(JSON.parse(await readFile(source, "utf8")));
        const unresolved = new Set<string>();
        const frames = descriptor.frames.map((frame) => {
          const framePackage = paperObjectPathToPackage(frame.spritePath, frame.sprite);
          const exact = spriteByPackage.get(framePackage.toLowerCase());
          const named = spritesByName.get(frame.sprite.toLowerCase());
          const sprite = exact ?? (named?.length === 1 ? named[0] : undefined);
          if (!sprite) unresolved.add(frame.spritePath || frame.sprite);
          return {
            sprite: frame.sprite,
            package: framePackage,
            glb: sprite?.glb,
            frameRun: frame.frameRun,
            durationSeconds: frame.frameRun / descriptor.framesPerSecond,
          };
        });
        if (frames.every((frame) => frame.glb === undefined)) throw new Error("none of the referenced PaperSprite frames resolved");
        const frameCount = descriptor.frames.reduce((sum, frame) => sum + frame.frameRun, 0);
        const durationSeconds = frameCount / descriptor.framesPerSecond;
        await mkdir(dirname(output), { recursive: true });
        await writeFile(output, `${JSON.stringify({
          name: descriptor.name,
          framesPerSecond: descriptor.framesPerSecond,
          frameCount,
          durationSeconds,
          frames,
        }, null, 2)}\n`);
        flipbooks.push({
          name: descriptor.name,
          package: entry.package,
          manifest: relativeManifest,
          framesPerSecond: descriptor.framesPerSecond,
          frames: frameCount,
          durationSeconds,
          unresolvedSprites: [...unresolved].sort(),
        });
        if (unresolved.size > 0) warnings.push(`${descriptor.name} has ${unresolved.size} unresolved PaperSprite reference${unresolved.size === 1 ? "" : "s"}.`);
      } catch (error) {
        await rm(output, { force: true });
        failed.push({ package: entry.package, reason: `PaperFlipbook packaging failed: ${error instanceof Error ? error.message : "unknown error"}` });
      }
    }
    if (flipbooks.length > 0) log(`Promoted ${flipbooks.length} PaperFlipbook manifest${flipbooks.length === 1 ? "" : "s"}.`);

    const tileSets = new Map<string, { descriptor: PaperTileSetDescriptor; source: string }>();
    const tileMaps: { descriptor: PaperTileMapDescriptor; source: string; entry: PackageClassification }[] = [];
    for (const source of paperTileSources) {
      try {
        const raw = JSON.parse(await readFile(source.descriptor, "utf8")) as { Class?: unknown };
        if (raw.Class === "PaperTileSet") {
          const descriptor = parsePaperTileSetDescriptor(raw);
          tileSets.set(descriptor.name.toLowerCase(), { descriptor, source: source.descriptor });
        } else if (raw.Class === "PaperTileMap") {
          tileMaps.push({ descriptor: parsePaperTileMapDescriptor(raw), source: source.descriptor, entry: source.entry });
        } else throw new Error("descriptor class is not PaperTileMap or PaperTileSet");
      } catch (error) {
        failed.push({ package: source.entry.package, reason: `PaperTile descriptor failed: ${error instanceof Error ? error.message : "unknown error"}` });
      }
    }
    for (const tileMap of tileMaps) {
      const tileSet = tileSets.get(tileMap.descriptor.selectedTileSet.toLowerCase());
      if (!tileSet) {
        failed.push({ package: tileMap.entry.package, reason: `PaperTileMap packaging failed: referenced tile set ${tileMap.descriptor.selectedTileSet} was not decoded` });
        continue;
      }
      const relativeGlb = `Models/${tileMap.entry.package.slice(0, -extname(tileMap.entry.package).length)}.glb`;
      const output = assertContained(promotion, relativeGlb);
      try {
        await mkdir(dirname(output), { recursive: true });
        const packaged = await writePaperTileMapGlb({
          map: tileMap.descriptor,
          tileSet: tileSet.descriptor,
          texturePath: assertContained(dirname(tileSet.source), tileSet.descriptor.texture),
          outputPath: output,
        });
        const validated = await validateGlb(output);
        models.push({
          name: tileMap.descriptor.name,
          package: tileMap.entry.package,
          kind: "static",
          glb: relativeGlb,
          bytes: validated.bytes,
          sha256: validated.sha256,
          vertices: packaged.vertices,
          primitives: 1,
          skins: 0,
          joints: 0,
          morphTargets: 0,
          animations: 0,
          boundsMetres: packaged.bounds,
          materials: [],
        });
        log(`Packaged ${relativeGlb} from ${packaged.tiles} PaperTileMap cells.`);
      } catch (error) {
        await rm(output, { force: true });
        failed.push({ package: tileMap.entry.package, reason: `PaperTileMap packaging failed: ${error instanceof Error ? error.message : "unknown error"}` });
      }
    }

    // A modern level or prefab whose conversion did not produce a scene source was already reported
    // above; reconstructing it again would only add a second, misleading ENOENT failure.
    const sceneEntries = [
      ...mapPackages.filter((entry) => sceneSourcePaths.has(entry.file)),
      ...[...modernMapPackages, ...modernPrefabPackages].filter((entry) => sceneSourcePaths.has(entry.file)),
    ];
    const sceneBasenameCounts = new Map<string, number>();
    for (const entry of sceneEntries) {
      const key = basename(entry.package, extname(entry.package)).toLowerCase();
      sceneBasenameCounts.set(key, (sceneBasenameCounts.get(key) ?? 0) + 1);
    }
    for (const entry of sceneEntries) {
      const name = basename(entry.package, extname(entry.package));
      try {
        const source = parseUnrealSceneSource(
          await readFile(sceneSourcePaths.get(entry.file) ?? join(sceneSources, `${name}.scene-source.json`), "utf8"),
        );
        const scopedSceneModels = modernSceneModelsByFile.get(entry.file) ?? [];
        const scene = await assembleSceneGlb({
          source,
          package: entry.package,
          outputRoot: promotion,
          ...((sceneBasenameCounts.get(name.toLowerCase()) ?? 0) > 1
            ? { outputStem: entry.package.slice(0, -extname(entry.package).length) }
            : {}),
          models: [
            ...models.filter((model) => !modernSceneModelPackages.has(model.package)),
            ...scopedSceneModels,
            ...sprites.map((sprite) => ({ name: sprite.name, glb: sprite.glb })),
          ],
          bitmapFonts: bitmapFonts.map((font) => ({ name: font.name, manifest: font.manifest })),
          effectDescriptors: effects.map((effect) => ({ descriptor: effect.descriptor, package: effect.package })),
          validate: validateGlb,
        });
        scenes.push(scene);
        if (scene.unresolvedMeshes.length > 0) {
          warnings.push(
            `${scene.name} references ${scene.unresolvedMeshes.length} meshes that were not imported: ${scene.unresolvedMeshes.slice(0, 5).join(", ")}${scene.unresolvedMeshes.length > 5 ? ` and ${scene.unresolvedMeshes.length - 5} more` : ""}.`,
          );
        }
        if (scene.generatedEnginePrimitives.length > 0) {
          warnings.push(
            `${scene.name} generated installation-only Unreal Engine primitives not shipped in the pack: ${scene.generatedEnginePrimitives.join(", ")}.`,
          );
        }
        if (scene.blueprintComponents > 0) {
          warnings.push(
            `${scene.name} reconstructed ${scene.blueprintComponents} serialized Blueprint component defaults without executing Blueprint bytecode.`,
          );
        }
        if (scene.instances > 0) {
          warnings.push(
            `${scene.name} decoded ${scene.resolvedInstances}/${scene.instances} ISM/HISM/foliage placements into ${scene.instanceGroups} EXT_mesh_gpu_instancing group${scene.instanceGroups === 1 ? "" : "s"}.`,
          );
        }
        if (scene.landscapes > 0) {
          warnings.push(
            `${scene.name} decoded ${scene.landscapeVertices} Unreal Landscape heightfield vertices across ${scene.landscapes} components; material ${scene.landscapes === 1 ? "identity is" : "identities are"} preserved with neutral PBR shading.`,
          );
        }
        if (scene.approximatedAreaLights > 0) {
          warnings.push(
            `${scene.name} maps ${scene.approximatedAreaLights} Unreal rectangular area lights to KHR_lights_punctual point lights; their original dimensions remain in node extras and the scene manifest.`,
          );
        }
        if (scene.omittedActors.length > 0) {
          warnings.push(
            `${scene.name} reports ${scene.omittedActors.length} serialized component or behavior omission${scene.omittedActors.length === 1 ? "" : "s"}: ${scene.omittedActors.slice(0, 5).map((entry) => `${entry.actor}/${entry.component} (${entry.sourceClass})`).join(", ")}${scene.omittedActors.length > 5 ? ` and ${scene.omittedActors.length - 5} more` : ""}.`,
          );
        }
        log(
          `Packaged ${scene.glb} with ${scene.resolvedActors}/${scene.actors} mesh actors, ${scene.resolvedInstances}/${scene.instances} mesh instances, and ${scene.landscapes} landscape components.`,
        );
      } catch (error) {
        failed.push({
          package: entry.package,
          reason: `Level reconstruction failed: ${error instanceof Error ? error.message : "unknown error"}`,
        });
      }
    }

    if (
      models.length === 0 &&
      scenes.length === 0 &&
      textures.length === 0 &&
      cubemaps.length === 0 &&
      standaloneMaterials.length === 0 &&
      audio.length === 0 &&
      dataAssets.length === 0 &&
      textureStacks.length === 0 &&
      fonts.length === 0 &&
      bitmapFonts.length === 0 &&
      sprites.length === 0 &&
      flipbooks.length === 0 &&
      strands.length === 0 &&
      dataTextures.length === 0 &&
      soundCues.length === 0 &&
      physicsAssets.length === 0 &&
      // An animation logic package (blend space, montage) or a clip sidecar is a promoted output, so a
      // logic-only import is not empty.
      animationLogic.length === 0 &&
      animationSidecars.length === 0 &&
      effects.length === 0
    ) {
      const reasons = failed.slice(0, 5).map((entry) => `${entry.package}: ${entry.reason}`);
      const more = failed.length > reasons.length ? ` (+${failed.length - reasons.length} more)` : "";
      throw new ImportError(
        "UNREAL_EXPORT_EMPTY",
        "No package produced a valid model, texture, RGBA16F data texture, cubemap, material, audio, font, bitmap font, sprite, flipbook, data asset, texture stack, strand, scene, or effect descriptor; nothing was promoted." +
          (reasons.length > 0 ? ` Failures — ${reasons.join("; ")}${more}.` : ""),
      );
    }

    const sections = models.flatMap((model) => model.materials);
    const coverage = {
      sections: sections.length,
      textured: sections.filter((section) => section.textured).length,
      exact: sections.reduce(
        (sum, section) => sum + section.bindings.filter((binding) => binding.confidence === "exact").length,
        0,
      ),
      heuristic: sections.reduce(
        (sum, section) => sum + section.bindings.filter((binding) => binding.confidence === "heuristic").length,
        0,
      ),
      unsupported: sections.reduce((sum, section) => sum + section.unsupported.length, 0),
      unresolved: sections.filter((section) => !section.resolved).length,
      graphBaked: sections.filter((section) => section.graph?.status === "baked").length,
      effect: sections.filter((section) => section.effect !== undefined).length,
    };
    if (saturatedUvs > 0) {
      warnings.push(
        `Reset ${saturatedUvs} UV components stored as the half-float saturation value (-65504) to 0; Unreal writes it for an unused or clamped UV channel.`,
      );
    }
    if (droppedTangents > 0) {
      warnings.push(
        `Dropped ${droppedTangents} zero-length TANGENT vectors UE Viewer wrote for these meshes; the runtime derives the tangent frame from UVs instead.`,
      );
    }
    if (prunedUvSets > 0) {
      warnings.push(
        `Dropped ${prunedUvSets} unused extra UV channels (TEXCOORD_1 and above); bound material coordinate sets were retained.`,
      );
    }
    if (repairedMorphDeltas > 0) {
      warnings.push(
        `Gave ${repairedMorphDeltas} seam-duplicated vertices the morph delta their twin carried; Unreal's export writes a source vertex's delta to one copy per UV or normal seam, which tears the skin open along the seam.`,
      );
    }
    if (conflictingMorphDeltas > 0) {
      warnings.push(
        `${conflictingMorphDeltas} seam-duplicated vertex groups carry two different non-zero morph deltas; both were kept, because either value would move a vertex the source placed elsewhere.`,
      );
    }
    if (coverage.unresolved > 0) {
      warnings.push(
        `${coverage.unresolved} mesh sections had no material UE Viewer could resolve; they are named "<mesh>_unresolved_section_<n>" and carry a neutral grey, not a debug colour.`,
      );
    }
    const effectSections = sections.filter((section) => section.effect !== undefined);
    if (effectSections.length > 0) {
      const byKind = (kind: string): number => effectSections.filter((section) => section.effect?.kind === kind).length;
      warnings.push(
        `${effectSections.length} material sections have no albedo by design and are not failures (${byKind("emissive")} emissive-only effect, ${byKind("engine-default-material")} engine default material, ${byKind("particle")} particle material, ${byKind("additive-blend")} additive or modulate blend, ${byKind("no-base-colour")} with no colour output); each carries "effect" with the reason.`,
      );
    }
    if (coverage.textured < coverage.sections) {
      warnings.push(
        `${coverage.sections - coverage.textured} material sections have no base colour texture and use an explicit named PBR fallback.`,
      );
    }
    const materialLimitations = [...new Set(sections.flatMap((section) => section.limitations))];
    for (const limitation of materialLimitations) warnings.push(`Material reconstruction: ${limitation}`);

    const report: ImportReport = {
      importer: { name: "threenative-asset-mcp", version: IMPORTER_VERSION },
      source: {
        kind: request.sourceKind ?? "local-directory",
        path: sourceDir,
        listingId: request.listingId,
        engine: request.engine,
        fileCount: files.length,
        totalBytes,
        sourceHash,
      },
      entitlement: {
        provider: request.listingId ? "fab" : "local",
        authenticatedDownload: request.authenticatedDownload ?? false,
        acquisition: "none",
        license: request.license,
      },
      toolchain: {
        umodel: umodel.version,
        fabcli: request.fabcliVersion,
        uncookedConverter: uncookedConverter?.version,
        modernConverter: modernConverter?.version,
      },
      cacheKey,
      reused: false,
      materials: coverage.textured === coverage.sections && materialLimitations.length === 0 ? "complete" : "degraded",
      counts: {
        packages: candidates.length,
        exported: models.length,
        textures: textures.length,
        cubemaps: cubemaps.length,
        materialAssets: standaloneMaterials.length,
        audio: audio.length,
        dataAssets: dataAssets.length,
        textureStacks: textureStacks.length,
        dataTextures: dataTextures.length,
        fonts: fonts.length,
        bitmapFonts: bitmapFonts.length,
        sprites: sprites.length,
        flipbooks: flipbooks.length,
        scenes: scenes.length,
        strands: strands.length,
        soundCues: soundCues.length,
        physicsAssets: physicsAssets.length,
        animationLogic: animationLogic.length,
        animationClips: animationSidecars.length,
        effects: effects.length,
        skipped: skipped.length,
        failed: failed.length,
      },
      models,
      textures,
      cubemaps,
      materialAssets: standaloneMaterials,
      audio,
      dataAssets,
      textureStacks,
      dataTextures,
      fonts,
      bitmapFonts,
      sprites,
      flipbooks,
      scenes,
      strands,
      soundCues,
      physicsAssets,
      animationLogic,
      animationClips: animationSidecars,
      effects,
      skipped,
      failed,
      materialCoverage: coverage,
      transforms,
      sidecarTextures: [...sidecars.keys()].sort().map((name) => `textures/${name}.png`),
      warnings,
      durationMs: Date.now() - started,
    };

    await writeFile(join(promotion, "import-report.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (provenance) {
      const lines = await writeLicenseSidecars(promotion, await importedFiles(promotion), provenance);
      if (!request.projectRoot) await writeCredits(promotion, lines);
      await rename(promotion, outputDir);
      if (request.projectRoot) await writeCredits(request.projectRoot, lines);
    } else {
      await rename(promotion, outputDir);
    }
    // The staging PNGs are still on disk here and are removed in `finally`.
    if (request.proofSources) await request.proofSources(proofByGlb, report);
    log(
      `Promoted ${models.length} model GLB${models.length === 1 ? "" : "s"}, ${textures.length} texture PNG${textures.length === 1 ? "" : "s"}, ${dataTextures.length} RGBA16F data texture${dataTextures.length === 1 ? "" : "s"}, ${cubemaps.length} cubemap environment map${cubemaps.length === 1 ? "" : "s"}, ${textureStacks.length} multidimensional texture stack${textureStacks.length === 1 ? "" : "s"}, ${standaloneMaterials.length} material asset${standaloneMaterials.length === 1 ? "" : "s"}, ${audio.length} audio file${audio.length === 1 ? "" : "s"}, ${fonts.length} font face${fonts.length === 1 ? "" : "s"}, ${bitmapFonts.length} bitmap font${bitmapFonts.length === 1 ? "" : "s"}, ${sprites.length} sprite GLB${sprites.length === 1 ? "" : "s"}, ${flipbooks.length} flipbook manifest${flipbooks.length === 1 ? "" : "s"}, ${dataAssets.length} data JSON file${dataAssets.length === 1 ? "" : "s"}, and ${scenes.length} scene GLB${scenes.length === 1 ? "" : "s"} to ${outputDir}.`,
    );
    return report;
  } catch (error) {
    await rm(promotion, { recursive: true, force: true });
    throw error;
  } finally {
    if (!request.keepStaging) await rm(staging, { recursive: true, force: true });
  }
}
