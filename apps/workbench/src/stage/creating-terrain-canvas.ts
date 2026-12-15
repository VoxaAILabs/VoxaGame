import type { LiveStageProgressSnapshot } from "@pressmake/protocol";
import { getActiveWorkbenchLocale, tr } from "../i18n/runtime-locale.js";
import { formatActiveAssetJobLabel } from "../live-growth/live-growth-state.js";
import type { TurnTimelineStep } from "../state.js";

export type CreatingStageStepIndex = 0 | 1 | 2 | 3;

export type CreatingStageTickerTag = "PLAN" | "ASSET" | "BUILD" | "PLAYTEST";

export interface CreatingStageStepNodePresentation {
  readonly index: CreatingStageStepIndex;
  readonly code: "01" | "02" | "03" | "04";
  readonly label: string;
  readonly state: "done" | "active" | "pending";
}

export interface CreatingStagePresentation {
  readonly stepIndex: CreatingStageStepIndex;
  readonly stepCode: "01" | "02" | "03" | "04";
  readonly hudDomain: string;
  readonly hudStepText: string;
  readonly stateShort: string;
  readonly tickerTag: CreatingStageTickerTag;
  readonly tickerText: string;
  readonly steps: readonly CreatingStageStepNodePresentation[];
}

export interface CreatingStageResolveInput {
  readonly engineId?: string | null;
  readonly activeTurnPhase?: string | null;
  readonly deepStageProgress?: LiveStageProgressSnapshot | null;
  readonly liveTimeline?: readonly TurnTimelineStep[] | null;
  readonly liveStatusMessage?: string | null;
}

const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/;

const PLAYTEST_RE =
  /试玩|验证|自检|检查|复核|验收|保存版本|保存|同步工作区|playtest|verif|review|ship[-_ ]?gate|check|commit|sync/i;
const ASSET_RE =
  /贴图|图片|素材|3d|模型|音频|音效|音乐|配音|材质|精灵|像素画|blender|asset|image|model|audio|sfx|music|pbr|glb|texture|sprite/i;
const BUILD_RE =
  /打包|构建|编译|写入|修改|代码|场景|操控|修复|微调|精修|build|compil|write|edit|scene|code|repair|refin|tuning|bundle/i;
const PLAN_RE =
  /构思|规划|方案|思考|推演|准备|理解|上下文|扫描|读取|问卷|plan|think|prepar|understand|context|scan|read/i;

const STEP_CODES: readonly ["01", "02", "03", "04"] = ["01", "02", "03", "04"];
const STEP_TAGS: readonly ["PLAN", "ASSET", "BUILD", "PLAYTEST"] = [
  "PLAN",
  "ASSET",
  "BUILD",
  "PLAYTEST",
];

function is2dEngine(engineId: string | null | undefined): boolean {
  return engineId === "phaser-2d";
}

function getStepLabel(index: CreatingStageStepIndex): string {
  switch (index) {
    case 0:
      return tr("构思方案", "Plan");
    case 1:
      return tr("雕琢资产", "Assets");
    case 2:
      return tr("搭建玩法", "Build");
    case 3:
      return tr("自动试玩", "Playtest");
  }
}

function getStepShortState(index: CreatingStageStepIndex, is2d: boolean): string {
  switch (index) {
    case 0:
      return tr("构思世界观", "Planning world");
    case 1:
      return is2d
        ? tr("雕琢场景资产", "Crafting scene assets")
        : tr("雕琢 3D 资产", "Crafting 3D assets");
    case 2:
      return tr("搭建场景玩法", "Building gameplay");
    case 3:
      return tr("真机试玩校验", "Playtest check");
  }
}

