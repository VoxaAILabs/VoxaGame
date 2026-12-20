import * as THREE from "three";
import { glow, PALETTE, paint, PI, TAU, type PaintStyle, type WorldBuilder } from "../scene/builder.ts";
import type { PierDef } from "../types.ts";
import type { WorldCollisionSystem } from "./collision.ts";

export const plates = (col: number, u = 1, v = 1): PaintStyle => paint(col, 3, u, v);
export const metal = (col: number, u = 1): PaintStyle => paint(col, 19, u, 1);
export const domeCopper = (col: number, u = 10, v = 1): PaintStyle => paint(col, 40, u, v);
export const tileRoof = (col: number, u = 6, v = 2): PaintStyle => paint(col, 4, u, v);
export const ashlar = (col: number, u = 3, v = 2): PaintStyle => paint(col, 2, u, v);
export const weatheredStone = (col: number, u = 2, v = 2): PaintStyle => paint(col, 41, u, v);
export const flagstone = (col: number, u = 4, v = 2): PaintStyle => paint(col, 5, u, v);
export const timber = (col: number = PALETTE.wood, u = 3, v = 2): PaintStyle => paint(col, 6, u, v);

/**
 * Balanced painterly graphic-novel window distribution:
 * ~60% deep peacock-blue/slate reflective glass (8, 9, 11, 12),
 * ~40% lively warm honey-amber mullioned casements (10, 13, 14) & split panes (15).
 */
export const WINDOW_RESTRAINED: readonly number[] = [8, 9, 11, 12, 8, 11, 10, 13, 14, 15];
export const WINDOW_ARCHED_RESTRAINED: readonly number[] = [8, 9, 11, 8, 10, 10];
export const WINDOW_CASEMENT_RESTRAINED: readonly number[] = [12, 12, 13, 14, 15];

// ============================================================================
// CORE DETAIL PRIMITIVES (LANTERNS, RAILINGS, GALLERIES, BALCONIES, DOMES)
// ============================================================================

export function ribbedLantern(b: WorldBuilder, x: number, y: number, z: number, s = 0.46): void {
  b.at(x, y, z, () => {
    b.oval(0, 0, 0, s, s * 1.15, s, paint(PALETTE.white, 37, 2, 1, 0), 10);
    for (const dir of [-1, 1]) {
      b.cyl(0, dir * s * 0.9, 0, s * 0.7, s * 0.24, PALETTE.bronze, 10);
      b.cyl(0, dir * s * 1.06, 0, s * 0.48, s * 0.16, PALETTE.rail, 8);
    }
    b.cyl(0, 0, 0, s * 1.03, s * 0.11, PALETTE.rail, 12);
    b.loop(5, (_i, u) => b.radial(s * 0.86, 0, u * TAU, () => b.cyl(0, 0, 0, s * 0.052, s * 1.78, PALETTE.rail, 5)));
  });
}

