import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

/** PRD-120. ThreeNative's own asset catalog on Cloudflare, in two tiers on one host.
 *
 * PRD-137: one search, the Worker's (`/api/assets/cache/search`). With no configuration it asks without a
 * token and gets ThreeNative's public seeds only. Inside a ThreeNative Studio container, which injects
 * `GATEWAY_URL` and a short-lived `GATEWAY_TOKEN` itself, the token widens it to the account's shared pool
 * and its own private models, sounds and procedural builders. A reply scoped `public` says why. Public
 * files are fetched with no token; the static manifest (`/api/assets/public/catalog.json`) is only a list,
 * cached here for ten minutes and revalidated by ETag, for `publicItem` and a seed's license. */

export const PUBLIC_ASSETS_ORIGIN = "https://gateway.threenative.com";
const CATALOG_TTL_MS = 10 * 60_000;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** A file, or its manifest or one companion member (0 to 15). */
export const THREENATIVE_FILE_PATH = new RegExp(
  `^/api/assets/(?:public|cache)/${UUID}(?:/manifest|/members/(?:[0-9]|1[0-5]))?$`,
  "u",
);
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;

export type ThreeNativeType = "model" | "texture" | "audio";
/** What a Studio cache download answers. A procedural row is a baked GLB or a legacy builder entry, so the
 * representation is the Worker's own word, never inferred from `origin`. */
export type ThreeNativeFormat = "glb" | "procedural-json" | "wav" | "ogg" | "png";

const libraryFacts = z.object({
  category: z.array(z.string().min(1).max(128)).min(1).max(64),
  durationSeconds: z.number().positive(),
  channels: z.number().int().min(1).max(2),
  loop: z.boolean(),
  attribution: z.string().min(1).max(2048),
  sourceUrl: z.url({ protocol: /^https$/u }).max(2048),
  description: z.string().optional(),
  byteSize: z.number().int().positive(),
});
type LibraryFacts = z.infer<typeof libraryFacts>;
const publicAudio = libraryFacts.extend({
  id: z.string(),
  prompt: z.string().min(1),
  tags: z.string(),
  license: z.literal("cc0"),
  author: z.string().min(1),
  contentHash: z.string().regex(/^[0-9a-f]{64}$/u),
  format: z.literal("ogg"),
});

interface AudioFilters {
  category?: string | undefined;
  minDurationSeconds?: number | undefined;
  maxDurationSeconds?: number | undefined;
}

export interface ThreeNativeItem {
  id: string;
  prompt: string;
  tags: string;
  type: ThreeNativeType;
  origin: "custom" | "procedural";
  license: string;
  author: string;
  hasPreview: boolean;
  /** `public`: a ThreeNative seed anyone may fetch; `studio`: the Studio cache, fetched with the token. */
  tier: "public" | "studio";
  slug?: string;
  audio?: LibraryFacts;
  format?: ThreeNativeFormat;
  /** SHA-256 of the stored main file, when the server names it. */
  contentHash?: string;
  /** `complete` when the Worker recorded the file self-contained with every companion stored; anything
   * else (an older entry, an older Worker) is unknown, and a download checks the file itself. */
  completeness?: "complete" | "unknown";
  /** How many companion files (source textures, reports, license, receipts) travel with it. */
  memberCount?: number;
}

/** One companion file the Worker's manifest lists, and the provenance it keeps. */
export interface ThreeNativeManifest {
  members: { index: number; path: string; role: string; bytes: number; sha256: string }[];
  provenance?: { license?: { name?: string; url?: string } };
}

const completenessOf = (value: unknown): "complete" | "unknown" =>
  value === "complete" ? "complete" : "unknown";
const countOf = (value: unknown): number | undefined => {
  const count = Number(value);
  return value !== null && value !== undefined && Number.isInteger(count) && count >= 0 && count <= 16
    ? count
    : undefined;
};

interface CatalogItem {
  id: string;
  slug: string;
  prompt: string;
  tags: string;
  type: ThreeNativeType;
  origin: "custom" | "procedural";
  license: string;
  author: string;
  hasPreview: boolean;
  completeness?: string;
  memberCount?: number;
}
interface StudioItem {
  id: string;
  prompt: string;
  tags: string;
  provider: string;
  hasPreview: boolean;
  type?: ThreeNativeType;
  origin?: "custom" | "procedural";
  format?: ThreeNativeFormat;
  license?: string;
  author?: string;
  contentHash?: string;
  completeness?: string;
  memberCount?: number;
}

const FORMATS: readonly ThreeNativeFormat[] = ["glb", "procedural-json", "wav", "ogg", "png"];
const formatOf = (value: unknown): ThreeNativeFormat | undefined =>
  FORMATS.find((format) => format === value);

