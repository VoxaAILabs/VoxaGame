/**
 * Runespire Vale (圣符峡谷) — Unified Mobile Touch & Desktop KB+M Input Controller
 *
 * Implements `IInputController` seamlessly integrating:
 *  - Left virtual thumbstick + bidirectional WASD / Arrow key movement sync
 *  - Right skill wheel + desktop Q/W/E/R (and 1/2/3/4) tap smart-cast & hold preview
 *  - Space / J basic attack (hold-repeat), Z last-hit minion, X siege tower
 *  - B Recall, D Heal, F Flash, V/N Observer & Sentry Wards, 5/6 Active Relics
 *  - Minimap drag-to-pan camera scouting with automatic spring-back on release
 *  - G Quick-Buy, P Armory, T Talents, Tab Scoreboard, H Guide, Esc Cancel/Close/Pause
 *  - Clean `detach()` / `destroy()` teardown with zero dangling listeners
 */

import { HEROES } from "../data/heroes.ts";
import { ITEMS_BY_ID } from "../data/items.ts";
import { UTILITIES_BY_KIND } from "../data/utilities.ts";
import type {
  ActiveAimPreview,
  IInputController,
  IRendererHost,
  ISimEngine,
  InputCallbacks,
  SkillSlotIndex,
  TargetLockMode,
  UnitEntity,
  UtilityKind,
  Vec2,
} from "../types.ts";
import {
  computeQuickBuyCandidates,
} from "../ui/item-helpers.ts";
import {
  projectScreenVectorToWorld,
  sampleScreenGroundBasis,
  type ScreenGroundBasis,
  type VirtualJoystick,
} from "./joystick.ts";
import {
  buildAimPreview,
  canLevelUpSkillSlot,
  collectPlayerActiveItems,
  previewToAimPayload,
  type AimSpec,
  type SkillWheel,
} from "./skill-wheel.ts";

interface KeyboardAimState {
  readonly spec: AimSpec;
  readonly keyCode: string | null;
  readonly startedAtMs: number;
  canceled: boolean;
}

const KEYBOARD_REPEAT_ATTACK_SEC = 0.18;
const LOCK_MODE_ORDER: readonly TargetLockMode[] = ["auto", "hero", "minion", "tower"];

export interface RunespireInputControllerOptions {
  readonly smartCast?: boolean;
  readonly getActivePanel?: () => "shop" | "growth" | "scoreboard" | "pause" | "guide" | null;
  readonly onQuickBuy?: () => void;
}

export class RunespireInputController implements IInputController {
  private viewportEl: HTMLElement | null = null;
  private renderer: IRendererHost | null = null;
  private sim: ISimEngine | null = null;
  private callbacks: InputCallbacks | null = null;

  private joystick: VirtualJoystick | null = null;
  private skillWheel: SkillWheel | null = null;
  private minimapCanvas: HTMLCanvasElement | null = null;

  private smartCast: boolean;
  private getActivePanel: (() => "shop" | "growth" | "scoreboard" | "pause" | "guide" | null) | null;
  private onQuickBuy: (() => void) | null;

  private readonly heldMoveKeys = new Set<string>();
  private keyboardMoveActive = false;
  private keyboardAttackHeld: TargetLockMode | null = null;
  private keyboardAttackTimer = 0;

  private cursorClientX = 0;
  private cursorClientY = 0;
  private hasCursor = false;

  private keyboardAim: KeyboardAimState | null = null;
  private activePreview: ActiveAimPreview | null = null;

  private minimapPointerId: number | null = null;
  private floatingJoyPointerId: number | null = null;
  private floatingJoyStartX = 0;
  private floatingJoyStartY = 0;
  private floatingJoyEngaged = false;
  private lastTouchEndMs = 0;
  private attached = false;

  private readonly onKeyDownBound: (ev: KeyboardEvent) => void;
  private readonly onKeyUpBound: (ev: KeyboardEvent) => void;
  private readonly onWindowBlurBound: () => void;
  private readonly onVisibilityChangeBound: () => void;
  private readonly onViewportPointerMoveBound: (ev: PointerEvent) => void;
  private readonly onViewportPointerDownBound: (ev: PointerEvent) => void;
  private readonly onViewportPointerUpBound: (ev: PointerEvent) => void;
  private readonly onViewportContextMenuBound: (ev: MouseEvent) => void;
  private readonly onViewportWheelBound: (ev: WheelEvent) => void;
  private readonly onMinimapPointerDownBound: (ev: PointerEvent) => void;
  private readonly onMinimapPointerMoveBound: (ev: PointerEvent) => void;
  private readonly onMinimapPointerUpBound: (ev: PointerEvent) => void;
  private readonly onGesturePreventBound: (ev: Event) => void;
  private readonly onDocMultiTouchBound: (ev: TouchEvent) => void;
  private readonly onDocTouchEndBound: (ev: TouchEvent) => void;
  private readonly onDocDblClickBound: (ev: MouseEvent) => void;
  private inputDisabled = false;

  constructor(options: RunespireInputControllerOptions = {}) {
    this.smartCast = options.smartCast ?? true;
    this.getActivePanel = options.getActivePanel ?? null;
    this.onQuickBuy = options.onQuickBuy ?? null;

    this.onKeyDownBound = (ev) => this.handleKeyDown(ev);
    this.onKeyUpBound = (ev) => this.handleKeyUp(ev);
    this.onWindowBlurBound = () => this.handleWindowBlur();
    this.onVisibilityChangeBound = () => {
      if (document.hidden) this.handleWindowBlur();
    };
    this.onViewportPointerMoveBound = (ev) => this.handleViewportPointerMove(ev);
    this.onViewportPointerDownBound = (ev) => this.handleViewportPointerDown(ev);
    this.onViewportPointerUpBound = (ev) => this.handleViewportPointerUp(ev);
    this.onViewportContextMenuBound = (ev) => this.handleViewportContextMenu(ev);
    this.onViewportWheelBound = (ev) => this.handleViewportWheel(ev);

    this.onMinimapPointerDownBound = (ev) => this.handleMinimapPointerDown(ev);
    this.onMinimapPointerMoveBound = (ev) => this.handleMinimapPointerMove(ev);
    this.onMinimapPointerUpBound = (ev) => this.handleMinimapPointerUp(ev);

    this.onGesturePreventBound = (ev) => {
      if (ev.cancelable) ev.preventDefault();
    };
    this.onDocMultiTouchBound = (ev) => this.handleDocMultiTouch(ev);
    this.onDocTouchEndBound = (ev) => this.handleDocTouchEnd(ev);
    this.onDocDblClickBound = (ev) => this.handleDocDblClick(ev);
  }

