import { z } from "zod";
import { assertSafeRelativePosixPath, canonicalJson, isValidSha256Hex } from "./codec.js";
import { ActionProbeSchema, ExperienceProbeSchema, type ActionProbe } from "./creative.js";
import { ActionEvidenceSchema } from "./action-evidence.js";
import type { ExperienceProbe } from "./creative.js";

// Keep the old maximum (six actions on three viewports). A short, single
// viewport path leaves room for other requested actions in the same run.
export const ACTION_BATCH_SIZE = 6;
export const ACTION_RUN_LIMIT = ACTION_BATCH_SIZE * 3;
const batch = z.array(ActionProbeSchema).max(ACTION_BATCH_SIZE);
const viewports = ["desktop", "mobile", "mobile-landscape"] as const;
const digest = z.string().refine(isValidSha256Hex);

/** Wording, thresholds and other devices do not change the controls on this device. */
export function replayPath(probe: ExperienceProbe, id: typeof viewports[number]) {
  return canonicalJson(JSON.parse(JSON.stringify({ steps: probe[id] ?? probe.mobile, settleMs: probe.settleMs ?? 100 })));
}

/** Mirror the actual dispatch defaults, including the minimum per drag step.
 * A missing optional field and an explicitly undefined field mean the same. */
export function replayStepDuration(step: NonNullable<ActionProbe["desktop"]>[number]) {
  if (step.type === "wait") return step.until.timeoutMs;
  const hold = ("until" in step && step.until ? step.until.timeoutMs : undefined) ?? step.holdMs ??
    (step.type === "key" ? 90 : step.type === "chord" || step.type === "multiTap" ? 120 : 0);
  if (step.type !== "drag") return hold;
  const steps = step.steps ?? 8;
  return hold + steps * (step.durationMs ? Math.max(4, Math.round(step.durationMs / steps)) : 16);
}

/** Estimate scheduled control/wait work only, never a wall-clock deadline.
 * Count setup twice for the independent idle session. */
export function actionBudget(plans: readonly ActionProbe[]) {
  let runs = 0, scheduledMs = 0;
  for (const p of plans) for (const vp of viewports) {
    const steps = p[vp];
    if (!steps) continue;
    runs++;
    scheduledMs += 2 * (p.observeMs ?? 900);
    for (const step of steps) {
      scheduledMs += 2 * (65 + replayStepDuration(step));
    }
  }
  return { runs, scheduledMs };
}

// Supplemental work cannot turn a large design into unbounded background
// actions. Preserve every legacy first batch, including slow sequences.
export function fitsActionBudget(first: readonly ActionProbe[], extra: readonly ActionProbe[]) {
  return actionBudget([...first, ...extra]).runs <= ACTION_RUN_LIMIT &&
    actionBudget(extra).scheduledMs <= 24_000;
}

// Host input only. Project files and model replies cannot grant audio permission.
export const ExperienceReviewRequestSchema = z.object({
  audio: z.enum(["unavailable", "silent-intent", "measure", "capture"]),
  intent: z.string().optional(),
  coreLoop: z.string().optional(),
  keyChoices: z.array(z.string()).readonly().optional(),
  alternative: ExperienceProbeSchema.optional(),
  /** Host-selected saved action. Only a changed input path needs a separate run. */
  prior: z.object({
    sourceRev: digest, evidenceId: z.string().min(1), probe: ExperienceProbeSchema,
    metrics: z.array(z.string().min(1).max(80)).max(4).optional(),
    only: z.boolean().optional(),
  }).strict().optional(),
  actionProbes: batch.optional(),
  actionBatches: z.array(batch.min(1)).min(1).max(2).optional(),
  /** Host permission to inspect corroborated legacy controls. Never inferred from page data. */
  discoverActions: z.boolean().optional(),
}).strict().refine(r => {
  const first = r.actionProbes ?? [], extra = r.actionBatches?.flat() ?? [];
  if (extra.length && (!r.intent || first.length !== ACTION_BATCH_SIZE ||
      extra.some(p => !p.outcome) || !fitsActionBudget(first, extra))) return false;
  return new Set([...first, ...extra].map(p => p.id)).size === first.length + extra.length;
}, "Action batches require distinct ids, bounded work and an intended consequence");
export type ExperienceReviewRequest = z.infer<typeof ExperienceReviewRequestSchema>;

const number = z.number().finite();
const count = number.int().nonnegative();
const file = z.object({
  path: z.string().refine(value => {
    try { return assertSafeRelativePosixPath(value) === value; } catch { return false; }
  }),
  sha256Hex: digest,
});
const finding = z.object({
  aspect: z.enum(["intent", "feedback", "pacing", "choice", "failure-restart", "skip", "audio", "concurrency"]),
  status: z.enum(["observed", "concern", "insufficient", "not-applicable"]),
  observation: z.string().min(1),
  suggestion: z.string().min(1),
});
const run = z.enum(["primary", "alternative"]);
const stateValue = z.union([number, z.boolean(), z.string(), z.null()]);
const reading = z.union([number, z.boolean(), z.string().max(120)]);
/** Compact observations from a single action, excluding repeat and alternative.
 * No screenshot paths, input coordinates or raw game objects cross this boundary. */
