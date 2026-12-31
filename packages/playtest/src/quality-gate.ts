import { writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  CANONICAL_TEMPLATE_CATALOG, findThreeRuntimeArchetype, GameSnapshotSchema, MOBILE_LANDSCAPE_VIEWPORT_PRESET, QualityAssessmentSchema,
  SCENE_AUDIT_THRESHOLDS, VISUAL_CRAFT_POLICY, checkVisualCraftTelemetry, evaluateSceneAuditFindings, normalizeSceneAuditViewportReport,
  requiresVisualCraft, sceneAuditCameraContextForProfile, sceneAuditContrast, sceneAuditMatchesFrame, summarizeSceneAudits,
  type ExperienceProbe, type GameSnapshot, type LookPresetId, type PlaytestProfile, type RuntimeEnvironmentInfo,
  type SceneAuditCameraContext, type SceneAuditPolicy,
  type SceneAuditViewportReport, type UiCraftReport, type ViewportId,
  type UiCraftFrame,
  type QualityAssessment,
  type QualityCheckResult,
  type QualityTier,
  type VisualAssessment,
  type VisualAssessmentSubscores,
  type VisualCraftTelemetry,
  type VisualGateMode,
  type VisualReviewEvidenceManifest,
  type VisualReviewStatus,
  type VisualViewportEvidence,
} from "@pressmake/protocol";
import type { InputDeliveryBoundary } from "./assertion-primitives.js";
import { decodeStandardPngRgba } from "./png.js";
import { analyzeFrameVisualProbes, type FrameVisualProbeOptions } from "./visual-frame-probes.js";
import { readWithin, waitForReplayCondition } from "./replay-condition.js";
import {
  HOST_AUDIO_SILENCE_PEAK,
  IN_PAGE_READ_HOST_AUDIO_PROBE_FN,
  assessHostAudio,
  parseHostAudioObservation,
  type HostAudioObservation,
} from "./representative-audio.js";
import {
  IN_PAGE_RUN_SCENE_AUDIT_FN,
  IN_PAGE_READ_MOUNTED_WHEELS,
  IN_PAGE_SAMPLE_WHEEL_RIG_FN,
  createEmptySceneAuditReport,
  diagnoseVehicleWheels,
  evaluateWheelRotationSamples,
  parseSceneAuditViewportReport,
  parseRenderObservation,
  type SampledWheelRigSnapshot,
  type VehicleWheelFrame,
  type VehicleWheelDiagnostic,
} from "./scene-audit.js";
import {
  IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN,
  IN_PAGE_SAMPLE_PURE_CANVAS_FN,
  UI_LAYOUT_AUDIT_DEFAULTS,
  UI_LAYOUT_REPAIR_GUARDRAIL,
  analyzePureCanvasFrame,
  buildInPageUiLayoutAuditScript,
  defaultSafeAreaInsetsForViewport,
  evaluateUiLayoutAudit,
  parsePureCanvasSample,
  parseUiLayoutAuditReport,
  rankAndCapUiLayoutFixHints,
  type CanvasCredibilitySample,
  type SafeAreaInsets,
  type UiLayoutAuditIssue,
  type UiLayoutAuditReport,
  type ViewportUiAuditReport,
} from "./ui-layout-audit.js";
import {
  evaluateUiCraftAudit,
  type UiCraftViewportInput,
} from "./ui-craft-audit.js";
export { createCardCapture } from "./ui-craft-capture.js";
import { collectUiCraftFrames, createCardCapture, type CapturedUiCraftFrame } from "./ui-craft-capture.js";
export * from "./ui-craft-audit.js";
export {
  IN_PAGE_RUN_SCENE_AUDIT_FN,
  IN_PAGE_SAMPLE_WHEEL_RIG_FN,
  createEmptySceneAuditReport,
  evaluateWheelRotationSamples,
  parseSceneAuditViewportReport,
  type SampledWheelRigSnapshot,
};
export {
  IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN,
  IN_PAGE_SAMPLE_PURE_CANVAS_FN,
  UI_LAYOUT_REPAIR_GUARDRAIL,
  evaluateUiLayoutAudit,
  parseUiLayoutAuditReport,
  rankAndCapUiLayoutFixHints,
  type UiLayoutAuditIssue,
  type UiLayoutAuditReport,
  type ViewportUiAuditReport,
};

export type RuntimeSceneAuditReport = SceneAuditViewportReport;

function coerceSceneAuditReport(
  audit: RuntimeSceneAuditReport | SceneAuditViewportReport | undefined,
): SceneAuditViewportReport | undefined {
  if (!audit) return undefined;
  const vp = audit.viewportId;
  return vp !== undefined
    ? { ...audit, viewportId: vp }
    : (({ viewportId: _ignored, ...rest }) => rest)(audit);
}

export interface VisualFrameMetrics {
  readonly width: number;
  readonly height: number;
  readonly lumaStdDev: number;
  readonly rgbStdDev: number;
  readonly lumaDynamicRange: number;
  readonly distinctColorBins: number;
  readonly verticalHorizonContrast: number;
  readonly nonBlackRatio: number;
}

export interface ViewportFrameMotionStats {
  readonly meanDelta: number;
  readonly changedPixelRatio: number;
  readonly maxPixelDelta: number;
}

export type HeroAssetKind = "glb" | "kitbash" | "procedural-hero" | "primitive-box";

export interface RuntimeQualitySignal {
  readonly rendererBackend: string;
  readonly degraded: boolean;
  readonly degradedReason?: string | null;
  readonly replayFailure?: { viewportId: ViewportId; action: string; error: string };
  readonly visibleActorCount?: number;
  readonly activeBoneCount?: number;
  readonly animatedBoneDelta?: number;
  readonly footSlipMeters?: number | null;
  readonly attachmentErrorMeters?: number | null;
  readonly renderMode?: string;
  readonly gpuRenderer?: string;
  readonly audioContextState?: string;
  readonly audioUnlocked?: boolean;
  readonly audioCueCount?: number;
  readonly audioPeakDelta?: number;
  readonly audioRepresentativeMatchedTicks?: number;
  /** The visual replay unlocked audio again after a restart. It has no independent idle control. */
  readonly replayedAudioUnlock?: boolean;
  readonly audioRepresentativeProvenance?: import("./representative-audio.js").RepresentativeAudioProvenance;
  readonly tuningDeltas?: Record<string, number>;
  readonly surfaceTrailPoints?: number;
  readonly contactEventsCount?: number;
  /** Verified by the host against the seeded idle run, never copied from a snapshot. */
  readonly surfaceFeedbackVerified?: boolean;
  readonly audioMuted?: boolean;
  readonly audioMode?: "required" | "silent" | "none" | "no-audio";
  readonly silentGame?: boolean;
  readonly hasAudioTrack?: boolean;
  readonly audioTrackCount?: number;
  readonly audioActiveCues?: number;
  readonly audioWindLevel?: number;
  readonly frameTimeP95Ms?: number;
  readonly tuningDeltaMagnitude?: number;
  readonly postProcessActive?: boolean;
  readonly iblLoaded?: boolean;
  readonly lookPreset?: string;
  readonly foregroundBoxCityRatio?: number;
  readonly heroAssetKind?: string;
  readonly renderCapabilityTier?: string;
  readonly sceneAudit?: RuntimeSceneAuditReport;
  readonly vehicleWheelDiagnostics?: readonly VehicleWheelDiagnostic[];
  readonly renderObservation?: ReturnType<typeof parseRenderObservation>;
  readonly hostAudio?: HostAudioObservation;
  readonly postResetHostAudio?: HostAudioObservation;
  readonly hostAudioVerified?: boolean;
  readonly hostAudioDiscrepancy?: string;
  readonly hostAudioPeak?: number;
  readonly hostAudioMaxRms?: number;
  readonly hostAudioActiveTriggers?: number;
  readonly uiLayoutAudit?: UiLayoutAuditReport;
  readonly localizedInteractionVerified?: boolean;
}

interface GameplayFrames {
  playingViewport?: ViewportId;
  actionViewport?: ViewportId;
  playingTick?: number;
  playingTimestampMs?: number;
  actionTimestampMs?: number;
  rearQuarter?: { tick: number; timestampMs: number; png: Buffer };
  actionTick?: number;
  playingFrameIncludesDom?: boolean;
  actionFrameIncludesDom?: boolean;
  canvasObservation?: string;
  menuPng?: Buffer;
  playingPng?: Buffer;
  actionPng?: Buffer;
  /** Same seeded viewport and scene, captured at the action tick without input. */
  idlePng?: Buffer;
  /** Optional DOM-inclusive full-page captures paired with pure-canvas captures for UI skin & craft review. */
  playingDomPng?: Buffer;
  actionDomPng?: Buffer;
  inputExercised?: boolean;
  localizedInputExercised?: boolean;
  /** Keep failed HUD attempts as diagnostics without claiming a completed action. */
  representativeActionFailed?: boolean;
}

export interface QualityGateInput extends SceneAuditCameraContext {
  /** Advisory only. Set false to omit pixel diagnostics from frame telemetry. */
  readonly visualProbeOptions?: Omit<FrameVisualProbeOptions, "channels"> | false;
  readonly artifactDigestHex: string;
  readonly suiteVersion: string;
  readonly archetypeId: string;
  readonly skeletonId?: string;
  readonly lookPreset?: LookPresetId;
  readonly visualGateMode?: VisualGateMode;
  readonly sceneAuditPolicy?: SceneAuditPolicy;
  readonly gameplayVerified?: boolean;
  /** Explicit host art direction. Procedural geometry alone never implies an exemption. */
  readonly craftExemption?: "pure-procedural" | "minimalist";
  readonly gameplayMode?: PlaytestProfile["gameplayMode"];
  readonly localizedInteractionVerified?: boolean;
  readonly requiresAnimatedRig?: boolean;
  readonly requiresSurfaceTrails?: boolean;
  readonly requireHardwareBackend?: boolean;
  /** Alias for `requireHardwareBackend` matching explicit hardware 3D hard-gate requests. */
  readonly requireHardware3d?: boolean;
  /** Alias matching `PlaytestProfile.requireHardware3D`. */
  readonly requireHardware3D?: boolean;
  /** Explicit WebGPU hard-acceptance gate (rejects software or non-WebGPU fallbacks). */
  readonly requireWebGpu?: boolean;
  readonly requireAudioResponse?: boolean;
  /** Explicit audio mode declaration (`"silent"` / `"none"` / `"no-audio"` exempts audio checks unless `requireAudioResponse: true`). */
  readonly audioMode?: "required" | "silent" | "none" | "no-audio";
  /** Explicit silent-game flag (exempts audio checks unless `requireAudioResponse: true`). */
  readonly silentGame?: boolean;
  /** Explicit audio-track flag (`false` exempts audio checks unless `requireAudioResponse: true`). */
  readonly hasAudioTrack?: boolean;
  /** Explicit audio-track count (`0` exempts audio checks unless `requireAudioResponse: true`). */
  readonly audioTrackCount?: number;
  readonly requireTuningSensitivity?: boolean;
  readonly actorContact?: "grounded" | "mounted";
  readonly frames: GameplayFrames;
  readonly runtime: RuntimeQualitySignal;
}

type DecodedFrame = ReturnType<typeof decodeStandardPngRgba>;

// Keep native pixels local to one synchronous evaluation. Captures may reuse
// the same Buffer with different contents on the next call.
function decodeFramePair(playing: Buffer, action: Buffer): readonly [DecodedFrame, DecodedFrame] {
  const before = decodeStandardPngRgba(playing);
  return [before, playing === action ? before : decodeStandardPngRgba(action)];
}

function frameAdvisories(before: DecodedFrame, after: DecodedFrame, options: QualityGateInput["visualProbeOptions"]) {
  if (options === false) return "";
  try {
    const notes = [before, after].flatMap(({ pixels, width, height, channels }, i) => {
      const { diagnostics } = analyzeFrameVisualProbes(pixels, width, height, { ...options, channels: channels === 3 ? 3 : 4 });
      return diagnostics.map(d => `${i ? "action" : "playing"} ${d.code}=${(100 * d.metric).toFixed(2)}%`);
    });
    return notes.length ? ", visualDiagnostics (advisory) " + notes.join(", ") : "";
  } catch {
    // Optional probe settings must never invalidate decoded gameplay evidence.
    return ", visualDiagnostics unavailable";
  }
}

/**
 * Pure PNG visual analyzer that measures luminance spread, color palette richness (quantized RGB bins),
 * and upper-vs-lower vertical horizon separation — catching blank screens and flat single-color grayboxes.
 */
export function analyzePngVisualMetrics(png: Buffer): VisualFrameMetrics {
  return analyzeVisualMetrics(decodeStandardPngRgba(png));
}

function analyzeVisualMetrics({ width, height, pixels, channels }: DecodedFrame): VisualFrameMetrics {
  const stepX = Math.max(1, Math.floor(width / 96));
  const stepY = Math.max(1, Math.floor(height / 54));

  let count = 0;
  let sumLuma = 0;
  let sumLumaSq = 0;
  let sumR = 0;
  let sumRSq = 0;
  let sumG = 0;
  let sumGSq = 0;
  let sumB = 0;
  let sumBSq = 0;
  let topSum = 0;
  let topCount = 0;
  let botSum = 0;
  let botCount = 0;
  let nonBlack = 0;
  const lumas: number[] = [];
  const colorBins = new Set<number>();

  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const idx = (y * width + x) * channels;
      const alpha = channels === 4 ? pixels[idx + 3]! / 255 : 1;
      const r = pixels[idx]! * alpha;
      const g = pixels[idx + 1]! * alpha;
      const b = pixels[idx + 2]! * alpha;
      const rn = r / 255;
      const gn = g / 255;
      const bn = b / 255;
      const luma = 0.2126 * rn + 0.7152 * gn + 0.0722 * bn;
      lumas.push(luma);
      sumLuma += luma;
      sumLumaSq += luma * luma;
      sumR += rn;
      sumRSq += rn * rn;
      sumG += gn;
      sumGSq += gn * gn;
      sumB += bn;
      sumBSq += bn * bn;
      count += 1;
      if (luma > 0.04) nonBlack += 1;
      if (y < height * 0.35) {
        topSum += luma;
        topCount += 1;
      } else if (y > height * 0.65) {
        botSum += luma;
        botCount += 1;
      }
      // 4-bit quantized RGB color bin (16x16x16 = 4096 bins)
      const bin = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      colorBins.add(bin);
    }
  }

  const mean = count > 0 ? sumLuma / count : 0;
  const variance = count > 0 ? Math.max(0, sumLumaSq / count - mean * mean) : 0;
  const lumaStdDev = Math.sqrt(variance);
  const varR = count > 0 ? Math.max(0, sumRSq / count - (sumR / count) ** 2) : 0;
  const varG = count > 0 ? Math.max(0, sumGSq / count - (sumG / count) ** 2) : 0;
  const varB = count > 0 ? Math.max(0, sumBSq / count - (sumB / count) ** 2) : 0;
  const rgbStdDev = Math.sqrt((varR + varG + varB) / 3);
  lumas.sort((a, b) => a - b);
  // Trim only extreme <0.5% single-pixel speckles and bottom 1% shadows so focal actors/projectiles
  // occupying ~0.6%-2% of 1280x720 arenas remain measurable without letting 1px glitches pass.
  const p01 = count > 0 ? (lumas[Math.min(count - 1, Math.floor(count * 0.01))] ?? 0) : 0;
  const p995 = count > 0 ? (lumas[Math.min(count - 1, Math.floor(count * 0.995))] ?? 0) : 0;
  const lumaDynamicRange = Math.max(0, p995 - p01);
  const topMean = topCount > 0 ? topSum / topCount : mean;
  const botMean = botCount > 0 ? botSum / botCount : mean;

  return {
    width,
    height,
    lumaStdDev: Number(lumaStdDev.toFixed(4)),
    rgbStdDev: Number(rgbStdDev.toFixed(4)),
    lumaDynamicRange: Number(lumaDynamicRange.toFixed(4)),
    distinctColorBins: colorBins.size,
    verticalHorizonContrast: Number(Math.abs(topMean - botMean).toFixed(4)),
    nonBlackRatio: Number((count > 0 ? nonBlack / count : 0).toFixed(4)),
  };
}

/**
 * Computes mean normalized RGB pixel difference between two same-sized PNG captures (0 = frozen identical).
 */
function measureSampledMotionStats(
  a: DecodedFrame,
  b: DecodedFrame,
  idle?: DecodedFrame,
): ViewportFrameMotionStats {
  let sumDiff = 0;
  let changedPixels = 0;
  let maxPixelDelta = 0;
  let count = 0;
  const record = (ia: number, ib: number, idleIndex = 0) => {
    const alphaA = a.channels === 4 ? a.pixels[ia + 3]! / 255 : 1;
    const alphaB = b.channels === 4 ? b.pixels[ib + 3]! / 255 : 1;
    let pxDiff = 0;
    let idleDiff = 0;
    const idleAlpha = idle?.channels === 4 ? idle.pixels[idleIndex + 3]! / 255 : 1;
    for (let c = 0; c < 3; c++) {
      const actionColor = b.pixels[ib + c]! * alphaB;
      const beforeDiff = actionColor - a.pixels[ia + c]! * alphaA;
      pxDiff += Math.abs(beforeDiff) / 765;
      if (idle) {
        const againstIdle = actionColor - idle.pixels[idleIndex + c]! * idleAlpha;
        if (beforeDiff * againstIdle > 0) idleDiff += Math.min(Math.abs(beforeDiff), Math.abs(againstIdle)) / 765;
      }
    }
    if (idle) pxDiff = idleDiff;
    sumDiff += pxDiff;
    if (pxDiff >= 0.05) changedPixels += 1;
    if (pxDiff > maxPixelDelta) maxPixelDelta = pxDiff;
    count += 1;
  };
  if (a.width === b.width && a.height === b.height) {
    const w = a.width;
    const h = a.height;
    const stepX = Math.max(1, Math.floor(w / 96));
    const stepY = Math.max(1, Math.floor(h / 54));
    for (let y = 0; y < h; y += stepY) {
      for (let x = 0; x < w; x += stepX) {
        record((y * w + x) * a.channels, (y * w + x) * b.channels, idle ? (y * w + x) * idle.channels : 0);
      }
    }
  } else {
    const cols = Math.min(96, Math.max(1, Math.min(a.width, b.width)));
    const rows = Math.min(54, Math.max(1, Math.min(a.height, b.height)));
    for (let gy = 0; gy < rows; gy++) {
      const ay = Math.min(a.height - 1, Math.floor(((gy + 0.5) * a.height) / rows));
      const by = Math.min(b.height - 1, Math.floor(((gy + 0.5) * b.height) / rows));
      for (let gx = 0; gx < cols; gx++) {
        const ax = Math.min(a.width - 1, Math.floor(((gx + 0.5) * a.width) / cols));
        const bx = Math.min(b.width - 1, Math.floor(((gx + 0.5) * b.width) / cols));
        record((ay * a.width + ax) * a.channels, (by * b.width + bx) * b.channels);
      }
    }
  }
  return {
    meanDelta: Number((count > 0 ? sumDiff / count : 0).toFixed(4)),
    changedPixelRatio: Number((count > 0 ? changedPixels / count : 0).toFixed(4)),
    maxPixelDelta: Number(maxPixelDelta.toFixed(4)),
  };
}

