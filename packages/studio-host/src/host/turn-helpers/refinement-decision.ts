import {
  evaluateVisualCriticGate,
  MIN_VISUAL_CRITIC_CONFIDENCE,
  shouldStopRefinementLoop,
  type PlaytestEvidence,
  type RuntimeEnvironmentInfo,
  type StageExecutionReceipt,
  type TargetedRefinementStopReason,
  type VisualCriticPairwiseResult,
  type VisualCriticVerdict,
} from "@pressmake/protocol";
import {
  shouldAdoptRefinedCandidate,
  visualRegressionReason,
  type CandidateAdoptionHardGates,
} from "../../director/creation-job.js";
import type { CandidateActionEvidenceSummary } from "../../verification/visual-coverage.js";
import type { PairwiseEvidenceFailureKind } from "../../verification/visual-critic.js";
import type { RefinementDraftKind } from "./refinement-draft.js";

export type StageExecutionOutcome = NonNullable<StageExecutionReceipt["outcome"]>;
export type PerformanceEvidence = Pick<PlaytestEvidence, "environments" | "visualReviewManifests">;
export type PerformanceViewport = "desktop" | "mobile";
type ViewportId = RuntimeEnvironmentInfo["viewportId"];

function comparisonViewports(a: PerformanceEvidence | undefined, b: PerformanceEvidence): ViewportId[] {
  const views = new Set<ViewportId>(["desktop"]);
  for (const env of [...(a?.environments ?? []), ...b.environments]) views.add(env.viewportId);
  if (!views.has("mobile-landscape")) views.add("mobile");
  return [...views];
}

function targetViewport(view: ViewportId): PerformanceViewport {
  return view === "desktop" ? "desktop" : "mobile";
}

/**
 * Strict diagnostic targets for headless offscreen compositing.
 * Offscreen draw intervals include compositor scheduling and cannot by themselves
 * prove the display's real presentation rate, so absolute ceilings serve as diagnostic
 * telemetry and baseline-relative tail floors rather than default equal-clock vetoes.
 */
export const OFFSCREEN_LIMITS = {
  desktop: {
    p50Ms: 24,
    p95Ms: 34,
    p99Ms: 66,
    over50Ratio: 0.05,
  },
  mobile: {
    p50Ms: 34,
    p95Ms: 45,
    p99Ms: 75,
    over50Ratio: 0.08,
  },
  relativeMultiplier: 1.15,
  p95JitterMs: 2,
  p99RelativeMultiplier: 1.5,
  p99RelativeJitterMs: 10,
  hitchRelativeMultiplier: 1.5,
  hitchRelativeBuffer: 0.02,
  minSteadyIntervals: 10,
  firstSceneFrameFloorMs: 2500,
  firstSceneFrameMultiplier: 2.5,
} as const;

function relativeFrameBudget(prior: number, jitterMs = 0): number {
  return prior * OFFSCREEN_LIMITS.relativeMultiplier + jitterMs;
}

function withinFrameBudget(value: number | undefined, limit: number, prior?: number, jitterMs = 0): boolean {
  if (value === undefined || !(value > 0 && value <= limit)) return false;
  return prior === undefined || value <= relativeFrameBudget(prior, jitterMs);
}

/**
 * Strict offscreen diagnostic check combining absolute viewport ceilings with relative
 * baseline guards. Retained for diagnostic telemetry and backwards-compatible tests.
 */
export function performancePreserved(
  best: PerformanceEvidence | undefined,
  candidate: PerformanceEvidence,
): boolean {
  return comparisonViewports(best, candidate).every((view) => {
    const limits = OFFSCREEN_LIMITS[targetViewport(view)];
    const sample = candidate.environments.find((e) => e.viewportId === view);
    const baseline = best?.environments.find((e) => e.viewportId === view);
    const stats = sample?.actionFrameCadence;
    const timing = sample?.frameTiming;
    const prior = baseline?.frameTiming;
    // Program draw/submit measurements cannot be replaced by browser rAF cadence.
    if (!sample || !baseline || (baseline.renderMode === "hardware" && sample.renderMode !== "hardware")) return false;
    if (baseline.gameplayCanvasBackend !== sample.gameplayCanvasBackend ||
        !compatibleTimingSource(baseline) || !compatibleTimingSource(sample)) return false;
    if (sample.gameplayCanvasBackend !== "canvas2d") {
      if (
        !hasUsableDrawTiming(prior) || !hasUsableDrawTiming(timing) ||
        prior.source !== timing.source ||
        !withinFrameBudget(timing.steadyP50Ms, limits.p50Ms, prior?.steadyP50Ms) ||
        !withinFrameBudget(timing.steadyP95Ms, limits.p95Ms, prior?.steadyP95Ms, OFFSCREEN_LIMITS.p95JitterMs) ||
        !withinFrameBudget(timing.steadyP99Ms, limits.p99Ms) ||
        timing.over50ms / timing.steadyIntervals > limits.over50Ratio ||
        !(
          timing.firstSceneFrameMs >= 0 &&
          timing.firstSceneFrameMs <=
            Math.max(
              OFFSCREEN_LIMITS.firstSceneFrameFloorMs,
              (prior?.firstSceneFrameMs ?? 0) * OFFSCREEN_LIMITS.firstSceneFrameMultiplier,
            )
        )
      ) {
        return false;
      }
      if (!baseline.actionFrameCadence && !stats) return true;
    }
    return (
      !!stats &&
      withinFrameBudget(stats.medianFrameIntervalMs, limits.p50Ms, baseline.actionFrameCadence?.medianFrameIntervalMs) &&
      withinFrameBudget(
        stats.p95FrameIntervalMs,
        limits.p95Ms,
        baseline.actionFrameCadence?.p95FrameIntervalMs,
        OFFSCREEN_LIMITS.p95JitterMs,
      ) &&
      (stats.over50ms ?? stats.over33ms) / stats.intervals <= limits.over50Ratio
    );
  });
}

