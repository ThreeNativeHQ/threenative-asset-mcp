const malformedHeader = Buffer.from("762f3101020000006368616e6e656c730063686c697374003700000041000100000000000000010000000100000042000100000000000000010000000100000047000100000000000000010000000100000052000100000000000000010000000100000000636f6d7072657373696f6e00", "hex");

/** One original Unity EXR declares a three-channel list while storing four channels. */
export function repairUnityExr(data: Buffer): Buffer {
  if (!data.subarray(0, malformedHeader.length).equals(malformedHeader)) return data;
  const fixed = Buffer.from(data);
  fixed.writeUInt32LE(73, 24);
  return fixed;
}
