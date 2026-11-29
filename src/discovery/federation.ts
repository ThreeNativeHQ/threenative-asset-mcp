import { checkLicense, identifyLicense, restrictedLicense } from "./license.js";
import { fromAsset, gameAssets, gameRoot, ProjectRootSchema } from "./provenance.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { DirectAssetDownloader } from "../download/direct-asset-downloader.js";
import { ASSET_SOURCES } from "../tools/source-directory.js";
import { acquire, detailIdentity, validateFiles } from "./acquisition.js";
import {
  AssetSchema,
  AssetTypeSchema,
  assetId,
  CLOSE_MATCH_LIMIT,
  CLOSE_WORD_LIMIT,
  CLOSE_WORD_MAX_LENGTH,
  WORD,
  type Asset,
  type AssetAdapter,
  type AssetCloseMatch,
  type AssetDetail,
  type Selection,
} from "./types.js";

export const AssetSearchInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(200),
  types: z
    .array(AssetTypeSchema)
    .min(1)
    .max(4)
    .default(["3d-model", "texture", "hdri", "animation"]),
  providers: z
    .array(
      z
        .string()
        .regex(/^[a-z0-9-]+$/u)
        .max(100),
    )
    .min(1)
    .max(20)
    .optional(),
  freeOnly: z.boolean().default(true),
  downloadableOnly: z.boolean().default(false),
  commercialUse: z.boolean().default(false),
  attributionRequired: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).default(20),
});
export const AssetGetInputSchema = z.strictObject({
  assetId: z.string().min(3).max(800),
  format: z
    .string()
    .regex(/^[a-z0-9_-]+$/iu)
    .max(30)
    .optional(),
  resolution: z
    .string()
    .regex(/^\d+k$/iu)
    .max(10)
    .optional(),
  mapRoles: z
    .array(
      z
        .string()
        .regex(/^[a-z0-9_-]+$/iu)
        .max(40),
    )
    .min(1)
    .max(16)
    .optional(),
});
export const AssetDownloadInputSchema = z.strictObject({
  planToken: z.string().min(1).max(100),
  acceptLicense: z.literal(true),
  allowNonCommercial: z.boolean().optional(),
  projectRoot: ProjectRootSchema,
  maxBytes: z.number().int().positive().optional(),
});

export type ProviderReport = {
  provider: string;
  sourceUrl: string;
  status: "ok" | "timeout" | "error" | "rate-limited" | "auth-required" | "manual" | "skipped";
  reason: string;
  truncated: boolean;
  retryAfter?: string;
  continuation?: { tool: string; arguments: Record<string, unknown> };
};
export class FederationError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly reports?: ProviderReport[],
  ) {
    super(message);
  }
}
type Plan = {
  detail: AssetDetail;
  selection: Selection;
  adapter: AssetAdapter;
  expiresAt: number;
  identity: string;
};
export type FederationOptions = {
  concurrency?: number;
  providerTimeoutMs?: number;
  searchTimeoutMs?: number;
  planTtlMs?: number;
  toolVersion: string;
};

function bounded(
  value: number | undefined,
  environment: string | undefined,
  fallback: number,
  max: number,
): number {
  const parsed = value ?? (environment ? Number(environment) : fallback);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max)
    throw new Error("Invalid federation resource limit.");
  return parsed;
}

/**
 * A suggestion's word lists, as they arrive from a provider, not as the type says they do. Bounded
 * here as well as in the output schema: an oversized page used to pass this check and then fail the
 * whole search at the tool, where one bad row REPLACES every provider's answer with an error.
 */
function isWords(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > CLOSE_WORD_LIMIT) return false;
  // Indexed rather than `.every()`, which skips the holes of a sparse array and would let
  // `new Array(3)` through to a schema that then rejects the whole reply.
  for (let index = 0; index < value.length; index += 1) {
    const word: unknown = value[index];
    if (typeof word !== "string" || word.length > CLOSE_WORD_MAX_LENGTH) return false;
  }
  return true;
}

export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

function publicUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port) throw new Error("Invalid public provider URL.");
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.toString();
}
function publicAsset(value: Asset): Asset {
  const asset = AssetSchema.parse(value);
  return {
    ...asset,
    sourceUrl: publicUrl(asset.sourceUrl),
    license: {
      ...asset.license,
      ...(asset.license.url ? { url: publicUrl(asset.license.url) } : {}),
    },
    ...(asset.thumbnailUrl ? { thumbnailUrl: publicUrl(asset.thumbnailUrl) } : {}),
  };
}

export class AssetFederation {
  private readonly adapters: Map<string, AssetAdapter>;
  private readonly plans = new Map<string, Plan>();
  private readonly acquisitions = new Map<string, Promise<unknown>>();
  private readonly concurrency: number;
  private readonly providerTimeoutMs: number;
  private readonly searchTimeoutMs: number;
  private readonly planTtlMs: number;
  constructor(
    adapters: AssetAdapter[],
    private readonly downloader: DirectAssetDownloader,
    private readonly options: FederationOptions,
  ) {
    this.adapters = new Map(adapters.map((adapter) => [adapter.id, adapter]));
    if (this.adapters.size !== adapters.length) throw new Error("Duplicate asset adapter.");
    this.concurrency = bounded(options.concurrency, process.env.ASSET_SEARCH_CONCURRENCY, 4, 4);
    this.providerTimeoutMs = bounded(
      options.providerTimeoutMs,
      process.env.ASSET_PROVIDER_TIMEOUT_MS,
      8000,
      30000,
    );
    this.searchTimeoutMs = bounded(
      options.searchTimeoutMs,
      process.env.ASSET_SEARCH_TIMEOUT_MS,
      10000,
      60000,
    );
    this.planTtlMs = bounded(options.planTtlMs, process.env.ASSET_PLAN_TTL_MS, 300000, 900000);
  }

