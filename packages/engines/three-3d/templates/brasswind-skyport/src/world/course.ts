import * as THREE from "three";
import { glow, PALETTE, paint, PI, TAU, type WorldBuilder } from "../scene/builder.ts";
import type { SkyportFxOverlay } from "../scene/fx.ts";
import type { GearRingDef, PierDef, ThermalDef } from "../types.ts";

export interface CourseEvents {
  ringPassed: boolean;
  thermalActive: boolean;
}

/**
 * 12 Slender Burnished-Brass Wind-Vane Slipstream Aero-Hoops (cleanly decoupled from
 * heavy mounted architectural clockwork!) + 5 Gossamer Golden Thermal Updrafts
 * + Translucent Active Delivery Pier Light Beacon.
 */
export class SkyportCourse {
  public readonly rings: GearRingDef[];
  public readonly thermals: ThermalDef[];
  public activePier: PierDef;
  private beaconHighlight = 0;

  constructor(b: WorldBuilder, piers: readonly PierDef[], fx: SkyportFxOverlay) {
    this.activePier = piers[1] ?? piers[0]!;

    // 12 Graceful navigable aero-hoops placed along scenic flight lines
    // Note: Ring 0 is placed just PAST the Grand Sun-Arch at z = -22 so the Sun-Arch opening stays majestically clear!
    this.rings = [
      { id: 0, x: 0, y: 14.0, z: -22, yaw: 0, pitch: 0, radius: 6.4, spinSpeed: 0.55, cooldown: 0, flash: 0 },
      { id: 1, x: -24, y: 20.5, z: -26, yaw: 0.72, pitch: 0.08, radius: 6.2, spinSpeed: -0.62, cooldown: 0, flash: 0 },
      { id: 2, x: -50, y: 39, z: -20, yaw: 1.25, pitch: 0.05, radius: 6.2, spinSpeed: 0.58, cooldown: 0, flash: 0 },
      { id: 3, x: -20, y: 34, z: -56, yaw: 1.55, pitch: 0, radius: 6.2, spinSpeed: -0.6, cooldown: 0, flash: 0 },
      { id: 4, x: 18, y: 30, z: -48, yaw: 1.35, pitch: -0.05, radius: 6.2, spinSpeed: 0.64, cooldown: 0, flash: 0 },
      { id: 5, x: 50, y: 20, z: -16, yaw: 0.15, pitch: -0.1, radius: 6.2, spinSpeed: -0.58, cooldown: 0, flash: 0 },
      { id: 6, x: 28, y: 13.5, z: 8, yaw: 0.48, pitch: 0, radius: 6.2, spinSpeed: 0.65, cooldown: 0, flash: 0 },
      { id: 7, x: 22, y: 11, z: 38, yaw: 1.1, pitch: 0, radius: 6.2, spinSpeed: -0.56, cooldown: 0, flash: 0 },
      { id: 8, x: -8, y: 12.5, z: 45, yaw: 1.52, pitch: 0.04, radius: 6.2, spinSpeed: 0.6, cooldown: 0, flash: 0 },
      { id: 9, x: -42, y: 19, z: 16, yaw: 0.3, pitch: 0.06, radius: 6.2, spinSpeed: -0.62, cooldown: 0, flash: 0 },
      { id: 10, x: -6, y: 35, z: 4, yaw: -0.45, pitch: 0, radius: 6.4, spinSpeed: 0.52, cooldown: 0, flash: 0 },
      { id: 11, x: 12, y: 25, z: -28, yaw: -0.78, pitch: 0, radius: 6.2, spinSpeed: -0.58, cooldown: 0, flash: 0 },
    ];

    this.thermals = [
      { id: 0, x: 23, yMin: -8, yMax: 34, z: 16, radius: 8.2, lift: 19 },
      { id: 1, x: -34, yMin: -4, yMax: 46, z: -14, radius: 8.2, lift: 21 },
      { id: 2, x: -24, yMin: -6, yMax: 36, z: 44, radius: 8.2, lift: 19 },
      { id: 3, x: 35, yMin: 0, yMax: 44, z: -24, radius: 8.2, lift: 20 },
      { id: 4, x: 30, yMin: -8, yMax: 32, z: 44, radius: 8.2, lift: 18 },
    ];

    this.buildSlenderAeroHoops(b);
    this.buildActivePierRings(b);
    fx.addThermals(this.thermals);
    fx.setBeaconPier(this.activePier, 0);
  }

