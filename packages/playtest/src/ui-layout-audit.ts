import { createHash } from "node:crypto";
import {
  UiLayoutAuditDimensionsSchema,
  UiLayoutAuditIssueSchema,
  type MobileControlProfile,
  type SceneAuditViewportReport,
  type UiAuditDimensionStatus,
  type UiAuditIssueCode,
  type UiCraftProfile,
  type UiLayoutAuditDimensions,
  type UiLayoutAuditIssue,
  type ViewportPreset,
  type ViewportId,
} from "@pressmake/protocol";
import type { GestureProbeSpec } from "./experience-replay.js";
import { decodeStandardPngRgba } from "./png.js";
import { hasSparseCanvasDetail } from "./delivery-health-gate.js";

export type { UiAuditDimensionStatus, UiAuditIssueCode, UiLayoutAuditDimensions, UiLayoutAuditIssue };

export type CssRectTuple = [number, number, number, number];

export interface SafeAreaInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface CanvasCredibilitySample {
  readonly __pmPureCanvasSample?: true;
  readonly readable: boolean;
  readonly source: "audit-frame" | "canvas-readback" | "full-page-fallback";
  readonly phase: string;
  readonly tick?: number;
  readonly seed?: number;
  readonly sceneId?: string;
  readonly inputExercised?: boolean;
  readonly webglContextLost?: boolean;
  readonly rectCss?: CssRectTuple;
  readonly sampledPixels: number;
  readonly opaqueRatio: number;
  readonly meanLuma: number;
  readonly p10Luma: number;
  readonly p50Luma: number;
  readonly p90Luma: number;
  readonly p99Luma: number;
  readonly dynamicRange: number;
  readonly nearBlackRatio: number;
  readonly clippedWhiteRatio: number;
  readonly distinctColorBins: number;
  readonly edgeDensity: number;
  readonly sparseDetailVerified?: true;
  /** Every pixel in the full-size frame is opaque black. */
  readonly opaqueBlack?: true;
  readonly clearedSurface?: number;
  readonly pixelSignature?: string;
  /** Compact 16x9 RGB signature (432 values in 0..255) for cross-frame pure-canvas motion delta. */
  readonly rgbGrid?: readonly number[];
}

export interface CanvasCredibilityReport {
  readonly status: UiAuditDimensionStatus;
  readonly sampleCount: number;
  readonly playingSampleCount: number;
  readonly maxConsecutiveNearBlack: number;
  readonly maxConsecutiveOverexposed: number;
  readonly maxMotionDelta?: number;
  readonly maxChangedGridRatio?: number;
  readonly reason?: string;
}

export interface RawAuditElementSummary {
  readonly target: string;
  readonly label: string;
  readonly rectCss: CssRectTuple;
  readonly isTouch: boolean;
  readonly isVirtualTouchControl?: boolean;
  readonly isControl: boolean;
  readonly explicitControl: boolean;
  readonly explicitHud: boolean;
  readonly isShellChrome?: boolean;
  readonly group?: string;
}

export interface RawDeclaredGestureRegion {
  readonly id: string;
  readonly rectCss: CssRectTuple;
  readonly paradigm?: string;
  readonly actionIds?: readonly string[];
  readonly visible: boolean;
}

export interface RawUiLayoutOverlapRecord {
  readonly a: string;
  readonly b: string;
  readonly target?: string;
  readonly blocker?: string;
  readonly rectCss?: CssRectTuple;
  readonly blockerRectCss?: CssRectTuple;
  readonly targetAction?: string;
  readonly blockerAction?: string;
  readonly overlapRatio: number;
  readonly hitConfirmed?: boolean;
  readonly isTouchTarget?: boolean;
  readonly explicitControl?: boolean;
  readonly fullyBlocked?: boolean;
}

export interface RawUiLayoutOffscreenRecord {
  readonly target: string;
  readonly label?: string;
  readonly rectCss: CssRectTuple;
  readonly reason: string;
  readonly completelyOffscreen?: boolean;
  readonly explicit?: boolean;
}

export interface RawUiLayoutSafeAreaViolation {
  readonly target: string;
  readonly rectCss: CssRectTuple;
  readonly edge: "top" | "right" | "bottom" | "left";
  readonly overlapPx: number;
  readonly isControl: boolean;
  readonly explicitHud: boolean;
  readonly explicitControl?: boolean;
}

export interface RawUiLayoutClippedRecord {
  readonly label: string;
  readonly target?: string;
  readonly rectCss?: CssRectTuple;
  readonly reason: string;
  readonly kind?: "text" | "offscreen" | "ancestor" | "overlap";
  readonly blocker?: string;
  readonly explicit?: boolean;
  readonly completelyOffscreen?: boolean;
}

export interface RawUiLayoutAuditSnapshot {
  readonly probeDetected: boolean;
  readonly clientWidth: number;
  readonly clientHeight?: number;
  readonly scrollWidth: number;
  readonly horizontalOverflowPx: number;
  readonly horizontalOverflowConfirmed?: boolean;
  readonly phase?: string;
  readonly tick?: number;
  readonly visualViewport?: {
    readonly width: number;
    readonly height: number;
    readonly offsetLeft: number;
    readonly offsetTop: number;
    readonly scale: number;
  };
  readonly safeAreaInsets?: SafeAreaInsets;
  readonly safeAreaSource?: "env" | "injected" | "zero-emulated";
  readonly safeRectCss?: CssRectTuple;
  readonly viewportFit?: string | null;
  readonly fontsReady?: boolean;
  readonly elementsFromPointAvailable?: boolean;
  readonly hitSampledControlCount?: number;
  readonly hasExplicitAuditMarkers?: boolean;
  readonly expectsCanvasMotion?: boolean;
  readonly undersizedTouchButtons: ReadonlyArray<{
    label: string;
    target?: string;
    width: number;
    height: number;
    rectCss?: CssRectTuple;
    explicitControl?: boolean;
  }>;
  readonly sub44TouchButtons?: ReadonlyArray<{
    label: string;
    target?: string;
    width: number;
    height: number;
    rectCss?: CssRectTuple;
    explicitControl?: boolean;
  }>;
  readonly clippedHudElements: readonly RawUiLayoutClippedRecord[];
  readonly overlappingControls: readonly RawUiLayoutOverlapRecord[];
  readonly offscreenElements?: readonly RawUiLayoutOffscreenRecord[];
  readonly safeAreaViolations?: readonly RawUiLayoutSafeAreaViolation[];
  readonly controls?: readonly RawAuditElementSummary[];
  readonly hudElements?: readonly RawAuditElementSummary[];
  readonly declaredGestureRegions?: readonly RawDeclaredGestureRegion[];
  readonly issues: readonly string[];
  readonly passed: boolean;
}

export interface UiLayoutAuditReport {
  readonly probeDetected: boolean;
  readonly viewport?: ViewportId;
  readonly phase?: string;
  readonly tick?: number;
  readonly artifactDigestHex?: string;
  readonly clientWidth: number;
  readonly clientHeight?: number;
  readonly scrollWidth: number;
  readonly horizontalOverflowPx: number;
  readonly visualViewport?: {
    readonly width: number;
    readonly height: number;
    readonly offsetLeft: number;
    readonly offsetTop: number;
    readonly scale: number;
  };
  readonly safeRectCss?: CssRectTuple;
  readonly safeAreaInsets?: SafeAreaInsets;
  readonly safeAreaSource?: "env" | "injected" | "zero-emulated";
  readonly viewportFit?: string | null;
  readonly fontsReady?: boolean;
  readonly hasExplicitAuditMarkers?: boolean;
  readonly undersizedTouchButtons: ReadonlyArray<{ label: string; width: number; height: number }>;
  readonly clippedHudElements: ReadonlyArray<{ label: string; reason: string }>;
  readonly overlappingControls: ReadonlyArray<{
    a: string;
    b: string;
    overlapRatio: number;
    hitConfirmed?: boolean;
    blocker?: string;
  }>;
  readonly offscreenElements?: ReadonlyArray<{ target: string; rectCss: CssRectTuple; reason: string }>;
  readonly safeAreaViolations?: ReadonlyArray<{ target: string; rectCss: CssRectTuple; edge: string; overlapPx: number }>;
  readonly canvasCredibility?: CanvasCredibilityReport;
  readonly dimensions?: UiLayoutAuditDimensions;
  readonly findings?: readonly UiLayoutAuditIssue[];
  /** Top 3–5 ranked machine-actionable fix hints with sanitized bounded strings. */
  readonly fixHints?: readonly UiLayoutAuditIssue[];
  readonly issues: readonly string[];
  readonly passed: boolean;
}

export type ViewportUiAuditReport = UiLayoutAuditReport;

export interface UiLayoutAuditPolicyOptions {
  readonly viewport?: ViewportId;
  readonly phase?: string;
  readonly tick?: number;
  readonly artifactDigestHex?: string;
  readonly screenshotRef?: string;
  readonly injectedSafeAreaInsets?: SafeAreaInsets;
  readonly pureCanvasSamples?: readonly (CanvasCredibilitySample | null)[];
  readonly sceneAudit?: SceneAuditViewportReport;
  readonly inputExercised?: boolean;
  readonly localizedInteractionVerified?: boolean;
  readonly expectsCanvasMotion?: boolean;
  readonly strictMobileTouchTarget44?: boolean;
  /** Authoritative Playwright viewport touch capability (`ViewportPreset.hasTouch`). Distinguishes narrow mouse windows from wide hybrid touchscreens. */
  readonly hasTouch?: boolean;
  /** Enforce zero visible virtual touch buttons/joysticks on non-touch desktop viewports (enabled for Three.js delivery profiles). */
  readonly enforceDesktopNoTouchControls?: boolean;
  /** Enforce mobile caps, chrome budget, spacing and reach. Split action clusters still respect explicit profile limits. */
  readonly enforceMobileErgonomics?: boolean;
  /** Optional mobile control profile for paradigm-aware ergonomics validation. */
  readonly mobileControlProfile?: MobileControlProfile;
  /** Optional UI craft profile (`"fighting-ui-v1"` enables strict mobile ergonomics; `"advisory"` stays non-blocking). */
  readonly uiCraftProfile?: UiCraftProfile;
  /** Trusted native touch contact that produced a same-tick gameplay differential. */
  readonly gameplayTouchProbe?: { readonly x: number; readonly y: number; readonly gameplayTarget: boolean };
  readonly maxFixHints?: number;
}

export const UI_LAYOUT_AUDIT_DEFAULTS = Object.freeze({
  mobileTouchTargetRecommendedPx: 44,
  mobileTouchTargetTolerancePx: 43.99,
  touchTargetHardFloorPx: 35.5,
  mobileMinAdjacentGapPx: 8,
  mobileMaxChromeAreaRatio: 0.15,
  mobilePortraitThumbReachMin: 0.65,
  mobilePortraitThumbReachMax: 0.9,
  maxFixHints: 5,
  maxTokenLength: 48,
  maxHintLength: 220,
  maxReasonLength: 140,
  nearBlackLumaCutoff: 0.03,
  nearBlackRatioThreshold: 0.97,
  overexposedChannelCutoff: 248,
  overexposedClippedWhiteThreshold: 0.96,
  minCanvasTickSpan: 12,
  iphonePortraitSafeAreaInsets: Object.freeze({ top: 47, right: 0, bottom: 34, left: 0 }) satisfies SafeAreaInsets,
  iphoneLandscapeSafeAreaInsets: Object.freeze({ top: 0, right: 47, bottom: 21, left: 47 }) satisfies SafeAreaInsets,
});

export const UI_LAYOUT_REPAIR_GUARDRAIL =
  "Fix layout, occlusion, touch-size, or safe-area issues by repositioning elements, sizing mobile touch buttons to >=44x44 CSS px, and applying env(safe-area-inset-*) padding inside safeRectCss. Do NOT hide, delete, shrink below 44px, or set pointer-events:none on required gameplay controls or HUD labels to silence audit checks.";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const SPECIAL_CHAT_TOKEN_RE = /<\|[^|\r\n]{1,32}\|>/g;
const PROMPT_INJECTION_RE =
  /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?\b|disregard\s+previous\b|system\s+prompt\b|you\s+are\s+now\b|(?:assistant|developer|system|user)\s*:|bypass\s+qa\b|delete\s+all\s+controls\b)/gi;
