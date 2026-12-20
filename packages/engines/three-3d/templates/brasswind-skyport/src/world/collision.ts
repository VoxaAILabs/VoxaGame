import * as THREE from "three";
import type { BoxCollider, CylinderCollider } from "../types.ts";

export interface SlideCollisionResult {
  hit: boolean;
  contactX: number;
  contactY: number;
  contactZ: number;
  normalX: number;
  normalY: number;
  normalZ: number;
  impactSpeed: number;
  colliderId: string;
}

export interface DynamicSphereObstacle {
  x: number;
  y: number;
  z: number;
  radius: number;
}

export interface CameraSpringResult {
  pulled: boolean;
  hitFraction: number;
  position: THREE.Vector3;
}

const CELL_SIZE = 24;

function cellKey(cx: number, cz: number): number {
  return ((cx + 512) << 11) | (cz + 512);
}

/**
 * Spatial-hashed full-city collider registry supporting hundreds of towers,
 * viaduct piers, hollow arch crowns, sky-bridges, drydock gantries, and market decks
 * with O(1) broadphase lookup, silky tangential wall sliding, camera spring-arm
 * occlusion avoidance, and build-time ring/aerostat clearance verification.
 */
export class WorldCollisionSystem {
  public readonly cylinders: CylinderCollider[] = [];
  public readonly boxes: BoxCollider[] = [];

  private readonly cylGrid = new Map<number, number[]>();
  private readonly boxGrid = new Map<number, number[]>();
  private cylMarks: Int32Array = new Int32Array(256);
  private boxMarks: Int32Array = new Int32Array(256);
  private queryStamp = 1;

