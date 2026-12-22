/**
 * Runespire Vale (圣符峡谷) — Honor-of-Kings-Style Dual-Thumb Skill Wheel
 *
 * Right-bottom combat cluster:
 *  - Large crimson crossed-broadswords Basic Attack button (hold to repeat)
 *  - Left-arc Last-Hit Minion (Z) & Siege Tower (X) buttons
 *  - Outer-arc 4 forged-bronze circular Skill buttons (Q/W/E/R, R gilded aura,
 *    level-up "+" badges, rank pips, radial cooldown sweep, OOM / silenced indicators)
 *  - Wheel drag aiming (>12px enters manual aim, <12px tap uses smart target lock)
 *    with floating crimson "x" Cancel Zone
 *  - Left-bottom utility arc: Recall (B), Heal (D), Flash (F), Observer/Sentry Wards,
 *    and 1-2 auto-appearing Active Relic quick slots (5/6)
 */

import { HEROES } from "../data/heroes.ts";
import { ITEMS_BY_ID } from "../data/items.ts";
import { UTILITIES_BY_KIND } from "../data/utilities.ts";
import { getUiStrings, pickText } from "../i18n.ts";
import { RUNESPIRE_THEME } from "../theme/runespire-theme.ts";
import type {
  ActiveAimPreview,
  HeroDef,
  HeroEntity,
  HudSnapshot,
  ItemDef,
  Locale,
  SimCommand,
  SkillAimPayload,
  SkillCastKind,
  SkillDef,
  SkillSlotIndex,
  TargetFilter,
  TargetPriorityStrategy,
  ToastTone,
  UnitEntity,
  UtilityKind,
  Vec2,
} from "../types.ts";
import {
  applyAtlasStyle,
  getHudControlStyle,
  getItemDefStyle,
  getSkillDefStyle,
  getUtilityAtlasStyle,
} from "../ui/atlas-style.ts";
import { formatCooldownShort } from "../ui/item-helpers.ts";
import {
  projectScreenVectorToWorld,
  type ScreenGroundBasis,
} from "./joystick.ts";

export interface ActiveItemEntry {
  readonly invSlot: number;
  readonly item: ItemDef;
  readonly cooldownSec: number;
}

/**
 * Extracts up to `maxCount` owned active-relic items from player inventory.
 */
export function collectPlayerActiveItems(
  player: HeroEntity,
  maxCount = 2,
): readonly ActiveItemEntry[] {
  const result: ActiveItemEntry[] = [];
  for (let i = 0; i < player.itemIds.length; i++) {
    const itemId = player.itemIds[i];
    if (!itemId) continue;
    const def = ITEMS_BY_ID.get(itemId);
    if (!def?.active) continue;
    result.push({
      invSlot: i,
      item: def,
      cooldownSec: player.itemCooldowns[i] ?? 0,
    });
    if (result.length >= maxCount) break;
  }
  return result;
}

/**
 * Checks if a skill slot can currently be upgraded by the player.
 */
export function canLevelUpSkillSlot(
  heroDef: HeroDef,
  player: HeroEntity,
  slot: SkillSlotIndex,
): boolean {
  if (player.skillPoints <= 0) return false;
  const skill = heroDef.skills[slot];
  const rank = player.skillRanks[slot] ?? 0;
  if (rank >= skill.maxRank) return false;
  const reqLevel = skill.learnLevels[rank] ?? 99;
  return player.level >= reqLevel;
}

/**
 * Resolves the best smart target in range respecting filter and priority strategy.
 */
export function findSmartTarget(
  player: HeroEntity,
  units: readonly UnitEntity[],
  range: number,
  targetFilter: TargetFilter,
  priority: TargetPriorityStrategy,
  aimPoint?: Vec2,
): UnitEntity | null {
  if (targetFilter === "none") return null;

  const searchRange = Math.max(range, 3.5);
  const candidates: UnitEntity[] = [];

  for (const unit of units) {
    if (unit.dead || unit.id === player.id) continue;
    if (targetFilter === "enemy") {
      if (unit.team === player.team) continue;
      if (!unit.visibleToPlayer) continue;
    } else if (targetFilter === "ally") {
      if (unit.team !== player.team) continue;
      if (unit.kind !== "hero") continue;
    }

    const dist = Math.hypot(unit.x - player.x, unit.z - player.z);
    if (dist <= searchRange + unit.bodyRadius) {
      candidates.push(unit);
    }
  }

  if (candidates.length === 0) return null;

  const scoreCandidate = (u: UnitEntity): number => {
    const distToPlayer = Math.hypot(u.x - player.x, u.z - player.z);
    const distToAim = aimPoint
      ? Math.hypot(u.x - aimPoint.x, u.z - aimPoint.z)
      : distToPlayer;
    // Prefer enemy heroes over creeps/structures unless manual aim point is much closer
    const heroBonus = u.kind === "hero" ? -1000 : u.kind === "tower" || u.kind === "core" ? -100 : 0;

    if (aimPoint) {
      return distToAim * 10 + (u.kind === "hero" ? -15 : 0);
    }
    if (targetFilter === "ally") {
      return (u.hp / Math.max(1, u.maxHp)) * 100 + distToPlayer * 0.5;
    }
    if (priority === "lowest_hp") {
      return heroBonus + u.hp * 0.1 + distToPlayer;
    }
    if (priority === "lowest_pct") {
      return heroBonus + (u.hp / Math.max(1, u.maxHp)) * 100 + distToPlayer * 0.5;
    }
    return heroBonus + distToPlayer;
  };

  candidates.sort((a, b) => scoreCandidate(a) - scoreCandidate(b));
  return candidates[0] ?? null;
}

export interface AimSpec {
  readonly sourceKind: "skill" | "item" | "utility";
  readonly slotIndex: number;
  readonly utilityKind?: UtilityKind;
  readonly castKind: SkillCastKind;
  readonly targetFilter: TargetFilter;
  readonly range: number;
  readonly radius: number;
  readonly width: number;
  readonly coneAngleDeg: number;
}