export interface ViewportFrameRateTargets {
  readonly desktop?: number;
  readonly mobile?: number;
}

export interface FrameRateRequirementSpec {
  readonly required: ViewportFrameRateTargets;
  readonly preferred: ViewportFrameRateTargets;
}

export interface FrameRateGapDetail {
  readonly viewport: PerformanceViewport;
  readonly requestedFps: number;
  readonly status: "unverified" | "below_target";
  readonly measuredFps?: number;
  readonly message: string;
}

const FPS_NEGATED_OR_CEILING_RE =
  /(?:不要求|不必|无需|不用|不需要|不超过|上限|最多)|\b(?:not required|no need|without requiring|up to|at most|cap(?:ped)?\s+at|max(?:imum)?\s+of|limit(?:ed)?\s+to)\b/i;
const FPS_SOFT_PREFERENCE_RE =
  /(?:尽量|最好|可选|理想|优先)|\b(?:optional(?:ly)?|prefer(?:red|ably)?|ideally|if possible|when possible|nice to have|best effort)\b/i;
const DESKTOP_MARKER_RE = /\bdesktop\b|桌面(?:端)?|电脑(?:端)?/iu;
const MOBILE_MARKER_RE = /\b(?:mobile|phone)\b|移动端|手机(?:端)?/iu;
const VIEWPORT_TOKEN_RE = /\b(?:desktop|mobile|phone)\b|桌面(?:端)?|电脑(?:端)?|移动端|手机(?:端)?/giu;
const FPS_MATCH_RE =
  /(?<![\d.])(\d{1,3}(?:\.\d+)?)\s*(?:fps\b|frames?\s+per\s+second\b|帧\/秒|帧每秒)|\bfps\s*(?:>=|≥|:|of|at\s+least|min(?:imum)?(?:\s+of)?)\s*(\d{1,3})\b|(?:每秒|稳定|至少|保持|必须|不低于|达到|锁定|锁|维持|跑满|桌面端?|电脑端?|移动端|手机端?)\s*(\d{1,3})\s*帧(?!动画|序列|截图)|帧率(?:至少|不低于|保持|稳定|达到|为|要|需)?\s*(\d{1,3})/giu;
const SUBCLAUSE_SPLIT_RE =
  /(?:\s+(?:and|while|whereas|but|with)\s+|\s*(?:[|&]|(?<!帧)\/)\s*|\s*(?:且|并且|同时|而|以及|和)\s*)/i;

interface RawFpsMatch {
  readonly fps: number;
  readonly index: number;
  readonly end: number;
}

function findFpsMatches(text: string): RawFpsMatch[] {
  const matches: RawFpsMatch[] = [];
  FPS_MATCH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FPS_MATCH_RE.exec(text)) !== null) {
    const raw = match[1] ?? match[2] ?? match[3] ?? match[4];
    const fps = Number(raw);
    if (Number.isFinite(fps) && fps >= 1 && fps <= 240) {
      matches.push({ fps, index: match.index, end: match.index + match[0].length });
    }
  }
  return matches;
}

function classifyClauseSegments(clause: string): string[] {
  const topMatches = findFpsMatches(clause);
  if (!topMatches.length) return [];

  const split = clause
    .split(SUBCLAUSE_SPLIT_RE)
    .map((part) => part.trim())
    .filter(Boolean);

  // Preserve a shared floor ("desktop and mobile 60 fps"), but keep a qualifier
  // from an unrelated subclause ("prefer rich colors and maintain 60 fps") local.
  if (topMatches.length === 1) {
    const scoped = split.find(part => findFpsMatches(part).length);
    if (!scoped || DESKTOP_MARKER_RE.test(clause) !== DESKTOP_MARKER_RE.test(scoped) ||
        MOBILE_MARKER_RE.test(clause) !== MOBILE_MARKER_RE.test(scoped)) return [clause];
    return [scoped];
  }
  const segments: string[] = [];
  for (const part of split) {
    const partMatches = findFpsMatches(part);
    if (partMatches.length <= 1) {
      if (partMatches.length === 1) segments.push(part);
      continue;
    }
    // Unseparated multi-target clause such as "desktop 60 fps mobile 30 fps"
    // or "60 fps desktop 30 fps mobile": split by viewport tokens around each FPS match.
    const vpTokens: Array<{ start: number; end: number }> = [];
    VIEWPORT_TOKEN_RE.lastIndex = 0;
    let vpMatch: RegExpExecArray | null;
    while ((vpMatch = VIEWPORT_TOKEN_RE.exec(part)) !== null) {
      vpTokens.push({ start: vpMatch.index, end: vpMatch.index + vpMatch[0].length });
    }
    const viewportBeforeFirst = vpTokens.some((token) => token.end <= partMatches[0]!.index);
    let offset = 0;
    for (let i = 0; i < partMatches.length; i += 1) {
      const current = partMatches[i]!;
      const next = partMatches[i + 1];
      let sliceEnd = part.length;
      if (next) {
        if (viewportBeforeFirst) {
          const boundaryVp = vpTokens.find((token) => token.start >= current.end && token.end <= next.index);
          sliceEnd = boundaryVp ? boundaryVp.start : Math.floor((current.end + next.index) / 2);
        } else {
          const trailingVp = vpTokens.find((token) => token.start >= current.end && token.end <= next.index);
          sliceEnd = trailingVp ? trailingVp.end : next.index;
        }
      }
      const sub = part.slice(offset, sliceEnd).trim();
      if (sub) segments.push(sub);
      offset = sliceEnd;
    }
  }
  return segments;
}

/**
 * Parses explicit creator FPS targets into structured per-viewport required vs preferred floors.
 * Evaluates trusted prompts/constraints only, preserving viewport scoping across phrases like
 * "desktop 60 fps and mobile 30 fps".
 */
