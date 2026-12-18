import * as THREE from "three";
import { glow, PALETTE, paint, PI, TAU, type PaintStyle, type WorldBuilder } from "../scene/builder.ts";
import type { PierDef } from "../types.ts";

export const plates = (col: number, u = 1, v = 1): PaintStyle => paint(col, 3, u, v);
export const metal = (col: number, u = 1): PaintStyle => paint(col, 19, u, 1);
export const tileRoof = (col: number, u = 6, v = 2): PaintStyle => paint(col, 4, u, v);
export const ashlar = (col: number, u = 3, v = 2): PaintStyle => paint(col, 2, u, v);
export const flagstone = (col: number, u = 4, v = 2): PaintStyle => paint(col, 5, u, v);
export const timber = (col: number = PALETTE.wood, u = 3, v = 2): PaintStyle => paint(col, 6, u, v);

/**
 * Artisanal ribbed-glass brass harbor lantern (cell 37).
 * Textured glass mullions prevent flat blown-out solid yellow globes at close range.
 */
export function ribbedLantern(b: WorldBuilder, x: number, y: number, z: number, s = 0.48): void {
  b.at(x, y, z, () => {
    b.oval(0, 0, 0, s, s * 1.18, s, paint(PALETTE.white, 37, 2, 1, 0), 12);
    for (const dir of [-1, 1]) {
      b.cyl(0, dir * s * 0.92, 0, s * 0.72, s * 0.25, PALETTE.bronze, 12);
      b.cyl(0, dir * s * 1.08, 0, s * 0.5, s * 0.16, PALETTE.rail, 10);
    }
    b.cyl(0, 0, 0, s * 1.04, s * 0.12, PALETTE.rail, 14);
    b.loop(6, (_i, u) => b.radial(s * 0.88, 0, u * TAU, () => b.cyl(0, 0, 0, s * 0.055, s * 1.82, PALETTE.rail, 5)));
  });
}

export function streetLamp(b: WorldBuilder, x: number, y: number, z: number, s = 1): void {
  b.at(x, y, z, () => {
    b.cyl(0, s * 1.9, 0, 0.08 * s, s * 3.8, PALETTE.rail, 8, 0.62);
    b.cyl(0, 0.45 * s, 0, 0.22 * s, 0.9 * s, PALETTE.night, 8, 0.62);
    for (const h of [0.14, 0.85, 3.68]) {
      b.cyl(0, h * s, 0, (h < 2 ? 0.22 : 0.15) * s, 0.1 * s, PALETTE.brass, 10);
    }
    ribbedLantern(b, 0, 4.35 * s, 0, 0.4 * s);
    b.cyl(0, 4.86 * s, 0, 0.58 * s, 0.3 * s, PALETTE.verdigris, 12, 0.28);
    b.cyl(0, 4.74 * s, 0, 0.54 * s, 0.06 * s, PALETTE.brass, 12);
    b.oval(0, 5.14 * s, 0, 0.1 * s, 0.22 * s, 0.1 * s, PALETTE.gold, 8);
  });
}

export function festoonCable(
  b: WorldBuilder,
  a: readonly [number, number, number],
  c: readonly [number, number, number],
  sag: number,
  steps = 20,
): void {
  b.cable(a, c, sag, 0.032, PALETTE.ink, steps, (x, y, z, idx) => {
    if (idx % 3 !== 0 || idx === steps) return;
    const drop = 0.26 + (idx % 2) * 0.16;
    b.cyl(x, y - drop * 0.5, z, 0.022, drop, PALETTE.ink, 5);
    b.cyl(x, y - drop, z, 0.11, 0.12, PALETTE.bronze, 7);
    b.oval(x, y - drop - 0.17, z, 0.15, 0.21, 0.15, paint(PALETTE.white, 37, 2, 1, 0), 8);
  });
}

export function chimney(b: WorldBuilder, x: number, y: number, z: number, r: number, h: number, col: number = PALETTE.bronze): void {
  b.cyl(x, y + h * 0.5, z, r, h, metal(col, 2), 12, 0.85);
  for (const m of [0.12, 0.52, 0.88]) {
    b.cyl(x, y + h * m, z, r * 1.14, r * 0.34, PALETTE.brass, 12);
  }
  b.cyl(x, y + h, z, r * 1.18, r * 0.3, PALETTE.rail, 12);
}

/**
 * Curled sculptural steam ribbon rising gracefully from chimneys (ZERO stacked spheres!).
 */
export function steamRibbon(b: WorldBuilder, x: number, y: number, z: number, scale = 5.5, yaw = 0, variant = 0): void {
  b.at(
    x,
    y,
    z,
    () => {
      b.instance(b.steamRibbonGeom(variant % 4), new THREE.Matrix4(), scale, scale * 1.25, scale, paint(PALETTE.cloudWarm, 0, 1, 1, -2));
      b.at(0.15 * scale, 0.38 * scale, 0.12 * scale, () => {
        b.instance(
          b.steamRibbonGeom((variant + 2) % 4),
          new THREE.Matrix4(),
          scale * 0.72,
          scale * 0.95,
          scale * 0.72,
          paint(0xffe6cc, 0, 1, 1, -2),
        );
      }, 1.3);
    },
    yaw,
  );
}

/**
 * Vertex-wind fluttering swallowtail pennant banner (GPU animated via style.w = -3).
 */
export function flutteringPennant(
  b: WorldBuilder,
  x: number,
  y: number,
  z: number,
  length = 4.2,
  height = 1.2,
  yaw = 0,
  tint: number = PALETTE.white,
  withMast = true,
): void {
  b.at(
    x,
    y,
    z,
    () => {
      if (withMast) {
        b.cyl(0, -height * 0.4, 0, 0.075, height * 2.2, PALETTE.bronze, 6);
        b.oval(0, height * 0.76, 0, 0.16, 0.22, 0.16, PALETTE.brass, 8);
      }
      b.instance(b.pennantGeom(), new THREE.Matrix4().setPosition(0.06, 0, 0), length, height, 1, paint(tint, 36, 1, 1, -3));
    },
    yaw,
  );
}

