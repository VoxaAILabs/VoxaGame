/**
 * Runespire Vale (圣符峡谷) — Virtual Thumbstick & Bidirectional WASD Sync
 *
 * Honor-of-Kings-style bottom-left forged-bronze virtual joystick with:
 *  - Multi-touch pointerId isolation & desktop mouse left-button drag
 *  - Floating summon within the left-bottom touch zone + spring back to anchor on release
 *  - 10% inner deadzone and smooth circular clamping
 *  - Real-time bidirectional sync with keyboard WASD / Arrow keys
 *  - Accurate screen-plane (sx, sy) -> 3D oblique ground (vx, vz) projection
 */

import { applyAtlasStyle, getHudControlStyle } from "../ui/atlas-style.ts";
import type { IRendererHost, Vec2 } from "../types.ts";

export interface ScreenGroundBasis {
  readonly rightX: number;
  readonly rightZ: number;
  readonly downX: number;
  readonly downZ: number;
}

/**
 * Samples the live 3D camera's ground-plane screen basis vectors so screen-space
 * joystick / wheel offsets project cleanly onto the oblique 3D battlefield.
 */
export function sampleScreenGroundBasis(
  renderer: IRendererHost | null,
  viewportEl: HTMLElement | null,
): ScreenGroundBasis {
  if (renderer && viewportEl) {
    const rect = viewportEl.getBoundingClientRect();
    if (rect.width > 16 && rect.height > 16) {
      const cx = rect.left + rect.width * 0.5;
      const cy = rect.top + rect.height * 0.5;
      const delta = Math.max(24, Math.min(64, rect.width * 0.06));
      const p0 = renderer.screenToWorld(cx, cy);
      const pRight = renderer.screenToWorld(cx + delta, cy);
      const pDown = renderer.screenToWorld(cx, cy + delta);

      if (p0 && pRight && pDown) {
        const rx = pRight.x - p0.x;
        const rz = pRight.z - p0.z;
        const rLen = Math.hypot(rx, rz);

        const dx = pDown.x - p0.x;
        const dz = pDown.z - p0.z;
        const dLen = Math.hypot(dx, dz);

        if (rLen > 1e-4 && dLen > 1e-4) {
          return {
            rightX: rx / rLen,
            rightZ: rz / rLen,
            downX: dx / dLen,
            downZ: dz / dLen,
          };
        }
      }
    }
  }

  // Fallback basis matching standard south-facing oblique MOBA camera
  return {
    rightX: 1,
    rightZ: 0,
    downX: 0,
    downZ: 1,
  };
}

/**
 * Projects a normalized screen-plane offset `(sx, sy)` (+x right, +y down)
 * onto the 3D ground plane `(vx, vz)`, preserving clamped input magnitude in [0, 1].
 */
export function projectScreenVectorToWorld(
  sx: number,
  sy: number,
  basis: ScreenGroundBasis,
): Vec2 {
  const inputMag = Math.min(1, Math.hypot(sx, sy));
  if (inputMag < 1e-5) {
    return { x: 0, z: 0 };
  }
  const wx = sx * basis.rightX + sy * basis.downX;
  const wz = sx * basis.rightZ + sy * basis.downZ;
  const wLen = Math.hypot(wx, wz);
  if (wLen < 1e-5) {
    return { x: 0, z: 0 };
  }
  return {
    x: (wx / wLen) * inputMag,
    z: (wz / wLen) * inputMag,
  };
}

export interface VirtualJoystickOptions {
  readonly zoneEl: HTMLElement;
  readonly deadzoneRatio?: number;
  readonly maxTravelPx?: number;
  readonly getBasis: () => ScreenGroundBasis;
  readonly onMoveVector: (vx: number, vz: number) => void;
  readonly onRelease: () => void;
}

export class VirtualJoystick {
  private readonly zoneEl: HTMLElement;
  private readonly baseEl: HTMLDivElement;
  private readonly knobEl: HTMLDivElement;
  private readonly deadzone: number;
  private readonly maxTravelPx: number;
  private readonly getBasis: () => ScreenGroundBasis;
  private readonly onMoveVector: (vx: number, vz: number) => void;
  private readonly onRelease: () => void;

  private activePointerId: number | null = null;
  private originX = 0;
  private originY = 0;
  private pointerScreenX = 0;
  private pointerScreenY = 0;
  private floatingScreenX = 0;
  private floatingScreenY = 0;
  private floatingActive = false;
  private keyboardScreenX = 0;
  private keyboardScreenY = 0;
  private wasEmitting = false;
  private lastWorldVec: Vec2 = { x: 0, z: 0 };
  private disabled = false;
  private disposed = false;

