import { z } from "zod";
import { buildVisualCriticContext } from "@pressmake/core/authoring";
import { FRAME_PHASES, StudioBuildSchema, BlindVerdictSchema, FrameSetSchema, FRAME_LIMIT,
  type DeviceFrame, type BlindVerdict, type StudioBuild } from "@pressmake/cloud-contract";
import { analyzePngVisualMetrics, computeViewportFrameMotionStats } from "@pressmake/playtest/kernel";
import { ActionEvidenceSchema, RuntimeEnvironmentInfoSchema, type ActionEvidence, type VisualCriticVerdict } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { digest, type PlaytestTool } from "./tools.js";
import { randomInt } from "node:crypto";
import { prepareText } from "./providers.js";
import { textCapabilities, type CloudRouter, type Operation } from "./router.js";
import type { AuthorPolicy } from "./control.js";
import { StudioDiagnosticReceiptSchema, StudioFrameCaptureSchema,
  type StudioDiagnosticReceipt, type StudioFrameCapture } from "@pressmake/protocol/studio";
import { assessRefinementPerformance, matchedActionFrames, shouldAdoptRefinedCandidate,
  type CandidateAdoptionHardGates } from "@pressmake/studio-host/studio";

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
      png.byteLength <= FRAME_LIMIT && sha256Hex(png) === f.frameDigest);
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
// An advisory score only. Device diagnostics never authorize a best-pointer write.
export function assessCandidate(target: PlaytestTarget, review: Review | undefined, constraints: string[]): Decision {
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

export function reviewCandidate(_target: PlaytestTarget, _review: Review | undefined, _constraints: string[]): Decision {
  // No trusted hardware issuer is installed in this deployment.
  return "private";
}

export interface ReviewPair { baseline: DeviceFrame[]; candidate: DeviceFrame[] }
export interface BlindMeter {
  reserve(operation: Operation, attempt: number, candidateSide: "A" | "B"): Promise<void>;
  settle(operation: Operation, usage: number, verdict?: BlindVerdict): Promise<void>;
  uncertain(operation: Operation): Promise<void>;
}

const critic = buildVisualCriticContext();
const criticSystem = [
  "Use the following single-side contract independently for left and right.",
  critic.system,
  "Use this comparison contract for the pair.",
  critic.pairwiseSystem,
  "Each side has Frame 1 through Frame 4 in this order: " + FRAME_PHASES.join(", ") + ".",
  "Left is the first four images. Right is the last four. Restart frame numbering for each side.",
  "Do not infer audio, performance, replay or hardware from images. Return a tie for insufficient evidence.",
  "For transport, call visual_review once with payload encoding {left, right, pair}. Each field is the corresponding JSON object above.",
  "Keep dimension rationales under 170 characters each and other text fields under 360 characters. Use no paths. Give actionable advice in the pair rationale.",
].join("\n\n");
const comparison = z.object({
  left: critic.schema, right: critic.schema,
  pair: z.object({
    winner: z.enum(["left", "right", "tie"]), scoreDelta: z.number().finite().min(-100).max(100),
    rationale: z.string(),
  }).strict().refine(({ winner, scoreDelta }) => winner === (scoreDelta === 0 ? "tie" : scoreDelta > 0 ? "right" : "left")),
}).strict();

// The Worker stores only bounded, sanitized advice. It never accepts model
// output as a host-bound verdict, a hardware observation or a check receipt.
function diagnosticVerdict(value: unknown) {
  const parsed = comparison.safeParse(value);
  if (!parsed.success) return;
  const { left, right, pair } = parsed.data;
  const blockingDefects = [];
  for (const side of ["A", "B"] as const) {
    const response = side === "A" ? left : right;
    if (response.lightingObservations?.some(o => !/^Frame [1-4]$/.test(o.frame))) return;
    for (const defect of response.defects) {
      if (defect.frameIds.some(id => !/^Frame [1-4]$/.test(id))) return;
      if (defect.severity === "minor") continue;
      const phase = FRAME_PHASES[Number(defect.frameIds[0]!.slice(6)) - 1];
      blockingDefects.push({ side, phase, dimension: defect.dimension,
        defect: defect.observedProblem, fix: defect.reproducibleCheck });
    }
  }
  return BlindVerdictSchema.safeParse({
    winner: pair.winner === "tie" ? "tie" : pair.winner === "left" ? "A" : "B",
    dimensions: critic.dimensions.map(dimension => {
      const a = left.dimensionScores.find(row => row.dimension === dimension)!;
      const b = right.dimensionScores.find(row => row.dimension === dimension)!;
      return { dimension, A: a.score, B: b.score, rationale: "A: " + a.rationale + " B: " + b.rationale };
    }),
    blockingDefects: blockingDefects.slice(0, 6), feedback: [pair.rationale],
  }).data;
}

function anonymous(value: string) {
  return value.replace(/(?:https?:\/\/|[\w.-]*[\\/])[^\s]+|\b[\w.-]+\.(?:png|jpg|glb|ts|js|json)\b/gi, "[asset]")
    .replace(/\b(?:baseline|candidate|revision|build|version|v)\s*#?\d*\b|\u7b2c\s*\d+\s*\u7248/gi, "[item]");
}

export async function runBlindVisualReview(
  context: { brief: string; locks: string[]; projectId: string; jobId: string; pair: ReviewPair },
  runtime: { router: CloudRouter; policy: AuthorPolicy; signal: AbortSignal; meter: BlindMeter;
    read(frame: DeviceFrame): Promise<Uint8Array> },
) {
  const { router, signal, policy, meter } = runtime;
  const baseline = FrameSetSchema.parse(context.pair.baseline);
  const candidate = FrameSetSchema.parse(context.pair.candidate);
  if (candidate.some((frame, i) => {
    const previous = baseline[i]!;
    return frame.projectId !== context.projectId || previous.projectId !== context.projectId ||
      frame.artifactDigest === previous.artifactDigest || frame.seed !== previous.seed ||
      frame.actionId !== previous.actionId || frame.tick !== previous.tick || frame.atMs !== previous.atMs ||
      digest(frame.viewport) !== digest(previous.viewport) || digest(frame.inputTrace) !== digest(previous.inputTrace);
  })) throw Error("INVALID_SOURCE");
  const candidateSide = randomInt(2) ? "A" : "B";
  const images = [];
  let peak: Buffer | undefined;
  for (const frame of candidateSide === "A" ? [...candidate, ...baseline] : [...baseline, ...candidate]) {
    signal.throwIfAborted();
    const png = Buffer.from(await runtime.read(frame));
    if (png.length < 45 || png.length > FRAME_LIMIT || sha256Hex(png) !== frame.frameDigest ||
        png.readUInt32BE(16) !== frame.viewport.width || png.readUInt32BE(20) !== frame.viewport.height)
      throw Error("INVALID_SOURCE");
    const metrics = analyzePngVisualMetrics(png);
    if (frame.phase === "peak") peak = png;
    if (frame.phase === "no_input") {
      const motion = computeViewportFrameMotionStats(peak!, png);
      if (!(motion.meanDelta >= 0.012 || (motion.meanDelta >= 0.0012 && motion.changedPixelRatio >= 0.006)))
        throw Error("INVALID_SOURCE");
    }
    if (!metrics.nonBlackRatio || metrics.distinctColorBins < 2) throw Error("INVALID_SOURCE");
    images.push({ mime: "image/png" as const, base64: png.toString("base64") });
  }
  const { input, contextTokens, requestDigest } = prepareText({
    system: criticSystem, prompt: JSON.stringify({ brief: anonymous(context.brief), locks: context.locks.map(anonymous),
      order: ["left", "right"] }), images,
  }, true);
  for (let attempt = 0; attempt < 2; attempt++) {
    const request = {
      ...policy.text, jobId: context.jobId, projectId: context.projectId, requestDigest, contextTokens,
      operationId: digest([context.jobId, "visual_review", attempt]), required: textCapabilities(true),
      permittedProviders: policy.permittedProviders, allowExternalAssets: false,
    };
    const operation = { request, route: await router.resolve(request, signal) };
    await meter.reserve(operation, attempt, candidateSide);
    let response;
    try {
      response = await router.critic(operation, input, signal);
    } catch {
      await meter.uncertain(operation);
      throw Error("RECONCILIATION_REQUIRED");
    }
    const verdict = diagnosticVerdict(response.verdict);
    await meter.settle(operation, response.usage, verdict);
    if (verdict) return { verdict, candidateSide,
      preference: verdict.winner === "tie" ? "tie" : verdict.winner === candidateSide ? "candidate" : "baseline" };
    if (response.rejected) break;
  }
  return null;
}
