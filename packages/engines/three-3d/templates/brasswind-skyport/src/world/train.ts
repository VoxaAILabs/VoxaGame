import * as THREE from "three";
import { glow, PALETTE, paint, PI, TAU, type WorldBuilder } from "../scene/builder.ts";
import type { SkyportFxOverlay } from "../scene/fx.ts";
import type { RunState } from "../types.ts";
import { domeCopper, metal, plates, timber } from "./architecture.ts";
import { SkyportRailNetwork } from "./railNetwork.ts";

export interface TrainInput {
  throttle: number;    // -1..1 (W/S)
  toggleCruise: boolean; // Space edge: toggle Scenic Auto-Cruise sightseeing mode!
  boost: boolean;      // Shift steam overpressure
  whistle: boolean;    // H edge
  deliver: boolean;    // E edge
}

export interface TrainEvents {
  cruiseToggled: boolean;
  autoCruiseActive: boolean;
  whistleBlown: boolean;
  parcelLaunched: boolean;
  parcelDelivered: boolean;
  deliveredStationName: { en: string; zh: string } | null;
  waterfallMist: boolean;
  curveSparks: boolean;
}

interface CarPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
}

const RAIL_GAUGE_HALF = SkyportRailNetwork.RAIL_GAUGE * 0.5;
const RAIL_TOP = SkyportRailNetwork.RAIL_TOP_OFFSET;

/**
 * Hero 1-Locomotive + 2-Coach Articulated Crimson & Brass Steam Sky-Train!
 *  - Car 0: Riveted Crimson Steam Locomotive with brass boiler bands, tall fluted smokestack,
 *    glowing headlamp, wrought-iron cowcatcher, 4 spoked wheelsets & REAL reciprocating brass piston rods!
 *  - Car 1: Peacock-Glass Dome Observation Mail Coach with side-mounted brass spring-launcher arm
 *    + interior First-Person Panoramic Observation Window camera mount!
 *  - Car 2: Open Timber-Slatted Cargo & Flower Caboose overflowing with blossom barrels, wax-sealed crates & ruby tail lamps!
 *  - Multi-Bogie Arc-Length Articulation keeps EVERY wheelset flush on top of the twin steel rails!
 */
export class BrassSteamSkyTrain {
  public readonly locoPose: CarPose = { x: 24, y: 10.5, z: 6, yaw: 0, pitch: 0, roll: 0 };
  public readonly coach1Pose: CarPose = { x: 18, y: 10.2, z: 1, yaw: 0, pitch: 0, roll: 0 };
  public readonly coach2Pose: CarPose = { x: 12, y: 10.0, z: -4, yaw: 0, pitch: 0, roll: 0 };

  public s = 26.0;    // Current arc-length of Locomotive center along ~1,000m Grand Tour loop!
  public speed = 15.0;
  public autoCruise = true;

  private wheelPhase = 0;
  private mailArmPulse = 0;
  private whistleSteamTimer = 0;
  private steamEmitTimer = 0;
  private sparkEmitTimer = 0;
  private deliverCooldown = 0;

  // Flying spring-ejected wax-sealed mail parcel from Coach 1 to trackside station mailbox!
  private flyingParcel = {
    active: false,
    x: 0,
    y: -999,
    z: 0,
    startX: 0,
    startY: 0,
    startZ: 0,
    endX: 0,
    endY: 0,
    endZ: 0,
    age: 0,
    dur: 0.58,
    stationName: { en: "", zh: "" },
  };

  constructor(b: WorldBuilder) {
    this.buildLocomotive(b);
    this.buildObservationCoach(b);
    this.buildFlowerCargoCaboose(b);
    this.buildFlyingMailParcel(b);
  }

  private drawSpokedRailWheel(b: WorldBuilder, r: number): void {
    // Crimson spoked wheel with gleaming steel tire flange resting at exact local y = -r (0.000 on rail top!)
    b.tor(0, 0, 0, r - 0.04, 0.048, metal(PALETTE.pewter), 0, PI * 0.5, 18);
    b.tor(0, 0, 0, r - 0.085, 0.032, PALETTE.vermilion, 0, PI * 0.5, 16);
    b.disc(0, 0, 0, r * 0.28, 0.08, metal(PALETTE.brass), 10);
    for (let i = 0; i < 5; i++) {
      b.cyl(0, 0, 0, 0.018, (r - 0.09) * 2, PALETTE.brass, 4, 1, (i * PI) / 5);
    }
  }

