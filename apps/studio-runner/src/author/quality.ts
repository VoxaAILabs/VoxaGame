import { StudioBuildSchema, type StudioBuild } from "@pressmake/cloud-contract";
import { analyzePngVisualMetrics, computeViewportFrameMotionStats } from "@pressmake/playtest/kernel";
import { ActionEvidenceSchema, RuntimeEnvironmentInfoSchema, type ActionEvidence, type VisualCriticVerdict } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioDiagnosticReceiptSchema, StudioFrameCaptureSchema,
  type StudioDiagnosticReceipt, type StudioFrameCapture } from "@pressmake/protocol/studio";
import { assessRefinementPerformance, matchedActionFrames, shouldAdoptRefinedCandidate,
  type CandidateAdoptionHardGates } from "@pressmake/studio-host/studio";
import { digest, type PlaytestTool } from "./tools.js";

type Performance = Parameters<typeof assessRefinementPerformance>[1];
type Experience = Parameters<typeof matchedActionFrames>[0];
export interface ActionRun {
  // The control plane supplies the sealed build and expected mount separately
  // from the untrusted device messages. These diagnostics cannot certify release.
  build: StudioBuild;
  mount: { jobId: string; mountId: string; generation: number };
  diagnostic: StudioDiagnosticReceipt;
  captures: { frame: StudioFrameCapture; png: Uint8Array }[];
  action: ActionEvidence;
  performance: Performance;
  verdict?: VisualCriticVerdict;
}
export interface Review {
  candidate: ActionRun;
  baseline?: ActionRun;
  // Independent evaluator attestations, never populated from a tool or iframe.
  gates: CandidateAdoptionHardGates & {
    artifactDigest: string;
    customized: boolean;
    goalFeedback: boolean;
    terminal: "failed" | "completed" | "missing";
    replayed: boolean;
    audioPassed: boolean;
    audioRequired: boolean;
    contactPassed: boolean;
  };
}
export interface PlaytestTarget {
  projectId: string;
  jobId: string;
  revision: number;
  sourceManifestDigest: string;
  bestRevisionId: number | null;
  request: PlaytestTool;
}

function experience(run: ActionRun, target: PlaytestTarget, baseline: boolean): Experience {
  const { mount } = run;
  const build = StudioBuildSchema.parse(run.build);
  const d = StudioDiagnosticReceiptSchema.parse(run.diagnostic);
  const action = ActionEvidenceSchema.parse(run.action);
  const { viewport, seed, actionId } = d;
  const requireMatch = (ok: boolean) => { if (!ok) throw Error("UNVERIFIED"); };
  requireMatch(build.projectId === target.projectId && build.status !== "rejected" &&
    build.revision === (baseline ? target.bestRevisionId : target.revision) &&
    (baseline || (build.sourceManifestDigest === target.sourceManifestDigest && mount.jobId === target.jobId)) &&
    d.revision === build.revision && d.buildId === build.buildId && d.artifactDigest === build.artifactDigest &&
    d.mountId === mount.mountId && d.generation === mount.generation && d.jobId === mount.jobId &&
    seed === target.request.seed && actionId === target.request.actionId && action.id === actionId &&
    d.result === "observed" && action.basis === "declared" && action.status === "observed" &&
    action.idleCompared && action.diagnostics?.outcome === "confirmed" &&
    viewport.width === action.width && viewport.height === action.height);
  const environments = run.performance.environments.map(e => RuntimeEnvironmentInfoSchema.parse(e));
  requireMatch(environments.every(env => env.renderMode === "hardware") && environments.some(env =>
    env.viewportId === action.viewportId && env.viewportWidth === action.width && env.viewportHeight === action.height));
  const images = new Map<string, { bytes: Buffer<ArrayBuffer>; tick: number; atMs: number }>();
  requireMatch(run.captures.length === action.frames.length + 1 && d.frameDigests.length === run.captures.length);
  for (const { frame, png } of run.captures) {
    const f = StudioFrameCaptureSchema.parse(frame);
    requireMatch(f.jobId === d.jobId && f.revision === d.revision && f.buildId === d.buildId &&
      f.artifactDigest === d.artifactDigest && f.mountId === d.mountId && f.generation === d.generation &&
      f.seed === seed && f.actionId === actionId && digest(f.viewport) === digest(viewport) &&
      !images.has(f.phase) && d.frameDigests.includes(f.frameDigest) &&
      png.byteLength <= 8 * 1024 * 1024 && sha256Hex(png) === f.frameDigest);
    const bytes = Buffer.from(png);
    const metrics = analyzePngVisualMetrics(bytes);
    requireMatch(metrics.width === action.width && metrics.height === action.height &&
      metrics.nonBlackRatio > 0 && metrics.distinctColorBins > 1);
    images.set(f.phase, { bytes, tick: f.tick, atMs: f.atMs });
  }
  const first = images.get("before")!;
  // Work only from the original frame. An optional unverified crop cannot
  // substitute for it or influence action pairing.
  const frames = action.frames.map(({ crop: _crop, ...frame }) => {
    const image = images.get(frame.role)!;
    requireMatch(frame.sha256Hex === sha256Hex(image.bytes) && image.tick === frame.tick &&
      Math.abs((image.atMs - first.atMs) - (frame.atMs - action.frames[0]!.atMs)) <=
        frame.uncertaintyMs + action.frames[0]!.uncertaintyMs + 1);
    return { ...frame, bytes: image.bytes };
  });
  const idle = images.get("no_input")!;
  const active = images.get(action.mode === "motion" ? "peak" : "after")!;
  requireMatch(idle.tick === active.tick && idle.atMs === active.atMs);
  for (const reference of [first, idle]) {
    const stats = computeViewportFrameMotionStats(reference.bytes, active.bytes);
    requireMatch(stats.meanDelta >= 0.012 || (stats.meanDelta >= 0.0012 && stats.changedPixelRatio >= 0.006));
  }
  return { artifactDigestHex: build.artifactDigest, actions: [{ ...action, frames }], frames: [], views: [], issues: [] };
}

