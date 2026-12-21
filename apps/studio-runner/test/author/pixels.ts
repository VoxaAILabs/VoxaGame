import { crc32, deflateSync } from "node:zlib";
export const width = 160, height = 90;
function chunk(type: string, data: Buffer) {
  const result = Buffer.alloc(12 + data.length);
  result.writeUInt32BE(data.length);
  result.write(type, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}
// Real PNG pixels, including a no-input run with independent background motion.
export function image(y: number, tick: number, color: number) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const raw = Buffer.alloc(height * (width * 3 + 1));
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const i = row * (width * 3 + 1) + col * 3 + 1;
      const inside = col >= 50 && col < 80 && row >= y && row < y + 24;
      raw[i] = inside ? color : 40 + tick;
      raw[i + 1] = inside ? 180 : 32 + row;
      raw[i + 2] = inside ? 12 : 75 + col;
    }
  }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