export const ReplaySampleSchema = z.object({
  viewportId: z.enum(viewports), width: count.positive(), height: count.positive(),
  pathDigest: digest, controlsDigest: digest,
  fromTick: count, toTick: count,
  metrics: z.array(z.object({ name: z.string().min(1).max(80), from: reading, to: reading })).max(6),
  objects: z.array(z.string().min(1).max(128)).max(4),
  events: z.array(z.string().min(1).max(128)).max(4),
});
export type ReplaySample = z.infer<typeof ReplaySampleSchema>;
export const ControlEventSchema = z.object({
  type: z.enum(["keydown", "keyup", "mousedown", "mouseup", "pointerdown", "pointermove", "pointerup",
    "pointercancel", "pointerlockchange", "blur"]),
  atMs: number.nonnegative(), locked: z.boolean(),
  code: z.string().max(64).optional(), button: number.int().optional(), buttons: count.optional(),
});
export type ControlEvent = z.infer<typeof ControlEventSchema>;
export const ControlEventsSchema = z.array(ControlEventSchema).max(64);
const concurrentRun = z.object({
  variant: z.enum(["held", "action", "combined", "alternate"]),
  codes: z.array(z.string()), events: ControlEventsSchema,
  samples: z.array(z.object({
    atMs: number, tick: count, held: stateValue, effect: stateValue,
  })),
});
const frame = file.extend({
  run,
  role: z.enum(["before", "during", "after", "repeat", "alternative"]),
  // Relative to the first trusted action in THIS run. The host brackets capture
  // with two reads of the page clock. It cannot know display scan-out time.
  atMs: number, uncertaintyMs: number.nonnegative(),
  tick: count.nullable(), phase: z.string().nullable(),
  changedFraction: number.min(0).max(1).nullable(),
  changes: z.array(z.object({ name: z.string(), from: stateValue, to: stateValue })),
  events: z.array(z.string()),
  crop: file.extend({ x: count, y: count, width: count.positive(), height: count.positive() }).optional(),
});
const audio = z.object({
  status: z.enum(["captured", "measured", "silent-intent", "unavailable"]),
  windows: z.array(z.object({
    channel: count, atMs: number, durationMs: number.nonnegative(), gapMs: number.nonnegative(),
    peak: number.nonnegative(), rms: number.nonnegative(), crossings: count,
  })),
  tracks: z.array(file.extend({
    channel: count, atMs: number, durationMs: number.positive(), mimeType: z.literal("audio/wav"),
  })),
}).refine(a => (a.status === "captured") === (a.tracks.length > 0) &&
  (a.status === "captured" || a.status === "measured") === (a.windows.length > 0));
export const ExperienceReviewViewSchema = z.object({
  viewportId: z.enum(["desktop", "mobile", "mobile-landscape"]),
  width: count.positive(), height: count.positive(),
  action: z.string().min(1), expected: z.string().min(1),
  alternative: z.string().optional(),
  inputs: z.array(z.object({ run, atMs: number, control: z.string(), step: count })),
  concurrency: z.object({
    basis: z.enum(["declared", "mapped-controls"]), heldMetric: z.string(), effectMetric: z.string(),
    runs: z.array(concurrentRun).max(4),
  }).optional(),
  frames: z.array(frame), audio, findings: z.array(finding).min(1),
});
export const ExperienceReviewSchema = z.object({
  version: z.literal(1), artifactDigestHex: digest, seed: number.int().safe(), sceneId: z.string().min(1),
  intentDigestHex: digest.optional(),
  views: z.array(ExperienceReviewViewSchema).max(3),
  actions: z.array(ActionEvidenceSchema).min(1).max(ACTION_RUN_LIMIT).optional(),
  /** Exact brief spans corroborated by visible controls outside the selected
   * plans. They can only flag omissions, never certify an observation. */
  mappedPhrases: z.array(z.string().trim().min(1).max(80)).min(1).max(2).optional(),
  actionsDigestHex: digest.optional(),
  sourceRev: digest.optional(),
  samples: z.array(ReplaySampleSchema).min(1).max(3).optional(),
  prior: z.object({ sourceRev: digest, evidenceId: z.string().min(1),
    samples: z.array(ReplaySampleSchema).max(3) }).optional(),
}).refine(r => !!(r.views.length || r.actions || r.prior) && !!r.actions === !!r.actionsDigestHex &&
  (!(r.samples || r.prior) || !!r.sourceRev) &&
  (!r.mappedPhrases || (r.actions && r.sourceRev)) &&
  (!r.actions || (!!r.intentDigestHex && r.actions.every(a => a.status !== "observed" || r.sourceRev) &&
    new Set(r.actions.map(a => JSON.stringify([a.id, a.viewportId]))).size === r.actions.length)),
"Missing or duplicate action evidence binding");
export type ExperienceReview = z.infer<typeof ExperienceReviewSchema>;
export type ExperienceReviewView = z.infer<typeof ExperienceReviewViewSchema>;
