import { z } from "zod";
import { PlayDigestSchema, PlayIdSchema, PlayReleaseIdSchema, PlayViewportSchema } from "../play/index.js";

const count = z.number().int().safe().nonnegative();
export const StudioProviderSchema = z.enum([
  "deepseek", "gemini", "codex", "claude", "voxa3d", "elevenlabs", "image", "audio",
]);
// The selector and runner use the same ordered defaults. The effort names on
// the wire belong to each provider. The saved Studio choice stays unchanged.
export const STUDIO_TEXT_MODELS = [
  { provider: "deepseek", model: "deepseek-flash", label: "DeepSeek V4.1 Flash", defaultEffort: "high",
    maxOutputTokens: 48_000, efforts: { medium: "low", high: "high", xhigh: "max" } },
  { provider: "gemini", model: "gemini-3.8-flash", label: "Gemini 3.8 Flash", defaultEffort: "high",
    maxOutputTokens: 32_768, efforts: { medium: "MEDIUM", high: "HIGH", xhigh: "MAX" } },
  { provider: "codex", model: "gpt-6.2-sol", label: "GPT-6.2 Sol", defaultEffort: "xhigh",
    maxOutputTokens: 32_768, efforts: { medium: "medium", high: "high", xhigh: "xhigh" } },
  { provider: "claude", model: "claude-sonnet-5.5", label: "Claude Sonnet 5.5", defaultEffort: "high",
    maxOutputTokens: 32_768, efforts: { medium: "medium", high: "high", xhigh: "xhigh" } },
] as const;
export type StudioTextProvider = typeof STUDIO_TEXT_MODELS[number]["provider"];

export function studioTextProviders(setting?: string): StudioTextProvider[] {
  const enabled = setting?.split(",").map(value => value.trim());
  return STUDIO_TEXT_MODELS.map(entry => entry.provider).filter(provider => !enabled || enabled.includes(provider));
}

export const StudioModelIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@+-]{0,159}$/);
export const StudioModelChoiceSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("explicit"), provider: StudioProviderSchema, model: StudioModelIdSchema, effort: PlayIdSchema }).strict(),
  z.object({ mode: z.literal("auto"), effort: PlayIdSchema, allowedProviders: z.array(StudioProviderSchema).min(1) }).strict(),
]);
export type StudioModelChoice = z.infer<typeof StudioModelChoiceSchema>;

const start = {
  modelChoice: StudioModelChoiceSchema.optional(),
  commandId: PlayIdSchema, prompt: z.string().max(128_000),
  constraints: z.array(z.string().max(4096)).max(128),
};
export const StudioForkRequestSchema = z.object({
  commandId: PlayIdSchema, releaseId: PlayReleaseIdSchema, expectedManifestDigest: PlayDigestSchema,
}).strict();
export const StudioStartSchema = z.discriminatedUnion("kind", [
  z.object({ ...start, kind: z.literal("blank"), engine: z.enum(["phaser-2d", "three-3d"]) }).strict(),
  z.object({ ...start, kind: z.literal("template"), templateId: PlayIdSchema, templateVersion: StudioModelIdSchema }).strict(),
  StudioForkRequestSchema.extend({ ...start, kind: z.literal("remix") }).strict(),
]).refine(s => s.kind !== "blank" || s.prompt.trim().length > 0);
export type StudioStart = z.infer<typeof StudioStartSchema>;

export const StudioJobStatusSchema = z.enum(["queued", "running", "waiting", "succeeded", "failed", "cancelled"]);
const progress = {
  jobId: PlayIdSchema, seq: count, status: StudioJobStatusSchema,
  stage: PlayIdSchema, at: z.string().datetime(), revision: count.optional(),
  buildId: PlayIdSchema.optional(), operationId: PlayIdSchema.optional(),
  usage: z.object({ unit: PlayIdSchema, amount: count }).strict().optional(),
  errorCode: PlayIdSchema.optional(),
};
export const StudioEventSchema = z.object({
  ...progress, seq: count.positive(),
  kind: z.enum(["stage", "checkpoint", "mount", "usage", "settlement", "terminal"]),
}).strict().refine(e => (e.kind === "terminal") === ["succeeded", "failed", "cancelled"].includes(e.status));
export type StudioEvent = z.infer<typeof StudioEventSchema>;
// HTTP snapshots also reset an expired Last-Event-ID. SSE id is the decimal seq.
export const StudioProgressSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("snapshot"), data: z.object(progress).strict() }).strict(),
  z.object({ type: z.literal("event"), data: StudioEventSchema }).strict(),
]);
export type StudioProgress = z.infer<typeof StudioProgressSchema>;

const receipt = {
  authority: z.literal("device_diagnostic"), jobId: PlayIdSchema, revision: count.positive(),
  buildId: PlayIdSchema, artifactDigest: PlayDigestSchema, mountId: PlayIdSchema,
  generation: count.positive(), viewport: PlayViewportSchema, seed: PlayIdSchema, actionId: PlayIdSchema,
};
export const StudioFrameCaptureSchema = z.object({
  ...receipt, phase: z.enum(["before", "peak", "after", "no_input"]),
  tick: count, atMs: count, frameDigest: PlayDigestSchema, source: z.literal("same_render_frame"),
}).strict();
export type StudioFrameCapture = z.infer<typeof StudioFrameCaptureSchema>;
export const StudioDiagnosticReceiptSchema = z.object({
  ...receipt, inputObserved: z.boolean(), hitTarget: z.boolean(), audible: z.boolean(),
  foreground: z.boolean(), frameDigests: z.array(PlayDigestSchema).max(16),
  result: z.enum(["observed", "inconclusive", "failed"]),
}).strict().refine(d => d.result !== "observed" ||
  (d.frameDigests.length > 0 && d.foreground && d.inputObserved && d.hitTarget));
export type StudioDiagnosticReceipt = z.infer<typeof StudioDiagnosticReceiptSchema>;

export * from "./private-preview.js";