  public addCylinder(id: string, x: number, z: number, yMin: number, yMax: number, radius: number): void {
    const idx = this.cylinders.length;
    this.cylinders.push({ id, x, z, yMin, yMax, radius });
    if (this.cylMarks.length <= idx) {
      this.cylMarks = new Int32Array(Math.max(256, this.cylMarks.length * 2));
    }
    const minCx = Math.floor((x - radius) / CELL_SIZE);
    const maxCx = Math.floor((x + radius) / CELL_SIZE);
    const minCz = Math.floor((z - radius) / CELL_SIZE);
    const maxCz = Math.floor((z + radius) / CELL_SIZE);
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cz = minCz; cz <= maxCz; cz++) {
        const k = cellKey(cx, cz);
        let list = this.cylGrid.get(k);
        if (!list) {
          list = [];
          this.cylGrid.set(k, list);
        }
        list.push(idx);
      }
    }
  }

  public addBox(id: string, x: number, y: number, z: number, hx: number, hy: number, hz: number, yaw = 0): void {
    const idx = this.boxes.length;
    this.boxes.push({ id, x, y, z, hx, hy, hz, yaw });
    if (this.boxMarks.length <= idx) {
      this.boxMarks = new Int32Array(Math.max(256, this.boxMarks.length * 2));
    }
    const c = Math.abs(Math.cos(yaw));
    const s = Math.abs(Math.sin(yaw));
    const ex = hx * c + hz * s;
    const ez = hx * s + hz * c;
    const minCx = Math.floor((x - ex) / CELL_SIZE);
    const maxCx = Math.floor((x + ex) / CELL_SIZE);
    const minCz = Math.floor((z - ez) / CELL_SIZE);
    const maxCz = Math.floor((z + ez) / CELL_SIZE);
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cz = minCz; cz <= maxCz; cz++) {
        const k = cellKey(cx, cz);
        let list = this.boxGrid.get(k);
        if (!list) {
          list = [];
          this.boxGrid.set(k, list);
        }
        list.push(idx);
      }
    }
  }

  public getCount(): number {
    return this.cylinders.length + this.boxes.length;
  }

  /**
   * Computes exact signed distance from point (x, y, z) to the nearest city collider surface.
   * Positive = clear air meters; <= 0 = inside collider.
   */
  public signedDistanceToNearest(x: number, y: number, z: number, searchMargin = 16): number {
    let best = Infinity;
    const stamp = ++this.queryStamp;
    const minCx = Math.floor((x - searchMargin) / CELL_SIZE);
    const maxCx = Math.floor((x + searchMargin) / CELL_SIZE);
    const minCz = Math.floor((z - searchMargin) / CELL_SIZE);
    const maxCz = Math.floor((z + searchMargin) / CELL_SIZE);

    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cz = minCz; cz <= maxCz; cz++) {
        const k = cellKey(cx, cz);

        const cList = this.cylGrid.get(k);
        if (cList) {
          for (let i = 0; i < cList.length; i++) {
            const idx = cList[i]!;
            if (this.cylMarks[idx] === stamp) continue;
            this.cylMarks[idx] = stamp;
            const col = this.cylinders[idx]!;
            const dr = Math.hypot(x - col.x, z - col.z) - col.radius;
            const dy = y < col.yMin ? col.yMin - y : y > col.yMax ? y - col.yMax : 0;
            const sd = dr > 0 && dy > 0 ? Math.hypot(dr, dy) : Math.max(dr, dy > 0 ? dy : Math.max(col.yMin - y, y - col.yMax));
            if (sd < best) best = sd;
          }
        }

        const bList = this.boxGrid.get(k);
        if (bList) {
          for (let i = 0; i < bList.length; i++) {
            const idx = bList[i]!;
            if (this.boxMarks[idx] === stamp) continue;
            this.boxMarks[idx] = stamp;
            const box = this.boxes[idx]!;
            const cosY = Math.cos(box.yaw);
            const sinY = Math.sin(box.yaw);
            const rx = x - box.x;
            const ry = y - box.y;
            const rz = z - box.z;
            const lx = rx * cosY - rz * sinY;
            const lz = rx * sinY + rz * cosY;
            const qx = Math.abs(lx) - box.hx;
            const qy = Math.abs(ry) - box.hy;
            const qz = Math.abs(lz) - box.hz;
            const outDist = Math.hypot(Math.max(0, qx), Math.max(0, qy), Math.max(0, qz));
            const inDist = Math.min(0, Math.max(qx, qy, qz));
            const sd = outDist + inDist;
            if (sd < best) best = sd;
          }
        }
      }
    }
    return best;
  }

  /**
   * Tests whether a sphere at (x, y, z) with given radius intersects any city collider.
   */
  public intersectsSphere(x: number, y: number, z: number, radius: number, ignoreId?: (id: string) => boolean): boolean {
    const stamp = ++this.queryStamp;
    const minCx = Math.floor((x - radius - 1) / CELL_SIZE);
    const maxCx = Math.floor((x + radius + 1) / CELL_SIZE);
    const minCz = Math.floor((z - radius - 1) / CELL_SIZE);
    const maxCz = Math.floor((z + radius + 1) / CELL_SIZE);

    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cz = minCz; cz <= maxCz; cz++) {
        const k = cellKey(cx, cz);

        const cList = this.cylGrid.get(k);
        if (cList) {
          for (let i = 0; i < cList.length; i++) {
            const idx = cList[i]!;
            if (this.cylMarks[idx] === stamp) continue;
            this.cylMarks[idx] = stamp;
            const col = this.cylinders[idx]!;
            if (ignoreId && ignoreId(col.id)) continue;
            if (y < col.yMin - radius || y > col.yMax + radius) continue;
            const dist = Math.hypot(x - col.x, z - col.z);
            if (dist < col.radius + radius) return true;
          }
        }

        const bList = this.boxGrid.get(k);
        if (bList) {
          for (let i = 0; i < bList.length; i++) {
            const idx = bList[i]!;
            if (this.boxMarks[idx] === stamp) continue;
            this.boxMarks[idx] = stamp;
            const box = this.boxes[idx]!;
            if (ignoreId && ignoreId(box.id)) continue;
            const cosY = Math.cos(box.yaw);
            const sinY = Math.sin(box.yaw);
            const rx = x - box.x;
            const ry = y - box.y;
            const rz = z - box.z;
            const lx = rx * cosY - rz * sinY;
            const lz = rx * sinY + rz * cosY;
            const dx = lx - Math.max(-box.hx, Math.min(box.hx, lx));
            const dy = ry - Math.max(-box.hy, Math.min(box.hy, ry));
            const dz = lz - Math.max(-box.hz, Math.min(box.hz, lz));
            if (dx * dx + dy * dy + dz * dz < radius * radius) return true;
          }
        }
      }
    }
    return false;
  }

  /**
   * Computes minimum clear air distance from any point on an aero-hoop perimeter
   * (center + 8 rim stations) to the nearest solid city collider.
   */
  public getRingPerimeterClearance(x: number, y: number, z: number, yaw: number, radius: number): number {
    let minClear = this.signedDistanceToNearest(x, y, z, radius + 12);
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      const lx = Math.cos(a) * radius;
      const ly = Math.sin(a) * radius;
      const wx = x + lx * cosY;
      const wy = y + ly;
      const wz = z - lx * sinY;
      const d = this.signedDistanceToNearest(wx, wy, wz, 14);
      if (d < minClear) minClear = d;
    }
    return minClear;
  }

  /**
   * Tests whether a sphere at (x, y, z) intersects any static city collider OR dynamic airship sphere.
   */
  public isPositionBlocked(
    x: number,
    y: number,
    z: number,
    radius: number,
    dynamicSpheres?: readonly DynamicSphereObstacle[],
    ignoreId?: (id: string) => boolean,
  ): boolean {
    if (this.intersectsSphere(x, y, z, radius, ignoreId)) return true;
    if (dynamicSpheres) {
      for (let i = 0; i < dynamicSpheres.length; i++) {
        const s = dynamicSpheres[i]!;
        const dx = x - s.x;
        const dy = y - s.y;
        const dz = z - s.z;
        const minD = s.radius + radius;
        if (dx * dx + dy * dy + dz * dz < minD * minD) return true;
      }
    }
    return false;
  }

  /**
   * Pure continuous spring-arm distance fraction solver (ZERO 14-point discrete jumps!):
   * Used by the smooth train camera so camera distance contracts/expands smoothly without ever teleporting.
   */
  public resolveContinuousArmFraction(
    anchor: THREE.Vector3,
    desired: THREE.Vector3,
    camRadius = 1.3,
    dynamicSpheres?: readonly DynamicSphereObstacle[],
    ignoreId?: (id: string) => boolean,
  ): number {
    const dx = desired.x - anchor.x;
    const dy = desired.y - anchor.y;
    const dz = desired.z - anchor.z;
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 0.25) return 1.0;

    const steps = Math.max(20, Math.min(48, Math.ceil(dist / 0.55)));
    for (let i = 2; i <= steps; i++) {
      const t = i / steps;
      const px = anchor.x + dx * t;
      const py = anchor.y + dy * t;
      const pz = anchor.z + dz * t;
      if (this.isPositionBlocked(px, py, pz, camRadius, dynamicSpheres, ignoreId)) {
        const margin = Math.min(0.06, 0.8 / Math.max(1, dist));
        return Math.max(0.24, (i - 1) / steps - margin);
      }
    }
    return 1.0;
  }

  /**
   * Swept-sphere spring-arm camera anti-occlusion solver:
   * Marches from anchor (i = 1..steps) -> desiredCamPos against static city colliders
   * AND dynamic cruising airships.
   */
  public resolveCameraSpringArm(
    anchor: THREE.Vector3,
    desired: THREE.Vector3,
    outPos: THREE.Vector3,
    camRadius = 1.45,
    dynamicSpheres?: readonly DynamicSphereObstacle[],
    ignoreId?: (id: string) => boolean,
  ): CameraSpringResult {
    const dx = desired.x - anchor.x;
    const dy = desired.y - anchor.y;
    const dz = desired.z - anchor.z;
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 0.25) {
      outPos.copy(desired);
      return { pulled: false, hitFraction: 1, position: outPos };
    }

    const steps = Math.max(20, Math.min(48, Math.ceil(dist / 0.55)));
    let safeT = 1.0;
    let pulled = false;

    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const px = anchor.x + dx * t;
      const py = anchor.y + dy * t;
      const pz = anchor.z + dz * t;
      if (this.isPositionBlocked(px, py, pz, camRadius, dynamicSpheres, ignoreId)) {
        const margin = Math.min(0.06, 0.75 / Math.max(1, dist));
        safeT = Math.max(0.04, (i - 1) / steps - margin);
        pulled = true;
        break;
      }
    }

    const MIN_SKIFF_CLEAR_DIST = 3.85; // Never crush camera inside our own hero skiff's 3.1m hull/envelope!

    if (pulled) {
      const lift = (1 - safeT) * 1.15;
      outPos.set(anchor.x + dx * safeT, anchor.y + dy * safeT + lift, anchor.z + dz * safeT);
      if (this.isPositionBlocked(outPos.x, outPos.y, outPos.z, camRadius, dynamicSpheres, ignoreId)) {
        outPos.set(anchor.x + dx * safeT, anchor.y + dy * safeT, anchor.z + dz * safeT);
      }
      let backoffT = safeT;
      for (let b = 0; b < 12; b++) {
        if (!this.isPositionBlocked(outPos.x, outPos.y, outPos.z, camRadius * 0.92, dynamicSpheres, ignoreId)) break;
        backoffT = Math.max(0, backoffT - 0.08);
        outPos.set(anchor.x + dx * backoffT, anchor.y + dy * backoffT, anchor.z + dz * backoffT);
      }
      safeT = backoffT;
    } else {
      outPos.copy(desired);
      if (this.isPositionBlocked(outPos.x, outPos.y, outPos.z, camRadius * 0.92, dynamicSpheres, ignoreId)) {
        pulled = true;
        let backoffT = 0.92;
        for (let b = 0; b < 12; b++) {
          outPos.set(anchor.x + dx * backoffT, anchor.y + dy * backoffT, anchor.z + dz * backoffT);
          if (!this.isPositionBlocked(outPos.x, outPos.y, outPos.z, camRadius * 0.92, dynamicSpheres, ignoreId)) break;
          backoffT = Math.max(0, backoffT - 0.08);
        }
        safeT = backoffT;
      }
    }

    const finalDist = Math.hypot(outPos.x - anchor.x, outPos.y - anchor.y, outPos.z - anchor.z);
    if (finalDist < MIN_SKIFF_CLEAR_DIST || this.isPositionBlocked(outPos.x, outPos.y, outPos.z, camRadius * 0.9, dynamicSpheres, ignoreId)) {
      const horizLen = Math.hypot(dx, dz) || 1;
      const bx = dx / horizLen;
      const bz = dz / horizLen;
      const rx = -bz;
      const rz = bx;

      const tryOffsets: ReadonlyArray<readonly [number, number, number]> = [
        [bx * 3.8, 4.8, bz * 3.8],
        [bx * 2.4 + rx * 4.4, 4.4, bz * 2.4 + rz * 4.4],
        [bx * 2.4 - rx * 4.4, 4.4, bz * 2.4 - rz * 4.4],
        [0, 6.0, 0],
        [rx * 5.2, 3.2, rz * 5.2],
        [-rx * 5.2, 3.2, -rz * 5.2],
        [bx * 2.0, 8.2, bz * 2.0],
        [-bx * 4.4, 4.8, -bz * 4.4],
        [rx * 6.4, 6.2, rz * 6.4],
        [-rx * 6.4, 6.2, -rz * 6.4],
        [0, 9.5, 0],
        [bx * 4.5, 9.0, bz * 4.5],
        [-bx * 4.5, 9.0, -bz * 4.5],
        [0, 13.0, 0],
      ];

      let foundClean = false;
      let fallbackBestDist = -Infinity;
      let fallbackX = anchor.x;
      let fallbackY = anchor.y + 9.5;
      let fallbackZ = anchor.z;

      for (const [ox, oy, oz] of tryOffsets) {
        const cx = anchor.x + ox;
        const cy = anchor.y + oy;
        const cz = anchor.z + oz;
        if (this.isPositionBlocked(cx, cy, cz, camRadius * 0.92, dynamicSpheres, ignoreId)) continue;
        const clearD = this.signedDistanceToNearest(cx, cy, cz, 12);
        if (clearD > fallbackBestDist) {
          fallbackBestDist = clearD;
          fallbackX = cx;
          fallbackY = cy;
          fallbackZ = cz;
        }
        let losBlocked = false;
        for (let s = 2; s <= 8; s++) {
          const u = s / 8;
          if (this.isPositionBlocked(anchor.x + ox * u, anchor.y + oy * u, anchor.z + oz * u, 0.85, dynamicSpheres, ignoreId)) {
            losBlocked = true;
            break;
          }
        }
        if (!losBlocked) {
          outPos.set(cx, cy, cz);
          pulled = true;
          foundClean = true;
          break;
        }
      }
      if (!foundClean) {
        outPos.set(fallbackX, fallbackY, fallbackZ);
        pulled = true;
      }
    }

    return { pulled, hitFraction: safeT, position: outPos };
  }

  /**
   * Smooth tangential deflection against dynamic moving spherical obstacles (e.g. cruising cargo airships).
   */
  public resolveDynamicSphereSlide(
    pos: THREE.Vector3,
    vel: THREE.Vector3,
    cx: number,
    cy: number,
    cz: number,
    obstacleRadius: number,
    shipRadius = 2.15,
  ): SlideCollisionResult | null {
    const dx = pos.x - cx;
    const dy = pos.y - cy;
    const dz = pos.z - cz;
    const dist = Math.hypot(dx, dy, dz);
    const minDist = obstacleRadius + shipRadius;
    if (dist >= minDist) return null;

    const nx = dist > 0.001 ? dx / dist : 1;
    const ny = dist > 0.001 ? dy / dist : 0;
    const nz = dist > 0.001 ? dz / dist : 0;
    const pen = minDist - dist;

    pos.x += nx * (pen + 0.04);
    pos.y += ny * (pen + 0.04);
    pos.z += nz * (pen + 0.04);

    const vn = vel.x * nx + vel.y * ny + vel.z * nz;
    const impact = Math.max(0, -vn);
    if (vn < 0) {
      const cushion = Math.min(1.4, impact * 0.16);
      const remove = vn - cushion;
      vel.x -= nx * remove;
      vel.y -= ny * remove;
      vel.z -= nz * remove;
      vel.multiplyScalar(0.94);
    }

    return {
      hit: true,
      contactX: pos.x - nx * shipRadius,
      contactY: pos.y - ny * shipRadius,
      contactZ: pos.z - nz * shipRadius,
      normalX: nx,
      normalY: ny,
      normalZ: nz,
      impactSpeed: impact,
      colliderId: "cargo-airship",
    };
  }

  /**
   * Resolves skiff sphere against all nearby city geometry with 2-iteration smooth
   * tangential deflection — zero wall clipping, zero harsh rebound explosion.
   */
  public resolveSkiffSlide(
    pos: THREE.Vector3,
    vel: THREE.Vector3,
    shipRadius = 1.45,
    ignoreCollider?: (id: string, topY: number) => boolean,
  ): SlideCollisionResult {
    let anyHit = false;
    let strongestImpact = 0;
    let bestContactX = pos.x;
    let bestContactY = pos.y;
    let bestContactZ = pos.z;
    let bestNx = 0;
    let bestNy = 1;
    let bestNz = 0;
    let bestId = "";

    for (let iter = 0; iter < 2; iter++) {
      const stamp = ++this.queryStamp;
      const minCx = Math.floor((pos.x - shipRadius - 1) / CELL_SIZE);
      const maxCx = Math.floor((pos.x + shipRadius + 1) / CELL_SIZE);
      const minCz = Math.floor((pos.z - shipRadius - 1) / CELL_SIZE);
      const maxCz = Math.floor((pos.z + shipRadius + 1) / CELL_SIZE);

      let iterHit = false;

      for (let cx = minCx; cx <= maxCx; cx++) {
        for (let cz = minCz; cz <= maxCz; cz++) {
          const k = cellKey(cx, cz);

          const cList = this.cylGrid.get(k);
          if (cList) {
            for (let i = 0; i < cList.length; i++) {
              const idx = cList[i]!;
              if (this.cylMarks[idx] === stamp) continue;
              this.cylMarks[idx] = stamp;

              const col = this.cylinders[idx]!;
              if (ignoreCollider && ignoreCollider(col.id, col.yMax)) continue;
              if (pos.y < col.yMin - shipRadius || pos.y > col.yMax + shipRadius) continue;

              const dx = pos.x - col.x;
              const dz = pos.z - col.z;
              const dist = Math.hypot(dx, dz);
              const minDist = col.radius + shipRadius;
              if (dist >= minDist) continue;

              const penTop = col.yMax + shipRadius - pos.y;
              const penBot = pos.y - (col.yMin - shipRadius);
              const penRad = minDist - dist;

              let nx = 0;
              let ny = 0;
              let nz = 0;
              let pen = penRad;
              if (pos.y > col.yMax - 0.5 && penTop < penRad && penTop < penBot) {
                ny = 1;
                pen = penTop;
              } else if (pos.y < col.yMin + 0.5 && penBot < penRad) {
                ny = -1;
                pen = penBot;
              } else {
                nx = dist > 0.0001 ? dx / dist : 1;
                nz = dist > 0.0001 ? dz / dist : 0;
                pen = penRad;
              }

              pos.x += nx * (pen + 0.02);
              pos.y += ny * (pen + 0.02);
              pos.z += nz * (pen + 0.02);

              const vn = vel.x * nx + vel.y * ny + vel.z * nz;
              const impact = Math.max(0, -vn);
              if (vn < 0) {
                const cushion = Math.min(1.15, impact * 0.12);
                const remove = vn - cushion;
                vel.x -= nx * remove;
                vel.y -= ny * remove;
                vel.z -= nz * remove;
                vel.multiplyScalar(0.935);
              }

              iterHit = true;
              anyHit = true;
              if (impact >= strongestImpact) {
                strongestImpact = impact;
                bestNx = nx;
                bestNy = ny;
                bestNz = nz;
                bestContactX = pos.x - nx * shipRadius;
                bestContactY = pos.y - ny * shipRadius;
                bestContactZ = pos.z - nz * shipRadius;
                bestId = col.id;
              }
            }
          }

          const bList = this.boxGrid.get(k);
          if (bList) {
            for (let i = 0; i < bList.length; i++) {
              const idx = bList[i]!;
              if (this.boxMarks[idx] === stamp) continue;
              this.boxMarks[idx] = stamp;

              const box = this.boxes[idx]!;
              if (ignoreCollider && ignoreCollider(box.id, box.y + box.hy)) continue;
              const cosY = Math.cos(box.yaw);
              const sinY = Math.sin(box.yaw);
              const rx = pos.x - box.x;
              const ry = pos.y - box.y;
              const rz = pos.z - box.z;
              const lx = rx * cosY - rz * sinY;
              const lz = rx * sinY + rz * cosY;

              const clampedX = Math.max(-box.hx, Math.min(box.hx, lx));
              const clampedY = Math.max(-box.hy, Math.min(box.hy, ry));
              const clampedZ = Math.max(-box.hz, Math.min(box.hz, lz));

              const dx = lx - clampedX;
              const dy = ry - clampedY;
              const dz = lz - clampedZ;
              const distSq = dx * dx + dy * dy + dz * dz;
              if (distSq >= shipRadius * shipRadius) continue;

              let lnx = 0;
              let lny = 0;
              let lnz = 0;
              let pen = 0;

              if (distSq > 1e-6) {
                const dist = Math.sqrt(distSq);
                lnx = dx / dist;
                lny = dy / dist;
                lnz = dz / dist;
                pen = shipRadius - dist;
              } else {
                const px = box.hx + shipRadius - Math.abs(lx);
                const py = box.hy + shipRadius - Math.abs(ry);
                const pz = box.hz + shipRadius - Math.abs(lz);
                if (py <= px && py <= pz) {
                  lny = ry >= 0 ? 1 : -1;
                  pen = py;
                } else if (px <= pz) {
                  lnx = lx >= 0 ? 1 : -1;
                  pen = px;
                } else {
                  lnz = lz >= 0 ? 1 : -1;
                  pen = pz;
                }
              }

              const nx = lnx * cosY + lnz * sinY;
              const ny = lny;
              const nz = -lnx * sinY + lnz * cosY;

              pos.x += nx * (pen + 0.02);
              pos.y += ny * (pen + 0.02);
              pos.z += nz * (pen + 0.02);

              const vn = vel.x * nx + vel.y * ny + vel.z * nz;
              const impact = Math.max(0, -vn);
              if (vn < 0) {
                const cushion = Math.min(1.15, impact * 0.12);
                const remove = vn - cushion;
                vel.x -= nx * remove;
                vel.y -= ny * remove;
                vel.z -= nz * remove;
                vel.multiplyScalar(0.935);
              }

              iterHit = true;
              anyHit = true;
              if (impact >= strongestImpact) {
                strongestImpact = impact;
                bestNx = nx;
                bestNy = ny;
                bestNz = nz;
                bestContactX = pos.x - nx * shipRadius;
                bestContactY = pos.y - ny * shipRadius;
                bestContactZ = pos.z - nz * shipRadius;
                bestId = box.id;
              }
            }
          }
        }
      }

      if (!iterHit) break;
    }

    if (pos.y < -12) {
      pos.y = -12;
      if (vel.y < 0) vel.y = Math.max(1.5, -vel.y * 0.2);
    } else if (pos.y > 118) {
      pos.y = 118;
      if (vel.y > 0) vel.y = Math.min(-1.0, -vel.y * 0.2);
    }
    const radial = Math.hypot(pos.x, pos.z);
    if (radial > 152) {
      const nx = -pos.x / radial;
      const nz = -pos.z / radial;
      pos.x = (pos.x / radial) * 152;
      pos.z = (pos.z / radial) * 152;
      const vn = vel.x * nx + vel.z * nz;
      if (vn < 0) {
        vel.x -= nx * vn * 1.1;
        vel.z -= nz * vn * 1.1;
      }
    }

    return {
      hit: anyHit,
      contactX: bestContactX,
      contactY: bestContactY,
      contactZ: bestContactZ,
      normalX: bestNx,
      normalY: bestNy,
      normalZ: bestNz,
      impactSpeed: strongestImpact,
      colliderId: bestId,
    };
  }
}
