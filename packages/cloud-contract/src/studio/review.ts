import { z } from "zod";
import { PlayIdSchema as id, PlayDigestSchema as digest } from "@pressmake/protocol/play";
import { StudioFrameCaptureSchema } from "@pressmake/protocol/studio";
import { VisualCriticDimensionIdSchema as dimension } from "@pressmake/protocol";
import { scanTextForSecrets, validateSafeRelativeArtifactPath } from "../manifest-security.js";

export const FRAME_LIMIT = 2 * 1024 * 1024;
export const FRAME_PIXELS = 2_097_152;
export const FRAME_PHASES = ["before", "peak", "after", "no_input"] as const;
const count = z.number().int().nonnegative().safe();
const trace = z.array(z.object({
  tick: count, control: id, edge: z.enum(["down", "up", "move"]),
  x: z.number().min(0).max(1).optional(), y: z.number().min(0).max(1).optional(),
}).strict()).max(16).refine(events => events.every((event, i) => !i || event.tick >= events[i - 1]!.tick));
const assetPath = z.string().max(256).refine(path => validateSafeRelativeArtifactPath(path).ok);
const rendered = z.array(assetPath).max(8).optional();
export const FrameSampleSchema = z.object({
  rendered, phase: z.enum(FRAME_PHASES), tick: count, atMs: count,
  inputTrace: trace, hitTarget: z.boolean(), audible: z.boolean(),
  width: count.positive().max(4096), height: count.positive().max(4096), actionId: id, seed: id,
}).strict().refine(s => s.width * s.height <= FRAME_PIXELS && s.inputTrace.every(t => t.tick <= s.tick) &&
  (s.phase !== "no_input" || !s.inputTrace.length));
export type FrameSample = z.infer<typeof FrameSampleSchema>;
export const DeviceFrameSchema = StudioFrameCaptureSchema.extend({
  projectId: id, rendered, inputTrace: trace, hitTarget: z.boolean(), audible: z.boolean(),
}).strict().refine(({viewport, ...f}) => FrameSampleSchema.safeParse({
  width: viewport.width, height: viewport.height, actionId: f.actionId, seed: f.seed, phase: f.phase,
  tick: f.tick, atMs: f.atMs, inputTrace: f.inputTrace, hitTarget: f.hitTarget, audible: f.audible,
}).success);
export type DeviceFrame = z.infer<typeof DeviceFrameSchema>;
export const FrameSetSchema = z.array(DeviceFrameSchema).length(4).refine(frames => {
  if (frames.length !== 4) return false;
  const [before, peak, after, idle] = frames as [DeviceFrame, DeviceFrame, DeviceFrame, DeviceFrame];
  return before.tick < peak.tick && peak.tick < after.tick && before.atMs < peak.atMs && peak.atMs < after.atMs &&
    peak.tick === idle.tick && peak.atMs === idle.atMs && peak.hitTarget && peak.inputTrace.length > 0 &&
    frames.every((frame, i) => frame.phase === FRAME_PHASES[i] &&
      frame.projectId === before.projectId && frame.jobId === before.jobId && frame.revision === before.revision &&
      frame.buildId === before.buildId && frame.artifactDigest === before.artifactDigest &&
      frame.mountId === before.mountId && frame.generation === before.generation &&
      frame.seed === before.seed && frame.actionId === before.actionId &&
      frame.viewport.width === before.viewport.width && frame.viewport.height === before.viewport.height);
});
export const MilestoneSchema = z.object({
  target: z.object({ projectId: id, jobId: id, revision: count.positive(), sourceManifestDigest: digest }).strict(),
  stagedAssets: z.array(z.object({ path: assetPath, digest, operationId: id, license: id.nullable() }).strict()).max(128).optional(),
  briefDigest: digest, constraintsDigest: digest, commandDigest: digest, policyDigest: digest,
  baseBest: count.positive().nullable(), actionPlan: z.object({ actionId: id, seed: id }).strict(),
}).strict();
export const ReviewTaskSchema = MilestoneSchema.extend({ buildId: id, artifactDigest: digest }).strict();
export type ReviewTask = z.infer<typeof ReviewTaskSchema>;
const safe = z.string().trim().min(1).max(360).refine(s =>
  !/[\x00-\x1f<>]|https?:|[\\/]|\b(?:bearer|authorization)\b/i.test(s) && !scanTextForSecrets(s).length);
const score = z.number().min(0).max(100);
export const BlindVerdictSchema = z.object({
  winner: z.enum(["A", "B", "tie"]),
  dimensions: z.array(z.object({ dimension, A: score, B: score, rationale: safe }).strict())
    .length(6).refine(rows => new Set(rows.map(row => row.dimension)).size === 6),
  blockingDefects: z.array(z.object({ side: z.enum(["A", "B"]), dimension, phase: z.enum(FRAME_PHASES),
    defect: safe, fix: safe }).strict()).max(6),
  feedback: z.array(safe).min(1).max(4),
}).strict();
export type BlindVerdict = z.infer<typeof BlindVerdictSchema>;
