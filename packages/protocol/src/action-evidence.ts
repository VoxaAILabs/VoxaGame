import { z } from "zod";
import { assertSafeRelativePosixPath, isValidSha256Hex } from "./codec.js";
import { PartStudySchema } from "./part-study.js";
import type { ExperienceProbe } from "./creative.js";

const digest = z.string().refine(isValidSha256Hex);
const finite = z.number().finite();
const count = finite.int().nonnegative();
const value = z.union([finite, z.boolean(), z.string().max(320), z.null()]);
const media = z.object({
  path: z.string().refine(name => {
    try { return assertSafeRelativePosixPath(name) === name && name.endsWith(".png"); } catch { return false; }
  }),
  sha256Hex: digest,
});

export const ActionEdgeSchema = z.object({
  step: count.max(5), control: z.string().min(1).max(64), down: z.boolean(), atMs: finite,
}).strict();

/** Match actual browser edges to each step, including setup and partial chord
 * releases. Controls with equal requested offsets may arrive in either order. */
export function actionInputsMatch(path: ExperienceProbe["desktop"], touch: boolean,
  edges: readonly z.infer<typeof ActionEdgeSchema>[]) {
  if (edges.some((edge, i) => edge.step >= path.length || (i && (edge.step < edges[i-1]!.step ||
      edge.atMs < edges[i-1]!.atMs)))) return false;
  return path.every((step, i) => {
    const actual = edges.filter(edge => edge.step === i);
    const names = step.type === "wait" ? [] : step.type === "key" ? [step.code] :
      step.type === "chord" ? step.codes :
      step.type === "multiTap" && (touch || step.points.length > 1) ? step.points.map(() => "touch") :
      [touch ? "touch" : "MouseLeft"];
    let previous = 0;
    const pending = names.flatMap((control, index) => [
      { control, down: true, offset: step.type === "chord" ? step.downMs?.[index] ?? 0 : 0 },
      { control, down: false, offset: step.type === "chord" ? step.upMs?.[index] ?? step.holdMs ?? 120 : 1 },
    ]);
    return pending.length === actual.length && actual.every(e => {
      const index = pending.findIndex(p => p.down === e.down && p.control === e.control.replace(/^touch-\d+$/, "touch"));
      if (index < 0 || pending[index]!.offset < previous) return false;
      previous = pending.splice(index, 1)[0]!.offset;
      return true;
    });
  });
}

export const ActionFrameSchema = media.extend({
  role: z.enum(["before", "peak", "after"]),
  // Midpoint and half-width of a real browser-clock bracket. No scan-out claim.
  atMs: finite, uncertaintyMs: finite.nonnegative(), tick: count, phase: z.string().max(80),
  changedFraction: finite.min(0).max(1),
  changes: z.array(z.object({ name: z.string().max(80), from: value, to: value })).max(12),
  crop: media.extend({ x: count, y: count, width: count.positive(), height: count.positive() }).optional(),
  partStudy: PartStudySchema.optional(),
  studyMs: finite.nonnegative().optional(),
});
export type ActionFrame = z.infer<typeof ActionFrameSchema>;

export const ActionDifferentialMetricsSchema = z.object({
  signalEnergy: finite.nonnegative(),
  noiseEnergy: finite.nonnegative(),
  excessEnergy: finite,
  signalRatio: finite.nonnegative(),
  contrastingPixels: count,
  activePeak: finite.nonnegative(),
  passivePeak: finite.nonnegative(),
  distinct: z.boolean(),
}).strict();
export type ActionDifferentialMetrics = z.infer<typeof ActionDifferentialMetricsSchema>;

export const ActionSelectionMetricsSchema = z.object({
  candidateCount: count,
  anchorMs: finite.nonnegative().optional(),
  selectedAtMs: finite.optional(),
  anchorDistanceMs: finite.nonnegative().optional(),
  selectedExposureScore: finite.nonnegative().optional(),
  anchorExposureScore: finite.nonnegative().optional(),
  risingParts: count.optional(),
  unclippedRisingParts: count.optional(),
  clippedRisingParts: count.optional(),
  promotedForExposure: z.boolean().optional(),
}).strict();
export type ActionSelectionMetrics = z.infer<typeof ActionSelectionMetricsSchema>;

