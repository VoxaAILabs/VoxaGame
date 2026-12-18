export type GamePhase = "menu" | "playing" | "paused" | "cleared" | "failed";
export type GameMode = "trial" | "freeroam";
export type CameraMode = "chase" | "suspension" | "hood" | "orbit";
export type LiveryId = "chalk" | "rust" | "cobalt" | "gold";
export type SurfaceKind = "dirt" | "rock" | "gravel" | "timber" | "water" | "service";

export interface TuningConfig {
  rideHeight: number;
  springStiffness: number;
  damperRebound: number;
  turboBoost: number;
  tireGrip: number;
}

export interface TuningSpec {
  readonly key: keyof TuningConfig;
  readonly label: string;
  readonly type: "number";
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly defaultValue: number;
  readonly category: string;
}

export interface ControlInput {
  throttle: number; // -1..1
  steer: number; // -1..1 (+1 = left, -1 = right)
  brake: boolean;
  turbo: boolean;
  diffLock: boolean;
}

export interface TireContactSample {
  readonly localLong: number;
  readonly localLat: number;
  readonly crownOffset: number;
}

export interface WheelSpec {
  readonly index: number;
  readonly code: "FL" | "FR" | "ML" | "MR" | "RL" | "RR";
  readonly side: -1 | 1; // -1 = left (-X in local rig frame? We use +X = right, +Z = forward -> let's define consistently!)
  readonly axle: 0 | 1 | 2;
  readonly localX: number; // +X = right side of rig, -X = left side of rig
  readonly localZ: number; // +Z = forward nose, -Z = rear tail
  readonly radius: number;
  readonly width: number;
  readonly steerRatio: number;
  readonly samples: readonly TireContactSample[];
}

export interface WheelPhysicsState {
  readonly spec: WheelSpec;
  worldX: number;
  worldZ: number;
  hubY: number; // world Y of wheel axle center
  groundY: number; // world Y of highest terrain contact under tire
  travel: number; // signed displacement from neutral chassis ride plane (-droop .. +compression)
  travelNorm: number; // 0 (full droop) .. 1 (full bumpstop compression)
  rate: number; // vertical hub velocity (m/s)
  gap: number; // clearance between tire bottom and ground (0 = grounded)
  load: number; // vertical support force normalized
  steerAngle: number; // radians
  spinAngle: number; // radians
  camberAngle: number; // radians
  slip: number; // 0..1 tire slip intensity for dust/ruts
  surface: SurfaceKind;
  waterDepth: number; // meters of tire submerged in river ford
  impactFlash: number; // 0..1 recent bottom-out impact
}

export interface VehicleState {
  x: number;
  y: number;
  z: number;
  yaw: number; // radians, 0 faces +Z, positive turns left (+X is left? Wait: standard Three.js right-handed: +Y up, +Z forward, +X is LEFT when facing +Z! Let's stay 100% consistent: forward = (sin(yaw), 0, cos(yaw)), right = (-cos(yaw), 0, sin(yaw)) or left = (cos(yaw), 0, -sin(yaw)).)
  vx: number;
  vy: number;
  vz: number;
  forwardSpeed: number; // m/s signed
  lateralSpeed: number; // m/s signed
  yawRate: number; // rad/s
  pitch: number; // rad (+ nose up)
  roll: number; // rad (+ right side down)
  vPitch: number;
  vRoll: number;
  steerSmoothed: number;
  accel: number;
  rpm: number; // 0..1 normalized engine RPM
  gear: number; // 1..6 (or 0 for L / -1 for R)
  turboCharge: number; // 0..1
  turboActive: boolean;
  diffLockActive: boolean;
  braking: boolean;
  airborne: boolean;
  airtimeSec: number;
  bestAirtimeSec: number;
  maxFlexDeg: number;
  currentFlexDeg: number;
  chassisWear: number; // 0..1 subtle wear repaired at service arch
  wheels: WheelPhysicsState[];
  antennaPitch: number;
  antennaRoll: number;
  antennaVPitch: number;
  antennaVRoll: number;
  tipTimer: number;
  inServicePad: boolean;
}

export interface VehiclePoseSnapshot {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
  wheelHubY: number[];
  wheelSteer: number[];
  wheelSpin: number[];
  wheelCamber: number[];
  seesawAngle: number;
  antennaPitch: number;
  antennaRoll: number;
}

export interface TerrainSample {
  height: number;
  surface: SurfaceKind;
  waterDepth: number;
}

export interface CheckpointDef {
  readonly index: number;
  readonly x: number;
  readonly z: number;
  readonly yaw: number;
  readonly halfWidth: number;
  readonly sectorKey: string;
}

export interface RunStats {
  phase: GamePhase;
  mode: GameMode;
  seed: number;
  sceneId: string;
  tick: number;
  elapsedSec: number;
  lap: number;
  totalLaps: number;
  checkpoint: number;
  totalCheckpoints: number;
  score: number;
  comboMult: number;
  maxFlexDeg: number;
  bestAirtimeSec: number;
  cameraMode: CameraMode;
  livery: LiveryId;
}

export interface AudioTelemetry {
  audioContextState: string;
  audioUnlocked: boolean;
  audioCueCount: number;
  audioOutputPeak: number;
}
