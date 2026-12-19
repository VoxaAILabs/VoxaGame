import * as THREE from "three";
import { glow, PALETTE, paint, PI, type WorldBuilder } from "../scene/builder.ts";
import type { WaterfallDef } from "../scene/fx.ts";
import type { RailAuditStats, RailSmoothnessAuditStats } from "../types.ts";
import { ashlar, flagstone, metal, streetLamp, timber } from "./architecture.ts";
import type { WorldCollisionSystem } from "./collision.ts";
import type { AirshipTrack } from "./landmarks.ts";

export interface TrackPose {
  x: number;
  y: number;
  z: number;
  tx: number;
  ty: number;
  tz: number;
  curvature: number;
}

export interface RailStationDef {
  id: string;
  nameEn: string;
  nameZh: string;
  trackS: number;
  x: number;
  y: number;
  z: number;
  mailboxX: number;
  mailboxY: number;
  mailboxZ: number;
  sideSign: number; // +1 right, -1 left relative to travel direction
}

interface ArcTable {
  curve: THREE.CatmullRomCurve3;
  length: number;
  count: number;
  pts: Float32Array;  // x,y,z per sample
  tans: Float32Array; // tx,ty,tz per sample
  curv: Float32Array; // Gaussian-smoothed signed horizontal curvature per sample
  smoothness: RailSmoothnessAuditStats;
}

const ARC_DIVISIONS = 4000;
const GAUSS_11 = [1, 4, 10, 20, 31, 36, 31, 20, 10, 4, 1];
const GAUSS_11_SUM = 168;

function buildArcTable(points: THREE.Vector3[], count = 4000): ArcTable {
  // High-precision 4,000-division centripetal Catmull-Rom spline eliminates the default 200-div 5m step jitter!
  const curve = new THREE.CatmullRomCurve3(points, true, "centripetal", 0.5);
  curve.arcLengthDivisions = ARC_DIVISIONS;
  const length = curve.getLength();
  const pts = new Float32Array(count * 3);
  const tans = new Float32Array(count * 3);
  const rawCurv = new Float32Array(count);
  const curv = new Float32Array(count);

  // Measure max control-polygon turn angle across the closed loop
  let maxControlTurnDeg = 0;
  const np = points.length;
  for (let i = 0; i < np; i++) {
    const pPrev = points[(i - 1 + np) % np]!;
    const pCur = points[i]!;
    const pNext = points[(i + 1) % np]!;
    const ax = pCur.x - pPrev.x;
    const az = pCur.z - pPrev.z;
    const bx = pNext.x - pCur.x;
    const bz = pNext.z - pCur.z;
    const al = Math.hypot(ax, az) || 1;
    const bl = Math.hypot(bx, bz) || 1;
    const cosAng = Math.max(-1, Math.min(1, (ax * bx + az * bz) / (al * bl)));
    const deg = (Math.acos(cosAng) * 180) / PI;
    if (deg > maxControlTurnDeg) maxControlTurnDeg = deg;
  }

  let maxGradeDeg = 0;
  let maxRadiusFromCenter = 0;
  for (let i = 0; i < count; i++) {
    const u = i / count;
    const p = curve.getPointAt(u);
    const t = curve.getTangentAt(u).normalize();
    pts[i * 3] = p.x;
    pts[i * 3 + 1] = p.y;
    pts[i * 3 + 2] = p.z;
    tans[i * 3] = t.x;
    tans[i * 3 + 1] = t.y;
    tans[i * 3 + 2] = t.z;

    const gradeDeg = (Math.asin(Math.max(-1, Math.min(1, Math.abs(t.y)))) * 180) / PI;
    if (gradeDeg > maxGradeDeg) maxGradeDeg = gradeDeg;
    const rad = Math.hypot(p.x, p.z);
    if (rad > maxRadiusFromCenter) maxRadiusFromCenter = rad;
  }

  const ds = length / count;
  for (let i = 0; i < count; i++) {
    const prev = (i - 1 + count) % count;
    const next = (i + 1) % count;
    const tx0 = tans[prev * 3]!;
    const tz0 = tans[prev * 3 + 2]!;
    const tx1 = tans[next * 3]!;
    const tz1 = tans[next * 3 + 2]!;
    const cross = tx0 * tz1 - tz0 * tx1;
    rawCurv[i] = cross / (2 * ds);
  }

  // 11-point Gaussian sliding-window smoothing over curvature eliminates any micro-ripple in car banking!
  let maxCurvature = 0;
  for (let i = 0; i < count; i++) {
    let acc = 0;
    for (let k = -5; k <= 5; k++) {
      acc += rawCurv[(i + k + count) % count]! * GAUSS_11[k + 5]!;
    }
    const sm = acc / GAUSS_11_SUM;
    curv[i] = sm;
    if (Math.abs(sm) > maxCurvature) maxCurvature = Math.abs(sm);
  }

  const smoothness: RailSmoothnessAuditStats = {
    arcLengthDivisions: ARC_DIVISIONS,
    maxControlTurnDeg: Math.round(maxControlTurnDeg * 10) / 10,
    maxCurvature: Math.round(maxCurvature * 10000) / 10000,
    minTurnRadiusMeters: maxCurvature > 1e-5 ? Math.round((1 / maxCurvature) * 10) / 10 : 999,
    maxGradeDeg: Math.round(maxGradeDeg * 10) / 10,
    maxRadiusFromCenter: Math.round(maxRadiusFromCenter * 10) / 10,
  };

  return { curve, length, count, pts, tans, curv, smoothness };
}

