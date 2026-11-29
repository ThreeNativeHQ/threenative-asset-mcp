import { Document, NodeIO } from "@gltf-transform/core";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createAssetAutoRigHandler, createAssetPreviewAnimationHandler, createAssetRetargetAnimationsHandler } from "../src/tools/rig.js";
import { BoxGeometry } from "three";

// A generated biped with solid surfaces, so the rendered pose is readable from either angle.
async function generatedBiped(): Promise<Uint8Array> {
  const document = new Document();
  const buffer = document.createBuffer();
  const mesh = document.createMesh("Mannequin");
  const body = document.createMaterial("Body").setBaseColorFactor([0.28, 0.56, 0.86, 1]).setMetallicFactor(0);
  const limbs = document.createMaterial("Limbs").setBaseColorFactor([0.83, 0.45, 0.12, 1]).setMetallicFactor(0);
  const boxes = [
    [0.25, 0.40, 0.16, 0, 0.13, 0],
    [0.18, 0.18, 0.17, 0, 0.43, 0],
    [0.39, 0.09, 0.10, 0.30, 0.27, 0],
    [0.39, 0.09, 0.10, -0.30, 0.27, 0],
    [0.10, 0.46, 0.11, 0.08, -0.30, 0],
    [0.10, 0.46, 0.11, -0.08, -0.30, 0],
  ];
  for (const [index, [width, height, depth, x, y, z]] of boxes.entries()) {
    const box = new BoxGeometry(width, height, depth, 5, 5, 3).translate(x!, y!, z!);
    const accessor = (attribute: string) => document.createAccessor().setType("VEC3")
      .setArray(new Float32Array(box.getAttribute(attribute).array)).setBuffer(buffer);
    mesh.addPrimitive(document.createPrimitive()
      .setAttribute("POSITION", accessor("position"))
      .setAttribute("NORMAL", accessor("normal"))
      .setIndices(document.createAccessor().setType("SCALAR").setArray(new Uint16Array(box.getIndex()!.array)).setBuffer(buffer))
      .setMaterial(index < 2 ? body : limbs));
    box.dispose();
  }
  document.createScene("Scene").addChild(document.createNode("Mannequin").setMesh(mesh));
  return new NodeIO().writeBinary(document);
}

