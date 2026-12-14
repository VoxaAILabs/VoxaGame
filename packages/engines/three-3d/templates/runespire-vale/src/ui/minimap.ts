/**
 * Runespire Vale (圣符峡谷) — High-Craft Topographic Dark-Fantasy MOBA Minimap
 *
 * Architecture:
 *  1. One-time offscreen pre-baked 320×320 (2× Retina) topographic terrain map:
 *     - Analytic heightfield hillshading + contour terraces + SW Order emerald-slate
 *       to NE Crimson obsidian-plum faction color temperature transition
 *     - Winding cerulean Serpent River (`sampleRiverSignedDist`) with depth gradient,
 *       caustic highlights, pebble banks & mid-lane ford
 *     - Carved NW Elder Wyrm Sanctum basin & 8 circular Jungle Camp clearings
 *     - Smoothly rounded ancient flagstone 3-lane roads with beveled verge shadows
 *       and dual concentric runic fortress plazas
 *     - All 298 real map trees (`MAP_TOPOLOGY.trees`) rendered as layered organic
 *       dark-fantasy woodland canopy clusters with ground shadows & sunlit crowns
 *  2. Lightweight live tactical overlay per frame:
 *     - Smooth 168×168 Fog of War projection (throttled & bilinear-filtered)
 *     - Active jungle camp pips, wards, lane minions, river runes, Elder Wyrm emblem
 *     - Sculpted turret shield icons with HP damage arcs & glowing crystal base cores
 *     - Circular champion portrait medallions cropped directly from `portraits-0..2.webp`
 *       with faction rings + player platinum-gold double ring & heading chevron
 *     - Delicate ivory-gold corner-bracket camera viewport frame
 */

import { HEROES } from "../data/heroes.ts";
import {
  BOSS_PIT,
  JUNGLE_CAMPS,
  LANE_PATHS,
  MAP_TOPOLOGY,
  RUNE_SPAWNS,
  sampleGroundHeight,
  sampleRiverSignedDist,
} from "../data/map-topology.ts";
import { FOG_GRID_SIZE } from "../sim/vision.ts";
import type {
  HeroEntity,
  HudSnapshot,
  Locale,
  RenderSnapshot,
  Vec2,
} from "../types.ts";
import { getPortraitAtlasImage } from "./atlas-style.ts";

export const MINIMAP_RESOLUTION = 320;

export interface CameraWorldBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface MinimapFrameContext {
  readonly snapshot: HudSnapshot;
  readonly renderSnapshot?: RenderSnapshot | null;
  readonly fogGrid?: Uint8Array | null;
  readonly exploredGrid?: Uint8Array | null;
  readonly cameraBounds?: CameraWorldBounds | null;
  readonly locale: Locale;
}

const WORLD_HALF = MAP_TOPOLOGY.worldHalfExtent; // 50
const WORLD_SPAN = WORLD_HALF * 2; // 100
const FOG_WORLD_HALF = 72;
const FOG_WORLD_SPAN = 144;
const FOG_RES = 120; // Cropped [-50, 50] slice of the 168x168 fog grid

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function toMapX(wx: number, size: number): number {
  return ((wx + WORLD_HALF) / WORLD_SPAN) * size;
}

function toMapY(wz: number, size: number): number {
  return ((wz + WORLD_HALF) / WORLD_SPAN) * size;
}

/**
 * Deterministic low-frequency painterly noise in [-1, 1] for mossy rock & terrain variation.
 */
function sampleMapNoise(x: number, z: number): number {
  return (
    0.45 * Math.sin(x * 0.27 + z * 0.19) * Math.cos(x * 0.14 - z * 0.31) +
    0.32 * Math.sin(x * 0.63 - z * 0.48 + 1.1) +
    0.23 * Math.cos(x * 1.17 + z * 0.94 - 0.7)
  );
}

/**
 * Deterministic per-tree hash in [0, 1).
 */
function hash2(x: number, z: number, salt: number): number {
  const s = Math.sin(x * 127.1 + z * 311.7 + salt * 74.7) * 43758.5453123;
  return s - Math.floor(s);
}

/**
 * Traces a smooth rounded polyline using quadratic corner fillets so the 3 lanes
 * bend organically around the NW/SE corners instead of harsh polygonal kinks.
 */
function traceRoundedLane(
  ctx: CanvasRenderingContext2D,
  pts: readonly Vec2[],
  size: number,
  cornerRadiusPx: number,
): void {
  if (pts.length < 2) return;
  const mapped = pts.map((p) => ({ x: toMapX(p.x, size), y: toMapY(p.z, size) }));
  ctx.beginPath();
  ctx.moveTo(mapped[0]!.x, mapped[0]!.y);

  if (mapped.length === 2) {
    ctx.lineTo(mapped[1]!.x, mapped[1]!.y);
    return;
  }

  for (let i = 1; i < mapped.length - 1; i++) {
    const prev = mapped[i - 1]!;
    const curr = mapped[i]!;
    const next = mapped[i + 1]!;

    const dx1 = prev.x - curr.x;
    const dy1 = prev.y - curr.y;
    const len1 = Math.hypot(dx1, dy1) || 1;

    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;
    const len2 = Math.hypot(dx2, dy2) || 1;

    const r = Math.min(cornerRadiusPx, len1 * 0.45, len2 * 0.45);
    const ax = curr.x + (dx1 / len1) * r;
    const ay = curr.y + (dy1 / len1) * r;
    const bx = curr.x + (dx2 / len2) * r;
    const by = curr.y + (dy2 / len2) * r;

    ctx.lineTo(ax, ay);
    ctx.quadraticCurveTo(curr.x, curr.y, bx, by);
  }

  const last = mapped[mapped.length - 1]!;
  ctx.lineTo(last.x, last.y);
}

/**
 * Bakes the static 320×320 topographic dark-fantasy valley map once at startup.
 */
