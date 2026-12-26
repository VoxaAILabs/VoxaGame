import { z } from "zod";
import * as protocol from "@pressmake/protocol";
import { PlayDigestSchema } from "@pressmake/protocol/play";
import { RuleCheckSchema } from "./workspace.js";

// Private runner/Worker contract. Only declarative inputs and scalar expectations
// enter the isolated checker. No prompts, source text or host-provided code.
const probe = protocol.ExperienceProbeSchema.omit({ action: true, expected: true }).strip();
export const RulePlanSchema = z.object({ primary: probe, contrast: probe }).strict();
export type RulePlan = z.infer<typeof RulePlanSchema>;
export const RuleObservationSchema = RuleCheckSchema.extend({
  planDigest: PlayDigestSchema, sourceManifestDigest: PlayDigestSchema,
}).strict();

export function declaredRule(raw: unknown): RulePlan | "pending" | undefined {
  const kind = (raw as {gameplayRule?: {kind?: unknown}} | null)?.gameplayRule?.kind;
  if (kind !== "contrast" && kind !== "pending") return;
  // Older protocol builds have no contrast constructor. Do not guess a
  // shortcut from prose, or silently turn an unsupported plan into a pass.
  if (kind === "pending" || !("boundGameplayContrast" in protocol) ||
      typeof protocol.boundGameplayContrast !== "function") return "pending";
  const parsed = protocol.DesignConstraintsSchema.safeParse(raw);
  if (!parsed.success) return "pending";
  const primary = parsed.data.experienceProbe;
  const contrast = protocol.boundGameplayContrast(parsed.data);
  return RulePlanSchema.safeParse({primary, contrast}).data ?? "pending";
}
