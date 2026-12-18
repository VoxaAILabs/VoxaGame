import * as THREE from "three";
import { PALETTE, paint, PI, TAU, type WorldBuilder } from "../scene/builder.ts";
import type { ChimneyEmitterDef, VolumetricShaftDef, WaterfallDef } from "../scene/fx.ts";
import type { BoxCollider, CylinderCollider, PierDef } from "../types.ts";
import {
  ashlar,
  botanicalPlanter,
  cargoAirship,
  chimney,
  clockDial,
  cypressTree,
  deliveryPierDeck,
  festoonCable,
  flagstone,
  flutteringPennant,
  harborTower,
  keelUndercarriage,
  marketShop,
  metal,
  plates,
  ribbedLantern,
  sculptedCloudBank,
  skyBridge,
  skyportTram,
  soaringBird,
  spurGear,
  streetLamp,
  strollingTownsfolk,
  tetheredAerostat,
  tileRoof,
  timber,
  viaductArch,
} from "./architecture.ts";

export interface BuiltWorldLayout {
  piers: PierDef[];
  cylinders: CylinderCollider[];
  boxes: BoxCollider[];
  volumetricShafts: VolumetricShaftDef[];
  chimneyEmitters: ChimneyEmitterDef[];
  waterfalls: WaterfallDef[];
}

export const SKYPORT_PIERS: readonly PierDef[] = [
  { id: "pier-sun-arch", nameKey: "sunArch", x: 0, y: 1.5, z: 12, radius: 13.5, yaw: 0 },
  { id: "pier-astrolabe", nameKey: "astrolabe", x: -40, y: 24, z: -32, radius: 13.5, yaw: 0.72 },
  { id: "pier-aqueduct", nameKey: "aqueduct", x: 38, y: 5, z: 22, radius: 13.5, yaw: -1.15 },
  { id: "pier-drydock", nameKey: "drydock", x: -34, y: 5, z: 36, radius: 13.5, yaw: 2.32 },
  { id: "pier-windmill", nameKey: "windmill", x: 40, y: 23, z: -36, radius: 13.5, yaw: -0.78 },
];

/**
 * Builds the massive, living, multi-layered Brasswind Skyport metropolis:
 *  - 4 unmistakable hero landmarks (Grand Sun-Arch, Astrolabe Observatory, Terraced Aqueduct, Airship Drydock) + Windmill Beacon
 *  - Second & Third layered Viaduct Arches + 22 varied mid/background harbor towers filling every vista behind the Sun-Arch!
 *  - Gliding Elevated Mail-Tram, strolling skyport townsfolk, riveted steel keel undercarriages on every island,
 *    mechanically mounted clockwork gears, soft-edged cumulus cloud sea, and outline-free waterfalls & chimney steam!
 */
export function buildSkyportWorld(b: WorldBuilder): BuiltWorldLayout {
  const cylinders: CylinderCollider[] = [];
  const boxes: BoxCollider[] = [];
  const volumetricShafts: VolumetricShaftDef[] = [];
  const chimneyEmitters: ChimneyEmitterDef[] = [];
  const waterfalls: WaterfallDef[] = [];

  b.district = 1;
  buildGrandSunArch(b, cylinders, boxes, volumetricShafts, chimneyEmitters);

  b.district = 2;
  buildAstrolabeObservatory(b, cylinders, volumetricShafts);

  b.district = 3;
  buildTerracedAqueduct(b, boxes, volumetricShafts, waterfalls);

  b.district = 4;
  buildAirshipDrydock(b, cylinders, boxes, chimneyEmitters);

  b.district = 5;
  buildWindmillBeacon(b, cylinders);

  b.district = 6;
  // Dense layered inner-harbor & skyline skyport metropolis filling the backdrop behind the Grand Sun-Arch!
  buildDenseSkyMetropolis(b, chimneyEmitters);

  SKYPORT_PIERS.forEach((pier, idx) => {
    deliveryPierDeck(b, pier, idx);
  });

  // Rich web of elevated aerial sky-bridges, catenary lantern garlands & skyline cables!
  skyBridge(b, -23, -14, -40, -32, 12, 4.4, PALETTE.bronze, true);
  skyBridge(b, 23, -14, 46, 12, 8, 4.4, PALETTE.steel, true);
  skyBridge(b, -23, -14, -44, 34, 4, 4.2, PALETTE.copper, true);
  skyBridge(b, 23, -14, 48, -46, 18, 3.8, PALETTE.brass, false);
  skyBridge(b, -18, -48, 22, -46, 22, 4.0, PALETTE.bronze, true);
  skyBridge(b, -56, -52, -18, -72, 28, 3.6, PALETTE.steel, false);
  skyBridge(b, 54, -52, 16, -74, 24, 3.6, PALETTE.copper, false);
  skyBridge(b, -48, 8, -23, -14, 7, 3.6, PALETTE.steel, true);
  skyBridge(b, 46, -12, 56, 18, 13, 3.8, PALETTE.bronze, true);
  skyBridge(b, -28, 48, 18, 48, 5, 3.8, PALETTE.steel, true);

  festoonCable(b, [-22, 22, -10], [0, 21.5, -14], 2.4, 16);
  festoonCable(b, [0, 21.5, -14], [22, 22, -10], 2.4, 16);
  festoonCable(b, [-16, 13, -1], [0, 11.5, 4], 1.8, 12);
  festoonCable(b, [0, 11.5, 4], [16, 13, -1], 1.8, 12);
  festoonCable(b, [-22, 25, -40], [22, 24, -44], 3.2, 18);
  festoonCable(b, [-34, 29, -32], [-18, 26, -48], 2.5, 14);

  // Skyline rigging & telegraph steel suspension cables tying towers together
  for (const [p1, p2] of [
    [[-23, 42, -14], [-56, 46, -52]],
    [[23, 42, -14], [54, 42, -52]],
    [[-23, 38, -14], [-62, 52, 54]],
    [[23, 36, -14], [56, 28, 18]],
    [[-18, 48, -72], [22, 52, -76]],
  ] as const) {
    b.cable(p1, p2, 6.5, 0.06, PALETTE.rail, 22);
    b.cable(p1, p2, 8.2, 0.04, PALETTE.ink, 22, (x, y, z, idx) => {
      if (idx % 4 === 2) ribbedLantern(b, x, y - 0.35, z, 0.24);
    });
  }

  b.district = 7;
  buildCloudSeaAndTraffic(b);

  return {
    piers: [...SKYPORT_PIERS],
    cylinders,
    boxes,
    volumetricShafts,
    chimneyEmitters,
    waterfalls,
  };
}