export function computePngMotionDelta(pngA: Buffer, pngB: Buffer): number {
  const [a, b] = decodeFramePair(pngA, pngB);
  if (a.width !== b.width || a.height !== b.height) throw new Error("Gameplay frames have different dimensions");
  return measureSampledMotionStats(a, b).meanDelta;
}

/**
 * Computes motion delta and ratio of pixels changing by >= 0.05 normalized RGB,
 * tolerating backing-buffer resizes while rejecting frozen screens and faint full-frame noise.
 */
export function computeViewportFrameMotionStats(pngA: Buffer, pngB: Buffer): ViewportFrameMotionStats {
  return measureSampledMotionStats(...decodeFramePair(pngA, pngB));
}

// Coarse sampling can skip a whole tile, socket or glyph. Look for a
// contiguous patch in native pixels that differs from BOTH reference images
// in the same direction. A cursor speck and scattered noise are insufficient.
function hasLocalResponse(before: DecodedFrame, after: DecodedFrame, idle: DecodedFrame): boolean {
  const columnRuns = new Uint8Array(after.width);
  const component = (frame: typeof after, pixel: number, channel: number) => {
    const offset = pixel * frame.channels;
    return frame.pixels[offset + channel]! * (frame.channels === 4 ? frame.pixels[offset + 3]! / 255 : 1);
  };
  for (let y = 0; y < after.height; y++) {
    let run = 0;
    for (let x = 0; x < after.width; x++) {
      const pixel = y * after.width + x;
      let delta = 0;
      for (let c = 0; c < 3; c++) {
        const value = component(after, pixel, c);
        const change = value - component(before, pixel, c);
        const difference = value - component(idle, pixel, c);
        if (change * difference > 0) delta += Math.min(Math.abs(change), Math.abs(difference));
      }
      columnRuns[x] = delta >= 0.08 * 765 ? Math.min(4, columnRuns[x]! + 1) : 0;
      run = columnRuns[x] === 4 ? run + 1 : 0;
      if (run >= 4) return true;
    }
  }
  return false;
}

function measureMotionAgainstIdle(before: DecodedFrame, after: DecodedFrame, idlePng: Buffer, nativePatch = false) {
  const idle = decodeStandardPngRgba(idlePng);
  if (before.width !== after.width || before.height !== after.height ||
      idle.width !== after.width || idle.height !== after.height) return undefined;
  const stats = measureSampledMotionStats(before, after, idle);
  return { ...stats, localResponse: nativePatch && !hasGameplayMotion(stats) && hasLocalResponse(before, after, idle) };
}

/**
 * Computes motion delta across two gameplay frames, tolerating backing-buffer resizes
 * (e.g. adaptive 3D render-tier switches mid-play) via normalized grid sampling while
 * keeping `computePngMotionDelta` strict for exact-dimension callers.
 */
function computeViewportFrameMotion(pngA: Buffer, pngB: Buffer): number {
  return computeViewportFrameMotionStats(pngA, pngB).meanDelta;
}

export function applyRepresentativeAudioFallback(
  runtime: { -readonly [K in keyof RuntimeQualitySignal]: RuntimeQualitySignal[K] },
  audio: import("./representative-audio.js").RepresentativeAudio | undefined,
): void {
  if (!audio) return;
  if (audio.hostAudioVerified === false || (audio.hostAudioVerified === true && runtime.hostAudioVerified === undefined)) {
    runtime.hostAudioVerified = audio.hostAudioVerified;
  }
  if (audio.hostAudioDiscrepancy && !runtime.hostAudioDiscrepancy) {
    runtime.hostAudioDiscrepancy = audio.hostAudioDiscrepancy;
  }
  const isVerifiedPreRestartGestureUnlock =
    audio.provenance === "pre_restart_gesture_unlock" &&
    audio.gestureUnlockProof?.verified === true;
  if (audio.hostAudioVerified === false) {
    if (audio.hostAudioPeak !== undefined) runtime.hostAudioPeak = audio.hostAudioPeak;
    if (audio.hostAudioMaxRms !== undefined) runtime.hostAudioMaxRms = audio.hostAudioMaxRms;
    if (audio.hostAudioActiveTriggers !== undefined) runtime.hostAudioActiveTriggers = audio.hostAudioActiveTriggers;
    return;
  }
  if (runtime.hostAudioVerified === false) return;
  const runtimeRelocked =
    runtime.audioUnlocked === false &&
    (runtime.audioContextState === "locked" || runtime.audioContextState === "suspended");
  if ((runtimeRelocked && !isVerifiedPreRestartGestureUnlock) ||
      (runtime.audioMuted === true && !(runtimeRelocked && audio.gestureUnlockProof?.initialMuted === true))) {
    return;
  }
  if (!isVerifiedPreRestartGestureUnlock && (runtime.audioCueCount ?? 0) > 0 && (runtime.audioPeakDelta ?? 0) > 0 &&
      runtime.audioUnlocked && runtime.audioMuted === false && runtime.audioContextState === "running") {
    if (audio.hostAudioPeak !== undefined && runtime.hostAudioPeak === undefined) {
      runtime.hostAudioPeak = audio.hostAudioPeak;
    }
    if (audio.hostAudioMaxRms !== undefined && runtime.hostAudioMaxRms === undefined) {
      runtime.hostAudioMaxRms = audio.hostAudioMaxRms;
    }
    if (audio.hostAudioActiveTriggers !== undefined && runtime.hostAudioActiveTriggers === undefined) {
      runtime.hostAudioActiveTriggers = audio.hostAudioActiveTriggers;
    }
    return;
  }
  if (isVerifiedPreRestartGestureUnlock) {
    if (audio.hostAudioPeak !== undefined) runtime.hostAudioPeak = audio.hostAudioPeak;
    if (audio.hostAudioMaxRms !== undefined) runtime.hostAudioMaxRms = audio.hostAudioMaxRms;
    if (audio.hostAudioActiveTriggers !== undefined) runtime.hostAudioActiveTriggers = audio.hostAudioActiveTriggers;
  } else {
    if (audio.hostAudioPeak !== undefined && runtime.hostAudioPeak === undefined) {
      runtime.hostAudioPeak = audio.hostAudioPeak;
    }
    if (audio.hostAudioMaxRms !== undefined && runtime.hostAudioMaxRms === undefined) {
      runtime.hostAudioMaxRms = audio.hostAudioMaxRms;
    }
    if (audio.hostAudioActiveTriggers !== undefined && runtime.hostAudioActiveTriggers === undefined) {
      runtime.hostAudioActiveTriggers = audio.hostAudioActiveTriggers;
    }
  }
  const { audioCueCount, audioPeakDelta, matchedTicks } = audio;
  Object.assign(runtime, {
    audioCueCount,
    audioPeakDelta,
    audioRepresentativeMatchedTicks: matchedTicks,
    audioRepresentativeProvenance: isVerifiedPreRestartGestureUnlock
      ? "pre_restart_gesture_unlock"
      : (audio.provenance ?? "representative_action"),
    audioUnlocked: true,
    audioMuted: false,
    audioContextState: "running",
  });
}

/** Prefer host AnalyserNode waveform measurements when available, and flag silent self-reported audio. */
export function applyHostAudioObservation(
  runtime: { -readonly [K in keyof RuntimeQualitySignal]: RuntimeQualitySignal[K] },
  host: HostAudioObservation | undefined,
  qualityStart?: HostAudioObservation | null,
): void {
  if (!host || host.contextsCreated === 0 || host.destinationConnections === 0) return;
  if (host.runningSamples < 4 || host.renderedSeconds < 0.1) return;
  // A cumulative peak recorded later cannot erase silence measured during the action.
  if (runtime.hostAudioVerified === false) return;
  runtime.hostAudioPeak = host.peak;
  runtime.hostAudioMaxRms = host.maxRms;
  runtime.hostAudioActiveTriggers = host.activeTriggers;
  if (host.peak >= HOST_AUDIO_SILENCE_PEAK) {
    runtime.hostAudioVerified = true;
    // For a replayed metric probe the analyser includes the start, action and restart.
    // Only credit an independent quality response if activity increased during this window.
    const newTriggers = host.activeTriggers - (qualityStart?.activeTriggers ?? 0);
    const peakDelta = host.peak - (qualityStart?.peak ?? 0);
    if (qualityStart === null || (qualityStart && (newTriggers <= 0 || peakDelta < HOST_AUDIO_SILENCE_PEAK))) return;
    if (runtime.audioMuted !== true && runtime.audioUnlocked !== false &&
        runtime.audioContextState !== "locked" && runtime.audioContextState !== "suspended") {
      runtime.audioMuted = false;
      runtime.audioUnlocked = true;
      if (host.contextStates.includes("running")) {
        runtime.audioContextState = "running";
      } else if (!runtime.audioContextState && host.contextStates[0]) {
        runtime.audioContextState = host.contextStates[0];
      }
      if (newTriggers > 0) runtime.audioCueCount = newTriggers;
      runtime.audioPeakDelta = Number(
        Math.max(peakDelta, finite(runtime.audioPeakDelta) ? runtime.audioPeakDelta : 0).toFixed(6),
      );
    }
    return;
  }
  const verdict = assessHostAudio(runtime, host);
  runtime.hostAudioVerified = false;
  if (verdict.discrepancy) {
    runtime.hostAudioDiscrepancy = verdict.discrepancy;
  }
}

interface ControlProbe {
  key: string; low: number | boolean; high: number | boolean; metric: string; threshold: number;
}

function slopeControls(skeletonId?: string): ControlProbe[] {
  const alpine = skeletonId === "alpine-drift";
  return [
    { key: "carveSpeed", low: alpine ? 18 : 0.6, high: alpine ? 52 : 1.8, metric: "speed", threshold: 0.5 },
    { key: "turnGrip", low: alpine ? 0.6 : 0.5, high: 2, metric: "playerX", threshold: 1 },
    { key: alpine ? "jetpackThrust" : "kiteLift", low: 0.6, high: 2, metric: "altitude", threshold: 0.15 },
    { key: "vfxIntensity", low: 0.1, high: 1.4, metric: "vfxSpawnedCount", threshold: 2 },
    { key: "reducedMotion", low: false, high: true, metric: "cameraFov", threshold: 0.1 },
  ];
}

type QualityContract = Omit<QualityGateInput, "artifactDigestHex" | "suiteVersion" | "frames" | "runtime" | "gameplayVerified">;

const SILENT_AUDIO_MODE_RE = /^(?:silent|none|no[-_]?audio|muted[-_]?by[-_]?design)$/i;
const NEGATED_SILENT_AUDIO_CUE = /(?:不要|别做|非|不是)静音|\b(?:not|non)[- ]?silent\b/i;
const EXPLICIT_SILENT_AUDIO_CUE =
  /纯静音|静音(?:游戏|模式|益智|玩法)|无(?:音效|音轨|声音|声道)|(?:无需|不需要|不要|不带)(?:音效|声音|音轨)|\bsilent\s+(?:game|mode|puzzle|minimal|experience|version)\b|\bno[- ]?(?:audio|sound|sfx|music|audio[- ]?tracks?)\b|\bwithout\s+(?:audio|sound|sfx|music)\b|\bmuted[- ]?(?:only|mode|by[- ]?design)\b/i;
const EXPLICIT_WEBGPU_HARD_CUE =
  /(?:必须|强制|严格|硬验收|要求|开启)[^，,。！？；\n]{0,16}\bwebgpu\b|\bwebgpu\b[^，,。！？；\n]{0,16}(?:硬验收|强校验|必须|强制|严格|required|strict|hardware|mandatory)|\b(?:require|enforce|strict|mandatory)\s+webgpu\b/i;
const NEGATED_WEBGPU_HARD_CUE =
  /(?:不强制|无需|不需要|不要)[^，,。！？；\n]{0,16}\bwebgpu\b|\b(?:no|not|without|optional)\s+webgpu\b/i;

export function isSilentAudioDeclared(
  source:
    | {
        readonly audioMode?: string | undefined;
        readonly silentGame?: boolean | undefined;
        readonly hasAudioTrack?: boolean | undefined;
        readonly audioTrackCount?: number | undefined;
      }
    | undefined,
): boolean {
  if (!source) return false;
  if (typeof source.audioMode === "string" && SILENT_AUDIO_MODE_RE.test(source.audioMode.trim())) {
    return true;
  }
  if (source.silentGame === true || source.hasAudioTrack === false) return true;
  if (typeof source.audioTrackCount === "number" && Number.isFinite(source.audioTrackCount) && source.audioTrackCount === 0) {
    return true;
  }
  return false;
}

function hasExplicitSilentAudioCue(prompt?: string, artDirectionHint?: string): boolean {
  const combined = [prompt, artDirectionHint].filter(Boolean).join("\n").trim();
  if (!combined || NEGATED_SILENT_AUDIO_CUE.test(combined)) return false;
  return EXPLICIT_SILENT_AUDIO_CUE.test(combined);
}

function hasExplicitWebGpuHardRequirement(prompt?: string, artDirectionHint?: string): boolean {
  const combined = [prompt, artDirectionHint].filter(Boolean).join("\n").trim();
  if (!combined || NEGATED_WEBGPU_HARD_CUE.test(combined)) return false;
  return EXPLICIT_WEBGPU_HARD_CUE.test(combined);
}

