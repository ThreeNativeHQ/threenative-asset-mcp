import { dirname } from "node:path";
import { AssetLicenseError, checkLicense, identifyLicense } from "../discovery/license.js";
import { gameAssets, gameRoot, ProjectRootSchema, ProvenanceError, recordProvenance } from "../discovery/provenance.js";
import { normalizeListing } from "../fab/normalize.js";
import type { AssetLookupClient } from "./get-asset.js";
import { z } from "zod";

import {
  FabClientError,
  type FabDownloadFormat,
  type FabDownloadResult,
} from "../fab/direct-transport.js";
import { parseListingId } from "./get-asset.js";

export const DownloadFreeAssetInputSchema = z.object({
  projectRoot: ProjectRootSchema,
  allowNonCommercial: z.boolean().optional(),
  listingIdOrUrl: z.string().trim().min(1).max(500),
  format: z.enum([
    "blender",
    "fbx",
    "glb",
    "gltf",
    "maya",
    "obj",
    "unity",
  ]),
  acceptFabEula: z.literal(true).describe(
    "Required acknowledgement that the user accepts the Fab EULA linked by the listing.",
  ),
});

const SizeMetersSchema = z.object({
  x: z.number().nonnegative(),
  y: z.number().nonnegative(),
  z: z.number().nonnegative(),
});

export const DownloadFreeAssetOutputSchema = z.object({
  listingId: z.string().max(100),
  format: DownloadFreeAssetInputSchema.shape.format,
  fileName: z.string().max(180),
  path: z.string().max(4_096),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  alreadyExisted: z.boolean(),
  authentication: z.literal("not-required"),
  sizeMeters: SizeMetersSchema.optional(),
});

export type DownloadFreeAssetInput = z.output<
  typeof DownloadFreeAssetInputSchema
>;
export type DownloadFreeAssetOutput = z.output<
  typeof DownloadFreeAssetOutputSchema
>;

export interface FreeAssetDownloadClient extends AssetLookupClient {
  downloadFreeAsset(request: {
    listingId: string;
    format: FabDownloadFormat;
    downloadDir?: string;
  }): Promise<FabDownloadResult>;
}

export function createDownloadFreeAssetHandler(
  client: FreeAssetDownloadClient,
) {
  return async (
    rawInput: z.input<typeof DownloadFreeAssetInputSchema>,
  ) => {
    try {
      const input = DownloadFreeAssetInputSchema.parse(rawInput);
      const listingId = parseListingId(input.listingIdOrUrl);
      const details = await client.getListing(listingId, "USD");
      const listing = normalizeListing(details.payload, "USD", details.transport);
      const freeLicenses = listing.licenses.filter((entry) => entry.isFree);
      const license = identifyLicense(...(freeLicenses.length ? freeLicenses : listing.licenses)
        .flatMap((entry) => [entry.slug, entry.name]));
      checkLicense(license, input.allowNonCommercial);
      const root = await gameRoot(input.projectRoot);
      const output = DownloadFreeAssetOutputSchema.parse(
        await client.downloadFreeAsset({
          listingId,
          format: input.format,
          ...(root ? { downloadDir: await gameAssets(root) } : {}),
        }),
      );
      await recordProvenance(root ?? dirname(output.path), [output.path], {
        license,
        source: "fab",
        sourceUrl: `https://www.fab.com/listings/${listingId}`,
        author: listing.publisher?.name,
        attribution: listing.publisher ? `${listing.title} by ${listing.publisher.name}` : undefined,
        origin: "marketplace",
        allowNonCommercial: input.allowNonCommercial,
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(output) }],
        structuredContent: output,
      };
    } catch (error) {
      const safe =
        error instanceof ProvenanceError || error instanceof FabClientError || error instanceof AssetLicenseError
          ? {
              code: error.code,
              message: error.message,
              retryable: error.retryable,
            }
          : {
              code: "FAB_INTERNAL",
              message: "The Fab provider could not complete the download.",
              retryable: false,
            };
      return {
        isError: true as const,
        content: [{ type: "text" as const, text: JSON.stringify(safe) }],
      };
    }
  };
}
