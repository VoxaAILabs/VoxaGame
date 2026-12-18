import type { ProvingGroundCircuit } from "../terrain/circuit.ts";
import type {
  ControlInput,
  SurfaceKind,
  TireContactSample,
  TuningConfig,
  VehiclePoseSnapshot,
  VehicleState,
  WheelPhysicsState,
  WheelSpec,
} from "../types.ts";

export interface PhysicsEvents {
  landingImpact: number; // 0..1 when touching down hard
  bottomOutImpact: number; // 0..1 when any wheel hits bumpstop
  airStuntAwarded: { mult: number; points: number; airtimeSec: number } | null;
  flexBonusAwarded: { deg: number; points: number } | null;
  serviceRefilled: boolean;
  waterSplashIntensity: number; // 0..1
  gravelIntensity: number; // 0..1
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Generates a curved cylindrical tire contact footprint (35 sample points: 7 longitudinal x 5 lateral)
 * so oversized knobby tires smoothly climb rock steps, timber logs, and sharp ledges without clipping.
 */
function buildTireFootprint(radius: number, width: number, longHalf = 3, latHalf = 2): TireContactSample[] {
  const out: TireContactSample[] = [];
  for (let s = -longHalf; s <= longHalf; s++) {
    const uLong = (s / longHalf) * radius * 0.88;
    const cylDrop = Math.sqrt(Math.max(0.001, radius * radius - uLong * uLong));
    for (let a = -latHalf; a <= latHalf; a++) {
      const l = a / latHalf;
      const uLat = width * l * 0.45;
      // Subtle crowned shoulder profile for realistic tire carcass shape
      const crownOffset = cylDrop - 0.045 * Math.pow(Math.abs(l), 4);
      out.push({ localLong: uLong, localLat: uLat, crownOffset });
    }
  }
  return out;
}

// 6x6 Expedition Rig Wheel Layout (+Z forward, +X left, -X right)
const AXLE_DEFS: ReadonlyArray<{
  axle: 0 | 1 | 2;
  z: number;
  halfTrack: number;
  radius: number;
  width: number;
  steerRatio: number;
  codes: readonly ["FL" | "ML" | "RL", "FR" | "MR" | "RR"];
}> = [
  { axle: 0, z: 2.18, halfTrack: 1.52, radius: 0.78, width: 0.56, steerRatio: 1.0, codes: ["FL", "FR"] },
  { axle: 1, z: -0.14, halfTrack: 1.48, radius: 0.72, width: 0.52, steerRatio: 0.06, codes: ["ML", "MR"] },
  { axle: 2, z: -2.26, halfTrack: 1.52, radius: 0.78, width: 0.56, steerRatio: -0.28, codes: ["RL", "RR"] },
];

export function createWheelSpecs(): WheelSpec[] {
  const specs: WheelSpec[] = [];
  let idx = 0;
  for (const ax of AXLE_DEFS) {
    const samples = buildTireFootprint(ax.radius, ax.width, 3, 2);
    // Left wheel (+X)
    specs.push({
      index: idx++,
      code: ax.codes[0],
      side: 1,
      axle: ax.axle,
      localX: ax.halfTrack,
      localZ: ax.z,
      radius: ax.radius,
      width: ax.width,
      steerRatio: ax.steerRatio,
      samples,
    });
    // Right wheel (-X)
    specs.push({
      index: idx++,
      code: ax.codes[1],
      side: -1,
      axle: ax.axle,
      localX: -ax.halfTrack,
      localZ: ax.z,
      radius: ax.radius,
      width: ax.width,
      steerRatio: ax.steerRatio,
      samples,
    });
  }
  return specs;
}

export class ExpeditionVehiclePhysics {
  readonly wheelSpecs: WheelSpec[];
  readonly state: VehicleState;
  private readonly circuit: ProvingGroundCircuit;
  private tuning: TuningConfig;
  private flexCooldownSec = 0;
  private serviceCooldownSec = 0;
  private wasAirborne = false;
  private airStartTime = 0;
  private smoothedRideHeight: number;

  // Suspension envelope parameters (meters relative to nominal chassis origin)
  private readonly maxDroopBase = 0.88;
  private readonly maxBumpBase = 0.54;

  constructor(circuit: ProvingGroundCircuit, tuning: TuningConfig) {
    this.circuit = circuit;
    this.tuning = { ...tuning };
    this.smoothedRideHeight = tuning.rideHeight;
    this.wheelSpecs = createWheelSpecs();
    this.state = this.createInitialState();
    this.reset(circuit.startPose.x, circuit.startPose.z, circuit.startPose.yaw);
  }