  private readonly handlePointerDownBound: (ev: PointerEvent) => void;
  private readonly handlePointerMoveBound: (ev: PointerEvent) => void;
  private readonly handlePointerUpBound: (ev: PointerEvent) => void;

  constructor(options: VirtualJoystickOptions) {
    this.zoneEl = options.zoneEl;
    this.deadzone = options.deadzoneRatio ?? 0.1;
    this.maxTravelPx = options.maxTravelPx ?? 46;
    this.getBasis = options.getBasis;
    this.onMoveVector = options.onMoveVector;
    this.onRelease = options.onRelease;

    this.zoneEl.innerHTML = "";
    this.zoneEl.classList.add("rs-joystick-zone");
    this.zoneEl.setAttribute("data-voxa-action", "stick");

    this.baseEl = document.createElement("div");
    this.baseEl.className = "rs-joystick-base";
    applyAtlasStyle(this.baseEl, getHudControlStyle("joystick_base"));

    this.knobEl = document.createElement("div");
    this.knobEl.className = "rs-joystick-knob";
    applyAtlasStyle(this.knobEl, getHudControlStyle("joystick_knob"));

    this.baseEl.appendChild(this.knobEl);
    this.zoneEl.appendChild(this.baseEl);

    this.handlePointerDownBound = (ev) => this.onPointerDown(ev);
    this.handlePointerMoveBound = (ev) => this.onPointerMove(ev);
    this.handlePointerUpBound = (ev) => this.onPointerUp(ev);

    this.zoneEl.addEventListener("pointerdown", this.handlePointerDownBound);
    window.addEventListener("pointermove", this.handlePointerMoveBound);
    window.addEventListener("pointerup", this.handlePointerUpBound);
    window.addEventListener("pointercancel", this.handlePointerUpBound);
  }

  /**
   * Synchronizes keyboard WASD / Arrow screen direction (-1..1, +y down)
   * with the visual sapphire knob and emitted 3D ground vector.
   */
  public setKeyboardScreenVector(kx: number, ky: number): void {
    const len = Math.hypot(kx, ky);
    if (len > 1e-4) {
      this.keyboardScreenX = kx / len;
      this.keyboardScreenY = ky / len;
    } else {
      this.keyboardScreenX = 0;
      this.keyboardScreenY = 0;
    }
    this.syncVisualAndEmit();
  }

  /**
   * Unified arbitration entry for lower-left floating touch-drag joystick.
   * Returning to deadzone passes `(0, 0, true)` which immediately zeroes movement
   * while preserving pointer tracking until finger release.
   */
  public setFloatingScreenVector(sx: number, sy: number, active: boolean): void {
    const len = Math.hypot(sx, sy);
    this.floatingActive = active;
    if (active && len > 1e-4) {
      const clamped = Math.min(1, len);
      this.floatingScreenX = (sx / len) * clamped;
      this.floatingScreenY = (sy / len) * clamped;
    } else {
      this.floatingScreenX = 0;
      this.floatingScreenY = 0;
    }
    this.syncVisualAndEmit();
  }

  /**
   * Called each frame to keep world projection fresh if camera rotates/moves while held.
   */
  public tick(): void {
    if (this.disposed) return;
    if (this.isActive()) {
      this.syncVisualAndEmit();
    }
  }

  public isActive(): boolean {
    return (
      this.activePointerId !== null ||
      this.floatingActive ||
      Math.hypot(this.keyboardScreenX, this.keyboardScreenY) > 1e-4
    );
  }

  public getCurrentWorldVector(): Vec2 {
    return this.lastWorldVec;
  }

  public setDisabled(disabled: boolean): void {
    this.disabled = Boolean(disabled);
    if (this.disabled) {
      this.reset();
    }
  }

  public reset(): void {
    this.activePointerId = null;
    this.pointerScreenX = 0;
    this.pointerScreenY = 0;
    this.floatingScreenX = 0;
    this.floatingScreenY = 0;
    this.floatingActive = false;
    this.keyboardScreenX = 0;
    this.keyboardScreenY = 0;
    this.resetBaseAnchor();
    this.setKnobOffset(0, 0, false);
    this.lastWorldVec = { x: 0, z: 0 };
    if (this.wasEmitting) {
      this.wasEmitting = false;
      this.onRelease();
    }
  }