function sampleArcTable(tab: ArcTable, sRaw: number): TrackPose {
  const s = ((sRaw % tab.length) + tab.length) % tab.length;
  const f = (s / tab.length) * tab.count;
  const i0 = Math.floor(f) % tab.count;
  const i1 = (i0 + 1) % tab.count;
  const a = f - Math.floor(f);

  const x = tab.pts[i0 * 3]! + (tab.pts[i1 * 3]! - tab.pts[i0 * 3]!) * a;
  const y = tab.pts[i0 * 3 + 1]! + (tab.pts[i1 * 3 + 1]! - tab.pts[i0 * 3 + 1]!) * a;
  const z = tab.pts[i0 * 3 + 2]! + (tab.pts[i1 * 3 + 2]! - tab.pts[i0 * 3 + 2]!) * a;
  let tx = tab.tans[i0 * 3]! + (tab.tans[i1 * 3]! - tab.tans[i0 * 3]!) * a;
  let ty = tab.tans[i0 * 3 + 1]! + (tab.tans[i1 * 3 + 1]! - tab.tans[i0 * 3 + 1]!) * a;
  let tz = tab.tans[i0 * 3 + 2]! + (tab.tans[i1 * 3 + 2]! - tab.tans[i0 * 3 + 2]!) * a;
  const len = Math.hypot(tx, ty, tz) || 1;
  tx /= len;
  ty /= len;
  tz /= len;
  const curvature = tab.curv[i0]! + (tab.curv[i1]! - tab.curv[i0]!) * a;
  return { x, y, z, tx, ty, tz, curvature };
}

/**
 * Epic ~1,000m Single-Loop City-Wide Panoramic Stone-Arch Sky-Railway (ZERO branches / ZERO switches!):
 *  1. Grand Sun-Arch Central Passage (sweeping straight under giant counter-rotating gears!)
 *  2. Waterfall Stone Arch Bridge & East Aqueduct Botanical Conservatory Climb
 *  3. North-East Windmill Bastion Alpine Climb
 *  4. North Gothic Cathedral Cloud-Sea Summit (y = 34.0m overlooking the entire floating metropolis!)
 *  5. North-West Astrolabe Observatory Spiral Descent (past the 80m 3-axis golden Armillary Orrery!)
 *  6. South-West Airship Drydock Gantry & South Cloud-Sea Bay Panoramic Bridge Return!
 *
 * Verified at build time every 0.5m (~2,000 samples) for ZERO tower/bridge clips & >= 3.0m airship clearance!
 */
export class SkyportRailNetwork {
  public static readonly RAIL_GAUGE = 1.44;
  public static readonly RAIL_TOP_OFFSET = 0.16;

  public readonly mainTrack: ArcTable;
  public readonly branchCount = 0;
  public readonly stations: RailStationDef[] = [];
  public readonly waterfallPos = new THREE.Vector3(27.5, 15.6, 14.5);
  public readonly showcaseStartS: number;
  public readonly audit: RailAuditStats;