function buildGrandSunArch(
  b: WorldBuilder,
  cylinders: CylinderCollider[],
  boxes: BoxCollider[],
  shafts: VolumetricShaftDef[],
  chimneyEmitters: ChimneyEmitterDef[],
): void {
  const archZ = -14;
  const archR = 23;
  const archBaseY = 2;

  // Monumental Sun-Arch with deep peacock-blue reflective glass portholes (ZERO flat yellow discs!)
  viaductArch(b, 0, archBaseY, archZ, archR, 5.4, 3.6, PALETTE.limestone, 0, true);

  // Left Bastion: SQUARE GABLED CLOCK-BELFRY
  b.at(-23, 0, archZ, () => {
    b.box(0, -13, 0, 10.6, 26, 10.6, ashlar(PALETTE.sandstone, 3, 6));
    keelUndercarriage(b, 0, -24, 0, 6.8, PALETTE.bronze);

    b.box(0, 17, 0, 11.4, 34, 11.4, ashlar(PALETTE.limestone, 3, 7));
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        b.box(sx * 5.8, 15, sz * 5.8, 1.65, 36, 1.65, ashlar(PALETTE.peach, 1, 7));
        b.box(sx * 5.8, 33.4, sz * 5.8, 2.1, 0.9, 2.1, PALETTE.brass);
      }
    }
    // Cantilevered filigree terrace ring wrapping belfry midpoint
    b.box(0, 14.4, 0, 13.8, 0.65, 13.8, PALETTE.bronze);
    for (let s = 0; s < 4; s++) {
      b.at(0, 15.2, 0, () => {
        b.card(0, 0, 6.85, 13.4, 1.1, paint(PALETTE.white, 16, 6, 1));
        b.box(0, 0.56, 6.85, 13.6, 0.09, 0.1, PALETTE.brass);
      }, (s * PI) / 2);
    }
    for (let y = 7; y <= 27; y += 6.2) {
      for (const side of [0, 1, 2, 3]) {
        b.at(
          0,
          y,
          0,
          () => {
            b.box(0, 0, 5.76, 7.8, 4.3, 0.22, paint(PALETTE.limestone, side % 2 === 0 ? 9 : 10, 3, 1));
            b.box(0, -2.3, 5.9, 8.8, 0.36, 0.52, PALETTE.bronze);
          },
          (side * PI) / 2,
        );
      }
    }
    // Projecting Brasswind Clock Face
    b.at(0, 26, 6.05, () => clockDial(b, 4.1));
    // Steep pitched vermilion terracotta gable roof + verdigris belfry cupola
    b.box(0, 34.4, 0, 12.8, 0.9, 12.8, PALETTE.bronze);
    for (const s of [-1, 1]) {
      b.box(s * 3.45, 38.8, 0, 8.5, 0.65, 13.6, tileRoof(PALETTE.terracotta, 4, 2), 0, 0, -s * 0.72);
    }
    b.instance(b.gableGeom(), b.matrix(0, 34.8, 0), 11.6, 7.2, 11.4, ashlar(PALETTE.cream, 3, 2));
    b.box(0, 42.2, 0, 0.65, 0.65, 14.0, PALETTE.brass);
    b.cyl(0, 44.6, 0, 2.25, 4.2, paint(PALETTE.white, 16, 4, 1), 8);
    b.cyl(0, 47.4, 0, 2.7, 2.6, metal(PALETTE.verdigris, 4), 8, 0.14);
    b.cyl(0, 50.6, 0, 0.16, 4.5, PALETTE.brass, 6);
    flutteringPennant(b, 0, 51.6, 0, 5.5, 1.4, 0.25, PALETTE.white, false);
    chimney(b, -4.4, 36, -3.5, 0.78, 8.5, PALETTE.bronze);
    chimneyEmitters.push({ x: -27.4, y: 45.0, z: archZ - 3.5, scale: 3.4, driftX: -0.9, driftZ: -0.25 });
  });
  cylinders.push({ id: "sunarch-belfry", x: -23, z: archZ, yMin: -28, yMax: 52, radius: 7.4 });

  // Right Bastion: OCTAGONAL VERDIGRIS-COPPER HARBOR LIGHTHOUSE
  b.at(23, 0, archZ, () => {
    b.cyl(0, -13, 0, 6.2, 26, ashlar(PALETTE.sandstone, 6, 5), 8);
    keelUndercarriage(b, 0, -24, 0, 6.2, PALETTE.marine);

    b.cyl(0, 18, 0, 6.4, 36, ashlar(PALETTE.limestone, 6, 6), 8, 0.78);
    for (let y = 6; y <= 31; y += 6.2) {
      const rTier = THREE.MathUtils.lerp(6.4, 5.1, y / 36);
      // Alternate warm glowing & sunlit sky-glint windows so lighthouse glows warmly even on shaded faces!
      b.sleeve(rTier + 0.08, y, 3.9, paint(PALETTE.cream, y % 2 === 0 ? 10 : 11, 8, 1), 8);
      b.cyl(0, y - 2.1, 0, rTier + 0.36, 0.38, PALETTE.bronze, 8);
    }
    b.cyl(0, 36.2, 0, 6.7, 0.78, PALETTE.bronze, 8);
    b.sleeve(6.45, 37.25, 1.28, paint(PALETTE.white, 16, 10, 1), 8);
    b.tor(0, 37.9, 0, 6.45, 0.1, PALETTE.brass, PI * 0.5, 0, 24);
    b.cyl(0, 40.4, 0, 3.5, 5.2, paint(PALETTE.white, 37, 4, 1, 0), 12);
    b.loop(8, (_i, u) => b.radial(3.68, 40.4, u * TAU, () => b.cyl(0, 0, 0, 0.16, 5.4, PALETTE.bronze, 6)));
    b.cyl(0, 44.6, 0, 4.5, 3.6, metal(PALETTE.verdigris, 6), 12, 0.35);
    b.cyl(0, 47.4, 0, 1.85, 2.2, PALETTE.brass, 10, 0.15);
    ribbedLantern(b, 0, 49.4, 0, 0.55);
    flutteringPennant(b, 5.8, 39.2, 0, 4.6, 1.2, -0.3, PALETTE.gold, true);
  });
  cylinders.push({ id: "sunarch-lighthouse", x: 23, z: archZ, yMin: -28, yMax: 50, radius: 7.2 });

  // MECHANICALLY MOUNTED INTERLOCKING CLOCKWORK ESCAPEMENT GEARS (with riveted steel shafts & girder brackets — ZERO floating gears!)
  // Left Escapement Pair anchored directly into Left Belfry masonry & arch crown!
  b.box(-11.4, 32.0, archZ + 1.8, 14.5, 0.9, 1.1, plates(PALETTE.steel, 4, 1));
  b.beam([-19.5, 29.5, archZ + 0.5], [-15.5, 29.5, archZ + 3.4], 0.58, PALETTE.bronze);
  b.beam([-15.5, 29.5, archZ + 2.8], [-15.5, 22.0, archZ + 0.8], 0.38, PALETTE.rail);
  b.beam([-7.2, 34.8, archZ + 2.8], [-16.0, 34.8, archZ + 1.2], 0.42, PALETTE.steel);
  b.beam([-7.2, 34.8, archZ + 2.8], [-6.0, 26.8, archZ + 0.5], 0.36, PALETTE.bronze);
  b.disc(-15.5, 29.5, archZ + 2.1, 1.1, 2.6, metal(PALETTE.steel), 14);
  b.disc(-7.2, 34.8, archZ + 2.1, 0.85, 2.6, metal(PALETTE.steel), 12);
  spurGear(b, -15.5, 29.5, archZ + 3.4, 6.4, 24, PALETTE.terracotta, 0.14, 0, 0.04, 0, true);
  spurGear(b, -7.2, 34.8, archZ + 3.4, 3.85, 14, PALETTE.brass, -0.14 * (24 / 14), 0, 0.04, PI / 14, true);

  // Right Escapement Gear firmly bracketed between Right Lighthouse & Sun-Arch haunch!
  b.beam([20.2, 28.5, archZ + 0.4], [15.8, 28.5, archZ + 3.5], 0.56, PALETTE.bronze);
  b.beam([15.8, 28.5, archZ + 2.7], [14.6, 21.5, archZ + 0.5], 0.38, PALETTE.rail);
  b.disc(15.8, 28.5, archZ + 2.0, 1.05, 2.6, metal(PALETTE.steel), 14);
  spurGear(b, 15.8, 28.5, archZ + 3.5, 5.7, 22, PALETTE.brass, -0.16, 0, 0.04, 0, true);

  // Foreground Bustling Market Promenade & Elevated Mail-Tramway linking Sun-Arch to Sun-Arch Quay!
  b.box(0, 0.6, -2, 30, 1.8, 17, flagstone(PALETTE.sandstone, 7, 4));
  b.box(0, -0.5, -2, 30.8, 0.65, 17.6, metal(PALETTE.bronze, 10));
  keelUndercarriage(b, 0, -1.2, -2, 8.8, PALETTE.steel);
  boxes.push({ id: "sunarch-apron", x: 0, y: 0, z: -2, hx: 15, hy: 1.5, hz: 8.5, yaw: 0 });

  // Gliding Crimson & Brass Skyport Mail-Tram running across the promenade!
  skyportTram(b, 0, 1.52, -7.8, 10.5);

  // Lively strolling skyport townsfolk walking the sunlit promenade!
  strollingTownsfolk(b, 0, 1.52, -1.2, 16, 0.05, 1.35, 0);
  strollingTownsfolk(b, 0, 1.52, -1.2, 16, 0.38, 1.15, 0);
  strollingTownsfolk(b, 0, 1.52, -1.2, 16, 0.72, 1.25, 0);
  strollingTownsfolk(b, 0, 1.52, 3.8, 14, 0.21, 1.18, 0);
  strollingTownsfolk(b, 0, 1.52, 3.8, 14, 0.64, 1.32, 0);

  // Colorful illustrated storefronts along promenade flanks (warm striped awnings, crates, cypresses!)
  b.at(-11.8, 1.5, -4.4, () => marketShop(b, 5.4, 4.7, 3.6, PALETTE.limestone, 0, PALETTE.terracotta), PI * 0.5);
  b.at(-11.8, 1.5, 2.0, () => marketShop(b, 5.2, 4.2, 3.5, PALETTE.peach, 1, PALETTE.verdigris), PI * 0.5);
  b.at(11.8, 1.5, -4.4, () => marketShop(b, 5.4, 4.9, 3.6, PALETTE.cream, 3, PALETTE.terracotta), -PI * 0.5);
  b.at(11.8, 1.5, 2.0, () => marketShop(b, 5.2, 4.1, 3.5, PALETTE.sandstone, 7, PALETTE.ruby), -PI * 0.5);
  for (const sx of [-14.2, 14.2]) {
    for (const sz of [-8.2, -0.5, 5.6]) streetLamp(b, sx, 1.5, sz, 0.9);
  }
  cypressTree(b, -9.4, 1.5, 5.4, 5.2);
  cypressTree(b, 9.4, 1.5, 5.4, 5.2);
  botanicalPlanter(b, -6.2, 1.5, 5.8, 1.1);
  botanicalPlanter(b, 6.2, 1.5, 5.8, 1.1);

  // Diagonal volumetric golden sun-shafts slicing right through the Grand Sun-Arch!
  shafts.push(
    { x: -5, y: 17, z: archZ + 3, width: 13.0, length: 46, yaw: 0.22 },
    { x: 5, y: 18, z: archZ - 2, width: 11.5, length: 44, yaw: -0.32 },
  );
}