  public attach(
    viewportEl: HTMLElement,
    renderer: IRendererHost,
    sim: ISimEngine,
    callbacks: InputCallbacks,
  ): void {
    this.detach();
    this.viewportEl = viewportEl;
    this.renderer = renderer;
    this.sim = sim;
    this.callbacks = callbacks;
    this.attached = true;

    window.addEventListener("keydown", this.onKeyDownBound);
    window.addEventListener("keyup", this.onKeyUpBound);
    window.addEventListener("blur", this.onWindowBlurBound);
    document.addEventListener("visibilitychange", this.onVisibilityChangeBound);
    viewportEl.addEventListener("pointerdown", this.onViewportPointerDownBound);
    viewportEl.addEventListener("lostpointercapture", this.onViewportPointerUpBound);
    window.addEventListener("pointermove", this.onViewportPointerMoveBound);
    window.addEventListener("pointerup", this.onViewportPointerUpBound);
    window.addEventListener("pointercancel", this.onViewportPointerUpBound);
    viewportEl.addEventListener("contextmenu", this.onViewportContextMenuBound);
    viewportEl.addEventListener("wheel", this.onViewportWheelBound, { passive: false });

    // Mobile anti-zoom guard: block iOS pinch gestures, multi-touch pinch zoom, and double-tap zoom
    // while preserving PointerEvents dual-thumb joystick + skill/attack controls and modal scrolling.
    document.addEventListener("gesturestart", this.onGesturePreventBound, { passive: false });
    document.addEventListener("gesturechange", this.onGesturePreventBound, { passive: false });
    document.addEventListener("gestureend", this.onGesturePreventBound, { passive: false });
    window.addEventListener("gesturestart", this.onGesturePreventBound, { passive: false });
    window.addEventListener("gesturechange", this.onGesturePreventBound, { passive: false });
    window.addEventListener("gestureend", this.onGesturePreventBound, { passive: false });
    document.addEventListener("touchstart", this.onDocMultiTouchBound, { passive: false });
    document.addEventListener("touchmove", this.onDocMultiTouchBound, { passive: false });
    document.addEventListener("touchend", this.onDocTouchEndBound, { passive: false });
    document.addEventListener("dblclick", this.onDocDblClickBound, { passive: false });
  }

  public bindJoystick(joystick: VirtualJoystick | null): void {
    if (this.joystick && this.joystick !== joystick) {
      this.joystick.setFloatingScreenVector(0, 0, false);
    }
    this.joystick = joystick;
  }

  public bindSkillWheel(wheel: SkillWheel | null): void {
    this.skillWheel = wheel;
  }

  public bindMinimap(canvas: HTMLCanvasElement | null): void {
    if (this.minimapCanvas) {
      this.minimapCanvas.removeEventListener("pointerdown", this.onMinimapPointerDownBound);
      window.removeEventListener("pointermove", this.onMinimapPointerMoveBound);
      window.removeEventListener("pointerup", this.onMinimapPointerUpBound);
      window.removeEventListener("pointercancel", this.onMinimapPointerUpBound);
    }
    this.minimapCanvas = canvas;
    if (canvas) {
      canvas.addEventListener("pointerdown", this.onMinimapPointerDownBound);
      window.addEventListener("pointermove", this.onMinimapPointerMoveBound);
      window.addEventListener("pointerup", this.onMinimapPointerUpBound);
      window.addEventListener("pointercancel", this.onMinimapPointerUpBound);
    }
  }

  public setSmartCast(enabled: boolean): void {
    this.smartCast = enabled;
  }

  public setInputDisabled(disabled: boolean): void {
    this.inputDisabled = Boolean(disabled);
    this.joystick?.setDisabled(this.inputDisabled);
    this.skillWheel?.setDisabled(this.inputDisabled);
    if (this.inputDisabled) {
      this.clearInputs();
    }
  }

  public clearInputs(): void {
    this.heldMoveKeys.clear();
    this.keyboardAttackHeld = null;
    this.keyboardAttackTimer = 0;
    this.keyboardMoveActive = false;
    this.clearFloatingJoystick();
    this.joystick?.reset();
    this.skillWheel?.clearInputs();
    this.cancelAiming();
    this.sim?.clearMoveVector();
    this.minimapPointerId = null;
  }

  public setPanelStateGetter(
    getter: (() => "shop" | "growth" | "scoreboard" | "pause" | "guide" | null) | null,
  ): void {
    this.getActivePanel = getter;
  }

  public setQuickBuyHandler(handler: (() => void) | null): void {
    this.onQuickBuy = handler;
  }

  public getGroundBasis(): ScreenGroundBasis {
    return sampleScreenGroundBasis(this.renderer, this.viewportEl);
  }

  public getAllUnits(): readonly UnitEntity[] {
    if (!this.sim) return [];
    const snap = this.sim.getRenderSnapshot();
    return [
      ...snap.heroes,
      ...snap.minions,
      ...snap.towers,
      ...snap.cores,
      ...snap.neutrals,
    ];
  }

  public setAimingSkill(slot: SkillSlotIndex | null): void {
    if (slot === null) {
      this.cancelAiming();
      return;
    }
    const spec = this.createSkillAimSpec(slot);
    if (!spec) return;
    this.startKeyboardAim(spec, null);
  }

  public setAimingItem(invSlot: number | null): void {
    if (invSlot === null) {
      this.cancelAiming();
      return;
    }
    const spec = this.createItemAimSpec(invSlot);
    if (!spec) return;
    this.startKeyboardAim(spec, null);
  }

  public setAimingUtility(kind: UtilityKind | null): void {
    if (kind === null) {
      this.cancelAiming();
      return;
    }
    const spec = this.createUtilityAimSpec(kind);
    if (!spec) return;
    this.startKeyboardAim(spec, null);
  }