export function streetLamp(b: WorldBuilder, x: number, y: number, z: number, s = 1): void {
  b.at(x, y, z, () => {
    b.cyl(0, s * 1.9, 0, 0.078 * s, s * 3.8, PALETTE.rail, 8, 0.62);
    b.cyl(0, 0.46 * s, 0, 0.22 * s, 0.92 * s, PALETTE.night, 8, 0.62);
    for (const h of [0.14, 0.86, 3.68]) {
      b.cyl(0, h * s, 0, (h < 2 ? 0.21 : 0.14) * s, 0.095 * s, PALETTE.brass, 10);
    }
    ribbedLantern(b, 0, 4.35 * s, 0, 0.38 * s);
    b.cyl(0, 4.86 * s, 0, 0.56 * s, 0.28 * s, PALETTE.verdigris, 12, 0.28);
    b.cyl(0, 4.74 * s, 0, 0.52 * s, 0.06 * s, PALETTE.brass, 12);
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
  b.cable(a, c, sag, 0.03, PALETTE.ink, steps, (x, y, z, idx) => {
    if (idx % 3 !== 0 || idx === steps) return;
    const drop = 0.24 + (idx % 2) * 0.16;
    b.cyl(x, y - drop * 0.5, z, 0.02, drop, PALETTE.ink, 5);
    b.cyl(x, y - drop, z, 0.1, 0.12, PALETTE.bronze, 7);
    b.oval(x, y - drop - 0.16, z, 0.14, 0.2, 0.14, paint(PALETTE.white, 37, 2, 1, 0), 8);
  });
}

export function flangeBelt(b: WorldBuilder, r: number, y: number, col: number, segs = 24, out = 0.16): void {
  b.cyl(0, y, 0, r, 0.22, col, segs);
  b.cyl(0, y - 0.13, 0, r + out, 0.1, PALETTE.ink, segs);
  b.cyl(0, y + 0.13, 0, r + out * 0.72, 0.09, PALETTE.bronze, segs);
}

export function deckRail(b: WorldBuilder, r: number, y: number, h = 1.02, segs = 32, posts = true): void {
  b.sleeve(r, y + h * 0.5, h, paint(PALETTE.white, 16, Math.max(6, Math.round(r * PI)), 1), segs);
  b.tor(0, y + h, 0, r, 0.06, PALETTE.brass, PI * 0.5, 0, segs);
  if (posts) {
    const count = Math.max(6, Math.min(20, Math.round((TAU * r) / 3.1)));
    b.loop(count, (_i, u) => {
      b.radial(r, y, u * TAU, () => {
        b.cyl(0, h * 0.5, 0, 0.056, h + 0.14, PALETTE.rail, 6);
        b.oval(0, h + 0.07, 0, 0.085, 0.105, 0.085, PALETTE.brass, 6);
      });
    });
  }
}

export function cantileverGallery(
  b: WorldBuilder,
  r: number,
  y: number,
  col: number,
  depth = 1.35,
  rich = true,
  segs = 24,
): void {
  const R = r + depth;
  b.cyl(0, y - 0.28, 0, R, 0.54, paint(col, 7, Math.max(6, Math.round(R * 1.5)), 1), segs);
  flangeBelt(b, R + 0.06, y, PALETTE.bronze, segs, 0.12);
  b.cyl(0, y - 0.82, 0, r, 0.58, metal(col, 4), segs, R / Math.max(0.2, r));
  if (rich) {
    deckRail(b, R - 0.08, y + 0.16, 1.0, segs, true);
    const struts = Math.max(8, Math.min(16, Math.round(r * 1.5)));
    b.loop(struts, (i, u) => {
      b.radial(r, y, u * TAU, () => {
        b.beam([0, -2.2, -0.18], [0, -0.32, depth - 0.1], 0.12, PALETTE.rail, 0.12);
        if (i % 4 === 0) ribbedLantern(b, 0, -0.62, depth - 0.04, 0.22);
      });
    });
  } else {
    b.sleeve(R - 0.06, y + 0.64, 0.96, paint(PALETTE.white, 16, Math.max(6, Math.round(R * PI)), 1), segs);
  }
}

export function wallBalcony(b: WorldBuilder, w: number, depth = 1.35, withAwning = false, awningCol: number = PALETTE.terracotta): void {
  b.box(0, 0, depth * 0.48, w, 0.22, depth + 0.42, timber(PALETTE.wood, 2, 1));
  b.box(0, -0.15, depth + 0.12, w, 0.12, 0.18, PALETTE.rail);
  for (const side of [-1, 1]) {
    const x = side * (w * 0.5 - 0.09);
    b.beam([x, -1.38, -0.32], [x, -0.1, depth], 0.09, PALETTE.steel);
    b.card(x, 0.5, depth * 0.5, depth + 0.2, 0.98, paint(PALETTE.white, 16, 1, 1), 0, PI * 0.5);
    b.cyl(x, 0.54, depth + 0.1, 0.055, 1.2, PALETTE.rail, 6);
  }
  b.card(0, 0.52, depth + 0.12, w, 0.98, paint(PALETTE.white, 16, Math.max(1, Math.round(w * 0.55)), 1));
  b.box(0, 1.03, depth + 0.12, w + 0.1, 0.075, 0.095, PALETTE.brass);
  if (withAwning) {
    awning(b, w * 0.96, 3.2, 0.05, depth * 0.92, awningCol);
  }
}

export function bundledPipes(b: WorldBuilder, r: number, baseY: number, h: number, angle: number, count = 3): void {
  for (let k = 0; k < count; k++) {
    const rad = r + 0.38 + k * 0.22;
    const ph = Math.max(6, h - k * 3.8);
    const pr = 0.26 - k * 0.038;
    b.radial(rad, baseY, angle + k * 0.08, () => {
      const col = [PALETTE.copper, PALETTE.bronze, PALETTE.steel][k % 3]!;
      b.cyl(0, ph * 0.5, 0, pr, ph, metal(col, 1), 8);
      for (const py of [0.4, ph]) {
        b.oval(0, py, 0, pr * 1.05, pr * 1.05, pr * 1.05, PALETTE.brass, 8);
        b.disc(0, py, -0.95, pr, 1.9, PALETTE.copper, 8);
      }
      for (let py = 2.0; py < ph - 0.8; py += 3.2) {
        b.cyl(0, py, 0, pr * 1.28, 0.2, PALETTE.bronze, 8);
      }
    });
  }
}

/**
 * Multi-course stepped curved ribbed copper dome (peacock-teal / terracotta / brass)
 * with projecting brass structural ribs, compression rings & skylight cupola lantern!
 */
export function ribbedDome(
  b: WorldBuilder,
  r: number,
  y: number,
  col: number,
  tall = 1.05,
  segs = 24,
  withRibs = true,
): void {
  let prev = r;
  for (let i = 1; i <= 6; i++) {
    const a = (i * PI) / 13;
    const prevA = ((i - 1) * PI) / 13;
    const h = (Math.sin(a) - Math.sin(prevA)) * r * tall;
    const next = r * Math.cos(a);
    b.cyl(0, y + r * Math.sin(prevA) * tall + h * 0.5, 0, prev, h + 0.03, domeCopper(col, 10, 1), segs, next / prev);
    if (i === 1 || i === 4 || i === 6) {
      b.cyl(0, y + Math.sin(a) * r * tall, 0, next + 0.07, 0.14, PALETTE.brass, segs);
    }
    prev = next;
  }
  flangeBelt(b, r + 0.12, y, PALETTE.bronze, segs, 0.14);

  // External projecting brass structural dome ribs (distinctive graphic-novel observatory craftsmanship!)
  if (withRibs) {
    const ribCount = r > 7 ? 12 : 8;
    b.loop(ribCount, (_i, u) => {
      b.radial(0, y, u * TAU, () => {
        for (let step = 0; step < 4; step++) {
          const a0 = (step * PI) / 9;
          const a1 = ((step + 1) * PI) / 9;
          b.beam(
            [0, Math.sin(a0) * r * tall, Math.cos(a0) * (r + 0.08)],
            [0, Math.sin(a1) * r * tall, Math.cos(a1) * (r + 0.08)],
            Math.max(0.08, r * 0.018),
            PALETTE.brass,
            Math.max(0.09, r * 0.02),
          );
        }
      });
    });
  }

  const top = y + r * tall;
  b.cyl(0, top + 0.55, 0, prev * 1.28, 1.35, metal(PALETTE.cream, 3), 12, 0.82);
  b.cyl(0, top + 1.25, 0, prev * 1.12, 0.48, PALETTE.brass, 12, 0.52);
  b.cyl(0, top + 2.8, 0, 0.18, 3.2, PALETTE.bronze, 6, 0.22);
  b.oval(0, top + 2.15, 0, 0.34, 0.44, 0.34, PALETTE.gold, 8);
  ribbedLantern(b, 0, top + 4.45, 0, 0.24);
}

export function sideTurret(b: WorldBuilder, x: number, y: number, z: number, r: number, h: number, wallCol: number, roofCol: number): void {
  b.at(x, y, z, () => {
    b.cyl(0, h * 0.5, 0, r, h, ashlar(wallCol, 4, 2), 12);
    for (let fy = 2.0; fy < h - 1.2; fy += 3.8) {
      b.sleeve(r + 0.05, fy, 2.5, paint(wallCol, b.pick(WINDOW_ARCHED_RESTRAINED), Math.max(4, Math.round(r * 2.4)), 1), 12);
      b.cyl(0, fy - 1.35, 0, r + 0.2, 0.2, PALETTE.bronze, 12);
    }
    flangeBelt(b, r + 0.16, h, PALETTE.brass, 12, 0.1);
    ribbedDome(b, r + 0.1, h + 0.18, roofCol, b.rand(0.75, 1.25), 12, false);
    b.cyl(0, -0.7, 0, r * 0.62, 1.4, metal(PALETTE.bronze), 12, 1.6);
  });
}

export function chimney(b: WorldBuilder, x: number, y: number, z: number, r: number, h: number, col: number = PALETTE.bronze): void {
  b.cyl(x, y + h * 0.5, z, r, h, metal(col, 2), 12, 0.85);
  for (const m of [0.12, 0.5, 0.86, 0.96]) {
    b.cyl(x, y + h * m, z, r * 1.14, r * 0.34, PALETTE.brass, 12);
  }
  b.cyl(x, y + h, z, r * 1.18, r * 0.3, PALETTE.rail, 12);
}

export function flutteringPennant(
  b: WorldBuilder,
  x: number,
  y: number,
  z: number,
  length = 4.2,
  height = 1.15,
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
        b.cyl(0, -height * 0.4, 0, 0.072, height * 2.2, PALETTE.bronze, 6);
        b.oval(0, height * 0.76, 0, 0.15, 0.21, 0.15, PALETTE.brass, 8);
      }
      b.instance(b.pennantGeom(), new THREE.Matrix4().setPosition(0.06, 0, 0), length, height, 1, paint(tint, 36, 1, 1, -3));
    },
    yaw,
  );
}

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
      b.at(sx * 0.56, -sy * 0.14, sz * 0.24, () => {
        b.instance(b.cloudBankGeom((variant + 1) % 4), new THREE.Matrix4(), sx * 0.68, sy * 0.72, sz * 0.74, paint(0xfff1d8, 0, 1, 1, -1));
      }, 0.8);
      b.at(-sx * 0.54, -sy * 0.18, -sz * 0.2, () => {
        b.instance(b.cloudBankGeom((variant + 2) % 4), new THREE.Matrix4(), sx * 0.62, sy * 0.64, sz * 0.68, paint(0xffecd0, 0, 1, 1, -1));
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
          const depth = r * 0.24;
          const rim = Math.min(0.65, 0.94 - 2.08 / teeth - 0.12);
          b.instance(b.gearRimGeom(teeth, 0.65, 0.24), new THREE.Matrix4(), r, r, r, paint(col, 20, 2, 2));
          b.tor(0, 0, depth * 0.52, rim * r, 0.032 * r, PALETTE.bronze, 0, 0, 36);
          b.tor(0, 0, depth * 0.5, (rim + 0.055) * r, r * 0.014, PALETTE.brass, 0, 0, 36);
          b.tor(0, 0, -depth * 0.52, rim * r, r * 0.03, PALETTE.bronze, 0, 0, 36);
          b.tor(0, 0, -depth * 0.5, (rim + 0.055) * r, r * 0.013, PALETTE.brass, 0, 0, 36);
          if (r > 1.8) {
            b.loop(teeth, (i, u) => {
              const a = u * TAU;
              b.at(
                0,
                0,
                0,
                () => {
                  // Raised front & rear hex-bolt rivets and bevel highlight ribs on every tooth root!
                  for (const face of [-1, 1]) {
                    b.disc(0.805 * r, 0, face * depth * 0.56, r * 0.029, depth * 0.16, PALETTE.bronze, 6);
                    b.disc(0.805 * r, 0, face * depth * 0.66, r * 0.019, depth * 0.08, i % 2 === 0 ? PALETTE.brass : PALETTE.cream, 6);
                  }
                  b.box(0.91 * r, 0, depth * 0.51, 0.085 * r, (0.24 * PI * r) / teeth, 0.014 * r, paint(col, 20));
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
                  b.box(0, r * 0.44, 0, r * 0.138, r * 0.55, depth * 0.86, paint(col, 20));
                  b.box(0, r * 0.45, depth * 0.43, r * 0.056, r * 0.46, depth * 0.18, PALETTE.bronze);
                  b.box(0, r * 0.45, -depth * 0.43, r * 0.056, r * 0.46, depth * 0.18, PALETTE.bronze);
                  b.disc(0, r * 0.66, 0, r * 0.096, depth * 0.96, col, 8);
                  b.disc(0, r * 0.66, depth * 0.52, r * 0.04, depth * 0.16, PALETTE.brass, 6);
                },
                0,
                0,
                -u * TAU,
              );
            });
            b.disc(0, 0, 0, r * 0.30, depth * 1.48, paint(col, 20), 20);
            b.disc(0, 0, depth * 0.76, r * 0.24, depth * 0.22, metal(PALETTE.brass), 20);
            b.disc(0, 0, 0, r * 0.17, depth * 2.25, metal(PALETTE.steel), 14);
            b.disc(0, 0, depth * 1.18, r * 0.12, depth * 0.28, PALETTE.bronze, 6);
            b.disc(0, 0, depth * 1.34, r * 0.072, depth * 0.12, PALETTE.cream, 6);
            b.loop(8, (_i, u) => b.disc(Math.sin(u * TAU) * r * 0.205, Math.cos(u * TAU) * r * 0.205, depth * 0.9, r * 0.022, depth * 0.14, PALETTE.ink, 6));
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
  b.loop(24, (i, u) => {
    const x = Math.cos(u * TAU) * r * 1.0;
    const y = Math.sin(u * TAU) * r * 1.0;
    b.disc(x, y, 0.24, r * (i % 2 === 0 ? 0.028 : 0.014), r * 0.045, PALETTE.bronze, 8);
    if (i % 2 === 0) b.disc(x, y, 0.28, r * 0.017, 0.05, glow(PALETTE.warmGlow, 0.85), 6);
  });
  b.disc(0, 0, 0, r, 0.34, PALETTE.bronze, 36);
  b.tor(0, 0, 0.18, r, 0.055 * r, PALETTE.brass, 0, 0, 36);
  b.card(0, 0, 0.19, r * 2, r * 2, paint(PALETTE.white, 18, 1, 1, 0.22));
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
  const stripe = col === PALETTE.terracotta ? paint(PALETTE.white, 21, Math.max(1, Math.round(w / 1.45)), 1) : paint(col, 22, 2, 1);
  b.box(0, y, z + depth * 0.5, w, 0.12, depth * 1.08, stripe, 0.36);
  b.box(0, y - depth * 0.18 - 0.14, z + depth, w, 0.26, 0.11, stripe);
  for (const s of [-1, 1]) {
    b.beam([s * w * 0.45, y - 0.82, z], [s * w * 0.45, y - 0.15, z + depth * 0.9], 0.038, PALETTE.rail);
  }
}

export function botanicalPlanter(b: WorldBuilder, x: number, y: number, z: number, s = 1): void {
  b.at(x, y, z, () => {
    b.cyl(0, 0.32 * s, 0, 0.34 * s, 0.64 * s, PALETTE.copper, 10, 1.28);
    b.cyl(0, 0.6 * s, 0, 0.48 * s, 0.14 * s, PALETTE.bronze, 10);
    b.oval(0, 1.04 * s, 0, 0.5 * s, 0.66 * s, 0.5 * s, PALETTE.foliage, 9);
    b.oval(0.26 * s, 0.95 * s, 0.18 * s, 0.32 * s, 0.4 * s, 0.32 * s, PALETTE.olive, 8);
    b.oval(-0.24 * s, 0.94 * s, -0.18 * s, 0.3 * s, 0.36 * s, 0.3 * s, PALETTE.sage, 8);
    b.oval(0.16 * s, 1.36 * s, -0.1 * s, 0.13 * s, 0.11 * s, 0.13 * s, PALETTE.terracotta, 6);
    b.oval(-0.18 * s, 1.26 * s, 0.2 * s, 0.12 * s, 0.1 * s, 0.12 * s, PALETTE.gold, 6);
  });
}

export function cypressTree(b: WorldBuilder, x: number, y: number, z: number, h = 5.4): void {
  b.at(x, y, z, () => {
    b.cyl(0, 0.42, 0, 0.55, 0.84, ashlar(PALETTE.limestone, 2, 1), 8, 1.15);
    b.cyl(0, 0.86, 0, 0.66, 0.14, PALETTE.sandstone, 8);
    b.cyl(0, h * 0.25 + 0.6, 0, 0.18, h * 0.4, PALETTE.wood, 6);
    b.oval(0, h * 0.52 + 0.6, 0, 0.9, h * 0.44, 0.9, PALETTE.foliage, 9);
    b.oval(0.18, h * 0.72 + 0.6, 0.14, 0.56, h * 0.3, 0.56, PALETTE.olive, 8);
    b.oval(-0.1, h * 0.88 + 0.6, -0.08, 0.3, h * 0.18, 0.3, PALETTE.sage, 7);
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

  const pitch = 0.54;
  const hh = w * 0.14;
  for (const s of [-1, 1]) {
    b.box(s * w * 0.255, h + 0.2 + hh, 0, w * 0.64, 0.17, d + 0.58, tileRoof(s > 0 ? roofCol : PALETTE.ruby, 2, 1), 0, 0, -s * pitch);
  }
  b.instance(b.gableGeom(), b.matrix(0, h + 0.1, 0), w, w * 0.31, d, plates(wallCol));
  b.disc(0, h + w * 0.13, d * 0.5 + 0.03, w * 0.08, 0.1, PALETTE.bronze, 12);
  b.disc(0, h + w * 0.13, d * 0.5 + 0.09, w * 0.056, 0.055, glow(PALETTE.amber, 0.65), 10);
  b.box(0, h + 0.15 + w * 0.3, 0, 0.18, 0.18, d + 0.7, PALETTE.brass);

  for (const s of [-1, 1]) {
    b.box(s * w * 0.46, h * 0.5, d * 0.5, 0.16, h, 0.26, PALETTE.bronze);
    b.box(s * w * 0.5, h * 0.52, 0, 0.14, h * 0.72, d * 0.65, paint(PALETTE.limestone, 9, 2, 1));
  }
  // Storefront bay uses restrained warm/split window cells (14 or 15) for cozy life at street level
  b.box(0, h * 0.41, d * 0.5, w * 0.84, h * 0.78, 0.16, paint(PALETTE.limestone, emblemIdx % 3 === 0 ? 14 : 15, 2, 1));
  b.box(0, h * 0.26, d * 0.5 + 0.09, 0.14, h * 0.52, 0.1, PALETTE.wood);
  for (const k of [-1, 1]) {
    b.box(k * w * 0.26, h * 0.1, d * 0.5 + 0.1, w * 0.3, 0.28, 0.09, paint(PALETTE.wood, 20));
    b.disc(k * 0.13, h * 0.26, d * 0.5 + 0.15, 0.068, 0.09, PALETTE.brass, 8);
  }
  b.box(0, h * 0.88, d * 0.5 + 0.15, w * 0.78, h * 0.28, 0.22, PALETTE.bronze);
  b.card(0, h * 0.88, d * 0.5 + 0.27, w * 0.76, h * 0.26, paint(PALETTE.white, 24 + (emblemIdx % 8), 1, 1, 0.12));

  awning(b, w + 0.12, h * 0.71, d * 0.5, 1.32, emblemIdx % 2 === 0 ? PALETTE.terracotta : PALETTE.verdigris);
}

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
    ribbedLantern(b, 0, -r * 2.18, 0, Math.min(0.66, r * 0.14));
  });
}

// ============================================================================
// ARCHETYPE 1: STEPPED SETBACK LIMESTONE CLOCK-BELFRY (SQUARE / CHAMFERED)
// ============================================================================

export interface SteppedBelfryOpts {
  id: string;
  x: number;
  z: number;
  width: number;
  baseY: number;
  topY: number;
  yaw?: number;
  wallCol?: number;
  trimCol?: number;
  roofCol?: number;
  clockFaceDir?: number; // 0=+Z, 1=+X, 2=-Z, 3=-X, -1=none
  hasCupola?: boolean;
  rich?: boolean;
}

export function steppedBelfry(b: WorldBuilder, colSys: WorldCollisionSystem, o: SteppedBelfryOpts): void {
  const yaw = o.yaw ?? 0;
  const wall = o.wallCol ?? PALETTE.limestone;
  const trim = o.trimCol ?? PALETTE.sandstone;
  const roof = o.roofCol ?? PALETTE.terracotta;
  const rich = o.rich ?? true;
  const totalH = o.topY - o.baseY;
  const w = o.width;

  b.at(
    o.x,
    0,
    o.z,
    () => {
      // Stepped 3-stage setback limestone/sandstone tower body (authentic clock-belfry massing!)
      const stages: ReadonlyArray<readonly [number, number, number]> = [
        [o.baseY, o.baseY + totalH * 0.38, w * 1.06],
        [o.baseY + totalH * 0.38, o.baseY + totalH * 0.76, w * 0.94],
        [o.baseY + totalH * 0.76, o.topY, w * 0.80],
      ];

      stages.forEach(([y0, y1, sw], stIdx) => {
        const sh = y1 - y0;
        const stCol = stIdx === 1 ? wall : trim;
        // Alternate large weathered variegated masonry (cell 41) & warm ashlar (cell 2) to break brick monotony!
        const wallMat =
          stIdx === 0
            ? weatheredStone(stCol, Math.max(2, Math.round(sw * 0.26)), Math.max(2, Math.round(sh * 0.14)))
            : stIdx === 1
              ? ashlar(stCol, Math.max(2, Math.round(sw * 0.32)), Math.max(2, Math.round(sh * 0.15)))
              : weatheredStone(PALETTE.peach, Math.max(2, Math.round(sw * 0.28)), Math.max(2, Math.round(sh * 0.14)));
        b.box(0, y0 + sh * 0.5, 0, sw, sh, sw, wallMat);
        // Sculpted horizontal decorative frieze & dark bronze waist stringcourses breaking vertical expanse
        b.box(0, y0 + sh * 0.5, 0, sw + 0.38, 0.72, sw + 0.38, paint(trim, 7, Math.max(4, Math.round(sw * 0.55)), 1));
        b.box(0, y0 + sh * 0.5 + 0.42, 0, sw + 0.56, 0.18, sw + 0.56, PALETTE.bronze);

        // Heavy rusticated corner stone quoins / vertical pilasters
        for (const sx of [-1, 1]) {
          for (const sz of [-1, 1]) {
            b.box(sx * (sw * 0.5 + 0.12), y0 + sh * 0.5, sz * (sw * 0.5 + 0.12), 1.24, sh + 0.2, 1.24, weatheredStone(PALETTE.peach, 1, Math.max(2, Math.round(sh * 0.16))));
            b.box(sx * (sw * 0.5 + 0.12), y1, sz * (sw * 0.5 + 0.12), 1.56, 0.6, 1.56, PALETTE.brass);
          }
        }

        // Cantilevered setback balustrade terrace around each step transition
        const deckW = sw + (rich ? 2.2 : 1.3);
        b.box(0, y1 - 0.25, 0, deckW, 0.58, deckW, PALETTE.bronze);
        b.box(0, y1 - 0.65, 0, deckW - 0.4, 0.36, deckW - 0.4, paint(trim, 7, Math.max(4, Math.round(deckW * 0.5)), 1));
        for (let s = 0; s < 4; s++) {
          b.at(
            0,
            y1 + 0.55,
            0,
            () => {
              b.card(0, 0, deckW * 0.49, deckW - 0.2, 1.02, paint(PALETTE.white, 16, Math.max(4, Math.round(deckW * 0.5)), 1));
              b.box(0, 0.54, deckW * 0.49, deckW, 0.085, 0.1, PALETTE.brass);
              if (rich) {
                for (let k = -1; k <= 1; k++) {
                  b.beam([k * sw * 0.32, -2.0, sw * 0.48], [k * sw * 0.32, -0.45, deckW * 0.47], 0.11, PALETTE.rail, 0.11);
                }
              }
            },
            (s * PI) / 2,
          );
        }

        // Restrained recessed arched window bays + projecting iron balconies on select floors
        const floorsInStage = Math.max(1, Math.round(sh / 5.4));
        const fh = sh / floorsInStage;
        for (let f = 0; f < floorsInStage; f++) {
          const fy = y0 + (f + 0.5) * fh;
          if (fy < -10) continue;
          const paneCell = b.pick(stIdx === 2 ? WINDOW_ARCHED_RESTRAINED : WINDOW_RESTRAINED);
          const winCols = Math.max(2, Math.round(sw / 3.4));
          for (let s = 0; s < 4; s++) {
            b.at(
              0,
              fy,
              0,
              () => {
                b.box(0, 0, sw * 0.5 + 0.06, sw * 0.76, fh * 0.68, 0.2, paint(wall, paneCell, winCols, 1));
                b.box(0, -fh * 0.37, sw * 0.5 + 0.18, sw * 0.82, 0.26, 0.42, PALETTE.bronze);
                b.box(0, fh * 0.37, sw * 0.5 + 0.14, sw * 0.82, 0.18, 0.3, PALETTE.brass);
                if (rich && stIdx === 1 && f === 0 && s % 2 === 0) {
                  b.at(0, -fh * 0.34, sw * 0.5 + 0.05, () => {
                    wallBalcony(b, sw * 0.48, 1.3, s === 0, roof);
                  });
                }
              },
              (s * PI) / 2,
            );
          }
        }
      });

      // Projecting Grand Brasswind Roman Clock Face + Rear Shaft
      const topW = w * 0.8;
      if ((o.clockFaceDir ?? 0) >= 0) {
        const faceDir = o.clockFaceDir ?? 0;
        b.at(
          0,
          o.topY - totalH * 0.13,
          0,
          () => {
            b.at(0, 0, topW * 0.5 + 0.45, () => {
              clockDial(b, Math.min(4.8, topW * 0.44));
              b.disc(0, 0, -0.8, 1.0, 1.6, metal(PALETTE.steel), 12);
            });
          },
          (faceDir * PI) / 2,
        );
      }

      // Steep Scalloped Vermilion/Terracotta Gable Roof + Verdigris Belfry Cupola
      const pitch = 0.72;
      for (const s of [-1, 1]) {
        b.box(s * topW * 0.29, o.topY + topW * 0.38, 0, topW * 0.76, 0.55, topW * 1.18, tileRoof(roof, 4, 2), 0, 0, -s * pitch);
      }
      b.instance(b.gableGeom(), b.matrix(0, o.topY + 0.2, 0), topW * 1.02, topW * 0.62, topW * 1.02, ashlar(PALETTE.cream, 3, 2));
      b.box(0, o.topY + topW * 0.64, 0, 0.52, 0.52, topW * 1.24, PALETTE.brass);
      // Gable stained-glass rose oculus on both gable ends
      for (const s of [-1, 1]) {
        b.card(0, o.topY + topW * 0.28, s * (topW * 0.52), topW * 0.32, topW * 0.32, paint(PALETTE.white, 39, 1, 1), 0, s > 0 ? 0 : PI);
      }

      if (o.hasCupola ?? true) {
        const cupY = o.topY + topW * 0.68;
        b.cyl(0, cupY + 1.8, 0, topW * 0.22, 3.6, paint(PALETTE.white, 16, 4, 1), 8);
        b.cyl(0, cupY + 4.3, 0, topW * 0.28, 2.8, domeCopper(PALETTE.verdigris, 6, 1), 8, 0.14);
        b.cyl(0, cupY + 7.2, 0, 0.15, 4.2, PALETTE.brass, 6);
        flutteringPennant(b, 0, cupY + 8.0, 0, 3.2, 0.92, 0.25, PALETTE.white, false);
      }

      if (rich) {
        chimney(b, -topW * 0.38, o.topY + 0.6, -topW * 0.34, 0.65, 7.8, PALETTE.bronze);
        bundledPipes(b, w * 0.52, o.baseY + 8, totalH * 0.64, PI * 0.75, 2);
      }
      keelUndercarriage(b, 0, o.baseY, 0, w * 0.64, PALETTE.bronze);
    },
    yaw,
  );

  // Accurate-envelope box collider snug to actual tower walls, balconies & roof eaves (ZERO invisible 3m air wall!)
  const topW = w * 0.8;
  const colYMin = o.baseY - 2;
  const colYMax = o.topY + topW * 0.55 + 3.5;
  const colHalfW = w * 0.52 + 0.35;
  colSys.addBox(o.id, o.x, (colYMin + colYMax) * 0.5, o.z, colHalfW, (colYMax - colYMin) * 0.5, colHalfW, yaw);
  if (o.hasCupola ?? true) {
    const cupY = o.topY + topW * 0.68;
    colSys.addCylinder(`${o.id}-cupola`, o.x, o.z, colYMax - 1.0, cupY + 9.2, topW * 0.44);
  }
}

// ============================================================================
// ARCHETYPE 2: VERMILION-TILE TERRACED SKY-MARKET ARCADE
// ============================================================================

export interface MarketArcadeOpts {
  id: string;
  x: number;
  y: number;
  z: number;
  yaw?: number;
  shops?: number;
  walkers?: number;
  emblemOffset?: number;
}

export function marketArcade(b: WorldBuilder, colSys: WorldCollisionSystem, o: MarketArcadeOpts): void {
  const yaw = o.yaw ?? 0;
  const shopCount = o.shops ?? 3;
  const deckW = shopCount * 5.4 + 2.4;
  const deckD = 8.4;
  const embOff = o.emblemOffset ?? 0;

  b.at(
    o.x,
    o.y,
    o.z,
    () => {
      b.box(0, -0.45, 0, deckW, 0.9, deckD, flagstone(PALETTE.sandstone, Math.round(deckW * 0.4), 2));
      b.box(0, -1.02, 0, deckW + 0.5, 0.36, deckD + 0.4, metal(PALETTE.bronze, 6));
      keelUndercarriage(b, 0, -1.2, 0, Math.min(deckW, deckD) * 0.46, PALETTE.steel);

      // Front wrought-iron promenade guardrail & underside iron trusses
      const frontZ = deckD * 0.49;
      b.card(0, 0.52, frontZ, deckW - 0.4, 1.0, paint(PALETTE.white, 16, Math.max(4, Math.round(deckW * 0.45)), 1));
      b.box(0, 1.04, frontZ, deckW, 0.08, 0.09, PALETTE.brass);

      const wallCols = [PALETTE.cream, PALETTE.limestone, PALETTE.peach, PALETTE.sandstone];
      const roofCols = [PALETTE.terracotta, PALETTE.ruby, PALETTE.verdigris, PALETTE.terracotta];
      for (let i = 0; i < shopCount; i++) {
        const sx = (i - (shopCount - 1) * 0.5) * 5.35;
        const sh = 3.7 + ((i + embOff) % 3) * 0.58;
        b.at(sx, 0, -1.9, () => {
          marketShop(b, 5.1, sh, 3.5, wallCols[(i + embOff) % wallCols.length]!, i + embOff, roofCols[(i + embOff) % roofCols.length]!);
          chimney(b, 1.6, sh, -0.85, 0.24, 2.3, PALETTE.bronze);
        });
        for (const s of [-1, 1]) {
          b.beam([sx, -0.9, s * (deckD * 0.44)], [0, -5.8, 0], 0.19, PALETTE.rail);
        }
      }

      for (const lx of [-deckW * 0.46, deckW * 0.46]) {
        streetLamp(b, lx, 0, frontZ - 0.4, 0.85);
      }
      botanicalPlanter(b, deckW * 0.36, 0.02, 1.4, 0.96);
      botanicalPlanter(b, -deckW * 0.36, 0.02, 1.4, 0.84);
      festoonCable(b, [-deckW * 0.46, 3.9, frontZ - 0.4], [deckW * 0.46, 3.9, frontZ - 0.4], 1.15, 14);

      // Lively articulated 8-joint IK citizens walking the market terrace!
      const walkerCount = o.walkers ?? 2;
      for (let w = 0; w < walkerCount; w++) {
        articulatedWalker(b, 0, 0.02, 2.15, deckW * 0.62, 0.58, (w / Math.max(1, walkerCount)) + 0.17, 0.96 + (w % 2) * 0.18, 1.0, 0);
      }
    },
    yaw,
  );

  // Full-height arcade collider covering deck through all pitched terracotta shop roofs (o.y - 2.0 .. o.y + 7.6)!
  colSys.addBox(o.id, o.x, o.y + 2.8, o.z, deckW * 0.52, 4.8, deckD * 0.54, yaw);
}

// ============================================================================
// ARCHETYPE 3: DOUBLE-DECK ARCHED STONE & RIVETED-IRON VIADUCT (HOLLOW COLLIDER!)
// ============================================================================

export function stoneViaduct(
  b: WorldBuilder,
  colSys: WorldCollisionSystem,
  id: string,
  x: number,
  y: number,
  z: number,
  R: number,
  depth: number,
  thick: number,
  stoneCol: number,
  yaw = 0,
  rich = true,
  withPiers = true,
): void {
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);

  b.at(
    x,
    y,
    z,
    () => {
      const segs = rich ? 42 : 28;
      const da = PI / segs;
      const segW = 2 * R * Math.tan(da * 0.5);

      for (let i = 0; i < segs; i++) {
        const a = (i + 0.5) * da;
        const px = -R * Math.cos(a);
        const py = R * Math.sin(a) * 1.04;
        b.at(
          px,
          py,
          0,
          () => {
            b.box(0, 0, 0, segW * (1 + (0.54 * thick) / R), thick, depth, plates(stoneCol, 2, 1));
            for (const s of [-1, 1]) {
              b.at(
                0,
                0,
                (depth * 0.5 + 0.04) * s,
                () => {
                  for (const m of [-1, 1]) {
                    const width = segW * (1 + (m * thick * 0.5) / R) + 0.06;
                    b.box(0, m * (thick * 0.5 - 0.08), 0, width, 0.22, 0.28, m === 1 ? PALETTE.bronze : metal(stoneCol));
                    b.box(0, m * (thick * 0.5 - 0.3), 0.04, width, 0.085, 0.1, m > 0 ? PALETTE.brass : PALETTE.bronze);
                  }
                  // Deep-relief recessed peacock-blue glass portholes alternating with warm amber jewel oculi!
                  if (i % 2 === 1) {
                    const pr = thick * 0.205;
                    b.disc(0, -0.07 * thick, 0.1, pr * 1.28, 0.28, PALETTE.ink, 16);
                    b.disc(0, -0.07 * thick, 0.18, pr * 1.16, 0.22, PALETTE.bronze, 16);
                    b.card(0, -0.07 * thick, 0.31, pr * 2.08, pr * 2.08, paint(PALETTE.white, 38, 1, 1, 0));
                    b.tor(0, -0.07 * thick, 0.32, pr * 1.04, 0.075, PALETTE.brass, 0, 0, 16);
                  } else if (rich) {
                    // Alternating warm gilded brass bezel boss + warm honey lantern stud for cool/warm relief rhythm!
                    const ar = thick * 0.125;
                    b.disc(0, -0.07 * thick, 0.1, ar * 1.32, 0.22, PALETTE.bronze, 12);
                    b.oval(0, -0.07 * thick, 0.24, ar * 0.88, ar * 0.88, ar * 0.55, i % 4 === 0 ? paint(PALETTE.white, 37, 2, 1, 0) : PALETTE.verdigris, 10);
                    b.tor(0, -0.07 * thick, 0.24, ar * 1.02, 0.052, PALETTE.brass, 0, 0, 12);
                  }
                  // Secondary upper brass oculi (alternating peacock-teal & warm golden beacon stud)
                  if (rich) {
                    const sr = thick * 0.088;
                    b.disc(0, thick * 0.28, 0.07, sr * 1.32, 0.18, PALETTE.bronze, 10);
                    b.disc(0, thick * 0.28, 0.17, sr, 0.08, i % 3 === 0 ? glow(PALETTE.warmGlow, 0.82) : PALETTE.verdigris, 10);
                  }
                  // Upper wrought-iron filigree deck railing & iron stanchions
                  if (i >= 3 && i < segs - 3) {
                    const rw = segW * (1 + (thick * 0.5 + 0.85) / R);
                    b.card(0, thick * 0.5 + 0.52, -0.16, rw, 1.04, paint(PALETTE.white, 16, 1, 1));
                    b.box(0, thick * 0.5 + 1.05, -0.16, rw + 0.05, 0.09, 0.11, PALETTE.brass);
                    b.cyl(-rw * 0.47, thick * 0.5 + 0.54, -0.16, 0.05, 1.18, PALETTE.rail, 6);
                  }
                },
                s > 0 ? 0 : PI,
              );
            }

            // Underside riveted ribs, longitudinal stringers & diagonal steel X-bracing
            const under = -thick * 0.5;
            b.box(0, under - 0.08, 0, 0.18, 0.26, depth, PALETTE.bronze);
            for (const f of [-0.38, 0, 0.38]) {
              b.box(0, under - 0.24, depth * f, segW * (1 - (thick * 0.48) / R), 0.2, 0.24, metal(PALETTE.steel));
            }
            if (rich) {
              for (const k of [-1, 1]) {
                b.beam([-segW * 0.5, under - 0.08, k * depth * 0.38], [segW * 0.5, under - 0.08, 0], 0.075, PALETTE.brass);
              }
              if (i % 6 === 3 && i > 4 && i < segs - 4) {
                b.cyl(0, under - 0.48, 0, 0.07, 0.82, PALETTE.rail, 6);
                ribbedLantern(b, 0, under - 1.12, 0, 0.38);
              }
            }
          },
          0,
          0,
          PI * 0.5 - a,
        );
      }

      // Sculpted keystone crest & hanging caged grand harbor lantern
      b.box(0, R * 1.04 + 0.2, 0, 3.6, 4.4, depth + 0.72, ashlar(PALETTE.sandstone, 2, 2));
      for (const s of [-1, 1]) {
        b.disc(0, R * 1.04 + 0.25, (depth * 0.5 + 0.42) * s, 1.5, 0.24, PALETTE.bronze, 18);
        b.card(0, R * 1.04 + 0.25, (depth * 0.5 + 0.56) * s, 2.5, 2.5, paint(PALETTE.white, 39, 1, 1, 0), 0, s > 0 ? 0 : PI);
        b.tor(0, R * 1.04 + 0.25, (depth * 0.5 + 0.55) * s, 1.32, 0.11, PALETTE.brass, 0, 0, 18);
      }
      if (rich) {
        b.cyl(0, R * 1.04 - 2.6, 0, 0.13, 2.4, PALETTE.rail, 8);
        ribbedLantern(b, 0, R * 1.04 - 4.35, 0, 1.05);
        b.cyl(0, R * 1.04 - 3.25, 0, 1.55, 0.48, metal(PALETTE.bronze), 18, 0.48);
      }

      if (withPiers) {
        for (const s of [-1, 1]) {
          b.at(s * R, 0, 0, () => {
            const hh = Math.max(12, y + 18);
            b.box(0, -hh * 0.5, 0, thick + 0.1, hh, depth, plates(stoneCol, 2, 5));
            b.box(0, 0, 0, thick + 1.0, 0.9, depth + 0.5, metal(stoneCol));
            b.box(0, -0.65, 0, thick + 1.3, 0.25, depth + 0.72, PALETTE.bronze);
            for (const f of [-1, 1]) {
              b.box(0, -3.2, f * depth * 0.51, thick * 0.76, 3.8, 0.26, paint(stoneCol, 8, 1, 1));
              for (const k of [-1, 1]) b.cyl(k * thick * 0.44, -hh * 0.5, f * depth * 0.49, 0.16, hh, PALETTE.bronze, 8);
            }
            keelUndercarriage(b, 0, -hh, 0, Math.max(2.6, thick * 0.75), PALETTE.copper);
          });
        }
      }
    },
    yaw,
  );

  // Automatic HOLLOW-OPENING COLLISION: solid piers + 7 arch-ring boxes so players fly cleanly THROUGH the arch!
  const archRingSegs = 7;
  for (let i = 0; i < archRingSegs; i++) {
    const a = ((i + 0.5) * PI) / archRingSegs;
    const lx = -R * Math.cos(a);
    const ly = R * Math.sin(a) * 1.04;
    const wx = x + lx * cosY;
    const wz = z - lx * sinY;
    const chord = (PI * R) / archRingSegs;
    colSys.addBox(`${id}-arc-${i}`, wx, y + ly, wz, Math.max(thick * 0.55, chord * 0.42), thick * 0.58, depth * 0.55, yaw);
  }
  if (withPiers) {
    const hh = Math.max(12, y + 18);
    for (const s of [-1, 1]) {
      const lx = s * R;
      colSys.addBox(`${id}-pier-${s > 0 ? "r" : "l"}`, x + lx * cosY, y - hh * 0.5, z - lx * sinY, thick * 0.62, hh * 0.5, depth * 0.6, yaw);
    }
  }
}