/**
 * Builds an ActiveAimPreview from either a manual world target point or smart targeting.
 */
export function buildAimPreview(
  spec: AimSpec,
  player: HeroEntity,
  units: readonly UnitEntity[],
  priority: TargetPriorityStrategy,
  options: {
    readonly manualWorldPoint?: Vec2;
    readonly manualDir?: Vec2;
    readonly manualMag?: number;
    readonly isCanceling?: boolean;
  } = {},
): ActiveAimPreview {
  const effectiveRange = Math.max(0, spec.range);
  const isCanceling = Boolean(options.isCanceling);

  let dirX = Math.sin(player.yaw);
  let dirZ = Math.cos(player.yaw);
  let targetX = player.x;
  let targetZ = player.z;
  let lockedEntityId: number | null = null;
  let isOutOfRange = false;

  if (spec.castKind === "self_instant") {
    targetX = player.x;
    targetZ = player.z;
  } else if (options.manualWorldPoint) {
    const dx = options.manualWorldPoint.x - player.x;
    const dz = options.manualWorldPoint.z - player.z;
    const dist = Math.hypot(dx, dz);
    if (dist > 1e-4) {
      dirX = dx / dist;
      dirZ = dz / dist;
    }
    if (effectiveRange > 0 && dist > effectiveRange) {
      isOutOfRange = true;
      targetX = player.x + dirX * effectiveRange;
      targetZ = player.z + dirZ * effectiveRange;
    } else {
      targetX = options.manualWorldPoint.x;
      targetZ = options.manualWorldPoint.z;
    }

    if (spec.targetFilter !== "none") {
      const locked = findSmartTarget(
        player,
        units,
        Math.max(effectiveRange, 2),
        spec.targetFilter,
        priority,
        { x: targetX, z: targetZ },
      );
      if (locked && Math.hypot(locked.x - targetX, locked.z - targetZ) <= Math.max(spec.radius, 2.4)) {
        lockedEntityId = locked.id;
        if (spec.castKind === "unit_target") {
          targetX = locked.x;
          targetZ = locked.z;
          const ldx = locked.x - player.x;
          const ldz = locked.z - player.z;
          const lLen = Math.hypot(ldx, ldz);
          if (lLen > 1e-4) {
            dirX = ldx / lLen;
            dirZ = ldz / lLen;
          }
        }
      }
    }
  } else if (options.manualDir) {
    const dLen = Math.hypot(options.manualDir.x, options.manualDir.z);
    if (dLen > 1e-4) {
      dirX = options.manualDir.x / dLen;
      dirZ = options.manualDir.z / dLen;
    }
    const pull = Math.min(1, Math.max(0.2, options.manualMag ?? 1));
    const castDist =
      spec.castKind === "line_skillshot" || spec.castKind === "cone"
        ? effectiveRange
        : effectiveRange * pull;
    targetX = player.x + dirX * castDist;
    targetZ = player.z + dirZ * castDist;

    if (spec.targetFilter !== "none") {
      const locked = findSmartTarget(
        player,
        units,
        effectiveRange,
        spec.targetFilter,
        priority,
        { x: targetX, z: targetZ },
      );
      if (locked && Math.hypot(locked.x - targetX, locked.z - targetZ) <= Math.max(spec.radius, 3.0)) {
        lockedEntityId = locked.id;
        if (spec.castKind === "unit_target") {
          targetX = locked.x;
          targetZ = locked.z;
        }
      }
    }
  } else {
    // Smart-cast default aim
    const smart = findSmartTarget(player, units, effectiveRange, spec.targetFilter, priority);
    if (smart) {
      lockedEntityId = smart.id;
      const dx = smart.x - player.x;
      const dz = smart.z - player.z;
      const dist = Math.hypot(dx, dz);
      if (dist > 1e-4) {
        dirX = dx / dist;
        dirZ = dz / dist;
      }
      const clampedDist = effectiveRange > 0 ? Math.min(dist, effectiveRange) : dist;
      targetX = player.x + dirX * clampedDist;
      targetZ = player.z + dirZ * clampedDist;
    } else {
      const defaultDist = spec.castKind === "dash_jump" ? effectiveRange : effectiveRange * 0.72;
      targetX = player.x + dirX * defaultDist;
      targetZ = player.z + dirZ * defaultDist;
    }
  }

  const colorHex = isCanceling
    ? RUNESPIRE_THEME.vfx.aimCancelFill
    : spec.targetFilter === "ally"
      ? RUNESPIRE_THEME.vfx.aimAllyFill
      : RUNESPIRE_THEME.vfx.aimArrowFill;

  return {
    active: true,
    sourceKind: spec.sourceKind,
    slotIndex: spec.slotIndex,
    castKind: spec.castKind,
    targetFilter: spec.targetFilter,
    originX: player.x,
    originZ: player.z,
    targetX,
    targetZ,
    dirX,
    dirZ,
    range: effectiveRange,
    radius: spec.radius,
    width: spec.width,
    coneAngleDeg: spec.coneAngleDeg,
    lockedEntityId,
    isOutOfRange,
    isBlocked: player.silenced && spec.sourceKind === "skill",
    isCanceling,
    colorHex,
  };
}

export function previewToAimPayload(preview: ActiveAimPreview): SkillAimPayload {
  return {
    kind: preview.castKind,
    dirX: preview.dirX,
    dirZ: preview.dirZ,
    targetX: preview.targetX,
    targetZ: preview.targetZ,
    ...(preview.lockedEntityId !== null ? { targetEntityId: preview.lockedEntityId } : {}),
    ...(preview.isCanceling ? { canceled: true } : {}),
  };
}