function getDefaultStepTicker(index: CreatingStageStepIndex, is2d: boolean): string {
  switch (index) {
    case 0:
      return tr(
        "正在规划核心玩法循环、镜头语言与光影氛围参数…",
        "Planning core gameplay loop, camera framing, and lighting atmosphere…",
      );
    case 1:
      return is2d
        ? tr(
            "正在生成角色精灵贴图、场景图层与环境音效资产…",
            "Crafting character sprites, scene layers, and sound effect assets…",
          )
        : tr(
            "正在生成主体 3D 模型、PBR 材质贴图与环境音频资产…",
            "Crafting 3D hero models, PBR materials, and ambient audio assets…",
          );
    case 2:
      return tr(
        "正在装配场景结构、核心交互玩法与键鼠/触控操控系统…",
        "Assembling scene layout, core gameplay mechanics, and input controls…",
      );
    case 3:
      return tr(
        "正在自动试玩校验帧率表现、操控响应与零报错启动…",
        "Running automated playtest for framerate, controls, and clean startup…",
      );
  }
}

function classifySignalText(raw: string): CreatingStageStepIndex | null {
  const text = raw.trim();
  if (!text) return null;
  if (PLAYTEST_RE.test(text)) return 3;
  if (ASSET_RE.test(text)) return 1;
  if (BUILD_RE.test(text)) return 2;
  if (PLAN_RE.test(text)) return 0;
  return null;
}

function pickLatestTimelineStep(timeline: readonly TurnTimelineStep[] | null | undefined): TurnTimelineStep | null {
  if (!timeline || timeline.length === 0) return null;
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const step = timeline[i];
    if (step && step.status === "running") return step;
  }
  return timeline[timeline.length - 1] ?? null;
}

function classifyTimelineStep(step: TurnTimelineStep | null): CreatingStageStepIndex | null {
  if (!step) return null;
  if (step.kind === "playtest") return 3;
  if (step.kind === "asset") return 1;
  if (step.kind === "build" || step.kind === "repair") return 2;
  const combined = [step.label, step.target, step.summary].filter(Boolean).join(" ");
  const byText = classifySignalText(combined);
  if (byText !== null) return byText;
  if (step.kind === "thinking") return 0;
  return null;
}

function sanitizeAsciiDetail(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.replace(/\s+/g, " ").trim();
  if (!trimmed || CJK_RE.test(trimmed)) return "";
  return trimmed;
}

function formatTimelineStepTicker(
  step: TurnTimelineStep | null,
  fallbackStep: CreatingStageStepIndex,
  is2d: boolean,
): string | null {
  if (!step) return null;
  const isEn = getActiveWorkbenchLocale() === "en-US";
  if (!isEn) {
    const target = step.target?.trim();
    const label = step.label.trim();
    const summary = step.summary?.trim();
    if (step.status === "running") {
      if (label && target) return `${label} · ${target}`;
      if (label) return label.endsWith("…") ? label : `${label}…`;
    }
    if (label && target) return `${label} · ${target}`;
    if (label && summary && !summary.includes(label)) return `${label} · ${summary}`;
    if (label) return label;
    return null;
  }

  const safeTarget = sanitizeAsciiDetail(step.target);
  const safeLabel = sanitizeAsciiDetail(step.label);
  if (safeLabel) {
    return safeTarget ? `${safeLabel} · ${safeTarget}` : safeLabel;
  }

  const probe = `${step.label} ${step.target ?? ""}`;
  if (step.kind === "playtest" || PLAYTEST_RE.test(probe)) {
    return safeTarget ? `Running playtest verification · ${safeTarget}` : getDefaultStepTicker(3, is2d);
  }
  if (step.kind === "asset" || ASSET_RE.test(probe)) {
    return safeTarget ? `Generating game asset · ${safeTarget}` : getDefaultStepTicker(1, is2d);
  }
  if (step.kind === "repair") {
    return "Resolving detected runtime issue automatically…";
  }
  if (step.kind === "build" || BUILD_RE.test(probe)) {
    return safeTarget ? `Updating scene implementation · ${safeTarget}` : getDefaultStepTicker(2, is2d);
  }
  if (step.kind === "thinking" || PLAN_RE.test(probe)) {
    return getDefaultStepTicker(0, is2d);
  }
  return getDefaultStepTicker(fallbackStep, is2d);
}

