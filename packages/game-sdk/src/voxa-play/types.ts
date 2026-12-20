/**
 * Structural types matching `@pressmake/protocol/play` without pulling external
 * runtime dependencies into constrained game bundles or isolated candidate typechecks.
 * Exact assignability to `@pressmake/protocol/play` is verified in unit tests.
 */

export const VOXA_PLAY_VERSION = 1 as const;

export type ViewportMode = "portrait" | "responsive" | "landscape";

export interface PlayViewport {
  readonly width: number;
  readonly height: number;
}

export type PlayInputDevice =
  | "touch"
  | "keyboard"
  | "pointer"
  | "relative_pointer"
  | "gamepad";

export type PlayTouchGesture = "tap" | "drag" | "swipe" | "pinch" | "hold";

export interface PlayInputCapabilityGroup {
  readonly devices: PlayInputDevice[];
  readonly touchPoints: number;
  readonly gestures: PlayTouchGesture[];
}

export type InputCapabilities = PlayInputCapabilityGroup[];

export type PlayGraphicsBackend = "canvas2d" | "webgl" | "webgl2" | "webgpu";

export interface PlayGraphics {
  readonly backend: PlayGraphicsBackend;
  readonly verifiedFallback?: PlayGraphicsBackend;
  readonly memoryRisk: "low" | "medium" | "high";
}

export interface PlayAudio {
  readonly required: boolean;
  readonly supportsMute: boolean;
}

export interface PlayExperience {
  readonly start: string;
  readonly coreAction: string;
  readonly observableResult: string;
  readonly restart: string;
}

export interface PlayLifecycleDeclarations {
  readonly version: typeof VOXA_PLAY_VERSION;
  readonly pause: boolean;
  readonly resume: boolean;
  readonly teardown: boolean;
  readonly timeoutMs: number;
}

export interface PlayReplayDeclarations {
  readonly mode: "native" | "cold_restart";
  readonly saveVersion?: number;
}

export interface PlayDeclarations {
  readonly viewportMode: ViewportMode;
  readonly minViewport: PlayViewport;
  readonly safeArea: boolean;
  readonly fit: "contain" | "cover" | "reflow";
  readonly inputCapabilities: InputCapabilities;
  readonly graphics: PlayGraphics;
  readonly audio: PlayAudio;
  readonly requiredFeatures: string[];
  readonly lifecycle: PlayLifecycleDeclarations;
  readonly replay: PlayReplayDeclarations;
  readonly experience: PlayExperience;
}

export interface PlayReleaseMountIdentity {
  readonly releaseId: string;
  readonly artifactDigest: string;
  readonly mountId: string;
  readonly generation: number;
}

export interface PlayBuildMountIdentity {
  readonly buildId: string;
  readonly artifactDigest: string;
  readonly mountId: string;
  readonly generation: number;
}

export type PlayMountIdentity = PlayReleaseMountIdentity | PlayBuildMountIdentity;

export type VoxaPlayAudioWireState = "muted" | "audible" | "blocked" | "none";
export type VoxaPlayAudioStatus = "muted" | "audible" | "blocked" | "unavailable";

export function toWireAudioState(status: VoxaPlayAudioStatus): VoxaPlayAudioWireState {
  return status === "unavailable" ? "none" : status;
}

export function fromWireAudioState(state: VoxaPlayAudioWireState): VoxaPlayAudioStatus {
  return state === "none" ? "unavailable" : state;
}

export interface VoxaPlayPayloadMap {
  HELLO: { challenge: string; declarations: PlayDeclarations };
  READY: { challenge: string };
  FIRST_FRAME: PlayViewport;
  INPUT_READY: Record<string, never>;
  START: { mode: "title" | "instant" };
  STARTED: { roundId: string };
  PAUSE: Record<string, never>;
  PAUSED: Record<string, never>;
  RESUME: Record<string, never>;
  RESUMED: Record<string, never>;
  SET_MUTED: { muted: boolean };
  AUDIO_STATE: { state: VoxaPlayAudioWireState };
  REQUEST_REPLAY: { roundId: string };
  REPLAYED: { roundId: string };
  TEARDOWN: Record<string, never>;
  DISPOSED: Record<string, never>;
  ERROR: { code: string; recoverable: boolean };
  CONTEXT_LOST: { recoverable: boolean };
  GAME_OVER: { roundId: string };
}

export type VoxaPlayMessageType = keyof VoxaPlayPayloadMap;

export const VOXA_PLAY_MESSAGE_TYPES: readonly VoxaPlayMessageType[] = Object.freeze([
  "HELLO",
  "READY",
  "FIRST_FRAME",
  "INPUT_READY",
  "START",
  "STARTED",
  "PAUSE",
  "PAUSED",
  "RESUME",
  "RESUMED",
  "SET_MUTED",
  "AUDIO_STATE",
  "REQUEST_REPLAY",
  "REPLAYED",
  "TEARDOWN",
  "DISPOSED",
  "ERROR",
  "CONTEXT_LOST",
  "GAME_OVER",
] as const);

export type VoxaPlayEnvelope = PlayMountIdentity & {
  version: typeof VOXA_PLAY_VERSION;
  seq: number;
  requestId: string;
} & {
  [K in VoxaPlayMessageType]: { type: K; payload: VoxaPlayPayloadMap[K] };
}[VoxaPlayMessageType];

export type VoxaPlayEnvelopeOf<T extends VoxaPlayMessageType> = PlayMountIdentity & {
  version: typeof VOXA_PLAY_VERSION;
  seq: number;
  requestId: string;
  type: T;
  payload: VoxaPlayPayloadMap[T];
};

// Implemented inside one untrusted game document. No host bridge crosses the boundary.
export interface VoxaPlayRuntime {
  readonly declarations: PlayDeclarations;
  receive(message: VoxaPlayEnvelope): void;
  dispose(): void;
}
