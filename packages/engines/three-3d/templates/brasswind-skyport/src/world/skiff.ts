import * as THREE from "three";
import { glow, PALETTE, paint, PI, TAU, type WorldBuilder } from "../scene/builder.ts";
import type { SkyportFxOverlay } from "../scene/fx.ts";
import type { PierDef, RunState } from "../types.ts";
import { metal, plates, timber } from "./architecture.ts";

interface ActiveParcel {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  targetPierIndex: number;
  targetX: number;
  targetY: number;
  targetZ: number;
  age: number;
}

/**
 * Hero Articulated Brass Sky-Skiff ("The Zephyr Courier"):
 * - Tapered ribbed quilted ivory/vermilion/verdigris mini-dirigible envelope with brass longitudinal spine ribs & rigging net
 * - Twin gleaming copper-brass stern steam exhaust thrusters + slender swept vermilion-and-brass tail rudders
 * - Twin outboard spinning brass propellers + articulated banking wing-flaps + swaying suspended express mail-crate sling
 * - Zero chunky floating arrow over the skiff; contrails & fireworks routed cleanly to outline-free SkyportFxOverlay!
 */
export class SkySkiffRig {
  public readonly position = new THREE.Vector3(0, 12.5, 28);
  public readonly forward = new THREE.Vector3(0, 0, -1);

  private yaw = 0;
  private pitch = 0;
  private bank = 0;
  private propAngle = 0;
  private steerVisual = 0;
  private throttleVisual = 0.5;
  private boostVisual = 0;
  private slingSwing = 0;
  private parcelLoaded = 1;