export function resolveCreatingStageState(input: CreatingStageResolveInput): CreatingStagePresentation {
  const is2d = is2dEngine(input.engineId);
  const deep = input.deepStageProgress;
  const isDeepLive = Boolean(deep && deep.hasOwner && !deep.terminal && !deep.paused);
  const latestTimelineStep = pickLatestTimelineStep(input.liveTimeline);
  // Reading a file or thinking between writes is not a new planning phase.
  const lastWork = input.liveTimeline?.findLast(step => (classifyTimelineStep(step) ?? 0) > 0);
  const observedStep = classifyTimelineStep(lastWork ?? null) ||
    classifySignalText(input.activeTurnPhase ?? "") || classifySignalText(input.liveStatusMessage ?? "");

  let stepIndex: CreatingStageStepIndex | null = null;

  if (isDeepLive && deep) {
    if (
      deep.waitingFor === "verification" ||
      deep.waitingFor === "frames" ||
      deep.waitingFor === "review" ||
      deep.waitingFor === "commit" ||
      deep.activeStage === "visual-critic" ||
      deep.activeStage === "final-ship-gate"
    ) {
      stepIndex = 3;
    } else if (deep.waitingFor === "assets" || deep.activeStage === "asset-production" ||
        deep.activeAssetJobs.some(job => job.status === "running")) {
      stepIndex = 1;
    } else if (deep.waitingFor === "refinement" || deep.activeStage === "targeted-refinement") {
      stepIndex = 2;
    } else if (deep.waitingFor === "entry" || deep.activeStage === "bootstrap-playable") {
      stepIndex = observedStep || 2;
    }
  }

  if (stepIndex === null) {
    stepIndex = observedStep ?? 0;
  }

  const isEn = getActiveWorkbenchLocale() === "en-US";
  let tickerText: string | null = null;

  if (isDeepLive && deep) {
    const activeJobs = deep.activeAssetJobs.filter(
      (job) => job.status === "running" || job.status === "queued",
    );
    if (activeJobs.length > 0 && stepIndex === 1) {
      const labels = activeJobs
        .map((job) => formatActiveAssetJobLabel(job))
        .filter(Boolean)
        .filter((item, idx, arr) => arr.indexOf(item) === idx)
        .slice(0, 2);
      const hasBlender = activeJobs.some((job) => job.track === "blender-managed");
      if (labels.length > 0) {
        tickerText = hasBlender
          ? tr(
              `Blender 沙盒正在生成 ${labels.join("、")} 网格与 PBR 材质贴图…`,
              `Blender sandbox is crafting ${labels.join(" & ")} meshes and PBR textures…`,
            )
          : tr(
              `正在生成 ${labels.join("、")} 场景资产与贴图…`,
              `Generating ${labels.join(" & ")} scene assets and textures…`,
            );
      }
    }
  }

  if (!tickerText && input.liveStatusMessage?.trim()) {
    const msg = input.liveStatusMessage.trim();
    if (!isEn || !CJK_RE.test(msg)) {
      tickerText = msg;
    }
  }

  if (!tickerText) {
    const activity = classifyTimelineStep(latestTimelineStep) === stepIndex ? latestTimelineStep : lastWork;
    if (activity && classifyTimelineStep(activity) === stepIndex) {
      tickerText = formatTimelineStepTicker(activity, stepIndex, is2d);
    }
  }

  if (!tickerText) {
    tickerText = getDefaultStepTicker(stepIndex, is2d);
  }

  // Final zero-CJK guarantee when workbench is in en-US locale.
  if (isEn && CJK_RE.test(tickerText)) {
    tickerText = getDefaultStepTicker(stepIndex, is2d);
  }

  const stepCode = STEP_CODES[stepIndex];
  const steps: CreatingStageStepNodePresentation[] = ([0, 1, 2, 3] as const).map((idx) => ({
    index: idx,
    code: STEP_CODES[idx],
    label: getStepLabel(idx),
    state: idx < stepIndex ? "done" : idx === stepIndex ? "active" : "pending",
  }));

  return {
    stepIndex,
    stepCode,
    hudDomain: is2d ? "STAGE CANVAS" : "WORLD TOPOLOGY",
    hudStepText: `STEP ${stepCode} / 04`,
    stateShort: getStepShortState(stepIndex, is2d),
    tickerTag: STEP_TAGS[stepIndex],
    tickerText,
    steps,
  };
}