  private buildLocomotive(b: WorldBuilder): void {
    b.district = 0;
    // Root joint anchored on rail top (local y = 0 = EXACT rail top surface!)
    b.joint(
      (o) => {
        o.position.set(this.locoPose.x, this.locoPose.y + RAIL_TOP, this.locoPose.z);
        o.rotation.order = "YXZ";
        o.rotation.set(this.locoPose.pitch, this.locoPose.yaw, this.locoPose.roll);
      },
      () => {
        // 1. Heavy dark-iron chassis frame, wrought-iron cowcatcher & front buffer beam
        b.box(0, 0.66, 0.1, 1.92, 0.34, 4.95, plates(PALETTE.rail, 4, 1));
        b.box(0, 0.86, 0.1, 2.04, 0.10, 5.10, metal(PALETTE.brass, 4));
        // Angled wrought-iron cowcatcher pilot at front (+Z is forward travel direction!)
        b.cyl(0, 0.34, 2.78, 0.96, 0.82, metal(PALETTE.rail), 3, 0.08, PI * 0.5, PI);
        for (const s of [-0.55, 0, 0.55]) {
          b.beam([s * 1.1, 0.64, 2.52], [s * 0.35, 0.12, 3.12], 0.032, PALETTE.brass);
        }
        // Twin front brass spring buffers
        for (const s of [-0.66, 0.66]) {
          b.cyl(s, 0.68, 2.66, 0.12, 0.28, metal(PALETTE.brass), 10, 1, PI * 0.5);
        }

        // 2. Riveted Crimson Cylindrical Steam Boiler + 5 Polished Brass Bands + Golden Steam Domes!
        b.cyl(0, 1.56, 0.58, 0.86, 3.45, plates(PALETTE.terracotta, 4, 2), 20, 1, PI * 0.5);
        b.cyl(0, 1.56, 2.34, 0.88, 0.45, metal(PALETTE.rail), 20, 0.94, PI * 0.5); // smokebox front
        b.oval(0, 1.56, 2.58, 0.68, 0.68, 0.22, metal(PALETTE.bronze), 14);
        // 5 gleaming brass boiler hoops
        for (const bz of [-0.9, -0.2, 0.5, 1.2, 1.9]) {
          b.tor(0, 1.56, bz, 0.87, 0.045, PALETTE.gold, 0, 0, 20);
        }
        // Polished golden brass steam dome & sand dome on boiler crown
        b.cyl(0, 2.52, 0.72, 0.42, 0.64, metal(PALETTE.gold), 16, 0.82);
        b.oval(0, 2.86, 0.72, 0.36, 0.28, 0.36, metal(PALETTE.gold), 14);
        b.cyl(0, 2.48, -0.25, 0.34, 0.48, metal(PALETTE.brass), 14, 0.88);
        // Brass twin steam whistle organ pipes!
        b.cyl(0.24, 2.68, -0.62, 0.055, 0.62, metal(PALETTE.gold), 8);
        b.cyl(0.36, 2.62, -0.62, 0.045, 0.50, metal(PALETTE.gold), 8);

        // Tall fluted iron smokestack with flared brass crown rim!
        b.cyl(0, 2.68, 2.02, 0.24, 1.15, metal(PALETTE.rail), 14, 1.32);
        b.tor(0, 3.26, 2.02, 0.33, 0.055, PALETTE.brass, 0, 0, 16);

        // Glowing warm-gold cyclops brass headlamp on smokebox front!
        b.cyl(0, 2.18, 2.56, 0.24, 0.36, metal(PALETTE.brass), 12, 0.9, PI * 0.5);
        b.oval(0, 2.18, 2.74, 0.21, 0.21, 0.08, glow(PALETTE.hotGlow, 1.35), 12);

        // 3. Arched-Window Crimson & Mahogany Engineer Cab + Firebox Glow + Fluttering Roof Pennant!
        b.box(0, 1.88, -1.62, 2.02, 1.92, 1.72, plates(PALETTE.terracotta, 2, 2));
        // Arched warm glowing cab side & front windows
        b.box(0, 2.18, -1.62, 2.08, 0.88, 1.24, glow(PALETTE.warmGlow, 0.72));
        b.box(0, 2.18, -0.74, 1.56, 0.82, 0.10, glow(PALETTE.warmGlow, 0.78));
        // Brass cab window mullions & silhouette of little skyport train driver!
        b.oval(0.32, 2.05, -1.55, 0.16, 0.20, 0.16, PALETTE.rail, 8);
        b.cyl(0.32, 2.24, -1.55, 0.20, 0.12, PALETTE.bronze, 8);
        // Curved brass-trimmed arched cab roof overhanging rear
        b.box(0, 2.94, -1.68, 2.30, 0.16, 2.12, domeCopper(PALETTE.bronze, 3, 2));
        b.box(0, 3.04, -1.68, 2.34, 0.07, 2.16, PALETTE.brass);
        // Fluttering crimson swallowtail roof pennant!
        b.cyl(0, 3.35, -0.82, 0.032, 0.72, PALETTE.brass, 6);
        b.joint(
          (po, t) => {
            po.rotation.y = Math.sin(t * 9.5) * 0.24;
          },
          () => {
            b.box(0, 3.55, -1.22, 0.04, 0.34, 0.82, PALETTE.vermilion);
          },
        );

        // 4. 4 Spoked Driving Wheelsets (flush on rail top y = 0!) + REAL RECIPROCATING BRASS PISTON & SIDE RODS!
        const wheelZs = [-1.55, -0.35, 0.85, 1.95];
        const wheelRs = [0.46, 0.56, 0.56, 0.38];
        for (let wi = 0; wi < wheelZs.length; wi++) {
          const wz = wheelZs[wi]!;
          const wr = wheelRs[wi]!;
          b.at(0, wr, wz, () => {
            b.joint(
              (wo) => {
                wo.rotation.x = this.wheelPhase * (0.56 / wr);
              },
              () => {
                b.cyl(0, 0, 0, 0.075, RAIL_GAUGE_HALF * 2.08, metal(PALETTE.steel), 8, 1, 0, 0, PI * 0.5);
                for (const s of [-1, 1]) {
                  b.at(s * RAIL_GAUGE_HALF, 0, 0, () => {
                    this.drawSpokedRailWheel(b, wr);
                  });
                }
              },
            );
          });
        }

        // Left & Right Brass Steam Cylinder Chests + Animated Reciprocating Connecting Rods & Coupling Rods!
        for (const s of [-1, 1]) {
          // Brass cylinder block flanking smokebox
          b.cyl(s * 0.92, 0.58, 1.85, 0.28, 0.86, metal(PALETTE.brass), 12, 1, PI * 0.5);
          b.tor(s * 0.92, 0.58, 2.28, 0.26, 0.045, PALETTE.gold, 0, 0, 12);

          // Coupling side-rod orbiting with driving crank pins!
          b.at(s * (RAIL_GAUGE_HALF + 0.14), 0.56, 0.25, () => {
            b.joint(
              (ro) => {
                const ph = this.wheelPhase + (s > 0 ? 0 : PI * 0.5);
                ro.position.set(0, Math.cos(ph) * 0.24, Math.sin(ph) * 0.24);
              },
              () => {
                b.box(0, 0, 0, 0.065, 0.11, 2.55, metal(PALETTE.gold));
                b.disc(0, 0, -0.60, 0.09, 0.10, PALETTE.bronze, 8);
                b.disc(0, 0, 0.60, 0.09, 0.10, PALETTE.bronze, 8);
              },
            );
          });

          // Reciprocating piston crosshead rod sliding cleanly in & out of brass cylinder!
          b.at(s * (RAIL_GAUGE_HALF + 0.21), 0.58, 1.35, () => {
            b.joint(
              (po) => {
                const ph = this.wheelPhase + (s > 0 ? 0 : PI * 0.5);
                po.position.set(0, 0, Math.sin(ph) * 0.24);
              },
              () => {
                b.cyl(0, 0, 0.15, 0.048, 0.85, metal(PALETTE.pewter), 8, 1, PI * 0.5);
                b.box(0, 0, -0.25, 0.12, 0.16, 0.26, PALETTE.brass);
              },
            );
          });
        }
      },
    );
  }

