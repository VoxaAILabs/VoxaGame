import {
  GameSnapshotSchema,
  GpuCapabilityProbeSchema,
  type ActiveRendererBackend,
  type GameSnapshot,
  type GameplayMode,
  type GpuCapabilityProbe,
  type RenderMode,
  type RequestedRendererBackend,
  type RuntimeEnvironmentInfo,
} from "@pressmake/protocol";

/**
 * Mandatory gameplay telemetry fields checked on every `window.__PRESSMAKE__` run.
 * Shared across Playwright (CLI/CI) AND Electron (Desktop offline) Playtest runners so
 * promotion standards are 100% identical regardless of browser backend!
 */
export const REQUIRED_GAMEPLAY_NUMERIC_METRICS = [
  "score",
  "hull",
  "maxHull",
  "ringsPassed",
  "playerX",
  "playerY",
  "boostCharge",
  "upgradeCount",
] as const;

export interface TrajectoryPoint {
  tick: number;
  x: number;
  y: number;
  boostCharge: number;
  score: number;
  recentEvents: string[];
  snapshot: GameSnapshot;
}

export interface DrainedTrajectory {
  points: TrajectoryPoint[];
  violations: string[];
  /** First shared endpoint armed on actual re-entry to playing, including after a menu. */
  restartTargetTick?: number;
}

export interface RuntimeProbeResult {
  webgl2Available: boolean;
  vendor?: string;
  renderer?: string;
  scrollW: number;
  clientW: number;
  hasCanvas: boolean;
  hasHook: boolean;
  isSecureContext?: boolean;
  hasNavigatorGpu?: boolean;
  runtimeGpuProbe?: Partial<GpuCapabilityProbe> | null;
}

export interface GameplayCanvasProbe {
  backend: NonNullable<RuntimeEnvironmentInfo["gameplayCanvasBackend"]>;
  size?: RuntimeEnvironmentInfo["gameplayCanvasSize"];
  frameTiming?: RuntimeEnvironmentInfo["frameTiming"];
  canvasActionIntervals?: number[];
  exposure?: number;
  vendor?: string;
  renderer?: string;
  software?: boolean;
  isSecureContext?: boolean;
  hasNavigatorGpu?: boolean;
  firstFrameMs?: number;
  deviceLostCount?: number;
  runtimeGpuProbe?: Partial<GpuCapabilityProbe> | null;
}

const PLAYTEST_SOFTWARE_RENDERER_RE =
  /swiftshader|llvmpipe|lavapipe|softpipe|microsoft\s+basic\s+render|apple\s+software|software|basic\s+render|fallback|\bwarp\b/i;

const PLAYTEST_KNOWN_HARDWARE_RE =
  /apple|nvidia|amd|radeon|intel|geforce|rtx|gtx|adreno|mali|qualcomm|powervr|imagination/i;

const PLAYTEST_REDACTED_ADAPTER_RE =
  /^(?:unknown|generic|masked|redacted|unavailable|none|webgl(?:\s*2(?:\.0)?)?|opengl(?:\s*es)?|angle|angle\s*\(\s*(?:google|unknown|generic)?\s*\)|google|mozilla|webkit|gpu|default)$/i;

export interface GpuAdapterClassification {
  readonly adapterName?: string;
  readonly adapterInfoRedacted: boolean;
  readonly isSoftwareFallback: boolean;
  readonly confidence: "verified" | "unknown";
  readonly renderMode: RenderMode;
}

function cleanProbeString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

/**
 * Calibrated GPU/adapter classification shared across Playwright and Electron runners.
 * Redacted/missing adapter strings and known software rasterizers are never misclassified
 * as verified discrete hardware.
 */