export type Decision = "first_playable" | "improved" | "private";
export function reviewCandidate(target: PlaytestTarget, review: Review | undefined, constraints: string[]): Decision {
  if (!review) return "private";
  try {
    const { candidate, baseline, gates } = review;
    const current = experience(candidate, target, false);
    if (gates.artifactDigest !== current.artifactDigestHex || gates.customized !== true || gates.goalFeedback !== true ||
      !["failed", "completed"].includes(gates.terminal) || gates.replayed !== true || gates.contactPassed !== true ||
      gates.audioPassed !== true || typeof gates.audioRequired !== "boolean" || (gates.audioRequired && !candidate.diagnostic.audible) ||
      gates.gameplayHardGatePassed !== true || gates.performanceHardGatePassed !== true ||
      gates.hardConstraintsRegressed !== false) return "private";
    if (target.bestRevisionId === null) return "first_playable";
    if (!baseline?.verdict || !candidate.verdict) return "private";
    const previous = experience(baseline, target, true);
    if (previous.artifactDigestHex === current.artifactDigestHex ||
      baseline.verdict.artifactDigestHex !== previous.artifactDigestHex ||
      candidate.verdict.artifactDigestHex !== current.artifactDigestHex ||
      digest(candidate.action.inputs) !== digest(baseline.action.inputs) ||
      digest(candidate.diagnostic.viewport) !== digest(baseline.diagnostic.viewport) ||
      candidate.action.expected !== baseline.action.expected ||
      (baseline.diagnostic.audible && !candidate.diagnostic.audible) ||
      candidate.action.frames.some((f, i) => f.tick !== baseline.action.frames[i]?.tick)) return "private";
    const quote = candidate.action.action;
    const pairs = matchedActionFrames(previous, current, [quote], 3);
    if (pairs.length !== candidate.action.frames.length || pairs.some(p => p.scope === "result_only") ||
      assessRefinementPerformance(baseline.performance, candidate.performance, constraints).status !== "passed") return "private";
    const result = shouldAdoptRefinedCandidate({
      baseline: baseline.verdict, candidate: candidate.verdict, hardGates: gates,
      candidateActionEvidence: { declaredQuotes: [quote], observedQuotes: [quote], reviewedQuotes: [quote],
        observedViewportsByQuote: { [quote]: [candidate.action.viewportId] } },
    });
    return result.adopt ? "improved" : "private";
  } catch {
    return "private";
  }
}
