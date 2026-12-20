import { randomUUID } from "node:crypto";
import {
  GameSnapshotSchema,
  InteractiveInputSchema, checkInputSamples, interactiveInputDuration, type InteractiveInput, type InteractiveInputSample as InputSample,
  canonicalJson,
  isConsoleErrorWaived,
  type BuiltArtifact,
  type GameSnapshot,
  type SceneAuditPolicy,
  type SceneAuditViewportReport,
  type UiCraftReport,
  type ViewportPreset,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { IN_PAGE_READ_CAMERA_FN } from "./scene-audit.js";
import {
  collectInPageHealthFailures, IN_PAGE_READ_DELIVERY_HEALTH_PROBE_FN, parseInPageDeliveryHealthSnapshot,
} from "./delivery-health-gate.js";
import { decodeStandardPngRgba } from "./png.js";
import {
  IN_PAGE_COLLECT_UI_CRAFT_FN,
  IN_PAGE_RUN_SCENE_AUDIT_FN,
  IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN,
  IN_PAGE_SAMPLE_PURE_CANVAS_FN,
  analyzePngVisualMetrics,
  computePngMotionDelta,
  evaluateUiCraftAudit,
  evaluateUiLayoutAudit,
  parseSceneAuditViewportReport,
  type UiCraftViewportInput,
  type UiLayoutAuditIssue,
  type UiLayoutAuditReport,
  type VisualFrameMetrics,
} from "./quality-gate.js";
import { parsePureCanvasSample } from "./ui-layout-audit.js";
import {
  IN_PAGE_READ_HOST_AUDIO_PROBE_FN,
  parseHostAudioObservation,
  type HostAudioObservation,
} from "./representative-audio.js";
import { startSealedArtifactServer, type SealedArtifactServer } from "./server.js";

import { createInputScope, runTimedInput, type pointerCommand } from "./timed-input.js";
import { startControlTrace } from "./control-trace.js";
export { INSTALL_CONTROL_TRACE } from "./control-trace.js";
export { browserKeyEvent } from "./browser-keys.js";
export type { InputSample };

export type PlaySessionViewportId = "desktop" | "mobile" | "mobile-landscape";

export const PLAY_SESSION_VIEWPORTS: Record<PlaySessionViewportId, ViewportPreset> = {
  desktop: { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
  mobile: { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
  "mobile-landscape": { id: "mobile-landscape", width: 844, height: 390, isMobile: true, hasTouch: true },
};

export const DEFAULT_PLAY_SESSION_MAX_CONCURRENT = 2;
export const DEFAULT_PLAY_SESSION_IDLE_TTL_MS = 5 * 60_000;
export const PLAY_SESSION_MAX_KEY_HOLD_MS = 4000;
export const PLAY_SESSION_DEFAULT_KEY_HOLD_MS = 180;
export const PLAY_SESSION_MAX_WAIT_MS = 5000;
export const PLAY_SESSION_MAX_BURST_COUNT = 4;
export const PLAY_SESSION_MIN_INTERVAL_MS = 100;
export const PLAY_SESSION_MAX_INTERVAL_MS = 1500;
export const PLAY_SESSION_DEFAULT_INTERVAL_MS = 250;

export interface PlaySessionInteractiveElement {
  selector: string;
  label: string;
  role: string;
  tag: string;
  disabled: boolean;
  rect: { x: number; y: number; width: number; height: number };
}

export type PlaySessionDebugCommand = "reset" | "setSeed" | "step" | "warp";

export type PlaySessionAction =
  | {
      type: "click";
      selector?: string;
      label?: string;
      x?: number;
      y?: number;
      button?: "left" | "right" | "middle";
      doubleClick?: boolean;
    }
  | InteractiveInput
  | {
      type: "wait";
      ms: number;
    }
  | {
      type: "viewport";
      viewport: PlaySessionViewportId;
    }
  | {
      type: "debug";
      command: PlaySessionDebugCommand;
      seed?: number;
      ticks?: number;
      input?: Record<string, unknown>;
      target?: string | Record<string, unknown>;
      level?: string | number;
      phase?: string;
      args?: unknown;
    };

export interface PlaySessionActionStepResult {
  index: number;
  actionId?: string;
  type: PlaySessionAction["type"];
  ok: boolean;
  detail?: string;
  error?: string;
  debugSupported?: boolean;
  samples?: InputSample[];
  events?: import("@pressmake/protocol").ControlEvent[];
  releaseElapsedMs?: number;
  result?: unknown;
}

export interface OpenPlaytestSessionArgs {
  artifact: BuiltArtifact;
  /** Author only. Track the input trace and sample a separate submitted canvas on capture. */
  cameraDiagnostics?: boolean;
  viewport?: PlaySessionViewportId;
  seed?: number;
  sceneId?: string;
  requiresWebGL?: boolean;
  bootTimeoutMs?: number;
  waivedConsolePatterns?: readonly string[];
  sceneAuditPolicy?: SceneAuditPolicy;
  signal?: AbortSignal;
}

export interface PlayDiagnostic {
  kind: "webgpu-limit" | "webgpu" | "webgl-context" | "shader" | "asset-http" | "asset-decode" | "javascript" | "console" | "capture";
  message: string;
  viewport: PlaySessionViewportId;
  count: number;
}

function diagnosticKind(message: string, pageError: boolean): PlayDiagnostic["kind"] {
  if (/\[MISSING_ASSET:|Failed to load resource|decodeAudioData/i.test(message)) {
    return /HTTP \d+|network failure|Failed to load resource/i.test(message) ? "asset-http" : "asset-decode";
  }
  if (/webglcontextlost|WebGL context (?:was )?lost|CONTEXT_LOST_WEBGL/i.test(message)) return "webgl-context";
  if (/shader.*(?:compil|error)|compil.*shader|WGSL.*error/i.test(message)) return "shader";
  if (/(?:binding|buffer)/i.test(message) && /max(?:imum)?|exceed|too (?:many|large)|limit/i.test(message)) return "webgpu-limit";
  if (/webgpu|GPUValidationError|uncapturederror|GPUDevice/i.test(message)) return "webgpu";
  return pageError ? "javascript" : "console";
}

export interface PlayFrameMetadata {
  sourceWidth: number;
  sourceHeight: number;
  cssWidth: number;
  cssHeight: number;
  dpr: number;
  timestampMs: number;
  actionIndex?: number;
  sampleIndex?: number;
}

interface PlayObservation {
  firstError?: PlayDiagnostic;
  diagnostics?: PlayDiagnostic[];
  screenshotDataUrls?: string[];
  frameMetadata?: PlayFrameMetadata[];
}

export interface OpenPlaytestSessionResult extends PlayObservation {
  sessionId: string;
  viewport: PlaySessionViewportId;
  url: string;
  snapshot: GameSnapshot | null;
  interactiveElements: PlaySessionInteractiveElement[];
  consoleErrors: string[];
  pageErrors: string[];
}

export interface ActPlaytestSessionArgs {
  sessionId: string;
  actions: readonly PlaySessionAction[];
  signal?: AbortSignal;
}

export interface ActPlaytestSessionResult extends PlayObservation {
  sessionId: string;
  viewport: PlaySessionViewportId;
  snapshot: GameSnapshot | null;
  interactiveElements: PlaySessionInteractiveElement[];
  consoleErrors: string[];
  pageErrors: string[];
  hostAudio?: HostAudioObservation;
  actionResults: PlaySessionActionStepResult[];
  failedStep?: PlaySessionActionStepResult;
}

export interface InspectPlaytestSessionArgs {
  sessionId: string;
  signal?: AbortSignal;
}

export interface InspectPlaytestSessionResult extends PlayObservation {
  sessionId: string;
  viewport: PlaySessionViewportId;
  url: string;
  snapshot: GameSnapshot | null;
  interactiveElements: PlaySessionInteractiveElement[];
  uiLayoutAudit?: UiLayoutAuditReport;
  uiLayoutFixHints?: readonly UiLayoutAuditIssue[];
  uiCraftAudit?: UiCraftReport;
  sceneAudit?: SceneAuditViewportReport;
  hostAudio?: HostAudioObservation;
  consoleErrors: string[];
  pageErrors: string[];
}

export interface CapturePlaytestSessionArgs {
  sessionId: string;
  burstCount?: number;
  intervalMs?: number;
  signal?: AbortSignal;
}

export interface CapturePlaytestSessionFrame {
  index: number;
  timestampMs: number;
  buffer: Buffer;
  dataUrl: string;
  metrics: VisualFrameMetrics;
}

export interface CapturePlaytestSessionResult extends PlayObservation {
  sessionId: string;
  cameraDiagnostic?: PlayCameraDiagnostic;
  viewport: PlaySessionViewportId;
  buffer: Buffer;
  dataUrl: string;
  visualMetrics: VisualFrameMetrics;
  frames: CapturePlaytestSessionFrame[];
  motionDeltas: number[];
  snapshot: GameSnapshot | null;
  hostAudio?: HostAudioObservation;
  consoleErrors: string[];
  pageErrors: string[];
}

export interface ClosePlaytestSessionArgs {
  sessionId: string;
}

export interface ClosePlaytestSessionResult {
  sessionId: string;
  closed: boolean;
}

export interface PlaytestSessionLifecycleOptions {
  openPage: (params: OpenInteractivePageParams) => Promise<PlaySessionPage>;
  maxSessions?: number;
  idleTtlMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  onSessionClosed?: (sessionId: string) => void;
}

export interface OpenInteractivePageParams {
  artifact: BuiltArtifact;
  url: string;
  port: number;
  viewport: ViewportPreset;
  bootTimeoutMs: number;
  requiresWebGL: boolean;
  engineId: BuiltArtifact["manifest"]["engineId"];
  onConsoleError: (message: string) => void;
  onPageError: (message: string) => void;
  signal: AbortSignal;
}

export interface PlaySessionPoint { x: number; y: number }

export interface PlaySessionClickOptions {
  button: "left" | "right" | "middle";
  doubleClick: boolean;
  touch: boolean;
}

export type PlaySessionReadbackKind = "open" | "act" | "inspect";

interface RawPlaySessionReadback {
  snapshot: unknown;
  interactiveElements: unknown;
  hostAudio?: unknown;
  uiLayout?: unknown;
  uiCraft?: unknown;
  canvas?: unknown;
  scene?: unknown;
  snapshotAuditRecovery?: { hasSceneProbe: boolean };
}

export interface PlaySessionPage {
  evaluate<T, A = undefined>(script: string | ((arg: A) => T | Promise<T>), arg?: A): Promise<T>;
  readback?(kind: PlaySessionReadbackKind): Promise<RawPlaySessionReadback>;
  clickTarget(target: { selector: string } | { label: string }, options: PlaySessionClickOptions): Promise<void>;
  click(point: PlaySessionPoint, options: PlaySessionClickOptions): Promise<void>;
  drag?(from: PlaySessionPoint, to: PlaySessionPoint, options: { steps: number; holdMs: number; touch: boolean; signal?: AbortSignal | undefined }): Promise<void>;
  key(code: string, down: boolean, modifiers?: number): Promise<void>;
  pointer?(command: ReturnType<typeof pointerCommand>): Promise<unknown>;
  captureInputFrame?(): Promise<Buffer>;
  onInputBlur?(cancel: () => void): () => void;
  setViewport(viewport: ViewportPreset): Promise<void>;
  capture(): Promise<Buffer>;
  close(): Promise<void>;
}

interface ActivePlaySession {
  readonly sessionId: string;
  cameraTrace?: CameraTrace | null;
  readonly artifactDigestHex: string;
  readonly server: SealedArtifactServer;
  readonly page: PlaySessionPage;
  readonly url: string;
  readonly sceneAuditPolicy?: SceneAuditPolicy;
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  readonly diagnostics: PlayDiagnostic[];
  viewport: PlaySessionViewportId;
  lastActivityAt: number;
  inFlight: number;
  closed: boolean;
  input?: ReturnType<typeof createInputScope>;
  closing?: Promise<void>;
  removeOpenAbortListener?: () => void;
  queue: Promise<void>;
}

const MAX_CAPTURED_ERRORS = 80;
const OPERATION_TIMEOUT_MS = 60_000;

type CameraTrace = { inputTraceDigest: string; inputPhase: string };
type CameraVector = readonly [number, number, number];
type CameraView = {
  backend: "webgl" | "webgpu";
  position: CameraVector;
  forward: CameraVector;
  up: CameraVector;
  zoom: number;
  near: number;
  far: number;
  view: readonly number[];
  exposure?: number;
  cssWidth: number;
  cssHeight: number;
  dpr: number;
  canvasWidth: number;
  canvasHeight: number;
} & (
  | { projection: "perspective"; fov: number; aspect: number; filmOffset: number }
  | { projection: "orthographic"; left: number; right: number; top: number; bottom: number }
);

/** The page screenshot may include DOM or a different tick. Only frameDigestHex
 * identifies the PNG observed atomically with the associated camera. */
export type PlayCameraDiagnostic =
  | { status: "missing" | "unavailable"; reason: string }
  | (CameraTrace & {
    status: "ok";
    artifactDigestHex: string;
    mainFrameDigestHex: string;
    frameDigestHex: string;
    seed: number;
    phase: "playing";
    sceneId: string;
    tick: number;
    viewport: PlaySessionViewportId;
    camera: CameraView;
  });

// Use the live draw under the existing probe's before/after identity checks.
// No camera overrides, debug steps or writes to the main capture, even on timeout.
async function sampleCamera(session: ActivePlaySession, main: Buffer): Promise<PlayCameraDiagnostic> {
  const trace = session.cameraTrace;
  if (!trace) return { status: "unavailable", reason: "Incomplete input trace" };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const atom = await Promise.race([
      session.page.evaluate<{
        phase: string; seed: number; sceneId: string; tick: number; png: string; audit: CameraView | null;
      } | null | false>(`typeof window.__pmCaptureGameplayAuditFrame === "function" &&
        window.__pmCaptureGameplayAuditFrame(() => ${IN_PAGE_READ_CAMERA_FN})`),
      new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), 250); }),
    ]);
    if (atom === false) return { status: "unavailable", reason: "No submitted-frame hook" };
    if (!atom?.audit || atom.phase !== "playing" || !Number.isSafeInteger(atom.seed) || !Number.isSafeInteger(atom.tick) ||
        atom.tick < 0 || typeof atom.sceneId !== "string" || !atom.sceneId || !atom.png?.startsWith("data:image/png;base64,")) {
      return { status: "missing", reason: "No matching gameplay draw, camera and tick" };
    }
    const png = Buffer.from(atom.png.slice("data:image/png;base64,".length), "base64");
    if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47 ||
        png.readUInt32BE(16) !== atom.audit.canvasWidth || png.readUInt32BE(20) !== atom.audit.canvasHeight) {
      return { status: "missing", reason: "Canvas readback missing or resized" };
    }
    return {
      status: "ok", ...trace, artifactDigestHex: session.artifactDigestHex, viewport: session.viewport,
      mainFrameDigestHex: sha256Hex(main), frameDigestHex: sha256Hex(png),
      seed: atom.seed, phase: atom.phase, sceneId: atom.sceneId, tick: atom.tick, camera: atom.audit,
    };
  } catch {
    return { status: "unavailable", reason: "Camera readback failed" };
  } finally {
    clearTimeout(timeout);
  }
}