export interface SkillWheelOptions {
  readonly containerEl: HTMLElement;
  readonly locale: Locale;
  readonly getSnapshot: () => HudSnapshot | null;
  readonly getUnits: () => readonly UnitEntity[];
  readonly getBasis: () => ScreenGroundBasis;
  readonly onCommand: (cmd: SimCommand) => void;
  readonly onAimPreviewChange: (preview: ActiveAimPreview | null) => void;
  readonly onToast?: (message: string, tone?: ToastTone) => void;
}

interface ActiveWheelDrag {
  readonly pointerId: number;
  readonly spec: AimSpec;
  readonly startX: number;
  readonly startY: number;
  readonly buttonEl: HTMLElement;
  isManualDrag: boolean;
  isCanceling: boolean;
  preview: ActiveAimPreview;
}

interface SkillBtnRefs {
  readonly root: HTMLDivElement;
  readonly btn: HTMLButtonElement;
  readonly iconEl: HTMLDivElement;
  readonly ringEl: HTMLDivElement;
  readonly cdSweepEl: HTMLDivElement;
  readonly cdTextEl: HTMLSpanElement;
  readonly manaEl: HTMLSpanElement;
  readonly keyEl: HTMLSpanElement;
  readonly pipsEl: HTMLDivElement;
  readonly levelUpBtn: HTMLButtonElement;
  readonly badgeEl: HTMLSpanElement;
}

interface UtilityBtnRefs {
  readonly kind: UtilityKind;
  readonly btn: HTMLButtonElement;
  readonly iconEl: HTMLDivElement;
  readonly cdSweepEl: HTMLDivElement;
  readonly cdTextEl: HTMLSpanElement;
  readonly badgeEl: HTMLSpanElement;
  readonly labelEl: HTMLSpanElement;
}

interface ActiveItemBtnRefs {
  readonly index: 0 | 1;
  readonly btn: HTMLButtonElement;
  readonly iconEl: HTMLDivElement;
  readonly cdSweepEl: HTMLDivElement;
  readonly cdTextEl: HTMLSpanElement;
  readonly keyEl: HTMLSpanElement;
  invSlot: number;
  itemId: string;
}

const WHEEL_DRAG_THRESHOLD_PX = 12;
const WHEEL_DRAG_MAX_PX = 72;
const REPEAT_ATTACK_INTERVAL_MS = 180;

export class SkillWheel {
  private readonly containerEl: HTMLElement;
  private readonly getSnapshot: () => HudSnapshot | null;
  private readonly getUnits: () => readonly UnitEntity[];
  private readonly getBasis: () => ScreenGroundBasis;
  private readonly onCommand: (cmd: SimCommand) => void;
  private readonly onAimPreviewChange: (preview: ActiveAimPreview | null) => void;
  private readonly onToast?: (message: string, tone?: ToastTone) => void;

  private locale: Locale;
  private lastHeroId = "";
  private activeDrag: ActiveWheelDrag | null = null;
  private repeatAttackTimer: number | null = null;
  private repeatAttackPointerId: number | null = null;
  private disabled = false;
  private disposed = false;

  private readonly cancelZoneEl: HTMLDivElement;
  private readonly cancelLabelEl: HTMLSpanElement;
  private readonly attackBtn: HTMLButtonElement;
  private readonly attackLabelEl: HTMLSpanElement;
  private readonly minionBtn: HTMLButtonElement;
  private readonly minionLabelEl: HTMLSpanElement;
  private readonly towerBtn: HTMLButtonElement;
  private readonly towerLabelEl: HTMLSpanElement;
  private readonly skillBtns: readonly [SkillBtnRefs, SkillBtnRefs, SkillBtnRefs, SkillBtnRefs];
  private readonly utilityBtns: readonly UtilityBtnRefs[];
  private readonly activeItemBtns: readonly [ActiveItemBtnRefs, ActiveItemBtnRefs];

  private readonly handleWindowPointerMoveBound: (ev: PointerEvent) => void;
  private readonly handleWindowPointerUpBound: (ev: PointerEvent) => void;
  private readonly repeatReleaseHandlers: Array<(ev: PointerEvent) => void> = [];

