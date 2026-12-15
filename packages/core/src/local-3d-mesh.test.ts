import { expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { MAX_REFERENCE_IMAGE_RAW_BYTES } from "@pressmake/protocol";
import { checkLocal3dPrimitive, prepareLocal3dReference } from "./local-3d-mesh.js";

it("bounds reference pixels, strips metadata, rejects animated or non-raster content", async () => {
  const raw = await sharp({ create: { width: 2560, height: 1280, channels: 3, background: "#e09013" } })
    .withMetadata().jpeg().toBuffer();
  const image = await prepareLocal3dReference(raw);
  const decoded = await sharp(Buffer.from(image.dataUrl.split(",")[1]!, "base64")).metadata();
  expect(decoded).toMatchObject({ format: "png", width: 1280, height: 640 });
  expect(decoded.exif).toBeUndefined();
  expect(image.name).toBeUndefined();
  await expect(prepareLocal3dReference(Buffer.from("<svg width='200' height='20'></svg>"))).rejects.toThrow();
});

it("L8: accepts 10-15 MiB valid PNG reference images under MAX_REFERENCE_IMAGE_RAW_BYTES and rejects >16 MiB", async () => {
  // Uncompressible 2200x2200 RGB noise PNG lands around ~14.5 MiB (strictly > old 10 MiB cap, <= 16 MiB)
  const width = 2100;
  const height = 2100;
  const noise = randomBytes(width * height * 3);
  const bigPng = await sharp(noise, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toBuffer();
  expect(bigPng.byteLength).toBeGreaterThan(10 * 1024 * 1024);
  expect(bigPng.byteLength).toBeLessThanOrEqual(MAX_REFERENCE_IMAGE_RAW_BYTES);

  const prepared = await prepareLocal3dReference(bigPng);
  const meta = await sharp(Buffer.from(prepared.dataUrl.split(",")[1]!, "base64")).metadata();
  expect(meta).toMatchObject({ format: "png", width: 1280, height: 1280 });

  await expect(prepareLocal3dReference(Buffer.alloc(MAX_REFERENCE_IMAGE_RAW_BYTES + 1))).rejects.toThrow("INVALID_REFERENCE");
});

it("reports inward signed volume only on closed orientable components and diagnoses bad edges, normals and scale", () => {
  const points: [number, number, number][] = [[0,0,0],[1,0,0],[0,1,0],[0,0,1]];
  const inward = [0,1,2,0,3,1,0,2,3,1,3,2];
  const check = (indices: number[]) => {
    const stats = { zeroAreaFaces: 0, invalidNormals: 0, mirroredPrimitives: 0,
      inconsistentEdges: 0, inwardClosedComponents: 0, openComponents: 0 };
    checkLocal3dPrimitive(stats, 4, i => points[i]!, { count: indices.length, read: i => indices[i]! },
      { count: 4, read: () => NaN }, [-1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1], 4);
    return stats;
  };
  expect(check(inward)).toMatchObject({ inwardClosedComponents: 1, openComponents: 0, mirroredPrimitives: 1, invalidNormals: 4 });
  expect(check(inward.slice(0,9))).toMatchObject({ openComponents: 1, inwardClosedComponents: 0 });
  expect(check([...inward.slice(0,9),1,2,3]).inconsistentEdges).toBe(3);
  expect(check([0,0,1]).zeroAreaFaces).toBe(1);
});