/** Compare like-for-like replays across revisions and rendering backends.
 * Clip-space matrix conventions, artifacts and pixel digests may differ. */
export function comparePlayCameras(a?: PlayCameraDiagnostic, b?: PlayCameraDiagnostic) {
  if (a?.status !== "ok" || b?.status !== "ok") return { status: "unavailable", differences: ["sample"] } as const;
  const context = (["seed", "sceneId", "phase", "tick", "inputPhase", "inputTraceDigest", "viewport"] as const)
    .filter(key => a[key] !== b[key]);
  if (context.length) return { status: "unavailable", differences: context } as const;
  const x = a.camera, y = b.camera;
  const differences: string[] = [];
  const different = (v: number, w: number) => Math.abs(v - w) > 1e-6;
  for (const key of ["position", "forward", "up", "view"] as const) {
    if (x[key].length !== y[key].length || x[key].some((v, i) => different(v, y[key][i]!))) differences.push(key);
  }
  for (const key of ["zoom", "near", "far", "canvasWidth", "canvasHeight", "cssWidth", "cssHeight", "dpr"] as const) {
    if (different(x[key], y[key])) differences.push(key);
  }
  if (x.projection === "perspective" && y.projection === "perspective") {
    for (const key of ["fov", "aspect", "filmOffset"] as const) if (different(x[key], y[key])) differences.push(key);
  } else if (x.projection === "orthographic" && y.projection === "orthographic") {
    for (const key of ["left", "right", "top", "bottom"] as const) if (different(x[key], y[key])) differences.push(key);
  } else differences.push("projection");
  return { status: differences.length ? "drift_detected" : "matched", differences } as const;
}