  private buildObservationCoach(b: WorldBuilder): void {
    b.district = 0;
    // Car 1: Peacock-Glass Dome Observation Mail Coach + Spring-Loaded Mail Launcher Arm!
    b.joint(
      (o) => {
        o.position.set(this.coach1Pose.x, this.coach1Pose.y + RAIL_TOP, this.coach1Pose.z);
        o.rotation.order = "YXZ";
        o.rotation.set(this.coach1Pose.pitch, this.coach1Pose.yaw, this.coach1Pose.roll);
      },
      () => {
        // Underframe + twin 2-axle bogies flush on rail top
        b.box(0, 0.58, 0, 1.96, 0.28, 4.9, plates(PALETTE.rail, 4, 1));
        b.box(0, 0.74, 0, 2.08, 0.09, 5.1, metal(PALETTE.brass, 4));
        for (const bz of [-1.62, 1.62]) {
          b.box(0, 0.42, bz, 1.68, 0.22, 1.05, metal(PALETTE.bronze));
          for (const oz of [-0.36, 0.36]) {
            b.at(0, 0.36, bz + oz, () => {
              b.joint(
                (wo) => {
                  wo.rotation.x = this.wheelPhase * (0.56 / 0.36);
                },
                () => {
                  b.cyl(0, 0, 0, 0.06, RAIL_GAUGE_HALF * 2.06, metal(PALETTE.steel), 8, 1, 0, 0, PI * 0.5);
                  for (const s of [-1, 1]) {
                    b.at(s * RAIL_GAUGE_HALF, 0, 0, () => this.drawSpokedRailWheel(b, 0.36));
                  }
                },
              );
            });
          }
        }

        // Crimson & cream lower coach paneling + panoramic peacock-glass arched windows!
        b.box(0, 1.24, 0, 2.02, 0.92, 4.15, plates(PALETTE.terracotta, 4, 1));
        b.box(0, 1.24, 0, 2.06, 0.14, 4.2, PALETTE.gold); // gold coach pinstripe!
        b.box(0, 2.06, 0, 1.98, 0.86, 4.02, paint(PALETTE.cream, 10, 4, 1)); // warm-lit & peacock arched panoramic windows!
        // Brass roof cornice + curved Peacock-Teal Glass Skylight Observation Dome!
        b.box(0, 2.56, 0, 2.18, 0.16, 4.45, domeCopper(PALETTE.verdigris, 4, 1));
        b.cyl(0, 2.74, 0, 0.86, 3.1, paint(PALETTE.aqua, 12, 4, 1), 14, 1, PI * 0.5);
        for (const rz of [-1.4, -0.7, 0, 0.7, 1.4]) {
          b.tor(0, 2.74, rz, 0.88, 0.04, PALETTE.brass, 0, 0, 16);
        }
        // Brass roof luggage railing & end observation balconies!
        for (const ez of [-2.35, 2.35]) {
          b.card(0, 1.22, ez, 1.92, 0.84, paint(PALETTE.white, 16, 2, 1));
          b.box(0, 1.66, ez, 1.96, 0.07, 0.08, PALETTE.brass);
          for (const s of [-0.9, 0.9]) {
            b.cyl(s, 1.66, ez, 0.045, 1.72, PALETTE.brass, 6);
          }
        }

        // Articulated Side-Mounted Brass Mechanical Spring Mail-Launcher Arm (flips out on 'E' / 'Space'!)
        for (const side of [-1, 1]) {
          b.at(side * 1.04, 1.42, 0.35, () => {
            b.joint(
              (ao) => {
                ao.rotation.z = -side * this.mailArmPulse * 1.25;
                ao.rotation.y = side * this.mailArmPulse * 0.35;
              },
              () => {
                b.box(side * 0.18, 0, 0, 0.42, 0.14, 0.18, metal(PALETTE.gold));
                b.box(side * 0.42, 0.08, 0, 0.24, 0.26, 0.32, PALETTE.vermilion);
              },
            );
          });
        }
      },
    );
  }