/**
 * Sculpted multi-lobe painterly cumulus cloud island (ZERO stacked spheres!).
 */
export function sculptedCloudBank(
  b: WorldBuilder,
  x: number,
  y: number,
  z: number,
  sx: number,
  sy: number,
  sz: number,
  yaw: number,
  variant: number,
): void {
  b.at(
    x,
    y,
    z,
    () => {
      b.instance(b.cloudBankGeom(variant % 4), new THREE.Matrix4(), sx, sy, sz, paint(PALETTE.cloudWarm, 0, 1, 1, -1));
      // Secondary overlapping sculptural shelf wing for rich Ghibli anvil silhouette
      b.at(sx * 0.58, -sy * 0.14, sz * 0.24, () => {
        b.instance(
          b.cloudBankGeom((variant + 1) % 4),
          new THREE.Matrix4(),
          sx * 0.68,
          sy * 0.72,
          sz * 0.74,
          paint(0xfff1d8, 0, 1, 1, -1),
        );
      }, 0.8);
      b.at(-sx * 0.54, -sy * 0.18, -sz * 0.2, () => {
        b.instance(
          b.cloudBankGeom((variant + 2) % 4),
          new THREE.Matrix4(),
          sx * 0.62,
          sy * 0.64,
          sz * 0.68,
          paint(0xffecd0, 0, 1, 1, -1),
        );
      }, -0.9);
    },
    yaw,
  );
}

export function spurGear(
  b: WorldBuilder,
  x: number,
  y: number,
  z: number,
  r: number,
  teeth: number,
  col: number,
  speed: number,
  ry = 0,
  rx = 0,
  phase = 0,
  spokes = true,
): void {
  b.at(
    x,
    y,
    z,
    () => {
      b.joint(
        (o, t) => {
          o.rotation.z = speed * t + phase;
        },
        () => {
          const depth = r * 0.175;
          const rim = Math.min(0.66, 0.94 - 2.08 / teeth - 0.12);
          b.instance(b.gearRimGeom(teeth, 0.66, 0.175), new THREE.Matrix4(), r, r, r, paint(col, 1, 2, 2));
          b.tor(0, 0, depth * 0.52, rim * r, 0.028 * r, PALETTE.bronze, 0, 0, 36);
          b.tor(0, 0, depth * 0.5, (rim + 0.05) * r, r * 0.011, PALETTE.brass, 0, 0, 36);
          b.tor(0, 0, -depth * 0.5, rim * r, r * 0.024, PALETTE.brass, 0, 0, 36);
          if (r > 2.2) {
            b.loop(teeth, (i, u) => {
              const a = u * TAU;
              b.at(
                0,
                0,
                0,
                () => {
                  b.disc(0.81 * r, 0, depth * 0.56, r * 0.024, depth * 0.14, PALETTE.bronze, 6);
                  b.disc(0.81 * r, 0, depth * 0.64, r * 0.015, depth * 0.06, i % 2 === 0 ? PALETTE.brass : PALETTE.cream, 6);
                },
                0,
                0,
                a,
              );
            });
          }
          if (spokes) {
            const spokeCount = teeth > 18 ? 8 : 6;
            b.loop(spokeCount, (_i, u) => {
              b.at(
                0,
                0,
                0,
                () => {
                  b.box(0, r * 0.44, 0, r * 0.125, r * 0.54, depth * 0.82, paint(col, 20));
                  b.box(0, r * 0.45, depth * 0.39, r * 0.048, r * 0.44, depth * 0.14, PALETTE.bronze);
                  b.disc(0, r * 0.66, 0, r * 0.088, depth * 0.92, col, 8);
                  b.disc(0, r * 0.66, depth * 0.48, r * 0.032, depth * 0.14, PALETTE.cream, 6);
                },
                0,
                0,
                -u * TAU,
              );
            });
            b.disc(0, 0, 0, r * 0.28, depth * 1.42, col, 20);
            b.disc(0, 0, depth * 0.72, r * 0.23, depth * 0.18, metal(PALETTE.brass), 20);
            b.disc(0, 0, 0, r * 0.16, depth * 2.1, metal(PALETTE.steel), 14);
            b.disc(0, 0, depth * 1.12, r * 0.11, depth * 0.22, PALETTE.bronze, 8);
          }
        },
      );
    },
    ry,
    rx,
  );
}

export function clockDial(b: WorldBuilder, r: number): void {
  b.tor(0, 0, -0.1, r * 1.04, r * 0.075, PALETTE.bronze, 0, 0, 44);
  b.tor(0, 0, 0.28, r * 1.05, r * 0.022, PALETTE.brass, 0, 0, 44);
  b.loop(12, (_i, u) => {
    const x = Math.cos(u * TAU) * r * 1.0;
    const y = Math.sin(u * TAU) * r * 1.0;
    b.disc(x, y, 0.24, r * 0.03, r * 0.05, PALETTE.bronze, 8);
    b.disc(x, y, 0.28, r * 0.018, 0.05, glow(PALETTE.warmGlow, 0.9), 6);
  });
  b.disc(0, 0, 0, r, 0.34, PALETTE.bronze, 36);
  b.tor(0, 0, 0.18, r, 0.055 * r, PALETTE.brass, 0, 0, 36);
  b.card(0, 0, 0.19, r * 2, r * 2, paint(PALETTE.white, 18, 1, 1, 0.28));
  for (let i = 0; i < 2; i++) {
    b.at(0, 0, 0.24 + i * 0.06, () => {
      b.joint(
        (o, t) => {
          o.rotation.z = i === 1 ? PI / 3 - (t * TAU) / 900 : (-11 * PI) / 36 - (t * TAU) / 10800;
        },
        () => {
          const len = r * (i === 1 ? 0.84 : 0.62);
          b.box(0, len * 0.38, 0, r * (i === 1 ? 0.038 : 0.062), len, 0.05, PALETTE.ink);
          b.box(0, len * 0.8, 0, 0.09 * r, 0.09 * r, 0.07, PALETTE.ink, 0, 0, PI * 0.25);
        },
      );
    });
  }
  b.disc(0, 0, 0.35, r * 0.08, 0.14, PALETTE.brass, 10);
}