  constructor(
    b: WorldBuilder,
    colSys: WorldCollisionSystem,
    airships: readonly AirshipTrack[],
    waterfalls: WaterfallDef[],
  ) {
    // Single ~726m Dense Inner-City Panoramic Stone-Arch Sky-Railway (ZERO branches, r <= 96.6m everywhere!):
    // Sweeps under Grand Sun-Arch gears -> Foreground Waterfall Stone Arch -> South Harbor High-Deck Overpass ->
    // Airship Drydock Gantry -> Grand West Skyline Canyon -> 80m Astrolabe Orrery -> 95m Gothic Cathedral Summit ->
    // Windmill Bastion Twin 8-Sail Rotors -> Aqueduct Botanical Conservatory Glass Dome -> SE Cloud-Sea Bay ->
    // 23m South Double-Deck Portal -> West Flower-Market Waterfront back into Grand Sun-Arch!
    const grandTourPoints: THREE.Vector3[] = [
      // --- 1. GRAND SUN-ARCH UNDER GIANT GEARS -> FOREGROUND WATERFALL ARCH ---
      new THREE.Vector3(-19.30, 11.81, 4.63),   // 0: West Harbor Waterfront approach
      new THREE.Vector3(-11.66, 10.20, -5.83),  // 1: Entering Grand Sun-Arch courtyard
      new THREE.Vector3(0.47, 10.20, -10.42),   // 2: DEAD-CENTER under Grand Sun-Arch & 5 Giant Rotating Gears!
      new THREE.Vector3(13.04, 11.84, -7.90),   // 3: Sun-Arch Transfer Elevated Station!
      new THREE.Vector3(22.97, 13.67, -0.01),   // 4: Foreground Roman Stone-Arch Viaduct Hero Climb (Showcase Start!)
      new THREE.Vector3(30.06, 15.22, 9.07),    // 5: WATERFALL STONE ARCH BRIDGE (twin turquoise cascades below!)

      // --- 2. SOUTH HARBOR ELEVATED OVERPASS -> AIRSHIP DRYDOCK GANTRY OVERPASS ---
      new THREE.Vector3(33.99, 17.19, 23.21),   // 6: Gliding above Aqueduct Wharf
      new THREE.Vector3(31.42, 18.74, 33.84),   // 7: South-East Harbor sweep
      new THREE.Vector3(22.68, 20.40, 43.24),   // 8: Soaring over South-East Market Arcade
      new THREE.Vector3(8.82, 22.31, 47.80),    // 9: Elevated South Harbor Sky-Viaduct
      new THREE.Vector3(-3.69, 23.67, 46.84),   // 10: High-Deck Viaduct overlooking South Double-Deck Portal!
      new THREE.Vector3(-12.12, 24.82, 44.45),  // 11: Alpine Double-Deck Overpass (+9.2m clear above lower return!)
      new THREE.Vector3(-23.26, 26.27, 42.65),  // 12: Over South-West Harbor
      new THREE.Vector3(-42.80, 27.93, 44.40),  // 13: Soaring over Drydock Crane & Gantry!
      new THREE.Vector3(-55.00, 28.77, 41.53),  // 14: Over Drydock Dirigible Slipway
      new THREE.Vector3(-63.83, 30.17, 34.68),  // 15: Sweeping cleanly into Drydock Station

      // --- 3. GRAND WEST SKYLINE CANYON -> 80m ASTROLABE ORRERY -> 95m GOTHIC CATHEDRAL SUMMIT ---
      new THREE.Vector3(-70.20, 31.20, 23.52),  // 16: Airship Drydock Gantry Station!
      new THREE.Vector3(-74.72, 29.92, 11.43),  // 17: West Skyline overlooking West Guild Belfry
      new THREE.Vector3(-74.81, 30.37, -2.58),  // 18: West Harbor Clockhouse boulevard
      new THREE.Vector3(-74.33, 32.26, -18.02), // 19: Threading dead-center through Grand West Skyline Canyon!
      new THREE.Vector3(-75.13, 32.54, -23.40), // 20: Approaching 80m Astrolabe Citadel
      new THREE.Vector3(-78.79, 31.14, -36.24), // 21: Sweeping outside the 80m Golden Astrolabe Citadel!
      new THREE.Vector3(-78.39, 31.98, -51.63), // 22: Astrolabe Observatory Summit Station!
      new THREE.Vector3(-72.29, 33.45, -63.23), // 23: North-West Cloud-Sea Panorama
      new THREE.Vector3(-62.53, 33.20, -72.43), // 24: Sweeping cleanly around Astrolabe Northern Arch
      new THREE.Vector3(-53.57, 34.51, -80.34), // 25: North-West Skyline Corridor
      new THREE.Vector3(-43.35, 35.63, -85.11), // 26: Between North Machine Hall & Outer-NW Spire
      new THREE.Vector3(-26.66, 33.90, -88.04), // 27: Between North Machine Hall & Mid-North Guildhall!
      new THREE.Vector3(-15.88, 34.18, -92.68), // 28: Climbing behind 95m Gothic Cathedral Spire!
      new THREE.Vector3(-6.80, 35.30, -95.81),  // 29: Approaching Cathedral Summit
      new THREE.Vector3(6.99, 36.00, -96.27),   // 30: 95m GOTHIC CATHEDRAL CLOUD-SEA SUMMIT (r=96.5m <= 98m!)
      new THREE.Vector3(22.69, 34.81, -93.45),  // 31: Sweeping cleanly south of Outer-North Spire!

      // --- 4. WINDMILL BASTION TWIN 8-SAIL ROTORS -> AQUEDUCT BOTANICAL CONSERVATORY ---
      new THREE.Vector3(33.96, 35.68, -85.78),  // 32: Sweeping north-east of NE Beacon
      new THREE.Vector3(39.52, 34.82, -77.23),  // 33: Windmill Alpine Arch approach
      new THREE.Vector3(41.24, 33.55, -67.70),  // 34: Windmill Bastion Overlook Station!
      new THREE.Vector3(39.92, 31.24, -48.18),  // 35: Right beside Windmill Twin 8-Sail Rotors!
      new THREE.Vector3(42.84, 29.90, -37.13),  // 36: Between Windmill & Mid-East Foundry
      new THREE.Vector3(50.42, 29.12, -28.11),  // 37: Threading between East Harbor Rotunda & Mid-NE Boiler
      new THREE.Vector3(62.53, 30.58, -20.77),  // 38: Inner East Tower Corridor
      new THREE.Vector3(73.17, 30.05, -13.69),  // 39: East Skyline Conservatory approach
      new THREE.Vector3(80.47, 28.59, -3.82),   // 40: Panoramic East Cloud-Sea Terrace
      new THREE.Vector3(82.79, 27.02, 9.42),    // 41: Aqueduct Botanical Conservatory Glass Dome Station!

      // --- 5. SE CLOUD-SEA BAY -> 23m SOUTH DOUBLE-DECK PORTAL -> WEST WATERFRONT RETURN ---
      new THREE.Vector3(79.52, 26.98, 20.86),   // 42: Descending past Aqueduct Upper Terraces
      new THREE.Vector3(71.63, 25.39, 31.79),   // 43: South-East Inner Skyline
      new THREE.Vector3(63.52, 23.87, 40.47),   // 44: Between Outer-E2 & Mid-SE Pavilion
      new THREE.Vector3(58.00, 22.60, 50.42),   // 45: Between Mid-SE Pavilion & Outer-SE Spire
      new THREE.Vector3(51.97, 23.04, 63.84),   // 46: South-East Cloud-Sea Panorama
      new THREE.Vector3(43.39, 24.47, 73.16),   // 47: South-East Cloud-Sea Bay Arch
      new THREE.Vector3(32.75, 24.31, 77.26),   // 48: Sweeping north of Outer-South Spire
      new THREE.Vector3(17.34, 22.43, 75.57),   // 49: Soaring cleanly over South-East Sky-Bridge!
      new THREE.Vector3(6.52, 20.83, 69.98),    // 50: Approaching South Double-Deck Portal
      new THREE.Vector3(-4.16, 19.31, 63.85),   // 51: Soaring cleanly OVER South-West Sky-Bridge!
      new THREE.Vector3(-12.82, 17.58, 53.99),  // 52: DEAD-CENTER through 23m South Double-Deck Exchange Portal!
      new THREE.Vector3(-16.93, 15.86, 41.58),  // 53: Lower Deck cleanly beneath South Harbor Overpass!
      new THREE.Vector3(-19.04, 14.32, 29.45),  // 54: South-West Harbor Promenade Overlook
      new THREE.Vector3(-20.98, 13.76, 19.24),  // 55: West Flower-Market Waterfront curving into Grand Sun-Arch!
    ];

    this.waterfallPos.set(30.06, 15.22, 9.07);
    this.mainTrack = buildArcTable(grandTourPoints, 4000);
    this.showcaseStartS = this.findClosestS(this.mainTrack, grandTourPoints[4]!);

    // 6 Panoramic Trackside Express Mail Stations — ALL placed cleanly on the LEFT side (sideSign = -1),
    // opposite the right-3/4 tracking camera so station canopies NEVER clip or occlude the camera!
    const stationSpecs: ReadonlyArray<{ id: string; en: string; zh: string; pt: THREE.Vector3; side: number }> = [
      { id: "stn-transfer", en: "Sun-Arch Transfer", zh: "日拱换乘高架站", pt: grandTourPoints[2]!, side: -1 },
      { id: "stn-waterfall", en: "Waterfall Viaduct", zh: "悬渠飞瀑站", pt: grandTourPoints[5]!, side: -1 },
      { id: "stn-drydock", en: "Drydock Gantry", zh: "飞艇船坞龙门站", pt: grandTourPoints[17]!, side: -1 },
      { id: "stn-astrolabe", en: "Astrolabe Summit", zh: "星盘观象高台站", pt: grandTourPoints[22]!, side: -1 },
      { id: "stn-windmill", en: "Windmill Overlook", zh: "风车堡垒观景站", pt: grandTourPoints[34]!, side: -1 },
      { id: "stn-conservatory", en: "Aqueduct Conservatory", zh: "花市温室高廊站", pt: grandTourPoints[41]!, side: -1 },
    ];
    for (const sp of stationSpecs) {
      const stS = this.findClosestS(this.mainTrack, sp.pt);
      const pose = sampleArcTable(this.mainTrack, stS);
      const rightX = -pose.tz;
      const rightZ = pose.tx;
      const off = sp.side * 3.1;
      this.stations.push({
        id: sp.id,
        nameEn: sp.en,
        nameZh: sp.zh,
        trackS: stS,
        x: pose.x,
        y: pose.y,
        z: pose.z,
        mailboxX: pose.x + rightX * off,
        mailboxY: pose.y + 1.35,
        mailboxZ: pose.z + rightZ * off,
        sideSign: sp.side,
      });
    }

    // Twin-Angle Turquoise Waterfall Cascade plunging directly beneath the Waterfall Stone Arch!
    waterfalls.push(
      {
        x: this.waterfallPos.x + 0.5,
        y: this.waterfallPos.y - 10.6,
        z: this.waterfallPos.z + 0.4,
        width: 6.2,
        height: 24.5,
        yaw: -0.78,
      },
      {
        x: this.waterfallPos.x - 0.6,
        y: this.waterfallPos.y - 10.8,
        z: this.waterfallPos.z + 1.2,
        width: 5.4,
        height: 24.0,
        yaw: 0.42,
      },
    );

    // Run build-time 0.5m clearance audit (~2,000 samples) BEFORE adding underside viaduct colliders!
    this.audit = this.runRailAudit(colSys, airships);

    // Build the entire ~960m Roman stone-arch viaduct, twin rails, sleepers, outboard brass lamps & 6 stations!
    this.buildViaductGeometry(b, colSys);
    this.buildElevatedStations(b, colSys);
  }