  private buildFlowerCargoCaboose(b: WorldBuilder): void {
    b.district = 0;
    // Car 2: Open Timber-Slatted Cargo & Flower Caboose with flower barrels, wax crates, spare brass gears & ruby tail lamps!
    b.joint(
      (o) => {
        o.position.set(this.coach2Pose.x, this.coach2Pose.y + RAIL_TOP, this.coach2Pose.z);
        o.rotation.order = "YXZ";
        o.rotation.set(this.coach2Pose.pitch, this.coach2Pose.yaw, this.coach2Pose.roll);
      },
      () => {
        // Underframe + twin wheelsets
        b.box(0, 0.56, 0, 1.92, 0.26, 4.4, plates(PALETTE.rail, 4, 1));
        b.box(0, 0.72, 0, 2.02, 0.09, 4.55, metal(PALETTE.bronze));
        for (const wz of [-1.35, 1.35]) {
          b.at(0, 0.36, wz, () => {
            b.joint(
              (wo) => {
                wo.rotation.x = this.wheelPhase * (0.56 / 0.36);
              },
              () => {
                b.cyl(0, 0, 0, 0.06, RAIL_GAUGE_HALF * 2.06, metal(PALETTE.steel), 8, 1, 0, 0, PI * 0.5);
                for (const s of [-1, 1]) {
                  b.at(s * RAIL_GAUGE_HALF, 0, 0, () => this.drawSpokedRailWheel(b, 0.36));
                }
              },
            );
          });
        }

        // Open mahogany slatted cargo walls + warm honey-oak interior planking & bright brass rails
        b.box(0, 0.84, 0, 1.88, 0.14, 4.15, timber(PALETTE.wood, 3, 2));
        for (const s of [-0.94, 0.94]) {
          b.box(s, 1.32, 0, 0.10, 0.88, 4.12, timber(PALETTE.wood, 4, 1));
          b.box(s, 1.78, 0, 0.14, 0.09, 4.18, PALETTE.gold);
        }
        for (const ez of [-2.05, 2.05]) {
          b.box(0, 1.32, ez, 1.94, 0.88, 0.10, timber(PALETTE.wood, 2, 1));
          b.box(0, 1.78, ez, 1.98, 0.09, 0.14, PALETTE.gold);
        }

        // Overflowing Sunlit Flower-Market Blossom Barrels (vivid crimson, saffron gold, coral peach & lush foliage!)
        for (const [bx, bz, flowerCol] of [
          [-0.45, 1.25, PALETTE.vermilion],
          [0.45, 1.15, PALETTE.gold],
          [-0.42, 0.35, PALETTE.peach],
          [0.42, 0.25, PALETTE.terracotta],
        ] as const) {
          b.cyl(bx, 1.28, bz, 0.34, 0.78, timber(PALETTE.wood, 3, 1), 10);
          b.tor(bx, 1.48, bz, 0.35, 0.03, PALETTE.brass, PI * 0.5, 0, 12);
          b.oval(bx, 1.78, bz, 0.44, 0.30, 0.44, PALETTE.foliage, 8);
          b.oval(bx, 2.00, bz, 0.38, 0.26, 0.38, flowerCol, 8);
        }

        // Wax-Sealed Express Wooden Mail Crates + Gleaming Spare Brass Cogwheel!
        b.box(0.38, 1.36, -0.35, 0.78, 0.82, 0.82, paint(PALETTE.white, 34, 1, 1), 0, 0.18);
        b.box(-0.36, 1.32, -0.95, 0.72, 0.74, 0.76, paint(PALETTE.white, 34, 1, 1), 0, -0.22);
        b.oval(0.38, 1.79, -0.35, 0.12, 0.04, 0.12, PALETTE.ruby, 8);
        b.instance(b.gearRimGeom(12, 0.55, 0.22), b.matrix(0.28, 1.46, -1.35, 0.2, 0.35, 0), 0.56, 0.56, 0.56, metal(PALETTE.gold));

        // Rear guard brake wheel & twin pulsing warm-ruby caboose tail lanterns!
        b.tor(0, 1.92, -2.14, 0.26, 0.035, PALETTE.brass, 0, 0, 12);
        for (const s of [-0.72, 0.72]) {
          b.cyl(s, 1.96, -2.12, 0.11, 0.24, metal(PALETTE.bronze), 8);
          b.oval(s, 1.96, -2.22, 0.12, 0.14, 0.10, glow(PALETTE.vermilion, 1.25), 10);
        }
      },
    );
  }