export function awning(b: WorldBuilder, w: number, y: number, z: number, depth: number, col: number): void {
  const stripe = col === PALETTE.terracotta ? paint(PALETTE.white, 21, Math.max(1, Math.round(w / 1.5)), 1) : paint(col, 22, 2, 1);
  b.box(0, y, z + depth * 0.5, w, 0.12, depth * 1.08, stripe, 0.36);
  b.box(0, y - depth * 0.18 - 0.14, z + depth, w, 0.26, 0.11, stripe);
  for (const s of [-1, 1]) {
    b.beam([s * w * 0.45, y - 0.82, z], [s * w * 0.45, y - 0.15, z + depth * 0.9], 0.038, PALETTE.rail);
  }
}

export function botanicalPlanter(b: WorldBuilder, x: number, y: number, z: number, s = 1): void {
  b.at(x, y, z, () => {
    b.cyl(0, 0.32 * s, 0, 0.36 * s, 0.64 * s, PALETTE.copper, 10, 1.28);
    b.cyl(0, 0.6 * s, 0, 0.5 * s, 0.14 * s, PALETTE.bronze, 10);
    // Lush painted foliage crown with warm blossom accents
    b.oval(0, 1.05 * s, 0, 0.52 * s, 0.68 * s, 0.52 * s, PALETTE.foliage, 10);
    b.oval(0.28 * s, 0.96 * s, 0.2 * s, 0.34 * s, 0.42 * s, 0.34 * s, PALETTE.olive, 8);
    b.oval(-0.26 * s, 0.94 * s, -0.18 * s, 0.32 * s, 0.38 * s, 0.32 * s, PALETTE.sage, 8);
    b.oval(0.18 * s, 1.38 * s, -0.1 * s, 0.14 * s, 0.12 * s, 0.14 * s, PALETTE.terracotta, 6);
    b.oval(-0.18 * s, 1.28 * s, 0.22 * s, 0.13 * s, 0.11 * s, 0.13 * s, PALETTE.gold, 6);
  });
}

export function cypressTree(b: WorldBuilder, x: number, y: number, z: number, h = 5.4): void {
  b.at(x, y, z, () => {
    b.cyl(0, 0.42, 0, 0.55, 0.84, ashlar(PALETTE.limestone, 2, 1), 8, 1.15);
    b.cyl(0, 0.86, 0, 0.66, 0.14, PALETTE.sandstone, 8);
    b.cyl(0, h * 0.25 + 0.6, 0, 0.18, h * 0.4, PALETTE.wood, 6);
    b.oval(0, h * 0.52 + 0.6, 0, 0.92, h * 0.44, 0.92, PALETTE.foliage, 10);
    b.oval(0.18, h * 0.72 + 0.6, 0.14, 0.58, h * 0.3, 0.58, PALETTE.olive, 9);
    b.oval(-0.1, h * 0.88 + 0.6, -0.08, 0.32, h * 0.18, 0.32, PALETTE.sage, 8);
  });
}

export function marketShop(
  b: WorldBuilder,
  w: number,
  h: number,
  d: number,
  wallCol: number,
  emblemIdx: number,
  roofCol: number = PALETTE.terracotta,
): void {
  b.box(0, h * 0.5, 0, w, h, d, ashlar(wallCol, 2, 2));
  b.box(0, h + 0.08, 0, w + 0.42, 0.18, d + 0.36, PALETTE.bronze);

  // Pitched terracotta shingle gable roof
  const pitch = 0.54;
  const hh = w * 0.14;
  for (const s of [-1, 1]) {
    b.box(s * w * 0.255, h + 0.2 + hh, 0, w * 0.64, 0.17, d + 0.58, tileRoof(s > 0 ? roofCol : PALETTE.ruby, 2, 1), 0, 0, -s * pitch);
  }
  b.instance(b.gableGeom(), b.matrix(0, h + 0.1, 0), w, w * 0.31, d, plates(wallCol));
  b.disc(0, h + w * 0.13, d * 0.5 + 0.03, w * 0.08, 0.1, PALETTE.bronze, 14);
  b.disc(0, h + w * 0.13, d * 0.5 + 0.09, w * 0.056, 0.055, glow(PALETTE.amber, 0.8), 12);
  b.box(0, h + 0.15 + w * 0.3, 0, 0.18, 0.18, d + 0.7, PALETTE.brass);

  // Corner pilasters & glowing bay storefront windows
  for (const s of [-1, 1]) {
    b.box(s * w * 0.46, h * 0.5, d * 0.5, 0.16, h, 0.26, PALETTE.bronze);
    b.box(s * w * 0.5, h * 0.52, 0, 0.14, h * 0.72, d * 0.65, paint(PALETTE.limestone, 9, 2, 1));
  }
  b.box(0, h * 0.41, d * 0.5, w * 0.84, h * 0.78, 0.16, paint(PALETTE.limestone, 15, 2, 1));

  // Pure-heraldic icon guild medallion sign (atlas 24..31 — zero CJK / French!)
  b.box(0, h * 0.88, d * 0.5 + 0.15, w * 0.78, h * 0.28, 0.22, PALETTE.bronze);
  b.card(0, h * 0.88, d * 0.5 + 0.27, w * 0.76, h * 0.26, paint(PALETTE.white, 24 + (emblemIdx % 8), 1, 1, 0.14));

  awning(b, w + 0.12, h * 0.71, d * 0.5, 1.32, emblemIdx % 2 === 0 ? PALETTE.terracotta : PALETTE.verdigris);
}