export function parseExplicitFrameRateRequirements(constraints: readonly string[]): FrameRateRequirementSpec {
  const required: { desktop?: number; mobile?: number } = {};
  const preferred: { desktop?: number; mobile?: number } = {};

  for (const clause of constraints.join("\n").split(/[。!?！？；;\n，,]|\.(?!\d)/)) {
    const trimmed = clause.trim();
    if (!trimmed) continue;
    for (const segment of classifyClauseSegments(trimmed)) {
      if (FPS_NEGATED_OR_CEILING_RE.test(segment)) continue;
      const matches = findFpsMatches(segment);
      if (!matches.length) continue;
      const fps = Math.max(...matches.map((m) => m.fps));
      const target = FPS_SOFT_PREFERENCE_RE.test(segment) ? preferred : required;
      const hasDesktop = DESKTOP_MARKER_RE.test(segment);
      const hasMobile = MOBILE_MARKER_RE.test(segment);
      if (hasDesktop || !hasMobile) {
        target.desktop = Math.max(target.desktop ?? 0, fps);
      }
      if (hasMobile || !hasDesktop) {
        target.mobile = Math.max(target.mobile ?? 0, fps);
      }
    }
  }

  return { required, preferred };
}

function compatibleTimingSource(env: RuntimeEnvironmentInfo): boolean {
  if (!env.frameTiming) return true;
  switch (env.gameplayCanvasBackend) {
    case "webgpu": return env.frameTiming.source === "webgpu-submit";
    case "webgl":
    case "webgl2": return env.frameTiming.source === "webgl-default-draw";
    case "canvas2d": return false;
    default: return true;
  }
}

function verifiedMedianMsForFpsRequirement(env: RuntimeEnvironmentInfo | undefined): number | undefined {
  if (!env || !compatibleTimingSource(env)) return undefined;
  if (env.gameplayCanvasBackend === "canvas2d" && hasUsableActionCadence(env.actionFrameCadence)) {
    return env.actionFrameCadence.medianFrameIntervalMs;
  }
  return hasUsableDrawTiming(env.frameTiming) ? env.frameTiming.steadyP50Ms : undefined;
}

/**
 * Evaluates explicit required creator FPS targets against measured playtest evidence.
 * Missing or sparse timing is reported as unverified (never silently satisfied).
 */
export function evaluateExplicitFrameRateGaps(
  evidence: PerformanceEvidence,
  constraints: readonly string[],
): FrameRateGapDetail[] {
  const { required } = parseExplicitFrameRateRequirements(constraints);
  const gaps: FrameRateGapDetail[] = [];

  for (const view of comparisonViewports(undefined, evidence)) {
    const viewport = targetViewport(view);
    const requestedFps = required[viewport];
    if (!requestedFps) continue;
    const env = evidence.environments.find((e) => e.viewportId === view);
    const medianMs = verifiedMedianMsForFpsRequirement(env);
    if (medianMs === undefined) {
      gaps.push({
        viewport,
        requestedFps,
        status: "unverified",
        message: `Frame rate pending: ${view} cannot verify the requested ${requestedFps} fps`,
      });
      continue;
    }
    const measuredFps = Math.round(1000 / medianMs);
    if (measuredFps < requestedFps) {
      gaps.push({
        viewport,
        requestedFps,
        status: "below_target",
        measuredFps,
        message: `Frame rate gap: ${view} cannot verify the requested ${requestedFps} fps (measured ~${measuredFps} fps)`,
      });
    }
  }
  return gaps;
}

export type RefinementPerformanceStatus =
  | "passed"
  | "regressed"
  | "requirement_unmet"
  | "unverified"
  | "incompatible";

export interface RefinementPerformanceAssessment {
  readonly status: RefinementPerformanceStatus;
  readonly blocked: boolean;
  readonly unverified: boolean;
  readonly requiresRecapture: boolean;
  readonly candidateTimingIncomplete: boolean;
  readonly baselineTimingIncomplete: boolean;
  readonly repairDraft: boolean;
  readonly diagnosticSlow: boolean;
  readonly feedback: string;
  readonly problems: readonly string[];
  readonly requirement?: string;
  readonly requirementGaps: readonly FrameRateGapDetail[];
}

function hasUsableDrawTiming(
  timing: RuntimeEnvironmentInfo["frameTiming"],
): timing is NonNullable<RuntimeEnvironmentInfo["frameTiming"]> & {
  steadyP50Ms: number; steadyP95Ms: number; steadyP99Ms: number;
} {
  // The collector emits all three percentiles together once it has ten intervals.
  return !!timing &&
    timing.steadyIntervals >= OFFSCREEN_LIMITS.minSteadyIntervals &&
    timing.steadyIntervals < timing.frameCount &&
    timing.over50ms >= 0 && timing.over50ms <= timing.steadyIntervals &&
    (timing.steadyP50Ms ?? 0) > 0 &&
    (timing.steadyP95Ms ?? 0) > 0 &&
    (timing.steadyP99Ms ?? 0) > 0 &&
    timing.firstSceneFrameMs >= 0;
}

function hasUsableActionCadence(
  cadence: RuntimeEnvironmentInfo["actionFrameCadence"],
): cadence is NonNullable<RuntimeEnvironmentInfo["actionFrameCadence"]> {
  return Boolean(
    cadence &&
      cadence.intervals >= OFFSCREEN_LIMITS.minSteadyIntervals &&
      cadence.medianFrameIntervalMs > 0 &&
      cadence.p95FrameIntervalMs > 0,
  );
}