function recordDiagnostic(diagnostics: PlayDiagnostic[], viewport: PlaySessionViewportId, kind: PlayDiagnostic["kind"], message: string) {
  const text = message.slice(0, 2048);
  const prior = diagnostics.find(d => d.kind === kind && d.viewport === viewport && d.message === text);
  if (prior) prior.count++;
  else if (diagnostics.length < MAX_CAPTURED_ERRORS) diagnostics.push({ kind, viewport, message: text, count: 1 });
}

function describePng(buffer: Buffer, timestampMs: number, vp: ViewportPreset,
  info?: { cssWidth: number; cssHeight: number; dpr: number } | null): PlayFrameMetadata {
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) throw new Error("Expected a PNG key frame");
  return {
    sourceWidth: buffer.readUInt32BE(16), sourceHeight: buffer.readUInt32BE(20),
    cssWidth: info && Number.isFinite(info.cssWidth) && info.cssWidth > 0 ? info.cssWidth : vp.width,
    cssHeight: info && Number.isFinite(info.cssHeight) && info.cssHeight > 0 ? info.cssHeight : vp.height,
    dpr: info && Number.isFinite(info.dpr) && info.dpr > 0 ? info.dpr : 1, timestampMs,
  };
}

type InputReading = { sample: InputSample; png?: Buffer };
type InputBatch = {
  viewport: ViewportPreset;
  actionIndex: number;
  readings: Promise<InputReading>[];
};

async function collectInputFrames(session: ActivePlaySession, batches: InputBatch[]) {
  const urls: string[] = [];
  const metadata: PlayFrameMetadata[] = [];
  for (const { viewport, actionIndex, readings } of batches) {
    (await Promise.all(readings)).forEach(({ sample, png }, sampleIndex) => {
      if (png) {
        try {
          const meta = describePng(png, sample.timestampMs, viewport);
          sample.sha256Hex = sha256Hex(png);
          sample.frameIndex = urls.length;
          urls.push("data:image/png;base64," + png.toString("base64"));
          metadata.push({ ...meta, actionIndex, sampleIndex });
        } catch (error) { sample.captureError = String(error); }
      }
      if (sample.captureError) recordDiagnostic(session.diagnostics, viewport.id, "capture", sample.captureError);
    });
  }
  return { urls, metadata };
}

// Observe under the same session lock as the input and snapshot.
async function observeSession(session: ActivePlaySession, now: () => number, burst?: CapturePlaytestSessionFrame[]): Promise<PlayObservation> {
  const result: PlayObservation = {};
  const vp = PLAY_SESSION_VIEWPORTS[session.viewport];
  try {
    const frames = burst ?? [{ buffer: await session.page.capture(), timestampMs: now() }];
    if (!frames[0]?.buffer) throw new Error("Missing PNG key frame");
    const info = await session.page.evaluate<{ cssWidth: number; cssHeight: number; dpr: number; health: unknown }>(
      `({cssWidth: innerWidth, cssHeight: innerHeight, dpr: devicePixelRatio, health: ${IN_PAGE_READ_DELIVERY_HEALTH_PROBE_FN}})`,
    ).catch(() => null);
    result.frameMetadata = frames.map(({ buffer, timestampMs }) => describePng(buffer, timestampMs, vp, info));
    if (!burst) result.screenshotDataUrls = frames.map(f => "data:image/png;base64," + f.buffer.toString("base64"));
    const health = parseInPageDeliveryHealthSnapshot(info?.health);
    if (health) {
      const failures = collectInPageHealthFailures({
        snapshot: health, viewportId: session.viewport, allowedOrigin: new URL(session.url).origin,
        existingPageErrors: session.pageErrors, existingMissingAssets: session.consoleErrors,
      });
      for (const message of failures.extraMissingAssets) {
        pushBounded(session.consoleErrors, message);
        recordDiagnostic(session.diagnostics, session.viewport, diagnosticKind(message, false), message);
      }
      for (const message of failures.extraPageErrors) {
        pushBounded(session.pageErrors, message);
        recordDiagnostic(session.diagnostics, session.viewport, diagnosticKind(message, true), message);
      }
      if (health.webglContextLost && !session.diagnostics.some(d => d.kind === "webgl-context")) {
        recordDiagnostic(session.diagnostics, session.viewport, "webgl-context", "WebGL context lost");
      }
    }
  } catch (err) {
    recordDiagnostic(session.diagnostics, session.viewport, "capture", err instanceof Error ? err.message : String(err));
  }
  const errors = session.diagnostics.map(d => ({ ...d }));
  const first = errors.find(d => d.kind !== "console") ?? errors[0];
  return first ? { ...result, firstError: first, diagnostics: errors.slice(0, 12) } : result;
}

function makeAbortError(message = "Playtest session aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

function pushBounded(target: string[], msg: string): void {
  if (target.length < MAX_CAPTURED_ERRORS) {
    target.push(msg.slice(0, 2048));
  }
}

function clampInt(raw: number | undefined, min: number, max: number, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new Error(`${name} must be a finite number`);
  }
  return Math.max(min, Math.min(max, Math.round(raw)));
}

function assertNormalizedCoord(raw: number | undefined, name: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1) {
    throw new Error(`${name} must be a finite number in [0, 1]`);
  }
  return raw;
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) return Promise.reject(makeAbortError());
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Browser-evaluated scanner returning visible, interactive DOM controls with deterministic CSS selectors.
 */
export const IN_PAGE_SCAN_INTERACTIVE_ELEMENTS_FN = String.raw`(() => {
  try {
    const doc = typeof document !== "undefined" ? document : null;
    if (!doc || !doc.body) return [];
    const styleOf = typeof getComputedStyle === "function" ? getComputedStyle : null;
    const docEl = doc.documentElement;
    const vw = (docEl && docEl.clientWidth) || (typeof innerWidth === "number" ? innerWidth : 0);
    const vh = (docEl && docEl.clientHeight) || (typeof innerHeight === "number" ? innerHeight : 0);
    const escapeCss = (val) => {
      if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(val);
      return String(val).replace(/([^a-zA-Z0-9_-])/g, "\\$1");
    };
    const isVisible = (el) => {
      let cur = el;
      while (cur && cur !== docEl) {
        if (cur.hidden === true) return false;
        if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return false;
        const st = styleOf ? styleOf(cur) : null;
        if (st && (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse" || Number(st.opacity) <= 0.05)) {
          return false;
        }
        cur = cur.parentElement;
      }
      return true;
    };
    const isUnique = (sel) => {
      try { return doc.querySelectorAll(sel).length === 1; } catch { return false; }
    };
    const buildSelector = (el) => {
      if (el.id) {
        const idSel = "#" + escapeCss(el.id);
        if (isUnique(idSel)) return idSel;
      }
      const tag = String(el.tagName || "div").toLowerCase();
      for (const attr of ["data-pm-action", "data-touch", "data-control", "data-upgrade", "data-dir", "data-direction", "name"]) {
        const val = el.getAttribute ? el.getAttribute(attr) : null;
        if (val) {
          const attrSel = tag + "[" + attr + "=" + JSON.stringify(val) + "]";
          if (isUnique(attrSel)) return attrSel;
        }
      }
      const parts = [];
      let cur = el;
      while (cur && cur !== doc.body && cur !== docEl && parts.length < 6) {
        if (cur.id) {
          const idSel = "#" + escapeCss(cur.id);
          if (isUnique(idSel)) {
            parts.unshift(idSel);
            break;
          }
        }
        const cTag = String(cur.tagName || "div").toLowerCase();
        let idx = 1;
        let sib = cur.previousElementSibling;
        while (sib) {
          if (String(sib.tagName || "").toLowerCase() === cTag) idx += 1;
          sib = sib.previousElementSibling;
        }
        parts.unshift(cTag + ":nth-of-type(" + idx + ")");
        cur = cur.parentElement;
      }
      const joined = parts.join(" > ");
      return joined || tag;
    };
    const labelOf = (el) => {
      const raw =
        (el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder"))) ||
        el.innerText ||
        el.textContent ||
        ("value" in el && typeof el.value === "string" ? el.value : "") ||
        el.id ||
        String(el.tagName || "").toLowerCase();
      return String(raw).replace(/\s+/g, " ").trim().slice(0, 80);
    };
    const candidates = doc.querySelectorAll(
      'button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="slider"], [data-touch], [data-control], [data-pm-action], [data-dir], [data-direction], [tabindex]:not([tabindex="-1"]), [onclick]'
    );
    const seen = new Set();
    const out = [];
    for (let i = 0; i < candidates.length && out.length < 60; i += 1) {
      const el = candidates[i];
      if (!el || seen.has(el) || typeof el.getBoundingClientRect !== "function") continue;
      seen.add(el);
      if (!isVisible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (!rect || rect.width < 1 || rect.height < 1) continue;
      if (vw > 0 && vh > 0 && (rect.right <= 0 || rect.left >= vw || rect.bottom <= 0 || rect.top >= vh)) continue;
      const tag = String(el.tagName || "").toLowerCase();
      const role = String((el.getAttribute && el.getAttribute("role")) || (tag === "a" ? "link" : tag));
      out.push({
        selector: buildSelector(el),
        label: labelOf(el),
        role,
        tag,
        disabled: Boolean(el.disabled || (el.getAttribute && el.getAttribute("aria-disabled") === "true")),
        rect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      });
    }
    return out;
  } catch {
    return [];
  }
})()`;