export function skyBridge(
  b: WorldBuilder,
  x1: number,
  z1: number,
  x2: number,
  z2: number,
  y: number,
  w: number,
  col: number,
  withLamps = true,
): void {
  const len = Math.hypot(x2 - x1, z2 - z1);
  const yaw = Math.atan2(z1 - z2, x2 - x1);
  b.at(
    (x1 + x2) * 0.5,
    y,
    (z1 + z2) * 0.5,
    () => {
      b.box(0, -0.32, 0, len, 0.62, w, plates(col, Math.max(2, Math.round(len / 3)), 1));
      b.box(0, -0.01, 0, len, 0.08, w - 0.14, flagstone(PALETTE.sandstone, Math.max(2, Math.round(len / 4)), 1));
      const spans = Math.max(3, Math.ceil(len / 4.2));
      const seg = len / spans;
      for (const s of [-1, 1]) {
        const z = s * w * 0.49;
        b.box(0, -1.9, z, len, 0.2, 0.22, PALETTE.rail);
        b.box(0, -0.46, z, len, 0.26, 0.24, PALETTE.brass);
        b.card(0, 0.54, z, len, 1.04, paint(PALETTE.white, 16, Math.max(2, Math.round(len * 0.45)), 1));
        b.box(0, 1.06, z, len, 0.08, 0.08, PALETTE.bronze);
        b.loop(spans, (j) => {
          const x = seg * j - len * 0.5;
          b.beam([x, -0.46, z], [x + seg, -1.9, z], 0.09, PALETTE.steel, 0.13);
          b.box(x, -0.48, z, 0.14, 3.0, 0.16, PALETTE.rail);
          if (withLamps && j > 0 && j % 3 === 1) {
            streetLamp(b, x, 0, z, 0.72);
          }
        });
      }
    },
    yaw,
  );
}

/**
 * Hero Sky-Market Delivery Pier deck with inlaid brass compass medallion, mooring bollards,
 * striped courier kiosk, fluttering pennants & hanging lantern arch.
 */
export function deliveryPierDeck(b: WorldBuilder, pier: PierDef, emblemIdx: number): void {
  const r = pier.radius * 0.68;
  b.at(
    pier.x,
    pier.y,
    pier.z,
    () => {
      // Main octagonal masonry & cedar timber landing quay
      b.cyl(0, -0.65, 0, r + 0.6, 1.3, ashlar(PALETTE.limestone, 6, 1), 8);
      b.cyl(0, 0.04, 0, r - 0.15, 0.14, timber(PALETTE.sandstone, 4, 4), 8);
      b.tor(0, 0.14, 0, r * 0.72, 0.18, PALETTE.brass, PI * 0.5, 0, 32);
      b.tor(0, 0.14, 0, r * 0.44, 0.12, PALETTE.terracotta, PI * 0.5, 0, 28);
      // Center inlaid brass bullseye target disc
      b.cyl(0, 0.1, 0, r * 0.4, 0.1, paint(PALETTE.white, 18, 1, 1, 0.22), 24);
      // Tapered iron & brass keel undercarriage
      b.cyl(0, -2.9, 0, r * 0.45, 3.4, plates(PALETTE.verdigris, 6, 2), 8, 1.85);
      b.cyl(0, -4.9, 0, r * 0.18, 2.2, metal(PALETTE.bronze), 8, 2.2);
      b.oval(0, -6.1, 0, 0.55, 0.75, 0.55, paint(PALETTE.white, 37, 2, 1, 0), 8);

      // Perimeter mooring bollards, lanterns, fluttering pennants & cargo crates
      b.loop(6, (i, u) => {
        const a = u * TAU + PI / 6;
        b.radial(r * 0.92, 0.1, a, () => {
          b.cyl(0, 0.55, 0, 0.24, 1.1, PALETTE.bronze, 8);
          b.cyl(0, 1.12, 0, 0.3, 0.14, PALETTE.brass, 8);
          if (i % 2 === 0) {
            streetLamp(b, 0, 0, -0.35, 0.88);
          } else {
            flutteringPennant(b, 0, 3.4, 0, 3.4, 1.0, a + 0.5, i === 1 ? PALETTE.gold : PALETTE.white, true);
          }
        });
      });

      // Small courier kiosk & mail crates on the back edge of the pier (leaves front clear for drops!)
      b.at(0, 0.08, -r * 0.76, () => {
        marketShop(b, 4.4, 3.2, 2.6, PALETTE.cream, emblemIdx, PALETTE.terracotta);
        b.box(-2.9, 0.46, 0.9, 0.92, 0.92, 0.92, paint(PALETTE.white, 34, 1, 1));
        b.box(-2.2, 0.42, 1.4, 0.82, 0.82, 0.82, paint(PALETTE.white, 34, 1, 1), 0, 0.45);
        botanicalPlanter(b, 2.9, 0, 0.95, 1.05);
      });
    },
    pier.yaw,
  );
}

/**
 * Cruising background cargo airship patrolling high scenic skyport lanes.
 */
