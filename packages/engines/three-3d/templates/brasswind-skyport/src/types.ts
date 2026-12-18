export type GamePhase = "menu" | "playing" | "paused" | "cleared" | "failed";

export type FlightMode = "express" | "scenic";

export type CameraMode = "chase" | "orbit";

export interface TuningValues {
  cruiseSpeed: number;
  turnAgility: number;
  boostPower: number;
  inkWeight: number;
  sunMood: number;
}

export interface FlightInput {
  throttle: number; // -1..1
  steer: number;    // -1..1 (left = +1, right = -1)
  climb: number;    // -1..1
  boost: boolean;
  drop: boolean;
}

export interface CylinderCollider {
  id: string;
  x: number;
  z: number;
  yMin: number;
  yMax: number;
  radius: number;
}

export interface BoxCollider {
  id: string;
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
  yaw: number;
}

export interface PierDef {
  id: string;
  nameKey: PierId;
  x: number;
  y: number;
  z: number;
  radius: number;
  yaw: number;
}

export type PierId = "sunArch" | "astrolabe" | "aqueduct" | "drydock" | "windmill";

export interface GearRingDef {
  id: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  radius: number;
  spinSpeed: number;
  cooldown: number;
  flash: number;
}

export interface ThermalDef {
  id: number;
  x: number;
  yMin: number;
  yMax: number;
  z: number;
  radius: number;
  lift: number;
}

export interface GameMetrics {
  playerX: number;
  playerY: number;
  playerZ: number;
  speed: number;
  score: number;
  deliveries: number;
  ringsThreaded: number;
  combo: number;
  boostCharge: number;
  timeRemaining: number;
  inDropZone: boolean;
  mode: FlightMode;
  cameraMode: CameraMode;
  audioContextState: string;
  audioUnlocked: boolean;
  audioCueCount: number;
  audioOutputPeak: number;
}

export interface RunState {
  phase: GamePhase;
  mode: FlightMode;
  cameraMode: CameraMode;
  seed: number;
  sceneId: string;
  tick: number;
  simTime: number;
  worldTime: number;
  score: number;
  bestScore: number;
  deliveries: number;
  ringsThreaded: number;
  combo: number;
  maxCombo: number;
  comboTimer: number;
  timeRemaining: number;
  boostCharge: number;
  isBoosting: boolean;
  inThermal: boolean;
  activePierIndex: number;
  inDropZone: boolean;
  distanceToPier: number;
  skiffX: number;
  skiffY: number;
  skiffZ: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  pitch: number;
  bank: number;
  speed: number;
  parcelReload: number;
  bumpFlash: number;
  deliverFlash: number;
}