function resolveQualityRequirements(contract: QualityContract, observations: readonly RuntimeQualitySignal[]) {
  const runtimeArchetype = findThreeRuntimeArchetype(contract.archetypeId);
  const isCustomArchetype = contract.archetypeId === "custom-3d-runtime" || contract.archetypeId === "custom-2d-runtime";
  const template = runtimeArchetype ? undefined : CANONICAL_TEMPLATE_CATALOG.find(t => contract.skeletonId
    ? t.skeletonId === contract.skeletonId
    : (!isCustomArchetype && t.archetypeId === contract.archetypeId));
  const isCustom3D = Boolean(runtimeArchetype) || (!template && contract.archetypeId === "custom-3d-runtime");
  const isCustom2D = !template && !runtimeArchetype && contract.archetypeId === "custom-2d-runtime";
  const trustedProfile = Boolean(template) || isCustom3D || isCustom2D;
  const slope = template?.archetypeId === "slope-glide-3d";
  const footObserved = observations.some(rt => rt.footSlipMeters != null);
  const attachmentObserved = observations.some(rt => rt.attachmentErrorMeters != null);
  const requiresAnimatedRig = Boolean(template?.requiresAnimatedRig || runtimeArchetype?.requiresAnimatedRig ||
    contract.requiresAnimatedRig || contract.actorContact || (isCustom3D &&
      (footObserved || attachmentObserved || observations.some(rt => (rt.activeBoneCount ?? 0) > 0 || (rt.animatedBoneDelta ?? 0) > 0))));
  const requireAttachment = contract.actorContact === "mounted" || runtimeArchetype?.archetypeId === "ocean-skiff-3d" || attachmentObserved;
  const explicitHardwareFlag = contract.requireHardware3d ?? contract.requireHardware3D ?? contract.requireHardwareBackend;
  const requireWebGpu =
    contract.requireWebGpu === true ||
    (explicitHardwareFlag !== false && hasExplicitWebGpuHardRequirement(contract.prompt, contract.artDirectionHint));
  const strictHardware = explicitHardwareFlag === true || requireWebGpu;
  const is3DTarget = template?.engineId === "three-3d" || template?.archetypeId === "godot-puzzle-3d" ||
    template?.archetypeId === "godot-forward-plus-3d" || isCustom3D;
  const hardware = explicitHardwareFlag === false ? false : (strictHardware || is3DTarget);
  let audioExemptionReason: string | undefined;
  if (contract.requireAudioResponse === false) {
    audioExemptionReason = "requireAudioResponse=false";
  } else if (contract.requireAudioResponse !== true) {
    if (isSilentAudioDeclared(contract)) {
      audioExemptionReason = "silent/no-audio configuration declared";
    } else if (hasExplicitSilentAudioCue(contract.prompt, contract.artDirectionHint)) {
      audioExemptionReason = "silent/no-audio style declared in brief";
    } else if (observations.length > 0 && observations.every((rt) => isSilentAudioDeclared(rt))) {
      audioExemptionReason = "silent/no-audio runtime declaration";
    }
  }
  return {
    archetypeId: runtimeArchetype?.archetypeId ?? template?.archetypeId ?? contract.archetypeId,
    trustedProfile,
    is3DTarget,
    isCustom3D,
    isCustom2D,
    hardware,
    strictHardware,
    requireWebGpu,
    requiresAnimatedRig,
    requireFootSlip: slope || contract.actorContact === "grounded" || footObserved || !requireAttachment,
    requireAttachment,
    // A route suggestion or an incidental metric is not a gameplay contract.
    requiresSurfaceTrails: contract.requiresSurfaceTrails ??
      Boolean(contract.skeletonId && template?.requiresSurfaceTrails),
    audio: contract.requireAudioResponse === true ? true : !audioExemptionReason,
    audioExemptionReason,
    controls: slope ? slopeControls(contract.skeletonId) : [],
    tuning: slope || Boolean(contract.requireTuningSensitivity),
    requiresVisualCraftPipeline:
      contract.visualGateMode === "visual-review-v2" ? false : requiresVisualCraft(contract),
  };
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function readableNocturnalSubjectContrast(policy: SceneAuditPolicy | undefined, audit?: SceneAuditViewportReport): number | undefined {
  if (policy?.lighting !== "nocturnal" || audit?.heroClipped !== false) return undefined;
  const spread = audit.heroLuminanceSpreadP95P10;
  return spread !== undefined && spread >= sceneAuditContrast(audit, policy).warningMin ? spread : undefined;
}

function isFocusedLocalizedInteraction(params: {
  inputExercised?: boolean | undefined;
  localizedInteractionVerified?: boolean | undefined;
  gameplayMode?: PlaytestProfile["gameplayMode"] | undefined;
  motionStats: ViewportFrameMotionStats;
  minDistinctColorBins: number;
  allowLowColorPalette?: boolean | undefined;
}): boolean {
  const { inputExercised, localizedInteractionVerified, gameplayMode, motionStats, minDistinctColorBins, allowLowColorPalette } = params;
  return (
    inputExercised === true &&
    localizedInteractionVerified === true &&
    (gameplayMode === "generic-interactive" || gameplayMode === "sandbox-pointer") &&
    motionStats.meanDelta >= 0.0005 &&
    motionStats.changedPixelRatio >= 0.002 &&
    motionStats.maxPixelDelta >= 0.08 &&
    minDistinctColorBins >= (allowLowColorPalette ? 2 : 24)
  );
}

/**
 * Hard technical frame liveliness check used in `visual-review-v2`:
 * catches dead all-black canvases and uniform single-color blank frames while
 * never penalizing intentional monochrome 2D, nocturnal, or voxel palettes.
 */
function isHardTechnicalFrameNonBlank(metrics: VisualFrameMetrics): boolean {
  return metrics.nonBlackRatio > 0.005 && (metrics.distinctColorBins >= 2 || metrics.lumaDynamicRange >= 0.02);
}

/** A canvas-only review image, independent of the HUD screenshot and the gameplay gate. */
export async function captureActionCanvas(
  evaluate: (expression: string) => Promise<unknown>,
  action: Pick<GameSnapshot, "seed" | "sceneId" | "tick">,
  signal?: AbortSignal,
) {
  try {
    const frame = await evaluate("window.__pmCaptureActionCanvas?.() ?? null") as {
      phase: string; seed: number; sceneId: string; tick: number; timestampMs: number; png: string;
    } | null;
    signal?.throwIfAborted();
    if (!frame || frame.phase !== "playing" || frame.seed !== action.seed || frame.sceneId !== action.sceneId ||
        !Number.isSafeInteger(frame.tick) || frame.tick < action.tick || !Number.isFinite(frame.timestampMs) ||
        frame.timestampMs < 0 || !frame.png.startsWith("data:image/png;base64,")) return;
    const png = Buffer.from(frame.png.slice("data:image/png;base64,".length), "base64");
    if (!isHardTechnicalFrameNonBlank(analyzePngVisualMetrics(png))) return;
    return { png, tick: frame.tick, timestampMs: Math.round(frame.timestampMs) };
  } catch (error) {
    if (signal?.aborted || (error as Error)?.name === "AbortError") throw error;
    return;
  }
}

function hasGameplayMotion(stats: ViewportFrameMotionStats): boolean {
  return stats.meanDelta >= 0.012 || (stats.meanDelta >= 0.0012 && stats.changedPixelRatio >= 0.006);
}

function formatVisualCraftMissing(
  missing: readonly string[],
  expectedLookPreset: string | undefined,
): string[] {
  return missing.map((key) =>
    key === "lookPreset" && expectedLookPreset
      ? `missing lookPreset (expected="${expectedLookPreset}")`
      : `missing ${key}`,
  );
}

function formatVisualCraftViolations(
  violations: readonly string[],
  runtimeLookPreset: string | undefined,
  expectedLookPreset: string | undefined,
): string[] {
  if (!expectedLookPreset || !runtimeLookPreset || runtimeLookPreset === expectedLookPreset) {
    return [...violations];
  }
  const rawLookPresetViolation = `lookPreset=${runtimeLookPreset}`;
  const formattedMismatch = `lookPreset mismatch: runtime="${runtimeLookPreset}", expected="${expectedLookPreset}"`;
  return violations.map((violation) => (violation === rawLookPresetViolation ? formattedMismatch : violation));
}

export const pendingVisualReviewReason =
  "pending_visual_review: Complete the visual review of the captured gameplay frames for this artifact and obtain visual_passed before delivery.";

export function evaluateDeliverableQuality(input: QualityGateInput): QualityAssessment {
  const quality = evaluateQuality(input, resolveQualityRequirements(input, [input.runtime]));
  if (input.visualGateMode === "visual-review-v2" && input.frames.actionPng && input.frames.playingPng) {
    quality.rejectionReasons.push(pendingVisualReviewReason);
  }
  return quality;
}

// The audit owns geometry and lighting when available. Do not count files in
// the bundle, colors in the screenshot, or the number of procedural meshes.
function assessCraftFloor(
  input: QualityGateInput, geometry: SceneAuditViewportReport | undefined,
  findings: ReturnType<typeof evaluateSceneAuditFindings>,
) {
  const rt = input.runtime;
  const audit = rt.sceneAudit?.probeDetected ? rt.sceneAudit : undefined;
  if (input.craftExemption === "pure-procedural" || input.craftExemption === "minimalist" ||
      geometry?.artStyle === "minimalist-geometric" || geometry?.artStyle === "voxel") return;
  const codes = new Set([...findings, ...(audit?.defects ?? [])].map(f => f.code));
  const primitive = codes.has("PRIMITIVE_DRESSING_SPAM");
  const unlit = codes.has("UNLIT_WORLD_MATERIALS") ||
    (audit?.unlitOpaqueWorldMeshRatio ?? 0) > SCENE_AUDIT_THRESHOLDS.maxUnlitOpaqueWorldMeshRatio ||
    (audit?.unlitOpaqueWorldTriangleRatio ?? 0) > SCENE_AUDIT_THRESHOLDS.maxUnlitOpaqueWorldTriangleRatio;
  // Old probes did not hash every imported mesh. Only use the legacy hero
  // classification when the scene corroborates it and has no contrary finding.
  const legacy = input.visualGateMode !== "visual-review-v2";
  const legacyHero = legacy && !primitive && !unlit && /^(glb|gltf)$/i.test(rt.heroAssetKind ?? "") &&
    (!audit || geometry?.focalGeometry === "detailed" ||
      (geometry && geometry.focalGeometry === undefined && geometry.texturedWorldSurfaceCount > 0));
  // A textured primitive also contributes to rivalGlbCount. Only the visible
  // model registry verifies imported bytes on current renderers.
  const model = Boolean(geometry?.visibleModelHashes?.length || geometry?.visibleModelSlots?.length || legacyHero);
  const environment = geometry?.environmentActive === true || (legacy && !audit && rt.iblLoaded === true);
  const missingBoth = !model && !environment;
  if (!primitive && !unlit && !missingBoth) return;

  const issues = [
    ...(primitive ? ["PRIMITIVE_WORLD_GEOMETRY (PRIMITIVE_DRESSING_SPAM): Replace repeated primitives with authored scenery."] : []),
    ...(unlit ? ["UNLIT_WORLD_MATERIALS: Light the opaque world surfaces with shaded materials."] : []),
    ...(!model ? ["MISSING_3D_GLB_ASSETS: Show a loaded GLB/glTF model in the gameplay view."] : []),
    ...(!environment ? ["MISSING_PBR_IBL_ENVIRONMENT: Bind an active environment texture for PBR lighting."] : []),
  ];
  return { issues, ceiling: missingBoth ? 5.5 : 7.5, graybox: missingBoth && (primitive || unlit) };
}

function evaluateQuality(input: QualityGateInput, requirements: ReturnType<typeof resolveQualityRequirements>): QualityAssessment {
  const rt = input.runtime, frames = input.frames;
  const visualGateMode: VisualGateMode = input.visualGateMode ?? "legacy-proxy";
  const isVisualReviewV2 = visualGateMode === "visual-review-v2";
  const rawSceneAudit = coerceSceneAuditReport(rt.sceneAudit);
  const sceneAuditDetected = Boolean(rawSceneAudit?.probeDetected);
  const boundSceneAudit = sceneAuditDetected && sceneAuditMatchesFrame(rawSceneAudit, frames.actionViewport,
    frames.actionPng && frames.actionTick !== undefined
      ? { tick: frames.actionTick, sha256Hex: sha256Hex(frames.actionPng) }
      : undefined);
  const darkSubject = boundSceneAudit && readableNocturnalSubjectContrast(input.sceneAuditPolicy, rawSceneAudit) !== undefined;
  const { trustedProfile, isCustom3D, hardware } = requirements;
  const checks: QualityCheckResult[] = [];
  let incomplete = !trustedProfile;
  function check(id: QualityCheckResult["id"], name: string, required: boolean, available: boolean, passed: boolean, detail: string) {
    if (required && !available) incomplete = true;
    checks.push({ id, name, required, passed: !required || (available && passed),
      score: available && passed ? 1 : 0, detail: available ? detail : "Missing evidence. " + detail });
  }

  let visual = false, hardFrameAlive = false, frameEvidence = false;
  let visualDetail = "Two playing frames from the same viewport at distinct ticks are required";
  let visualDiagnostics = "";
  let hardFrameFailureDetail: string | undefined;
  if ((isCustom3D || isVisualReviewV2 || frames.inputExercised === false) && !frames.inputExercised) {
    visualDetail = "A gameplay input window is required";
    if (isVisualReviewV2) {
      hardFrameFailureDetail = "A gameplay input window is required";
    }
  } else if (frames.playingPng && frames.actionPng && frames.playingViewport && frames.playingViewport === frames.actionViewport &&
      Number.isSafeInteger(frames.playingTick) && Number.isSafeInteger(frames.actionTick) && frames.actionTick! > frames.playingTick!) {
    try {
      const [before, after] = decodeFramePair(frames.playingPng, frames.actionPng);
      const controlled = isVisualReviewV2 && frames.idlePng
        ? measureMotionAgainstIdle(before, after, frames.idlePng, true) : undefined;
      if (isVisualReviewV2 && frames.idlePng && !controlled) throw new Error("Mismatched idle frame dimensions");
      const motionStats = controlled ?? measureSampledMotionStats(before, after);
      const motion = motionStats.meanDelta;
      const metrics = [analyzeVisualMetrics(before), analyzeVisualMetrics(after)];
      frameEvidence = true;
      const minDistinctColorBins = Math.min(...metrics.map(m => m.distinctColorBins));
      const hasFocusedLocalizedMotion = isFocusedLocalizedInteraction({
        inputExercised: frames.inputExercised,
        localizedInteractionVerified: input.localizedInteractionVerified ?? rt.localizedInteractionVerified,
        gameplayMode: input.gameplayMode,
        motionStats,
        minDistinctColorBins,
        allowLowColorPalette: isVisualReviewV2,
      });
      const controlledLocal = controlled?.localResponse && frames.inputExercised &&
        (input.localizedInteractionVerified ?? rt.localizedInteractionVerified) === true;
      const hasVisibleMotion = hasGameplayMotion(motionStats) || hasFocusedLocalizedMotion || Boolean(controlledLocal);
      const allNonBlankHard = metrics.every(isHardTechnicalFrameNonBlank);
      hardFrameAlive = hasVisibleMotion && allNonBlankHard;
      if (isVisualReviewV2 && !hardFrameAlive) {
        if (!allNonBlankHard) {
          hardFrameFailureDetail = `CANVAS_BLACK_OR_FROZEN: blank or all-black gameplay frame (nonblack=${metrics.map(m => m.nonBlackRatio).join("/")}, bins=${metrics.map(m => m.distinctColorBins).join("/")}, lumaRange=${metrics.map(m => m.lumaDynamicRange).join("/")})`;
        } else {
          hardFrameFailureDetail = `CANVAS_BLACK_OR_FROZEN: frozen gameplay frame across input window (motion=${motion}, changed=${motionStats.changedPixelRatio})`;
        }
      }
      const hasRichVisuals = (m: VisualFrameMetrics) =>
        (m.distinctColorBins >= 18 && (m.lumaStdDev >= 0.085 || darkSubject)) ||
        (m.distinctColorBins >= 20 && m.lumaStdDev >= 0.042 && (m.rgbStdDev >= 0.075 || m.lumaDynamicRange >= 0.25));
      visual = isVisualReviewV2
        ? hardFrameAlive
        : hasVisibleMotion && metrics.every(m => hasRichVisuals(m) && m.nonBlackRatio >= (darkSubject ? 0.08 : 0.25));
      visualDetail = frames.playingViewport + " ticks " + frames.playingTick + "/" + frames.actionTick +
        ", motion=" + motion + ", changed=" + motionStats.changedPixelRatio + ", maxDelta=" + motionStats.maxPixelDelta +
        (controlled ? ", idle-controlled local patch=" + controlled.localResponse : "") +
        ", color bins=" + metrics.map(m => m.distinctColorBins).join("/") +
        ", luminance spread=" + metrics.map(m => m.lumaStdDev).join("/") +
        ", rgb spread=" + metrics.map(m => m.rgbStdDev).join("/") +
        ", luma range=" + metrics.map(m => m.lumaDynamicRange).join("/") +
        ", nonblack=" + metrics.map(m => m.nonBlackRatio).join("/");
      visualDiagnostics = frameAdvisories(before, after, input.visualProbeOptions);
    } catch (err) {
      visualDetail = String(err);
      if (isVisualReviewV2) {
        hardFrameFailureDetail = `Failed to decode gameplay frame PNG: ${String(err)}`;
      }
    }
  }
  if (isVisualReviewV2) {
    // Under visual-review-v2, color variance / bin richness is strictly diagnostic telemetry
    // and never grants or blocks visual delivery.
    check(
      "visual_non_graybox_variance",
      "Diagnostic frame telemetry (variance & motion)",
      false,
      frameEvidence,
      hardFrameAlive,
      "[diagnostic_telemetry] " + visualDetail,
    );
  } else {
    check("visual_non_graybox_variance", "Gameplay frame richness and motion", true, frameEvidence, visual, visualDetail);
  }
  const sceneAuditFindings = sceneAuditDetected && rawSceneAudit
    ? evaluateSceneAuditFindings(
        rawSceneAudit,
        input.lookPreset,
        input.sceneAuditPolicy,
        input,
        isVisualReviewV2 ? { mode: "visual-review-v2" } : undefined,
      )
    : [];
  const sceneAuditBlocking = sceneAuditFindings.filter(f => f.severity === "blocking");
  const sceneAuditWarnings = sceneAuditFindings.filter(f => f.severity === "warning");
  const geometry = boundSceneAudit ? rawSceneAudit : undefined;
  const craft = checkVisualCraftTelemetry(input.lookPreset ?? "", rt, geometry);
  const floor = requirements.is3DTarget && (isVisualReviewV2 || sceneAuditDetected || frameEvidence)
    ? assessCraftFloor(input, geometry, sceneAuditFindings) : undefined;
  if (isVisualReviewV2) {
    const telemetryParts = [
      rt.lookPreset ? `lookPreset=${rt.lookPreset}` : "",
      rt.renderCapabilityTier ? `tier=${rt.renderCapabilityTier}` : "",
      geometry?.focalGeometry ? `focal=${geometry.focalGeometry}` : rt.heroAssetKind ? `hero=${rt.heroAssetKind}` : "",
      craft.foregroundBoxRatio !== undefined ? `foregroundBoxCoverage=${craft.foregroundBoxRatio}` : "",
    ].filter(Boolean);
    check(
      "visual_craft_pipeline",
      floor ? "3D scene geometry and lighting" : "Diagnostic render pipeline telemetry",
      floor?.graybox ?? false,
      true,
      !floor,
      floor ? floor.issues.join(" ") : "[diagnostic_telemetry] " + (telemetryParts.join(", ") || "no render telemetry"),
    );
  } else {
    const craftViolations = [
      ...(floor?.issues ?? []),
      ...formatVisualCraftViolations(craft.violations, rt.lookPreset, input.lookPreset),
      ...sceneAuditBlocking.filter(f => f.code === "UNLIT_WORLD_MATERIALS" || f.code === "PRIMITIVE_DRESSING_SPAM")
        .map(f => `${f.code}: ${f.message}`),
    ];
    const missingCraft = [
      ...craft.missing,
      ...(input.sceneAuditPolicy && !boundSceneAudit ? ["live scene audit bound to the gameplay frame"] : []),
    ];
    check("visual_craft_pipeline", "3D post-process, IBL, and non-box craft pipeline",
      requirements.requiresVisualCraftPipeline || Boolean(floor?.graybox), missingCraft.length === 0 || craftViolations.length > 0,
      missingCraft.length === 0 && craftViolations.length === 0,
      [...formatVisualCraftMissing(missingCraft, input.lookPreset), ...craftViolations].join(", ") ||
        [rt.lookPreset, rt.renderCapabilityTier, geometry?.focalGeometry ?? rt.heroAssetKind, "foreground ratio=" + craft.foregroundBoxRatio].join(", "));
  }
  const uiLayout = rt.uiLayoutAudit;
  const uiLayoutDetected = Boolean(uiLayout?.probeDetected);
  const uiLayoutBlockingFindings = (uiLayout?.findings ?? []).filter((f) => f.severity === "blocking");
  const uiLayoutFailed = uiLayoutDetected && (uiLayout?.passed === false || uiLayoutBlockingFindings.length > 0);
  const uiLayoutIssueDetails = uiLayoutBlockingFindings.length > 0
    ? uiLayoutBlockingFindings.slice(0, 5).map((f) => {
      const prefix = f.viewport === "mobile-landscape" ? "mobile-landscape " : "";
      return `${prefix}${f.code} (${f.target}${f.blocker ? `<-${f.blocker}` : ""}): ${f.hint}`;
    })
    : [...(uiLayout?.issues ?? [])];
  const uiLayoutFixHints = rankAndCapUiLayoutFixHints(
    uiLayout?.fixHints ?? uiLayout?.findings ?? [],
    5,
  );
  const hardFrameFailedV2 = isVisualReviewV2 && Boolean(hardFrameFailureDetail);
  const missingGpuAudit = isVisualReviewV2 && rt.rendererBackend === "webgpu" &&
    (!boundSceneAudit || !rawSceneAudit?.webgpuSubmittedFrames || !frameEvidence);
  const sceneAuditRequired = !!rt.replayFailure || missingGpuAudit || (isVisualReviewV2
    ? Boolean(input.sceneAuditPolicy) || sceneAuditDetected || uiLayoutDetected || frameEvidence || hardFrameFailedV2
    : Boolean(input.sceneAuditPolicy) || sceneAuditDetected || uiLayoutFailed);
  const sceneAuditAvailable = isVisualReviewV2
    ? sceneAuditDetected || uiLayoutDetected || frameEvidence || hardFrameFailedV2
    : input.sceneAuditPolicy ? boundSceneAudit : sceneAuditDetected || uiLayoutDetected;
  const sceneAuditPassed = !rt.replayFailure && !missingGpuAudit && sceneAuditBlocking.length === 0 && !uiLayoutFailed && !hardFrameFailedV2;
  const hardFailureParts = [
    ...(rt.replayFailure ? [`Replay failed on ${rt.replayFailure.viewportId} for "${rt.replayFailure.action}": ${rt.replayFailure.error}`] : []),
    ...(missingGpuAudit ? ["Missing fresh, submitted WebGPU action frame with matching scene and camera"] : []),
    ...sceneAuditBlocking.map(f => `${f.code}: ${f.message}`),
    ...(uiLayoutFailed ? uiLayoutIssueDetails : []),
    ...(hardFrameFailureDetail && !(hardFrameFailureDetail.startsWith("CANVAS_BLACK_OR_FROZEN") &&
      uiLayoutBlockingFindings.some(f => f.code === "CANVAS_BLACK_OR_FROZEN")) ? [hardFrameFailureDetail] : []),
  ];
  check(
    "visual_scene_craft_audit",
    isVisualReviewV2 ? "Hard technical frame, camera & HUD audit" : "Live scene-graph & pixel visual craft audit",
    sceneAuditRequired,
    sceneAuditAvailable,
    sceneAuditPassed,
    hardFailureParts.length > 0
      ? hardFailureParts.join("; ")
      : frames.canvasObservation ?? (sceneAuditDetected && rawSceneAudit
        ? [
            `shadows=${rawSceneAudit.shadowMapEnabled ? "on" : "off"}(lights=${rawSceneAudit.activeShadowLightCount},casters=${rawSceneAudit.visibleShadowCasterCount},receivers=${rawSceneAudit.visibleShadowReceiverCount}${rawSceneAudit.shadowReceiverDeltaRatio !== undefined ? `,delta=${rawSceneAudit.shadowReceiverDeltaRatio}` : ""})`,
            `unlitTris=${rawSceneAudit.unlitOpaqueWorldTriangleRatio}`,
            `primSpam=${rawSceneAudit.repeatedPrimitiveDressingInstances}`,
            `textured=${rawSceneAudit.texturedWorldSurfaceCount}`,
            ...(rawSceneAudit.detectedCoastalKitInstances ? [`coastalKit=${rawSceneAudit.detectedCoastalKitInstances}`] : []),
            ...(rawSceneAudit.visibleDriverDetected !== undefined ? [`driver=${rawSceneAudit.visibleDriverDetected ? "visible" : "missing"}`] : []),
            ...(rawSceneAudit.rivalGlbCount !== undefined || rawSceneAudit.rivalPrimitiveBlobCount !== undefined
              ? [`rivals=${rawSceneAudit.rivalGlbCount ?? 0}glb/${rawSceneAudit.rivalPrimitiveBlobCount ?? 0}prim`]
              : []),
            ...(sceneAuditWarnings.length ? [`${isVisualReviewV2 ? "diagnosticTelemetry" : "warnings"}=${sceneAuditWarnings.map(w => w.code).join(",")}`] : []),
            ...(uiLayoutDetected ? [`uiLayout=${uiLayout!.passed ? "ok" : "failed"}`] : []),
          ].join(", ")
        : uiLayoutDetected && uiLayout
          ? `uiLayout=ok (overflow=${uiLayout.horizontalOverflowPx}px)`
          : isVisualReviewV2 && frameEvidence
            ? `hardFrame=ok (${visualDetail})`
            : input.sceneAuditPolicy ? "No scene audit bound to the gameplay frame" : "No live scene audit"),
  );
  const backend = rt.rendererBackend ?? "unknown";
  const isSoftwareRenderer =
    rt.renderMode === "software" ||
    /swiftshader|software|llvmpipe|lavapipe|softpipe|basic render|fallback|\bwarp\b/i.test(rt.gpuRenderer ?? "");
  const isWebgl = /^(webgl2|webgl)$/i.test(backend);
  const isWebgpu = /^webgpu$/i.test(backend);
  const isGpu = (requirements.requireWebGpu ? isWebgpu : /^(webgl2|webgpu)$/i.test(backend)) &&
    rt.renderMode === "hardware" &&
    !rt.degraded &&
    !isSoftwareRenderer;
  const isSoftwareWebglFallback = isWebgl && !rt.degraded && isSoftwareRenderer;
  const backendObserved = backend !== "unknown" && (rt.renderMode === "hardware" || rt.renderMode === "software" ||
    backend === "canvas2d" || backend === "webgl");
  const allowSoftwareWebglDiagnostic = hardware && !requirements.strictHardware && isSoftwareWebglFallback;
  const backendSummary = [rt.renderMode, rt.gpuRenderer, backend].filter(Boolean).join(", ");
  check(
    "runtime_backend_verified",
    allowSoftwareWebglDiagnostic ? "3D rendering backend (software WebGL fallback diagnostic)" : "Hardware 3D rendering",
    allowSoftwareWebglDiagnostic ? false : hardware,
    backendObserved,
    isGpu,
    allowSoftwareWebglDiagnostic
      ? `[diagnostic_warning: software_webgl_fallback] Software WebGL fallback detected (${backendSummary}); non-blocking in standard verification (set requireHardware3d: true to enforce strict hardware GPU)`
      : backendSummary,
  );
  const contactMetrics = [
    ...(requirements.requireFootSlip ? [{ key: "footSlipMeters", value: rt.footSlipMeters, max: 0.14 }] : []),
    ...(requirements.requireAttachment ? [{ key: "attachmentErrorMeters", value: rt.attachmentErrorMeters, max: 0.25 }] : []),
  ];
  check("actor_animation_and_contact", "Articulated pose and actor contact", requirements.requiresAnimatedRig,
    finite(rt.activeBoneCount) && finite(rt.animatedBoneDelta) && contactMetrics.every(({ value }) => finite(value)),
    (rt.activeBoneCount ?? 0) >= 6 && (rt.animatedBoneDelta ?? 0) > 0.001 &&
      contactMetrics.every(({ value, max }) => finite(value) && value >= 0 && value <= max),
    ["bones=" + rt.activeBoneCount, "pose delta=" + rt.animatedBoneDelta,
      ...contactMetrics.map(({ key, value }) => key + "=" + value)].join(", "));
  const contacts = rt.renderObservation?.contacts;
  const observedBus = Boolean(contacts?.observed);
  const customFeedback = rt.surfaceFeedbackVerified === true && frames.inputExercised === true && hardFrameAlive;
  const busFeedback = finite(rt.surfaceTrailPoints) && rt.surfaceTrailPoints > 0 &&
    !!contacts?.accepted && !contacts.unmatched;
  check("surface_feedback_and_trails", "Surface feedback during a real action", requirements.requiresSurfaceTrails,
    observedBus ? finite(rt.surfaceTrailPoints) : customFeedback,
    observedBus ? busFeedback : customFeedback,
    observedBus ? `trail points=${rt.surfaceTrailPoints}, accepted contacts=${contacts?.accepted}, unmatched landings=${contacts?.unmatched}`
      : `surfaceFeedback action verified=${customFeedback}`);
  if (!requirements.audio) {
    check(
      "audio_responsiveness",
      "Running audio responds to gameplay input",
      false,
      true,
      true,
      requirements.audioExemptionReason
        ? `Exempt (${requirements.audioExemptionReason})`
        : "Exempt (audio response not required)",
    );
  } else {
    check("audio_responsiveness", "Running audio responds to gameplay input", true,
      typeof rt.audioMuted === "boolean" && typeof rt.audioUnlocked === "boolean" && !!rt.audioContextState && finite(rt.audioCueCount) && finite(rt.audioPeakDelta),
      (!rt.replayedAudioUnlock || rt.audioRepresentativeProvenance === "pre_restart_gesture_unlock") &&
        rt.hostAudioVerified !== false && rt.audioMuted === false && rt.audioUnlocked === true &&
        rt.audioContextState === "running" && (rt.audioCueCount ?? 0) > 0 && (rt.audioPeakDelta ?? 0) > 0,
      "context=" + rt.audioContextState + ", muted=" + rt.audioMuted + ", new cues=" + rt.audioCueCount + ", peak change=" + rt.audioPeakDelta +
        (rt.audioRepresentativeMatchedTicks
          ? " (verified " + (rt.audioRepresentativeProvenance === "pre_restart_gesture_unlock" ? "pre-restart gesture unlock" : "action") + " vs independent idle, " + rt.audioRepresentativeMatchedTicks + " matched ticks)"
          : "") +
        (rt.hostAudioVerified === true ? ", hostAudioVerified=true (peak=" + rt.hostAudioPeak + ", triggers=" + rt.hostAudioActiveTriggers + ")"
          : rt.hostAudioVerified === false ? ", hostAudioVerified=false" + (rt.hostAudioDiscrepancy ? " [" + rt.hostAudioDiscrepancy + "]" : "")
          : ""));
  }
  const { controls } = requirements;
  const tuning = rt.tuningDeltas ?? {};
  check("tuning_slider_sensitivity", "Per-control observable response", requirements.tuning,
    controls.length > 0 && controls.every(c => finite(tuning[c.key])), controls.every(c => (tuning[c.key] ?? 0) >= c.threshold),
    controls.map(c => c.key + " (" + c.metric + ")=" + (tuning[c.key] ?? "missing")).join(", ") || "No control probes specified");
  const applicable = checks.filter(c => c.required), failed = applicable.filter(c => !c.passed);
  const score0to10 = applicable.length > 0
    ? Number((10 * applicable.reduce((sum, c) => sum + c.score, 0) / applicable.length).toFixed(2))
    : 0;
  const reasons = failed.flatMap(c => floor && isVisualReviewV2 && c.id === "visual_craft_pipeline"
    ? floor.issues.map(issue => c.id + ": " + issue)
    : [c.id + ": " + c.detail]);
  if (floor && !failed.some(c => c.id === "visual_craft_pipeline")) reasons.push(...floor.issues);
  if (!trustedProfile) reasons.push("Unknown trusted template or archetype");
  if (input.gameplayVerified === false) reasons.push("Functional gameplay verification did not pass");
  const visualFailure = !isVisualReviewV2 && failed.some(c =>
    (c.id === "visual_non_graybox_variance" || c.id === "visual_craft_pipeline" || c.id === "visual_scene_craft_audit" || c.id === "runtime_backend_verified") &&
    !c.detail.startsWith("Missing evidence."));
  const unverified = incomplete || input.gameplayVerified === false;
  let tier: QualityTier;
  if (rt.replayFailure) tier = "unverified";
  else if (floor?.graybox || (visualFailure && (requirements.requiresVisualCraftPipeline || !unverified))) {
    tier = "graybox_rejected";
  } else if (unverified) tier = "unverified";
  else if (isVisualReviewV2 || failed.length || floor) tier = "playable_needs_polish";
  else tier = "deliverable";
  return QualityAssessmentSchema.parse({ schemaVersion: 1, archetypeId: requirements.archetypeId,
    artifactDigestHex: input.artifactDigestHex, suiteVersion: input.suiteVersion, renderBackend: backend,
    tier, score0to10: Math.min(score0to10, floor?.ceiling ?? 10), rejectionReasons: reasons,
    // Attach only after scoring and rejection reasons have been finalized.
    checks: checks.map(c => c.id === "visual_non_graybox_variance" && visualDiagnostics
      ? { ...c, detail: c.detail + visualDiagnostics } : c),
    ...(uiLayoutFixHints.length > 0 ? { uiLayoutFixHints, uiLayoutRepairGuidance: UI_LAYOUT_REPAIR_GUARDRAIL } : {}),
    createdAt: new Date().toISOString() });
}

export interface ViewportQuality {
  viewport: ViewportId;
  frames: QualityGateInput["frames"];
  runtime: RuntimeQualitySignal;
  capturedFrames?: Pick<VisualViewportEvidence, "playing" | "action">;
  uiLayoutAudit?: UiLayoutAuditReport;
  /** Supplemental CSS measurements, never additional gameplay or frame evidence. */
  landscapeSafeArea?: readonly LandscapeSafeAreaSample[];
  uiLayoutFixHints?: readonly UiLayoutAuditIssue[];
  uiCraftViewport?: UiCraftViewportInput;
  uiCraftViewports?: readonly UiCraftViewportInput[];
  uiCraftFrames?: readonly CapturedUiCraftFrame[];
  gestureProbeEvidence?: import("@pressmake/protocol").MobileGestureProbeEvidence;
}

/** Write the exact selected PNG bytes used for scoring, with stable paths relative to the evidence store. */
export async function persistViewportQualityFrames(
  run: ViewportQuality, framesDir: string, evidenceBaseDir = path.dirname(framesDir), signal?: AbortSignal,
): Promise<void> {
  run.capturedFrames = {};
  for (const label of ["playing", "action"] as const) {
    const png = label === "playing" ? run.frames.playingPng : run.frames.actionPng;
    const tick = label === "playing" ? run.frames.playingTick : run.frames.actionTick;
    if (!png || tick === undefined) continue;
    const file = path.join(framesDir, `quality-${run.viewport}-${label}.png`);
    await writeFile(file, png, { signal });
    run.capturedFrames[label] = {
      path: path.relative(evidenceBaseDir, file).split(path.sep).join("/"),
      sha256Hex: sha256Hex(png),
      tick,
    };
  }
  if (run.uiCraftViewports?.length && run.uiCraftFrames?.length) {
    const references: UiCraftFrame[] = [];
    const byCard = new Map<string, UiCraftFrame>();
    for (const { png, cardPhase, ...frame } of run.uiCraftFrames) {
      const suffix = cardPhase ? `card-${cardPhase}-${frame.tick}-${frame.sha256Hex.slice(0, 16)}` : frame.role;
      const file = path.join(framesDir, `ui-craft-${run.viewport}-${suffix}.png`);
      await writeFile(file, png, { signal });
      const ref = { ...frame, path: path.relative(evidenceBaseDir, file).split(path.sep).join("/") };
      if (cardPhase) byCard.set(`${cardPhase}:${frame.tick}:${frame.sha256Hex}`, ref);
      else references.push(ref);
    }
    function withFrameRef<T extends { tick?: number; screenshotSha256Hex?: string }>(
      sample: T,
      role: UiCraftFrame["role"],
    ): T {
      const frame = references.find((item) =>
        item.role === role && item.sha256Hex === sample.screenshotSha256Hex && item.tick === sample.tick,
      );
      return frame ? { ...sample, screenshotRef: frame.path } : sample;
    }
    run.uiCraftViewports = run.uiCraftViewports.map(input => {
      const card = byCard.get(`${input.phase}:${input.tick}:${input.screenshotSha256Hex}`);
      if (card && input.cardSurfaces?.length) return { ...input, frames: [card], screenshotRef: card.path };
      if (input.frames?.some(frame => frame.role === "card")) return input;
      const title = input.phase === "menu";
      const matching = references.filter((frame) => title === frame.role.startsWith("title"));
      return {
        ...withFrameRef(input, title ? "title" : "before-hit"),
        frames: matching,
        ...(input.titleOcclusion ? { titleOcclusion: withFrameRef(input.titleOcclusion, "title") } : {}),
        ...(input.fighterHudTrace ? { fighterHudTrace: {
          ...input.fighterHudTrace,
          beforeHit: withFrameRef(input.fighterHudTrace.beforeHit, "before-hit"),
          holdFrame: withFrameRef(input.fighterHudTrace.holdFrame, "hold"),
          settledFrame: withFrameRef(input.fighterHudTrace.settledFrame, "settled"),
        } } : {}),
        ...(input.roundTimer ? { roundTimer: withFrameRef(input.roundTimer, "before-hit") } : {}),
        ...(input.portraitFighterHeight ? { portraitFighterHeight: withFrameRef(input.portraitFighterHeight, "before-hit") } : {}),
        ...(input.firstActionHint ? { firstActionHint: withFrameRef(input.firstActionHint, "before-hit") } : {}),
        ...(input.actorRigDiagnostics ? { actorRigDiagnostics: input.actorRigDiagnostics.map((actor) => withFrameRef(actor, "hold")) } : {}),
      };
    });
  }
  if (run.uiLayoutAudit || run.runtime.uiLayoutAudit) {
    const attachRef = (list: readonly UiLayoutAuditIssue[]): UiLayoutAuditIssue[] =>
      list.map((item) => {
        if (item.viewport !== run.viewport || item.screenshotRef || item.tick === undefined) return item;
        const needsDom = item.code !== "CANVAS_BLACK_OR_FROZEN" && item.code !== "CANVAS_OVEREXPOSED";
        for (const kind of ["action", "playing"] as const) {
          if (run.frames[`${kind}FrameIncludesDom`] !== needsDom) continue;
          const frame = run.capturedFrames?.[kind];
          if (frame?.tick === item.tick) return { ...item, screenshotRef: frame.path };
        }
        return item;
      });
    if (run.uiLayoutFixHints?.length) {
      run.uiLayoutFixHints = attachRef(run.uiLayoutFixHints);
    }
    const bindReport = (report: UiLayoutAuditReport): UiLayoutAuditReport => ({
      ...report,
      ...(report.findings ? { findings: attachRef(report.findings) } : {}),
      ...(report.fixHints ? { fixHints: attachRef(report.fixHints) } : {}),
    });
    if (run.uiLayoutAudit) run.uiLayoutAudit = bindReport(run.uiLayoutAudit);
    if (run.runtime.uiLayoutAudit) {
      run.runtime = { ...run.runtime, uiLayoutAudit: bindReport(run.runtime.uiLayoutAudit) };
    }
  }
}

function craftTelemetry(runtime: RuntimeQualitySignal): VisualCraftTelemetry {
  const { lookPreset, postProcessActive, iblLoaded, heroAssetKind, foregroundBoxCityRatio, renderCapabilityTier, degraded } = runtime;
  return Object.fromEntries(Object.entries({
    lookPreset, postProcessActive, iblLoaded, heroAssetKind, foregroundBoxCityRatio, renderCapabilityTier, degraded,
  }).filter(([, value]) => value !== undefined));
}

function scoreVisualViewport(
  run: ViewportQuality | undefined, sample: VisualViewportEvidence, lookPreset: LookPresetId, policy?: SceneAuditPolicy,
  gameplayMode?: PlaytestProfile["gameplayMode"],
  cameraContext?: SceneAuditCameraContext,
): { scores: VisualAssessmentSubscores; issues: string[] } {
  const rt = sample.telemetry;
  const rawAudit = sample.sceneAudit ?? coerceSceneAuditReport(run?.runtime.sceneAudit);
  const boundGeometry = sceneAuditMatchesFrame(rawAudit, sample.viewportId, sample.action) ? rawAudit : undefined;
  const craft = checkVisualCraftTelemetry(lookPreset, rt, boundGeometry);
  const issues = [
    ...formatVisualCraftMissing(craft.missing, lookPreset),
    ...formatVisualCraftViolations(craft.violations, rt.lookPreset, lookPreset),
  ];
  const { playingPng, actionPng } = run?.frames ?? {};
  let contrast = 0, colors = 0, coverage = 0, motion = 0;
  let motionStats: ViewportFrameMotionStats | undefined;
  if (!run || !playingPng || !actionPng || !sample.playing || !sample.action ||
      sample.playing.sha256Hex !== sha256Hex(playingPng) || sample.action.sha256Hex !== sha256Hex(actionPng) ||
      sample.playing.tick !== run?.frames.playingTick || sample.action.tick !== run?.frames.actionTick ||
      sample.playing.tick >= sample.action.tick ||
      run.frames.playingViewport !== sample.viewportId || run.frames.actionViewport !== sample.viewportId) {
    issues.push("missing matching captured frame pair");
  } else {
    try {
      const [before, after] = decodeFramePair(playingPng, actionPng);
      const playing = analyzeVisualMetrics(before);
      const action = analyzeVisualMetrics(after);
      contrast = Math.min(playing.lumaStdDev, action.lumaStdDev);
      colors = Math.min(playing.distinctColorBins, action.distinctColorBins);
      coverage = Math.min(playing.nonBlackRatio, action.nonBlackRatio);
      motionStats = measureSampledMotionStats(before, after);
      motion = motionStats.meanDelta;
    } catch (err) {
      issues.push(String(err));
    }
  }
  // Frame measurements are reproducible proxies for readability, motion, and lighting.
  // When a live V2 scene probe is present, measured scene-graph & world-canvas contrast
  // strictly penalize shadowless worlds, unlit MeshBasicMaterial terrain, primitive spam,
  // untextured surfaces, clipped heroes, and bright-HUD contrast spoofing.
  const score = (observed: number, baseline: number) => Math.round(Math.min(100, VISUAL_CRAFT_POLICY.minimumScore * observed / baseline));
  const ratio = craft.foregroundBoxRatio;
  const colorScore = score(colors, 18);
  const subjectContrast = readableNocturnalSubjectContrast(policy, boundGeometry);
  const coverageScore = score(coverage, subjectContrast !== undefined ? 0.08 : 0.25);
  const contrastScore = subjectContrast !== undefined ? score(subjectContrast, 0.09) : score(contrast, 0.085);
  const visibleFocal = boundGeometry?.focalGeometry === "detailed" ||
    (boundGeometry?.focalGeometry === undefined && rt.heroAssetKind && rt.heroAssetKind !== "primitive-box");
  let heroSilhouette = visibleFocal ? coverageScore : 0;
  let worldComposition = ratio === undefined || ratio < 0 || ratio > 1 ? 0 : score(1 - ratio, 1 - VISUAL_CRAFT_POLICY.maxForegroundBoxRatio);
  let lightingMaterials = rt.postProcessActive && rt.iblLoaded ? contrastScore : 0;
  let artCohesion = craft.missing.length || craft.violations.length ? 0 : colorScore;
  let motionEffects = score(motion, 0.012);
  if (motionStats && isFocusedLocalizedInteraction({
    inputExercised: run?.frames.inputExercised,
    localizedInteractionVerified: run?.runtime.localizedInteractionVerified,
    gameplayMode,
    motionStats,
    minDistinctColorBins: colors,
  })) {
    motionEffects = Math.max(
      motionEffects,
      Math.min(
        score(motion, 0.0005),
        score(motionStats.changedPixelRatio, 0.002),
        score(motionStats.maxPixelDelta, 0.08),
      ),
    );
  }
  let gameplayReadability = Math.min(colorScore, coverageScore, contrastScore);

  if (rawAudit?.probeDetected) {
    const audit = normalizeSceneAuditViewportReport(rawAudit, lookPreset, policy, cameraContext);
    const measured = sceneAuditContrast(audit, policy);
    if (measured.spread !== undefined) {
      const nocturnal = policy?.lighting === "nocturnal";
      lightingMaterials = Math.min(lightingMaterials, score(measured.spread, nocturnal ? 0.09 : 0.3));
      gameplayReadability = Math.min(gameplayReadability, score(measured.spread, nocturnal ? 0.08 : 0.25));
      if (measured.spread < measured.blockingMin) {
        motionEffects = Math.min(motionEffects, 40);
      }
    }
    const byCode = new Map(audit.defects.map(defect => [defect.code, defect]));
    for (const defect of audit.defects) {
      if (defect.severity === "blocking") {
        issues.push(`${defect.code}: ${defect.message}`);
      }
    }
    if (byCode.has("SHADOWLESS_SUNLIT_WORLD")) {
      lightingMaterials = Math.min(lightingMaterials, 25);
      artCohesion = Math.min(artCohesion, 45);
    }
    if (byCode.get("UNLIT_WORLD_MATERIALS")?.severity === "blocking") {
      const unlitPenalty = Math.round(Math.max(audit.unlitOpaqueWorldTriangleRatio, audit.unlitOpaqueWorldMeshRatio) * 60);
      lightingMaterials = Math.min(lightingMaterials, Math.max(10, 45 - unlitPenalty));
      artCohesion = Math.min(artCohesion, 35);
    }
    if (byCode.get("PRIMITIVE_DRESSING_SPAM")?.severity === "blocking") {
      const excess = Math.max(0, audit.repeatedPrimitiveDressingInstances - 24);
      worldComposition = Math.min(worldComposition, Math.max(10, 40 - Math.round(excess * 0.15)));
      artCohesion = Math.min(artCohesion, 40);
    }
    const untextured = byCode.get("UNTEXTURED_WORLD_SURFACES");
    if (untextured) {
      if (untextured.severity === "blocking") {
        lightingMaterials = Math.min(lightingMaterials, 35);
        worldComposition = Math.min(worldComposition, 45);
        artCohesion = Math.min(artCohesion, 45);
      } else {
        lightingMaterials = Math.max(0, lightingMaterials - 15);
        worldComposition = Math.max(0, worldComposition - 10);
        artCohesion = Math.max(0, artCohesion - 10);
      }
    }
    const heroOff = byCode.get("HERO_FRAMING_OFF");
    if (heroOff) {
      if (heroOff.severity === "blocking") {
        heroSilhouette = Math.min(heroSilhouette, 25);
        gameplayReadability = Math.min(gameplayReadability, 35);
      } else {
        heroSilhouette = Math.min(heroSilhouette, 60);
        gameplayReadability = Math.max(0, gameplayReadability - 15);
      }
    }
    const lowContrast = byCode.get("LOW_WORLD_CONTRAST");
    if (lowContrast) {
      if (lowContrast.severity === "blocking") {
        lightingMaterials = Math.min(lightingMaterials, 20);
        gameplayReadability = Math.min(gameplayReadability, 20);
      } else {
        lightingMaterials = Math.min(lightingMaterials, 60);
        gameplayReadability = Math.min(gameplayReadability, 60);
      }
    }
    const offBriefKit = audit.defects.filter(d => d.code === "OFF_BRIEF_THEME_KIT");
    if (offBriefKit.length > 0) {
      if (offBriefKit.some(d => d.severity === "blocking")) {
        worldComposition = Math.min(worldComposition, 30);
        artCohesion = Math.min(artCohesion, 25);
      } else {
        worldComposition = Math.max(0, worldComposition - 12);
        artCohesion = Math.max(0, artCohesion - 12);
      }
    }
    const cohesionDefects = audit.defects.filter(d => d.code === "HERO_OR_FLEET_COHESION");
    if (cohesionDefects.length > 0) {
      if (cohesionDefects.some(d => d.severity === "blocking")) {
        heroSilhouette = Math.min(heroSilhouette, 30);
        artCohesion = Math.min(artCohesion, 35);
      }
      if (cohesionDefects.some(d => d.severity === "warning")) {
        artCohesion = Math.max(0, artCohesion - 12);
      }
    }
    const occlusionDefect = byCode.get("HERO_OCCLUDED");
    if (occlusionDefect) {
      if (occlusionDefect.severity === "blocking") {
        heroSilhouette = Math.min(heroSilhouette, 20);
        gameplayReadability = Math.min(gameplayReadability, 25);
      } else {
        heroSilhouette = Math.min(heroSilhouette, 55);
        gameplayReadability = Math.max(0, gameplayReadability - 15);
      }
    }
    if (byCode.has("HERO_SAFE_AREA_CLIPPED")) {
      heroSilhouette = Math.min(heroSilhouette, 30);
      gameplayReadability = Math.min(gameplayReadability, 30);
    }
  }

  return { issues, scores: {
    heroSilhouette,
    worldComposition,
    lightingMaterials,
    artCohesion,
    motionEffects,
    gameplayReadability,
  } };
}

/** Host-only rubric shared by the Electron and Playwright runners. */
export function assessVisualCraft(
  profile: PlaytestProfile,
  quality: QualityAssessment,
  runs: readonly ViewportQuality[],
  options?: { readonly visualReviewEvidence?: VisualReviewEvidenceManifest },
): VisualAssessment | undefined {
  const lookPreset = profile.lookPreset;
  const policy = profile.sceneAuditPolicy;
  const cameraContext = sceneAuditCameraContextForProfile(profile);
  const visualGateMode: VisualGateMode = profile.visualGateMode ?? "legacy-proxy";

  if (visualGateMode === "visual-review-v2") {
    const viewportEvidence: VisualViewportEvidence[] = [];
    const blockingIssues: string[] = [];
    const detectedSceneAudits: SceneAuditViewportReport[] = [];

    for (const check of quality.checks) {
      if (
        check.required &&
        !check.passed &&
        (check.id === "visual_scene_craft_audit" || check.id === "runtime_backend_verified" || check.id === "visual_craft_pipeline")
      ) {
        blockingIssues.push(`${check.name}: ${check.detail}`);
      }
    }

    for (const vp of profile.viewports) {
      const run = runs.find((entry) => entry.viewport === vp.id);
      const audit = coerceSceneAuditReport(run?.runtime.sceneAudit);
      const normalizedSceneAudit =
        audit?.probeDetected && audit.viewportId === vp.id
          ? normalizeSceneAuditViewportReport(audit, lookPreset, policy, cameraContext, {
              mode: "visual-review-v2",
            })
          : undefined;
      if (normalizedSceneAudit) {
        detectedSceneAudits.push(normalizedSceneAudit);
        for (const defect of normalizedSceneAudit.defects) {
          if (defect.severity === "blocking") {
            blockingIssues.push(`${vp.id}: ${defect.code}: ${defect.message}`);
          }
        }
      }
      viewportEvidence.push({
        viewportId: vp.id,
        telemetry: run ? craftTelemetry(run.runtime) : {},
        ...run?.capturedFrames,
        ...(normalizedSceneAudit ? { sceneAudit: normalizedSceneAudit } : {}),
      });
    }

    const uiCraftReport = assessUiCraftEvidence(profile, quality.artifactDigestHex, runs);
    const sceneAuditSummary =
      detectedSceneAudits.length > 0
        ? summarizeSceneAudits(detectedSceneAudits, lookPreset, policy, cameraContext, {
            mode: "visual-review-v2",
          })
        : undefined;

    if (profile.uiCraftProfile === "fighting-ui-v1" && uiCraftReport?.verdict === "fix_first") {
      const notice = uiCraftReport.noticeZh ?? "游戏界面待调整";
      const detail = uiCraftReport.findings
        .filter((f) => f.severity === "blocking")
        .slice(0, 3)
        .map((f) => `${f.code}(${f.target})`)
        .join(", ");
      blockingIssues.push(detail ? `${notice}: ${detail}` : `${notice}: uiCraft evidence missing or failed`);
    }

    const hasCapturedFrames = Boolean(
      options?.visualReviewEvidence?.frames.length ||
        viewportEvidence.some((sample) => Boolean(sample.playing || sample.action)),
    );
    const visualDeliveryStatus: VisualReviewStatus = hasCapturedFrames
      ? "pending_visual_review"
      : "not_captured";
    const verdict: VisualAssessment["verdict"] = blockingIssues.length > 0 ? "fix_first" : "needs_polish";

    return {
      schemaVersion: 1,
      artifactDigestHex: quality.artifactDigestHex,
      rubricVersion: "visual-review-v2",
      score0to100: 0,
      threshold0to100: VISUAL_CRAFT_POLICY.minimumScore,
      subscores: {
        heroSilhouette: 0,
        worldComposition: 0,
        lightingMaterials: 0,
        artCohesion: 0,
        motionEffects: 0,
        gameplayReadability: 0,
      },
      blockingIssues,
      viewportEvidence,
      ...(sceneAuditSummary ? { sceneAudit: sceneAuditSummary } : {}),
      ...(uiCraftReport ? { uiCraft: uiCraftReport } : {}),
      visualGateMode: "visual-review-v2",
      visualDeliveryStatus,
      ...(options?.visualReviewEvidence ? { visualReviewEvidence: options.visualReviewEvidence } : {}),
      verdict,
      createdAt: quality.createdAt,
    };
  }

  if (!lookPreset || !requiresVisualCraft(profile)) return undefined;
  const viewportEvidence: VisualViewportEvidence[] = [];
  const subscores: VisualAssessmentSubscores = {
    heroSilhouette: 100, worldComposition: 100, lightingMaterials: 100,
    artCohesion: 100, motionEffects: 100, gameplayReadability: 100,
  };
  const blockingIssues = quality.checks.filter(check => check.required && !check.passed &&
    ["visual_non_graybox_variance", "visual_craft_pipeline", "visual_scene_craft_audit", "runtime_backend_verified"].includes(check.id))
    .map(check => check.name + ": " + check.detail);
  const detectedSceneAudits: SceneAuditViewportReport[] = [];
  for (const vp of profile.viewports) {
    const run = runs.find(entry => entry.viewport === vp.id);
    const audit = coerceSceneAuditReport(run?.runtime.sceneAudit);
    const sceneVpId = vp.id;
    const normalizedSceneAudit = audit?.probeDetected && audit.viewportId === sceneVpId
      ? normalizeSceneAuditViewportReport(audit, lookPreset, policy, cameraContext)
      : undefined;
    if (normalizedSceneAudit) detectedSceneAudits.push(normalizedSceneAudit);
    const sample: VisualViewportEvidence = {
      viewportId: vp.id,
      telemetry: run ? craftTelemetry(run.runtime) : {},
      ...run?.capturedFrames,
      ...(normalizedSceneAudit ? { sceneAudit: normalizedSceneAudit } : {}),
    };
    viewportEvidence.push(sample);
    const { scores, issues } = scoreVisualViewport(run, sample, lookPreset, policy, profile.gameplayMode, cameraContext);
    for (const key of Object.keys(scores) as (keyof VisualAssessmentSubscores)[]) {
      subscores[key] = Math.min(subscores[key], scores[key]);
    }
    blockingIssues.push(...issues.map(issue => vp.id + ": " + issue));
  }
  if (!viewportEvidence.length) blockingIssues.push("No required visual assessment viewports");
  const uiCraftReport = assessUiCraftEvidence(profile, quality.artifactDigestHex, runs);
  if (uiCraftReport?.findings.some((f) => f.code === "IN_GAME_SAAS_CARD_SLOP")) {
    subscores.artCohesion = Math.max(0, subscores.artCohesion - 20);
  }
  const score0to100 = viewportEvidence.length
    ? Math.round(Object.values(subscores).reduce((total, value) => total + value, 0) / Object.keys(subscores).length)
    : 0;
  const threshold0to100 = VISUAL_CRAFT_POLICY.minimumScore;
  const sceneAuditSummary = detectedSceneAudits.length > 0
    ? summarizeSceneAudits(detectedSceneAudits, lookPreset, policy, cameraContext)
    : undefined;

  let verdict: VisualAssessment["verdict"] = blockingIssues.length
    ? "rejected"
    : score0to100 < threshold0to100
      ? "needs_polish"
      : "ship";
  if (profile.uiCraftProfile === "fighting-ui-v1" && uiCraftReport?.verdict === "fix_first") {
    const notice = uiCraftReport.noticeZh ?? "游戏界面待调整";
    const detail = uiCraftReport.findings
      .filter((f) => f.severity === "blocking")
      .slice(0, 3)
      .map((f) => `${f.code}(${f.target})`)
      .join(", ");
    blockingIssues.push(detail ? `${notice}: ${detail}` : `${notice}: uiCraft evidence missing or failed`);
    if (verdict !== "rejected") verdict = "fix_first";
  }

  return {
    schemaVersion: 1,
    artifactDigestHex: quality.artifactDigestHex,
    rubricVersion: profile.sceneAuditPolicy || sceneAuditSummary ? VISUAL_CRAFT_POLICY.sceneAuditRubricVersion : VISUAL_CRAFT_POLICY.rubricVersion,
    score0to100, threshold0to100, subscores, blockingIssues, viewportEvidence,
    ...(sceneAuditSummary ? { sceneAudit: sceneAuditSummary } : {}),
    ...(uiCraftReport ? { uiCraft: uiCraftReport } : {}),
    verdict,
    createdAt: quality.createdAt,
  };
}

export function assessUiCraftEvidence(profile: PlaytestProfile, artifactDigestHex: string, runs: readonly ViewportQuality[]): UiCraftReport | undefined {
  const viewports = runs.flatMap((run) => run.uiCraftViewports ?? (run.uiCraftViewport ? [run.uiCraftViewport] : []));
  if (!profile.uiCraftProfile && viewports.length === 0) return undefined;
  return evaluateUiCraftAudit({
    profile: profile.uiCraftProfile ?? "advisory", artifactDigestHex, viewports,
    requiredViewports: profile.viewports.map((vp) => vp.id),
  });
}

function profileTemplate(profile: PlaytestProfile) {
  if (profile.engineId === "three-3d" && findThreeRuntimeArchetype(profile.archetypeId)) return undefined;
  return CANONICAL_TEMPLATE_CATALOG.find(t => t.engineId === profile.engineId &&
    (profile.skeletonId ? t.skeletonId === profile.skeletonId : t.defaultSceneId === profile.defaultSceneId));
}

export function assessViewportQuality(digest: string, suite: string, profile: PlaytestProfile,
  environments: RuntimeEnvironmentInfo[], runs: ViewportQuality[],
  gameplay: boolean | { complete: boolean; failed: ReadonlySet<ViewportId>; interrupted: ReadonlySet<ViewportId> },
): QualityAssessment {
  const template = profileTemplate(profile);
  const runtimeArchetype = profile.engineId === "three-3d" ? findThreeRuntimeArchetype(profile.archetypeId) : undefined;
  const customFallbackArchetype =
    profile.engineId === "three-3d"
      ? "custom-3d-runtime"
      : profile.engineId === "phaser-2d" || profile.engineId === "godot-4"
        ? profile.archetypeId === "custom-3d-runtime" || profile.archetypeId === "custom-2d-runtime"
          ? profile.archetypeId
          : "custom-2d-runtime"
        : "unknown";
  const contract: QualityContract = {
    archetypeId: runtimeArchetype?.archetypeId ?? template?.archetypeId ?? customFallbackArchetype,
    ...(template ? { skeletonId: template.skeletonId } : {}),
    ...(profile.lookPreset ? { lookPreset: profile.lookPreset } : {}),
    ...(profile.visualGateMode ? { visualGateMode: profile.visualGateMode } : {}),
    ...(profile.sceneAuditPolicy ? { sceneAuditPolicy: profile.sceneAuditPolicy } : {}),
    ...sceneAuditCameraContextForProfile(profile),
    ...(profile.gameplayMode ? { gameplayMode: profile.gameplayMode } : {}),
    ...(profile.requiresAnimatedRig ? { requiresAnimatedRig: true } : {}),
    ...(profile.requiresSurfaceTrails !== undefined ? { requiresSurfaceTrails: profile.requiresSurfaceTrails } : {}),
    ...(profile.actorContact ? { actorContact: profile.actorContact } : {}),
    ...(profile.requireHardware3D !== undefined ? { requireHardwareBackend: profile.requireHardware3D } : {}),
    ...(profile.requireAudioResponse !== undefined ? { requireAudioResponse: profile.requireAudioResponse } : {}),
  };
  const viewportRuns = profile.viewports.flatMap(vp => {
    const run = runs.find(r => r.viewport === vp.id);
    return run ? [run.runtime] : [];
  });
  const requirements = resolveQualityRequirements(contract, viewportRuns);
  const assessments = profile.viewports.map(vp => {
    const run = runs.find(r => r.viewport === vp.id), env = environments.find(e => e.viewportId === vp.id);
    // A session-level error blocks certification, but cannot implicate every device.
    const gameplayVerified = typeof gameplay === "boolean" ? gameplay : !gameplay.failed.has(vp.id);
    const a = evaluateQuality({ ...contract, artifactDigestHex: digest, suiteVersion: suite, gameplayVerified,
      frames: run?.frames.playingViewport === vp.id && run.frames.actionViewport === vp.id ? run.frames : {},
      runtime: { degraded: false, ...run?.runtime,
        ...(run?.uiLayoutAudit ? { uiLayoutAudit: run.uiLayoutAudit } : {}),
        rendererBackend: env?.gameplayCanvasBackend ?? "unknown",
        renderMode: env?.renderMode ?? "unknown",
        gpuRenderer: env?.gpuRenderer ?? env?.gpuBackend ?? "unknown" },
    }, requirements);
    if (typeof gameplay !== "boolean" && gameplay.interrupted.has(vp.id)) {
      // Keep the check inventory and fail closed. The navigation assertion already
      // owns the cause. Do not turn absent measurements into game defects.
      return {
        ...a, tier: "unverified" as const, score0to10: 0, rejectionReasons: [],
        checks: a.checks.map(c => ({ ...c, passed: false, score: 0, detail: vp.id + ": Not measured (navigation failed)" })),
      };
    }
    return { ...a, rejectionReasons: a.rejectionReasons.map(reason => vp.id + ": " + reason) };
  });
  if (!assessments.length) {
    return evaluateQuality({ ...contract, artifactDigestHex: digest, suiteVersion: suite, gameplayVerified: false,
      frames: {}, runtime: { rendererBackend: "unknown", degraded: false } }, requirements);
  }
  const order: QualityTier[] = ["unverified", "graybox_rejected", "playable_needs_polish", "deliverable"];
  assessments.sort((a,b) => order.indexOf(a.tier) - order.indexOf(b.tier) || a.score0to10-b.score0to10);
  const worst = assessments[0]!;
  const checks = worst.checks.map(check => {
    const samples = assessments.map(a => a.checks.find(c => c.id === check.id)!);
    const passed = samples.every(c => c.passed);
    const required = passed ? samples.every(c => c.required) : samples.some(c => c.required);
    return { ...check, required, passed, score: Math.min(...samples.map(c => c.score)),
      detail: samples.map(c => c.detail).join(" | ") };
  });
  const required = checks.filter(c => c.required);
  const score0to10 = required.length > 0
    ? Number((10 * required.reduce((sum,c) => sum + c.score, 0) / required.length).toFixed(2))
    : 0;
  // Evidence hints must reference an actual runner environment. Keep the
  // measured landscape geometry and explicit orientation in the repair hint.
  const supplemental = runs.some(run => run.viewport === "mobile" && run.landscapeSafeArea?.length);
  const combinedHints = rankAndCapUiLayoutFixHints(assessments.flatMap((a) => a.uiLayoutFixHints ?? []))
    .map(h => supplemental && h.viewport === "mobile-landscape" && h.code === "SAFE_AREA_VIOLATION"
      ? { ...h, viewport: "mobile" as const } : h);
  return {
    ...worst,
    ...(typeof gameplay !== "boolean" && !gameplay.complete ? { tier: "unverified" as const } : {}),
    checks,
    // Re-scoring merged checks must not erase a device's craft ceiling.
    score0to10: Math.min(score0to10, ...assessments.map(a => a.score0to10)),
    rejectionReasons: assessments.flatMap(a => a.rejectionReasons),
    ...(combinedHints.length > 0 ? { uiLayoutFixHints: combinedHints, uiLayoutRepairGuidance: UI_LAYOUT_REPAIR_GUARDRAIL } : {}),
  };
}

type ProbeValue = number | boolean;
interface Trial {
  seed: number;
  patch: Record<string, ProbeValue>;
  ticks: number;
  boostTicks: number;
  metric: string;
}

// Serialized into both browser backends. Only use values passed as arguments and the public game hook.
function runControlTrial(trial: Trial) {
  const hook = (globalThis as unknown as { __PRESSMAKE__?: {
    applyConfigPatch?: (values: Trial["patch"]) => unknown;
    restart?: (seed: number, play: boolean) => GameSnapshot;
    step?: (ticks: number, input: Record<string,boolean>) => GameSnapshot;
  } }).__PRESSMAKE__;
  if (!hook?.applyConfigPatch || !hook.step || !hook.restart) return null;
  hook.applyConfigPatch(trial.patch);
  const start = hook.restart(trial.seed, true);
  const inputs = { right: true, throttle: true, boost: false };
  let state = hook.step(trial.ticks, inputs);
  if (trial.boostTicks) state = hook.step(trial.boostTicks, { ...inputs, boost: true });
  if (state.phase !== "playing" || state.seed !== trial.seed || state.tick !== start.tick + trial.ticks + trial.boostTicks) return null;
  return state.metrics[trial.metric];
}

type QualitySample = VehicleWheelFrame;

// Audio peaks can change between simulation ticks and while the compositor captures a screenshot.
function recordQualityWindow(readWheels?: () => VehicleWheelFrame["mountedWheels"]) {
  const page = globalThis as unknown as {
    __PRESSMAKE__?: { getSnapshot?: () => GameSnapshot };
    __pmStopQualityWindow?: () => QualitySample[];
  };
  const samples: QualitySample[] = [];
  const sample = (frameMs: number) => {
    const state = page.__PRESSMAKE__?.getSnapshot?.();
    if (state?.phase === "playing" && samples.length < 240) {
      const { phase, tick, seed, sceneId, metrics } = state;
      const point: QualitySample = { phase, tick, seed, sceneId, metrics: { ...metrics } };
      if (readWheels) {
        try {
          const rigs = readWheels();
          if (rigs?.length) {
            point.mountedWheels = rigs;
            point.frameMs = frameMs;
            if (state.elapsedSec !== undefined) point.elapsedSec = state.elapsedSec;
          }
        } catch { /* Optional rig inspection must not interrupt the quality recorder. */ }
      }
      samples.push(point);
    }
    request = requestAnimationFrame(sample);
  };
  let request = requestAnimationFrame(sample);
  page.__pmStopQualityWindow = () => {
    cancelAnimationFrame(request);
    delete page.__pmStopQualityWindow;
    return samples;
  };
}

function summarizeQualityWindow(
  playing: GameSnapshot, lastPlaying: GameSnapshot, samples: readonly QualitySample[], expectedLookPreset?: LookPresetId,
): RuntimeQualitySignal {
  const start = playing.metrics;
  const metrics = lastPlaying.metrics;
  const window = samples
    .filter(s => s.phase === "playing" && s.tick >= playing.tick && s.seed === playing.seed && s.sceneId === playing.sceneId)
    .map(s => s.metrics);
  const peakChanges = window.flatMap(sample => [
    sample.audioPeakDelta,
    finite(sample.audioOutputPeak) && finite(start.audioOutputPeak)
      ? Math.abs(sample.audioOutputPeak - start.audioOutputPeak)
      : undefined,
  ]).filter(finite);
  const cueCounts = finite(start.audioCueCount)
    ? window.map(s => s.audioCueCount).filter(finite).map(count => count - Number(start.audioCueCount))
    : [];
  const footSlips = [start, ...window].filter(sample => sample.grounded !== false).map(s => s.footSlipMeters).filter(finite);
  const attachments = [start, ...window].map(s => s.attachmentErrorMeters).filter(finite);
  const worstResidual = (errors: number[]) => Math.min(...errors) < 0 ? Math.min(...errors) : Math.max(...errors);
  const timeline = [start, ...window, metrics];
  // All observed playing snapshots must support the craft claims. A later healthy
  // frame cannot erase a missing or degraded sample from the capture window.
  const windowFlag = (key: string) => {
    const values = timeline.map(sample => sample[key]);
    return values.includes(false) ? false : values.every(value => value === true) ? true : undefined;
  };
  const windowString = (key: string, accept: (value: string) => boolean) => {
    const values = timeline.map(sample => sample[key]);
    const violation = values.find(value => typeof value === "string" && value.trim() && !accept(value));
    if (typeof violation === "string") return violation;
    return values.every(value => typeof value === "string" && value.trim()) ? values[0] as string : undefined;
  };
  const postProcessActive = windowFlag("postProcessActive");
  const iblLoaded = windowFlag("iblLoaded");
  const lookPreset = windowString("lookPreset", value => value === expectedLookPreset);
  const heroAssetKind = windowString("heroAssetKind", value =>
    !checkVisualCraftTelemetry("", { heroAssetKind: value }).violations.length);
  const renderCapabilityTier = windowString("renderCapabilityTier", value =>
    !checkVisualCraftTelemetry("", { renderCapabilityTier: value }).violations.length);
  const boxRatios = timeline.map(sample => sample.foregroundBoxCityRatio);
  const badRatio = boxRatios.find(value => finite(value) && (value < 0 || value > 1));
  const foregroundBoxCityRatio = finite(badRatio) ? badRatio : boxRatios.every(finite) ? Math.max(...boxRatios) : undefined;
  return {
    rendererBackend: String(metrics.renderer ?? metrics.rendererBackend ?? "unknown"),
    degraded: timeline.some(s => s.degraded === true || s.degraded === 1),
    ...(finite(metrics.activeBoneCount) ? { activeBoneCount: metrics.activeBoneCount } : {}),
    ...(finite(metrics.animatedBoneDelta) ? { animatedBoneDelta: metrics.animatedBoneDelta } : {}),
    ...(finite(metrics.surfaceTrailPoints) ? { surfaceTrailPoints: metrics.surfaceTrailPoints } : {}),
    ...(finite(metrics.contactEventsCount) ? { contactEventsCount: metrics.contactEventsCount } : {}),
    ...(footSlips.length ? { footSlipMeters: worstResidual(footSlips) } : {}),
    ...(attachments.length ? { attachmentErrorMeters: worstResidual(attachments) } : {}),
    ...(typeof metrics.audioMuted === "boolean" ? { audioMuted: metrics.audioMuted } : {}),
    ...(typeof metrics.audioMode === "string" &&
      (metrics.audioMode === "required" || metrics.audioMode === "silent" || metrics.audioMode === "none" || metrics.audioMode === "no-audio")
      ? { audioMode: metrics.audioMode }
      : {}),
    ...(typeof metrics.silentGame === "boolean" ? { silentGame: metrics.silentGame } : {}),
    ...(typeof metrics.hasAudioTrack === "boolean" ? { hasAudioTrack: metrics.hasAudioTrack } : {}),
    ...(finite(metrics.audioTrackCount) ? { audioTrackCount: metrics.audioTrackCount } : {}),
    ...(typeof metrics.audioUnlocked === "boolean" ? { audioUnlocked: metrics.audioUnlocked } : {}),
    ...(typeof metrics.audioContextState === "string" ? { audioContextState: metrics.audioContextState } : {}),
    ...(cueCounts.length ? { audioCueCount: Math.max(0, ...cueCounts) } : {}),
    ...(peakChanges.length ? { audioPeakDelta: Math.max(0, ...peakChanges) } : {}),
    ...(postProcessActive !== undefined ? { postProcessActive } : {}),
    ...(iblLoaded !== undefined ? { iblLoaded } : {}),
    ...(lookPreset !== undefined ? { lookPreset } : {}),
    ...(foregroundBoxCityRatio !== undefined ? { foregroundBoxCityRatio } : {}),
    ...(renderCapabilityTier !== undefined ? { renderCapabilityTier } : {}),
    ...(heroAssetKind !== undefined ? { heroAssetKind } : {}),
  };
}

type LandscapeSafeAreaSample = Required<Pick<UiLayoutAuditReport, "safeRectCss" | "safeAreaInsets" | "safeAreaViolations" | "findings">>;

function landscapeAuditPlan(options: Parameters<typeof collectViewportQuality>[0]) {
  const { viewport, profile } = options;
  const preset = profile.viewports.find(vp => vp.id === viewport);
  const landscape = MOBILE_LANDSCAPE_VIEWPORT_PRESET;
  if (viewport === "desktop" || !preset?.isMobile || !preset.hasTouch || options.hasTouch === false ||
      (viewport === landscape.id && options.injectedSafeAreaInsets) ||
      profile.mobileControlProfile?.orientation ||
      (viewport === "mobile" && profile.viewports.some(vp => vp.id === landscape.id))) return undefined;

  // Equal left and right values alone would let a right-aligned control
  // incorrectly using only the left env() pass on both rotations.
  const both = UI_LAYOUT_AUDIT_DEFAULTS.iphoneLandscapeSafeAreaInsets;
  const insets = [...(viewport === "mobile" ? [both] : []), { ...both, left: 0 }, { ...both, right: 0 }];
  return { width: landscape.width, height: landscape.height, insets, current: viewport === landscape.id };
}

function evaluateLandscapeSafeArea(
  snapshot: unknown, plan: ReturnType<typeof landscapeAuditPlan>, artifactDigestHex?: string,
): LandscapeSafeAreaSample[] {
  const raw = (snapshot as { landscape?: unknown } | null)?.landscape;
  if (!plan || !Array.isArray(raw)) return [];
  return plan.insets.flatMap((injectedSafeAreaInsets, i) => {
    const audit = evaluateUiLayoutAudit(raw[i], {
      viewport: "mobile-landscape", hasTouch: true, injectedSafeAreaInsets,
      ...(artifactDigestHex ? { artifactDigestHex } : {}),
    });
    if (!audit?.probeDetected || !audit.safeRectCss || !audit.safeAreaInsets ||
        audit.visualViewport?.width !== plan.width || audit.visualViewport.height !== plan.height) return [];
    return [{
      safeRectCss: audit.safeRectCss, safeAreaInsets: audit.safeAreaInsets,
      safeAreaViolations: audit.safeAreaViolations ?? [],
      findings: (audit.findings ?? []).filter(f => f.code === "SAFE_AREA_VIOLATION"),
    }];
  });
}

function withLandscapeSafeArea(audit: UiLayoutAuditReport, samples: readonly LandscapeSafeAreaSample[]): UiLayoutAuditReport {
  const extra = samples.flatMap(sample => sample.findings.filter(f => f.severity === "blocking"));
  if (!extra.length) return audit;
  const findings = [...(audit.findings ?? [])];
  const issues = [...audit.issues];
  for (const item of extra) {
    if (findings.some(f => f.viewport === item.viewport && f.code === item.code && f.target === item.target && f.severity === item.severity)) continue;
    findings.push(item);
    issues.push(`[mobile-landscape] [${item.code}] ${item.hint}`);
  }
  return {
    ...audit, issues, findings, passed: false, fixHints: rankAndCapUiLayoutFixHints(findings),
    ...(audit.dimensions ? { dimensions: { ...audit.dimensions, safeArea: "failed" } } : {}),
  };
}

/** Captures both gameplay frames, audio changes, pure-canvas credibility, UI layout audit, and paired tuning trials in one live page. */
export async function collectViewportQuality(options: {
  viewport: ViewportId; profile: PlaytestProfile; seed: number;
  hasTouch?: boolean;
  artifactDigestHex?: string;
  injectedSafeAreaInsets?: SafeAreaInsets;
  gameplayTouchProbe?: InputDeliveryBoundary["nativeTouch"];
  gestureProbeEvidence?: import("@pressmake/protocol").MobileGestureProbeEvidence;
  verifiedCombatInput?: boolean;
  cardCapture?: ReturnType<typeof createCardCapture>;
  screenshotRef?: string;
  evaluate: (script: string) => Promise<unknown>;
  capture: (label: "playing" | "action") => Promise<Buffer | undefined>;
  /** A just-captured viewport frame from the same runner after a verified restart. */
  restartFrame?: { png: Buffer; before: GameSnapshot; snapshot: GameSnapshot };
  observeGameplayCanvas?: () => Promise<void>;
  withGameplayInput?: (observe: () => Promise<void>) => Promise<void>;
  replayRepresentativeAction?: (probe: ExperienceProbe) => Promise<void>;
  startGameplay?: () => Promise<void>;
  representativeAudio?: import("./representative-audio.js").RepresentativeAudio | undefined;
  signal?: AbortSignal;
}): Promise<ViewportQuality> {
  const { viewport, evaluate, capture, profile } = options;
  const cards = profile.uiCraftProfile === "fighting-ui-v1" ? undefined :
    options.cardCapture ?? createCardCapture(viewport, options.seed, options.artifactDigestHex, options.signal);
  const sampleCards = () => cards?.sample({ evaluate, capture: () => capture("action"), includeControls: profile.uiCraftProfile === "advisory" });
  const cardEvidence = () => cards?.viewports.length ? { uiCraftViewports: cards.viewports, uiCraftFrames: cards.frames } : {};
  const frames: GameplayFrames = { playingViewport: viewport, actionViewport: viewport };
  const runtime: { -readonly [K in keyof RuntimeQualitySignal]: RuntimeQualitySignal[K] } = { rendererBackend: "unknown", degraded: false };
  const template = profileTemplate(profile);
  const isCustom3D = !template && profile.engineId === "three-3d";
  const isCustom2DOrGodot = !template && (profile.engineId === "phaser-2d" || profile.engineId === "godot-4");
  if (!template && !isCustom3D && !isCustom2DOrGodot) return { viewport, frames, runtime };
  const hook = "window.__PRESSMAKE__";
  const read = () => readWithin({
    signal: options.signal,
    readSnapshot: async () => GameSnapshotSchema.safeParse(await evaluate(hook + "?.getSnapshot?.()")).data,
  }, profile.bootTimeoutMs ?? 5000);
  const tuningTemplate = template?.archetypeId === "slope-glide-3d" ? template : undefined;
  const probe = profile.experienceProbe;
  const v2 = profile.visualGateMode === "visual-review-v2";
  // Run the declared input in the quality window itself. Ambient motion (including
  // a countdown after restart) says nothing about which action was exercised.
  const representative = probe ? options.replayRepresentativeAction : undefined;
  const replay = tuningTemplate && !representative;
  const recordReplayFailure = (action: string, err: unknown): never => {
    if (options.signal?.aborted || (err as Error)?.name === "AbortError") throw err;
    if (!options.verifiedCombatInput) frames.representativeActionFailed = true;
    runtime.replayFailure = { viewportId: viewport, action, error: String(err) };
    throw err;
  };
  const seed = JSON.stringify(options.seed);
  const inputs = { right: true, throttle: true };
  const step = (ticks: number, boost: boolean) => hook + ".step?.(" + ticks + "," + JSON.stringify({ ...inputs, boost }) + ")";
  const reset = hook + ".restart?.(" + seed + ",true);";
  const waitFrame = () => evaluate("new Promise(resolve => setTimeout(resolve, 16))");
  const pureCanvasSamples: (CanvasCredibilitySample | null)[] = [];
  let canvasRun: Pick<GameSnapshot, "seed" | "sceneId"> | undefined;
  let rawUiAuditSnapshot: unknown = null;
  let uiLayoutAudit: UiLayoutAuditReport | undefined;
  let landscapeSafeArea: LandscapeSafeAreaSample[] = [];
  let uiLayoutFixHints: UiLayoutAuditIssue[] = [];
  const effectiveInjectedSafeArea =
    options.injectedSafeAreaInsets ??
    (profile.mobileControlProfile || viewport === "mobile-landscape" ? defaultSafeAreaInsetsForViewport(viewport) : undefined);
  const pushCanvasSample = (sample: CanvasCredibilitySample | undefined) => {
    if (!sample) return;
    if (pureCanvasSamples.length < 8) pureCanvasSamples.push(sample);
  };
  const samplePureCanvasDom = async (inputExercised = false) => {
    // A second read of the same cleared draw would mix sources and cannot
    // provide another independent sample.
    if (pureCanvasSamples.length >= 6 || pureCanvasSamples.at(-1)?.clearedSurface) return;
    const rawSample = await evaluate(IN_PAGE_SAMPLE_PURE_CANVAS_FN).catch(err => {
      if (options.signal?.aborted || (err as Error).name === "AbortError") throw err;
      return null;
    });
    const parsed = parsePureCanvasSample(rawSample);
    if (parsed) {
      pushCanvasSample({ ...parsed, inputExercised });
    } else if (pureCanvasSamples.at(-1)?.source === "canvas-readback") {
      pureCanvasSamples.push(null);
    }
  };
  // Keep the two independent draw-bound observations even if the visible
  // screenshots fall back to the page (which also contains the DOM HUD).
  const erased: { surface: number; tick: number; timestampMs: number; png: Buffer; signature: string }[] = [];
  let blackTick: number | undefined;
  const captureAuditFrame = async (includeAudit: boolean, triggerStep?: string, inputExercised = false, confirmSurface?: number) => {
    if (profile.engineId !== "three-3d") return undefined;
    const captureCall = "window.__pmCaptureGameplayAuditFrame?.(" +
      (includeAudit ? "() => " + IN_PAGE_RUN_SCENE_AUDIT_FN : "") + ") ?? null";
    const script = triggerStep
      ? "(() => { const p = " + captureCall + "; " + triggerStep + "; return (p && typeof p.then === 'function') ? p : (" + captureCall + "); })()"
      : captureCall;
    const atom = await evaluate(script) as {
      phase?: unknown; tick?: number; seed?: unknown; sceneId?: unknown; png?: string; audit?: unknown; timestampMs?: number;
      clearedSurface?: number;
    } | null | undefined;
    if (atom?.phase !== "playing" || atom.seed !== canvasRun?.seed || atom.sceneId !== canvasRun?.sceneId ||
        !Number.isSafeInteger(atom.tick) || typeof atom.png !== "string" ||
        !atom.png.startsWith("data:image/png;base64,")) {
      if (pureCanvasSamples.at(-1)?.source === "audit-frame") pureCanvasSamples.push(null);
      return undefined;
    }
    const png = Buffer.from(atom.png.slice("data:image/png;base64,".length), "base64");
    // Record pure-canvas credibility even when the rendered WebGL buffer is opaque all-black so
    // a bright DOM HUD fallback screenshot can never mask a dead black WebGL canvas.
    try {
      const pureSample = analyzePureCanvasFrame(png, {
        phase: "playing",
        tick: atom.tick!,
        ...(canvasRun ? { seed: canvasRun.seed, sceneId: canvasRun.sceneId } : {}),
        source: "audit-frame",
        inputExercised,
      });
      if (pureSample.opaqueBlack) blackTick ??= atom.tick;
      const surface = v2 && representative && pureSample.opaqueBlack && Number.isSafeInteger(atom.clearedSurface) &&
        Number.isFinite(atom.timestampMs) ? atom.clearedSurface : undefined;
      if (confirmSurface !== undefined && surface !== confirmSurface) return;
      if (surface && pureSample.pixelSignature) {
        erased.push({ surface, tick: atom.tick!, timestampMs: Math.round(atom.timestampMs!), png, signature: pureSample.pixelSignature });
        pushCanvasSample({ ...pureSample, clearedSurface: surface });
        return undefined;
      } else {
        pushCanvasSample(pureSample);
      }
    } catch {
      // Ignore malformed PNG here; analyzePngVisualMetrics below handles decoding failures.
    }
    // A transparent/cleared buffer is not part of the visible gameplay. Apart from rejecting
    // it, do not substitute screenshots from a second render or a different simulation tick.
    const metrics = analyzePngVisualMetrics(png);
    if (metrics.nonBlackRatio === 0) return undefined;
    return { ...atom, tick: atom.tick!, png };
  };
  try {
    await sampleCards();
    if (replay) await evaluate(hook + ".setAutomaticStep?.(false);" + reset + step(32, false));
    let playing = await read();
    // A compositor readback can take several frames. Reuse the actual reset
    // image only if there was no second reset, scene change or intervening tick.
    // Still exercise the declared controls and capture their result separately.
    const prior = options.restartFrame?.snapshot;
    const matchesRestart = (state?: GameSnapshot) => prior?.phase === "playing" && state?.phase === "playing" &&
      prior.seed === state.seed && prior.sceneId === state.sceneId && prior.tick === state.tick;
    const reuseRestart = profile.engineId === "three-3d" && representative &&
      matchesRestart(options.restartFrame?.before) && matchesRestart(playing) &&
      (!isCustom3D || await evaluate("typeof " + hook + "?.restart !== 'function'") === true);
    if (!reuseRestart && isCustom3D && (representative || !playing || playing.phase !== "playing" || playing.tick >= 16)) {
      await evaluate(hook + "?.restart?.(" + seed + ",true)");
      playing = await read();
    } else if (isCustom2DOrGodot && (!playing || playing.phase !== "playing")) {
      await evaluate(hook + "?.restart?.(" + seed + ",true)");
      playing = await read();
    }
    if ((isCustom3D || isCustom2DOrGodot) && playing?.phase === "menu" && options.startGameplay) {
      await options.startGameplay();
      playing = await read();
    }
    if (playing?.phase !== "playing" || playing.seed !== options.seed) {
      await sampleCards();
      return { viewport, frames, runtime, ...cardEvidence() };
    }
    // Without a replay driver, align the generic gesture with any leading waits.
    if (template && !replay && !representative && options.withGameplayInput && probe) {
      const sequence = viewport === "mobile-landscape" ? probe[viewport] ?? probe.mobile : probe[viewport];
      for (const input of sequence) {
        if (input.type !== "wait") break;
        const initial = playing;
        let lastTick = initial.tick;
        playing = await waitForReplayCondition(input.until, {
          signal: options.signal,
          readSnapshot: async () => {
            const state = await read();
            if (!state || state.phase !== "playing" || state.seed !== initial.seed || state.sceneId !== initial.sceneId || state.tick < lastTick) {
              throw new Error("Gameplay changed while waiting for the quality input window");
            }
            lastTick = state.tick;
            return state;
          },
          pause: async ms => { await evaluate("new Promise(resolve => setTimeout(resolve, " + ms + "))"); },
        }, initial);
      }
    }
    canvasRun = playing;
    const hasStep = (isCustom3D || isCustom2DOrGodot) && await evaluate("typeof " + hook + ".step === 'function'") === true;
    const hasAuditCapturer = profile.engineId === "three-3d" &&
      await evaluate("typeof window.__pmCaptureGameplayAuditFrame === 'function'") === true;
    let automaticStepDisabled = false;
    // Capture playing frame before disabling automatic stepping so live-rAF games render naturally,
    // and fall back to a 1-tick armed step for step-driven renderers that only draw inside step().
    let canvasStart = hasAuditCapturer ? await captureAuditFrame(false) : undefined;
    if (!canvasStart && hasAuditCapturer && !representative && (replay || hasStep)) {
      canvasStart = await captureAuditFrame(false, step(1, false));
    }
    if (!canvasStart) {
      await samplePureCanvasDom(false);
    }
    if (hasStep && !representative) {
      automaticStepDisabled = await evaluate(
        "typeof " + hook + ".setAutomaticStep === 'function' && (" + hook + ".setAutomaticStep(false), true)",
      ) === true;
    }
    const canvasCapture = canvasStart?.seed === playing.seed && canvasStart?.sceneId === playing.sceneId &&
      canvasStart.tick >= playing.tick ? canvasStart : undefined;
    // The host installs its audit hook even on canvases without a scene
    // probe. Prefer a successful audit, then recheck the tick after readback.
    const cached = reuseRestart && !canvasCapture && matchesRestart(await read()) ? options.restartFrame : undefined;
    const first = canvasCapture?.png ?? cached?.png ?? await capture("playing");
    const afterFirst = cached?.snapshot ?? (!canvasCapture && first ? await read() : undefined);
    const playingFrameTick = canvasCapture?.tick ?? (
      afterFirst?.phase === "playing" && afterFirst.seed === playing.seed &&
      afterFirst.sceneId === playing.sceneId && afterFirst.tick >= playing.tick
        ? afterFirst.tick
        : playing.tick
    );
    if (first) {
      frames.playingPng = first;
      frames.playingTick = playingFrameTick;
      if (canvasCapture?.timestampMs !== undefined) frames.playingTimestampMs = Math.round(canvasCapture.timestampMs);
      if (canvasCapture) frames.playingFrameIncludesDom = false;
      else if (afterFirst?.tick === playing.tick && afterFirst.phase === "playing" &&
          afterFirst.seed === playing.seed && afterFirst.sceneId === playing.sceneId) frames.playingFrameIncludesDom = true;
    }
    const baseline = playing;
    const samples: QualitySample[] = [];
    let lastPlaying = afterFirst?.phase === "playing" && afterFirst.seed === baseline.seed &&
      afterFirst.sceneId === baseline.sceneId && afterFirst.tick >= baseline.tick
      ? afterFirst
      : baseline;
    let bestMotion = -1;
    let captureInvocations = 0;
    let lastCaptureInvocationTick = frames.playingTick ?? baseline.tick;
    const samePlayingRun = (state: GameSnapshot | undefined): state is GameSnapshot =>
      state?.phase === "playing" && state.seed === baseline.seed && state.sceneId === baseline.sceneId && state.tick >= baseline.tick;
    type AtomicCapture = Awaited<ReturnType<typeof captureAuditFrame>>;
    const observe = async (captureFrame: boolean, inputExercised = false, preArmedAtomic?: AtomicCapture | null) => {
      const action = await read();
      if (captureFrame || !samePlayingRun(action)) await sampleCards();
      if (!samePlayingRun(action)) return false;
      lastPlaying = action;
      if (action.tick === baseline.tick) return true;
      samples.push(action);
      if (inputExercised) frames.inputExercised = true;
      const minActionTick = frames.playingTick ?? baseline.tick;
      if (captureFrame && action.tick > minActionTick) {
        captureInvocations += 1;
        lastCaptureInvocationTick = action.tick;
        const atomic = canvasCapture
          ? (preArmedAtomic !== undefined ? preArmedAtomic : await captureAuditFrame(true, undefined, inputExercised))
          : hasAuditCapturer
            ? (preArmedAtomic !== undefined ? preArmedAtomic : await captureAuditFrame(false, undefined, inputExercised))
            : undefined;
        if (canvasCapture && (!atomic || atomic.seed !== action.seed || atomic.sceneId !== action.sceneId ||
            atomic.tick < action.tick || atomic.tick <= minActionTick)) return true;
        if (!atomic) {
          await samplePureCanvasDom(inputExercised);
        }
        const second = (canvasCapture ? atomic?.png : undefined) ?? await capture("action");
        const afterCapture = await read();
        if (!samePlayingRun(afterCapture) || afterCapture.tick < action.tick) {
          await sampleCards();
          return false;
        }
        if (!second) return true;
        const motion = first ? computeViewportFrameMotion(first, second) : 0;
        if (motion >= bestMotion) {
          delete runtime.sceneAudit;
          delete runtime.renderObservation;
          if (canvasCapture && atomic) {
            const audit = parseSceneAuditViewportReport(
              atomic.audit,
              viewport,
              profile.lookPreset,
              profile.sceneAuditPolicy,
              sceneAuditCameraContextForProfile(profile),
              profile.visualGateMode ? { mode: profile.visualGateMode } : undefined,
            );
            if (audit?.probeDetected && audit.worldLuminanceSpreadP95P10 !== undefined) {
              runtime.renderObservation = parseRenderObservation(atomic.audit);
              runtime.sceneAudit = { ...audit, actionFrame: { tick: atomic.tick, sha256Hex: sha256Hex(second) } };
            }
          }
          await options.observeGameplayCanvas?.();
          frames.actionPng = second;
          frames.actionTick = (canvasCapture ? atomic?.tick : undefined) ?? (representative ? afterCapture.tick : action.tick);
          if (canvasCapture && atomic?.timestampMs !== undefined) frames.actionTimestampMs = Math.round(atomic.timestampMs);
          if (canvasCapture) frames.actionFrameIncludesDom = false;
          else if (afterCapture.tick === action.tick) frames.actionFrameIncludesDom = true;
          else delete frames.actionFrameIncludesDom;
          bestMotion = motion;
        }
      }
      return true;
    };

    const refreshUiLayoutAudit = () => {
      const vpPreset = profile.viewports.find((v) => v.id === viewport);
      const effectiveHasTouch = options.hasTouch ?? vpPreset?.hasTouch;
      const enforceDesktopNoTouchControls =
        profile.enforceDesktopNoTouchControls ?? (profile.engineId === "three-3d");
      const evaluated = evaluateUiLayoutAudit(rawUiAuditSnapshot, {
        viewport,
        phase: lastPlaying.phase,
        tick: lastPlaying.tick,
        ...(effectiveHasTouch !== undefined ? { hasTouch: effectiveHasTouch } : {}),
        ...(enforceDesktopNoTouchControls ? { enforceDesktopNoTouchControls: true } : {}),
        ...(options.artifactDigestHex ? { artifactDigestHex: options.artifactDigestHex } : {}),
        ...(options.screenshotRef ? { screenshotRef: options.screenshotRef } : {}),
        ...(effectiveInjectedSafeArea ? { injectedSafeAreaInsets: effectiveInjectedSafeArea } : {}),
        ...(profile.mobileControlProfile ? { mobileControlProfile: profile.mobileControlProfile, enforceMobileErgonomics: true } : {}),
        ...(profile.uiCraftProfile ? { uiCraftProfile: profile.uiCraftProfile } : {}),
        ...(options.gameplayTouchProbe ? { gameplayTouchProbe: options.gameplayTouchProbe } : {}),
        pureCanvasSamples,
        ...(runtime.sceneAudit ? { sceneAudit: coerceSceneAuditReport(runtime.sceneAudit)! } : {}),
        ...(frames.inputExercised !== undefined ? { inputExercised: frames.inputExercised } : {}),
        ...(frames.localizedInputExercised !== undefined
          ? { localizedInteractionVerified: frames.localizedInputExercised }
          : {}),
      });
      if (evaluated?.probeDetected) {
        uiLayoutAudit = withLandscapeSafeArea(evaluated, landscapeSafeArea);
        uiLayoutFixHints = [...(uiLayoutAudit.fixHints ?? [])];
        runtime.uiLayoutAudit = uiLayoutAudit;
      }
    };

    const readHostAudio = async () => parseHostAudioObservation(
      await evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN).catch(err => {
        if (options.signal?.aborted || (err as Error).name === "AbortError") throw err;
        return null;
      }),
    );
    const qualityAudioStart = profile.experienceProbe?.metric && profile.requireAudioResponse !== false
      ? (await readHostAudio() ?? null)
      : undefined;
    const readWheels = profile.engineId === "three-3d" ? IN_PAGE_READ_MOUNTED_WHEELS : "";
    await evaluate("(" + recordQualityWindow.toString() + ")(" + readWheels + ")");
    try {
      if (representative && probe) {
        try {
          await representative(probe);
        } catch (err) {
          recordReplayFailure(probe.action, err);
        }
        await observe(true, true);
      } else if (replay || hasStep) {
        let stepped = 0;
        const target = replay ? 34 : 28;
        while (stepped < target) {
          const ticks = Math.min(replay ? 6 : stepped === 0 ? 1 : 3, target - stepped);
          const crossesMiddle = stepped < target / 2 && stepped + ticks >= target / 2;
          const wantCapture = (!replay && !frames.actionPng) || stepped + ticks === target;
          if (hasAuditCapturer && (wantCapture || crossesMiddle)) {
            if (ticks > 1) await evaluate(step(ticks - 1, true));
            const atomic = await captureAuditFrame(Boolean(canvasCapture && wantCapture), step(1, true), true);
            stepped += ticks;
            if (!await observe(wantCapture, true, atomic ?? null)) break;
          } else {
            await evaluate(step(ticks, true));
            stepped += ticks;
            if (!await observe(wantCapture, true)) break;
            if (crossesMiddle && !wantCapture) await samplePureCanvasDom(true);
          }
          await waitFrame();
        }
      }
      if (!representative && !frames.inputExercised && options.withGameplayInput) {
        if (automaticStepDisabled) {
          await evaluate(hook + ".setAutomaticStep(true)");
          automaticStepDisabled = false;
        }
        await options.withGameplayInput(async () => {
          const startTick = frames.playingTick ?? baseline.tick;
          const loopStartedAt = Date.now();
          let stalledIterations = 0;
          let prevTick = lastPlaying.tick;
          for (let i = 0; i < 45; i++) {
            const elapsedBefore = Date.now() - loopStartedAt;
            const maxCaptures = elapsedBefore >= 1500 ? (bestMotion >= 0.015 ? 1 : 2) : 5;
            const ticksSinceLastCapture = lastPlaying.tick - lastCaptureInvocationTick;
            const wantCapture =
              !frames.actionPng ||
              (captureInvocations < maxCaptures && (ticksSinceLastCapture >= 6 || i === 4 || i === 10 || i === 17 || i === 30));
            if (!await observe(wantCapture, true)) break;
            if (lastPlaying.tick > prevTick) {
              prevTick = lastPlaying.tick;
              stalledIterations = 0;
            } else {
              stalledIterations += 1;
            }
            const ticksAdvanced = lastPlaying.tick - startTick;
            const elapsedMs = Date.now() - loopStartedAt;
            if (stalledIterations >= 18) break;
            if (frames.actionPng && (
              (i >= 17 && (ticksAdvanced >= 16 || bestMotion >= 0.015 || elapsedMs >= 1200)) ||
              (elapsedMs >= 1500 && ticksAdvanced >= 12 && (bestMotion >= 0.015 || captureInvocations >= 2))
            )) break;
            await waitFrame();
          }
        }).catch(err => recordReplayFailure(probe?.action ?? "Gameplay input", err));
      } else if (!representative && !replay && !isCustom3D && !hasStep) {
        await evaluate("new Promise(resolve => setTimeout(resolve, 120))");
        if (await observe(true) && pureCanvasSamples.length >= 2) {
          await evaluate("new Promise(resolve => setTimeout(resolve, 120))");
          await samplePureCanvasDom(false);
        }
      }
    } finally {
      const observations = await evaluate("window.__pmStopQualityWindow?.() ?? []");
      await sampleCards();
      if (readWheels) {
        // RAF observations and explicit step reads are separate timelines. Never
        // compare the last step to the first frame or cross a restart boundary.
        const recorded = Array.isArray(observations) && observations.length ? observations as QualitySample[] : samples;
        const diagnostics = diagnoseVehicleWheels([baseline, ...recorded, lastPlaying]);
        if (diagnostics.length) runtime.vehicleWheelDiagnostics = diagnostics;
      }
      if (Array.isArray(observations)) samples.push(...observations as QualitySample[]);
      Object.assign(runtime, summarizeQualityWindow(baseline, lastPlaying, samples, profile.lookPreset));
      // Repeating the gesture for a new screenshot may unlock a reset context.
      // Keep that sample diagnostic. Only the original action has an idle arm.
      if (representative && probe?.metric && baseline.metrics.audioUnlocked === false &&
          (baseline.metrics.audioContextState === "locked" || baseline.metrics.audioContextState === "suspended") &&
          runtime.audioUnlocked === true) runtime.replayedAudioUnlock = true;
      const audioExemptForRun =
        profile.requireAudioResponse === false ||
        (profile.requireAudioResponse !== true && isSilentAudioDeclared(runtime));
      let postResetHostAudio: HostAudioObservation | undefined;
      if (!audioExemptForRun) {
        postResetHostAudio = await readHostAudio();
        if (postResetHostAudio) {
          runtime.hostAudio = postResetHostAudio;
          runtime.postResetHostAudio = postResetHostAudio;
        }
      }
      const postResetSilentDiscrepancy = Boolean(
        postResetHostAudio &&
        postResetHostAudio.contextsCreated > 0 &&
        postResetHostAudio.destinationConnections > 0 &&
        postResetHostAudio.runningSamples >= 4 &&
        postResetHostAudio.renderedSeconds >= 0.1 &&
        postResetHostAudio.peak < HOST_AUDIO_SILENCE_PEAK,
      );
      if (postResetSilentDiscrepancy && postResetHostAudio) {
        applyHostAudioObservation(runtime, postResetHostAudio, qualityAudioStart);
      }
      applyRepresentativeAudioFallback(runtime, options.representativeAudio);
      if (postResetHostAudio && !postResetSilentDiscrepancy && !runtime.audioRepresentativeProvenance) {
        applyHostAudioObservation(runtime, postResetHostAudio, qualityAudioStart);
      }
      // Representative input normally has only two samples. Confirm a repeated
      // post-draw clear with a third fresh frame, outside the timed input window.
      // Never promote a page screenshot to proof of a blank rendering surface.
      const [before, after] = erased;
      if (frames.inputExercised && before && after && pureCanvasSamples.length === 2 &&
          before.surface === after.surface && before.signature === after.signature &&
          after.tick - before.tick >= UI_LAYOUT_AUDIT_DEFAULTS.minCanvasTickSpan) {
        await captureAuditFrame(false, undefined, true, before.surface).catch(err => {
          // A missing confirmation must not discard independent HUD findings.
          if (options.signal?.aborted || (err as Error).name === "AbortError") throw err;
        });
      }
      const landscapePlan = landscapeAuditPlan(options);
      rawUiAuditSnapshot = await evaluate(
        buildInPageUiLayoutAuditScript(effectiveInjectedSafeArea, landscapePlan),
      ).catch(err => {
        if (options.signal?.aborted || (err as Error).name === "AbortError") throw err;
        return null;
      });
      landscapeSafeArea = evaluateLandscapeSafeArea(rawUiAuditSnapshot, landscapePlan, options.artifactDigestHex);
      refreshUiLayoutAudit();
      const confirmed = erased[2];
      if (before && after && confirmed && confirmed.tick > after.tick &&
          runtime.uiLayoutAudit?.dimensions?.canvasCredibility === "failed") {
        // Persist the rejected canvas bytes at their actual ticks for review.
        // The runner already retains separate gameplay screenshots with the HUD.
        Object.assign(frames, {
          playingPng: before.png, playingTick: before.tick, playingTimestampMs: before.timestampMs, playingFrameIncludesDom: false,
          actionPng: confirmed.png, actionTick: confirmed.tick, actionTimestampMs: confirmed.timestampMs, actionFrameIncludesDom: false,
        });
      } else if (v2 && profile.engineId === "three-3d" &&
          (frames.playingFrameIncludesDom !== false || frames.actionFrameIncludesDom !== false)) {
        frames.canvasObservation = viewport + (blackTick !== undefined
          ? " pure gameplay canvas was black at tick " + blackTick + ". Sustained blank rendering was not confirmed."
          : " lacks a matched pair of pure 3D gameplay frames.") +
          " Start buttons or HUD changes alone cannot verify the scene. Check the final canvas and camera.";
      }
    }
    // Capture an alternate view before any idle reset. The audit and action
    // hash stay tied to the original gameplay camera.
    if (hasAuditCapturer && profile.visualGateMode === "visual-review-v2" && runtime.sceneAudit?.actionFrame &&
        await evaluate("typeof " + hook + ".setReviewCamera === 'function'") === true) {
      try {
        await evaluate(hook + ".setReviewCamera('rear-quarter')");
        const shot = await captureAuditFrame(false);
        if (shot && shot.timestampMs !== undefined && !shot.png.equals(frames.actionPng!)) {
          frames.rearQuarter = { tick: shot.tick, timestampMs: Math.round(shot.timestampMs), png: shot.png };
        }
      } finally {
        await evaluate(hook + ".setReviewCamera(null)");
      }
    }
    // Compare quiet interactions to a same-tick idle control. Keep the original
    // action bytes, audit, telemetry and timestamp together throughout.
    const pure = frames.actionFrameIncludesDom === false;
    if (representative && probe?.metric && first && frames.actionPng && frames.actionTick !== undefined &&
        ((isCustom3D && canvasCapture && pure) || (v2 && isCustom2DOrGodot)) &&
        (v2 || profile.gameplayMode === "generic-interactive" || profile.gameplayMode === "sandbox-pointer") &&
        ((v2 && isCustom2DOrGodot && profile.gameplayMode !== "action") ||
          !hasGameplayMotion(computeViewportFrameMotionStats(first, frames.actionPng)))) {
      const action = { tick: frames.actionTick, png: frames.actionPng };
      let idle: { seed?: unknown; sceneId?: unknown; tick: number; png: Buffer } | undefined;
      if (pure && hasStep && action.tick >= 1 && action.tick <= 900 &&
          await evaluate("typeof " + hook + ".setAutomaticStep === 'function'") === true) {
        // Step deterministically to action.tick when supported so slow/virtualized GPUs
        // that advance multiple fixed ticks per rAF do not overshoot the +-5 tick match window.
        await evaluate(reset + hook + ".setAutomaticStep(false);");
        try {
          if (action.tick > 1) {
            await evaluate(hook + ".step?.(" + (action.tick - 1) + ")");
          }
          idle = await captureAuditFrame(false, hook + ".step?.(1)");
        } finally {
          await evaluate(hook + ".setAutomaticStep(true)").catch(() => {});
        }
        if (idle && (idle.seed !== baseline.seed || idle.sceneId !== baseline.sceneId || Math.abs(idle.tick - action.tick) > 5)) {
          idle = undefined;
        }
      }
      if (!idle) {
        await evaluate(reset);
        // Sample the same seeded playing state with no input, near the action frame's tick.
        const targetTick = Math.max(0, action.tick - 2);
        const probeSequence = viewport === "mobile-landscape"
          ? probe["mobile-landscape"] ?? probe.mobile
          : probe[viewport];
        const declaredWaitMs = probeSequence.reduce(
          (sum, stepItem) => sum + ("until" in stepItem && stepItem.until ? stepItem.until.timeoutMs : 0),
          0,
        );
        const idleDeadlineMs = Math.max(3500, Math.min(14_000, declaredWaitMs + 1500));
        const reached = await evaluate(`new Promise(resolve => {
          const deadline = performance.now() + ${idleDeadlineMs};
          function check() {
            const state = window.__PRESSMAKE__?.getSnapshot?.();
            if (!state || state.phase !== "playing" || performance.now() > deadline) return resolve(false);
            if (state.tick >= ${targetTick}) return resolve(true);
            requestAnimationFrame(check);
          }
          check();
        })`);
        if (reached === true) {
          if (pure) idle = await captureAuditFrame(false);
          else {
            const start = await read();
            const png = await capture("playing");
            const end = await read();
            if (png && start?.phase === "playing" && end?.phase === "playing" && end.tick >= start.tick &&
                start.seed === end.seed && start.sceneId === end.sceneId) idle = { ...end, png };
          }
        }
      }
      if (idle && idle.seed === baseline.seed && idle.sceneId === baseline.sceneId && Math.abs(idle.tick - action.tick) <= 5) {
        if (v2) frames.idlePng = idle.png;
        const [before, after] = decodeFramePair(first, action.png);
        const motionStats = measureMotionAgainstIdle(before, after, idle.png, v2);
        if (motionStats && (motionStats.localResponse || isFocusedLocalizedInteraction({
          inputExercised: true,
          localizedInteractionVerified: true,
          gameplayMode: profile.gameplayMode,
          motionStats,
          minDistinctColorBins: Math.min(
            analyzeVisualMetrics(before).distinctColorBins,
            analyzeVisualMetrics(after).distinctColorBins,
          ),
          allowLowColorPalette: v2,
        }))) {
          frames.localizedInputExercised = true;
          refreshUiLayoutAudit();
        }
      }
    }
    if (tuningTemplate) {
      runtime.tuningDeltas = {};
      const controls = slopeControls(tuningTemplate.skeletonId);
      const initial = await evaluate(hook + ".applyConfigPatch?.({})") as Record<string, unknown> | undefined;
      const baseline: Record<string, ProbeValue> = {};
      for (const { key } of controls) {
        const value = initial?.[key];
        if (typeof value === "number" || typeof value === "boolean") baseline[key] = value;
      }
      for (const control of controls) {
        const sample = (value: ProbeValue) => {
          const trial: Trial = { seed: options.seed, patch: { ...baseline, [control.key]: value }, ticks: 45,
            boostTicks: ["kiteLift","jetpackThrust"].includes(control.key) ? 24 : 0, metric: control.metric };
          return evaluate("(" + runControlTrial.toString() + ")(" + JSON.stringify(trial) + ")");
        };
        const low = await sample(control.low), high = await sample(control.high);
        if (typeof low === "number" && typeof high === "number" && Number.isFinite(high-low)) runtime.tuningDeltas[control.key] = Math.abs(high-low);
      }
    }
  } catch (err) {
    if (options.signal?.aborted || (err as Error)?.name === "AbortError") throw err;
    // A cleanup or secondary audit error must not obscure the original action failure.
    runtime.degradedReason = runtime.replayFailure?.error ?? String(err);
  }
  await sampleCards();
  const craft = profile.uiCraftProfile && !cards?.viewports.length ? await collectUiCraftFrames({
    viewport, profile, seed: options.seed, evaluate, capture: () => capture("action"),
    startGameplay: options.startGameplay, replayRepresentativeAction: options.replayRepresentativeAction,
    verifiedCombatInput: options.verifiedCombatInput, signal: options.signal,
  }) : undefined;
  return {
    viewport,
    frames,
    runtime,
    ...(uiLayoutAudit ? { uiLayoutAudit } : {}),
    ...(landscapeSafeArea.length ? { landscapeSafeArea } : {}),
    ...(uiLayoutFixHints.length > 0 ? { uiLayoutFixHints } : {}),
    ...(craft ? { uiCraftViewports: craft.viewports, uiCraftFrames: craft.frames } : cardEvidence()),
    ...(options.gestureProbeEvidence ? { gestureProbeEvidence: options.gestureProbeEvidence } : {}),
  };
}