// ============================================================================
// ARCHETYPE 4: PEACOCK-TEAL RIBBED-DOME OBSERVATORY / ROTUNDA
// ============================================================================

export interface RibbedDomeRotundaOpts {
  id: string;
  x: number;
  z: number;
  r: number;
  baseY: number;
  topY: number;
  wallCol?: number;
  trimCol?: number;
  domeCol?: number;
  turrets?: boolean;
  clockAngle?: number;
  rich?: boolean;
}

export function ribbedDomeRotunda(b: WorldBuilder, colSys: WorldCollisionSystem, o: RibbedDomeRotundaOpts): void {
  const wall = o.wallCol ?? PALETTE.limestone;
  const trim = o.trimCol ?? PALETTE.sandstone;
  const domeCol = o.domeCol ?? PALETTE.verdigris;
  const rich = o.rich ?? true;
  const totalH = o.topY - o.baseY;
  const r = o.r;
  const segs = rich ? 24 : 16;

  b.at(o.x, 0, o.z, () => {
    const floors = Math.max(4, Math.round(totalH / 4.8));
    const fh = totalH / floors;
    const offset = b.rand(0, 0.5);
    let prevR = r;

    for (let i = 0; i < floors; i++) {
      const y = o.baseY + i * fh;
      const k = i / floors;
      const R = r * (k < 0.2 ? 0.84 : k < 0.42 ? 1.0 : k < 0.72 ? 0.92 : 0.84);
      const co = i % 3 === 1 ? trim : wall;
      const winCount = Math.max(6, Math.round((TAU * R) / 3.0));
      const paneCell = b.pick(WINDOW_RESTRAINED);

      b.cyl(0, y + fh * 0.5, 0, R, fh + 0.03, i % 2 === 0 ? ashlar(co, Math.max(4, Math.round(R * 1.4)), 1) : plates(co, Math.max(4, Math.round(R * 1.4)), 1), segs);
      b.sleeve(R + 0.04, y + fh * 0.5, fh * 0.76, paint(co, paneCell, winCount, 1), segs, offset + i * 0.14);
      b.cyl(0, y + fh * 0.09, 0, R + 0.22, 0.2, PALETTE.bronze, segs);
      b.cyl(0, y + fh * 0.92, 0, R + 0.16, 0.16, i % 2 === 0 ? PALETTE.brass : trim, segs);

      if (i > 0 && (i % 3 === 1 || Math.abs(R - prevR) > 0.25)) {
        cantileverGallery(b, Math.max(R, prevR), y, co, i % 3 === 1 ? 1.48 : 0.72, rich && y > -8, segs);
      }

      // Architectural pilasters, projecting balconies & striped awnings (rich vertical rhythm!)
      if (rich && y > -10) {
        const cols = Math.min(12, Math.max(6, Math.round(winCount * 0.5)));
        b.loop(cols, (j, u) => {
          b.radial(R, y, offset + u * TAU, () => {
            b.cyl(0, fh * 0.5, 0, 0.13, fh * 0.95, metal(i % 4 === 0 ? PALETTE.brass : PALETTE.bronze), 6);
            if (j % 4 === 0 && i % 3 === 0) ribbedLantern(b, 0, fh * 0.76, 0.24, 0.2);
          });
        });
        if (i % 3 === 0 && i > 0) {
          for (let j = 0; j < 4; j++) {
            const ba = offset + (j + 0.5) * (TAU / 4);
            b.radial(R, y + 0.16, ba, () => {
              wallBalcony(b, Math.min(3.6, (TAU * R) / 9), 1.25, j % 2 === 0, j === 0 ? PALETTE.terracotta : PALETTE.verdigris);
            });
          }
        }
      }
      prevR = R;
    }

    // Upper drum clerestory gallery + Signature Peacock-Teal Ribbed Copper Dome
    const crownR = prevR * 0.94;
    cantileverGallery(b, crownR, o.topY, wall, 1.05, rich, segs);
    const drumH = Math.max(4.6, r * 0.58);
    b.cyl(0, o.topY + drumH * 0.5, 0, crownR * 0.86, drumH, ashlar(wall, 8, 1), segs);
    b.sleeve(crownR * 0.875, o.topY + drumH * 0.48, drumH * 0.72, paint(wall, 8, Math.max(8, Math.round(crownR * 2.5)), 1), segs);
    b.loop(10, (_i, u) => {
      b.radial(crownR * 0.88, o.topY + drumH * 0.48, u * TAU, () => {
        b.cyl(0, 0, 0, 0.14, drumH, PALETTE.brass, 6);
      });
    });
    ribbedDome(b, crownR * 0.92, o.topY + drumH + 0.15, domeCol, 1.05, segs, true);

    if (o.clockAngle !== undefined) {
      b.radial(r + 0.75, o.topY - totalH * 0.22, o.clockAngle, () => {
        clockDial(b, Math.min(4.6, r * 0.46));
        b.disc(0, 0, -1.2, 1.0, 2.4, metal(PALETTE.steel), 12);
      });
    }

    if (o.turrets && rich) {
      for (let t = 0; t < 3; t++) {
        const a = offset + t * (TAU / 3) + 0.4;
        const ty = o.baseY + totalH * (0.42 + t * 0.18);
        b.radial(r * 0.96, ty, a, () => {
          sideTurret(b, 0, 0, 0, Math.max(1.9, r * 0.24), 5.6 + t * 1.2, trim, t % 2 === 0 ? PALETTE.terracotta : domeCol);
          b.beam([0, -4.6, -1.6], [0, -0.25, 2.1], 0.22, PALETTE.rail);
        });
      }
    }

    if (rich) {
      bundledPipes(b, r + 0.4, o.baseY + 6, totalH * 0.65, offset + 2.1, 3);
      b.loop(2, (k, u) => b.radial(crownR * 0.84, o.topY + drumH - 0.3, u * TAU + 0.7, () => chimney(b, 0, 0, 0, 0.44, 4.8 + k * 1.8)));
    }
    keelUndercarriage(b, 0, o.baseY, 0, r * 0.88, trim);
  });

  colSys.addCylinder(o.id, o.x, o.z, o.baseY - 6, o.topY + r * 1.5, r + 1.0);
}

