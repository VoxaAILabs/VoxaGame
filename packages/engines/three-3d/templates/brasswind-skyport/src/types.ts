export type GamePhase = "menu" | "playing" | "paused" | "cleared" | "failed";

export type FlightMode = "relay" | "explore";

export type VehicleMode = "bike" | "train" | "skiff";

export type RelayLeg = "bike" | "train" | "skiff";

export type CameraMode = "tight" | "wide" | "roam";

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

export interface RailSmoothnessAuditStats {
  arcLengthDivisions: number;
  maxControlTurnDeg: number;
  maxCurvature: number;
  minTurnRadiusMeters: number;
  maxGradeDeg: number;
  maxRadiusFromCenter: number;
}

export interface RailAuditStats {
  samplesChecked: number;
  minStaticClearance: number;
  minAirshipClearance: number;
  plazaSkyBoxIntrusionCount: number;
  viaductDeckThickness: number;
  brokenArchRibCount: number;
  floatingPierCount: number;
  clipCount: number;
  discontinuityCount: number;
  switchCount: number;
  branchCount: number;
  trackLengthMeters: number;
  smoothness: RailSmoothnessAuditStats;
}

export interface BikeSurfaceAuditStats {
  samplesChecked: number;
  maxWheelGroundError: number;
  minTowerClearance: number;
  minSeamDistToEdge: number;
  rampCount: number;
  loopLengthMeters: number;
  boundarySafe: boolean;
}

export interface WorldStats {
  instances: number;
  joints: number;
  triangles: number;
  drawCalls: number;
  colliders: number;
  skyRingCount: number;
  thermalCount: number;
  parcelSystemRemoved: boolean;
  smokeEmitterCount: number;
  smokeMaxAnchorError: number;
  aerostatMinClearance: number;
  airshipMinStaticClearance: number;
  airshipMinPairClearance: number;
  trainStartPos: [number, number, number];
  trainStartDistToTownCenter: number;
  skiffStartY: number;
  skiffMinSpawnClearance: number;
  skiffPatrolMinStaticClearance: number;
  skiffPatrolMinAirshipClearance: number;
  railAudit: RailAuditStats;
  bikeSurfaceAudit: BikeSurfaceAuditStats;
}

export interface GameMetrics {
  activeVehicle: VehicleMode;
  relayLeg: RelayLeg;
  relayLoopsCompleted: number;
  trainCabinView: boolean;
  playerX: number;
  playerY: number;
  playerZ: number;
  speed: number;
  yaw: number;
  pitch: number;
  bank: number;
  bikeX: number;
  bikeY: number;
  bikeZ: number;
  bikeSpeed: number;
  bikeGrounded: boolean;
  bikeWingsOpen: boolean;
  bikeBellRings: number;
  bikeRampJumps: number;
  bikeGroundError: number;
  trainX: number;
  trainY: number;
  trainZ: number;
  trainSpeed: number;
  trainRoll: number;
  trainAutoCruise: boolean;
  trainWhistles: number;
  trainDeliveries: number;
  trainTrackProgress: number;
  skiffX: number;
  skiffY: number;
  skiffZ: number;
  skiffYaw: number;
  skiffPitch: number;
  camX: number;
  camY: number;
  camZ: number;
  camYaw: number;
  camPitch: number;
  score: number;
  deliveries: number;
  vistasVisited: number;
  boostCharge: number;
  timeRemaining: number;
  wallCollisions: number;
  cameraSpringPulls: number;
  airshipAvoids: number;
  vehicleSwitches: number;
  aimCamHijackCount: number;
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
  activeVehicle: VehicleMode;
  relayLeg: RelayLeg;
  relayLoopsCompleted: number;
  trainCabinView: boolean;
  cameraMode: CameraMode;
  seed: number;
  sceneId: string;
  tick: number;
  simTime: number;
  worldTime: number;
  score: number;
  bestScore: number;
  deliveries: number;
  vistasVisited: number;
  timeRemaining: number;
  boostCharge: number;
  isBoosting: boolean;
  activePierIndex: number;
  distanceToPier: number;
  // Upper-layer Brass Sky-Skiff state
  skiffX: number;
  skiffY: number;
  skiffZ: number;
  vx: number;
  vy: number;
  vz: number;
  throttleSpeed: number;
  yaw: number;
  pitch: number;
  bank: number;
  speed: number;
  accelVisual: number;
  // Lower-layer Wing-Bike state
  bikeX: number;
  bikeY: number;
  bikeZ: number;
  bikeVx: number;
  bikeVy: number;
  bikeVz: number;
  bikeYaw: number;
  bikePitch: number;
  bikeRoll: number;
  bikeSpeed: number;
  bikeGrounded: boolean;
  bikeWingsOpen: boolean;
  bikeWingAmount: number;
  bikeGroundError: number;
  bikeBellRings: number;
  bikeRampJumps: number;
  bikeRelayDone: boolean;
  // Mid-layer 3-Car Steam Sky-Train state
  trainX: number;
  trainY: number;
  trainZ: number;
  trainYaw: number;
  trainRoll: number;
  trainSpeed: number;
  trainAutoCruise: boolean;
  trainWhistles: number;
  trainDeliveries: number;
  trainTrackProgress: number;
  trainRelayDone: boolean;
  // Shared FX & Telemetry counters
  vehicleSwitches: number;
  bumpFlash: number;
  camShake: number;
  wallCollisions: number;
  cameraSpringPulls: number;
  airshipAvoids: number;
  deliverFlash: number;
}