export const ActionFailureCodeSchema = z.enum([
  "none",
  "replay_unavailable",
  "missing_source_rev",
  "static_result",
  "indistinct_result",
  "missing_transition",
  "missed_time_anchor",
  "undeclared_outcome",
  "invalid_telemetry",
  "preexisting_contact",
  "missing_outcome",
  "preexisting_outcome",
  "idle_setup_failed",
  "idle_matched_outcome",
  "idle_matched_contact",
  "indistinct_transition_vs_idle",
  "indistinct_result_vs_idle",
]);
export type ActionFailureCode = z.infer<typeof ActionFailureCodeSchema>;

/** Separates causal outcome, intermediate visual transition, settled visual
 * result and contact visibility (unverified by default in runtime captures). */
export const ActionDiagnosticsSchema = z.object({
  outcome: z.enum(["confirmed", "missing", "preexisting", "idle_matched", "undeclared", "invalid", "unverified"]),
  transition: z.enum(["distinct", "missing", "indistinct", "not_applicable", "unverified"]),
  result: z.enum(["distinct", "identical", "indistinct", "unverified"]),
  contactVisibility: z.enum(["unverified", "not_applicable"]),
  failureCode: ActionFailureCodeSchema.optional(),
  transitionMetrics: ActionDifferentialMetricsSchema.optional(),
  resultMetrics: ActionDifferentialMetricsSchema.optional(),
  selection: ActionSelectionMetricsSchema.optional(),
}).strict();
export type ActionDiagnostics = z.infer<typeof ActionDiagnosticsSchema>;