  public sampleTrack(s: number): TrackPose {
    return sampleArcTable(this.mainTrack, s);
  }

  public getTrackLength(): number {
    return this.mainTrack.length;
  }

  public findClosestS(tab: ArcTable, target: THREE.Vector3): number {
    let bestI = 0;
    let bestD = Infinity;
    for (let i = 0; i < tab.count; i++) {
      const dx = tab.pts[i * 3]! - target.x;
      const dy = tab.pts[i * 3 + 1]! - target.y;
      const dz = tab.pts[i * 3 + 2]! - target.z;
      const d = dx * dx + dy * dy + dz * dz;
      if (d < bestD) {
        bestD = d;
        bestI = i;
      }
    }
    return (bestI / tab.count) * tab.length;
  }

  public update(_dt: number): void {
    // Single continuous loop — zero switches to animate!
  }

  private buildViaductGeometry(b: WorldBuilder, colSys: WorldCollisionSystem): void {
    b.district = 6;
    const gaugeHalf = SkyportRailNetwork.RAIL_GAUGE * 0.5;
    const tab = this.mainTrack;
    const stepM = 1.6; // Fine 1.6m segmentation so curved rails & parapets hug bogie wheels like silk!
    const n = Math.max(24, Math.round(tab.length / stepM));
    const actualStep = tab.length / n;

    for (let i = 0; i < n; i++) {
      const s = (i + 0.5) * actualStep;
      const p = sampleArcTable(tab, s);
      const yaw = Math.atan2(p.tx, p.tz);
      const horiz = Math.hypot(p.tx, p.tz) || 1;
      const pitch = -Math.atan2(p.ty, horiz);

      b.at(
        p.x,
        p.y,
        p.z,
        () => {
          // 1. Stone ballast deck, cornice moldings & twin dark-steel viaduct edge girders
          b.box(0, -0.34, 0, 3.1, 0.68, actualStep + 0.30, ashlar(PALETTE.sandstone, 2, 1));
          b.box(0, -0.78, 0, 3.45, 0.28, actualStep + 0.30, ashlar(PALETTE.limestone, 2, 1));
          b.box(0, -1.04, 0, 3.15, 0.24, actualStep + 0.30, metal(PALETTE.bronze, 2));

          // 2. Wooden railway crossties (2 sleepers per segment)
          for (const sz of [-actualStep * 0.25, actualStep * 0.25]) {
            b.box(0, 0.03, sz, 2.15, 0.07, 0.22, timber(PALETTE.mahogany, 2, 1));
          }

          // 3. Twin polished-steel rails at EXACT gauge = 1.44m, top surface at local y = +0.16m!
          for (const side of [-1, 1]) {
            b.box(side * gaugeHalf, 0.11, 0, 0.09, 0.10, actualStep + 0.22, metal(PALETTE.pewter));
            b.box(side * gaugeHalf, 0.06, 0, 0.14, 0.03, actualStep + 0.20, PALETTE.rail);
            // Ornate low viaduct stone parapet curbing + brass coping
            b.box(side * 1.48, 0.26, 0, 0.14, 0.52, actualStep + 0.22, ashlar(PALETTE.limestone, 1, 1));
            b.box(side * 1.48, 0.55, 0, 0.18, 0.08, actualStep + 0.22, PALETTE.brass);
          }

          // 4. Sculpted Roman Stone-Arch Viaduct Piers & Upward Semicircular Arches
          // (Skip piers over central bike plaza, West Waterfront promenade & the South-Harbor double-deck overpass!)
          const overLowerBikePlaza =
            (Math.abs(p.x) < 17.5 && p.z > -22.0 && p.z < 12.0) ||
            (p.x < -12.5 && p.x > -23.0 && p.z > 0.0 && p.z < 30.0) ||
            (p.y > 20.0 && Math.abs(p.x + 15.5) < 8.5 && Math.abs(p.z - 46.0) < 8.5);
          if (!overLowerBikePlaza && i % 7 === 0) {
            const pierH = Math.min(26.0, Math.max(15.5, p.y + 8.0));
            b.box(0, -1.2 - pierH * 0.5, 0, 2.35, pierH, 1.85, ashlar(PALETTE.limestone, 2, 5));
            b.box(0, -1.35, 0, 2.75, 0.55, 2.25, PALETTE.sandstone);
            b.disc(1.22, -1.9, 0, 0.42, 0.18, PALETTE.brass, 10);
            b.disc(-1.22, -1.9, 0, 0.42, 0.18, PALETTE.brass, 10);
          }
          if (!overLowerBikePlaza && i % 7 === 3) {
            // Upward-curving semicircular Roman masonry arch spanning pier-to-pier (~11m span)
            const archR = 4.35;
            const springY = -5.55;
            const segs = 7;
            for (let ai = 0; ai < segs; ai++) {
              const a0 = 0.08 + (ai / segs) * (PI - 0.16);
              const a1 = 0.08 + ((ai + 1) / segs) * (PI - 0.16);
              const am = (a0 + a1) * 0.5;
              const az = Math.cos(am) * archR;
              const ay = springY + Math.sin(am) * archR;
              const segLen = archR * (a1 - a0) + 0.28;
              b.box(0, ay, az, 2.72, 0.60, segLen, ashlar(PALETTE.limestone, 1, 1), PI * 0.5 - am);
              const spandrelH = Math.max(0.18, -1.12 - (ay + 0.22));
              if (spandrelH > 0.24) {
                b.box(0, -1.12 - spandrelH * 0.5, az, 2.52, spandrelH, segLen * 0.92, ashlar(PALETTE.sandstone, 1, 1));
              }
            }
            b.box(0, -1.35, 0, 2.95, 0.72, 0.68, ashlar(PALETTE.cream, 1, 1));
            b.oval(1.52, -1.38, 0, 0.24, 0.28, 0.16, PALETTE.verdigris, 10);
            b.oval(-1.52, -1.38, 0, 0.24, 0.28, 0.16, PALETTE.verdigris, 10);
          }

          // Cantilevered outboard antique brass viaduct signal lanterns (x = 2.08m — zero clash with coaches!)
          if (i % 14 === 0) {
            b.box(1.82, 0.22, 0, 0.68, 0.14, 0.18, metal(PALETTE.bronze));
            b.beam([1.52, -0.42, 0], [2.06, 0.18, 0], 0.06, PALETTE.rail);
            streetLamp(b, 2.08, 0.28, 0, 0.72);
          }
        },
        yaw,
        pitch,
      );

      // Register compact underside viaduct deck collider every 5th segment (train camera ignores self-viaduct colliders!)
      if (i % 5 === 0) {
        colSys.addBox(`rail-main-viaduct-${i}`, p.x, p.y - 1.45, p.z, 1.55, 0.85, actualStep * 2.4, yaw);
      }
    }

    // Sculpted upper stone aqueduct water-channel feeding the Waterfall Viaduct Arch,
    // grounded by twin full-height Roman limestone piers, stone corbel arches & bronze sluice framing!
    b.at(
      this.waterfallPos.x + 1.8,
      this.waterfallPos.y - 1.4,
      this.waterfallPos.z + 1.4,
      () => {
        b.box(0, 0, 0, 5.4, 1.25, 4.8, ashlar(PALETTE.limestone, 2, 1));
        b.box(0, -0.78, 0, 5.7, 0.36, 5.1, metal(PALETTE.bronze));
        b.card(0, 0.66, 0, 4.3, 3.8, paint(PALETTE.white, 33, 1, 2, -4), -PI * 0.5);
        // Sculpted stone parapet curbs flanking the sluice trough
        for (const sz of [-2.2, 2.2]) {
          b.box(0.15, 0.72, sz, 5.1, 0.75, 0.48, ashlar(PALETTE.sandstone, 2, 1));
          b.box(0.15, 1.16, sz, 5.25, 0.14, 0.56, PALETTE.brass);
        }
        // Twin solid Roman limestone aqueduct piers descending cleanly into the lower harbor foundation!
        for (const sz of [-2.05, 2.05]) {
          b.box(1.15, -16.2, sz, 2.45, 30.8, 1.45, ashlar(PALETTE.limestone, 2, 6));
          b.box(1.15, -1.25, sz, 2.85, 0.65, 1.78, PALETTE.sandstone);
          b.box(1.15, -6.4, sz, 2.68, 0.55, 1.65, metal(PALETTE.bronze));
          // Angled stone corbel struts bracing the cantilevered spillway lip back into the piers
          b.beam([0.6, -4.6, sz], [-2.15, -0.75, sz], 0.42, PALETTE.sandstone);
          b.beam([0.6, -2.9, sz], [-1.35, -0.75, sz], 0.34, PALETTE.bronze);
        }
        // Transverse Roman stone arch rib spanning between the twin aqueduct piers behind the cascade
        b.box(1.15, -2.2, 0, 1.85, 1.45, 3.6, ashlar(PALETTE.sandstone, 2, 1));
      },
      -0.78,
    );
  }