  private buildFlyingMailParcel(b: WorldBuilder): void {
    b.district = 0;
    b.joint(
      (o, t) => {
        if (!this.flyingParcel.active) {
          o.scale.setScalar(0.0001);
          o.position.set(0, -999, 0);
          return;
        }
        o.scale.setScalar(1);
        o.position.set(this.flyingParcel.x, this.flyingParcel.y, this.flyingParcel.z);
        o.rotation.set(t * 5.2, t * 7.4, t * 3.8);
      },
      () => {
        b.box(0, 0, 0, 0.58, 0.54, 0.58, paint(PALETTE.white, 34, 1, 1));
        b.oval(0, 0.29, 0, 0.12, 0.04, 0.12, PALETTE.ruby, 8);
      },
    );
  }

  public resetToShowcase(rail: SkyportRailNetwork, state: RunState): void {
    // Menu / Cover Hero Composition: 3-car crimson steam train framed dead-center inside Grand Sun-Arch opening!
    this.s = rail.showcaseStartS;
    this.speed = 15.0;
    this.autoCruise = true;
    this.syncCarPoses(rail, 0, true);
    this.syncState(state, rail);
  }

  public resetToTownCenter(rail: SkyportRailNetwork, state: RunState): void {
    // Active Gameplay Start: right at the Rear Grand Sun-Arch Canyon entrance heading through town center toward stn-canyon & Waterfall Viaduct!
    this.s = rail.townCenterStartS;
    this.speed = 15.0;
    this.autoCruise = true;
    this.syncCarPoses(rail, 0, true);
    this.syncState(state, rail);
  }