  private createInitialState(): VehicleState {
    const wheels: WheelPhysicsState[] = this.wheelSpecs.map((spec) => ({
      spec,
      worldX: 0,
      worldZ: 0,
      hubY: spec.radius,
      groundY: 0,
      travel: 0,
      travelNorm: 0.45,
      rate: 0,
      gap: 0,
      load: 1,
      steerAngle: 0,
      spinAngle: 0,
      camberAngle: 0,
      slip: 0,
      surface: "dirt",
      waterDepth: 0,
      impactFlash: 0,
    }));

    return {
      x: 0,
      y: 6,
      z: 0,
      yaw: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      forwardSpeed: 0,
      lateralSpeed: 0,
      yawRate: 0,
      pitch: 0,
      roll: 0,
      vPitch: 0,
      vRoll: 0,
      steerSmoothed: 0,
      accel: 0,
      rpm: 0.16,
      gear: 1,
      turboCharge: 1.0,
      turboActive: false,
      diffLockActive: false,
      braking: false,
      airborne: false,
      airtimeSec: 0,
      bestAirtimeSec: 0,
      maxFlexDeg: 0,
      currentFlexDeg: 0,
      chassisWear: 0,
      wheels,
      antennaPitch: 0,
      antennaRoll: 0,
      antennaVPitch: 0,
      antennaVRoll: 0,
      tipTimer: 0,
      inServicePad: false,
    };
  }

  setTuning(next: TuningConfig, triggerBounce = false): void {
    const prevRide = this.tuning.rideHeight;
    const prevStiff = this.tuning.springStiffness;
    const prevDamp = this.tuning.damperRebound;
    this.tuning = { ...next };

    if (triggerBounce) {
      // Live hydraulic drop-test impulse so player visibly sees suspension react immediately!
      const rideDelta = next.rideHeight - prevRide;
      const stiffDelta = next.springStiffness - prevStiff;
      const dampDelta = next.damperRebound - prevDamp;
      if (Math.abs(rideDelta) > 0.005) {
        this.state.vy += rideDelta > 0 ? 3.2 : -2.6;
        this.state.vPitch += rideDelta * 1.1;
        this.state.vRoll += (rideDelta > 0 ? 0.55 : -0.55);
      } else if (Math.abs(stiffDelta) > 0.005 || Math.abs(dampDelta) > 0.005) {
        this.state.vy -= 2.4;
        this.state.vPitch += 0.65;
        this.state.vRoll -= 0.5;
      } else {
        this.state.vy -= 1.6;
      }
    }
  }

  reset(x: number, z: number, yaw: number): void {
    const s = this.state;
    const base = this.circuit.sampleTerrain(x, z);
    s.x = x;
    s.z = z;
    s.yaw = yaw;
    s.y = base.height + this.getNominalChassisOffset();
    s.vx = 0;
    s.vy = 0;
    s.vz = 0;
    s.forwardSpeed = 0;
    s.lateralSpeed = 0;
    s.yawRate = 0;
    s.pitch = 0;
    s.roll = 0;
    s.vPitch = 0;
    s.vRoll = 0;
    s.steerSmoothed = 0;
    s.accel = 0;
    s.rpm = 0.16;
    s.gear = 1;
    s.turboCharge = 1.0;
    s.turboActive = false;
    s.diffLockActive = false;
    s.braking = false;
    s.airborne = false;
    s.airtimeSec = 0;
    s.bestAirtimeSec = 0;
    s.maxFlexDeg = 0;
    s.currentFlexDeg = 0;
    s.chassisWear = 0;
    s.antennaPitch = 0;
    s.antennaRoll = 0;
    s.antennaVPitch = 0;
    s.antennaVRoll = 0;
    s.tipTimer = 0;
    s.inServicePad = false;
    this.smoothedRideHeight = this.tuning.rideHeight;
    this.wasAirborne = false;
    this.flexCooldownSec = 0;
    this.serviceCooldownSec = 0;

    for (const w of s.wheels) {
      w.spinAngle = 0;
      w.steerAngle = 0;
      w.camberAngle = 0;
      w.rate = 0;
      w.gap = 0;
      w.travel = 0;
      w.travelNorm = 0.45;
      w.load = 1;
      w.slip = 0;
      w.impactFlash = 0;
    }

    // Settle chassis cleanly onto ground heightfield before first rendered frame
    this.sampleWheels(1 / 120, true);
    const maxGround = Math.max(...s.wheels.map((w) => w.groundY));
    s.y = maxGround + this.getNominalChassisOffset();
    for (let i = 0; i < 90; i++) {
      this.sampleWheels(1 / 120, false);
      this.solveSprings(1 / 120);
    }
    s.vy = 0;
    s.vPitch = 0;
    s.vRoll = 0;
  }

