import { describe, expect, it } from "vitest";
import {
  GLB_WARNING_MAX_BYTES,
  GLB_WARNING_MAX_TRIANGLES,
  buildMinimalValidGlb,
  inspectGlbBuffer,
  readGlbDocument,
} from "./glb.js";

function padGlbBinToTargetBytes(baseGlb: Buffer, targetTotalBytes: number): Buffer {
  const { doc, binary } = readGlbDocument(baseGlb);
  const existingBin = binary ?? Buffer.alloc(0);
  const jsonBuf = Buffer.from(JSON.stringify(doc), "utf8");
  const jsonPadLen = (4 - (jsonBuf.length % 4)) % 4;
  const jsonChunkLen = jsonBuf.length + jsonPadLen;
  const neededBinLen = Math.max(existingBin.length, targetTotalBytes - (20 + jsonChunkLen + 8));
  const alignedBinLen = neededBinLen + ((4 - (neededBinLen % 4)) % 4);
  const paddedBin = Buffer.alloc(alignedBinLen);
  existingBin.copy(paddedBin);
  const buffers = doc.buffers as Array<{ byteLength: number }>;
  buffers[0]!.byteLength = alignedBinLen;

  const finalJson = Buffer.from(JSON.stringify(doc), "utf8");
  const finalJsonPad = Buffer.alloc((4 - (finalJson.length % 4)) % 4, 0x20);
  const finalJsonChunk = Buffer.concat([finalJson, finalJsonPad]);
  const totalLen = 20 + finalJsonChunk.length + 8 + alignedBinLen;
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLen, 8);
  header.writeUInt32LE(finalJsonChunk.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(alignedBinLen, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, finalJsonChunk, binHeader, paddedBin]);
}

describe("glb inspection warning thresholds (L9 unified hero alignment)", () => {
  it("aligns polygon and byte warning lines with the 100k / 24 MiB hero budget", () => {
    expect(GLB_WARNING_MAX_TRIANGLES).toBe(100_000);
    expect(GLB_WARNING_MAX_BYTES).toBe(24 * 1024 * 1024);

    const exact100k = buildMinimalValidGlb({ triangles: 100_000 });
    expect(inspectGlbBuffer(exact100k).warnings.some((w) => /High polygon count/i.test(w))).toBe(false);

    const over100k = buildMinimalValidGlb({ triangles: 100_001 });
    expect(inspectGlbBuffer(over100k).warnings.some((w) => /High polygon count/i.test(w))).toBe(true);

    const base = buildMinimalValidGlb({ triangles: 64 });
    const under24MiB = padGlbBinToTargetBytes(base, 23 * 1024 * 1024);
    expect(inspectGlbBuffer(under24MiB).warnings.some((w) => /Large GLB asset/i.test(w))).toBe(false);

    const over24MiB = padGlbBinToTargetBytes(base, 25 * 1024 * 1024);
    const largeReport = inspectGlbBuffer(over24MiB);
    expect(largeReport.valid).toBe(true);
    expect(largeReport.warnings.some((w) => /Large GLB asset/i.test(w))).toBe(true);
  });
});