  public update(
    dt: number,
    state: RunState,
    rail: SkyportRailNetwork,
    fx: SkyportFxOverlay,
    isActive: boolean,
    input: TrainInput,
    isTitleMenu: boolean,
  ): TrainEvents {
    const events: TrainEvents = {
      cruiseToggled: false,
      autoCruiseActive: this.autoCruise,
      whistleBlown: false,
      parcelLaunched: false,
      parcelDelivered: false,
      deliveredStationName: null,
      waterfallMist: false,
      curveSparks: false,
    };

    this.deliverCooldown = Math.max(0, this.deliverCooldown - dt);
    this.mailArmPulse = Math.max(0, this.mailArmPulse - dt * 2.8);
    this.whistleSteamTimer = Math.max(0, this.whistleSteamTimer - dt);

    if (isTitleMenu) {
      // Concept C Hero Composition: Steam train cruising majestically right across the front-right Stone Viaduct toward Waterfall!
      this.s = rail.showcaseStartS + Math.sin(state.worldTime * 0.18) * 3.2;
      this.speed = 11.5;
    } else if (isActive) {
      // Space toggles relaxed 15 m/s Scenic Auto-Cruise Sightseeing Mode across the ~1,000m Grand Tour!
      if (input.toggleCruise) {
        this.autoCruise = !this.autoCruise;
        events.cruiseToggled = true;
        events.autoCruiseActive = this.autoCruise;
      }

      // Real player throttle / air-brake / steam overpressure boost (smoothly blends with Auto-Cruise!)
      const maxSpd = input.boost ? 28.0 : 20.0;
      const revMax = -8.5;
      if (input.throttle > 0.05 || input.boost) {
        const accel = input.boost ? 20.0 : 14.0;
        const target = input.boost ? maxSpd : maxSpd * Math.max(0.55, input.throttle);
        this.speed = THREE.MathUtils.lerp(this.speed, target, 1 - Math.exp(-3.0 * dt));
        if (this.speed < target) this.speed = Math.min(target, this.speed + accel * 0.55 * dt);
      } else if (input.throttle < -0.05) {
        // Braking disengages Auto-Cruise so player can stop cleanly anywhere to admire a landmark!
        this.autoCruise = false;
        events.autoCruiseActive = false;
        if (this.speed > 0.4) {
          this.speed = Math.max(0, this.speed + 24.0 * input.throttle * dt);
        } else {
          this.speed = Math.max(revMax, this.speed + 10.5 * input.throttle * dt);
        }
      } else if (this.autoCruise) {
        // Effortless panoramic 15 m/s sightseeing cruise around the entire 1,000m skyport!
        this.speed = THREE.MathUtils.lerp(this.speed, 15.0, 1 - Math.exp(-2.2 * dt));
      } else {
        this.speed *= Math.exp(-0.24 * dt);
        if (Math.abs(this.speed) < 0.15) this.speed = 0;
      }

      // Dual-Tone Brass Steam Whistle ('H') -> Crisp Cotton-Ball Steam Plume Burst!
      if (input.whistle) {
        this.whistleSteamTimer = 0.75;
        state.trainWhistles++;
        events.whistleBlown = true;
      }

      // Spring-Loaded Mail Launcher Arm ('E') -> Fires wax-sealed parcel into nearest trackside station mailbox!
      if (input.deliver && this.deliverCooldown <= 0 && !this.flyingParcel.active) {
        this.mailArmPulse = 1.0;
        this.deliverCooldown = 0.65;
        events.parcelLaunched = true;

        let bestSt = rail.stations[0]!;
        let bestD = Infinity;
        for (const st of rail.stations) {
          const d = Math.hypot(this.coach1Pose.x - st.mailboxX, this.coach1Pose.z - st.mailboxZ);
          if (d < bestD) {
            bestD = d;
            bestSt = st;
          }
        }
        if (bestD <= 38.0) {
          this.flyingParcel.active = true;
          this.flyingParcel.startX = this.coach1Pose.x;
          this.flyingParcel.startY = this.coach1Pose.y + 1.5;
          this.flyingParcel.startZ = this.coach1Pose.z;
          this.flyingParcel.x = this.coach1Pose.x;
          this.flyingParcel.y = this.coach1Pose.y + 1.5;
          this.flyingParcel.z = this.coach1Pose.z;
          this.flyingParcel.endX = bestSt.mailboxX;
          this.flyingParcel.endY = bestSt.mailboxY;
          this.flyingParcel.endZ = bestSt.mailboxZ;
          this.flyingParcel.age = 0;
          this.flyingParcel.dur = 0.52;
          this.flyingParcel.stationName = { en: bestSt.nameEn, zh: bestSt.nameZh };
        }
      }
    } else {
      // Autonomous Living World Cruise whenever player is riding Bike or flying Skiff!
      this.speed = THREE.MathUtils.lerp(this.speed, 13.5, 1 - Math.exp(-1.8 * dt));
    }

    // Advance locomotive smoothly along our single continuous ~1,000m Grand Tour loop!
    if (!isTitleMenu) {
      const trackLen = rail.getTrackLength();
      this.s = ((this.s + this.speed * dt) % trackLen + trackLen) % trackLen;
    }

    this.wheelPhase += (this.speed / 0.56) * dt;
    this.syncCarPoses(rail, dt, false);
    this.syncState(state, rail);

    // Update flying spring-launched mail parcel arc -> burst daylight fireworks on mailbox hit!
    if (this.flyingParcel.active) {
      this.flyingParcel.age += dt;
      const u = Math.min(1, this.flyingParcel.age / this.flyingParcel.dur);
      this.flyingParcel.x = THREE.MathUtils.lerp(this.flyingParcel.startX, this.flyingParcel.endX, u);
      this.flyingParcel.z = THREE.MathUtils.lerp(this.flyingParcel.startZ, this.flyingParcel.endZ, u);
      this.flyingParcel.y =
        THREE.MathUtils.lerp(this.flyingParcel.startY, this.flyingParcel.endY, u) + Math.sin(u * PI) * 3.8;
      if (u >= 1) {
        this.flyingParcel.active = false;
        state.trainDeliveries++;
        events.parcelDelivered = true;
        events.deliveredStationName = this.flyingParcel.stationName;
        fx.triggerFireworks(this.flyingParcel.endX, this.flyingParcel.endY, this.flyingParcel.endZ, true);
      }
    }

    // Compact Short-Lived Cotton-Ball Steam Puffs Anchored Precisely to the Locomotive Brass Smokestack Rim!
    // Gently throttled during title/autonomous cruise so puffs NEVER scatter across the plaza or cover shot!
    const puffInterval =
      this.whistleSteamTimer > 0
        ? 0.065
        : isActive && !isTitleMenu
          ? Math.max(0.11, 0.22 - Math.abs(this.speed) * 0.0036)
          : 0.30;
    this.steamEmitTimer -= dt;
    if (this.steamEmitTimer <= 0) {
      this.steamEmitTimer = puffInterval;
      const fwdX = Math.sin(this.locoPose.yaw);
      const fwdZ = Math.cos(this.locoPose.yaw);
      const cosP = Math.cos(this.locoPose.pitch);
      const stackX = this.locoPose.x + fwdX * 2.02 * cosP;
      const stackY = this.locoPose.y + RAIL_TOP + 3.34 - Math.sin(this.locoPose.pitch) * 2.02;
      const stackZ = this.locoPose.z + fwdZ * 2.02 * cosP;
      const bigWhistle = this.whistleSteamTimer > 0;
      fx.emitTrainSteam(
        stackX,
        stackY,
        stackZ,
        -fwdX * (0.75 + Math.abs(this.speed) * 0.045),
        bigWhistle ? 3.2 : 1.75 + Math.abs(this.speed) * 0.032,
        -fwdZ * (0.75 + Math.abs(this.speed) * 0.045),
        bigWhistle ? 1.55 : 0.92 + Math.abs(this.speed) * 0.014,
      );
    }

    // Waterfall Arch Crossing Mist Spray & High-Speed Curve Wheel-Rail Sparks!
    const distWaterfall = Math.hypot(this.locoPose.x - rail.waterfallPos.x, this.locoPose.z - rail.waterfallPos.z);
    if (distWaterfall < 8.5) {
      events.waterfallMist = true;
      if (Math.random() < 0.45) {
        fx.emitStreetBurst(this.locoPose.x, this.locoPose.y + 1.2, this.locoPose.z, "splash");
      }
    }

    this.sparkEmitTimer -= dt;
    const locoCurv = Math.abs(rail.sampleTrack(this.s).curvature);
    if (Math.abs(this.speed) > 13.5 && locoCurv > 0.024 && this.sparkEmitTimer <= 0) {
      this.sparkEmitTimer = 0.06;
      events.curveSparks = true;
      fx.emitBoostSpark(this.locoPose.x, this.locoPose.y + 0.25, this.locoPose.z, -Math.sin(this.locoPose.yaw) * 0.5, 0.35, -Math.cos(this.locoPose.yaw) * 0.5);
    }

    return events;
  }