  constructor(options: SkillWheelOptions) {
    this.containerEl = options.containerEl;
    this.locale = options.locale;
    this.getSnapshot = options.getSnapshot;
    this.getUnits = options.getUnits;
    this.getBasis = options.getBasis;
    this.onCommand = options.onCommand;
    this.onAimPreviewChange = options.onAimPreviewChange;
    if (options.onToast) {
      this.onToast = options.onToast;
    }

    this.containerEl.innerHTML = "";
    this.containerEl.classList.add("rs-skill-wheel");

    // 1. Floating crimson Cancel Zone
    this.cancelZoneEl = document.createElement("div");
    this.cancelZoneEl.className = "rs-cancel-zone";
    this.cancelZoneEl.setAttribute("aria-hidden", "true");
    const cancelGlyph = document.createElement("span");
    cancelGlyph.className = "rs-cancel-glyph";
    cancelGlyph.textContent = "×";
    this.cancelLabelEl = document.createElement("span");
    this.cancelLabelEl.className = "rs-cancel-label";
    this.cancelZoneEl.append(cancelGlyph, this.cancelLabelEl);
    this.containerEl.appendChild(this.cancelZoneEl);

    // 2. Utilities & Active Items Strip (left-bottom arc of right cluster)
    const utilityRow = document.createElement("div");
    utilityRow.className = "rs-utility-arc";

    const utilityKinds: readonly UtilityKind[] = [
      "recall",
      "heal",
      "flash",
      "ward_obs",
      "ward_sentry",
    ];
    this.utilityBtns = utilityKinds.map((kind) => {
      const util = UTILITIES_BY_KIND[kind];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `rs-util-btn rs-util-btn--${kind}`;
      btn.dataset.utilityKind = kind;

      const iconEl = document.createElement("div");
      iconEl.className = "rs-util-icon";
      applyAtlasStyle(iconEl, getUtilityAtlasStyle(kind));

      const ringEl = document.createElement("div");
      ringEl.className = "rs-util-ring";
      applyAtlasStyle(ringEl, getHudControlStyle("skill_ring"));

      const cdSweepEl = document.createElement("div");
      cdSweepEl.className = "rs-cd-sweep";
      const cdTextEl = document.createElement("span");
      cdTextEl.className = "rs-cd-text";

      const badgeEl = document.createElement("span");
      badgeEl.className = "rs-util-badge";
      badgeEl.textContent = util.hotkey;

      const labelEl = document.createElement("span");
      labelEl.className = "rs-util-label";

      btn.append(iconEl, ringEl, cdSweepEl, cdTextEl, badgeEl, labelEl);
      btn.addEventListener("pointerdown", (ev) => this.onUtilityPointerDown(ev, kind, btn));
      utilityRow.appendChild(btn);

      return { kind, btn, iconEl, cdSweepEl, cdTextEl, badgeEl, labelEl };
    });

    // 2 auto-appearing Active Relic quick slots (5 / 6)
    const activeItemsWrap = document.createElement("div");
    activeItemsWrap.className = "rs-active-items-arc";
    const createActiveSlot = (index: 0 | 1): ActiveItemBtnRefs => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "rs-active-item-btn is-hidden";

      const iconEl = document.createElement("div");
      iconEl.className = "rs-active-item-icon";

      const ringEl = document.createElement("div");
      ringEl.className = "rs-util-ring";
      applyAtlasStyle(ringEl, getHudControlStyle("skill_ring"));

      const cdSweepEl = document.createElement("div");
      cdSweepEl.className = "rs-cd-sweep";
      const cdTextEl = document.createElement("span");
      cdTextEl.className = "rs-cd-text";

      const keyEl = document.createElement("span");
      keyEl.className = "rs-util-badge";
      keyEl.textContent = index === 0 ? "5" : "6";

      btn.append(iconEl, ringEl, cdSweepEl, cdTextEl, keyEl);
      const ref: ActiveItemBtnRefs = {
        index,
        btn,
        iconEl,
        cdSweepEl,
        cdTextEl,
        keyEl,
        invSlot: -1,
        itemId: "",
      };
      btn.addEventListener("pointerdown", (ev) => this.onActiveItemPointerDown(ev, ref));
      activeItemsWrap.appendChild(btn);
      return ref;
    };
    this.activeItemBtns = [createActiveSlot(0), createActiveSlot(1)];

    this.containerEl.append(activeItemsWrap, utilityRow);

    // 3. Main Combat Pad (4 skills arc + sub-attack minion/tower + large basic attack)
    // Includes anti-misclick shield so 4-8px thumb slips into button gaps never penetrate to canvas.
    const combatPad = document.createElement("div");
    combatPad.className = "rs-combat-pad";
    const blockPassthrough = (ev: Event): void => {
      ev.stopPropagation();
      if (ev.cancelable) ev.preventDefault();
    };
    for (const guardEl of [utilityRow, activeItemsWrap, combatPad]) {
      guardEl.addEventListener("pointerdown", blockPassthrough);
      guardEl.addEventListener("mousedown", blockPassthrough);
      guardEl.addEventListener("touchstart", blockPassthrough, { passive: false });
      guardEl.addEventListener("contextmenu", blockPassthrough);
      guardEl.addEventListener("click", (ev) => ev.stopPropagation());
    }
    this.containerEl.addEventListener("contextmenu", blockPassthrough);

    // 4 Skill Buttons in arc
    const makeSkillBtn = (slot: SkillSlotIndex): SkillBtnRefs => {
      const root = document.createElement("div");
      root.className = `rs-skill-slot rs-skill-slot--${slot}${slot === 3 ? " rs-skill-slot--ult" : ""}`;

      const levelUpBtn = document.createElement("button");
      levelUpBtn.type = "button";
      levelUpBtn.className = "rs-skill-levelup is-hidden";
      levelUpBtn.textContent = "+";
      levelUpBtn.addEventListener("pointerdown", (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        this.onCommand({ type: "level_up_skill", slot });
      });

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `rs-skill-btn${slot === 3 ? " rs-skill-btn--ult" : ""}`;
      btn.dataset.skillSlot = String(slot);
      if (slot === 0) {
        btn.setAttribute("data-voxa-action", "skill0");
      }

      const iconEl = document.createElement("div");
      iconEl.className = "rs-skill-icon";

      const ringEl = document.createElement("div");
      ringEl.className = "rs-skill-ring";
      applyAtlasStyle(ringEl, getHudControlStyle("skill_ring"));

      const cdSweepEl = document.createElement("div");
      cdSweepEl.className = "rs-cd-sweep";
      const cdTextEl = document.createElement("span");
      cdTextEl.className = "rs-cd-text";

      const manaEl = document.createElement("span");
      manaEl.className = "rs-mana-cost";

      const keyEl = document.createElement("span");
      keyEl.className = "rs-hotkey-badge";
      keyEl.textContent = (["Q", "W", "E", "R"] as const)[slot]!;

      const badgeEl = document.createElement("span");
      badgeEl.className = "rs-skill-passive-tag is-hidden";

      const pipsEl = document.createElement("div");
      pipsEl.className = "rs-rank-pips";
      const pipCount = slot === 3 ? 3 : 4;
      for (let i = 0; i < pipCount; i++) {
        const pip = document.createElement("span");
        pip.className = "rs-rank-pip";
        pipsEl.appendChild(pip);
      }

      btn.append(iconEl, ringEl, cdSweepEl, cdTextEl, manaEl, keyEl, badgeEl);
      btn.addEventListener("pointerdown", (ev) => this.onSkillPointerDown(ev, slot, btn));

      root.append(levelUpBtn, btn, pipsEl);
      combatPad.appendChild(root);

      return {
        root,
        btn,
        iconEl,
        ringEl,
        cdSweepEl,
        cdTextEl,
        manaEl,
        keyEl,
        pipsEl,
        levelUpBtn,
        badgeEl,
      };
    };