  async search(rawInput: z.input<typeof AssetSearchInputSchema>, callerSignal?: AbortSignal) {
    const input = AssetSearchInputSchema.parse(rawInput);
    const signal = AbortSignal.any([
      AbortSignal.timeout(this.searchTimeoutMs),
      ...(callerSignal ? [callerSignal] : []),
    ]);
    signal.throwIfAborted();
    const selected = [...new Set(input.providers ?? [...this.adapters.keys()])].sort();
    for (const provider of selected)
      if (!ASSET_SOURCES.some((source) => source.id === provider) && !this.adapters.has(provider))
        throw new FederationError("ASSET_INVALID_PROVIDER", "Unknown provider: " + provider);
    const reports: ProviderReport[] = [];
    const found = new Map<string, Asset>();
    const closeFound = new Map<string, AssetCloseMatch[]>();
    const accepts = (item: Asset) =>
      input.types.includes(item.type) &&
      (!input.freeOnly || item.free === "yes") &&
      (!input.downloadableOnly || item.canDownloadNow) &&
      (!input.commercialUse || item.license.commercialUse === "yes") &&
      (input.attributionRequired === undefined ||
        item.license.attributionRequired === (input.attributionRequired ? "yes" : "no"));
    let next = 0;
    const worker = async () => {
      while (next < selected.length) {
        const provider = selected[next++]!;
        const source = ASSET_SOURCES.find((item) => item.id === provider);
        const base = {
          provider,
          sourceUrl: source?.browseUrls[0] ?? "https://polyhaven.com/",
          truncated: false,
        };
        const adapter = this.adapters.get(provider);
        if (!adapter) {
          reports.push({
            ...base,
            status: "manual",
            reason:
              "Use the existing specialized provider tools. Generic search will not start authentication or a browser.",
            ...(source?.searchTool
              ? { continuation: { tool: source.searchTool, arguments: { query: input.query } } }
              : {}),
          });
          continue;
        }
        if (signal.aborted) {
          reports.push({
            ...base,
            status: "timeout",
            reason: "The aggregate deadline expired before this provider started.",
          });
          continue;
        }
        const providerSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(this.providerTimeoutMs),
        ]);
        try {
          const result = await abortable(
            adapter.search(input.query, input.types, Math.min(50, input.limit * 2), providerSignal),
            providerSignal,
          );
          if (result.items.length + (result.closeItems?.length ?? 0) > 100)
            throw new Error("Provider returned too many candidates.");
          const accepted: Asset[] = [];
          for (const candidate of result.items) {
            const item = publicAsset(candidate);
            if (item.provider !== provider || item.assetId !== assetId(provider, item.nativeId))
              throw new Error("Invalid provider identity.");
            if (!accepts(item)) continue;
            accepted.push(item);
          }
          // Suggestions keep the adapter's own order: only the adapter knows which category the
          // words pointed at, and a score re-sort here would drop the siblings it ranked (PRD-063).
          // They also never repeat a result or each other, so `closeMatches` cannot claim a row that
          // `results` already proves was searched.
          const seen = new Set(accepted.map((item) => item.assetId));
          const closes: AssetCloseMatch[] = [];
          for (const candidate of result.closeItems ?? []) {
            // The word lists cross a provider boundary like every other field here, so they are
            // checked here rather than at the tool, where one malformed row would fail the search
            // for every provider instead of just this one.
            if (!isWords(candidate.matchedWords) || !isWords(candidate.missingWords))
              throw new Error("Invalid provider suggestion.");
            const item = publicAsset(candidate.asset);
            if (item.provider !== provider || item.assetId !== assetId(provider, item.nativeId))
              throw new Error("Invalid provider identity.");
            if (seen.has(item.assetId) || !accepts(item)) continue;
            seen.add(item.assetId);
            closes.push({ ...candidate, asset: item });
          }
          // Both lists are complete before either is published, so a malformed suggestion cannot
          // leave this provider's results behind while its report says `error`.
          for (const item of accepted) if (!found.has(item.assetId)) found.set(item.assetId, item);
          closeFound.set(provider, closes.slice(0, CLOSE_MATCH_LIMIT));
          reports.push({
            ...base,
            status: "ok",
            reason: result.notice ?? "Bounded provider page; provider-local order retained.",
            truncated: result.truncated,
            ...(result.continuation ? { continuation: result.continuation } : {}),
          });
        } catch (error) {
          const code = (error as { code?: unknown })?.code;
          const retry = (error as { retryAfter?: unknown })?.retryAfter;
          const status = providerSignal.aborted
            ? "timeout"
            : typeof code === "string" && /RATE_LIMITED/u.test(code)
              ? "rate-limited"
              : typeof code === "string" && /AUTH_REQUIRED/u.test(code)
                ? "auth-required"
                : "error";
          // Provider messages and signed URLs are untrusted; only bounded codes/Retry-After leave this boundary.
          reports.push({
            ...base,
            status,
            reason:
              status === "timeout"
                ? "Provider request exceeded its deadline."
                : "Provider request failed; retry the existing specialized tool.",
            ...(typeof retry === "string" && /^(?:\d{1,8}|[A-Za-z0-9 :,+-]{1,100})$/u.test(retry)
              ? { retryAfter: retry }
              : {}),
          });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, selected.length) }, worker));
    callerSignal?.throwIfAborted();
    reports.sort((a, b) => a.provider.localeCompare(b.provider));
    if (!reports.some((report) => report.status === "ok"))
      throw new FederationError(
        "ASSET_ALL_PROVIDERS_FAILED",
        "All selected providers failed or require a specialized action.",
        reports,
      );
    const asked = input.query.toLowerCase();
    const words = asked.split(WORD).filter(Boolean);
    const score = (item: Asset) => {
      const title = item.title.toLowerCase();
      // The adapter ranks on the id as well as the title, and this score used to undo that: the
      // procedural element called `city-cross` is titled "Four-way intersection (city)", so a
      // search for "cross" ranked "Zebra crossing" above it — `city-civic-crosswalk` inherited the
      // query word from a substring of `crossing`. Whole tokens on both fields, and the id counts
      // the same as the title, because that is where the term a person typed usually lives.
      const idTokens = item.nativeId.toLowerCase().split(WORD).filter(Boolean);
      const titleTokens = title.split(WORD).filter(Boolean);
      const found = (word: string) =>
        titleTokens.some((token) => token === word || token.startsWith(word)) ||
        idTokens.some((token) => token === word || token.startsWith(word));
      return (
        (title === asked ? 40 : 0) +
        words.filter(found).length * 5 +
        (item.canDownloadNow ? 2 : 0) -
        // Fewer words beyond the query win, so an exact id beats the family it belongs to.
        idTokens.length * 0.5 -
        Math.min(item.providerRank, 100) / 100
      );
    };
    const freeOrder = { yes: 0, unknown: 1, no: 2 };
    const licenseOrder = (item: Asset) => {
      const license = identifyLicense(item.license.url, item.license.name);
      return license === "cc0" ? 0 : restrictedLicense(license) ? 2 : 1;
    };
    const results = [...found.values()]
      .sort(
        (a, b) =>
          freeOrder[a.free] - freeOrder[b.free] ||
          licenseOrder(a) - licenseOrder(b) ||
          score(b) - score(a) ||
          a.provider.localeCompare(b.provider) ||
          a.nativeId.localeCompare(b.nativeId),
      )
      .slice(0, input.limit)
      .map((item) => ({
        ...item,
        rankingFactors: [
          "Free results and CC0 licences first",
          "Lexical title relevance",
          "Provider-local order " + item.providerRank,
          ...(item.canDownloadNow ? ["Current guarded acquisition capability"] : []),
        ],
      }));
    return {
      results,
      closeMatches: selected
        .flatMap((provider) => closeFound.get(provider) ?? [])
        .slice(0, CLOSE_MATCH_LIMIT)
        .map(({ asset, matchedWords, missingWords }) => ({
          ...asset,
          matchedWords,
          missingWords,
        })),
      providers: reports,
      partial: reports.some((report) => report.status !== "ok"),
      searchedAt: new Date().toISOString(),
      notice: "A bounded search page, not a catalog census or global pagination cursor.",
    };
  }

  async get(rawInput: z.input<typeof AssetGetInputSchema>, callerSignal?: AbortSignal) {
    const input = AssetGetInputSchema.parse(rawInput);
    const colon = input.assetId.indexOf(":");
    const provider = input.assetId.slice(0, colon);
    let nativeId: string;
    try {
      nativeId = decodeURIComponent(input.assetId.slice(colon + 1));
    } catch {
      throw new FederationError("ASSET_INVALID_ID", "Invalid asset identity.");
    }
    const adapter = this.adapters.get(provider);
    if (
      !adapter ||
      !nativeId ||
      nativeId.length > 200 ||
      assetId(provider, nativeId) !== input.assetId
    )
      throw new FederationError("ASSET_INVALID_ID", "Invalid or unsupported asset identity.");
    const selection: Selection = {
      ...(input.format ? { format: input.format.toLowerCase() } : {}),
      ...(input.resolution ? { resolution: input.resolution.toLowerCase() } : {}),
      ...(input.mapRoles ? { mapRoles: input.mapRoles } : {}),
    };
    const signal = AbortSignal.any([
      AbortSignal.timeout(this.searchTimeoutMs),
      ...(callerSignal ? [callerSignal] : []),
    ]);
    const detail = structuredClone(
      await abortable(adapter.get(nativeId, selection, signal), signal),
    );
    detail.asset = publicAsset(detail.asset);
    if (detail.asset.assetId !== input.assetId || detail.asset.provider !== provider)
      throw new Error("Invalid provider detail identity.");
    const basic = {
      asset: detail.asset,
      selectedVariant: detail.selectedVariant,
      selectionExplanation: detail.selectionExplanation,
      alternatives: detail.alternatives,
      ...(detail.providerDetails ? { providerDetails: detail.providerDetails } : {}),
    };
    if (
      !detail.asset.canDownloadNow ||
      detail.asset.downloadStatus !== "direct" ||
      detail.asset.free !== "yes" ||
      detail.asset.license.name.toLowerCase() === "unknown" ||
      !detail.asset.license.evidence ||
      !detail.files.length
    )
      return { ...basic, plan: null };
    validateFiles(detail);
    if (Buffer.byteLength(JSON.stringify(detail)) > 64 * 1024)
      throw new Error("Asset plan metadata exceeds its byte budget.");
    for (const [token, old] of this.plans)
      if (old.expiresAt <= Date.now()) this.plans.delete(token);
    while (this.plans.size >= 100) this.plans.delete(this.plans.keys().next().value!);
    const planToken = randomUUID();
    const expiresAt = Date.now() + this.planTtlMs;
    this.plans.set(planToken, {
      detail,
      selection,
      adapter,
      expiresAt,
      identity: detailIdentity(detail),
    });
    return {
      ...basic,
      plan: {
        planToken,
        expiresAt: new Date(expiresAt).toISOString(),
        selectedVariant: detail.selectedVariant,
        files: detail.files.map(({ url: _url, ...file }) => file),
        acknowledgement: "Explicitly acknowledge the evidenced item terms; a plan is not consent.",
        maxBytes: this.downloader.byteLimit,
      },
    };
  }

  private currentPlan(token: string): Plan {
    const plan = this.plans.get(token);
    if (!plan || plan.expiresAt <= Date.now()) {
      this.plans.delete(token);
      throw new FederationError(
        "ASSET_PLAN_EXPIRED",
        "Invalid or expired acquisition plan; call asset_get again.",
      );
    }
    return plan;
  }

  async download(rawInput: z.input<typeof AssetDownloadInputSchema>, callerSignal?: AbortSignal) {
    const input = AssetDownloadInputSchema.parse(rawInput);
    const plan = this.currentPlan(input.planToken);
    checkLicense(fromAsset(plan.detail.asset).license, input.allowNonCommercial);
    const project = await gameRoot(input.projectRoot);
    const downloader = project ? this.downloader.forDirectory(await gameAssets(project)) : this.downloader;
    const maxBytes = input.maxBytes ?? this.downloader.byteLimit;
    if (maxBytes > this.downloader.byteLimit)
      throw new FederationError(
        "ASSET_INVALID_BUDGET",
        "The byte budget may only tighten the configured cap.",
      );
    const signal = AbortSignal.any([
      AbortSignal.timeout(1800000),
      ...(callerSignal ? [callerSignal] : []),
    ]);
    while (this.acquisitions.has(plan.identity))
      await abortable(
        this.acquisitions.get(plan.identity)!.catch(() => undefined),
        signal,
      );
    signal.throwIfAborted();
    this.currentPlan(input.planToken);
    const work = (async () => {
      const metadataSignal = AbortSignal.any([signal, AbortSignal.timeout(this.searchTimeoutMs)]);
      const current = await abortable(
        plan.adapter.get(plan.detail.asset.nativeId, plan.selection, metadataSignal),
        metadataSignal,
      );
      current.asset = publicAsset(current.asset);
      if (
        detailIdentity(current) !== plan.identity ||
        !current.asset.canDownloadNow ||
        current.asset.free !== "yes" ||
        current.asset.downloadStatus !== "direct"
      ) {
        this.plans.delete(input.planToken);
        throw new FederationError(
          "ASSET_PLAN_CHANGED",
          "Asset terms, capability or selected files changed; call asset_get and acknowledge again.",
        );
      }
      this.currentPlan(input.planToken);
      return acquire(plan.detail, downloader, maxBytes, this.options.toolVersion, signal, {
        projectRoot: project,
        allowNonCommercial: input.allowNonCommercial,
      });
    })();
    this.acquisitions.set(plan.identity, work);
    try {
      return await work;
    } finally {
      if (this.acquisitions.get(plan.identity) === work) this.acquisitions.delete(plan.identity);
    }
  }
}