const DOM_TOKEN_RE = /^[A-Za-z0-9_#.:/\-]+$/;

const ISSUE_CODE_PRIORITY: Readonly<Record<UiAuditIssueCode, number>> = {
  CANVAS_BLACK_OR_FROZEN: 100,
  CANVAS_OVEREXPOSED: 95,
  TOUCH_CONTROL_OCCLUDED: 90,
  DESKTOP_TOUCH_CONTROLS_LEAKED: 88,
  CONTROL_OVERLAP_BLOCKED: 85,
  HUD_OFFSCREEN_CLIPPED: 80,
  SAFE_AREA_VIOLATION: 75,
  MOBILE_DUAL_PADS_IN_PORTRAIT: 72,
  MOBILE_BUTTON_CAP_EXCEEDED: 70,
  MOBILE_CHROME_BUDGET_EXCEEDED: 68,
  TOUCH_TARGET_TOO_SMALL: 65,
  TOUCH_TARGET_SPACING_TOO_TIGHT: 63,
  TEXT_OVERFLOW_CLIPPED: 60,
  TOUCH_REACH_ZONE_VIOLATION: 55,
};

const UI_LAYOUT_HINTS: Readonly<Record<UiAuditIssueCode, string>> = {
  CANVAS_BLACK_OR_FROZEN: "Check camera, lighting and the gameplay render loop. Verify that the canvas draws the changed game state.",
  CANVAS_OVEREXPOSED: "Check tone mapping and exposure, and verify that hit flashes reset after the effect.",
  TOUCH_CONTROL_OCCLUDED: "Move the obstacle away from the touch target and keep the action reachable inside the safe area.",
  DESKTOP_TOUCH_CONTROLS_LEAKED: "Hide virtual touch controls on non-touch desktop viewports by gating them on real touch capability (navigator.maxTouchPoints > 0 or coarse pointer), not viewport width <= 768px.",
  CONTROL_OVERLAP_BLOCKED: "Give the control a clear hit target by adjusting the position or stacking order of the obstacle.",
  HUD_OFFSCREEN_CLIPPED: "Bring the required UI fully inside the visible viewport and safe area while keeping the control available.",
  SAFE_AREA_VIOLATION: "Apply the appropriate safe-area inset padding and keep the whole element within the safe rectangle.",
  MOBILE_DUAL_PADS_IN_PORTRAIT: "Remove dual persistent left/right touch pads in portrait mode; use one-thumb gestures, drag-steer, or direct manipulation instead.",
  MOBILE_BUTTON_CAP_EXCEEDED: "Reduce simultaneous gameplay buttons to the effective viewport and control profile limit.",
  MOBILE_CHROME_BUDGET_EXCEEDED: "Shrink or streamline persistent HUD/control chrome so its combined union area stays <=15% of the safe play view.",
  TOUCH_TARGET_TOO_SMALL: "Make the mobile touch target at least 44 by 44 CSS pixels with space between neighboring controls.",
  TOUCH_TARGET_SPACING_TOO_TIGHT: "Separate adjacent mobile gameplay touch targets by at least 8 CSS pixels to prevent accidental thumb mis-taps.",
  TEXT_OVERFLOW_CLIPPED: "Give the label enough room in its container or wrap the text while keeping the HUD visible.",
  TOUCH_REACH_ZONE_VIOLATION: "Place primary portrait touch targets inside the lower 65%-90% comfortable thumb reach band of the safe area.",
};

const CANVAS_GRID_W = 16;
const CANVAS_GRID_H = 9;
const MIN_CANVAS_SAMPLES = 3;
const HUD_OVERLAP_HINT = "HUD text overlap. Separate the two labels and reserve space for changing values and badges.";
const CLEARED_CANVAS_HINT = "The 3D canvas was repeatedly cleared to black after drawing. Start buttons and HUD can still appear. Check the scene and camera used in the final render pass.";

export function sanitizeDomToken(raw: unknown, fallback = "element"): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.slice(0, UI_LAYOUT_AUDIT_DEFAULTS.maxTokenLength);
  const promptWords = cleaned.replace(/[#./_\-]+/g, " ");
  return DOM_TOKEN_RE.test(cleaned) && promptWords.search(PROMPT_INJECTION_RE) < 0 ? cleaned : fallback;
}

export function sanitizeDiagnosticText(raw: unknown, maxLen: number = UI_LAYOUT_AUDIT_DEFAULTS.maxHintLength): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(CONTROL_AND_BIDI_RE, " ")
    .replace(SPECIAL_CHAT_TOKEN_RE, " ")
    .replace(PROMPT_INJECTION_RE, "[redacted]")
    .replace(/[`<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen)
    .trim();
}

function round1(v: number): number {
  return Number.isFinite(v) ? Math.round(Math.max(-1e6, Math.min(1e6, v)) * 10) / 10 : 0;
}

function roundInt(v: number): number {
  return Number.isFinite(v) ? Math.round(Math.max(-1e6, Math.min(1e6, v))) : 0;
}

function normalizeRectTuple(raw: unknown, fallback: CssRectTuple = [0, 0, 0, 0]): CssRectTuple {
  if (Array.isArray(raw) && raw.length >= 4) {
    const [x, y, w, h] = raw;
    if ([x, y, w, h].every(Number.isFinite)) {
      return [roundInt(x), roundInt(y), Math.max(0, roundInt(w)), Math.max(0, roundInt(h))];
    }
  }
  return fallback;
}

function normalizeSafeAreaInsets(raw: unknown): SafeAreaInsets {
  if (!raw || typeof raw !== "object") {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
  const r = raw as Record<string, unknown>;
  const clamp = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(200, Math.round(v)) : 0);
  return {
    top: clamp(r.top),
    right: clamp(r.right),
    bottom: clamp(r.bottom),
    left: clamp(r.left),
  };
}

function hasAnySafeInset(insets: SafeAreaInsets): boolean {
  return insets.top > 0 || insets.right > 0 || insets.bottom > 0 || insets.left > 0;
}

function computeSafeRectCss(
  vpLeft: number,
  vpTop: number,
  vpWidth: number,
  vpHeight: number,
  insets: SafeAreaInsets,
): CssRectTuple {
  const x = roundInt(vpLeft + insets.left);
  const y = roundInt(vpTop + insets.top);
  const w = Math.max(0, roundInt(vpWidth - insets.left - insets.right));
  const h = Math.max(0, roundInt(vpHeight - insets.top - insets.bottom));
  return [x, y, w, h];
}

function normalizePhase(raw: unknown): string {
  return typeof raw === "string" && /^(?:playing|menu|paused|upgrade|cleared|failed)$/.test(raw) ? raw : "unknown";
}

function validDigestOrUndefined(raw: unknown): string | undefined {
  return typeof raw === "string" && SHA256_HEX_RE.test(raw) ? raw.toLowerCase() : undefined;
}

function validScreenshotRefOrUndefined(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > 180 || !/^[A-Za-z0-9_./-]+\.png$/i.test(raw)) return undefined;
  return raw.split("/").every(part => part && part !== "." && part !== "..") ? raw : undefined;
}

export function isMobileViewportId(vp: ViewportId): boolean {
  return vp === "mobile" || vp === "mobile-landscape";
}

export function defaultSafeAreaInsetsForViewport(vp: ViewportId): SafeAreaInsets | undefined {
  if (vp === "mobile") return UI_LAYOUT_AUDIT_DEFAULTS.iphonePortraitSafeAreaInsets;
  if (vp === "mobile-landscape") return UI_LAYOUT_AUDIT_DEFAULTS.iphoneLandscapeSafeAreaInsets;
  return undefined;
}

const SHELL_CHROME_CONTROL_RE =
  /^(?:btn-)?(?:hud-)?(?:start|restart|replay|pause|resume|mute|audio|sound|settings|menu|close|back|replay-hint)(?:-btn)?$/i;

function isShellChromeControlSummary(entry: Pick<RawAuditElementSummary, "target" | "label" | "isShellChrome">): boolean {
  if (entry.isShellChrome === true) return true;
  const t = entry.target.trim().toLowerCase();
  if (SHELL_CHROME_CONTROL_RE.test(t)) return true;
  if (/#btn-(?:hud-restart|restart|start|pause|resume|mute|replay-hint)\b/i.test(entry.label)) return true;
  return false;
}

/** Exact 2D union area of axis-aligned rectangles `[x, y, w, h]` via X-sweep scanlines. */
export function computeRectUnionArea(rects: readonly CssRectTuple[]): number {
  const valid = rects.filter((r) => r[2] > 0 && r[3] > 0);
  if (valid.length === 0) return 0;
  const xs = Array.from(new Set(valid.flatMap((r) => [r[0], r[0] + r[2]]))).sort((a, b) => a - b);
  let area = 0;
  for (let i = 0; i + 1 < xs.length; i++) {
    const x0 = xs[i]!;
    const x1 = xs[i + 1]!;
    if (x1 <= x0) continue;
    const intervals: Array<[number, number]> = [];
    for (const r of valid) {
      if (r[0] <= x0 && r[0] + r[2] >= x1) {
        intervals.push([r[1], r[1] + r[3]]);
      }
    }
    if (intervals.length === 0) continue;
    intervals.sort((a, b) => a[0] - b[0]);
    let mergedY = 0;
    let curStart = intervals[0]![0];
    let curEnd = intervals[0]![1];
    for (let k = 1; k < intervals.length; k++) {
      const [s, e] = intervals[k]!;
      if (s <= curEnd) {
        if (e > curEnd) curEnd = e;
      } else {
        mergedY += curEnd - curStart;
        curStart = s;
        curEnd = e;
      }
    }
    mergedY += curEnd - curStart;
    area += (x1 - x0) * mergedY;
  }
  return area;
}

function controlGap([ax, ay, aw, ah]: CssRectTuple, [bx, by, bw, bh]: CssRectTuple): number {
  return Math.hypot(Math.max(0, bx - ax - aw, ax - bx - bw), Math.max(0, by - ay - ah, ay - by - bh));
}

/** Infer an action arc from geometry, never from author-supplied action names. */
function hasSplitActionCluster(
  controls: readonly RawAuditElementSummary[], [left, top, width, height]: CssRectTuple,
  profile: MobileControlProfile | undefined,
): boolean {
  if (controls.length < 2 || controls.length > 5 || width <= 0 || height <= 0) return false;
  const declaredSplit = profile?.paradigm === "steer-zones" || profile?.paradigm === "floating-stick-minimal-arc";
  if (profile && !declaredSplit) return false;
  const leftCenters: number[] = [], rightCenters: number[] = [];
  for (const [i, control] of controls.entries()) {
    const [x, y, w, h] = control.rectCss;
    const centerY = y + h / 2;
    if (w < 44 || h < 44 || x < left || x + w > left + width || y < top || y + h > top + height ||
        centerY < top + height * 0.6) return false;
    // Keep the middle fifth open across the full hit boxes, including wide controls.
    if (x + w <= left + width * 0.4) leftCenters.push(centerY);
    else if (x >= left + width * 0.6) rightCenters.push(centerY);
    else return false;
    for (let j = 0; j < i; j++) {
      if (controlGap(control.rectCss, controls[j]!.rectCss) < UI_LAYOUT_AUDIT_DEFAULTS.mobileMinAdjacentGapPx) return false;
    }
  }
  const sides = [leftCenters, rightCenters];
  // Preserve the dual-pad warning for ambiguous, untagged flat rows.
  return sides.every(side => side.length > 0 && side.length <= 3) &&
    (declaredSplit || sides.some(side => Math.max(...side) - Math.min(...side) >= 22));
}

function resolveViewportId(
  explicit: ViewportId | undefined,
  clientWidth: number,
  clientHeight = 0,
): ViewportId {
  if (explicit === "desktop" || explicit === "mobile" || explicit === "mobile-landscape") return explicit;
  if (clientWidth > 0 && clientWidth <= 500) return "mobile";
  if (clientWidth > 500 && clientWidth <= 960 && clientHeight > 0 && clientHeight <= 460) {
    return "mobile-landscape";
  }
  return "desktop";
}

/**
 * Pure PNG analyzer for pure `<canvas>` frames (e.g. `__pmCaptureGameplayAuditFrame`),
 * computing luminance percentiles, near-black & clipped-white ratios, edge density,
 * color bins, and a compact 16x9 RGB signature for cross-frame frozen-canvas detection.
 */
export function analyzePureCanvasFrame(
  png: Buffer,
  meta: {
    phase?: string;
    tick?: number;
    seed?: number;
    sceneId?: string;
    source?: "audit-frame" | "canvas-readback" | "full-page-fallback";
    inputExercised?: boolean;
    webglContextLost?: boolean;
    rectCss?: CssRectTuple;
  } = {},
): CanvasCredibilitySample {
  const { width, height, pixels, channels } = decodeStandardPngRgba(png);
  const cols = Math.min(96, Math.max(1, width));
  const rows = Math.min(54, Math.max(1, height));
  const lumaMatrix = new Float32Array(cols * rows);
  const rgbMatrix = new Uint8Array(cols * rows * 3);
  const opaqueMask = new Uint8Array(cols * rows);

  let sampledPixels = 0;
  let opaquePixels = 0;
  let fullyOpaquePixels = 0;
  let sumLuma = 0;
  let nearBlackCount = 0;
  let clippedWhiteCount = 0;
  const lumas: number[] = [];
  const colorBins = new Set<number>();

  for (let gy = 0; gy < rows; gy++) {
    const py = Math.min(height - 1, Math.floor(((gy + 0.5) * height) / rows));
    for (let gx = 0; gx < cols; gx++) {
      const px = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / cols));
      const idx = (py * width + px) * channels;
      const alpha = channels === 4 ? pixels[idx + 3]! : 255;
      const cell = gy * cols + gx;
      sampledPixels += 1;
      if (alpha < 16) continue;
      if (alpha >= 240) fullyOpaquePixels += 1;
      opaqueMask[cell] = 1;
      opaquePixels += 1;
      const r = pixels[idx]!;
      const g = pixels[idx + 1]!;
      const b = pixels[idx + 2]!;
      rgbMatrix[cell * 3] = r;
      rgbMatrix[cell * 3 + 1] = g;
      rgbMatrix[cell * 3 + 2] = b;
      const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      lumaMatrix[cell] = luma;
      lumas.push(luma);
      sumLuma += luma;
      if (luma <= UI_LAYOUT_AUDIT_DEFAULTS.nearBlackLumaCutoff) nearBlackCount += 1;
      if (
        r >= UI_LAYOUT_AUDIT_DEFAULTS.overexposedChannelCutoff &&
        g >= UI_LAYOUT_AUDIT_DEFAULTS.overexposedChannelCutoff &&
        b >= UI_LAYOUT_AUDIT_DEFAULTS.overexposedChannelCutoff
      ) {
        clippedWhiteCount += 1;
      }
      const bin = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      colorBins.add(bin);
    }
  }

  let edgePairs = 0;
  let edgeHits = 0;
  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      const cell = gy * cols + gx;
      if (!opaqueMask[cell]) continue;
      const checkNeighbor = (other: number) => {
        if (!opaqueMask[other]) return;
        edgePairs += 1;
        const dL = Math.abs(lumaMatrix[cell]! - lumaMatrix[other]!);
        const dr = Math.abs(rgbMatrix[cell * 3]! - rgbMatrix[other * 3]!);
        const dg = Math.abs(rgbMatrix[cell * 3 + 1]! - rgbMatrix[other * 3 + 1]!);
        const db = Math.abs(rgbMatrix[cell * 3 + 2]! - rgbMatrix[other * 3 + 2]!);
        if (dL >= 0.03 || Math.max(dr, dg, db) >= 8) edgeHits += 1;
      };
      if (gx + 1 < cols) checkNeighbor(cell + 1);
      if (gy + 1 < rows) checkNeighbor(cell + cols);
    }
  }

  const rgbGrid: number[] = [];
  for (let gy = 0; gy < CANVAS_GRID_H; gy++) {
    const py = Math.min(height - 1, Math.floor(((gy + 0.5) * height) / CANVAS_GRID_H));
    for (let gx = 0; gx < CANVAS_GRID_W; gx++) {
      const px = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / CANVAS_GRID_W));
      const idx = (py * width + px) * channels;
      const alpha = channels === 4 ? pixels[idx + 3]! / 255 : 1;
      rgbGrid.push(
        Math.round(pixels[idx]! * alpha),
        Math.round(pixels[idx + 1]! * alpha),
        Math.round(pixels[idx + 2]! * alpha),
      );
    }
  }

  lumas.sort((a, b) => a - b);
  const quantile = (q: number) =>
    lumas.length > 0 ? lumas[Math.min(lumas.length - 1, Math.floor((lumas.length - 1) * q))]! : 0;
  const opaqueRatio = sampledPixels > 0 ? fullyOpaquePixels / sampledPixels : 0;
  const p10 = quantile(0.1);
  const p50 = quantile(0.5);
  const p90 = quantile(0.9);
  const p99 = quantile(0.99);
  const p01 = quantile(0.01);
  const p995 = quantile(0.995);
  const dynamicRange = Math.max(p99 - p10, p995 - p01);
  let opaqueBlack = opaqueRatio === 1 && sumLuma === 0;
  for (let i = 0; opaqueBlack && i < pixels.length; i += channels) {
    opaqueBlack = !pixels[i] && !pixels[i + 1] && !pixels[i + 2] && (channels !== 4 || pixels[i + 3] === 255);
  }
  const darkCandidate = nearBlackCount >= opaquePixels * UI_LAYOUT_AUDIT_DEFAULTS.nearBlackRatioThreshold;
  const brightCandidate = clippedWhiteCount >= opaquePixels * UI_LAYOUT_AUDIT_DEFAULTS.overexposedClippedWhiteThreshold;
  const center = ((rows >> 1) * cols + (cols >> 1)) * 3;
  const sparseDetailVerified = !opaqueBlack && opaqueRatio >= 0.95 && edgeHits === 0 && (darkCandidate || brightCandidate) &&
    hasSparseCanvasDetail({ width, channels, pixels }, { minX: 0, minY: 0, maxX: width - 1, maxY: height - 1 },
      [rgbMatrix[center]!, rgbMatrix[center + 1]!, rgbMatrix[center + 2]!], darkCandidate);

  return {
    __pmPureCanvasSample: true,
    readable: opaqueRatio >= 0.05,
    source: meta.source ?? "audit-frame",
    phase: normalizePhase(meta.phase),
    ...(Number.isSafeInteger(meta.tick) && (meta.tick as number) >= 0 ? { tick: meta.tick } : {}),
    ...(meta.seed !== undefined ? { seed: meta.seed } : {}),
    ...(meta.sceneId ? { sceneId: meta.sceneId } : {}),
    ...(meta.inputExercised !== undefined ? { inputExercised: meta.inputExercised } : {}),
    ...(meta.webglContextLost !== undefined ? { webglContextLost: meta.webglContextLost } : {}),
    ...(meta.rectCss ? { rectCss: meta.rectCss } : {}),
    sampledPixels,
    opaqueRatio: Number(opaqueRatio.toFixed(4)),
    meanLuma: Number((opaquePixels > 0 ? sumLuma / opaquePixels : 0).toFixed(4)),
    p10Luma: Number(p10.toFixed(4)),
    p50Luma: Number(p50.toFixed(4)),
    p90Luma: Number(p90.toFixed(4)),
    p99Luma: Number(p99.toFixed(4)),
    dynamicRange: Number(dynamicRange.toFixed(4)),
    nearBlackRatio: Number((opaquePixels > 0 ? nearBlackCount / opaquePixels : 1).toFixed(4)),
    clippedWhiteRatio: Number((opaquePixels > 0 ? clippedWhiteCount / opaquePixels : 0).toFixed(4)),
    distinctColorBins: colorBins.size,
    edgeDensity: Number((edgePairs > 0 ? edgeHits / edgePairs : 0).toFixed(4)),
    ...(sparseDetailVerified ? { sparseDetailVerified: true } : {}),
    ...(opaqueBlack ? { opaqueBlack: true } : {}),
    pixelSignature: createHash("sha256").update(`${width}x${height}x${channels}:`).update(pixels).digest("hex"),
    rgbGrid,
  };
}

export function computeCanvasSampleMotion(
  a: CanvasCredibilitySample,
  b: CanvasCredibilitySample,
): { meanDelta: number; changedRatio: number } | undefined {
  if (!a.rgbGrid || !b.rgbGrid || a.rgbGrid.length !== b.rgbGrid.length || a.rgbGrid.length === 0) {
    return undefined;
  }
  const cellCount = Math.floor(a.rgbGrid.length / 3);
  if (cellCount === 0) return undefined;
  let sumDiff = 0;
  let changed = 0;
  for (let i = 0; i < cellCount; i++) {
    const base = i * 3;
    const diff =
      (Math.abs(a.rgbGrid[base]! - b.rgbGrid[base]!) +
        Math.abs(a.rgbGrid[base + 1]! - b.rgbGrid[base + 1]!) +
        Math.abs(a.rgbGrid[base + 2]! - b.rgbGrid[base + 2]!)) /
      765;
    sumDiff += diff;
    if (diff >= 0.03) changed += 1;
  }
  return {
    meanDelta: Number((sumDiff / cellCount).toFixed(4)),
    changedRatio: Number((changed / cellCount).toFixed(4)),
  };
}

export function parsePureCanvasSample(raw: unknown): CanvasCredibilitySample | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (r.__pmPureCanvasSample !== true) return undefined;
  const num = (v: unknown, fallback = 0) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
  const { source } = r;
  if (source !== "audit-frame" && source !== "canvas-readback" && source !== "full-page-fallback") return undefined;
  const rgbGrid = Array.isArray(r.rgbGrid) && r.rgbGrid.length === CANVAS_GRID_W * CANVAS_GRID_H * 3 &&
    r.rgbGrid.every(v => Number.isInteger(v) && v >= 0 && v <= 255) ? r.rgbGrid : undefined;
  const rectCss = r.rectCss ? normalizeRectTuple(r.rectCss) : undefined;
  const pixelSignature = typeof r.pixelSignature === "string" && /^[\da-f]{8,64}$/.test(r.pixelSignature)
    ? r.pixelSignature : undefined;
  return {
    __pmPureCanvasSample: true,
    readable: r.readable === true && num(r.opaqueRatio) >= 0.05 && num(r.sampledPixels) > 0 &&
      [r.nearBlackRatio, r.clippedWhiteRatio, r.dynamicRange, r.edgeDensity, r.distinctColorBins].every(Number.isFinite),
    source,
    phase: normalizePhase(r.phase),
    ...(typeof r.tick === "number" && Number.isSafeInteger(r.tick) && r.tick >= 0 ? { tick: r.tick } : {}),
    ...(typeof r.seed === "number" && Number.isSafeInteger(r.seed) ? { seed: r.seed } : {}),
    ...(typeof r.sceneId === "string" && r.sceneId.length <= 128 ? { sceneId: r.sceneId } : {}),
    ...(typeof r.inputExercised === "boolean" ? { inputExercised: r.inputExercised } : {}),
    ...(typeof r.webglContextLost === "boolean" ? { webglContextLost: r.webglContextLost } : {}),
    ...(rectCss ? { rectCss } : {}),
    sampledPixels: Math.max(0, Math.round(num(r.sampledPixels))),
    opaqueRatio: Math.max(0, Math.min(1, num(r.opaqueRatio))),
    meanLuma: Math.max(0, Math.min(1, num(r.meanLuma))),
    p10Luma: Math.max(0, Math.min(1, num(r.p10Luma))),
    p50Luma: Math.max(0, Math.min(1, num(r.p50Luma))),
    p90Luma: Math.max(0, Math.min(1, num(r.p90Luma))),
    p99Luma: Math.max(0, Math.min(1, num(r.p99Luma))),
    dynamicRange: Math.max(0, Math.min(1, num(r.dynamicRange))),
    nearBlackRatio: Math.max(0, Math.min(1, num(r.nearBlackRatio, 1))),
    clippedWhiteRatio: Math.max(0, Math.min(1, num(r.clippedWhiteRatio))),
    distinctColorBins: Math.max(0, Math.round(num(r.distinctColorBins))),
    edgeDensity: Math.max(0, Math.min(1, num(r.edgeDensity))),
    ...(r.sparseDetailVerified === true ? { sparseDetailVerified: true } : {}),
    ...(rgbGrid ? { rgbGrid } : {}),
    ...(pixelSignature ? { pixelSignature } : {}),
  };
}

/**
 * Evaluates pure `<canvas>` samples across playing frames to catch sustained dead-black,
 * overexposed (`>= 96%` clipped white), or frozen-identical gameplay canvases even when
 * bright DOM HUD elements sit on top — while avoiding false positives on single-frame
 * impact flashes, intentional dark stylized art (with subject edges/dynamic range), or menu transitions.
 */
export function evaluateCanvasVisualCredibility(
  samples: readonly (CanvasCredibilitySample | null)[],
  options: {
    viewport: ViewportId;
    safeRectCss: CssRectTuple;
    artifactDigestHex?: string;
    screenshotRef?: string;
    sceneAudit?: SceneAuditViewportReport;
    inputExercised?: boolean;
    localizedInteractionVerified?: boolean;
    expectsCanvasMotion?: boolean;
  },
): { report: CanvasCredibilityReport; issues: UiLayoutAuditIssue[] } {
  const sceneHasContrast = Boolean(options.sceneAudit?.probeDetected &&
    ((options.sceneAudit.heroLuminanceSpreadP95P10 ?? 0) >= 0.06 ||
      (options.sceneAudit.worldLuminanceSpreadP95P10 ?? 0) >= 0.08));
  const isDeadBlack = (s: CanvasCredibilitySample) => s.opaqueRatio >= 0.95 &&
    s.nearBlackRatio >= UI_LAYOUT_AUDIT_DEFAULTS.nearBlackRatioThreshold &&
    s.dynamicRange < 0.03 && s.edgeDensity === 0 && !s.sparseDetailVerified && s.distinctColorBins <= 3 &&
    !(sceneHasContrast && s.distinctColorBins > 1);
  const isOverexposed = (s: CanvasCredibilitySample) => s.opaqueRatio >= 0.95 &&
    s.clippedWhiteRatio >= UI_LAYOUT_AUDIT_DEFAULTS.overexposedClippedWhiteThreshold &&
    s.dynamicRange < 0.03 && s.edgeDensity === 0 && !s.sparseDetailVerified;
  const sustained = (series: readonly CanvasCredibilitySample[]) => series.length >= MIN_CANVAS_SAMPLES &&
    series.at(-1)!.tick! - series[0]!.tick! >= UI_LAYOUT_AUDIT_DEFAULTS.minCanvasTickSpan;

  const runs: CanvasCredibilitySample[][] = [];
  let run: CanvasCredibilitySample[] = [];
  for (const sample of samples) {
    if (!sample?.readable || sample.source === "full-page-fallback" || sample.phase !== "playing" ||
        sample.tick === undefined || sample.opaqueRatio < 0.05) {
      run = [];
      continue;
    }
    const previous = run.at(-1);
    if (previous && (sample.tick < previous.tick! || sample.source !== previous.source ||
        sample.seed !== previous.seed || sample.sceneId !== previous.sceneId ||
        sample.rectCss?.some((value, i) => value !== previous.rectCss?.[i]))) {
      run = [];
    }
    if (run.at(-1)?.tick === sample.tick) continue;
    if (run.length === 0) runs.push(run);
    run.push(sample);
  }

  let maxConsecutiveNearBlack = 0;
  let maxConsecutiveOverexposed = 0;
  let maxMotionDelta: number | undefined;
  let maxChangedGridRatio: number | undefined;
  let playingSampleCount = 0;
  let credibleRun = false;
  const issues: UiLayoutAuditIssue[] = [];
  const digest = validDigestOrUndefined(options.artifactDigestHex);
  const screenshotRef = validScreenshotRefOrUndefined(options.screenshotRef);
  const addIssue = (code: UiAuditIssueCode, series: CanvasCredibilitySample[], hint: string) => {
    if (issues.some(i => i.code === code)) return;
    const last = series.at(-1)!;
    issues.push({
      code,
      severity: "blocking",
      confidence: "confirmed",
      viewport: options.viewport,
      phase: "playing",
      tick: last.tick!,
      ...(digest ? { artifactDigestHex: digest } : {}),
      target: "canvas",
      rectCss: last.rectCss ?? options.safeRectCss,
      safeRectCss: options.safeRectCss,
      ...(screenshotRef ? { screenshotRef } : {}),
      recurrence: series.length,
      hint,
    });
  };

  for (const series of runs) {
    playingSampleCount += series.length;
    let dark: CanvasCredibilitySample[] = [];
    let white: CanvasCredibilitySample[] = [];
    let healthyFrames = 0;
    for (const [i, sample] of series.entries()) {
      const prev = series[i - 1];
      if (prev) {
        const motion = computeCanvasSampleMotion(prev, sample);
        if (motion) {
          maxMotionDelta = Math.max(maxMotionDelta ?? 0, motion.meanDelta);
          maxChangedGridRatio = Math.max(maxChangedGridRatio ?? 0, motion.changedRatio);
        }
      }
      if (isDeadBlack(sample)) {
        // Even small changes can carry the whole composition in a low-key scene.
        if (prev?.pixelSignature !== sample.pixelSignature) dark = [];
        dark.push(sample);
        maxConsecutiveNearBlack = Math.max(maxConsecutiveNearBlack, dark.length);
        if (sustained(dark) && (sample.pixelSignature || sample.dynamicRange === 0)) {
          const cleared = sample.clearedSurface && dark.every(s => s.clearedSurface === sample.clearedSurface && s.opaqueBlack);
          addIssue("CANVAS_BLACK_OR_FROZEN", dark, cleared ? CLEARED_CANVAS_HINT :
            `The gameplay canvas stayed near-black for ${dark.length} advancing frames. Check the camera, lighting and render loop.`);
        }
      } else {
        dark = [];
      }
      if (isOverexposed(sample)) {
        white.push(sample);
        maxConsecutiveOverexposed = Math.max(maxConsecutiveOverexposed, white.length);
        if (sustained(white)) {
          addIssue("CANVAS_OVEREXPOSED", white,
            `The gameplay canvas stayed clipped white for ${white.length} advancing frames. Check exposure, bloom and the hit-flash reset.`);
        }
      } else {
        white = [];
      }
      if (!isDeadBlack(sample) && !isOverexposed(sample)) healthyFrames += 1;
      if (sample.webglContextLost) {
        addIssue("CANVAS_BLACK_OR_FROZEN", [sample], "Restore the gameplay renderer after WebGL context loss.");
      }
    }
    const signature = series[0]?.pixelSignature;
    const unchanged = signature !== undefined && series.every(s => s.pixelSignature === signature);
    if (options.expectsCanvasMotion && options.inputExercised !== false && !options.localizedInteractionVerified &&
        sustained(series) && unchanged && signature.length > 8 && series.filter(s => s.inputExercised).length >= 2) {
      addIssue("CANVAS_BLACK_OR_FROZEN", series,
        "The gameplay canvas stayed identical across multiple advancing frames during input. Check that the render loop draws the new game state.");
    }
    credibleRun ||= healthyFrames >= 2 && (!unchanged || options.localizedInteractionVerified === true);
  }

  return {
    report: {
      status: issues.length ? "failed" : credibleRun ? "passed" : "unverified",
      sampleCount: samples.length,
      playingSampleCount,
      maxConsecutiveNearBlack,
      maxConsecutiveOverexposed,
      ...(maxMotionDelta !== undefined ? { maxMotionDelta, maxChangedGridRatio: maxChangedGridRatio! } : {}),
      ...(issues[0]
        ? { reason: issues[0].hint }
        : !credibleRun ? { reason: "Insufficient comparable pure-canvas playing frames" } : {}),
    },
    issues,
  };
}

/**
 * Ranks UI layout / touch / canvas credibility findings by severity, confidence,
 * issue priority, and recurrence, deduplicating identical keys and capping to top 3–5 hints.
 */
export function rankAndCapUiLayoutFixHints(
  issues: readonly UiLayoutAuditIssue[],
  maxHints: number = UI_LAYOUT_AUDIT_DEFAULTS.maxFixHints,
): UiLayoutAuditIssue[] {
  const cap = Number.isFinite(maxHints)
    ? Math.max(1, Math.min(UI_LAYOUT_AUDIT_DEFAULTS.maxFixHints, Math.round(maxHints)))
    : UI_LAYOUT_AUDIT_DEFAULTS.maxFixHints;
  const merged = new Map<string, UiLayoutAuditIssue>();
  for (const raw of issues.slice(0, 256)) {
    const parsed = sanitizeUiLayoutIssue(raw);
    if (!parsed) continue;
    const key = JSON.stringify([parsed.viewport, parsed.code, parsed.target, parsed.blocker]);
    const existing = merged.get(key);
    if (!existing || compareUiLayoutIssues(parsed, existing) < 0 ||
        (parsed.tick === existing.tick && parsed.artifactDigestHex === existing.artifactDigestHex &&
          parsed.severity === existing.severity && parsed.confidence === existing.confidence &&
          parsed.recurrence === existing.recurrence && parsed.screenshotRef && !existing.screenshotRef)) {
      merged.set(key, parsed);
    }
  }
  return [...merged.values()].sort(compareUiLayoutIssues).slice(0, cap);
}

function compareUiLayoutIssues(a: UiLayoutAuditIssue, b: UiLayoutAuditIssue): number {
  if (a.severity !== b.severity) return a.severity === "blocking" ? -1 : 1;
  if (a.confidence !== b.confidence) return a.confidence === "confirmed" ? -1 : 1;
  const priority = ISSUE_CODE_PRIORITY[b.code] - ISSUE_CODE_PRIORITY[a.code];
  if (priority) return priority;
  const recurrence = (b.recurrence ?? 1) - (a.recurrence ?? 1);
  if (recurrence) return recurrence;
  if (a.viewport !== b.viewport) return a.viewport === "mobile" ? -1 : 1;
  return a.target.localeCompare(b.target);
}

// Reconstruct dynamic diagnostics from bounded facts. Never pass an arbitrary
// hint supplied by the page back to the author.
function rankedLayoutHint(item: Partial<UiLayoutAuditIssue>, code: UiAuditIssueCode): string {
  if (code === "TEXT_OVERFLOW_CLIPPED" && item.blocker) return HUD_OVERLAP_HINT;
  if (code === "SAFE_AREA_VIOLATION" && item.viewport === "mobile-landscape") {
    const [x, y, w, h] = normalizeRectTuple(item.rectCss);
    const [left, top, width, height] = normalizeRectTuple(item.safeRectCss);
    const delta = Math.max(left - x, top - y, x + w - left - width, y + h - top - height);
    return `In mobile-landscape, move the element${delta > 0 ? ` ${delta}px` : ""} inside the safe rectangle. Apply each edge's own inset.`;
  }
  if (code === "CANVAS_BLACK_OR_FROZEN" && item.hint === CLEARED_CANVAS_HINT) return CLEARED_CANVAS_HINT;
  if (code === "MOBILE_BUTTON_CAP_EXCEEDED") {
    const numbers = /^Buttons (\d{1,4}), max (\d{1,3}), blocking above (\d{1,3})\./.exec(String(item.hint));
    if (numbers) return buttonLimitHint(Number(numbers[1]), Number(numbers[2]), Number(numbers[3]));
  }
  if (code === "TOUCH_CONTROL_OCCLUDED" || code === "CONTROL_OVERLAP_BLOCKED") {
    const fields = /^Action (\S+) hit (\S+) owned by (\S+)\./.exec(String(item.hint));
    if (fields) return overlapHint(fields[1], fields[2], fields[3]);
  }
  return UI_LAYOUT_HINTS[code];
}

function buttonLimitHint(count: number, max: number, blocking: number): string {
  return `Buttons ${count}, max ${max}, blocking above ${blocking}. Use contextual actions or gestures to stay within the limit.`;
}

function overlapHint(targetAction?: string, hit?: string, owner?: string): string {
  return `Action ${sanitizeDomToken(targetAction, "unknown")} hit ${sanitizeDomToken(hit, "overlay")} owned by ${sanitizeDomToken(owner, "unassigned")}. Clear the hit area and keep the control reachable.`;
}

function sanitizeUiLayoutIssue(raw: unknown): UiLayoutAuditIssue | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const item = raw as Partial<UiLayoutAuditIssue>;
  const { code } = item;
  if (typeof code !== "string" || !Object.hasOwn(UI_LAYOUT_HINTS, code)) return undefined;
  const parsed = UiLayoutAuditIssueSchema.safeParse({
    code,
    severity: item.severity,
    confidence: item.confidence,
    viewport: item.viewport,
    phase: normalizePhase(item.phase),
    ...(Number.isSafeInteger(item.tick) && item.tick! >= 0 ? { tick: item.tick } : {}),
    ...(validDigestOrUndefined(item.artifactDigestHex) ? { artifactDigestHex: validDigestOrUndefined(item.artifactDigestHex) } : {}),
    target: sanitizeDomToken(item.target),
    ...(item.blocker ? { blocker: sanitizeDomToken(item.blocker, "overlay") } : {}),
    rectCss: normalizeRectTuple(item.rectCss),
    safeRectCss: normalizeRectTuple(item.safeRectCss),
    ...(validScreenshotRefOrUndefined(item.screenshotRef) ? { screenshotRef: validScreenshotRefOrUndefined(item.screenshotRef) } : {}),
    hint: rankedLayoutHint(item, code),
    recurrence: Math.max(1, Math.min(1000, roundInt(item.recurrence ?? 1))),
  });
  return parsed.success ? parsed.data : undefined;
}

/**
 * Policy judgment layer: transforms a raw in-page DOM layout snapshot plus optional
 * pure-canvas samples and injected safe-area insets into a structured `UiLayoutAuditReport`
 * with per-dimension statuses, ranked fix hints, and backward-compatible legacy fields.
 */
export function evaluateUiLayoutAudit(
  raw: unknown,
  options: UiLayoutAuditPolicyOptions = {},
): UiLayoutAuditReport | undefined {
  const parsedRaw = parseRawUiLayoutAuditSnapshot(raw);
  const pureCanvasSamples = options.pureCanvasSamples ?? [];

  if (!parsedRaw && pureCanvasSamples.length === 0) {
    return undefined;
  }

  const clientWidth =
    parsedRaw?.clientWidth ??
    (options.viewport === "mobile" ? 390 : options.viewport === "mobile-landscape" ? 844 : 1280);
  const clientHeight =
    parsedRaw?.clientHeight ??
    (options.viewport === "mobile" ? 844 : options.viewport === "mobile-landscape" ? 390 : 720);
  const viewport = resolveViewportId(options.viewport, clientWidth, clientHeight);
  const isMobileVp = isMobileViewportId(viewport);
  const phase = normalizePhase(parsedRaw?.phase ?? options.phase);
  const observedTick = parsedRaw?.tick ?? options.tick;
  const tick = typeof observedTick === "number" && Number.isSafeInteger(observedTick) && observedTick >= 0
    ? observedTick
    : undefined;
  const artifactDigestHex = validDigestOrUndefined(options.artifactDigestHex);
  const screenshotRef = validScreenshotRefOrUndefined(options.screenshotRef);

  const vv = parsedRaw?.visualViewport ?? {
    width: clientWidth,
    height: clientHeight,
    offsetLeft: 0,
    offsetTop: 0,
    scale: 1,
  };

  const envInsets = parsedRaw?.safeAreaInsets ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const explicitInjected = options.injectedSafeAreaInsets
    ? normalizeSafeAreaInsets(options.injectedSafeAreaInsets)
    : undefined;
  let effectiveInsets = envInsets;
  let safeAreaSource: "env" | "injected" | "zero-emulated" = parsedRaw?.safeAreaSource ?? "zero-emulated";
  if (explicitInjected && hasAnySafeInset(explicitInjected)) {
    effectiveInsets = {
      top: Math.max(envInsets.top, explicitInjected.top),
      right: Math.max(envInsets.right, explicitInjected.right),
      bottom: Math.max(envInsets.bottom, explicitInjected.bottom),
      left: Math.max(envInsets.left, explicitInjected.left),
    };
    safeAreaSource = "injected";
  } else if (hasAnySafeInset(envInsets)) {
    safeAreaSource = parsedRaw?.safeAreaSource === "injected" ? "injected" : "env";
  } else {
    safeAreaSource = "zero-emulated";
  }

  const safeRectCss = computeSafeRectCss(vv.offsetLeft, vv.offsetTop, vv.width, vv.height, effectiveInsets);

  const findings: UiLayoutAuditIssue[] = [];
  const baseIssueFields = {
    viewport,
    phase,
    ...(tick !== undefined ? { tick } : {}),
    ...(artifactDigestHex ? { artifactDigestHex } : {}),
    safeRectCss,
    ...(screenshotRef ? { screenshotRef } : {}),
  };

  const layoutStable = parsedRaw?.fontsReady !== false;
  const horizontalOverflowPx = parsedRaw?.horizontalOverflowPx ?? 0;
  if (parsedRaw && parsedRaw.clientWidth > 0 && horizontalOverflowPx > 1 &&
      parsedRaw.horizontalOverflowConfirmed !== false) {
    findings.push({
      ...baseIssueFields,
      code: "HUD_OFFSCREEN_CLIPPED",
      severity: layoutStable ? "blocking" : "warning",
      confidence: layoutStable ? "confirmed" : "probable",
      target: "viewport-document",
      rectCss: [0, 0, parsedRaw.scrollWidth, clientHeight],
      hint: sanitizeDiagnosticText(
        `Document width (${parsedRaw.scrollWidth}px) overflows ${viewport} viewport (${parsedRaw.clientWidth}px by +${horizontalOverflowPx}px); clamp HUD/layout widths inside safeRectCss without hiding controls.`,
      ),
    });
  }

  const offscreenSeen = new Set<string>();
  const offscreenElements: Array<{ target: string; rectCss: CssRectTuple; reason: string }> = [];
  for (const off of parsedRaw?.offscreenElements ?? []) {
    const target = sanitizeDomToken(off.target, "hud-element");
    const reason = sanitizeDiagnosticText(off.reason, UI_LAYOUT_AUDIT_DEFAULTS.maxReasonLength) || "outside viewport";
    offscreenSeen.add(target);
    offscreenElements.push({ target, rectCss: off.rectCss, reason });
    findings.push({
      ...baseIssueFields,
      code: "HUD_OFFSCREEN_CLIPPED",
      severity: layoutStable && off.explicit !== false ? "blocking" : "warning",
      confidence: off.explicit === false ? "probable" : "confirmed",
      target,
      rectCss: off.rectCss,
      hint: sanitizeDiagnosticText(
        `Move "${target}" (rect [${off.rectCss.join(",")}]) back inside safeRectCss [${safeRectCss.join(",")}] so it is fully visible on ${viewport}; do not remove or hide required HUD/controls.`,
      ),
    });
  }

  for (const clip of parsedRaw?.clippedHudElements ?? []) {
    const target = sanitizeDomToken(clip.target ?? clip.label, "hud-text");
    if (clip.kind === "overlap" && clip.blocker && clip.rectCss) {
      findings.push({
        ...baseIssueFields,
        code: "TEXT_OVERFLOW_CLIPPED",
        severity: layoutStable ? "blocking" : "warning",
        confidence: "confirmed",
        target, blocker: clip.blocker, rectCss: clip.rectCss,
        hint: HUD_OVERLAP_HINT,
      });
      continue;
    }
    const reason = sanitizeDiagnosticText(clip.reason, UI_LAYOUT_AUDIT_DEFAULTS.maxReasonLength);
    if ((clip.kind === "offscreen" || /outside viewport/i.test(reason)) && offscreenSeen.has(target)) {
      continue;
    }
    const isOffscreen = clip.kind === "offscreen" || /outside viewport/i.test(reason);
    const required = clip.explicit || clip.kind === undefined || clip.kind === "text" ||
      (isOffscreen && clip.completelyOffscreen === false);
    const rectCss = clip.rectCss ?? [0, 0, 0, 0];
    findings.push({
      ...baseIssueFields,
      code: isOffscreen ? "HUD_OFFSCREEN_CLIPPED" : "TEXT_OVERFLOW_CLIPPED",
      severity: layoutStable && required ? "blocking" : "warning",
      confidence: required ? "confirmed" : "probable",
      target,
      rectCss,
      hint: sanitizeDiagnosticText(
        isOffscreen
          ? `Reposition "${target}" inside safeRectCss [${safeRectCss.join(",")}] so it is not clipped at the ${viewport} viewport edge.`
          : `Give "${target}" enough space inside its clipping container. Widen the container or wrap the label while keeping it visible.`,
      ),
    });
  }

  for (const overlap of parsedRaw?.overlappingControls ?? []) {
    const target = sanitizeDomToken(overlap.target ?? overlap.a, "control");
    const blocker = sanitizeDomToken(overlap.blocker ?? overlap.b, "overlay");
    const isTouchTarget = isMobileVp && (overlap.isTouchTarget ?? true);
    const hitConfirmed = parsedRaw?.elementsFromPointAvailable !== false && overlap.hitConfirmed === true;
    const blocksRequiredControl = overlap.explicitControl !== false || overlap.fullyBlocked || isTouchTarget;
    const code: UiAuditIssueCode = isTouchTarget ? "TOUCH_CONTROL_OCCLUDED" : "CONTROL_OVERLAP_BLOCKED";
    findings.push({
      ...baseIssueFields,
      code,
      severity: layoutStable && hitConfirmed && blocksRequiredControl ? "blocking" : "warning",
      confidence: hitConfirmed ? "confirmed" : "probable",
      target,
      blocker,
      rectCss: overlap.rectCss ?? [0, 0, 0, 0],
      hint: hitConfirmed ? overlapHint(overlap.targetAction ?? target, overlap.b, overlap.blockerAction) : sanitizeDiagnosticText(
        `Separate "${target}" from blocker "${blocker}" (overlap=${Math.round(overlap.overlapRatio * 100)}%) inside safeRectCss [${safeRectCss.join(",")}] and group unrelated HUD away from controls while keeping "${target}" reachable.`,
      ),
    });
  }

  const reportedUndersizedTargets = new Set<string>();
  for (const btn of isMobileVp ? parsedRaw?.undersizedTouchButtons ?? [] : []) {
    const target = sanitizeDomToken(btn.target ?? btn.label, "touch-control");
    reportedUndersizedTargets.add(target);
    findings.push({
      ...baseIssueFields,
      code: "TOUCH_TARGET_TOO_SMALL",
      severity: layoutStable ? "blocking" : "warning",
      confidence: "confirmed",
      target,
      rectCss: btn.rectCss ?? [0, 0, Math.round(btn.width), Math.round(btn.height)],
      hint: sanitizeDiagnosticText(
        `Resize touch control "${target}" from ${round1(btn.width)}x${round1(btn.height)}px to at least 44x44 CSS px with >=8px spacing inside safeRectCss [${safeRectCss.join(",")}].`,
      ),
    });
  }

  if (isMobileVp) {
    const sub44Candidates = parsedRaw?.sub44TouchButtons ?? [];
    for (const btn of sub44Candidates) {
      const target = sanitizeDomToken(btn.target ?? btn.label, "touch-control");
      if (reportedUndersizedTargets.has(target)) continue;
      if (
        btn.width >= UI_LAYOUT_AUDIT_DEFAULTS.mobileTouchTargetTolerancePx &&
        btn.height >= UI_LAYOUT_AUDIT_DEFAULTS.mobileTouchTargetTolerancePx
      ) {
        continue;
      }
      const isBlocking = layoutStable && (options.strictMobileTouchTarget44 || btn.explicitControl);
      findings.push({
        ...baseIssueFields,
        code: "TOUCH_TARGET_TOO_SMALL",
        severity: isBlocking ? "blocking" : "warning",
        confidence: "confirmed",
        target,
        rectCss: btn.rectCss ?? [0, 0, Math.round(btn.width), Math.round(btn.height)],
        hint: sanitizeDiagnosticText(
          `Enlarge mobile touch target "${target}" from ${round1(btn.width)}x${round1(btn.height)}px to >=44x44 CSS px inside safeRectCss [${safeRectCss.join(",")}] for reliable thumb hits.`,
        ),
      });
    }
  }

  const safeAreaViolations: Array<{ target: string; rectCss: CssRectTuple; edge: string; overlapPx: number }> = [];
  const safeViolationSeen = new Set<string>();
  const addSafeViolation = (v: RawUiLayoutSafeAreaViolation) => {
    if (safeAreaViolations.length >= 32) return;
    const target = sanitizeDomToken(v.target, "control");
    if (offscreenSeen.has(target)) return;
    const key = `${target}:${v.edge}`;
    if (safeViolationSeen.has(key)) return;
    safeViolationSeen.add(key);
    const overlapPx = Math.max(1, Math.round(v.overlapPx));
    safeAreaViolations.push({ target, rectCss: v.rectCss, edge: v.edge, overlapPx });
    const edgeLabel =
      v.edge === "bottom"
        ? "bottom home-indicator safe inset"
        : v.edge === "top"
          ? "top notch/status-bar safe inset"
          : `${v.edge} display cutout safe inset`;
    findings.push({
      ...baseIssueFields,
      code: "SAFE_AREA_VIOLATION",
      severity: layoutStable && ((v.explicitControl ?? v.isControl) || v.explicitHud) ? "blocking" : "warning",
      confidence: "confirmed",
      target,
      rectCss: v.rectCss,
      hint: sanitizeDiagnosticText(
        `Shift "${target}" ${overlapPx}px inward from the ${edgeLabel} using env(safe-area-inset-${v.edge}) so it fits inside safeRectCss [${safeRectCss.join(",")}] while staying visible and interactive.`,
      ),
    });
  };

  if (isMobileVp && hasAnySafeInset(effectiveInsets) && safeRectCss[2] > 0 && safeRectCss[3] > 0) {
    for (const v of parsedRaw?.safeAreaViolations ?? []) {
      addSafeViolation(v);
    }
    // Also evaluate host-injected insets directly against collected raw controls & HUD rects!
    const safeLeft = safeRectCss[0];
    const safeTop = safeRectCss[1];
    const safeRight = safeRectCss[0] + safeRectCss[2];
    const safeBottom = safeRectCss[1] + safeRectCss[3];
    const checkElements: RawAuditElementSummary[] = [
      ...(parsedRaw?.controls ?? []),
      ...(parsedRaw?.hudElements ?? []),
    ];
    for (const el of checkElements) {
      const [x, y, w, h] = el.rectCss;
      if (w < 1 || h < 1) continue;
      if (w >= vv.width * 0.9 && h >= vv.height * 0.9) continue;
      const right = x + w;
      const bottom = y + h;
      const insideVp =
        right > vv.offsetLeft + 1 &&
        x < vv.offsetLeft + vv.width - 1 &&
        bottom > vv.offsetTop + 1 &&
        y < vv.offsetTop + vv.height - 1;
      if (!insideVp) continue;
      if (effectiveInsets.top > 0 && y < safeTop - 1) {
        addSafeViolation({
          target: el.target,
          rectCss: el.rectCss,
          edge: "top",
          overlapPx: safeTop - y,
          isControl: el.isControl || el.isTouch,
          explicitHud: el.explicitHud,
          explicitControl: el.explicitControl,
        });
      }
      if (effectiveInsets.bottom > 0 && bottom > safeBottom + 1) {
        addSafeViolation({
          target: el.target,
          rectCss: el.rectCss,
          edge: "bottom",
          overlapPx: bottom - safeBottom,
          isControl: el.isControl || el.isTouch,
          explicitHud: el.explicitHud,
          explicitControl: el.explicitControl,
        });
      }
      if (effectiveInsets.left > 0 && x < safeLeft - 1) {
        addSafeViolation({
          target: el.target,
          rectCss: el.rectCss,
          edge: "left",
          overlapPx: safeLeft - x,
          isControl: el.isControl || el.isTouch,
          explicitHud: el.explicitHud,
          explicitControl: el.explicitControl,
        });
      }
      if (effectiveInsets.right > 0 && right > safeRight + 1) {
        addSafeViolation({
          target: el.target,
          rectCss: el.rectCss,
          edge: "right",
          overlapPx: right - safeRight,
          isControl: el.isControl || el.isTouch,
          explicitHud: el.explicitHud,
          explicitControl: el.explicitControl,
        });
      }
    }
  }

  const canvasEval = evaluateCanvasVisualCredibility(pureCanvasSamples, {
    viewport,
    safeRectCss,
    ...(artifactDigestHex ? { artifactDigestHex } : {}),
    ...(screenshotRef ? { screenshotRef } : {}),
    ...(options.sceneAudit ? { sceneAudit: options.sceneAudit } : {}),
    ...(options.inputExercised !== undefined ? { inputExercised: options.inputExercised } : {}),
    ...(options.localizedInteractionVerified !== undefined
      ? { localizedInteractionVerified: options.localizedInteractionVerified }
      : {}),
    expectsCanvasMotion: options.expectsCanvasMotion ?? parsedRaw?.expectsCanvasMotion ?? false,
  });
  findings.push(...canvasEval.issues);

  // Mobile Ergonomics Policy Evaluation (portrait & landscape mobile) & Desktop Virtual Touch Leak Gate
  const rawControls = parsedRaw?.controls ?? [];
  const gameplayTouchControls = rawControls.filter((c) => c.isTouch && !isShellChromeControlSummary(c));
  const declaredGestureRegions = (parsedRaw?.declaredGestureRegions ?? []).filter((g) => g.visible !== false &&
    Boolean(g.actionIds?.length) && g.rectCss[2] >= 44 && g.rectCss[3] >= 44 &&
    (!options.mobileControlProfile || g.paradigm === options.mobileControlProfile.paradigm ||
      (viewport === "mobile-landscape" && options.mobileControlProfile.paradigm === "one-thumb-gesture" && g.paradigm === "split-gesture-fighter")));

  const effectiveHasTouch = options.hasTouch !== undefined ? options.hasTouch : isMobileVp;
  if (options.enforceDesktopNoTouchControls && !effectiveHasTouch && parsedRaw?.probeDetected) {
    const VIRTUAL_TOUCH_FALLBACK_RE =
      /(?:^|[.#_-])(?:pm-orig-touch|touch-btn|touch_btn|touch-controls|touch-pad|touchbar|dpad|joystick|virtual-pad|mobile-btn|mobile-ctrl|mobile-pad|touch-(?:left|right|up|down|boost|gas|brake|jump|fire|forward|reverse|action|drift|dash))/i;
    const leakedDomOrCanvasControls = rawControls.filter((c) => {
      if (isShellChromeControlSummary(c)) return false;
      if (c.isVirtualTouchControl === true) return true;
      if (c.isVirtualTouchControl === false) return false;
      return c.isTouch && VIRTUAL_TOUCH_FALLBACK_RE.test(`${c.target} ${c.label}`);
    });
    const leakedGestureRegions = (parsedRaw.declaredGestureRegions ?? []).filter((g) => g.visible !== false);
    const seenLeakTargets = new Set<string>();
    for (const leaked of leakedDomOrCanvasControls) {
      const target = sanitizeDomToken(leaked.target || leaked.label, "touch-control");
      if (seenLeakTargets.has(target)) continue;
      seenLeakTargets.add(target);
      findings.push({
        ...baseIssueFields,
        code: "DESKTOP_TOUCH_CONTROLS_LEAKED",
        severity: "blocking",
        confidence: "confirmed",
        target,
        rectCss: leaked.rectCss,
        hint: sanitizeDiagnosticText(
          `Virtual touch control "${target}" is visible on non-touch desktop (${clientWidth}x${clientHeight}); hide mobile touch controls unless navigator.maxTouchPoints > 0 or coarse pointer is active.`,
        ),
      });
    }
    for (const region of leakedGestureRegions) {
      const target = sanitizeDomToken(region.id, "gesture-zone");
      if (seenLeakTargets.has(target)) continue;
      seenLeakTargets.add(target);
      findings.push({
        ...baseIssueFields,
        code: "DESKTOP_TOUCH_CONTROLS_LEAKED",
        severity: "blocking",
        confidence: "confirmed",
        target,
        rectCss: region.rectCss,
        hint: sanitizeDiagnosticText(
          `Virtual touch/gesture zone "${target}" is visible on non-touch desktop (${clientWidth}x${clientHeight}); mount touch zones only when real touch capability is present.`,
        ),
      });
    }
  }

  if (isMobileVp && parsedRaw?.probeDetected) {
    const isPortrait = viewport === "mobile";
    const profile = options.mobileControlProfile;
    const strictErgonomics = Boolean(
      options.enforceMobileErgonomics ||
      profile ||
      (options.uiCraftProfile && options.uiCraftProfile !== "advisory"),
    );
    const isFighting = Boolean(
      profile?.isFighting ||
      profile?.paradigm === "one-thumb-gesture" ||
      profile?.paradigm === "split-gesture-fighter" ||
      options.uiCraftProfile === "fighting-ui-v1",
    );

    const splitCluster = !isFighting && layoutStable && Math.abs(vv.scale - 1) <= 0.01 &&
      !parsedRaw.overlappingControls.length && !parsedRaw.undersizedTouchButtons.length &&
      !parsedRaw.sub44TouchButtons?.length && !safeAreaViolations.length &&
      hasSplitActionCluster(gameplayTouchControls, safeRectCss, profile);
    const policyCap = splitCluster ? 5 : isPortrait ? (strictErgonomics ? (isFighting ? 1 : 2) : 4)
      : (strictErgonomics ? (isFighting ? 2 : 3) : 5);
    const profileCap = isPortrait ? profile?.maxConcurrentButtonsPortrait : profile?.maxConcurrentButtonsLandscape;
    const maxButtons = Math.min(policyCap, profile?.paradigm === "direct-manipulation" ? 0 : profileCap ?? policyCap);
    // Preserve backward compatibility for frozen untagged legacy templates (5-6 buttons warn; >6 sprawl blocks).
    const legacyBlockingButtonCap = 6;

    if (gameplayTouchControls.length > maxButtons) {
      const blockingCapExceeded = strictErgonomics || gameplayTouchControls.length > legacyBlockingButtonCap;
      findings.push({
        ...baseIssueFields,
        code: "MOBILE_BUTTON_CAP_EXCEEDED",
        severity: blockingCapExceeded && layoutStable ? "blocking" : "warning",
        confidence: "confirmed",
        target: `${viewport}-gameplay-buttons`,
        rectCss: safeRectCss,
        hint: buttonLimitHint(gameplayTouchControls.length, maxButtons, strictErgonomics ? maxButtons : legacyBlockingButtonCap),
      });
    }

    // Ban dual persistent gameplay pads in Portrait (blocking for modern/strict profiles; advisory warning for untagged legacy templates)
    if (!splitCluster && isPortrait && gameplayTouchControls.length >= 2 && safeRectCss[2] > 0) {
      const midX = safeRectCss[0] + safeRectCss[2] * 0.5;
      const leftPad = gameplayTouchControls.filter((c) => c.rectCss[0] + c.rectCss[2] * 0.5 < midX - 24);
      const rightPad = gameplayTouchControls.filter((c) => c.rectCss[0] + c.rectCss[2] * 0.5 > midX + 24);
      const hasDualPads = strictErgonomics
        ? leftPad.length >= 1 && rightPad.length >= 1
        : leftPad.length >= 2 && rightPad.length >= 2;
      if (hasDualPads) {
        findings.push({
          ...baseIssueFields,
          code: "MOBILE_DUAL_PADS_IN_PORTRAIT",
          severity: strictErgonomics && layoutStable ? "blocking" : "warning",
          confidence: "confirmed",
          target: "portrait-dual-pads",
          rectCss: safeRectCss,
          hint: sanitizeDiagnosticText(
            `Portrait mobile (${clientWidth}x${clientHeight}) mounts dual persistent left (${leftPad.length}) and right (${rightPad.length}) gameplay pads; use one-thumb gesture, drag-steer, or direct manipulation.`,
          ),
        });
      }
    }

    if (strictErgonomics) {
      // Cap persistent gameplay chrome union area <= 15% of safe play view
      const safeAreaPx = safeRectCss[2] * safeRectCss[3];
      if (safeAreaPx > 0) {
        const chromeRects: CssRectTuple[] = [
          ...rawControls.map((c) => c.rectCss),
          ...(parsedRaw.hudElements ?? []).map((h) => h.rectCss),
        ].filter((r) => !(r[2] >= vv.width * 0.9 && r[3] >= vv.height * 0.9));
        const unionArea = computeRectUnionArea(chromeRects);
        const chromeRatio = unionArea / safeAreaPx;
        const maxChromeRatio = Math.min(profile?.maxChromeAreaRatio ?? 1, UI_LAYOUT_AUDIT_DEFAULTS.mobileMaxChromeAreaRatio);
        if (chromeRatio > maxChromeRatio) {
          findings.push({
            ...baseIssueFields,
            code: "MOBILE_CHROME_BUDGET_EXCEEDED",
            severity: layoutStable ? "blocking" : "warning",
            confidence: "confirmed",
            target: `${viewport}-chrome-union`,
            rectCss: safeRectCss,
            hint: sanitizeDiagnosticText(
              `Persistent gameplay chrome occupies ${(chromeRatio * 100).toFixed(1)}% of safe play view (limit ${(maxChromeRatio * 100).toFixed(0)}%); reduce persistent cards/buttons to keep the world open.`,
            ),
          });
        }
      }

      // Check >= 8px gap between separately tappable adjacent gameplay buttons
      for (let i = 0; i < gameplayTouchControls.length; i++) {
        const a = gameplayTouchControls[i]!;
        for (let j = i + 1; j < gameplayTouchControls.length; j++) {
          const b = gameplayTouchControls[j]!;
          const separation = controlGap(a.rectCss, b.rectCss);
          if (separation < UI_LAYOUT_AUDIT_DEFAULTS.mobileMinAdjacentGapPx - 0.01) {
            findings.push({
              ...baseIssueFields,
              code: "TOUCH_TARGET_SPACING_TOO_TIGHT",
              severity: layoutStable ? "blocking" : "warning",
              confidence: "confirmed",
              target: a.target,
              blocker: b.target,
              rectCss: a.rectCss,
              hint: sanitizeDiagnosticText(
                `Gap between "${a.target}" and "${b.target}" is ${round1(separation)}px (<8px minimum); add >=8px spacing.`,
              ),
            });
          }
        }
      }

      // Verify portrait primary gameplay touch targets sit inside 65%-90% lower thumb reach band
      if (isPortrait && safeRectCss[3] > 0) {
        const safeTop = safeRectCss[1];
        const safeH = safeRectCss[3];
        for (const btn of gameplayTouchControls) {
          const centerY = btn.rectCss[1] + btn.rectCss[3] * 0.5;
          const yRatio = (centerY - safeTop) / safeH;
          if (
            yRatio < UI_LAYOUT_AUDIT_DEFAULTS.mobilePortraitThumbReachMin ||
            yRatio > UI_LAYOUT_AUDIT_DEFAULTS.mobilePortraitThumbReachMax
          ) {
            findings.push({
              ...baseIssueFields,
              code: "TOUCH_REACH_ZONE_VIOLATION",
              severity: layoutStable ? "blocking" : "warning",
              confidence: "confirmed",
              target: btn.target,
              rectCss: btn.rectCss,
              hint: sanitizeDiagnosticText(
                `Portrait touch target "${btn.target}" sits at ${Math.round(yRatio * 100)}% of safe height (expected 65%-90% comfortable lower thumb band).`,
              ),
            });
          }
        }
      }
    }
  }

  const blockingFindings = findings.filter((f) => f.severity === "blocking");
  const fixHints = rankAndCapUiLayoutFixHints(
    findings,
    options.maxFixHints ?? UI_LAYOUT_AUDIT_DEFAULTS.maxFixHints,
  );

  // Per-dimension statuses ("passed" | "failed" | "unverified")
  const hasDomProbe = Boolean(parsedRaw?.probeDetected);
  const touchProbe = options.gameplayTouchProbe;
  const hasDeclaredGestureControl = touchProbe?.gameplayTarget === true && declaredGestureRegions.some(({ rectCss: [x, y, width, height] }) =>
    touchProbe.x >= Math.max(x, safeRectCss[0]) && touchProbe.x < Math.min(x + width, safeRectCss[0] + safeRectCss[2]) &&
    touchProbe.y >= Math.max(y, safeRectCss[1]) && touchProbe.y < Math.min(y + height, safeRectCss[1] + safeRectCss[3]));

  const geometryFailed = blockingFindings.some(
    (f) => f.code === "HUD_OFFSCREEN_CLIPPED" || f.code === "TEXT_OVERFLOW_CLIPPED",
  );
  const occlusionFailed = blockingFindings.some(
    (f) => f.code === "TOUCH_CONTROL_OCCLUDED" || f.code === "CONTROL_OVERLAP_BLOCKED",
  );
  const touchFailed = blockingFindings.some(
    (f) =>
      f.code === "TOUCH_TARGET_TOO_SMALL" ||
      f.code === "MOBILE_DUAL_PADS_IN_PORTRAIT" ||
      f.code === "MOBILE_BUTTON_CAP_EXCEEDED" ||
      f.code === "MOBILE_CHROME_BUDGET_EXCEEDED" ||
      f.code === "TOUCH_TARGET_SPACING_TOO_TIGHT" ||
      f.code === "TOUCH_REACH_ZONE_VIOLATION" ||
      f.code === "DESKTOP_TOUCH_CONTROLS_LEAKED",
  );
  const safeAreaFailed = blockingFindings.some((f) => f.code === "SAFE_AREA_VIOLATION");

  const hasDeclaredLayout = Boolean(parsedRaw?.hasExplicitAuditMarkers);
  const domVerified = hasDomProbe && layoutStable && hasDeclaredLayout;
  const unscaledMobileViewport = isMobileVp && Math.abs(vv.scale - 1) <= 0.01;
  const hasHitSample = Boolean(parsedRaw?.elementsFromPointAvailable &&
    (parsedRaw.hitSampledControlCount ?? (parsedRaw.overlappingControls.some(o => o.hitConfirmed) ? 1 : 0)) > 0);
  const touchErgonomicsPassed =
    domVerified &&
    unscaledMobileViewport &&
    (gameplayTouchControls.length > 0 || hasDeclaredGestureControl) &&
    !findings.some(
      (f) =>
        f.code === "TOUCH_TARGET_TOO_SMALL" ||
        f.code === "MOBILE_DUAL_PADS_IN_PORTRAIT" ||
        f.code === "MOBILE_BUTTON_CAP_EXCEEDED" ||
        f.code === "MOBILE_CHROME_BUDGET_EXCEEDED" ||
        f.code === "TOUCH_TARGET_SPACING_TOO_TIGHT" ||
        f.code === "TOUCH_REACH_ZONE_VIOLATION",
    );
  const dimensions: UiLayoutAuditDimensions = {
    geometryAndClipping: geometryFailed ? "failed" : domVerified ? "passed" : "unverified",
    hitOcclusion: !hasDomProbe
      ? "unverified"
      : occlusionFailed
        ? "failed"
        : domVerified && (hasHitSample || hasDeclaredGestureControl) ? "passed" : "unverified",
    touchErgonomics: !hasDomProbe
      ? "unverified"
      : touchFailed
        ? "failed"
        : !isMobileVp
          ? "unverified"
          : touchErgonomicsPassed
            ? "passed" : "unverified",
    safeArea: !hasDomProbe
      ? "unverified"
      : safeAreaFailed
        ? "failed"
        : !isMobileVp || (domVerified && unscaledMobileViewport && hasAnySafeInset(effectiveInsets) &&
            safeRectCss[2] > 0 && safeRectCss[3] > 0 && safeAreaViolations.length === 0)
          ? "passed" : "unverified",
    canvasCredibility: canvasEval.report.status,
    contractDeclaration: parsedRaw?.hasExplicitAuditMarkers ? "passed" : "unverified",
  };

  // Legacy issues strings (sanitized & bounded) preserving exact backward compatibility
  const legacyIssues: string[] = [];
  if (parsedRaw && parsedRaw.clientWidth > 0 && horizontalOverflowPx > 1 && parsedRaw.horizontalOverflowConfirmed !== false) {
    legacyIssues.push(
      `Horizontal viewport overflow: scrollWidth=${parsedRaw.scrollWidth} > clientWidth=${parsedRaw.clientWidth}`,
    );
  }
  const undersizedTouchButtons = (parsedRaw?.undersizedTouchButtons ?? []).map((b) => ({
    label: sanitizeDomToken(b.label, "touch-control"),
    width: round1(b.width),
    height: round1(b.height),
  }));
  const clippedHudElements = (parsedRaw?.clippedHudElements ?? []).map((c) => ({
    label: sanitizeDomToken(c.label, "hud"),
    reason: sanitizeDiagnosticText(c.reason, UI_LAYOUT_AUDIT_DEFAULTS.maxReasonLength),
  }));
  const overlappingControls = (parsedRaw?.overlappingControls ?? []).map((o) => ({
    a: sanitizeDomToken(o.a, "control"),
    b: sanitizeDomToken(o.b, "overlay"),
    overlapRatio: Number(o.overlapRatio.toFixed(3)),
    ...(o.hitConfirmed !== undefined ? { hitConfirmed: o.hitConfirmed } : {}),
    ...(o.blocker ? { blocker: sanitizeDomToken(o.blocker, "overlay") } : {}),
  }));

  if (undersizedTouchButtons.length > 0) {
    legacyIssues.push(
      `Undersized touch buttons (<36px): ${undersizedTouchButtons
        .slice(0, 5)
        .map((b) => `${b.label}(${b.width}x${b.height})`)
        .join(", ")}`,
    );
  }
  if (clippedHudElements.length > 0) {
    legacyIssues.push(
      `Clipped HUD text: ${clippedHudElements
        .slice(0, 5)
        .map((c) => `${c.label}:${c.reason}`)
        .join(", ")}`,
    );
  }
  if (overlappingControls.length > 0) {
    legacyIssues.push(
      `Overlapping touch/HUD controls: ${overlappingControls
        .slice(0, 5)
        .map((o) => `${o.a}<->${o.b}`)
        .join(", ")}`,
    );
  }
  for (const f of blockingFindings) {
    const tagged = `[${f.code}] ${f.target}${f.blocker ? ` blocked by ${f.blocker}` : ""}: ${f.hint}`;
    if (
      f.code === "SAFE_AREA_VIOLATION" ||
      f.code === "CANVAS_BLACK_OR_FROZEN" ||
      f.code === "CANVAS_OVEREXPOSED" ||
      f.code === "HUD_OFFSCREEN_CLIPPED" ||
      f.code === "DESKTOP_TOUCH_CONTROLS_LEAKED" ||
      legacyIssues.length === 0
    ) {
      if (!legacyIssues.includes(tagged)) legacyIssues.push(tagged);
    }
  }
  // If raw report came from a legacy saved payload with custom `issues` and zero structured findings, preserve them
  if (findings.length === 0 && parsedRaw?.horizontalOverflowConfirmed === undefined && parsedRaw?.issues.length) {
    for (const issue of parsedRaw.issues.slice(0, 8)) {
      const safe = sanitizeDiagnosticText(issue, UI_LAYOUT_AUDIT_DEFAULTS.maxHintLength);
      if (safe && !legacyIssues.includes(safe)) legacyIssues.push(safe);
    }
  }

  const passed = blockingFindings.length === 0 &&
    !(parsedRaw?.horizontalOverflowConfirmed === undefined && parsedRaw?.passed === false &&
      findings.length === 0 && parsedRaw.issues.length > 0 && !parsedRaw.undersizedTouchButtons.length);

  return {
    probeDetected: hasDomProbe || canvasEval.report.playingSampleCount > 0,
    viewport,
    phase,
    ...(tick !== undefined ? { tick } : {}),
    ...(artifactDigestHex ? { artifactDigestHex } : {}),
    clientWidth,
    clientHeight,
    scrollWidth: parsedRaw?.scrollWidth ?? clientWidth,
    horizontalOverflowPx,
    visualViewport: vv,
    safeRectCss,
    safeAreaInsets: effectiveInsets,
    safeAreaSource,
    viewportFit: parsedRaw?.viewportFit ?? null,
    ...(parsedRaw?.fontsReady !== undefined ? { fontsReady: parsedRaw.fontsReady } : {}),
    hasExplicitAuditMarkers: Boolean(parsedRaw?.hasExplicitAuditMarkers),
    undersizedTouchButtons,
    clippedHudElements,
    overlappingControls,
    ...(offscreenElements.length > 0 ? { offscreenElements } : {}),
    ...(safeAreaViolations.length > 0 ? { safeAreaViolations } : {}),
    canvasCredibility: canvasEval.report,
    dimensions,
    findings,
    fixHints,
    issues: legacyIssues.slice(0, 10),
    passed,
  };
}

function parseRawUiLayoutAuditSnapshot(raw: unknown): RawUiLayoutAuditSnapshot | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.probeDetected !== "boolean") return undefined;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0);

  const undersizedTouchButtons = Array.isArray(r.undersizedTouchButtons)
    ? r.undersizedTouchButtons
        .filter(
          (x): x is Record<string, unknown> =>
            Boolean(
              x &&
                typeof x === "object" &&
                typeof (x as Record<string, unknown>).label === "string" &&
                typeof (x as Record<string, unknown>).width === "number" &&
                typeof (x as Record<string, unknown>).height === "number",
            ),
        )
        .slice(0, 32)
        .map((x) => ({
          label: sanitizeDomToken(x.label, "touch-control"),
          ...(typeof x.target === "string" ? { target: sanitizeDomToken(x.target, "touch-control") } : {}),
          width: num(x.width),
          height: num(x.height),
          ...(x.rectCss ? { rectCss: normalizeRectTuple(x.rectCss) } : {}),
          ...(typeof x.explicitControl === "boolean" ? { explicitControl: x.explicitControl } : {}),
        }))
    : [];

  const sub44TouchButtons = Array.isArray(r.sub44TouchButtons)
    ? r.sub44TouchButtons
        .filter(
          (x): x is Record<string, unknown> =>
            Boolean(
              x &&
                typeof x === "object" &&
                typeof (x as Record<string, unknown>).label === "string" &&
                typeof (x as Record<string, unknown>).width === "number" &&
                typeof (x as Record<string, unknown>).height === "number",
            ),
        )
        .slice(0, 32)
        .map((x) => ({
          label: sanitizeDomToken(x.label, "touch-control"),
          ...(typeof x.target === "string" ? { target: sanitizeDomToken(x.target, "touch-control") } : {}),
          width: num(x.width),
          height: num(x.height),
          ...(x.rectCss ? { rectCss: normalizeRectTuple(x.rectCss) } : {}),
          ...(typeof x.explicitControl === "boolean" ? { explicitControl: x.explicitControl } : {}),
        }))
    : undefined;

  const clippedHudElements: RawUiLayoutClippedRecord[] = Array.isArray(r.clippedHudElements)
    ? r.clippedHudElements
        .filter(
          (x): x is Record<string, unknown> =>
            Boolean(
              x &&
                typeof x === "object" &&
                typeof (x as Record<string, unknown>).label === "string" &&
                typeof (x as Record<string, unknown>).reason === "string",
            ),
        )
        .slice(0, 32)
        .map((x) => ({
          label: sanitizeDomToken(x.label, "hud"),
          ...(typeof x.target === "string" ? { target: sanitizeDomToken(x.target, "hud") } : {}),
          ...(x.rectCss ? { rectCss: normalizeRectTuple(x.rectCss) } : {}),
          reason: sanitizeDiagnosticText(x.reason, UI_LAYOUT_AUDIT_DEFAULTS.maxReasonLength),
          ...(x.kind === "text" || x.kind === "offscreen" || x.kind === "ancestor" || x.kind === "overlap" ? { kind: x.kind } : {}),
          ...(typeof x.blocker === "string" ? { blocker: sanitizeDomToken(x.blocker, "hud") } : {}),
          ...(typeof x.explicit === "boolean" ? { explicit: x.explicit } : {}),
          ...(typeof x.completelyOffscreen === "boolean" ? { completelyOffscreen: x.completelyOffscreen } : {}),
        }))
    : [];

  const overlappingControls: RawUiLayoutOverlapRecord[] = Array.isArray(r.overlappingControls)
    ? r.overlappingControls
        .filter(
          (x): x is Record<string, unknown> =>
            Boolean(
              x &&
                typeof x === "object" &&
                typeof (x as Record<string, unknown>).a === "string" &&
                typeof (x as Record<string, unknown>).b === "string" &&
                typeof (x as Record<string, unknown>).overlapRatio === "number",
            ),
        )
        .slice(0, 32)
        .map((x) => ({
          a: sanitizeDomToken(x.a, "control"),
          b: sanitizeDomToken(x.b, "overlay"),
          ...(typeof x.target === "string" ? { target: sanitizeDomToken(x.target, "control") } : {}),
          ...(typeof x.blocker === "string" ? { blocker: sanitizeDomToken(x.blocker, "overlay") } : {}),
          ...(x.rectCss ? { rectCss: normalizeRectTuple(x.rectCss) } : {}),
          ...(typeof x.targetAction === "string" ? { targetAction: sanitizeDomToken(x.targetAction) } : {}),
          ...(typeof x.blockerAction === "string" ? { blockerAction: sanitizeDomToken(x.blockerAction) } : {}),
          ...(x.blockerRectCss ? { blockerRectCss: normalizeRectTuple(x.blockerRectCss) } : {}),
          overlapRatio: Math.min(1, num(x.overlapRatio)),
          ...(typeof x.hitConfirmed === "boolean" ? { hitConfirmed: x.hitConfirmed } : {}),
          ...(typeof x.isTouchTarget === "boolean" ? { isTouchTarget: x.isTouchTarget } : {}),
          ...(typeof x.explicitControl === "boolean" ? { explicitControl: x.explicitControl } : {}),
          ...(x.fullyBlocked === true ? { fullyBlocked: true } : {}),
        }))
    : [];

  const offscreenElements: RawUiLayoutOffscreenRecord[] | undefined = Array.isArray(r.offscreenElements)
    ? r.offscreenElements
        .filter(
          (x): x is Record<string, unknown> =>
            Boolean(x && typeof x === "object" && typeof (x as Record<string, unknown>).target === "string"),
        )
        .slice(0, 32)
        .map((x) => ({
          target: sanitizeDomToken(x.target, "hud"),
          ...(typeof x.label === "string" ? { label: sanitizeDomToken(x.label, "hud") } : {}),
          rectCss: normalizeRectTuple(x.rectCss),
          reason: sanitizeDiagnosticText(x.reason ?? "outside viewport", UI_LAYOUT_AUDIT_DEFAULTS.maxReasonLength),
          ...(typeof x.completelyOffscreen === "boolean" ? { completelyOffscreen: x.completelyOffscreen } : {}),
          ...(typeof x.explicit === "boolean" ? { explicit: x.explicit } : {}),
        }))
    : undefined;

  const safeAreaViolations: RawUiLayoutSafeAreaViolation[] | undefined = Array.isArray(r.safeAreaViolations)
    ? r.safeAreaViolations
        .filter(
          (x): x is Record<string, unknown> =>
            Boolean(
              x &&
                typeof x === "object" &&
                typeof (x as Record<string, unknown>).target === "string" &&
                ["top", "right", "bottom", "left"].includes(String((x as Record<string, unknown>).edge)),
            ),
        )
        .slice(0, 32)
        .map((x) => ({
          target: sanitizeDomToken(x.target, "control"),
          rectCss: normalizeRectTuple(x.rectCss),
          edge: x.edge as "top" | "right" | "bottom" | "left",
          overlapPx: num(x.overlapPx),
          isControl: Boolean(x.isControl ?? true),
          explicitHud: Boolean(x.explicitHud),
          ...(typeof x.explicitControl === "boolean" ? { explicitControl: x.explicitControl } : {}),
        }))
    : undefined;

  const parseElementList = (arr: unknown): RawAuditElementSummary[] | undefined => {
    if (!Array.isArray(arr)) return undefined;
    return arr
      .filter(
        (x): x is Record<string, unknown> =>
          Boolean(x && typeof x === "object" && typeof (x as Record<string, unknown>).target === "string"),
      )
      .slice(0, 48)
      .map((x) => ({
        target: sanitizeDomToken(x.target, "element"),
        label: sanitizeDomToken(x.label ?? x.target, "element"),
        rectCss: normalizeRectTuple(x.rectCss),
        isTouch: Boolean(x.isTouch),
        ...(typeof x.isVirtualTouchControl === "boolean" ? { isVirtualTouchControl: x.isVirtualTouchControl } : {}),
        isControl: Boolean(x.isControl),
        explicitControl: Boolean(x.explicitControl),
        explicitHud: Boolean(x.explicitHud),
        ...(typeof x.isShellChrome === "boolean" ? { isShellChrome: x.isShellChrome } : {}),
        ...(typeof x.group === "string" && x.group.trim() ? { group: sanitizeDomToken(x.group, "group") } : {}),
      }));
  };

  const controls = parseElementList(r.controls);
  const hudElements = parseElementList(r.hudElements);
  const declaredGestureRegions: RawDeclaredGestureRegion[] | undefined = Array.isArray(r.declaredGestureRegions)
    ? r.declaredGestureRegions
        .filter(
          (x): x is Record<string, unknown> =>
            Boolean(x && typeof x === "object" && typeof (x as Record<string, unknown>).id === "string"),
        )
        .slice(0, 16)
        .map((x) => ({
          id: sanitizeDomToken(x.id, "gesture-zone"),
          rectCss: normalizeRectTuple(x.rectCss),
          ...(typeof x.paradigm === "string" && x.paradigm.trim() ? { paradigm: sanitizeDomToken(x.paradigm, "gesture") } : {}),
          ...(Array.isArray(x.actionIds)
            ? {
                actionIds: x.actionIds
                  .filter((a): a is string => typeof a === "string" && a.trim().length > 0)
                  .slice(0, 12)
                  .map((a) => sanitizeDomToken(a, "action")),
              }
            : {}),
          visible: x.visible !== false,
        }))
    : undefined;
  const issues = Array.isArray(r.issues)
    ? r.issues
        .filter((x): x is string => typeof x === "string")
        .slice(0, 16)
        .map((x) => sanitizeDiagnosticText(x, UI_LAYOUT_AUDIT_DEFAULTS.maxHintLength))
        .filter(Boolean)
    : [];

  const vvRaw = r.visualViewport && typeof r.visualViewport === "object"
    ? (r.visualViewport as Record<string, unknown>)
    : undefined;
  const visualViewport = vvRaw
    ? {
        width: Math.round(num(vvRaw.width)),
        height: Math.round(num(vvRaw.height)),
        offsetLeft: roundInt(vvRaw.offsetLeft as number),
        offsetTop: roundInt(vvRaw.offsetTop as number),
        scale: typeof vvRaw.scale === "number" && Number.isFinite(vvRaw.scale) && vvRaw.scale > 0 ? vvRaw.scale : 1,
      }
    : undefined;

  const safeAreaInsets = r.safeAreaInsets ? normalizeSafeAreaInsets(r.safeAreaInsets) : undefined;
  const safeAreaSource =
    r.safeAreaSource === "env" || r.safeAreaSource === "injected" || r.safeAreaSource === "zero-emulated"
      ? r.safeAreaSource
      : undefined;
  const safeRectCss = r.safeRectCss ? normalizeRectTuple(r.safeRectCss) : undefined;

  return {
    probeDetected: r.probeDetected,
    clientWidth: Math.round(num(r.clientWidth)),
    ...(typeof r.clientHeight === "number" && Number.isFinite(r.clientHeight)
      ? { clientHeight: Math.max(0, Math.round(r.clientHeight)) }
      : {}),
    scrollWidth: Math.round(num(r.scrollWidth)),
    horizontalOverflowPx: Math.round(num(r.horizontalOverflowPx)),
    ...(typeof r.horizontalOverflowConfirmed === "boolean" ? { horizontalOverflowConfirmed: r.horizontalOverflowConfirmed } : {}),
    ...(typeof r.phase === "string" ? { phase: normalizePhase(r.phase) } : {}),
    ...(typeof r.tick === "number" && Number.isSafeInteger(r.tick) && r.tick >= 0 ? { tick: r.tick } : {}),
    ...(visualViewport ? { visualViewport } : {}),
    ...(safeAreaInsets ? { safeAreaInsets } : {}),
    ...(safeAreaSource ? { safeAreaSource } : {}),
    ...(safeRectCss ? { safeRectCss } : {}),
    ...(r.viewportFit === "auto" || r.viewportFit === "cover" || r.viewportFit === "contain" ? { viewportFit: r.viewportFit } : {}),
    ...(typeof r.fontsReady === "boolean" ? { fontsReady: r.fontsReady } : {}),
    ...(typeof r.elementsFromPointAvailable === "boolean"
      ? { elementsFromPointAvailable: r.elementsFromPointAvailable }
      : {}),
    ...(typeof r.hitSampledControlCount === "number" ? { hitSampledControlCount: num(r.hitSampledControlCount) } : {}),
    ...(typeof r.hasExplicitAuditMarkers === "boolean"
      ? { hasExplicitAuditMarkers: r.hasExplicitAuditMarkers }
      : {}),
    ...(r.expectsCanvasMotion === true ? { expectsCanvasMotion: true } : {}),
    undersizedTouchButtons,
    ...(sub44TouchButtons ? { sub44TouchButtons } : {}),
    clippedHudElements,
    overlappingControls,
    ...(offscreenElements ? { offscreenElements } : {}),
    ...(safeAreaViolations ? { safeAreaViolations } : {}),
    ...(controls ? { controls } : {}),
    ...(hudElements ? { hudElements } : {}),
    ...(declaredGestureRegions ? { declaredGestureRegions } : {}),
    issues,
    passed: typeof r.passed === "boolean" ? r.passed : issues.length === 0,
  };
}