function buildAstrolabeObservatory(
  b: WorldBuilder,
  cylinders: CylinderCollider[],
  shafts: VolumetricShaftDef[],
): void {
  const ox = -58;
  const oz = -52;
  b.at(ox, 0, oz, () => {
    b.cyl(0, -14, 0, 15.5, 28, ashlar(PALETTE.sandstone, 8, 5), 6, 0.85);
    keelUndercarriage(b, 0, -26, 0, 11.5, PALETTE.marine);

    b.cyl(0, 12, 0, 13.5, 24, ashlar(PALETTE.limestone, 8, 5), 6);
    b.sleeve(13.6, 12, 16, paint(PALETTE.cream, 9, 12, 2), 6);
    b.cyl(0, 24.4, 0, 14.8, 1.2, PALETTE.bronze, 6);
    b.sleeve(14.5, 25.8, 1.4, paint(PALETTE.white, 16, 16, 1), 6);

    b.loop(6, (i, u) => {
      const a = u * TAU;
      b.radial(14.5, 0, a, () => {
        b.box(0, 10, 2.2, 2.2, 28, 3.6, ashlar(PALETTE.peach, 1, 6));
        b.beam([0, 24, 3.2], [0, 36, -2.5], 0.95, PALETTE.limestone, 1.4);
        b.cyl(0, 27.5, 2.2, 1.85, 7.5, ashlar(PALETTE.cream, 3, 2), 6);
        b.cyl(0, 33.4, 2.2, 2.25, 4.6, metal(PALETTE.verdigris, 4), 6, 0.14);
        ribbedLantern(b, 0, 36.2, 2.2, 0.38);
        if (i % 2 === 0) {
          flutteringPennant(b, 0, 36.8, 2.2, 4.5, 1.1, a + 0.5, PALETTE.white, false);
        }
      });
    });

    b.cyl(0, 32.5, 0, 10.2, 15, ashlar(PALETTE.limestone, 6, 3), 12);
    b.sleeve(10.35, 32.5, 9.5, paint(PALETTE.cream, 10, 10, 1), 12);
    b.cyl(0, 40.4, 0, 11.4, 1.1, PALETTE.brass, 12);
    b.sleeve(11.1, 41.6, 1.2, paint(PALETTE.white, 16, 14, 1), 12);
    b.at(0, 42.6, 9.5, () => {
      b.cyl(0, 2.2, 2.6, 1.1, 8.8, metal(PALETTE.brass, 3), 14, 0.72, -0.58);
      b.tor(0, 5.4, 5.8, 0.9, 0.14, PALETTE.bronze, -0.58, 0, 16);
    }, 0.65);

    // COLOSSAL 3-AXIS GIMBALING BRASS ARMILLARY ASTROLABE CROWN
    b.at(0, 58, 0, () => {
      const R = 14.5;
      b.cyl(0, -R - 2.6, 0, 4.2, 5.4, metal(PALETTE.bronze, 4), 16, 0.62);
      b.tor(0, 0, 0, R, 0.52, PALETTE.brass, 0, 0.4, 48);
      b.tor(0, 0, 0, R * 0.95, 0.24, PALETTE.bronze, 0, 0.4, 48);
      b.loop(24, (i, u) => {
        b.at(Math.sin(u * TAU) * R, Math.cos(u * TAU) * R, 0, () => {
          b.box(0, 0, 0, 0.34, i % 3 === 0 ? 1.6 : 0.9, 0.75, i % 3 === 0 ? PALETTE.gold : PALETTE.copper);
        }, 0.4, 0, -u * TAU);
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
            o.rotation.x = 0.45 * (idx + 1) + Math.sin(t * 0.22 + idx) * 0.24;
            o.rotation.z = idx * 0.65;
          },
          () => {
            const rr = R * ratio;
            b.tor(0, 0, 0, rr, 0.34, ringCol, 0, 0, 40);
            b.tor(0, 0, 0, rr, 0.18, PALETTE.bronze, PI * 0.5, 0, 40);
            b.oval(0, rr, 0, 1.35, 1.35, 1.35, orbCol, 12);
            b.tor(0, rr, 0, 1.95, 0.12, PALETTE.brass, 1.1, 0, 18);
            ribbedLantern(b, 0, -rr, 0, 0.72);
          },
        );
      });

      ribbedLantern(b, 0, 0, 0, 2.35);
      b.cyl(0, 0, 0, 0.28, R * 2.32, PALETTE.brass, 10);
      ribbedLantern(b, 0, R * 1.22, 0, 0.78);
    });
  });

  cylinders.push({ id: "astrolabe-citadel", x: ox, z: oz, yMin: -30, yMax: 74, radius: 15.6 });
  shafts.push({ x: ox + 10, y: 48, z: oz + 12, width: 12, length: 48, yaw: 0.8 });
}

