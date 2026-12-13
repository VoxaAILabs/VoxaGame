/**
 * Runespire Vale (圣符峡谷) — High-DPI World-Space HUD Overlay & Minimap Backdrop
 *
 * - Crisp 2D canvas overlay for world-anchored HP/MP/Shield bars, forged-gold level badges,
 *   CC status indicators (STUN / SILENCE / ROOT / TAUNT / RECALL), and Boss dragon health bar
 * - Vertical anti-overlap layout pass so dense teamfights stay readable
 * - 0.34s coalesced floating combat popups (molten gold crits, glacial magic, emerald heals)
 * - Dark-epic Runespire Vale tactical minimap base-map renderer
 */

import { sampleRiverSignedDist } from "../data/map-topology.ts";
import type {
  DamagePopupEvent,
  DamagePopupKind,
  HeroEntity,
  MapTopology,
  RenderSnapshot,
  RunespireTheme,
  ScreenPoint,
  TeamId,
  UnitEntity,
} from "../types.ts";

export interface WorldOverlayHandle {
  readonly canvas: HTMLCanvasElement;
  resize(width: number, height: number): void;
  consumePopups(popups: readonly DamagePopupEvent[], nowSec: number): void;
  render(
    snapshot: RenderSnapshot,
    worldToScreen: (x: number, y: number, z: number) => ScreenPoint,
    entityPosLookup: ReadonlyMap<number, { x: number; y: number; z: number }>,
    dt: number,
    nowSec: number,
  ): void;
  dispose(): void;
}

interface FloatingPopup {
  kind: DamagePopupKind;
  x: number;
  y: number;
  z: number;
  numericValue: number | null;
  text: string;
  colorHex: string;
  createdAt: number;
  lastMergedAt: number;
  age: number;
  duration: number;
}

interface BarEntry {
  unit: UnitEntity;
  sx: number;
  sy: number;
  width: number;
  height: number;
  priority: number;
  isHero: boolean;
  isPlayer: boolean;
  isBoss: boolean;
  isBuilding: boolean;
  level: number;
  mpRatio: number;
  ccLabel: string | null;
}