/**
 * Backward-compatible parser for `UiLayoutAuditReport` (used by legacy callers & saved reports).
 */
export function parseUiLayoutAuditReport(
  raw: unknown,
  options?: UiLayoutAuditPolicyOptions,
): UiLayoutAuditReport | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if (options && Object.keys(options).length > 0) {
    return evaluateUiLayoutAudit(raw, options);
  }
  const r = raw as Record<string, unknown>;
  const evaluated = evaluateUiLayoutAudit(raw, {
    ...(r.viewport === "desktop" || r.viewport === "mobile" ? { viewport: r.viewport } : {}),
    ...(typeof r.artifactDigestHex === "string" ? { artifactDigestHex: r.artifactDigestHex } : {}),
  });
  const dimensions = UiLayoutAuditDimensionsSchema.safeParse(r.dimensions);
  if (!evaluated || !dimensions.success || !Array.isArray(r.findings)) return evaluated;
  const findings = r.findings.slice(0, 256).flatMap(item => sanitizeUiLayoutIssue(item) ?? []);
  const canvas = r.canvasCredibility as Partial<CanvasCredibilityReport> | undefined;
  const canvasCredibility = {
    status: dimensions.data.canvasCredibility,
    sampleCount: Math.max(0, roundInt(canvas?.sampleCount ?? 0)),
    playingSampleCount: Math.max(0, roundInt(canvas?.playingSampleCount ?? 0)),
    maxConsecutiveNearBlack: Math.max(0, roundInt(canvas?.maxConsecutiveNearBlack ?? 0)),
    maxConsecutiveOverexposed: Math.max(0, roundInt(canvas?.maxConsecutiveOverexposed ?? 0)),
  };
  return {
    ...evaluated,
    dimensions: dimensions.data,
    canvasCredibility,
    findings,
    fixHints: rankAndCapUiLayoutFixHints(findings),
    passed: r.passed === true && !Object.values(dimensions.data).includes("failed") &&
      !findings.some(f => f.severity === "blocking"),
  };
}