function buildTerracedAqueduct(
  b: WorldBuilder,
  boxes: BoxCollider[],
  shafts: VolumetricShaftDef[],
  waterfalls: WaterfallDef[],
): void {
  const ax = 56;
  const az = 18;
  b.at(ax, 0, az, () => {
    const tiers: ReadonlyArray<readonly [number, number, number, number, number]> = [
      [8, 18, -6, 26, 16],
      [0, 9.5, 2, 30, 18],
      [-7, 1.5, 10, 24, 15],
    ];
    tiers.forEach(([tx, ty, tz, tw, td], idx) => {
      b.box(tx, ty - 3.5, tz, tw, 7, td, ashlar(idx % 2 === 0 ? PALETTE.limestone : PALETTE.sandstone, 5, 2));
      b.box(tx, ty + 0.15, tz, tw + 0.6, 0.5, td + 0.6, flagstone(PALETTE.cream, 5, 3));
      b.box(tx, ty - 0.35, tz, tw + 1.0, 0.4, td + 1.0, PALETTE.bronze);
      keelUndercarriage(b, tx, ty - 7.0, tz, Math.min(tw, td) * 0.42, idx === 1 ? PALETTE.copper : PALETTE.bronze);

      b.at(tx - tw * 0.22, ty + 0.4, tz - td * 0.22, () => {
        marketShop(b, 5.4, 4.3, 3.6, PALETTE.cream, 2 + idx * 2, idx === 1 ? PALETTE.verdigris : PALETTE.terracotta);
      }, -0.45);
      b.at(tx + tw * 0.22, ty + 0.4, tz - td * 0.16, () => {
        marketShop(b, 5.0, 3.9, 3.4, PALETTE.peach, 4 + idx, PALETTE.terracotta);
      }, -0.55);
      cypressTree(b, tx - tw * 0.38, ty + 0.4, tz + td * 0.32, 5.5 + idx * 0.6);
      cypressTree(b, tx + tw * 0.36, ty + 0.4, tz + td * 0.3, 4.8);
      botanicalPlanter(b, tx, ty + 0.4, tz + td * 0.38, 1.25);
      streetLamp(b, tx - tw * 0.42, ty + 0.4, tz - td * 0.35, 0.9);
      flutteringPennant(b, tx + tw * 0.44, ty + 4.4, tz + td * 0.42, 4.6, 1.2, -0.8 + idx * 0.3, idx % 2 === 0 ? PALETTE.white : PALETTE.gold, true);
      strollingTownsfolk(b, tx, ty + 0.42, tz + td * 0.14, tw * 0.42, idx * 0.31, 1.15, -0.35);
    });

    // Hanging Botanical Conservatory Glass Dome
    b.at(12, 18.4, -8, () => {
      b.cyl(0, 2.8, 0, 6.2, 5.6, paint(PALETTE.cream, 12, 8, 1), 12);
      b.oval(0, 6.2, 0, 6.3, 4.8, 6.3, metal(PALETTE.verdigris, 6), 14);
      b.tor(0, 5.6, 0, 6.35, 0.22, PALETTE.brass, PI * 0.5, 0, 24);
      ribbedLantern(b, 0, 11.4, 0, 0.52);
    });

    // HANGING ROMAN STONE AQUEDUCT ARCHES CARRYING SHIMMERING AQUAMARINE CANAL
    b.at(-2, 18.5, -2, () => {
      const spanLen = 38;
      b.box(0, 0, -1.75, spanLen, 1.9, 0.75, ashlar(PALETTE.limestone, 7, 1));
      b.box(0, 0, 1.75, spanLen, 1.9, 0.75, ashlar(PALETTE.limestone, 7, 1));
      b.box(0, -1.0, 0, spanLen, 0.65, 4.2, PALETTE.sandstone);
      b.card(0, 0.38, 0, spanLen - 0.6, 2.8, paint(PALETTE.white, 33, 6, 1, -4), -PI * 0.5, 0, 0);
      for (let i = -2; i <= 2; i++) {
        const px = i * 7.6;
        b.box(px, -9.5, 0, 2.3, 17, 3.8, ashlar(PALETTE.sandstone, 1, 4));
        if (i < 2) {
          b.tor(px + 3.8, -2.6, 0, 3.1, 0.65, ashlar(PALETTE.limestone, 3, 1), 0, 0, 16);
        }
      }
    }, -0.32);

    // Stone waterfall spillway lip on front-southwest terrace
    b.at(-10, 4.2, 16.0, () => {
      b.box(0, 0, -1.2, 4.6, 1.4, 3.2, ashlar(PALETTE.limestone, 2, 1));
      b.card(0, 0.74, -1.0, 3.4, 3.2, paint(PALETTE.white, 33, 1, 2, -4), -PI * 0.5, 0, 0);
    }, 0.25);
  });

  // Outline-free translucent multi-layer foaming waterfalls + misty splash pools (rendered in SkyportFxOverlay!)
  waterfalls.push(
    { x: ax - 20.5, y: 4.5, z: az - 8.2, width: 4.6, height: 29, yaw: -1.88 },
    { x: ax - 10.2, y: -4.2, z: az + 16.5, width: 3.4, height: 19, yaw: 0.25 },
  );

  boxes.push({ id: "aqueduct-terraces", x: ax, y: 10, z: az, hx: 18, hy: 16, hz: 15, yaw: -0.32 });
  shafts.push({ x: ax - 14, y: 14, z: az + 2, width: 13, length: 42, yaw: -0.6 });
}