it("retargets a selected user GLB animation with Mixamo names without acquiring a donor", async ({ onTestFinished }) => {
  const projectRoot = await mkdtemp(join(tmpdir(), "local-donor-"));
  onTestFinished(() => rm(projectRoot, { recursive: true, force: true }));
  const model = join(projectRoot, "biped.glb");
  const target = join(projectRoot, "target.glb");
  await writeFile(model, await generatedBiped());
  expect(await createAssetAutoRigHandler()({ target: model, output: target, projectRoot })).not.toHaveProperty("isError");

  const io = new NodeIO();
  const rig = await io.read(target);
  const mixamoNames: Record<string, string> = {
    root: "Root", pelvis: "Hips", shoulder: "Shoulder", spine: "Spine", chest: "Spine2", neck: "Neck", head: "Head",
    upper_arm: "Arm", forearm: "ForeArm", hand: "Hand", thigh: "UpLeg", shin: "Leg", foot: "Foot",
  };
  for (const node of rig.getRoot().listNodes()) if (node.getMesh()) node.setMesh(null).setSkin(null);
  for (const mesh of rig.getRoot().listMeshes()) mesh.dispose();
  const skin = rig.getRoot().listSkins()[0]!.setInverseBindMatrices(null);
  const joints = skin.listJoints();
  skin.removeJoint(joints.find((joint) => joint.getName() === "root")!);
  const hips = joints.find((joint) => joint.getName() === "pelvis")!;
  const arm = joints.find((joint) => joint.getName() === "upper_arm.L")!;
  for (const joint of joints) {
    const [base, side] = joint.getName().split(".");
    joint.setName("mixamorig:" + (side === "L" ? "Left" : side === "R" ? "Right" : "") + mixamoNames[base!]);
  }
  const buffer = rig.getRoot().listBuffers()[0]!;
  const times = rig.createAccessor().setType("SCALAR").setArray(new Float32Array([0, 0.5, 1])).setBuffer(buffer);
  const addClip = (name: string, direction: number) => {
    const identity = [0, 0, 0, 1];
    const turn = [0, 0, direction * Math.SQRT1_2, Math.SQRT1_2];
    const rotations = rig.createAccessor().setType("VEC4")
      .setArray(new Float32Array([...identity, ...turn, ...identity])).setBuffer(buffer);
    const sampler = rig.createAnimationSampler().setInput(times).setOutput(rotations);
    rig.createAnimation(name).addSampler(sampler)
      .addChannel(rig.createAnimationChannel().setSampler(sampler).setTargetNode(arm).setTargetPath("rotation"));
  };
  addClip("Wave", 1);
  addClip("Other", -1);
  const [hx, hy, hz] = hips.getTranslation();
  const motion = rig.createAccessor().setType("VEC3")
    .setArray(new Float32Array([hx, hy, hz, hx + 0.20, hy, hz, hx + 0.40, hy, hz])).setBuffer(buffer);
  const motionSampler = rig.createAnimationSampler().setInput(times).setOutput(motion);
  rig.getRoot().listAnimations()[1]!.addSampler(motionSampler)
    .addChannel(rig.createAnimationChannel().setSampler(motionSampler).setTargetNode(hips).setTargetPath("translation"));
  const donorPath = join(projectRoot, "mixamo-style.glb");
  await io.write(donorPath, rig);
  const acquire = vi.fn(async () => { throw new Error("Unexpected catalog access"); });
  const retarget = createAssetRetargetAnimationsHandler({ loadDonor: acquire });
  const output = join(projectRoot, "retargeted.glb");
  const clip = { id: "User wave", variant: "in_place" as const, donorPath, donorAnimation: "Wave" };
  const result = await retarget({ target, output, projectRoot, clips: [clip] });
  if ("isError" in result) throw new Error(JSON.stringify(result));
  expect(acquire).not.toHaveBeenCalled();
  expect(result.structuredContent.mapping).toContainEqual({
    role: "upper_arm", side: "left", target: "upper_arm.L", source: "mixamorig:LeftArm",
  });
  const baked = await io.readBinary(await readFile(output));
  const animation = baked.getRoot().listAnimations().find((entry) => entry.getName() === "User wave")!;
  const rotation = animation.listChannels().find((channel) => channel.getTargetNode()?.getName() === "upper_arm.L")!;
  const keys = rotation.getSampler()!.getOutput()!.getArray()!;
  expect(keys[15 * 4 + 2]).toBeGreaterThan(0.5);
  const moving = join(projectRoot, "root-motion.glb");
  const motionResult = await retarget({
    target, output: moving, projectRoot,
    clips: [{ ...clip, variant: "root_motion", donorAnimation: "Other" }],
  });
  if ("isError" in motionResult) throw new Error(JSON.stringify(motionResult));
  expect(motionResult.structuredContent.clips[0]?.rootDisplacement).toBeGreaterThan(0.25);
  const motionDocument = await io.readBinary(await readFile(moving));
  const translations = motionDocument.getRoot().listAnimations()[0]!.listChannels()
    .filter((channel) => channel.getTargetPath() === "translation");
  expect(translations).toHaveLength(1);

  if (process.env.PRD931_PREVIEW_SHEET) {
    const sheet = join(projectRoot, "preview.png");
    const preview = await createAssetPreviewAnimationHandler()({
      prepared: output, output: sheet, projectRoot, clip: clip.id,
      angles: 2, width: 256, height: 256,
      times: Array.from({ length: 12 }, (_, i) => i / 12),
    });
    if ("isError" in preview) throw new Error(JSON.stringify(preview));
    expect(preview.structuredContent.status).toBe("rendered");
    expect(preview.structuredContent.images.every((frame) => frame.nonBlank)).toBe(true);
    await copyFile(sheet, process.env.PRD931_PREVIEW_SHEET);
  }
});