  /**
   * Computes exact world-space camera position & lookAt target mounted cleanly on Coach 1's
   * raised forward panoramic observation cupola (100% clear of opaque glass roof & above loco cab!)
   * so players look straight over the crimson boiler, fluttering pennant, puffing smokestack & viaduct ahead!
   */
  /**
   * Computes exact world-space camera position & lookAt target mounted cleanly on the
   * Locomotive's open forward brass prow lookout (z=+2.86, y=RAIL_TOP+2.58):
   * 100% UNOBSTRUCTED panoramic view straight down the gleaming twin steel rails, elevated viaduct arches,
   * giant Sun-Arch gears, waterfall arches & cloud sea — ZERO steam dome or smokestack blocking!
   */
  public getFirstPersonCabinCamera(outPos: THREE.Vector3, outLook: THREE.Vector3): void {
    const fwdX = Math.sin(this.locoPose.yaw) * Math.cos(this.locoPose.pitch);
    const fwdY = -Math.sin(this.locoPose.pitch);
    const fwdZ = Math.cos(this.locoPose.yaw) * Math.cos(this.locoPose.pitch);
    // Cleanly forward of smokebox (z=2.58), headlamp (z=2.74, y=2.39) & smokestack (z=2.02)!
    outPos.set(
      this.locoPose.x + fwdX * 2.86,
      this.locoPose.y + RAIL_TOP + 2.58,
      this.locoPose.z + fwdZ * 2.86,
    );
    // Look smoothly down and ahead along the curving twin steel rails & oncoming arches!
    outLook.set(
      this.locoPose.x + fwdX * 26.0,
      this.locoPose.y + RAIL_TOP + 1.35 + fwdY * 14.0,
      this.locoPose.z + fwdZ * 26.0,
    );
  }