function buildAirshipDrydock(
  b: WorldBuilder,
  cylinders: CylinderCollider[],
  boxes: BoxCollider[],
  chimneyEmitters: ChimneyEmitterDef[],
): void {
  const dx = -52;
  const dz = 46;
  b.at(dx, 0, dz, () => {
    // TALL TAPERING SQUARE-TO-OCTAGONAL HARBOR CLOCK-SPIRE
    b.at(-10, 0, 8, () => {
      b.box(0, -10, 0, 12, 24, 12, ashlar(PALETTE.sandstone, 3, 5));
      keelUndercarriage(b, 0, -21, 0, 7.6, PALETTE.marine);

      b.box(0, 15, 0, 11.4, 30, 11.4, ashlar(PALETTE.limestone, 3, 6));
      for (let y = 6; y <= 26; y += 6.5) {
        for (let s = 0; s < 4; s++) {
          b.at(0, y, 0, () => b.box(0, 0, 5.78, 7.2, 4.1, 0.2, paint(PALETTE.cream, 8 + (s % 4), 3, 1)), (s * PI) / 2);
        }
      }
      b.box(0, 36.5, 0, 12.4, 13, 12.4, ashlar(PALETTE.cream, 3, 3));
      b.box(0, 30.2, 0, 13.4, 0.9, 13.4, PALETTE.bronze);
      b.box(0, 43.2, 0, 13.6, 1.0, 13.6, PALETTE.brass);
      for (let s = 0; s < 4; s++) {
        b.at(0, 36.5, 0, () => b.at(0, 0, 6.4, () => clockDial(b, 4.7)), (s * PI) / 2);
      }
      b.cyl(0, 48, 0, 6.8, 9.5, metal(PALETTE.verdigris, 6), 8, 0.45);
      b.cyl(0, 56.5, 0, 3.2, 8.2, metal(PALETTE.terracotta, 4), 8, 0.1);
      b.cyl(0, 62.5, 0, 0.22, 6, PALETTE.brass, 6);
      ribbedLantern(b, 0, 65.8, 0, 0.62);
      flutteringPennant(b, 0, 63.5, 0, 6.2, 1.5, 0.6, PALETTE.white, false);
    });

    // SUSPENDED IRON-TRUSS AIRSHIP DRYDOCK GANTRY & MOORING CRADLE
    b.at(6, 5, -2, () => {
      b.box(0, -0.8, 0, 22, 1.6, 14, timber(PALETTE.wood, 6, 4));
      b.box(0, -1.9, 0, 22.8, 0.7, 14.8, plates(PALETTE.steel, 6, 1));
      keelUndercarriage(b, 0, -2.2, 0, 8.2, PALETTE.steel);

      for (const sx of [-9.5, 0, 9.5]) {
        for (const sz of [-6.8, 6.8]) {
          b.box(sx, 8.5, sz, 0.9, 17, 0.9, plates(PALETTE.steel, 1, 5));
        }
        b.box(sx, 17.2, 0, 0.95, 1.1, 14.8, plates(PALETTE.bronze, 1, 4));
        b.card(sx, 15.8, 0, 14.4, 2.2, paint(PALETTE.white, 17, 5, 1), 0, PI * 0.5);
        b.beam([sx, 10, -6.6], [sx, 17, -2.4], 0.3, PALETTE.brass);
        b.beam([sx, 10, 6.6], [sx, 17, 2.4], 0.3, PALETTE.brass);
      }
      b.at(0, 9.6, 0, () => {
        b.cyl(-3.5, 0, 0, 3.1, 9.5, paint(PALETTE.terracotta, 22, 5, 1), 20, 0.72, 0, 0, PI * 0.5);
        for (let k = -1; k <= 4; k++) {
          const rx = k * 2.1;
          const rr = 3.2 * Math.cos((k / 5.4) * PI * 0.45);
          b.tor(rx, 0, 0, rr, 0.14, PALETTE.brass, 0, PI * 0.5, 20);
        }
        b.cyl(3.2, 0, 0, 0.18, 12.5, PALETTE.bronze, 8, 1, 0, 0, PI * 0.5);
        b.box(0, -4.8, 0, 7.6, 1.5, 2.4, timber(PALETTE.mahogany, 3, 1));
      });
      b.at(-6.2, 0, 5.2, () => marketShop(b, 5.6, 4.2, 3.4, PALETTE.sandstone, 5, PALETTE.terracotta), PI);
      chimney(b, -9.8, 4.2, 4.2, 0.72, 9.2, PALETTE.copper);

      // SWINGING LATTICE HARBOR CRANE BOOM
      b.at(10.2, 0, -5.8, () => {
        b.box(0, 6.5, 0, 2.6, 13, 2.6, paint(PALETTE.white, 17, 1, 5));
        for (const cx of [-1.25, 1.25]) {
          for (const cz of [-1.25, 1.25]) b.box(cx, 6.5, cz, 0.28, 13, 0.28, PALETTE.steel);
        }
        b.cyl(0, 13.2, 0, 2.0, 0.7, PALETTE.brass, 12);
        b.joint(
          (o, t) => {
            o.rotation.y = -0.75 + Math.sin(t * 0.34) * 0.48;
          },
          () => {
            b.box(0, 14.5, 0, 3.2, 2.3, 3.0, paint(PALETTE.cream, 12, 2, 1));
            b.beam([-3.5, 14.6, 0.8], [13.5, 20.4, 0.8], 0.28, PALETTE.bronze, 0.22);
            b.beam([-3.5, 14.6, -0.8], [13.5, 20.4, -0.8], 0.28, PALETTE.bronze, 0.22);
            b.beam([-3.5, 13.6, 0], [13.5, 19.6, 0], 0.24, PALETTE.steel, 0.24);
            b.cable([-3.2, 14.2, 0], [0.8, 19.5, 0], 0.04, 0.07, PALETTE.rail, 6);
            b.cable([0.8, 19.5, 0], [13.2, 20.2, 0], 0.14, 0.07, PALETTE.ink, 8);
            b.at(13.0, 20.0, 0, () => {
              b.joint(
                (o, t) => {
                  o.rotation.z = Math.sin(t * 1.15) * 0.08;
                  o.rotation.x = Math.cos(t * 0.9) * 0.06;
                },
                () => {
                  b.cyl(0, -4.6, 0, 0.06, 9.2, PALETTE.rail, 6);
                  b.box(0, -9.8, 0, 2.3, 1.9, 2.3, paint(PALETTE.white, 34, 1, 1));
                },
              );
            });
          },
        );
      });
    }, 0.42);
  });

  chimneyEmitters.push({ x: dx - 2.6, y: 18.8, z: dz + 4.8, scale: 3.2, driftX: -0.7, driftZ: 0.45 });
  cylinders.push({ id: "drydock-clockspire", x: dx - 10, z: dz + 8, yMin: -25, yMax: 66, radius: 7.6 });
  boxes.push({ id: "drydock-gantry", x: dx + 6, y: 12, z: dz - 2, hx: 12, hy: 13, hz: 8.5, yaw: 0.42 });
}