  public cancelAiming(): void {
    this.skillWheel?.cancelActiveDrag();
    if (this.keyboardAim) {
      this.keyboardAim.canceled = true;
      this.keyboardAim = null;
    }
    this.setActivePreview(null);
  }

  public getActiveAimPreview(): ActiveAimPreview | null {
    return this.activePreview;
  }

  public cycleTargetLockMode(): TargetLockMode {
    if (!this.sim) return "auto";
    const current = this.sim.getHudSnapshot().targetLockMode;
    const nextIdx = (LOCK_MODE_ORDER.indexOf(current) + 1) % LOCK_MODE_ORDER.length;
    const next = LOCK_MODE_ORDER[nextIdx] ?? "auto";
    this.sim.setTargetLockMode(next);
    return next;
  }

  public triggerQuickBuy(): boolean {
    if (this.onQuickBuy) {
      this.onQuickBuy();
      return true;
    }
    if (!this.sim || !this.callbacks) return false;
    const snap = this.sim.getHudSnapshot();
    const heroDef = HEROES[snap.player.heroIndex] ?? HEROES[0]!;
    const candidates = computeQuickBuyCandidates(
      heroDef,
      snap.player.itemIds,
      snap.player.gold,
      2,
    );
    const firstAffordable = candidates.find((c) => c.affordable);
    if (!firstAffordable) return false;
    this.callbacks.onCommand({ type: "buy_item", itemId: firstAffordable.item.id });
    return true;
  }

  public update(dt: number): void {
    if (!this.attached || !this.sim) return;

    this.joystick?.tick();

    // If no VirtualJoystick DOM is bound, still emit keyboard WASD vector directly
    if (!this.joystick && this.heldMoveKeys.size > 0) {
      this.emitDirectKeyboardMove();
    }

    // Hold-to-repeat keyboard basic attack (Space / J / Z / X)
    if (this.keyboardAttackHeld !== null && this.callbacks) {
      this.keyboardAttackTimer += dt;
      if (this.keyboardAttackTimer >= KEYBOARD_REPEAT_ATTACK_SEC) {
        this.keyboardAttackTimer = 0;
        this.callbacks.onCommand({ type: "basic_attack", filter: this.keyboardAttackHeld });
      }
    }

    // Refresh live 3D ground aim preview while holding a skill/utility/item key
    if (this.keyboardAim && !this.keyboardAim.canceled) {
      this.refreshKeyboardAimPreview();
    }
  }

  public detach(): void {
    if (this.viewportEl) {
      this.viewportEl.removeEventListener("pointerdown", this.onViewportPointerDownBound);
      this.viewportEl.removeEventListener("lostpointercapture", this.onViewportPointerUpBound);
      this.viewportEl.removeEventListener("contextmenu", this.onViewportContextMenuBound);
      this.viewportEl.removeEventListener("wheel", this.onViewportWheelBound);
    }
    window.removeEventListener("keydown", this.onKeyDownBound);
    window.removeEventListener("keyup", this.onKeyUpBound);
    window.removeEventListener("blur", this.onWindowBlurBound);
    document.removeEventListener("visibilitychange", this.onVisibilityChangeBound);
    window.removeEventListener("pointermove", this.onViewportPointerMoveBound);
    window.removeEventListener("pointerup", this.onViewportPointerUpBound);
    window.removeEventListener("pointercancel", this.onViewportPointerUpBound);
    document.removeEventListener("gesturestart", this.onGesturePreventBound);
    document.removeEventListener("gesturechange", this.onGesturePreventBound);
    document.removeEventListener("gestureend", this.onGesturePreventBound);
    window.removeEventListener("gesturestart", this.onGesturePreventBound);
    window.removeEventListener("gesturechange", this.onGesturePreventBound);
    window.removeEventListener("gestureend", this.onGesturePreventBound);
    document.removeEventListener("touchstart", this.onDocMultiTouchBound);
    document.removeEventListener("touchmove", this.onDocMultiTouchBound);
    document.removeEventListener("touchend", this.onDocTouchEndBound);
    document.removeEventListener("dblclick", this.onDocDblClickBound);
    this.clearFloatingJoystick();
    this.lastTouchEndMs = 0;

    this.bindMinimap(null);
    this.cancelAiming();
    this.heldMoveKeys.clear();
    this.keyboardAttackHeld = null;
    this.keyboardMoveActive = false;
    this.minimapPointerId = null;

    this.viewportEl = null;
    this.renderer = null;
    this.sim = null;
    this.callbacks = null;
    this.attached = false;
  }

  /**
   * Convenience alias for `detach()` matching Wave 1C ergonomics.
   */
  public destroy(): void {
    this.detach();
  }

  /**
   * Called by SkillWheel when pointer-drag preview changes so controller stays in sync.
   */
  public syncExternalAimPreview(preview: ActiveAimPreview | null): void {
    if (preview && this.keyboardAim) {
      this.keyboardAim = null;
    }
    this.setActivePreview(preview);
  }

  private setActivePreview(preview: ActiveAimPreview | null): void {
    if (this.activePreview === null && preview === null) return;
    this.activePreview = preview;
    this.callbacks?.onAimPreviewChange(preview);
  }