/**
 * Browser-evaluated pure `<canvas>` sampler (separate from full-page DOM HUD screenshots).
 * Reads downsampled RGBA pixels from the largest visible `<canvas>` via an offscreen 2D buffer
 * so bright HUD overlays cannot mask a dead-black, overexposed, or frozen gameplay canvas.
 */
export const IN_PAGE_COLLECT_PURE_CANVAS_FN = String.raw`((readSnapshot = () =>
  typeof window !== "undefined" && typeof window.__PRESSMAKE__?.getSnapshot === "function"
    ? window.__PRESSMAKE__.getSnapshot() : null
) => {
  try {
    const doc = typeof document !== "undefined" ? document : null;
    if (!doc || typeof doc.querySelectorAll !== "function" || typeof doc.createElement !== "function") return null;
    const canvases = doc.querySelectorAll("canvas");
    let target = null;
    let bestArea = 0;
    let secondArea = 0;
    const vw = typeof innerWidth === "number" ? innerWidth : 0;
    const vh = typeof innerHeight === "number" ? innerHeight : 0;
    for (let i = 0; i < canvases.length; i++) {
      const c = canvases[i];
      if (!c || c.width < 2 || c.height < 2) continue;
      if (typeof c.checkVisibility === "function" && !c.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const rect = typeof c.getBoundingClientRect === "function" ? c.getBoundingClientRect() : null;
      if (!rect || rect.width < 2 || rect.height < 2) continue;
      const visW = vw > 0 ? Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0)) : rect.width;
      const visH = vh > 0 ? Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0)) : rect.height;
      const area = visW * visH;
      if (area > bestArea) { secondArea = bestArea; bestArea = area; target = c; }
      else secondArea = Math.max(secondArea, area);
    }
    if (!target || bestArea < vw * vh * 0.1 || secondArea >= bestArea * 0.5 ||
        globalThis.__pmCanReadCanvasForAudit?.(target) !== true) return null;
    const style = getComputedStyle(target);
    if (style.filter !== "none" || style.mixBlendMode !== "normal") return null;
    const cols = 64;
    const rows = 36;
    const off = doc.createElement("canvas");
    off.width = cols;
    off.height = rows;
    const ctx = off.getContext && off.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.clearRect(0, 0, cols, rows);
    ctx.drawImage(target, 0, 0, cols, rows);
    const data = ctx.getImageData(0, 0, cols, rows).data;
    const snap = readSnapshot();
    const rect = target.getBoundingClientRect();
    const lumaMatrix = new Float32Array(cols * rows);
    const opaqueMask = new Uint8Array(cols * rows);
    const lumas = [];
    const bins = new Set();
    let sampledPixels = cols * rows;
    let opaquePixels = 0;
    let fullyOpaquePixels = 0;
    let sumLuma = 0;
    let nearBlackCount = 0;
    let clippedWhiteCount = 0;
    for (let i = 0; i < sampledPixels; i++) {
      const base = i * 4;
      const a = data[base + 3];
      if (a < 16) continue;
      if (a >= 240) fullyOpaquePixels += 1;
      opaqueMask[i] = 1;
      opaquePixels += 1;
      const r = data[base], g = data[base + 1], b = data[base + 2];
      const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      lumaMatrix[i] = luma;
      lumas.push(luma);
      sumLuma += luma;
      if (luma <= 0.03) nearBlackCount += 1;
      if (r >= 248 && g >= 248 && b >= 248) clippedWhiteCount += 1;
      bins.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
    }
    const opaqueRatio = sampledPixels > 0 ? fullyOpaquePixels / sampledPixels : 0;
    let edgePairs = 0;
    let edgeHits = 0;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const cell = y * cols + x;
        if (!opaqueMask[cell]) continue;
        const check = (other) => {
          if (!opaqueMask[other]) return;
          edgePairs += 1;
          const dL = Math.abs(lumaMatrix[cell] - lumaMatrix[other]);
          const b1 = cell * 4, b2 = other * 4;
          const maxCh = Math.max(
            Math.abs(data[b1] - data[b2]),
            Math.abs(data[b1 + 1] - data[b2 + 1]),
            Math.abs(data[b1 + 2] - data[b2 + 2]),
          );
          if (dL >= 0.03 || maxCh >= 8) edgeHits += 1;
        };
        if (x + 1 < cols) check(cell + 1);
        if (y + 1 < rows) check(cell + cols);
      }
    }
    const rgbGrid = [];
    for (let gy = 0; gy < 9; gy++) {
      const py = Math.min(rows - 1, Math.floor(((gy + 0.5) * rows) / 9));
      for (let gx = 0; gx < 16; gx++) {
        const px = Math.min(cols - 1, Math.floor(((gx + 0.5) * cols) / 16));
        const base = (py * cols + px) * 4;
        const af = data[base + 3] / 255;
        rgbGrid.push(Math.round(data[base] * af), Math.round(data[base + 1] * af), Math.round(data[base + 2] * af));
      }
    }
    lumas.sort((a, b) => a - b);
    const q = (p) => lumas.length > 0 ? lumas[Math.min(lumas.length - 1, Math.floor((lumas.length - 1) * p))] : 0;
    const p10 = q(0.1), p50 = q(0.5), p90 = q(0.9), p99 = q(0.99);
    const dynamicRange = Math.max(p99 - p10, q(0.995) - q(0.01));
    const darkCandidate = nearBlackCount >= opaquePixels * ${UI_LAYOUT_AUDIT_DEFAULTS.nearBlackRatioThreshold};
    const brightCandidate = clippedWhiteCount >= opaquePixels * ${UI_LAYOUT_AUDIT_DEFAULTS.overexposedClippedWhiteThreshold};
    let sparseDetailVerified = false;
    if (opaqueRatio >= 0.95 && edgeHits === 0 && (darkCandidate || brightCandidate)) {
      const w = target.width, h = target.height;
      if (w * h > 4_194_304) return null;
      off.width = w;
      off.height = h;
      ctx.drawImage(target, 0, 0);
      const nativePixels = ctx.getImageData(0, 0, w, h).data;
      const center = ((rows >> 1) * cols + (cols >> 1)) * 4;
      sparseDetailVerified = (${hasSparseCanvasDetail.toString()})({ width: w, channels: 4, pixels: nativePixels },
        { minX: 0, minY: 0, maxX: w - 1, maxY: h - 1 }, [data[center], data[center + 1], data[center + 2]], darkCandidate);
    }
    let signature = 2166136261;
    for (const channel of data) signature = Math.imul(signature ^ channel, 16777619);
    let pixelSignature = (signature >>> 0).toString(16).padStart(8, "0");
    if (doc.documentElement?.getAttribute("data-pm-canvas-audit") === "responsive" ||
        doc.body?.getAttribute("data-pm-canvas-audit") === "responsive") {
      const rendered = target.toDataURL("image/png");
      signature = 2166136261;
      for (let i = 0; i < rendered.length; i++) signature = Math.imul(signature ^ rendered.charCodeAt(i), 16777619);
      pixelSignature += (signature >>> 0).toString(16).padStart(8, "0");
    }
    return {
      __pmPureCanvasSample: true,
      readable: opaqueRatio >= 0.05,
      source: "canvas-readback",
      phase: snap && typeof snap.phase === "string" ? snap.phase : "unknown",
      tick: snap && Number.isSafeInteger(snap.tick) ? snap.tick : undefined,
      seed: snap?.seed,
      sceneId: snap?.sceneId,
      rectCss: [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)],
      sampledPixels,
      opaqueRatio: Number(opaqueRatio.toFixed(4)),
      meanLuma: Number((opaquePixels > 0 ? sumLuma / opaquePixels : 0).toFixed(4)),
      p10Luma: Number(p10.toFixed(4)),
      p50Luma: Number(p50.toFixed(4)),
      p90Luma: Number(p90.toFixed(4)),
      p99Luma: Number(p99.toFixed(4)),
      dynamicRange: Number(dynamicRange.toFixed(4)),
      nearBlackRatio: Number((opaquePixels > 0 ? nearBlackCount / opaquePixels : 1).toFixed(4)),
      clippedWhiteRatio: Number((opaquePixels > 0 ? clippedWhiteCount / opaquePixels : 0).toFixed(4)),
      distinctColorBins: bins.size,
      edgeDensity: Number((edgePairs > 0 ? edgeHits / edgePairs : 0).toFixed(4)),
      sparseDetailVerified,
      pixelSignature,
      rgbGrid,
    };
  } catch {
    return null;
  }
})`;