  uprightInPlace(): void {
    const sp = this.circuit.findNearestSample(this.state.x, this.state.z);
    const s = this.state;
    const base = this.circuit.sampleTerrain(sp.x, sp.z);
    s.x = sp.x;
    s.z = sp.z;
    s.yaw = sp.yaw;
    s.y = base.height + this.getNominalChassisOffset() + 0.65;
    s.forwardSpeed *= 0.25;
    s.lateralSpeed = 0;
    s.yawRate = 0;
    s.vy = -0.8;
    s.pitch = 0;
    s.roll = 0;
    s.vPitch = 0;
    s.vRoll = 0;
    s.tipTimer = 0;
    this.wasAirborne = false;
  }

  private getNominalChassisOffset(): number {
    // Base hub-to-chassis ride clearance scaled strongly by continuous rideHeight slider (0.75..1.55)
    return 0.74 + this.smoothedRideHeight * 0.72;
  }

  private getMaxDroop(): number {
    return this.maxDroopBase * (0.76 + this.smoothedRideHeight * 0.34);
  }

  private getMaxBump(): number {
    return this.maxBumpBase * (0.85 + this.smoothedRideHeight * 0.16);
  }

  /**
   * Evaluates the 35-point cylindrical tire contact patch for each wheel against terrain + all obstacles.
   */
  private sampleWheels(dt: number, snap: boolean): void {
    const s = this.state;
    const sinY = Math.sin(s.yaw);
    const cosY = Math.cos(s.yaw);
    const maxDroop = this.getMaxDroop();
    const nomOffset = this.getNominalChassisOffset();

    for (const w of s.wheels) {
      const sp = w.spec;
      // Ackermann steering angle (inner wheel steers tighter)
      const rawSteer = s.steerSmoothed * sp.steerRatio;
      w.steerAngle = Math.atan2(Math.tan(rawSteer), 1 - sp.localX * s.steerSmoothed * 0.085);

      const wx = s.x + sp.localX * cosY + sp.localZ * sinY;
      const wz = s.z - sp.localX * sinY + sp.localZ * cosY;
      w.worldX = wx;
      w.worldZ = wz;

      const sinW = Math.sin(s.yaw + w.steerAngle);
      const cosW = Math.cos(s.yaw + w.steerAngle);

      // Evaluate 35-point cylindrical tire envelope!
      let highestHubY = -1e5;
      let dominantSurface: SurfaceKind = "dirt";
      let maxWater = 0;

      for (let i = 0; i < sp.samples.length; i++) {
        const pt = sp.samples[i]!;
        const sx = wx + sinW * pt.localLong + cosW * pt.localLat;
        const sz = wz + cosW * pt.localLong - sinW * pt.localLat;
        const sample = this.circuit.sampleTerrain(sx, sz);
        const candidateHubY = sample.height + pt.crownOffset;
        if (candidateHubY > highestHubY) {
          highestHubY = candidateHubY;
          dominantSurface = sample.surface;
        }
        if (sample.waterDepth > maxWater) {
          maxWater = sample.waterDepth;
        }
      }

      w.groundY = highestHubY - sp.radius;
      w.surface = dominantSurface;
      w.waterDepth = maxWater;

      // Nominal rest hub Y under current chassis pose
      const chassisAtWheelY = s.y + s.pitch * sp.localZ + s.roll * sp.localX;
      const neutralHubY = chassisAtWheelY - (nomOffset - sp.radius);
      const droopFloorY = neutralHubY - maxDroop;

      const prevHubY = snap ? highestHubY : w.hubY;
      // Unsprung wheel assembly drops quickly under gravity + coil extension until hitting droop strap or terrain!
      const wheelDropRate = w.rate - (24 + Math.max(0, w.travel) * 9) * dt;
      const freeHubY = prevHubY + wheelDropRate * dt;
      w.hubY = Math.max(highestHubY, Math.max(freeHubY, droopFloorY));

      const instRate = clamp((w.hubY - prevHubY) / dt, -14, 14);
      w.rate = snap ? 0 : lerp(w.rate, instRate, 1 - Math.exp(-dt * 18));
      w.gap = Math.max(0, w.hubY - highestHubY);

      // Wheel angular spin synchronized with ground speed & cornering radius
      const wheelVelLong =
        (s.forwardSpeed - s.yawRate * sp.localX) * Math.cos(w.steerAngle) +
        (s.yawRate * sp.localZ + s.lateralSpeed) * Math.sin(w.steerAngle);
      const slipSpinBoost = 1 + Math.max(0, s.accel) * 0.015;
      w.spinAngle += (wheelVelLong * dt / sp.radius) * slipSpinBoost;

      // Realistic double-wishbone camber gain as suspension cycles from droop to compression
      w.travel = w.hubY - neutralHubY;
      w.camberAngle = sp.side * clamp(-w.travel * 0.14 + 0.03, -0.14, 0.16);
    }
  }