export function classifyGpuAdapterCapabilities(input: {
  readonly adapterName?: string | null;
  readonly vendor?: string | null;
  readonly software?: boolean;
  readonly isFallbackAdapter?: boolean;
}): GpuAdapterClassification {
  const rawName = cleanProbeString(input.adapterName, 200);
  const rawVendor = cleanProbeString(input.vendor, 120);
  const combined = [rawVendor, rawName].filter(Boolean).join(" ").trim();
  const isRedacted = !rawName || PLAYTEST_REDACTED_ADAPTER_RE.test(rawName);
  const softwareByFlag = input.software === true || input.isFallbackAdapter === true;
  const softwareByName = combined.length > 0 && PLAYTEST_SOFTWARE_RENDERER_RE.test(combined);

  if (softwareByFlag || softwareByName) {
    return {
      ...(rawName ? { adapterName: rawName } : {}),
      adapterInfoRedacted: isRedacted,
      isSoftwareFallback: true,
      confidence: !isRedacted || softwareByFlag ? "verified" : "unknown",
      renderMode: "software",
    };
  }

  if (isRedacted) {
    return {
      ...(rawName ? { adapterName: rawName } : {}),
      adapterInfoRedacted: true,
      isSoftwareFallback: false,
      confidence: "unknown",
      renderMode: "unknown",
    };
  }

  if (PLAYTEST_KNOWN_HARDWARE_RE.test(rawName)) {
    return {
      adapterName: rawName,
      adapterInfoRedacted: false,
      isSoftwareFallback: false,
      confidence: "verified",
      renderMode: "hardware",
    };
  }

  return {
    adapterName: rawName,
    adapterInfoRedacted: false,
    isSoftwareFallback: false,
    confidence: "unknown",
    renderMode: "unknown",
  };
}

export function withGameplayCanvasEnvironment(
  env: RuntimeEnvironmentInfo, probe: GameplayCanvasProbe | null,
): RuntimeEnvironmentInfo {
  const { gpuVendor: _vendor, gpuRenderer: _renderer, gameplayCanvasBackend: _backend,
    gameplayCanvasSize: _size, frameTiming: _timing, exposure: _exposure, ...base } = env;
  const classified = classifyGpuAdapterCapabilities({
    adapterName: probe?.renderer ?? null,
    vendor: probe?.vendor ?? null,
    ...(probe?.software !== undefined ? { software: probe.software } : {}),
  });
  return {
    ...base,
    gpuBackend: probe?.renderer?.slice(0, 80) || probe?.backend || "unknown",
    renderMode: classified.renderMode,
    webgl2Available: base.webgl2Available || probe?.backend === "webgl2",
    ...(probe ? { gameplayCanvasBackend: probe.backend } : {}),
    ...(probe?.exposure && probe.exposure > 0 && probe.exposure <= 16 ? { exposure: probe.exposure } : {}),
    ...(probe?.frameTiming ? { frameTiming: probe.frameTiming } : {}),
    ...(probe?.size ? { gameplayCanvasSize: probe.size } : {}),
    ...(probe?.vendor ? { gpuVendor: probe.vendor } : {}),
    ...(probe?.renderer ? { gpuRenderer: probe.renderer } : {}),
  };
}

export function classifyRenderMode(renderer?: string): RenderMode {
  return classifyGpuAdapterCapabilities({ adapterName: renderer ?? null }).renderMode;
}

function isValidRequestedBackend(value: unknown): value is RequestedRendererBackend {
  return value === "auto" || value === "webgpu" || value === "webgl2";
}

function isValidActiveBackend(value: unknown): value is ActiveRendererBackend {
  return (
    value === "webgpu" ||
    value === "webgpu-force-webgl" ||
    value === "webgl2" ||
    value === "unavailable"
  );
}

/**
 * Builds a schema-validated `GpuCapabilityProbe` from visible canvas observations,
 * runtime probe hooks (`window.__PRESSMAKE__.getGpuCapabilityProbe()`), and environment metadata.
 * Used identically by both Playwright and Electron verification runners.
 */