function buildWindmillBeacon(b: WorldBuilder, cylinders: CylinderCollider[]): void {
  const wx = 54;
  const wz = -52;
  b.at(wx, 0, wz, () => {
    b.cyl(0, -8, 0, 11.2, 30, ashlar(PALETTE.sandstone, 6, 5), 10, 0.85);
    keelUndercarriage(b, 0, -22, 0, 9.2, PALETTE.copper);
    b.cyl(0, 22, 0, 9.2, 32, ashlar(PALETTE.limestone, 6, 5), 10, 0.72);
    for (let y = 12; y <= 34; y += 7.5) {
      const rr = THREE.MathUtils.lerp(9.2, 6.8, (y - 6) / 32);
      b.sleeve(rr + 0.08, y, 4.4, paint(PALETTE.cream, 10, 9, 1), 10);
      b.cyl(0, y - 2.3, 0, rr + 0.4, 0.42, PALETTE.bronze, 10);
    }
    b.cyl(0, 41.5, 0, 7.6, 8.2, tileRoof(PALETTE.terracotta, 6, 2), 10, 0.14);
    ribbedLantern(b, 0, 46.5, 0, 0.72);
    flutteringPennant(b, 0, 48.2, 0, 5.2, 1.3, -0.5, PALETTE.gold, true);

    for (const [sy, rotY, spd] of [
      [31, -0.75, 0.34],
      [20, 2.38, -0.28],
    ] as const) {
      b.at(
        Math.sin(rotY) * 8.4,
        sy,
        Math.cos(rotY) * 8.4,
        () => {
          b.disc(0, 0, -1.8, 1.25, 3.8, metal(PALETTE.steel), 16);
          b.joint(
            (o, t) => {
              o.rotation.z = t * spd;
            },
            () => {
              const sailR = 11.5;
              b.loop(6, (i, u) => {
                b.at(
                  0,
                  0,
                  0,
                  () => {
                    b.box(0, sailR * 0.52, 0, 0.24, sailR, 0.2, PALETTE.bronze);
                    b.box(0.85, sailR * 0.68, 0.1, 1.9, sailR * 0.56, 0.1, paint(i % 2 === 0 ? PALETTE.terracotta : PALETTE.cream, 22, 1, 2), 0, -0.26, 0.08);
                    b.box(0.85, sailR * 0.45, 0.1, 2.1, 0.12, 0.14, PALETTE.brass, 0, -0.26, 0.08);
                    b.box(0.85, sailR * 0.92, 0.1, 2.1, 0.12, 0.14, PALETTE.brass, 0, -0.26, 0.08);
                  },
                  0,
                  0,
                  u * TAU,
                );
              });
              b.tor(0, 0, 0, sailR * 0.4, 0.14, PALETTE.brass, 0, 0, 32);
              b.disc(0, 0, 0, 1.9, 1.1, PALETTE.terracotta, 16);
              b.disc(0, 0, 0.65, 1.1, 0.34, PALETTE.brass, 12);
            },
          );
        },
        rotY,
      );
    }
  });
  cylinders.push({ id: "windmill-tower", x: wx, z: wz, yMin: -25, yMax: 48, radius: 10.6 });
}

