import { z } from "zod";

export const LicenseSchema = z.enum([
  "cc0", "cc-by", "cc-by-sa", "cc-by-nc", "cc-by-nd", "editorial",
  "proprietary", "ai-generated", "mit", "ofl", "unknown",
]);
export type AssetLicense = z.infer<typeof LicenseSchema>;

export function identifyLicense(...evidence: (string | undefined)[]): AssetLicense {
  for (const value of evidence) {
    if (!value) continue;
    const compact = value.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (/editorial/.test(compact)) return "editorial";
    if (/bync|noncommercial|attributionnc/.test(compact)) return "cc-by-nc";
    if (/bynd|noderiv|attributionnd/.test(compact)) return "cc-by-nd";
    if (/cc0|publicdomainzero/.test(compact)) return "cc0";
    if (/^(cc)?bysa|attributionsharealike/.test(compact)) return "cc-by-sa";
    if (/^(cc)?by(?:\d+)?$|^creativecommonsattribution|^ccattribution/.test(compact)) return "cc-by";
    if (/^mit(?:license)?$/.test(compact)) return "mit";
    if (/^(sil)?ofl$|openfontlicense/.test(compact)) return "ofl";
    if (/aigenerated/.test(compact)) return "ai-generated";
    if (/proprietary|fabstandard|^(personal|professional)$/.test(compact)) return "proprietary";
  }
  return "unknown";
}

export function restrictedLicense(license: AssetLicense): boolean {
  return license === "cc-by-nc" || license === "cc-by-nd" || license === "editorial";
}

export class AssetLicenseError extends Error {
  readonly code = "ASSET_LICENSE_RESTRICTED";
  readonly retryable = false;
}

export function checkLicense(license: AssetLicense, allowNonCommercial?: boolean): void {
  if (restrictedLicense(license) && allowNonCommercial !== true) {
    throw new AssetLicenseError(`The asset uses ${license}. Pass allowNonCommercial: true only if your use complies with its terms.`);
  }
}
