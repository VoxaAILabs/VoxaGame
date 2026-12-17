import sharp from "sharp";
import { expect, it } from "vitest";
import { encodeCoverWebp } from "./cover-image.js";

it("center-crops an ultrawide poster and preserves the center artwork without stretching", async () => {
  const raw = Buffer.alloc(640 * 180 * 3);
  for (let y = 0; y < 180; y++) {
    for (let x = 0; x < 640; x++) {
      // Red sidebars surround a 320 x 180 blue center with a 40 x 40 white square.
      const offset = 3 * (y * 640 + x);
      raw[offset + (x < 160 || x >= 480 ? 0 : 2)] = 255;
      if (x >= 300 && x < 340 && y >= 70 && y < 110) raw.fill(255, offset, offset + 3);
    }
  }
  const png = await sharp(raw, { raw: { width: 640, height: 180, channels: 3 } }).png().toBuffer();
  const webp = await encodeCoverWebp(png, 1280, 720, 2 * 1024 * 1024);
  const { data, info } = await sharp(webp).raw().toBuffer({ resolveWithObject: true });
  expect(info).toMatchObject({ width: 1280, height: 720, channels: 3 });
  const red = (x: number, y: number) => data[(y * info.width + x) * 3]!;
  expect(red(4, 360)).toBeLessThan(10);
  expect(red(1276, 360)).toBeLessThan(10);
  for (const d of [-70, 70]) {
    expect(red(640 + d, 360)).toBeGreaterThan(240);
    expect(red(640, 360 + d)).toBeGreaterThan(240);
  }
  await expect(encodeCoverWebp(png, 1280, 720, 10)).rejects.toThrow(/size limit/);
  await expect(encodeCoverWebp(Buffer.from("<svg/>"), 1280, 720, 1024)).rejects.toThrow();
});