function describeViewportTiming(
  timing: RuntimeEnvironmentInfo["frameTiming"],
  action: RuntimeEnvironmentInfo["actionFrameCadence"],
): string {
  const drawText = timing
    ? `${[timing.steadyP50Ms ?? "?", timing.steadyP95Ms ?? "?", timing.steadyP99Ms ?? "?"].join("/")}ms, >50ms ${timing.over50ms}/${timing.steadyIntervals}`
    : "draw timing unavailable";
  const actionText = action
    ? `, action ${action.medianFrameIntervalMs}/${action.p95FrameIntervalMs}ms, ${
        action.over50ms === undefined ? `>33ms ${action.over33ms}` : `>50ms ${action.over50ms}`
      }/${action.intervals}`
    : "";
  return drawText + actionText;
}

/**
 * Comparable relative performance judgment for visual refinement:
 * - Drops the fixed 24ms/34ms offscreen absolute veto when baseline & candidate share equal host pacing.
 * - Preserves sustained degradation guards across P50, P95, tail P99, hitch ratio, first-scene load,
 *   hardware render mode, WebGPU submit provenance, and representative action cadence.
 * - Never silently passes missing, stripped, sparse, or incomparable timing samples (marks `unverified`).
 * - Evaluates explicit per-viewport FPS requirements structurally.
 */
export function assessRefinementPerformance(
  best: PerformanceEvidence | undefined,
  candidate: PerformanceEvidence,
  constraints: readonly string[],
): RefinementPerformanceAssessment {
  const requirementGaps = evaluateExplicitFrameRateGaps(candidate, constraints);
  const requirement = requirementGaps[0]?.message;
  const notes: string[] = [];
  const regressionProblems: string[] = [];
  const unverifiedProblems: string[] = [];
  const incompatibleProblems: string[] = [];
  let candidateTimingIncomplete = false;
  let baselineTimingIncomplete = false;

  const cadenceRegressed = (prior: number, next: number, tolerance = 0) =>
    next > relativeFrameBudget(prior, tolerance);

  for (const view of comparisonViewports(best, candidate)) {
    const limits = OFFSCREEN_LIMITS[targetViewport(view)];
    const before = best?.environments.find((e) => e.viewportId === view);
    const after = candidate.environments.find((e) => e.viewportId === view);
    const prior = before?.frameTiming;
    const next = after?.frameTiming;
    const baseAction = before?.actionFrameCadence;
    const action = after?.actionFrameCadence;

    if (!before || !after) {
      incompatibleProblems.push(`Missing ${view} render evidence.`);
      continue;
    }
    if (before.renderMode === "hardware" && after.renderMode !== "hardware") {
      incompatibleProblems.push(`${view} render mode downgraded (${before.renderMode} -> ${after.renderMode}).`);
      continue;
    }
    if (before.viewportWidth !== after.viewportWidth || before.viewportHeight !== after.viewportHeight ||
        before.gameplayCanvasBackend !== after.gameplayCanvasBackend ||
        !compatibleTimingSource(before) || !compatibleTimingSource(after)) {
      incompatibleProblems.push(`${view} viewport, backend or timing source incompatible.`);
      continue;
    }

    notes.push(`${view} ${describeViewportTiming(prior, baseAction)} -> ${describeViewportTiming(next, action)}`);

    // Only an explicitly identified Canvas2D capture may rely on action rAF alone.
    const drawExpected = before.gameplayCanvasBackend !== "canvas2d";
    if (drawExpected) {
      const priorUsable = hasUsableDrawTiming(prior);
      const nextUsable = hasUsableDrawTiming(next);
      if (!priorUsable || !nextUsable) {
        if (!priorUsable) baselineTimingIncomplete = true;
        if (!nextUsable) candidateTimingIncomplete = true;
        unverifiedProblems.push(`${view} draw timing unverified`);
      } else if (prior.source !== next.source) {
        incompatibleProblems.push(`${view} timing source mismatch (${prior.source} -> ${next.source}).`);
      } else {
        if (
          next.firstSceneFrameMs >
          Math.max(
            OFFSCREEN_LIMITS.firstSceneFrameFloorMs,
            prior.firstSceneFrameMs * OFFSCREEN_LIMITS.firstSceneFrameMultiplier,
          )
        ) {
          regressionProblems.push(`${view} first scene ${prior.firstSceneFrameMs} -> ${next.firstSceneFrameMs}ms`);
        }

        if (
          cadenceRegressed(prior.steadyP50Ms, next.steadyP50Ms) ||
          cadenceRegressed(prior.steadyP95Ms, next.steadyP95Ms, OFFSCREEN_LIMITS.p95JitterMs)
        ) {
          regressionProblems.push(`${view} draw cadence regressed`);
        }

        const p99Limit = Math.max(
          limits.p99Ms,
          prior.steadyP99Ms * OFFSCREEN_LIMITS.p99RelativeMultiplier + OFFSCREEN_LIMITS.p99RelativeJitterMs,
        );
        if (next.steadyP99Ms > p99Limit) {
          regressionProblems.push(`${view} tail latency (P99) regressed (${prior.steadyP99Ms} -> ${next.steadyP99Ms}ms)`);
        }

        const priorHitchRatio = prior.over50ms / prior.steadyIntervals;
        const nextHitchRatio = next.over50ms / next.steadyIntervals;
        const hitchLimit = Math.max(
          limits.over50Ratio,
          priorHitchRatio * OFFSCREEN_LIMITS.hitchRelativeMultiplier + OFFSCREEN_LIMITS.hitchRelativeBuffer,
        );
        if (nextHitchRatio > hitchLimit) {
          regressionProblems.push(
            `${view} hitch ratio regressed (${prior.over50ms}/${prior.steadyIntervals} -> ${next.over50ms}/${next.steadyIntervals})`,
          );
        }
      }
    }
    if (!drawExpected || baseAction) {
      const priorUsable = hasUsableActionCadence(baseAction);
      const nextUsable = hasUsableActionCadence(action) &&
        (baseAction?.over50ms === undefined || action.over50ms !== undefined);
      if (!priorUsable || !nextUsable) {
        if (!priorUsable) baselineTimingIncomplete = true;
        if (!nextUsable) candidateTimingIncomplete = true;
        unverifiedProblems.push(`${view} action cadence unverified`);
      } else {
        checkActionCadenceRegression(view, limits.over50Ratio, baseAction, action, cadenceRegressed, regressionProblems);
      }
    }
  }

  const requirementUnverified = requirementGaps.some((gap) => gap.status === "unverified");
  if (requirementUnverified) {
    candidateTimingIncomplete = true;
  }

  let status: RefinementPerformanceStatus = "passed";
  if (incompatibleProblems.length > 0) {
    status = "incompatible";
  } else if (unverifiedProblems.length > 0) {
    status = "unverified";
  } else if (requirementGaps.length > 0) {
    status = "requirement_unmet";
  } else if (regressionProblems.length > 0) {
    status = "regressed";
  }

  const blocked = status !== "passed";
  const unverified = status === "unverified" || requirementUnverified;
  const requiresRecapture = unverified && candidateTimingIncomplete;
  // A measured slow working head (regressed or below explicit FPS target) can be sealed
  // as a private draft for author optimization; missing/incompatible evidence cannot.
  const repairDraft =
    status === "regressed" || (status === "requirement_unmet" && !requirementUnverified);

  const allProblems = [
    ...incompatibleProblems,
    ...unverifiedProblems,
    ...requirementGaps.map((g) => g.message),
    ...regressionProblems,
  ];

  const diagnosticSlow = !performancePreserved(best, candidate);
  let feedback = "";
  if (status === "incompatible") {
    feedback = incompatibleProblems.join(" ");
  } else if (status === "unverified") {
    feedback =
      `Performance timing unverified (${allProblems.join(", ")}). Recapture comparable timing before promotion. ` +
      `Offscreen P50/P95/P99, presentation FPS unverified. ${notes.join(". ")}`;
  } else if (blocked) {
    feedback =
      `Fix performance. ${allProblems.join(", ")}. ` +
      `Offscreen P50/P95/P99, presentation FPS unverified. ${notes.join(". ")}`;
  } else if (diagnosticSlow) {
    feedback =
      `Diagnostic only. Offscreen P50/P95/P99, presentation FPS unverified. ${notes.join(". ")}`;
  }

  return {
    status,
    blocked,
    unverified,
    requiresRecapture,
    candidateTimingIncomplete,
    baselineTimingIncomplete,
    repairDraft,
    diagnosticSlow,
    feedback,
    problems: allProblems,
    ...(requirement ? { requirement } : {}),
    requirementGaps,
  };
}

