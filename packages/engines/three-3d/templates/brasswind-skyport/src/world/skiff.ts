import * as THREE from "three";
import { glow, PALETTE, paint, PI, TAU, type WorldBuilder } from "../scene/builder.ts";
import type { SkyportFxOverlay } from "../scene/fx.ts";
import type { RunState } from "../types.ts";
import { metal, plates, timber } from "./architecture.ts";

/**
 * 3A Handcrafted Hero Articulated Brass Sky-Skiff ("The Brasswind Express"):
 * - 12-station streamlined stitched-fabric envelope with 8 longitudinal riveted brass ribs & bronze frames
 * - Dynamically deflecting vertical tail rudder (steer) + horizontal tail elevator (vertical climb/descent)
 * - Twin counter-rotating outboard brass propellers + banking wing ailerons
 * - Warm brass-mullioned transparent-look cockpit glass with illuminated instrument console & aviator silhouette
 * - Sleek brass ventral stabilizer keel & navigation lantern (ultra-clean Miyazaki free-flight sightseeing craft!)
 */
export class SkySkiffRig {
  public readonly position = new THREE.Vector3(0, 28.0, 22.0);
  public readonly forward = new THREE.Vector3(0, 0, -1);

  private yaw = 0;
  private pitch = 0;
  private bank = 0;
  private propAngle = 0;
  private steerVisual = 0;
  private climbVisual = 0;
  private throttleVisual = 0;
  private boostVisual = 0;
  private exhaustSparkTimer = 0;

  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, "YXZ");
  private readonly tmpLeftWing = new THREE.Vector3();
  private readonly tmpRightWing = new THREE.Vector3();
  private readonly tmpRightVec = new THREE.Vector3();
  private readonly tmpExhaustPos = new THREE.Vector3();
  private readonly tmpBackDir = new THREE.Vector3();

  constructor(b: WorldBuilder) {
    this.buildSkiffMesh(b);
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
        // 1. Sleek 12-Station Streamlined Stitched-Canvas Dirigible Envelope with Brass Spine Ribs!
        const envY = 1.52;
        const envProfile: ReadonlyArray<readonly [number, number]> = [
          [2.72, 0.05],
          [2.4, 0.24],
          [1.95, 0.5],
          [1.38, 0.72],
          [0.72, 0.85],
          [0.02, 0.90],
          [-0.68, 0.86],
          [-1.34, 0.74],
          [-1.92, 0.54],
          [-2.38, 0.28],
          [-2.66, 0.07],
        ];
        for (let i = 0; i < envProfile.length - 1; i++) {
          const [z0, r0] = envProfile[i]!;
          const [z1, r1] = envProfile[i + 1]!;
          const col =
            i === 1 || i === 2 || i === 8
              ? PALETTE.terracotta
              : i === 4 || i === 5
                ? PALETTE.verdigris
                : PALETTE.cream;
          b.cyl(0, envY, (z0 + z1) * 0.5, r0, Math.abs(z1 - z0) + 0.022, paint(col, 22, 8, 1), 24, r1 / r0, PI * 0.5);
          if (i > 0 && i < envProfile.length - 2) {
            b.tor(0, envY, z0, r0 + 0.014, i % 3 === 0 ? 0.032 : 0.02, PALETTE.brass, 0, 0, 24);
          }
        }
        // Polished brass bow spinner & tapered copper stern cone finial
        b.cyl(0, envY, -2.82, 0.12, 0.42, PALETTE.brass, 12, 0.06, -PI * 0.5);
        b.cyl(0, envY, 2.88, 0.1, 0.38, PALETTE.copper, 12, 0.08, PI * 0.5);

        // 8 Longitudinal Riveted Brass Spine Ribs tracing the streamlined profile!
        b.loop(8, (_i, u) => {
          const a = u * TAU;
          const rx = Math.sin(a);
          const ry = Math.cos(a);
          b.beam([rx * 0.28, envY + ry * 0.28, -2.35], [rx * 0.76, envY + ry * 0.76, -1.2], 0.024, PALETTE.brass);
          b.beam([rx * 0.76, envY + ry * 0.76, -1.2], [rx * 0.91, envY + ry * 0.91, 0.02], 0.026, PALETTE.brass);
          b.beam([rx * 0.91, envY + ry * 0.91, 0.02], [rx * 0.74, envY + ry * 0.74, 1.35], 0.026, PALETTE.brass);
          b.beam([rx * 0.74, envY + ry * 0.74, 1.35], [rx * 0.25, envY + ry * 0.25, 2.38], 0.024, PALETTE.brass);
        });

        // Fixed tail stabilizer fins + ANIMATED Articulated Vertical Rudder & Horizontal Elevators!
        b.box(0, envY + 0.54, 1.92, 0.06, 0.64, 0.74, PALETTE.terracotta, -0.24);
        b.box(0, envY + 0.54, 1.92, 0.08, 0.09, 0.78, PALETTE.brass, -0.24);
        b.box(0, envY - 0.44, 2.02, 0.055, 0.42, 0.8, PALETTE.bronze, 0.22);

        // Animated Vertical Rudder Flap (swings with A/D & mouse steering!)
        b.at(0, envY + 0.56, 2.28, () => {
          b.joint(
            (o) => {
              o.rotation.y = this.steerVisual * 0.52;
            },
            () => {
              b.box(0, 0, 0.24, 0.055, 0.68, 0.48, PALETTE.cream);
              b.box(0, 0, 0.02, 0.08, 0.7, 0.08, PALETTE.brass);
            },
          );
        });

        for (const s of [-1, 1]) {
          b.box(s * 0.58, envY, 1.92, 0.76, 0.055, 0.64, PALETTE.terracotta, 0, s * 0.24);
          b.box(s * 0.58, envY, 1.62, 0.78, 0.072, 0.085, PALETTE.brass, 0, s * 0.24);

          // Animated Horizontal Tail Elevator Flaps (tilt dynamically with Space/E climb & Q/C descent!)
          b.at(s * 0.6, envY, 2.24, () => {
            b.joint(
              (o) => {
                o.rotation.x = -this.climbVisual * 0.44;
              },
              () => {
                b.box(0, 0, 0.2, 0.72, 0.05, 0.4, PALETTE.cream);
                b.box(0, 0, 0.02, 0.74, 0.068, 0.075, PALETTE.brass);
              },
            );
          });

          // Crossed bronze suspension rigging cradle connecting envelope to gondola
          b.beam([s * 0.64, envY - 0.52, -0.86], [s * 0.48, 0.34, -0.72], 0.028, PALETTE.bronze);
          b.beam([s * 0.64, envY - 0.52, 0.82], [s * 0.48, 0.34, 0.68], 0.028, PALETTE.bronze);
          b.beam([s * 0.64, envY - 0.52, -0.86], [s * 0.5, 0.34, 0.68], 0.018, PALETTE.rail);
          b.beam([s * 0.64, envY - 0.52, 0.82], [s * 0.5, 0.34, -0.72], 0.018, PALETTE.rail);
          b.beam([s * 0.7, envY - 0.44, 0], [s * 0.54, 0.32, 0], 0.036, PALETTE.brass);
        }

        // 2. Handcrafted Mahogany & Riveted-Brass Gondola Boat Hull + Warm Glass Cockpit!
        b.oval(0, 0.02, -0.1, 0.65, 0.42, 2.08, timber(PALETTE.mahogany, 4, 2), 16);
        b.box(0, 0.32, -0.05, 1.16, 0.18, 2.52, metal(PALETTE.brass, 3));
        b.box(0, 0.56, 0.26, 0.94, 0.46, 1.14, plates(PALETTE.cream, 2, 1));
        b.box(0, 0.82, 0.28, 1.04, 0.1, 1.24, PALETTE.terracotta);

        // Warm Glass-Framed Forward Cockpit Canopy + Illuminated Brass Console + Aviator Silhouette
        b.box(0, 0.52, -0.68, 0.86, 0.36, 0.72, glow(PALETTE.aqua, 0.34));
        b.box(0, 0.6, -1.04, 0.84, 0.34, 0.07, glow(PALETTE.warmGlow, 0.42), -0.38);
        // Brass cockpit canopy frame mullions
        for (const mx of [-0.43, 0, 0.43]) {
          b.beam([mx, 0.38, -1.06], [mx * 0.92, 0.78, -0.34], 0.03, PALETTE.brass);
        }
        b.box(0, 0.78, -0.66, 0.88, 0.06, 0.68, PALETTE.bronze);
        // Tiny pilot leather cap, brass goggles & warm instrument glow inside cockpit
        b.oval(0, 0.56, -0.56, 0.15, 0.17, 0.15, PALETTE.bronze, 8);
        b.box(0, 0.44, -0.78, 0.46, 0.14, 0.16, glow(PALETTE.amber, 0.75));

        for (const s of [-1, 1]) {
          b.disc(s * 0.5, 0.56, 0.04, 0.13, 0.08, glow(PALETTE.warmGlow, 0.78), 10);
          b.disc(s * 0.5, 0.56, 0.52, 0.13, 0.08, glow(PALETTE.warmGlow, 0.78), 10);
          b.tor(s * 0.52, 0.56, 0.04, 0.13, 0.025, PALETTE.brass, 0, PI * 0.5, 10);
          b.tor(s * 0.52, 0.56, 0.52, 0.13, 0.025, PALETTE.brass, 0, PI * 0.5, 10);
          b.oval(s * 0.58, 0.22, -1.64, 0.11, 0.11, 0.14, paint(PALETTE.white, 37, 2, 1, 0), 8);
        }
        b.cyl(0, 0.18, -2.14, 0.14, 0.96, metal(PALETTE.copper), 10, 0.18, -PI * 0.5);
        b.oval(0, 0.18, -2.66, 0.16, 0.16, 0.22, PALETTE.gold, 8);

        // 3. Twin Articulated Canvas Wings, Ailerons & Counter-Rotating Brass Propellers
        for (const side of [-1, 1]) {
          b.box(side * 1.46, 0.24, -0.1, 1.96, 0.09, 0.88, paint(PALETTE.cream, 22, 3, 1), 0, -side * 0.08, side * 0.06);
          b.box(side * 1.46, 0.24, -0.52, 2.0, 0.11, 0.11, PALETTE.brass, 0, -side * 0.08, side * 0.06);
          b.box(side * 2.42, 0.34, -0.04, 0.1, 0.34, 0.92, PALETTE.terracotta, 0, -side * 0.08);
          b.beam([side * 0.55, 0.02, -0.12], [side * 1.56, 0.22, -0.12], 0.036, PALETTE.bronze);

          b.at(side * 1.52, 0.22, 0.36, () => {
            b.joint(
              (o) => {
                o.rotation.x = side * this.steerVisual * 0.44 - this.climbVisual * 0.24;
              },
              () => {
                b.box(0, 0, 0.16, 1.48, 0.065, 0.34, PALETTE.terracotta);
              },
            );
          });

          b.at(side * 1.62, 0.12, -0.46, () => {
            b.cyl(0, 0, 0.18, 0.24, 0.88, metal(PALETTE.bronze), 12, 0.82, PI * 0.5);
            b.tor(0, 0, -0.24, 0.22, 0.042, PALETTE.brass, 0, 0, 14);
            b.at(0, 0, -0.34, () => {
              b.joint(
                (o) => {
                  o.rotation.z = side * this.propAngle;
                },
                () => {
                  b.oval(0, 0, -0.05, 0.14, 0.14, 0.22, PALETTE.brass, 8);
                  for (let k = 0; k < 3; k++) {
                    b.at(
                      0,
                      0,
                      0,
                      () => {
                        b.oval(0, 0.5, 0, 0.115, 0.5, 0.04, PALETTE.gold, 8);
                        b.box(0, 0.24, 0, 0.072, 0.36, 0.05, PALETTE.bronze);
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

        // 4. Twin Copper-and-Brass Stern Steam Exhaust Thrusters
        for (const s of [-1, 1]) {
          b.cyl(s * 0.38, 0.16, 1.62, 0.22, 0.74, metal(PALETTE.copper), 12, 0.76, PI * 0.5);
          b.tor(s * 0.38, 0.16, 1.98, 0.19, 0.048, PALETTE.brass, 0, 0, 14);
          b.at(s * 0.38, 0.16, 2.04, () => {
            b.joint(
              (o, t) => {
                const pulse = 0.86 + 0.16 * Math.sin(t * 28 + s);
                const len = (0.28 + this.throttleVisual * 0.58 + this.boostVisual * 1.1) * pulse;
                o.scale.set(0.65 + this.boostVisual * 0.38, 0.65 + this.boostVisual * 0.38, Math.max(0.12, len));
              },
              () => {
                b.oval(0, 0, 0.22, 0.16, 0.16, 0.38, glow(PALETTE.amber, 1.1), 8);
                b.oval(0, 0, 0.42, 0.1, 0.1, 0.3, glow(PALETTE.hotGlow, 1.3), 8);
              },
            );
          });
        }

        // 5. Flowing Swallowtail Courier Pennant Streaming off the Tail Fin Mast
        b.at(0, envY + 0.94, 2.15, () => {
          b.cyl(0, -0.08, 0, 0.036, 0.72, PALETTE.brass, 6);
          b.instance(b.pennantGeom(), b.matrix(0, 0.2, 0.04, 0, -PI * 0.5, 0), 2.2, 0.52, 1, paint(PALETTE.white, 36, 1, 1, -3));
        });

        // 6. Sleek Ventral Brass Keel Fin & Warm Maritime Navigation Lantern (clean sightseeing silhouette!)
        b.box(0, -0.44, 0.08, 0.09, 0.36, 1.65, metal(PALETTE.brass, 2));
        b.oval(0, -0.52, -0.78, 0.13, 0.14, 0.13, glow(PALETTE.warmGlow, 0.85), 8);
      },
    );
  }

  public getOrientationQuat(out = new THREE.Quaternion()): THREE.Quaternion {
    this.tmpEuler.set(this.pitch, this.yaw, this.bank, "YXZ");
    return out.setFromEuler(this.tmpEuler);
  }

  public applyPresentationPose(x: number, y: number, z: number, yaw: number, pitch: number, bank: number): void {
    this.position.set(x, y, z);
    this.yaw = yaw;
    this.pitch = pitch;
    this.bank = bank;
  }

  public resetVisuals(fx: SkyportFxOverlay): void {
    fx.resetContrails();
    fx.clearFireworks();
  }

  public update(
    dt: number,
    state: RunState,
    steerInput: number,
    climbInput: number,
    fx: SkyportFxOverlay,
    keepShowcaseTrails = false,
  ): void {
    this.position.set(state.skiffX, state.skiffY, state.skiffZ);
    this.yaw = state.yaw;
    this.pitch = state.pitch;
    this.bank = state.bank;

    this.forward
      .set(-Math.sin(this.yaw) * Math.cos(this.pitch), Math.sin(this.pitch), -Math.cos(this.yaw) * Math.cos(this.pitch))
      .normalize();

    const throttleNorm = Math.min(1.5, state.speed / 24);
    this.throttleVisual = THREE.MathUtils.lerp(this.throttleVisual, throttleNorm, 1 - Math.exp(-8 * dt));
    this.boostVisual = THREE.MathUtils.lerp(this.boostVisual, state.isBoosting ? 1 : 0, 1 - Math.exp(-10 * dt));
    this.steerVisual = THREE.MathUtils.lerp(this.steerVisual, steerInput, 1 - Math.exp(-12 * dt));
    this.climbVisual = THREE.MathUtils.lerp(this.climbVisual, climbInput, 1 - Math.exp(-10 * dt));
    this.propAngle += dt * (8 + throttleNorm * 22 + this.boostVisual * 26);

    if (!keepShowcaseTrails) {
      this.tmpEuler.set(this.pitch, this.yaw, this.bank, "YXZ");
      this.tmpQuat.setFromEuler(this.tmpEuler);
      this.tmpMat.makeRotationFromQuaternion(this.tmpQuat).setPosition(this.position);
      this.tmpLeftWing.set(-2.42, 0.34, 0.38).applyMatrix4(this.tmpMat);
      this.tmpRightWing.set(2.42, 0.34, 0.38).applyMatrix4(this.tmpMat);
      this.tmpRightVec.set(1, 0, 0).applyQuaternion(this.tmpQuat).normalize();
      const speedTrailFactor = THREE.MathUtils.clamp((state.speed - 3.5) / 16, 0, 1);
      const boostMix = Math.min(1, this.boostVisual);
      fx.updateContrails(
        dt,
        state.phase === "playing" && speedTrailFactor > 0.04,
        this.tmpLeftWing,
        this.tmpRightWing,
        this.tmpRightVec,
        boostMix * speedTrailFactor,
      );

      // Emit glowing brass steam-boost exhaust sparks during Shift boost!
      if (state.phase === "playing" && state.isBoosting) {
        this.exhaustSparkTimer += dt;
        if (this.exhaustSparkTimer >= 0.028) {
          this.exhaustSparkTimer = 0;
          this.tmpBackDir.set(0, 0, 1).applyQuaternion(this.tmpQuat).normalize();
          for (const side of [-0.38, 0.38]) {
            this.tmpExhaustPos.set(side, 0.16, 2.25).applyMatrix4(this.tmpMat);
            fx.emitBoostSpark(this.tmpExhaustPos.x, this.tmpExhaustPos.y, this.tmpExhaustPos.z, this.tmpBackDir.x, this.tmpBackDir.y, this.tmpBackDir.z);
          }
        }
      }
    }
  }
}