  private readonly parcel: ActiveParcel = {
    active: false,
    x: 0,
    y: -100,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    targetPierIndex: 0,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    age: 0,
  };

  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, "YXZ");
  private readonly tmpLeftWing = new THREE.Vector3();
  private readonly tmpRightWing = new THREE.Vector3();
  private readonly tmpRightVec = new THREE.Vector3();

  constructor(b: WorldBuilder) {
    this.buildSkiffMesh(b);
    this.buildParachuteParcel(b);
  }

  private buildSkiffMesh(b: WorldBuilder): void {
    b.district = 0;
    b.joint(
      (o) => {
        o.position.copy(this.position);
        o.rotation.order = "YXZ";
        o.rotation.set(this.pitch, this.yaw, this.bank);
      },
      () => {
        // 1. Sleek Tapered Ribbed Dirigible Envelope (narrow elegant stern taper, brass spine ribs & bronze rigging net!)
        const envY = 1.48;
        const envProfile: ReadonlyArray<readonly [number, number]> = [
          [2.52, 0.06],
          [2.16, 0.28],
          [1.62, 0.58],
          [0.92, 0.80],
          [0.05, 0.88],
          [-0.82, 0.82],
          [-1.58, 0.62],
          [-2.14, 0.34],
          [-2.42, 0.08],
        ];
        for (let i = 0; i < envProfile.length - 1; i++) {
          const [z0, r0] = envProfile[i]!;
          const [z1, r1] = envProfile[i + 1]!;
          const col = i === 0 || i === 1 || i === 6 ? PALETTE.terracotta : i === 3 ? PALETTE.verdigris : PALETTE.cream;
          b.cyl(0, envY, (z0 + z1) * 0.5, r0, Math.abs(z1 - z0) + 0.02, paint(col, 22, 6, 1), 20, r1 / r0, PI * 0.5);
          if (i > 0 && i < envProfile.length - 2) {
            b.tor(0, envY, z0, r0 + 0.015, 0.028, PALETTE.brass, 0, 0, 20);
          }
        }
        // Polished brass bow spinner & tapered copper stern cap finial (zero blunt pale disc!)
        b.cyl(0, envY, -2.56, 0.12, 0.36, PALETTE.brass, 10, 0.08, -PI * 0.5);
        b.cyl(0, envY, 2.66, 0.1, 0.34, PALETTE.copper, 10, 0.1, PI * 0.5);

        // 6 Longitudinal Riveted Brass Spine Ribs wrapping the envelope from nose to stern!
        b.loop(6, (_i, u) => {
          const a = u * TAU;
          const rx = Math.sin(a);
          const ry = Math.cos(a);
          b.beam([rx * 0.36, envY + ry * 0.36, -2.0], [rx * 0.88, envY + ry * 0.88, 0.0], 0.028, PALETTE.brass);
          b.beam([rx * 0.88, envY + ry * 0.88, 0.0], [rx * 0.32, envY + ry * 0.32, 2.08], 0.028, PALETTE.brass);
        });

        // Slender Swept Copper-and-Vermilion Tail Fins & Rudders + Braided Rigging Cables
        b.box(0, envY + 0.58, 1.98, 0.06, 0.72, 1.05, PALETTE.terracotta, -0.26);
        b.box(0, envY + 0.58, 1.98, 0.08, 0.1, 1.08, PALETTE.brass, -0.26);
        b.box(0, envY - 0.44, 2.02, 0.055, 0.42, 0.82, PALETTE.bronze, 0.22);
        for (const s of [-1, 1]) {
          b.box(s * 0.62, envY, 1.98, 0.86, 0.055, 0.92, PALETTE.terracotta, 0, s * 0.28);
          b.box(s * 0.62, envY, 1.56, 0.88, 0.075, 0.09, PALETTE.brass, 0, s * 0.28);
          // Crossed bronze suspension rigging net down to boat-gondola
          b.beam([s * 0.62, envY - 0.52, -0.78], [s * 0.48, 0.34, -0.68], 0.028, PALETTE.bronze);
          b.beam([s * 0.62, envY - 0.52, 0.75], [s * 0.48, 0.34, 0.65], 0.028, PALETTE.bronze);
          b.beam([s * 0.62, envY - 0.52, -0.78], [s * 0.5, 0.34, 0.65], 0.018, PALETTE.rail);
          b.beam([s * 0.62, envY - 0.52, 0.75], [s * 0.5, 0.34, -0.68], 0.018, PALETTE.rail);
          b.beam([s * 0.68, envY - 0.44, 0], [s * 0.54, 0.32, 0], 0.036, PALETTE.brass);
        }

        // 2. Handcrafted Mahogany & Riveted-Brass Gondola Boat Hull
        b.oval(0, 0.02, -0.1, 0.64, 0.42, 1.98, timber(PALETTE.mahogany, 4, 2), 16);
        b.box(0, 0.32, -0.05, 1.14, 0.18, 2.42, metal(PALETTE.brass, 3));
        b.box(0, 0.56, 0.08, 0.94, 0.46, 1.42, plates(PALETTE.cream, 2, 1));
        b.box(0, 0.82, 0.1, 1.04, 0.1, 1.54, PALETTE.terracotta);
        b.box(0, 0.6, -0.7, 0.88, 0.36, 0.08, glow(PALETTE.aqua, 0.32), -0.35);
        for (const s of [-1, 1]) {
          b.disc(s * 0.5, 0.56, -0.26, 0.13, 0.08, glow(PALETTE.warmGlow, 0.88), 10);
          b.disc(s * 0.5, 0.56, 0.26, 0.13, 0.08, glow(PALETTE.warmGlow, 0.88), 10);
          b.tor(s * 0.52, 0.56, -0.26, 0.13, 0.025, PALETTE.brass, 0, PI * 0.5, 10);
          b.tor(s * 0.52, 0.56, 0.26, 0.13, 0.025, PALETTE.brass, 0, PI * 0.5, 10);
          b.oval(s * 0.58, 0.22, -1.58, 0.11, 0.11, 0.14, paint(PALETTE.white, 37, 2, 1, 0), 8);
        }
        b.cyl(0, 0.18, -2.08, 0.14, 0.94, metal(PALETTE.copper), 10, 0.2, -PI * 0.5);
        b.oval(0, 0.18, -2.58, 0.16, 0.16, 0.22, PALETTE.gold, 8);

        // 3. Twin Articulated Canvas Wings, Ailerons & Spinning Brass Propellers
        for (const side of [-1, 1]) {
          b.box(side * 1.42, 0.24, -0.1, 1.88, 0.09, 0.86, paint(PALETTE.cream, 22, 3, 1), 0, -side * 0.08, side * 0.06);
          b.box(side * 1.42, 0.24, -0.51, 1.92, 0.11, 0.11, PALETTE.brass, 0, -side * 0.08, side * 0.06);
          b.box(side * 2.34, 0.34, -0.04, 0.1, 0.34, 0.9, PALETTE.terracotta, 0, -side * 0.08);

          b.at(side * 1.5, 0.22, 0.35, () => {
            b.joint(
              (o) => {
                o.rotation.x = side * this.steerVisual * 0.44 - this.pitch * 0.25;
              },
              () => {
                b.box(0, 0, 0.16, 1.44, 0.065, 0.34, PALETTE.terracotta);
              },
            );
          });

          b.at(side * 1.58, 0.12, -0.46, () => {
            b.cyl(0, 0, 0.18, 0.24, 0.84, metal(PALETTE.bronze), 12, 0.82, PI * 0.5);
            b.tor(0, 0, -0.22, 0.22, 0.04, PALETTE.brass, 0, 0, 14);
            b.at(0, 0, -0.32, () => {
              b.joint(
                (o) => {
                  o.rotation.z = side * this.propAngle;
                },
                () => {
                  b.oval(0, 0, -0.05, 0.14, 0.14, 0.2, PALETTE.brass, 8);
                  for (let k = 0; k < 3; k++) {
                    b.at(
                      0,
                      0,
                      0,
                      () => {
                        b.oval(0, 0.48, 0, 0.11, 0.48, 0.04, PALETTE.gold, 8);
                        b.box(0, 0.22, 0, 0.07, 0.34, 0.05, PALETTE.bronze);
                      },
                      0,
                      0,
                      (k * TAU) / 3,
                    );
                  }
                },
              );
            });
          });
        }

        // 4. Twin Gleaming Copper-and-Brass Stern Steam Exhaust Thrusters!
        for (const s of [-1, 1]) {
          b.cyl(s * 0.36, 0.16, 1.58, 0.22, 0.72, metal(PALETTE.copper), 12, 0.76, PI * 0.5);
          b.tor(s * 0.36, 0.16, 1.94, 0.19, 0.048, PALETTE.brass, 0, 0, 14);
          b.at(s * 0.36, 0.16, 2.0, () => {
            b.joint(
              (o, t) => {
                const pulse = 0.88 + 0.16 * Math.sin(t * 28 + s);
                const len = (0.58 + this.throttleVisual * 0.35 + this.boostVisual * 0.95) * pulse;
                o.scale.set(0.75 + this.boostVisual * 0.32, 0.75 + this.boostVisual * 0.32, len);
              },
              () => {
                b.oval(0, 0, 0.22, 0.16, 0.16, 0.38, glow(PALETTE.amber, 1.15), 8);
                b.oval(0, 0, 0.42, 0.1, 0.1, 0.3, glow(PALETTE.hotGlow, 1.35), 8);
              },
            );
          });
        }

        // 5. Long Flowing Swallowtail Courier Pennant Streaming off the Tail Mast
        b.at(0, envY + 0.92, 2.1, () => {
          b.cyl(0, -0.08, 0, 0.036, 0.72, PALETTE.brass, 6);
          b.instance(
            b.pennantGeom(),
            b.matrix(0, 0.2, 0.04, 0, -PI * 0.5, 0),
            2.15,
            0.52,
            1,
            paint(PALETTE.white, 36, 1, 1, -3),
          );
        });

        // 6. Swaying Suspended Express Mail-Crate Sling
        b.at(0, -0.34, -0.05, () => {
          b.joint(
            (o) => {
              o.rotation.z = this.slingSwing;
              o.rotation.x = -this.pitch * 0.45;
              o.scale.setScalar(Math.max(0.001, this.parcelLoaded));
            },
            () => {
              for (const sx of [-0.32, 0.32]) {
                for (const sz of [-0.32, 0.32]) {
                  b.beam([sx * 0.7, 0, sz * 0.7], [sx, -0.58, sz], 0.022, PALETTE.rail);
                }
              }
              b.box(0, -0.82, 0, 0.78, 0.62, 0.78, paint(PALETTE.white, 34, 1, 1));
            },
          );
        });
      },
    );
  }

  private buildParachuteParcel(b: WorldBuilder): void {
    b.joint(
      (o, t) => {
        if (!this.parcel.active) {
          o.scale.setScalar(0.0001);
          return;
        }
        const sway = Math.sin(t * 5.2) * 0.18;
        o.position.set(this.parcel.x, this.parcel.y, this.parcel.z);
        o.rotation.set(sway * 0.5, t * 0.6, sway);
        o.scale.setScalar(1.45);
      },
      () => {
        b.box(0, 0, 0, 1.05, 0.85, 1.05, paint(PALETTE.white, 34, 1, 1));
        for (const sx of [-1, 1]) {
          for (const sz of [-1, 1]) {
            b.beam([sx * 0.44, 0.42, sz * 0.44], [sx * 1.35, 2.5, sz * 1.35], 0.032, PALETTE.cream);
          }
        }
        b.oval(0, 2.7, 0, 2.1, 1.12, 2.1, paint(PALETTE.white, 21, 3, 1), 16);
        b.tor(0, 2.45, 0, 2.06, 0.075, PALETTE.brass, PI * 0.5, 0, 20);
      },
    );
  }

  public getOrientationQuat(out = new THREE.Quaternion()): THREE.Quaternion {
    this.tmpEuler.set(this.pitch, this.yaw, this.bank, "YXZ");
    return out.setFromEuler(this.tmpEuler);
  }

  public launchParcel(state: RunState, targetPier: PierDef): boolean {
    if (this.parcel.active || state.parcelReload > 0) return false;
    this.parcel.active = true;
    this.parcel.x = state.skiffX;
    this.parcel.y = state.skiffY - 1.2;
    this.parcel.z = state.skiffZ;
    this.parcel.vx = state.vx * 0.35;
    this.parcel.vy = -4.5;
    this.parcel.vz = state.vz * 0.35;
    this.parcel.targetPierIndex = state.activePierIndex;
    this.parcel.targetX = targetPier.x;
    this.parcel.targetY = targetPier.y + 0.6;
    this.parcel.targetZ = targetPier.z;
    this.parcel.age = 0;
    state.parcelReload = 0.48;
    return true;
  }

  public resetVisuals(fx: SkyportFxOverlay): void {
    this.parcel.active = false;
    fx.resetContrails();
    fx.clearFireworks();
  }

  public applyPresentationPose(x: number, y: number, z: number, yaw: number, pitch: number, bank: number): void {
    this.position.set(x, y, z);
    this.yaw = yaw;
    this.pitch = pitch;
    this.bank = bank;
    this.forward.set(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)).normalize();
  }

  public update(
    dt: number,
    state: RunState,
    steerInput: number,
    fx: SkyportFxOverlay,
    onParcelDelivered: (pierIndex: number) => void,
    keepShowcaseTrails = false,
  ): void {
    this.position.set(state.skiffX, state.skiffY, state.skiffZ);
    this.yaw = state.yaw;
    this.pitch = state.pitch;
    this.bank = state.bank;

    this.forward.set(-Math.sin(this.yaw) * Math.cos(this.pitch), Math.sin(this.pitch), -Math.cos(this.yaw) * Math.cos(this.pitch)).normalize();

    const throttleNorm = Math.min(1.5, state.speed / 24);
    this.throttleVisual = THREE.MathUtils.lerp(this.throttleVisual, throttleNorm, 1 - Math.exp(-8 * dt));
    this.boostVisual = THREE.MathUtils.lerp(this.boostVisual, state.isBoosting ? 1 : 0, 1 - Math.exp(-10 * dt));
    this.steerVisual = THREE.MathUtils.lerp(this.steerVisual, steerInput, 1 - Math.exp(-12 * dt));
    this.propAngle += dt * (14 + throttleNorm * 16 + this.boostVisual * 22);
    this.slingSwing = THREE.MathUtils.lerp(this.slingSwing, -state.bank * 0.72 + Math.sin(state.worldTime * 3.1) * 0.05, 1 - Math.exp(-7 * dt));
    this.parcelLoaded = state.parcelReload > 0 ? Math.max(0.001, 1 - state.parcelReload / 0.48) : 1;

    if (!keepShowcaseTrails) {
      this.tmpEuler.set(this.pitch, this.yaw, this.bank, "YXZ");
      this.tmpQuat.setFromEuler(this.tmpEuler);
      this.tmpMat.makeRotationFromQuaternion(this.tmpQuat).setPosition(this.position);
      this.tmpLeftWing.set(-2.34, 0.34, 0.36).applyMatrix4(this.tmpMat);
      this.tmpRightWing.set(2.34, 0.34, 0.36).applyMatrix4(this.tmpMat);
      this.tmpRightVec.set(1, 0, 0).applyQuaternion(this.tmpQuat).normalize();
      const boostMix = Math.min(1, this.boostVisual + Math.max(0, state.combo - 1) * 0.16);
      fx.updateContrails(dt, state.phase === "playing", this.tmpLeftWing, this.tmpRightWing, this.tmpRightVec, boostMix);
    }

    if (this.parcel.active) {
      this.parcel.age += dt;
      const pull = 1 - Math.exp(-3.4 * dt);
      this.parcel.x = THREE.MathUtils.lerp(this.parcel.x + this.parcel.vx * dt, this.parcel.targetX, pull);
      this.parcel.z = THREE.MathUtils.lerp(this.parcel.z + this.parcel.vz * dt, this.parcel.targetZ, pull);
      this.parcel.vx *= Math.exp(-2.8 * dt);
      this.parcel.vz *= Math.exp(-2.8 * dt);
      this.parcel.vy = Math.max(-18, this.parcel.vy - 15 * dt);
      this.parcel.y += this.parcel.vy * dt;

      if (this.parcel.y <= this.parcel.targetY || this.parcel.age > 1.85) {
        this.parcel.active = false;
        fx.triggerFireworks(this.parcel.targetX, this.parcel.targetY, this.parcel.targetZ);
        onParcelDelivered(this.parcel.targetPierIndex);
      }
    }
  }
}