function checkActionCadenceRegression(
  view: ViewportId,
  hitchFloor: number,
  baseAction: NonNullable<RuntimeEnvironmentInfo["actionFrameCadence"]>,
  action: NonNullable<RuntimeEnvironmentInfo["actionFrameCadence"]>,
  cadenceRegressed: (prior: number, next: number, tolerance?: number) => boolean,
  problems: string[],
): void {
  if (
    cadenceRegressed(baseAction.medianFrameIntervalMs, action.medianFrameIntervalMs) ||
    cadenceRegressed(baseAction.p95FrameIntervalMs, action.p95FrameIntervalMs, OFFSCREEN_LIMITS.p95JitterMs)
  ) {
    problems.push(`${view} action cadence regressed`);
    return;
  }
  const useOver50 = baseAction.over50ms !== undefined && action.over50ms !== undefined;
  const priorCount = useOver50 ? baseAction.over50ms! : baseAction.over33ms;
  const nextCount = useOver50 ? action.over50ms! : action.over33ms;
  const priorRatio = priorCount / baseAction.intervals;
  const nextRatio = nextCount / action.intervals;
  const limit = Math.max(
    hitchFloor,
    priorRatio * OFFSCREEN_LIMITS.hitchRelativeMultiplier + OFFSCREEN_LIMITS.hitchRelativeBuffer,
  );
  if (nextRatio > limit) {
    problems.push(`${view} action hitch ratio regressed (${nextCount}/${action.intervals})`);
  }
}

// ---------------------------------------------------------------------------
// Pure State-Machine Decision Layer for Private Draft Visual Refinement Loop
// ---------------------------------------------------------------------------

export interface RefinementStepState {
  readonly pendingHeadSourceRev: string | null;
  readonly completedAuthorRounds: number;
  readonly configuredMaxRounds: number;
  readonly canInvokeAuthor: boolean;
  readonly canRepairBaseline: boolean;
  readonly hasPrivateDraft: boolean;
}

export type NextRefinementStep =
  | {
      readonly action: "review_working_head";
      readonly sourceRev: string;
      readonly authorRound: number;
      readonly consumesAuthorRound: false;
    }
  | {
      readonly action: "author_edit";
      readonly authorRound: number;
      readonly source: "private_draft" | "public_baseline";
      readonly consumesAuthorRound: true;
    }
  | {
      readonly action: "stop";
      readonly reason: "max_rounds_reached" | "author_unavailable" | "baseline_complete";
    };

/**
 * Decouples working-head review from author edit rounds:
 * - A pending working head is reviewed first without consuming an author round.
 * - Subsequent author rounds edit the sealed private draft when one exists, or fall back
 *   to the public baseline only when baseline repair is needed and rounds remain.
 */
export function selectNextRefinementStep(state: RefinementStepState): NextRefinementStep {
  if (state.pendingHeadSourceRev) {
    return {
      action: "review_working_head",
      sourceRev: state.pendingHeadSourceRev,
      authorRound: state.completedAuthorRounds,
      consumesAuthorRound: false,
    };
  }
  if (!state.hasPrivateDraft && !state.canRepairBaseline) {
    return { action: "stop", reason: "baseline_complete" };
  }
  if (!state.canInvokeAuthor) {
    return { action: "stop", reason: "author_unavailable" };
  }
  if (state.completedAuthorRounds >= state.configuredMaxRounds) {
    return { action: "stop", reason: "max_rounds_reached" };
  }
  return {
    action: "author_edit",
    authorRound: state.completedAuthorRounds + 1,
    source: state.hasPrivateDraft ? "private_draft" : "public_baseline",
    consumesAuthorRound: true,
  };
}

