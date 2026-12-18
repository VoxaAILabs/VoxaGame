export type Phase = "menu" | "playing" | "paused" | "cleared" | "failed";

export type PlayMode = "puzzle" | "zen";

export type GearTeeth = 12 | 18 | 24;

export type SpinDirection = 1 | -1 | 0;

export type CameraPresetId = "home" | "comb" | "escapement" | "vault" | "whole";

export interface Tuning {
  windingTorque: number;
  chimeResonance: number;
  studioBackdrop: number;
  mechanismPace: number;
  ambientOcclusion: number;
}

export interface GearNodeDef {
  readonly id: string;
  readonly kind: "drive" | "socket" | "clutch" | "vault";
  readonly x: number;
  readonly y: number;
  /** Fixed tooth count for drive/clutch/vault, or pre-placed gear in Zen mode. */
  readonly fixedTeeth?: GearTeeth;
  /** Default gear pre-mounted on start (used for Zen mode or optional starter). */
  readonly initialTeeth?: GearTeeth | null;
  /** Allowed selectable teeth hint for sockets (for validation & guide). */
  readonly targetTeeth?: GearTeeth;
  /** For vault cores: required spin direction (+1 CW, -1 CCW, 0 = either). */
  readonly requiredDir?: SpinDirection;
  /** For vault cores: optional minimum absolute speed multiplier relative to drive. */
  readonly minSpeedRatio?: number;
  /** Jewel accent hue on axle or vault core. */
  readonly jewel?: "ruby" | "sapphire" | "amber";
}

export interface ChamberDef {
  readonly index: number;
  readonly roman: string;
  readonly id: string;
  readonly nodes: readonly GearNodeDef[];
  /** Indices (0..7) on the 8-pin harmonic comb required to be active; empty if comb pins are optional. */
  readonly targetCombPins: readonly number[];
  /** Pre-lit comb pins on chamber entry (0..7). */
  readonly initialCombPins: readonly number[];
  /** Recommended tray gear highlighted on entry. */
  readonly defaultTrayTeeth: GearTeeth;
}

export interface NodeSimState {
  readonly id: string;
  readonly kind: GearNodeDef["kind"];
  readonly x: number;
  readonly y: number;
  teeth: GearTeeth | null;
  powered: boolean;
  /** Signed speed multiplier relative to drive shaft (+1 = CW, -1 = CCW). */
  speedRatio: number;
  /** Exact static phase alignment in radians so teeth never interpenetrate. */
  phaseOffset: number;
  /** Current world rotation angle in radians. */
  angle: number;
  /** For clutch nodes: whether reverser lever is flipped to invert output spin. */
  reversed: boolean;
  /** Smooth animated lever position (-1..+1). */
  leverAnim: number;
  /** For vault nodes: whether torque direction & speed satisfy requirements. */
  satisfied: boolean;
  /** For vault nodes: resonance charge 0..1. */
  charge: number;
  /** Visual snap-in pop animation 0..1. */
  snapAnim: number;
  /** Error shake animation 0..1 when oversized gear attempted. */
  rejectAnim: number;
  /** Parent node ID supplying torque (for kinetic energy pulse arc). */
  sourceId: string | null;
}

export interface TorqueLinkState {
  readonly fromId: string;
  readonly toId: string;
  readonly active: boolean;
  readonly speedRatio: number;
}

export interface SimulationState {
  phase: Phase;
  mode: PlayMode;
  seed: number;
  sceneId: string;
  tick: number;
  chamberIndex: number;
  solvedChambers: number;
  score: number;
  selectedTeeth: GearTeeth;
  /** Master drive phase (radians). */
  windPhase: number;
  /** Current angular velocity of the drive shaft (rad/s). */
  driveVelocity: number;
  /** Target cruise drive velocity (1 = normal pace, 0 = paused). */
  driveRunning: boolean;
  /** Manual pace button multiplier (0.5 / 1 / 1.75). */
  paceMultiplier: number;
  /** Damped harmonic pendulum angle (rad) and angular velocity. */
  pendulumAngle: number;
  pendulumVel: number;
  /** Balance wheel oscillation phase. */
  balancePhase: number;
  /** Stylus sweep angle across the 96-tine musical comb (degrees). */
  stylusAngleDeg: number;
  /** Active state of the 8 interactive brass chime pins on the comb. */
  combPins: boolean[];
  /** Per-pin pulse glow decay (0..1) when struck. */
  combPinFlash: number[];
  /** Node map for current chamber / zen mode. */
  nodes: NodeSimState[];
  /** Active meshed torque links for glowing energy filaments. */
  links: TorqueLinkState[];
  /** Vault chamber lock progress (0..1). */
  vaultCharge: number;
  /** Physical 3D iris vault bloom opening progress (0..1). */
  vaultBloom: number;
  /** Whether current chamber has been solved and is blooming. */
  chamberSolved: boolean;
  /** Seconds elapsed since current chamber solved (for celebration & auto-prompt). */
  solvedTimer: number;
  /** Total placed gears count across session. */
  placedGears: number;
  /** Recent structured gameplay events. */
  events: string[];
}

export interface SimCallbacks {
  onEscapementTick?: (isTock: boolean, speed: number) => void;
  onWindRatchet?: (intensity: number, dir: number) => void;
  onCombStrike?: (pinIndex: number, noteIndex: number, isTarget: boolean) => void;
  onVaultCoreLocked?: (nodeId: string) => void;
  onChamberSolved?: (chamberIndex: number) => void;
  onGearSnap?: (teeth: GearTeeth, meshed: boolean) => void;
  onGearRemove?: () => void;
  onGearReject?: () => void;
  onClutchFlip?: (reversed: boolean) => void;
  onPinToggle?: (pinIndex: number, active: boolean) => void;
}