/** Pure studio dark background (0.0% 8-bit gradient banding). */
export const TERRAIN_STAGE_BG = "#0a0b0e";
/** Canonical phase where front-rolling ridges crest crisply and Step 04 scan sweeps dead center. */
export const TERRAIN_STATIC_PHASE_SEC = 9.5;

export function drawStudioDotGrid(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const spacing = 28;
  const ox = (width % spacing) * 0.5;
  const oy = (height % spacing) * 0.5;
  ctx.fillStyle = "rgba(255,255,255,0.036)";
  for (let y = oy; y < height; y += spacing) {
    if (y < 24 || y > height - 24) continue;
    for (let x = ox; x < width; x += spacing) {
      if (x < 24 || x > width - 24) continue;
      ctx.fillRect(x, y, 1, 1);
    }
  }
}

/**
 * Draws the parametric 3D topographic relief on a 2D Retina canvas.
 * Matches the approved A+B specification:
 * - Zero pins / vertical needles / floating markers
 * - Studio opaque occlusion skirts for crisp 3D ridge silhouettes
 * - Upper-left key slope highlights + restrained structural cross-ribs
 * - Smooth optical verification sweep during Step 04 (st >= 2.7)
 */
export function drawParametricTerrainRelief(
  ctx: CanvasRenderingContext2D,
  timeSec: number,
  width: number,
  height: number,
  smoothStep: number,
): void {
  if (width <= 0 || height <= 0) return;

  ctx.fillStyle = TERRAIN_STAGE_BG;
  ctx.fillRect(0, 0, width, height);
  drawStudioDotGrid(ctx, width, height);

  const cx = width * 0.5;
  const cy = height * 0.39;
  const cols = 48;
  const rows = 24;

  const spanX = Math.min(width * 0.84, 760);
  const spanZ = Math.min(height * 0.52, 290);

  const amp = 34 + Math.min(Math.max(smoothStep, 0), 2.5) * 15;
  const yaw = Math.sin(timeSec * 0.32) * 0.22;
  const pitch = 0.54 + Math.cos(timeSec * 0.24) * 0.04;
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);

  const sampleHeight = (u: number, v: number): number => {
    const distSq = u * u * 0.88 + v * v * 1.15;
    const envelope = Math.exp(-distSq * 1.25);
    const swell1 = Math.sin(u * 3.4 - timeSec * 0.92) * Math.cos(v * 2.5 + timeSec * 0.55);
    const swell2 = Math.sin((u * 2.2 + v * 2.4) * 1.85 + timeSec * 0.72) * 0.48;
    const mainPeak =
      Math.exp(-Math.pow(u * 1.35 - Math.sin(timeSec * 0.48 + v * 1.6) * 0.42, 2) * 3.6) * 0.92;
    const sidePeak =
      Math.exp(
        -Math.pow(u * 1.5 + 0.62, 2) * 4.2 - Math.pow(v * 1.4 - 0.18, 2) * 3.8,
      ) *
      (0.55 + 0.28 * Math.sin(timeSec * 0.85));
    return (swell1 * 0.58 + swell2 + mainPeak + sidePeak - 0.22) * amp * envelope;
  };

  type ProjectedPoint = readonly [number, number, number, number];
  const project = (u: number, v: number, elev: number): ProjectedPoint => {
    const x0 = u * spanX * 0.54;
    const z0 = v * spanZ * 0.74;
    const y0 = -elev;
    const x1 = x0 * cosY - z0 * sinY;
    const z1 = x0 * sinY + z0 * cosY;
    const y2 = y0 * cosP + z1 * sinP;
    const z2 = -y0 * sinP + z1 * cosP;
    const persp = 640 / (640 - z2);
    return [cx + x1 * persp, cy + y2 * persp, z2, elev];
  };

  const grid: ProjectedPoint[][] = [];
  for (let r = 0; r <= rows; r += 1) {
    const v = (r / rows) * 2 - 1;
    const rowPts: ProjectedPoint[] = [];
    for (let c = 0; c <= cols; c += 1) {
      const u = (c / cols) * 2 - 1;
      rowPts.push(project(u, v, sampleHeight(u, v)));
    }
    grid.push(rowPts);
  }

  const scanU = smoothStep >= 2.7 ? ((timeSec * 0.55) % 1.5) * 2 - 1.5 : -99;

  for (let r = 0; r <= rows; r += 1) {
    const row = grid[r]!;
    const rowRatio = r / rows;
    const depthFade = 0.34 + rowRatio * 0.66;
    const frontBackSoft = Math.pow(Math.sin(rowRatio * Math.PI), 0.55);

    // Opaque studio occlusion skirt carves crisp front-over-back 3D ridge silhouettes
    ctx.beginPath();
    ctx.moveTo(row[0]![0], row[0]![1] + 46);
    for (let c = 0; c <= cols; c += 1) {
      ctx.lineTo(row[c]![0], row[c]![1]);
    }
    ctx.lineTo(row[cols]![0], row[cols]![1] + 46);
    ctx.closePath();
    ctx.fillStyle = "rgba(10, 11, 14, 0.88)";
    ctx.fill();

    // Restrained longitudinal structural cross-ribs
    if (r > 0) {
      const prevRow = grid[r - 1]!;
      ctx.lineWidth = 0.75;
      for (let c = 3; c < cols; c += 3) {
        const pPrev = prevRow[c]!;
        const pCur = row[c]!;
        const uCol = (c / cols) * 2 - 1;
        const edgeU = Math.max(0, 1 - Math.pow(Math.abs(uCol), 2.4));
        const elevNorm = Math.max(0, ((pPrev[3] + pCur[3]) * 0.5) / Math.max(amp, 1));
        const ribAlpha = (0.07 + elevNorm * 0.16) * depthFade * edgeU * frontBackSoft;
        if (ribAlpha < 0.015) continue;
        ctx.strokeStyle = `rgba(255,255,255,${ribAlpha.toFixed(4)})`;
        ctx.beginPath();
        ctx.moveTo(pPrev[0], pPrev[1]);
        ctx.lineTo(pCur[0], pCur[1]);
        ctx.stroke();
      }
    }

    // Luminous sculpted contour ridges with upper-left key slope highlights
    for (let c = 0; c < cols; c += 1) {
      const p0 = row[c]!;
      const p1 = row[c + 1]!;
      const u = ((c + 0.5) / cols) * 2 - 1;
      const edgeU = Math.max(0, 1 - Math.pow(Math.abs(u), 2.8));
      const elevNorm = Math.max(0, ((p0[3] + p1[3]) * 0.5) / Math.max(amp * 1.1, 1));
      const slope = (p1[3] - p0[3]) / Math.max(amp * 0.25, 1);
      const rimLight = Math.max(0, slope * 0.28);
      const scanBoost =
        smoothStep >= 2.7 ? Math.exp(-Math.pow((u - scanU) * 5.2, 2)) * 0.52 : 0;

      const alpha = Math.min(
        0.95,
        (0.16 + Math.pow(elevNorm, 0.85) * 0.68 + rimLight + scanBoost) *
          depthFade *
          (0.35 + frontBackSoft * 0.65) *
          edgeU,
      );
      if (alpha < 0.018) continue;

      ctx.strokeStyle = `rgba(244,246,252,${alpha.toFixed(4)})`;
      ctx.lineWidth = 0.95 + Math.pow(elevNorm, 0.9) * 1.15 + scanBoost * 0.9;
      ctx.beginPath();
      ctx.moveTo(p0[0], p0[1]);
      ctx.lineTo(p1[0], p1[1]);
      ctx.stroke();
    }
  }
}