function bakeTopographicBase(size: number): HTMLCanvasElement {
  const off = document.createElement("canvas");
  off.width = size;
  off.height = size;
  const ctx = off.getContext("2d");
  if (!ctx) return off;

  // -------------------------------------------------------------------------
  // Pass 1: Analytic Heightfield + Directional Hillshading + Faction Biome + River
  // -------------------------------------------------------------------------
  const imgData = ctx.createImageData(size, size);
  const data = imgData.data;

  // Sun vector from NW upper-left for crisp readable 2D relief shading
  const sunX = -0.56;
  const sunY = 0.69;
  const sunZ = -0.46;
  const gradEps = 0.45;

  for (let py = 0; py < size; py++) {
    const wz = ((py + 0.5) / size) * WORLD_SPAN - WORLD_HALF;
    for (let px = 0; px < size; px++) {
      const wx = ((px + 0.5) / size) * WORLD_SPAN - WORLD_HALF;

      const h = sampleGroundHeight(wx, wz);
      const hx = (sampleGroundHeight(wx + gradEps, wz) - sampleGroundHeight(wx - gradEps, wz)) / (2 * gradEps);
      const hz = (sampleGroundHeight(wx, wz + gradEps) - sampleGroundHeight(wx, wz - gradEps)) / (2 * gradEps);

      const invN = 1 / Math.hypot(-hx, 1, -hz);
      const hill = clamp((-hx * sunX + sunY - hz * sunZ) * invN, 0.2, 1.35);
      const shade = 0.68 + 0.44 * hill;

      const riverSigned = sampleRiverSignedDist(wx, wz);
      const absRiver = Math.abs(riverSigned);
      const edgeDist = Math.max(Math.abs(wx), Math.abs(wz));
      const baseDist = Math.hypot(wx + (wz > wx ? 39 : -39), wz + (wz > wx ? -39 : 39));
      const factionT = smoothstep(-7.5, 7.5, wx - wz); // 0 = SW Order, 1 = NE Citadel
      const n = sampleMapNoise(wx, wz);

      // Base Order Spire mossy emerald-slate vs Crimson Citadel dusky obsidian-plum
      const orderR = 23 + n * 5.5;
      const orderG = 45 + n * 7.5;
      const orderB = 34 + n * 5.0;

      const crimR = 39 + n * 6.5;
      const crimG = 26 + n * 4.5;
      const crimB = 34 + n * 5.5;

      let r = lerp(orderR, crimR, factionT);
      let g = lerp(orderG, crimG, factionT);
      let b = lerp(orderB, crimB, factionT);

      // Highland elevation warmth & moss-stone modulation
      const elevT = smoothstep(0.2, 1.15, h);
      r += elevT * lerp(9, 13, factionT);
      g += elevT * lerp(14, 7, factionT);
      b += elevT * lerp(10, 8, factionT);

      // Elevated fortress high-ground plateau tint + carved stone lip around baseDist ~ 11.4
      const highGroundT = 1 - smoothstep(9.2, 12.6, baseDist);
      if (highGroundT > 0) {
        const hgR = lerp(42, 57, factionT);
        const hgG = lerp(58, 39, factionT);
        const hgB = lerp(52, 43, factionT);
        r = lerp(r, hgR, highGroundT * 0.72);
        g = lerp(g, hgG, highGroundT * 0.72);
        b = lerp(b, hgB, highGroundT * 0.72);
      }

      // Subtle forged-stone terrace ridge highlight at fortress step edge
      const stepLip = Math.exp(-((baseDist - 11.45) ** 2) / 0.55);
      if (stepLip > 0.04) {
        r += stepLip * lerp(24, 28, factionT);
        g += stepLip * lerp(26, 18, factionT);
        b += stepLip * lerp(18, 16, factionT);
      }

      // Topographic contour lines for crisp cartographic legibility
      const contour1 = Math.exp(-((h - 0.34) ** 2) / 0.0016);
      const contour2 = Math.exp(-((h - 0.88) ** 2) / 0.0024);
      const contourDark = 1 - 0.16 * contour1 - 0.14 * contour2;

      r *= shade * contourDark;
      g *= shade * contourDark;
      b *= shade * contourDark;

      // Winding Serpent River (deep cerulean core, caustic shimmer, rocky wet embankment)
      if (absRiver < 5.6 && edgeDist < 46.8) {
        const along = (wx + wz) * Math.SQRT1_2;
        const bankT = 1 - smoothstep(3.15, 5.45, absRiver);
        if (bankT > 0) {
          // Damp gravel/slate shore
          const shoreR = 30 + n * 4;
          const shoreG = 37 + n * 4;
          const shoreB = 42 + n * 5;
          r = lerp(r, shoreR * (0.82 + 0.28 * hill), bankT * 0.78);
          g = lerp(g, shoreG * (0.82 + 0.28 * hill), bankT * 0.78);
          b = lerp(b, shoreB * (0.82 + 0.28 * hill), bankT * 0.78);
        }

        const waterT = 1 - smoothstep(2.45, 3.65, absRiver);
        if (waterT > 0) {
          const centerDepth = 1 - smoothstep(0.0, 2.75, absRiver);
          const ripple =
            0.5 +
            0.5 *
              Math.sin(along * 0.92 + riverSigned * 2.1 + Math.sin(along * 0.34) * 1.6);
          const shimmer = Math.pow(ripple, 3) * (0.45 + 0.55 * centerDepth);

          const deepR = 13 + shimmer * 16;
          const deepG = 46 + shimmer * 32;
          const deepB = 82 + shimmer * 38;

          const shallowR = 23 + shimmer * 12;
          const shallowG = 72 + shimmer * 24;
          const shallowB = 108 + shimmer * 22;

          const wr = lerp(shallowR, deepR, centerDepth);
          const wg = lerp(shallowG, deepG, centerDepth);
          const wb = lerp(shallowB, deepB, centerDepth);

          // Dark shoreline crease right where water meets bank
          const shoreEdge = Math.exp(-((absRiver - 3.15) ** 2) / 0.14);
          r = lerp(r, wr * (1 - 0.24 * shoreEdge), waterT);
          g = lerp(g, wg * (1 - 0.24 * shoreEdge), waterT);
          b = lerp(b, wb * (1 - 0.24 * shoreEdge), waterT);
        }
      }

      // Outer canyon perimeter cliffs framing the playable valley
      if (edgeDist > 44.6) {
        const wallT = smoothstep(44.6, 47.2, edgeDist);
        const rimGlow = Math.exp(-((edgeDist - 45.4) ** 2) / 0.35);
        const cliffR = (13 + n * 3) * (0.76 + 0.32 * hill) + rimGlow * 14;
        const cliffG = (16 + n * 3) * (0.76 + 0.32 * hill) + rimGlow * 14;
        const cliffB = (22 + n * 4) * (0.76 + 0.32 * hill) + rimGlow * 12;
        r = lerp(r, cliffR, wallT);
        g = lerp(g, cliffG, wallT);
        b = lerp(b, cliffB, wallT);
      }

      const idx = (py * size + px) * 4;
      data[idx] = clamp(Math.round(r), 0, 255);
      data[idx + 1] = clamp(Math.round(g), 0, 255);
      data[idx + 2] = clamp(Math.round(b), 0, 255);
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(imgData, 0, 0);

  // -------------------------------------------------------------------------
  // Pass 2: Soft Water Flow Glint Streaks along River
  // -------------------------------------------------------------------------
  ctx.save();
  ctx.lineCap = "round";
  for (let s = -40; s <= 40; s += 4.2) {
    const bend = 0.72 * Math.sin(s * 0.21) + 0.27 * Math.sin(s * 0.54);
    const offset = ((Math.sin(s * 1.9) * 0.85) + bend);
    const wx0 = (s - 1.4) * Math.SQRT1_2 - offset * Math.SQRT1_2;
    const wz0 = (s - 1.4) * Math.SQRT1_2 + offset * Math.SQRT1_2;
    const wx1 = (s + 1.4) * Math.SQRT1_2 - offset * Math.SQRT1_2;
    const wz1 = (s + 1.4) * Math.SQRT1_2 + offset * Math.SQRT1_2;
    ctx.strokeStyle = "rgba(124, 212, 255, 0.14)";
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.moveTo(toMapX(wx0, size), toMapY(wz0, size));
    ctx.lineTo(toMapX(wx1, size), toMapY(wz1, size));
    ctx.stroke();
  }
  ctx.restore();

  // -------------------------------------------------------------------------
  // Pass 3: Ancient Flagstone Three-Lane Roads (Rounded Beveled Cobblestone)
  // -------------------------------------------------------------------------
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const laneGrad = ctx.createLinearGradient(0, size, size, 0);
  laneGrad.addColorStop(0, "#767362"); // Order weathered limestone
  laneGrad.addColorStop(0.5, "#6b6355"); // Mid canyon slate-sandstone
  laneGrad.addColorStop(1, "#6f5b56"); // Citadel scorched ash-stone

  const laneHighlightGrad = ctx.createLinearGradient(0, size, size, 0);
  laneHighlightGrad.addColorStop(0, "rgba(206, 198, 168, 0.30)");
  laneHighlightGrad.addColorStop(0.5, "rgba(188, 174, 144, 0.24)");
  laneHighlightGrad.addColorStop(1, "rgba(198, 164, 148, 0.26)");

  for (const lane of LANE_PATHS) {
    // 3a. Soft dark roadside verge shadow
    traceRoundedLane(ctx, lane.waypoints, size, 18);
    ctx.strokeStyle = "rgba(7, 10, 14, 0.62)";
    ctx.lineWidth = size * 0.068;
    ctx.stroke();

    // 3b. Dark curb stone rim
    traceRoundedLane(ctx, lane.waypoints, size, 18);
    ctx.strokeStyle = "#343430";
    ctx.lineWidth = size * 0.052;
    ctx.stroke();

    // 3c. Main weathered flagstone surface
    traceRoundedLane(ctx, lane.waypoints, size, 18);
    ctx.strokeStyle = laneGrad;
    ctx.lineWidth = size * 0.041;
    ctx.stroke();

    // 3d. Subtle worn center stone crown
    traceRoundedLane(ctx, lane.waypoints, size, 18);
    ctx.strokeStyle = laneHighlightGrad;
    ctx.lineWidth = size * 0.02;
    ctx.stroke();

    // 3e. Subtle flagstone seam rhythm
    traceRoundedLane(ctx, lane.waypoints, size, 18);
    ctx.setLineDash([2.0, 5.8]);
    ctx.strokeStyle = "rgba(18, 20, 24, 0.19)";
    ctx.lineWidth = size * 0.034;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Subtle translucent water wash where Mid Lane crosses the Serpent River at (0, 0)
  const midCx = toMapX(0, size);
  const midCy = toMapY(0, size);
  const fordGrad = ctx.createRadialGradient(midCx, midCy, 2, midCx, midCy, size * 0.052);
  fordGrad.addColorStop(0, "rgba(24, 86, 134, 0.62)");
  fordGrad.addColorStop(0.65, "rgba(20, 72, 114, 0.34)");
  fordGrad.addColorStop(1, "rgba(20, 72, 114, 0)");
  ctx.fillStyle = fordGrad;
  ctx.beginPath();
  ctx.arc(midCx, midCy, size * 0.052, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // -------------------------------------------------------------------------
  // Pass 4: NW Elder Wyrm Sanctum, 2 River Rune Shrines & 8 Jungle Clearings
  // -------------------------------------------------------------------------
  ctx.save();
  // Elder Wyrm Sanctum (-20, -20)
  const bx = toMapX(BOSS_PIT.position.x, size);
  const by = toMapY(BOSS_PIT.position.z, size);
  const bossR = size * 0.058;

  const bossHalo = ctx.createRadialGradient(bx, by, bossR * 0.2, bx, by, bossR * 1.45);
  bossHalo.addColorStop(0, "rgba(74, 168, 240, 0.28)");
  bossHalo.addColorStop(0.6, "rgba(218, 162, 68, 0.16)");
  bossHalo.addColorStop(1, "rgba(12, 22, 36, 0)");
  ctx.fillStyle = bossHalo;
  ctx.beginPath();
  ctx.arc(bx, by, bossR * 1.45, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "#101b29";
  ctx.beginPath();
  ctx.arc(bx, by, bossR, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = "rgba(104, 186, 245, 0.55)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(bx, by, bossR, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = "rgba(232, 178, 82, 0.72)";
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  ctx.arc(bx, by, bossR * 0.72, 0, Math.PI * 2);
  ctx.stroke();

  // 8 cardinal runic notches around Elder Wyrm Sanctum
  for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI) / 4;
    ctx.strokeStyle = k % 2 === 0 ? "rgba(244, 206, 122, 0.68)" : "rgba(110, 198, 255, 0.52)";
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(bx + Math.cos(a) * (bossR * 0.76), by + Math.sin(a) * (bossR * 0.76));
    ctx.lineTo(bx + Math.cos(a) * (bossR * 1.08), by + Math.sin(a) * (bossR * 1.08));
    ctx.stroke();
  }

  // 2 River Rune Shrines
  for (const spawn of RUNE_SPAWNS) {
    const rx = toMapX(spawn.position.x, size);
    const ry = toMapY(spawn.position.z, size);
    ctx.strokeStyle = "rgba(122, 212, 255, 0.34)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(rx, ry, 5.5, 0, Math.PI * 2);
    ctx.stroke();
  }

  // 8 Jungle Camp Clearings
  for (const camp of JUNGLE_CAMPS) {
    const cx = toMapX(camp.position.x, size);
    const cy = toMapY(camp.position.z, size);
    const isOrderCamp = camp.position.z > camp.position.x;
    const campR = 8.6;

    const clearingGrad = ctx.createRadialGradient(cx, cy, 1.5, cx, cy, campR);
    clearingGrad.addColorStop(0, isOrderCamp ? "rgba(56, 68, 52, 0.72)" : "rgba(68, 48, 46, 0.72)");
    clearingGrad.addColorStop(1, "rgba(16, 20, 24, 0)");
    ctx.fillStyle = clearingGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, campR, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = "rgba(186, 158, 102, 0.36)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, campR * 0.72, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();

  // -------------------------------------------------------------------------
  // Pass 5: Dual Runic Fortress Base Plazas (SW Azure & NE Vermilion)
  // -------------------------------------------------------------------------
  ctx.save();
  for (const core of MAP_TOPOLOGY.cores) {
    const fx = toMapX(core.position.x, size);
    const fy = toMapY(core.position.z, size);
    const isAzure = core.team === "azure";
    const plazaR = size * 0.088;

    // Ambient faction aura
    const aura = ctx.createRadialGradient(fx, fy, 4, fx, fy, plazaR * 1.45);
    aura.addColorStop(0, isAzure ? "rgba(66, 174, 255, 0.34)" : "rgba(244, 82, 62, 0.34)");
    aura.addColorStop(0.58, isAzure ? "rgba(44, 114, 186, 0.14)" : "rgba(176, 46, 38, 0.14)");
    aura.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.fillStyle = aura;
    ctx.beginPath();
    ctx.arc(fx, fy, plazaR * 1.45, 0, Math.PI * 2);
    ctx.fill();

    // Dark stone outer foundation
    ctx.fillStyle = isAzure ? "#253340" : "#382428";
    ctx.beginPath();
    ctx.arc(fx, fy, plazaR, 0, Math.PI * 2);
    ctx.fill();

    // Inner flagstone platform
    ctx.fillStyle = isAzure ? "#485660" : "#564245";
    ctx.beginPath();
    ctx.arc(fx, fy, plazaR * 0.78, 0, Math.PI * 2);
    ctx.fill();

    // Concentric forged-bronze & faction rune rings
    ctx.strokeStyle = "rgba(218, 176, 94, 0.62)";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(fx, fy, plazaR * 0.96, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = isAzure ? "rgba(116, 206, 255, 0.55)" : "rgba(255, 118, 92, 0.55)";
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.arc(fx, fy, plazaR * 0.62, 0, Math.PI * 2);
    ctx.stroke();

    // 8 radial sanctuary inlays
    ctx.strokeStyle = "rgba(224, 186, 108, 0.34)";
    ctx.lineWidth = 1;
    for (let k = 0; k < 8; k++) {
      const a = (k * Math.PI) / 4;
      ctx.beginPath();
      ctx.moveTo(fx + Math.cos(a) * (plazaR * 0.34), fy + Math.sin(a) * (plazaR * 0.34));
      ctx.lineTo(fx + Math.cos(a) * (plazaR * 0.92), fy + Math.sin(a) * (plazaR * 0.92));
      ctx.stroke();
    }
  }
  ctx.restore();

  // -------------------------------------------------------------------------
  // Pass 6: All 298 Real Trees — Layered Organic Forest Canopy Clusters
  // -------------------------------------------------------------------------
  const orderBaseColors = ["#0d241b", "#122e21", "#163626", "#1a3524"];
  const orderMidColors = ["#1c4731", "#24573a", "#2b5e3f", "#3f5935"];
  const orderCrownColors = ["#52824c", "#6c9754", "#4d7e60", "#9e8446"];

  const crimBaseColors = ["#211828", "#2d1b26", "#361e22", "#221c2c"];
  const crimMidColors = ["#3f2e4c", "#5b3033", "#69342f", "#4b3247"];
  const crimCrownColors = ["#8a6a92", "#b56246", "#a35044", "#ad745a"];

  const trees = MAP_TOPOLOGY.trees;

  // 6a. Ground drop shadows (SE offset)
  ctx.save();
  ctx.fillStyle = "rgba(5, 8, 12, 0.56)";
  for (let i = 0; i < trees.length; i++) {
    const t = trees[i]!;
    const tx = toMapX(t.x, size) + 1.5;
    const ty = toMapY(t.z, size) + 2.0;
    const r = (t.radius / WORLD_SPAN) * size * 1.48;
    ctx.beginPath();
    ctx.arc(tx, ty, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // 6b. Deep canopy base silhouettes
  ctx.save();
  for (let i = 0; i < trees.length; i++) {
    const t = trees[i]!;
    const tx = toMapX(t.x, size);
    const ty = toMapY(t.z, size);
    const r = (t.radius / WORLD_SPAN) * size * 1.42;
    const isCrimson = t.x > t.z;
    const pick = Math.floor(hash2(t.x, t.z, 1) * 4) % 4;
    ctx.fillStyle = isCrimson ? crimBaseColors[pick]! : orderBaseColors[pick]!;
    ctx.beginPath();
    ctx.arc(tx, ty, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // 6c. Mid-tone organic foliage lobes
  for (let i = 0; i < trees.length; i++) {
    const t = trees[i]!;
    const tx = toMapX(t.x, size);
    const ty = toMapY(t.z, size);
    const r = (t.radius / WORLD_SPAN) * size * 1.12;
    const isCrimson = t.x > t.z;
    const hA = hash2(t.x, t.z, 2);
    const hB = hash2(t.x, t.z, 3);
    const pick = Math.floor(hA * 4) % 4;
    ctx.fillStyle = isCrimson ? crimMidColors[pick]! : orderMidColors[pick]!;
    const ox = (hA - 0.5) * 1.4 - 0.45;
    const oy = (hB - 0.5) * 1.4 - 0.45;
    ctx.beginPath();
    ctx.arc(tx + ox, ty + oy, r * 0.86, 0, Math.PI * 2);
    ctx.fill();
  }

  // 6d. Crisp NW sunlit crown highlights
  ctx.globalAlpha = 0.52;
  for (let i = 0; i < trees.length; i++) {
    const t = trees[i]!;
    const tx = toMapX(t.x, size);
    const ty = toMapY(t.z, size);
    const r = (t.radius / WORLD_SPAN) * size * 0.62;
    const isCrimson = t.x > t.z;
    const hC = hash2(t.x, t.z, 4);
    const pick = Math.floor(hC * 4) % 4;
    ctx.fillStyle = isCrimson ? crimCrownColors[pick]! : orderCrownColors[pick]!;
    ctx.beginPath();
    ctx.arc(tx - r * 0.55, ty - r * 0.55, r * 0.72, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // -------------------------------------------------------------------------
  // Pass 7: Atmospheric Inner Vignette for Dark-Epic Frame Cohesion
  // -------------------------------------------------------------------------
  ctx.save();
  const vig = ctx.createRadialGradient(
    size * 0.5,
    size * 0.5,
    size * 0.36,
    size * 0.5,
    size * 0.5,
    size * 0.72,
  );
  vig.addColorStop(0, "rgba(0, 0, 0, 0)");
  vig.addColorStop(1, "rgba(5, 8, 13, 0.36)");
  ctx.fillStyle = vig;
  ctx.fillRect(0, 0, size, size);
  ctx.restore();

  return off;
}

export class RunespireMinimapRenderer {
  private readonly size: number;
  private baseCanvas: HTMLCanvasElement | null = null;
  private fogCanvas: HTMLCanvasElement | null = null;
  private fogCtx: CanvasRenderingContext2D | null = null;
  private fogImageData: ImageData | null = null;
  private fogRawAlpha: Uint8Array = new Uint8Array(FOG_RES * FOG_RES);
  private fogBlurAlpha: Uint8Array = new Uint8Array(FOG_RES * FOG_RES);
  private exploredRawAlpha: Uint8Array = new Uint8Array(FOG_RES * FOG_RES);
  private exploredBlurAlpha: Uint8Array = new Uint8Array(FOG_RES * FOG_RES);
  private readonly campLastKnownActive = new Map<number, boolean>();
  private readonly campExpectedRespawnAt = new Map<number, number>();
  private lastFogUpdateTimeSec = -999;

  constructor(size = MINIMAP_RESOLUTION) {
    this.size = size;
  }

  public ensureBaked(): void {
    if (this.baseCanvas || typeof document === "undefined") return;
    this.baseCanvas = bakeTopographicBase(this.size);
    const fogCanvas = document.createElement("canvas");
    fogCanvas.width = FOG_RES;
    fogCanvas.height = FOG_RES;
    this.fogCanvas = fogCanvas;
    this.fogCtx = fogCanvas.getContext("2d");
    if (this.fogCtx) {
      this.fogImageData = this.fogCtx.createImageData(FOG_RES, FOG_RES);
    }
  }

  public resetFogCache(): void {
    this.lastFogUpdateTimeSec = -999;
    this.campLastKnownActive.clear();
    this.campExpectedRespawnAt.clear();
  }

  public render(canvas: HTMLCanvasElement, frame: MinimapFrameContext): void {
    if (canvas.width !== this.size || canvas.height !== this.size) {
      canvas.width = this.size;
      canvas.height = this.size;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    this.ensureBaked();
    const s = this.size;
    const { snapshot, renderSnapshot, fogGrid, exploredGrid, cameraBounds, locale } = frame;

    // 1. Pre-baked high-detail topographic terrain base
    if (this.baseCanvas) {
      ctx.drawImage(this.baseCanvas, 0, 0, s, s);
    } else {
      ctx.fillStyle = "#131e19";
      ctx.fillRect(0, 0, s, s);
    }

    // 2. Smooth 2-tier Fog of War overlay (Unexplored vs Explored Shroud vs Lit Vision)
    this.drawFogOverlay(
      ctx,
      s,
      snapshot,
      fogGrid ?? renderSnapshot?.fogGrid ?? null,
      exploredGrid ?? renderSnapshot?.exploredGrid ?? null,
    );

    // 3. Subtle jungle camp pips (fog-respecting memory), wards & lane minions
    if (renderSnapshot) {
      this.drawCampPips(ctx, s, snapshot, renderSnapshot);
      this.drawWards(ctx, s, snapshot, renderSnapshot);
      this.drawMinions(ctx, s, renderSnapshot);
    }

    // 4. River Runes & Elder Wyrm Emblem
    this.drawRiverRunes(ctx, s, snapshot);
    this.drawBossCrest(ctx, s, snapshot);

    // 5. Sculpted Defense Towers & Base Cores
    this.drawTowers(ctx, s, snapshot);
    this.drawCores(ctx, s, snapshot);

    // 6. Circular Hero Portrait Medallions (enemies -> allies -> player on top)
    this.drawHeroes(ctx, s, snapshot, locale);

    // 7. Delicate Ivory-Gold Camera Viewport Frame
    if (cameraBounds) {
      this.drawCameraFrame(ctx, s, cameraBounds);
    }
  }

  private drawFogOverlay(
    ctx: CanvasRenderingContext2D,
    size: number,
    snapshot: HudSnapshot,
    fogGrid: Uint8Array | null,
    exploredGrid: Uint8Array | null,
  ): void {
    if (!this.fogCanvas || !this.fogCtx || !this.fogImageData) return;

    const dt = Math.abs(snapshot.timeSec - this.lastFogUpdateTimeSec);
    if (dt >= 0.1 || this.lastFogUpdateTimeSec < 0) {
      this.lastFogUpdateTimeSec = snapshot.timeSec;
      const raw = this.fogRawAlpha;
      const blur = this.fogBlurAlpha;
      const expRaw = this.exploredRawAlpha;
      const expBlur = this.exploredBlurAlpha;
      const hasExplored = Boolean(exploredGrid && exploredGrid.length === FOG_GRID_SIZE * FOG_GRID_SIZE);

      if (fogGrid && fogGrid.length === FOG_GRID_SIZE * FOG_GRID_SIZE) {
        // Sample the [-50, 50] playable square from the unified 168x168 [-72, 72] fog & explored buffers
        for (let py = 0; py < FOG_RES; py++) {
          const wz = ((py + 0.5) / FOG_RES) * WORLD_SPAN - WORLD_HALF;
          const gz = clamp(
            Math.floor(((wz + FOG_WORLD_HALF) / FOG_WORLD_SPAN) * FOG_GRID_SIZE),
            0,
            FOG_GRID_SIZE - 1,
          );
          const rowOff = gz * FOG_GRID_SIZE;
          for (let px = 0; px < FOG_RES; px++) {
            const wx = ((px + 0.5) / FOG_RES) * WORLD_SPAN - WORLD_HALF;
            const gx = clamp(
              Math.floor(((wx + FOG_WORLD_HALF) / FOG_WORLD_SPAN) * FOG_GRID_SIZE),
              0,
              FOG_GRID_SIZE - 1,
            );
            const cellIdx = rowOff + gx;
            const outIdx = py * FOG_RES + px;
            const visVal = fogGrid[cellIdx] ?? 0;
            raw[outIdx] = visVal;
            expRaw[outIdx] = hasExplored ? (exploredGrid![cellIdx] ?? visVal) : visVal;
          }
        }
      } else {
        // Graceful fallback when fog buffer isn't provided (soft vision circles around allied units)
        raw.fill(0);
        expRaw.fill(0);
        const viewers: Array<{ x: number; z: number; r: number }> = [];
        for (const t of snapshot.towers) {
          if (!t.dead && t.team === snapshot.player.team) {
            viewers.push({ x: t.x, z: t.z, r: 14 });
          }
        }
        for (const c of snapshot.cores) {
          if (!c.dead && c.team === snapshot.player.team) {
            viewers.push({ x: c.x, z: c.z, r: 16 });
          }
        }
        for (const h of snapshot.heroes) {
          if (!h.dead && h.team === snapshot.player.team) {
            viewers.push({ x: h.x, z: h.z, r: 15 });
          }
        }
        for (let py = 0; py < FOG_RES; py++) {
          const wz = ((py + 0.5) / FOG_RES) * WORLD_SPAN - WORLD_HALF;
          for (let px = 0; px < FOG_RES; px++) {
            const wx = ((px + 0.5) / FOG_RES) * WORLD_SPAN - WORLD_HALF;
            let vis = 0;
            for (let k = 0; k < viewers.length; k++) {
              const v = viewers[k]!;
              if ((wx - v.x) ** 2 + (wz - v.z) ** 2 <= v.r * v.r) {
                vis = 255;
                break;
              }
            }
            const outIdx = py * FOG_RES + px;
            raw[outIdx] = vis;
            expRaw[outIdx] = vis;
          }
        }
      }

      // 3x3 box blur for silky organic fog boundaries (zero blocky grid artifacts)
      for (let y = 0; y < FOG_RES; y++) {
        const y0 = y > 0 ? y - 1 : 0;
        const y2 = y < FOG_RES - 1 ? y + 1 : FOG_RES - 1;
        for (let x = 0; x < FOG_RES; x++) {
          const x0 = x > 0 ? x - 1 : 0;
          const x2 = x < FOG_RES - 1 ? x + 1 : FOG_RES - 1;
          const sumVis =
            raw[y0 * FOG_RES + x0]! +
            raw[y0 * FOG_RES + x]! +
            raw[y0 * FOG_RES + x2]! +
            raw[y * FOG_RES + x0]! +
            raw[y * FOG_RES + x]! +
            raw[y * FOG_RES + x2]! +
            raw[y2 * FOG_RES + x0]! +
            raw[y2 * FOG_RES + x]! +
            raw[y2 * FOG_RES + x2]!;
          const sumExp =
            expRaw[y0 * FOG_RES + x0]! +
            expRaw[y0 * FOG_RES + x]! +
            expRaw[y0 * FOG_RES + x2]! +
            expRaw[y * FOG_RES + x0]! +
            expRaw[y * FOG_RES + x]! +
            expRaw[y * FOG_RES + x2]! +
            expRaw[y2 * FOG_RES + x0]! +
            expRaw[y2 * FOG_RES + x]! +
            expRaw[y2 * FOG_RES + x2]!;
          const outIdx = y * FOG_RES + x;
          blur[outIdx] = Math.round(sumVis / 9);
          expBlur[outIdx] = Math.round(sumExp / 9);
        }
      }

      // 2-tier Fog of War shading:
      // - Unexplored: deep obsidian-indigo (~190..202/255 alpha)
      // - Explored shroud: moody slate-indigo (~138..152/255 alpha)
      // - Lit current vision: 0 alpha (crisp full terrain clarity)
      const img = this.fogImageData.data;
      const unexploredAlpha = 190 + snapshot.duskFactor * 12;
      const exploredAlpha = 138 + snapshot.duskFactor * 14;
      for (let i = 0; i < FOG_RES * FOG_RES; i++) {
        const vis = blur[i]! / 255;
        const exp = expBlur[i]! / 255;
        const fogBaseAlpha = lerp(unexploredAlpha, exploredAlpha, exp);
        const alpha = Math.round((1 - vis) * fogBaseAlpha);
        const o = i * 4;
        img[o] = Math.round(lerp(5, 9, exp));
        img[o + 1] = Math.round(lerp(9, 15, exp));
        img[o + 2] = Math.round(lerp(18, 28, exp));
        img[o + 3] = alpha;
      }
      this.fogCtx.putImageData(this.fogImageData, 0, 0);
    }

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.fogCanvas, 0, 0, size, size);
    ctx.restore();
  }

  private drawCampPips(
    ctx: CanvasRenderingContext2D,
    size: number,
    snapshot: HudSnapshot,
    renderSnapshot: RenderSnapshot,
  ): void {
    const activeCampIds = new Set<number>();
    const visibleCampIds = new Set<number>();

    if (renderSnapshot.camps && renderSnapshot.camps.length > 0) {
      for (const c of renderSnapshot.camps) {
        if (!this.campLastKnownActive.has(c.id)) {
          // All 8 jungle camps spawn at match start; assume alive until scouted empty
          this.campLastKnownActive.set(c.id, true);
        }
        if (c.visible) {
          visibleCampIds.add(c.id);
          const alive = c.stacks > 0;
          this.campLastKnownActive.set(c.id, alive);
          if (!alive && c.spawnInSec > 0) {
            this.campExpectedRespawnAt.set(c.id, snapshot.timeSec + c.spawnInSec);
          } else if (alive) {
            this.campExpectedRespawnAt.delete(c.id);
          }
        } else if (this.campLastKnownActive.get(c.id) === false) {
          const expectedRespawn = this.campExpectedRespawnAt.get(c.id);
          if (expectedRespawn !== undefined && snapshot.timeSec >= expectedRespawn) {
            this.campLastKnownActive.set(c.id, true);
            this.campExpectedRespawnAt.delete(c.id);
          }
        }
        if (this.campLastKnownActive.get(c.id)) {
          activeCampIds.add(c.id);
        }
      }
    } else {
      for (const n of renderSnapshot.neutrals) {
        if (!n.dead && !n.isBoss && n.visibleToPlayer) {
          activeCampIds.add(n.campId);
          visibleCampIds.add(n.campId);
        }
      }
    }

    ctx.save();
    for (const camp of JUNGLE_CAMPS) {
      if (!activeCampIds.has(camp.id)) continue;
      const cx = toMapX(camp.position.x, size);
      const cy = toMapY(camp.position.z, size);
      const isLive = visibleCampIds.has(camp.id);
      const r = isLive ? 3.2 : 2.7;
      ctx.fillStyle = isLive ? "rgba(240, 194, 98, 0.94)" : "rgba(210, 168, 86, 0.44)";
      ctx.strokeStyle = isLive ? "#10141c" : "rgba(16, 20, 28, 0.55)";
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.moveTo(cx, cy - r);
      ctx.lineTo(cx + r, cy);
      ctx.lineTo(cx, cy + r);
      ctx.lineTo(cx - r, cy);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawWards(
    ctx: CanvasRenderingContext2D,
    size: number,
    snapshot: HudSnapshot,
    renderSnapshot: RenderSnapshot,
  ): void {
    if (renderSnapshot.wards.length === 0) return;
    const playerTeam = snapshot.player.team;
    ctx.save();
    for (const w of renderSnapshot.wards) {
      if (w.dead || !w.visibleToPlayer) continue;
      const wx = toMapX(w.x, size);
      const wy = toMapY(w.z, size);
      const isSentry = w.wardKind === "ward_sentry";

      // Accurate world-scaled vision & true-sight halos for allied wards
      if (w.team === playerTeam) {
        const visionPx = (w.visionRadius / WORLD_SPAN) * size;
        ctx.strokeStyle = isSentry
          ? "rgba(138, 192, 255, 0.48)"
          : "rgba(245, 206, 108, 0.40)";
        ctx.lineWidth = 1.1;
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(wx, wy, visionPx, 0, Math.PI * 2);
        ctx.stroke();

        if (isSentry && w.trueSightRadius > 0) {
          const trueSightPx = (w.trueSightRadius / WORLD_SPAN) * size;
          ctx.strokeStyle = "rgba(110, 198, 255, 0.52)";
          ctx.lineWidth = 1.0;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.arc(wx, wy, trueSightPx, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      // Stylized ward eye beacon
      ctx.fillStyle = isSentry ? "#89c2ff" : "#f7cf68";
      ctx.strokeStyle = "#0e121a";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(wx, wy - 4.2);
      ctx.lineTo(wx + 3.4, wy);
      ctx.lineTo(wx, wy + 4.2);
      ctx.lineTo(wx - 3.4, wy);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawMinions(
    ctx: CanvasRenderingContext2D,
    size: number,
    renderSnapshot: RenderSnapshot,
  ): void {
    if (renderSnapshot.minions.length === 0) return;
    ctx.save();
    for (const m of renderSnapshot.minions) {
      if (m.dead || !m.visibleToPlayer) continue;
      const mx = toMapX(m.x, size);
      const my = toMapY(m.z, size);
      ctx.fillStyle = m.team === "azure" ? "#60c5ff" : "#f05c4e";
      ctx.beginPath();
      ctx.arc(mx, my, 2.2, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawRiverRunes(
    ctx: CanvasRenderingContext2D,
    size: number,
    snapshot: HudSnapshot,
  ): void {
    ctx.save();
    for (const rune of snapshot.runes) {
      if (!rune.active || rune.visibleToPlayer === false) continue;
      const rx = toMapX(rune.x, size);
      const ry = toMapY(rune.z, size);

      // Soft arcane bloom
      const glow = ctx.createRadialGradient(rx, ry, 1, rx, ry, 10);
      glow.addColorStop(0, rune.color);
      glow.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.globalAlpha = 0.55;
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(rx, ry, 10, 0, Math.PI * 2);
      ctx.fill();

      // Faceted arcane rune crystal
      ctx.globalAlpha = 1;
      ctx.fillStyle = rune.color;
      ctx.strokeStyle = "#0b0f16";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(rx, ry - 5.6);
      ctx.lineTo(rx + 4.4, ry);
      ctx.lineTo(rx, ry + 5.6);
      ctx.lineTo(rx - 4.4, ry);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // Bright inner glint
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(rx, ry - 0.8, 1.4, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawBossCrest(
    ctx: CanvasRenderingContext2D,
    size: number,
    snapshot: HudSnapshot,
  ): void {
    const bx = toMapX(BOSS_PIT.position.x, size);
    const by = toMapY(BOSS_PIT.position.z, size);

    ctx.save();
    if (snapshot.bossAlive) {
      // Radiant arcane-gold aura
      const glow = ctx.createRadialGradient(bx, by, 2, bx, by, 16);
      glow.addColorStop(0, "rgba(255, 212, 104, 0.72)");
      glow.addColorStop(0.55, "rgba(92, 186, 255, 0.34)");
      glow.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(bx, by, 16, 0, Math.PI * 2);
      ctx.fill();

      // Ornate horned dragon-crown diamond emblem
      ctx.fillStyle = "#f2c14e";
      ctx.strokeStyle = "#12151e";
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(bx, by - 9.5);
      ctx.lineTo(bx + 3.2, by - 4.5);
      ctx.lineTo(bx + 8.5, by - 5.8);
      ctx.lineTo(bx + 5.4, by + 1.2);
      ctx.lineTo(bx, by + 8.4);
      ctx.lineTo(bx - 5.4, by + 1.2);
      ctx.lineTo(bx - 8.5, by - 5.8);
      ctx.lineTo(bx - 3.2, by - 4.5);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // Arcane sapphire eye core
      ctx.fillStyle = "#9be6ff";
      ctx.beginPath();
      ctx.arc(bx, by - 0.4, 2.3, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // Dormant sanctum crest sigil
      ctx.strokeStyle = "rgba(230, 178, 86, 0.35)";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(bx, by - 5.2);
      ctx.lineTo(bx + 4.8, by);
      ctx.lineTo(bx, by + 5.2);
      ctx.lineTo(bx - 4.8, by);
      ctx.closePath();
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawTowers(
    ctx: CanvasRenderingContext2D,
    size: number,
    snapshot: HudSnapshot,
  ): void {
    ctx.save();
    for (const tower of snapshot.towers) {
      if (tower.dead) continue;
      const tx = toMapX(tower.x, size);
      const ty = toMapY(tower.z, size);
      const isAzure = tower.team === "azure";
      const hpRatio = clamp(tower.hp / Math.max(1, tower.maxHp), 0, 1);

      // Subtle dark grounding shadow
      ctx.fillStyle = "rgba(5, 8, 13, 0.65)";
      ctx.beginPath();
      ctx.arc(tx, ty + 1, 7.6, 0, Math.PI * 2);
      ctx.fill();

      // Sculpted heraldic shield-turret silhouette
      ctx.fillStyle = isAzure ? "#3eaef8" : "#eb4a3f";
      ctx.strokeStyle = "#0d1118";
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(tx - 5.2, ty - 5.6);
      ctx.lineTo(tx + 5.2, ty - 5.6);
      ctx.lineTo(tx + 5.2, ty + 1.2);
      ctx.lineTo(tx, ty + 6.4);
      ctx.lineTo(tx - 5.2, ty + 1.2);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // Inner forged-gold spire crest pip
      ctx.fillStyle = isAzure ? "#d6f4ff" : "#ffd6b8";
      ctx.beginPath();
      ctx.arc(tx, ty - 1.2, 2.0, 0, Math.PI * 2);
      ctx.fill();

      // Outer golden rim & live damage HP arc when hurt
      if (hpRatio < 0.99) {
        ctx.strokeStyle = "rgba(10, 13, 19, 0.85)";
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.arc(tx, ty, 8.6, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = isAzure ? "#73d2ff" : "#ff7e66";
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(tx, ty, 8.6, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * hpRatio);
        ctx.stroke();
      } else {
        ctx.strokeStyle = "rgba(242, 206, 124, 0.72)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(tx - 4.4, ty - 4.8);
        ctx.lineTo(tx + 4.4, ty - 4.8);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  private drawCores(
    ctx: CanvasRenderingContext2D,
    size: number,
    snapshot: HudSnapshot,
  ): void {
    ctx.save();
    for (const core of snapshot.cores) {
      if (core.dead) continue;
      const cx = toMapX(core.x, size);
      const cy = toMapY(core.z, size);
      const isAzure = core.team === "azure";
      const hpRatio = clamp(core.hp / Math.max(1, core.maxHp), 0, 1);

      // Radiant core halo
      const halo = ctx.createRadialGradient(cx, cy, 2, cx, cy, 18);
      halo.addColorStop(0, isAzure ? "rgba(114, 214, 255, 0.65)" : "rgba(255, 118, 86, 0.65)");
      halo.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(cx, cy, 18, 0, Math.PI * 2);
      ctx.fill();

      // Octagonal forged-gold backing
      const outerR = 10.5;
      ctx.fillStyle = isAzure ? "#2b8ee6" : "#dc3e32";
      ctx.strokeStyle = "#f2cc74";
      ctx.lineWidth = 2.0;
      ctx.beginPath();
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4 + Math.PI / 8;
        const rad = i % 2 === 0 ? outerR : outerR * 0.78;
        const px = cx + Math.cos(a) * rad;
        const py = cy + Math.sin(a) * rad;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // Bright crystal diamond inner heart
      ctx.fillStyle = isAzure ? "#e0f8ff" : "#ffe4c8";
      ctx.beginPath();
      ctx.moveTo(cx, cy - 5.2);
      ctx.lineTo(cx + 4.4, cy);
      ctx.lineTo(cx, cy + 5.2);
      ctx.lineTo(cx - 4.4, cy);
      ctx.closePath();
      ctx.fill();

      // Core damage arc if damaged
      if (hpRatio < 0.99) {
        ctx.strokeStyle = isAzure ? "#8be0ff" : "#ff8569";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(cx, cy, 13, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * hpRatio);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  private drawHeroes(
    ctx: CanvasRenderingContext2D,
    size: number,
    snapshot: HudSnapshot,
    locale: Locale,
  ): void {
    const visibleEnemies: HeroEntity[] = [];
    const visibleAllies: HeroEntity[] = [];
    let playerHero: HeroEntity | null = null;

    for (const hero of snapshot.heroes) {
      if (hero.dead) continue;
      if (hero.isPlayer) {
        playerHero = hero;
        continue;
      }
      if (hero.team === snapshot.player.team) {
        visibleAllies.push(hero);
      } else if (hero.visibleToPlayer) {
        visibleEnemies.push(hero);
      }
    }

    // Draw order: enemies -> allies -> player hero on top
    for (const enemy of visibleEnemies) {
      this.drawHeroMedallion(ctx, size, enemy, false, locale);
    }
    for (const ally of visibleAllies) {
      this.drawHeroMedallion(ctx, size, ally, false, locale);
    }
    if (playerHero) {
      this.drawHeroMedallion(ctx, size, playerHero, true, locale);
    }
  }

  private drawHeroMedallion(
    ctx: CanvasRenderingContext2D,
    size: number,
    hero: HeroEntity,
    isPlayer: boolean,
    locale: Locale,
  ): void {
    const hx = toMapX(hero.x, size);
    const hy = toMapY(hero.z, size);
    const r = isPlayer ? 13.5 : 11.2;
    const isAzure = hero.team === "azure";
    const heroDef = HEROES[hero.heroIndex] ?? HEROES[0]!;

    ctx.save();

    // Player directional heading chevron outside ring
    if (isPlayer) {
      const dirX = Math.sin(hero.yaw);
      const dirY = Math.cos(hero.yaw);
      const tipX = hx + dirX * (r + 7.2);
      const tipY = hy + dirY * (r + 7.2);
      const perpX = -dirY;
      const perpY = dirX;
      const baseX = hx + dirX * (r + 1.0);
      const baseY = hy + dirY * (r + 1.0);

      ctx.fillStyle = "#fff4d2";
      ctx.strokeStyle = "#10141c";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(tipX, tipY);
      ctx.lineTo(baseX + perpX * 4.5, baseY + perpY * 4.5);
      ctx.lineTo(baseX - perpX * 4.5, baseY - perpY * 4.5);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    // Soft dark medallion drop shadow
    ctx.fillStyle = "rgba(4, 7, 12, 0.78)";
    ctx.beginPath();
    ctx.arc(hx, hy + 1.2, r + 2.1, 0, Math.PI * 2);
    ctx.fill();

    // Clipped circular hero portrait (or stylized fallback crest)
    ctx.save();
    ctx.beginPath();
    ctx.arc(hx, hy, r, 0, Math.PI * 2);
    ctx.clip();

    const atlasImg = getPortraitAtlasImage(heroDef.portraitAtlas);
    if (atlasImg && atlasImg.complete && atlasImg.naturalWidth > 0 && atlasImg.naturalHeight > 0) {
      const tileW = atlasImg.naturalWidth / 5;
      const tileH = atlasImg.naturalHeight;
      // Zoom slightly into the center-top of the painted portrait so faces read clearly at minimap scale
      const padX = tileW * 0.08;
      const padTop = tileH * 0.04;
      const cropW = tileW - padX * 2;
      const cropH = tileH * 0.84;
      ctx.drawImage(
        atlasImg,
        heroDef.portraitSlot * tileW + padX,
        padTop,
        cropW,
        cropH,
        hx - r,
        hy - r,
        r * 2,
        r * 2,
      );
    } else {
      const bg = ctx.createRadialGradient(hx - 2, hy - 2, 1, hx, hy, r);
      bg.addColorStop(0, isAzure ? "#2b6ca8" : "#a8342c");
      bg.addColorStop(1, isAzure ? "#10243a" : "#3a1414");
      ctx.fillStyle = bg;
      ctx.fillRect(hx - r, hy - r, r * 2, r * 2);

      const initial = (locale === "zh-CN" ? heroDef.nameZh : heroDef.nameEn).slice(0, 1);
      ctx.fillStyle = "#fff5dc";
      ctx.font = `700 ${Math.round(r * 1.05)}px "Inter", "PingFang SC", sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(initial, hx, hy + 0.5);
    }
    ctx.restore();

    // Crisp dark outer ring + faction / player platinum-gold double ring
    ctx.strokeStyle = "#0c1018";
    ctx.lineWidth = 3.6;
    ctx.beginPath();
    ctx.arc(hx, hy, r, 0, Math.PI * 2);
    ctx.stroke();

    if (isPlayer) {
      // Forged gold ring + bright platinum outer highlight
      ctx.strokeStyle = "#f2c155";
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.arc(hx, hy, r, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = "#fff9e8";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(hx, hy, r + 2.2, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      ctx.strokeStyle = isAzure ? "#4fc3ff" : "#ff5247";
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(hx, hy, r, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = isAzure ? "rgba(244, 212, 134, 0.55)" : "rgba(255, 198, 162, 0.45)";
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.arc(hx, hy, r - 1.3, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.restore();
  }

  private drawCameraFrame(
    ctx: CanvasRenderingContext2D,
    size: number,
    bounds: CameraWorldBounds,
  ): void {
    const x0 = clamp(toMapX(bounds.minX, size), 3, size - 15);
    const x1 = clamp(toMapX(bounds.maxX, size), x0 + 12, size - 3);
    const y0 = clamp(toMapY(bounds.minZ, size), 3, size - 15);
    const y1 = clamp(toMapY(bounds.maxZ, size), y0 + 12, size - 3);
    const rw = x1 - x0;
    const rh = y1 - y0;
    const corner = Math.min(9, rw * 0.24, rh * 0.24);

    ctx.save();
    // Delicate semi-transparent perimeter hairline
    ctx.strokeStyle = "rgba(247, 224, 168, 0.38)";
    ctx.lineWidth = 1.25;
    ctx.strokeRect(x0 + 0.5, y0 + 0.5, rw - 1, rh - 1);

    // Crisp ivory-gold L-shaped corner brackets
    ctx.strokeStyle = "rgba(255, 244, 210, 0.94)";
    ctx.lineWidth = 2.2;
    ctx.lineCap = "square";
    ctx.beginPath();
    // Top-left
    ctx.moveTo(x0, y0 + corner);
    ctx.lineTo(x0, y0);
    ctx.lineTo(x0 + corner, y0);
    // Top-right
    ctx.moveTo(x1 - corner, y0);
    ctx.lineTo(x1, y0);
    ctx.lineTo(x1, y0 + corner);
    // Bottom-right
    ctx.moveTo(x1, y1 - corner);
    ctx.lineTo(x1, y1);
    ctx.lineTo(x1 - corner, y1);
    // Bottom-left
    ctx.moveTo(x0 + corner, y1);
    ctx.lineTo(x0, y1);
    ctx.lineTo(x0, y1 - corner);
    ctx.stroke();
    ctx.restore();
  }
}