export function cargoAirship(
  b: WorldBuilder,
  scale: number,
  hullCol: number,
  accentCol: number,
  route: (t: number) => THREE.Vector3,
  seed: number,
): void {
  b.joint(
    (o, t) => {
      const cur = route(t);
      const ahead = route(t + 0.3);
      const d = ahead.clone().sub(cur);
      o.position.copy(cur);
      o.position.y += scale * 0.24 * Math.sin(t * 0.85 + seed);
      o.rotation.order = "YXZ";
      o.rotation.set(
        0.045 * Math.sin(seed + t * 0.48),
        -Math.atan2(d.z, d.x),
        Math.atan2(d.y, Math.hypot(d.x, d.z)) * 0.55 + 0.025 * Math.sin(t * 0.76),
      );
      o.scale.setScalar(scale);
    },
    () => {
      const profile: ReadonlyArray<readonly [number, number]> = [
        [-4.5, 0.22],
        [-4.1, 0.82],
        [-3.4, 1.44],
        [-2.2, 1.98],
        [-0.7, 2.26],
        [0.9, 2.24],
        [2.3, 1.92],
        [3.4, 1.38],
        [4.15, 0.75],
        [4.55, 0.16],
      ];
      for (let i = 0; i < profile.length - 1; i++) {
        const [x0, r0] = profile[i]!;
        const [x1, r1] = profile[i + 1]!;
        const bandCol = i === 2 || i === 6 ? accentCol : hullCol;
        b.cyl((x0 + x1) * 0.5, 0, 0, r0, x1 - x0 + 0.02, paint(bandCol, 22, 6, 1), 24, r1 / r0, 0, 0, -PI * 0.5);
        if (i !== 4) b.tor(x0, 0, 0, r0 + 0.01, i % 3 === 0 ? 0.045 : 0.024, PALETTE.bronze, 0, PI * 0.5, 24);
      }
      // Tail fins & rigging
      for (const s of [-1, 1]) {
        b.oval(-3.75, s * 1.18, 0, 1.05, 0.96, 0.11, accentCol, 10);
        b.oval(-3.78, -0.22, s * 1.24, 1.08, 0.1, 1.05, hullCol, 10);
        b.beam([1.6, -0.4, s * 1.75], [1.1, -3.3, s * 0.48], 0.04, PALETTE.rail);
        b.beam([-1.6, -0.4, s * 1.75], [-1.1, -3.3, s * 0.48], 0.04, PALETTE.rail);
        // Side emblem medallion
        b.tor(0.2, 0, s * 2.26, 0.58, 0.05, PALETTE.brass, 0, 0, 16);
        b.disc(0.2, 0, s * 2.25, 0.54, 0.14, accentCol, 18);
      }
      b.cyl(4.6, 0, 0, 0.24, 0.36, PALETTE.brass, 10, 0.16, 0, 0, -PI * 0.5);
      // Gondola cabin
      b.oval(0, -3.88, 0, 2.25, 0.52, 0.78, metal(PALETTE.bronze), 16);
      b.box(0.2, -3.32, 0, 2.75, 0.84, 1.12, paint(PALETTE.cream, 14, 4, 1));
      b.box(0.2, -2.86, 0, 3.12, 0.16, 1.36, PALETTE.terracotta);
      b.oval(1.98, -3.6, 0, 0.18, 0.18, 0.18, paint(PALETTE.white, 37, 2, 1, 0), 8);
      // Spinning stern propeller
      b.at(-2.45, -3.82, 0, () => {
        b.joint(
          (o, t) => {
            o.rotation.x = t * 9.5;
          },
          () => {
            b.cyl(0, 0, 0, 0.16, 0.7, PALETTE.brass, 10, 1, 0, 0, PI * 0.5);
            for (let k = 0; k < 3; k++) {
              b.at(0, 0, 0, () => b.oval(-0.22, 0.62, 0, 0.09, 0.64, 0.14, PALETTE.wood, 8), 0, (TAU * k) / 3);
            }
          },
        );
      });
    },
  );
}

/**
 * Stylized graphic-novel coastal sky-swift with articulated flapping wings.
 */
export function soaringBird(
  b: WorldBuilder,
  cx: number,
  cy: number,
  cz: number,
  orbitR: number,
  speed: number,
  phase: number,
): void {
  b.joint(
    (o, t) => {
      const a = t * speed + phase;
      o.position.set(
        cx + Math.cos(a) * orbitR,
        cy + Math.sin(a * 2.1 + phase) * 2.6,
        cz + Math.sin(a) * orbitR,
      );
      o.rotation.set(0, -a, Math.sin(a) * 0.18);
    },
    () => {
      b.oval(0, 0, 0, 0.24, 0.2, 0.68, PALETTE.cream, 8);
      b.oval(0, 0.04, 0.66, 0.08, 0.07, 0.26, PALETTE.brass, 6);
      for (const side of [-1, 1]) {
        b.at(side * 0.18, 0.04, 0.06, () => {
          b.joint(
            (o, t) => {
              const flap = Math.sin(t * 7.2 + phase * 3.1) * 0.55;
              o.rotation.z = side * (0.12 + flap);
            },
            () => {
              b.box(side * 0.58, 0, 0, 1.15, 0.05, 0.34, PALETTE.white, 0, -side * 0.14);
              b.box(side * 1.12, -0.02, -0.08, 0.45, 0.04, 0.22, PALETTE.terracotta, 0, -side * 0.28);
            },
          );
        });
      }
    },
  );
}