  private buildSlenderAeroHoops(b: WorldBuilder): void {
    b.district = 0;
    for (const ring of this.rings) {
      b.at(
        ring.x,
        ring.y,
        ring.z,
        () => {
          // Slender double burnished-brass wind-vane aero-hoop (airy, refined, zero clunky floating gears!)
          b.joint(
            (o, t) => {
              o.rotation.z = t * ring.spinSpeed + ring.id * 0.6;
              o.scale.setScalar(1 + ring.flash * 0.14);
            },
            () => {
              const r = ring.radius;
              b.tor(0, 0, 0.24, r, 0.15, PALETTE.brass, 0, 0, 36);
              b.tor(0, 0, -0.24, r, 0.15, PALETTE.bronze, 0, 0, 36);
              // 4 sculpted brass wind-vane fins & warm amber guide gems around the slender rim
              b.loop(4, (_i, u) => {
                const a = u * TAU;
                b.at(
                  Math.cos(a) * r,
                  Math.sin(a) * r,
                  0,
                  () => {
                    b.box(0.55, 0, 0, 1.15, 0.28, 0.62, PALETTE.terracotta);
                    b.box(0.32, 0, 0, 0.72, 0.14, 0.72, PALETTE.brass);
                    b.oval(-0.18, 0, 0, 0.24, 0.24, 0.34, glow(PALETTE.amber, 0.95), 8);
                  },
                  0,
                  0,
                  a,
                );
              });
              // Delicate brass cardinal filigree struts linking front & rear rings
              b.loop(8, (_i, u) => {
                const a = u * TAU + PI / 8;
                b.cyl(Math.cos(a) * r, Math.sin(a) * r, 0, 0.065, 0.52, PALETTE.brass, 6, 1, PI * 0.5);
              });
            },
          );

          // Fine luminous inner slipstream thread (soft gold energy ring)
          b.joint(
            (o, t) => {
              const ready = ring.cooldown <= 0 ? 1 : 0.22;
              const pulse = 0.97 + 0.03 * Math.sin(t * 4.5 + ring.id);
              const s = (pulse + ring.flash * 0.22) * ready;
              o.rotation.z = -t * ring.spinSpeed * 1.3;
              o.scale.set(s, s, 1);
            },
            () => {
              b.tor(0, 0, 0, ring.radius * 0.92, 0.075, glow(PALETTE.warmGlow, 0.85), 0, 0, 32);
            },
          );
        },
        ring.yaw,
        ring.pitch,
      );
    }
  }

  private buildActivePierRings(b: WorldBuilder): void {
    b.district = 0;
    // Sleek brass & vermilion pier landing ring hovering gracefully above the active Delivery Pier
    b.joint(
      (o, t) => {
        o.position.set(this.activePier.x, this.activePier.y + 3.2, this.activePier.z);
        o.rotation.y = t * 0.95;
      },
      () => {
        b.tor(0, 0, 0, 6.4, 0.16, glow(PALETTE.vermilion, 0.95), PI * 0.5, 0, 32);
      },
    );

    b.joint(
      (o, t) => {
        const pulse = 1 + 0.06 * Math.sin(t * 5.0) + this.beaconHighlight * 0.14;
        o.position.set(this.activePier.x, this.activePier.y + 8.4 + Math.sin(t * 2.5) * 0.85, this.activePier.z);
        o.rotation.y = -t * 1.25;
        o.scale.set(pulse, 1, pulse);
      },
      () => {
        b.tor(0, 0, 0, 8.0, 0.13, glow(PALETTE.gold, 0.9), PI * 0.5, 0, 32);
        b.loop(4, (_i, u) => {
          const a = u * TAU;
          b.at(Math.sin(a) * 8.0, 1.1, Math.cos(a) * 8.0, () => {
            b.cyl(0, 0, 0, 0.42, 1.25, paint(PALETTE.brass, 0, 1, 1, 0.55), 4, 0.02, PI);
          });
        });
      },
    );
  }

  public setActivePier(pier: PierDef, fx: SkyportFxOverlay): void {
    this.activePier = pier;
    fx.setBeaconPier(pier, this.beaconHighlight);
  }

  public reset(): void {
    for (const r of this.rings) {
      r.cooldown = 0;
      r.flash = 0;
    }
    this.beaconHighlight = 0;
  }

  public update(
    dt: number,
    skiffX: number,
    skiffY: number,
    skiffZ: number,
    inDropZone: boolean,
    fx: SkyportFxOverlay,
  ): CourseEvents {
    let ringPassed = false;
    let thermalActive = false;

    this.beaconHighlight = THREE.MathUtils.lerp(this.beaconHighlight, inDropZone ? 1 : 0, 1 - Math.exp(-8 * dt));
    fx.setBeaconPier(this.activePier, this.beaconHighlight);

    for (const ring of this.rings) {
      if (ring.cooldown > 0) ring.cooldown = Math.max(0, ring.cooldown - dt);
      if (ring.flash > 0) ring.flash = Math.max(0, ring.flash - dt * 2.2);

      if (ring.cooldown <= 0) {
        const dx = skiffX - ring.x;
        const dy = skiffY - ring.y;
        const dz = skiffZ - ring.z;
        const cy = Math.cos(-ring.yaw);
        const sy = Math.sin(-ring.yaw);
        const lx = dx * cy - dz * sy;
        const lz = dx * sy + dz * cy;
        const radial = Math.hypot(lx, dy);
        if (radial < ring.radius * 1.0 && Math.abs(lz) < 3.8) {
          ring.cooldown = 5.5;
          ring.flash = 1.0;
          ringPassed = true;
        }
      }
    }

    for (const th of this.thermals) {
      const horiz = Math.hypot(skiffX - th.x, skiffZ - th.z);
      if (horiz < th.radius && skiffY >= th.yMin && skiffY <= th.yMax) {
        thermalActive = true;
      }
    }

    return { ringPassed, thermalActive };
  }
}