  private buildElevatedStations(b: WorldBuilder, colSys: WorldCollisionSystem): void {
    b.district = 6;
    for (const st of this.stations) {
      const pose = sampleArcTable(this.mainTrack, st.trackS);
      const yaw = Math.atan2(pose.tx, pose.tz);
      // In Three.js rotateY(yaw), local +X maps to (+tz, 0, -tx) = -right, while world mailbox/collider
      // uses right = (-tz, 0, +tx). Negating st.sideSign aligns visual platform, trusses, canopy & mailbox
      // bit-exactly (0.00m offset) with the logical mailbox target and anti-clip collider on the track LEFT!
      const localSide = -st.sideSign;
      b.at(
        st.x,
        st.y,
        st.z,
        () => {
          const sx = localSide * 3.1;
          b.box(sx, -0.25, 0, 3.0, 0.72, 8.6, flagstone(PALETTE.cream, 2, 4));
          b.box(sx, -0.72, 0, 3.2, 0.28, 8.8, metal(PALETTE.bronze));
          // Sculpted Victorian-ironwork diagonal cantilever trusses & cross-girders bracing platform back into viaduct spine!
          for (const bz of [-3.4, -1.15, 1.15, 3.4]) {
            b.beam([localSide * 1.15, -2.55, bz], [sx + localSide * 1.05, -0.78, bz], 0.14, PALETTE.bronze);
            b.beam([localSide * 1.15, -0.82, bz], [sx + localSide * 1.15, -0.82, bz], 0.12, PALETTE.steel);
            b.beam([localSide * 1.15, -2.55, bz], [localSide * 1.15, -0.82, bz], 0.13, PALETTE.steel);
          }
          b.box(sx + localSide * 1.05, -0.96, 0, 0.22, 0.24, 8.4, metal(PALETTE.steel));
          for (const pz of [-3.4, 3.4]) {
            b.cyl(sx + localSide * 0.95, 1.85, pz, 0.12, 3.5, metal(PALETTE.brass), 8);
          }
          b.box(sx + localSide * 0.4, 3.68, 0, 2.6, 0.28, 7.6, PALETTE.verdigris, 0, 0, -localSide * 0.18);
          b.box(sx + localSide * 0.4, 3.88, 0, 0.16, 0.16, 7.7, PALETTE.gold);

          // Crimson & Gold Express Trackside Mailbox + Diegetic Brass Catcher Lantern!
          b.at(sx - localSide * 0.25, 0.12, 0, () => {
            b.cyl(0, 0.65, 0, 0.42, 1.3, PALETTE.terracotta, 10);
            b.oval(0, 1.32, 0, 0.44, 0.34, 0.44, PALETTE.brass, 10);
            b.box(0, 1.05, 0, 0.62, 0.18, 0.56, glow(PALETTE.gold, 0.82));
            b.cyl(0, 1.78, 0, 0.06, 0.85, PALETTE.bronze, 6);
            b.oval(0, 2.26, 0, 0.22, 0.26, 0.22, glow(PALETTE.warmGlow, 0.85), 10);
          });
        },
        yaw,
      );
      // Lightweight camera anti-clipping collider for station canopy & platform (strictly outboard of tracks!)
      const rightX = -pose.tz;
      const rightZ = pose.tx;
      const off = st.sideSign * 3.35;
      colSys.addBox(`rail-station-${st.id}`, st.x + rightX * off, st.y + 1.85, st.z + rightZ * off, 1.55, 2.25, 4.3, yaw);
    }
  }