    this.skillBtns = [
      makeSkillBtn(0),
      makeSkillBtn(1),
      makeSkillBtn(2),
      makeSkillBtn(3),
    ];

    // Secondary Attack Buttons: Last-Hit Minion (Z) & Siege Tower (X)
    this.minionBtn = document.createElement("button");
    this.minionBtn.type = "button";
    this.minionBtn.className = "rs-sub-attack-btn rs-sub-attack-btn--minion";
    this.minionBtn.setAttribute("data-attack-filter", "minion");
    const minionIcon = document.createElement("div");
    minionIcon.className = "rs-sub-attack-icon";
    applyAtlasStyle(minionIcon, getUtilityAtlasStyle("attack_minion"));
    const minionRing = document.createElement("div");
    minionRing.className = "rs-util-ring";
    applyAtlasStyle(minionRing, getHudControlStyle("skill_ring"));
    this.minionLabelEl = document.createElement("span");
    this.minionLabelEl.className = "rs-sub-attack-label";
    this.minionBtn.append(minionIcon, minionRing, this.minionLabelEl);
    this.bindHoldAttackButton(this.minionBtn, "minion");

    this.towerBtn = document.createElement("button");
    this.towerBtn.type = "button";
    this.towerBtn.className = "rs-sub-attack-btn rs-sub-attack-btn--tower";
    this.towerBtn.setAttribute("data-attack-filter", "tower");
    const towerIcon = document.createElement("div");
    towerIcon.className = "rs-sub-attack-icon";
    applyAtlasStyle(towerIcon, getUtilityAtlasStyle("attack_tower"));
    const towerRing = document.createElement("div");
    towerRing.className = "rs-util-ring";
    applyAtlasStyle(towerRing, getHudControlStyle("skill_ring"));
    this.towerLabelEl = document.createElement("span");
    this.towerLabelEl.className = "rs-sub-attack-label";
    this.towerBtn.append(towerIcon, towerRing, this.towerLabelEl);
    this.bindHoldAttackButton(this.towerBtn, "tower");

    // Large Crimson Crossed-Broadswords Basic Attack Button
    this.attackBtn = document.createElement("button");
    this.attackBtn.type = "button";
    this.attackBtn.className = "rs-attack-btn";
    this.attackBtn.setAttribute("data-voxa-action", "attack");
    this.attackBtn.setAttribute("data-pm-control", "attack");
    applyAtlasStyle(this.attackBtn, getHudControlStyle("attack_button"));
    this.attackLabelEl = document.createElement("span");
    this.attackLabelEl.className = "rs-attack-label";
    this.attackBtn.appendChild(this.attackLabelEl);
    this.bindHoldAttackButton(this.attackBtn, "auto");

    combatPad.append(this.minionBtn, this.towerBtn, this.attackBtn);
    this.containerEl.appendChild(combatPad);

    this.applyLocaleStrings();

