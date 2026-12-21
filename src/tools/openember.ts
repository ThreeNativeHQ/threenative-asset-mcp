import { z } from "zod";

import {
  OPENEMBER_OUTPUTS,
  OPENEMBER_PRESETS,
  OpenEmber,
  OpenEmberError,
  type OpenEmberRequest,
} from "../openember/openember.js";

/** Budgets: at most 240 simulated frames, 64 sprite frames, a 2048 px sprite side and a 1920x1080 still. */
const MAX_FRAME = 240;
const MAX_FLIPBOOK_FRAMES = 64;
const MAX_ATLAS_SIDE = 2_048;

const ParamValueSchema = z.union([z.number(), z.boolean(), z.tuple([z.number(), z.number(), z.number()])]);

export const OpenEmberListPresetsInputSchema = z.object({}).strict();

export const OpenEmberGenerateInputSchema = z
  .object({
    preset: z.enum(OPENEMBER_PRESETS).describe("Start from one of OpenEmber's embedded presets: plume and chimney for smoke, candle and explosion for fire."),
    params: z
      .record(z.string().regex(/^[a-z_]{1,40}$/), ParamValueSchema)
      .default({})
      .describe("Scene field overrides by name from openember_list_presets, e.g. {\"buoyancy\": 2.4, \"gravity\": [0, -4, 0], \"emission\": 3}. Validated against the CLI's own table."),
    outputs: z
      .array(z.enum(OPENEMBER_OUTPUTS))
      .min(1)
      .max(3)
      .default(["flipbook", "still"])
      .describe("flipbook: density-alpha atlas with a grid sidecar; still: one PNG render; vdb: density and temperature volume."),
    frames: z
      .object({ start: z.number().int().min(1).max(MAX_FRAME), end: z.number().int().min(1).max(MAX_FRAME) })
      .strict()
      .default({ start: 1, end: 128 })
      .describe("Inclusive simulation steps the sprite sheet samples."),
    resolution: z.number().int().min(16).max(128).default(64).describe("Cubic grid size. The CPU solver caps it at 32 and says so."),
    flipbookFrameSize: z.number().int().min(16).max(256).default(128).describe("Square pixel size of one sprite frame."),
    flipbookStep: z.number().int().min(1).max(8).default(2).describe("Keep every Nth step, so a sheet spans more motion."),
    flipbookFit: z.boolean().default(true).describe("Crop every frame to the subject's union alpha bounds; false keeps the whole grid view."),
    stillFrame: z.number().int().min(1).max(MAX_FRAME).default(40).describe("Simulation step the still and the VDB show; an explosion fireball is at its fullest near 30-60."),
    stillSize: z
      .object({ width: z.number().int().min(16).max(1_920), height: z.number().int().min(16).max(1_080) })
      .strict()
      .default({ width: 512, height: 512 }),
    backend: z.enum(["auto", "cpu"]).default("auto").describe("auto uses the GPU when one is found; cpu forces the 32^3 CPU solver and front-view projection."),
    acceptLicense: z.literal(true).describe("Acknowledge OpenEmber's MIT licence; its notice travels with the generated scene."),
  })
  .strict();

/** The registered schema stays a plain object for the SDK; the handler adds the cross-field budgets. */
const OpenEmberGenerateRequestSchema = OpenEmberGenerateInputSchema.superRefine((input, context) => {
    if (input.frames.start > input.frames.end) context.addIssue({ code: "custom", path: ["frames"], message: "start must not exceed end" });
    if (input.outputs.includes("flipbook")) {
      const count = Math.floor((input.frames.end - input.frames.start) / input.flipbookStep) + 1;
      if (count > MAX_FLIPBOOK_FRAMES) {
        context.addIssue({ code: "custom", path: ["frames"], message: `a sprite sheet holds at most ${MAX_FLIPBOOK_FRAMES} frames; raise flipbookStep or narrow frames` });
      }
      if (Math.ceil(Math.sqrt(count)) * input.flipbookFrameSize > MAX_ATLAS_SIDE) {
        context.addIssue({ code: "custom", path: ["flipbookFrameSize"], message: `the atlas side would exceed ${MAX_ATLAS_SIDE} px` });
      }
    }
  });

const FileSchema = z.object({
  role: z.string(),
  path: z.string().max(4_096),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  format: z.string(),
});

const LicenseOutputSchema = z.object({ spdx: z.literal("MIT"), summary: z.string(), url: z.url() });