// ============================================================================
// ARCHETYPE 5: SUSPENDED RIVETED-STEEL SHIPYARD & MACHINE TOWER
// ============================================================================

export interface SteelDrydockTowerOpts {
  id: string;
  x: number;
  z: number;
  w: number;
  d: number;
  baseY: number;
  topY: number;
  yaw?: number;
  plateCol?: number;
  withGears?: boolean;
  rich?: boolean;
}

export function steelDrydockTower(b: WorldBuilder, colSys: WorldCollisionSystem, o: SteelDrydockTowerOpts): void {
  const yaw = o.yaw ?? 0;
  const col = o.plateCol ?? PALETTE.steel;
  const rich = o.rich ?? true;
  const totalH = o.topY - o.baseY;

  b.at(
    o.x,
    0,
    o.z,
    () => {
      // Lower riveted boiler-plate steel core + exposed corner I-beams
      b.box(0, o.baseY + totalH * 0.5, 0, o.w, totalH, o.d, plates(col, Math.max(3, Math.round(o.w * 0.4)), Math.max(3, Math.round(totalH * 0.2))));
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          b.box(sx * (o.w * 0.5 + 0.16), o.baseY + totalH * 0.5, sz * (o.d * 0.5 + 0.16), 0.72, totalH + 1.2, 0.72, PALETTE.bronze);
        }
      }

      // Horizontal steel catwalk decks & cross-braced lattice frames
      const levels = Math.max(3, Math.round(totalH / 7.5));
      const lh = totalH / levels;
      for (let i = 0; i < levels; i++) {
        const y = o.baseY + i * lh;
        if (y < -8) continue;
        // Industrial clerestory & louver vent bands
        for (const f of [-1, 1]) {
          b.box(0, y + lh * 0.52, f * (o.d * 0.5 + 0.08), o.w * 0.82, lh * 0.52, 0.18, paint(PALETTE.cream, i % 2 === 0 ? 12 : 23, Math.max(2, Math.round(o.w * 0.35)), 1));
          b.box(f * (o.w * 0.5 + 0.08), y + lh * 0.52, 0, 0.18, lh * 0.52, o.d * 0.82, paint(PALETTE.cream, i % 3 === 0 ? 15 : 13, Math.max(2, Math.round(o.d * 0.35)), 1));
        }
        // Cantilevered timber-and-steel repair catwalk deck
        if (i % 2 === 1) {
          const cw = o.w + 2.8;
          const cd = o.d + 2.8;
          b.box(0, y, 0, cw, 0.42, cd, timber(PALETTE.wood, 4, 4));
          b.box(0, y - 0.32, 0, cw + 0.2, 0.24, cd + 0.2, PALETTE.rail);
          for (const f of [-1, 1]) {
            b.card(0, y + 0.65, f * (cd * 0.49), cw, 0.96, paint(PALETTE.white, 16, Math.max(4, Math.round(cw * 0.5)), 1));
            b.box(0, y + 1.15, f * (cd * 0.49), cw, 0.08, 0.09, PALETTE.brass);
            b.card(f * (cw * 0.49), y + 0.65, 0, cd, 0.96, paint(PALETTE.white, 16, Math.max(4, Math.round(cd * 0.5)), 1), 0, PI * 0.5);
          }
          if (rich) {
            for (const sx of [-1, 1]) {
              for (const sz of [-1, 1]) {
                b.beam([sx * o.w * 0.45, y - 2.6, sz * o.d * 0.45], [sx * cw * 0.48, y - 0.2, sz * cd * 0.48], 0.13, PALETTE.steel);
              }
            }
          }
        }
      }

      // Clerestory Industrial Monitor Roof with Copper Standing Seams & Twin Smokestacks
      b.box(0, o.topY + 0.35, 0, o.w + 1.4, 0.7, o.d + 1.4, PALETTE.bronze);
      for (const s of [-1, 1]) {
        b.box(s * o.w * 0.26, o.topY + 2.1, 0, o.w * 0.62, 0.36, o.d + 1.4, metal(PALETTE.marine, 4), 0, 0, -s * 0.46);
      }
      b.box(0, o.topY + 3.8, 0, o.w * 0.48, 2.2, o.d * 0.76, paint(PALETTE.cream, 23, 3, 1));
      b.box(0, o.topY + 5.1, 0, o.w * 0.56, 0.42, o.d * 0.84, metal(PALETTE.copper, 4));
      chimney(b, -o.w * 0.32, o.topY + 1.5, -o.d * 0.3, 0.62, 8.6, PALETTE.copper);
      chimney(b, o.w * 0.32, o.topY + 1.5, -o.d * 0.3, 0.52, 6.8, PALETTE.steel);

      // External Meshed Counter-Rotating Machine Gears Mounted on Front Steel Bracket!
      if (o.withGears ?? true) {
        const gy = o.baseY + totalH * 0.62;
        const gz = o.d * 0.5 + 1.35;
        b.disc(-1.8, gy, gz - 0.9, 0.55, 2.2, metal(PALETTE.steel), 12);
        b.disc(3.15, gy, gz - 0.9, 0.44, 2.2, metal(PALETTE.steel), 10);
        b.beam([-1.8, gy, gz - 0.6], [-1.8, gy - 3.2, o.d * 0.5], 0.24, PALETTE.bronze);
        b.beam([3.15, gy, gz - 0.6], [3.15, gy - 3.2, o.d * 0.5], 0.24, PALETTE.bronze);
        spurGear(b, -1.8, gy, gz, 3.2, 18, PALETTE.terracotta, 0.14, 0, 0, 0, true);
        spurGear(b, 3.15, gy, gz, 2.05, 12, PALETTE.brass, -0.14 * (18 / 12), 0, 0, PI / 12, true);
      }

      keelUndercarriage(b, 0, o.baseY, 0, Math.max(o.w, o.d) * 0.55, PALETTE.marine);
    },
    yaw,
  );

  colSys.addBox(o.id, o.x, (o.baseY + o.topY) * 0.5 + 2, o.z, o.w * 0.54 + 0.6, totalH * 0.5 + 3.5, o.d * 0.54 + 0.6, yaw);
}