const MERGE_WINDOW_SEC = 0.34;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function parseLeadingNumber(text: string): number | null {
  const cleaned = text.replace(/[^0-9.-]/g, "");
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function formatPopupText(kind: DamagePopupKind, val: number): string {
  const rounded = Math.round(Math.abs(val));
  if (kind === "heal") return `+${rounded}`;
  if (kind === "shield") return `+${rounded}`;
  if (kind === "gold") return `+${rounded}G`;
  if (kind === "crit") return `${rounded}!`;
  return `${rounded}`;
}

function resolveCcLabel(unit: UnitEntity): string | null {
  if (unit.kind === "hero" && (unit as HeroEntity).recallRemainingSec > 0.05) {
    return "RECALL";
  }
  if (unit.stunned) return "STUN";
  if (unit.taunted) return "TAUNT";
  if (unit.silenced) return "SILENCE";
  if (unit.rooted) return "ROOT";
  if (unit.ccImmune) return "IMMUNE";
  return null;
}

/**
 * Renders the dark-epic Runespire Vale minimap backdrop (topography, diagonal glowing
 * river, 3 gilded stone lanes, boss pit, jungle shrines, and fortress bases).
 */
export function renderMinimapBackdrop(
  canvas: HTMLCanvasElement,
  topology: MapTopology,
  theme: RunespireTheme,
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const half = topology.worldHalfExtent;
  const toPxX = (x: number): number => ((x + half) / (half * 2)) * w;
  const toPxY = (z: number): number => ((z + half) / (half * 2)) * h;

  // Deep mossy basalt backdrop
  ctx.fillStyle = "#161f22";
  ctx.fillRect(0, 0, w, h);

  // Subtle highland elevation wash
  const grad = ctx.createRadialGradient(w * 0.5, h * 0.5, w * 0.08, w * 0.5, h * 0.5, w * 0.65);
  grad.addColorStop(0, "#24332a");
  grad.addColorStop(1, "#12181c");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  // Diagonal arcane river band
  ctx.save();
  ctx.strokeStyle = theme.palette.valeRiverShallow;
  ctx.lineWidth = Math.max(6, w * 0.09);
  ctx.lineCap = "round";
  ctx.beginPath();
  for (let i = -48; i <= 48; i += 4) {
    // Approximate centerline where sampleRiverSignedDist ~ 0
    const offset = 0.72 * Math.sin(i * Math.SQRT2 * 0.21) + 0.27 * Math.sin(i * Math.SQRT2 * 0.54);
    const rx = i - offset * Math.SQRT1_2;
    const rz = i + offset * Math.SQRT1_2;
    const px = toPxX(rx);
    const py = toPxY(rz);
    if (i === -48) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.stroke();

  ctx.strokeStyle = "rgba(114, 200, 255, 0.35)";
  ctx.lineWidth = Math.max(2, w * 0.025);
  ctx.stroke();
  ctx.restore();

  // Three flagstone lanes with gilded highlight
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (let l = 0; l < topology.lanes.length; l++) {
    const lane = topology.lanes[l]!;
    ctx.beginPath();
    for (let i = 0; i < lane.waypoints.length; i++) {
      const pt = lane.waypoints[i]!;
      if (i === 0) ctx.moveTo(toPxX(pt.x), toPxY(pt.z));
      else ctx.lineTo(toPxX(pt.x), toPxY(pt.z));
    }
    ctx.strokeStyle = "#454a50";
    ctx.lineWidth = Math.max(5, w * 0.055);
    ctx.stroke();
    ctx.strokeStyle = "rgba(200, 160, 84, 0.48)";
    ctx.lineWidth = Math.max(1.2, w * 0.012);
    ctx.stroke();
  }
  ctx.restore();

  // Base fortress terraces
  for (let i = 0; i < topology.cores.length; i++) {
    const c = topology.cores[i]!;
    const cx = toPxX(c.position.x);
    const cy = toPxY(c.position.z);
    ctx.fillStyle = c.team === "azure" ? "rgba(45, 140, 232, 0.28)" : "rgba(217, 56, 41, 0.28)";
    ctx.beginPath();
    ctx.arc(cx, cy, w * 0.11, 0, Math.PI * 2);
    ctx.fill();
  }

  // Boss pit & jungle camp markers
  const bp = topology.bossPit.position;
  ctx.fillStyle = "rgba(232, 174, 66, 0.55)";
  ctx.beginPath();
  ctx.arc(toPxX(bp.x), toPxY(bp.z), Math.max(3.5, w * 0.032), 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "rgba(217, 164, 67, 0.35)";
  for (let i = 0; i < topology.jungleCamps.length; i++) {
    const camp = topology.jungleCamps[i]!;
    ctx.beginPath();
    ctx.arc(toPxX(camp.position.x), toPxY(camp.position.z), Math.max(2, w * 0.016), 0, Math.PI * 2);
    ctx.fill();
  }

  // Subtle dark-iron border frame
  ctx.strokeStyle = theme.ui.borderForgedGold;
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, w - 2, h - 2);
  void sampleRiverSignedDist;
}

export function createWorldOverlay(
  container: HTMLElement,
  theme: RunespireTheme,
  existingCanvas?: HTMLCanvasElement | null,
): WorldOverlayHandle {
  const ownsCanvas = !existingCanvas;
  const canvas = existingCanvas ?? document.createElement("canvas");
  if (!canvas.id) {
    canvas.id = "world-overlay";
  }
  canvas.style.position = "absolute";
  canvas.style.inset = "0";
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  canvas.style.pointerEvents = "none";
  canvas.style.zIndex = "3";
  if (ownsCanvas && !canvas.parentElement) {
    container.appendChild(canvas);
  }

  const ctx = canvas.getContext("2d");
  let cssWidth = Math.max(1, container.clientWidth || 1280);
  let cssHeight = Math.max(1, container.clientHeight || 720);
  let dpr = 1;

  const popups: FloatingPopup[] = [];
  const seenPopupIds = new Set<number>();

  function resize(width: number, height: number): void {
    cssWidth = Math.max(1, Math.floor(width));
    cssHeight = Math.max(1, Math.floor(height));
    dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2) : 1;
    canvas.width = Math.floor(cssWidth * dpr);
    canvas.height = Math.floor(cssHeight * dpr);
  }

  resize(cssWidth, cssHeight);

  function consumePopups(incoming: readonly DamagePopupEvent[], nowSec: number): void {
    for (let i = 0; i < incoming.length; i++) {
      const ev = incoming[i]!;
      if (seenPopupIds.has(ev.id)) continue;
      seenPopupIds.add(ev.id);
      if (seenPopupIds.size > 400) {
        const oldest = seenPopupIds.values().next().value;
        if (oldest !== undefined) seenPopupIds.delete(oldest);
      }

      const numVal = parseLeadingNumber(ev.text);
      // 0.34s coalescing window for rapid same-kind numbers near same location
      let merged = false;
      if (numVal !== null && ev.kind !== "miss" && ev.kind !== "deny") {
        for (let j = popups.length - 1; j >= 0; j--) {
          const p = popups[j]!;
          if (p.kind !== ev.kind || p.numericValue === null) continue;
          if (nowSec - p.lastMergedAt > MERGE_WINDOW_SEC) continue;
          if (Math.hypot(p.x - ev.x, p.z - ev.z) <= 2.4) {
            p.numericValue += numVal;
            p.text = formatPopupText(p.kind, p.numericValue);
            p.lastMergedAt = nowSec;
            p.age = Math.min(p.age, 0.12);
            merged = true;
            break;
          }
        }
      }

      if (!merged) {
        if (popups.length >= 48) {
          popups.shift();
        }
        popups.push({
          kind: ev.kind,
          x: ev.x,
          y: ev.y + 1.85,
          z: ev.z,
          numericValue: numVal,
          text: ev.text,
          colorHex: ev.colorHex,
          createdAt: nowSec,
          lastMergedAt: nowSec,
          age: 0,
          duration: ev.kind === "crit" ? 1.15 : 0.92,
        });
      }
    }
  }

  function resolveHpColor(unit: UnitEntity, playerTeam: TeamId, isPlayer: boolean): string {
    if (isPlayer) return "#3DE68D";
    if (unit.team === "neutral") return theme.ui.hpBarNeutral;
    if (unit.team === playerTeam) return theme.ui.hpBarAzure;
    return theme.ui.hpBarVermilion;
  }

  function render(
    snapshot: RenderSnapshot,
    worldToScreen: (x: number, y: number, z: number) => ScreenPoint,
    entityPosLookup: ReadonlyMap<number, { x: number; y: number; z: number }>,
    dt: number,
    _nowSec: number,
  ): void {
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);

    const playerHero = snapshot.heroes.find((h) => h.id === snapshot.playerId);
    const playerTeam: TeamId = playerHero?.team === "vermilion" ? "vermilion" : "azure";

    const bars: BarEntry[] = [];

    const pushBar = (
      unit: UnitEntity,
      yOffset: number,
      width: number,
      height: number,
      priority: number,
      opts?: { isHero?: boolean; isPlayer?: boolean; isBoss?: boolean; isBuilding?: boolean; level?: number; mpRatio?: number },
    ): void => {
      if (unit.dead || !unit.visibleToPlayer) return;
      const pos = entityPosLookup.get(unit.id);
      const wx = pos ? pos.x : unit.x;
      const wy = (pos ? pos.y : unit.y) + yOffset;
      const wz = pos ? pos.z : unit.z;
      const sp = worldToScreen(wx, wy, wz);
      if (!sp.visible || sp.x < -90 || sp.x > cssWidth + 90 || sp.y < -60 || sp.y > cssHeight + 60) {
        return;
      }
      bars.push({
        unit,
        sx: sp.x,
        sy: sp.y,
        width,
        height,
        priority,
        isHero: Boolean(opts?.isHero),
        isPlayer: Boolean(opts?.isPlayer),
        isBoss: Boolean(opts?.isBoss),
        isBuilding: Boolean(opts?.isBuilding),
        level: opts?.level ?? 0,
        mpRatio: opts?.mpRatio ?? 0,
        ccLabel: resolveCcLabel(unit),
      });
    };

    for (let i = 0; i < snapshot.heroes.length; i++) {
      const h = snapshot.heroes[i]!;
      const isPlayer = h.id === snapshot.playerId;
      pushBar(h, 2.75, isPlayer ? 82 : 76, 9, isPlayer ? 100 : 80, {
        isHero: true,
        isPlayer,
        level: h.level,
        mpRatio: h.maxMp > 0 ? clamp(h.mp / h.maxMp, 0, 1) : 0,
      });
    }

    for (let i = 0; i < snapshot.neutrals.length; i++) {
      const n = snapshot.neutrals[i]!;
      if (n.isBoss) {
        pushBar(n, 3.85, 114, 11, 95, { isBoss: true });
      } else if (n.hp < n.maxHp) {
        pushBar(n, 2.25, 48, 6, 30);
      }
    }

    for (let i = 0; i < snapshot.towers.length; i++) {
      const t = snapshot.towers[i]!;
      if (t.hp < t.maxHp || Math.hypot(t.x - (playerHero?.x ?? 0), t.z - (playerHero?.z ?? 0)) < 22) {
        pushBar(t, 6.25, 84, 8, 65, { isBuilding: true });
      }
    }

    for (let i = 0; i < snapshot.cores.length; i++) {
      const c = snapshot.cores[i]!;
      if (c.hp < c.maxHp || Math.hypot(c.x - (playerHero?.x ?? 0), c.z - (playerHero?.z ?? 0)) < 26) {
        pushBar(c, 5.9, 108, 10, 75, { isBuilding: true });
      }
    }

    for (let i = 0; i < snapshot.minions.length; i++) {
      const m = snapshot.minions[i]!;
      if (m.hp < m.maxHp || m.kind === "turret" || m.kind === "guardian") {
        pushBar(m, 1.88, 38, 5, 15);
      }
    }

    // Anti-overlap pass (higher priority stays anchored; lower priority nudges up)
    bars.sort((a, b) => b.priority - a.priority);
    const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i]!;
      const boxH = b.isHero ? b.height + 10 : b.height + 6;
      let y = b.sy;
      for (let pass = 0; pass < 4; pass++) {
        let bumped = false;
        for (let j = 0; j < placed.length; j++) {
          const p = placed[j]!;
          if (Math.abs(b.sx - p.x) < (b.width + p.w) * 0.48 && Math.abs(y - p.y) < (boxH + p.h) * 0.55) {
            y = p.y - (boxH + p.h) * 0.58;
            bumped = true;
          }
        }
        if (!bumped) break;
      }
      b.sy = y;
      placed.push({ x: b.sx, y, w: b.width, h: boxH });
    }

    // Draw lowest priority first so player & bosses render on top
    for (let i = bars.length - 1; i >= 0; i--) {
      const b = bars[i]!;
      const u = b.unit;
      const totalBarCap = Math.max(1, u.maxHp + u.shield);
      const hpFrac = clamp(u.hp / totalBarCap, 0, 1);
      const shieldFrac = clamp(u.shield / totalBarCap, 0, 1 - hpFrac);

      const left = Math.round(b.sx - b.width * 0.5);
      const top = Math.round(b.sy - b.height * 0.5);

      // Dark iron frame
      ctx.fillStyle = "rgba(8, 12, 18, 0.86)";
      ctx.fillRect(left - 2, top - 2, b.width + 4, b.height + (b.isHero ? 7 : 4));

      // HP Fill
      ctx.fillStyle = resolveHpColor(u, playerTeam, b.isPlayer);
      ctx.fillRect(left, top, Math.round(b.width * hpFrac), b.height);

      // Forged-gold Shield Bar segment
      if (shieldFrac > 0.005) {
        ctx.fillStyle = theme.ui.shieldBarGold;
        ctx.fillRect(left + Math.round(b.width * hpFrac), top, Math.ceil(b.width * shieldFrac), b.height);
      }

      // Segment ticks for heroes & bosses
      if (b.isHero || b.isBoss) {
        const stepHp = b.isBoss ? 1000 : 250;
        const segs = Math.min(12, Math.floor(u.maxHp / stepHp));
        ctx.fillStyle = "rgba(8, 12, 18, 0.55)";
        for (let s = 1; s <= segs; s++) {
          const tx = left + Math.round((s * stepHp / totalBarCap) * b.width);
          if (tx > left + 2 && tx < left + b.width - 2) {
            ctx.fillRect(tx, top, 1, b.height);
          }
        }
      }

      // Mana sub-bar & antique-gold border + level badge for heroes
      if (b.isHero) {
        ctx.fillStyle = "#0e1d30";
        ctx.fillRect(left, top + b.height + 1, b.width, 3);
        ctx.fillStyle = theme.ui.mpBarArcane;
        ctx.fillRect(left, top + b.height + 1, Math.round(b.width * b.mpRatio), 3);

        ctx.strokeStyle = b.isPlayer ? theme.palette.gildedWarm : theme.ui.borderForgedGold;
        ctx.lineWidth = b.isPlayer ? 1.5 : 1;
        ctx.strokeRect(left - 1.5, top - 1.5, b.width + 3, b.height + 6);

        // Forged-gold level badge diamond on left
        const bx = left - 11;
        const by = top + b.height * 0.5 + 1;
        ctx.fillStyle = "#161c26";
        ctx.strokeStyle = theme.ui.borderForgedGold;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(bx, by, 9, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = theme.ui.textVellumLight;
        ctx.font = "700 10px system-ui, -apple-system, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(b.level), bx, by + 0.5);
      } else if (b.isBoss || b.isBuilding) {
        ctx.strokeStyle = b.isBoss ? theme.palette.gildedWarm : "rgba(201, 154, 68, 0.72)";
        ctx.lineWidth = 1.2;
        ctx.strokeRect(left - 1, top - 1, b.width + 2, b.height + 2);
      }

      // CC status banner above bar
      if (b.ccLabel) {
        ctx.font = "800 10px system-ui, -apple-system, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        ctx.fillStyle = "#090d14";
        ctx.fillText(b.ccLabel, b.sx + 1, top - 4);
        ctx.fillStyle =
          b.ccLabel === "STUN" || b.ccLabel === "TAUNT"
            ? theme.vfx.stunGoldRing
            : b.ccLabel === "SILENCE"
              ? theme.vfx.silenceVioletRing
              : b.ccLabel === "ROOT"
                ? theme.vfx.rootVineEmerald
                : theme.palette.azureGlow;
        ctx.fillText(b.ccLabel, b.sx, top - 5);
      }
    }

    // -----------------------------------------------------------------------
    // Floating Coalesced Combat Numbers
    // -----------------------------------------------------------------------
    const safeDt = clamp(dt, 0, 0.1);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    for (let i = popups.length - 1; i >= 0; i--) {
      const p = popups[i]!;
      p.age += safeDt;
      if (p.age >= p.duration) {
        popups.splice(i, 1);
        continue;
      }
      const u = p.age / p.duration;
      const sp = worldToScreen(p.x, p.y + u * 1.45, p.z);
      if (!sp.visible) continue;

      const isCrit = p.kind === "crit";
      const popScale = u < 0.16 ? 0.75 + (u / 0.16) * 0.45 : 1.2 - Math.min(0.25, (u - 0.16) * 0.35);
      const alpha = u > 0.7 ? clamp((1 - u) / 0.3, 0, 1) : 1;
      const fontSize = Math.round((isCrit ? 18 : p.kind === "gold" ? 13 : 14) * popScale);

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.font = `800 ${fontSize}px system-ui, -apple-system, sans-serif`;
      ctx.lineWidth = 3.2;
      ctx.strokeStyle = "rgba(8, 11, 16, 0.92)";
      ctx.strokeText(p.text, sp.x, sp.y);
      ctx.fillStyle =
        p.colorHex ||
        (isCrit
          ? theme.vfx.critGoldSpark
          : p.kind === "heal"
            ? theme.vfx.healEmeraldMist
            : p.kind === "magic"
              ? theme.palette.azureGlow
              : p.kind === "gold"
                ? theme.palette.gildedWarm
                : "#f2ece0");
      ctx.fillText(p.text, sp.x, sp.y);
      ctx.restore();
    }
  }

  return {
    canvas,
    resize,
    consumePopups,
    render,
    dispose(): void {
      popups.length = 0;
      seenPopupIds.clear();
      if (ownsCanvas) {
        canvas.remove();
      }
    },
  };
}