  private solveCarBogies(rail: SkyportRailNetwork, centerS: number, halfBogie: number, out: CarPose, dt: number, snap: boolean): void {
    const front = rail.sampleTrack(centerS + halfBogie);
    const rear = rail.sampleTrack(centerS - halfBogie);
    out.x = (front.x + rear.x) * 0.5;
    out.y = (front.y + rear.y) * 0.5;
    out.z = (front.z + rear.z) * 0.5;
    const dx = front.x - rear.x;
    const dy = front.y - rear.y;
    const dz = front.z - rear.z;
    const horiz = Math.hypot(dx, dz) || 1;
    out.yaw = Math.atan2(dx, dz);
    out.pitch = -Math.atan2(dy, horiz);
    const curv = rail.sampleTrack(centerS).curvature;
    const targetRoll = THREE.MathUtils.clamp(curv * this.speed * Math.abs(this.speed) * 0.0068, -0.105, 0.105);
    if (snap || dt <= 0) {
      out.roll = targetRoll;
    } else {
      // Exponential time-damped banking (rate 4.2/s + 0.28 rad/s rate cap) guarantees velvety comfort even on 2-substep frames!
      const alpha = 1 - Math.exp(-4.2 * dt);
      const nextRoll = THREE.MathUtils.lerp(out.roll, targetRoll, alpha);
      const maxDelta = Math.min(0.005, 0.28 * dt);
      out.roll += THREE.MathUtils.clamp(nextRoll - out.roll, -maxDelta, maxDelta);
    }
  }

  private syncCarPoses(rail: SkyportRailNetwork, dt: number, snap: boolean): void {
    this.solveCarBogies(rail, this.s, 1.55, this.locoPose, dt, snap);
    this.solveCarBogies(rail, this.s - 5.55, 1.62, this.coach1Pose, dt, snap);
    this.solveCarBogies(rail, this.s - 10.85, 1.35, this.coach2Pose, dt, snap);
  }

  private syncState(state: RunState, rail: SkyportRailNetwork): void {
    state.trainX = this.locoPose.x;
    state.trainY = this.locoPose.y;
    state.trainZ = this.locoPose.z;
    state.trainYaw = this.locoPose.yaw;
    state.trainRoll = this.locoPose.roll;
    state.trainSpeed = Math.abs(this.speed);
    state.trainAutoCruise = this.autoCruise;
    state.trainTrackProgress = Math.round((this.s / Math.max(1, rail.getTrackLength())) * 1000) / 1000;
  }
}
