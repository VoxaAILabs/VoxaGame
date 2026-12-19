import * as THREE from "three";
import { glow, PALETTE, paint, PI, TAU, type WorldBuilder } from "../scene/builder.ts";
import type { SkyportFxOverlay } from "../scene/fx.ts";
import type { RunState } from "../types.ts";
import { metal, timber } from "./architecture.ts";
import type { WorldCollisionSystem } from "./collision.ts";
import type { BikePromenadeNetwork, BikeSurfaceType } from "./promenade.ts";

export interface BikeInput {
  throttle: number; // -1..1 (W/S)
  steer: number;    // -1..1 (A=+1 left, D=-1 right)
  sprint: boolean;  // Shift
  jump: boolean;    // Space edge
  bell: boolean;    // H edge
}

export interface BikeEvents {
  jumped: boolean;
  rampLaunched: boolean;
  landed: boolean;
  bellRang: boolean;
  surface: BikeSurfaceType;
  cheeredCitizens: Array<{ x: number; y: number; z: number }>;
  reachedTransferPavilion: boolean;
}

const WHEEL_R = 0.44;
const HALF_WHEELBASE = 0.62;

/**
 * Vintage Brass Clockwork Wing-Bike + Articulated Red-Scarf Aviator Courier!
 * Features:
 *  - Multi-spoke brass & charcoal tires flush to exact cobblestone/wood ramp elevation
 *  - Diamond brass tubing frame, crimson mudguards, warm glowing headlamp & rear wind-turbine dynamo
 *  - Analytical 2-segment IK pedaling legs synced to crank phase + 5-segment physics crimson scarf
 *  - Articulated cream-canvas & brass folding glider wings that snap wide open off wooden ramps!
 */
export class BrassClockworkBike {
  public readonly position = new THREE.Vector3(-4.2, 1.55, 7.8);
  public yaw = -PI * 0.48;
  public pitch = 0;
  public roll = 0;

  private wheelSpin = 0;
  private crankAngle = 0;
  private steerAngle = 0;
  private dynamoSpin = 0;
  private wingDeploy = 0;
  private sprintLean = 0;
  private suspensionBounce = 0;
  private suspensionVel = 0;
  private bellPulse = 0;
  private speedVisual = 0;
  private particleTimer = 0;
  private rampLaunchCooldown = 0;
  private airborneTime = 0;
  private lastSurface: BikeSurfaceType = "cobble";
  private readonly scarfYaws = [0, 0, 0, 0, 0];
  private readonly scarfPitches = [0, 0, 0, 0, 0];

  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpVel = new THREE.Vector3();

  constructor(b: WorldBuilder) {
    this.buildModel(b);
  }