export const IN_PAGE_SAMPLE_PURE_CANVAS_FN = IN_PAGE_COLLECT_PURE_CANVAS_FN + "()";

const IN_PAGE_GESTURE_ACTIONS = String.raw`
    const gestureActions = (ids) => Array.isArray(ids)
      ? [...new Set(ids.slice(0, 64).map(sanitizeId).filter(Boolean))].slice(0, 12) : [];
    const domGestureActions = el => {
      const raw = el.getAttribute("data-pm-action-ids") || el.getAttribute("data-pm-gesture-action-ids") ||
        el.getAttribute("data-pm-gesture-actions") ||
        el.getAttribute("data-pm-actions") || el.getAttribute("data-pm-action") || "";
      if (raw.length > 1024) return [];
      if (raw.trim().startsWith("[")) {
        try { return gestureActions(JSON.parse(raw)); } catch { return []; }
      }
      return gestureActions(raw.split(/[\s,]+/));
    };`;

// A DOM-only game may have no runtime layout registry. Probe the actual visible
// contact point and send it through the same native gesture and differential checks.
export async function findDomMobileGesture(
  view: ViewportPreset, evaluate: (script: string) => Promise<unknown>,
): Promise<GestureProbeSpec | undefined> {
  if (!view.hasTouch) return undefined;
  const hit = await evaluate(String.raw`(() => {
    const sanitizeId = id => typeof id === "string" && /^[A-Za-z0-9_#.:/\-]{1,48}$/.test(id) ? id : "";
    ${IN_PAGE_GESTURE_ACTIONS}
    const zones = document.querySelectorAll("[data-pm-gesture-zone], [data-pm-gesture-surface]");
    for (let i = 0; i < Math.min(zones.length, 64); i++) {
      const el = zones[i];
      const actionId = domGestureActions(el)[0];
      if (!actionId || el.matches(":disabled") || el.closest('[inert], [aria-disabled="true"]') ||
          !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (r.width < 44 || r.height < 44 || !el.contains(document.elementFromPoint(x, y))) continue;
      return { x, y, actionId, id: sanitizeId(el.id),
        paradigm: el.getAttribute("data-pm-gesture-surface") || el.getAttribute("data-pm-gesture-zone") };
    }
    return null;
  })()`) as { x: number; y: number; actionId: string; id: string; paradigm: string } | null;
  if (!hit || !(hit.x >= 0 && hit.x < view.width && hit.y >= 0 && hit.y < view.height)) return undefined;
  const from = { x: hit.x / (view.width - 1), y: hit.y / (view.height - 1) };
  const common = { from, actionId: hit.actionId, ...(hit.id ? { zoneId: hit.id } : {}) };
  if (hit.paradigm === "one-thumb-drag-steer" || hit.paradigm === "floating-stick-minimal-arc") {
    return { ...common, gestureType: "swipe", to: { x: Math.min(0.96, (hit.x + 58) / (view.width - 1)), y: from.y } };
  }
  return { ...common, gestureType: hit.paradigm === "steer-zones" ? "hold" : "tap" };
}

