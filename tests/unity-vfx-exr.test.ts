import { describe, expect, it } from "vitest";
import { repairUnityExr } from "../scripts/unity-vfx-exr.js";

describe("Unity VFX EXR header", () => {
  it("repairs the source header that declares three channels but contains four", () => {
    const bytes = Buffer.from("762f3101020000006368616e6e656c730063686c697374003700000041000100000000000000010000000100000042000100000000000000010000000100000047000100000000000000010000000100000052000100000000000000010000000100000000636f6d7072657373696f6e00", "hex");
    const fixed = repairUnityExr(bytes);
    expect(fixed.readUInt32LE(24)).toBe(73);
    expect(bytes.readUInt32LE(24)).toBe(55);
    expect(repairUnityExr(Buffer.from("unrelated")).toString()).toBe("unrelated");
  });
});