// ============================================================================
// ARCHETYPE 6: SLENDER STEPPED COASTAL LIGHTHOUSE & WATCH-SPIRE
// ============================================================================

export interface LighthouseSpireOpts {
  id: string;
  x: number;
  z: number;
  r: number;
  baseY: number;
  topY: number;
  wallCol?: number;
  roofCol?: number;
  rich?: boolean;
}

export function lighthouseSpire(b: WorldBuilder, colSys: WorldCollisionSystem, o: LighthouseSpireOpts): void {
  const wall = o.wallCol ?? PALETTE.limestone;
  const roof = o.roofCol ?? PALETTE.verdigris;
  const rich = o.rich ?? true;
  const totalH = o.topY - o.baseY;
  const r = o.r;

  b.at(o.x, 0, o.z, () => {
    // Tapered octagonal variegated weathered masonry shaft (no flat repeating brick stripes!)
    b.cyl(0, o.baseY + totalH * 0.5, 0, r, totalH, weatheredStone(wall, 4, Math.max(3, Math.round(totalH * 0.12))), 8, 0.64);
    const rings = Math.max(4, Math.round(totalH / 6.2));
    for (let i = 0; i < rings; i++) {
      const u = i / rings;
      const y = o.baseY + u * totalH;
      const rr = r * (1 - u * 0.36);
      b.cyl(0, y, 0, rr + 0.28, 0.32, PALETTE.bronze, 8);
      if (i % 2 === 0 && y > -4) {
        b.cyl(0, y + 0.36, 0, rr + 0.16, 0.44, paint(PALETTE.sandstone, 7, 6, 1), 8);
      }
      if (i % 2 === 1 && y > -4) {
        // Vertical recessed lancet windows (~40% cozy amber glow, ~60% peacock-blue glass)
        b.sleeve(rr + 0.06, y + 2.4, 2.8, paint(wall, i % 4 === 3 ? 10 : 8, 8, 1), 8);
      }
      if (i === Math.floor(rings * 0.55) && rich) {
        cantileverGallery(b, rr, y, PALETTE.sandstone, 1.15, true, 16);
      }
    }

    // Upper Lantern Observation Deck + Fresnel Caged Beacon Room + Steep Needle Pinnacle
    const topR = r * 0.64;
    cantileverGallery(b, topR, o.topY, wall, 1.25, rich, 16);
    b.cyl(0, o.topY + 2.7, 0, topR * 0.72, 4.6, paint(PALETTE.white, 37, 4, 1, 0), 12);
    b.loop(8, (_i, u) => {
      b.radial(topR * 0.76, o.topY + 2.7, u * TAU, () => b.cyl(0, 0, 0, 0.12, 4.9, PALETTE.bronze, 6));
    });
    flangeBelt(b, topR * 0.88, o.topY + 5.1, PALETTE.brass, 12, 0.1);
    b.cyl(0, o.topY + 8.6, 0, topR * 0.94, 6.8, domeCopper(roof, 8, 1), 8, 0.12);
    b.cyl(0, o.topY + 13.5, 0, 0.16, 5.2, PALETTE.brass, 6);
    ribbedLantern(b, 0, o.topY + 16.2, 0, 0.42);
    flutteringPennant(b, 0, o.topY + 14.5, 0, 4.4, 1.1, 0.4, PALETTE.gold, false);

    if (rich) bundledPipes(b, r * 0.86, o.baseY + 8, totalH * 0.72, 1.1, 2);
    keelUndercarriage(b, 0, o.baseY, 0, r * 0.84, PALETTE.marine);
  });

  colSys.addCylinder(o.id, o.x, o.z, o.baseY - 4, o.topY + 12, r + 0.8);
}