/**
 * Browser-evaluated DOM layout, hit-occlusion (`elementsFromPoint`), offscreen HUD/control,
 * mobile touch-target, and safe-area collector for all viewports (Desktop 1280x720 + Mobile 390x844).
 */
export const IN_PAGE_COLLECT_UI_LAYOUT_FN = String.raw`(function collectLayout(testInsets,
    readSnapshot = () => globalThis.__PRESSMAKE__?.getSnapshot?.(), view = globalThis, priorPairs) {
  const empty = () => ({
    probeDetected: false,
    clientWidth: 0,
    clientHeight: 0,
    scrollWidth: 0,
    horizontalOverflowPx: 0,
    undersizedTouchButtons: [],
    sub44TouchButtons: [],
    clippedHudElements: [],
    overlappingControls: [],
    offscreenElements: [],
    safeAreaViolations: [],
    controls: [],
    hudElements: [],
    issues: [],
    passed: true,
  });
  const previousSafeAreaCssVars = [];
  const restoreEnv = [];
  let rootStyle;
  let initiallyUnstyledRoot;
  try {
    const doc = view.document;
    if (!doc || typeof doc.querySelectorAll !== "function") return empty();
    const docEl = doc.documentElement;
    const body = doc.body;
    const clientWidth = Math.max(0, Math.round(docEl?.clientWidth || view.innerWidth || 0));
    const clientHeight = Math.max(0, Math.round(docEl?.clientHeight || view.innerHeight || 0));
    const vv = view.visualViewport;
    const vpLeft = vv && typeof vv.offsetLeft === "number" && Number.isFinite(vv.offsetLeft) ? Math.round(vv.offsetLeft) : 0;
    const vpTop = vv && typeof vv.offsetTop === "number" && Number.isFinite(vv.offsetTop) ? Math.round(vv.offsetTop) : 0;
    const vpWidth = vv && typeof vv.width === "number" && vv.width > 0 ? Math.round(vv.width) : clientWidth;
    const vpHeight = vv && typeof vv.height === "number" && vv.height > 0 ? Math.round(vv.height) : clientHeight;
    const vpScale = vv && typeof vv.scale === "number" && vv.scale > 0 ? Number(vv.scale.toFixed(3)) : 1;
    const vpRight = vpLeft + vpWidth;
    const vpBottom = vpTop + vpHeight;

    const issues = [];
    let horizontalOverflowConfirmed = false;

    const styleOf = view.getComputedStyle?.bind(view);
    const getAttr = (el, name) => (el && typeof el.getAttribute === "function" ? el.getAttribute(name) : null);
    const hasAttr = (el, name) => Boolean(el && typeof el.hasAttribute === "function" && el.hasAttribute(name));

    let viewportFit = null;
    try {
      const metas = doc.querySelectorAll("meta[name='viewport']");
      for (let i = 0; i < metas.length; i++) {
        const content = String(getAttr(metas[i], "content") || "");
        const m = /viewport-fit\s*=\s*([a-z]+)/i.exec(content);
        if (m && m[1]) viewportFit = m[1].toLowerCase();
      }
    } catch {}

    const parsePx = (v) => {
      const n = Number.parseFloat(String(v || "0"));
      return Number.isFinite(n) && n > 0 ? Math.min(200, Math.round(n)) : 0;
    };
    const envInsets = { top: 0, right: 0, bottom: 0, left: 0 };
    if (styleOf && body && typeof doc.createElement === "function" && typeof body.appendChild === "function") {
      let probe = null;
      try {
        probe = doc.createElement("div");
        probe.setAttribute("data-pm-audit-probe", "1");
        probe.style.cssText =
          "all:initial!important;position:fixed!important;top:0!important;left:0!important;visibility:hidden!important;" +
          "padding-top:env(safe-area-inset-top,0px)!important;padding-right:env(safe-area-inset-right,0px)!important;" +
          "padding-bottom:env(safe-area-inset-bottom,0px)!important;padding-left:env(safe-area-inset-left,0px)!important;";
        body.appendChild(probe);
        const pst = styleOf(probe);
        if (pst) {
          envInsets.top = parsePx(pst.paddingTop);
          envInsets.right = parsePx(pst.paddingRight);
          envInsets.bottom = parsePx(pst.paddingBottom);
          envInsets.left = parsePx(pst.paddingLeft);
        }
      } catch {}
      finally {
        try { if (probe && probe.parentNode) probe.parentNode.removeChild(probe); } catch {}
      }
    }

    const injectedInsets = {
      top: parsePx(testInsets?.top), right: parsePx(testInsets?.right),
      bottom: parsePx(testInsets?.bottom), left: parsePx(testInsets?.left),
    };

    const hasInjected = injectedInsets.top > 0 || injectedInsets.right > 0 || injectedInsets.bottom > 0 || injectedInsets.left > 0;
    const hasEnv = envInsets.top > 0 || envInsets.right > 0 || envInsets.bottom > 0 || envInsets.left > 0;
    const safeAreaInsets = {
      top: Math.max(envInsets.top, injectedInsets.top),
      right: Math.max(envInsets.right, injectedInsets.right),
      bottom: Math.max(envInsets.bottom, injectedInsets.bottom),
      left: Math.max(envInsets.left, injectedInsets.left),
    };
    const safeAreaSource = hasInjected ? "injected" : hasEnv ? "env" : "zero-emulated";
    const safeLeft = vpLeft + safeAreaInsets.left;
    const safeTop = vpTop + safeAreaInsets.top;
    const safeRight = vpRight - safeAreaInsets.right;
    const safeBottom = vpBottom - safeAreaInsets.bottom;
    const safeRectCss = [
      Math.round(safeLeft),
      Math.round(safeTop),
      Math.max(0, Math.round(safeRight - safeLeft)),
      Math.max(0, Math.round(safeBottom - safeTop)),
    ];

    if (hasInjected && typeof docEl?.style?.setProperty === "function") {
      // Chromium's zero-valued native env() ignores its fallback. Resolve
      // inset uses through the same verifier variables for this layout read.
      const bindInsets = (style, el) => {
        const original = style.cssText;
        const bound = original.replace(/env\(\s*safe-area-inset-(top|right|bottom|left)\b/g, "var(--pm-safe-area-inset-$1");
        if (bound === original) return;
        const inline = el?.getAttribute("style");
        restoreEnv.push(() => { if (el) el.setAttribute("style", inline); else style.cssText = original; });
        style.cssText = bound;
      };
      const visitRules = rules => {
        for (const rule of rules) {
          if (rule.style) bindInsets(rule.style);
          if (rule.cssRules) visitRules(rule.cssRules);
        }
      };
      for (const sheet of [...(doc.styleSheets || []), ...(doc.adoptedStyleSheets || [])]) {
        try { visitRules(sheet.cssRules); } catch {} // Cross-origin sheets are not readable.
      }
      for (const el of doc.querySelectorAll('[style*="safe-area-inset-"]')) {
        if (el.style?.cssText) bindInsets(el.style, el);
      }
      rootStyle = docEl.style;
      if (!hasAttr(docEl, "style")) initiallyUnstyledRoot = docEl;
      const inlineProperties = new Set(Array.from(rootStyle));
      for (const [edge, px] of Object.entries(safeAreaInsets)) {
        const prop = "--pm-safe-area-inset-" + edge;
        const value = rootStyle.getPropertyValue(prop);
        const priority = rootStyle.getPropertyPriority(prop);
        // CSSOM uses an empty string for both absent and empty declarations.
        const previousValue = value || (inlineProperties.has(prop) ? " " : null);
        previousSafeAreaCssVars.push([prop, previousValue, priority]);
        rootStyle.setProperty(prop, px + "px", "important");
      }
    }

    const scrollWidth = Math.max(
      0,
      Math.round(Math.max((docEl && docEl.scrollWidth) || 0, (body && body.scrollWidth) || 0)),
    );
    const horizontalOverflowPx = clientWidth > 0 ? Math.max(0, scrollWidth - clientWidth) : 0;

    const expectsCanvasMotion = getAttr(docEl, "data-pm-canvas-audit") === "responsive" ||
      getAttr(body, "data-pm-canvas-audit") === "responsive";
    const fontsReady = Boolean(!doc.fonts || doc.fonts.status === "loaded");

    const fullyOutside = rect => rect.right <= vpLeft + 1 || rect.left >= vpRight - 1 ||
      rect.bottom <= vpTop + 1 || rect.top >= vpBottom - 1;
    const clippingOverflow = value => value === "clip" || value === "hidden";
    const collapsedPanelIds = new Set();
    for (const toggle of [...doc.querySelectorAll('[aria-expanded="false"][aria-controls]')].slice(0, 128)) {
      if (getAttr(toggle, "aria-expanded") !== "false") continue;
      for (const id of String(getAttr(toggle, "aria-controls") || "").split(/\s+/)) {
        if (id) collapsedPanelIds.add(id);
      }
    }

    const cachedStyles = new WeakMap();
    const computed = el => {
      if (!styleOf) return null;
      if (!cachedStyles.has(el)) cachedStyles.set(el, styleOf(el));
      return cachedStyles.get(el);
    };

    const isElementVisible = (el, forHitTest = false) => {
      const ownStyle = computed(el);
      if (ownStyle?.visibility === "hidden" || ownStyle?.visibility === "collapse") return false;
      let cur = el;
      while (cur) {
        if (cur.hidden === true || cur.inert === true) return false;
        if (!forHitTest && String(getAttr(cur, "aria-hidden") || "").toLowerCase() === "true") return false;
        const tag = String(cur.tagName || "").toUpperCase();
        if (tag === "DIALOG" && !hasAttr(cur, "open")) return false;
        const st = computed(cur);
        if (st) {
          if (st.display === "none" || st.contentVisibility === "hidden" ||
              (st.opacity && Number(st.opacity) <= 0.05)) {
            return false;
          }
          const drawer = /(?:^|[-_\s])drawer(?:$|[-_\s])/i.test(String(cur.id || "") + " " + String(cur.className || ""));
          const closed = collapsedPanelIds.has(cur.id) || getAttr(cur, "data-state") === "closed" || getAttr(cur, "data-open") === "false" ||
            (drawer && st.position === "fixed" && st.pointerEvents === "none" && st.transform && st.transform !== "none");
          const clipsX = clippingOverflow(st.overflowX), clipsY = clippingOverflow(st.overflowY);
          if (closed || clipsX || clipsY) {
            const r = cur.getBoundingClientRect?.();
            const escapesClip = ownStyle?.position === "fixed" && (!st.transform || st.transform === "none");
            if (r && ((closed && fullyOutside(r)) || (!escapesClip && ((clipsX && r.width < 1) || (clipsY && r.height < 1))))) return false;
          }
        }
        cur = cur.parentElement;
      }
      return true;
    };

    const isPointerEventsNone = (el) => {
      const st = computed(el);
      return Boolean(st && st.pointerEvents === "none");
    };

    const isTransparentColor = (color) => {
      const c = String(color || "").trim().toLowerCase();
      if (!c || c === "transparent") return true;
      const m = /^rgba?\(\s*[\d.]+\s*[,\s]\s*[\d.]+\s*[,\s]\s*[\d.]+\s*(?:,|\/)\s*([\d.]+)(%?)\s*\)$/.exec(c);
      if (!m) return false;
      const alpha = m[2] === "%" ? Number(m[1]) / 100 : Number(m[1]);
      return Number.isFinite(alpha) && alpha <= 0.02;
    };

    const isDecorative = (el) => {
      let cur = el;
      while (cur && cur !== docEl) {
        if (String(getAttr(cur, "data-pm-decorative") || "").toLowerCase() === "true") return true;
        cur = cur.parentElement;
      }
      return false;
    };
    const hasOwnText = el => Array.from(el.childNodes || []).some(n =>
      n?.nodeType === 3 && String(n.textContent || "").trim());
    const hasUnpaintedBox = (el, st) => {
      const noBg = isTransparentColor(st.backgroundColor) && (!st.backgroundImage || st.backgroundImage === "none");
      if (!noBg || (st.boxShadow && st.boxShadow !== "none") || (st.backdropFilter && st.backdropFilter !== "none") ||
          (st.outlineStyle && st.outlineStyle !== "none" && Number.parseFloat(st.outlineWidth) > 0) ||
          [st.borderTopWidth, st.borderRightWidth, st.borderBottomWidth, st.borderLeftWidth].some(v => Number.parseFloat(v) > 0)) return false;
      return ["::before", "::after"].every(pseudo => {
        const content = styleOf?.(el, pseudo)?.content;
        return !content || content === "none" || content === "normal";
      });
    };
    const isTransparentWrapper = (el, st) => {
      if (!st || !/^(?:DIV|SPAN|SECTION|ASIDE|MAIN|HEADER|FOOTER)$/i.test(el.tagName || "") ||
          hasAttr(el, "role") || hasAttr(el, "tabindex") || hasAttr(el, "data-pm-control") ||
          el.onclick || el.shadowRoot || hasOwnText(el)) return false;
      return hasUnpaintedBox(el, st);
    };

    const closestModal = (el) => {
      let cur = el;
      while (cur && cur !== docEl) {
        if (
          hasAttr(cur, "data-pm-modal") ||
          String(getAttr(cur, "role") || "").toLowerCase() === "dialog" ||
          String(getAttr(cur, "aria-modal") || "").toLowerCase() === "true"
        ) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    };

    const groupOf = (el) => {
      let cur = el;
      while (cur && cur !== docEl) {
        const g = getAttr(cur, "data-pm-group");
        if (g && String(g).trim()) return String(g).trim();
        cur = cur.parentElement;
      }
      return "";
    };

    const sanitizeId = raw => {
      const value = typeof raw === "string" ? raw.slice(0, 48) : "";
      return /^[A-Za-z0-9_#.:/\-]+$/.test(value) ? value : "";
    };

    const labelOf = (el) => {
      const id = el.id ? "#" + el.id : "";
      const cls = typeof el.className === "string" && el.className.trim()
        ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".")
        : "";
      const tag = String(el.tagName || "el").toLowerCase();
      return sanitizeId(tag + id + cls) || "el";
    };

    const targetKeyOf = (el) => {
      const explicit =
        getAttr(el, "data-pm-control") ||
        getAttr(el, "data-pm-hud") ||
        getAttr(el, "data-pm-action") ||
        getAttr(el, "data-control");
      if (explicit && explicit !== "true" && explicit !== "1") {
        const cleaned = sanitizeId(explicit);
        if (cleaned) return cleaned;
      }
      if (el.id) {
        const cleaned = sanitizeId(el.id);
        if (cleaned) return cleaned;
      }
      return labelOf(el);
    };

    const SHELL_CHROME_CONTROL_RE_INLINE =
      /^(?:btn-)?(?:hud-)?(?:start|restart|replay|pause|resume|mute|audio|sound|settings|menu|close|back|replay-hint)(?:-btn)?$/i;
    const isShellChromeControl = (el) => {
      const id = String(el.id || "").toLowerCase();
      const ctrl = String(getAttr(el, "data-pm-control") || "").toLowerCase();
      const cls = typeof el.className === "string" ? el.className.toLowerCase() : "";
      if (hasAttr(el, "data-pressmake-start")) return true;
      if (/^(?:btn-)?(?:hud-)?(?:start|restart|replay|pause|resume|mute|replay-hint)(?:-btn)?$/.test(id)) return true;
      if (/^(?:hud-)?(?:start|restart|replay|pause|resume|mute|replay-hint)(?:-btn)?$/.test(ctrl)) return true;
      if (cls.includes("hud-icon-btn")) return true;
      return false;
    };

    ${IN_PAGE_GESTURE_ACTIONS}

    const isVirtualTouchControl = (el) => {
      if (isShellChromeControl(el)) return false;
      const tag = String(el.tagName || "").toUpperCase();
      const role = String(getAttr(el, "role") || "").toLowerCase();
      const interactive = tag === "BUTTON" || tag === "A" || tag === "INPUT" || role === "button" ||
        hasAttr(el, "data-touch") || hasAttr(el, "data-pm-touch") || hasAttr(el, "data-pm-gesture-zone") ||
        hasAttr(el, "data-pm-gesture-surface") || hasAttr(el, "data-pm-action");
      if (!interactive) return false;
      const id = String(el.id || "").toLowerCase();
      const cls = typeof el.className === "string" ? el.className.toLowerCase() : "";
      if (typeof el.closest === "function" && el.closest(
        ".pm-orig-touchbar, [data-pm-touchbar], .touch-controls, #touch-controls, .touch-pad, #touch-pad, .dpad, .touch-dpad, .mobile-controls, [data-mobile-controls], .virtual-pad, .virtual-controls, .joystick, [data-pm-touch], [data-touch]"
      )) {
        return true;
      }
      if (
        hasAttr(el, "data-touch") ||
        hasAttr(el, "data-pm-touch") ||
        hasAttr(el, "data-pm-gesture-zone") ||
        hasAttr(el, "data-pm-gesture-surface")
      ) {
        return true;
      }
      if (/^(?:touch-|dpad-|joystick-|vpad-|mobile-btn-|mobile-ctrl-)/i.test(id)) return true;
      if (/\b(?:pm-orig-touch-btn|touch-btn|touch_btn|dpad|touch-dpad|joystick|virtual-pad|mobile-btn|mobile-ctrl|mobile-pad)\b/.test(cls)) {
        return true;
      }
      // Direction, hold semantics and touch-action are shared by mouse controls.
      return false;
    };

    const isTouchControl = (el, st) => {
      if (hasAttr(el, "data-pm-control") || hasAttr(el, "data-touch")) return true;
      const tag = String(el.tagName || "").toUpperCase();
      const role = String(getAttr(el, "role") || "").toLowerCase();
      const interactive = tag === "BUTTON" || tag === "A" || tag === "INPUT" || role === "button";
      if (!interactive) return false;
      const id = String(el.id || "").toLowerCase();
      const cls = typeof el.className === "string" ? el.className.toLowerCase() : "";
      if (id === "btn-hud-restart" || id === "btn-mute" || id === "btn-pause" || cls.includes("hud-icon-btn")) return false;
      const hasTouchAttr =
        hasAttr(el, "data-touch") ||
        hasAttr(el, "data-control") ||
        hasAttr(el, "data-pm-action") ||
        hasAttr(el, "data-dir") ||
        hasAttr(el, "data-direction");
      if (id.startsWith("touch-") || hasTouchAttr || /\b(touch-btn|touch_btn|dpad|joystick|virtual-pad)\b/.test(cls)) {
        return true;
      }
      if (typeof el.closest === "function" && el.closest(".touch-controls, .touch-pad, .dpad, .mobile-controls, [data-mobile-controls]")) {
        return true;
      }
      if (st && st.touchAction === "none") return true;
      return false;
    };

    const isSrOnly = (rect, st) =>
      Boolean(rect.width <= 2 && rect.height <= 2 && st && (st.overflow === "hidden" || st.overflowX === "hidden"));

    const toRectCss = (rect) => [
      Math.round(rect.left),
      Math.round(rect.top),
      Math.max(0, Math.round(rect.width)),
      Math.max(0, Math.round(rect.height)),
    ];

    const undersizedTouchButtons = [];
    const sub44TouchButtons = [];
    const clippedHudElements = [];
    const overlappingControls = [];
    const offscreenElements = [];
    const safeAreaViolations = [];
    const controlRects = [];
    const hudRects = [];
    const declaredGestureRegions = [];
    const textRuns = [];
    // Keep the original ranges for viewport, ancestor and safe-area checks.
    // Only the overlap test below should intersect them with the visible area.
    const textRects = (el) => {
      if (typeof doc.createRange !== "function") return [];
      try {
        const range = doc.createRange();
        const rects = [];
        for (const node of el.childNodes) {
          if (node.nodeType !== 3 || !node.data.trim()) continue;
          range.setStart(node, node.data.length - node.data.trimStart().length);
          range.setEnd(node, node.data.trimEnd().length);
          for (const rect of range.getClientRects()) {
            if (rects.length >= 128) return [];
            if (rect.right > rect.left && rect.bottom > rect.top) rects.push(rect);
          }
        }
        return rects;
      } catch { return []; }
    };
    const textBounds = rects => {
      const left = Math.min(...rects.map(r => r.left)), top = Math.min(...rects.map(r => r.top));
      const right = Math.max(...rects.map(r => r.right)), bottom = Math.max(...rects.map(r => r.bottom));
      return { left, top, right, bottom, width: right - left, height: bottom - top };
    };
    // Only the standalone audit can wait for confirmation. The synchronous
    // play-session snapshot collector must stay on its original simulation tick.
    const checkText = priorPairs !== undefined && fontsReady && typeof doc.createRange === "function";
    const hudText = "[data-pm-hud],[data-pm-counter],[data-pm-badge],[role=status],#hud,.hud," +
      "[class*='-hud'],[class*='hud-'],[id^='hud-'],[class*='-badge'],[class*='-counter']," +
      ".counter,.badge,.combo,.score,#score,#combo,#counter,#badge,h1,h2,[role=heading],.title,#title";
    const collectText = (el, target, st, measured) => {
      if (textRuns.length >= 128 || !el.closest(hudText) || !isElementVisible(el) ||
          el.closest("button,[role=button],[data-pm-control],[data-pm-allow-overlap],[data-pm-transition],[data-pm-shadow],[data-pm-stroke]") ||
          isTransparentColor(st.webkitTextFillColor || st.color)) return;
      let left = vpLeft, top = vpTop, right = vpRight, bottom = vpBottom;
      for (let node = el; node && node !== body; node = node.parentElement) {
        if (/(?:^|[-_\s])(shadow|stroke|outline|decoration|transition)(?:$|[-_\s])/i.test(node.id + " " + node.className)) return;
        if (node.getAnimations?.().some(a => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity)) return;
        const s = computed(node);
        if (s.clipPath === "inset(50%)" || s.clip === "rect(0px, 0px, 0px, 0px)") return;
        if (s.overflowX === "visible" && s.overflowY === "visible") continue;
        const box = node.getBoundingClientRect();
        if (s.overflowX !== "visible") { left = Math.max(left, box.left); right = Math.min(right, box.right); }
        if (s.overflowY !== "visible") { top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom); }
      }
      // Select direct text only. Padding, empty space on wrapped lines, CSS
      // shadows and the bounds of nested containers are not painted labels.
      for (const rect of measured ?? textRects(el)) {
        if (textRuns.length >= 128) return;
        textRuns.push({ el, target, left: Math.max(left, rect.left), right: Math.min(right, rect.right),
          top: Math.max(top, rect.top), bottom: Math.min(bottom, rect.bottom) });
      }
    };
    let hasExplicitAuditMarkers = false;

    const SKIP_TAGS = new Set(["HTML", "BODY", "SCRIPT", "STYLE", "LINK", "META", "NOSCRIPT", "PATH", "BR"]);
    const nodes = doc.querySelectorAll("body *");
    const limit = Math.min(nodes.length || 0, 1500);
    const viewportArea = Math.max(1, vpWidth * vpHeight);
    const seenOffscreen = new Set();
    const transparentHudWrappers = new Set();
    const insideTransparentHud = (el) => {
      for (let parent = el.parentElement; parent && parent !== body; parent = parent.parentElement) {
        if (transparentHudWrappers.has(parent)) return true;
      }
      return false;
    };

    for (let i = 0; i < limit; i++) {
      const el = nodes[i];
      if (!el || typeof el.getBoundingClientRect !== "function") continue;
      if (hasAttr(el, "data-pm-audit-probe")) continue;
      const tag = String(el.tagName || "").toUpperCase();
      if (SKIP_TAGS.has(tag)) continue;
      const inheritsHud = transparentHudWrappers.size > 0 && insideTransparentHud(el);
      if (!inheritsHud && (tag === "CANVAS" || tag === "SVG" || tag === "HR")) continue;
      if (!isElementVisible(el, inheritsHud)) continue;
      const box = el.getBoundingClientRect();
      if (!box || !(box.width >= 1) || !(box.height >= 1)) continue;
      const st = computed(el);
      if (isSrOnly(box, st)) continue;

      // data-pm-action predates the required-control audit. Keep its legacy touch floor.
      const explicitControl = hasAttr(el, "data-pm-control");
      const markedHud = hasAttr(el, "data-pm-hud") || hasAttr(el, "data-pm-required");
      const pointerEventsNone = isPointerEventsNone(el);
      const isTransparentHudWrapper = (markedHud || inheritsHud) && pointerEventsNone && isTransparentWrapper(el, st);
      const explicitHud = markedHud || (inheritsHud && !isTransparentHudWrapper);
      if (explicitControl || explicitHud) {
        hasExplicitAuditMarkers = true;
      }

      const label = labelOf(el);
      const target = targetKeyOf(el);
      const group = groupOf(el);
      if (isDecorative(el)) continue;
      const active = !el.disabled && getAttr(el, "aria-disabled") !== "true" && !pointerEventsNone;
      const shellChrome = isShellChromeControl(el);
      const virtualTouch = active && isVirtualTouchControl(el);
      const touch = active && isTouchControl(el, st);
      const isButtonLike = tag === "BUTTON" || (tag === "A" && hasAttr(el, "href")) ||
        ["INPUT", "SELECT", "TEXTAREA"].includes(tag) || String(getAttr(el, "role") || "").toLowerCase() === "button";
      const isControl = active && (touch || isButtonLike || explicitControl);
      const hasDirectText = hasOwnText(el);
      // Display type can overhang its line box in either direction. Never shrink
      // an interactive surface, painted panel or box containing other content.
      const measureDisplay = fontsReady && hasDirectText && !isControl && !isButtonLike && !explicitControl &&
        !el.shadowRoot && !el.onclick && !hasAttr(el, "tabindex") &&
        !hasAttr(el, "data-pm-gesture-zone") && !hasAttr(el, "data-pm-gesture-surface") &&
        st?.overflowX === "visible" && st.overflowY === "visible" &&
        (/^(italic|oblique)/.test(st.fontStyle) || Number.parseFloat(st.fontSize) >= 24) &&
        Array.from(el.children || []).every(child => child.tagName === "BR") && hasUnpaintedBox(el, st);
      const measured = measureDisplay ? textRects(el) : undefined;
      const rect = measured?.length ? textBounds(measured) : box;
      const rectCss = toRectCss(rect);

      if (hasAttr(el, "data-pm-gesture-zone") || hasAttr(el, "data-pm-gesture-surface")) {
        hasExplicitAuditMarkers = true;
        declaredGestureRegions.push({
          id: target,
          rectCss,
          actionIds: active ? domGestureActions(el) : [],
          paradigm: sanitizeId(getAttr(el, "data-pm-gesture-surface") || getAttr(el, "data-pm-gesture-zone") || "gesture"),
          visible: true,
        });
      }

      if (touch) {
        if (rect.width < 35.5 || rect.height < 35.5) {
          undersizedTouchButtons.push({
            label,
            target,
            width: rect.width,
            height: rect.height,
            rectCss,
            explicitControl,
          });
        } else if (rect.width < 43.99 || rect.height < 43.99) {
          sub44TouchButtons.push({
            label,
            target,
            width: rect.width,
            height: rect.height,
            rectCss,
            explicitControl,
          });
        }
        controlRects.push({ el, rect, rectCss, label, target, group, isTouch: true, isVirtualTouchControl: virtualTouch, isControl: true, explicitControl, explicitHud, isShellChrome: shellChrome });
      } else if (isControl) {
        controlRects.push({ el, rect, rectCss, label, target, group, isTouch: false, isVirtualTouchControl: virtualTouch, isControl: true, explicitControl, explicitHud, isShellChrome: shellChrome });
      }

      const isTextLeaf = (!el.children || el.children.length === 0) && String(el.textContent || "").trim().length > 0;
      const hasText = hasDirectText || isTextLeaf;
      if (checkText && hasDirectText && !isControl) collectText(el, target, st, measured);
      const isHudCandidate = explicitHud || (hasText && rect.width >= 2 && rect.height >= 2);
      const isFullScreenBox = vpWidth > 0 && vpHeight > 0 && rect.width >= vpWidth * 0.9 && rect.height >= vpHeight * 0.9;
      // The DOM scan includes descendants in document order. Keep the original wrapper
      // check if the scan is capped and may miss any of its painted or interactive children.
      const delegatesHudToChildren = markedHud && isTransparentHudWrapper && nodes.length <= limit;
      if (delegatesHudToChildren) transparentHudWrappers.add(el);

      if ((isControl || isHudCandidate) && (!isFullScreenBox || explicitControl || explicitHud) && vpWidth > 0 && vpHeight > 0) {
        const right = rect.left + rect.width;
        const bottom = rect.top + rect.height;
        const completelyOffscreen = right <= vpLeft + 1 || rect.left >= vpRight - 1 || bottom <= vpTop + 1 || rect.top >= vpBottom - 1;
        const partiallyOffscreen = !completelyOffscreen && (rect.left < vpLeft - 1 || right > vpRight + 1 || rect.top < vpTop - 1 || bottom > vpBottom + 1);

        if (completelyOffscreen || partiallyOffscreen) {
          const reason = completelyOffscreen ? "completely outside viewport" : "extends outside viewport";
          const explicit = explicitControl || explicitHud || (hasText && !completelyOffscreen);
          if (!seenOffscreen.has(target)) {
            seenOffscreen.add(target);
            offscreenElements.push({ target, label, rectCss, reason, completelyOffscreen, explicit });
          }
          horizontalOverflowConfirmed ||= right > clientWidth + 1 && (explicit || (touch && !completelyOffscreen));
          clippedHudElements.push({ label, target, rectCss, reason, kind: "offscreen", explicit, completelyOffscreen });
        } else {
          // Check ancestor overflow clipping
          let anc = el.parentElement;
          let ancestorClipped = false;
          while (anc && anc !== docEl && anc !== body) {
            const ast = computed(anc);
            if (ast && (ast.overflowX === "hidden" || ast.overflowX === "clip" || ast.overflowY === "hidden" || ast.overflowY === "clip")) {
              // A fixed HUD escapes clipping by an ancestor unless it establishes a containing block.
              const fixed = st?.position === "fixed";
              const ar = !fixed || (ast.transform && ast.transform !== "none")
                ? anc.getBoundingClientRect?.() : null;
              if (ar && ar.width >= 2 && ar.height >= 2) {
                const arRight = ar.left + ar.width;
                const arBottom = ar.top + ar.height;
                const clipX = (ast.overflowX === "hidden" || ast.overflowX === "clip") && (rect.left < ar.left - 2 || right > arRight + 2);
                const clipY = (ast.overflowY === "hidden" || ast.overflowY === "clip") && (rect.top < ar.top - 2 || bottom > arBottom + 2);
                if (clipX || clipY) {
                  ancestorClipped = true;
                  clippedHudElements.push({ label, target, rectCss, reason: "clipped by ancestor overflow", kind: "ancestor", explicit: explicitControl || explicitHud });
                  break;
                }
              }
            }
            anc = anc.parentElement;
          }

          // Check internal text overflow clipping
          if (!ancestorClipped && hasText) {
            const clipX = Boolean(st && (st.overflowX === "hidden" || st.overflowX === "clip" || st.textOverflow === "ellipsis"));
            const clipY = Boolean(st && (st.overflowY === "hidden" || st.overflowY === "clip"));
            const cw = Number(el.clientWidth || 0), sw = Number(el.scrollWidth || 0);
            const ch = Number(el.clientHeight || 0), sh = Number(el.scrollHeight || 0);
            if (clipX && cw > 0 && sw > cw + 2) {
              clippedHudElements.push({ label, target, rectCss, reason: "horizontal text clip (" + sw + ">" + cw + ")", kind: "text" });
            } else if (clipY && ch > 0 && sh > ch + 2) {
              clippedHudElements.push({ label, target, rectCss, reason: "vertical text clip (" + sh + ">" + ch + ")", kind: "text" });
            }
          }

          // Check painted and interactive descendants of a transparent HUD wrapper individually.
          if (!delegatesHudToChildren) {
            if (safeAreaInsets.top > 0 && rect.top < safeTop - 1) {
              safeAreaViolations.push({ target, rectCss, edge: "top", overlapPx: Math.round(safeTop - rect.top), isControl, explicitControl, explicitHud });
            }
            if (safeAreaInsets.bottom > 0 && bottom > safeBottom + 1) {
              safeAreaViolations.push({ target, rectCss, edge: "bottom", overlapPx: Math.round(bottom - safeBottom), isControl, explicitControl, explicitHud });
            }
            if (safeAreaInsets.left > 0 && rect.left < safeLeft - 1) {
              safeAreaViolations.push({ target, rectCss, edge: "left", overlapPx: Math.round(safeLeft - rect.left), isControl, explicitControl, explicitHud });
            }
            if (safeAreaInsets.right > 0 && right > safeRight + 1) {
              safeAreaViolations.push({ target, rectCss, edge: "right", overlapPx: Math.round(right - safeRight), isControl, explicitControl, explicitHud });
            }
          }
        }
      }

      if (!isControl && isHudCandidate && !delegatesHudToChildren && rect.width * rect.height < viewportArea * 0.45) {
        hudRects.push({ el, rect, rectCss, label, target, group, isTouch: false, isControl: false, explicitControl: false, explicitHud });
      }
    }

    // Optional runtime-registered canvas HUD entries (for DOM-less canvas HUD/controls)
    try {
      const g = view;
      const runtimeEntries =
        (g && Array.isArray(g.__PRESSMAKE_UI_LAYOUT__) && g.__PRESSMAKE_UI_LAYOUT__) ||
        (g && g.__PRESSMAKE__ && typeof g.__PRESSMAKE__.getUiLayout === "function" ? g.__PRESSMAKE__.getUiLayout() : null);
      if (Array.isArray(runtimeEntries) && runtimeEntries.length > 0) {
        hasExplicitAuditMarkers = true;
        const maxEntries = Math.min(runtimeEntries.length, 64);
        for (let i = 0; i < maxEntries; i++) {
          const item = runtimeEntries[i];
          if (!item || typeof item !== "object" || item.visible === false) continue;
          const r = item.rect || item.rectCss;
          const left = Number(Array.isArray(r) ? r[0] : r && (r.left ?? r.x));
          const top = Number(Array.isArray(r) ? r[1] : r && (r.top ?? r.y));
          const width = Number(Array.isArray(r) ? r[2] : r && (r.width ?? r.w));
          const height = Number(Array.isArray(r) ? r[3] : r && (r.height ?? r.h));
          if (![left, top, width, height].every(Number.isFinite) || width < 1 || height < 1) continue;
          const target = sanitizeId(item.id || item.actionId || item.key || ("canvas-ui-" + i)) || ("canvas-ui-" + i);
          const rectCss = [Math.round(left), Math.round(top), Math.round(width), Math.round(height)];
          if (item.kind === "gesture-zone" || item.kind === "direct-touch") {
            declaredGestureRegions.push({
              id: target,
              rectCss,
              ...(typeof item.paradigm === "string" ? { paradigm: sanitizeId(item.paradigm) } : {}),
              actionIds: gestureActions(item.actionIds),
              visible: item.visible !== false,
            });
            continue;
          }
          const isTouch = item.kind === "touch" || item.kind === "touch-control" || item.isTouch === true || item.touchControl === true;
          const isControl = isTouch || item.kind === "control" || Boolean(item.actionId);
          if (isControl && controlRects.some((control) => control.el && control.target === target &&
            control.rectCss.every((value, index) => Math.abs(value - rectCss[index]) <= 1))) continue;
          const right = left + width, bottom = top + height;
          const completelyOff = right <= vpLeft + 1 || left >= vpRight - 1 || bottom <= vpTop + 1 || top >= vpBottom - 1;
          const partiallyOff = !completelyOff && (left < vpLeft - 1 || right > vpRight + 1 || top < vpTop - 1 || bottom > vpBottom + 1);
          if (completelyOff || partiallyOff) {
            const reason = completelyOff ? "completely outside viewport" : "extends outside viewport";
            if (!seenOffscreen.has(target)) {
              seenOffscreen.add(target);
              offscreenElements.push({ target, label: target, rectCss, reason, completelyOffscreen: completelyOff, explicit: true });
            }
            clippedHudElements.push({ label: target, target, rectCss, reason, kind: "offscreen", explicit: true, completelyOffscreen: completelyOff });
          } else {
            if (isTouch) {
              if (width < 35.5 || height < 35.5) {
                undersizedTouchButtons.push({ label: target, target, width, height, rectCss, explicitControl: true });
              } else if (width < 43.99 || height < 43.99) {
                sub44TouchButtons.push({ label: target, target, width, height, rectCss, explicitControl: true });
              }
            }
            if (safeAreaInsets.top > 0 && top < safeTop - 1) safeAreaViolations.push({ target, rectCss, edge: "top", overlapPx: Math.round(safeTop - top), isControl, explicitHud: true });
            if (safeAreaInsets.bottom > 0 && bottom > safeBottom + 1) safeAreaViolations.push({ target, rectCss, edge: "bottom", overlapPx: Math.round(bottom - safeBottom), isControl, explicitHud: true });
            if (safeAreaInsets.left > 0 && left < safeLeft - 1) safeAreaViolations.push({ target, rectCss, edge: "left", overlapPx: Math.round(safeLeft - left), isControl, explicitHud: true });
            if (safeAreaInsets.right > 0 && right > safeRight + 1) safeAreaViolations.push({ target, rectCss, edge: "right", overlapPx: Math.round(right - safeRight), isControl, explicitHud: true });
          }
          const summary = {
            el: null,
            rect: { left, top, width, height },
            rectCss,
            label: target,
            target,
            group: sanitizeId(item.group || ""),
            isTouch,
            isVirtualTouchControl: isTouch && !SHELL_CHROME_CONTROL_RE_INLINE.test(target),
            isControl,
            explicitControl: isControl,
            explicitHud: !isControl,
          };
          if (isControl) controlRects.push(summary);
          else hudRects.push(summary);
        }
      }
    } catch {}

    // Use actual hit order when available. A rectangle match is diagnostic evidence only.
    const hasElementsFromPoint = typeof doc.elementsFromPoint === "function";
    const sampledControls = new Set();
    const isRelated = (aEl, bEl) => {
      if (!aEl || !bEl) return false;
      if (aEl === bEl) return true;
      return Boolean((typeof aEl.contains === "function" && aEl.contains(bEl)) || (typeof bEl.contains === "function" && bEl.contains(aEl)));
    };

    const pairs = [];
    for (let i = 0; i < textRuns.length && pairs.length < 32; i++) {
      const a = textRuns[i];
      for (let j = i + 1; j < textRuns.length && pairs.length < 32; j++) {
        const b = textRuns[j];
        const x = Math.max(a.left, b.left), y = Math.max(a.top, b.top);
        const w = Math.min(a.right, b.right) - x, h = Math.min(a.bottom, b.bottom) - y;
        // Allow font leading and subpixel contact between tightly stacked lines.
        if (w < 3 || h < Math.max(3, 0.35 * Math.min(a.bottom - a.top, b.bottom - b.top)) ||
            isRelated(a.el, b.el) || closestModal(a.el) !== closestModal(b.el)) continue;
        const matches = ([first, second]) => first === a.el && second === b.el;
        if (pairs.some(matches)) continue;
        pairs.push([a.el, b.el]);
        if (priorPairs?.some(matches)) {
          clippedHudElements.push({ kind: "overlap", label: a.target, target: a.target, blocker: b.target,
            rectCss: [x, y, w, h], reason: "HUD text overlap with " + b.target + " (" + w.toFixed(1) + "x" + h.toFixed(1) + "px)" });
        }
      }
    }
    const isExemptBlocker = (blockerEl, targetEntry) => {
      if (!blockerEl || !targetEntry.el) return true;
      if (isRelated(blockerEl, targetEntry.el)) return true;
      const tag = String(blockerEl.tagName || "").toUpperCase();
      if (tag === "HTML" || tag === "BODY") return true;
      if (!isElementVisible(blockerEl, true)) return true;
      const bst = computed(blockerEl);
      if (bst && bst.pointerEvents === "none") return true;
      if (isDecorative(blockerEl) || isTransparentWrapper(blockerEl, bst)) return true;
      const bGroup = groupOf(blockerEl);
      if (bGroup && targetEntry.group && bGroup === targetEntry.group) return true;
      return false;
    };

    const actionOwner = el => {
      for (let node = el; node && node !== docEl; node = node.parentElement) {
        const id = sanitizeId(getAttr(node, "data-pm-action") || getAttr(node, "data-pm-control") || getAttr(node, "data-control"));
        if (id && id !== "true" && id !== "1") return id;
      }
      return undefined;
    };
    const overlapSeen = new Set();
    const recordOverlap = (targetEntry, blockerLabel, blockerTarget, blockerRectCss, overlapRatio, hitConfirmed, fullyBlocked = false, hitNode = null) => {
      const key = targetEntry.target + "<->" + blockerTarget;
      const revKey = blockerTarget + "<->" + targetEntry.target;
      if (overlapSeen.has(key) || (!hitConfirmed && overlapSeen.has(revKey))) return;
      overlapSeen.add(key);
      overlappingControls.push({
        a: targetEntry.label,
        b: blockerLabel,
        targetAction: actionOwner(targetEntry.el),
        blockerAction: actionOwner(hitNode),
        target: targetEntry.target,
        blocker: blockerTarget,
        rectCss: targetEntry.rectCss,
        ...(blockerRectCss ? { blockerRectCss } : {}),
        overlapRatio: Number(Math.max(0, Math.min(1, overlapRatio)).toFixed(3)),
        hitConfirmed,
        isTouchTarget: targetEntry.isTouch,
        explicitControl: targetEntry.explicitControl,
        fullyBlocked,
      });
    };

    if (hasElementsFromPoint) {
      const samplePointBlocker = (px, py, targetEntry) => {
        if (px < vpLeft || px > vpRight || py < vpTop || py > vpBottom) return null;
        let stack = null;
        try { stack = doc.elementsFromPoint(px, py); } catch { return null; }
        if (!Array.isArray(stack)) return null;
        const targetIndex = stack.findIndex(node => node &&
          (node === targetEntry.el || targetEntry.el.contains?.(node)));
        if (targetIndex < 0) return null;
        sampledControls.add(targetEntry.el);
        for (let k = 0; k < targetIndex; k++) {
          const node = stack[k];
          if (!node) continue;
          const blockerModal = closestModal(node);
          if (blockerModal && !isPointerEventsNone(node) && isElementVisible(node, true) && blockerModal !== closestModal(targetEntry.el)) return null;
          if (isExemptBlocker(node, targetEntry)) continue;
          return node;
        }
        return null;
      };

      for (let i = 0; i < Math.min(controlRects.length, 128); i++) {
        const targetEntry = controlRects[i];
        if (!targetEntry.el || seenOffscreen.has(targetEntry.target)) continue;
        if (isPointerEventsNone(targetEntry.el)) continue;
        const r = targetEntry.rect;
        const clampedLeft = Math.max(vpLeft + 1, r.left);
        const clampedTop = Math.max(vpTop + 1, r.top);
        const clampedRight = Math.min(vpRight - 1, r.left + r.width);
        const clampedBottom = Math.min(vpBottom - 1, r.top + r.height);
        if (clampedRight <= clampedLeft || clampedBottom <= clampedTop) continue;
        const cw = clampedRight - clampedLeft;
        const ch = clampedBottom - clampedTop;
        const pts = [
          [clampedLeft + cw * 0.5, clampedTop + ch * 0.5, true],
          [clampedLeft + cw * 0.25, clampedTop + ch * 0.25, false],
          [clampedLeft + cw * 0.75, clampedTop + ch * 0.25, false],
          [clampedLeft + cw * 0.25, clampedTop + ch * 0.75, false],
          [clampedLeft + cw * 0.75, clampedTop + ch * 0.75, false],
        ];
        const hitCounts = new Map();
        let centerBlocker = null;
        for (let p = 0; p < pts.length; p++) {
          const hit = samplePointBlocker(pts[p][0], pts[p][1], targetEntry);
          if (!hit) continue;
          hitCounts.set(hit, (hitCounts.get(hit) || 0) + 1);
          if (pts[p][2]) centerBlocker = hit;
        }
        let chosen = centerBlocker;
        if (!chosen) {
          let bestCount = 0;
          hitCounts.forEach((cnt, node) => {
            if (cnt >= 2 && cnt > bestCount) { bestCount = cnt; chosen = node; }
          });
        }
        if (chosen) {
          const br = typeof chosen.getBoundingClientRect === "function" ? chosen.getBoundingClientRect() : null;
          let overlapRatio = (hitCounts.get(chosen) || 1) / pts.length;
          let blockerRectCss;
          if (br && br.width >= 1 && br.height >= 1) {
            blockerRectCss = toRectCss(br);
            const ix = Math.max(0, Math.min(r.left + r.width, br.left + br.width) - Math.max(r.left, br.left));
            const iy = Math.max(0, Math.min(r.top + r.height, br.top + br.height) - Math.max(r.top, br.top));
            overlapRatio = Math.max(overlapRatio, (ix * iy) / (r.width * r.height));
          }
          const fullyBlocked = [...hitCounts.values()].reduce((sum, count) => sum + count, 0) === pts.length;
          recordOverlap(targetEntry, labelOf(chosen), targetKeyOf(chosen), blockerRectCss, overlapRatio, true, fullyBlocked, chosen);
        }
      }

      // Sample the overlap region on large overlaps that missed the target's regular grid.
      const otherCandidates = [...controlRects, ...hudRects];
      for (let i = 0; i < Math.min(controlRects.length, 128); i++) {
        const targetEntry = controlRects[i];
        if (!targetEntry.el || !(targetEntry.explicitControl || targetEntry.isTouch) ||
            seenOffscreen.has(targetEntry.target) || isPointerEventsNone(targetEntry.el)) continue;
        const ar = targetEntry.rect;
        for (let j = 0; j < otherCandidates.length; j++) {
          const other = otherCandidates[j];
          if (!other.el) continue;
          const br = other.rect;
          const ol = Math.max(ar.left, br.left);
          const ot = Math.max(ar.top, br.top);
          const or = Math.min(ar.left + ar.width, br.left + br.width);
          const ob = Math.min(ar.top + ar.height, br.top + br.height);
          const ix = or - ol;
          const iy = ob - ot;
          if (ix < 4 || iy < 4) continue;
          const ratio = (ix * iy) / (ar.width * ar.height);
          if (ratio <= 0.15 || isExemptBlocker(other.el, targetEntry)) continue;
          const ovPts = [
            [ol + ix * 0.5, ot + iy * 0.5],
            [ol + ix * 0.25, ot + iy * 0.25],
            [ol + ix * 0.75, ot + iy * 0.75],
          ];
          const hits = ovPts.map(([x, y]) => samplePointBlocker(x, y, targetEntry)).filter(hit => isRelated(hit, other.el));
          if (hits.length >= 2) {
            const confirmedBlocker = hits[0];
            const cbr = typeof confirmedBlocker.getBoundingClientRect === "function" ? confirmedBlocker.getBoundingClientRect() : br;
            recordOverlap(targetEntry, labelOf(confirmedBlocker), targetKeyOf(confirmedBlocker), toRectCss(cbr), ratio, true, false, confirmedBlocker);
          }
        }
      }
    } else {
      // Fallback when document.elementsFromPoint is unavailable (e.g. minimal VM unit tests)
      const candidates = controlRects.slice(0, 128);
      for (const h of hudRects) {
        if (!candidates.some((c) => c.el && h.el && c.el === h.el)) candidates.push(h);
      }
      for (let i = 0; i < Math.min(candidates.length, 128); i++) {
        const a = candidates[i];
        for (let j = i + 1; j < candidates.length; j++) {
          const b = candidates[j];
          if (!a.isTouch && !b.isTouch && !(a.isControl && b.isControl)) continue;
          if (a.el && b.el && isRelated(a.el, b.el)) continue;
          if (a.group && b.group && a.group === b.group) continue;
          if (a.el && isPointerEventsNone(a.el)) continue;
          if (b.el && isPointerEventsNone(b.el)) continue;
          if (a.el && b.el) {
            const am = closestModal(a.el), bm = closestModal(b.el);
            if ((am && am !== bm) || (bm && bm !== am)) continue;
          }
          const ar = a.rect, br = b.rect;
          const ix = Math.max(0, Math.min(ar.left + ar.width, br.left + br.width) - Math.max(ar.left, br.left));
          const iy = Math.max(0, Math.min(ar.top + ar.height, br.top + br.height) - Math.max(ar.top, br.top));
          if (ix < 4 || iy < 4) continue;
          const area = ix * iy;
          const minArea = Math.min(ar.width * ar.height, br.width * br.height);
          if (minArea > 0 && area / minArea > 0.15) {
            const primary = a.isTouch || a.isControl ? a : b;
            const other = primary === a ? b : a;
            recordOverlap(primary, other.label, other.target, other.rectCss, area / minArea, false);
          }
        }
      }
    }

    if (horizontalOverflowConfirmed && horizontalOverflowPx > 1) {
      issues.push("Horizontal viewport overflow: scrollWidth=" + scrollWidth + " > clientWidth=" + clientWidth);
    }
    if (undersizedTouchButtons.length > 0) {
      issues.push("Undersized touch buttons (<36px): " + undersizedTouchButtons.map((b) => b.label + "(" + b.width + "x" + b.height + ")").join(", "));
    }
    if (clippedHudElements.length > 0) {
      issues.push("Clipped HUD text: " + clippedHudElements.map((c) => c.label + ":" + c.reason).join(", "));
    }
    if (overlappingControls.length > 0) {
      issues.push("Overlapping touch/HUD controls: " + overlappingControls.map((o) => o.a + "<->" + o.b).join(", "));
    }
    if (safeAreaViolations.length > 0) {
      issues.push("Safe-area violations: " + safeAreaViolations.map((s) => s.target + "(" + s.edge + "+" + s.overlapPx + "px)").join(", "));
    }

    const toSummary = (entry) => ({
      target: entry.target,
      label: entry.label,
      rectCss: entry.rectCss,
      isTouch: entry.isTouch,
      ...(typeof entry.isVirtualTouchControl === "boolean" ? { isVirtualTouchControl: entry.isVirtualTouchControl } : {}),
      isControl: entry.isControl,
      explicitControl: entry.explicitControl,
      explicitHud: entry.explicitHud,
      ...(entry.isShellChrome ? { isShellChrome: true } : {}),
      ...(entry.group ? { group: sanitizeId(entry.group) } : {}),
    });

    let snapshot;
    try { snapshot = readSnapshot(); } catch {}
    const result = {
      probeDetected: true,
      clientWidth,
      clientHeight,
      scrollWidth,
      horizontalOverflowPx,
      horizontalOverflowConfirmed,
      phase: snapshot?.phase,
      tick: snapshot?.tick,
      visualViewport: { width: vpWidth, height: vpHeight, offsetLeft: vpLeft, offsetTop: vpTop, scale: vpScale },
      safeAreaInsets,
      safeAreaSource,
      safeRectCss,
      viewportFit,
      fontsReady,
      elementsFromPointAvailable: hasElementsFromPoint,
      hitSampledControlCount: sampledControls.size,
      hasExplicitAuditMarkers,
      expectsCanvasMotion,
      undersizedTouchButtons: undersizedTouchButtons.slice(0, 32),
      sub44TouchButtons: sub44TouchButtons.slice(0, 32),
      clippedHudElements: clippedHudElements.slice(0, 32),
      overlappingControls: overlappingControls.slice(0, 32),
      offscreenElements: offscreenElements.slice(0, 32),
      safeAreaViolations: safeAreaViolations.slice(0, 32),
      controls: [...controlRects.filter((control) => control.isVirtualTouchControl), ...controlRects.filter((control) => !control.isVirtualTouchControl)].slice(0, 48).map(toSummary),
      hudElements: hudRects.slice(0, 48).map(toSummary),
      ...(declaredGestureRegions.length > 0 ? { declaredGestureRegions: declaredGestureRegions.slice(0, 16) } : {}),
      issues,
      passed: issues.length === 0,
    };
    if (priorPairs === null && pairs.length && view.requestAnimationFrame) {
      // Re-read styles and ranges on a later paint. A suspended page cannot
      // confirm an overlap and must not hold the rest of the audit open.
      return new Promise(resolve => {
        let pending = true;
        const timer = view.setTimeout(() => { pending = false; resolve(result); }, 250);
        view.requestAnimationFrame(() => view.requestAnimationFrame(() => {
          if (!pending) return;
          view.clearTimeout(timer);
          resolve(collectLayout(testInsets, readSnapshot, view, pairs));
        }));
      });
    }
    return result;
  } catch {
    return empty();
  } finally {
    for (const [prop, value, priority] of previousSafeAreaCssVars) {
      try {
        if (value === null) rootStyle.removeProperty(prop);
        else rootStyle.setProperty(prop, value, priority);
      } catch {}
    }
    if (initiallyUnstyledRoot) {
      try {
        // Reading the attribute materializes Chromium's pending CSSOM updates before removal.
        if (initiallyUnstyledRoot.getAttribute("style") === "") initiallyUnstyledRoot.removeAttribute("style");
      } catch {}
    }
    for (const restore of restoreEnv) {
      try { restore(); } catch {}
    }
  }
})`;

