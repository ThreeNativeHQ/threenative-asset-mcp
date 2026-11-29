import { AssetLicenseError, checkLicense, identifyLicense } from "../discovery/license.js";
import { gameAssets, gameRoot, LicenseEvidenceSchema, ProjectRootSchema, ProvenanceError, recordProvenance } from "../discovery/provenance.js";
import { z } from "zod";

import {
  DirectAssetDownloader,
  DirectAssetDownloadError,
} from "../download/direct-asset-downloader.js";

const ProviderSchema = z.enum([
  "polyhaven",
  "ambientcg",
  "smithsonian",
  "game-icons",
  "polyfork",
  "kenney",
]);

export const DirectAssetDownloadInputSchema = z.object({
  projectRoot: ProjectRootSchema,
  license: LicenseEvidenceSchema,
  allowNonCommercial: z.boolean().optional(),
  provider: ProviderSchema,
  url: z.url().max(4_096),
  fileName: z.string().trim().min(1).max(220),
  acceptLicense: z.literal(true).describe(
    "Required acknowledgement that the caller reviewed and accepts the license metadata returned by the provider's search/detail/file tools.",
  ),
});

export const DirectAssetDownloadOutputSchema = z.object({
  provider: ProviderSchema,
  fileName: z.string().max(220),
  path: z.string().max(4_096),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  alreadyExisted: z.boolean(),
  sourceUrl: z.url().max(4_096),
  licenseAcknowledged: z.literal(true),
  sizeMeters: z
    .object({
      x: z.number().nonnegative(),
      y: z.number().nonnegative(),
      z: z.number().nonnegative(),
    })
    .optional(),
});

function errorResult(error: unknown) {
  const safe =
    error instanceof ProvenanceError || error instanceof DirectAssetDownloadError || error instanceof AssetLicenseError
      ? {
          code: error.code,
          message: error.message,
          retryable: error.retryable,
        }
      : error instanceof z.ZodError
        ? {
            code: "ASSET_DOWNLOAD_INVALID_INPUT",
            message: "The direct asset download input is invalid.",
            retryable: false,
          }
        : {
            code: "ASSET_DOWNLOAD_INTERNAL",
            message: "The asset MCP could not complete the direct download.",
            retryable: false,
          };
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: JSON.stringify(safe) }],
  };
}

export function createDirectAssetDownloadHandler(
  downloader: DirectAssetDownloader,
) {
  return async (rawInput: z.input<typeof DirectAssetDownloadInputSchema>) => {
    try {
      const input = DirectAssetDownloadInputSchema.parse(rawInput);
      const declared = identifyLicense(input.license?.url, input.license?.name);
      const license = !input.license && ["polyhaven", "ambientcg"].includes(input.provider) ? "cc0" : declared;
      checkLicense(license, input.allowNonCommercial);
      const root = await gameRoot(input.projectRoot);
      const storage = root ? downloader.forDirectory(await gameAssets(root)) : downloader;
      const output = DirectAssetDownloadOutputSchema.parse(
        await storage.download({
          provider: input.provider,
          url: input.url,
          fileName: input.fileName,
          ...(input.license || input.allowNonCommercial ? {
            identity: JSON.stringify([input.url, input.license, input.allowNonCommercial === true]),
          } : {}),
        }),
      );
      await recordProvenance(root ?? storage.storageDirectory, [output.path], {
        license,
        licenseUrl: input.license?.url,
        author: input.license?.author,
        attribution: input.license?.attribution,
        source: input.provider,
        sourceUrl: input.license?.sourceUrl ?? output.sourceUrl,
        allowNonCommercial: input.allowNonCommercial,
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(output) }],
        structuredContent: output,
      };
    } catch (error) {
      return errorResult(error);
    }
  };
}
