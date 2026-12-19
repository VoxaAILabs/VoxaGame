import { z } from "zod";
import { assertSafeRelativePosixPath, isValidSha256Hex } from "./codec.js";
import * as scene from "./scene-audit.js";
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
type StudySchema = typeof scene extends { PartStudySchema: infer S extends z.ZodTypeAny } ? S : z.ZodNever;
const partStudy = (Reflect.get(scene, "PartStudySchema") ?? z.never()) as StudySchema;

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
  partStudy: partStudy.optional(),
  studyMs: finite.nonnegative().optional(),
});
export type ActionFrame = z.infer<typeof ActionFrameSchema>;

export const ActionEvidenceSchema = z.object({
  id: z.string().min(1).max(96), action: z.string().min(1).max(320), expected: z.string().min(1).max(500),
  viewportId: z.enum(["desktop", "mobile", "mobile-landscape"]), width: count.positive(), height: count.positive(),
  mode: z.enum(["motion", "discrete"]), basis: z.enum(["declared", "regression", "mapped"]),
  status: z.enum(["observed", "insufficient", "unavailable"]), reason: z.string().min(1).max(500),
  planDigestHex: digest, inputs: z.array(ActionEdgeSchema).max(48),
  frames: z.array(ActionFrameSchema).max(3),
  idleCompared: z.boolean(), captures: count, elapsedMs: count,
}).superRefine((a, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: "custom", message });
  if (a.status === "unavailable" && !a.frames.length && !a.inputs.length) return;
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
});
export type ActionEvidence = z.infer<typeof ActionEvidenceSchema>;
