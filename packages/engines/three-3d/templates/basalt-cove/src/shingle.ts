import { marineAir } from "./weather";
import { mergeVertices } from "three/addons/utils/BufferGeometryUtils.js";
import * as T from "three/webgpu";
import * as DSL from "three/tsl";
import { type Drive, Terrain } from "./physics";
import { clock, clip, sun } from "./sea";
const N = DSL as Record<string, any>,
  { positionWorld: p, vec3, vec2, texture, mix, smoothstep } = N;

// Sculpt three worn, asymmetric cobble silhouettes. Round over microfacets
// with area-weighted normals and nest the lower half in the beach.
export function cobbles(world: T.Scene, maps: Record<string, T.Texture>) {
  const mat = new T.MeshStandardNodeMaterial();
  const mineral = texture(maps.shore, p.xz.mul(0.105).add(vec2(0.53, 0.71))).rgb;
  const micro = texture(maps.rock, p.xz.add(p.y.mul(vec2(0.31, 0.94))).mul(1.7)).r;
  const local = N.positionLocal;
  const shade = smoothstep(-0.49, 0.58, local.y).mul(0.61).add(0.39);
  const dry = smoothstep(0.22, 0.54, p.y.add(micro.mul(0.28)));
  mat.colorNode = mineral
    .mul(vec3(0.851, 0.938, 0.998))
    .mul(shade)
    .mul(mix(0.353, 1, dry))
    .mul(micro.mul(1.28).add(0.794));
  mat.roughnessNode = mix(0.36, 0.746, dry).add(micro.mul(0.17));
  const scratches = texture(maps.rockN, p.xz.add(p.y.mul(vec2(0.32, 0.85))).mul(2.16)).rgb.sub(
    vec3(0.5, 0.5, 1),
  );
  mat.normalNode = N.normalize(N.normalView.add(scratches.mul(0.32)));
  mat.aoNode = shade;
  // Wet basalt and shingle contain many unresolved grazing microfacets.
  // Compress the brightest radiance continuously while preserving hue;
  // the free-water, puddle, sky and light sources retain their full range.
  const radiance = N.output.rgb;
  const energy = N.dot(radiance, vec3(0.2126, 0.7152, 0.0722));
  const excess = energy.sub(0.42).max(0);
  const shoulder = energy.min(0.42).add(excess.div(excess.mul(1.36).add(1)));
  const limit = mix(N.float(1), shoulder.div(energy.max(0.00001)), smoothstep(1.6, 2.74, p.y).oneMinus());
  mat.fog = false;
  mat.outputNode = N.vec4(marineAir(radiance.mul(limit), sun), N.output.a);
  mat.maskNode = p.y.greaterThan(clip);
  return [0, 1, 2].map((i) => {
    const profile = new T.SphereGeometry(1, 14, 9);
    profile.deleteAttribute("normal");
    profile.deleteAttribute("uv");
    const g = mergeVertices(profile, 0.00001);
    profile.dispose();
    const a = g.attributes.position;
    for (let j = 0; j < a.count; j++) {
      const x = a.getX(j),
        y = a.getY(j),
        z = a.getZ(j);
      const r =
        1 +
        0.068 * Math.sin(3.1 * x + 2.8 * z + i) +
        0.042 * Math.cos(5 * y - 1.3 * z + i * 2) +
        0.02 * Math.sin(x * 7 - z * 5 + i);
      a.setXYZ(j, (x + 0.11 * z * y) * r, (y + 0.09 * x + 0.12 * z) * r, (z + 0.065 * y * y) * r);
    }
    g.computeVertexNormals();
    const batch = new T.InstancedMesh(g, mat, 1700);
    batch.frustumCulled = false;
    batch.castShadow = batch.receiveShadow = true;
    batch.instanceMatrix.setUsage(T.DynamicDrawUsage);
    batch.name = "Tide-polished shingle " + i;
    world.add(batch);
    return batch;
  });
}
export function bentGrass(
  world: T.Scene,
  terrain: Terrain,
  offset: Terrain,
  rng: () => number,
  base: Terrain,
  gpu: boolean,
) {
  // Clusters of curved blade ribbons in the lee of ledges. Avoid the driving line.
  const g = new T.BufferGeometry(),
    positions: number[] = [],
    blades: number[] = [],
    colors: number[] = [],
    idx: number[] = [];
  for (let i = 0; i < 16; i++) {
    const angle = rng() * Math.PI * 2,
      l = 0.061 + rng() ** 1.36 * 0.246;
    const u = Math.cos(angle),
      v = Math.sin(angle),
      r = rng() * 0.14,
      dx = u * 0.136 + 0.111,
      dz = v * 0.142 - 0.034;
    const tint = rng(),
      width = 0.0032 + 0.0047 * rng();
    for (let j = 0; j < 5; j++) {
      const t = j * 0.25;
      for (const s of [-1, 1]) {
        const a = s * width * (1 - 0.94 * t);
        blades.push(l * t, v * s, -u * s, Math.abs(a));
        positions.push(
          u * r + dx * t * t + a * v,
          l * (t - 0.26 * t ** 4 * tint) - 0.016,
          v * r + dz * t * t - a * u,
        );
        const shade = (0.19 + 0.81 * t) * (0.67 + tint * 0.52);
        colors.push(
          (0.108 + 0.053 * tint) * shade,
          (0.113 + 0.032 * tint) * shade,
          (0.048 + 0.008 * tint) * shade,
        );
      }
      const k = i * 10 + j * 2;
      if (j < 4) idx.push(k, k + 1, k + 2, k + 2, k + 1, k + 3);
    }
  }
  g.setAttribute("position", new T.Float32BufferAttribute(positions, 3));
  g.setAttribute("color", new T.Float32BufferAttribute(colors, 3));
  g.setAttribute("blade", new T.Float32BufferAttribute(blades, 4));
  g.setIndex(idx);
  g.computeVertexNormals();
  const m = new T.MeshStandardNodeMaterial({ vertexColors: true, side: T.DoubleSide, roughness: 0.91 });
  // The shipped vertex shader deforms local vertices before applying the
  // instance matrix. Use the CPU root distance, shared by both ribbon edges.
  const q = N.positionLocal,
    blade = N.attribute("blade", "vec4"),
    gustData = N.attribute("gust", "vec4");
  const height = blade.x.max(0),
    wavePhase = gustData.x;
  const crest = wavePhase.sub(clock.mul(0.56)).sin();
  const swell = wavePhase.mul(0.41).sub(clock.mul(0.183)).sin().mul(0.17).add(0.83);
  const flex = height.mul(height).mul(crest).mul(swell);
  const range = gustData.w;
  const pixel = range.mul(2).div(N.screenSize.y.mul(N.cameraProjectionMatrix[1].y));
  const right = vec3(gustData.y, 0, gustData.z);
  const dot = blade.yz.dot(right.xz);
  // A continuous signed widening at grazing angles. Never flip a ribbon at
  // dot=0. Limit the footprint in metres to avoid fattening distant silhouettes.
  const extra = pixel
    .mul(0.49)
    .sub(blade.w.mul(dot.abs()))
    .max(0)
    .min(0.01)
    .mul(dot.mul(5).clamp(-1, 1))
    .mul(smoothstep(1.8, 7, range));
  const spread = right.mul(extra);
  const transmission = vec3(sun.x, sun.y, sun.z)
    .dot(N.normalize(p.sub(N.cameraPosition)))
    .max(0)
    .pow(5);
  function foliage(mat: T.MeshStandardNodeMaterial, shrub: boolean) {
    const shade = smoothstep(3, 24, N.positionView.z.negate());
    const tips = smoothstep(0.012, 0.26, blade.x);
    // Ease each blade back into its turf before the instance cull boundary.
    const sink = smoothstep(shrub ? 37 : 32, shrub ? 65 : 48, range).mul(0.64);
    mat.positionNode = q
      .add(spread.mul(shrub ? 0.63 : 1))
      .add(vec3(0.232, 0, -0.079).mul(flex.mul(shrub ? 0.39 : 1)))
      .sub(vec3(0, sink, 0));
    mat.roughness = 0.99;
    mat.normalNode = N.normalize(
      N.cameraViewMatrix[1].xyz.add(N.normalViewGeometry.mul(mix(0.29, 0.12, shade))),
    );
    const glow = vec3(0.087, 0.063, 0.024).mul(transmission).mul(tips).mul(shade.mul(-0.82).add(1));
    mat.emissiveNode = glow
      .mul(gpu ? (shrub ? 0.37 : 1) : 0)
      .add(shrub ? vec3(0.011, 0.014, 0.005) : vec3(0.002, 0.003, 0.001));
    // Compress unresolved tip / stem contrast in linear light. Opaque MSAA
    // still writes depth. The unused HDR alpha carries resolved leaf coverage.
    const distant = vec3(0.058, 0.065, 0.025).mul(shrub ? 0.85 : 1);
    const resolved = N.output.rgb.mul(0.91);
    const rgb = mix(resolved, distant, shade.mul(tips.mul(0.18).add(0.33)));
    mat.outputNode = N.vec4(rgb, gpu ? 0 : 1);
  }
  foliage(m, false);
  const target = gpu ? 36960 : 11127;
  const patches = new T.InstancedMesh(g, m, target);
  const gust = new T.InstancedBufferAttribute(new Float32Array(target * 4), 4);
  g.setAttribute("gust", gust);
  const bush = new T.Object3D();
  let n = 0;
  for (let i = 0; i < 110000 && n < target; i++) {
    const verge = n >= 11127 && i % 4 === 0;
    const east = i % 8 === 0;
    const X = verge
        ? (east ? 52 : -49) + (rng() > 0.5 ? 1 : -1) * (2.32 + 3.61 * rng())
        : i < 390
          ? 52 + (rng() - 0.5) * 24
          : rng() * 128 - 64,
      Z = verge ? (east ? 2 : 55) + (rng() - 0.5) * 28 : i < 390 ? (rng() - 0.5) * 39 : rng() * 164 - 82;
    if (terrain(X, Z) < 2.24 || offset(X, Z) < 2.18) continue;
    for (let j = 0; j < 9 && n < target; j++) {
      const x = X + (rng() - 0.5) * 1.46,
        z = Z + (rng() - 0.5) * 0.94;
      const y = terrain(x, z);
      if (
        (!gpu && x > 41.5 && x < 56.4 && Math.abs(z - 25) < 2.17) ||
        y < 2.15 ||
        Math.abs(y - base(x, z)) > 0.067 ||
        offset(x, z) < 2.21 + 0.46 * rng() ||
        Math.min(terrain(x + 0.58, z), terrain(x - 0.58, z), terrain(x, z + 0.58), terrain(x, z - 0.58)) <
          y - 0.31 ||
        Math.abs(terrain(x + 0.14, z) - y) +
          Math.abs(terrain(x - 0.14, z) - y) +
          Math.abs(terrain(x, z + 0.14) - y) >
          0.197
      )
        continue;
      bush.position.set(x, y - 0.046, z);
      bush.rotation.set(0.21 * rng(), rng() * 2.85 - 1.14, 0.277 * rng());
      bush.scale.setScalar(0.56 + 0.79 * rng());
      const thatch = n >= 11127 && n % 4 === 1;
      if (thatch) {
        bush.scale.y *= 0.392;
        bush.scale.x *= 1.41;
        bush.rotation.y -= 0.34;
      }
      bush.updateMatrix();
      const dry = thatch ? 1.18 : rng();
      patches.setColorAt(n, new T.Color().setRGB(0.39 + dry * 0.68, 0.64 + dry * 0.26, 0.489 + dry * 0.134));
      gust.setXYZW(
        n,
        x * 0.191 - z * 0.076 + rng() * 0.055,
        Math.cos(bush.rotation.y),
        Math.sin(bush.rotation.y),
        bush.scale.y,
      );
      patches.setMatrixAt(n++, bush.matrix);
    }
  }
  // Low, wind-scoured grass at the tip of the spit. Reuse the four-segment blade field.
  for (let i = 0; i < 292; i++) {
    const x = -53.76 + 7.26 * rng(),
      z = 74.64 + 2.48 * rng(),
      y = terrain(x, z);
    if (y < 9.75) continue;
    const slot = n - 1 - i;
    bush.position.set(x, y - 0.021, z);
    bush.rotation.set(0.16, rng() * 1.7 - 0.53, -0.45);
    bush.scale.set(1.19, 0.33 + 0.43 * rng(), 0.68);
    bush.updateMatrix();
    patches.setMatrixAt(slot, bush.matrix);
    gust.setXYZW(
      slot,
      x * 0.191 - z * 0.076,
      Math.cos(bush.rotation.y),
      Math.sin(bush.rotation.y),
      bush.scale.y,
    );
  }
  // Wind-pruned woody cushions, dusky flower heads and pea-green stems.
  const sprigs: number[] = [];
  const stems: number[] = [],
    hues: number[] = [];
  const twig = (u: T.Vector3, v: T.Vector3, width: number, tint: number[]) => {
    const side = v
      .clone()
      .sub(u)
      .cross(new T.Vector3(0.41, 0.14, 1))
      .normalize()
      .multiplyScalar(width);
    const p = u.clone().add(side),
      q = u.clone().sub(side),
      r = v.clone().addScaledVector(side, 0.44),
      s = v.clone().addScaledVector(side, -0.44);
    for (const pt of [p, q, r, r, q, s]) {
      const sideSign = pt === p || pt === r ? 1 : -1;
      sprigs.push(
        pt.y,
        (sideSign * side.x) / width,
        (sideSign * side.z) / width,
        width * (pt === p || pt === q ? 1 : 0.44),
      );
      stems.push(...pt.toArray());
      const gain = 0.44 + Math.max(0, pt.y) * 2.67;
      hues.push(...tint.map((c) => c * gain));
    }
  };
  for (let k = 0; k < 16; k++) {
    const a = k * 2.4,
      r = 0.214 * Math.sqrt(k / 16),
      x = Math.cos(a) * r,
      z = Math.sin(a) * r;
    const h = 0.144 + 0.139 * rng() - 0.363 * r;
    let last = new T.Vector3(x * 0.42, -0.018, z * 0.42);
    for (let j = 1; j <= 3; j++) {
      const w = j / 3,
        tip = new T.Vector3(x * (0.42 + 0.58 * w) + 0.075 * w * w, h * w, z * (0.42 + 0.58 * w) - 0.039 * w);
      twig(last, tip, 0.006 - w * 0.0031, [0.074, 0.083, 0.034]);
      for (const side of [-1, 1]) {
        const bud = tip
          .clone()
          .add(new T.Vector3(side * (0.017 + rng() * 0.03), 0.034 + rng() * 0.032, 0.031 * Math.sin(k + j)));
        twig(tip, bud, 0.00438, j === 3 && k % 4 === 1 ? [0.126, 0.068, 0.066] : [0.063, 0.094, 0.034]);
      }
      last = tip;
    }
  }
  const brush = new T.BufferGeometry();
  brush.setAttribute("position", new T.Float32BufferAttribute(stems, 3));
  brush.setAttribute("color", new T.Float32BufferAttribute(hues, 3));
  brush.setAttribute("blade", new T.Float32BufferAttribute(sprigs, 4));
  brush.computeVertexNormals();
  const normal = brush.attributes.normal;
  for (let k = 0; k < normal.count; k++) {
    const a = new T.Vector3()
      .fromBufferAttribute(normal, k)
      .multiplyScalar(0.41)
      .add(new T.Vector3(0.1, 0.84, 0.11))
      .normalize();
    normal.setXYZ(k, a.x, a.y, a.z);
  }
  const woody = new T.MeshStandardNodeMaterial({ vertexColors: true, side: T.DoubleSide, roughness: 0.88 });
  foliage(woody, true);
  const bushes = new T.InstancedMesh(brush, woody, Math.floor(n / 11));
  const windPhase = new T.InstancedBufferAttribute(new Float32Array(bushes.count * 4), 4);
  brush.setAttribute("gust", windPhase);
  for (let k = 0; k < bushes.count; k++) {
    patches.getMatrixAt(11 * k, bush.matrix);
    bushes.setMatrixAt(k, bush.matrix);
    windPhase.copyAt(k, gust, 11 * k);
  }
  bushes.name = "Ling heather";
  bushes.receiveShadow = true;
  world.add(bushes);
  patches.userData.totalClumps = n;

  // Both passes use the same tufts. Cull against a wider cone containing
  // the full screen and the zoomed-out mirror. Neither batch casts shadow.
  const original = patches.instanceMatrix.array.slice(),
    tint = patches.instanceColor!.array.slice(),
    phase = gust.array.slice();

  const heathCount = bushes.count;
  bushes.userData.totalClumps = heathCount;
  bushes.frustumCulled = patches.frustumCulled = false;
  patches.name = "Sea bent";
  patches.receiveShadow = true;
  world.add(patches);
  let lastTime = -1,
    lastDrive: Drive | undefined;
  const deflection = new Float32Array(n),
    previous = Array.from({ length: 4 }, () => new T.Vector3());
  let rightX = 1,
    rightZ = 0;
  const setGust = (a: T.InstancedBufferAttribute, k: number, i: number, range: number) => {
    const p = 4 * i,
      c = phase[p + 1],
      s = phase[p + 2];
    a.setXYZW(k, phase[p], rightX * c - rightZ * s, rightX * s + rightZ * c, range);
  };
  const recovery = new Float32Array(n);
  const lean = (matrix: Float32Array, idx: number, strength: number) => {
    // Compress the vertical axis towards the lee with the same anchored root.
    const m = idx * 16;
    matrix[m + 4] += matrix[m + 5] * strength * 0.67;
    matrix[m + 6] -= matrix[m + 5] * strength * 0.27;
    matrix[m + 5] *= 1 - 0.88 * strength;
  };

  return (camera: T.PerspectiveCamera, look: T.Vector3, d?: Drive) => {
    const at = camera.position;
    rightX = camera.matrixWorld.elements[0];
    rightZ = camera.matrixWorld.elements[2];
    const fov = Math.atan((Math.tan((camera.fov * Math.PI) / 360) * Math.hypot(1, camera.aspect)) / 0.84);
    const time = d?.time ?? 0;
    // Sweep each interpolated wheel contact between frames. A fast uptake
    // followed by a slow release drives a second, continuous bending stage.
    if (time < lastTime || d !== lastDrive || time === 0) {
      recovery.fill(0);
      deflection.fill(0);
      lastTime = time;
      lastDrive = d;
      d?.wheels.forEach((w, i) => previous[i].copy(w.center));
    }
    const elapsed = Math.max(0, time - lastTime);
    const decay = Math.exp(-elapsed / 2.67),
      follow = 1 - Math.exp(-elapsed / 0.048);
    const contacts =
      d?.wheels.map((w, k) => {
        const a = previous[k],
          dx = w.center.x - a.x,
          dz = w.center.z - a.z;
        return {
          a,
          dx,
          dz,
          inv: 1 / Math.max(1e-9, dx * dx + dz * dz),
          load: Math.min(1, Math.max(0, w.load / 160)),
        };
      }) ?? [];
    let pressed = 0,
      maxDeflection = 0;
    lastTime = time;

    const cos = Math.cos(fov + 0.09);
    let count = 0,
      shrubs = 0;
    for (let i = 0; i < n; i++) {
      const j = i * 16,
        x = original[j + 12] - at.x,
        z = original[j + 14] - at.z;
      const sq = x * x + z * z;
      if (d && elapsed > 0) {
        let v = recovery[i] * decay;
        const rootX = original[j + 12],
          rootZ = original[j + 14];
        if (Math.abs(rootX - d.car.p.x) < 4.6 && Math.abs(rootZ - d.car.p.z) < 4.6) {
          for (const { a, dx, dz, inv, load } of contacts) {
            const rx = rootX - a.x,
              rz = rootZ - a.z;
            const u = Math.max(0, Math.min(1, (rx * dx + rz * dz) * inv));
            const dist = (rx - u * dx) ** 2 + (rz - u * dz) ** 2;
            const t = Math.max(0, Math.min(1, 1.27 - dist * 7.3));
            v = Math.max(v, t * t * (3 - 2 * t) * load);
          }
        }
        recovery[i] = v;
        deflection[i] += (v - deflection[i]) * follow;
      }
      const bent = deflection[i];
      if (bent > 0.07) {
        pressed++;
        maxDeflection = Math.max(maxDeflection, bent);
      }
      const shrub = i % 11 === 0 && i / 11 < heathCount;
      if (sq > 2500 && !shrub) continue;
      const y = original[j + 13] - at.y;
      const along = x * look.x + z * look.z;
      const my = y + 2 * at.y;
      // Conservative radius includes motion between updates, height of the plant
      // and wind displacement. A reflected eye inverts its Y component too.
      if (
        along + y * look.y + 4.1 < cos * Math.sqrt(sq + y * y) &&
        along - my * look.y + 4.1 < cos * Math.sqrt(sq + my * my)
      )
        continue;
      const distance = Math.sqrt(sq + y * y);
      if (shrub) {
        bushes.instanceMatrix.array.set(original.subarray(j, j + 16), shrubs * 16);
        if (bent > 0) lean(bushes.instanceMatrix.array as Float32Array, shrubs, bent * 0.73);
        setGust(windPhase, shrubs++, i, distance);
      }
      if (sq > 2500) continue;
      patches.instanceMatrix.array.set(original.subarray(j, j + 16), count * 16);
      patches.instanceColor!.array.set(tint.subarray(i * 3, i * 3 + 3), count * 3);
      if (bent > 0) lean(patches.instanceMatrix.array as Float32Array, count, bent);
      setGust(gust, count++, i, distance);
    }
    d?.wheels.forEach((w, i) => previous[i].copy(w.center));
    patches.userData.pressed = pressed;
    patches.userData.maxDeflection = maxDeflection;
    patches.count = count;
    bushes.count = shrubs;
    for (const attribute of [
      patches.instanceMatrix,
      patches.instanceColor!,
      gust,
      bushes.instanceMatrix,
      windPhase,
    ]) {
      const length = attribute === bushes.instanceMatrix || attribute === windPhase ? shrubs : count;
      attribute.clearUpdateRanges();
      if (length) {
        attribute.addUpdateRange(0, length * attribute.itemSize);
        attribute.needsUpdate = true;
      }
    }
  };
}