export function parseInteractiveElements(raw: unknown): PlaySessionInteractiveElement[] {
  if (!Array.isArray(raw)) return [];
  const out: PlaySessionInteractiveElement[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rect = rec.rect && typeof rec.rect === "object" ? (rec.rect as Record<string, unknown>) : null;
    if (typeof rec.selector !== "string" || !rec.selector || !rect) continue;
    const x = typeof rect.x === "number" && Number.isFinite(rect.x) ? rect.x : 0;
    const y = typeof rect.y === "number" && Number.isFinite(rect.y) ? rect.y : 0;
    const width = typeof rect.width === "number" && Number.isFinite(rect.width) ? rect.width : 0;
    const height = typeof rect.height === "number" && Number.isFinite(rect.height) ? rect.height : 0;
    out.push({
      selector: rec.selector,
      label: typeof rec.label === "string" ? rec.label : "",
      role: typeof rec.role === "string" ? rec.role : "element",
      tag: typeof rec.tag === "string" ? rec.tag : "div",
      disabled: rec.disabled === true,
      rect: { x, y, width, height },
    });
  }
  return out;
}

function computeMotionDeltaSafe(previous: CapturePlaytestSessionFrame, current: CapturePlaytestSessionFrame): number {
  // The visual report already measured the exact captures. Avoid decoding
  // both PNGs just to choose the strict, same-size motion path.
  if (previous.metrics.width === current.metrics.width && previous.metrics.height === current.metrics.height) {
    return computePngMotionDelta(previous.buffer, current.buffer);
  }
  const a = decodeStandardPngRgba(previous.buffer);
  const b = decodeStandardPngRgba(current.buffer);
  const cols = Math.min(96, Math.max(1, Math.min(a.width, b.width)));
  const rows = Math.min(54, Math.max(1, Math.min(a.height, b.height)));
  let sumDiff = 0;
  let count = 0;
  for (let gy = 0; gy < rows; gy += 1) {
    const ay = Math.min(a.height - 1, Math.floor(((gy + 0.5) * a.height) / rows));
    const by = Math.min(b.height - 1, Math.floor(((gy + 0.5) * b.height) / rows));
    for (let gx = 0; gx < cols; gx += 1) {
      const ax = Math.min(a.width - 1, Math.floor(((gx + 0.5) * a.width) / cols));
      const bx = Math.min(b.width - 1, Math.floor(((gx + 0.5) * b.width) / cols));
      const ia = (ay * a.width + ax) * a.channels;
      const ib = (by * b.width + bx) * b.channels;
      const alphaA = a.channels === 4 ? a.pixels[ia + 3]! / 255 : 1;
      const alphaB = b.channels === 4 ? b.pixels[ib + 3]! / 255 : 1;
      for (let c = 0; c < 3; c += 1) {
        sumDiff += Math.abs(a.pixels[ia + c]! * alphaA - b.pixels[ib + c]! * alphaB) / 765;
      }
      count += 1;
    }
  }
  return Number((count > 0 ? sumDiff / count : 0).toFixed(4));
}

export function inPageReadPlaySessionSnapshot(): unknown {
  const hook = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => unknown } }).__PRESSMAKE__;
  return typeof hook?.getSnapshot === "function" ? hook.getSnapshot() : null;
}

function parseSnapshot(raw: unknown): GameSnapshot | null {
  const parsed = GameSnapshotSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function readSnapshotNullable(page: Pick<PlaySessionPage, "evaluate">): Promise<GameSnapshot | null> {
  try {
    return parseSnapshot(await page.evaluate(inPageReadPlaySessionSnapshot));
  } catch {
    return null;
  }
}

async function scanInteractiveElementsSafe(page: Pick<PlaySessionPage, "evaluate">): Promise<PlaySessionInteractiveElement[]> {
  try {
    const raw = await page.evaluate(IN_PAGE_SCAN_INTERACTIVE_ELEMENTS_FN);
    return parseInteractiveElements(raw);
  } catch {
    return [];
  }
}

async function readHostAudioSafe(page: Pick<PlaySessionPage, "evaluate">): Promise<HostAudioObservation | undefined> {
  try {
    const raw = await page.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN);
    return parseHostAudioObservation(raw);
  } catch {
    return undefined;
  }
}

export const IN_PAGE_INSPECT_SCENE = `(() => { try { window.__pmMarkGameplayCanvas?.(); } catch {} return ${IN_PAGE_RUN_SCENE_AUDIT_FN}; })()`;

async function readSessionPage(page: PlaySessionPage, kind: PlaySessionReadbackKind, signal: AbortSignal) {
  if (page.readback) {
    try {
      const { snapshot, interactiveElements, hostAudio, ...audits } = await page.readback(kind);
      return {
        snapshot: parseSnapshot(snapshot),
        interactiveElements: parseInteractiveElements(interactiveElements),
        hostAudio: parseHostAudioObservation(hostAudio),
        ...audits,
      };
    } catch {
      // A failed batch transport or serialization can still leave individual probes available.
      signal.throwIfAborted();
    }
  }

  const inspect = kind === "inspect";
  const [snapshot, interactiveElements, uiLayout, uiCraft, canvas, hasScene, hostAudio] = await Promise.all([
    readSnapshotNullable(page),
    scanInteractiveElementsSafe(page),
    inspect ? page.evaluate(IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN).catch(() => null) : undefined,
    inspect ? page.evaluate(IN_PAGE_COLLECT_UI_CRAFT_FN).catch(() => null) : undefined,
    inspect ? page.evaluate(IN_PAGE_SAMPLE_PURE_CANVAS_FN).catch(() => null) : undefined,
    inspect ? page.evaluate(() => Boolean((window as unknown as { __PRESSMAKE_SCENE_PROBE__?: unknown }).__PRESSMAKE_SCENE_PROBE__))
      .catch(() => false) : false,
    kind !== "open" ? readHostAudioSafe(page) : undefined,
  ]);
  const scene = hasScene ? await page.evaluate(IN_PAGE_INSPECT_SCENE).catch(() => null) : undefined;
  return { snapshot, interactiveElements, hostAudio, uiLayout, uiCraft, canvas, scene, snapshotAuditRecovery: undefined };
}