export const ActionEvidenceSchema = z.object({
  id: z.string().min(1).max(96), action: z.string().min(1).max(320), expected: z.string().min(1).max(500),
  viewportId: z.enum(["desktop", "mobile", "mobile-landscape"]), width: count.positive(), height: count.positive(),
  mode: z.enum(["motion", "discrete"]), basis: z.enum(["declared", "regression", "mapped"]),
  status: z.enum(["observed", "insufficient", "unavailable"]), reason: z.string().min(1).max(500),
  planDigestHex: digest, inputs: z.array(ActionEdgeSchema).max(48),
  frames: z.array(ActionFrameSchema).max(3),
  idleCompared: z.boolean(), captures: count, elapsedMs: count,
  diagnostics: ActionDiagnosticsSchema.optional(),
}).superRefine((a, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: "custom", message });
  const diag = a.diagnostics;
  const checkDiagnostics = () => {
    if (!diag) return;
    if (a.mode === "discrete" && (diag.transition !== "not_applicable" || diag.contactVisibility !== "not_applicable")) {
      fail("Discrete action diagnostics must mark transition and contact visibility not_applicable");
    }
    if (a.mode === "motion" && diag.transition === "not_applicable") {
      fail("Motion action diagnostics cannot mark transition not_applicable");
    }
    if (diag.resultMetrics && diag.resultMetrics.distinct !== (diag.result === "distinct")) {
      fail("Result diagnostic disagrees with the measured idle differential");
    }
    // A missed time anchor can still have high differential energy.
    if (diag.transitionMetrics && (diag.transition === "distinct" || diag.transition === "indistinct") &&
        diag.transitionMetrics.distinct !== (diag.transition === "distinct")) {
      fail("Transition diagnostic disagrees with the measured idle differential");
    }
    const selection = diag.selection;
    if (selection) {
      const { risingParts, clippedRisingParts, unclippedRisingParts, selectedAtMs } = selection;
      if (risingParts !== undefined && ((clippedRisingParts ?? 0) + (unclippedRisingParts ?? 0) > risingParts ||
          (clippedRisingParts !== undefined && unclippedRisingParts !== undefined &&
           clippedRisingParts + unclippedRisingParts !== risingParts))) fail("Inconsistent exposure counts");
      if (selectedAtMs !== undefined && (!selection.candidateCount || a.frames[1]?.role !== "peak" ||
          Math.abs(selectedAtMs - a.frames[1].atMs) > 0.005001)) fail("Selection does not identify the retained peak");
    }
    if (diag.outcome === "confirmed" && (!a.idleCompared || a.frames.length < 2 || !a.inputs.length || a.status === "unavailable")) {
      fail("Confirmed outcome requires independent idle comparison");
    }
    const [b, p] = a.frames;
    const e = a.frames.at(-1);
    if (diag.result === "distinct" && (!a.idleCompared || a.frames.length < 2 || !b || !e ||
        b.sha256Hex === e.sha256Hex || !e.changedFraction)) {
      fail("Distinct result requires idle comparison and distinct before/after frames");
    }
    if (diag.transition === "distinct" && (!a.idleCompared || a.mode !== "motion" || a.frames.length !== 3 ||
        !p || new Set(a.frames.map(f => f.sha256Hex)).size !== 3 || !p.changedFraction)) {
      fail("Distinct transition requires idle comparison and three distinct ordered motion frames");
    }
    if (a.status === "observed") {
      if (diag.outcome !== "confirmed" ||
          (a.mode === "discrete" ? diag.result !== "distinct" : (diag.transition !== "distinct" ||
            diag.result === "identical" || diag.result === "unverified")) ||
          (diag.failureCode !== undefined && diag.failureCode !== "none")) {
        fail("Observed action diagnostics disagree with observed status");
      }
    }
  };
  if (a.status === "unavailable" && !a.frames.length && !a.inputs.length) {
    checkDiagnostics();
    return;
  }
  const main = a.inputs.at(-1)?.step;
  const held = new Set<string>();
  for (const [i, e] of a.inputs.entries()) {
    const prior = a.inputs[i - 1];
    if ((prior && (e.atMs < prior.atMs || e.step < prior.step || (e.step !== prior.step && held.size))) ||
        held.has(e.control) === e.down) fail("Unbalanced or unordered action inputs");
    if (e.down) held.add(e.control);
    else held.delete(e.control);
  }
  const release = a.inputs.at(-1)?.atMs;
  if (held.size || a.inputs.find(e => e.step === main)?.atMs !== 0 || !release || release < 0) {
    fail("Missing action or release boundary");
  }
  const [before, peak] = a.frames;
  const end = a.frames.at(-1);
  if (!before || !end || before.role !== "before" || end.role !== "after" ||
      (a.frames.length === 3 && (peak?.role !== "peak" || a.mode === "discrete")) ||
      before.atMs + before.uncertaintyMs > 0.001 || end.atMs - end.uncertaintyMs < (release ?? 0) - 0.001 ||
      a.frames.some((frame, i) => {
        const prev = a.frames[i - 1], crop = frame.crop;
        return (frame.studyMs !== undefined && (!frame.partStudy || frame.studyMs > 2 * frame.uncertaintyMs + 0.001)) ||
          (crop && (crop.x + crop.width > a.width || crop.y + crop.height > a.height)) ||
          (prev && (frame.atMs <= prev.atMs || frame.tick < prev.tick ||
            frame.atMs - frame.uncertaintyMs < Math.max(0, prev.atMs + prev.uncertaintyMs) - 0.001));
      })) fail("Invalid action phase order or crop");
  if (a.status === "observed" && (!a.idleCompared || a.basis === "mapped" ||
      a.frames.length !== (a.mode === "motion" ? 3 : 2) ||
      new Set(a.frames.map(f => f.sha256Hex)).size !== a.frames.length ||
      !a.frames[1]?.changedFraction)) fail("Incomplete evidence for the requested action");
  checkDiagnostics();
});
export type ActionEvidence = z.infer<typeof ActionEvidenceSchema>;