export function buildGpuCapabilityProbe(params: {
  readonly runtimeProbe?: RuntimeProbeResult | null;
  readonly canvasProbe?: GameplayCanvasProbe | null;
  readonly env?: Pick<
    RuntimeEnvironmentInfo,
    "gpuVendor" | "gpuRenderer" | "renderMode" | "gameplayCanvasBackend" | "webgl2Available"
  > | null;
  readonly requestedBackend?: RequestedRendererBackend;
}): GpuCapabilityProbe {
  const runtimeGpu =
    params.canvasProbe?.runtimeGpuProbe ?? params.runtimeProbe?.runtimeGpuProbe ?? null;

  const isSecureContext =
    typeof runtimeGpu?.isSecureContext === "boolean"
      ? runtimeGpu.isSecureContext
      : typeof params.canvasProbe?.isSecureContext === "boolean"
        ? params.canvasProbe.isSecureContext
        : typeof params.runtimeProbe?.isSecureContext === "boolean"
          ? params.runtimeProbe.isSecureContext
          : false;

  const hasNavigatorGpu =
    typeof runtimeGpu?.hasNavigatorGpu === "boolean"
      ? runtimeGpu.hasNavigatorGpu
      : typeof params.canvasProbe?.hasNavigatorGpu === "boolean"
        ? params.canvasProbe.hasNavigatorGpu
        : typeof params.runtimeProbe?.hasNavigatorGpu === "boolean"
          ? params.runtimeProbe.hasNavigatorGpu
          : false;

  const rawAdapterName =
    cleanProbeString(params.canvasProbe?.renderer, 200) ??
    cleanProbeString(runtimeGpu?.adapterName, 200) ??
    cleanProbeString(params.runtimeProbe?.renderer, 200) ??
    cleanProbeString(params.env?.gpuRenderer, 200);

  const rawVendor =
    cleanProbeString(params.canvasProbe?.vendor, 120) ??
    cleanProbeString(params.runtimeProbe?.vendor, 120) ??
    cleanProbeString(params.env?.gpuVendor, 120);

  const softwareFlag =
    runtimeGpu?.isSoftwareFallback === true ||
    params.canvasProbe?.software === true ||
    params.canvasProbe?.backend === "canvas2d" ||
    params.env?.gameplayCanvasBackend === "canvas2d" ||
    params.env?.renderMode === "software";

  const classified = classifyGpuAdapterCapabilities({
    adapterName: rawAdapterName ?? null,
    vendor: rawVendor ?? null,
    software: softwareFlag,
  });

  const adapterInfoRedacted =
    runtimeGpu?.adapterInfoRedacted === true || classified.adapterInfoRedacted;
  const isSoftwareFallback = classified.isSoftwareFallback;
  const confidence: "verified" | "unknown" =
    adapterInfoRedacted && !isSoftwareFallback
      ? "unknown"
      : runtimeGpu?.confidence === "unknown"
        ? "unknown"
        : classified.confidence;

  const requestedBackend: RequestedRendererBackend = isValidRequestedBackend(
    runtimeGpu?.requestedBackend,
  )
    ? runtimeGpu.requestedBackend
    : params.requestedBackend ?? "auto";

  const runtimeClaimedBackend: ActiveRendererBackend | undefined = isValidActiveBackend(
    runtimeGpu?.activeBackend,
  )
    ? runtimeGpu.activeBackend
    : undefined;

  const observedCanvasRaw = params.canvasProbe?.backend ?? params.env?.gameplayCanvasBackend;
  const canvasObservedBackend: ActiveRendererBackend | undefined =
    observedCanvasRaw === "webgpu"
      ? "webgpu"
      : observedCanvasRaw === "webgl2"
        ? "webgl2"
        : observedCanvasRaw === "webgl" || observedCanvasRaw === "canvas2d"
          ? "unavailable"
          : undefined;

  // Prefer actual drawn canvas observation whenever runtime self-reporting conflicts with it.
  // Allow `webgpu-force-webgl` when the canvas genuinely drew with a WebGL2 context.
  const runtimeConflictsWithCanvas =
    runtimeClaimedBackend !== undefined &&
    canvasObservedBackend !== undefined &&
    runtimeClaimedBackend !== canvasObservedBackend &&
    !(runtimeClaimedBackend === "webgpu-force-webgl" && canvasObservedBackend === "webgl2");

  // A self-report without any submitted canvas frames is not a backend observation.
  const unobservedWebGpu = runtimeClaimedBackend === "webgpu" && !canvasObservedBackend;
  const observedBackend: ActiveRendererBackend = unobservedWebGpu ? "unavailable" :
    runtimeConflictsWithCanvas && canvasObservedBackend !== undefined
      ? canvasObservedBackend
      : runtimeClaimedBackend ??
        canvasObservedBackend ??
        (params.runtimeProbe?.webgl2Available || params.env?.webgl2Available
          ? "webgl2"
          : "unavailable");

  const rawFirstFrameMs =
    typeof runtimeGpu?.firstFrameMs === "number" &&
    Number.isFinite(runtimeGpu.firstFrameMs) &&
    runtimeGpu.firstFrameMs >= 0
      ? runtimeGpu.firstFrameMs
      : typeof params.canvasProbe?.firstFrameMs === "number" &&
          Number.isFinite(params.canvasProbe.firstFrameMs) &&
          params.canvasProbe.firstFrameMs >= 0
        ? params.canvasProbe.firstFrameMs
        : undefined;

  const rawLost = Math.max(
    typeof runtimeGpu?.deviceLostCount === "number" &&
      Number.isInteger(runtimeGpu.deviceLostCount) &&
      runtimeGpu.deviceLostCount >= 0
      ? runtimeGpu.deviceLostCount
      : 0,
    typeof params.canvasProbe?.deviceLostCount === "number" &&
      Number.isInteger(params.canvasProbe.deviceLostCount) &&
      params.canvasProbe.deviceLostCount >= 0
      ? params.canvasProbe.deviceLostCount
      : 0,
  );

  const fallbackReason =
    (unobservedWebGpu ? "webgpu-no-submitted-gameplay-frame" : undefined) ??
    cleanProbeString(runtimeGpu?.fallbackReason, 400) ??
    (runtimeConflictsWithCanvas
      ? `runtime-probe-canvas-backend-mismatch: claimed=${runtimeClaimedBackend}, observed=${canvasObservedBackend}`
      : observedBackend === "unavailable"
        ? "no-webgl2-or-webgpu-context-available"
        : observedBackend === "webgl2" && requestedBackend === "webgpu"
          ? "webgpu-unavailable-fallback-webgl2"
          : undefined);

  return GpuCapabilityProbeSchema.parse({
    isSecureContext,
    hasNavigatorGpu,
    ...(classified.adapterName ? { adapterName: classified.adapterName } : {}),
    adapterInfoRedacted,
    isSoftwareFallback,
    confidence,
    requestedBackend,
    activeBackend: observedBackend,
    ...(rawFirstFrameMs !== undefined ? { firstFrameMs: Number(rawFirstFrameMs.toFixed(2)) } : {}),
    deviceLostCount: rawLost,
    ...(fallbackReason ? { fallbackReason } : {}),
  });
}

