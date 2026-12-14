/**
 * Runespire Vale (圣符峡谷) — High-DPI World-Space HUD Overlay & Minimap Backdrop
 *
 * - Crisp 2D canvas overlay for world-anchored HP/MP/Shield bars, forged-gold level badges,
 *   localized hero/boss nameplates & CC status tags (via `src/i18n.ts`: zh-CN / en pure!)
 * - Anti-overlap plate solver with thin leader lines during crowded teamfights
 * - Top scoreboard capsule exclusion zone (`y < 100px`) so no world labels or floating numbers
 *   ever bleed behind the top HUD score/clock bar
 * - 0.34s coalesced floating combat popups + low-HP crimson screen vignette
 * - Dark-epic Runespire Vale tactical minimap base-map renderer
 */

import { HEROES } from "../data/heroes.ts";
import { BOSS_PIT, NEUTRAL_CREEPS, sampleGroundHeight, sampleRiverSignedDist } from "../data/map-topology.ts";
import { pickText } from "../i18n.ts";
import type {
  ActiveAimPreview,
  DamagePopupEvent,
  DamagePopupKind,
  HeroEntity,
  Locale,
  MapTopology,
  NeutralEntity,
  RenderSnapshot,
  RunespireTheme,
  ScreenPoint,
  TeamId,
  UnitEntity,
} from "../types.ts";

export interface OverlayCameraMetrics {
  readonly pxPerMeter: number;
  readonly tiltSin: number;
}