    this.handleWindowPointerMoveBound = (ev) => this.onWindowPointerMove(ev);
    this.handleWindowPointerUpBound = (ev) => this.onWindowPointerUp(ev);
    window.addEventListener("pointermove", this.handleWindowPointerMoveBound);
    window.addEventListener("pointerup", this.handleWindowPointerUpBound);
    window.addEventListener("pointercancel", this.handleWindowPointerUpBound);
  }

  public setLocale(locale: Locale): void {
    this.locale = locale;
    this.applyLocaleStrings();
  }

  public isDraggingAim(): boolean {
    return this.activeDrag !== null;
  }

  public setDisabled(disabled: boolean): void {
    this.disabled = Boolean(disabled);
    if (this.disabled) {
      this.clearInputs();
    }
  }

  public clearInputs(): void {
    this.cancelActiveDrag();
    this.stopRepeatAttack();
  }

  public cancelActiveDrag(): void {
    if (!this.activeDrag) return;
    this.activeDrag.buttonEl.classList.remove("is-aiming");
    this.activeDrag = null;
    this.cancelZoneEl.classList.remove("is-visible", "is-hot");
    this.onAimPreviewChange(null);
  }

  /**
   * Synchronizes visual state of skills, utilities, active relics, and external aim cancel highlight.
   */
  public update(snapshot: HudSnapshot, externalPreview: ActiveAimPreview | null): void {
    if (this.disposed) return;

    const player = snapshot.player;
    const heroDef = HEROES[player.heroIndex] ?? HEROES[0]!;
    const ui = getUiStrings(this.locale);

    // Sync painted skill icons whenever champion changes
    if (this.lastHeroId !== heroDef.id) {
      this.lastHeroId = heroDef.id;
      for (let i = 0; i < 4; i++) {
        const skill = heroDef.skills[i as SkillSlotIndex];
        const ref = this.skillBtns[i as SkillSlotIndex];
        applyAtlasStyle(ref.iconEl, getSkillDefStyle(skill));
      }
    }

    // Update 4 skills
    for (let i = 0; i < 4; i++) {
      const slot = i as SkillSlotIndex;
      const skill = heroDef.skills[slot];
      const ref = this.skillBtns[slot];
      const rank = player.skillRanks[slot] ?? 0;
      const cd = player.skillCooldowns[slot] ?? 0;
      const maxCd = Math.max(0.1, skill.cooldownSec);
      const isPassive = skill.isPassive;
      const isUnlearned = rank <= 0;
      const isOom = !isPassive && !isUnlearned && player.mp < skill.manaCost;
      const isSilenced = !isPassive && player.silenced;
      const canUpgrade = canLevelUpSkillSlot(heroDef, player, slot);

      ref.btn.title = `${pickText(skill.nameZh, skill.nameEn, this.locale)} — ${pickText(skill.descZh, skill.descEn, this.locale)}`;
      ref.btn.classList.toggle("is-passive", isPassive);
      ref.btn.classList.toggle("is-unlearned", isUnlearned);
      ref.btn.classList.toggle("is-on-cd", cd > 0.05);
      ref.btn.classList.toggle("is-oom", isOom);
      ref.btn.classList.toggle("is-silenced", isSilenced);
      ref.btn.classList.toggle("is-dead", player.dead);

      ref.levelUpBtn.classList.toggle("is-hidden", !canUpgrade);
      ref.badgeEl.classList.toggle("is-hidden", !isPassive);
      if (isPassive) {
        ref.badgeEl.textContent = ui.growth.passiveTag;
      }

      if (!isPassive && skill.manaCost > 0 && !isUnlearned) {
        ref.manaEl.textContent = String(skill.manaCost);
        ref.manaEl.classList.remove("is-hidden");
      } else {
        ref.manaEl.classList.add("is-hidden");
      }

      if (cd > 0.05) {
        const deg = Math.min(360, Math.max(0, (cd / maxCd) * 360));
        ref.cdSweepEl.style.setProperty("--rs-cd-deg", `${deg.toFixed(1)}deg`);
        ref.cdSweepEl.classList.add("is-visible");
        ref.cdTextEl.textContent = formatCooldownShort(cd, this.locale);
        ref.cdTextEl.classList.add("is-visible");
      } else {
        ref.cdSweepEl.classList.remove("is-visible");
        ref.cdTextEl.classList.remove("is-visible");
      }

      // Rank pips
      const pips = ref.pipsEl.children;
      for (let p = 0; p < pips.length; p++) {
        pips[p]?.classList.toggle("is-filled", p < rank);
      }
    }

    // Update utilities (Recall, Heal, Flash, Observer Ward, Sentry Ward)
    for (const ref of this.utilityBtns) {
      const def = UTILITIES_BY_KIND[ref.kind];
      const cd = player.utilityCooldowns[ref.kind] ?? 0;
      const isWard = ref.kind === "ward_obs" || ref.kind === "ward_sentry";
      const charges =
        ref.kind === "ward_obs"
          ? player.wardCharges[0]
          : ref.kind === "ward_sentry"
            ? player.wardCharges[1]
            : 1;

      ref.btn.classList.toggle("is-on-cd", cd > 0.05);
      ref.btn.classList.toggle("is-empty", isWard && charges <= 0);
      ref.btn.classList.toggle(
        "is-channeling",
        ref.kind === "recall" && player.recallRemainingSec > 0,
      );
      ref.btn.title = `${pickText(def.nameZh, def.nameEn, this.locale)} — ${pickText(def.descZh, def.descEn, this.locale)}`;

      if (isWard) {
        ref.badgeEl.textContent = String(charges);
      } else {
        ref.badgeEl.textContent = def.hotkey;
      }

      if (cd > 0.05) {
        const deg = Math.min(360, Math.max(0, (cd / Math.max(0.5, def.cooldownSec)) * 360));
        ref.cdSweepEl.style.setProperty("--rs-cd-deg", `${deg.toFixed(1)}deg`);
        ref.cdSweepEl.classList.add("is-visible");
        ref.cdTextEl.textContent = formatCooldownShort(cd, this.locale);
        ref.cdTextEl.classList.add("is-visible");
      } else {
        ref.cdSweepEl.classList.remove("is-visible");
        ref.cdTextEl.classList.remove("is-visible");
      }
    }

    // Update 1-2 dynamic Active Item quick slots
    const activeItems = collectPlayerActiveItems(player, 2);
    for (let idx = 0; idx < 2; idx++) {
      const ref = this.activeItemBtns[idx as 0 | 1];
      const entry = activeItems[idx];
      if (!entry || !entry.item.active) {
        ref.btn.classList.add("is-hidden");
        ref.invSlot = -1;
        ref.itemId = "";
        continue;
      }

      ref.btn.classList.remove("is-hidden");
      ref.invSlot = entry.invSlot;
      if (ref.itemId !== entry.item.id) {
        ref.itemId = entry.item.id;
        applyAtlasStyle(ref.iconEl, getItemDefStyle(entry.item));
      }
      ref.btn.title = `${pickText(entry.item.nameZh, entry.item.nameEn, this.locale)}: ${pickText(entry.item.active.descZh, entry.item.active.descEn, this.locale)}`;

      const cd = entry.cooldownSec;
      ref.btn.classList.toggle("is-on-cd", cd > 0.05);
      if (cd > 0.05) {
        const maxCd = Math.max(1, entry.item.active.cooldownSec);
        const deg = Math.min(360, Math.max(0, (cd / maxCd) * 360));
        ref.cdSweepEl.style.setProperty("--rs-cd-deg", `${deg.toFixed(1)}deg`);
        ref.cdSweepEl.classList.add("is-visible");
        ref.cdTextEl.textContent = formatCooldownShort(cd, this.locale);
        ref.cdTextEl.classList.add("is-visible");
      } else {
        ref.cdSweepEl.classList.remove("is-visible");
        ref.cdTextEl.classList.remove("is-visible");
      }
    }

    // Keep cancel zone visible whenever wheel or keyboard aim preview is active
    const previewToShow = this.activeDrag ? this.activeDrag.preview : externalPreview;
    const showCancel = Boolean(previewToShow?.active);
    this.cancelZoneEl.classList.toggle("is-visible", showCancel);
    this.cancelZoneEl.classList.toggle("is-hot", Boolean(previewToShow?.isCanceling));
  }

  public destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopRepeatAttack();
    this.cancelActiveDrag();
    window.removeEventListener("pointermove", this.handleWindowPointerMoveBound);
    window.removeEventListener("pointerup", this.handleWindowPointerUpBound);
    window.removeEventListener("pointercancel", this.handleWindowPointerUpBound);
    for (const release of this.repeatReleaseHandlers) {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
    }
    this.repeatReleaseHandlers.length = 0;
  }

  private applyLocaleStrings(): void {
    const ui = getUiStrings(this.locale);
    this.cancelLabelEl.textContent = ui.hud.dragToCancel;
    this.attackLabelEl.textContent = ui.hud.attackBasic;
    this.minionLabelEl.textContent = ui.hud.lastHitMinion;
    this.towerLabelEl.textContent = ui.hud.siegeTower;

    this.attackBtn.setAttribute("aria-label", ui.hud.attackBasic);
    this.minionBtn.setAttribute("aria-label", ui.hud.lastHitMinion);
    this.towerBtn.setAttribute("aria-label", ui.hud.siegeTower);

    for (const ref of this.utilityBtns) {
      const label =
        ref.kind === "recall"
          ? ui.hud.recall
          : ref.kind === "heal"
            ? ui.hud.heal
            : ref.kind === "flash"
              ? ui.hud.flash
              : ref.kind === "ward_obs"
                ? ui.hud.observerWard
                : ui.hud.sentryWard;
      ref.labelEl.textContent = label;
      ref.btn.setAttribute("aria-label", label);
    }
  }

  private isPointerInsideCircularHitArea(ev: PointerEvent, btnEl: HTMLElement): boolean {
    const rect = btnEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    // Strict circular hit-area check rejects browser touch-fuzzing events originating
    // 4-8px outside the round button rim (e.g. near overhanging decorative badges).
    const cx = rect.left + rect.width * 0.5;
    const cy = rect.top + rect.height * 0.5;
    const rx = rect.width * 0.5;
    const ry = rect.height * 0.5;
    const nx = (ev.clientX - cx) / rx;
    const ny = (ev.clientY - cy) / ry;
    return nx * nx + ny * ny <= 1.0 + 1e-4;
  }

  private bindHoldAttackButton(
    btn: HTMLButtonElement,
    filter: "auto" | "minion" | "tower",
  ): void {
    const fire = (): void => {
      // Main Attack always fires `auto` (strict enemy-hero priority);
      // Creep (`minion`) and Tower (`tower`) always fire their dedicated filters.
      this.onCommand({ type: "basic_attack", filter });
    };

    btn.addEventListener("pointerdown", (ev) => {
      if (this.disposed || this.disabled) return;
      if (ev.pointerType === "mouse" && ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (!this.isPointerInsideCircularHitArea(ev, btn)) return;

      this.stopRepeatAttack();
      this.repeatAttackPointerId = ev.pointerId;
      btn.classList.add("is-pressed");
      fire();
      this.repeatAttackTimer = window.setInterval(fire, REPEAT_ATTACK_INTERVAL_MS);
    });

    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });

    const release = (ev: PointerEvent): void => {
      if (this.repeatAttackPointerId !== ev.pointerId) return;
      btn.classList.remove("is-pressed");
      this.stopRepeatAttack();
    };
    this.repeatReleaseHandlers.push(release);
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
  }

  private stopRepeatAttack(): void {
    if (this.repeatAttackTimer !== null) {
      window.clearInterval(this.repeatAttackTimer);
      this.repeatAttackTimer = null;
    }
    this.repeatAttackPointerId = null;
    this.attackBtn.classList.remove("is-pressed");
    this.minionBtn.classList.remove("is-pressed");
    this.towerBtn.classList.remove("is-pressed");
  }

  private onSkillPointerDown(
    ev: PointerEvent,
    slot: SkillSlotIndex,
    btnEl: HTMLButtonElement,
  ): void {
    if (this.disposed || this.disabled) return;
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (!this.isPointerInsideCircularHitArea(ev, btnEl)) return;

    const snap = this.getSnapshot();
    if (!snap || snap.player.dead) return;
    const player = snap.player;
    const heroDef = HEROES[player.heroIndex] ?? HEROES[0]!;
    const skill: SkillDef = heroDef.skills[slot];
    const ui = getUiStrings(this.locale);

    if (skill.isPassive) return;
    if ((player.skillRanks[slot] ?? 0) <= 0) {
      if (canLevelUpSkillSlot(heroDef, player, slot)) {
        this.onCommand({ type: "level_up_skill", slot });
      }
      return;
    }
    if (player.silenced) {
      this.onToast?.(ui.hud.silencedWarning, "warn");
      return;
    }
    if ((player.skillCooldowns[slot] ?? 0) > 0.05) {
      this.onToast?.(ui.hud.onCooldown, "info");
      return;
    }
    if (player.mp < skill.manaCost) {
      this.onToast?.(ui.hud.insufficientMana, "warn");
      return;
    }

    this.beginWheelDrag(ev, btnEl, {
      sourceKind: "skill",
      slotIndex: slot,
      castKind: skill.castKind,
      targetFilter: skill.targetFilter,
      range: skill.range,
      radius: skill.radius,
      width: skill.width ?? 1.6,
      coneAngleDeg: skill.coneAngleDeg ?? 55,
    });
  }

  private onUtilityPointerDown(
    ev: PointerEvent,
    kind: UtilityKind,
    btnEl: HTMLButtonElement,
  ): void {
    if (this.disposed || this.disabled) return;
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (!this.isPointerInsideCircularHitArea(ev, btnEl)) return;

    const snap = this.getSnapshot();
    if (!snap || snap.player.dead) return;
    const player = snap.player;
    const def = UTILITIES_BY_KIND[kind];
    const ui = getUiStrings(this.locale);

    if ((player.utilityCooldowns[kind] ?? 0) > 0.05) {
      this.onToast?.(ui.hud.onCooldown, "info");
      return;
    }

    if (kind === "ward_obs" && player.wardCharges[0] <= 0) {
      this.onCommand({ type: "buy_ward", wardKind: "ward_obs" });
      return;
    }
    if (kind === "ward_sentry" && player.wardCharges[1] <= 0) {
      this.onCommand({ type: "buy_ward", wardKind: "ward_sentry" });
      return;
    }

    if (def.castKind === "self_instant") {
      this.onCommand({ type: "cast_utility", kind });
      return;
    }

    const utilSlotIdx =
      kind === "recall" ? 0 : kind === "heal" ? 1 : kind === "flash" ? 2 : kind === "ward_obs" ? 3 : 4;
    this.beginWheelDrag(ev, btnEl, {
      sourceKind: "utility",
      slotIndex: utilSlotIdx,
      utilityKind: kind,
      castKind: def.castKind,
      targetFilter: def.targetFilter,
      range: def.range,
      radius: Math.max(1.2, def.radius),
      width: 1.4,
      coneAngleDeg: 50,
    });
  }

  private onActiveItemPointerDown(
    ev: PointerEvent,
    ref: ActiveItemBtnRefs,
  ): void {
    if (this.disposed || this.disabled || ref.invSlot < 0) return;
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (!this.isPointerInsideCircularHitArea(ev, ref.btn)) return;

    const snap = this.getSnapshot();
    if (!snap || snap.player.dead) return;
    const def = ITEMS_BY_ID.get(ref.itemId);
    if (!def?.active) return;

    const cd = snap.player.itemCooldowns[ref.invSlot] ?? 0;
    if (cd > 0.05) {
      this.onToast?.(getUiStrings(this.locale).hud.onCooldown, "info");
      return;
    }

    if (def.active.castKind === "self_instant") {
      this.onCommand({ type: "use_active_item", invSlot: ref.invSlot });
      return;
    }

    this.beginWheelDrag(ev, ref.btn, {
      sourceKind: "item",
      slotIndex: ref.invSlot,
      castKind: def.active.castKind,
      targetFilter: def.active.targetFilter,
      range: def.active.range,
      radius: Math.max(1.2, def.active.radius),
      width: 1.6,
      coneAngleDeg: 55,
    });
  }

  private beginWheelDrag(
    ev: PointerEvent,
    buttonEl: HTMLElement,
    spec: AimSpec,
  ): void {
    this.cancelActiveDrag();
    const snap = this.getSnapshot();
    if (!snap) return;

    const preview = buildAimPreview(
      spec,
      snap.player,
      this.getUnits(),
      snap.targetPriority,
    );

    buttonEl.classList.add("is-aiming");
    this.cancelZoneEl.classList.add("is-visible");
    this.cancelZoneEl.classList.remove("is-hot");

    this.activeDrag = {
      pointerId: ev.pointerId,
      spec,
      startX: ev.clientX,
      startY: ev.clientY,
      buttonEl,
      isManualDrag: false,
      isCanceling: false,
      preview,
    };

    this.onAimPreviewChange(preview);
  }

  private isInsideCancelZone(clientX: number, clientY: number): boolean {
    const rect = this.cancelZoneEl.getBoundingClientRect();
    const pad = 16;
    return (
      clientX >= rect.left - pad &&
      clientX <= rect.right + pad &&
      clientY >= rect.top - pad &&
      clientY <= rect.bottom + pad
    );
  }

  private onWindowPointerMove(ev: PointerEvent): void {
    if (!this.activeDrag || this.activeDrag.pointerId !== ev.pointerId) return;
    ev.preventDefault();

    const snap = this.getSnapshot();
    if (!snap) return;

    const dx = ev.clientX - this.activeDrag.startX;
    const dy = ev.clientY - this.activeDrag.startY;
    const dist = Math.hypot(dx, dy);
    const isCanceling = this.isInsideCancelZone(ev.clientX, ev.clientY);

    if (dist >= WHEEL_DRAG_THRESHOLD_PX) {
      this.activeDrag.isManualDrag = true;
    }
    this.activeDrag.isCanceling = isCanceling;

    let preview: ActiveAimPreview;
    if (this.activeDrag.isManualDrag && dist > 1e-4) {
      const mag = Math.min(1, dist / WHEEL_DRAG_MAX_PX);
      const sx = (dx / dist) * mag;
      const sy = (dy / dist) * mag;
      const worldDir = projectScreenVectorToWorld(sx, sy, this.getBasis());
      preview = buildAimPreview(
        this.activeDrag.spec,
        snap.player,
        this.getUnits(),
        snap.targetPriority,
        {
          manualDir: worldDir,
          manualMag: mag,
          isCanceling,
        },
      );
    } else {
      preview = buildAimPreview(
        this.activeDrag.spec,
        snap.player,
        this.getUnits(),
        snap.targetPriority,
        { isCanceling },
      );
    }

    this.activeDrag.preview = preview;
    this.cancelZoneEl.classList.toggle("is-hot", isCanceling);
    this.onAimPreviewChange(preview);
  }

  private onWindowPointerUp(ev: PointerEvent): void {
    if (!this.activeDrag || this.activeDrag.pointerId !== ev.pointerId) return;

    const drag = this.activeDrag;
    this.activeDrag = null;
    drag.buttonEl.classList.remove("is-aiming");
    this.cancelZoneEl.classList.remove("is-visible", "is-hot");
    this.onAimPreviewChange(null);

    if (ev.type === "pointercancel" || drag.isCanceling) {
      return;
    }

    const aimPayload = previewToAimPayload(drag.preview);
    if (drag.spec.sourceKind === "skill") {
      this.onCommand({
        type: "cast_skill",
        slot: drag.spec.slotIndex as SkillSlotIndex,
        aim: aimPayload,
      });
    } else if (drag.spec.sourceKind === "utility" && drag.spec.utilityKind) {
      this.onCommand({
        type: "cast_utility",
        kind: drag.spec.utilityKind,
        aim: aimPayload,
      });
    } else if (drag.spec.sourceKind === "item") {
      this.onCommand({
        type: "use_active_item",
        invSlot: drag.spec.slotIndex,
        aim: aimPayload,
      });
    }
  }
}

export function createSkillWheel(options: SkillWheelOptions): SkillWheel {
  return new SkillWheel(options);
}