export interface VerificationFailureDecisionInput {
  readonly isWorkingHead: boolean;
  readonly canRepairBaseline: boolean;
  readonly canInvokeAuthor: boolean;
  readonly completedAuthorRounds: number;
  readonly configuredMaxRounds: number;
  readonly failure: StageExecutionOutcome;
  readonly repairable: boolean;
  readonly isDuplicateDigest: boolean;
  readonly reason: string;
}

export type VerificationFailureDecision =
  | {
      readonly action: "fallback_to_baseline";
      readonly outcome: StageExecutionOutcome;
      readonly reason: string;
    }
  | {
      readonly action: "stop";
      readonly outcome: StageExecutionOutcome;
      readonly reason: string;
    };

/**
 * Failed working heads are never promoted or carried as private drafts; when the public
 * baseline itself still needs refinement and budget remains, fall back cleanly to baseline.
 * Duplicate artifact digests on author rounds stop immediately before paid critic calls.
 */
export function decideOnVerificationFailure(
  input: VerificationFailureDecisionInput,
): VerificationFailureDecision {
  const canFallbackFromHead =
    input.isWorkingHead &&
    input.canRepairBaseline &&
    input.canInvokeAuthor &&
    input.completedAuthorRounds < input.configuredMaxRounds &&
    (input.repairable || input.isDuplicateDigest);

  if (canFallbackFromHead) {
    return {
      action: "fallback_to_baseline",
      outcome: input.failure,
      reason: input.reason,
    };
  }
  return {
    action: "stop",
    outcome: input.failure,
    reason: input.reason,
  };
}

export interface PairwiseComparisonFailureDecisionInput {
  readonly isWorkingHead: boolean;
  readonly authorRound: number;
  readonly configuredMaxRounds: number;
  readonly canInvokeAuthor: boolean;
  readonly canRepairBaseline: boolean;
  readonly baselineVerdict: VisualCriticVerdict;
  readonly currentDraftVerdict?: VisualCriticVerdict;
  readonly history: readonly VisualCriticVerdict[];
  readonly failure?: "evidence_invalid";
  readonly failureKind?: PairwiseEvidenceFailureKind;
  readonly reason: string;
  readonly minGainPoints?: number;
  readonly minOverallScore?: number;
  readonly minCriticalScore?: number;
}

export type RejectedReview =
  | {
      readonly action: "reject_and_continue";
      readonly fallbackToBaseline: boolean;
      readonly recordInHistory: boolean;
      readonly nextHistory: readonly VisualCriticVerdict[];
      readonly outcome: StageExecutionOutcome;
      readonly reason: string;
    }
  | {
      readonly action: "reject_and_stop";
      readonly recordInHistory: boolean;
      readonly nextHistory: readonly VisualCriticVerdict[];
      readonly outcome: StageExecutionOutcome;
      readonly reason: string;
      readonly stopReason?: TargetedRefinementStopReason;
    };

/**
 * Separates single-round A/B pairing/plan mismatches (reject the candidate cleanly and
 * continue remaining refinement rounds under standard plateau/budget bounds without
 * adopting) from fatal/unrecoverable failures (unavailable critic, baseline/frame
 * integrity failure, authorization expiry).
 */
export function decideOnPairwiseComparisonFailure(
  input: PairwiseComparisonFailureDecisionInput,
): RejectedReview {
  const outcome: StageExecutionOutcome = input.failure ?? "critic_unavailable";
  if (input.failure !== "evidence_invalid" || input.failureKind !== "pairing_mismatch") {
    return {
      action: "reject_and_stop",
      recordInHistory: false,
      nextHistory: input.history,
      outcome,
      reason: input.reason,
    };
  }
  if (input.isWorkingHead) {
    if (input.canRepairBaseline && input.canInvokeAuthor && input.authorRound < input.configuredMaxRounds) {
      return {
        action: "reject_and_continue",
        fallbackToBaseline: true,
        recordInHistory: false,
        nextHistory: input.history,
        outcome,
        reason: input.reason,
      };
    }
    return {
      action: "reject_and_stop",
      recordInHistory: false,
      nextHistory: input.history,
      outcome,
      reason: input.reason,
    };
  }
  const retained = input.history.at(-1) ?? input.currentDraftVerdict ?? input.baselineVerdict;
  const nextHistory = [...input.history, retained];
  const stop = shouldStopRefinementLoop([...input.history, { ...retained, decision: "rejected_regression" }], {
    maxRounds: input.configuredMaxRounds,
    ...(input.minGainPoints !== undefined ? { minGainPoints: input.minGainPoints } : {}),
    ...(input.minOverallScore !== undefined ? { minOverallScore: input.minOverallScore } : {}),
    ...(input.minCriticalScore !== undefined ? { minCriticalScore: input.minCriticalScore } : {}),
  });
  const stopReason = stop.stop
    ? stop.reason
    : input.authorRound >= input.configuredMaxRounds
      ? ("max_rounds_reached" as const)
      : undefined;
  if (stopReason || !input.canInvokeAuthor) {
    return {
      action: "reject_and_stop",
      recordInHistory: true,
      nextHistory,
      outcome,
      reason: input.reason,
      ...(stopReason ? { stopReason } : {}),
    };
  }
  return {
    action: "reject_and_continue",
    fallbackToBaseline: false,
    recordInHistory: true,
    nextHistory,
    outcome,
    reason: input.reason,
  };
}

