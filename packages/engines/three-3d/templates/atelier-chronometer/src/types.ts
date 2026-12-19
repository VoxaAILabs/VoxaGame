export type Phase = "menu" | "playing" | "paused" | "cleared" | "failed";

export type PlayMode = "perform" | "calibrate";

export type CameraPresetId = "home" | "comb" | "tourbillon" | "geartrain" | "back" | "whole";

export type MelodyPresetId = "baroque" | "pentatonic" | "waltz" | "free";

/** Tempo clutch detents: 0 = 1:1 Adagio, 1 = 3:2 Golden Fifth, 2 = 2:1 Allegro Octave */
export type TempoDetent = 0 | 1 | 2;

/** Harmony drum drive detents: 0 = 1x Direct, 1 = 3:2 Syncopated, 2 = -1x Retrograde */
export type HarmonyDetent = 0 | 1 | 2;

/** Tourbillon planetary direction: 0 = Prograde CW (+1), 1 = Retrograde CCW (-1) */
export type TourbillonDetent = 0 | 1;

/** Balance micrometer trim: -1 = Slow, 0 = Calibrated, +1 = Fast */
export type MicrometerStep = -1 | 0 | 1;

export type ClutchId = "tempo" | "harmony" | "tourbillon";

export interface Tuning {
  windingTorque: number;
  chimeResonance: number;
  studioBackdrop: number;
  mechanismPace: number;
  ambientOcclusion: number;
}

export interface CalibrationTrialDef {
  readonly index: number;
  readonly roman: string;
  readonly id: string;
  readonly targetTempo: TempoDetent | null;
  readonly targetHarmony: HarmonyDetent | null;
  readonly targetTourbillon: TourbillonDetent | null;
  readonly targetMicrometer: MicrometerStep | null;
  readonly minTension: number;
  readonly minActivePins: number;
  readonly requireCombPluck: boolean;
}

export interface KinematicAuditReport {
  readonly coplanarMeshedPairsChecked: number;
  readonly mismatchedSourcePairs: number;
  readonly maxPitchError: number;
  readonly hardGearCollisionPairs: number;
  readonly crossGroupCollisions: number;
  readonly pillarGearCollisions: number;
  readonly conduitDrumClearanceMin: number;
  readonly chainBridgeClearanceMin: number;
  readonly chainDrumClearanceMin: number;
  readonly combTineMaxDeflectClearance: number;
  readonly bareTruncatedPillars: number;
  readonly passed: boolean;
}

export interface MovementGeometryMetrics {
  readonly gears: number;
  readonly bezierBridges: number;
  readonly decorativeArcPlates: number;
  readonly conduits: number;
  readonly combDamperSprings: number;
  readonly closedChains: number;
  readonly hangingChains: number;
  readonly combTines: number;
  readonly bluedScrews: number;
  readonly rubyJewels: number;
  readonly superellipseShells: number;
  readonly triangles: number;
  readonly drawCallsEstimate: number;
  readonly kinematicAudit: KinematicAuditReport;
}

export interface InteractiveTargetScreenPos {
  readonly id: string;
  readonly kind: "clutch" | "crown" | "micrometer" | "comb" | "drumPin";
  readonly x: number;
  readonly y: number;
  readonly visible: boolean;
}

export interface SimulationState {
  phase: Phase;
  mode: PlayMode;
  seed: number;
  sceneId: string;
  tick: number;
  score: number;

  // Master drive & flywheel physics
  driveRunning: boolean;
  paceMultiplier: number;
  masterPhase: number;
  driveVelocity: number;
  /** Stored mainspring tension 0..1 (recharges when winding, slowly settles toward idle cruise) */
  springTension: number;

  // Separate integrated downstream phases (so shifting gear ratios never causes a phase jump!)
  ratioTrainPhase: number;
  harmonicDrumPhase: number;
  tourbillonPhase: number;
  crankPhase: number;

  // Damped physical counterweight pendulum
  pendulumAngle: number;
  pendulumVel: number;

  // Escapement balance wheel oscillation
  balancePhase: number;

  // Interactive 3D mechanical controls
  tempoDetent: TempoDetent;
  harmonyDetent: HarmonyDetent;
  tourbillonDetent: TourbillonDetent;
  micrometer: MicrometerStep;

  // Smooth visual interpolation for shifting levers & sliding forks
  tempoAnim: number;
  harmonyAnim: number;
  tourbillonAnim: number;
  micrometerAnim: number;

  // Musical carillon: 128 tapered steel tines + 16 interactive brass drum pins
  melodyPreset: MelodyPresetId;
  drumPins: boolean[];
  drumPinAnim: number[];
  tineDeflect: Float32Array;
  tineVel: Float32Array;
  tineFlash: Float32Array;
  combSweepAngleDeg: number;
  totalCombPlucks: number;
  totalClutchShifts: number;
  totalDrumPinToggles: number;
  totalWindDragEvents: number;

  // Master Calibration 4-trial progression
  trialIndex: number;
  completedTrials: number;
  resonanceCharge: number;
  climaxActive: boolean;
  climaxTimer: number;
  climaxArpeggioIndex: number;
  trialCombPlucked: boolean;
  allTrialsComplete: boolean;

  // Structured recent events for telemetry
  events: string[];
}

export interface SimCallbacks {
  onEscapementTick?: (isTock: boolean, speed: number) => void;
  onWindRatchet?: (intensity: number, dir: number) => void;
  onClutchShift?: (id: ClutchId, detent: number) => void;
  onMicrometerClick?: (step: MicrometerStep) => void;
  onDrumPinToggle?: (pinIndex: number, active: boolean) => void;
  onCombPluck?: (tineIndex: number, velocity: number, fromUser: boolean) => void;
  onTrialLocked?: (trialIndex: number) => void;
  onClimaxTrigger?: () => void;
}
