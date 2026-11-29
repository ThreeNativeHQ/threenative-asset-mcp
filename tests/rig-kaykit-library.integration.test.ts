import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NodeIO } from "@gltf-transform/core";
import { Quaternion } from "three";
import { expect, it } from "vitest";

import { acquireDonor, acquireVerifiedSource } from "../src/rig/acquire.js";
import { pinnedDonorFor } from "../src/rig/catalog.js";
import { createAssetRetargetAnimationsHandler } from "../src/tools/rig.js";

it("retargets KayKit's in-place left strafe onto the pinned UAL mannequin", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "kaykit-retarget-"));
  try {
    const config = { cacheDir: join(projectRoot, "cache"), maxDownloadBytes: 1024 * 1024, downloadTimeoutMs: 10_000 };
    const id = "kaykit/Running_Strafe_Left";
    const targetPin = pinnedDonorFor("ual1/A_TPose", "in_place")!.donor;
    const target = await acquireVerifiedSource({
      id: "ual-mannequin", sourceUrl: targetPin.url, sha256: targetPin.sha256, config,
    });
    const output = join(projectRoot, "strafe.glb");
    const retarget = createAssetRetargetAnimationsHandler({ config });
    const result = await retarget({
      target: target.path, output, projectRoot, keepExistingClips: false,
      clips: [{ id, variant: "in_place" }],
    });
    expect(result).toMatchObject({
      structuredContent: {
        status: "retargeted",
        clips: [{ id, jointTracks: 65, rootDisplacement: 0 }],
        mapping: expect.arrayContaining([
          expect.objectContaining({ target: "pelvis", source: "hips" }),
          expect.objectContaining({ target: "upperarm_l", source: "upperarm.l" }),
        ]),
      },
    });

    const root = (await new NodeIO().readBinary(await readFile(output))).getRoot();
    const [clip] = root.listAnimations();
    expect(root.listAnimations().map((animation) => animation.getName())).toEqual([id]);
    for (const sampler of clip!.listSamplers()) {
      const times = sampler.getInput()!.getArray()!;
      expect(times.every((time, index) => index === 0 || time > times[index - 1]!)).toBe(true);
      for (const accessor of [sampler.getInput(), sampler.getOutput()]) {
        const values = accessor!.getArray()!;
        expect(values.length).toBeGreaterThan(0);
        expect(values.every(Number.isFinite)).toBe(true);
      }
    }
    for (const joint of ["pelvis", "thigh_l", "thigh_r"]) {
      const rotation = clip!.listChannels().find(
        (channel) => channel.getTargetPath() === "rotation" && channel.getTargetNode()?.getName() === joint,
      );
      expect(rotation, joint).toBeDefined();
      const keys = rotation!.getSampler()!.getOutput()!;
      const first = new Quaternion().fromArray(keys.getElement(0, [])).normalize();
      const angles = Array.from({ length: keys.getCount() }, (_, index) =>
        first.angleTo(new Quaternion().fromArray(keys.getElement(index, [])).normalize()),
      );
      expect(Math.max(...angles), joint).toBeGreaterThan(0.01);
    }

    const brokenOutput = join(projectRoot, "broken.glb");
    const retargetIncomplete = createAssetRetargetAnimationsHandler({
      loadDonor: async () => {
        const acquired = await acquireDonor({ clipId: id, variant: "in_place", config });
        const donor = await new NodeIO().readBinary(await readFile(acquired.path));
        const skin = donor.getRoot().listSkins()[0]!;
        skin.removeJoint(skin.listJoints().find((joint) => joint.getName() === "head")!);
        return donor;
      },
    });
    const bad = await retargetIncomplete({
      target: target.path, output: brokenOutput, projectRoot,
      clips: [{ id, variant: "in_place" }],
    });
    expect(bad).toMatchObject({
      isError: true,
      content: [{ text: expect.stringMatching(/RIG_INVALID_INPUT.*Running_Strafe_Left.*head/i) }],
    });
    await expect(access(brokenOutput)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
}, 30_000);