/** The action read (including any native detail) has veto power only. Keep the
 * normal-distance vote and its original margin as the sole source of a win.
 * Gameplay and independent visual sign-off are still required below. */
export function resolveActionComparison(
  primary: VisualCriticPairwiseResult,
  action: VisualCriticPairwiseResult,
): VisualCriticPairwiseResult {
  if (primary.winner !== "B" || !(primary.scoreDelta > 0)) return primary;
  if (action.winner === "A") return action;
  return {
    ...primary,
    rationale: (primary.rationale.slice(0, 320) + " / " + action.rationale).slice(0, 600),
  };
}

export interface CandidateReviewDecisionInput {
  /** Host-confirmed outcome change on the same inputs. Private retention only. */
  readonly gameplayRepair?: string;
  readonly isWorkingHead: boolean;
  readonly authorRound: number;
  readonly configuredMaxRounds: number;
  readonly canInvokeAuthor: boolean;
  readonly canRepairBaseline: boolean;
  readonly baselineVerdict: VisualCriticVerdict;
  readonly currentDraftVerdict?: VisualCriticVerdict;
  readonly candidateVerdict: VisualCriticVerdict;
  readonly performance: RefinementPerformanceAssessment;
  readonly hardGates: CandidateAdoptionHardGates;
  readonly candidateActionEvidence?: CandidateActionEvidenceSummary;
  readonly history: readonly VisualCriticVerdict[];
  readonly minGainPoints?: number;
  readonly minOverallScore?: number;
  readonly minCriticalScore?: number;
}

export type CandidateReviewDecision =
  | {
      readonly action: "promote";
      readonly outcome: "visual_passed";
      readonly nextHistory: readonly VisualCriticVerdict[];
    }
  | {
      readonly action: "seal_private_draft";
      readonly draftKind: RefinementDraftKind;
      readonly replaceDraft: boolean;
      readonly continueLoop: boolean;
      readonly outcome: StageExecutionOutcome;
      readonly reason: string;
      readonly nextHistory: readonly VisualCriticVerdict[];
      readonly stopReason?: TargetedRefinementStopReason;
    }
  | RejectedReview;

function shouldReplacePrivateDraft(
  currentDraft: VisualCriticVerdict | undefined,
  candidate: VisualCriticVerdict,
): boolean {
  if (!currentDraft) return true;
  if (candidate.overallScore > currentDraft.overallScore) return true;
  if (candidate.overallScore === currentDraft.overallScore) {
    return candidate.minCriticalScore >= currentDraft.minCriticalScore;
  }
  return false;
}

/**
 * Pure transition after independent visual review (and blind A/B comparison against the
 * public baseline anchor):
 * - Slow playable working head: never adopted/promoted; sealed privately for perf optimization
 *   only when independent critique is valid and author budget remains.
 * - Blind A/B loss/tie or hard-gate failure without a measured rule repair: working head
 *   falls back to public baseline only if repairable, author rounds keep existing draft/baseline
 *   and apply the 2-consecutive-round <3pt plateau / maxRounds stop criteria.
 * - Blind A/B win + hard gates passed + independent visual gate passed: promote ONCE publicly.
 * - Blind A/B win + hard gates passed + independent visual gate NOT yet passed: seal into
 *   private draft and continue under the standard 2-round <3pt plateau and round-budget policy.
 */
