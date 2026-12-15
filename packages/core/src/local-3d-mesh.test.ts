import { expect, it } from "vitest";
import sharp from "sharp";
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