// ============================================================================
// BRIDGES, CRANES, ORRERIES, WINDMILLS, TRAMS & TWO-SEGMENT IK WALKERS
// ============================================================================

export function skyBridge(
  b: WorldBuilder,
  colSys: WorldCollisionSystem,
  id: string,
  x1: number,
  z1: number,
  x2: number,
  z2: number,
  y: number,
  w: number,
  col: number,
  rich = true,
  withWalkers = false,
): void {
  const len = Math.hypot(x2 - x1, z2 - z1);
  const yaw = Math.atan2(z1 - z2, x2 - x1);
  const cx = (x1 + x2) * 0.5;
  const cz = (z1 + z2) * 0.5;

  b.at(
    cx,
    y,
    cz,
    () => {
      b.box(0, -0.32, 0, len, 0.62, w, plates(col, Math.max(2, Math.round(len / 2.4)), 2));
      b.box(0, -0.01, 0, len, 0.08, w - 0.14, flagstone(PALETTE.sandstone, Math.max(2, Math.round(len / 4)), 1));
      const spans = Math.max(3, Math.ceil(len / 3.2));
      const seg = len / spans;
      for (const s of [-1, 1]) {
        const z = s * w * 0.49;
        b.box(0, -1.9, z, len, 0.2, 0.22, PALETTE.rail);
        b.box(0, -0.46, z, len, 0.26, 0.24, PALETTE.brass);
        b.card(0, 0.54, z, len, 1.04, paint(PALETTE.white, 16, Math.max(2, Math.round(len * 0.48)), 1));
        b.box(0, 1.06, z, len, 0.08, 0.08, PALETTE.bronze);
        b.loop(spans, (j) => {
          const x = seg * j - len * 0.5;
          b.beam([x, -0.46, z], [x + seg, -1.9, z], 0.09, PALETTE.steel, 0.13);
          if (rich) b.beam([x, -1.9, z], [x + seg, -0.46, z], 0.072, PALETTE.bronze, 0.12);
          b.box(x, -0.48, z, 0.13, 3.0, 0.15, PALETTE.rail);
          if (rich && j > 0 && j % 3 === 1) {
            streetLamp(b, x, 0, z, 0.74);
          }
        });
      }
      b.loop(spans, (i, u) => b.box(u * len - len * 0.5, -1.82, 0, 0.18, 0.2, w, PALETTE.rail));

      if (withWalkers && len > 16) {
        articulatedWalker(b, 0, 0.04, 0, len * 0.62, Math.min(0.85, w * 0.22), 0.18, 1.05, 1.0, 0);
        articulatedWalker(b, 0, 0.04, 0, len * 0.62, Math.min(0.85, w * 0.22), 0.68, 0.94, 0.96, 0);
      }
    },
    yaw,
  );

  // Automatic oriented bridge deck collider (solid deck & under-truss, open air above & below!)
  colSys.addBox(id, cx, y - 0.65, cz, len * 0.48, 1.65, w * 0.54, yaw);
}

export function harborCrane(
  b: WorldBuilder,
  colSys: WorldCollisionSystem,
  id: string,
  x: number,
  y: number,
  z: number,
  baseYaw: number,
  swingAmp = 0.45,
  swingSpeed = 0.34,
): void {
  b.at(
    x,
    y,
    z,
    () => {
      // Cross-braced 15m steel lattice mast tower
      for (const sx of [-0.78, 0.78]) {
        for (const sz of [-0.78, 0.78]) {
          b.box(sx, 7.5, sz, 0.24, 15, 0.24, PALETTE.steel);
        }
      }
      b.loop(7, (i) => {
        const h = i * 2.1;
        for (const s of [-1, 1]) {
          b.box(0, h, 0.78 * s, 1.72, 0.14, 0.24, PALETTE.brass);
          b.beam([-0.76, h, 0.78 * s], [0.76, h + 2.1, 0.78 * s], 0.1, PALETTE.rail, 0.1);
          b.beam([0.78 * s, h, -0.76], [0.78 * s, h + 2.1, 0.76], 0.1, PALETTE.rail, 0.1);
        }
      });
      b.box(0, 15.2, 0, 3.1, 0.58, 3.1, PALETTE.brass);

      // Animated slewing cabin + twin truss boom + hanging swinging mail crate!
      b.joint(
        (o, t) => {
          o.rotation.y = Math.sin(t * swingSpeed + x * 0.1) * swingAmp;
        },
        () => {
          b.box(0, 16.4, 0, 2.5, 1.9, 2.7, paint(PALETTE.cream, 12, 2, 1));
          for (const s of [-1, 1]) {
            b.beam([-2.4, 15.6, 0.74 * s], [11.5, 20.6, 0.74 * s], 0.22, PALETTE.bronze, 0.16);
            b.beam([-2.4, 14.6, 0.74 * s], [11.5, 20.1, 0.74 * s], 0.18, PALETTE.steel, 0.16);
            b.cable([-2.2, 14.8, 0.74 * s], [1.0, 20.8, 0], 0.03, 0.055, PALETTE.rail, 6);
            b.cable([1.0, 20.8, 0], [11.2, 20.5, 0.74 * s], 0.12, 0.06, PALETTE.ink, 8);
          }
          b.cyl(0, 18.8, 0, 0.16, 4.2, PALETTE.bronze, 10);
          b.at(11.1, 20.3, 0, () => {
            b.joint(
              (o, t) => {
                o.rotation.z = Math.sin(t * 1.15 + z * 0.1) * 0.08;
                o.rotation.x = Math.cos(t * 0.92 + x * 0.1) * 0.06;
              },
              () => {
                for (const s of [-1, 1]) b.cyl(s * 0.24, -4.8, 0, 0.042, 9.6, PALETTE.rail, 5);
                b.box(0, -10.1, 0, 2.1, 1.5, 1.8, paint(PALETTE.white, 34, 1, 1));
              },
            );
          });
        },
      );
    },
    baseYaw,
  );

  colSys.addBox(id, x, y + 8, z, 1.8, 8.5, 1.8, baseYaw);
}

