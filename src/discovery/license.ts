import { z } from "zod";

export const LicenseSchema = z.enum([
  "cc0", "cc-by", "cc-by-sa", "cc-by-nc", "cc-by-nd", "editorial",
  "proprietary", "ai-generated", "mit", "ofl", "unknown",
]);
export type AssetLicense = z.infer<typeof LicenseSchema>;

export function identifyLicense(...evidence: (string | undefined)[]): AssetLicense {
  const tags = evidence.flatMap((value) => value
    ? [value.toLowerCase().replace(/[^a-z0-9]/g, "")]
    : []);
  if (tags.some((tag) => /editorial/.test(tag))) return "editorial";
  if (tags.some((tag) => /bync|noncommercial|attributionnc/.test(tag))) return "cc-by-nc";
  if (tags.some((tag) => /bynd|noderiv|attributionnd/.test(tag))) return "cc-by-nd";
  for (const compact of tags) {
    if (/cc0|publicdomainzero/.test(compact)) return "cc0";
    if (/^(cc)?bysa|creativecommonsorglicensesbysa|attributionsharealike/.test(compact)) return "cc-by-sa";
    if (/^by(?:\d+)?$|^ccby(?:\d|$)|creativecommonsorglicensesby|creativecommonsattribution|ccattribution/.test(compact)) return "cc-by";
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