export interface WorldOverlayHandle {
  readonly canvas: HTMLCanvasElement;
  setLocale(locale: Locale): void;
  resize(width: number, height: number): void;
  reset(): void;
  consumePopups(popups: readonly DamagePopupEvent[], nowSec: number): void;
  render(
    snapshot: RenderSnapshot,
    worldToScreen: (x: number, y: number, z: number) => ScreenPoint,
    entityPosLookup: ReadonlyMap<number, { x: number; y: number; z: number }>,
    dt: number,
    nowSec: number,
    aimPreview?: ActiveAimPreview | null,
    camMetrics?: OverlayCameraMetrics,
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

type CcTagKey = "recall" | "stun" | "taunt" | "silence" | "root" | "slow" | "immune";

interface BarEntry {
  unit: UnitEntity;
  sx: number;
  sy: number;
  baseX: number;
  baseY: number;
  width: number;
  height: number;
  priority: number;
  isHero: boolean;
  isPlayer: boolean;
  isBoss: boolean;
  isBuilding: boolean;
  level: number;
  mpRatio: number;
  nameLabel: string | null;
  ccKey: CcTagKey | null;
  ccLabel: string | null;
}

const MERGE_WINDOW_SEC = 0.34;

const CC_LABELS: Readonly<Record<CcTagKey, readonly [zh: string, en: string]>> = {
  recall: ["回城中", "RECALL"],
  stun: ["眩晕", "STUN"],
  taunt: ["嘲讽", "TAUNT"],
  silence: ["沉默", "SILENCE"],
  root: ["定身", "ROOT"],
  slow: ["减速", "SLOW"],
  immune: ["免控", "IMMUNE"],
};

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

function resolveCcTag(unit: UnitEntity, locale: Locale): { key: CcTagKey; label: string } | null {
  let key: CcTagKey | null = null;
  if (unit.kind === "hero" && (unit as HeroEntity).recallRemainingSec > 0.05) {
    key = "recall";
  } else if (unit.stunned) {
    key = "stun";
  } else if (unit.taunted) {
    key = "taunt";
  } else if (unit.silenced) {
    key = "silence";
  } else if (unit.rooted) {
    key = "root";
  } else if (unit.ccImmune) {
    key = "immune";
  } else if (unit.slowed) {
    key = "slow";
  }
  if (!key) return null;
  const [zh, en] = CC_LABELS[key];
  return { key, label: pickText(zh, en, locale) };
}

function isInsideTopScoreHud(sx: number, sy: number, cssWidth: number): boolean {
  // Exclude world-space numbers/labels from bleeding behind the top scoreboard/timer capsule
  if (sy < 100 && Math.abs(sx - cssWidth * 0.5) < 250) return true;
  if (sy < 54) return true;
  return false;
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

  const diagGrad = ctx.createLinearGradient(w * 0.12, h * 0.88, w * 0.88, h * 0.12);
  diagGrad.addColorStop(0, "#1c4944");
  diagGrad.addColorStop(0.49, "#1c3330");
  diagGrad.addColorStop(0.51, "#332829");
  diagGrad.addColorStop(1, "#572824");
  ctx.fillStyle = diagGrad;
  ctx.fillRect(0, 0, w, h);

  for (const tree of topology.trees) {
    ctx.beginPath();
    ctx.arc(toPxX(tree.x), toPxY(tree.z), Math.max(1.5, (tree.radius / (half * 2)) * w * 1.3), 0, Math.PI * 2);
    ctx.fillStyle = tree.x > tree.z ? "rgba(42, 24, 35, 0.62)" : "rgba(10, 32, 36, 0.64)";
    ctx.fill();
  }

  for (const c of topology.cores) {
    const cx = toPxX(c.position.x);
    const cy = toPxY(c.position.z);
    ctx.fillStyle = c.team === "azure" ? "rgba(45, 140, 232, 0.28)" : "rgba(217, 56, 41, 0.28)";
    ctx.beginPath();
    ctx.arc(cx, cy, w * 0.115, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.save();
  ctx.strokeStyle = theme.palette.valeRiverShallow;
  ctx.lineWidth = Math.max(6, w * 0.082);
  ctx.lineCap = "round";
  ctx.beginPath();
  for (let i = -48; i <= 48; i += 4) {
    const offset = 0.72 * Math.sin(i * Math.SQRT2 * 0.21) + 0.27 * Math.sin(i * Math.SQRT2 * 0.54);
    const rx = i - offset * Math.SQRT1_2;
    const rz = i + offset * Math.SQRT1_2;
    const px = toPxX(rx);
    const py = toPxY(rz);
    if (i === -48) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.stroke();
  ctx.strokeStyle = "rgba(114, 200, 255, 0.34)";
  ctx.lineWidth = Math.max(2, w * 0.022);
  ctx.stroke();
  ctx.restore();

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const lane of topology.lanes) {
    ctx.beginPath();
    for (let i = 0; i < lane.waypoints.length; i++) {
      const pt = lane.waypoints[i]!;
      if (i === 0) ctx.moveTo(toPxX(pt.x), toPxY(pt.z));
      else ctx.lineTo(toPxX(pt.x), toPxY(pt.z));
    }
    ctx.strokeStyle = "rgba(8, 13, 18, 0.55)";
    ctx.lineWidth = Math.max(6, w * 0.056);
    ctx.stroke();
    ctx.strokeStyle = "#918870";
    ctx.lineWidth = Math.max(3.5, w * 0.032);
    ctx.stroke();
  }
  ctx.restore();

  const bp = topology.bossPit.position;
  ctx.fillStyle = "rgba(232, 174, 66, 0.65)";
  ctx.beginPath();
  ctx.arc(toPxX(bp.x), toPxY(bp.z), Math.max(3.5, w * 0.032), 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "rgba(217, 164, 67, 0.45)";
  for (const camp of topology.jungleCamps) {
    ctx.fillRect(toPxX(camp.position.x) - 2.5, toPxY(camp.position.z) - 2.5, 5, 5);
  }

  ctx.strokeStyle = theme.ui.borderForgedGold;
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, w - 2, h - 2);
  void sampleRiverSignedDist;
}

export function createWorldOverlay(
  container: HTMLElement,
  theme: RunespireTheme,
  existingCanvas?: HTMLCanvasElement | null,
  initialLocale: Locale = "zh-CN",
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
  let locale: Locale = initialLocale;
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
          y: ev.y + 2.15,
          z: ev.z,
          numericValue: numVal,
          text: ev.text,
          colorHex: ev.colorHex,
          createdAt: nowSec,
          lastMergedAt: nowSec,
          age: 0,
          duration: ev.kind === "crit" ? 1.05 : 0.86,
        });
      }
    }
  }

  function resolveHpColor(unit: UnitEntity, playerTeam: TeamId, isPlayer: boolean): string {
    if (isPlayer) return "#7ef266";
    if (unit.team === "neutral") return theme.ui.hpBarNeutral;
    if (unit.team === playerTeam) return "#52d1f2";
    return "#f5634b";
  }

  function render(
    snapshot: RenderSnapshot,
    worldToScreen: (x: number, y: number, z: number) => ScreenPoint,
    entityPosLookup: ReadonlyMap<number, { x: number; y: number; z: number }>,
    dt: number,
    _nowSec: number,
    aimPreview: ActiveAimPreview | null = null,
    camMetrics: OverlayCameraMetrics = { pxPerMeter: 29, tiltSin: 0.79 },
  ): void {
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);

    const playerHero = snapshot.heroes.find((h) => h.id === snapshot.playerId);
    const playerTeam: TeamId = playerHero?.team === "vermilion" ? "vermilion" : "azure";
    const uiScale = clamp(Math.min(cssHeight / 820, cssWidth / 620), 0.78, 1.3);
    const k = camMetrics.pxPerMeter;
    const cz = camMetrics.tiltSin;

    const projectGround = (x: number, z: number): ScreenPoint =>
      worldToScreen(x, Math.max(0, sampleGroundHeight(x, z)) + 0.08, z);

    const strokePath = (style: string, lineWidth = 1): void => {
      ctx.strokeStyle = style;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    };

    // Original `Vn()`: slender perspective-foreshortened 2D ground ellipse (zero tree clipping!)
    const drawGroundEllipse = (
      x: number,
      z: number,
      radius: number,
      strokeColor: string,
      fillColor: string | null,
      lineWidth = 1.5,
      dash: readonly number[] = [],
    ): void => {
      const sp = projectGround(x, z);
      if (!sp.visible) return;
      ctx.save();
      ctx.beginPath();
      ctx.ellipse(sp.x, sp.y, radius * k, radius * k * cz, 0, 0, Math.PI * 2);
      if (fillColor) {
        ctx.fillStyle = fillColor;
        ctx.fill();
      }
      ctx.setLineDash(dash as number[]);
      strokePath("#030e1859", lineWidth + 1.8);
      strokePath(strokeColor, lineWidth);
      ctx.restore();
    };

    // Original `ir()`: compact dark-glass tactical pill badge
    const drawBadge = (text: string, sx: number, sy: number, color: string): void => {
      if (isInsideTopScoreHud(sx, sy, cssWidth)) return;
      ctx.save();
      ctx.font = `600 ${Math.round(12 * uiScale)}px system-ui, -apple-system, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "alphabetic";
      const w = ctx.measureText(text).width + 18;
      const bx = clamp(sx, w * 0.5 + 8, cssWidth - w * 0.5 - 8);
      const by = clamp(sy, 68, cssHeight - 18);
      ctx.fillStyle = "#051019e2";
      ctx.fillRect(bx - w * 0.5, by - 14, w, 21);
      ctx.fillStyle = color;
      ctx.fillText(text, bx, by);
      ctx.restore();
    };

    // -----------------------------------------------------------------------
    // 1. Original `hm()` Tactical Battlefield Helpers (Boss, Camps, Runes)
    // -----------------------------------------------------------------------
    if (snapshot.bossAlive === false && (snapshot.bossRespawnInSec ?? 0) > 0.5) {
      const bp = projectGround(BOSS_PIT.position.x, BOSS_PIT.position.z);
      if (bp.visible && bp.x > -80 && bp.x < cssWidth + 80 && bp.y > -30 && bp.y < cssHeight + 120) {
        const sec = Math.ceil(snapshot.bossRespawnInSec ?? 0);
        const txt = pickText(`秘法古龙苏醒  ${sec}s`, `Elder Wyrm  ${sec}s`, locale);
        drawBadge(txt, bp.x, bp.y, "#ebc780");
      }
    }

    if (snapshot.camps && playerHero) {
      for (let i = 0; i < snapshot.camps.length; i++) {
        const c = snapshot.camps[i]!;
        if (!c.visible) continue;
        const distSq = (playerHero.x - c.x) ** 2 + (playerHero.z - c.z) ** 2;
        if (distSq > 14 * 14) continue;
        const sp = projectGround(c.x, c.z);
        if (!sp.visible || sp.x < -80 || sp.x > cssWidth + 80 || sp.y < -30 || sp.y > cssHeight + 120) continue;
        const sec = Math.ceil(c.spawnInSec);
        if (sec <= 6 || c.stacks > 1 || c.stacks === 0) {
          drawGroundEllipse(c.x, c.z, 3.65, "#e9c977a4", null, 1, [4, 7]);
          const stackPrefix =
            c.stacks > 1
              ? pickText(`叠野 ×${c.stacks}  `, `Stack ×${c.stacks}  `, locale)
              : "";
          const label = `${stackPrefix}${pickText(`刷新 ${sec}s`, `Respawn ${sec}s`, locale)}`;
          drawBadge(label, sp.x, sp.y + k * 2.2, "#efd6a1");
        }
      }
    }

    for (let i = 0; i < snapshot.runes.length; i++) {
      const r = snapshot.runes[i]!;
      if (r.visibleToPlayer === false) continue;
      const sp = projectGround(r.x, r.z);
      if (!sp.visible || sp.x < -80 || sp.x > cssWidth + 80 || sp.y < -30 || sp.y > cssHeight + 120) continue;
      const readySec = Math.ceil(r.readyInSec);
      if (!r.active && readySec > 10) continue;
      drawGroundEllipse(r.x, r.z, 1.55, `${r.color}aa`, `${r.color}16`, 1, [5, 5]);
      const rName = pickText(r.nameZh, r.nameEn ?? r.nameZh, locale);
      if (!r.active) {
        drawBadge(`${rName} · ${readySec}s`, sp.x, sp.y - 6, r.color);
      } else {
        const lockSec = snapshot.playerRuneLockSec ?? 0;
        const suffix = lockSec > 0.2 ? ` · ${Math.ceil(lockSec)}s` : "";
        drawBadge(`${rName}${suffix}`, sp.x, sp.y - Math.min(48, k * 1.4), r.color);
      }
    }

    // -----------------------------------------------------------------------
    // 2. Original `dm()` Slender 2D Aiming, Tower Danger, Lock & Anchor Rings
    // -----------------------------------------------------------------------
    if (playerHero && !playerHero.dead) {
      // Vesper Time Anchor countdown ring
      if (playerHero.hasTimeAnchor && playerHero.timeAnchorPos) {
        const rem = Math.max(0, playerHero.timeAnchorRemainingSec);
        const ax = playerHero.timeAnchorPos.x;
        const az = playerHero.timeAnchorPos.z;
        const sp = projectGround(ax, az);
        drawGroundEllipse(ax, az, 1.24, "#d7bb7e", "#6993f032", 1.8, [5, 4]);
        drawGroundEllipse(ax, az, 0.28 + (0.91 * rem) / 4, "#bed8ff", null, 1.5);
        if (sp.visible) {
          drawBadge(
            pickText(`归针  ${rem.toFixed(1)}`, `Anchor  ${rem.toFixed(1)}`, locale),
            sp.x,
            sp.y + k * 1.62,
            "#c5e1ff",
          );
        }
      }

      // Vesper Q Time Trail rewind markers on visible heroes
      for (let i = 0; i < snapshot.heroes.length; i++) {
        const h = snapshot.heroes[i]!;
        if (h.hasTimeTrail && h.timeTrailPos && h.visibleToPlayer) {
          drawGroundEllipse(
            h.timeTrailPos.x,
            h.timeTrailPos.z,
            1.15,
            h.team === playerTeam ? "#ffa58a" : "#86e7ff",
            null,
            1.7,
            [6, 3],
          );
        }
      }

      if (!aimPreview || !aimPreview.active) {
        // Enemy tower proximity danger range circle
        const nearEnemyTower = snapshot.towers.find(
          (t) =>
            !t.dead &&
            t.team !== playerTeam &&
            Math.hypot(playerHero.x - t.x, playerHero.z - t.z) < t.range + 2.3,
        );
        if (nearEnemyTower) {
          drawGroundEllipse(
            nearEnemyTower.x,
            nearEnemyTower.z,
            nearEnemyTower.range + playerHero.bodyRadius,
            "#ff8a65cc",
            null,
            1.1,
            [5, 7],
          );
        }

        // Crisp underfoot locked-target ring
        const lockId = snapshot.orderTargetId ?? playerHero.targetId ?? null;
        if (lockId !== null) {
          const locked =
            snapshot.heroes.find((u) => u.id === lockId) ??
            snapshot.minions.find((u) => u.id === lockId) ??
            snapshot.towers.find((u) => u.id === lockId) ??
            snapshot.cores.find((u) => u.id === lockId) ??
            snapshot.neutrals.find((u) => u.id === lockId) ??
            snapshot.wards.find((u) => u.id === lockId) ??
            null;
          if (locked && !locked.dead && locked.visibleToPlayer) {
            const lPos = entityPosLookup.get(locked.id);
            drawGroundEllipse(
              lPos ? lPos.x : locked.x,
              lPos ? lPos.z : locked.z,
              locked.bodyRadius + 0.44,
              "#ff704a",
              null,
              2.1,
            );
          }
        }
      } else {
        // Slender translucent 2D Skill Wheel Aim Indicators (zero plastic rings, zero tree clipping!)
        const canceling = aimPreview.isCanceling;
        const warn = canceling || aimPreview.isOutOfRange || aimPreview.isBlocked;
        const mainCol = canceling
          ? "#ff6a5c"
          : warn
            ? "#ff8564"
            : aimPreview.targetFilter === "ally"
              ? "#84ffb2"
              : aimPreview.castKind === "unit_target"
                ? "#ffe184"
                : "#8cf2ff";
        const rangeCol = canceling
          ? "#ff6a5cc4"
          : aimPreview.isOutOfRange
            ? "#ffa47e"
            : "#a7ecf4b8";

        const pPos = entityPosLookup.get(playerHero.id);
        const ox = pPos ? pPos.x : aimPreview.originX;
        const oz = pPos ? pPos.z : aimPreview.originZ;
        let tx = aimPreview.targetX;
        let tz = aimPreview.targetZ;
        if (aimPreview.castKind === "unit_target" && aimPreview.lockedEntityId !== null) {
          const lPos = entityPosLookup.get(aimPreview.lockedEntityId);
          if (lPos) {
            tx = lPos.x;
            tz = lPos.z;
          }
        }

        const spOrig = projectGround(ox, oz);
        const spTarg = projectGround(tx, tz);

        // 1. Slender dashed outer range ellipse
        if (aimPreview.range > 0.5) {
          drawGroundEllipse(ox, oz, aimPreview.range, rangeCol, null, 1.3, [8, 5]);
        }

        // Ward sight radius preview
        if (aimPreview.sourceKind === "utility" && (aimPreview.slotIndex === 3 || aimPreview.slotIndex === 4)) {
          const wardSight = aimPreview.slotIndex === 4 ? 10 : 12;
          drawGroundEllipse(tx, tz, wardSight, `${mainCol}b3`, `${mainCol}0d`, 1, [3, 5]);
        }

        const dx = tx - ox;
        const dz = tz - oz;
        const distWorld = Math.hypot(dx, dz);

        if (aimPreview.castKind === "line_skillshot" || aimPreview.castKind === "dash_jump") {
          const len =
            aimPreview.castKind === "line_skillshot"
              ? Math.max(1.5, aimPreview.range || distWorld)
              : Math.max(1.0, distWorld || aimPreview.range);
          const dirLen = Math.hypot(aimPreview.dirX, aimPreview.dirZ) || 1;
          const ux = aimPreview.dirX / dirLen;
          const uz = aimPreview.dirZ / dirLen;
          const ex = aimPreview.castKind === "line_skillshot" ? ox + ux * len : tx;
          const ez = aimPreview.castKind === "line_skillshot" ? oz + uz * len : tz;
          const halfW = Math.max(0.55, aimPreview.radius || aimPreview.width * 0.5 || 0.8);

          const c0 = projectGround(ox - uz * halfW, oz + ux * halfW);
          const c1 = projectGround(ex - uz * halfW, ez + ux * halfW);
          const c2 = projectGround(ex + uz * halfW, ez - ux * halfW);
          const c3 = projectGround(ox + uz * halfW, oz - ux * halfW);

          ctx.save();
          ctx.beginPath();
          ctx.moveTo(c0.x, c0.y);
          ctx.lineTo(c1.x, c1.y);
          ctx.lineTo(c2.x, c2.y);
          ctx.lineTo(c3.x, c3.y);
          ctx.closePath();
          ctx.fillStyle = `${mainCol}26`;
          ctx.fill();
          strokePath("#030e1859", 3.2);
          strokePath(mainCol, 1.5);
          ctx.restore();

          const spEnd = projectGround(ex, ez);
          const segPx = Math.hypot(spEnd.x - spOrig.x, spEnd.y - spOrig.y);
          if (segPx > 20) {
            ctx.save();
            ctx.translate(spOrig.x, spOrig.y);
            ctx.rotate(Math.atan2(spEnd.y - spOrig.y, spEnd.x - spOrig.x));
            ctx.beginPath();
            ctx.moveTo(10, 0);
            ctx.lineTo(segPx - 8, 0);
            ctx.setLineDash([6, 4]);
            strokePath(`${mainCol}c8`, 1.5);
            ctx.setLineDash([]);
            ctx.beginPath();
            ctx.moveTo(segPx - 16, -6.5);
            ctx.lineTo(segPx - 5, 0);
            ctx.lineTo(segPx - 16, 6.5);
            strokePath("#030e1875", 4.0);
            strokePath(mainCol, 2.2);
            ctx.restore();
          }

          if (aimPreview.castKind === "dash_jump") {
            drawGroundEllipse(
              ex,
              ez,
              aimPreview.radius > 1.2 ? aimPreview.radius : 0.62,
              mainCol,
              `${mainCol}24`,
              1.8,
            );
          }
        } else if (aimPreview.castKind === "cone") {
          const coneLen = Math.max(2, aimPreview.range || aimPreview.radius || 5);
          const baseAng = Math.atan2(aimPreview.dirZ, aimPreview.dirX);
          const halfRad = ((aimPreview.coneAngleDeg || 60) * Math.PI) / 360;
          const samples = 22;
          ctx.save();
          ctx.beginPath();
          ctx.moveTo(spOrig.x, spOrig.y);
          for (let s = 0; s <= samples; s++) {
            const a = baseAng - halfRad + (s / samples) * halfRad * 2;
            const pt = projectGround(ox + Math.cos(a) * coneLen, oz + Math.sin(a) * coneLen);
            ctx.lineTo(pt.x, pt.y);
          }
          ctx.closePath();
          ctx.fillStyle = `${mainCol}24`;
          ctx.fill();
          strokePath("#030e1859", 3.2);
          strokePath(mainCol, 1.6);
          ctx.restore();
        } else if (aimPreview.castKind === "circle_aoe" || aimPreview.castKind === "delayed_zone") {
          const rad = Math.max(1.1, aimPreview.radius || 3.2);
          drawGroundEllipse(tx, tz, rad, mainCol, `${mainCol}24`, 2.0);

          // Delicate dashed sightline from caster to AOE center
          const segPx = Math.hypot(spTarg.x - spOrig.x, spTarg.y - spOrig.y);
          if (aimPreview.range > 0.5 && segPx > 24) {
            ctx.save();
            ctx.translate(spOrig.x, spOrig.y);
            ctx.rotate(Math.atan2(spTarg.y - spOrig.y, spTarg.x - spOrig.x));
            ctx.beginPath();
            ctx.moveTo(12, 0);
            ctx.lineTo(segPx - 8, 0);
            ctx.setLineDash([6, 4]);
            strokePath(`${mainCol}b8`, 1.4);
            ctx.restore();
          }

          // Crisp center crosshair + dot
          if (spTarg.visible) {
            ctx.save();
            ctx.beginPath();
            ctx.moveTo(spTarg.x - 6, spTarg.y);
            ctx.lineTo(spTarg.x + 6, spTarg.y);
            ctx.moveTo(spTarg.x, spTarg.y - 6);
            ctx.lineTo(spTarg.x, spTarg.y + 6);
            strokePath("#030e1880", 3.0);
            strokePath(mainCol, 1.4);
            ctx.beginPath();
            ctx.arc(spTarg.x, spTarg.y, 2.8, 0, Math.PI * 2);
            ctx.fillStyle = mainCol;
            ctx.fill();
            ctx.restore();
          }
        } else if (aimPreview.castKind === "unit_target") {
          drawGroundEllipse(tx, tz, 1.05, mainCol, `${mainCol}26`, 2.0);
          const segPx = Math.hypot(spTarg.x - spOrig.x, spTarg.y - spOrig.y);
          if (segPx > 24) {
            ctx.save();
            ctx.translate(spOrig.x, spOrig.y);
            ctx.rotate(Math.atan2(spTarg.y - spOrig.y, spTarg.x - spOrig.x));
            ctx.beginPath();
            ctx.moveTo(12, 0);
            ctx.lineTo(segPx - 10, 0);
            ctx.setLineDash([6, 4]);
            strokePath(`${mainCol}c0`, 1.5);
            ctx.restore();
          }
        } else {
          // Self instant AOE preview
          const selfRad = Math.max(1.2, aimPreview.radius || 3.4);
          drawGroundEllipse(ox, oz, selfRad, mainCol, `${mainCol}20`, 1.8);
        }

        // Cancel / status pill near aim target
        if (canceling && spTarg.visible) {
          drawBadge(
            pickText("松手取消施法", "Release to Cancel", locale),
            spTarg.x,
            spTarg.y - 24,
            "#ff6a5c",
          );
        } else if ((aimPreview.isOutOfRange || aimPreview.isBlocked) && spTarg.visible) {
          const msg = aimPreview.isBlocked
            ? pickText("当前无法施法", "Cannot Cast", locale)
            : pickText("超出施法距离", "Out of Range", locale);
          drawBadge(msg, spTarg.x, spTarg.y - 24, "#ff8564");
        }
      }
    }

    const bars: BarEntry[] = [];

    const pushBar = (
      unit: UnitEntity,
      yOffset: number,
      width: number,
      height: number,
      priority: number,
      opts?: {
        isHero?: boolean;
        isPlayer?: boolean;
        isBoss?: boolean;
        isBuilding?: boolean;
        level?: number;
        mpRatio?: number;
        nameLabel?: string | null;
      },
    ): void => {
      if (unit.dead || !unit.visibleToPlayer) return;
      const pos = entityPosLookup.get(unit.id);
      const wx = pos ? pos.x : unit.x;
      const wy = (pos ? pos.y : unit.y) + yOffset;
      const wz = pos ? pos.z : unit.z;
      const sp = worldToScreen(wx, wy, wz);
      if (!sp.visible || sp.x < -90 || sp.x > cssWidth + 90 || sp.y < 18 || sp.y > cssHeight + 60) {
        return;
      }
      // Avoid clipping non-hero bars behind top scoreboard capsule
      if (!opts?.isHero && !opts?.isBoss && isInsideTopScoreHud(sp.x, sp.y, cssWidth)) {
        return;
      }
      const cc = resolveCcTag(unit, locale);
      bars.push({
        unit,
        sx: Math.round(sp.x),
        sy: Math.round(sp.y),
        baseX: Math.round(sp.x),
        baseY: Math.round(sp.y),
        width: Math.round(width * uiScale),
        height: Math.round(height * uiScale),
        priority,
        isHero: Boolean(opts?.isHero),
        isPlayer: Boolean(opts?.isPlayer),
        isBoss: Boolean(opts?.isBoss),
        isBuilding: Boolean(opts?.isBuilding),
        level: opts?.level ?? 0,
        mpRatio: opts?.mpRatio ?? 0,
        nameLabel: opts?.nameLabel ?? null,
        ccKey: cc?.key ?? null,
        ccLabel: cc?.label ?? null,
      });
    };

    for (let i = 0; i < snapshot.heroes.length; i++) {
      const h = snapshot.heroes[i]!;
      const isPlayer = h.id === snapshot.playerId;
      const heroDef = HEROES[((h.heroIndex % HEROES.length) + HEROES.length) % HEROES.length];
      const nameLabel = heroDef ? pickText(heroDef.nameZh, heroDef.nameEn, locale) : null;
      const tall = [6, 8, 9, 10, 11, 13, 14].includes(h.heroIndex);
      pushBar(h, tall ? 3.35 : 3.05, isPlayer ? 86 : 74, isPlayer ? 8 : 7, isPlayer ? 100 : 80, {
        isHero: true,
        isPlayer,
        level: h.level,
        mpRatio: h.maxMp > 0 ? clamp(h.mp / h.maxMp, 0, 1) : 0,
        nameLabel,
      });
    }

    for (let i = 0; i < snapshot.neutrals.length; i++) {
      const n = snapshot.neutrals[i] as NeutralEntity;
      if (n.isBoss) {
        const def = NEUTRAL_CREEPS[3];
        const bossName = def ? pickText(def.nameZh, def.nameEn, locale) : null;
        pushBar(n, 4.4, 128, 8, 95, {
          isBoss: true,
          nameLabel: bossName ? `${bossName}  ${Math.ceil(n.hp)}` : null,
        });
      } else if (n.hp < n.maxHp) {
        pushBar(n, 2.55, 50, 5, 30);
      }
    }

    for (let i = 0; i < snapshot.towers.length; i++) {
      const t = snapshot.towers[i]!;
      if (t.hp < t.maxHp || Math.hypot(t.x - (playerHero?.x ?? 0), t.z - (playerHero?.z ?? 0)) < 24) {
        pushBar(t, 5.1, 92, 7, 65, { isBuilding: true });
      }
    }

    for (let i = 0; i < snapshot.cores.length; i++) {
      const c = snapshot.cores[i]!;
      if (c.hp < c.maxHp || Math.hypot(c.x - (playerHero?.x ?? 0), c.z - (playerHero?.z ?? 0)) < 28) {
        pushBar(c, 6.4, 112, 8, 75, { isBuilding: true });
      }
    }

    for (let i = 0; i < snapshot.minions.length; i++) {
      const m = snapshot.minions[i]!;
      if (m.hp < m.maxHp || m.kind === "turret" || m.kind === "guardian") {
        pushBar(m, m.kind === "guardian" ? 2.25 : 1.72, 34, 4, 15);
      }
    }

    // Anti-overlap pass ONLY for hero & boss plates (never stack minion bars into a vertical ladder!)
    const heroBossBars = bars.filter((b) => b.isHero || b.isBoss);
    const minorBars = bars.filter((b) => !b.isHero && !b.isBoss);
    heroBossBars.sort((a, b) => b.priority - a.priority || b.baseY - a.baseY);

    const occupiedBoxes: Array<{ left: number; right: number; top: number; bottom: number }> = [];
    for (let i = 0; i < heroBossBars.length; i++) {
      const b = heroBossBars[i]!;
      const halfW = b.width * 0.5 + 18;
      const topPad = 24;
      const botPad = b.height + 12;
      let y = Math.max(76, b.sy);
      for (let pass = 0; pass < 5; pass++) {
        let bumped = false;
        for (let j = 0; j < occupiedBoxes.length; j++) {
          const p = occupiedBoxes[j]!;
          if (b.sx + halfW > p.left && b.sx - halfW < p.right && y - topPad < p.bottom && y + botPad > p.top) {
            y = Math.floor(p.top - botPad - 3);
            bumped = true;
          }
        }
        if (!bumped) break;
      }
      b.sy = Math.round(y);
      occupiedBoxes.push({
        left: b.sx - halfW,
        right: b.sx + halfW,
        top: b.sy - topPad,
        bottom: b.sy + botPad,
      });
    }

    // Filter cluttered minor bars that collide with hero/boss plates, keep them strictly anchored on unit
    const filteredMinors = minorBars.filter((m) => {
      if (m.isBuilding) return true;
      for (let j = 0; j < occupiedBoxes.length; j++) {
        const p = occupiedBoxes[j]!;
        if (m.sx + m.width * 0.5 > p.left && m.sx - m.width * 0.5 < p.right && m.sy + 12 > p.top && m.sy - 12 < p.bottom) {
          return false;
        }
      }
      return true;
    });

    // Draw minor bars first, then hero/boss plates on top (player last)
    const drawOrder = [...filteredMinors, ...heroBossBars.slice().reverse()];
    for (let i = 0; i < drawOrder.length; i++) {
      const b = drawOrder[i]!;
      const u = b.unit;
      const totalBarCap = Math.max(1, u.maxHp + u.shield);
      const hpFrac = clamp(u.hp / totalBarCap, 0, 1);
      const shieldFrac = clamp(u.shield / totalBarCap, 0, 1 - hpFrac);

      const left = Math.round(b.sx - b.width * 0.5);
      const top = Math.round(b.sy - b.height * 0.5);

      // Subtle leader line when hero plate was nudged away from overlap
      if (b.isHero && b.baseY - b.sy > 18) {
        ctx.beginPath();
        ctx.moveTo(b.sx, top + b.height + 8);
        ctx.lineTo(b.baseX, b.baseY + 4);
        ctx.lineWidth = 1;
        ctx.strokeStyle = b.isPlayer ? "rgba(152,247,90,0.55)" : "rgba(180,210,235,0.45)";
        ctx.stroke();
      }

      // Dark iron frame
      ctx.fillStyle = "#070d12";
      ctx.fillRect(left - 2, top - 2, b.width + 4, b.height + (b.isHero ? 7 : 4));

      // Missing HP dark track
      ctx.fillStyle = "#362126";
      ctx.fillRect(left, top, b.width, b.height);

      // HP Fill
      ctx.fillStyle = resolveHpColor(u, playerTeam, b.isPlayer);
      ctx.fillRect(left, top, Math.round(b.width * hpFrac), b.height);

      // Shield segment
      if (shieldFrac > 0.005) {
        ctx.fillStyle = "#edf7ff";
        ctx.fillRect(left + Math.round(b.width * hpFrac), top, Math.ceil(b.width * shieldFrac), b.height);
      }

      // Segment ticks for heroes, buildings & boss
      if (b.isHero || b.isBoss || b.isBuilding) {
        const stepHp = b.isBoss || b.isBuilding ? 1000 : 250;
        const segs = Math.min(12, Math.floor(u.maxHp / stepHp));
        ctx.fillStyle = "rgba(7, 18, 32, 0.62)";
        for (let s = 1; s <= segs; s++) {
          const tx = left + Math.round(((s * stepHp) / totalBarCap) * b.width);
          if (tx > left + 2 && tx < left + b.width - 2) {
            ctx.fillRect(tx, top, 1, b.height);
          }
        }
      }

      if (b.isHero) {
        // Mana sub-bar
        ctx.fillStyle = "#0e1d30";
        ctx.fillRect(left, top + b.height + 1, b.width, 3);
        ctx.fillStyle = "#5eadff";
        ctx.fillRect(left, top + b.height + 1, Math.round(b.width * b.mpRatio), 3);

        // Border highlight
        ctx.strokeStyle = b.isPlayer ? "#dbf8af" : u.team === playerTeam ? "#72d8ff" : "#ff9b66";
        ctx.lineWidth = b.isPlayer ? 1.4 : 1;
        ctx.strokeRect(left - 2, top - 2, b.width + 4, b.height + 7);

        // Player chevron pointer
        if (b.isPlayer) {
          const py = top + b.height + 6;
          ctx.beginPath();
          ctx.moveTo(b.sx - 5, py);
          ctx.lineTo(b.sx + 5, py);
          ctx.lineTo(b.sx, py + 5);
          ctx.closePath();
          ctx.strokeStyle = "#152320";
          ctx.lineWidth = 2;
          ctx.stroke();
          ctx.fillStyle = "#d9ff91";
          ctx.fill();
        }

        // Level badge box on left
        const bw = Math.round(17 * uiScale);
        const bh = Math.round(15 * uiScale);
        ctx.fillStyle = "#12222c";
        ctx.fillRect(left - bw - 2, top - 2, bw, bh);
        ctx.strokeStyle = theme.ui.borderForgedGold;
        ctx.lineWidth = 1;
        ctx.strokeRect(left - bw - 2, top - 2, bw, bh);

        ctx.fillStyle = "#fff3c4";
        ctx.font = `700 ${Math.round(11 * uiScale)}px system-ui, -apple-system, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(b.level), left - bw * 0.5 - 2, top - 2 + bh * 0.54);
      } else if (b.isBoss || b.isBuilding) {
        ctx.strokeStyle = b.isBoss ? theme.palette.gildedWarm : "rgba(201, 154, 68, 0.72)";
        ctx.lineWidth = 1.2;
        ctx.strokeRect(left - 1, top - 1, b.width + 2, b.height + 2);
      }

      // Localized Nameplate + CC Tag above bar (strictly zh-CN or en!)
      const headerText =
        b.nameLabel && b.ccLabel
          ? `${b.nameLabel} · ${b.ccLabel}`
          : b.ccLabel ?? b.nameLabel;
      if (headerText && !isInsideTopScoreHud(b.sx, top - 8, cssWidth)) {
        ctx.font = `600 ${Math.round(12 * uiScale)}px system-ui, -apple-system, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        ctx.lineWidth = 3;
        ctx.lineJoin = "round";
        ctx.strokeStyle = "rgba(8, 17, 26, 0.9)";
        ctx.strokeText(headerText, b.sx, top - 5);
        ctx.fillStyle =
          b.ccKey === "stun" || b.ccKey === "root" || b.ccKey === "taunt"
            ? "#ffdb65"
            : b.ccKey === "silence"
              ? "#c7a4ff"
              : b.isBoss
                ? "#fdd683"
                : b.isPlayer
                  ? "#daffab"
                  : "#f5f0e4";
        ctx.fillText(headerText, b.sx, top - 5);
      }
    }

    // -----------------------------------------------------------------------
    // Floating Coalesced Combat Numbers (anti-overlap against hero plates + top HUD)
    // -----------------------------------------------------------------------
    const safeDt = clamp(dt, 0, 0.1);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const popupBoxes = [...occupiedBoxes];

    for (let i = popups.length - 1; i >= 0; i--) {
      const p = popups[i]!;
      p.age += safeDt;
      if (p.age >= p.duration) {
        popups.splice(i, 1);
        continue;
      }
      const u = p.age / p.duration;
      const sp = worldToScreen(p.x, p.y + 0.5 + u * 1.45, p.z);
      if (!sp.visible) continue;

      const isCrit = p.kind === "crit";
      const popScale = u < 0.16 ? 0.78 + (u / 0.16) * 0.42 : 1.2 - Math.min(0.24, (u - 0.16) * 0.34);
      const alpha = u > 0.7 ? clamp((1 - u) / 0.3, 0, 1) : 1;
      const fontSize = Math.round((isCrit ? 19 : p.kind === "gold" ? 15 : 15) * popScale * uiScale);
      ctx.font = `800 ${fontSize}px system-ui, -apple-system, sans-serif`;
      const halfW = ctx.measureText(p.text).width * 0.5 + 4;
      const halfH = fontSize * 0.55 + 2;

      // Find first non-overlapping slot near projected point
      const sidePref = sp.x < cssWidth * 0.5 ? -1 : 1;
      let px = sp.x;
      let py = sp.y;
      let placedOk = false;
      const dyCandidates = [0, -18, -36, -54];
      const dxCandidates = [0, sidePref * 34, -sidePref * 34, sidePref * 62];
      for (let di = 0; di < dyCandidates.length && !placedOk; di++) {
        for (let xi = 0; xi < dxCandidates.length; xi++) {
          const cx = Math.round(sp.x + dxCandidates[xi]! * uiScale);
          const cy = Math.round(sp.y + dyCandidates[di]! * uiScale);
          if (cx - halfW < 4 || cx + halfW > cssWidth - 4 || cy - halfH < 4 || cy + halfH > cssHeight - 4) continue;
          if (isInsideTopScoreHud(cx, cy, cssWidth)) continue;
          let collides = false;
          for (let b = 0; b < popupBoxes.length; b++) {
            const box = popupBoxes[b]!;
            if (cx + halfW > box.left && cx - halfW < box.right && cy + halfH > box.top && cy - halfH < box.bottom) {
              collides = true;
              break;
            }
          }
          if (!collides) {
            px = cx;
            py = cy;
            placedOk = true;
            break;
          }
        }
      }
      if (!placedOk) continue;

      popupBoxes.push({ left: px - halfW, right: px + halfW, top: py - halfH, bottom: py + halfH });

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.font = `800 ${fontSize}px system-ui, -apple-system, sans-serif`;
      ctx.lineWidth = 3.2;
      ctx.lineJoin = "round";
      ctx.strokeStyle = "rgba(14, 12, 18, 0.94)";
      ctx.strokeText(p.text, px, py);
      ctx.fillStyle =
        p.colorHex ||
        (isCrit
          ? "#ffdf6e"
          : p.kind === "heal"
            ? "#7ef796"
            : p.kind === "magic"
              ? "#98e8ff"
              : p.kind === "gold"
                ? "#ffd45c"
                : "#fff0ba");
      ctx.fillText(p.text, px, py);
      ctx.restore();
    }

    // Low-HP crimson warning vignette
    if (playerHero && !playerHero.dead && playerHero.hp < playerHero.maxHp * 0.28) {
      const vig = ctx.createRadialGradient(
        cssWidth * 0.5,
        cssHeight * 0.5,
        Math.min(cssHeight, cssWidth) * 0.32,
        cssWidth * 0.5,
        cssHeight * 0.5,
        Math.hypot(cssWidth, cssHeight) * 0.496,
      );
      vig.addColorStop(0, "rgba(145, 0, 0, 0)");
      vig.addColorStop(1, "rgba(222, 38, 0, 0.42)");
      ctx.fillStyle = vig;
      ctx.fillRect(0, 0, cssWidth, cssHeight);
    }
  }

  return {
    canvas,
    setLocale(next: Locale): void {
      locale = next;
    },
    resize,
    reset(): void {
      popups.length = 0;
      seenPopupIds.clear();
    },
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