export function tetheredAerostat(b: WorldBuilder, x: number, y: number, z: number, s: number, col: number, seed: number): void {
  b.at(x, y, z, () => {
    b.joint(
      (o, t) => {
        o.position.set(1.6 * Math.sin(seed + t * 0.24), 0.95 * Math.cos(seed + t * 0.32), 1.3 * Math.sin(seed + t * 0.18));
        o.rotation.z = 0.08 * Math.sin(t * 0.44 + seed);
        o.rotation.y = t * 0.06 + seed;
        o.scale.setScalar(s);
      },
      () => {
        b.oval(0, 0, 0, 1.55, 1.7, 1.55, paint(col, 22, 5, 1), 18);
        b.cyl(0, -1.55, 0, 0.5, 1.35, paint(col, 22, 5, 1), 16, 2.7);
        b.cyl(0, 0.08, 0, 1.58, 0.42, metal(PALETTE.cream, 3), 18);
        b.tor(0, 0.36, 0, 1.52, 0.05, PALETTE.brass, PI * 0.5, 0, 20);
        b.oval(0, -2.4, 0, 0.18, 0.26, 0.18, paint(PALETTE.white, 37, 2, 1, 0), 8);
        b.cyl(0, -3.45, 0, 0.44, 0.6, timber(), 8, 1.18);
      },
    );
  });
}

/**
 * Riveted steel truss, bronze boiler-drum & brass steam-pipe floating island undercarriage
 * (eliminates bare floating brick undersides everywhere!).
 */
export function keelUndercarriage(b: WorldBuilder, x: number, y: number, z: number, r: number, trimCol: number): void {
  b.at(x, y, z, () => {
    b.cyl(0, -r * 0.48, 0, r * 0.62, r * 0.95, plates(trimCol, 8, 2), 16, 1.48);
    b.cyl(0, -r * 0.95, 0, r * 0.72, 0.42, PALETTE.bronze, 16);
    b.tor(0, -r * 1.24, 0, r * 0.52, 0.16, PALETTE.brass, PI * 0.5, 0, 18);
    b.cyl(0, -r * 1.52, 0, r * 0.22, r * 1.15, metal(PALETTE.steel, 2), 12, 2.3);
    b.loop(6, (_i, u) => {
      b.radial(r * 0.58, 0, u * TAU, () => {
        b.cyl(0, -r * 0.68, 0, 0.22, r * 1.38, metal(PALETTE.copper), 8);
        b.beam([0, -r * 1.1, 0], [0, -0.1, r * 0.42], 0.14, PALETTE.rail);
        b.cyl(0, -r * 1.38, 0, 0.3, 0.2, PALETTE.brass, 8);
      });
    });
    ribbedLantern(b, 0, -r * 2.18, 0, Math.min(0.68, r * 0.14));
  });
}

/**
 * Monumental Franco-Belgian riveted masonry & iron viaduct arch studded with
 * deep reflective peacock-blue nautical glass portholes (atlas cell 38) — ZERO flat yellow discs!
 */
export function viaductArch(
  b: WorldBuilder,
  x: number,
  y: number,
  z: number,
  R: number,
  depth: number,
  thick: number,
  stoneCol: number,
  yaw = 0,
  rich = true,
): void {
  b.at(
    x,
    y,
    z,
    () => {
      const segs = rich ? 36 : 24;
      const da = PI / segs;
      const segW = 2 * R * Math.tan(da * 0.5);
      for (let i = 0; i < segs; i++) {
        const a = (i + 0.5) * da;
        const px = -R * Math.cos(a);
        const py = R * Math.sin(a) * 1.05;
        b.at(
          px,
          py,
          0,
          () => {
            b.box(0, 0, 0, segW * (1 + (0.52 * thick) / R), thick, depth, ashlar(stoneCol, 2, 1));
            for (const s of [-1, 1]) {
              b.at(
                0,
                0,
                (depth * 0.5 + 0.05) * s,
                () => {
                  b.box(0, thick * 0.45, 0, segW * 1.12, 0.26, 0.36, PALETTE.bronze);
                  b.box(0, -thick * 0.45, 0, segW * 1.12, 0.26, 0.36, PALETTE.bronze);
                  b.box(0, thick * 0.29, 0.07, segW * 1.08, 0.1, 0.14, PALETTE.brass);
                  b.box(0, -thick * 0.29, 0.07, segW * 1.08, 0.1, 0.14, PALETTE.brass);
                  // Deep peacock-blue reflective glass porthole + riveted brass ring (cell 38)
                  if (i % 2 === 1) {
                    const pr = thick * 0.22;
                    b.disc(0, 0, 0.1, pr * 1.18, 0.22, PALETTE.bronze, 16);
                    b.card(0, 0, 0.23, pr * 2.15, pr * 2.15, paint(PALETTE.white, 38, 1, 1, 0));
                    b.tor(0, 0, 0.24, pr * 1.02, 0.07, PALETTE.brass, 0, 0, 16);
                  }
                  if (i >= 3 && i < segs - 3) {
                    b.card(0, thick * 0.5 + 0.56, -0.18, segW * 1.08, 1.12, paint(PALETTE.white, 16, 1, 1));
                    b.box(0, thick * 0.5 + 1.12, -0.18, segW * 1.1, 0.1, 0.12, PALETTE.brass);
                  }
                },
                s > 0 ? 0 : PI,
              );
            }
            // Underside riveted ribs + iron cross bracing + hanging wrought-iron caged lanterns
            b.box(0, -thick * 0.5 - 0.12, 0, 0.24, 0.28, depth, PALETTE.bronze);
            if (rich) {
              b.beam([-segW * 0.48, -thick * 0.5 - 0.1, depth * 0.36], [segW * 0.48, -thick * 0.5 - 0.1, -depth * 0.36], 0.08, PALETTE.brass);
              if (i % 6 === 3 && i > 4 && i < segs - 4) {
                b.cyl(0, -thick * 0.5 - 0.65, 0, 0.075, 1.1, PALETTE.rail, 6);
                ribbedLantern(b, 0, -thick * 0.5 - 1.45, 0, 0.48);
              }
            }
          },
          0,
          0,
          PI * 0.5 - a,
        );
      }

      // Keystone brass heraldic medallion (replaces blown-out flat yellow disc!)
      b.box(0, R * 1.05 + 0.2, 0, 3.8, 4.8, depth + 0.85, ashlar(PALETTE.sandstone, 2, 2));
      for (const s of [-1, 1]) {
        b.disc(0, R * 1.05 + 0.3, (depth * 0.5 + 0.48) * s, 1.65, 0.26, PALETTE.bronze, 18);
        b.card(0, R * 1.05 + 0.3, (depth * 0.5 + 0.64) * s, 2.8, 2.8, paint(PALETTE.white, 38, 1, 1, 0), 0, s > 0 ? 0 : PI);
        b.tor(0, R * 1.05 + 0.3, (depth * 0.5 + 0.63) * s, 1.42, 0.12, PALETTE.brass, 0, 0, 20);
      }
      if (rich) {
        // Grand wrought-iron hanging lantern beneath keystone crown
        b.cyl(0, R * 1.05 - 2.9, 0, 0.14, 2.5, PALETTE.rail, 8);
        ribbedLantern(b, 0, R * 1.05 - 4.75, 0, 1.15);
        b.cyl(0, R * 1.05 - 3.6, 0, 1.65, 0.52, metal(PALETTE.bronze), 18, 0.48);
      }
    },
    yaw,
  );
}