/**
 * Fills the vista behind the Grand Sun-Arch & rings the skyport with 22 varied, colorful
 * Franco-Belgian domed/spired/gabled harbor towers + layered viaduct arches so there is
 * ZERO empty hole behind the arch and ZERO "isolated toy islands" in wide panoramas!
 */
function buildDenseSkyMetropolis(b: WorldBuilder, chimneyEmitters: ChimneyEmitterDef[]): void {
  // Second & Third Monumental Layered Viaduct Arches visible RIGHT THROUGH the Grand Sun-Arch!
  viaductArch(b, 8, 6, -42, 20.5, 4.2, 2.9, PALETTE.marine, -0.26, false);
  viaductArch(b, -12, 14, -70, 22.0, 4.0, 3.0, PALETTE.sandstone, 0.24, false);
  viaductArch(b, 42, 6, -10, 15.5, 3.6, 2.5, PALETTE.peach, -1.18, false);

  // 22 Richly Varied Harbor Towers (Prussian blue, verdigris, vermilion, copper, limestone, sandstone)
  // Carefully sited outside central flight lanes while creating breathtaking layered depth behind the arch!
  const cityTowers: ReadonlyArray<
    readonly [x: number, z: number, r: number, topY: number, baseY: number, wall: number, trim: number, roof: number, style: "domed" | "spired" | "gabled", rich: boolean]
  > = [
    // Inner-North Cathedral & Clockmaker Quarter (Directly visible through the Grand Sun-Arch!)
    [-12, -52, 7.6, 56, -22, PALETTE.marine, PALETTE.sandstone, PALETTE.verdigris, "domed", true],
    [10, -56, 8.8, 64, -24, PALETTE.limestone, PALETTE.peach, PALETTE.terracotta, "domed", true],
    [-2, -78, 10.2, 78, -26, PALETTE.verdigris, PALETTE.cream, PALETTE.brass, "domed", true],
    [24, -68, 7.2, 54, -20, PALETTE.peach, PALETTE.marine, PALETTE.ruby, "spired", true],
    [-28, -72, 7.8, 58, -22, PALETTE.cerulean, PALETTE.cream, PALETTE.terracotta, "gabled", true],
    [4, -96, 9.0, 70, -24, PALETTE.sandstone, PALETTE.verdigris, PALETTE.verdigris, "domed", false],

    // Flanking Mid-Harbor Bastions & Market Guildhouses
    [-46, 8, 6.8, 38, -20, PALETTE.peach, PALETTE.limestone, PALETTE.terracotta, "gabled", true],
    [46, -14, 7.4, 44, -22, PALETTE.marine, PALETTE.brass, PALETTE.verdigris, "domed", true],
    [-34, -2, 5.6, 24, -18, PALETTE.sandstone, PALETTE.cream, PALETTE.ruby, "gabled", true],
    [32, -26, 6.2, 34, -18, PALETTE.limestone, PALETTE.copper, PALETTE.verdigris, "spired", true],
    [-26, 54, 7.2, 42, -20, PALETTE.cerulean, PALETTE.sandstone, PALETTE.terracotta, "domed", true],
    [22, 54, 7.6, 46, -20, PALETTE.sandstone, PALETTE.marine, PALETTE.verdigris, "spired", true],

    // Outer Mid-Distance Sky-City Ring (Dense panoramic depth for 04_wide_skyline_en.png!)
    [-82, -16, 8.2, 52, -22, PALETTE.limestone, PALETTE.terracotta, PALETTE.verdigris, "domed", false],
    [-86, 24, 7.4, 44, -20, PALETTE.marine, PALETTE.peach, PALETTE.terracotta, "spired", false],
    [84, -18, 8.4, 54, -22, PALETTE.peach, PALETTE.bronze, PALETTE.ruby, "domed", false],
    [82, 34, 7.2, 42, -20, PALETTE.cerulean, PALETTE.cream, PALETTE.brass, "gabled", false],
    [-48, -94, 8.8, 66, -24, PALETTE.sandstone, PALETTE.verdigris, PALETTE.terracotta, "domed", false],
    [48, -92, 8.4, 62, -24, PALETTE.marine, PALETTE.cream, PALETTE.verdigris, "spired", false],
    [0, 74, 8.2, 48, -22, PALETTE.peach, PALETTE.limestone, PALETTE.ruby, "domed", false],
    [-68, 74, 7.6, 46, -20, PALETTE.limestone, PALETTE.marine, PALETTE.terracotta, "spired", false],
    [62, 68, 7.8, 44, -20, PALETTE.verdigris, PALETTE.sandstone, PALETTE.brass, "domed", false],
    [16, -34, 5.4, 28, -18, PALETTE.cream, PALETTE.copper, PALETTE.terracotta, "gabled", true],
  ];

  for (const [tx, tz, tr, topY, baseY, wall, trim, roof, style, rich] of cityTowers) {
    harborTower(b, tx, tz, tr, topY, baseY, wall, trim, roof, style, rich);
    // Mount an authentic bronze-framed clock face on the grand central-back cathedral tower!
    if (tx === -2 && tz === -78) {
      b.at(tx, 52, tz + tr + 0.5, () => clockDial(b, 5.4));
    }
    if (tx === 10 && tz === -56) {
      b.at(tx, 42, tz + tr + 0.4, () => clockDial(b, 3.8));
      chimney(b, tx + 4, topY, tz - 3, 0.75, 9.5, PALETTE.copper);
      chimneyEmitters.push({ x: tx + 4, y: topY + 10.2, z: tz - 3, scale: 3.6, driftX: -0.8, driftZ: 0.2 });
    }
  }

  // Secondary cozy sky-market plaza bridge houses with hanging awnings & strolling citizens
  for (const [ix, iy, iz, yaw, roofCol, emb] of [
    [-40, 12, -22, 0.65, PALETTE.terracotta, 2],
    [34, 8, -12, -0.55, PALETTE.verdigris, 4],
    [16, -2, 34, 2.5, PALETTE.terracotta, 6],
  ] as const) {
    b.at(ix, iy, iz, () => {
      b.box(0, -1.3, 0, 13, 2.6, 9.6, ashlar(PALETTE.sandstone, 3, 1));
      keelUndercarriage(b, 0, -2.6, 0, 5.2, PALETTE.bronze);
      b.at(-2.2, 0.1, -1.0, () => marketShop(b, 5.2, 4.1, 3.4, PALETTE.cream, emb, roofCol));
      b.at(3.4, 0.1, 0.8, () => marketShop(b, 4.4, 3.5, 3.0, PALETTE.limestone, emb + 1, PALETTE.verdigris), -0.4);
      cypressTree(b, -4.6, 0.1, 2.6, 4.8);
      streetLamp(b, 4.8, 0.1, 3.2, 0.85);
      flutteringPennant(b, -4.8, 4.4, -2.8, 4.0, 1.0, yaw, PALETTE.gold, true);
    }, yaw);
  }
}