export function decideAfterCandidateReview(
  input: CandidateReviewDecisionInput,
): CandidateReviewDecision {
  const {
    isWorkingHead,
    authorRound,
    configuredMaxRounds,
    canInvokeAuthor,
    canRepairBaseline,
    baselineVerdict,
    currentDraftVerdict,
    candidateVerdict,
    performance,
    hardGates,
    candidateActionEvidence,
    history,
    minGainPoints,
    minOverallScore,
    minCriticalScore,
  } = input;

  // 1. Slow working head preserved privately for performance optimization (never promoted or A/B adopted).
  if (performance.blocked || !hardGates.performanceHardGatePassed) {
    const perfOutcome: StageExecutionOutcome =
      performance.status === "unverified"
        ? "evidence_invalid"
        : performance.requirement
          ? "hard_gate_failed"
          : "performance_regressed";
    const perfReason = performance.feedback || "Candidate failed the required performance gate.";
    const canPreserveSlowHead =
      isWorkingHead &&
      performance.repairDraft &&
      hardGates.gameplayHardGatePassed &&
      !hardGates.hardConstraintsRegressed &&
      !candidateVerdict.pairwise &&
      candidateVerdict.confidence >= MIN_VISUAL_CRITIC_CONFIDENCE &&
      canInvokeAuthor &&
      authorRound < configuredMaxRounds &&
      candidateVerdict.blindIsolationVerified &&
      candidateVerdict.decision !== "pending_visual_review" &&
      candidateVerdict.decision !== "rejected_regression";

    if (canPreserveSlowHead) {
      const nextHistory = [candidateVerdict];
      return {
        action: "seal_private_draft",
        draftKind: "perf_repair",
        replaceDraft: true,
        continueLoop: true,
        outcome: perfOutcome,
        reason: perfReason,
        nextHistory,
      };
    }

    return {
      action: "reject_and_stop",
      recordInHistory: false,
      nextHistory: history,
      outcome: perfOutcome,
      reason: perfReason,
    };
  }

  // This comparison used extra paired replay evidence. Never publish from it,
  // even if the visual comparison also preferred the repaired source.
  if (input.gameplayRepair) {
    const pair = candidateVerdict.pairwise;
    const eligible = !currentDraftVerdict && performance.status === "passed" &&
      hardGates.gameplayHardGatePassed && !hardGates.hardConstraintsRegressed &&
      baselineVerdict.artifactDigestHex !== candidateVerdict.artifactDigestHex &&
      pair && pair.candidateAId !== pair.candidateBId &&
      ((pair.winner === "tie" && pair.scoreDelta === 0) || (pair.winner === "B" && pair.scoreDelta > 0)) &&
      [baselineVerdict, candidateVerdict].every(v => v.blindIsolationVerified &&
        v.confidence >= MIN_VISUAL_CRITIC_CONFIDENCE &&
        v.decision !== "pending_visual_review" && v.decision !== "rejected_regression") &&
      candidateVerdict.overallScore >= baselineVerdict.overallScore &&
      candidateVerdict.minCriticalScore >= baselineVerdict.minCriticalScore &&
      baselineVerdict.dimensionScores.every(a => candidateVerdict.dimensionScores.some(b =>
        b.dimension === a.dimension && b.score >= a.score)) &&
      !visualRegressionReason(baselineVerdict, candidateVerdict, candidateActionEvidence, minCriticalScore);
    if (eligible) return {
      action: "seal_private_draft", draftKind: "gameplay_repair", replaceDraft: true, continueLoop: false,
      outcome: pair.winner === "tie" ? "comparison_tied" : "needs_targeted_refinement",
      reason: "Private gameplay repair verified: " + input.gameplayRepair, nextHistory: history,
    };
    return { action: "reject_and_stop", recordInHistory: false, nextHistory: history,
      outcome: "refinement_regressed", reason: "Rule improved but comparison did not preserve the baseline: " + input.gameplayRepair };
  }

  // 2. Relative adoption gate anchored against the public baseline (A).
  const adoption = shouldAdoptRefinedCandidate({
    baseline: baselineVerdict,
    candidate: candidateVerdict,
    ...(candidateVerdict.pairwise ? { pairwise: candidateVerdict.pairwise } : {}),
    hardGates,
    ...(candidateActionEvidence ? { candidateActionEvidence } : {}),
    ...(minCriticalScore !== undefined ? { minCriticalScore } : {}),
  });
  const stopAfter = (nextHistory: readonly VisualCriticVerdict[]) => {
    const stop = shouldStopRefinementLoop(nextHistory, {
      maxRounds: configuredMaxRounds,
      ...(minGainPoints !== undefined ? { minGainPoints } : {}),
      ...(minOverallScore !== undefined ? { minOverallScore } : {}),
      ...(minCriticalScore !== undefined ? { minCriticalScore } : {}),
    });
    if (stop.stop) return stop.reason;
    if (authorRound >= configuredMaxRounds) return "max_rounds_reached" as const;
    return undefined;
  };

  // Run this before either promotion or sealing. A public win cannot erase
  // evidence established while working on the retained private source.
  const draftRegression = adoption.adopt && currentDraftVerdict
    ? visualRegressionReason(currentDraftVerdict, candidateVerdict, candidateActionEvidence, minCriticalScore)
    : undefined;
  if (!adoption.adopt || draftRegression) {
    const outcome = candidateVerdict.pairwise?.winner === "tie" ? "comparison_tied" : "refinement_regressed";
    const reason = draftRegression ? "Rejected against private draft: " + draftRegression : adoption.reason;

    if (isWorkingHead) {
      const canFallback = canRepairBaseline && canInvokeAuthor && authorRound < configuredMaxRounds;
      if (canFallback) {
        return {
          action: "reject_and_continue",
          fallbackToBaseline: true,
          recordInHistory: false,
          nextHistory: history,
          outcome,
          reason,
        };
      }
      return {
        action: "reject_and_stop",
        recordInHistory: false,
        nextHistory: history,
        outcome,
        reason,
      };
    }

    // Measure progress on the source retained for editing. A rejected score must
    // neither reset a plateau nor make a return to the previous draft look like a gain.
    const retained = history.at(-1) ?? currentDraftVerdict ?? baselineVerdict;
    const nextHistory = [...history, retained];
    // The retained source may itself have passed visual review before this loss.
    const stopReason = stopAfter([...history, { ...retained, decision: "rejected_regression" }]);
    if (stopReason || !canInvokeAuthor) {
      return {
        action: "reject_and_stop",
        recordInHistory: true,
        nextHistory,
        outcome,
        reason,
        ...(stopReason ? { stopReason } : {}),
      };
    }
    return {
      action: "reject_and_continue",
      fallbackToBaseline: false,
      recordInHistory: true,
      nextHistory,
      outcome,
      reason,
    };
  }

  // 3. Independent visual sign-off gate.
  const independentGate = evaluateVisualCriticGate(candidateVerdict, {
    ...(minOverallScore !== undefined ? { minOverallScore } : {}),
    ...(minCriticalScore !== undefined ? { minCriticalScore } : {}),
  });
  const independentPassed = candidateVerdict.decision === "visual_passed" && independentGate.passed;

  if (independentPassed) {
    const nextHistory = [...history, candidateVerdict];
    return {
      action: "promote",
      outcome: "visual_passed",
      nextHistory,
    };
  }

  // 4. Improved over public baseline, but below independent sign-off threshold -> seal privately.
  const replaceDraft = isWorkingHead || shouldReplacePrivateDraft(currentDraftVerdict, candidateVerdict);
  const nextHistory = isWorkingHead ? [candidateVerdict] :
    [...history, replaceDraft ? candidateVerdict : currentDraftVerdict!];
  const stopReason = stopAfter(nextHistory);
  const detail = stopReason === "no_improvement_plateau"
    ? " Successive edits did not improve the independent score enough."
    : stopReason === "max_rounds_reached" ? " No author rounds remain."
    : !canInvokeAuthor ? " Author unavailable." : "";

  return {
    action: "seal_private_draft",
    draftKind: "visual_improvement",
    replaceDraft,
    continueLoop: canInvokeAuthor && !stopReason,
    outcome: "needs_targeted_refinement",
    reason: "Independent visual review still requires changes." + detail,
    ...(stopReason ? { stopReason } : {}),
    nextHistory,
  };
}
