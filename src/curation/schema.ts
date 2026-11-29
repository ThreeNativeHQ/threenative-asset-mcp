import { z } from "zod";

export const ABO_HOST = "amazon-berkeley-objects.s3.amazonaws.com";
export const ABO_ROOT = `https://${ABO_HOST}`;
export const PIPELINE_VERSION = 1;

export const AboId = z.string().regex(/^[A-Z0-9]{10}$/u);
export function aboGlbUrl(id: string): string {
  return `${ABO_ROOT}/3dmodels/original/${id.at(-1)}/${id}.glb`;
}
export function isAboGlbUrl(url: URL): boolean {
  const id = url.pathname.split("/").at(-1)?.slice(0, -4);
  return AboId.safeParse(id).success && url.href === aboGlbUrl(id!);
}

export const Candidate = z.object({
  nativeId: AboId,
  title: z.string().trim().min(1).max(500),
  category: z.literal("chair"),
  subtype: z.enum(["office", "other"]),
  tags: z.array(z.string()),
});
export const Measurements = z.object({
  triangles: z.number().int().positive(),
  texturePixels: z.number().int().nonnegative(),
  sizeMeters: z.object({ x: z.number().positive(), y: z.number().positive(), z: z.number().positive() }),
});
export const Hash = z.string().regex(/^[0-9a-f]{64}$/u);
export const Verdict = z.object({
  quality: z.number().int().min(1).max(5),
  branding: z.boolean(),
  defects: z.array(z.string().trim().min(1)),
});
export const ApprovedAbo = z.array(Candidate.extend({
  sha256: Hash,
  measurements: Measurements,
  verdict: Verdict.refine(({ quality, branding }) => quality >= 4 && !branding),
  pipelineVersion: z.literal(PIPELINE_VERSION),
})).refine((rows) => new Set(rows.map(({ nativeId }) => nativeId)).size === rows.length);