function buildCloudSeaAndTraffic(b: WorldBuilder): void {
  // 1. Dreamy Soft-Edged Sculpted Painterly Cumulus Cloud Sea (NO high-altitude UFO saucer clouds!)
  b.loop(34, (i, u) => {
    const a = u * TAU + b.rand(-0.06, 0.06);
    const r = b.rand(128, 300);
    const x = Math.sin(a) * r;
    const z = Math.cos(a) * r;
    const y = b.rand(-38, -20);
    const sx = b.rand(28, 56);
    const sy = b.rand(10, 20);
    const sz = b.rand(24, 44);
    sculptedCloudBank(b, x, y, z, sx, sy, sz, a + b.rand(-0.5, 0.5), i);
  });

  b.loop(24, (i, u) => {
    const a = u * TAU * 1.618;
    const r = 14 + (i / 24) * 118;
    const sx = b.rand(30, 52);
    const sy = b.rand(9, 15);
    const sz = b.rand(26, 44);
    sculptedCloudBank(b, Math.cos(a) * r, b.rand(-46, -34), Math.sin(a) * r, sx, sy, sz, a, i + 2);
  });

  // 2. Distant silhouetted floating harbor cliff-spires fading softly into peach-lavender aerial haze!
  b.loop(16, (_i, u) => {
    const a = u * TAU + 0.14;
    const r = b.rand(146, 224);
    const rad = b.rand(5.0, 9.2);
    const h = b.rand(30, 74);
    b.radial(r, -28, a, () => {
      const col = b.pick([PALETTE.limestone, PALETTE.sandstone, PALETTE.peach, PALETTE.verdigris, PALETTE.marine]);
      b.cyl(0, h * 0.5, 0, rad, h, ashlar(col, 4, 6), 8, 0.78);
      b.cyl(0, h + rad * 0.55, 0, rad * 0.94, rad * 1.45, metal(b.pick([PALETTE.terracotta, PALETTE.verdigris, PALETTE.brass])), 8, 0.16);
      b.sleeve(rad * 0.92, h * 0.72, 5.4, paint(PALETTE.cream, 10, 6, 1), 8);
    });
  });

  // 3. Four cruising cargo airships patrolling dramatic outer & high skyport lanes
  cargoAirship(
    b,
    1.55,
    PALETTE.terracotta,
    PALETTE.cream,
    (t) => new THREE.Vector3(Math.cos(t * 0.062) * 86, 54 + Math.sin(t * 0.16) * 3.2, Math.sin(t * 0.062) * 78 - 10),
    0.4,
  );
  cargoAirship(
    b,
    1.35,
    PALETTE.verdigris,
    PALETTE.gold,
    (t) => new THREE.Vector3(Math.sin(t * 0.054 + 1.8) * 94, 42 + Math.cos(t * 0.14) * 2.8, Math.cos(t * 0.054 + 1.8) * 88),
    2.1,
  );
  cargoAirship(
    b,
    1.7,
    PALETTE.brass,
    PALETTE.ruby,
    (t) => new THREE.Vector3(-12 + Math.cos(t * 0.045 + 3.4) * 114, 70 + Math.sin(t * 0.12) * 3.5, Math.sin(t * 0.045 + 3.4) * 98),
    3.9,
  );
  cargoAirship(
    b,
    1.12,
    PALETTE.cerulean,
    PALETTE.cream,
    (t) => new THREE.Vector3(18 + Math.sin(t * 0.075 + 4.9) * 68, 32 + Math.cos(t * 0.19) * 2.2, 24 + Math.cos(t * 0.075 + 4.9) * 62),
    5.2,
  );

  // 4. Twelve stylized circling coastal sky-swifts
  for (let i = 0; i < 12; i++) {
    const flock = i % 3;
    const cx = flock === 0 ? 0 : flock === 1 ? 48 : -44;
    const cy = flock === 0 ? 29 + (i % 4) * 3.5 : flock === 1 ? 24 + (i % 4) * 2.5 : 40 + (i % 4) * 3;
    const cz = flock === 0 ? -12 : flock === 1 ? 14 : -34;
    soaringBird(b, cx, cy, cz, 14 + (i % 4) * 4.5, 0.34 + (i % 3) * 0.07, i * 1.15);
  }

  // 5. Ten colorful tethered signal aerostats adding vibrant height cues
  const aerostats: ReadonlyArray<readonly [number, number, number, number, number]> = [
    [-32, 34, 8, 1.15, PALETTE.terracotta],
    [32, 32, -8, 1.05, PALETTE.gold],
    [18, 46, -42, 1.25, PALETTE.verdigris],
    [-22, 50, -62, 1.32, PALETTE.vermilion],
    [68, 28, -12, 1.2, PALETTE.terracotta],
    [-72, 26, 14, 1.18, PALETTE.aqua],
    [12, 24, 54, 1.1, PALETTE.brass],
    [-16, 38, 62, 1.28, PALETTE.ruby],
    [-4, 56, -86, 1.35, PALETTE.gold],
    [42, 52, -74, 1.25, PALETTE.verdigris],
  ];
  aerostats.forEach(([x, y, z, s, col], i) => tetheredAerostat(b, x, y, z, s, col, i * 1.3));
}