export const OpenEmberListPresetsOutputSchema = z.object({
  presets: z.array(z.object({ name: z.string(), sim: z.record(z.string(), z.unknown()), render: z.record(z.string(), z.unknown()) })),
  parameters: z.array(
    z.object({ name: z.string(), type: z.string(), default: z.string(), help: z.string(), min: z.number().optional(), max: z.number().optional() }),
  ),
  outputs: z.array(z.string()),
  backend: z.object({
    solver: z.string(),
    gpuAvailable: z.boolean(),
    device: z.string().nullable(),
    cpuFallbackResolution: z.number(),
    note: z.string().nullable(),
  }),
  toolchain: z.object({ path: z.string(), version: z.string(), commit: z.string() }),
  license: LicenseOutputSchema,
  limitations: z.array(z.string()),
});

export const OpenEmberGenerateOutputSchema = z.object({
  preset: z.string(),
  directory: z.string().max(4_096),
  scenePath: z.string().max(4_096),
  provenancePath: z.string().max(4_096),
  alreadyExisted: z.boolean(),
  appliedParams: z.record(z.string(), ParamValueSchema),
  files: z.array(FileSchema),
  flipbook: z
    .object({
      path: z.string(),
      sidecarPath: z.string(),
      columns: z.number().int(),
      rows: z.number().int(),
      frames: z.number().int(),
      frameWidth: z.number().int(),
      frameHeight: z.number().int(),
      width: z.number().int(),
      height: z.number().int(),
      range: z.tuple([z.number().int(), z.number().int()]),
      step: z.number().int(),
      secondsPerFrame: z.number().positive(),
      fitted: z.boolean(),
      crop: z.object({ x: z.number().int(), y: z.number().int(), size: z.number().int() }).nullable(),
      source: z.string(),
      raw: z.object({ path: z.string(), columns: z.number().int(), rows: z.number().int(), frames: z.number().int(), frameWidth: z.number().int() }),
      projection: z.string(),
      colour: z.string(),
    })
    .optional(),
  still: z
    .object({
      path: z.string(),
      width: z.number().int(),
      height: z.number().int(),
      frame: z.number().int(),
      renderer: z.string(),
      background: z.string(),
      renderNote: z.string().nullable(),
    })
    .optional(),
  vdb: z.object({ path: z.string(), grids: z.array(z.string()), frame: z.number().int() }).optional(),
  backend: z.object({
    requested: z.enum(["auto", "cpu"]),
    solver: z.string(),
    fallback: z.boolean(),
    device: z.string().nullable(),
    requestedResolution: z.number().int(),
    actualResolution: z.number().int(),
    notes: z.array(z.string()),
  }),
  warnings: z.array(z.string()),
  license: LicenseOutputSchema,
  source: z.object({ repository: z.url(), commit: z.string(), cliVersion: z.string() }),
});

function failure(error: unknown) {
  const safe =
    error instanceof OpenEmberError
      ? { code: error.code, message: error.message, retryable: error.retryable }
      : error instanceof z.ZodError
        ? {
            code: "OPENEMBER_INVALID_INPUT",
            message: `The OpenEmber request is invalid: ${error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")}`.slice(0, 1_000),
            retryable: false,
          }
        : { code: "OPENEMBER_INTERNAL", message: "The asset MCP could not run OpenEmber.", retryable: false };
  return { isError: true as const, content: [{ type: "text" as const, text: JSON.stringify(safe) }] };
}

export function createOpenEmberListPresetsHandler(engine: OpenEmber) {
  return async (raw: unknown, context?: { mcpReq: { signal: AbortSignal } }) => {
    try {
      OpenEmberListPresetsInputSchema.parse(raw ?? {});
      const output = OpenEmberListPresetsOutputSchema.parse(await engine.listPresets(context ? { signal: context.mcpReq.signal } : {}));
      return { content: [{ type: "text" as const, text: JSON.stringify(output) }], structuredContent: output };
    } catch (error) {
      return failure(error);
    }
  };
}

export function createOpenEmberGenerateHandler(engine: OpenEmber) {
  return async (raw: unknown, context?: { mcpReq: { signal: AbortSignal } }) => {
    try {
      const input = OpenEmberGenerateRequestSchema.parse(raw);
      const { acceptLicense: _accepted, ...request } = input;
      const output = OpenEmberGenerateOutputSchema.parse(
        await engine.generate(request as OpenEmberRequest, context ? { signal: context.mcpReq.signal } : {}),
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(output) }], structuredContent: output };
    } catch (error) {
      return failure(error);
    }
  };
}
