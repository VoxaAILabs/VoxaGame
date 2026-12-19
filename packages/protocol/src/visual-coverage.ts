import { z } from "zod";
import { isValidSha256Hex } from "./codec.js";

const digest = z.string().refine(isValidSha256Hex);
export const VisualTargetSchema = z.object({
  sourceId: z.string().min(1).max(120),
  quote: z.string().trim().min(1),
  kind: z.enum(["subject", "state", "action", "visual", "context"]),
  /** A visible requirement at a particular action phase, separate from the action outcome. */
  during: z.string().trim().min(1).max(320).optional(),
  aspect: z.enum(["shape", "surface", "contact", "state"]).optional(),
}).strict();
export type VisualTarget = z.infer<typeof VisualTargetSchema>;

export const VisualObservationSchema = VisualTargetSchema.extend({
  status: z.enum(["seen", "defect", "unobserved", "irrelevant", "unverifiable"]),
  region: z.tuple([z.number(), z.number(), z.number(), z.number()]).refine(([l,t,r,b]) =>
    0 <= l && l < r && r <= 1 && 0 <= t && t < b && b <= 1).optional(),
  observation: z.string().trim().min(1).max(600),
  frames: z.array(z.string().regex(/^Frame [1-9]\d*$/)).max(24),
}).strict();
export type VisualObservation = z.infer<typeof VisualObservationSchema>;

/** The reviewer never supplies the source, plan or image digests. */
export const VisualCoverageSchema = z.object({
  sourceRev: digest,
  intentDigestHex: digest,
  items: z.array(VisualObservationSchema.extend({
    id: z.string().min(1).max(120),
    digests: z.array(digest).max(24),
    sequence: z.object({
      planDigestHex: digest,
      viewport: z.string().min(1).max(80),
      mode: z.enum(["discrete", "motion"]),
    }).strict().optional(),
  }).strict()).min(1).max(256),
}).strict().superRefine(({ items }, ctx) => {
  const ids = new Set<string>();
  for (const item of items) {
    if (ids.has(item.id) || item.frames.length !== item.digests.length ||
        (item.kind === "context") !== (item.status === "irrelevant") ||
        (["seen", "defect"].includes(item.status) && !item.frames.length) ||
        (item.during && (!item.aspect || item.kind === "action" || item.kind === "context" ||
          (item.status === "seen" && (!item.sequence || !item.region || item.frames.length !== 1)))) ||
        (item.kind === "action" && item.status === "seen" && (!item.sequence ||
          new Set(item.digests).size < (item.sequence.mode === "motion" ? 3 : 2)))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Incomplete or inconsistent visual observation" });
    }
    ids.add(item.id);
  }
});
export type VisualCoverage = z.infer<typeof VisualCoverageSchema>;

export function openVisualTargets(coverage?: VisualCoverage) {
  return coverage?.items.filter(t => t.status !== "seen" && t.status !== "irrelevant") ?? [];
}
