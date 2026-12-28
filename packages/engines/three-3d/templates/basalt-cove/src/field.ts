import * as T from "three/webgpu";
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
export async function loadFields(maps: Record<string, T.Texture>, size: number) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const n = size * size;
  const read = async (file: string) => {
    const r = await fetch("./assets/" + file + "_4k.jpg");
    if (!r.ok) throw Error(file);
    const im = await createImageBitmap(await r.blob(), { colorSpaceConversion: "none" });
    if (im.width !== size || im.height !== size) throw Error("Invalid scan size for " + file);
    ctx.drawImage(im, 0, 0);
    im.close();
    return ctx.getImageData(0, 0, size, size).data;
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