/**
 * Rich multi-tiered harbor tower with cantilevered iron filigree ring galleries,
 * external copper pipes, deep arched windows, verdigris/terracotta/Prussian-blue domes & keel base.
 */
export function harborTower(
  b: WorldBuilder,
  x: number,
  z: number,
  r: number,
  topY: number,
  baseY: number,
  wallCol: number,
  trimCol: number,
  roofCol: number,
  style: "domed" | "spired" | "gabled" = "domed",
  rich = true,
): void {
  b.at(x, 0, z, () => {
    const totalH = topY - baseY;
    const floors = Math.max(3, Math.round(totalH / 5.2));
    const fh = totalH / floors;
    let prevR = r;
    const segs = style === "gabled" ? 4 : rich ? 20 : 12;

    for (let i = 0; i < floors; i++) {
      const y = baseY + i * fh;
      const k = i / floors;
      const tierR = r * (k < 0.22 ? 0.86 : k < 0.5 ? 1.0 : k < 0.78 ? 0.92 : 0.82);
      const col = i % 3 === 1 ? trimCol : wallCol;
      const paneCell = b.pick([8, 9, 9, 10, 11, 12, 13, 14]);
      const winCount = Math.max(5, Math.round((TAU * tierR) / 2.8));

      b.cyl(0, y + fh * 0.5, 0, tierR, fh + 0.04, i % 2 === 0 ? ashlar(col, Math.max(3, Math.round(tierR * 1.2)), 1) : plates(col, Math.max(3, Math.round(tierR * 1.2)), 1), segs);
      b.sleeve(tierR + 0.06, y + fh * 0.5, fh * 0.76, paint(col, paneCell, winCount, 1), segs);
      b.cyl(0, y + 0.2, 0, tierR + 0.28, 0.24, PALETTE.bronze, segs);

      // Cantilevered filigree gallery balcony every 3 floors or setback!
      if (i > 0 && (i % 3 === 1 || Math.abs(tierR - prevR) > 0.25)) {
        const gR = Math.max(tierR, prevR) + (rich ? 1.2 : 0.75);
        b.cyl(0, y - 0.24, 0, gR, 0.52, paint(trimCol, 7, Math.max(4, Math.round(gR * 1.4)), 1), segs);
        b.sleeve(gR - 0.08, y + 0.56, 1.0, paint(PALETTE.white, 16, Math.max(6, Math.round(gR * PI)), 1), segs);
        b.tor(0, y + 1.08, 0, gR - 0.08, 0.08, PALETTE.brass, PI * 0.5, 0, 24);
        if (rich && y > -6) {
          b.loop(6, (_j, u) =>
            b.radial(tierR, y, u * TAU, () => {
              b.beam([0, -2.0, -0.1], [0, -0.25, gR - tierR - 0.1], 0.12, PALETTE.rail);
            }),
          );
        }
      }
      prevR = tierR;
    }

    // External vertical copper steam-pipes with brass collars
    if (rich) {
      b.loop(3, (k, u) => {
        b.radial(r + 0.45, baseY + 6, u * TAU + 0.4, () => {
          const ph = Math.max(8, totalH * 0.65 - k * 3);
          b.cyl(0, ph * 0.5, 0, 0.26, ph, metal(k % 2 === 0 ? PALETTE.copper : PALETTE.bronze), 8);
          for (let py = 2; py < ph; py += 4.5) b.cyl(0, py, 0, 0.34, 0.2, PALETTE.brass, 8);
        });
      });
    }

    // Distinct Crown Silhouette (ribbed dome / steep needle spire / pitched terracotta gable!)
    const crownR = prevR * 0.96;
    b.cyl(0, topY + 0.2, 0, crownR + 0.55, 0.55, PALETTE.bronze, segs);
    if (style === "domed") {
      b.oval(0, topY + crownR * 0.46, 0, crownR * 1.02, crownR * 0.88, crownR * 1.02, metal(roofCol, 8), 16);
      b.tor(0, topY + crownR * 0.2, 0, crownR * 0.99, 0.14, PALETTE.brass, PI * 0.5, 0, 24);
      b.cyl(0, topY + crownR * 1.12, 0, crownR * 0.26, 2.4, PALETTE.cream, 10);
      b.cyl(0, topY + crownR * 1.48, 0, crownR * 0.32, 1.8, metal(PALETTE.brass, 3), 10, 0.15);
      b.cyl(0, topY + crownR * 1.82, 0, 0.14, 3.6, PALETTE.bronze, 6);
    } else if (style === "spired") {
      b.cyl(0, topY + crownR * 0.9, 0, crownR * 1.08, crownR * 1.85, tileRoof(roofCol, 6, 2), 10, 0.12);
      b.cyl(0, topY + crownR * 2.1, 0, 0.18, 4.2, PALETTE.brass, 6);
      b.oval(0, topY + crownR * 2.35, 0, 0.42, 0.62, 0.42, paint(PALETTE.white, 37, 2, 1, 0), 8);
    } else {
      for (const s of [-1, 1]) {
        b.box(s * crownR * 0.42, topY + crownR * 0.55, 0, crownR * 1.25, 0.45, crownR * 1.7, tileRoof(roofCol, 4, 2), 0, 0, -s * 0.72);
      }
      b.instance(b.gableGeom(), b.matrix(0, topY + 0.3, 0), crownR * 1.45, crownR * 0.95, crownR * 1.5, ashlar(PALETTE.cream, 2, 2));
      b.box(0, topY + crownR * 1.22, 0, 0.42, 0.42, crownR * 1.8, PALETTE.brass);
    }

    // Intricate riveted steel/copper keel undercarriage (zero flat bottoms!)
    keelUndercarriage(b, 0, baseY, 0, r * 0.85, trimCol);
  });
}