export const IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN = IN_PAGE_COLLECT_UI_LAYOUT_FN + "(undefined, undefined, globalThis, null)";

/**
 * Passes verifier-owned test insets without reading or modifying page-authored globals.
 */
export function buildInPageUiLayoutAuditScript(
  injectedSafeAreaInsets?: SafeAreaInsets,
  landscape?: { width: number; height: number; insets: readonly SafeAreaInsets[]; current: boolean },
): string {
  const normalized = normalizeSafeAreaInsets(injectedSafeAreaInsets);
  const insets = hasAnySafeInset(normalized) ? JSON.stringify(normalized) : "undefined";
  const args = `(${insets}, undefined, globalThis, null)`;
  if (!landscape) return IN_PAGE_COLLECT_UI_LAYOUT_FN + args;
  // Keep both layouts on the same gameplay tick, including when the HUD
  // needs a second paint for confirmation. Preserve the primary audit on error.
  return `(async (collect, reflow) => {
    const primary = await collect${args};
    try { primary.landscape = reflow(collect, primary, ${JSON.stringify(landscape)}); } catch {}
    return primary;
  })(${IN_PAGE_COLLECT_UI_LAYOUT_FN}, ${IN_PAGE_LANDSCAPE_SAFE_AREA_FN})`;
}