export function armillaryOrrery(b: WorldBuilder, x: number, y: number, z: number, R: number): void {
  b.at(x, y, z, () => {
    b.cyl(0, -R - 2.2, 0, R * 0.42, 4.4, metal(PALETTE.steel, 4), 20, 0.45);
    flangeBelt(b, R * 0.62, -R - 0.5, PALETTE.bronze, 20);
    b.tor(0, 0, 0, R, R * 0.034, PALETTE.brass, 0, 0.35, 48);
    b.tor(0, 0, 0, R * 0.955, R * 0.018, PALETTE.bronze, 0, 0.35, 48);
    b.loop(24, (i, u) => {
      b.at(Math.sin(u * TAU) * R, Math.cos(u * TAU) * R, 0, () => {
        b.box(0, 0, 0, R * 0.022, i % 3 === 0 ? R * 0.11 : R * 0.06, R * 0.05, i % 3 === 0 ? PALETTE.gold : PALETTE.copper);
      }, 0.35, 0, -u * TAU);
    });

    const ringSpecs: ReadonlyArray<readonly [number, number, number, number]> = [
      [0.86, 0.14, PALETTE.gold, PALETTE.verdigris],
      [0.68, -0.22, PALETTE.copper, PALETTE.terracotta],
      [0.5, 0.31, PALETTE.cream, PALETTE.brass],
    ];
    ringSpecs.forEach(([ratio, spd, ringCol, orbCol], idx) => {
      b.joint(
        (o, t) => {
          o.rotation.y = t * spd + idx * 1.1;
          o.rotation.x = 0.48 * (idx + 1) + Math.sin(t * 0.24 + idx) * 0.22;
          o.rotation.z = idx * 0.65;
        },
        () => {
          const rr = R * ratio;
          b.tor(0, 0, 0, rr, R * 0.024, ringCol, 0, 0, 40);
          b.tor(0, 0, 0, rr, R * 0.013, PALETTE.bronze, PI * 0.5, 0, 36);
          b.oval(0, rr, 0, R * 0.095, R * 0.095, R * 0.095, orbCol, 12);
          b.tor(0, rr, 0, R * 0.14, R * 0.009, PALETTE.brass, 1.05, 0, 16);
          ribbedLantern(b, 0, -rr, 0, R * 0.052);
        },
      );
    });

    ribbedLantern(b, 0, 0, 0, R * 0.18);
    b.cyl(0, 0, 0, R * 0.02, R * 2.28, PALETTE.brass, 10);
    ribbedLantern(b, 0, R * 1.2, 0, R * 0.055);
  });
}

/**
 * Unique Grand Cathedral Belfry Crown & Brass Weathervane Spire (replaces duplicate twin orrery
 * so the Astrolabe Observatory remains a 100% one-of-a-kind skyline icon!).
 */
export function grandCathedralCrownSpire(b: WorldBuilder, x: number, y: number, z: number, r: number): void {
  b.at(x, y, z, () => {
    cantileverGallery(b, r * 0.72, 0, PALETTE.limestone, 1.2, true, 16);
    // Open octagonal Gothic iron-filigree belfry lantern carrying a swinging bronze harbor bell
    b.loop(8, (_i, u) => {
      b.radial(r * 0.62, 0, u * TAU, () => {
        b.cyl(0, 3.8, 0, 0.28, 7.6, PALETTE.bronze, 8);
        b.beam([0, 7.4, 0], [0, 12.2, -r * 0.42], 0.22, PALETTE.brass);
        b.oval(0, 8.2, 0.28, 0.24, 0.34, 0.24, PALETTE.gold, 8);
      });
    });
    b.sleeve(r * 0.64, 3.8, 6.2, paint(PALETTE.white, 16, 8, 1), 8);
    // Swinging Grand Bronze Harbor Bell inside open crown lantern!
    b.at(0, 6.4, 0, () => {
      b.joint(
        (o, t) => {
          o.rotation.z = Math.sin(t * 1.45) * 0.22;
        },
        () => {
          b.cyl(0, -1.8, 0, 1.45, 2.4, metal(PALETTE.brass, 3), 14, 0.42);
          b.tor(0, -2.95, 0, 1.48, 0.16, PALETTE.bronze, PI * 0.5, 0, 18);
          b.oval(0, -3.2, 0, 0.36, 0.42, 0.36, PALETTE.gold, 8);
        },
      );
    });
    // Steep ribbed copper Gothic spire pinnacle + spinning golden compass weathervane!
    flangeBelt(b, r * 0.74, 7.8, PALETTE.brass, 12, 0.14);
    b.cyl(0, 13.6, 0, r * 0.68, 11.4, domeCopper(PALETTE.verdigris, 8, 1), 8, 0.08);
    b.cyl(0, 21.8, 0, 0.2, 7.2, PALETTE.brass, 8);
    ribbedLantern(b, 0, 19.6, 0, 0.62);
    // Slowly turning giant golden brass compass-arrow weathervane
    b.at(0, 24.4, 0, () => {
      b.joint(
        (o, t) => {
          o.rotation.y = Math.sin(t * 0.35) * 0.7 + t * 0.12;
        },
        () => {
          b.box(0, 0, 0, 7.4, 0.24, 0.16, PALETTE.gold);
          b.box(3.2, 0, 0, 1.4, 1.25, 0.12, PALETTE.terracotta);
          b.cyl(-3.8, 0, 0, 0.42, 1.2, PALETTE.brass, 6, 0.04, 0, 0, PI * 0.5);
          b.tor(0, 0, 0, 1.35, 0.1, PALETTE.brass, 0, 0, 20);
        },
      );
    });
  });
}

export function windmillRotor(b: WorldBuilder, x: number, y: number, z: number, r: number, yaw: number, speed = 0.28): void {
  b.at(
    x,
    y,
    z,
    () => {
      for (const s of [-1, 1]) b.beam([0, 0, -2.6], [s * r * 0.34, -r * 1.25, -4.6], 0.26, PALETTE.rail);
      b.disc(0, 0, -1.8, 1.05, 4.0, metal(PALETTE.steel, 3), 18);
      b.joint(
        (o, t) => {
          o.rotation.z = speed * t + 0.04 * Math.sin(t * 0.85);
        },
        () => {
          b.loop(8, (i, u) => {
            b.at(
              0,
              0,
              0,
              () => {
                b.box(0, r * 0.52, 0, 0.2, r * 0.98, 0.16, PALETTE.bronze);
                b.box(0.55, r * 0.72, 0, 1.25, r * 0.54, 0.08, paint(i % 2 === 0 ? PALETTE.terracotta : PALETTE.cream, 22, 1, 2), 0, -0.3, 0.1);
                for (const k of [0.54, 0.74, 0.94]) {
                  b.box(0.56, k * r, 0, 1.42, 0.09, 0.11, PALETTE.brass, 0, -0.3, 0.1);
                }
              },
              0,
              0,
              u * TAU,
            );
          });
          b.tor(0, 0, 0, r * 0.38, 0.1, PALETTE.brass, 0, 0, 32);
          b.disc(0, 0, 0, r * 0.18, 1.0, PALETTE.terracotta, 18);
          b.disc(0, 0, 0.55, r * 0.12, 0.32, PALETTE.brass, 12);
        },
      );
    },
    yaw,
  );
}

/**
 * Genuine 8-joint articulated two-segment IK walking skyport citizen!
 * Root racetrack patrol + bobbing torso + 2 swinging arms + 2 upper thighs + 2 bent-knee calves.
 */
export function articulatedWalker(
  b: WorldBuilder,
  x: number,
  y: number,
  z: number,
  walkLen: number,
  turn: number,
  phase: number,
  speed: number,
  scale = 1.0,
  yaw = 0,
): void {
  const loopLen = 2 * walkLen + TAU * turn;
  const coat = b.pick([PALETTE.verdigris, PALETTE.terracotta, PALETTE.cerulean, PALETTE.marine, PALETTE.bronze, PALETTE.ruby, PALETTE.jade, PALETTE.brass]);
  const trousers = b.pick([PALETTE.rail, PALETTE.night, PALETTE.wood]);
  const skin = b.pick([0xe8a878, 0xd48e5e, 0xf2bf94, 0xa8643f]);
  const hat = b.pick([PALETTE.night, PALETTE.bronze, PALETTE.cream, PALETTE.terracotta]);
  const hair = b.pick([PALETTE.ink, PALETTE.bronze, PALETTE.wood, 0x452d26]);
  const stride = 1.24 * scale;
  const armAmp = b.rand(0.84, 1.12);
  const hasHat = b.random() < 0.78;
  let cycle = 0;

  b.at(
    x,
    y,
    z,
    () => {
      // Joint 1: Racetrack path root
      b.joint(
        (o, t) => {
          const dist = (t * speed + phase * loopLen) % loopLen;
          cycle = ((t * speed) / stride + phase * 13) % 1;
          const half = loopLen * 0.5;
          const side = dist > half ? -1 : 1;
          const m = dist % half;
          const a = Math.max(0, (m - walkLen) / turn);
          o.position.set(
            side * (Math.min(m, walkLen) - walkLen * 0.5 + turn * Math.sin(a)),
            0.015 * scale * Math.cos(TAU * cycle),
            side * turn * Math.cos(a),
          );
          o.rotation.y = (side === 1 ? 0 : PI) + a;
          o.scale.setScalar(scale);
        },
        () => {
          // Joint 2: Torso & Head bob/twist
          b.joint(
            (o) => {
              o.position.y = 0.875 - 0.026 * Math.cos(cycle * TAU * 2);
              o.rotation.y = 0.1 * Math.sin(cycle * TAU);
              o.rotation.z = -0.055 + 0.016 * Math.sin(cycle * TAU * 2);
            },
            () => {
              b.cyl(0, 0.195, 0, 0.175, 0.58, coat, 8, 1.16);
              b.oval(0, 0.44, 0, 0.2, 0.155, 0.24, coat, 7);
              b.cyl(0, 0.105, 0, 0.19, 0.05, PALETTE.bronze, 8);
              b.box(0.195, 0.105, 0, 0.026, 0.044, 0.068, PALETTE.brass);
              b.cyl(0, 0.55, 0, 0.135, 0.12, PALETTE.cream, 8);
              b.oval(0.032, 0.725, 0, 0.15, 0.2, 0.15, skin, 9);
              b.oval(-0.024, 0.805, 0, 0.156, 0.142, 0.165, hair, 8);
              if (hasHat) {
                b.cyl(0.036, 0.865, 0, 0.23, 0.034, hat, 9);
                b.cyl(0, 0.942, 0, 0.17, 0.136, hat, 9, 0.82);
                b.cyl(0, 0.902, 0, 0.172, 0.03, PALETTE.copper, 9);
              }
              // Joints 3 & 4: Swinging Left & Right Arms
              for (const s of [-1, 1]) {
                b.at(0, 0.445, 0.22 * s, () => {
                  b.joint(
                    (o) => {
                      o.rotation.z = -s * 0.42 * Math.cos(TAU * cycle) * armAmp;
                    },
                    () => {
                      b.cyl(0, -0.14, 0, 0.078, 0.31, coat, 6, 1.1);
                      b.beam([0, -0.28, 0], [0.09, -0.53, 0], 0.066, coat, 0, 5);
                      b.oval(0.1, -0.56, 0, 0.056, 0.08, 0.062, skin, 6);
                    },
                  );
                });
              }
            },
          );

          // Joints 5..8: Two-Segment Inverse-Kinematics Thigh + Bent-Knee Calf + Boot!
          for (let k = 0; k < 2; k++) {
            let hipAngle = 0;
            let kneeAngle = 0;
            b.joint(
              (o) => {
                const u = (cycle + k * 0.5) % 1;
                const f = Math.max(0, (u - 0.5) * 2);
                const lift = Math.sin(PI * f);
                const dx = u < 0.5 ? 0.31 - u * 1.24 : -0.31 + 0.62 * (f - Math.sin(TAU * f) / TAU);
                const hy = 0.875 - 0.026 * Math.cos(cycle * TAU * 2);
                const dy = hy - 0.1 - 0.15 * lift;
                const ang = Math.atan2(dx, dy);
                const bend = Math.acos(Math.min(1, Math.hypot(dx, dy) / 0.848));
                hipAngle = ang + bend;
                kneeAngle = -2 * bend;
                o.position.set(0, hy, (k - 0.5) * 0.186);
                o.rotation.z = hipAngle;
              },
              () => {
                b.cyl(0, -0.212, 0, 0.088, 0.44, trousers, 6, 1.14);
                b.at(0, -0.424, 0, () => {
                  b.joint(
                    (o) => {
                      o.rotation.z = kneeAngle;
                    },
                    () => {
                      b.cyl(0, -0.212, 0, 0.068, 0.425, trousers, 6, 1.28);
                      b.oval(0.052, -0.44, 0, 0.145, 0.064, 0.088, PALETTE.ink, 6);
                    },
                  );
                });
              },
            );
          }
        },
      );
    },
    yaw,
  );
}