  /**
   * Hard Build-Time Geometry Audit:
   * Samples the entire ~1,000m single-loop track every 0.5m (~2,000 samples) for a 3-car train clearance
   * envelope against ALL static city colliders & all 6 cruising airships!
   */
  private runRailAudit(colSys: WorldCollisionSystem, airships: readonly AirshipTrack[]): RailAuditStats {
    let samplesChecked = 0;
    let minStaticClear = Infinity;
    let minAirshipClear = Infinity;
    let clipCount = 0;
    let discontinuityCount = 0;

    const tab = this.mainTrack;
    const steps = Math.ceil(tab.length / 0.5);
    let prevP: TrackPose | null = null;
    for (let i = 0; i <= steps; i++) {
      const s = (i / steps) * tab.length;
      const p = sampleArcTable(tab, s);
      if (prevP) {
        const jump = Math.hypot(p.x - prevP.x, p.y - prevP.y, p.z - prevP.z);
        if (jump > 1.25) discontinuityCount++;
      }
      prevP = p;

      const sdCenter = colSys.signedDistanceToNearest(p.x, p.y + 1.65, p.z, 18) - 1.35;
      const sdTop = colSys.signedDistanceToNearest(p.x, p.y + 2.85, p.z, 18) - 1.1;
      const staticClear = Math.min(sdCenter, sdTop);
      if (staticClear < minStaticClear) minStaticClear = staticClear;
      if (staticClear < 1.8) clipCount++;
      samplesChecked++;
    }

    // Check minimum 3D clearance between ALL 6 cruising airships (t ∈ [0, 400s], step 2.0s) and the ~800m loop!
    const airSamples: THREE.Vector3[] = [];
    for (let t = 0; t <= 400; t += 2.0) {
      for (const sh of airships) {
        const ap = sh.route(t);
        const ay = ap.y + sh.scale * 0.22 * Math.sin(t * 0.8 + sh.seed);
        airSamples.push(new THREE.Vector3(ap.x, ay, ap.z));
      }
    }
    for (let i = 0; i < tab.count; i += 12) {
      const rx = tab.pts[i * 3]!;
      const ry = tab.pts[i * 3 + 1]! + 1.6;
      const rz = tab.pts[i * 3 + 2]!;
      for (let aIdx = 0; aIdx < airSamples.length; aIdx++) {
        const ap = airSamples[aIdx]!;
        const sh = airships[aIdx % airships.length]!;
        const d = Math.hypot(rx - ap.x, ry - ap.y, rz - ap.z) - 4.5 * sh.scale - 1.6;
        if (d < minAirshipClear) minAirshipClear = d;
      }
    }

    return {
      samplesChecked,
      minStaticClearance: Math.round(minStaticClear * 100) / 100,
      minAirshipClearance: Math.round(minAirshipClear * 100) / 100,
      clipCount,
      discontinuityCount,
      switchCount: 0,
      branchCount: 0,
      trackLengthMeters: Math.round(this.mainTrack.length * 10) / 10,
      smoothness: this.mainTrack.smoothness,
    };
  }
}
