import { describe, expect, it } from "vitest";
import { z } from "zod";

import catalog from "../src/rig/animation-catalog.json" with { type: "json" };

// Studio reads this file directly from the installed MCP at server startup.
const studioCatalog = z.object({
  clips: z.array(z.object({
    id: z.string().min(1),
    library: z.enum(["ual1", "ual2"]),
    name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/u),
    variant: z.enum(["in_place", "root_motion"]),
    durationSeconds: z.number().nonnegative(),
    calibration: z.boolean(),
    donor: z.object({
      url: z.url({ protocol: /^https$/u, hostname: /^github\.com$/u }),
      bytes: z.number().int().positive(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    }),
  })),
});

describe("Studio's installed UAL catalog contract", () => {
  it("accepts every pin and has both motion variants for each clip ID", () => {
    const { clips } = studioCatalog.parse(catalog);
    const variants = new Map<string, string[]>();
    for (const clip of clips) {
      const group = variants.get(clip.id) ?? [];
      group.push(clip.variant);
      variants.set(clip.id, group);
    }
    expect(variants.size).toBeGreaterThan(0);
    for (const [id, group] of variants) {
      expect(group.sort(), id).toEqual(["in_place", "root_motion"]);
    }
  });
});