  /**
   * 6-wheel coupled spring-damper-antiroll-bumpstop solver with iterative hard-stop constraint pass.
   */
  private solveSprings(dt: number): { bottomOut: number } {
    const s = this.state;
    const wheels = s.wheels;
    const nomOffset = this.getNominalChassisOffset();
    const maxDroop = this.getMaxDroop();
    const maxBump = this.getMaxBump();

    const stiffMul = this.tuning.springStiffness;
    const dampMul = this.tuning.damperRebound;

    // Average travel per side & global for anti-roll / anti-pitch bars
    let avgTravel = 0;
    let leftAvg = 0;
    let rightAvg = 0;
    for (const w of wheels) {
      const chassisAtWheelY = s.y + s.pitch * w.spec.localZ + s.roll * w.spec.localX;
      const neutralHubY = chassisAtWheelY - (nomOffset - w.spec.radius);
      w.travel = w.hubY - neutralHubY;
      avgTravel += w.travel / 6;
      if (w.spec.side > 0) leftAvg += w.travel / 3;
      else rightAvg += w.travel / 3;
    }

    let forceY = 0;
    let torquePitch = 0;
    let torqueRoll = 0;
    let bottomOut = 0;
    const gravity = 11.4; // crisp heavy off-road gravity feel!

    for (let i = 0; i < 6; i++) {
      const w = wheels[i]!;
      const opp = wheels[i ^ 1]!;
      const sp = w.spec;
      const h = w.travel; // + = compressed, - = drooped
      const axleAvg = (h + opp.travel) * 0.5;
      const sideAvg = sp.side > 0 ? leftAvg : rightAvg;

      const cornerVy = s.vy + s.vPitch * sp.localZ + s.vRoll * sp.localX;
      const relVel = w.rate - cornerVy; // + = compressing

      // Base preload balances 1/6 gravity at h = 0
      const baseSupport = gravity / 6;
      // Individual spring + axle anti-pitch + lateral anti-roll + heave stiffness
      const springF =
        baseSupport +
        (h * 7.8 + (axleAvg - avgTravel) * 3.1 + (sideAvg - avgTravel) * 3.4 + avgTravel * 2.8) * stiffMul;
      // Asymmetric hydraulic damping (rebound slightly firmer than bump for trophy-truck poise)
      const dampCoeff = (relVel > 0 ? 1.55 : 2.15) * dampMul;
      const dampF = relVel * dampCoeff;
      // Progressive quadratic hydraulic bumpstop near full compression
      const bumpOver = Math.max(0, h - maxBump * 0.72);
      const bumpF = bumpOver * bumpOver * 44;

      if (bumpOver > 0.08 && relVel > 1.2) {
        const hit = clamp(bumpOver * 3.5 + relVel * 0.08, 0, 1);
        w.impactFlash = Math.max(w.impactFlash, hit);
        bottomOut = Math.max(bottomOut, hit);
      }

      const contactWeight = clamp(1 - w.gap / 0.11, 0, 1);
      const wheelForce = clamp(springF + dampF + bumpF, 0, 26) * contactWeight;
      w.load = wheelForce / baseSupport;

      forceY += wheelForce;
      torquePitch += wheelForce * sp.localZ;
      torqueRoll += wheelForce * sp.localX;

      // Apply authentic wheel weight torque to the Dynamic Tilting Seesaw Plank Bridge!
      if (contactWeight > 0.2) {
        const lever = this.circuit.getSeesawLeverArm(w.worldX, w.worldZ);
        if (lever !== null) {
          this.circuit.seesaw.torqueAccum += lever * wheelForce * 0.92;
        }
      }
    }

    // Weight transfer: squat nose up under acceleration, dive under braking, lean outward in corners!
    const pitchInertia = 10.5;
    const rollInertia = 8.4;
    const accelSquatTorque = s.accel * 1.45;
    const cornerRollTorque = -s.forwardSpeed * s.yawRate * 1.35;

    s.vy += (forceY - gravity) * dt;
    s.vPitch += ((torquePitch + accelSquatTorque) / pitchInertia - s.vPitch * (1.25 * dampMul)) * dt;
    s.vRoll += ((torqueRoll + cornerRollTorque) / rollInertia - s.vRoll * (1.45 * dampMul)) * dt;

    s.y += s.vy * dt;
    s.pitch = clamp(s.pitch + s.vPitch * dt, -0.58, 0.58);
    s.roll = clamp(s.roll + s.vRoll * dt, -0.56, 0.56);

    // Iterative hard bumpstop solver so tires NEVER clip through armored fenders on giant jumps!
    for (let iter = 0; iter < 4; iter++) {
      let maxPen = 0;
      for (let k = 0; k < 6; k++) {
        const w = wheels[iter % 2 ? 5 - k : k]!;
        const sp = w.spec;
        const minChassisY = w.groundY + nomOffset - maxBump;
        const curChassisAtWheel = s.y + s.pitch * sp.localZ + s.roll * sp.localX;
        const pen = minChassisY - curChassisAtWheel;
        if (pen <= 0) continue;

        const invMass = 1 + (sp.localZ * sp.localZ) / pitchInertia + (sp.localX * sp.localX) / rollInertia;
        const corr = pen / invMass;
        s.y += corr;
        s.pitch = clamp(s.pitch + (corr * sp.localZ) / pitchInertia, -0.58, 0.58);
        s.roll = clamp(s.roll + (corr * sp.localX) / rollInertia, -0.56, 0.56);

        if (iter === 0) {
          const cornerVy = s.vy + s.vPitch * sp.localZ + s.vRoll * sp.localX;
          const relOut = Math.max(0, w.rate - cornerVy);
          const imp = (relOut * 0.62) / invMass;
          s.vy += imp;
          s.vPitch += (imp * sp.localZ) / pitchInertia;
          s.vRoll += (imp * sp.localX) / rollInertia;
          if (relOut > 2.2) {
            bottomOut = Math.max(bottomOut, clamp(relOut / 9, 0.25, 1));
            w.impactFlash = Math.max(w.impactFlash, clamp(relOut / 9, 0.25, 1));
          }
        }
        maxPen = Math.max(maxPen, pen);
      }
      if (maxPen < 0.001) break;
    }

    // Recompute clean normalized wheel travel (0 = full droop, 1 = full compression) for HUD & visuals
    for (const w of wheels) {
      const sp = w.spec;
      const chassisAtWheelY = s.y + s.pitch * sp.localZ + s.roll * sp.localX;
      const neutralHubY = chassisAtWheelY - (nomOffset - sp.radius);
      w.hubY = Math.max(w.groundY + sp.radius, clamp(w.hubY, neutralHubY - maxDroop, neutralHubY + maxBump));
      w.travel = w.hubY - neutralHubY;
      w.gap = Math.max(0, w.hubY - (w.groundY + sp.radius));
      w.travelNorm = clamp((w.travel + maxDroop) / (maxDroop + maxBump), 0, 1);
      w.impactFlash = Math.max(0, w.impactFlash - dt * 3.2);
    }

    return { bottomOut };
  }