async function blurActiveButtonSafe(page: Pick<PlaySessionPage, "evaluate">): Promise<void> {
  await page
    .evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      if (active && active.tagName === "BUTTON") active.blur();
    })
    .catch(() => {});
}

/** FIFO handoff. A cancelled waiter never acquires or releases the resource. */
class OpenWaitQueue {
  private readonly waiters = new Set<() => void>();

  wait(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const resume = () => {
        this.waiters.delete(resume);
        signal?.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        this.waiters.delete(resume);
        reject(makeAbortError("Playtest session open aborted"));
      };
      if (signal?.aborted) return cancel();
      this.waiters.add(resume);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  wakeNext(): boolean {
    const next = this.waiters.values().next().value;
    next?.();
    return next !== undefined;
  }
}

/**
 * Interactive multi-turn browser session lifecycle for deep gameplay QA.
 * Hosts each session against a sealed `127.0.0.1` artifact server with zero outbound egress,
 * bounds concurrency & idle lifetime, and cleans up all Chromium & HTTP resources on abort or close.
 */
export class PlaytestSessionLifecycle {
  private readonly maxSessions: number;
  private readonly idleTtlMs: number;
  private readonly openPage: PlaytestSessionLifecycleOptions["openPage"];
  private readonly managerSignal?: AbortSignal;
  private readonly now: () => number;
  private readonly onSessionClosed?: (sessionId: string) => void;
  private readonly sessions = new Map<string, ActivePlaySession>();
  private openLocked = false;
  private readonly openWaiters = new OpenWaitQueue();
  private readonly slotWaiters = new OpenWaitQueue();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private readonly onManagerAbort = () => {
    void this.closeAll().catch(() => {});
  };

  constructor(options: PlaytestSessionLifecycleOptions) {
    this.maxSessions = Math.max(1, Math.floor(options.maxSessions ?? DEFAULT_PLAY_SESSION_MAX_CONCURRENT));
    this.idleTtlMs = Math.max(100, Math.floor(options.idleTtlMs ?? DEFAULT_PLAY_SESSION_IDLE_TTL_MS));
    this.openPage = options.openPage;
    if (options.signal) {
      this.managerSignal = options.signal;
      if (this.managerSignal.aborted) {
        this.onManagerAbort();
      } else {
        this.managerSignal.addEventListener("abort", this.onManagerAbort, { once: true });
      }
    }
    this.now = options.now ?? (() => Date.now());
    if (options.onSessionClosed) this.onSessionClosed = options.onSessionClosed;
  }

  listSessionIds(): string[] {
    return [...this.sessions.values()].filter((session) => !session.closed).map((session) => session.sessionId);
  }

  async pruneIdleSessions(): Promise<string[]> {
    const cutoff = this.now() - this.idleTtlMs;
    const expiredIds: string[] = [];
    for (const [id, session] of this.sessions) {
      if (!session.closed && session.inFlight === 0 && session.lastActivityAt <= cutoff) {
        expiredIds.push(id);
      }
    }
    // Claim every expired ID before yielding. No later continuation can start
    // another eviction after the requesting open has been cancelled.
    await Promise.all(expiredIds.map((id) => this.closeSessionInternal(id)));
    return expiredIds;
  }

  private ensureIdleTimer(): void {
    if (this.idleTimer || this.sessions.size === 0) return;
    const intervalMs = Math.min(30_000, Math.max(50, Math.floor(this.idleTtlMs / 2)));
    this.idleTimer = setInterval(() => {
      void this.pruneIdleSessions().catch(() => {});
    }, intervalMs);
    this.idleTimer.unref?.();
  }