export interface CreatingTerrainCanvasOptions {
  readonly shouldAutoStop?: () => boolean;
  readonly getDevicePixelRatio?: () => number;
  readonly matchMedia?: (query: string) => MediaQueryList | null;
  readonly requestFrame?: (cb: FrameRequestCallback) => number;
  readonly cancelFrame?: (id: number) => void;
  readonly createResizeObserver?: (cb: ResizeObserverCallback) => ResizeObserver;
}

export interface CreatingTerrainCanvasController {
  start(): void;
  stop(): void;
  dispose(): void;
  setStep(step: CreatingStageStepIndex): void;
  getStep(): CreatingStageStepIndex;
  isRunning(): boolean;
  isReducedMotion(): boolean;
  renderStaticFrame(timeSec?: number): boolean;
}

export function createCreatingTerrainCanvasController(
  canvas: HTMLCanvasElement,
  options: CreatingTerrainCanvasOptions = {},
): CreatingTerrainCanvasController {
  let active = false;
  let disposed = false;
  let rafId: number | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let reducedMotionMql: MediaQueryList | null = null;
  let width = 0;
  let height = 0;
  let targetStep: CreatingStageStepIndex = 0;
  let smoothStep = 0;
  let hasInitializedSmooth = false;
  let startNowMs: number | null = null;

  const reqFrame =
    options.requestFrame ??
    ((cb: FrameRequestCallback) =>
      typeof requestAnimationFrame === "function" ? requestAnimationFrame(cb) : 0);
  const cancelFrame =
    options.cancelFrame ??
    ((id: number) => {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
    });
  const getDpr =
    options.getDevicePixelRatio ??
    (() => (typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1));
  const queryMatchMedia =
    options.matchMedia ??
    ((query: string) =>
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia(query)
        : null);

  function getContext2d(): CanvasRenderingContext2D | null {
    try {
      return canvas.getContext("2d");
    } catch {
      return null;
    }
  }

  function isReducedMotion(): boolean {
    if (reducedMotionMql) return Boolean(reducedMotionMql.matches);
    const mql = queryMatchMedia("(prefers-reduced-motion: reduce)");
    return Boolean(mql?.matches);
  }

  function measureAndResize(): boolean {
    const rect =
      typeof canvas.getBoundingClientRect === "function"
        ? canvas.getBoundingClientRect()
        : { width: canvas.width, height: canvas.height };
    if (!rect.width || !rect.height) {
      width = 0;
      height = 0;
      return false;
    }
    const ctx = getContext2d();
    if (!ctx) return false;
    const dpr = Math.min(Math.max(getDpr(), 1), 2);
    width = rect.width;
    height = rect.height;
    const pixelW = Math.max(1, Math.round(width * dpr));
    const pixelH = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== pixelW) canvas.width = pixelW;
    if (canvas.height !== pixelH) canvas.height = pixelH;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return true;
  }

  function renderFrameAt(timeSec: number): boolean {
    const ctx = getContext2d();
    if (!ctx) return false;
    if (!width || !height) {
      if (!measureAndResize()) return false;
    }
    drawParametricTerrainRelief(ctx, timeSec, width, height, smoothStep);
    return true;
  }

  function cancelPendingFrame(): void {
    if (rafId !== null) {
      cancelFrame(rafId);
      rafId = null;
    }
  }

  const onWindowResize = (): void => {
    if (!active) return;
    if (measureAndResize() && isReducedMotion()) {
      smoothStep = targetStep;
      renderFrameAt(TERRAIN_STATIC_PHASE_SEC);
    }
  };

  const onReducedMotionChange = (): void => {
    if (!active) return;
    if (isReducedMotion()) {
      cancelPendingFrame();
      smoothStep = targetStep;
      measureAndResize();
      renderFrameAt(TERRAIN_STATIC_PHASE_SEC);
    } else if (rafId === null) {
      rafId = reqFrame(onAnimationFrame);
    }
  };

  function onAnimationFrame(nowMs: number): void {
    rafId = null;
    if (!active || disposed) return;
    if (options.shouldAutoStop?.()) {
      stop();
      return;
    }
    if (isReducedMotion()) {
      smoothStep = targetStep;
      renderFrameAt(TERRAIN_STATIC_PHASE_SEC);
      return;
    }
    smoothStep += (targetStep - smoothStep) * 0.08;
    if (startNowMs === null) startNowMs = nowMs;
    const elapsedSec = Math.max(0, (nowMs - startNowMs) * 0.001);
    renderFrameAt(TERRAIN_STATIC_PHASE_SEC + elapsedSec);
    if (active && !disposed) {
      rafId = reqFrame(onAnimationFrame);
    }
  }

  function attachObservers(): void {
    if (!resizeObserver) {
      const factory =
        options.createResizeObserver ??
        (typeof ResizeObserver === "function"
          ? (cb: ResizeObserverCallback) => new ResizeObserver(cb)
          : null);
      if (factory) {
        resizeObserver = factory(() => {
          onWindowResize();
        });
        resizeObserver.observe(canvas);
      }
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("resize", onWindowResize);
    }
    if (!reducedMotionMql) {
      reducedMotionMql = queryMatchMedia("(prefers-reduced-motion: reduce)");
      reducedMotionMql?.addEventListener?.("change", onReducedMotionChange);
    }
  }

  function detachObservers(): void {
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("resize", onWindowResize);
    }
    if (reducedMotionMql) {
      reducedMotionMql.removeEventListener?.("change", onReducedMotionChange);
      reducedMotionMql = null;
    }
  }

  function start(): void {
    if (disposed || active) return;
    active = true;
    if (!hasInitializedSmooth) {
      smoothStep = targetStep;
      hasInitializedSmooth = true;
    }
    attachObservers();
    const sized = measureAndResize();
    if (isReducedMotion()) {
      smoothStep = targetStep;
      if (sized) renderFrameAt(TERRAIN_STATIC_PHASE_SEC);
      return;
    }
    if (sized) {
      startNowMs = null;
      renderFrameAt(TERRAIN_STATIC_PHASE_SEC);
    }
    if (active && !disposed && rafId === null) {
      rafId = reqFrame(onAnimationFrame);
    }
  }

  function stop(): void {
    if (!active && rafId === null && !resizeObserver && !reducedMotionMql) return;
    active = false;
    cancelPendingFrame();
    detachObservers();
  }

  function dispose(): void {
    stop();
    disposed = true;
  }

  function setStep(step: CreatingStageStepIndex): void {
    targetStep = step;
    if (!hasInitializedSmooth) {
      smoothStep = step;
      hasInitializedSmooth = true;
    }
    if (active && isReducedMotion()) {
      smoothStep = step;
      renderFrameAt(TERRAIN_STATIC_PHASE_SEC);
    }
  }

  return {
    start,
    stop,
    dispose,
    setStep,
    getStep: () => targetStep,
    isRunning: () => active && rafId !== null,
    isReducedMotion,
    renderStaticFrame: (timeSec = TERRAIN_STATIC_PHASE_SEC) => {
      smoothStep = targetStep;
      measureAndResize();
      return renderFrameAt(timeSec);
    },
  };
}