  public destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.zoneEl.removeEventListener("pointerdown", this.handlePointerDownBound);
    window.removeEventListener("pointermove", this.handlePointerMoveBound);
    window.removeEventListener("pointerup", this.handlePointerUpBound);
    window.removeEventListener("pointercancel", this.handlePointerUpBound);
    this.reset();
  }

  private getEffectiveTravelPx(): number {
    const baseWidth = this.baseEl.clientWidth;
    if (baseWidth > 20) {
      return Math.min(this.maxTravelPx, baseWidth * 0.36);
    }
    return this.maxTravelPx;
  }

  private onPointerDown(ev: PointerEvent): void {
    if (this.disposed || this.disabled) return;
    if (this.activePointerId !== null) return;
    if (ev.pointerType === "mouse" && ev.button !== 0) return;

    ev.preventDefault();
    ev.stopPropagation();

    this.activePointerId = ev.pointerId;
    try {
      this.zoneEl.setPointerCapture(ev.pointerId);
    } catch {
      // Ignore synthetic pointer events without active capture target
    }

    // Float the forged-bronze ring to the thumb touch point inside the zone
    const zoneRect = this.zoneEl.getBoundingClientRect();
    const baseSize = this.baseEl.clientWidth || 124;
    const half = baseSize * 0.5;
    const localX = Math.min(zoneRect.width - half, Math.max(half, ev.clientX - zoneRect.left));
    const localY = Math.min(zoneRect.height - half, Math.max(half, ev.clientY - zoneRect.top));

    this.baseEl.classList.add("is-floating", "is-active");
    this.baseEl.style.left = `${localX}px`;
    this.baseEl.style.top = `${localY}px`;
    this.baseEl.style.bottom = "auto";

    this.originX = zoneRect.left + localX;
    this.originY = zoneRect.top + localY;

    this.updatePointerOffset(ev.clientX, ev.clientY);
  }

  private onPointerMove(ev: PointerEvent): void {
    if (this.disposed || this.activePointerId !== ev.pointerId) return;
    ev.preventDefault();
    this.updatePointerOffset(ev.clientX, ev.clientY);
  }

  private onPointerUp(ev: PointerEvent): void {
    if (this.disposed || this.activePointerId !== ev.pointerId) return;
    try {
      if (this.zoneEl.hasPointerCapture(ev.pointerId)) {
        this.zoneEl.releasePointerCapture(ev.pointerId);
      }
    } catch {
      // Ignore release errors
    }

    this.activePointerId = null;
    this.pointerScreenX = 0;
    this.pointerScreenY = 0;
    this.resetBaseAnchor();
    this.syncVisualAndEmit();
  }

  private updatePointerOffset(clientX: number, clientY: number): void {
    const travel = this.getEffectiveTravelPx();
    const dx = clientX - this.originX;
    const dy = clientY - this.originY;
    const dist = Math.hypot(dx, dy);
    const rawRatio = travel > 0 ? Math.min(1, dist / travel) : 0;

    if (rawRatio <= this.deadzone || dist < 1e-4) {
      this.pointerScreenX = 0;
      this.pointerScreenY = 0;
    } else {
      const remapped = (rawRatio - this.deadzone) / (1 - this.deadzone);
      this.pointerScreenX = (dx / dist) * remapped;
      this.pointerScreenY = (dy / dist) * remapped;
    }

    this.syncVisualAndEmit();
  }

  private resetBaseAnchor(): void {
    this.baseEl.classList.remove("is-floating");
    this.baseEl.style.left = "";
    this.baseEl.style.top = "";
    this.baseEl.style.bottom = "";
  }

  private setKnobOffset(nx: number, ny: number, active: boolean): void {
    const travel = this.getEffectiveTravelPx();
    const px = nx * travel;
    const py = ny * travel;
    this.knobEl.style.transform =
      active || Math.abs(px) > 0.05 || Math.abs(py) > 0.05
        ? `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0)`
        : "";
    this.baseEl.classList.toggle("is-active", active);
  }

  private syncVisualAndEmit(): void {
    const usingPointer = this.activePointerId !== null;
    const usingFloating = !usingPointer && this.floatingActive;
    const sx = usingPointer
      ? this.pointerScreenX
      : usingFloating
        ? this.floatingScreenX
        : this.keyboardScreenX;
    const sy = usingPointer
      ? this.pointerScreenY
      : usingFloating
        ? this.floatingScreenY
        : this.keyboardScreenY;
    const mag = Math.min(1, Math.hypot(sx, sy));

    if (mag > 1e-4) {
      this.setKnobOffset(sx, sy, true);
      const worldVec = projectScreenVectorToWorld(sx, sy, this.getBasis());
      this.lastWorldVec = worldVec;
      this.wasEmitting = true;
      this.onMoveVector(worldVec.x, worldVec.z);
    } else {
      this.setKnobOffset(0, 0, usingPointer || usingFloating);
      this.lastWorldVec = { x: 0, z: 0 };
      if (this.wasEmitting) {
        this.wasEmitting = false;
        this.onRelease();
      }
    }
  }
}

export function createVirtualJoystick(
  options: VirtualJoystickOptions,
): VirtualJoystick {
  return new VirtualJoystick(options);
}
