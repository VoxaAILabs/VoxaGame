import { MAX_IMAGE_PIXELS, probeImageBytes } from "./image-probe.js";

/** Decode only bounded still rasters. Sharp is loaded lazily from the staged desktop runtime. */
export async function encodeCoverWebp(
  input: Buffer,
  width: number,
  height: number,
  maxBytes: number,
): Promise<Buffer> {
  probeImageBytes(input, { stillOnly: true });
  const { default: sharp } = await import("sharp");
  const image = sharp(input, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "warning" })
    .autoOrient()
    .resize(width, height, { fit: "cover", position: "centre" });
  for (const quality of [92, 86, 78, 68]) {
    const webp = await image.clone().webp({ quality, smartSubsample: true }).toBuffer();
    if (webp.length <= maxBytes) return webp;
  }
  throw new Error("Cover exceeds the image size limit");
}