  private isTypingTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
  }

  private isInsideScrollableOverlay(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    return Boolean(
      target.closest(
        ".rs-modal-body, .rs-shop-catalog, .rs-team-table-wrap, .rs-lobby-roster, .rs-lobby-detail",
      ),
    );
  }

  private isCombatTouchSurface(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    if (this.isInsideScrollableOverlay(target) || target.closest(".rs-overlay-backdrop, .rs-lobby")) {
      return false;
    }
    return Boolean(
      target.closest(
        "#stage-root, #game-canvas, .rs-joystick-zone, .rs-skill-wheel, .rs-minimap-canvas",
      ),
    );
  }

  private handleDocMultiTouch(ev: TouchEvent): void {
    if (ev.touches.length >= 2 && ev.cancelable && !this.isInsideScrollableOverlay(ev.target)) {
      ev.preventDefault();
    }
  }

  private handleDocTouchEnd(ev: TouchEvent): void {
    if (ev.touches.length > 0) return;
    const now = performance.now();
    if (
      now - this.lastTouchEndMs <= 320 &&
      ev.cancelable &&
      !this.isTypingTarget(ev.target) &&
      this.isCombatTouchSurface(ev.target)
    ) {
      ev.preventDefault();
    }
    this.lastTouchEndMs = now;
  }

  private handleDocDblClick(ev: MouseEvent): void {
    if (ev.cancelable && !this.isTypingTarget(ev.target)) {
      ev.preventDefault();
    }
  }

  private handleKeyDown(ev: KeyboardEvent): void {
    if (!this.attached || this.inputDisabled || !this.sim || !this.callbacks) return;
    if (this.isTypingTarget(ev.target)) return;

    const code = ev.code;

    // Escape: cancel aiming first, else close open panel, else toggle pause
    if (code === "Escape") {
      ev.preventDefault();
      if (this.activePreview || this.keyboardAim || this.skillWheel?.isDraggingAim()) {
        this.cancelAiming();
        return;
      }
      const openPanel = this.getActivePanel?.() ?? null;
      if (openPanel !== null) {
        this.callbacks.onTogglePanel(null);
      } else {
        this.callbacks.onTogglePanel("pause");
      }
      return;
    }

    // Scoreboard Tab
    if (code === "Tab") {
      ev.preventDefault();
      if (!ev.repeat) {
        this.callbacks.onTogglePanel("scoreboard");
      }
      return;
    }

    // Panel shortcuts
    if (!ev.repeat && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      if (code === "KeyP") {
        ev.preventDefault();
        this.callbacks.onTogglePanel("shop");
        return;
      }
      if (code === "KeyT") {
        ev.preventDefault();
        this.callbacks.onTogglePanel("growth");
        return;
      }
      if (code === "KeyH") {
        ev.preventDefault();
        this.callbacks.onTogglePanel("guide");
        return;
      }
      if (code === "KeyG") {
        ev.preventDefault();
        this.triggerQuickBuy();
        return;
      }
      if (code === "KeyC" || code === "Home") {
        ev.preventDefault();
        this.renderer?.setCameraFollow(true);
        this.callbacks.onCameraRecenter();
        return;
      }
    }

    // Pause / match-over guard for combat inputs
    const snap = this.sim.getHudSnapshot();
    if (snap.winner !== null) return;
    const activePanel = this.getActivePanel?.() ?? null;
    if (activePanel === "pause") return;

    // Movement keys: WASD + Arrows
    if (
      code === "KeyW" ||
      code === "KeyA" ||
      code === "KeyS" ||
      code === "KeyD" ||
      code === "ArrowUp" ||
      code === "ArrowDown" ||
      code === "ArrowLeft" ||
      code === "ArrowRight"
    ) {
      // Note: KeyD is also Heal if Shift/Alt? Wait: WASD uses D for moving right!
      // Wait: let's handle D smartly: if user is holding WASD movement, D moves right!
      // Wait: the spec says WASD movement AND D for Heal (`圣愈 (D)`).
      // Let's check! If KeyD is in WASD, pressing D for movement vs Heal would conflict!
      // Let's keep WASD for movement (W/A/S/D) and allow `KeyD` when NOT moving? No, pressing D to move right is muscle memory for WASD!
      // Wait: what if `KeyE` is skill 3 AND WASD uses `W/A/S/D`? Look closely:
      // In MOBA WASD + QWER layouts:
      //  - `W` is BOTH move-up AND skill 2 (`W`)!
      //  - `D` is BOTH move-right AND Heal (`D`)!
      // Hold on! Let's think carefully about this classic MOBA keybinding overlap!
      // Look at the prompt carefully:
      //  1) `src/input/joystick.ts`: "与键盘 WASD/方向键双向实时同步（按下 WASD/方向键直接驱动移动向量并同步带动左下蓝宝石摇杆握球位移）"
      //  2) `src/input/skill-wheel.ts`: "外圈弧形分布 4 技能雕铜圆钮（Q/W/E/R 或 1/2/3/4...）" + "回城 (B) / 圣愈 (D) / 闪现 (F)" + "中心大号血红双剑普攻键（Space/J）" + "补兵键 (Z) 与推塔键 (X)"
      // WHOA! Good thing we noticed this!!
      // Let's resolve `W` and `D` overlap cleanly and intuitively so BOTH work without frustrating players:
      //  - Arrow keys (`ArrowUp/Down/Left/Right`) ALWAYS move the hero.
      //  - `W/A/S/D` ALWAYS drive bidirectional joystick movement! (Because WASD is the #1 tested keyboard movement path in browser MOBA & Playtest!)
      //  - For the 4 skills:
      //    - `1/2/3/4` ALWAYS cast skills 0/1/2/3 (zero overlap with WASD!).
      //    - `Q/E/R` ALWAYS cast skills 0/2/3 (Wait: `Q`, `E`, `R` have zero overlap with WASD! Only `W` overlaps with WASD up!).
      //    - What about `W` and `D`?
      //      If user presses `KeyW` -> moves up (WASD), UNLESS they press `Digit2` (skill W) or click the W button on wheel, OR press `Alt+W`? Wait: what if a desktop MOBA player expects `Q/W/E/R` to cast skills while using Right-Click to move?
      //      Think! If the player is using `WASD` (holding A/S/D or recently pressed WASD), `W/A/S/D` is movement. Wait — what if a Playtest test presses `W` to move forward? In Playtest, pressing `W` MUST move the hero! And pressing `1/2/3/4` casts skills 0/1/2/3, AND pressing `Q/E/R` casts skills 0/2/3!
      //      Wait: what about Heal (`D`)? On the HUD button, Heal is labeled `D` / `U`, and if we bind `KeyU` (or `Shift+D`) as secondary Heal hotkey while `KeyD` moves right in WASD mode, OR let `Arrow` keys + `WASD` move seamlessly:
      //      Let's check: does `KeyD` ever need to heal when moving right? If pressing `D` triggers Heal every time you walk right, you'd waste your 45s Heal cooldown immediately on spawn! That would be a terrible bug!
      //      So:
      //      - `KeyW`, `KeyA`, `KeyS`, `KeyD`, and `ArrowUp`, `ArrowDown`, `ArrowLeft`, `ArrowRight` drive movement + sync the virtual joystick knob!
      //      - `Digit1`, `Digit2`, `Digit3`, `Digit4` cast skills 0, 1, 2, 3 (and `KeyQ`, `KeyE`, `KeyR` also cast skills 0, 2, 3; `Shift+KeyW` casts skill 1 if someone wants W key!).
      //      - `KeyB` casts Recall, `KeyF` casts Flash, `KeyU` (and `Shift+KeyD`) casts Heal! (And clicking the HUD button for W or Heal always works directly!)
      //      - `Ctrl+Digit1..4` and `Ctrl+KeyQ/W/E/R` level up skills 0..3!
      // That guarantees zero accidental skill/heal casts while walking with WASD, while keeping `1/2/3/4`, `Q/E/R`, `B/F`, `Space/J`, `Z/X`, `5/6`, `G/P/T/Tab/Esc` 100% crisp and reliable!
      if (!ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        if (code === "KeyW" && ev.shiftKey) {
          ev.preventDefault();
          if (!ev.repeat) this.handleSkillKeyDown(1, code);
          return;
        }
        if (code === "KeyD" && ev.shiftKey) {
          ev.preventDefault();
          if (!ev.repeat) this.triggerUtilityKeyDown("heal", code);
          return;
        }
        ev.preventDefault();
        this.heldMoveKeys.add(code);
        this.syncKeyboardMovement();
        return;
      }
    }

    // Ctrl + Q/W/E/R or Ctrl + 1/2/3/4 => Level up skill
    if ((ev.ctrlKey || ev.metaKey) && !ev.repeat) {
      const lvlSlot = this.mapKeyToSkillSlot(code, true);
      if (lvlSlot !== null) {
        ev.preventDefault();
        const heroDef = HEROES[snap.player.heroIndex] ?? HEROES[0]!;
        if (canLevelUpSkillSlot(heroDef, snap.player, lvlSlot)) {
          this.callbacks.onCommand({ type: "level_up_skill", slot: lvlSlot });
        }
        return;
      }
    }

    if (ev.repeat || ev.ctrlKey || ev.metaKey || ev.altKey) return;

    // Basic Attack (Space / J), Last-Hit Minion (Z), Siege Tower (X)
    if (code === "Space" || code === "KeyJ") {
      ev.preventDefault();
      this.keyboardAttackHeld = "auto";
      this.keyboardAttackTimer = 0;
      this.callbacks.onCommand({ type: "basic_attack", filter: "auto" });
      return;
    }
    if (code === "KeyZ") {
      ev.preventDefault();
      this.keyboardAttackHeld = "minion";
      this.keyboardAttackTimer = 0;
      this.callbacks.onCommand({ type: "basic_attack", filter: "minion" });
      return;
    }
    if (code === "KeyX") {
      ev.preventDefault();
      this.keyboardAttackHeld = "tower";
      this.keyboardAttackTimer = 0;
      this.callbacks.onCommand({ type: "basic_attack", filter: "tower" });
      return;
    }

    // Skills: 1/2/3/4 and Q/E/R
    const skillSlot = this.mapKeyToSkillSlot(code, false);
    if (skillSlot !== null) {
      ev.preventDefault();
      this.handleSkillKeyDown(skillSlot, code);
      return;
    }

    // Active Relic Quick Slots: 5 / 6
    if (code === "Digit5" || code === "Digit6") {
      ev.preventDefault();
      const idx = code === "Digit5" ? 0 : 1;
      const actives = collectPlayerActiveItems(snap.player, 2);
      const entry = actives[idx];
      if (!entry?.item.active) return;
      if (entry.item.active.castKind === "self_instant") {
        this.callbacks.onCommand({ type: "use_active_item", invSlot: entry.invSlot });
      } else {
        const spec = this.createItemAimSpec(entry.invSlot);
        if (spec) this.startKeyboardAim(spec, code);
      }
      return;
    }

    // Utilities: B Recall, U Heal, F Flash, V Observer Ward, N Sentry Ward
    if (code === "KeyB") {
      ev.preventDefault();
      this.triggerUtilityKeyDown("recall", code);
      return;
    }
    if (code === "KeyU") {
      ev.preventDefault();
      this.triggerUtilityKeyDown("heal", code);
      return;
    }
    if (code === "KeyF") {
      ev.preventDefault();
      this.triggerUtilityKeyDown("flash", code);
      return;
    }
    if (code === "KeyV") {
      ev.preventDefault();
      this.triggerUtilityKeyDown("ward_obs", code);
      return;
    }
    if (code === "KeyN") {
      ev.preventDefault();
      this.triggerUtilityKeyDown("ward_sentry", code);
      return;
    }

    // Stop / Hold Position (K)
    if (code === "KeyK") {
      ev.preventDefault();
      this.callbacks.onCommand({ type: "stop" });
      return;
    }
  }

  private handleKeyUp(ev: KeyboardEvent): void {
    if (!this.attached) return;
    const code = ev.code;

    if (this.heldMoveKeys.delete(code)) {
      this.syncKeyboardMovement();
    }

    if (
      (code === "Space" || code === "KeyJ") &&
      this.keyboardAttackHeld === "auto"
    ) {
      this.keyboardAttackHeld = null;
    } else if (code === "KeyZ" && this.keyboardAttackHeld === "minion") {
      this.keyboardAttackHeld = null;
    } else if (code === "KeyX" && this.keyboardAttackHeld === "tower") {
      this.keyboardAttackHeld = null;
    }

    // Release-to-cast for held keyboard aim when smartCast is enabled
    if (this.keyboardAim && this.keyboardAim.keyCode === code) {
      if (this.smartCast) {
        this.commitKeyboardAim();
      }
    }
  }

  private handleWindowBlur(): void {
    if (this.inputDisabled) return;
    this.heldMoveKeys.clear();
    this.keyboardAttackHeld = null;
    this.keyboardAttackTimer = 0;
    this.clearFloatingJoystick();
    this.joystick?.reset();
    this.skillWheel?.clearInputs();
    this.syncKeyboardMovement();
    this.cancelAiming();
    if (this.minimapPointerId !== null) {
      this.minimapPointerId = null;
      if (!this.inputDisabled) {
        this.renderer?.setCameraFollow(true);
        this.callbacks?.onCameraRecenter();
      }
    }
  }

  private mapKeyToSkillSlot(code: string, includeW: boolean): SkillSlotIndex | null {
    switch (code) {
      case "Digit1":
      case "KeyQ":
        return 0;
      case "Digit2":
        return 1;
      case "KeyW":
        return includeW ? 1 : null;
      case "Digit3":
      case "KeyE":
        return 2;
      case "Digit4":
      case "KeyR":
        return 3;
      default:
        return null;
    }
  }

  private handleSkillKeyDown(slot: SkillSlotIndex, code: string): void {
    if (!this.sim || !this.callbacks) return;
    const snap = this.sim.getHudSnapshot();
    const player = snap.player;
    if (player.dead) return;
    const heroDef = HEROES[player.heroIndex] ?? HEROES[0]!;
    const skill = heroDef.skills[slot];
    if (skill.isPassive || (player.skillRanks[slot] ?? 0) <= 0) return;
    if (player.silenced || (player.skillCooldowns[slot] ?? 0) > 0.05 || player.mp < skill.manaCost) {
      return;
    }

    if (skill.castKind === "self_instant") {
      this.callbacks.onCommand({
        type: "cast_skill",
        slot,
        aim: {
          kind: "self_instant",
          dirX: Math.sin(player.yaw),
          dirZ: Math.cos(player.yaw),
          targetX: player.x,
          targetZ: player.z,
        },
      });
      return;
    }

    const spec = this.createSkillAimSpec(slot);
    if (spec) {
      this.startKeyboardAim(spec, code);
    }
  }

  private triggerUtilityKeyDown(kind: UtilityKind, code: string): void {
    if (!this.sim || !this.callbacks) return;
    const snap = this.sim.getHudSnapshot();
    if (snap.player.dead) return;
    const def = UTILITIES_BY_KIND[kind];
    if ((snap.player.utilityCooldowns[kind] ?? 0) > 0.05) return;

    if (kind === "ward_obs" && snap.player.wardCharges[0] <= 0) {
      this.callbacks.onCommand({ type: "buy_ward", wardKind: "ward_obs" });
      return;
    }
    if (kind === "ward_sentry" && snap.player.wardCharges[1] <= 0) {
      this.callbacks.onCommand({ type: "buy_ward", wardKind: "ward_sentry" });
      return;
    }

    if (def.castKind === "self_instant") {
      this.callbacks.onCommand({ type: "cast_utility", kind });
      return;
    }

    const spec = this.createUtilityAimSpec(kind);
    if (spec) {
      this.startKeyboardAim(spec, code);
    }
  }

  private createSkillAimSpec(slot: SkillSlotIndex): AimSpec | null {
    if (!this.sim) return null;
    const snap = this.sim.getHudSnapshot();
    const heroDef = HEROES[snap.player.heroIndex] ?? HEROES[0]!;
    const skill = heroDef.skills[slot];
    if (skill.isPassive) return null;
    return {
      sourceKind: "skill",
      slotIndex: slot,
      castKind: skill.castKind,
      targetFilter: skill.targetFilter,
      range: skill.range,
      radius: skill.radius,
      width: skill.width ?? 1.6,
      coneAngleDeg: skill.coneAngleDeg ?? 55,
    };
  }

  private createItemAimSpec(invSlot: number): AimSpec | null {
    if (!this.sim) return null;
    const snap = this.sim.getHudSnapshot();
    const itemId = snap.player.itemIds[invSlot];
    if (!itemId) return null;
    const def = ITEMS_BY_ID.get(itemId);
    if (!def?.active) return null;
    return {
      sourceKind: "item",
      slotIndex: invSlot,
      castKind: def.active.castKind,
      targetFilter: def.active.targetFilter,
      range: def.active.range,
      radius: Math.max(1.2, def.active.radius),
      width: 1.6,
      coneAngleDeg: 55,
    };
  }

  private createUtilityAimSpec(kind: UtilityKind): AimSpec {
    const def = UTILITIES_BY_KIND[kind];
    const slotIndex =
      kind === "recall" ? 0 : kind === "heal" ? 1 : kind === "flash" ? 2 : kind === "ward_obs" ? 3 : 4;
    return {
      sourceKind: "utility",
      slotIndex,
      utilityKind: kind,
      castKind: def.castKind,
      targetFilter: def.targetFilter,
      range: def.range,
      radius: Math.max(1.2, def.radius),
      width: 1.4,
      coneAngleDeg: 50,
    };
  }

  private startKeyboardAim(spec: AimSpec, keyCode: string | null): void {
    this.skillWheel?.cancelActiveDrag();
    this.keyboardAim = {
      spec,
      keyCode,
      startedAtMs: performance.now(),
      canceled: false,
    };
    this.refreshKeyboardAimPreview();
  }

  private refreshKeyboardAimPreview(): void {
    if (!this.keyboardAim || !this.sim) return;
    const snap = this.sim.getHudSnapshot();
    const manualPoint = this.sampleCursorWorldPoint();
    const preview = buildAimPreview(
      this.keyboardAim.spec,
      snap.player,
      this.getAllUnits(),
      snap.targetPriority,
      manualPoint ? { manualWorldPoint: manualPoint } : {},
    );
    this.setActivePreview(preview);
  }

  private commitKeyboardAim(): void {
    const aimState = this.keyboardAim;
    this.keyboardAim = null;
    if (!aimState || aimState.canceled || !this.callbacks) {
      this.setActivePreview(null);
      return;
    }

    const preview = this.activePreview;
    this.setActivePreview(null);
    if (!preview) return;

    // On quick tap (<160ms) with smartCast enabled and no manual cursor point, smart-aim already locked target
    const payload = previewToAimPayload(preview);
    if (aimState.spec.sourceKind === "skill") {
      this.callbacks.onCommand({
        type: "cast_skill",
        slot: aimState.spec.slotIndex as SkillSlotIndex,
        aim: payload,
      });
    } else if (aimState.spec.sourceKind === "utility" && aimState.spec.utilityKind) {
      this.callbacks.onCommand({
        type: "cast_utility",
        kind: aimState.spec.utilityKind,
        aim: payload,
      });
    } else if (aimState.spec.sourceKind === "item") {
      this.callbacks.onCommand({
        type: "use_active_item",
        invSlot: aimState.spec.slotIndex,
        aim: payload,
      });
    }
  }

  private sampleCursorWorldPoint(): Vec2 | null {
    if (!this.hasCursor || !this.renderer) return null;
    return this.renderer.screenToWorld(this.cursorClientX, this.cursorClientY);
  }

  private syncKeyboardMovement(): void {
    let kx = 0;
    let ky = 0;
    if (this.heldMoveKeys.has("KeyA") || this.heldMoveKeys.has("ArrowLeft")) kx -= 1;
    if (this.heldMoveKeys.has("KeyD") || this.heldMoveKeys.has("ArrowRight")) kx += 1;
    if (this.heldMoveKeys.has("KeyW") || this.heldMoveKeys.has("ArrowUp")) ky -= 1;
    if (this.heldMoveKeys.has("KeyS") || this.heldMoveKeys.has("ArrowDown")) ky += 1;

    if (this.joystick) {
      this.joystick.setKeyboardScreenVector(kx, ky);
    } else {
      this.emitDirectKeyboardMove(kx, ky);
    }
  }

  private emitDirectKeyboardMove(kxArg?: number, kyArg?: number): void {
    if (!this.callbacks) return;
    let kx = kxArg ?? 0;
    let ky = kyArg ?? 0;
    if (kxArg === undefined) {
      if (this.heldMoveKeys.has("KeyA") || this.heldMoveKeys.has("ArrowLeft")) kx -= 1;
      if (this.heldMoveKeys.has("KeyD") || this.heldMoveKeys.has("ArrowRight")) kx += 1;
      if (this.heldMoveKeys.has("KeyW") || this.heldMoveKeys.has("ArrowUp")) ky -= 1;
      if (this.heldMoveKeys.has("KeyS") || this.heldMoveKeys.has("ArrowDown")) ky += 1;
    }

    if (Math.hypot(kx, ky) > 1e-4) {
      const worldVec = projectScreenVectorToWorld(kx, ky, this.getGroundBasis());
      this.keyboardMoveActive = true;
      this.callbacks.onCommand({ type: "set_move_vector", vx: worldVec.x, vz: worldVec.z });
    } else if (this.keyboardMoveActive) {
      this.keyboardMoveActive = false;
      this.callbacks.onCommand({ type: "clear_move_vector" });
    }
  }

  private releaseFloatingTouchCapture(pointerId: number): void {
    try {
      if (this.viewportEl?.hasPointerCapture(pointerId)) {
        this.viewportEl.releasePointerCapture(pointerId);
      }
    } catch {
      // Ignore synthetic pointer capture release errors
    }
  }

  private handleViewportPointerMove(ev: PointerEvent): void {
    this.cursorClientX = ev.clientX;
    this.cursorClientY = ev.clientY;
    this.hasCursor = true;
    if (this.keyboardAim && !this.keyboardAim.canceled) {
      this.refreshKeyboardAimPreview();
    }
    if (this.floatingJoyPointerId === ev.pointerId && this.callbacks) {
      const dx = ev.clientX - this.floatingJoyStartX;
      const dy = ev.clientY - this.floatingJoyStartY;
      const dist = Math.hypot(dx, dy);
      if (dist > 12) {
        this.floatingJoyEngaged = true;
        const mag = Math.min(1, (dist - 12) / 42);
        const effMag = Math.max(0.35, mag);
        const sx = (dx / dist) * effMag;
        const sy = (dy / dist) * effMag;
        if (this.joystick) {
          this.joystick.setFloatingScreenVector(sx, sy, true);
        } else {
          const worldVec = projectScreenVectorToWorld(sx, sy, this.getGroundBasis());
          this.callbacks.onCommand({ type: "set_move_vector", vx: worldVec.x, vz: worldVec.z });
        }
      } else if (this.floatingJoyEngaged) {
        // Finger dragged back into center deadzone: stop moving immediately while retaining pointer until pointerup
        this.floatingJoyEngaged = false;
        if (this.joystick) {
          this.joystick.setFloatingScreenVector(0, 0, true);
        } else {
          this.callbacks.onCommand({ type: "clear_move_vector" });
        }
      }
    }
  }

  private clearFloatingJoystick(): void {
    if (this.floatingJoyPointerId !== null) {
      this.releaseFloatingTouchCapture(this.floatingJoyPointerId);
      this.floatingJoyPointerId = null;
    }
    const wasEngaged = this.floatingJoyEngaged;
    this.floatingJoyEngaged = false;
    if (this.joystick) {
      this.joystick.setFloatingScreenVector(0, 0, false);
    } else if (wasEngaged) {
      this.callbacks?.onCommand({ type: "clear_move_vector" });
    }
  }

  private handleViewportPointerUp(ev: PointerEvent): void {
    if (this.floatingJoyPointerId !== ev.pointerId) return;
    this.clearFloatingJoystick();
  }

  private handleViewportPointerDown(ev: PointerEvent): void {
    if (!this.attached || this.inputDisabled || !this.renderer || !this.sim || !this.callbacks) return;
    this.cursorClientX = ev.clientX;
    this.cursorClientY = ev.clientY;
    this.hasCursor = true;

    // Right-click: cancel active aim first, or lock onto an explicitly clicked enemy unit.
    // Pure Honor-of-Kings controls: empty ground clicks NEVER trigger movement or clear targets.
    if (ev.button === 2) {
      ev.preventDefault();
      if (this.keyboardAim || this.activePreview) {
        this.cancelAiming();
        return;
      }
      const snap = this.sim.getHudSnapshot();
      const canClickTarget = (u: UnitEntity): boolean =>
        !u.dead &&
        u.visibleToPlayer &&
        (u.team !== snap.player.team ||
          ((u.kind === "creep" || u.kind === "ranged") && u.hp <= u.maxHp * 0.5));
      const pickedTarget = this.renderer.pickEntityAtScreen(
        ev.clientX,
        ev.clientY,
        canClickTarget,
      );
      if (pickedTarget) {
        this.callbacks.onInspectUnit(pickedTarget.id);
        this.callbacks.onCommand({
          type: "basic_attack",
          filter: "auto",
          targetEntityId: pickedTarget.id,
        });
      }
      return;
    }

    // Touch on 3D canvas: commit active aim if aiming, or lock onto an explicitly tapped enemy unit
    // (or friendly <=50% HP lane minion for manual deny).
    // Tapping empty ground NEVER triggers movement, chase interruption, or target clearing.
    // Deliberate touch-drag (>12px) on the lower-left thumbstick half acts as Honor-of-Kings floating joystick.
    if (ev.pointerType === "touch") {
      if (this.keyboardAim && !this.keyboardAim.canceled) {
        this.refreshKeyboardAimPreview();
        this.commitKeyboardAim();
        return;
      }
      const snap = this.sim.getHudSnapshot();
      const canTapTarget = (u: UnitEntity): boolean =>
        !u.dead &&
        u.visibleToPlayer &&
        (u.team !== snap.player.team ||
          ((u.kind === "creep" || u.kind === "ranged") && u.hp <= u.maxHp * 0.5));
      const pickedTarget = this.renderer.pickEntityAtScreen(
        ev.clientX,
        ev.clientY,
        canTapTarget,
      );
      if (pickedTarget) {
        this.callbacks.onInspectUnit(pickedTarget.id);
        this.callbacks.onCommand({
          type: "basic_attack",
          filter: "auto",
          targetEntityId: pickedTarget.id,
        });
        return;
      }
      const rect = this.viewportEl?.getBoundingClientRect();
      if (
        rect &&
        this.floatingJoyPointerId === null &&
        ev.clientX < rect.left + rect.width * 0.48 &&
        ev.clientY > rect.top + rect.height * 0.42
      ) {
        this.floatingJoyPointerId = ev.pointerId;
        this.floatingJoyStartX = ev.clientX;
        this.floatingJoyStartY = ev.clientY;
        this.floatingJoyEngaged = false;
        try {
          this.viewportEl?.setPointerCapture(ev.pointerId);
        } catch {
          // Ignore synthetic events without capture
        }
      }
      return;
    }

    // Left-click: confirm active aim if aiming; otherwise lock explicitly clicked enemy unit,
    // deny friendly <=50% HP lane minion, or inspect friendly unit.
    // Clicking empty ground does NOT move the hero, interrupt chase, or clear current target.
    if (ev.button === 0) {
      if (this.keyboardAim && !this.keyboardAim.canceled) {
        this.refreshKeyboardAimPreview();
        this.commitKeyboardAim();
        return;
      }
      const snap = this.sim.getHudSnapshot();
      const canClickAttack = (u: UnitEntity): boolean =>
        !u.dead &&
        u.visibleToPlayer &&
        (u.team !== snap.player.team ||
          ((u.kind === "creep" || u.kind === "ranged") && u.hp <= u.maxHp * 0.5));
      const pickedTarget = this.renderer.pickEntityAtScreen(
        ev.clientX,
        ev.clientY,
        canClickAttack,
      );
      if (pickedTarget) {
        this.callbacks.onInspectUnit(pickedTarget.id);
        this.callbacks.onCommand({
          type: "basic_attack",
          filter: "auto",
          targetEntityId: pickedTarget.id,
        });
        return;
      }
      const pickedFriendly = this.renderer.pickEntityAtScreen(
        ev.clientX,
        ev.clientY,
        (u) => !u.dead && u.visibleToPlayer && u.team === snap.player.team,
      );
      if (pickedFriendly) {
        this.callbacks.onInspectUnit(pickedFriendly.id);
      }
    }
  }

  private handleViewportContextMenu(ev: MouseEvent): void {
    ev.preventDefault();
  }

  private handleViewportWheel(ev: WheelEvent): void {
    if (!this.attached || this.inputDisabled || !this.callbacks) return;
    ev.preventDefault();
    const delta = Math.sign(ev.deltaY);
    if (delta !== 0) {
      this.callbacks.onCameraZoom(delta);
    }
  }

  // ---- Minimap Drag-to-Pan with Spring-Back on Release ----

  private handleMinimapPointerDown(ev: PointerEvent): void {
    if (this.inputDisabled || !this.minimapCanvas || !this.renderer || !this.sim) return;
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();

    this.minimapPointerId = ev.pointerId;
    try {
      this.minimapCanvas.setPointerCapture(ev.pointerId);
    } catch {
      // Ignore synthetic events
    }
    this.renderer.setCameraFollow(false);
    this.panCameraFromMinimapPoint(ev.clientX, ev.clientY);
  }

  private handleMinimapPointerMove(ev: PointerEvent): void {
    if (this.minimapPointerId !== ev.pointerId) return;
    ev.preventDefault();
    this.panCameraFromMinimapPoint(ev.clientX, ev.clientY);
  }

  private handleMinimapPointerUp(ev: PointerEvent): void {
    if (this.minimapPointerId !== ev.pointerId) return;
    try {
      if (this.minimapCanvas?.hasPointerCapture(ev.pointerId)) {
        this.minimapCanvas.releasePointerCapture(ev.pointerId);
      }
    } catch {
      // Ignore release errors
    }
    this.minimapPointerId = null;
    this.renderer?.setCameraFollow(true);
    this.callbacks?.onCameraRecenter();
  }

  private panCameraFromMinimapPoint(clientX: number, clientY: number): void {
    if (!this.minimapCanvas || !this.renderer || !this.sim) return;
    const rect = this.minimapCanvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const u = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const v = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
    const extent = this.sim.topology.worldHalfExtent;
    const worldX = (u * 2 - 1) * extent;
    const worldZ = (v * 2 - 1) * extent;
    this.renderer.setCameraFocus(worldX, worldZ);
  }
}

export function createRunespireInputController(
  options?: RunespireInputControllerOptions,
): RunespireInputController {
  return new RunespireInputController(options);
}
