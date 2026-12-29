import type { CoastResources } from "./resources";
import * as T from "three/webgpu";
import { EXRLoader } from "three/addons/loaders/EXRLoader.js";
const surfaces = [
  "brown_mud_02",
  "grass_ground",
  "muddy_tracks",
  "rocky_gravel",
  "rock_face_04",
  "ganges_river_pebbles",
  "rocks_ground_01",
];
// Pack the bundled scan layers into GPU arrays. Scalar maps share the spare channels.
export async function loadFields(resources: CoastResources, size: number) {
  const { signal, maps } = resources;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const n = size * size;
  const read = async (file: string) => {
    const r = await fetch("./assets/" + file + "_4k.jpg", { signal });
    if (!r.ok) throw Error(file);
    const im = await createImageBitmap(await r.blob(), { colorSpaceConversion: "none" });
    try {
      await resources.checkpoint();
      if (im.width !== size || im.height !== size) throw Error("Invalid scan size for " + file);
      ctx.drawImage(im, 0, 0);
      return ctx.getImageData(0, 0, size, size).data;
    } finally {
      im.close();
    }
  };
  function surface(name: string, t: T.Texture, color = false) {
    t.wrapS = t.wrapT = T.RepeatWrapping;
    t.minFilter = T.LinearMipmapLinearFilter;
    t.magFilter = T.LinearFilter;
    t.generateMipmaps = true;
    t.flipY = false;
    t.anisotropy = 16;
    t.name = name;
    t.colorSpace = color ? T.SRGBColorSpace : T.NoColorSpace;
    t.needsUpdate = true;
    maps[name] = t;
  }
  const d = new Uint8Array(n * 16),
    b = new Uint8Array(n * 16);
  for (let i = 0; i < surfaces.length; i++) {
    const stem = surfaces[i],
      path = (role: string) => read(stem + "_" + role);
    // The sand material only samples albedo, occlusion and height.
    const sand = stem === "rocks_ground_01";
    const [diff, normal, ao, height, rough] = await Promise.all([
      path("diff"), sand ? null : path("nor_gl"), path("ao"), path("disp"), sand ? null : path("rough"),
    ]);
    await resources.checkpoint();
    if (i < 4) {
      const off = i * 4 * n;
      d.set(diff, off);
      b.set(normal!, off);
      for (let j = 0; j < 4 * n; j += 4) {
        d[off + j + 3] = height[j];
        b[off + j + 2] = rough![j];
        b[off + j + 3] = ao[j];
      }
    } else {
      const name = ["rock", "shore", "sand"][i - 4];
      const params = new Uint8Array(4 * n);
      for (let j = 0; j < n * 4; j += 4) {
        params[j] = ao[j];
        params[j + 1] = rough?.[j] ?? 0;
        params[j + 2] = height[j];
        params[j + 3] = 255;
      }
      surface(name, new T.DataTexture(new Uint8Array(diff.buffer), size, size), true);
      if (normal) surface(name + "N", new T.DataTexture(new Uint8Array(normal.buffer), size, size));
      surface(name + "P", new T.DataTexture(params, size, size));
    }
  }
  surface("moor", new T.DataArrayTexture(d, size, size, 4), true);
  surface("moorN", new T.DataArrayTexture(b, size, size, 4));
  canvas.width = canvas.height = 1;
}

// Both surveys render in tiles. Build just the shared attributes, without
// allocating a second, full-size index or baking all normals in one frame.
export async function surveyGrid(
  resources: CoastResources, n: number, width: number, depth: number, height: (i: number) => number,
) {
  const g = resources.own(new T.BufferGeometry());
  const position = new T.BufferAttribute(new Float32Array(n * n * 3), 3);
  const normal = new T.BufferAttribute(new Float32Array(n * n * 3), 3);
  const uv = new T.BufferAttribute(new Float32Array(n * n * 2), 2);
  const dx = width / (n - 1), dz = depth / (n - 1);
  const a = new T.Vector3(), b = new T.Vector3(), c = new T.Vector3();
  const add = (i: number) => {
    normal.setXYZ(i, normal.getX(i) + c.x, normal.getY(i) + c.y, normal.getZ(i) + c.z);
  };
  // Same winding, area weighting and accumulation order as PlaneGeometry.
  function triangle(i: number, j: number, k: number) {
    a.fromBufferAttribute(position, i);
    b.fromBufferAttribute(position, j);
    c.fromBufferAttribute(position, k).sub(b).cross(a.sub(b));
    add(i);
    add(j);
    add(k);
  }
  for (let z = 0; z < n; z++) {
    if (z % 32 === 0) await resources.checkpoint();
    for (let x = 0; x < n; x++) {
      const k = z * n + x;
      position.setXYZ(k, x * dx - width / 2, height(k), z * dz - depth / 2);
      uv.setXY(k, x / (n - 1), 1 - z / (n - 1));
      if (x && z) {
        triangle(k - n - 1, k - 1, k - n);
        triangle(k - 1, k, k - n);
      }
    }
  }
  g.setAttribute("position", position);
  g.setAttribute("normal", normal);
  g.setAttribute("uv", uv);
  g.normalizeNormals();
  return g;
}

// The packed sky is a scanline EXR with independent 16-row ZIP blocks.
// Decode small bands with Three's loader so the 4K sky never monopolizes a
// driving frame. Other EXR layouts and foreground loads use the normal path.
export async function decodeSky(bytes: ArrayBuffer, resources: CoastResources) {
  const loader = new EXRLoader();
  if (!resources.background) return loader.parse(bytes);
  const view = new DataView(bytes), src = new Uint8Array(bytes);
  const attrs = new Map<string, number>();
  let pos = 8;
  while (view.getUint8(pos)) {
    const name = src.indexOf(0, pos), type = src.indexOf(0, name + 1);
    if (name < 0 || type < 0) throw Error("Invalid EXR header");
    attrs.set(new TextDecoder().decode(src.subarray(pos, name)), type + 5);
    pos = type + 5 + view.getUint32(type + 1, true);
  }
  const bounds = attrs.get("dataWindow"), zip = attrs.get("compression"), order = attrs.get("lineOrder");
  if (!bounds || !zip || !order || src[zip] !== 3 || src[order] !== 0 || attrs.has("tiles")) return loader.parse(bytes);
  const height = view.getInt32(bounds + 12, true) + 1;
  if (view.getInt32(bounds + 4, true) !== 0 || height !== 2048) return loader.parse(bytes);
  const table = pos + 1, rows = 64, blocks = rows / 16;
  let image: ReturnType<EXRLoader["parse"]> | undefined;
  for (let y = 0; y < height; y += rows) {
    await resources.checkpoint();
    const offset = (i: number) => Number(view.getBigUint64(table + (y / 16 + i) * 8, true));
    const start = offset(0), end = y + rows === height ? bytes.byteLength : offset(blocks);
    if (start >= end || end > bytes.byteLength) throw Error("Invalid EXR band");
    const prefix = table + 8 * blocks;
    const band = new Uint8Array(prefix + end - start), header = new DataView(band.buffer);
    band.set(src.subarray(0, table));
    header.setInt32(bounds + 4, y, true);
    header.setInt32(bounds + 12, y + rows - 1, true);
    for (let i = 0; i < blocks; i++) header.setBigUint64(table + 8 * i, BigInt(prefix + offset(i) - start), true);
    band.set(src.subarray(start, end), prefix);
    const part = loader.parse(band.buffer);
    image ??= { ...part, height, data: new Uint16Array(part.width * height * 4) };
    image.data.set(part.data, (height - y - rows) * part.width * 4);
  }
  return image!;
}
