import type { StudioBuild } from "@pressmake/cloud-contract";
import {
  StudioDiagnosticReceiptSchema,
  StudioFrameCaptureSchema,
  type StudioDiagnosticReceipt,
  type StudioFrameCapture,
} from "@pressmake/protocol/studio";

export interface ReplayComparisonSide {
  readonly label: "baseline" | "candidate";
  readonly revision: number;
  readonly buildId: string;
  readonly artifactDigest: string;
  readonly seed: string;
  readonly actionId: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly frames: readonly StudioFrameCapture[];
  readonly receipt: StudioDiagnosticReceipt | null;
  readonly frameTimeMs?: number;
  readonly scoreDelta?: number;
  readonly summary?: string;
}

export type ComparisonVerdict =
  | "improved"
  | "tied"
  | "regressed"
  | "inconclusive"
  | "missing_evidence";

export interface PairedComparisonEvaluation {
  readonly comparable: boolean;
  readonly verdict: ComparisonVerdict;
  readonly recommendedAction: "keep_candidate" | "keep_best";
  readonly reasons: readonly string[];
  readonly sharedSeed: string | null;
  readonly sharedActionId: string | null;
  readonly sharedViewport: { readonly width: number; readonly height: number } | null;
}

export interface PairedActionComparisonState {
  readonly baseline: ReplayComparisonSide;
  readonly candidate: ReplayComparisonSide;
  readonly evaluation: PairedComparisonEvaluation;
  readonly openedAt: string;
  readonly activeSide: "split" | "baseline" | "candidate";
}

function validateSideEvidence(
  side: ReplayComparisonSide,
): { readonly ok: boolean; readonly issues: string[]; readonly validFrames: StudioFrameCapture[] } {
  const issues: string[] = [];
  const validFrames: StudioFrameCapture[] = [];

  for (const frame of side.frames) {
    const parsed = StudioFrameCaptureSchema.safeParse(frame);
    if (!parsed.success) {
      issues.push(`${side.label} frame capture failed contract validation`);
      continue;
    }
    if (
      parsed.data.buildId !== side.buildId ||
      parsed.data.artifactDigest !== side.artifactDigest ||
      parsed.data.seed !== side.seed ||
      parsed.data.actionId !== side.actionId ||
      parsed.data.viewport.width !== side.viewport.width ||
      parsed.data.viewport.height !== side.viewport.height
    ) {
      issues.push(`${side.label} frame metadata does not match bound build, seed, action, or viewport`);
      continue;
    }
    validFrames.push(parsed.data);
  }

  const phases = new Set(validFrames.map((f) => f.phase));
  if (!phases.has("before") || !phases.has("after")) {
    issues.push(`${side.label} is missing paired before/after same-render-frame captures`);
  }

  if (!side.receipt) {
    issues.push(`${side.label} is missing device diagnostic receipt`);
  } else {
    const parsedReceipt = StudioDiagnosticReceiptSchema.safeParse(side.receipt);
    if (!parsedReceipt.success) {
      issues.push(`${side.label} diagnostic receipt is invalid or incomplete`);
    } else {
      const r = parsedReceipt.data;
      if (
        r.buildId !== side.buildId ||
        r.artifactDigest !== side.artifactDigest ||
        r.seed !== side.seed ||
        r.actionId !== side.actionId ||
        r.viewport.width !== side.viewport.width ||
        r.viewport.height !== side.viewport.height
      ) {
        issues.push(`${side.label} diagnostic receipt does not match bound comparison run`);
      }
      if (!r.foreground) issues.push(`${side.label} was not captured in the foreground`);
      if (!r.inputObserved) issues.push(`${side.label} did not observe real action input`);
      if (!r.hitTarget) issues.push(`${side.label} missed the target hit area`);
      if (r.frameDigests.length === 0) issues.push(`${side.label} has no frame digests`);
      if (r.result !== "observed") issues.push(`${side.label} diagnostic result is ${r.result}`);
    }
  }

  return { ok: issues.length === 0, issues, validFrames };
}

function hasDistinctActionTransition(frames: readonly StudioFrameCapture[]): boolean {
  const before = frames.find((f) => f.phase === "before");
  const after = frames.find((f) => f.phase === "after");
  const noInput = frames.find((f) => f.phase === "no_input");
  if (!before || !after) return false;
  if (before.frameDigest === after.frameDigest) return false;
  if (noInput && noInput.frameDigest === after.frameDigest) return false;
  return true;
}

/**
 * Evaluates a paired before/after same-action replay between the current best revision
 * and a candidate revision. Never auto-promotes on missing, non-comparable, tied, or
 * regressed evidence: defaults strictly to keeping `bestRevisionId`.
 */