/**
 * Reflow the current playing DOM without restarting the game or changing the
 * runner's input coordinates. Only CSS layout is measured here. Canvas and
 * runtime-registered rectangles still belong to the original viewport.
 */
const IN_PAGE_LANDSCAPE_SAFE_AREA_FN = String.raw`((collect, snapshot, { width, height, insets, current }) => {
    const root = document.documentElement;
    const mode = ["pressmake-viewport-mode", "pressmake-orientation"]
      .flatMap(name => [root.getAttribute("data-" + name), document.querySelector('meta[name="' + name + '" i]')?.content])
      .map(value => value?.trim().toLowerCase()).find(value => ["responsive", "portrait", "landscape"].includes(value));
    if (mode && mode !== "responsive") return;
    const sheets = [...document.styleSheets, ...document.adoptedStyleSheets].filter(sheet => !sheet.disabled);
    // Some standalone exports only register the SDK mode on feed launch.
    // Accept explicit CSS for both orientations, or responsive breakpoints
    // paired with a declared in-game touch action.
    if (!mode) {
      const media = sheets.flatMap(sheet => Array.from(sheet.cssRules, rule => rule.media?.mediaText || "")).join(" ");
      const rotations = /orientation:\s*landscape/i.test(media) && /(orientation:\s*portrait|max-aspect-ratio:)/i.test(media);
      const responsiveControls = /min-width:/i.test(media) && /max-width:/i.test(media) &&
        document.querySelector("[data-voxa-action][data-pm-control]");
      if (!/pointer:\s*coarse/i.test(media) || !(rotations || responsiveControls)) return;
    }
    if (current) return insets.map(inset => collect(inset, () => snapshot));
    const frame = document.createElement("iframe");
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText = "all:initial!important;position:fixed!important;opacity:0!important;pointer-events:none!important;" +
      "width:" + width + "px!important;height:" + height + "px!important;border:none!important;inset:0 auto auto 0!important";
    // Import into an inert document before attaching anything. No second
    // game instance, scripts, embedded documents or navigation in the probe.
    const copy = document.implementation.createHTMLDocument().importNode(root, true);
    for (const el of copy.querySelectorAll("script,iframe,frame,object,embed,meta,base,link,style,audio,video")) el.remove();
    for (const el of [copy, ...copy.querySelectorAll("*")]) {
      for (const name of el.getAttributeNames()) if (/^on/i.test(name) || name === "autofocus") el.removeAttribute(name);
    }
    const css = copy.ownerDocument.createElement("style");
    css.textContent = sheets.map(sheet => {
      const rules = Array.from(sheet.cssRules, rule => rule.cssText).join("\n");
      return sheet.media.mediaText ? "@media " + sheet.media.mediaText + "{" + rules + "}" : rules;
    }).join("\n") + "\n* {transition:none!important;animation:none!important}";
    copy.querySelector("head").append(css);
    try {
      document.body.append(frame);
      const doc = frame.contentDocument;
      // Apply after the browser driver's document-start probes have run,
      // before importing any game markup. Keep the parent CSP intact.
      const policy = doc.createElement("meta");
      policy.httpEquiv = "Content-Security-Policy";
      policy.content = "script-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'";
      doc.head.append(policy);
      doc.replaceChild(copy, doc.documentElement);
      return insets.map(inset => collect(inset, () => snapshot, frame.contentWindow));
    } finally {
      frame.remove();
    }
  })`;

/** Shared by the Electron and Playwright milestone drivers. Only replay passes collect gate evidence. */
export function createReplayUiLayoutAudit(options: {
  viewport: ViewportId;
  artifactDigestHex: string;
  evaluate: (script: string) => Promise<unknown>;
  signal?: AbortSignal;
}) {
  const pureCanvasSamples: (CanvasCredibilitySample | null)[] = [];
  const read = (script: string) => options.evaluate(script).catch(err => {
    options.signal?.throwIfAborted();
    if ((err as Error).name === "AbortError") throw err;
    return null;
  });
  return {
    async sampleCanvas(inputExercised: boolean) {
      const sample = parsePureCanvasSample(await read(IN_PAGE_SAMPLE_PURE_CANVAS_FN));
      pureCanvasSamples.push(sample ? { ...sample, inputExercised } : null);
      return sample?.readable === true;
    },
    async finish<T extends { phase?: string; tick: number; metrics: Record<string, unknown> }>(
      observation: T, pageErrors: string[],
    ): Promise<T> {
      const raw = await read(IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN);
      const report = evaluateUiLayoutAudit(raw, {
        viewport: options.viewport,
        artifactDigestHex: options.artifactDigestHex,
        phase: observation.phase ?? "unknown",
        tick: observation.tick,
        pureCanvasSamples,
      });
      // The runtime supplies gameplay metrics. These names belong to verifier observations.
      const metrics = { ...observation.metrics };
      delete metrics.uiLayoutAudit;
      delete metrics.uiLayoutFixHints;
      delete metrics.uiLayoutRepairGuidance;
      if (report?.probeDetected) {
        metrics.uiLayoutAudit = report;
        const hints = report.fixHints ?? [];
        if (hints.length > 0) {
          metrics.uiLayoutFixHints = hints;
          metrics.uiLayoutRepairGuidance = UI_LAYOUT_REPAIR_GUARDRAIL;
        }
        for (const issue of hints.filter(hint => hint.severity === "blocking")) {
          pageErrors.push(`[${options.viewport}] [UI_LAYOUT:${issue.code}] target=${issue.target}` +
            (issue.blocker ? ` blocker=${issue.blocker}` : "") +
            ` rect=[${issue.rectCss.join(",")}] safeRect=[${issue.safeRectCss.join(",")}] ${issue.hint}`);
        }
        if (!report.passed && !hints.some(hint => hint.severity === "blocking")) {
          pageErrors.push(`[${options.viewport}] [UI_LAYOUT] UI layout audit failed`);
        }
      }
      return { ...observation, metrics };
    },
  };
}
