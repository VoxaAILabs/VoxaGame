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
 * High-contrast 10-softbox 1024x512 HalfFloat procedural studio HDRI engineered for
 * Swiss Haute-Horlogerie macro photography:
 * - Tight, blazing-hot rectangular softbox strips & narrow razor kickers
 * - Deep velvet negative-fill black reflection flags across the dark hemisphere
 * - Produces knife-edge pure-white reflection ribbons directly beside cold graphite dark faces
 */
export function createStudioSoftboxIbl(mood: "ivory" | "noir"): THREE.DataTexture {
  const width = 1024;
  const height = 512;
  const data = new Uint16Array(width * height * 4);
  const toHalf = THREE.DataUtils.toHalfFloat;

  const isNoir = mood === "noir";

  const cards: SoftboxCard[] = isNoir
    ? [
        // 1. Tight warm museum key softbox (upper left-front) — blazing gold bevel ribbon
        makeCard(-0.72, 1.06, 0.56, 0.42, 0.24, 11.2, 1.0, 0.94, 0.85, -0.22),
        // 2. Razor-sharp high-intensity cool rim blade (right rear, controlled against comb blowout)
        makeCard(0.74, 0.52, -0.48, 0.21, 0.84, 12.2, 0.91, 0.96, 1.0, 0.08),
        // 3. Warm left-back architectural kicker
        makeCard(-0.98, 0.26, -0.94, 0.34, 0.56, 5.2, 1.0, 0.90, 0.72, 0.50),
        // 4. Ultra-narrow vertical chamfer knife-edge strip
        makeCard(0.84, 0.96, 0.36, 0.056, 0.86, 8.2, 0.98, 0.98, 1.0, 0.44),
        // 5. Crisp warm left-flank highlight blade
        makeCard(-0.96, 0.08, 0.88, 0.095, 0.46, 3.6, 1.0, 0.84, 0.65, 0.17),
        // 6. Subtle plinth-side warm bounce ribbon (controlled so lower struts never blow out)
        makeCard(0.58, -0.78, -0.08, 0.48, 0.072, 1.15, 1.0, 0.86, 0.70, 0.41),
        // 7. Crisp narrow front jewel/sapphire catchlight bar
        makeCard(-0.22, 0.28, 1.0, 0.24, 0.10, 0.88, 1.0, 0.99, 0.96, -0.34),
        // 8. Slim right-front specular glint slit (controlled to avoid 7 o'clock white-orange spot)
        makeCard(0.62, -0.52, 0.98, 0.052, 1.48, 2.25, 1.0, 0.97, 0.92, 0.22),
        // 9. Front-right cool sapphire facet catchlight
        makeCard(0.32, 0.38, 0.96, 0.082, 0.48, 2.95, 0.89, 0.96, 1.0, 0.12),
        // 10. Overhead crown separation kicker
        makeCard(-0.14, 0.52, -0.98, 0.52, 0.12, 2.85, 1.0, 0.96, 0.89, -0.26),
      ]
    : [
        // 1. Tight high-energy warm key softbox (upper left-front)
        makeCard(-0.74, 1.10, 0.54, 0.46, 0.26, 9.8, 1.0, 0.955, 0.89, -0.20),
        // 2. Blazing crisp cool-white rim softbox (right rear, balanced against comb glare)
        makeCard(0.71, 0.50, -0.50, 0.23, 0.86, 12.4, 0.92, 0.965, 1.0, 0.09),
        // 3. Warm left-rear studio card
        makeCard(-1.0, 0.25, -1.0, 0.38, 0.62, 3.8, 1.0, 0.94, 0.82, 0.52),
        // 4. Razor-thin specular edge ribbon (width 0.058 -> knife-edge highlight!)
        makeCard(0.82, 0.98, 0.38, 0.058, 0.86, 7.6, 0.98, 0.98, 1.0, 0.45),
        // 5. Left flank warm amber reflection blade
        makeCard(-1.0, 0.10, 0.90, 0.105, 0.46, 2.45, 1.0, 0.85, 0.68, 0.18),
        // 6. Narrow warm table bounce strip
        makeCard(0.60, -0.76, -0.10, 0.50, 0.078, 1.55, 1.0, 0.89, 0.76, 0.42),
        // 7. Tight front lens-side fill strip for ruby & blued-steel brilliance
        makeCard(-0.24, 0.24, 1.0, 0.30, 0.13, 0.68, 1.0, 0.99, 0.97, -0.38),
        // 8. Slender front-right vertical specular ribbon (controlled to prevent lower strut flare)
        makeCard(0.60, -0.58, 1.0, 0.054, 1.54, 2.35, 1.0, 0.98, 0.94, 0.23),
        // 9. Front-right crisp jewel catchlight strip
        makeCard(0.32, 0.35, 0.98, 0.088, 0.52, 2.35, 0.94, 0.98, 1.0, 0.10),
        // 10. Top-back crown rim strip
        makeCard(-0.15, 0.47, -1.0, 0.54, 0.13, 2.30, 1.0, 0.96, 0.90, -0.27),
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

      // Low-floor studio dome so metals show dramatic light-to-black photographic contrast
      let baseLum = isNoir
        ? 0.004 + 0.036 * Math.pow(Math.max(0, sinPhi), 0.85) + 0.011 * Math.max(0, -sinPhi)
        : 0.010 + 0.082 * Math.pow(Math.max(0, sinPhi), 0.74) + 0.026 * Math.max(0, -sinPhi);

      // Aggressive studio Negative Fill black velvet flags — essential for Swiss watch bevel contrast!
      if (dx < -0.30 && dz > 0.15 && sinPhi < 0.34) {
        baseLum *= 0.09;
      }
      if (dx > 0.16 && dz > 0.44 && sinPhi < 0.08 && sinPhi > -0.62) {
        baseLum *= 0.11;
      }
      if (dx > -0.18 && dx < 0.32 && dz < -0.25 && sinPhi < 0.25) {
        baseLum *= 0.14;
      }

      let r = baseLum * (isNoir ? 0.93 : 1.01);
      let g = baseLum * (isNoir ? 0.97 : 1.00);
      let b = baseLum * (isNoir ? 1.08 : 0.98);

      for (let i = 0; i < cards.length; i++) {
        const card = cards[i]!;
        const ndot = card.n.dot(dir);
        if (ndot <= 0) continue;
        const pu = Math.abs(dir.dot(card.u) / ndot) / card.width;
        const pv = Math.abs(dir.dot(card.v) / ndot) / card.height;
        if (pu < 1 && pv < 1) {
          // Razor-crisp rectangular studio softbox edge falloff
          const edge = Math.min(1, (1 - Math.max(pu, pv)) * 18);
          const falloff = card.power * edge * (0.96 - 0.56 * pv * pv);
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
