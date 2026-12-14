import type { EnvironmentMaterialPalette } from "./environment-asset-compiler.js";

// Four shop signs and twelve surface swatches. Geometry in the compiler picks
// individual cells with a gutter. All shops on the block share these four maps.
const legends = ["CAFE", "RAMEN", "MOTO", "BAR"];
const glyphs: Record<string, number[]> = {
  A:[14,17,17,31,17,17,17], B:[30,17,17,30,17,17,30], C:[15,16,16,16,16,16,15],
  E:[31,16,16,30,16,16,31], F:[31,16,16,30,16,16,16], M:[17,27,21,21,17,17,17],
  N:[17,25,25,21,19,19,17], O:[14,17,17,17,17,17,14], R:[30,17,17,30,20,18,17],
  T:[31,4,4,4,4,4,4],
};

export function paintStorefrontAtlas(size: number, seed: number, palette: EnvironmentMaterialPalette,
  base: Uint8Array, orm: Uint8Array, emission: Uint8Array, height: Float32Array) {
  const pitch = size / 4;
  const colors = [palette.accentPrimary, palette.accentSecondary, palette.windowCool, [238, 88, 68]];
  for (let y = 0; y < size; y++) {
    const v = (y % pitch) / pitch;
    for (let x = 0; x < size; x++) {
      const cell = Math.floor(y / pitch) * 4 + Math.floor(x / pitch);
      const u = (x % pitch) / pitch;
      const idx = y * size + x;
      const p = idx * 3;
      const grime = (Math.imul(seed + x, 0x45d9f3b) >>> 28) * 0.012;
      const stain = 1 - grime * v - 0.19 * v ** 4;
      let r = 42, g = 47, b = 53, rough = 100, metal = 172, h = 0.48, ao = 242;
      if (cell < 4) {
        const word = legends[cell]!;
        const col = Math.floor((u - 0.23) / 0.54 * word.length * 6);
        const row = Math.floor((v - 0.21) * 12);
        const bits = glyphs[word[Math.floor(col / 6)] ?? ""]?.[row] ?? 0;
        const stroke = (bits & (16 >> (col % 6))) !== 0;
        const frame = Math.abs(Math.max(Math.abs(u - 0.5), Math.abs(v - 0.5)) - 0.434) < 0.009;
        const color = colors[cell]!;
        const gain = (stroke ? 1 : frame ? 0.64 : 0.035) * (0.6 + palette.nocturnal * 0.45);
        r = 12 + color[0]! * gain; g = 14 + color[1]! * gain; b = 19 + color[2]! * gain;
        emission[p] = Math.min(255, r); emission[p+1] = Math.min(255, g); emission[p+2] = Math.min(255, b);
        h = stroke ? 0.7 : 0.52; rough = 64; metal = 32;
      } else if (cell < 8) {
        // Back wall and shelving behind the physical display case. Alternate
        // closed, tungsten and cool rooms so the whole strip never glows.
        const lamp = cell === 6 ? 0.1 : cell === 5 ? 0.6 : 1;
        const light = lamp * Math.max(0.1, 1 - v * 0.9 - (u - 0.5) ** 2);
        const shelf = (v * 5) % 1 < 0.07 || (u * 6) % 1 < 0.045;
        const shade = shelf ? 0.08 : light * (0.8 + 0.2 * Math.cos(45 * u));
        const c = cell === 5 ? palette.windowCool : palette.windowWarm;
        r = 16 + c[0] * shade; g = 20 + c[1] * shade; b = 24 + c[2] * shade;
        emission[p] = c[0] * shade * 0.82; emission[p+1] = c[1] * shade * 0.82; emission[p+2] = c[2] * shade * 0.82;
        h = shelf ? 0.6 : 0.38; rough = 169; metal = 5;
      } else if (cell === 8 || cell === 9) {
        const slat = (v * (cell === 8 ? 26 : 14)) % 1;
        const val = (slat < 0.12 ? 18 : 125 - 63 * slat) * stain;
        r = val; g = val * 1.07; b = val * 1.13; h = val / 180; rough = 111;
      } else if (cell === 10 || cell === 11) {
        const brick = cell === 10;
        const course = v * (brick ? 24 : 6);
        const joint = course % 1 < 0.065 || (u * (brick ? 9 : 4) + (Math.floor(course) % 2) * 0.5) % 1 < 0.037;
        const c = brick ? palette.terracottaBase : palette.concreteBase;
        const tone = joint ? 0.53 : stain + ((x * y + seed) & 7) * 0.012;
        r = c[0] * tone; g = c[1] * tone; b = c[2] * tone;
        h = joint ? 0.27 : 0.58; rough = 205; metal = 5; ao = joint ? 130 : 240;
      } else if (cell === 12) {
        const disk = (u-0.5)**2 + (v-0.5)**2 < 0.15;
        const louver = (v * 27) % 1 < 0.34;
        r = g = b = disk && !louver ? 23 : 169 * stain;
        h = louver ? 0.65 : 0.38;
      } else if (cell === 13) {
        r = 52; g = 73; b = 89; rough = 27; metal = 42;
      } else if (cell === 14) {
        r = 150 * stain; g = 116 * stain; b = 76 * stain;
        rough = 147; metal = 9;
      } else {
        r *= stain; g *= stain; b *= stain;
      }
      base[p] = Math.min(255, r); base[p+1] = Math.min(255, g); base[p+2] = Math.min(255, b);
      orm[p] = ao; orm[p+1] = rough; orm[p+2] = metal;
      height[idx] = h;
    }
  }
}