  private maybeStopIdleTimer(): void {
    if (this.sessions.size === 0 && this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private async acquireOpenLock(signal?: AbortSignal): Promise<void> {
    if (this.openLocked) return this.openWaiters.wait(signal);
    this.openLocked = true;
  }

  private async runWithOpenLock<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquireOpenLock(signal);
    try {
      return await fn();
    } finally {
      // Keep the lock reserved across the handoff, including to closeAll.
      if (!this.openWaiters.wakeNext()) this.openLocked = false;
    }
  }

  private runExclusiveOnSession<T>(
    sessionId: string,
    signal: AbortSignal | undefined,
    fn: (session: ActivePlaySession, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) {
      return Promise.reject(new Error(`Unknown or closed playtest session: ${sessionId}`));
    }
    session.inFlight += 1;
    const next = session.queue.then(async () => {
      if (session.closed) throw new Error(`Playtest session closed: ${sessionId}`);
      if (signal?.aborted) throw makeAbortError();
      const deadline = AbortSignal.timeout(OPERATION_TIMEOUT_MS);
      const operationSignal = combineSignals(signal, deadline)!;
      const closeOnAbort = () => { void this.closeSessionInternal(sessionId).catch(() => {}); };
      operationSignal.addEventListener("abort", closeOnAbort, { once: true });
      try {
        return await fn(session, operationSignal);
      } finally {
        operationSignal.removeEventListener("abort", closeOnAbort);
        if (operationSignal.aborted) {
          await this.closeSessionInternal(sessionId);
          if (deadline.aborted) throw new Error(`Playtest session operation timed out after ${OPERATION_TIMEOUT_MS}ms`);
          throw makeAbortError();
        }
      }
    }).finally(() => {
      session.inFlight -= 1;
      session.lastActivityAt = this.now();
    });
    session.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async open(args: OpenPlaytestSessionArgs): Promise<OpenPlaytestSessionResult> {
    const bootTimeoutMs = clampInt(args.bootTimeoutMs, 1000, 60_000, 15_000, "bootTimeoutMs");
    const deadline = AbortSignal.timeout(bootTimeoutMs + 30_000);
    const combinedSignal = combineSignals(combineSignals(this.managerSignal, args.signal), deadline)!;
    if (combinedSignal.aborted) {
      throw makeAbortError("Playtest session open aborted");
    }
    const viewportId: PlaySessionViewportId = args.viewport ?? "desktop";
    const vp = PLAY_SESSION_VIEWPORTS[viewportId];
    if (!Object.hasOwn(PLAY_SESSION_VIEWPORTS, viewportId) || !vp) {
      throw new Error(`Unsupported viewport: ${String(args.viewport)}`);
    }

    return this.runWithOpenLock(async () => {
      if (combinedSignal?.aborted) {
        throw makeAbortError("Playtest session open aborted");
      }
      // Closing sessions own their shared promises until retirement. Their
      // original turn's close(id) and project closeAll still join those promises
      // even if this open is cancelled or obtains a different slot first.
      void this.pruneIdleSessions().catch(() => {});
      while (this.sessions.size >= this.maxSessions) {
        if (combinedSignal.aborted) throw makeAbortError("Playtest session open aborted");
        const sessions = [...this.sessions.values()];
        if (!sessions.some((s) => s.closing)) {
          const oldestIdle = sessions
            .filter((s) => s.inFlight === 0)
            .sort((a, b) => a.lastActivityAt - b.lastActivityAt)[0];
          if (!oldestIdle) {
            throw new Error(
              `Maximum concurrent playtest sessions (${this.maxSessions}) reached and all sessions are currently busy`,
            );
          }
          void this.closeSessionInternal(oldestIdle.sessionId).catch(() => {});
        }
        // Only the lock holder waits here. Subscribe synchronously with the
        // capacity check so even a subsequently initiated close can wake us.
        await this.slotWaiters.wait(combinedSignal);
      }
      if (combinedSignal.aborted) throw makeAbortError("Playtest session open aborted");

      const server = await startSealedArtifactServer(args.artifact, {
        mode: "playtest",
        signal: combinedSignal,
      });
      let page: PlaySessionPage | undefined;
      let sessionState: ActivePlaySession | undefined;
      const onAbortDuringOpen = () => {
        void page?.close().catch(() => {});
        void server.close().catch(() => {});
      };
      combinedSignal.addEventListener("abort", onAbortDuringOpen, { once: true });

      try {
        combinedSignal.throwIfAborted();
        const targetUrl = new URL(`${server.baseUrl}/`);
        if (args.seed !== undefined) targetUrl.searchParams.set("seed", String(args.seed));
        if (args.sceneId?.trim()) targetUrl.searchParams.set("scene", args.sceneId.trim());
        const url = targetUrl.toString();
        const consoleErrors: string[] = [];
        const pageErrors: string[] = [];
        const diagnostics: PlayDiagnostic[] = [];
        page = await this.openPage({
          artifact: args.artifact,
          url,
          port: server.port,
          viewport: vp,
          bootTimeoutMs,
          requiresWebGL: args.requiresWebGL ??
            (args.artifact.manifest.engineId === "three-3d" || args.artifact.manifest.engineId === "godot-4"),
          engineId: args.artifact.manifest.engineId,
          onConsoleError: (message) => {
            const text = `[${sessionState?.viewport ?? vp.id}] ${message}`;
            if (!isConsoleErrorWaived(text, args.waivedConsolePatterns)) {
              pushBounded(consoleErrors, text);
              recordDiagnostic(diagnostics, sessionState?.viewport ?? viewportId, diagnosticKind(message, false), message);
            }
          },
          onPageError: message => {
            pushBounded(pageErrors, `[${sessionState?.viewport ?? vp.id}] ${message}`);
            recordDiagnostic(diagnostics, sessionState?.viewport ?? viewportId, diagnosticKind(message, true), message);
          },
          signal: combinedSignal,
        });
        sessionState = {
          sessionId: `ps-${randomUUID().slice(0, 12)}`,
          ...(args.cameraDiagnostics ? { cameraTrace: {
            inputTraceDigest: sha256Hex(viewportId), inputPhase: "before-input",
          } } : {}),
          artifactDigestHex: args.artifact.artifactDigestHex,
          server,
          page,
          url,
          ...(args.sceneAuditPolicy ? { sceneAuditPolicy: args.sceneAuditPolicy } : {}),
          consoleErrors,
          pageErrors,
          diagnostics,
          viewport: viewportId,
          lastActivityAt: this.now(),
          inFlight: 0,
          closed: false,
          queue: Promise.resolve(),
        };

        const bootDeadline = Date.now() + bootTimeoutMs;
        while (Date.now() < bootDeadline) {
          combinedSignal.throwIfAborted();
          const ready = await page.evaluate(() => {
            const hook = (window as unknown as { __PRESSMAKE__?: { isReady?: () => boolean } }).__PRESSMAKE__;
            if (typeof hook?.isReady === "function") return hook.isReady();
            return Boolean(hook || document.querySelector("canvas") || document.body?.children.length);
          }).catch(() => false);
          if (ready) break;
          await sleepWithAbort(50, combinedSignal);
        }
        await sleepWithAbort(150, combinedSignal);

        const { snapshot, interactiveElements } = await readSessionPage(page, "open", combinedSignal);
        const observation = await observeSession(sessionState, this.now);

        if (combinedSignal?.aborted) throw makeAbortError();

        const sessionId = sessionState.sessionId;
        this.sessions.set(sessionId, sessionState);
        if (args.signal) {
          const callerSignal = args.signal;
          const closeOnAbort = () => { void this.closeSessionInternal(sessionId).catch(() => {}); };
          callerSignal.addEventListener("abort", closeOnAbort, { once: true });
          sessionState.removeOpenAbortListener = () => callerSignal.removeEventListener("abort", closeOnAbort);
        }
        this.ensureIdleTimer();

        return {
          ...observation,
          sessionId: sessionState.sessionId,
          viewport: sessionState.viewport,
          url: sessionState.url,
          snapshot,
          interactiveElements,
          consoleErrors: [...sessionState.consoleErrors],
          pageErrors: [...sessionState.pageErrors],
        };
      } catch (err) {
        await Promise.allSettled([page?.close(), server.close()]);
        if (deadline.aborted) throw new Error("Playtest session open timed out");
        throw err;
      } finally {
        combinedSignal?.removeEventListener("abort", onAbortDuringOpen);
      }
    }, combinedSignal);
  }

  async act(args: ActPlaytestSessionArgs): Promise<ActPlaytestSessionResult> {
    const combinedSignal = combineSignals(this.managerSignal, args.signal);
    if (combinedSignal?.aborted) throw makeAbortError();
    if (!Array.isArray(args.actions)) {
      throw new Error("actions must be an array");
    }

    return this.runExclusiveOnSession(args.sessionId, combinedSignal, async (session, operationSignal) => {
      checkInputSamples(args.actions);
      const batches: InputBatch[] = [];
      const actionResults: PlaySessionActionStepResult[] = [];
      for (let i = 0; i < args.actions.length; i += 1) {
        if (operationSignal.aborted || session.closed) throw makeAbortError();
        const step = args.actions[i]!;
        const stepRes = await this.executeActionStep(session, i, step, operationSignal, batches);
        actionResults.push(stepRes);
        if (session.cameraTrace) {
          try {
            session.cameraTrace = stepRes.ok ? {
              inputTraceDigest: sha256Hex(session.cameraTrace.inputTraceDigest + canonicalJson(step)),
              inputPhase: "after-" + step.type,
            } : null;
          } catch { session.cameraTrace = null; }
        }
      }

      if (session.closed) throw makeAbortError();
      const { snapshot, interactiveElements, hostAudio } = await readSessionPage(session.page, "act", operationSignal);
      const failedStep = actionResults.find(step => !step.ok);
      const frames = await collectInputFrames(session, batches);
      const observation = await observeSession(session, this.now);
      if (frames.urls.length) {
        observation.screenshotDataUrls = frames.urls.concat(observation.screenshotDataUrls ?? []);
        observation.frameMetadata = frames.metadata.concat(observation.frameMetadata ?? []);
      }

      return {
        sessionId: session.sessionId,
        viewport: session.viewport,
        snapshot,
        interactiveElements,
        ...(failedStep ? { failedStep } : {}),
        ...observation,
        consoleErrors: [...session.consoleErrors],
        pageErrors: [...session.pageErrors],
        ...(hostAudio ? { hostAudio } : {}),
        actionResults,
      };
    });
  }

  private async executeActionStep(
    session: ActivePlaySession,
    index: number,
    step: PlaySessionAction,
    signal: AbortSignal,
    batches: InputBatch[],
  ): Promise<PlaySessionActionStepResult> {
    const { page } = session;
    try {
      if (step.type === "click") {
        const button = step.button ?? "left";
        const doubleClick = step.doubleClick === true;
        const useTouch = PLAY_SESSION_VIEWPORTS[session.viewport].hasTouch && button === "left" && !doubleClick;

        const selector = step.selector?.trim();
        const label = step.label?.trim();
        if (selector || label) {
          await page.clickTarget(selector ? { selector } : { label: label! }, { button, doubleClick, touch: useTouch });
          await blurActiveButtonSafe(page);
          return { index, type: "click", ok: true, detail: selector ? `clicked selector ${selector}` : `clicked label ${label}` };
        }

        if (step.x !== undefined || step.y !== undefined) {
          const nx = assertNormalizedCoord(step.x, "click.x");
          const ny = assertNormalizedCoord(step.y, "click.y");
          const vpSize = PLAY_SESSION_VIEWPORTS[session.viewport];
          const px = Math.max(0, Math.min(vpSize.width - 1, Math.round(nx * vpSize.width)));
          const py = Math.max(0, Math.min(vpSize.height - 1, Math.round(ny * vpSize.height)));
          await page.click({ x: px, y: py }, { button, doubleClick, touch: useTouch });
          await blurActiveButtonSafe(page);
          return { index, type: "click", ok: true, detail: `clicked (${px}, ${py})` };
        }

        return {
          index,
          type: "click",
          ok: false,
          error: "click action requires selector, label, or normalized x/y coordinates",
        };
      }

      if (step.type === "key" || step.type === "chord" || step.type === "drag" || step.type === "tap") {
        const input = InteractiveInputSchema.parse(step);
        const vp = PLAY_SESSION_VIEWPORTS[session.viewport];
        const pointAt = (x: number, y: number) => ({
          x: Math.min(vp.width - 1, Math.round(x * vp.width)),
          y: Math.min(vp.height - 1, Math.round(y * vp.height)),
        });
        if (input.type === "tap" && !page.pointer) throw Error("This page adapter cannot drive a timed tap");
        if (input.type === "drag" && !page.pointer) {
          if (!page.drag || input.samples?.length || input.durationMs !== undefined) {
            throw new Error("This page adapter cannot drive a timed drag");
          }
          await page.drag(pointAt(input.fromX, input.fromY), pointAt(input.toX, input.toY), {
            steps: input.steps ?? 8, holdMs: Math.round(input.holdMs ?? 0), touch: vp.hasTouch, signal,
          });
          return { index, type: input.type, ok: true };
        }
        const scope = session.input = createInputScope(page, vp.hasTouch, signal);
        const unsubscribe = page.onInputBlur?.(() => { void scope.cancel().catch(() => {}); });
        const readings: Promise<InputReading>[] = [];
        const samples: InputSample[] = [];
        let readEvents: Awaited<ReturnType<typeof startControlTrace>> | undefined;
        try {
          const before = input.samples?.find(s => s.phase === "before");
          if (before) {
            const start = performance.now();
            const sample: InputSample = {
              phase: "before", elapsedMs: 0, offsetMs: 0, timestampMs: this.now(), heldCodes: [],
              viewportId: vp.id, snapshot: await readSnapshotNullable(page),
            };
            const png = before.screenshot !== false ? await (page.captureInputFrame?.() ?? page.capture()) : undefined;
            sample.elapsedMs = start - performance.now();
            if (png) sample.captureEndMs = 0;
            samples.push(sample);
            readings.push(Promise.resolve({ sample, ...(png ? { png } : {}) }));
          }
          readEvents = (input.type === "chord" && input.at) || (input.samples?.length && !vp.hasTouch)
            ? await startControlTrace(script => page.evaluate(script)) : undefined;
          const releaseElapsedMs = await runTimedInput(scope, input, pointAt, sleepWithAbort, (request, elapsed) => {
            const sample: InputSample = {
              phase: request.phase, viewportId: vp.id, offsetMs: request.offsetMs ?? 0, elapsedMs: elapsed(), timestampMs: this.now(),
              heldCodes: scope.keys.codes, ...(scope.point ? { pointer: scope.point } : {}), snapshot: null,
            };
            const state = readSnapshotNullable(page);
            samples.push(sample);
            readings.push((async () => {
              let png: Buffer | undefined;
              if (request.screenshot !== false) {
                try {
                  png = await (page.captureInputFrame?.() ?? page.capture());
                  sample.captureEndMs = elapsed();
                  // Individual keys may be released before the chord ends.
                  if ((sample.pointer && !scope.point) || sample.heldCodes.some(code => !scope.keys.codes.includes(code))) {
                    sample.captureCrossedRelease = true;
                  }
                } catch (error) {
                  sample.captureError = String(error);
                }
              }
              sample.snapshot = await state;
              return { sample, ...(png ? { png } : {}) };
            })());
          });
          scope.signal.throwIfAborted();
          // Preserve the deadlines of subsequent inputs in this same act, too.
          if (readings.length) batches.push({ viewport: vp, actionIndex: index, readings });
          const events = await readEvents?.();
          readEvents = undefined;
          return {
            index, type: step.type, ok: true,
            ...(input.actionId ? { actionId: input.actionId } : {}),
            detail: input.type === "tap" ? `held pointer for ${interactiveInputDuration(input)}ms`
              : input.type === "drag" ? `dragged in ${input.steps ?? 8} steps`
              : `held ${input.type === "key" ? input.code : input.codes.join("+")} for ${interactiveInputDuration(input)}ms`,
            ...(samples.length ? { samples, releaseElapsedMs } : {}),
            ...(events ? { events } : {}),
          };
        } finally {
          if (readEvents && !session.closed) await readEvents().catch(() => {});
          unsubscribe?.();
          delete session.input;
          if (scope.releaseFailed) {
            await this.closeSessionInternal(session.sessionId);
            throw new Error("Input release failed, playtest session retired");
          }
        }
      }

      if (step.type === "wait") {
        const ms = clampInt(step.ms, 0, PLAY_SESSION_MAX_WAIT_MS, 0, "wait.ms");
        await sleepWithAbort(ms, signal);
        return { index, type: "wait", ok: true, detail: `waited ${ms}ms` };
      }

      if (step.type === "viewport") {
        const nextPreset = PLAY_SESSION_VIEWPORTS[step.viewport];
        if (!nextPreset) {
          return {
            index,
            type: "viewport",
            ok: false,
            error: `Unsupported viewport: ${String(step.viewport)}`,
          };
        }
        // An outstanding surface capture must never span a viewport resize.
        await Promise.all(batches.flatMap(batch => batch.readings));
        await page.setViewport(nextPreset);
        session.viewport = nextPreset.id;
        await page
          .evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
          .catch(() => {});
        return {
          index,
          type: "viewport",
          ok: true,
          detail: `viewport set to ${nextPreset.id} (${nextPreset.width}x${nextPreset.height})`,
        };
      }

      if (step.type === "debug") {
        if (
          step.command !== "reset" &&
          step.command !== "setSeed" &&
          step.command !== "step" &&
          step.command !== "warp"
        ) {
          return {
            index,
            type: "debug",
            ok: false,
            debugSupported: false,
            error: `Unsupported debug command: ${String((step as { command?: unknown }).command)}`,
          };
        }
        const debugOut = await page.evaluate(
          (cmdSpec) => {
            const w = window as unknown as {
              __PRESSMAKE__?: { debug?: Record<string, unknown> };
            };
            const debug = w.__PRESSMAKE__?.debug;
            if (!debug || typeof debug !== "object") {
              return {
                debugSupported: false,
                ok: false,
                error: "window.__PRESSMAKE__.debug is not exposed",
              };
            }
            const fn = debug[cmdSpec.command];
            if (typeof fn !== "function") {
              return {
                debugSupported: false,
                ok: false,
                error: `window.__PRESSMAKE__.debug.${cmdSpec.command} is not exposed`,
              };
            }
            try {
              let argList: unknown[];
              if (cmdSpec.args !== undefined) {
                argList = Array.isArray(cmdSpec.args) ? cmdSpec.args : [cmdSpec.args];
              } else if (cmdSpec.command === "reset") {
                argList = cmdSpec.seed !== undefined ? [cmdSpec.seed] : [];
              } else if (cmdSpec.command === "setSeed") {
                argList = [cmdSpec.seed];
              } else if (cmdSpec.command === "step") {
                argList =
                  cmdSpec.input !== undefined
                    ? [cmdSpec.ticks ?? 1, cmdSpec.input]
                    : [cmdSpec.ticks ?? 1];
              } else {
                const target =
                  cmdSpec.target !== undefined
                    ? cmdSpec.target
                    : cmdSpec.level !== undefined || cmdSpec.phase !== undefined
                      ? {
                          ...(cmdSpec.level !== undefined ? { level: cmdSpec.level } : {}),
                          ...(cmdSpec.phase !== undefined ? { phase: cmdSpec.phase } : {}),
                        }
                      : undefined;
                argList = target !== undefined ? [target] : [];
              }
              const rawRet = (fn as (...a: unknown[]) => unknown).apply(debug, argList);
              return Promise.resolve(rawRet).then(
                (resolved) => {
                  let safeResult: unknown = null;
                  try {
                    const json = JSON.stringify(resolved);
                    safeResult = json === undefined ? null : json.length <= 64 * 1024
                      ? JSON.parse(json) : "Debug result exceeds the 64 KiB result limit";
                  } catch {
                    safeResult = "Debug result could not be serialized";
                  }
                  return { debugSupported: true, ok: true, result: safeResult };
                },
                (err) => ({
                  debugSupported: true,
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                }),
              );
            } catch (err) {
              return {
                debugSupported: true,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              };
            }
          },
          step,
        );
        return {
          index,
          type: "debug",
          ok: debugOut.ok,
          debugSupported: debugOut.debugSupported,
          ...(debugOut.ok ? { detail: `debug.${step.command} executed` } : {}),
          ...("result" in debugOut && debugOut.result !== undefined ? { result: debugOut.result } : {}),
          ...("error" in debugOut && debugOut.error ? { error: debugOut.error } : {}),
        };
      }

      return {
        index,
        type: (step as { type?: string }).type as PlaySessionAction["type"],
        ok: false,
        error: `Unsupported action type: ${String((step as { type?: unknown }).type)}`,
      };
    } catch (err) {
      if (session.closed || (err as Error)?.name === "AbortError") throw err;
      return {
        index,
        type: step.type,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async inspect(args: InspectPlaytestSessionArgs): Promise<InspectPlaytestSessionResult> {
    const combinedSignal = combineSignals(this.managerSignal, args.signal);
    if (combinedSignal?.aborted) throw makeAbortError();

    return this.runExclusiveOnSession(args.sessionId, combinedSignal, async (session, operationSignal) => {
      if (combinedSignal?.aborted) throw makeAbortError();
      const { snapshot, interactiveElements, uiCraft, hostAudio, snapshotAuditRecovery, ...audits } =
        await readSessionPage(session.page, "inspect", operationSignal);
      if (snapshotAuditRecovery && !operationSignal.aborted && !session.closed) {
        // Recover each dependent probe's own snapshot read, then run scene marking in its original order.
        [audits.uiLayout, audits.canvas] = await Promise.all([
          session.page.evaluate(IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN).catch(() => null),
          session.page.evaluate(IN_PAGE_SAMPLE_PURE_CANVAS_FN).catch(() => null),
        ]);
        if (snapshotAuditRecovery.hasSceneProbe && !operationSignal.aborted && !session.closed) {
          audits.scene = await session.page.evaluate(IN_PAGE_INSPECT_SCENE).catch(() => null);
        }
      }
      const parsedScene = parseSceneAuditViewportReport(audits.scene, session.viewport, undefined, session.sceneAuditPolicy);
      const sceneAudit = parsedScene?.probeDetected ? parsedScene : undefined;
      const pureCanvasSample = parsePureCanvasSample(audits.canvas);
      const uiLayoutAudit = evaluateUiLayoutAudit(audits.uiLayout, {
        viewport: session.viewport,
        phase: snapshot?.phase ?? "unknown",
        ...(snapshot?.tick !== undefined ? { tick: snapshot.tick } : {}),
        artifactDigestHex: session.artifactDigestHex,
        ...(pureCanvasSample ? { pureCanvasSamples: [pureCanvasSample] } : {}),
        ...(sceneAudit ? { sceneAudit } : {}),
      });
      const uiLayoutFixHints = uiLayoutAudit?.fixHints;
      const craftDom = uiCraft as
        | {
            probeDetected?: boolean;
            textSamples?: UiCraftViewportInput["textSamples"];
            primaryControls?: UiCraftViewportInput["primaryControls"];
            cardSurfaces?: UiCraftViewportInput["cardSurfaces"];
          }
        | null;
      const uiCraftAudit = craftDom?.probeDetected
        ? evaluateUiCraftAudit({
            profile: "advisory",
            artifactDigestHex: session.artifactDigestHex,
            viewports: [
              {
                viewportId: session.viewport,
                phase: snapshot?.phase ?? "playing",
                ...(snapshot?.tick !== undefined ? { tick: snapshot.tick } : {}),
                ...(craftDom.textSamples ? { textSamples: craftDom.textSamples } : {}),
                ...(craftDom.primaryControls ? { primaryControls: craftDom.primaryControls } : {}),
                ...(craftDom.cardSurfaces ? { cardSurfaces: craftDom.cardSurfaces } : {}),
              },
            ],
          })
        : undefined;

      return {
        sessionId: session.sessionId,
        viewport: session.viewport,
        url: session.url,
        ...await observeSession(session, this.now),
        snapshot,
        interactiveElements,
        ...(uiLayoutAudit?.probeDetected ? { uiLayoutAudit } : {}),
        ...(uiLayoutFixHints && uiLayoutFixHints.length > 0 ? { uiLayoutFixHints } : {}),
        ...(uiCraftAudit && uiCraftAudit.findings.length > 0 ? { uiCraftAudit } : {}),
        ...(sceneAudit ? { sceneAudit } : {}),
        ...(hostAudio ? { hostAudio } : {}),
        consoleErrors: [...session.consoleErrors],
        pageErrors: [...session.pageErrors],
      };
    });
  }

  async capture(args: CapturePlaytestSessionArgs): Promise<CapturePlaytestSessionResult> {
    const combinedSignal = combineSignals(this.managerSignal, args.signal);
    if (combinedSignal?.aborted) throw makeAbortError();
    const burstCount = clampInt(args.burstCount, 1, PLAY_SESSION_MAX_BURST_COUNT, 1, "burstCount");
    const intervalMs = clampInt(
      args.intervalMs,
      PLAY_SESSION_MIN_INTERVAL_MS,
      PLAY_SESSION_MAX_INTERVAL_MS,
      PLAY_SESSION_DEFAULT_INTERVAL_MS,
      "intervalMs",
    );

    return this.runExclusiveOnSession(args.sessionId, combinedSignal, async (session, operationSignal) => {
      const frames: CapturePlaytestSessionFrame[] = [];
      for (let i = 0; i < burstCount; i += 1) {
        if (i > 0) {
          await sleepWithAbort(intervalMs, operationSignal);
        }
        if (operationSignal.aborted) throw makeAbortError();
        const buffer = await session.page.capture();
        const metrics = analyzePngVisualMetrics(buffer);
        frames.push({
          index: i,
          timestampMs: this.now(),
          buffer,
          dataUrl: `data:image/png;base64,${buffer.toString("base64")}`,
          metrics,
        });
      }

      const motionDeltas: number[] = [];
      for (let i = 1; i < frames.length; i += 1) {
        motionDeltas.push(computeMotionDeltaSafe(frames[i - 1]!, frames[i]!));
      }

      const [snapshot, hostAudio] = await Promise.all([
        readSnapshotNullable(session.page),
        readHostAudioSafe(session.page),
      ]);
      const latest = frames[frames.length - 1]!;
      const observation = await observeSession(session, this.now, frames);
      const cameraDiagnostic = session.cameraTrace !== undefined ? await sampleCamera(session, latest.buffer) : undefined;

      return {
        sessionId: session.sessionId,
        viewport: session.viewport,
        ...observation,
        ...(cameraDiagnostic ? { cameraDiagnostic } : {}),
        buffer: latest.buffer,
        dataUrl: latest.dataUrl,
        visualMetrics: latest.metrics,
        frames,
        motionDeltas,
        snapshot,
        ...(hostAudio ? { hostAudio } : {}),
        consoleErrors: [...session.consoleErrors],
        pageErrors: [...session.pageErrors],
      };
    });
  }

  async close(args: ClosePlaytestSessionArgs | string): Promise<ClosePlaytestSessionResult> {
    const sessionId = typeof args === "string" ? args : args.sessionId;
    return this.closeSessionInternal(sessionId);
  }

  private async closeSessionInternal(sessionId: string): Promise<ClosePlaytestSessionResult> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { sessionId, closed: false };
    }
    if (!session.closing) {
      session.closed = true;
      session.removeOpenAbortListener?.();
      // Publish the shared close before either backend can synchronously reenter.
      session.closing = Promise.allSettled([
        Promise.resolve().then(async () => {
          try { await session.input?.cancel(); }
          finally { await session.page.close(); }
        }),
        Promise.resolve().then(() => session.server.close()),
      ]).then(() => {
        this.sessions.delete(sessionId);
        this.slotWaiters.wakeNext();
        this.maybeStopIdleTimer();
        this.onSessionClosed?.(sessionId);
      });
    }
    await session.closing;
    return { sessionId, closed: true };
  }

  async closeAll(): Promise<void> {
    // Let any open in progress settle before taking the final session inventory.
    await this.runWithOpenLock(async () => {
      await Promise.allSettled([...this.sessions.keys()].map((id) => this.closeSessionInternal(id)));
    });
  }
}

export type PlaySessionCaptureSummary = Omit<CapturePlaytestSessionResult, "buffer" | "dataUrl" | "frames"> & {
  frames: Array<Pick<CapturePlaytestSessionFrame, "dataUrl">>;
};
export interface PlaySessionBackend extends Pick<PlaytestSessionLifecycle, "open" | "act" | "inspect" | "close" | "closeAll" | "listSessionIds"> {
  capture(args: CapturePlaytestSessionArgs): Promise<PlaySessionCaptureSummary>;
}