  /**
   * Advances simulation by 1 fixed tick (dt = 1/60) using 2 internal 120Hz substeps.
   */
  step(dt: number, input: ControlInput, activeDriving: boolean): PhysicsEvents {
    const events: PhysicsEvents = {
      landingImpact: 0,
      bottomOutImpact: 0,
      airStuntAwarded: null,
      flexBonusAwarded: null,
      serviceRefilled: false,
      waterSplashIntensity: 0,
      gravelIntensity: 0,
    };

    const s = this.state;
    // Smoothly interpolate live rideHeight changes so slider lifts look hydraulic & silky!
    this.smoothedRideHeight = lerp(this.smoothedRideHeight, this.tuning.rideHeight, 1 - Math.exp(-dt * 9.5));

    const substeps = 2;
    const subDt = dt / substeps;

    for (let stepIdx = 0; stepIdx < substeps; stepIdx++) {
      this.stepSub(subDt, input, activeDriving, events);
    }

    // Compute live cross-axle articulation flex angle (degrees) for HUD & Flex Bonus!
    const flFrDiff = Math.abs(s.wheels[0]!.travel - s.wheels[1]!.travel);
    const mlMrDiff = Math.abs(s.wheels[2]!.travel - s.wheels[3]!.travel);
    const rlRrDiff = Math.abs(s.wheels[4]!.travel - s.wheels[5]!.travel);
    const twistDiff = Math.abs((s.wheels[0]!.travel - s.wheels[1]!.travel) - (s.wheels[4]!.travel - s.wheels[5]!.travel));
    const maxDiff = Math.max(flFrDiff, mlMrDiff, rlRrDiff, twistDiff * 0.72);
    const flexDeg = clamp(Math.atan2(maxDiff, 2.95) * (180 / Math.PI) * 1.45, 0, 48);
    s.currentFlexDeg = lerp(s.currentFlexDeg, flexDeg, 1 - Math.exp(-dt * 12));
    if (s.currentFlexDeg > s.maxFlexDeg) s.maxFlexDeg = s.currentFlexDeg;

    this.flexCooldownSec = Math.max(0, this.flexCooldownSec - dt);
    if (activeDriving && !s.airborne && s.currentFlexDeg >= 16.5 && Math.abs(s.forwardSpeed) > 2.5 && this.flexCooldownSec <= 0) {
      const degInt = Math.round(s.currentFlexDeg);
      const pts = Math.round(degInt * 12);
      events.flexBonusAwarded = { deg: degInt, points: pts };
      this.flexCooldownSec = 3.2;
    }

    // Airborne & Clean-Landing Stunt Multiplier detection!
    const groundedWheels = s.wheels.filter((w) => w.gap < 0.14).length;
    const nowAirborne = groundedWheels === 0;
    if (nowAirborne) {
      if (!this.wasAirborne) {
        this.wasAirborne = true;
        this.airStartTime = 0;
      }
      this.airStartTime += dt;
      s.airborne = true;
      s.airtimeSec = this.airStartTime;
    } else {
      if (this.wasAirborne) {
        const landedAir = this.airStartTime;
        if (landedAir > s.bestAirtimeSec) s.bestAirtimeSec = landedAir;
        const impactStrength = clamp(-s.vy / 11 + landedAir * 0.35, 0.15, 1);
        events.landingImpact = Math.max(events.landingImpact, impactStrength);

        // Award Clean-Landing Multiplier if upright & airtime >= 0.42s!
        if (activeDriving && landedAir >= 0.42 && Math.abs(s.roll) < 0.42 && Math.abs(s.pitch) < 0.48) {
          const mult = landedAir >= 1.35 ? 4 : landedAir >= 0.85 ? 3 : 2;
          const pts = Math.round(landedAir * 320 * mult);
          s.turboCharge = clamp(s.turboCharge + 0.22 * mult, 0, 1);
          events.airStuntAwarded = { mult, points: pts, airtimeSec: landedAir };
        }
        this.wasAirborne = false;
        this.airStartTime = 0;
      }
      s.airborne = false;
      s.airtimeSec = 0;
    }

    // Diegetic Service Arch Repair & Turbo Recharge!
    this.serviceCooldownSec = Math.max(0, this.serviceCooldownSec - dt);
    const inSvc = this.circuit.isInsideServicePad(s.x, s.z);
    s.inServicePad = inSvc;
    if (inSvc && activeDriving) {
      s.chassisWear = Math.max(0, s.chassisWear - dt * 0.85);
      s.turboCharge = clamp(s.turboCharge + dt * 0.45, 0, 1);
      if (this.serviceCooldownSec <= 0) {
        events.serviceRefilled = true;
        this.serviceCooldownSec = 6.0;
      }
    }

    // Spring-damped physical roof whip antenna sway!
    const targetAntPitch = clamp(-s.accel * 0.042 - s.forwardSpeed * 0.011, -0.62, 0.52);
    const targetAntRoll = clamp(-s.forwardSpeed * s.yawRate * 0.032 - s.vRoll * 0.14, -0.58, 0.58);
    s.antennaVPitch += ((targetAntPitch - s.antennaPitch) * 44 - s.antennaVPitch * 4.8) * dt;
    s.antennaVRoll += ((targetAntRoll - s.antennaRoll) * 44 - s.antennaVRoll * 4.8) * dt;
    s.antennaPitch = clamp(s.antennaPitch + s.antennaVPitch * dt, -0.85, 0.85);
    s.antennaRoll = clamp(s.antennaRoll + s.antennaVRoll * dt, -0.85, 0.85);

    // Compute audio & VFX surface beds
    let waterSum = 0;
    let gravelSum = 0;
    const speedMag = Math.abs(s.forwardSpeed);
    for (const w of s.wheels) {
      if (w.gap < 0.15) {
        if (w.surface === "water" && w.waterDepth > 0.05) {
          waterSum += clamp((speedMag / 16) * (0.45 + w.waterDepth * 1.4), 0, 1) / 6;
        } else if (speedMag > 1.5) {
          const surfaceFactor = w.surface === "gravel" ? 1.15 : w.surface === "dirt" ? 0.95 : w.surface === "rock" ? 0.72 : 0.45;
          gravelSum += clamp((speedMag / 26) * surfaceFactor + w.slip * 0.35, 0, 1) / 6;
        }
      }
    }
    events.waterSplashIntensity = clamp(waterSum * 1.45, 0, 1);
    events.gravelIntensity = clamp(gravelSum, 0, 1);

    return events;
  }