export function evaluatePairedComparison(
  baseline: ReplayComparisonSide,
  candidate: ReplayComparisonSide,
): PairedComparisonEvaluation {
  const reasons: string[] = [];

  if (baseline.artifactDigest === candidate.artifactDigest) {
    reasons.push("Baseline and candidate share identical artifact digest");
  }
  if (baseline.seed !== candidate.seed) {
    reasons.push("Replay seed mismatch between baseline and candidate");
  }
  if (baseline.actionId !== candidate.actionId) {
    reasons.push("Replay action mismatch between baseline and candidate");
  }
  if (
    baseline.viewport.width !== candidate.viewport.width ||
    baseline.viewport.height !== candidate.viewport.height
  ) {
    reasons.push("Viewport size mismatch between baseline and candidate");
  }

  const sharedSeed = baseline.seed === candidate.seed ? baseline.seed : null;
  const sharedActionId = baseline.actionId === candidate.actionId ? baseline.actionId : null;
  const sharedViewport =
    baseline.viewport.width === candidate.viewport.width &&
    baseline.viewport.height === candidate.viewport.height
      ? { width: baseline.viewport.width, height: baseline.viewport.height }
      : null;

  if (reasons.length > 0) {
    return {
      comparable: false,
      verdict: "inconclusive",
      recommendedAction: "keep_best",
      reasons,
      sharedSeed,
      sharedActionId,
      sharedViewport,
    };
  }

  const baseCheck = validateSideEvidence(baseline);
  const candCheck = validateSideEvidence(candidate);
  const evidenceIssues = [...baseCheck.issues, ...candCheck.issues];
  if (evidenceIssues.length > 0) {
    return {
      comparable: false,
      verdict: "missing_evidence",
      recommendedAction: "keep_best",
      reasons: evidenceIssues,
      sharedSeed,
      sharedActionId,
      sharedViewport,
    };
  }

  const baseDistinct = hasDistinctActionTransition(baseCheck.validFrames);
  const candDistinct = hasDistinctActionTransition(candCheck.validFrames);

  if (!candDistinct) {
    return {
      comparable: true,
      verdict: "regressed",
      recommendedAction: "keep_best",
      reasons: ["Candidate action did not produce a distinct result beyond idle baseline"],
      sharedSeed,
      sharedActionId,
      sharedViewport,
    };
  }

  if (
    baseline.frameTimeMs !== undefined &&
    candidate.frameTimeMs !== undefined &&
    candidate.frameTimeMs > baseline.frameTimeMs * 1.25 &&
    candidate.frameTimeMs - baseline.frameTimeMs > 4
  ) {
    return {
      comparable: true,
      verdict: "regressed",
      recommendedAction: "keep_best",
      reasons: [
        `Candidate frame time regressed (${candidate.frameTimeMs.toFixed(1)}ms vs ${baseline.frameTimeMs.toFixed(1)}ms)`,
      ],
      sharedSeed,
      sharedActionId,
      sharedViewport,
    };
  }

  if (!baseDistinct && candDistinct) {
    return {
      comparable: true,
      verdict: "improved",
      recommendedAction: "keep_candidate",
      reasons: ["Candidate established a verified responsive action transition"],
      sharedSeed,
      sharedActionId,
      sharedViewport,
    };
  }

  if (candidate.scoreDelta !== undefined && candidate.scoreDelta < 0) {
    return {
      comparable: true,
      verdict: "regressed",
      recommendedAction: "keep_best",
      reasons: ["Candidate scored below the current best version on paired replay"],
      sharedSeed,
      sharedActionId,
      sharedViewport,
    };
  }

  if (candidate.scoreDelta !== undefined && candidate.scoreDelta > 0) {
    return {
      comparable: true,
      verdict: "improved",
      recommendedAction: "keep_candidate",
      reasons: ["Candidate improved on paired same-action replay with stable frame pacing"],
      sharedSeed,
      sharedActionId,
      sharedViewport,
    };
  }

  const baseAfter = baseCheck.validFrames.find((f) => f.phase === "after");
  const candAfter = candCheck.validFrames.find((f) => f.phase === "after");
  if (baseAfter && candAfter && baseAfter.frameDigest === candAfter.frameDigest) {
    return {
      comparable: true,
      verdict: "tied",
      recommendedAction: "keep_best",
      reasons: ["Paired replay output matched the current best version; keeping best by default"],
      sharedSeed,
      sharedActionId,
      sharedViewport,
    };
  }

  return {
    comparable: true,
    verdict: "improved",
    recommendedAction: "keep_candidate",
    reasons: ["Paired same-action replay verified distinct visual update on candidate build"],
    sharedSeed,
    sharedActionId,
    sharedViewport,
  };
}

export function buildComparisonSideFromBuild(params: {
  readonly label: "baseline" | "candidate";
  readonly build: Pick<StudioBuild, "buildId" | "revision" | "artifactDigest">;
  readonly seed: string;
  readonly actionId: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly frames: readonly StudioFrameCapture[];
  readonly receipt: StudioDiagnosticReceipt | null;
  readonly frameTimeMs?: number;
  readonly scoreDelta?: number;
  readonly summary?: string;
}): ReplayComparisonSide {
  return {
    label: params.label,
    revision: params.build.revision,
    buildId: params.build.buildId,
    artifactDigest: params.build.artifactDigest,
    seed: params.seed,
    actionId: params.actionId,
    viewport: params.viewport,
    frames: [...params.frames],
    receipt: params.receipt,
    ...(params.frameTimeMs !== undefined ? { frameTimeMs: params.frameTimeMs } : {}),
    ...(params.scoreDelta !== undefined ? { scoreDelta: params.scoreDelta } : {}),
    ...(params.summary !== undefined ? { summary: params.summary } : {}),
  };
}
