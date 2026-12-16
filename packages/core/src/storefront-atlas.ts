import type { EnvironmentMaterialPalette } from "./environment-asset-compiler.js";
import { StorefrontStyleSchema, type StorefrontStyle } from "@pressmake/protocol";

/** The unified asset tool also exposes materialHints on older clients. */
export function storefrontStyleFromOrder(order: StorefrontStyle & { materialHints?: readonly string[] | undefined; styleIntent: string }): StorefrontStyle {
  const values = (prefix: string) => order.materialHints?.filter(x => x.startsWith(prefix))
    .map(x => x.slice(prefix.length).trim()).filter(Boolean);
  const colors = values("palette=")?.filter(color => /^#[0-9a-f]{6}$/i.test(color));
  return StorefrontStyleSchema.parse({
    signLabels: order.signLabels ?? values("signLabel=")?.slice(0, 16),
    locale: order.locale ?? values("locale=")?.[0],
    theme: order.theme ?? values("theme=")?.[0] ?? order.styleIntent.slice(0, 120),
    palette: order.palette ?? (colors?.length ? colors.slice(0, 16) : undefined),
  });
}

/** Half-open pixel bounds, with UV endpoints at the first and last texel centres. */
function atlasTile(size: number, cell: number, x0: number, y0: number, x1: number, y1: number) {
  // Reserve up to eight texels for filtering, retaining at least two for the
  // content even at the standalone synthesizer's minimum (32px, 16 signs).
  const shortSide = Math.min(x1 - x0, y1 - y0);
  const gutter = shortSide < 4 ? 0 : Math.min(8, Math.max(1, Math.floor(shortSide / 16)));
  const left = x0 + gutter, top = y0 + gutter, right = x1 - gutter, bottom = y1 - gutter;
  return {
    cell, gutter, left, top, right, bottom,
    uv: { u0: (left + 0.5) / size, v0: (top + 0.5) / size, u1: (right - 0.5) / size, v1: (bottom - 0.5) / size },
  };
}

export type StorefrontTile = ReturnType<typeof atlasTile>;

export function storefrontAtlasLayout(size: number, count: number) {
  // Round shared boundaries consistently, including the partial last row of signs.
  // The remaining three quarters retain their original 4x4 surface indices.
  const columns = count > 8 ? 4 : Math.min(2, count);
  const rows = Math.ceil(count / columns);
  const grid = (cell: number, col: number, row: number, nx: number, ny: number) =>
    atlasTile(size, cell, Math.round(col * size / nx), Math.round(row * size / ny),
      Math.round((col + 1) * size / nx), Math.round((row + 1) * size / ny));
  const signs = Array.from({ length: columns * rows }, (_, i) =>
    grid(0, i % columns, Math.floor(i / columns), columns, 4 * rows));
  const surfaces = Array.from({ length: 12 }, (_, i) =>
    grid(i + 4, i % 4, 1 + Math.floor(i / 4), 4, 4));
  return { signs: signs.slice(0, count), surface: (cell: number) => surfaces[cell - 4]!, tiles: [...signs, ...surfaces] };
}

/** Copy whole texels without interpolation, colour conversion or alpha premultiplication. */
export function dilateStorefrontGutters(size: number, tiles: readonly StorefrontTile[],
  ...maps: (Uint8Array | Float32Array)[]) {
  for (const map of maps) {
    const channels = map.length / (size * size);
    const stride = size * channels;
    for (const { left, top, right, bottom, gutter } of tiles) {
      if (!gutter) continue;
      for (let y = top; y < bottom; y++) {
        const first = y * stride + left * channels, end = y * stride + right * channels;
        for (let i = 1; i <= gutter; i++) {
          map.copyWithin(first - i * channels, first, first + channels);
          map.copyWithin(end + (i - 1) * channels, end - channels, end);
        }
      }
      // Copy the extended rows to include both corners on each side.
      const first = top * stride + (left - gutter) * channels;
      const last = first + (bottom - top - 1) * stride;
      const width = (right - left + 2 * gutter) * channels;
      for (let i = 1; i <= gutter; i++) {
        map.copyWithin(first - i * stride, first, first + width);
        map.copyWithin(last + i * stride, last, last + width);
      }
    }
  }
}

const localWords = {
  en: [["Lark", "Amber", "Moss", "North", "Willow", "Dawn"], ["Works", "House", "Studio", "Market", "Hall"]],
  zh: [["晨光", "青叶", "云间", "北辰", "星河", "松风"], ["工坊", "商行", "小铺", "书屋", "花房"]],
  ja: [["月の", "風の", "花の", "森の", "空の", "星の"], ["工房", "市場", "茶屋", "書店", "小屋"]],
} as const;

/** All typography is local. A theme and seed select a reproducible family of original names. */
export function storefrontLabels(style: StorefrontStyle = {}, count = 4, seed = 0) {
  const options = StorefrontStyleSchema.parse(style);
  const lang = options.locale?.split("-")[0]?.toLowerCase();
  const [names, places] = localWords[lang === "zh" || lang === "ja" ? lang : "en"];
  const labels = new Set(options.signLabels ?? []);
  let offset = seed >>> 0;
  for (const ch of options.theme ?? "") offset = Math.imul(offset ^ ch.codePointAt(0)!, 16777619) >>> 0;
  for (let i = 0; labels.size < Math.min(count, 16); i++) {
    const n = offset + i * 7;
    const sep = lang === "zh" || lang === "ja" ? "" : " ";
    labels.add(names[n % names.length] + sep + places[Math.floor(n / names.length) % places.length]);
  }
  return [...labels].slice(0, count);
}

async function signMask(labels: string[], size: number, style: StorefrontStyle, signs: StorefrontTile[]) {
  const { default: sharp } = await import("sharp");
  const mask = new Uint8Array(size * Math.ceil(size / 4));
  const face = /fantasy|historic|古典|奇幻/iu.test(style.theme ?? "") ? "serif" :
    /sci[- ]?fi|future|科幻|未来/iu.test(style.theme ?? "") ? "monospace" : "sans";
  for (const [index, label] of labels.entries()) {
    const rect = signs[index]!;
    const width = rect.right - rect.left, height = rect.bottom - rect.top;
    // Pango takes markup. Do not allow user text to become markup, font names or file references.
    const escaped = label.replace(/[\x00-\x1f]/g, " ").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const text = style.locale ? '<span lang="' + style.locale + '">' + escaped + "</span>" : escaped;
    const { data, info } = await sharp({ text: { text, font: face + " bold 128", rgba: true } })
      .resize(Math.ceil(width * 0.86), Math.ceil(height * 0.68),
        { fit: "inside" }).extractChannel("alpha").raw().toBuffer({ resolveWithObject: true });
    const left = rect.left + Math.floor((width - info.width) / 2);
    const top = rect.top + Math.floor((height - info.height) / 2);
    for (let y = 0; y < info.height; y++) {
      mask.set(data.subarray(y * info.width, (y + 1) * info.width), (top + y) * size + left);
    }
  }
  return mask;
}

export async function paintStorefrontAtlas(size: number, seed: number, palette: EnvironmentMaterialPalette,
  base: Uint8Array, orm: Uint8Array, emission: Uint8Array, height: Float32Array,
  options: StorefrontStyle = {}, count = 4) {
  const tiles = await paintStorefrontContent(size, seed, palette, base, orm, emission, height, options, count);
  dilateStorefrontGutters(size, tiles, base, orm, emission, height);
}

/** The compiler needs the unpadded height field until it has derived normals. */
export async function paintStorefrontContent(size: number, seed: number, palette: EnvironmentMaterialPalette,
  base: Uint8Array, orm: Uint8Array, emission: Uint8Array, height: Float32Array,
  options: StorefrontStyle = {}, count = 4) {
  const style = StorefrontStyleSchema.parse(options);
  const labels = storefrontLabels(style, count, seed);
  const { signs, tiles } = storefrontAtlasLayout(size, labels.length);
  const mask = await signMask(labels, size, style, signs);
  const colors = style.palette?.map(hex => [1, 3, 5].map(i => Number.parseInt(hex.slice(i, i + 2), 16))) ??
    [palette.accentPrimary, palette.accentSecondary, palette.windowCool, palette.windowWarm];
  for (const [sign, tile] of tiles.entries()) {
    const { cell, left, top, right, bottom } = tile;
    const width = right - left, band = bottom - top;
    for (let y = top; y < bottom; y++) {
      const v = (y - top + 0.5) / band;
      for (let x = left; x < right; x++) {
        const u = (x - left + 0.5) / width;
        const idx = y * size + x;
        const p = idx * 3;
        const grime = (Math.imul(seed + x, 0x45d9f3b) >>> 28) * 0.012;
        const stain = 1 - grime * v - 0.19 * v ** 4;
        let r = 42, g = 47, b = 53, rough = 100, metal = 172, h = 0.48, ao = 242;
        if (cell === 0) {
          const stroke = mask[idx]! / 255;
          const edge = Math.min(u * width, (1 - u) * width, v * band, (1 - v) * band);
          const frame = stroke === 0 && Math.abs(edge - band * 0.076) < band * 0.013;
          const color = colors[sign % colors.length]!;
          const gain = (frame ? 0.52 : 0.035 + stroke * 0.965) * (0.78 + palette.nocturnal * 0.24);
          r = 12 + color[0]! * gain; g = 14 + color[1]! * gain; b = 19 + color[2]! * gain;
          emission[p] = Math.min(255, r); emission[p+1] = Math.min(255, g); emission[p+2] = Math.min(255, b);
          h = 0.52 + stroke * 0.18; rough = 64; metal = 32;
        } else if (cell < 8) {
          // Back wall and shelving behind the physical display case. Alternate
          // closed, tungsten and cool rooms so the whole strip never glows.
          const lamp = cell === 6 ? 0.1 : cell === 5 ? 0.6 : 1;
          const light = lamp * Math.max(0.1, 1 - v * 0.9 - (u - 0.5) ** 2);
          const row = v * (3 + cell % 3), column = u * (4 + ((seed + cell) & 3));
          const shelf = row % 1 < 0.07 || column % 1 < 0.045;
          const stock = Math.imul(seed ^ (cell * 173 + Math.floor(row) * 31 + Math.floor(column)), 0x9e3779b1) >>> 28;
          const silhouette = row % 1 > 0.25 + stock / 24 && Math.abs(column % 1 - 0.5) < 0.18 + (stock % 4) * 0.07;
          const shade = shelf ? 0.08 : light * (silhouette ? 0.18 : 0.8 + 0.2 * Math.cos(45 * u));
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
  return tiles;
}