/** A URI-encoded header value from the Studio cache, or `undefined`. */
function header(reply: Response, name: string): string | undefined {
  try {
    return decodeURIComponent(reply.headers.get(name) ?? "") || undefined;
  } catch {
    // A malformed escape is no value.
    return undefined;
  }
}

export class ThreeNativeError extends Error {}

export class ThreeNativeCatalogClient {
  private readonly fetch: typeof globalThis.fetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private cached?: { etag: string | null; items: CatalogItem[]; at: number };
  private retryAt = 0;

  constructor(
    options: { fetch?: typeof globalThis.fetch; env?: NodeJS.ProcessEnv; now?: () => number } = {},
  ) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
  }

  /** The Studio gateway, only when the container injected both values. */
  get gateway(): { origin: string; token: string } | undefined {
    const { GATEWAY_URL: url, GATEWAY_TOKEN: token } = this.env;
    if (!url || !token) return undefined;
    try {
      const parsed = new URL(url);
      return parsed.protocol === "https:" ? { origin: parsed.origin, token } : undefined;
    } catch {
      // A malformed GATEWAY_URL is no gateway: the public tier still answers.
      return undefined;
    }
  }

  /** The hosts a ThreeNative file may come from. */
  hosts(): string[] {
    const gateway = this.gateway;
    return [new URL(PUBLIC_ASSETS_ORIGIN).hostname, ...(gateway ? [new URL(gateway.origin).hostname] : [])];
  }

  /** The bearer token for a Studio cache file on the gateway host, and nothing for any other URL. */
  authFor(url: URL): Record<string, string> {
    const gateway = this.gateway;
    if (!gateway || url.origin !== gateway.origin || !url.pathname.startsWith("/api/assets/cache/"))
      return {};
    return { authorization: `Bearer ${gateway.token}` };
  }

  fileUrl(item: ThreeNativeItem): string {
    const gateway = this.gateway;
    return item.tier === "studio" && gateway
      ? `${gateway.origin}/api/assets/cache/${item.id}`
      : `${PUBLIC_ASSETS_ORIGIN}/api/assets/public/${item.id}`;
  }

  private publicOf(item: CatalogItem): ThreeNativeItem {
    const { completeness, memberCount, ...rest } = item;
    const count = countOf(memberCount);
    return {
      ...rest,
      completeness: completenessOf(completeness),
      tier: "public",
      ...(count === undefined ? {} : { memberCount: count }),
    };
  }

  /** A public seed by id, from the cached manifest. */
  async publicItem(id: string, signal: AbortSignal): Promise<ThreeNativeItem | undefined> {
    const item = (await this.catalog(signal)).find((entry) => entry.id === id);
    return item ? this.publicOf(item) : undefined;
  }

  async publicAudioItem(id: string, signal: AbortSignal): Promise<ThreeNativeItem | undefined> {
    if (!new RegExp(`^${UUID}$`, "u").test(id)) return undefined;
    const reply = await this.fetch(new URL(`/api/assets/public/${id}/metadata`, PUBLIC_ASSETS_ORIGIN), {
      redirect: "error", signal,
    });
    if (reply.status === 404 || reply.status === 405) return undefined;
    if (!reply.ok) throw new ThreeNativeError(`The public audio lookup answered ${reply.status}.`);
    const parsed = publicAudio.safeParse(await reply.json());
    if (!parsed.success || parsed.data.id !== id) {
      throw new ThreeNativeError("The Worker returned invalid audio metadata.");
    }
    const { id: rowId, author, license, prompt, tags, contentHash, format, ...audio } = parsed.data;
    return { id: rowId, author, license, prompt, tags, contentHash, format, audio,
      type: "audio", origin: "custom", tier: "public", hasPreview: true };
  }

  /** The one search (PRD-137): the Worker ranks, with the session token when the container injected one.
   * A refusal or an outage throws, so the caller sees it. `notice` says why shared assets were left out. */
  async search(
    query: string,
    type: ThreeNativeType,
    limit: number,
    signal: AbortSignal,
    audioFilters: AudioFilters = {},
  ): Promise<{ items: ThreeNativeItem[]; notice?: string }> {
    const gateway = this.gateway;
    const url = new URL("/api/assets/cache/search", gateway?.origin ?? PUBLIC_ASSETS_ORIGIN);
    url.searchParams.set("q", query);
    url.searchParams.set("type", type);
    url.searchParams.set("limit", String(Math.min(limit, 8)));
    for (const [key, value] of Object.entries(audioFilters)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const reply = await this.fetch(url, {
      headers: gateway ? { authorization: `Bearer ${gateway.token}` } : {},
      signal,
    });
    if (!reply.ok) {
      const error = new ThreeNativeError(`The ThreeNative asset search answered ${reply.status}.`);
      // The federation reports `rate-limited` with Retry-After for a code that names it.
      if (reply.status === 429)
        Object.assign(error, { code: "THREENATIVE_RATE_LIMITED", retryAfter: reply.headers.get("retry-after") ?? "60" });
      throw error;
    }
    const { items = [], scope } = (await reply.json()) as { items?: StudioItem[]; scope?: string };
    const why = gateway ? "this account has no asset-cache plan" : "no Studio session token (GATEWAY_TOKEN)";
    const notice = `Shared assets unavailable: ${why}. Only ThreeNative public assets were searched.`;
    // A seed's license and author are the server's facts: the Studio row's own, else the public catalog's.
    // A Worker that names neither leaves them unknown rather than assumed CC0.
    const catalog = items.some((item) => item.provider === "threenative" && item.license === undefined)
      ? await this.catalog(signal)
      : [];
    const found = items.map((item): ThreeNativeItem => {
      const seeded = item.provider === "threenative";
      const listed = seeded ? catalog.find((entry) => entry.id === item.id) : undefined;
      const format = formatOf(item.format);
      const count = countOf(item.memberCount);
      const audio = format === "ogg" ? libraryFacts.safeParse(item) : undefined;
      return {
        completeness: completenessOf(item.completeness),
        ...(count === undefined ? {} : { memberCount: count }),
        author: item.author ?? listed?.author ?? (seeded ? "unknown" : "ThreeNative Studio"),
        hasPreview: item.hasPreview,
        id: item.id,
        license: item.license ?? listed?.license ?? (seeded ? "unknown" : "ThreeNative Studio asset cache"),
        origin: item.origin ?? "custom",
        prompt: item.prompt,
        tags: item.tags,
        // A seed is fetched from the public tier: no token, and the edge cache answers.
        tier: seeded ? "public" : "studio",
        type: item.type ?? "model",
        ...(format === undefined ? {} : { format }),
        ...(audio?.success ? { audio: audio.data } : {}),
        ...(item.contentHash === undefined ? {} : { contentHash: item.contentHash }),
        ...(listed?.slug === undefined ? {} : { slug: listed.slug }),
      };
    });
    return { items: found, ...(scope === "public" ? { notice } : {}) };
  }

  /** One Studio cache row's facts from `HEAD /api/assets/cache/<id>`: its representation, prompt, license,
   * author, hash and preview, with no body and no reuse counted. `undefined` when the row is not readable
   * (absent, private to another account) or the Worker predates the HEAD answer. */
  async studioItem(id: string, origin: "custom" | "procedural", signal: AbortSignal): Promise<ThreeNativeItem | undefined> {
    const gateway = this.gateway;
    if (!gateway || !new RegExp(`^${UUID}$`, "u").test(id)) return undefined;
    const url = new URL(`/api/assets/cache/${id}`, gateway.origin);
    const reply = await this.fetch(url, {
      headers: { authorization: `Bearer ${gateway.token}` },
      method: "HEAD",
      redirect: "error",
      signal,
    }).catch(() => undefined);
    const format = reply?.ok ? formatOf(reply.headers.get("x-tn-format")) : undefined;
    if (!reply || format === undefined) return undefined;
    const seeded = header(reply, "x-tn-provider") === "threenative";
    const contentHash = reply.headers.get("x-tn-sha256") ?? undefined;
    const count = countOf(reply.headers.get("x-tn-members"));
    return {
      completeness: completenessOf(reply.headers.get("x-tn-completeness")),
      ...(count === undefined ? {} : { memberCount: count }),
      author: header(reply, "x-tn-author") ?? (seeded ? "unknown" : "ThreeNative Studio"),
      format,
      hasPreview: reply.headers.get("x-tn-preview") === "1",
      id,
      license: header(reply, "x-tn-license") ?? (seeded ? "unknown" : "ThreeNative Studio asset cache"),
      origin,
      prompt: header(reply, "x-tn-prompt") ?? id,
      tags: "",
      tier: "studio",
      type: format === "wav" ? "audio" : format === "png" ? "texture" : "model",
      ...(contentHash === undefined ? {} : { contentHash }),
    };
  }

  /** The companion manifest of a file (`<file>/manifest`), with the bytes it was read as, or `undefined`
   * when it cannot be read or is not one. */
  async manifest(
    item: ThreeNativeItem,
    signal: AbortSignal,
  ): Promise<{ manifest: ThreeNativeManifest; bytes: Uint8Array } | undefined> {
    const url = new URL(`${this.fileUrl(item)}/manifest`);
    const reply = await this.fetch(url, { headers: this.authFor(url), redirect: "error", signal }).catch(
      () => undefined,
    );
    // A manifest lists at most 16 members: anything near a megabyte is not one.
    if (!reply?.ok || Number(reply.headers.get("content-length") ?? 0) > 1024 * 1024) return undefined;
    const bytes = new Uint8Array(await reply.arrayBuffer());
    if (bytes.byteLength > 1024 * 1024) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      // Not JSON: no manifest.
      return undefined;
    }
    const members = (parsed as { members?: unknown })?.members;
    const valid =
      Array.isArray(members) &&
      members.length <= 16 &&
      members.every(
        (member: Record<string, unknown>) =>
          Number.isInteger(member?.index) &&
          typeof member.path === "string" &&
          typeof member.role === "string" &&
          Number.isSafeInteger(member.bytes) &&
          typeof member.sha256 === "string" &&
          /^[0-9a-f]{64}$/u.test(member.sha256),
      );
    return valid ? { bytes, manifest: parsed as ThreeNativeManifest } : undefined;
  }

  /** The public manifest: cached for ten minutes, revalidated by ETag, and kept (or empty) while the
   * server rate-limits this address or cannot be reached. */
  private async catalog(signal: AbortSignal): Promise<CatalogItem[]> {
    const now = this.now();
    if (this.cached && now - this.cached.at < CATALOG_TTL_MS) return this.cached.items;
    if (now < this.retryAt) return this.cached?.items ?? [];
    const reply = await this.fetch(`${PUBLIC_ASSETS_ORIGIN}/api/assets/public/catalog.json`, {
      headers: this.cached?.etag ? { "if-none-match": this.cached.etag } : {},
      signal,
    }).catch(() => undefined);
    if (reply?.status === 304 && this.cached) {
      this.cached.at = now;
      return this.cached.items;
    }
    if (reply?.status === 429) {
      const seconds = Number(reply.headers.get("retry-after"));
      this.retryAt = now + (Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000;
    }
    if (!reply?.ok) return this.cached?.items ?? [];
    const body = (await reply.json()) as { items?: CatalogItem[] };
    this.cached = { at: now, etag: reply.headers.get("etag"), items: body.items ?? [] };
    return this.cached.items;
  }

  /** Put one sound under `<directory>/threenative/` and keep an existing file. */
  async downloadAudio(
    item: ThreeNativeItem,
    directory: string,
  ): Promise<{ path: string; fileName: string; sizeBytes: number; sha256: string; alreadyExisted: boolean }> {
    if (!new RegExp(`^${UUID}$`, "u").test(item.id)) throw new ThreeNativeError("Invalid asset id.");
    await mkdir(join(directory, "threenative"), { recursive: true, mode: 0o700 });
    const folder = await realpath(join(directory, "threenative"));
    if (folder !== join(await realpath(directory), "threenative")) {
      throw new ThreeNativeError("The audio destination escapes the selected directory.");
    }
    const fileName = `${item.id}.${item.format === "ogg" ? "ogg" : "wav"}`;
    const path = join(folder, fileName);
    const existing = await lstat(path).catch(() => undefined);
    if (existing) {
      if (!existing.isFile() || existing.isSymbolicLink())
        throw new ThreeNativeError("The audio destination is not a safe regular file.");
      if (existing.size > MAX_AUDIO_BYTES) throw new ThreeNativeError("The sound is too large.");
      const bytes = await readFile(path);
      const sha256 = verifiedAudioHash(item, bytes);
      return { alreadyExisted: true, fileName, path, sha256, sizeBytes: bytes.byteLength };
    }
    const url = new URL(this.fileUrl(item));
    const reply = await this.fetch(url, {
      headers: this.authFor(url), redirect: "error", signal: AbortSignal.timeout(60_000),
    });
    if (!reply.ok) throw new ThreeNativeError(`The ThreeNative asset answered ${reply.status}.`);
    const bytes = await readAudio(reply);
    const sha256 = verifiedAudioHash(item, bytes);
    const temporary = join(folder, `.${fileName}.${randomUUID()}.part`);
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
      await link(temporary, path);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
    return { alreadyExisted: false, fileName, path, sha256, sizeBytes: bytes.byteLength };
  }
}

async function readAudio(reply: Response): Promise<Buffer> {
  const body = reply.body;
  if (!body) throw new ThreeNativeError("The sound has no body.");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > MAX_AUDIO_BYTES) throw new ThreeNativeError("The sound is too large.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function verifiedAudioHash(item: ThreeNativeItem, bytes: Buffer): string {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (item.format === "ogg") {
    const packet = 27 + (bytes[26] ?? 0);
    if (sha256 !== item.contentHash || bytes.toString("ascii", 0, 4) !== "OggS"
      || bytes[packet] !== 1 || bytes.toString("ascii", packet + 1, packet + 7) !== "vorbis") {
      throw new ThreeNativeError("The downloaded Vorbis file does not match the catalog.");
    }
  }
  return sha256;
}