  private buildModel(b: WorldBuilder): void {
    b.district = 0;

    // Root bike chassis anchored at EXACT ground contact midpoint (y = 0.000 = tire bottom!)
    b.joint(
      (o) => {
        o.position.set(this.position.x, this.position.y + this.suspensionBounce, this.position.z);
        o.rotation.order = "YXZ";
        o.rotation.set(this.pitch, this.yaw, this.roll);
      },
      () => {
        // 1. REAR MULTI-SPOKE BRASS WHEEL + CRIMSON MUDGUARD
        b.at(0, WHEEL_R, HALF_WHEELBASE, () => {
          b.joint(
            (o) => {
              o.rotation.x = -this.wheelSpin;
            },
            () => {
              this.drawSpokedWheel(b);
            },
          );
          // Curved crimson rear mudguard hugging upper tire arc
          b.loop(6, (i) => {
            const a = -0.35 + (i / 5) * 1.95;
            b.box(0, Math.cos(a) * (WHEEL_R + 0.055), Math.sin(a) * (WHEEL_R + 0.055), 0.12, 0.04, 0.16, PALETTE.terracotta, -a);
          });
          b.beam([0, 0, 0], [0, 0.34, 0.36], 0.018, PALETTE.bronze);
        });

        // 2. STEERABLE FRONT FORK, HANDLEBARS, BELL, HEADLAMP & MULTI-SPOKE WHEEL
        b.at(0, 0.92, -0.46, () => {
          b.joint(
            (o) => {
              o.rotation.y = this.steerAngle * 0.52;
            },
            () => {
              // Twin angled brass fork blades down to front axle
              for (const s of [-1, 1]) {
                b.beam([s * 0.075, 0.02, 0], [s * 0.08, -0.48, -0.16], 0.026, PALETTE.brass);
              }
              // Stem & swept vintage mustache handlebars with mahogany grips
              b.cyl(0, 0.16, 0.03, 0.028, 0.32, metal(PALETTE.brass), 8, 1, -0.22);
              for (const s of [-1, 1]) {
                b.beam([0, 0.3, 0.02], [s * 0.36, 0.32, 0.08], 0.024, PALETTE.brass);
                b.beam([s * 0.36, 0.32, 0.08], [s * 0.44, 0.30, 0.22], 0.028, timber(PALETTE.mahogany));
              }
              // Gleaming miniature bronze thumb bell on right bar!
              b.joint(
                (bo) => {
                  const sc = 1 + this.bellPulse * 0.35;
                  bo.scale.setScalar(sc);
                },
                () => {
                  b.oval(0.26, 0.35, 0.08, 0.052, 0.042, 0.052, PALETTE.gold, 8);
                },
              );
              // Glowing vintage brass headlamp facing forward
              b.cyl(0, 0.06, -0.13, 0.095, 0.18, metal(PALETTE.brass), 10, 0.85, PI * 0.5);
              b.oval(0, 0.06, -0.22, 0.082, 0.082, 0.045, glow(PALETTE.warmGlow, 1.05), 10);

              // Front spinning multi-spoke wheel + crimson mudguard
              b.at(0, -0.48, -0.16, () => {
                b.joint(
                  (o) => {
                    o.rotation.x = -this.wheelSpin;
                  },
                  () => {
                    this.drawSpokedWheel(b);
                  },
                );
                b.loop(5, (i) => {
                  const a = -0.55 + (i / 4) * 1.45;
                  b.box(0, Math.cos(a) * (WHEEL_R + 0.055), Math.sin(a) * (WHEEL_R + 0.055), 0.12, 0.04, 0.16, PALETTE.terracotta, -a);
                });
              });
            },
          );
        });

        // 3. DIAMOND DOUBLE-TRIANGLE BRASS FRAME, LEATHER SADDLE, MAIL PANNIERS & WIND DYNAMO
        // Head tube, top tube, down tube, seat tube, chainstays & seatstays
        b.beam([0, 0.96, -0.46], [0, 0.78, -0.42], 0.036, PALETTE.brass); // head tube
        b.beam([0, 0.94, -0.44], [0, 0.92, 0.18], 0.028, PALETTE.brass);  // top tube
        b.beam([0, 0.80, -0.42], [0, 0.42, 0.04], 0.032, PALETTE.copper); // down tube
        b.beam([0, 0.42, 0.04], [0, 1.06, 0.22], 0.030, PALETTE.brass);   // seat tube
        for (const s of [-1, 1]) {
          b.beam([s * 0.05, 0.42, 0.04], [s * 0.075, WHEEL_R, HALF_WHEELBASE], 0.020, PALETTE.bronze);
          b.beam([s * 0.05, 0.92, 0.18], [s * 0.075, WHEEL_R, HALF_WHEELBASE], 0.020, PALETTE.brass);
        }

        // Stitched warm-mahogany leather saddle + coil springs
        b.oval(0, 1.12, 0.24, 0.14, 0.055, 0.24, timber(PALETTE.mahogany), 10);
        b.box(0, 1.07, 0.32, 0.16, 0.06, 0.06, PALETTE.bronze);

        // Rear brass luggage rack + plump leather courier panniers + wax-sealed mail crate!
        b.box(0, 0.96, 0.64, 0.28, 0.04, 0.56, metal(PALETTE.brass));
        for (const s of [-1, 1]) {
          b.beam([s * 0.12, 0.96, 0.86], [s * 0.08, WHEEL_R, HALF_WHEELBASE], 0.018, PALETTE.bronze);
          // Plump stitched leather mail pannier bag
          b.box(s * 0.20, 0.72, 0.64, 0.14, 0.34, 0.38, timber(PALETTE.wood, 2, 2));
          b.box(s * 0.20, 0.86, 0.64, 0.16, 0.08, 0.40, timber(PALETTE.mahogany));
          b.box(s * 0.27, 0.78, 0.56, 0.025, 0.08, 0.05, PALETTE.gold);
          b.box(s * 0.27, 0.78, 0.72, 0.025, 0.08, 0.05, PALETTE.gold);
        }
        // Wax-sealed express courier parcel strapped on top of rear rack!
        b.box(0, 1.14, 0.64, 0.30, 0.28, 0.34, paint(PALETTE.white, 34, 1, 1));
        b.oval(0, 1.29, 0.64, 0.065, 0.022, 0.065, PALETTE.ruby, 8);

        // Tail-Mounted Miniature 5-Blade Brass Wind-Turbine Dynamo (spins fast with speed!)
        b.at(0, 1.02, 0.96, () => {
          b.cyl(0, 0, -0.05, 0.055, 0.16, metal(PALETTE.copper), 8, 1, PI * 0.5);
          b.joint(
            (o) => {
              o.rotation.z = this.dynamoSpin;
            },
            () => {
              b.oval(0, 0, 0.04, 0.045, 0.045, 0.055, PALETTE.brass, 8);
              for (let k = 0; k < 5; k++) {
                b.at(
                  0,
                  0,
                  0.04,
                  () => {
                    b.oval(0, 0.14, 0, 0.042, 0.13, 0.015, PALETTE.gold, 6);
                  },
                  0,
                  0,
                  (k * TAU) / 5,
                );
              }
            },
          );
        });

        // 4. PEDAL CRANK & BRASS CHAINRING (rotates with wheel travel!)
        b.at(0, 0.42, 0.04, () => {
          b.joint(
            (o) => {
              o.rotation.x = -this.crankAngle;
            },
            () => {
              b.disc(0.065, 0, 0, 0.135, 0.025, metal(PALETTE.gold), 14);
              for (const s of [-1, 1]) {
                const dir = s;
                b.box(s * 0.11, dir * 0.09, 0, 0.024, 0.20, 0.032, PALETTE.brass);
                b.box(s * 0.18, dir * 0.18, 0, 0.11, 0.036, 0.09, PALETTE.rail);
              }
            },
          );
        });

        // 5. SCULPTED FRANCO-BELGIAN SWEPT-BACK CAMBERED CANVAS GLIDER WINGS (Concept B Signature!)
        // Central brass kingpost & folding knuckle hinge behind saddle
        b.cyl(0, 1.18, 0.36, 0.032, 0.34, metal(PALETTE.gold), 8);
        b.oval(0, 1.34, 0.36, 0.055, 0.055, 0.055, PALETTE.brass, 8);
        for (const side of [-1, 1]) {
          b.at(side * 0.14, 1.08, 0.34, () => {
            b.joint(
              (o, t) => {
                // Folded sleekly back when grounded; snaps into an arched, swept-back 3.8m dihedral glider span mid-air!
                const w = this.wingDeploy;
                const flutter = w > 0.1 ? Math.sin(t * 14 + side) * 0.04 * w : 0;
                o.rotation.y = side * ((1 - w) * 1.44 - 0.14 * w); // subtle swept-back angle when deployed!
                o.rotation.z = side * (0.16 * w + flutter);        // graceful upward dihedral arch!
                o.rotation.x = -0.05 * w;
                o.scale.set(0.24 + w * 0.76, 0.45 + w * 0.55, 0.24 + w * 0.76);
              },
              () => {
                // Brass hinge knuckle + swept curved leading-edge spar + 5 articulated feather ribs + rigging cables!
                b.oval(0, 0, 0, 0.048, 0.048, 0.048, PALETTE.gold, 8);
                b.beam([0, 0, 0], [side * 0.95, 0.10, 0.08], 0.030, PALETTE.brass);
                b.beam([side * 0.95, 0.10, 0.08], [side * 1.88, 0.06, 0.34], 0.024, PALETTE.gold);
                // Delicate lower V-strut & upper rigging wire tying wing to brass kingpost
                b.beam([0, -0.34, 0.18], [side * 0.92, 0.08, 0.14], 0.015, PALETTE.bronze);
                b.beam([0, 0.26, 0.02], [side * 1.32, 0.08, 0.22], 0.010, PALETTE.brass);

                // 5 sculpted scalloped cream-canvas airfoil panels with arched camber & warm ribs (Concept B!)
                const panels: ReadonlyArray<readonly [number, number, number, number, number, number]> = [
                  [0.34, 0.03, 0.26, 0.56, 0.62, 0.08],
                  [0.82, 0.08, 0.32, 0.56, 0.56, 0.14],
                  [1.26, 0.08, 0.40, 0.52, 0.46, 0.22],
                  [1.64, 0.05, 0.48, 0.44, 0.34, 0.30],
                ];
                for (const [px, py, pz, pw, pd, sweep] of panels) {
                  b.box(side * px, py, pz, pw, 0.024, pd, paint(PALETTE.cream, 22, 1, 1), 0.06, -side * sweep, side * 0.06);
                  b.beam([side * (px - pw * 0.45), py + 0.015, pz - pd * 0.42], [side * (px - pw * 0.32), py - 0.015, pz + pd * 0.45], 0.015, PALETTE.bronze);
                }
                // Crimson-and-gold scalloped wingtip pennant fin!
                b.box(side * 1.88, 0.03, 0.52, 0.26, 0.020, 0.24, PALETTE.vermilion, 0.05, -side * 0.38, -side * 0.05);
                b.beam([side * 1.72, 0.04, 0.38], [side * 2.02, 0.02, 0.56], 0.014, PALETTE.gold);
              },
            );
          });
        }

        // 6. ARTICULATED RED-SCARF AVIATOR COURIER RIDER (2-SEGMENT IK PEDALING + 5-SEGMENT FLUTTERING SCARF!)
        // Rider hip sits cleanly on saddle at (0, 1.16, 0.24)
        b.at(0, 1.16, 0.24, () => {
          // Upper body leaning heroically forward when sprinting OR gliding with open wings!
          b.joint(
            (o) => {
              o.rotation.x = -0.34 - this.sprintLean * 0.22 - this.wingDeploy * 0.26;
              o.rotation.z = -this.steerAngle * 0.14;
            },
            () => {
              // Navy courier jacket torso + crossbody leather satchel strap
              b.cyl(0, 0.28, 0, 0.21, 0.56, PALETTE.marine, 10, 0.88);
              b.box(0, 0.16, 0.04, 0.34, 0.12, 0.26, timber(PALETTE.mahogany)); // leather belt
              b.beam([-0.18, 0.48, -0.10], [0.16, 0.06, 0.14], 0.034, timber(PALETTE.wood));
              b.box(0.20, 0.06, 0.16, 0.12, 0.20, 0.22, timber(PALETTE.wood)); // side mail satchel

              // Arms reaching cleanly forward to handlebars!
              for (const side of [-1, 1]) {
                b.beam([side * 0.20, 0.44, -0.02], [side * 0.36, 0.26, -0.48], 0.052, PALETTE.marine);
                b.oval(side * 0.38, 0.24, -0.50, 0.055, 0.055, 0.055, PALETTE.mahogany, 6);
              }

              // Head + rounded leather aviator cap + gleaming brass goggles!
              b.at(0, 0.66, -0.02, () => {
                b.oval(0, 0, 0, 0.15, 0.165, 0.155, PALETTE.peach, 10);
                // Windblown chestnut hair & leather aviator cap
                b.oval(0, 0.055, 0.02, 0.162, 0.135, 0.165, timber(PALETTE.mahogany), 10);
                b.box(0, 0.02, -0.14, 0.22, 0.06, 0.06, PALETTE.bronze);
                for (const s of [-1, 1]) {
                  b.tor(s * 0.06, 0.02, -0.155, 0.042, 0.015, PALETTE.gold, 0, 0, 10);
                  b.disc(s * 0.06, 0.02, -0.16, 0.036, 0.015, PALETTE.aqua, 8);
                }

                // 5-SEGMENT PHYSICS-FLUTTERING CRIMSON LONG SCARF (Concept B Signature!)
                b.at(0, -0.12, 0.10, () => {
                  b.tor(0, 0.02, -0.09, 0.13, 0.048, PALETTE.vermilion, PI * 0.5, 0, 12);
                  this.buildScarfSegment(b, 0);
                });
              });
            },
          );

          // Analytical 2-Segment IK Pedaling Legs (Left & Right synced 180° out of phase with crankAngle!)
          for (let legIdx = 0; legIdx < 2; legIdx++) {
            const side = legIdx === 0 ? -1 : 1;
            const phaseOff = legIdx === 0 ? 0 : PI;
            // Hip local offset (side * 0.14, 0, 0) -> Crank center local offset (side * 0.16, -0.74, -0.20)
            b.at(side * 0.14, -0.02, -0.02, () => {
              b.joint(
                (thighObj) => {
                  const a = this.crankAngle + phaseOff;
                  // Pedal position relative to hip in bike local (Y, Z)
                  const py = -0.74 + Math.cos(a) * 0.18;
                  const pz = -0.18 - Math.sin(a) * 0.18;
                  const d = Math.min(0.82, Math.max(0.25, Math.hypot(py, pz)));
                  const L1 = 0.43;
                  const L2 = 0.43;
                  const baseAng = Math.atan2(-pz, -py); // 0 = straight down, + = forward (-Z)
                  const cosK = THREE.MathUtils.clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1);
                  const thighAng = baseAng + Math.acos(cosK);
                  thighObj.rotation.x = thighAng;
                },
                () => {
                  b.box(0, -0.21, 0, 0.135, 0.43, 0.145, timber(PALETTE.wood));
                  b.at(0, -0.42, 0, () => {
                    b.joint(
                      (shinObj) => {
                        const a = this.crankAngle + phaseOff;
                        const py = -0.74 + Math.cos(a) * 0.18;
                        const pz = -0.18 - Math.sin(a) * 0.18;
                        const d = Math.min(0.82, Math.max(0.25, Math.hypot(py, pz)));
                        const L1 = 0.43;
                        const L2 = 0.43;
                        const cosBend = THREE.MathUtils.clamp((L1 * L1 + L2 * L2 - d * d) / (2 * L1 * L2), -1, 1);
                        const kneeBend = PI - Math.acos(cosBend);
                        shinObj.rotation.x = -kneeBend;
                      },
                      () => {
                        b.box(0, -0.20, 0, 0.115, 0.41, 0.125, timber(PALETTE.wood));
                        b.box(0, -0.41, -0.04, 0.12, 0.11, 0.22, timber(PALETTE.mahogany)); // leather boot!
                      },
                    );
                  });
                },
              );
            });
          }
        });
      },
    );
  }

  private buildScarfSegment(b: WorldBuilder, idx: number): void {
    const segLen = 0.22;
    const width = 0.14 - idx * 0.012;
    b.joint(
      (o) => {
        o.rotation.y = this.scarfYaws[idx]!;
        o.rotation.x = this.scarfPitches[idx]!;
      },
      () => {
        b.box(0, 0, segLen * 0.5, width, 0.032, segLen + 0.02, idx % 2 === 0 ? PALETTE.vermilion : PALETTE.terracotta);
        if (idx === 4) {
          // Gold fringe tips on scarf tail
          b.box(0, 0, segLen + 0.03, width * 0.9, 0.028, 0.06, PALETTE.gold);
        } else {
          b.at(0, 0, segLen, () => {
            this.buildScarfSegment(b, idx + 1);
          });
        }
      },
    );
  }

  private drawSpokedWheel(b: WorldBuilder): void {
    // Charcoal rubber tire + polished brass inner rim + 12 crisp brass spokes + bronze axle hub
    b.tor(0, 0, 0, WHEEL_R - 0.038, 0.042, PALETTE.rail, 0, PI * 0.5, 22);
    b.tor(0, 0, 0, WHEEL_R - 0.075, 0.022, PALETTE.brass, 0, PI * 0.5, 20);
    b.disc(0, 0, 0, 0.068, 0.09, metal(PALETTE.bronze), 10);
    for (let i = 0; i < 6; i++) {
      const a = (i * PI) / 6;
      b.cyl(0, 0, 0, 0.011, (WHEEL_R - 0.08) * 2, PALETTE.gold, 4, 1, a);
    }
  }

  public resetToStart(promenade: BikePromenadeNetwork, state: RunState): void {
    this.position.copy(promenade.bikeStartPos);
    const g = promenade.resolveGround(this.position.x, this.position.z);
    this.position.y = g.groundY;
    this.yaw = promenade.bikeStartYaw;
    this.pitch = 0;
    this.roll = 0;
    this.wingDeploy = 0;
    this.suspensionBounce = 0;
    this.suspensionVel = 0;
    this.steerAngle = 0;
    this.speedVisual = 0;
    this.rampLaunchCooldown = 0;
    this.airborneTime = 0;

    state.bikeX = this.position.x;
    state.bikeY = this.position.y;
    state.bikeZ = this.position.z;
    state.bikeVx = 0;
    state.bikeVy = 0;
    state.bikeVz = 0;
    state.bikeYaw = this.yaw;
    state.bikePitch = 0;
    state.bikeRoll = 0;
    state.bikeSpeed = 0;
    state.bikeGrounded = true;
    state.bikeWingsOpen = false;
    state.bikeWingAmount = 0;
    state.bikeGroundError = 0;
  }

  /**
   * Keeps the bike gracefully parked beside the sunny Flower-Market Promenade / Bridge
   * when in Title Menu or while player is piloting the Train or Sky-Skiff!
   */
  public updateIdleOrShowcase(dt: number, state: RunState, promenade: BikePromenadeNetwork, isTitleMenu: boolean): void {
    if (isTitleMenu) {
      // V5 Open-Sky Hero Poster Composition: Cyclist poised at golden-ratio lower-right beside the full 360° Compass Medallion,
      // 100% clear of the bottom-left poster title typography and pointing smoothly toward the Grand Sun-Arch!
      this.position.set(4.8, 1.55, 16.0);
      const g = promenade.resolveGround(this.position.x, this.position.z);
      this.position.y = g.groundY;
      this.yaw = 0.62 + Math.sin(state.worldTime * 0.55) * 0.03;
      this.pitch = 0;
      this.roll = -0.07;
      this.wheelSpin += dt * 4.2;
      this.crankAngle += dt * 3.5;
      this.dynamoSpin += dt * 10.5;
      this.wingDeploy = THREE.MathUtils.lerp(this.wingDeploy, 0, 1 - Math.exp(-6 * dt));
      this.updateScarf(dt, 8.6, 0.12, state.worldTime);
    } else {
      // Parked peacefully beside Transfer Pavilion / last stop waiting for player to press 1!
      const g = promenade.resolveGround(state.bikeX, state.bikeZ);
      this.position.set(state.bikeX, g.groundY, state.bikeZ);
      this.yaw = state.bikeYaw;
      this.pitch = THREE.MathUtils.lerp(this.pitch, 0, 1 - Math.exp(-8 * dt));
      this.roll = THREE.MathUtils.lerp(this.roll, 0.07, 1 - Math.exp(-6 * dt)); // slight kickstand tilt
      this.wingDeploy = THREE.MathUtils.lerp(this.wingDeploy, 0, 1 - Math.exp(-8 * dt));
      this.dynamoSpin += dt * 1.2;
      this.updateScarf(dt, 1.8, 0, state.worldTime);
    }
  }

  public updateActive(
    dt: number,
    state: RunState,
    input: BikeInput,
    promenade: BikePromenadeNetwork,
    colSys: WorldCollisionSystem,
    fx: SkyportFxOverlay,
  ): BikeEvents {
    const events: BikeEvents = {
      jumped: false,
      rampLaunched: false,
      landed: false,
      bellRang: false,
      surface: this.lastSurface,
      cheeredCitizens: [],
      reachedTransferPavilion: false,
    };

    this.rampLaunchCooldown = Math.max(0, this.rampLaunchCooldown - dt);
    this.bellPulse = Math.max(0, this.bellPulse - dt * 3.5);

    // 1. Crisp Arcade Bicycle Steering & Acceleration
    const maxSpd = input.sprint ? 16.8 : 11.4;
    const revMax = -4.2;
    const accel = input.sprint ? 24.0 : 16.5;
    const brakeDecel = 26.0;
    const coastDrag = state.bikeGrounded ? 4.8 : 0.65;

    const fxDir = -Math.sin(state.bikeYaw);
    const fzDir = -Math.cos(state.bikeYaw);
    let forwardSpd = state.bikeVx * fxDir + state.bikeVz * fzDir;

    if (state.bikeGrounded) {
      if (input.throttle > 0.05) {
        forwardSpd = Math.min(maxSpd, forwardSpd + accel * input.throttle * dt);
      } else if (input.throttle < -0.05) {
        if (forwardSpd > 0.5) {
          forwardSpd = Math.max(0, forwardSpd + brakeDecel * input.throttle * dt);
        } else {
          forwardSpd = Math.max(revMax, forwardSpd + 11.0 * input.throttle * dt);
        }
      } else {
        const drop = coastDrag * dt;
        if (Math.abs(forwardSpd) <= drop) forwardSpd = 0;
        else forwardSpd -= Math.sign(forwardSpd) * drop;
      }

      // Snappy responsive turning (tight turning circle at low speed, sweeping lean at high speed!)
      const turnAuthority = 0.72 + Math.min(1.0, Math.abs(forwardSpd) / 4.5) * 1.48;
      const turnDir = forwardSpd < -0.4 ? -1 : 1;
      state.bikeYaw += input.steer * turnAuthority * turnDir * dt;
      this.steerAngle = THREE.MathUtils.lerp(this.steerAngle, input.steer, 1 - Math.exp(-14 * dt));

      const nFx = -Math.sin(state.bikeYaw);
      const nFz = -Math.cos(state.bikeYaw);
      state.bikeVx = nFx * forwardSpd;
      state.bikeVz = nFz * forwardSpd;
    } else {
      // Airborne Wing-Bike steering: natural momentum decay (ZERO forced >=7.0 m/s outward thrust!)
      state.bikeYaw += input.steer * 1.65 * dt;
      this.steerAngle = THREE.MathUtils.lerp(this.steerAngle, input.steer * 0.7, 1 - Math.exp(-10 * dt));
      const nFx = -Math.sin(state.bikeYaw);
      const nFz = -Math.cos(state.bikeYaw);
      const curHoriz = Math.hypot(state.bikeVx, state.bikeVz);
      const thrustDelta = input.throttle > 0.05 ? (input.sprint ? 3.5 : 1.5) * dt : -2.6 * dt;
      const airSpd = THREE.MathUtils.clamp(curHoriz + thrustDelta, 0, state.bikeWingsOpen ? 14.5 : 13.0);
      state.bikeVx = THREE.MathUtils.lerp(state.bikeVx, nFx * airSpd, 1 - Math.exp(-5.0 * dt));
      state.bikeVz = THREE.MathUtils.lerp(state.bikeVz, nFz * airSpd, 1 - Math.exp(-5.0 * dt));
    }

    // 2. Right-Sized Flat Hop & Thrilling Wooden Ramp Glider Launch (12-22m landing arc — NEVER 100m out of plaza!)
    const prevGround = promenade.resolveGround(state.bikeX, state.bikeZ, state.bikeY);
    if (state.bikeGrounded && input.jump) {
      state.bikeGrounded = false;
      this.airborneTime = 0;
      events.jumped = true;
      if (prevGround.surfaceType === "wood_ramp") {
        state.bikeVy = 6.2 + Math.min(1.0, Math.abs(forwardSpd) * 0.06);
        state.bikeWingsOpen = true;
        state.bikeRampJumps++;
        this.rampLaunchCooldown = 0.85;
        events.rampLaunched = true;
      } else {
        state.bikeVy = 5.4;
        state.bikeWingsOpen = false;
      }
    }

    // Automatic smooth glider-wing launch when cresting a wooden ramp lip at speed!
    if (state.bikeGrounded && prevGround.surfaceType === "wood_ramp" && forwardSpd > 4.5 && this.rampLaunchCooldown <= 0) {
      const nextG = promenade.resolveGround(state.bikeX + state.bikeVx * 0.14, state.bikeZ + state.bikeVz * 0.14, state.bikeY);
      if (nextG.surfaceType !== "wood_ramp" || nextG.groundY < prevGround.groundY - 0.08) {
        state.bikeGrounded = false;
        this.airborneTime = 0;
        state.bikeVy = 6.0 + Math.min(1.1, forwardSpd * 0.07);
        state.bikeWingsOpen = true;
        state.bikeRampJumps++;
        this.rampLaunchCooldown = 0.85;
        events.rampLaunched = true;
      }
    }

    // 3. Integrate Position & Apply Calibrated Gravity / Bounded Smooth Edge Recovery (ZERO mid-air deadlock!)
    state.bikeX += state.bikeVx * dt;
    state.bikeZ += state.bikeVz * dt;

    if (!state.bikeGrounded) {
      this.airborneTime += dt;
      const gBelow = promenade.resolveGround(state.bikeX, state.bikeZ, state.bikeY);
      if (!gBelow.inside && state.bikeY - gBelow.groundY > 0.35) {
        state.bikeWingsOpen = true;
      }

      const grav = state.bikeWingsOpen ? 11.2 : 18.5;
      state.bikeVy -= grav * dt;
      // Bounded sink velocity (no upward bounce deadlock! Controlled smooth descent back to deck!)
      const minVy = state.bikeWingsOpen ? -5.4 : -14.0;
      if (state.bikeVy < minVy) state.bikeVy = minVy;
      // Gentle timed touchdown guarantee: past 2.2s airborne, accelerate smoothly toward deck so maxAirborne <= 3.0s!
      if (this.airborneTime > 2.2) {
        state.bikeVy = Math.min(state.bikeVy, -6.2);
      }
      state.bikeY += state.bikeVy * dt;

      // BOUNDED EDGE RECOVERY: if airborne outside railings, steer horizontally straight toward a DEEP interior
      // point (clamped + 2.5m inward along SDF normal) while allowing smooth controlled descent (NEVER bikeVy = +1.8!)
      if (!gBelow.inside) {
        state.bikeWingsOpen = true;
        const safeX = gBelow.clampedX + gBelow.edgeNx * 2.5;
        const safeZ = gBelow.clampedZ + gBelow.edgeNz * 2.5;
        const pullX = safeX - state.bikeX;
        const pullZ = safeZ - state.bikeZ;
        const pullD = Math.hypot(pullX, pullZ) || 1;
        const returnSpd = Math.min(15.5, Math.max(10.0, pullD * 2.8));
        state.bikeVx = THREE.MathUtils.lerp(state.bikeVx, (pullX / pullD) * returnSpd, 1 - Math.exp(-12 * dt));
        state.bikeVz = THREE.MathUtils.lerp(state.bikeVz, (pullZ / pullD) * returnSpd, 1 - Math.exp(-12 * dt));
        // Cap sink rate softly while crossing back over railing without bouncing upward!
        if (state.bikeVy < -3.2) state.bikeVy = -3.2;
        if (state.bikeY < gBelow.groundY + 0.18) {
          state.bikeY = gBelow.groundY + 0.18;
          if (state.bikeVy < 0) state.bikeVy = 0;
        }
      }
    }

    // 4. Resolve Wooden Ramp Side/Rear Deflection + True-Union Outer Railing + City Wall Colliders!
    const rampSide = promenade.resolveRampSideCollision(state.bikeX, state.bikeY, state.bikeZ, state.bikeVx, state.bikeVz);
    if (rampSide.hit) {
      state.bikeX = rampSide.x;
      state.bikeZ = rampSide.z;
      state.bikeVx = rampSide.vx;
      state.bikeVz = rampSide.vz;
    }

    let gNow = promenade.resolveGround(state.bikeX, state.bikeZ, state.bikeY);
    if (state.bikeGrounded) {
      if (!gNow.inside || gNow.distToEdge < 0.62) {
        const push = Math.max(0, 0.62 - gNow.distToEdge);
        const nx = gNow.edgeNx;
        const nz = gNow.edgeNz;
        state.bikeX += nx * push;
        state.bikeZ += nz * push;
        const vn = state.bikeVx * nx + state.bikeVz * nz;
        if (vn < 0) {
          state.bikeVx -= nx * vn;
          state.bikeVz -= nz * vn;
        }
        gNow = promenade.resolveGround(state.bikeX, state.bikeZ, state.bikeY);
        if (!gNow.inside) {
          state.bikeX = gNow.clampedX;
          state.bikeZ = gNow.clampedZ;
          gNow = promenade.resolveGround(state.bikeX, state.bikeZ, state.bikeY);
        }
      }
    }

    // Check against surrounding vertical storefront/tower/pavilion colliders at rider torso height (y+1.25m),
    // automatically ignoring ALL underground/lower-level decks & roof boxes whose topY < bikeY + 0.95m
    // (eliminates invisible floor-level snags from mkt-lower-front-w/e, sunarch-promenade, bike-loop-deck-*, etc.!)
    this.tmpPos.set(state.bikeX, state.bikeY + 1.25, state.bikeZ);
    this.tmpVel.set(state.bikeVx, 0, state.bikeVz);
    const ignoreLowRoofY = state.bikeY + 0.95;
    const colRes = colSys.resolveSkiffSlide(this.tmpPos, this.tmpVel, 0.64, (id, topY) =>
      topY < ignoreLowRoofY ||
      id.startsWith("bike-loop-deck-") ||
      id.startsWith("mkt-lower-front-") ||
      id === "sunarch-promenade" ||
      id === "transfer-pavilion-deck" ||
      id === "pier-sun-arch",
    );
    if (colRes.hit && Math.abs(colRes.normalY) < 0.55) {
      state.bikeX = this.tmpPos.x;
      state.bikeZ = this.tmpPos.z;
      state.bikeVx = this.tmpVel.x;
      state.bikeVz = this.tmpVel.z;
      gNow = promenade.resolveGround(state.bikeX, state.bikeZ, state.bikeY);
    }

    // 5. UNCONDITIONAL Front & Rear Wheel Ground Catch & Hard Max-Airborne Guarantee (<= 3.0s, 0.00m underground!)
    const fDirX = -Math.sin(state.bikeYaw);
    const fDirZ = -Math.cos(state.bikeYaw);
    const gFront = promenade.resolveGround(state.bikeX + fDirX * HALF_WHEELBASE, state.bikeZ + fDirZ * HALF_WHEELBASE, state.bikeY);
    const gRear = promenade.resolveGround(state.bikeX - fDirX * HALF_WHEELBASE, state.bikeZ - fDirZ * HALF_WHEELBASE, state.bikeY);
    const targetGroundY = gNow.inside ? (gFront.groundY + gRear.groundY) * 0.5 : gNow.groundY;

    if (state.bikeGrounded) {
      this.airborneTime = 0;
      state.bikeY = targetGroundY;
      state.bikeVy = 0;
      state.bikeWingsOpen = false;
    } else if (gNow.inside && state.bikeVy <= 1.2 && state.bikeY <= targetGroundY + 0.16) {
      // Unconditional cushioned spring landing — NEVER deadlocks or drops through deck!
      state.bikeY = targetGroundY;
      this.suspensionVel = Math.max(-2.2, state.bikeVy * 0.22);
      state.bikeVy = 0;
      state.bikeGrounded = true;
      state.bikeWingsOpen = false;
      this.airborneTime = 0;
      events.landed = true;
    } else if (this.airborneTime >= 2.95) {
      // Hard mathematical safety invariant: guarantees maxAirborneDuration <= 3.0s under ANY chaotic input!
      if (!gNow.inside) {
        state.bikeX = gNow.clampedX + gNow.edgeNx * 2.0;
        state.bikeZ = gNow.clampedZ + gNow.edgeNz * 2.0;
        gNow = promenade.resolveGround(state.bikeX, state.bikeZ, state.bikeY);
      }
      state.bikeY = gNow.groundY;
      state.bikeVy = 0;
      state.bikeGrounded = true;
      state.bikeWingsOpen = false;
      this.airborneTime = 0;
      events.landed = true;
    } else if (gNow.inside && state.bikeY < targetGroundY) {
      // Hard floor invariant: inside deck boundary can NEVER sit below ground surface!
      state.bikeY = targetGroundY;
      state.bikeVy = 0;
      state.bikeGrounded = true;
      state.bikeWingsOpen = false;
      this.airborneTime = 0;
      events.landed = true;
    } else if (!gNow.inside && state.bikeY < gNow.groundY + 0.18) {
      state.bikeY = gNow.groundY + 0.18;
      if (state.bikeVy < 0) state.bikeVy = 0;
    }

    // Spring-damped suspension rebound
    this.suspensionVel += (-95 * this.suspensionBounce - 14 * this.suspensionVel) * dt;
    this.suspensionBounce = THREE.MathUtils.clamp(this.suspensionBounce + this.suspensionVel * dt, -0.14, 0.12);

    // 6. Wheel-Ground Pitch & Dynamic Cornering Lean (up to 22°!)
    const slopePitch = state.bikeGrounded
      ? Math.atan2(gFront.groundY - gRear.groundY, HALF_WHEELBASE * 2)
      : THREE.MathUtils.clamp(state.bikeVy * 0.048, -0.32, 0.36);
    state.bikePitch = THREE.MathUtils.lerp(state.bikePitch, slopePitch, 1 - Math.exp(-15 * dt));

    const spd = Math.hypot(state.bikeVx, state.bikeVz);
    state.bikeSpeed = spd;
    const speedFactor = THREE.MathUtils.clamp(spd / 10.5, 0, 1);
    const targetRoll = input.steer * (22 * PI / 180) * speedFactor;
    state.bikeRoll = THREE.MathUtils.lerp(state.bikeRoll, targetRoll, 1 - Math.exp(-11 * dt));

    // Exact telemetry for bike wheel-to-ground accuracy
    state.bikeGroundError = state.bikeGrounded ? Math.round(Math.abs(state.bikeY - targetGroundY) * 1000) / 1000 : 0;

    // 7. Update Visual Joints (Wheels, Crank/IK Legs, Dynamo, Scarf, Folding Wings)
    const signedSpd = state.bikeVx * fDirX + state.bikeVz * fDirZ;
    this.position.set(state.bikeX, state.bikeY, state.bikeZ);
    this.yaw = state.bikeYaw;
    this.pitch = state.bikePitch;
    this.roll = state.bikeRoll;
    this.wheelSpin += (signedSpd / WHEEL_R) * dt;
    this.crankAngle += (signedSpd / (WHEEL_R * 1.45)) * dt;
    this.dynamoSpin += (2.0 + spd * 2.2 + (input.sprint ? 6.5 : 0)) * dt;
    this.wingDeploy = THREE.MathUtils.lerp(this.wingDeploy, state.bikeWingsOpen ? 1 : 0, 1 - Math.exp(-(state.bikeWingsOpen ? 16 : 11) * dt));
    state.bikeWingAmount = this.wingDeploy;
    this.sprintLean = THREE.MathUtils.lerp(this.sprintLean, input.sprint && spd > 3 ? 1 : 0, 1 - Math.exp(-8 * dt));
    this.speedVisual = spd;
    this.lastSurface = gNow.surfaceType;
    events.surface = gNow.surfaceType;

    this.updateScarf(dt, spd, input.steer, state.worldTime);

    // 8. Street Surface FX: Flower Petals / Wet-Stone Water Splashes / Sprint Wind Sparks!
    this.particleTimer -= dt;
    if (this.particleTimer <= 0 && spd > 2.8) {
      if (state.bikeGrounded && gNow.surfaceType === "flowers") {
        this.particleTimer = 0.065;
        fx.emitStreetBurst(state.bikeX, state.bikeY + 0.2, state.bikeZ, "petals");
      } else if (state.bikeGrounded && gNow.surfaceType === "wet_stone") {
        this.particleTimer = 0.055;
        fx.emitStreetBurst(state.bikeX, state.bikeY + 0.15, state.bikeZ, "splash");
      } else if (state.bikeWingsOpen || (input.sprint && spd > 9)) {
        this.particleTimer = 0.045;
        fx.emitBoostSpark(state.bikeX - fDirX * 0.9, state.bikeY + 0.95, state.bikeZ - fDirZ * 0.9, -fDirX * 0.6, 0.1, -fDirZ * 0.6);
      }
    }

    // 9. Brass Thumb Bell ('H') -> Nearby Citizens Wave & Spawn Cheer Bubbles!
    if (input.bell) {
      this.bellPulse = 1.0;
      state.bikeBellRings++;
      events.bellRang = true;
      events.cheeredCitizens = promenade.triggerCitizenCheer(state.bikeX, state.bikeY, state.bikeZ, 17.5);
      for (const ch of events.cheeredCitizens) {
        fx.emitStreetBurst(ch.x, ch.y, ch.z, "cheer");
      }
    }

    // 10. Relay Check: Arriving near the glowing Brass Transfer Pavilion completes Land Leg!
    const distPav = Math.hypot(
      state.bikeX - promenade.transferPavilionPos.x,
      state.bikeZ - promenade.transferPavilionPos.z,
    );
    if (distPav < 6.4) {
      events.reachedTransferPavilion = true;
    }

    return events;
  }

  private updateScarf(dt: number, speed: number, steer: number, worldTime: number): void {
    // Organic skyport sea-breeze S-curve flutter: drapes naturally downward behind the shoulders at rest,
    // and streams cleanly backward horizontally in the slipstream during sprinting & ramp wing-glides!
    // (+rotation.x rotates +Z backward scarf downward, counter-compensating negative torso lean!)
    const windFactor = THREE.MathUtils.clamp(speed / 5.5, 0, 1);
    const breeze = Math.min(1.4, 0.28 + speed / 11.0);
    const rate = 1 - Math.exp(-13 * dt);
    const glidePitchComp =
      0.36 + this.sprintLean * 0.20 + this.wingDeploy * 0.24 - THREE.MathUtils.clamp(this.pitch, -0.35, 0.42) * 0.65;
    const basePitch = THREE.MathUtils.lerp(0.84, glidePitchComp, windFactor);
    const segBias = THREE.MathUtils.lerp(0.11, 0.015, windFactor);
    for (let i = 0; i < 5; i++) {
      const sCurveBias =
        (i === 0 ? 0.18 : i === 1 ? 0.14 : i === 2 ? -0.10 : i === 3 ? -0.12 : 0.10) *
        windFactor *
        (1.1 - Math.min(0.55, speed * 0.035));
      const waveY =
        sCurveBias +
        Math.sin(worldTime * (4.2 + speed * 0.76) - i * 1.05) * (0.14 + i * 0.042) * breeze +
        steer * 0.20;
      const rawWaveP =
        i === 0
          ? basePitch + Math.cos(worldTime * (3.6 + speed * 0.62)) * 0.055 * breeze
          : segBias + Math.cos(worldTime * (3.6 + speed * 0.62) - i * 0.92) * 0.045 * breeze;
      const waveP = i === 0 ? THREE.MathUtils.clamp(rawWaveP, 0.04, 0.96) : THREE.MathUtils.clamp(rawWaveP, -0.06, 0.18);
      this.scarfYaws[i] = THREE.MathUtils.lerp(this.scarfYaws[i]!, waveY, rate);
      this.scarfPitches[i] = THREE.MathUtils.lerp(this.scarfPitches[i]!, waveP, rate);
    }
  }
}