/**
 * Animated Crimson & Brass Elevated Skyport Mail-Tram with 4 spinning spoked wheels!
 */
export function skyportTram(
  b: WorldBuilder,
  cx: number,
  y: number,
  z: number,
  span: number,
  yaw = 0,
  omega = 0.2,
  phase = 0.35,
): void {
  b.at(
    cx,
    y,
    z,
    () => {
      for (const rz of [-0.95, 0.95]) {
        b.box(0, 0.05, rz, span * 2 + 6, 0.08, 0.14, PALETTE.steel);
      }
      b.joint(
        (o, t) => {
          o.position.set(Math.sin(t * omega + phase) * span, 0.025 + 0.018 * Math.sin(t * 8.5), 0);
          o.rotation.z = 0.007 * Math.sin(t * 7.2);
        },
        () => {
          b.box(0, 0.72, 0, 5.4, 0.36, 2.08, plates(PALETTE.ruby, 4));
          b.box(0, 0.48, 0, 5.52, 0.14, 2.18, PALETTE.steel);
          b.box(0, 1.38, 0, 4.9, 0.94, 1.9, paint(PALETTE.terracotta, 3, 5));
          b.box(0, 2.22, 0, 4.82, 1.18, 1.86, paint(PALETTE.cream, 15, 5, 1));
          b.box(0, 2.86, 0, 5.36, 0.18, 2.22, PALETTE.bronze);
          b.oval(0, 2.98, 0, 2.58, 0.24, 1.08, paint(PALETTE.ruby, 22, 5), 14);
          chimney(b, -1.8, 3.04, 0, 0.18, 0.72, PALETTE.bronze);
          b.box(0.25, 3.24, 0, 2.5, 0.42, 1.08, paint(PALETTE.white, 34, 2, 1));
          for (const s of [-1, 1]) {
            b.box(0, 1.5, s * 0.98, 5.0, 0.08, 0.08, PALETTE.brass);
            b.box(0, 2.66, s * 0.96, 4.9, 0.1, 0.1, PALETTE.brass);
            b.oval(s * 2.54, 1.38, 0, 0.18, 0.22, 0.22, paint(PALETTE.white, 37, 2, 1, 0), 8);
            for (const wx of [-1.7, 1.7]) {
              b.at(wx, 0.46, s * 0.98, () => {
                b.joint(
                  (o, t) => {
                    o.rotation.z = (-span * Math.sin(t * omega + phase)) / 0.46;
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
    },
    yaw,
  );
}

/**
 * Hero Sky-Market Delivery Pier deck with inlaid brass compass bullseye, mooring bollards,
 * striped courier kiosk, fluttering pennants, and automatic deck collider.
 */
export function deliveryPierDeck(b: WorldBuilder, colSys: WorldCollisionSystem, pier: PierDef, emblemIdx: number): void {
  const r = pier.radius * 0.74;
  const isLowerBikeQuay = pier.id === "pier-sun-arch";
  b.at(
    pier.x,
    pier.y,
    pier.z,
    () => {
      b.cyl(0, -0.65, 0, r + 0.6, 1.3, ashlar(PALETTE.limestone, 6, 1), 8);
      if (isLowerBikeQuay) {
        // 100% flush inlaid Grand Compass Medallion Plaza — ZERO step, ZERO bridge cover, full 360° unbroken rings!
        b.cyl(0, -0.028, 0, r - 0.15, 0.06, flagstone(PALETTE.sandstone, 4, 4), 24);
        b.tor(0, 0.018, 0, r * 0.72, 0.072, PALETTE.brass, PI * 0.5, 0, 40);
        b.tor(0, 0.018, 0, r * 0.485, 0.062, PALETTE.terracotta, PI * 0.5, 0, 36);
        b.cyl(0, 0.004, 0, r * 0.455, 0.022, paint(PALETTE.white, 18, 1, 1, 0.22), 32);
      } else {
        b.cyl(0, 0.04, 0, r - 0.15, 0.14, timber(PALETTE.sandstone, 4, 4), 8);
        b.tor(0, 0.14, 0, r * 0.72, 0.18, PALETTE.brass, PI * 0.5, 0, 32);
        b.tor(0, 0.14, 0, r * 0.44, 0.12, PALETTE.terracotta, PI * 0.5, 0, 28);
        b.cyl(0, 0.1, 0, r * 0.4, 0.1, paint(PALETTE.white, 18, 1, 1, 0.22), 24);
      }
      keelUndercarriage(b, 0, -1.2, 0, r * 0.62, PALETTE.verdigris);

      b.loop(6, (i, u) => {
        const a = u * TAU + PI / 6;
        // On the lower Sun-Arch cycling piazza, skip the 3 tall mid-plaza flagpole bollards (i=1,3,5)
        // so the Grand Compass Medallion, greenhouse, and wooden ramp sightlines remain 100% open & unobstructed!
        if (isLowerBikeQuay && i % 2 === 1) return;
        b.radial(r * 0.92, 0.1, a, () => {
          b.cyl(0, 0.55, 0, 0.24, 1.1, PALETTE.bronze, 8);
          b.cyl(0, 1.12, 0, 0.3, 0.14, PALETTE.brass, 8);
          if (i % 2 === 0) {
            streetLamp(b, 0, 0, -0.35, 0.86);
          } else {
            // Full grounded bronze mast connecting solidly from inside the bollard (y=0.55) up to the pennant (y=3.55)!
            b.cyl(0, 2.05, 0, 0.072, 3.0, PALETTE.bronze, 6);
            flutteringPennant(b, 0, 3.4, 0, 3.4, 1.0, a + 0.5, i === 1 ? PALETTE.gold : PALETTE.white, true);
          }
        });
      });

      // For Sun-Arch Quay (shared with the wide lower cycling piazza!), place the decorative kiosk on a dedicated
      // cantilevered stone balcony cleanly OUTSIDE the South Quay cycling railing (world z = 36.2, zero cycling snag!)
      const kxLocal = 0;
      const kzLocal = isLowerBikeQuay ? -17.2 : -r * 0.78;
      b.at(kxLocal, 0.08, kzLocal, () => {
        if (isLowerBikeQuay) {
          b.box(0, -0.58, 0.4, 7.6, 1.15, 5.2, ashlar(PALETTE.limestone, 4, 1));
          b.box(0, -1.22, 0.4, 8.0, 0.36, 5.6, metal(PALETTE.bronze));
          b.box(0, -5.2, 0.4, 4.4, 7.8, 3.4, ashlar(PALETTE.sandstone, 2, 3));
        }
        marketShop(b, 4.4, 3.2, 2.6, PALETTE.cream, emblemIdx, PALETTE.terracotta);
        b.box(-2.9, 0.46, 0.9, 0.92, 0.92, 0.92, paint(PALETTE.white, 34, 1, 1));
        b.box(-2.2, 0.42, 1.4, 0.82, 0.82, 0.82, paint(PALETTE.white, 34, 1, 1), 0, 0.45);
        botanicalPlanter(b, 2.9, 0, 0.95, 1.05);
      });
    },
    pier.yaw,
  );

  // Deck collider below surface + full roofed kiosk collider at rear edge so camera/skiff never clip the pier shop!
  colSys.addCylinder(pier.id, pier.x, pier.z, pier.y - 7.5, pier.y + 0.2, r + 0.4);
  const kxLocal = 0;
  const kzLocal = isLowerBikeQuay ? -17.2 : -r * 0.78;
  const cosY = Math.cos(pier.yaw);
  const sinY = Math.sin(pier.yaw);
  const kioskX = pier.x + kxLocal * cosY + kzLocal * sinY;
  const kioskZ = pier.z - kxLocal * sinY + kzLocal * cosY;
  colSys.addBox(`${pier.id}-kiosk`, kioskX, pier.y + 2.8, kioskZ, 2.5, 2.8, 1.8, pier.yaw);
}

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
      const ahead = route(t + 0.28);
      const d = ahead.clone().sub(cur);
      o.position.copy(cur);
      o.position.y += scale * 0.22 * Math.sin(t * 0.8 + seed);
      o.rotation.order = "YXZ";
      o.rotation.set(
        0.042 * Math.sin(seed + t * 0.45),
        -Math.atan2(d.z, d.x),
        Math.atan2(d.y, Math.hypot(d.x, d.z)) * 0.55 + 0.022 * Math.sin(t * 0.74),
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
        if (i !== 4) b.tor(x0, 0, 0, r0 + 0.01, i % 3 === 0 ? 0.044 : 0.024, PALETTE.bronze, 0, PI * 0.5, 24);
      }
      for (const s of [-1, 1]) {
        b.oval(-3.75, s * 1.18, 0, 1.05, 0.96, 0.11, accentCol, 10);
        b.oval(-3.78, -0.22, s * 1.24, 1.08, 0.1, 1.05, hullCol, 10);
        b.beam([1.7, -0.4, s * 1.75], [1.1, -3.3, s * 0.48], 0.036, PALETTE.rail);
        b.beam([-1.7, -0.4, s * 1.75], [-1.1, -3.3, s * 0.48], 0.036, PALETTE.rail);
        b.tor(0.2, 0, s * 2.26, 0.58, 0.05, PALETTE.brass, 0, 0, 16);
        b.disc(0.2, 0, s * 2.25, 0.54, 0.14, accentCol, 18);
      }
      b.cyl(4.6, 0, 0, 0.24, 0.36, PALETTE.brass, 10, 0.16, 0, 0, -PI * 0.5);
      b.oval(0, -3.88, 0, 2.25, 0.52, 0.78, metal(PALETTE.bronze), 16);
      b.box(0.2, -3.32, 0, 2.75, 0.84, 1.12, paint(PALETTE.cream, 15, 4, 1));
      b.box(0.2, -2.86, 0, 3.12, 0.16, 1.36, PALETTE.terracotta);
      b.oval(1.98, -3.6, 0, 0.18, 0.18, 0.18, paint(PALETTE.white, 37, 2, 1, 0), 8);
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
      o.position.set(cx + Math.cos(a) * orbitR, cy + Math.sin(a * 2.1 + phase) * 2.6, cz + Math.sin(a) * orbitR);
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
        b.oval(0, 0, 0, 1.55, 1.7, 1.55, paint(col, 22, 5, 1), 16);
        b.cyl(0, -1.55, 0, 0.5, 1.35, paint(col, 22, 5, 1), 16, 2.7);
        b.cyl(0, 0.08, 0, 1.58, 0.42, metal(PALETTE.cream, 3), 16);
        b.tor(0, 0.36, 0, 1.52, 0.05, PALETTE.brass, PI * 0.5, 0, 18);
        b.loop(4, (_i, u) => b.radial(0.42, -2.7, u * TAU, () => b.cyl(0, 0, 0, 0.02, 1.1, PALETTE.bronze, 5)));
        b.oval(0, -2.4, 0, 0.18, 0.26, 0.18, paint(PALETTE.white, 37, 2, 1, 0), 8);
        b.cyl(0, -3.45, 0, 0.44, 0.6, timber(), 8, 1.18);
      },
    );
  });
}
