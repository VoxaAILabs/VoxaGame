import * as THREE from "three";

interface SoftboxCard {
  readonly n: THREE.Vector3;
  readonly u: THREE.Vector3;
  readonly v: THREE.Vector3;
  readonly width: number;
  readonly height: number;
  readonly power: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

function makeCard(
  nx: number,
  ny: number,
  nz: number,
  width: number,
  height: number,
  power: number,
  r: number,
  g: number,
  b: number,
  twist = 0,
): SoftboxCard {
  const n = new THREE.Vector3(nx, ny, nz).normalize();
  const baseU =
    Math.abs(n.y) > 0.96
      ? new THREE.Vector3(1, 0, 0)
      : new THREE.Vector3(nz, 0, -nx).normalize();
  const u = baseU.applyAxisAngle(n, twist).normalize();
  const v = n.clone().cross(u).normalize();
  return { n, u, v, width, height, power, r, g, b };
}

/**
 * 10-softbox 1024x512 HalfFloat procedural Leica macro-studio HDRI.
 * Calibrated for photographic Swiss haute-horlogerie metallic response:
 * crisp specular white ribbons juxtaposed against deep negative-fill graphite planes,
 * letting brushed German silver, titanium steel, gunmetal, antique brass, flame-blued steel,
 * and pigeon-blood ruby facets separate cleanly without oversaturated tinting.
 */
export function createStudioSoftboxIbl(mood: "gallery" | "obsidian"): THREE.DataTexture {
  const width = 1024;
  const height = 512;
  const data = new Uint16Array(width * height * 4);
  const toHalf = THREE.DataUtils.toHalfFloat;
  const isObsidian = mood === "obsidian";

  const cards: SoftboxCard[] = isObsidian
    ? [
        // 1. Overhead-left neutral-warm museum key softbox
        makeCard(-0.74, 1.08, 0.56, 0.52, 0.30, 8.8, 1.0, 0.96, 0.90, -0.20),
        // 2. Right-rear razor cool rim strip carving comb & tooth silhouettes
        makeCard(0.72, 0.48, -0.52, 0.25, 0.88, 12.8, 0.92, 0.965, 1.0, 0.09),
        // 3. Left-rear architectural edge kicker
        makeCard(-1.0, 0.28, -0.96, 0.42, 0.64, 4.4, 1.0, 0.95, 0.86, 0.50),
        // 4. Narrow upper-right chamfer knife-edge strip
        makeCard(0.82, 0.98, 0.38, 0.068, 0.84, 7.2, 0.97, 0.98, 1.0, 0.44),
        // 5. Left flank sculpted brass/bronze kicker
        makeCard(-0.98, 0.12, 0.90, 0.12, 0.48, 2.8, 1.0, 0.88, 0.75, 0.18),
        // 6. Subtle floor reflection bounce ribbon
        makeCard(0.58, -0.76, -0.08, 0.52, 0.085, 1.65, 0.96, 0.94, 0.90, 0.40),
        // 7. Front-left lens catchlight for ruby facets & blued-steel screws
        makeCard(-0.24, 0.22, 1.0, 0.42, 0.17, 0.65, 1.0, 0.99, 0.98, -0.38),
        // 8. Slim front-right specular bevel strip
        makeCard(0.60, -0.58, 1.0, 0.068, 1.56, 2.55, 1.0, 0.98, 0.95, 0.22),
        // 9. Front-right crisp sapphire/steel glint
        makeCard(0.32, 0.34, 0.98, 0.11, 0.54, 2.15, 0.95, 0.98, 1.0, 0.10),
        // 10. Top-rear crown separation blade
        makeCard(-0.15, 0.48, -1.0, 0.62, 0.15, 2.55, 1.0, 0.97, 0.93, -0.26),
      ]
    : [
        // 1. Primary soft museum overhead-left box
        makeCard(-0.74, 1.10, 0.54, 0.64, 0.35, 6.8, 1.0, 0.965, 0.92, -0.20),
        // 2. Crisp right-rear cool studio rim box
        makeCard(0.70, 0.50, -0.50, 0.31, 0.88, 10.6, 0.93, 0.968, 1.0, 0.09),
        // 3. Warm left-rear separation panel
        makeCard(-1.0, 0.25, -1.0, 0.48, 0.70, 2.85, 1.0, 0.96, 0.85, 0.52),
        // 4. Tight upper-right bevel specular strip
        makeCard(0.80, 1.00, 0.40, 0.08, 0.80, 5.2, 0.97, 0.975, 1.0, 0.45),
        // 5. Left-front subtle bronze warm reflection card
        makeCard(-1.0, 0.10, 0.90, 0.145, 0.49, 1.65, 1.0, 0.86, 0.72, 0.18),
        // 6. Gallery table neutral-warm fill bounce
        makeCard(0.60, -0.75, -0.10, 0.60, 0.09, 1.95, 1.0, 0.90, 0.79, 0.42),
        // 7. Gentle front camera-side fill card
        makeCard(-0.25, 0.20, 1.0, 0.52, 0.20, 0.46, 1.0, 0.99, 0.98, -0.40),
        // 8. Vertical front-right specular highlight ribbon
        makeCard(0.60, -0.60, 1.0, 0.075, 1.60, 2.45, 1.0, 0.98, 0.95, 0.23),
        // 9. Front-right crisp watchmaker lens reflection
        makeCard(0.32, 0.34, 0.98, 0.12, 0.57, 1.62, 0.96, 0.98, 1.0, 0.10),
        // 10. Rear upper silhouette kicker
        makeCard(-0.15, 0.45, -1.0, 0.66, 0.16, 1.65, 1.0, 0.97, 0.92, -0.27),
      ];

  const dir = new THREE.Vector3();
  let ptr = 0;

  for (let y = 0; y < height; y++) {
    const phi = (y / height - 0.5) * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);

    for (let x = 0; x < width; x++) {
      const theta = (x / width - 0.5) * Math.PI * 2;
      const dx = Math.cos(theta) * cosPhi;
      const dz = Math.sin(theta) * cosPhi;
      dir.set(dx, sinPhi, dz);

      let lum = isObsidian
        ? 0.008 + 0.068 * Math.pow(Math.max(0, sinPhi), 0.72) + 0.020 * Math.max(0, -sinPhi)
        : 0.018 + 0.140 * Math.pow(Math.max(0, sinPhi), 0.60) + 0.045 * Math.max(0, -sinPhi);

      // Dark studio negative-fill velvet flag on lower-left front hemisphere for crisp dark-metal contrast
      if (dx < -0.38 && dz > 0.22 && sinPhi < 0.22) {
        lum *= isObsidian ? 0.14 : 0.20;
      }

      let r = lum * (isObsidian ? 0.96 : 1.015);
      let g = lum * (isObsidian ? 0.98 : 1.000);
      let b = lum * (isObsidian ? 1.05 : 0.975);

      for (let i = 0; i < cards.length; i++) {
        const card = cards[i]!;
        const ndot = card.n.dot(dir);
        if (ndot <= 0) continue;
        const pu = Math.abs(dir.dot(card.u) / ndot) / card.width;
        const pv = Math.abs(dir.dot(card.v) / ndot) / card.height;
        if (pu < 1 && pv < 1) {
          const edge = Math.min(1, (1 - Math.max(pu, pv)) * 12.5);
          const falloff = card.power * edge * (0.94 - 0.54 * pv * pv);
          r += falloff * card.r;
          g += falloff * card.g;
          b += falloff * card.b;
        }
      }

      data[ptr++] = toHalf(r);
      data[ptr++] = toHalf(g);
      data[ptr++] = toHalf(b);
      data[ptr++] = toHalf(1);
    }
  }

  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}