  private stepSub(dt: number, input: ControlInput, activeDriving: boolean, events: PhysicsEvents): void {
    const s = this.state;
    const drive = activeDriving ? clamp(input.throttle, -1, 1) : 0;
    const turn = activeDriving ? clamp(input.steer, -1, 1) : 0;
    const brake = activeDriving ? input.brake : true;
    const diffLock = activeDriving ? input.diffLock : false;

    s.diffLockActive = diffLock;

    // Turbo surge management (burns while held & accelerating; recharges steadily + on clean landings)
    const wantTurbo = activeDriving && input.turbo && drive > 0.05 && !diffLock && !brake && s.turboCharge > 0.04;
    s.turboActive = wantTurbo;
    if (wantTurbo) {
      s.turboCharge = Math.max(0, s.turboCharge - dt * 0.26);
    } else {
      const regen = activeDriving ? 0.085 : 0.15;
      s.turboCharge = Math.min(1, s.turboCharge + dt * regen);
    }

    // Weightful, meaty realistic off-road speed envelope: 45-138 KM/H (12.5 - 38.3 m/s)
    const gripMul = this.tuning.tireGrip;
    const turboMul = this.tuning.turboBoost;
    const maxForwardMs = diffLock
      ? 11.4 // ~41 KM/H unstoppable low-range rock-crawling torque
      : wantTurbo
        ? 33.5 + turboMul * 4.4 // ~130-138 KM/H turbo surge!
        : 25.4; // ~91 KM/H heavy trail attack speed
    const maxReverseMs = 9.5; // ~34 KM/H reverse

    // Grounded traction ratio across all 6 wheels
    let tractionSum = 0;
    let waterDragSum = 0;
    for (const w of s.wheels) {
      const contact = clamp(w.load * 0.9, 0, 1.15) * clamp(1 - w.gap / 0.16, 0, 1);
      // Diff-Lock locks axles together so even 2 grounded wheels deliver massive rock-climbing torque!
      tractionSum += diffLock ? Math.min(1.4, contact * 1.45) : contact;
      if (w.surface === "water" && w.waterDepth > 0.05 && w.gap < 0.12) {
        waterDragSum += w.waterDepth / 6;
      }
    }
    const traction = clamp(tractionSum / 6, 0, diffLock ? 1.35 : 1.0);

    // Steering response: heavier & smoother at high speed, nimble over boulders
    const maxSteerRad = 0.51 / (1 + Math.abs(s.forwardSpeed) * 0.028);
    s.steerSmoothed = lerp(s.steerSmoothed, turn * maxSteerRad, 1 - Math.exp(-dt * 6.8));

    // Longitudinal acceleration + slope gravity component + water drag
    const targetSpeed = brake ? 0 : drive >= 0 ? drive * maxForwardMs : drive * maxReverseMs;
    const isReversingAgainstMotion = drive !== 0 && drive * s.forwardSpeed < -0.5;
    s.braking = brake || isReversingAgainstMotion;

    const maxAccel = brake
      ? 18.5 * gripMul
      : isReversingAgainstMotion
        ? 14.5 * gripMul
        : diffLock
          ? 16.5 * gripMul // massive low-end crawler torque!
          : wantTurbo
            ? 14.2 * turboMul
            : drive !== 0
              ? 8.8 * (0.85 + 0.15 * gripMul)
              : 3.4;

    // Slope gravity along rig pitch (+pitch = nose up -> pulls backward; diff-lock overcomes steep boulders!)
    const slopeGravity = -Math.sin(s.pitch) * (diffLock ? 4.4 : 8.8);
    const aeroWaterDrag = -s.forwardSpeed * (0.012 + waterDragSum * 0.42);
    const desiredAccel = clamp((targetSpeed - s.forwardSpeed) * (brake ? 9.5 : 2.55), -maxAccel, maxAccel);
    const appliedAccel = desiredAccel * (0.14 + 0.86 * traction) * (0.85 + 0.15 * gripMul) + slopeGravity + aeroWaterDrag;

    s.accel = lerp(s.accel, appliedAccel, 1 - Math.exp(-dt * 10));
    s.forwardSpeed += appliedAccel * dt;
    if (Math.abs(drive) < 0.02 && Math.abs(s.forwardSpeed) < 0.12 && traction > 0.3) {
      s.forwardSpeed = 0;
    }

    // Yaw rate & realistic gravel sideslip
    const wheelbase = 4.25;
    const targetYawRate = (s.forwardSpeed * Math.tan(s.steerSmoothed) * 1.24) / wheelbase;
    const yawResp = (2.1 + 6.4 * traction) * (0.82 + 0.22 * gripMul);
    s.yawRate = lerp(s.yawRate, targetYawRate, 1 - Math.exp(-dt * yawResp));

    // Lateral drift slip scales inversely with tireGrip!
    const targetSideslip = clamp((s.forwardSpeed * s.yawRate * 0.22) / gripMul, -7.5, 7.5);
    s.lateralSpeed = lerp(s.lateralSpeed, targetSideslip, 1 - Math.exp(-dt * (4.2 * gripMul)));

    s.yaw += s.yawRate * dt;
    const sinY = Math.sin(s.yaw);
    const cosY = Math.cos(s.yaw);

    // Move along world forward (+sinY, +cosY) and world left (+cosY, -sinY)
    s.vx = s.forwardSpeed * sinY + s.lateralSpeed * cosY;
    s.vz = s.forwardSpeed * cosY - s.lateralSpeed * sinY;
    s.x += s.vx * dt;
    s.z += s.vz * dt;

    // Soft basin canyon wall boundary
    const clamped = this.circuit.clampToWorldBounds(s.x, s.z);
    if (clamped.clamped) {
      s.x = clamped.x;
      s.z = clamped.z;
      s.forwardSpeed *= 0.65;
    }

    // Sample 6x35-pt tire footprints, solve coupled 6-wheel suspension, and step dynamic seesaw bridge!
    this.sampleWheels(dt, false);
    const { bottomOut } = this.solveSprings(dt);
    if (bottomOut > events.bottomOutImpact) {
      events.bottomOutImpact = bottomOut;
      s.chassisWear = clamp(s.chassisWear + bottomOut * 0.04, 0, 1);
    }
    this.circuit.stepDynamicObstacles(dt);

    // Update per-wheel slip intensity for tire ruts & dust plumes
    const speedAbs = Math.abs(s.forwardSpeed);
    for (const w of s.wheels) {
      const grounded = w.gap < 0.14 ? 1 : 0;
      const latSlip = clamp(Math.abs(s.lateralSpeed) / 5.5, 0, 1);
      const accelSlip = clamp(Math.abs(s.accel) / 14, 0, 1) * (wantTurbo ? 1.2 : 0.7);
      w.slip = grounded * clamp(latSlip * 0.75 + accelSlip * 0.5 + (speedAbs > 7 ? 0.25 : 0), 0, 1);
    }

    // Compute realistic 6-speed gearbox + RPM telemetry
    const kmh = speedAbs * 3.6;
    if (diffLock) {
      s.gear = 0; // Low-range crawler gear "L"
      s.rpm = clamp(0.24 + (kmh / 44) * 0.72 + Math.abs(drive) * 0.12, 0.18, 0.98);
    } else if (s.forwardSpeed < -0.5) {
      s.gear = -1; // Reverse "R"
      s.rpm = clamp(0.22 + (kmh / 36) * 0.68, 0.18, 0.94);
    } else {
      const thresholds = [0, 22, 44, 68, 94, 118, 155];
      let g = 1;
      for (let i = 1; i <= 6; i++) {
        if (kmh >= thresholds[i - 1]!) g = i;
      }
      s.gear = g;
      const lo = thresholds[g - 1]!;
      const hi = thresholds[g]!;
      const gearFrac = clamp((kmh - lo) / Math.max(1, hi - lo), 0, 1);
      s.rpm = clamp(0.2 + gearFrac * 0.72 + (wantTurbo ? 0.1 : 0) + (Math.abs(drive) > 0.1 ? 0.06 : 0), 0.16, 0.99);
    }
  }

  capturePose(): VehiclePoseSnapshot {
    const s = this.state;
    return {
      x: s.x,
      y: s.y,
      z: s.z,
      yaw: s.yaw,
      pitch: s.pitch,
      roll: s.roll,
      wheelHubY: s.wheels.map((w) => w.hubY),
      wheelSteer: s.wheels.map((w) => w.steerAngle),
      wheelSpin: s.wheels.map((w) => w.spinAngle),
      wheelCamber: s.wheels.map((w) => w.camberAngle),
      seesawAngle: this.circuit.seesaw.angle,
      antennaPitch: s.antennaPitch,
      antennaRoll: s.antennaRoll,
    };
  }
}