/**
 * Animated Crimson & Brass Elevated Skyport Mail-Tram gliding across the Grand Sun-Arch Promenade!
 */
export function skyportTram(b: WorldBuilder, cx: number, y: number, z: number, span: number): void {
  const omega = 0.24;
  // Brass rails
  for (const rz of [-0.95, 0.95]) {
    b.box(cx, y + 0.05, z + rz, span * 2 + 6, 0.08, 0.14, PALETTE.steel);
  }
  b.at(cx, y, z, () => {
    b.joint(
      (o, t) => {
        o.position.set(Math.sin(t * omega + 0.35) * span, 0.03 * Math.sin(t * 9), 0);
        o.rotation.z = 0.008 * Math.sin(t * 7);
      },
      () => {
        b.box(0, 0.72, 0, 5.4, 0.36, 2.08, plates(PALETTE.ruby, 4));
        b.box(0, 1.38, 0, 4.9, 0.94, 1.9, paint(PALETTE.terracotta, 3, 5));
        b.box(0, 2.22, 0, 4.82, 1.18, 1.86, paint(PALETTE.gold, 13, 6));
        b.box(0, 2.86, 0, 5.36, 0.18, 2.22, PALETTE.bronze);
        b.oval(0, 2.98, 0, 2.58, 0.24, 1.08, paint(PALETTE.ruby, 22, 5), 14);
        // Brass headlamps, parcel luggage rack & side trim
        b.box(0, 3.24, 0, 2.4, 0.45, 1.08, paint(PALETTE.white, 34, 2, 1));
        for (const s of [-1, 1]) {
          b.box(0, 1.5, s * 0.98, 5.0, 0.08, 0.08, PALETTE.brass);
          b.box(0, 2.66, s * 0.96, 4.9, 0.1, 0.1, PALETTE.brass);
          b.oval(s * 2.54, 1.38, 0, 0.18, 0.22, 0.22, paint(PALETTE.white, 37, 2, 1, 0), 8);
          for (const wx of [-1.7, 1.7]) {
            b.at(wx, 0.46, s * 0.98, () => {
              b.joint(
                (o, t) => {
                  o.rotation.z = (-span * Math.sin(t * omega + 0.35)) / 0.46;
                },
                () => {
                  b.disc(0, 0, 0, 0.46, 0.24, PALETTE.rail, 12);
                  b.disc(0, 0, s * 0.14, 0.28, 0.06, PALETTE.brass, 10);
                },
              );
            });
          }
        }
      },
    );
  });
}

/**
 * Illustrated strolling skyport townsfolk walking lively loops across promenades & sky-markets!
 */
export function strollingTownsfolk(
  b: WorldBuilder,
  x: number,
  y: number,
  z: number,
  walkLen: number,
  phase: number,
  speed: number,
  yaw = 0,
): void {
  const coat = b.pick([PALETTE.verdigris, PALETTE.terracotta, PALETTE.cerulean, PALETTE.brass, PALETTE.ruby, PALETTE.marine]);
  const hat = b.pick([PALETTE.night, PALETTE.bronze, PALETTE.cream, PALETTE.terracotta]);
  const skin = b.pick([0xe8a878, 0xd48e5e, 0xf2bf94, 0xa8643f]);
  const turn = 0.65;
  const loopLen = 2 * walkLen + TAU * turn;

  b.at(
    x,
    y,
    z,
    () => {
      b.joint(
        (o, t) => {
          const dist = (t * speed + phase * loopLen) % loopLen;
          const half = loopLen * 0.5;
          const side = dist > half ? -1 : 1;
          const m = dist % half;
          const a = Math.max(0, (m - walkLen) / turn);
          o.position.set(
            side * (Math.min(m, walkLen) - walkLen * 0.5 + turn * Math.sin(a)),
            Math.abs(Math.sin(t * speed * 5.2 + phase * 11)) * 0.07,
            side * turn * Math.cos(a),
          );
          o.rotation.y = (side === 1 ? 0 : PI) + a;
        },
        () => {
          // Coat torso, scarf collar, head, hat & legs
          b.cyl(0, 0.5, 0, 0.15, 0.72, PALETTE.rail, 7);
          b.cyl(0, 1.02, 0, 0.21, 0.68, coat, 8, 1.18);
          b.cyl(0, 1.38, 0, 0.14, 0.12, PALETTE.cream, 7);
          b.oval(0.02, 1.56, 0, 0.16, 0.19, 0.16, skin, 8);
          b.cyl(0.02, 1.71, 0, 0.23, 0.04, hat, 8);
          b.cyl(0, 1.79, 0, 0.16, 0.14, hat, 8, 0.85);
        },
      );
    },
    yaw,
  );
}