export type GameplayVerificationMode = GameplayMode;

export function getFiniteMetric(snap: GameSnapshot, key: string): number | null {
  const v = snap.metrics[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function missingRequiredMetrics(
  snap: GameSnapshot,
  gameplayMode: GameplayVerificationMode = "action",
): string[] {
  if (gameplayMode === "sandbox-pointer" || gameplayMode === "generic-interactive") return [];
  return REQUIRED_GAMEPLAY_NUMERIC_METRICS.filter((k) => getFiniteMetric(snap, k) === null);
}

export function parseDrainedTrajectory(
  samples: readonly unknown[],
  errors: readonly string[],
  gameplayMode: GameplayVerificationMode = "action",
): DrainedTrajectory {
  const points: TrajectoryPoint[] = [];
  const violations: string[] = [...errors];

  for (const raw of samples) {
    const parsed = GameSnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      violations.push(
        `Malformed recorded snapshot: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
      continue;
    }
    const snap = parsed.data;
    const missing = missingRequiredMetrics(snap, gameplayMode);
    if (missing.length > 0) {
      violations.push(
        `Tick ${snap.tick} missing mandatory telemetry metric(s): ${missing.join(", ")}`,
      );
      continue;
    }
    points.push({
      tick: snap.tick,
      x: getFiniteMetric(snap, "playerX") ?? 0,
      y: getFiniteMetric(snap, "playerY") ?? 0,
      boostCharge: getFiniteMetric(snap, "boostCharge") ?? 0,
      score: getFiniteMetric(snap, "score") ?? 0,
      recentEvents: [...snap.recentEvents],
      snapshot: snap,
    });
  }
  return { points, violations };
}

export interface InputDeliveryBoundary {
  tick: number;
  recentEvents: readonly string[];
  snapshot?: GameSnapshot;
  nativeTouch?: { x: number; y: number; gameplayTarget: boolean };
}

export type QualityInputCommand =
  | [method: "Input.dispatchKeyEvent", params: { type: "rawKeyDown" | "keyUp"; key: string; code: string; windowsVirtualKeyCode: number; modifiers?: number; location?: number }]
  | [method: "Input.dispatchMouseEvent", params: { type: "mousePressed" | "mouseMoved" | "mouseReleased"; x: number; y: number; button: "left" | "middle" | "right"; buttons?: number; modifiers?: number; clickCount?: number }]
  | [method: "Input.dispatchTouchEvent", params: { type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel"; touchPoints: { x: number; y: number; id: number }[]; timestamp?: number }];
