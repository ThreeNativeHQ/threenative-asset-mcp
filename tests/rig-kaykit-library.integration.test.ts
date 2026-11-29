import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NodeIO } from "@gltf-transform/core";
import { Matrix4, Quaternion, Vector3 } from "three";
import { expect, it } from "vitest";

import { acquireDonor, acquireVerifiedSource } from "../src/rig/acquire.js";
import { pinnedDonorFor } from "../src/rig/catalog.js";
import { createAssetRetargetAnimationsHandler } from "../src/tools/rig.js";

it("retargets KayKit's traveling left strafe onto the pinned UAL mannequin", async () => {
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
      clips: [{ id, variant: "root_motion" }],
    });
    expect(result).toMatchObject({
      structuredContent: {
        status: "retargeted",
        clips: [{ id, jointTracks: 65, rootDisplacement: expect.any(Number) }],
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
    const pelvis = root.listSkins()[0]!.listJoints().find((joint) => joint.getName() === "pelvis")!;
    const rootJoint = pelvis.getParentNode()!;
    const array = (name: string, path: "rotation" | "translation") => clip!.listChannels().find(
      (channel) => channel.getTargetPath() === path && channel.getTargetNode()!.getName() === name,
    )!.getSampler()!.getOutput()!.getArray()!;
    const hips = array("pelvis", "translation");
    const rootTranslation = array("root", "translation");
    const rootRotation = array("root", "rotation");
    const thigh = array("thigh_l", "rotation");
    expect(thigh.length).toBeGreaterThan(8);
    const worldHips = (last: boolean) => new Vector3().fromArray(hips, last ? hips.length - 3 : 0)
      .applyQuaternion(new Quaternion().fromArray(rootRotation, last ? rootRotation.length - 4 : 0))
      .add(new Vector3().fromArray(rootTranslation, last ? rootTranslation.length - 3 : 0))
      .applyMatrix4(new Matrix4().fromArray(rootJoint.getParentNode()!.getWorldMatrix()));
    const displacement = worldHips(true).sub(worldHips(false));
    expect(displacement.x).toBeGreaterThan(0.4);
    expect(Math.abs(displacement.z)).toBeLessThan(0.05);

    const brokenOutput = join(projectRoot, "broken.glb");
    const retargetIncomplete = createAssetRetargetAnimationsHandler({
      loadDonor: async () => {
        const acquired = await acquireDonor({ clipId: id, variant: "root_motion", config });
        const donor = await new NodeIO().readBinary(await readFile(acquired.path));
        const skin = donor.getRoot().listSkins()[0]!;
        skin.removeJoint(skin.listJoints().find((joint) => joint.getName() === "head")!);
        return donor;
      },
    });
    const bad = await retargetIncomplete({
      target: target.path, output: brokenOutput, projectRoot,
      clips: [{ id, variant: "root_motion" }],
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
