import { driver } from "./driver";
import { decodeSky, loadFields, surveyGrid } from "./field";
import { prepareSky, daylight, skyRadiance } from "./weather";
import { stopSignal } from "./sea";
import type { CoastResources } from "./resources";
import { cobbles, bentGrass } from "./shingle";
import { seascape } from "./horizon";
import { route } from "./trail";
import { SimplifyModifier } from "three/addons/modifiers/SimplifyModifier.js";
import { mergeVertices } from "three/addons/utils/BufferGeometryUtils.js";
import { bodyProfile, underbody } from "./driveline";
import * as T from "three/webgpu";
import * as DSL from "three/tsl";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { clamp, Drive, Terrain } from "./physics";
import {
  lampL,
  lampR,
  headSlope,
  caseCenter,
  Pool,
  geology,
  sun,
  truckCenter,
  axis,
  hullWater,
  clock,
} from "./sea";
const V = T.Vector3,
  A = "./assets/",
  N = DSL as Record<string, any>;
const loader = new GLTFLoader();
export async function unpack(file: string, packed: boolean, signal?: AbortSignal) {
  const r = await fetch(A + file + (packed ? ".u8z" : ""), { signal });
  if (!r.ok || !r.body) throw Error(file);
  if (!packed) return r.arrayBuffer();
  return new Response(r.body.pipeThrough(new DecompressionStream("gzip"), { signal })).arrayBuffer();
}
async function load(file: string, packed: boolean, resources: CoastResources) {
  const compressed = packed && ["atlas", "headlands", "coastal_cliff_02"].includes(file);
  const bytes = await unpack(file + ".glb", compressed, resources.signal);
  await resources.checkpoint();
  const { scene } = await loader.parseAsync(bytes, A);
  resources.track(scene);
  return scene;
}
async function radiance(file: string, resources: CoastResources) {
  const bytes = await unpack(file, false, resources.signal);
  await resources.checkpoint();
  const image = await decodeSky(bytes, resources);
  resources.signal.throwIfAborted();
  const t = resources.own(new T.DataTexture(image.data, image.width, image.height, image.format, image.type));
  t.colorSpace = image.colorSpace;
  t.minFilter = t.magFilter = T.LinearFilter;
  t.needsUpdate = true;
  return t;
}
export function random(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}
export async function lab(
  renderer: T.WebGPURenderer, gpu: boolean, assets: Set<string>,
  resources: CoastResources, bakedProfile?: Drive["profile"],
) {
  // The original uncompressed set can also be used with its own provenance file.
  const packed = assets.has("assets/atlas.glb.u8z");
  const { maps, signal, world } = resources;
  const files = ["rock", "shore", "sand"]
    .flatMap((k) => [k, k + "N", k + "P"])
    .filter((k) => k !== "sandN")
    .concat("moor", "moorN", "block", "face", "bedding", "beddingN");
  const [car, block, cliff, sky, ibl, bin, chip, scans, strata, scree, westfjords] = await Promise.all([
    load("atlas", packed, resources),
    load("boulder_01", packed, resources),
    load("coastal_cliff_02", packed, resources),
    radiance(gpu && assets.has("assets/sky-8k.exr") ? "sky-8k.exr" : "sky.exr", resources),
    radiance("illumination.exr", resources),
    unpack("shelf.bin", packed, signal),
    load("chip", packed, resources),
    load("headlands", packed, resources),
    unpack("faults.bin", packed, signal),
    unpack("scree.bin", false, signal),
    unpack("westfjords.bin", packed, signal),
    gpu ? loadFields(resources, packed ? 1280 : 4096) : null,
    prepareSky(resources),
    Promise.all(
      [...files, "optics", "surf", "lace"].map(async (k) => {
        if (gpu && /^(?:rock|sand|shore|moor)[PN]?$/.test(k)) return;
        const native: Record<string, string> = {
          face: "mountainside_diff",
          bedding: "cliff_side_diff",
          beddingN: "cliff_side_nor_gl",
        };
        const file = (gpu && native[k] ? native[k] + "_4k" : k) + ".jpg";
        const r = await fetch(A + file, { signal });
        if (!r.ok) throw Error(file);
        const image = await createImageBitmap(await r.blob(), { colorSpaceConversion: "none" });
        if (signal.aborted) {
          image.close();
          signal.throwIfAborted();
        }
        const t = (maps[k] = new T.Texture(image));
        t.addEventListener("dispose", () => image.close());
        t.needsUpdate = true;
        t.wrapS = t.wrapT = T.RepeatWrapping;
        t.flipY = false;
        t.anisotropy = /^(surf|lace|optics)$/.test(k) ? 2 : 16;
        if (!/[NP]$/.test(k) && k !== "optics" && k !== "surf" && k !== "lace")
          t.colorSpace = T.SRGBColorSpace;
      }),
    ),
  ]);
  await resources.checkpoint();
  sky.name = "kloppenheim_06_puresky";
  sky.colorSpace = T.LinearSRGBColorSpace;
  sky.wrapS = T.RepeatWrapping;
  sky.wrapT = T.ClampToEdgeWrapping;
  sky.generateMipmaps = false;
  sky.minFilter = sky.magFilter = T.LinearFilter;
  // Build lightweight 256x128 mipmapped linear sky probe for water reflections:
  // pre-clamps extreme solar disc spikes before mip averaging so water reflections have ZERO pink/peach camo blotches!
  const skyProbe = (() => {
    const img = sky.image as { width: number; height: number; data: Uint16Array | Float32Array };
    const sw = img.width,
      sh = img.height,
      src = img.data,
      isHalf = src instanceof Uint16Array;
    const pw = 256,
      ph = 128,
      dst = new Uint16Array(pw * ph * 4);
    const readCh = (idx: number) => (isHalf ? T.DataUtils.fromHalfFloat(src[idx]) : src[idx]);
    for (let y = 0; y < ph; y++) {
      const sy = Math.min(sh - 1, Math.floor(((y + 0.5) / ph) * sh));
      for (let x = 0; x < pw; x++) {
        const sx = Math.min(sw - 1, Math.floor(((x + 0.5) / pw) * sw));
        const k = (sy * sw + sx) * 4;
        let cr = readCh(k),
          cg = readCh(k + 1),
          cb = readCh(k + 2);
        const l = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
        if (l > 4.5) {
          const sc = (4.5 + (l - 4.5) / (1 + (l - 4.5) * 0.65)) / l;
          cr *= sc;
          cg *= sc;
          cb *= sc;
        }
        const di = (y * pw + x) * 4;
        dst[di] = T.DataUtils.toHalfFloat(cr);
        dst[di + 1] = T.DataUtils.toHalfFloat(cg);
        dst[di + 2] = T.DataUtils.toHalfFloat(cb);
        dst[di + 3] = T.DataUtils.toHalfFloat(1);
      }
    }
    const t = resources.own(new T.DataTexture(dst, pw, ph, T.RGBAFormat, T.HalfFloatType));
    t.colorSpace = T.LinearSRGBColorSpace;
    t.wrapS = T.RepeatWrapping;
    t.wrapT = T.ClampToEdgeWrapping;
    t.generateMipmaps = true;
    t.minFilter = T.LinearMipmapLinearFilter;
    t.magFilter = T.LinearFilter;
    t.needsUpdate = true;
    return t;
  })();
  world.backgroundNode = daylight(sky, N.positionWorldDirection, sun);
  // Keep the low-pass marine environment for indirect surface illumination.
  ibl.name = "wasteland_clouds_puresky";
  ibl.mapping = T.EquirectangularReflectionMapping;
  world.environmentRotation.y = -1.25586;
  world.environment = ibl;
  world.environmentIntensity = 0.514;
  world.fog = new T.FogExp2(0x96acb8, 0.0011);
  const key = new T.DirectionalLight(0xffbd75, 11.08);
  key.position.copy(sun).multiplyScalar(42);
  key.castShadow = true;
  key.shadow.autoUpdate = false;
  const shadowSize = gpu ? 4096 : 3072;
  key.shadow.mapSize.set(shadowSize, shadowSize);
  Object.assign(key.shadow.camera, { left: -18, right: 18, top: 18, bottom: -18, near: 5, far: 82 });
  key.shadow.camera.updateProjectionMatrix();
  key.shadow.normalBias = 0.015;
  key.shadow.bias = -0.00013;
  key.shadow.radius = 3.14;
  world.add(key, key.target, new T.HemisphereLight(0x87bafa, 0x766e69, 0.345));
  const sx = 1200 / 140,
    sz = 1200 / 180,
    n = 1201,
    raw = new Int16Array(bin),
    mask = new Uint8Array(bin),
    data = new Float32Array(n * n),
    facies = new Float32Array(4 * n * n);
  for (let i = 0; i < n * n; i++) {
    if (i % 65536 === 0) await resources.checkpoint();
    data[i] = raw[i * 2] / 1000;
    // Drainage cuts on the upper shoulders, outside the full wheel corridor.
    const x = (i % n) / sx - 70,
      z = Math.floor(i / n) / sz - 90;
    const side = Math.abs(x + 49);
    if (z > 23 && z < 69 && side > 3.85 && side < 14 && data[i] > 0.85) {
      const weight =
        clamp((side - 3.85) / 1.97) *
        clamp((14 - side) / 3) *
        clamp((data[i] - 0.85) / 1.37) *
        clamp((z - 25) / 4) *
        clamp((69 - z) / 6);
      const channel = Math.abs(Math.sin(0.55 * z + 0.39 * x + 0.41 * Math.cos(0.82 * x)));
      data[i] +=
        weight *
        (0.58 * channel -
          0.29 +
          0.33 * Math.sin(z * 0.84 - x * 0.73) +
          0.068 * Math.cos(z * 2.85 + x * 0.64));
    }
    // The windward edge of the submerged shelf drops almost vertically.
    // Splay the edge over several metres, off the vehicle corridor.
    if (x > -46.65 && x < -36 && z > -35 && z < -12 && data[i] < -0.07) {
      const blend =
        clamp((z + 35) / 4) *
        clamp((-12 - z) / 5) *
        clamp((x + 46.65) / 1.95) *
        clamp((-36 - x) / 3.2) *
        clamp((-data[i] - 0.07) / 0.16);
      const contour = x + 44.38 + 0.85 * Math.sin(z * 0.58) + 0.47 * Math.cos(z * 1.08 + x * 0.42);
      const blendDepth =
        0.32 +
        0.035 * Math.sin(1.52 * x + z) +
        0.061 * Math.cos(0.98 * z - 0.41 * x) +
        0.089 * Math.max(0, contour + 1.82) ** 1.73;
      data[i] += (Math.max(-3.8, -blendDepth) - data[i]) * blend * 0.82;
    }
    // Interleaved cooling joints in the upper bank behind the west ford.
    if (x < -53.9 && x > -62 && z > 30 && z < 40) {
      const weight =
        clamp((data[i] - 2.1) / 1.76) *
        clamp((-53.9 - x) / 2) *
        clamp((x + 62) / 2) *
        clamp((z - 30) / 2) *
        clamp((40 - z) / 2);
      const joint = Math.abs(Math.sin(2.33 * x + 1.03 * z + 0.22 * Math.cos(3.4 * z)));
      const flank = Math.abs(Math.cos(2.56 * z - 0.81 * x + 0.26 * Math.sin(x * 3.73)));
      data[i] +=
        weight *
        (0.26 * Math.tanh((joint - 0.32) * 4.1) +
          0.21 * Math.tanh((flank - 0.38) * 5.15) -
          0.17 +
          0.106 * Math.cos(6 * x + 2.43 * z));
    }
    // Old cairn-sized summit on the north spit. Lower only the bank beyond the turn-in.
    if (z > 73.1 && z < 78.8 && x > -54.2 && x < -46) {
      const k =
        clamp((z - 73.1) / 1.24) * clamp((78.8 - z) / 1.1) * clamp((x + 54.2) / 1.4) * clamp((-46 - x) / 1.7);
      const top =
        10.075 - 0.052 * (z - 74) + 0.053 * Math.sin(x * 2.3 + z) + 0.033 * Math.cos(z * 3 - x * 2.1);
      data[i] -= k * Math.max(0, data[i] - top);
    }
    // Match the outer bank to the established shoulder before fitting rubble,
    // collision, occlusion, and surface normals. Keep the road unchanged.
    if (z > 75 && z < 83 && x > -47 && x < -38) {
      const fall =
        clamp((z - 75) / 1.9) * clamp((83 - z) / 1.4) * clamp((x + 47) / 1.8) * clamp((-38 - x) / 1.5);
      const crest = 9.82 - 0.16 * (z - 76) + 0.042 * Math.sin(1.6 * x - 0.63 * z);
      data[i] -= fall * Math.max(0, data[i] - crest);
    }
    facies[i * 4] = mask[4 * i + 2] / 255;
    facies[i * 4 + 1] = mask[4 * i + 3] / 255;
    facies[i * 4 + 2] = mask[4 * n * n + 2 * i] / 255;
    facies[i * 4 + 3] = mask[4 * n * n + 2 * i + 1] / 255;
  }
  const bed = await surveyGrid(resources, n, 140, 180, (i) => data[i]);
  bed.setAttribute("facies", new T.BufferAttribute(facies, 4));
  bed.setAttribute("relief", new T.BufferAttribute(new Uint8Array(strata), 4, true));
  await resources.checkpoint();

  const terrainY: Terrain = (x, z) => {
    const i = clamp((x + 70) * sx, 0, n - 1.001),
      j = clamp((z + 90) * sz, 0, n - 1.001);
    const k = (i | 0) + (j | 0) * n,
      fx = i % 1,
      fz = j % 1;
    return fx + fz < 1
      ? data[k] * (1 - fx - fz) + data[k + 1] * fx + data[k + n] * fz
      : data[k + n + 1] * (fx + fz - 1) + data[k + n] * (1 - fx) + data[k + 1] * (1 - fz);
  };
  const roche = (block.children[0] as T.Mesh).geometry;
  roche.center();
  const cliffMesh = (cliff.children[0] as T.Mesh).geometry;
  const gravel = (chip.children[0] as T.Mesh).geometry;
  gravel.center();
  const baseData = data.slice();
  // Full top-of-rock elevation canopy INCLUDING NorthArch's elevated bridge span (drives true self-shadowing
  // & water shadow occlusion without ever altering physical driving height `data`!).
  const canopy = data.slice();
  const baseAt = (x: number, z: number) =>
    baseData[Math.round(clamp(x * sx + 600, 0, 1200)) + Math.round(clamp(z * sz + 600, 0, 1200)) * 1201];
  const scan = (name: string) => (scans.getObjectByName(name) as T.Mesh).geometry;
  const archShape = scan("NorthArch"),
    mountain = scan("mountainside"),
    coastWall = scan("coastal_cliff_01");
  const crags = [0, 1, 2].map((i) => scan("Crag" + i));
  const skerries = [0, 1, 2, 3, 4].map((i) => scan("Skerry" + i));
  const updateLife = await seascape(resources, sky, westfjords);
  await resources.checkpoint();
  for (const g of [archShape, ...crags]) {
    const a = g.attributes.position;
    const u = new T.BufferAttribute(new Float32Array(2 * a.count), 2);
    for (let i = 0; i < a.count; i++)
      u.setXY(i, a.getX(i) * 0.21 + a.getZ(i) * 0.033, a.getY(i) * 0.22 + a.getZ(i) * 0.1);
    g.setAttribute("uv", u);
  }
  const gravelTransforms: T.Matrix4[] = [];
  const blocks: T.Mesh[] = [],
    far: T.Mesh[] = [];
  async function add(
    geom: T.BufferGeometry,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    a: number,
    b = 0,
    c = 0,
    bridge = false,
  ) {
    // The south escarpment and the west approach expose the uncontrolled
    // back edge of three surveys. Replace their silhouettes with sealed solids.
    if (geom === cliffMesh && ((x === -35 && z === 31) || (x === -17 && z === 37) || (x === -8 && z === 15)))
      return;
    if (geom === coastWall && (x === -13 || x === -29)) return;
    if (geom === mountain && x < 0 && z > 25 && x > -50) return;
    const south = x > -29 && x < 6 && z > 34 && z < 49;
    const stream = x > 41 && x < 57 && Math.abs(z - 25) < 2.65;
    if ((geom === roche || geom === gravel) && (south || stream)) {
      if (
        south &&
        z < 48.4 &&
        x < 5.5 &&
        x > -28 &&
        (z < 45.9 || Math.abs(baseAt(x, z + 0.31) - baseAt(x, z - 0.31)) > 0.151)
      )
        return;
      if (stream && x > 43 && x < 55 && Math.abs(z - 25) < 1.77) return;
      const reach = Math.min(1.44, 0.41 * Math.max(w, d));
      const foot = Math.min(
        baseAt(x, z),
        baseAt(x + reach, z),
        baseAt(x - reach, z),
        baseAt(x, z + reach),
        baseAt(x, z - reach),
      );
      if (w < 0.92 && south && baseAt(x, z) - foot > 0.19) return;
      y = Math.min(y, foot - h * 0.208);
      if (south && w > 1.1) {
        if (h < 2.96) return;
        geom = crags[Math.abs(Math.trunc(x * 7 + z)) % 3];
        h = Math.max(w * 0.863, h * 1.18);
        y = foot - h * 0.44;
        b *= 0.28;
        c *= 0.25;
      }
    }
    // Widen the buried foot of south-facing lava buttresses. Use a closed
    // outcrop all the way to its contact line instead of a projecting cap.
    if (south && y < 0 && crags.includes(geom) && h > 7) {
      const facing = geom.clone();
      const pos = facing.attributes.position;
      for (let j = 0; j < pos.count; j++) {
        const t = pos.getY(j);
        const spread = 1 + 0.56 * (1 - t * t);
        pos.setX(j, pos.getX(j) * spread);
        pos.setZ(j, pos.getZ(j) * spread);
      }
      facing.computeVertexNormals();
      geom = facing;
    }
    // Embed exposed scree and the large scan LOD on the same underlying shelf.
    // In particular the LOD of a large scan still comes from the original block matrix.
    if ((geom === roche || geom === gravel) && x < -3 && x > -22 && z > 8 && z < 22 && y > 13.5) {
      if (y > 14.95) return;
      h = Math.min(h, w * 0.84);
      y -= h * 0.18;
      c *= 0.25;
    }
    if (
      (geom === roche || geom === gravel) &&
      x > -44.5 &&
      x < -40.8 &&
      z > 33 &&
      z < 37.8 &&
      y > 2.7 &&
      w > 0.68
    ) {
      h *= 0.68;
      y -= h * 0.34;
      c *= 0.18;
      b *= 0.24;
    }
    if (geom === gravel) {
      const footprint = Math.sqrt(w * d);
      if (y < 0.26) {
        h = Math.min(h, 1.35 * footprint);
        if (y < -0.45 && h < 0.58) return;
      }
      if (y > 1.7 && h > 1.26 * footprint) {
        const extra = h - 1.26 * footprint;
        h -= extra;
        y -= 0.12 * extra;
      }
      // Exposed slabs need full relief both near the road and at a silhouette.
      if (x > -45.5 && x < -41.7 && z > 35.8 && z < 40.5 && y > 3.45 && footprint > 0.52) {
        // Close to the camera on the road shoulder, the low-detail chip's
        // underside can be exposed by its roll. Nest a fractured mass here.
        geom = crags[1];
        y -= 1.23 * h;
        w *= 0.84;
        h *= 1.06;
        d *= 0.81;
        b *= 0.24;
        c *= 0.31;
      } else if (
        (z > 9 && z < 32 && x < -3 && x > -31 && y > 12 && footprint > 0.68) ||
        (x < -56 && z > 58 && z < 64 && y > 10 && footprint > 1.64)
      ) {
        if (y > 14.8) {
          h *= 0.66;
          y -= 0.46;
          b *= 0.14;
          c *= 0.12;
        }
        geom = skerries[Math.abs(Math.floor(x + z)) % 5];
        y -= 0.67 * h;
        h *= 0.97;
        w *= 1.07;
        d *= 1.06;
      }
    }
    await resources.checkpoint();
    const rock = new T.Mesh(geom);
    rock.position.set(x, y, z);
    rock.rotation.set(b, a, c, "YXZ");
    rock.scale.set(w, h, d);
    rock.updateMatrixWorld();
    rock.matrixAutoUpdate = false;
    rock.castShadow = Math.abs(x) < 71 && Math.abs(z) < 91;
    rock.receiveShadow = true;
    if (geom === gravel) gravelTransforms.push(rock.matrixWorld.clone());
    else {
      world.add(rock);
      if (geom === roche) blocks.push(rock);
      else far.push(rock);
    }
    // Rasterize every scan triangle into the physical bathymetry grid.
    if (!rock.castShadow) return;
    const verts = geom.attributes.position,
      idx = geom.index!;
    const points = Array.from({ length: verts.count }, (_, i) =>
      new V().fromBufferAttribute(verts, i).applyMatrix4(rock.matrixWorld),
    );
    for (let i = 0; i < idx.count; i += 3) {
      if (i % 98304 === 0 && i) await resources.checkpoint();
      const a = points[idx.getX(i)],
        b = points[idx.getX(i + 1)],
        c = points[idx.getX(i + 2)];
      const u = b.x - a.x,
        v = b.z - a.z,
        s = c.x - a.x,
        t = c.z - a.z,
        den = u * t - v * s;
      if (Math.abs(den) < 1e-10) continue;
      const x1 = Math.max(0, Math.ceil((Math.min(a.x, b.x, c.x) + 70) * sx)),
        x2 = Math.min(n - 1, Math.floor((Math.max(a.x, b.x, c.x) + 70) * sx));
      const z1 = Math.max(0, Math.ceil((Math.min(a.z, b.z, c.z) + 90) * sz)),
        z2 = Math.min(n - 1, Math.floor((Math.max(a.z, b.z, c.z) + 90) * sz));
      for (let j = z1; j <= z2; j++)
        for (let k = x1; k <= x2; k++) {
          const px = k / sx - 70 - a.x,
            pz = j / sz - 90 - a.z,
            alpha = (px * t - pz * s) / den,
            beta = (u * pz - v * px) / den;
          if (alpha >= 0 && beta >= 0 && alpha + beta <= 1) {
            const hTri = a.y + (b.y - a.y) * alpha + (c.y - a.y) * beta;
            canopy[j * n + k] = Math.max(canopy[j * n + k], hTri);
            // Physical bathymetry & driving clearance leaves the elevated arch bridge span open (< 2.68 m)
            if (!bridge || hTri < 2.68) data[j * n + k] = Math.max(data[j * n + k], hTri);
          }
        }
    }
  }
  // The elevated span has open water beneath. Only the bases enter the height envelope.
  const rng = random(661);
  for (const [localX, z, s, h, d, yaw] of [
    [6.6, 12.5, 2.4, 3.4, 2.3, 0.08],
    [7.91, 10.7, 2.5, 2.12, 1.44, 0.72],
    [5.22, 10.31, 1.55, 1.58, 1.16, 0.17],
    [4.78, 11.65, 0.88, 1.29, 0.74, 2.7],
    [7.6, 8.44, 1.96, 2.2, 0.98, 1.72],
    [-8.79, 7.82, 2.3, 2.15, 2.5, 0.92],
    [-6.93, 14.5, 1.72, 2.34, 1.6, 1.35],
    [-7.85, 12, 1.5, 1.7, 1.25, 0.33],
    [12.2, -11.2, 2.61, 3.51, 2.34, -0.6],
    [9.16, -14.2, 1.8, 2.26, 2.22, -0.8],
    [-8.5, 27, 2.6, 1.75, 2.71, 1.4],
    [8.58, 27.87, 2.9, 3.26, 2.32, 2.6],
    [4.5, 30.45, 1, 0.96, 0.9, -0.3],
    [10.64, 24.12, 2.13, 2.85, 2.08, -0.2],
    [-5.91, 33.75, 2.41, 1.89, 1.87, -1.2],
  ]) {
    const x = localX - 49;
    const y = Math.abs(z) < 5 ? Math.max(1.44, baseAt(x, z) + h * 0.23) : baseAt(x, z) + h * 0.24;
    await add(roche, x, y, z, s, h, d, yaw, -0.12 + 0.24 * rng(), 0.14);
    for (let i = 0; i < 7; i++) {
      const a = rng() * 6.28,
        k = s * (0.105 + 0.32 * rng()),
        u = x + Math.cos(a) * s * 0.69,
        v = z + Math.sin(a) * d * 0.88;
      if (Math.abs(u + 49) < 4.4) continue;
      await add(
        gravel,
        u,
        Math.min(y, terrainY(u, v)) + k * 0.03,
        v,
        k,
        k * (0.55 + rng()),
        k * 0.7,
        rng() * 6,
        0.21,
        -0.12,
      );
    }
  }
  await add(archShape, -49, 0, -1.7, 1, 1, 1, 0, 0, 0, true);
  await resources.checkpoint();
  const vault = far[far.length - 1];
  // Separate the next deterministic scatter field from this outcrop.
  for (let i = 0; i < 6 * 2 + 6 * 7 * 4 + 7 * 4 * 5; i++) rng();
  // Long exposures of the scanned cliff interleave with the edges of the capes.
  await resources.checkpoint();
  const lines = route.concat([
    [-49, -10],
    [-45, -23],
    [-44, -34],
    [-51, -48],
  ]);
  const offset = (x: number, z: number) => {
    let best = 1e5;
    for (let i = 1; i < lines.length; i++) {
      if (i === route.length) continue;
      const [u, v] = lines[i - 1],
        a = lines[i][0] - u,
        b = lines[i][1] - v;
      const t = clamp(((x - u) * a + (z - v) * b) / (a * a + b * b));
      best = Math.min(best, (x - u - t * a) ** 2 + (z - v - t * b) ** 2);
    }
    return Math.sqrt(best);
  };
  for (const [x, z, w, h, yaw] of [
    [-35, 31, 0.65, 1.47, 0.84],
    [-17, 37, 0.61, 0.97, -0.34],
    [-61, 52, 0.55, 1.22, 1.63],
    [36, 6, 0.73, 1.29, 1.39],
    [17, -47, 0.54, 0.95, 1.91],
    [-15, -43, 0.51, 0.49, 1.48],
    [25, 25, 0.49, 0.89, 1.12],
    [-8, 15, 0.49, 0.76, 0.85],
    [8, 41, 0.48, 0.54, -0.56],
    [32, -30, 0.46, 0.68, -0.38],
    [-28, -7, 0.47, 0.42, 1.54],
  ]) {
    // Bury open-backed cliff scans against the rock mass.
    await add(cliffMesh, x, -2.8, z, w * 0.84, h * 0.9, w * 1.09, yaw, 0.063 * rng(), 0.11 * (rng() - 0.5));
    for (let i = 0; i < 17; i++) {
      const u = (rng() - 0.5) * w * 39,
        v = (rng() - 0.5) * w * 13;
      const dx = x + u * Math.cos(yaw) + v * Math.sin(yaw),
        dz = z - u * Math.sin(yaw) + v * Math.cos(yaw);
      const size = (1.35 + rng() * 4.4) * w;
      if (offset(dx, dz) < size + 4) continue;
      const y = Math.max(-1.32, baseAt(dx, dz) - 0.23 * size);
      await add(
        i % 5 ? gravel : roche,
        dx,
        y,
        dz,
        size,
        size * (1.15 + rng() * 1.42),
        size * 0.8,
        yaw + rng() * 0.87,
        0.27 * rng(),
        0.38 * rng(),
      );
    }
  }
  // Large tilted joints fracture into smaller rockfall and partly submerged outliers.
  for (let i = 0; i < 4900; i++) {
    const x = rng() * 132 - 66,
      z = rng() * 168 - 84,
      dist = offset(x, z),
      y = baseAt(x, z);
    if (y < -2.25 || dist < 3.27) continue;
    const r = Math.min(
      (0.39 + 3.89 * rng() ** 2.3) * (0.79 + 0.24 * Math.sin(x * 0.92 + z * 0.57)),
      (dist - 2.95) * 0.65,
    );
    const ht = r * (0.64 + rng() ** 2 * 1.27);
    // Partly bury the toe of detached slabs against the underlying slope, including coarser LODs.
    const foundation = Math.min(
      y,
      (baseAt(x - r * 0.42, z) +
        baseAt(x + r * 0.42, z) +
        baseAt(x, z + r * 0.42) +
        baseAt(x, z - r * 0.42)) *
        0.25,
    );
    const dipX = (baseAt(x - 0.65, z) - baseAt(x + 0.65, z)) / 1.3;
    const dipZ = (baseAt(x, z - 0.65) - baseAt(x, z + 0.65)) / 1.3;
    const steep = Math.min(1, Math.hypot(dipX, dipZ) * 0.44);
    const rYaw = rng() * 3.14,
      rPitch = -0.42 + rng() * 0.91,
      rRoll = 0.91 * rng() - 0.48,
      rD = r * (0.42 + 0.54 * rng());
    // Eliminate floating/perched "pimple" boulders on steep elevated headland walls while keeping
    // deterministic RNG state and retaining natural shoreline/talus scree at cliff feet.
    const perchedPimple = y > 3.1 && steep > 0.28 && r < 2.55;
    if (!perchedPimple) {
      await add(
        i % 8 || r < 1.4 ? gravel : roche,
        x,
        foundation - (0.128 + 0.183 * steep) * ht,
        z,
        r,
        ht,
        rD,
        rYaw,
        rPitch,
        rRoll,
      );
    }
    for (let k = 0; k < 3; k++) {
      const xx = x + (rng() - 0.5) * 2.97 * r,
        zz = z + (rng() - 0.5) * 2.74 * r,
        rr = 0.08 + 0.44 * r * rng();
      const sH = rr * (0.61 + rng()),
        sYaw = rng() * 6.28;
      if (perchedPimple || offset(xx, zz) < 3 + rr) continue;
      await add(gravel, xx, baseAt(xx, zz) - rr * 0.18, zz, rr, sH, 0.73 * rr, sYaw, 0.23, 0.16);
    }
  }
  // Eroded toes at the landward ends of the exposures.
  for (const [x, z, w, h, d, yaw] of [
    [-60, 29, 4.7, 7.65, 4.21, -0.34],
    [-62, 27, 3.32, 4.7, 4.25, 0.53],
    [-56, 32, 2.51, 4.7, 2.73, 0.38],
    [-38, 29, 3.11, 6.78, 4.15, 0.72],
    [-40, 32, 2.67, 4.93, 3.11, 0.45],
    [44, -25, 2.45, 4.37, 2.61, 0.54],
    [60, -20, 2.86, 5.21, 3.84, -0.2],
    [42, -15, 2.24, 4.42, 2.68, 0.81],
  ]) {
    await add(roche, x, baseAt(x, z) - 0.15 * h, z, w, h, d, yaw, 0.08, 0.28);
  }
  // Photogrammetric scarps. Place the open backs into the headlands, fractured
  // faces outwards. Nonuniform height and separate dips follow the coastal faults.
  for (const [x, y, z, w, h, d, yaw, dip, roll] of [
    [38, 6.1, 1, 13.2, 12.8, 8.7, 1.51, -0.08, -0.14],
    [36, 4, 10.1, 12.9, 11.4, 9.2, 1.17, 0.13, 0.21],
    [35, 3, -9, 13.5, 12.7, 8, 1.94, -0.13, -0.24],
    [30, 3.2, -15.7, 9.4, 10.1, 7.6, 2.37, 0.09, 0.12],
    [32, 1, -24, 9, 10, 7, 2.35, 0.14, -0.19],
    [16, 0.23, -45, 14, 11, 9, 0.71, -0.11, 0.18],
    [-29, 3, 33, 14, 13, 10, 1.2, -0.14, 0.09],
    [-22, 1.4, 19, 13, 14, 9, 1.11, 0.11, -0.18],
    [-36, 4, 40, 13.6, 12.1, 7.3, -1.22, 0.06, -0.19],
    [-60, 1, 44, 11.9, 11, 7.7, 1.36, 0.15, 0.09],
    [-62, 3, 57, 14, 10.2, 8.12, 1.76, -0.09, 0.12],
    [28, 1, 33, 12, 8.5, 8, 0.52, 0.12, -0.16],
    [41, 0.3, -25, 10, 8, 6.3, 1.41, 0.13, -0.09],
    [61, -1, -21, 10.4, 9.8, 7.4, -1.21, 0.06, 0.17],
    [63, -1, -11, 12.6, 10.4, 8, -1.72, -0.18, 0.13],
    [-39, -0.7, 9, 7, 6, 6, -1.23, -0.21, 0.11],
    [39, 7, 6, 8, 9.5, 5.9, 1.63, 0.13, 0.04],
    [35, 6, -6, 7.3, 10.9, 6, 1.95, -0.13, -0.09],
    [28, 6, -10, 13.3, 10.4, 8.3, 1.91, -0.16, 0.21],
  ]) {
    await add(mountain, x, y - 1.12, z, w, h * 0.927, d, yaw, dip, roll);
    await add(
      crags[Math.abs(Math.trunc(x + z)) % 3],
      x - 0.83,
      y - 0.4,
      z + 0.4,
      w * 0.853,
      h * 0.81,
      d * 0.931,
      yaw + 0.38,
      dip + 0.13,
      roll - 0.19,
    );
  }
  for (const [x, y, z, w, h, d, a] of [
    [39, 7, -1.4, 13.2, 9.7, 7.8, 1.29],
    [39.9, 8, 8.8, 10.7, 8.4, 7.3, 1.61],
    [34, 6, -11, 11.7, 11.1, 8.4, 2.07],
    [29, 5, -17, 11.6, 9.5, 6.1, 1.93],
    [42, 1, -21, 8.1, 8.7, 7.2, 1.54],
    [60.3, -1, -25, 8.1, 6.3, 5.3, -1.55],
    [-37, 7, 39, 7.9, 9.6, 8.4, 2.68],
    [-60, 2, 49, 9.1, 11.9, 8.1, 0.54],
    [-57, -1, 3, 6, 7, 5, 1.4],
    [-40, -1, -5, 7, 7.1, 6, -1.67],
    [31, 2, 25, 9, 10, 8, 2.16],
  ])
    await add(
      crags[Math.abs(Math.trunc(z)) % 3],
      x,
      y - 2.71,
      z,
      w,
      h * 0.89,
      d,
      a,
      0.073 * Math.sin(z),
      0.117 * Math.cos(x),
    );
  for (const [x, y, z, w, h, d, a] of [
    [32, 3.2, -3, 35, 9.6, 12.5, 1.71],
    [-29, 3, 30, 29, 11, 10, -0.88],
    [9, 0, -44, 36, 9, 9, 2.7],
    [-13, 2, 35, 31, 8, 9, -0.64],
    [27, 1, 19, 31, 9, 10, 1.49],
  ])
    await add(coastWall, x, y - (x === -29 ? 6 : 3.85), z, w, h * 0.78, d, a, -0.06, 0.055);
  // Cover the headland and east wall with interlocking basalt buttresses.
  for (const [ci, x, y, z, w, h, d, yaw, dip, roll] of [
    [0, -14.8, 3.8, 11.4, 15.8, 15.6, 13.0, 0.52, -0.05, 0.07],
    [1, -21.2, 1.8, 8.2, 14.6, 13.8, 12.0, -0.38, 0.06, -0.08],
    [2, -10.4, 5.6, 17.5, 14.2, 14.0, 12.2, 1.12, -0.04, 0.06],
    [0, -18.5, 4.8, 16.4, 13.8, 14.8, 11.4, 0.85, 0.05, -0.07],
    [1, -25.4, 0.2, 13.8, 13.2, 12.6, 11.4, 0.24, -0.06, 0.05],
    [2, -14.2, 7.2, 14.2, 12.4, 12.8, 11.2, -0.75, 0.04, -0.05],
    [2, 23.6, -1.8, -26.8, 13.6, 12.8, 11.4, -1.42, 0.04, -0.06],
    [0, 25.8, -1.6, -19.2, 14.2, 13.4, 11.8, -1.78, -0.05, 0.07],
    [1, 19.2, -2.0, -32.4, 13.4, 11.6, 10.6, -1.18, 0.06, -0.05],
    [2, 29.4, -1.2, -11.6, 13.8, 13.8, 11.2, -1.62, -0.04, 0.06],
    [0, 26.8, -1.8, -33.2, 12.6, 11.2, 10.4, -1.94, 0.05, -0.04],
    // Additional smooth inner-cove terrain flanks seen in aerial view (all >11m from trail, zero physics delta!)
    [1, 31.8, -1.2, 3.5, 13.4, 12.4, 11.6, 1.38, -0.05, 0.06],
    [0, 30.2, -1.4, 7.6, 13.8, 12.2, 11.4, 1.72, 0.04, -0.05],
    [2, 26.8, -1.5, 12.4, 13.2, 11.4, 11.0, 1.15, -0.04, 0.05],
    [1, 18.8, -1.6, 13.2, 14.2, 12.8, 12.0, 2.05, 0.05, -0.06],
    [2, -19.5, -1.4, -34.5, 14.2, 11.8, 11.2, 0.42, 0.04, -0.06],
    [0, -10.5, -1.8, -38.5, 13.8, 10.6, 10.8, -0.35, -0.05, 0.05],
    [1, -31.2, 1.6, 20.8, 13.4, 12.6, 11.8, -0.52, -0.04, 0.05],
    [0, -28.6, 0.8, 16.4, 12.8, 11.6, 11.2, 0.34, 0.05, -0.04],
    [0, -32.2, 2.6, 25.4, 12.6, 12.2, 11.2, -0.94, 0.04, -0.05],
    [2, -27.4, -1.8, -5.2, 12.6, 9.6, 10.8, -0.78, 0.04, -0.05],
    [0, -21.8, -1.8, -0.4, 13.2, 10.2, 11.2, 0.62, -0.04, 0.05],
    [0, -19.6, -6.4, -17.5, 8.8, 10.0, 7.0, -0.77, 0.0, 0.0],
    [1, -12.2, -2.8, -25.8, 10.2, 7.6, 8.5, 0.31, 0.0, 0.0],
    [1, -26.4, -3.4, -44.6, 10.6, 7.1, 9.3, 0.28, 0.0, 0.0],
    [2, -18.8, -1.8, -42.4, 13.6, 10.4, 11.2, -0.46, -0.05, 0.04],
    [1, 10.8, -1.8, -35.4, 14.4, 11.6, 11.6, -1.12, 0.04, -0.06],
    [2, 2.4, -1.8, -38.2, 14.2, 11.2, 11.4, -0.64, -0.05, 0.05],
    [0, -5.2, -1.8, -39.0, 13.6, 10.6, 11.0, 0.18, 0.04, -0.04],
    [2, 16.0, -1.2, 7.4, 13.4, 11.4, 11.2, 1.48, -0.04, 0.06],
    [0, 22.4, -1.4, 4.2, 13.2, 11.0, 11.0, 1.92, 0.05, -0.05],
    [0, 3.5, -1.6, -12.6, 11.8, 9.6, 10.6, -0.58, 0.04, -0.05],
    [2, -5.8, -1.6, -7.6, 11.6, 9.4, 10.4, 0.94, -0.04, 0.05],
    [1, -37.4, 4.6, 36.8, 11.6, 14.8, 11.2, -0.44, 0.03, -0.05],
    [0, -39.6, 3.6, 41.4, 8.8, 10.6, 8.6, 0.72, -0.04, 0.04],
    [2, 64.6, 1.2, -15.2, 10.6, 11.8, 10.4, 1.62, 0.04, -0.05],
    [1, -30.6, -1.6, -21.4, 9.2, 6.2, 8.6, 0.64, 0.0, 0.0],
    [2, -36.2, -1.6, 4.2, 8.6, 5.8, 7.8, -0.52, 0.0, 0.0],
  ]) {
    await add(crags[ci], x, y, z, w, h, d, yaw, dip, roll);
  }
  // Closed outcrops, with buried roots. The old open coastal survey sheet
  // bridged ravines on steep faces and left unsupported fragments at the water.
  for (const [x, z, w, h, a] of [
    [19.6, -60, 6.2, 3.31, -0.42],
    [59.4, -22.7, 6.8, 4, 0.37],
    [-59, 19.5, 6, 2.8, 1.13],
    [-57.8, 28.0, 5.2, 2.3, 0.78],
    [-58.4, 36.5, 5.8, 2.6, -0.45],
    [-57.6, 45.2, 5.4, 2.4, 1.24],
    [-41.2, 47.0, 5.0, 2.2, -0.92],
    [40, 11, 6.7, 3.4, 1.21],
    [34, 47, 7, 3.5, -0.52],
  ]) {
    await add(skerries[3], x, baseAt(x, z) - h * 0.62, z, w, h, w * 0.77, a, 0.09, -0.14);
  }
  // Spalls at the springings, clustered where the tide uncovers the footing.
  const spalls = random(7806);
  for (const side of [-1, 1])
    for (let i = 0; i < 58; i++) {
      const z = spalls() * 10 - 5.2;
      const x = -49 + side * (3.22 + 1.62 * spalls() + 0.46 * Math.sin(z * 2.06));
      const r = 0.19 + 0.84 * spalls() ** 1.55;
      if (Math.abs(x + 49) < 2.96 + r * 0.44) continue;
      await add(
        gravel,
        x,
        -0.196 - 0.12 * r + 0.22 * spalls(),
        z,
        r,
        0.59 * r + 0.42 * spalls(),
        r * (0.74 + spalls() * 0.48),
        spalls() * 5,
        0.62 * spalls() - 0.34,
        0.65 * spalls() - 0.37,
      );
    }
  // Spalled fragments fall around the edges of the intertidal joints.
  // They settle in naturally submerged crevices outside the main wheel tracks.
  for (const [x, z, rx, rz] of [
    [-58.6, 1.8, 3.46, 4.86],
    [44, -30.7, 4.87, 6.15],
    [59, -25, 4.83, 7.4],
    [62, -8, 4, 5.35],
    [-39, 8, 3.63, 4.8],
  ]) {
    for (let j = 0; j < 107; j++) {
      const a = spalls() * 6.28,
        t = 0.41 + spalls() * 0.72;
      const X = x + Math.cos(a) * rx * t,
        Z = z + Math.sin(a) * rz * t;
      const r = 0.29 + 1.86 * spalls() ** 2.71;
      if (offset(X, Z) < 3.36 + 0.72 * r || terrainY(X, Z) > 0.36) continue;
      const bottom = baseAt(X, Z),
        y = Math.min(0.04, Math.max(bottom - 0.14 * r, -0.58 + 0.31 * spalls()));
      // Ensure every exposed shoulder has a footing down to the seabed.
      const length = Math.min(r * 1.02, Math.max(r * (0.51 + spalls() * 0.67), y - bottom));
      await add(
        gravel,
        X,
        Math.min(y - length * 0.21, bottom + length * 0.22),
        Z,
        r,
        length * 1.34,
        r * (0.66 + 0.42 * spalls()),
        a + spalls(),
        0.32 - 0.7 * spalls(),
        spalls() - 0.42,
      );
    }
  }
  // Windward slab terraces break up isolated pointed remnants on the long spit.
  for (const [x, z, w, d, dip] of [
    [54.96, 36.98, 2.86, 2.31, -0.44],
    [55.68, 42.94, 3.1, 3.94, 0.28],
    [56.1, 50.56, 1.93, 2.72, 0.48],
    [43.04, 41.13, 1.54, 2.78, 0.61],
    [42.2, 48.56, 2.3, 3.18, 0.22],
  ]) {
    const base = baseAt(x, z);
    await add(roche, x, base - 0.12, z, w, w * 0.72, d, dip, dip * 0.71, 0.42);
    for (let i = 0; i < 18; i++) {
      const X = x + w * (spalls() - 0.5) * 1.42,
        Z = z + d * (spalls() - 0.5) * 1.79;
      const size = 0.24 + 1.33 * spalls() ** 1.4;
      if (offset(X, Z) < 3.46 + 0.95 * size) continue;
      await add(
        gravel,
        X,
        baseAt(X, Z) - size * 0.11,
        Z,
        size * 1.16,
        size * (0.48 + 0.72 * spalls()),
        size * 0.77,
        dip + spalls() * 2.5,
        0.18 - 0.43 * spalls(),
        spalls() - 0.6,
      );
    }
  }
  // Fan-shaped collapses along fissures and the outer shoulders.
  const debris = random(97013);
  for (let i = 0; i < 306; i++) {
    await resources.checkpoint();
    const seg = 1 + Math.floor(debris() * (route.length - 1)),
      t = debris(),
      [x0, z0] = route[seg - 1],
      [x1, z1] = route[seg];
    const angle = Math.atan2(z1 - z0, x1 - x0),
      u = (debris() < 0.5 ? -1 : 1) * (3.34 + debris() * 5.6);
    const x = x0 + t * (x1 - x0) - u * Math.sin(angle),
      z = z0 + t * (z1 - z0) + u * Math.cos(angle);
    const strike = angle + (debris() - 0.5) * 2.33;
    for (let j = 0; j < 13; j++) {
      const m = debris(),
        a = strike + (debris() - 0.5) * 1.97,
        X = x + Math.cos(a) * m * 3.25,
        Z = z + Math.sin(a) * m * 3.25;
      const r = 0.092 + (1 - m) * (0.78 + debris() ** 2 * 1.35);
      const y = baseAt(X, Z);
      if (y < -1.7 || offset(X, Z) < 3.29 + 1.04 * r) continue;
      const high = r * (0.49 + debris() * 0.95);
      await add(
        gravel,
        X,
        y - high * (0.15 + 0.193 * debris()),
        Z,
        r * 0.89,
        high,
        r * (0.42 + 0.33 * debris()),
        strike + 0.71 * debris(),
        -0.23 + 0.47 * debris(),
        0.33 - 0.76 * debris(),
      );
    }
  }
  // Accessible natural anchor boulders at the edge of each recovery zone.
  await resources.checkpoint();
  const anchors: T.Vector3[] = [];
  for (const [x, z] of [
    [47.3, -30],
    [56.7, -19],
    [47.6, -9],
    [57.2, 2],
    [46, -46],
    [-54.6, 20],
    [-43, -8],
    [-63, -30],
    [-42, 54],
    [-28, -64],
    [13, -69],
    [45, 52],
    [29, 70],
    [-19, 66],
    [53, 36],
  ]) {
    const i = anchors.length;
    const y = Math.max(-0.21, terrainY(x, z));
    await add(roche, x, y + 0.35, z, 1.04, 1.97, 0.79, i * 2.04, -0.08, 0.19);
    anchors.push(new V(x, y + 0.79, z));
  }
  // These are welded, closed crags. Their roots extend beneath the complete
  // valley floor, including the low shelves of the south hairpin.
  for (const [i, x, z, w, h, d, yaw] of [
    [2, -36.7, 32.8, 11.6, 14.64, 9.81, 0.65],
    [0, -39.4, 38.85, 8.33, 13.42, 8.35, -0.41],
    [1, -17.6, 36.3, 12.83, 12.61, 8.47, -0.81],
    [2, -10.2, 38.6, 9.23, 9.96, 8.63, -0.46],
    [0, -6.56, 38.01, 8.25, 10.83, 8.19, 0.52],
    [1, -2.23, 38.68, 8.14, 8.92, 7.16, 1.42],
    [2, -7.6, 16.1, 13.74, 14.18, 10.44, -0.71],
    [0, -25.4, 31.42, 12.47, 14.26, 11.23, 0.25],
  ])
    await add(crags[i], x, -1.83, z, w, h, d, yaw, 0.032, -0.12);
  await add(crags[2], 43.03, 5.63, 24.19, 3.76, 3.77, 3.19, -0.832, 0.006, 0.03);
  await add(crags[0], 43.79, 5.83, 26.27, 3.62, 2.95, 2.44, 0.692, 0.043, -0.019);
  // Shield the exposed seam on the west crown with a contiguous ledge.
  await add(crags[0], -6.8, 5.46, 13.27, 10, 8.73, 8, -0.63, -0.05, 0.08);
  await add(crags[2], -9.32, 8.1, 14.11, 8.48, 9.28, 7.19, -0.83, 0.031, -0.129);
  await add(skerries[2], -6.65, 7.56, 14.21, 6.16, 9.98, 5.29, 1.14, 0.08, 0.114);
  await add(skerries[4], 19.8, 7.28, -60.9, 7.33, 3.82, 6.14, -1.14, -0.06, 0.16);
  // Tilted fracture bed at the north spit. Sit the roots below the road shoulder.
  await add(crags[0], 22.6, 0.57, -63.87, 3.66, 2.51, 2.36, -0.63, 0.23, -0.11);
  await add(skerries[3], 21.34, 1.31, -64.46, 2.88, 1.52, 1.93, -0.38, 0.31, -0.21);
  await add(crags[2], -41.72, 2.72, 35.29, 2.15, 2.29, 2.41, 1.87, 0.084, -0.15);
  await add(crags[1], -56.98, 8.09, 60.06, 4.35, 3.92, 3.51, 0.74, -0.12, 0.18);
  await add(crags[1], -43.06, 2.47, 34.38, 2.78, 2.61, 2.56, 0.74, -0.093, 0.24);
  // Buried ledges at the breaks of slope. Keep the straight descent open.
  for (const [x, z, w, h, yaw] of [
    [-41.1, 39.6, 5.3, 2.5, 0.78],
    [-42.9, 41.2, 2.8, 1.9, 0.17],
    [-40, 43.8, 5.1, 3.4, 0.49],
    [-42.64, 47.6, 2.95, 1.35, -0.42],
    [-40.1, 49.2, 3.4, 2.5, -0.5],
    [-41.76, 53.85, 4.2, 2.1, 0.61],
    [-56.63, 34.46, 3.89, 3.94, 0.76],
    [-57.81, 33.46, 2.96, 3.1, -1.02],
    [-55.41, 35.42, 2.65, 2.77, -0.49],
    [-54.82, 33.2, 2.62, 1.82, 0.44],
    [-54.25, 34.3, 1.9, 1.45, 0.83],
    [-54.28, 31.9, 2.47, 1.65, 0.54],
    [-54.18, 40.6, 2.1, 1.44, 0.26],
    [-55.26, 42.3, 3.4, 2.16, 0.73],
    [-53.46, 50.3, 2.6, 2.2, 0.66],
    [-45.27, 36.4, 1.51, 1.49, -0.81],
    [-44.42, 37.5, 2.3, 1.86, 0.39],
    [-45.69, 29.3, 1.29, 0.78, 0.6],
    [-56.7, 43.8, 3.9, 2.45, -0.25],
    [-55.94, 46.6, 2.63, 1.43, 0.62],
  ])
    await add(crags[Math.floor(z) % 3], x, baseAt(x, z) - 0.49 * h, z, w, h, w * 0.71, yaw, 0.13, -0.12);
  await resources.checkpoint();
  const pool = resources.own(new Pool(renderer, gpu, sky, skyProbe));
  await pool.prepare(resources, data, facies, canopy);
  await resources.checkpoint();
  impactSpray(world, pool, terrainY, maps);
  const rockMat = geology(maps, pool, "block"),
    cliffMat = geology(maps, pool, "cliff");
  // Decimate the scan once, preserving every full resolution block in the foreground.
  const shell = gravel.clone();
  shell.deleteAttribute("normal");
  shell.deleteAttribute("uv");
  const welded = mergeVertices(shell, 0.001);
  const distant = new SimplifyModifier().modify(welded, Math.max(0, welded.attributes.position.count - 77));
  distant.computeVertexNormals();
  // Keep a non-degenerate tangent basis after welding scan seams. The
  // distance blend below the LOD transition uses world-space minerals.
  const pos = distant.attributes.position;
  const projected = new T.BufferAttribute(new Float32Array(2 * pos.count), 2);
  for (let i = 0; i < pos.count; ++i)
    projected.setXY(i, pos.getX(i) + 0.45 * pos.getY(i), pos.getZ(i) + 0.71 * pos.getY(i));
  distant.setAttribute("uv", projected);
  const stoneGroups = [roche, gravel, distant].map((geometry, i) => {
    const g = new T.InstancedMesh(geometry, rockMat, Math.max(1001, gravelTransforms.length + blocks.length));
    g.castShadow = i < 2;
    g.receiveShadow = true;
    g.frustumCulled = false;
    g.instanceMatrix.setUsage(T.DynamicDrawUsage);
    world.add(g);
    return g;
  });
  // Fractured scree follows the drainage cuts beside the east ascent and
  // the shoulder above the north spit, away from the wheel tracks.
  const rubble = random(4803),
    shard = new T.Object3D();
  for (const [x0, z0, x1, z1, width, density] of [
    [-52.35, 28.7, -53.68, 34.51, 1.18, 156],
    [-53.58, 41.25, -52.43, 45.04, 1.61, 97],
    [-45.0, 31.02, -46.22, 38.59, 1.39, 94],
    [46.93, -28.6, 47.71, -24.1, 0.87, 149],
    [54.48, -31.2, 55.63, -27.6, 0.7, 118],
    [18, -65.7, 25.4, -64.3, 1.37, 263],
    [-20.3, 52.4, -19.51, 54.85, 0.47, 77],
    [-53.1, 75.9, -47.5, 76.45, 1.49, 246],
  ]) {
    for (let n = 0; n < density; n++) {
      const t = rubble(),
        spread = (rubble() + rubble() - 1) * width;
      const x = x0 + (x1 - x0) * t + spread,
        z = z0 + (z1 - z0) * t + (rubble() - 0.5) * width;
      if (z < 73.1 && offset(x, z) < 2.23) continue;
      const r = 0.074 + 0.537 * rubble() ** 3,
        h = r * (0.38 + 0.48 * rubble());
      const gradeX = Math.atan2(baseAt(x + 0.26, z) - baseAt(x - 0.26, z), 0.52);
      const gradeZ = Math.atan2(baseAt(x, z - 0.26) - baseAt(x, z + 0.26), 0.52);
      shard.scale.set(r, h, r * (0.66 + 0.27 * rubble()));
      shard.rotation.set(
        gradeZ + 0.17 * (rubble() - 0.5),
        rubble() * 2.63,
        gradeX + 0.17 * (rubble() - 0.5),
        "XZY",
      );
      shard.position.set(x, baseAt(x, z) - h * 0.117, z);
      shard.updateMatrix();
      gravelTransforms.push(shard.matrix.clone());
    }
  }
  const rockSamples = [...blocks.map((bl) => bl.matrixWorld), ...gravelTransforms].map((matrix, i) => ({
    matrix,
    center: new V().setFromMatrixPosition(matrix),
    large: i < blocks.length,
    r: matrix.getMaxScaleOnAxis(),
  }));
  for (const rock of blocks) {
    world.remove(rock);
    (rock.material as T.Material).dispose();
  }
  cliffMat.side = T.FrontSide;
  for (const face of far) {
    (face.material as T.Material).dispose();
    face.material = cliffMat;
  }
  // Low cairns are visual markers only. Use the same CC0 stone geometry on both sides.
  const waymarks = new T.InstancedMesh(gravel, rockMat, 56);
  let marks = 0;
  const M = new T.Object3D();
  for (const i of [2, 7, 12, 17, 19, 23, 30]) {
    const [a, b] = route[i],
      dx = a - route[i - 1][0],
      dz = b - route[i - 1][1],
      length = Math.hypot(dx, dz);
    for (const side of [-1, 1]) {
      const x = a + (side * 5.45 * dz) / length,
        z = b - (side * 5.45 * dx) / length;
      const markBed = terrainY(x, z);
      let y = markBed - 0.12;
      const submerged = markBed < -0.09;
      for (const size of [0.63, 0.48, 0.35, 0.22]) {
        M.scale.set(size, size * 0.76, size * 0.61);
        M.rotation.set(0.096 * rng(), rng() * 6.28, 0.09 * rng());
        M.position.set(x + 0.08 * (rng() - 0.5), y + size * 0.32, z + 0.08 * (rng() - 0.5));
        if (submerged) {
          const t = (0.63 - size) * 2.57;
          M.position.set(x + side * (t - 0.3) * 0.69, markBed + size * 0.093, z + 0.17 * Math.sin(5 * t));
          M.scale.set(size * 1.74, size * 0.81, size * 1.08);
          M.rotation.z = 0.24 * Math.cos(t * 2.1);
        }
        M.updateMatrix();
        waymarks.setMatrixAt(marks++, M.matrix);
        y += size * 0.54;
      }
    }
  }
  waymarks.castShadow = waymarks.receiveShadow = true;
  world.add(waymarks);
  // The final centimetres of relief use a simplified scan. Populate only nearby cells.
  const small = new SimplifyModifier().modify(welded, Math.max(0, welded.attributes.position.count - 25));
  small.computeVertexNormals();
  const chipPos = small.attributes.position;
  const chipUV = new T.BufferAttribute(new Float32Array(2 * chipPos.count), 2);
  for (let i = 0; i < chipPos.count; i++)
    chipUV.setXY(i, chipPos.getX(i) + 0.32 * chipPos.getY(i), chipPos.getZ(i) + 0.48 * chipPos.getY(i));
  small.setAttribute("uv", chipUV);
  const shingle = new T.InstancedMesh(small, rockMat, 15300);
  shingle.castShadow = shingle.receiveShadow = true;
  shingle.frustumCulled = false;
  shingle.instanceMatrix.setUsage(T.DynamicDrawUsage);
  world.add(shingle);
  const smooth = cobbles(world, maps);
  let vehicle: Drive | undefined;
  await resources.checkpoint();
  const grassFocus = bentGrass(world, terrainY, offset, random(3611), baseAt, gpu);
  // Scattered angular chips in the ruts and along their verges, rooted in
  // the same elevation field as the tyres. Leave the grass banks unbuilt.
  await resources.checkpoint();
  const fragments = new T.InstancedMesh(small, rockMat, 1070);
  const chips = random(1167);
  for (let i = 0; i < fragments.count; i++) {
    const cut = i < 640;
    const z = cut ? 11 + chips() * 24 : (i % 2 ? -6 : 50) + chips() * 19;
    const centre = cut ? 52.19 - 0.13 * z : i % 2 ? 52 : -49;
    const lateral = cut ? 0.23 + chips() * 2.67 : 1.6 + chips() * 1.44;
    const x = centre + (chips() > 0.5 ? 1 : -1) * lateral;
    const size = 0.029 + chips() ** 3 * (lateral < 1.44 ? 0.055 : 0.142);
    const ground = terrainY(x, z);
    M.position.set(x, ground - (gpu ? 0.17 : 0.079) * size, z);
    M.rotation.set(chips() * 0.6, chips() * 6, 0.3 * chips());
    M.scale.set(size, 0.51 * size, size * 0.833);
    M.updateMatrix();
    fragments.setMatrixAt(i, M.matrix);
  }
  fragments.receiveShadow = fragments.castShadow = true;
  fragments.name = "Angular road spoil";
  world.add(fragments);
  const trailSpalls = new T.InstancedMesh(gravel, rockMat, 1060);
  const scarp = random(2079);
  for (let i = 0; i < trailSpalls.count; i++) {
    const z = -30 + scarp() * 19;
    const dx = (scarp() - 0.5) * 6.8;
    const x = 51.23 + dx;
    const r = 0.022 + scarp() ** 3 * (Math.abs(dx) > 1.66 ? 0.135 : 0.064);
    const slope = Math.atan2(terrainY(x, z - 0.08) - terrainY(x, z + 0.08), 0.16);
    M.position.set(x, terrainY(x, z) - r * 0.146, z);
    M.rotation.set(slope + scarp() * 0.25, scarp() * 6, scarp() * 0.34, "XZY");
    M.scale.set(r, 0.55 * r, r * (0.54 + 0.5 * scarp()));
    M.updateMatrix();
    trailSpalls.setMatrixAt(i, M.matrix);
  }
  trailSpalls.receiveShadow = trailSpalls.castShadow = true;
  world.add(trailSpalls);
  const granules = new Float32Array(scree);
  // Compute inclination and the instance matrix once. Culling copies only the
  // visible subset to the dynamic buffer and never changes the ordering.
  const rounded = new Uint8Array(granules.length / 5);
  const placements = new Float32Array((granules.length / 5) * 16);
  const clusters = new Map<number, { x: number; z: number; indices: number[] }>();
  for (let i = 0; i < granules.length; i += 5) {
    if (i % 20000 === 0) await resources.checkpoint();
    const gx = granules[i],
      gz = granules[i + 1];
    if (gx > -29 && gx < 7 && gz > 33 && gz < 46.3) continue;
    if (gx > 42 && gx < 57 && Math.abs(gz - 25) < 2.6) continue;
    if (
      gx > -29 &&
      gx < 6 &&
      gz > 34 &&
      gz < 49 &&
      Math.abs(baseAt(gx, gz + 0.27) - baseAt(gx, gz - 0.27)) > 0.135
    )
      continue;
    const x = Math.round(granules[i] / 4),
      z = Math.round(granules[i + 1] / 4),
      key = x + z * 100;
    if (!clusters.has(key)) clusters.set(key, { x: x * 4, z: z * 4, indices: [] });
    clusters.get(key)!.indices.push(i);
    {
      const x = granules[i],
        z = granules[i + 1],
        r = granules[i + 2],
        u = granules[i + 3],
        a = granules[i + 4];
      const y = baseAt(x, z),
        incline = Math.atan2(baseAt(x, z - 0.2) - baseAt(x, z + 0.2), 0.4);
      const roll = Math.atan2(baseAt(x + 0.2, z) - baseAt(x - 0.2, z), 0.4);
      // Eliminate loose plates spanning abrupt ledge edges.
      const reach = r * 0.49;
      const lip = Math.min(
        baseAt(x + reach, z),
        baseAt(x - reach, z),
        baseAt(x, z + reach),
        baseAt(x, z - reach),
      );
      const root = Math.min(y - 0.079 * u, lip + 0.15 * u);
      M.position.set(x, root, z);
      M.rotation.set(incline + 0.21 * Math.sin(a * 3), a, roll + 0.19 * Math.cos(3 * a), "XZY");
      M.scale.set(r * 1.07, Math.max(0.37 * r, u * 1.09), r * (0.5 + 0.23 * Math.sin(5 * a) + 0.19));
      if (
        y < 1.77 &&
        facies[4 * (Math.round(x * sx + 600) + Math.round(z * sz + 600) * n) + 2] > 0.61 &&
        r < 0.26 &&
        Math.abs(incline) + Math.abs(roll) < 0.54 &&
        i % 7 !== 0
      ) {
        const half = 0.018 + Math.min(0.087, r * 0.441);
        const shallow = terrainY(x, z);
        if (Math.abs(shallow - y) < 0.095) {
          rounded[i / 5] = 1 + (i % 3);
          M.position.y = shallow - half * 0.184;
          M.scale.set(
            half,
            half * (0.361 + 0.114 * Math.cos(4.13 * a)),
            half * (0.73 + 0.159 * Math.sin(3 * a)),
          );
        }
      }
      // A wedgelike simplified rock can cut through a nearly level bottom.
      // Embed submerged loose stones into the actual wet bed with a rounded profile.
      if (y < -0.02 && y > -1.42 && x < -39 && z < 0) {
        const radius = Math.min(0.157, 0.025 + r * 0.41);
        rounded[i / 5] = 1 + (i % 3);
        M.position.y = terrainY(x, z) - radius * 0.125;
        M.rotation.set(incline, a, roll, "XZY");
        M.scale.set(radius, radius * (0.36 + 0.09 * Math.sin(a)), radius * (0.72 + 0.12 * Math.cos(4 * a)));
      }
      M.updateMatrix();
      M.matrix.toArray(placements, (i / 5) * 16);
    }
  }
  const roundedHeights: number[] = [];
  rounded.forEach((kind, i) => {
    if (kind !== 0) roundedHeights.push(placements[i * 16 + 13]);
  });
  world.userData.shingle = { count: roundedHeights.length, maxY: Math.max(...roundedHeights) };
  const lastScatter = new V(1e4, 0, 0),
    lastSight = new V();
  function scatter(at: T.Vector3, look: T.Vector3) {
    if (at.distanceToSquared(lastScatter) < 0.72 && look.dot(lastSight) > 0.989) return;
    lastScatter.copy(at);
    lastSight.copy(look);
    let k = 0;
    for (const b of smooth) b.count = 0;
    // Keep all contact-zone stones, including casters behind the driver, then cull by projected size.
    for (const cluster of clusters.values()) {
      const dist = Math.hypot(cluster.x - at.x, cluster.z - at.z);
      if (
        dist > 61 ||
        (dist > 8.5 && (cluster.x - at.x) * look.x + (cluster.z - at.z) * look.z < dist * 0.38 - 3.5)
      )
        continue;
      for (const i of cluster.indices) {
        const x = granules[i] - at.x,
          z = granules[i + 1] - at.z,
          r = granules[i + 2];
        if (r * r < (x * x + z * z) * 0.0061 * 0.0061 || k >= shingle.instanceMatrix.count) continue;
        const type = rounded[i / 5];
        if (type && x * x + z * z < 144) {
          const b = smooth[type - 1];
          if (b.count < b.instanceMatrix.count) {
            const start = (i / 5) * 16,
              to = b.count++ * 16;
            for (let j = 0; j < 16; j++) b.instanceMatrix.array[to + j] = placements[start + j];
            continue;
          }
        }
        const src = (i / 5) * 16,
          dst = k++ * 16,
          target = shingle.instanceMatrix.array;
        for (let a = 0; a < 16; a++) target[dst + a] = placements[src + a];
      }
    }
    for (const b of smooth) {
      b.instanceMatrix.clearUpdateRanges();
      if (b.count > 0) {
        b.instanceMatrix.addUpdateRange(0, b.count * 16);
        b.instanceMatrix.needsUpdate = true;
      }
    }
    shingle.count = k;
    shingle.instanceMatrix.clearUpdateRanges();
    if (k) {
      shingle.instanceMatrix.addUpdateRange(0, k * 16);
      shingle.instanceMatrix.needsUpdate = true;
    }
  }
  const floorMat = geology(maps, pool, "floor");
  const patches: ((at: T.Vector3) => void)[] = [];
  const blockSize = 100;
  for (let z = 0; z < n - 1; z += blockSize)
    for (let x = 0; x < n - 1; x += blockSize) {
      await resources.checkpoint();
      const tile = new T.BufferGeometry(),
        index = [];
      for (const name of ["position", "normal", "uv", "facies", "relief"])
        tile.setAttribute(name, bed.attributes[name]);
      const box = new T.Box3(),
        pt = new V();
      for (let j = z; j <= z + blockSize; j++)
        for (let i = x; i <= x + blockSize; i++) {
          const k = j * n + i;
          box.expandByPoint(pt.fromBufferAttribute(bed.attributes.position, k));
          if (i < x + blockSize && j < z + blockSize) index.push(k, k + n, k + 1, k + n, k + n + 1, k + 1);
        }
      // LOD rings share their high resolution perimeter. Stitching prevents cracks.
      let flood = false;
      for (let j = z; j <= z + blockSize && !flood; j++)
        for (let i = x; i <= x + blockSize; i++) {
          if (facies[4 * (j * n + i) + 1] > 0.126) {
            flood = true;
            break;
          }
        }
      const near = index.length;
      function grid(stride: number) {
        for (let j = z; j < z + blockSize; j += stride)
          for (let i = x; i < x + blockSize; i += stride) {
            const k = j * n + i,
              st = n * stride;
            const l = i === x,
              r = i === x + blockSize - stride,
              t = j === z,
              b = j === z + blockSize - stride;
            if (!(l || r || t || b)) {
              index.push(k, k + st, k + stride, k + st, k + st + stride, k + stride);
              continue;
            }
            const center = k + (n + 1) * Math.floor(stride / 2);
            for (let v = 0; v < stride; v++) {
              if (l || !v) index.push(center, k + v * n, k + (l ? v + 1 : stride) * n);
              if (b || !v) index.push(center, k + st + v, k + st + (b ? v + 1 : stride));
              if (r || !v)
                index.push(center, k + stride + st - v * n, k + stride + st - (r ? v + 1 : stride) * n);
              if (t || !v) index.push(center, k + stride - v, k + stride - (t ? v + 1 : stride));
            }
          }
      }
      grid(2);
      const mid = index.length;
      grid(4);
      const end = index.length;
      patches.push((at) => {
        const d = Math.min(box.distanceToPoint(at), box.distanceToPoint(truckCenter.value));
        if (d < 6.5 || flood) tile.setDrawRange(0, near);
        else if (d < 28) tile.setDrawRange(near, mid - near);
        else tile.setDrawRange(mid, end - mid);
      });
      tile.setIndex(index);
      tile.boundingBox = box;
      tile.boundingSphere = box.getBoundingSphere(new T.Sphere());
      const ground = new T.Mesh(tile, floorMat);
      ground.matrixAutoUpdate = false;
      ground.receiveShadow = true;
      ground.castShadow = box.max.y > 0.36;
      world.add(ground);
    }
  function focus(camera: T.PerspectiveCamera) {
    updateLife(clock.value);

    const at = camera.position;
    const look = camera.getWorldDirection(new V());
    grassFocus(camera, look, vehicle);
    scatter(at, look);
    const fov = Math.atan((Math.tan((camera.fov * Math.PI) / 360) * Math.hypot(1, camera.aspect)) / 0.84);
    const cosine = Math.cos(fov + 0.07);
    for (const g of stoneGroups) g.count = 0;
    for (const o of rockSamples) {
      const c = o.center,
        x = c.x - at.x,
        y = c.y - at.y,
        z = c.z - at.z;
      const dist = Math.sqrt(x * x + y * y + z * z),
        r = o.r;
      const near = c.distanceToSquared(truckCenter.value) < ((o.large ? 17 : 11) + r) ** 2;
      const dot = x * look.x + z * look.z;
      if (!near && dot + Math.abs(look.y) * (Math.abs(y) + Math.abs(c.y) * 2) + r * 2 < dist * cosine)
        continue;
      if (!near && r < dist * 0.0095) continue;
      const g =
        stoneGroups[
          (o.large || (gpu && r > 1.4)) && dist < (gpu ? 88 : 17) + r * (gpu ? 5 : 3)
            ? 0
            : near || dist < 22 + r * 3 || r > 2.1
              ? 1
              : 2
        ];
      g.setMatrixAt(g.count++, o.matrix);
    }
    for (const g of stoneGroups) {
      g.instanceMatrix.clearUpdateRanges();
      if (g.count > 0) {
        g.instanceMatrix.addUpdateRange(0, g.count * 16);
        g.instanceMatrix.needsUpdate = true;
      }
    }

    (world.fog as T.FogExp2).density = 0.00112 / (1 + Math.max(0, at.y - 24) * 0.045);
    for (const update of patches) update(at);
  }
  await resources.checkpoint();
  const stone = new T.Mesh(roche, rockMat);
  stone.scale.set(0.35, 0.391, 0.321);
  stone.castShadow = true;
  stone.receiveShadow = true;
  world.add(stone);
  const hull = Array.from({ length: 220 }, (_, i) =>
    new V()
      .fromBufferAttribute(roche.attributes.position, Math.floor((i * roche.attributes.position.count) / 220))
      .multiply(stone.scale),
  );
  // Orthographic probe of the actual bridge. Reproject the reflection ray at the
  // arch plane so the occlusion of the sky moves with the eye and the vehicle.
  const bridge = new T.Scene();
  const bridgeCam = new T.OrthographicCamera(-16, 16, 14, -1, 0.1, 40);
  bridgeCam.position.set(-49, 0, 15);
  for (const rock of [vault, ...blocks])
    if (Math.abs(rock.position.z + 2) < 5.5 && rock.position.x < -37) {
      const copy = rock.clone();
      copy.material = new T.MeshBasicMaterial({ map: maps.block, color: 0x625f58 });
      bridge.add(copy);
    }
  const arch = resources.own(new T.RenderTarget(3072, 1536, {
    samples: 4,
    generateMipmaps: true,
    minFilter: T.LinearMipmapLinearFilter,
  }));
  const clear = renderer.getClearAlpha();
  const target = renderer.getRenderTarget();
  try {
    renderer.setClearAlpha(0);
    renderer.setRenderTarget(arch);
    renderer.render(bridge, bridgeCam);
  } finally {
    renderer.setRenderTarget(target);
    renderer.setClearAlpha(clear);
    for (const obj of bridge.children) ((obj as T.Mesh).material as T.Material).dispose();
  }
  await resources.checkpoint();
  const stopLight = stopSignal,
    reverseLight = N.uniform(0),
    stain = N.uniform(0);
  let lastPose = 0;
  const chassis = car.getObjectByName("Chassis")!,
    wheel = car.getObjectByName("Wheel")!;
  car.traverse((o) => {
    if (!(o instanceof T.Mesh)) return;
    o.castShadow = true;
    o.receiveShadow = true;
    const mat = o.material as T.MeshStandardMaterial;
    const rear = mat.name === "Tint",
      glass = mat.name === "Glass" || rear,
      paint = mat.name === "Field" || mat.name === "Sage",
      rubber =
        mat.name === "Rubber" || mat.name === "Tread" || mat.name === "Rubber29" || mat.name === "Letter";
    const p = N.positionWorld,
      view = N.normalize(N.cameraPosition.sub(p));
    const n = N.normalWorldGeometry,
      vn = N.dot(view, n).abs().clamp(0, 1);
    const env = skyRadiance(sky, N.reflect(view.negate(), n)).min(6);
    if (
      [
        "StormShell",
        "Binding",
        "Knit",
        "LeatherGrip",
        "Cheek",
        "Stubble",
        "Polarized",
        "Thread",
        "Lanyard",
        "Harness",
      ].includes(mat.name)
    ) {
      // Soft cabin bounce from the windshield. Keep the face shaded by the cap.
      const textile = new T.MeshStandardNodeMaterial();
      const local = N.positionLocal;
      const wool = mat.name === "Knit";
      const skin = mat.name === "Cheek" || mat.name === "Stubble";
      const fabric = local.mul(N.vec3(1, /^(Upper|Lower)/.test(o.parent?.name || o.name) ? 0.22 : 1, 1));
      const grain = N.texture(maps.sand, fabric.xy.add(fabric.z.mul(N.vec2(0.71, -0.42))).mul(11)).r;
      const dye = N.color(mat.color).mul(
        grain
          .sub(0.15)
          .mul(skin ? 0.11 : wool ? 0.58 : 0.27)
          .add(1),
      );
      // Restrict direct light under the roof. Dark gloves still pick up the sky.
      const grip = mat.name === "LeatherGrip";
      const tone = skin ? N.vec3(0.017,0.014,0.012) : grip ? N.vec3(0.048,0.052,0.055) : N.vec3(0.019,0.024,0.027);
      const soft = tone.mul(grain.mul(0.21).add(0.89));
      textile.colorNode = soft.mul(skin ? 0.115 : grip ? 0.42 : 0.21);
      textile.roughness = 0.94;
      textile.metalness = 0;
      textile.emissiveNode = soft.mul(skin ? 0.14 : grip ? 0.45 : 0.26);
      textile.outputNode = N.vec4(N.output.rgb.mul(0.78).min(grip ? 0.124 : skin ? 0.014 : 0.045),N.output.a);
      if (mat.name === "Polarized") textile.emissiveNode = env.min(1.5).mul(0.004);
      o.material = textile;
      return;
    }
    if (glass || mat.name === "Silver") {
      // One clear laminated shell, dark through the glass with a grazing sky reflection.
      const m = new T.MeshBasicNodeMaterial();
      m.side = T.DoubleSide;
      const edge = N.pow(vn.oneMinus(), 4);
      m.colorNode = N.vec3(0.0031, 0.0098, 0.0064);
      const ray = N.reflect(view.negate(), n);
      const hit = p.add(ray.mul(p.z.add(2).negate().div(ray.z.min(-0.01))));
      const uv = N.vec2(hit.x.add(63).div(28), hit.y.add(1).div(14));
      const scanned = N.texture(arch.texture, uv.clamp(0.001, 0.999));
      const influence = N.smoothstep(0, 2, p.z.add(2))
        .mul(N.smoothstep(24, 42, p.z).oneMinus())
        .mul(N.smoothstep(0.05, 0.22, ray.z.negate()))
        .mul(N.smoothstep(0.43, 0.5, N.max(uv.x.sub(0.5).abs(), uv.y.sub(0.5).abs())).oneMinus());
      // Parallax for nearby silhouettes in side and windscreen glass. Use the same
      // scanned height atlas that drives tyre contact, then the bridge probe overhead.
      let cliff = N.float(0);
      for (const range of [2.4, 4.1, 6.6, 9.5, 13, 18, 24, 32, 42]) {
        const test = p.add(ray.mul(range));
        const diff = N.texture(pool.force, test.xz.mul(N.vec2(sx, sz)).add(600.5).div(1201)).r.sub(test.y);
        cliff = cliff.max(N.smoothstep(-0.021 * range, 0.022 * range, diff));
      }
      const mapped = N.mix(
        env.min(2.44),
        N.vec3(0.044, 0.054, 0.056).mul(N.texture(maps.rock, ray.xy.mul(2.5)).r.mul(7).add(0.58)),
        cliff,
      );
      m.colorNode = N.mix(mapped, scanned.rgb.mul(0.51), scanned.a.mul(influence))
        .mul(edge.mul(0.49).add(mat.name === "Silver" ? 0.43 : 0.139))
        .mul(N.vec3(0.69, 0.81, 0.857))
        .add(N.vec3(0.003, 0.009, 0.011));
      if (glass) {
        m.transparent = true;
        // Forward transparency over the painted interior. The following ocean
        // and puddle composite must stop at the outer laminate, not the sea
        // visible through the opposite window. Side panes are single sheets.
        m.depthWrite = true;
        m.forceSinglePass = true;
        // Neutral interlayer absorption and the two outer air interfaces.
        // Straight alpha: explicitly divide reflected radiance by coverage.
        const windscreen = N.smoothstep(0.5, 0.82, N.normalLocal.z.abs());
        const opticalDepth = rear
          ? N.float(2.62)
          : N.mix(1.68, 1.904, windscreen).add(N.smoothstep(1.53, 1.78, N.positionLocal.y).mul(0.52));
        const f0 = N.mix(0.091, 0.124, windscreen);
        const fresnel = vn.oneMinus().pow(3.23).mul(f0.oneMinus()).add(f0);
        const cosInside = N.sqrt(
          vn
            .mul(vn)
            .sub(1)
            .div(1.52 ** 2)
            .add(1),
        );
        const coverage = opticalDepth.negate().div(cosInside).exp().mul(fresnel.oneMinus()).oneMinus();
        const reflected = N.mix(mapped, scanned.rgb.mul(0.51), scanned.a.mul(influence));
        m.opacityNode = coverage;
        m.colorNode = reflected
          .mul(fresnel)
          .mul(N.vec3(0.69, 0.84, 0.94))
          .add(N.vec3(0.0018, 0.0042, 0.0051))
          .div(coverage);
        o.renderOrder = 2;
      }
      if (rear) {
        // Antialias the fired ceramic traces at subpixel scale.
        const wire = N.positionLocal.y.sub(1.36).mul(1 / 0.047);
        const coverage = N.smoothstep(
          0.014,
          wire.fwidth().max(0.024),
          wire.fract().sub(0.5).abs(),
        ).oneMinus();
        m.colorNode = (m.colorNode as any).mul(coverage.mul(0.157).mul(N.normalLocal.z.abs()).oneMinus());
      }
      o.castShadow = false;
      o.material = m;
      return;
    }
    // Continuous coated pressings use the actual surface normal, without the
    // virtual door-belt curvature or screen-space projection across the roof.
    if (mat.name === "Roofskin") {
      const shell = new T.MeshPhysicalNodeMaterial();
      shell.positionNode = N.positionLocal;
      shell.color.setHex(0x164725);
      shell.roughness = 0.331;
      shell.metalness = 0.63;
      shell.clearcoat = 0.95;
      shell.clearcoatRoughness = 0.19;
      const skySide = N.smoothstep(-0.09, 0.32, N.reflect(view.negate(), n).y);
      shell.emissiveNode = env
        .min(2.48)
        .mul(vn.oneMinus().pow(4).mul(0.114).add(0.008))
        .add(N.vec3(0.002, 0.013, 0.006).mul(skySide));
      const lum = N.dot(N.output.rgb, N.vec3(0.2126, 0.7152, 0.0722));
      const offSpec = lum.sub(0.29).max(0);
      shell.outputNode = N.vec4(
        N.output.rgb.mul(
          lum
            .min(0.29)
            .add(offSpec.div(offSpec.mul(2.95).add(1)))
            .div(lum.max(0.000001)),
        ),
        N.output.a,
      );
      o.material = shell;
      return;
    }
    if (mat.name === "Cover") {
      const lid = new T.MeshPhysicalNodeMaterial({
        transparent: true,
        depthWrite: false,
        roughness: 0.047,
        metalness: 0.03,
        clearcoat: 1,
        clearcoatRoughness: 0.04,
        ior: 1.56,
      });
      lid.positionNode = N.positionLocal;
      lid.color.setHex(0x526876);
      lid.opacityNode = vn.oneMinus().pow(3).mul(0.64).add(0.21);
      lid.emissiveNode = env
        .min(3.3)
        .mul(0.49)
        .add(N.vec3(0.031, 0.052, 0.074));
      o.renderOrder = 3;
      o.castShadow = false;
      o.material = lid;
      return;
    }
    if (
      [
        "Apron",
        "Dash",
        "Tub",
        "Step",
        "Skirt",
        "Joint",
        "RubStrip",
        "Binder",
        "Band",
        "Signal",
        "SignalRed",
        "Weave",
      ].includes(mat.name)
    ) {
      const part = new T.MeshStandardNodeMaterial();
      part.positionNode = N.positionLocal;
      const loc = N.positionLocal;
      const trim = mat.name === "Joint" || mat.name === "RubStrip";
      const signal = mat.name === "Signal" || mat.name === "SignalRed";
      const apron = mat.name === "Apron";
      const steel = mat.name === "Tub";
      const webbing = mat.name === "Weave";
      const triplanar = loc.xy.add(loc.z.mul(N.vec2(0.73, -0.54)));
      const powder = N.texture(maps.surf, triplanar.mul(10.64)).r.sub(0.5);
      const crimp = N.sin(loc.x.add(loc.y).mul(1302).add(loc.z.mul(2575))).mul(0.07);
      const variation = webbing ? powder.mul(0.38).add(crimp) : powder.mul(0.29);
      part.colorNode = N.color(mat.color).mul(variation.add(1));
      part.roughnessNode = variation.mul(0.14).add(mat.roughness);
      part.metalness = mat.metalness;
      if (steel || apron || mat.name === "Skirt") {
        const aggregate = N.texture(maps.sandP, triplanar.mul(2.46)).b;
        const low = N.smoothstep(
          apron ? 0.236 : 0.446,
          apron ? 0.338 : 0.598,
          loc.y.add(powder.mul(0.09)),
        ).oneMinus();
        const residue = low.mul(aggregate.mul(0.35).add(0.11));
        part.colorNode = N.mix(part.colorNode, N.vec3(0.041, 0.033, 0.024), residue);
        part.roughnessNode = N.mix(part.roughnessNode, 0.38, residue);
      }
      if (
        steel ||
        apron ||
        mat.name === "Skirt" ||
        mat.name === "Step" ||
        trim ||
        mat.name === "Band" ||
        mat.name === "Binder"
      ) {
        // Preserve the cool anthracite finish in raking sun, and apply
        // an object-local receiver offset on the recessed frame, not on terrain.
        const c = N.output.rgb;
        const lum = N.dot(c, N.vec3(0.2126, 0.7152, 0.0722));
        const tint = N.vec3(0.86, 0.96, 1.035).mul(lum);
        const limit = trim ? 0.037 : apron ? 0.055 : 0.137;
        const lobe = lum.div(lum.div(limit).add(1)).div(lum.max(0.000001));
        part.outputNode = N.vec4(N.mix(c, tint, 0.69).mul(lobe), N.output.a);
        if (steel) {
          const under = N.smoothstep(0.2, 1.1, loc.z.negate());
          part.receivedShadowPositionNode = N.positionWorld.sub(N.normalWorldGeometry.mul(under.mul(0.014)));
          part.aoNode = under.mul(0.61).oneMinus();
          part.receivedShadowNode = N.Fn(([shadow]: any[]) => N.mix(shadow, shadow.mul(0.14), under));
        }
      }
      if (trim) part.colorNode = N.color(mat.color).mul(0.49);
      if (signal)
        part.emissiveNode = mat.name === "Signal" ? N.vec3(0.216, 0.05, 0.003) : N.vec3(0.072, 0.003, 0.001);
      else part.emissiveNode = (part.colorNode as any).mul(trim ? 0.043 : 0.087);
      o.material = part;
      return;
    }
    if (mat.name === "Crystal") {
      // The refractive pass runs over the finished opaque depth and colour.
      // Preserve its authored local transform and participate in the body profile.
      o.userData.optic = true;
      o.visible = false;
      o.castShadow = false;
      return;
    }
    if (
      [
        "Daylight",
        "Warm",
        "Optic",
        "MirrorCut",
        "Wire",
        "Silver25",
        "AmberShell",
        "Fin",
        "SealBlack",
        "Oxide",
        "Cable",
        "Bright",
        "RescueRed",
      ].includes(mat.name)
    ) {
      const part = new T.MeshStandardNodeMaterial();
      part.positionNode = N.positionLocal;
      part.color.copy(mat.color);
      part.roughness = mat.roughness;
      part.metalness = mat.metalness;
      if (mat.name === "Daylight") part.emissiveNode = N.vec3(1.68, 1.93, 2.31);
      if (mat.name === "Warm") part.emissiveNode = N.vec3(1.19, 0.305, 0.047);
      if (mat.name === "Optic") part.emissiveNode = env.mul(0.21).add(N.vec3(0.024, 0.11, 0.138).mul(vn));
      if (mat.name === "MirrorCut" || mat.name === "Silver25") part.emissiveNode = env.mul(0.115);
      if (mat.name === "Fin") part.color.multiplyScalar(0.54);
      if (mat.name === "Bright" || mat.name === "Wire") {
        part.colorNode = N.color(mat.color).mul(
          N.smoothstep(0.41, 0.61, N.positionLocal.y).mul(0.76).add(0.24),
        );
      }
      if (mat.name === "RescueRed") {
        const at = N.positionLocal;
        part.aoNode = N.smoothstep(0.005, 0.06, at.y.sub(0.65).abs()).mul(0.54).add(0.46);
      }
      o.material = part;
      return;
    }
    if (["LED", "Fog", "Dials"].includes(mat.name)) {
      // Keep the emitter in the same per-pass transform path as its
      // housing when the mirror omits a dry vehicle after a cut.
      const lit = new T.MeshBasicNodeMaterial();
      lit.positionNode = N.positionLocal;
      lit.color.setRGB(
        ...((mat.name === "LED"
          ? [4.56, 4.92, 5.41]
          : mat.name === "Fog"
            ? [2.296, 0.694, 0.078]
            : [0.352, 0.087, 0.018]) as [number, number, number]),
      );
      if (mat.name === "LED") {
        const r = N.vec2(N.positionLocal.x.abs().sub(0.704), N.positionLocal.y.sub(0.986))
          .length()
          .div(0.023);
        const iris = N.smoothstep(0.024, 0.83, r).mul(0.67).oneMinus();
        const bloom = N.smoothstep(0.113, 0.006, r.sub(0.818).abs());
        lit.colorNode = N.vec3(12.96, 14.03, 15.29)
          .mul(iris)
          .add(N.vec3(0.354, 0.521, 0.774).mul(bloom));
      }
      o.material = lit;
      return;
    }
    if (["Piping", "Wool", "Saddle"].includes(mat.name)) {
      mat.emissive.copy(mat.color).multiplyScalar(0.181);
      return;
    }
    if (mat.name === "Reverse") {
      const lamp = new T.MeshStandardNodeMaterial({ color: 0x252a2c, roughness: 0.292, metalness: 0.137 });
      lamp.emissiveNode = N.vec3(4.68, 4.81, 4.976).mul(reverseLight);
      o.material = lamp;
      o.name = "Reverse optics";
      return;
    }
    if (mat.name === "LampLens" || mat.name === "TailGlass") {
      const lens = new T.MeshPhysicalNodeMaterial();
      const red = mat.name === "TailGlass";
      lens.color.setHex(red ? 0x510206 : 0x263137);
      lens.metalness = 0.33;
      lens.roughness = 0.106;
      lens.clearcoat = 0.94;
      lens.clearcoatRoughness = 0.071;
      if (red) {
        lens.ior = 1.51;
        lens.iridescence = 0.035;
        lens.opacityNode = N.mix(0.487, 0.834, vn.oneMinus().pow(3));
      }
      lens.transparent = true;
      lens.depthWrite = false;
      lens.opacity = red ? 0.544 : 0.309;
      lens.emissiveNode = env.min(3.1).mul(red ? N.vec3(0.051, 0.003, 0.003) : N.vec3(0.187, 0.201, 0.231));
      o.material = lens;
      return;
    }
    if (mat.name === "Liner") {
      const m = new T.MeshStandardNodeMaterial();
      const loc = N.positionLocal,
        mask = N.normalLocal.abs();
      const liner = N.texture(maps.sand, loc.zy.mul(2.48))
        .r.mul(mask.x)
        .add(N.texture(maps.sand, loc.xy.mul(2.48)).r.mul(mask.z))
        .add(N.texture(maps.sand, loc.xz.mul(2.48)).r.mul(mask.y))
        .div(mask.x.add(mask.y).add(mask.z).max(0.01));
      m.colorNode = N.vec3(0.007, 0.009, 0.011).mul(liner.add(0.93));
      m.roughnessNode = N.mix(0.914, 0.251, stain.mul(N.smoothstep(0.21, 0.51, liner)));
      m.vertexColors = true;
      o.material = m;
      return;
    }
    if (["RedOptic", "Reflector", "Light", "Amber"].includes(mat.name)) {
      const lens = new T.MeshPhysicalNodeMaterial();
      lens.color.copy(mat.color).multiplyScalar(mat.name === "RedOptic" ? 0.45 : 0.68);
      lens.vertexColors = true;
      lens.metalness = 0.34;
      lens.roughness = 0.13;
      lens.clearcoat = 1;
      lens.clearcoatRoughness = 0.08;
      lens.emissiveNode = env
        .min(3)
        .mul(N.color(mat.color).mul(0.28).add(0.037))
        .add(N.color(mat.color).mul(0.08));
      if (mat.name === "RedOptic")
        lens.emissiveNode = N.vec3(1.58, 0.001, 0.001).mul(
          stopLight.add(N.smoothstep(0.56, 0.69, N.positionLocal.x.abs()).mul(0.049)),
        );
      if (mat.name === "RedOptic") {
        // The high strip has a dark unpowered backing. Only the outer
        // position lights retain their low-level red running emission.
        const stopOnly = N.smoothstep(1.49, 1.68, N.positionLocal.y);
        lens.colorNode = N.color(lens.color).mul(stopOnly.mul(0.91).oneMinus());
        lens.clearcoatNode = stopOnly.mul(0.83).oneMinus();
        lens.roughnessNode = stopOnly.mul(0.28).add(0.13);
        const stopMask = stopOnly.mul(stopLight.oneMinus()).mul(0.879).oneMinus();
        lens.outputNode = N.vec4(N.output.rgb.mul(stopMask), N.output.a);
        o.name = "Tail optics";
      }
      if (mat.name === "Amber") lens.emissiveNode = N.vec3(0.681, 0.142, 0.008);
      o.material = lens;
      return;
    }
    if (mat.name === "Leather") {
      mat.color.setHex(0x28221b);
      mat.roughness = 0.77;
      return;
    }
    const m = new T.MeshPhysicalNodeMaterial();
    m.vertexColors = !!o.geometry.attributes.color;
    m.metalness = mat.metalness;
    const at = N.positionLocal,
      uv = at.zy.add(at.x.mul(N.vec2(0.81, 0.53)));
    const grime = N.texture(maps.sand, uv.mul(0.788)).r;
    const speckles = N.texture(maps.surf, uv.mul(2.48)).b;
    if (paint || mat.name === "Trim") {
      const flake = N.texture(maps.surf, uv.mul(3.79)).rg.sub(0.5);
      m.normalNode = N.normalize(N.normalView.add(N.vec3(flake.mul(paint ? 0.013 : 0.17), 0)));
    }
    const local = p.xz.sub(truckCenter.xz);
    const long = N.dot(axis, local);
    const spray = N.mix(hullWater.y, hullWater.x, N.smoothstep(-0.74, 0.74, long));
    const wave = N.texture(pool.field, p.xz.sub(pool.center).div(48).add(0.5)).r.add(
      p.z.mul(0.713).add(p.x.mul(0.16)).sub(clock.mul(2.58)).sin().mul(0.049),
    );
    const runoff = spray.mul(0.37).add(0.49).mul(hullWater.w.mul(0.65).add(0.53));
    const wetLimit = wave
      .add(0.134)
      .add(runoff.mul(N.smoothstep(0.01, 0.23, spray)))
      .add(speckles.sub(0.5).mul(0.163));
    const wet = N.smoothstep(-0.073, 0.25, p.y.sub(wetLimit))
      .oneMinus()
      .max(stain.mul(N.smoothstep(0.514, 1.115, at.y).oneMinus()))
      .max(
        N.smoothstep(0.09, 0.49, spray)
          .mul(rubber ? 0.73 : 0.0)
          .mul(N.smoothstep(0.56, 1.03, at.y).oneMinus()),
      );
    // Transport fines behind the tread along diverging trajectories. Sample a
    // continuous mineral field in the stream direction, never a grid of drops.
    const rolling = rubber && (o.parent?.name === "Wheel" || o.name.startsWith("Wheel"));
    const rubberish =
      rubber || ["Mould", "Gasket", "Grip", "Weave", "Liner", "Cargo", "Traction", "Trim"].includes(mat.name);
    const sprayScale = at.z.sub(N.select(at.z.lessThan(1.32), -1.32, 1.32));
    const run = sprayScale.sub(0.397).max(0);
    const lift = at.y.sub(0.365).div(run.mul(0.53).add(0.32));
    const tangential = N.vec2(run.mul(0.46).add(at.x.mul(0.093)), lift.mul(1.78));
    const stream = N.texture(maps.surf, tangential.add(grime.mul(0.038))).r;
    const silt = N.texture(maps.sandP, tangential.mul(N.vec2(1.78, 2.8))).b;
    const grit = N.texture(maps.surf, uv.mul(7.4)).b;
    const fan = N.smoothstep(0.33, 0.64, sprayScale)
      .mul(N.smoothstep(0.58, 1.81, sprayScale).oneMinus())
      .mul(N.smoothstep(0.4, 1.41, lift.add(stream.sub(0.49).mul(0.82))).oneMinus())
      .mul(N.smoothstep(0.734, 0.911, at.x.abs()));
    const hem = N.smoothstep(0.46, 0.731, at.y.add(grime.mul(0.084)))
      .oneMinus()
      .mul(
        N.smoothstep(0.782, 0.933, at.x.abs())
          .mul(0.78)
          .max(N.smoothstep(1.97, 2.22, at.z).mul(0.59)),
      );
    const sediment = stream.mul(0.37).add(silt.mul(0.34)).add(grit.mul(0.21)).add(grime.mul(0.18));
    const deposit = fan
      .mul(1.43)
      .add(hem.mul(0.78))
      .min(1)
      .mul(N.smoothstep(0.43, 0.7, sediment).mul(0.79).add(0.12))
      .mul(N.smoothstep(0.689, 1.001, at.y).oneMinus());
    const shoulder = rolling ? at.yz.length() : at.xy.sub(N.vec2(0.183, 1.22)).length();
    const mud =
      rubber && mat.name === "Rubber29"
        ? N.smoothstep(0.262, 0.409, shoulder.add(speckles.sub(0.5).mul(0.119))).mul(
            grit.add(grime).mul(0.132),
          )
        : paint || ["Trim", "Mould", "Rail", "Grip"].includes(mat.name)
          ? mat.name === "Trim"
            ? deposit.mul(N.mix(0.21, 0.69, N.smoothstep(0.34, 0.876, at.y)))
            : deposit
          : N.float(0);
    const dry = N.vec3(0.127, 0.098, 0.063).mul(speckles.mul(0.69).add(0.49));
    const clay = N.mix(dry, N.vec3(0.04, 0.031, 0.019), wet.mul(0.73).add(mud.mul(0.42)).min(1));
    const lacquer = N.color(mat.color)
      .mul(N.vec3(0.082, 0.376, 0.162))
      .mul(N.smoothstep(0.55, 1.26, at.y).mul(0.61).add(0.56));
    const enamel = paint ? lacquer : N.color(mat.color);
    m.colorNode = N.mix(enamel.mul(N.mix(1, rubber ? 0.47 : paint ? 0.77 : 0.87, wet)), clay, mud);
    m.roughnessNode = N.mix(
      N.mix(
        speckles
          .sub(0.5)
          .mul(paint ? 0.04 : 0.13)
          .add(paint ? 0.259 : mat.roughness),
        rubber ? 0.33 : 0.2,
        wet,
      ),
      N.mix(0.86, 0.38, wet),
      mud,
    );
    m.metalnessNode = N.mix(paint ? 0.66 : mat.metalness, 0.016, mud);
    m.clearcoatNode = N.mix(paint ? 0.91 : rubberish ? 0.015 : 0.09, paint ? 1 : 0.21, wet).mul(
      mud.oneMinus(),
    );
    m.clearcoatRoughnessNode = N.mix(paint ? 0.063 : 0.32, 0.48, mud);
    const gloss = vn
      .oneMinus()
      .pow(4)
      .mul(0.31)
      .add(0.02)
      .mul(paint ? 0.49 : rubberish ? 0.09 : 0.18);
    m.emissiveNode = env.min(2.87).mul(gloss);
    if (paint) {
      o.userData.coat = gpu;
      const spareShadow = N.smoothstep(0.28, 0.56, at.xy.sub(N.vec2(0.183, 1.22)).length())
        .oneMinus()
        .mul(N.smoothstep(1.89, 2.076, at.z));
      m.aoNode = spareShadow.mul(0.81).oneMinus();
      const sky = N.smoothstep(-0.1, 0.33, N.reflect(view.negate(), n).y);
      m.emissiveNode = (m.emissiveNode as any).add(
        N.vec3(0.0018, 0.021, 0.0084)
          .mul(sky.mul(0.61).add(0.39))
          .mul(N.smoothstep(0.47, 1, at.y)),
      );
    }
    if (rubberish) {
      const grain = N.texture(maps.surf, uv.mul(mat.name === "Weave" ? N.vec2(8, 31) : N.vec2(15))).rg.sub(
        0.5,
      );
      m.normalNode = N.normalize(N.normalView.add(N.vec3(grain.mul(0.195), 0)));
      m.emissiveNode = (m.emissiveNode as any).add(N.color(mat.color).mul(0.064));
    }
    if (mat.name === "Bash" || mat.name === "Wing" || mat.name === "Drum") {
      const armor = mat.name !== "Drum";
      const wing = mat.name === "Wing";
      const u = at.z.add(2.289).mul(0.911).sub(at.y.sub(0.511).mul(0.412));
      const milling = armor
        ? wing
          ? N.vec2(at.x.mul(12.9), u.mul(0.69))
          : N.vec2(at.x.mul(0.32), u.mul(13.8))
        : N.vec2(at.z.mul(0.31), at.yz.length().mul(28));
      const grain = N.texture(maps.surf, milling).r;
      const abrasion = N.texture(maps.surf, N.vec2(at.x.add(u.mul(0.13)).mul(12), u.mul(0.33))).g;
      const scratch = armor
        ? N.smoothstep(0.674, 0.83, abrasion).mul(N.smoothstep(0.11, 0.66, u))
        : N.float(0);
      const edge = armor
        ? N.smoothstep(0.426, 0.674, at.x.abs().add(grime.mul(0.1)))
            .max(N.smoothstep(0.36, 0.72, u))
            .mul(N.smoothstep(0.29, 0.72, speckles))
        : N.float(0);
      m.roughnessNode = grain
        .mul(0.27)
        .add(0.196)
        .add(edge.mul(wing ? 0.08 : 0.16))
        .sub(scratch.mul(0.16));
      m.normalNode = N.normalize(N.normalView.add(N.vec3(scratch.mul(0.139), grain.sub(0.5).mul(0.11), 0)));
      m.colorNode = N.mix(
        N.color(mat.color).mul(grain.mul(0.39).add(0.69)).add(scratch.mul(0.28)),
        clay,
        edge.mul(wing ? 0.044 : 0.23),
      );
      m.metalnessNode = N.mix(0.78, wing ? 0.63 : 0.46, edge);
      m.emissiveNode = (m.colorNode as any).mul(0.082).add(env.min(1.29).mul(0.047));
    }
    if (["CNC", "Rim", "Nickel", "Spoke", "Rail", "Pad", "Prism", "Marker"].includes(mat.name)) {
      m.emissiveNode = N.color(mat.color)
        .mul(mat.name === "Marker" ? 0.47 : 0.094)
        .add(env.min(1.49).mul(0.031));
    }
    if (mat.name === "CNC" || mat.name === "Nickel") {
      const horn = at.x.abs().sub(0.631).abs().lessThan(0.014).and(at.z.greaterThan(-1.91)).and(at.z.lessThan(-1.75)).and(at.y.greaterThan(0.436)).and(at.y.lessThan(0.54));
      m.outputNode = N.vec4(N.select(horn,N.output.rgb.mul(N.vec3(0.107,0.128,0.15)).min(0.103),N.output.rgb),N.output.a);
    }
    if (mat.name === "Bash") {
      // Smooth, broad reflected light over the deep draw. A tiny isotropic finish
      // on its shoulders keeps the flat sheet's directional brush off the bend.
      const die = N.dot(N.normalLocal,N.vec3(0,-0.911,-0.412)).abs();
      const rolled = N.smoothstep(0.003,0.089,die.oneMinus());
      const frost = N.texture(maps.surf,at.xz.mul(6.2)).r;
      const flat = m.colorNode as any;
      m.colorNode = N.mix(flat,N.color(mat.color).mul(frost.mul(0.067).add(0.81)),rolled);
      m.normalNode = N.normalView;
      m.roughnessNode = N.float(0.428);
      m.emissiveNode = (m.colorNode as any).mul(0.114).add(N.vec3(0.014,0.019,0.024).mul(N.dot(n,N.vec3(-0.6,0.68,-0.42)).add(1)));

    }
    if (mat.name === "Wing") {
      m.clearcoatNode = N.float(0.026);
      m.outputNode = N.vec4(
        N.mix(
          N.output.rgb,
          N.vec3(0.71, 0.842, 1.01).mul(N.dot(N.output.rgb, N.vec3(0.213, 0.715, 0.072))),
          0.63,
        ).mul(0.73),
        N.output.a,
      );
    }
    if (mat.name === "Brake") {
      // The backing shares a material with the calipers. Its central prism
      // must go dark between brake events, including in direct sunlight.
      const prism = N.smoothstep(1.68, 1.76, N.positionLocal.y).mul(
        N.smoothstep(2.06, 2.13, N.positionLocal.z),
      );
      m.emissiveNode = N.vec3(0.228, 0.001, 0.001).mul(prism).mul(stopLight);
      m.outputNode = N.vec4(
        N.output.rgb.mul(prism.mul(0.932).mul(stopLight.oneMinus()).oneMinus()),
        N.output.a,
      );
    }
    if (paint || ["Steel", "Gunmetal", "Graphite", "Trim", "Seal", "Case"].includes(mat.name)) {
      const luma = N.dot(N.output.rgb, N.vec3(0.2126, 0.7152, 0.0722));
      const excess = luma.sub(0.58).max(0);
      m.outputNode = N.vec4(
        N.output.rgb.mul(
          luma
            .min(0.58)
            .add(excess.div(excess.mul(1.52).add(1)))
            .div(luma.max(0.00001)),
        ),
        N.output.a,
      );
    }
    if (paint) {
      const edge = at.z.add(0.5805).abs().min(at.z.sub(0.491).abs()).min(at.z.sub(1.19).abs());
      const strip = N.smoothstep(0.00365, 0.0072, edge)
        .oneMinus()
        .mul(N.smoothstep(0.874, 0.9, at.x.abs()))
        .mul(N.smoothstep(1.284, 1.32, at.y).oneMinus());
      const lit = m.outputNode as any;
      m.outputNode = N.vec4(N.mix(lit.rgb, N.vec3(0.0012, 0.0017, 0.0019), strip), lit.a);
    }
    if (mat.name === "Trim") {
      const returnLip = N.smoothstep(0.904, 1.011, at.x.abs()).mul(
        N.smoothstep(0.28, 0.798, at.y).oneMinus(),
      );
      const lit = m.outputNode as any;
      const tint = N.dot(lit.rgb, N.vec3(0.2126, 0.7152, 0.0722)).mul(N.vec3(0.61, 0.66, 0.72));
      const rearLeg = N.smoothstep(1.63, 1.818, at.z).mul(N.smoothstep(0.41, 0.74, at.y).oneMinus());
      const low = N.smoothstep(0.31, 0.65, at.y)
        .oneMinus()
        .mul(N.smoothstep(0.82, 0.9, at.x.abs()));
      const shroud = N.mix(lit.rgb, tint, returnLip.mul(0.78));
      const matte = N.dot(shroud, N.vec3(0.2126, 0.7152, 0.0722));
      const muted = N.vec3(0.76, 0.87, 0.95).mul(matte.div(matte.mul(19).add(1)));
      m.outputNode = N.vec4(N.mix(shroud, muted, rearLeg.max(low.mul(0.65))), lit.a);
    }
    o.material = m;
  });
  const vehicleStart = world.children.length;
  world.add(chassis);
  chassis.updateMatrixWorld(true);
  const profile = bakedProfile ?? bodyProfile(chassis);
  // The axle and rail contact cage belongs to the chassis datum, not to detachable
  // winch equipment. Keep its original order for suspension settling on steep grades.
  // Inverted roof contacts still follow the complete current skin and accessories.
  const cage: [number, number, number][] = chassis.userData.suspensionCage;
  if (cage) profile.contacts = cage.map((point) => new V(...point));
  const steerDriver = driver(chassis);
  const exhaust = Array.from({ length: 6 }, () => {
    const m = new T.SpriteNodeMaterial({ transparent: true, depthWrite: false });
    m.color.setHex(0xc4cacc);
    m.opacityNode = N.smoothstep(0.01, 0.47, N.uv().sub(0.5).length())
      .oneMinus()
      .pow(2)
      .mul(N.materialOpacity);
    const sprite = new T.Sprite(m);
    chassis.add(sprite);
    return sprite;
  });

  const runningGear = underbody(world, chassis, maps.sandP);
  const enamel = document.createElement("canvas");
  enamel.width = 512;
  enamel.height = 256;
  const ctx = enamel.getContext("2d")!;
  ctx.fillStyle = "#aaa898";
  ctx.fillRect(0, 0, 512, 256);
  ctx.strokeStyle = "#464339";
  ctx.lineWidth = 5;
  ctx.strokeRect(11, 12, 490, 232);
  ctx.textAlign = "center";
  ctx.fillStyle = "#242725";
  ctx.font = "bold 108px sans-serif";
  ctx.fillText("KT 276", 256, 171, 417);
  ctx.font = "bold 26px sans-serif";
  ctx.fillText("NORTH COAST", 256, 52);
  for (let i = 0; i < 2800; i++) {
    const x = rng() * 512,
      y = rng() * 256;
    ctx.fillStyle = "rgba(54,36,21," + rng() * (0.13 + 0.54 * (y / 256) ** 3) + ")";
    ctx.beginPath();
    ctx.arc(x, y, rng() ** 4 * 5 + 0.5, 0, Math.PI * 2);
    ctx.fill();
  }
  maps.enamel = new T.CanvasTexture(enamel);
  maps.enamel.colorSpace = T.SRGBColorSpace;
  const plate = new T.Mesh(
    new T.PlaneGeometry(0.32, 0.151),
    new T.MeshStandardMaterial({ map: maps.enamel, metalness: 0.37, roughness: 0.64 }),
  );
  plate.position.set(-0.462, 0.99, 2.143);
  plate.receiveShadow = true;
  chassis.add(plate);
  const tyres = Array.from({ length: 4 }, () => {
    const w = wheel.clone();
    world.add(w);
    return w;
  });
  const calipers = tyres.map(() => {
    const c = car.getObjectByName("Caliper")!.clone();
    world.add(c);
    return c;
  });
  // Compress each assembly between its actual hardpoints. Axis is local Y.
  const shaft = (r: number, color: number, kind = "rod") => {
    const root = new T.Group();
    const add = (g: T.BufferGeometry, c: number, m: number, y = 0) => {
      const part = new T.Mesh(g, new T.MeshStandardMaterial({ color: c, metalness: m, roughness: 0.37 }));
      part.castShadow = part.receiveShadow = true;
      part.position.y = y;
      root.add(part);
    };
    add(new T.CylinderGeometry(r, r, 1, 28), color, kind === "boot" ? 0.05 : 0.67);
    if (kind === "body" || kind === "boot") {
      const count = kind === "body" ? 29 : 8;
      const curve = [];
      for (let i = 0; i < count; i++) {
        const y = -0.5 + i / count;
        curve.push(
          new T.Vector2(r, y),
          new T.Vector2(r + (kind === "body" ? 0.002 : 0.009), y + 0.55 / count),
        );
      }
      add(new T.LatheGeometry(curve, 28), color, kind === "body" ? 0.77 : 0.05);
      for (const y of [-0.46, 0.44])
        add(new T.CylinderGeometry(r * 1.24, r * 1.21, 0.075, 28), 0x878781, 0.81, y);
      if (kind === "body")
        for (const y of [-0.379, -0.295])
          add(new T.CylinderGeometry(0.067, 0.066, 0.052, 40), 0x736344, 0.72, y);
    }
    if (kind === "boot") add(new T.CylinderGeometry(0.069, 0.055, 0.072, 40), 0x817458, 0.72, -0.24);
    if (kind === "arm")
      for (const y of [-0.46, 0.46]) add(new T.CylinderGeometry(0.043, 0.043, 0.091, 24), 0x51504a, 0.56, y);
    world.add(root);
    return (a: T.Vector3, b: T.Vector3) => {
      root.position.lerpVectors(a, b, 0.5);
      root.scale.y = a.distanceTo(b);
      root.quaternion.setFromUnitVectors(new V(0, 1, 0), b.clone().sub(a).normalize());
    };
  };
  const rigs = tyres.map(() => {
    const points = Array.from({ length: 281 }, (_, i) => {
      const a = (i / 280) * Math.PI * 15.5;
      return new V(0.059 * Math.sin(a), i / 280 - 0.5, 0.059 * Math.cos(a));
    });
    const spring = new T.Mesh(
      new T.TubeGeometry(new T.CatmullRomCurve3(points), 280, 0.0107, 12, false),
      new T.MeshStandardMaterial({
        color: 0xad9363,
        metalness: 0.57,
        roughness: 0.31,
        emissive: 0x261e0e,
        emissiveIntensity: 0.24,
      }),
    );
    spring.castShadow = spring.receiveShadow = true;
    world.add(spring);
    return {
      arms: [0, 1, 2, 3].map((i) => shaft(i < 2 ? 0.026 : 0.022, 0x393f42, "arm")),
      tie: shaft(0.018, 0x646561),
      piston: shaft(0.022, 0x939a9d),
      damper: shaft(0.042, 0x777975, "body"),
      boot: shaft(0.029, 0x232426, "boot"),
      spring,
    };
  });
  const movers = world.children.slice(vehicleStart);
  // Keep suspension, wheels, roof rack and body in the same visibility set.
  // The sun must see that set even if the reflection camera does not.
  key.shadow.camera.layers.enable(1);
  for (const root of movers)
    root.traverse((o) => {
      o.layers.set(1);
      if (o instanceof T.Mesh && o.material instanceof T.MeshStandardMaterial) {
        const src = o.material;
        const active = new T.MeshStandardNodeMaterial({
          color: src.color,
          roughness: src.roughness,
          metalness: src.metalness,
          emissive: src.emissive,
          emissiveIntensity: src.emissiveIntensity,
          map: src.map,
          normalMap: src.normalMap,
          vertexColors: src.vertexColors,
          side: src.side,
        });
        active.positionNode = N.positionLocal;
        o.material = active;
      }
    });
  function pose(d: Drive) {
    vehicle = d;
    const elapsed = d.time - lastPose;
    if (elapsed < 0 || d.time === 0) stain.value = 0;
    else
      stain.value = Math.max(
        stain.value * Math.exp(-0.064 * elapsed),
        Math.min(0.854, d.depth * 4 + Number(d.car.p.y > 2) * Math.min(0.32, Math.abs(d.speed) * 0.038)),
      );
    lastPose = d.time;
    stopLight.value = d.brake ? 0.964 : 0;
    reverseLight.value = !d.brake && d.speed < -0.065 && d.throttle < -0.03 ? 1 : 0;
    chassis.userData.lights = { brake: stopLight.value, reverse: reverseLight.value };
    exhaust.forEach((s, i) => {
      const f = (d.time * 1.14 + i / 6) % 1;
      s.position.set(-0.8 - f * f * 0.19, 0.371 + f * 0.29, 2.237 + f * (0.76 + Math.max(d.speed, 0) * 0.48));
      s.scale.setScalar(0.153 + f * 0.675);
      s.material.opacity = 0.053 * (1 - f);
    });
    runningGear(d);
    const car = d.car;
    truckCenter.value.copy(car.p);
    lampL.value.set(-0.704, 0.406, -2.205).applyQuaternion(car.q).add(car.p);
    lampR.value.set(0.704, 0.406, -2.205).applyQuaternion(car.q).add(car.p);
    caseCenter.value.set(-0.302, 1.61, 0.491).applyQuaternion(car.q).add(car.p);
    key.shadow.needsUpdate = true;
    // Snap the light in its own projection so the 36 m shadow footprint follows the vehicle.
    const right = new V().crossVectors(new V(0, 1, 0), sun).normalize(),
      up = new V().crossVectors(sun, right);
    const snapLight = (axis: T.Vector3) =>
      (Math.round((axis.dot(car.p) * shadowSize) / 36) * 36) / shadowSize;
    key.target.position
      .copy(right)
      .multiplyScalar(snapLight(right))
      .addScaledVector(up, snapLight(up))
      .addScaledVector(sun, car.p.dot(sun));
    key.position.copy(key.target.position).addScaledVector(sun, 42);
    const f = new V(0, 0, -1).applyQuaternion(car.q);
    headSlope.value = f.y / Math.max(0.62, Math.hypot(f.x, f.z));
    axis.value.set(f.x, f.z).normalize();
    chassis.position.copy(car.p).add(new V(0, -0.58, 0).applyQuaternion(car.q));
    chassis.quaternion.copy(car.q);
    steerDriver(d.steering);
    for (const [i, w] of d.wheels.entries()) {
      const s = Math.sign(w.x),
        o = tyres[i],
        rig = rigs[i];
      o.position.copy(w.center);
      o.quaternion.copy(car.q);
      o.rotateY(i < 2 ? d.steering : 0);
      calipers[i].position.copy(w.center);
      calipers[i].quaternion.copy(o.quaternion);
      calipers[i].scale.x = s;
      o.rotateX(w.spin);
      o.scale.x = s;
      const at = (x: number, y: number, z: number) =>
        new V(x * s, y - 0.58, w.z + z).applyQuaternion(car.q).add(car.p);
      const hub = (y: number) => new V(-0.158 * s, y, 0).applyQuaternion(car.q).add(w.center);
      for (let j = 0; j < 4; j++)
        rig.arms[j](at(0.356, j < 2 ? 0.31 : 0.54, j % 2 ? 0.208 : -0.208), hub(j < 2 ? -0.123 : 0.103));
      const foot = hub(-0.071).add(new V(-0.088 * s, 0.03, 0.189).applyQuaternion(car.q)),
        top = at(0.716, 0.875, 0.198);
      rig.tie(at(0.244, 0.395, -0.177), hub(-0.05).add(new V(0, 0, -0.16).applyQuaternion(car.q)));
      rig.piston(foot, top);
      rig.damper(top, top.clone().lerp(foot, 0.589));
      rig.boot(foot, foot.clone().lerp(top, 0.34));
      rig.spring.position.lerpVectors(top, foot, 0.489);
      rig.spring.scale.y = foot.distanceTo(top) * 0.802;
      rig.spring.quaternion.setFromUnitVectors(new V(0, 1, 0), top.sub(foot).normalize());
    }
    for (const root of movers) root.updateMatrixWorld(true);
    stone.visible = !!d.stone;
    if (d.stone) {
      stone.position.copy(d.stone.p);
      stone.quaternion.copy(d.stone.q);
    }
  }
  return {
    bed,
    facies,
    world,
    maps,
    arch,
    pool,
    sky,
    terrainY,
    hull,
    profile,
    pose,
    key,
    focus,
    anchors,
    waymarks,
  };
}
// Two crossed, bent sections through the same breaking bore. The entire
// column is rooted below the surface. Opacity falls as wind entrains air.
function impactSpray(world: T.Scene, pool: Pool, terrain: Terrain, maps: Record<string, T.Texture>) {
  const rng = random(8253),
    sites: number[][] = [];
  const sky = pool.exposure.image.data as unknown as Uint8Array;
  const side = pool.exposure.image.width;
  for (let z = -13; z < 33.4; z += 0.275)
    for (let x = -68; x < -32; x += 0.275) {
      if (x > -54.4 || (z > 17 && x > -56.1)) continue;
      if (terrain(x, z) > -0.035 || terrain(x + 0.46, z - 0.419) < 0.17) continue;
      const k =
        4 * (Math.round((x / 140 + 0.5) * (side - 1)) + side * Math.round((z / 180 + 0.5) * (side - 1)));
      const e = sky[k] / 255;
      if (e < 0.095 || (z > 17 && e < 0.317)) continue;
      sites.push([x, z, x < -54 ? Math.max(e, 0.341) : 0.373]);
    }
  if (!sites.length) return;
  const count = sites.length * 2;
  // Pass plume origins as attributes so no per-instance matrix occupies the WebGL2 UBO.
  const plane = new T.PlaneGeometry(1, 1, 8, 7);
  const g = new T.InstancedBufferGeometry();
  g.setIndex(plane.index);
  for (const [key, attr] of Object.entries(plane.attributes)) g.setAttribute(key, attr);
  g.instanceCount = count;
  const source = new T.InstancedBufferAttribute(new Float32Array(count * 4), 4);
  const spray = new T.InstancedBufferAttribute(new Float32Array(count * 4), 4);
  g.setAttribute("plumeOrigin", source);
  g.setAttribute("parcelFlow", spray);
  const m = new T.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: T.DoubleSide });
  m.forceSinglePass = true;
  const jets = new T.Mesh(g, m);
  jets.name = "Breaking surf | bent spray curtains";
  for (let i = 0; i < count; i++) {
    const [x, z, e] = sites[i >> 1],
      top = i % 2;
    const yaw = 0.29 + rng() * 0.79 + (top ? 1.31 : 0);
    const scale = (0.65 + rng() * 0.57) * (z > 18 ? 0.65 : 1);
    source.setXYZW(i, x, z, e, scale);
    spray.setXYZW(i, Math.cos(yaw), Math.sin(yaw), rng() * 0.65, (top ? 0.059 : 0.109) * (z > 17 ? 0.65 : 1));
  }
  const a = N.attribute("plumeOrigin", "vec4"),
    flow = N.attribute("parcelFlow", "vec4");
  const t = N.uv().y,
    u = N.uv().x.sub(0.5);
  const phase = a.x.mul(1.24).sub(a.y.mul(1.35)).sub(clock.mul(3.46)).add(flow.z.mul(0.137));
  const impulse = phase.sin().mul(0.5).add(0.5).pow(2);
  const rise = impulse.mul(0.53).add(0.364).mul(a.z.mul(0.67).add(0.43)).mul(a.w);
  const duration = rise.mul(0.204).sqrt();
  const age = t.mul(duration),
    exitSpeed = duration.mul(9.81);
  const lift = age.mul(exitSpeed.sub(age.mul(4.905))).sub(0.141);
  const shear = age.mul(N.vec2(-1.16, 0.93)).add(age.mul(age).mul(N.vec2(3.41, -1.47)));
  const seam = u.mul(a.w).mul(t.mul(0.52).add(1.12));
  const slide = flow.xy.mul(seam).add(shear).add(N.vec2(-0.09, 0.057));
  const roll = phase.add(u.mul(7.1)).add(t.mul(2.4)).sin().mul(0.141).mul(t);
  m.positionNode = N.vec3(slide.x.add(roll), lift.add(roll), slide.y.sub(roll.mul(0.41))).add(
    N.vec3(a.x, 0, a.y),
  );
  const p = N.positionWorld;
  const air = clock.mul(0.295);
  const st = N.vec2(p.x.mul(0.76).add(p.z.mul(0.91)).add(air.mul(0.31)), p.y.mul(0.61).sub(air));
  const curl = N.texture(maps.surf, st.mul(0.396)).rg.sub(0.5);
  const warp = st.add(curl.mul(0.28)).add(flow.z.mul(0.137));
  const eddy = N.texture(maps.surf, warp.mul(0.57)).b;
  const tendril = N.texture(maps.lace, warp.mul(N.vec2(1.07, 0.635))).b;
  const wisps = N.texture(maps.surf, warp.mul(N.vec2(2.67, 1.83))).b;
  const height = t.add(eddy.sub(0.5).mul(0.55)).add(wisps.sub(0.45).mul(0.39));
  const strand = N.smoothstep(
    0.24,
    0.82,
    eddy.mul(0.58).add(wisps.mul(0.53)).add(tendril.mul(0.35)).sub(height.mul(0.44)),
  );
  const opacity = strand
    .mul(N.smoothstep(0.5, 0.06, u.abs()))
    .mul(N.smoothstep(0.93, 0.24, height))
    .mul(N.smoothstep(-0.078, 0.066, p.y))
    .mul(impulse.mul(0.65).add(0.45))
    .mul(flow.w);
  const lit = N.texture(pool.exposure, p.xz.div(N.vec2(140, 180)).add(0.5));
  const beam = N.dot(N.normalize(p.sub(N.cameraPosition)), N.vec3(sun.x, sun.y, sun.z))
    .max(0)
    .pow(6);
  m.colorNode = N.vec3(0.323, 0.411, 0.493)
    .mul(lit.b)
    .add(N.vec3(0.68, 0.589, 0.485).mul(lit.g).mul(beam.add(0.43)));
  m.opacityNode = opacity;
  jets.frustumCulled = false;
  world.add(jets);
}
