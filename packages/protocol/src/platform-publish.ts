import { z } from "zod";
import { assertSafeRelativePosixPath, bytesToHex, canonicalJson, isValidSha256Hex } from "./codec.js";

export const PLATFORM_POLICY_VERSION = "1";
export const PublishTargetSchema = z.enum(["taptap-h5", "wechat-minigame", "douyin-minigame"]);
export type PublishTarget = z.infer<typeof PublishTargetSchema>;
export const PlatformReadinessSchema = z.enum(["unsupported", "needs_changes", "exportable"]);
export type PlatformReadiness = z.infer<typeof PlatformReadinessSchema>;
export const PlatformErrorCodeSchema = z.enum([
  "INVALID_REQUEST", "INVALID_ADAPTER", "STALE_TARGET", "SEAL_REQUIRED", "SECURITY_ERROR",
  "UNSUPPORTED_TARGET", "NOT_EXPORTABLE", "DISTRIBUTION_BLOCKED", "VERIFICATION_FAILED",
  "DESTINATION_EXISTS", "WRITE_FAILED", "CANCELLED",
]);
export type PlatformErrorCode = z.infer<typeof PlatformErrorCodeSchema>;

const kind = z.literal("platform-v1");
const digest = z.string().refine(isValidSha256Hex);
const count = z.number().int().nonnegative().safe();
const revision = count.positive();
const token = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
const relativePath = z.string().max(1024).refine(value => {
  try { return assertSafeRelativePosixPath(value) === value; } catch { return false; }
});

export const PlatformIssueSchema = z.object({
  code: token,
  severity: z.enum(["info", "warning", "error"]),
  blocks: z.array(z.enum(["export", "preview", "upload", "submit"])).max(4),
  relativePath: relativePath.optional(),
  actual: count.optional(),
  limit: count.optional(),
  fixKey: token,
}).strict();
export type PlatformIssue = z.infer<typeof PlatformIssueSchema>;

export const PlatformBudgetSchema = z.object({
  name: token, bytes: count, limit: count.optional(),
}).strict();
export type PlatformBudget = z.infer<typeof PlatformBudgetSchema>;

// Main supplies confirmed selections to the worker. Paths and untrusted renderer grants
// must never cross this boundary. Bytes and configuration are absent from results.
export const PlatformImageSchema = z.object({
  revision, sha256Hex: digest, pngBase64: z.string().min(1).max(12 * 1024 * 1024),
  rightsConfirmed: z.boolean(),
}).strict();
export type PlatformImage = z.infer<typeof PlatformImageSchema>;
export const PlatformConfigSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(4096).optional(),
  language: z.string().max(32).optional(),
  category: z.string().max(128).optional(),
  releaseNotes: z.string().max(2048).optional(),
  orientation: z.enum(["portrait", "landscape"]).optional(),
  appId: token.optional(),
  clientId: token.optional(),
  domains: z.array(z.string().max(255).regex(/^(?:https|wss):\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/)).max(64).optional(),
  virtualPaymentConfirmed: z.boolean().optional(),
  rightsConfirmed: z.boolean().optional(),
  privacyConfirmed: z.boolean().optional(),
  icon: PlatformImageSchema.optional(),
  cover: PlatformImageSchema.optional(),
  screens: z.array(PlatformImageSchema).max(8).optional(),
}).strict();
export type PlatformConfig = z.infer<typeof PlatformConfigSchema>;

const targetFields = {
  projectId: token, projectSessionId: token, revision, casVersion: count,
  artifactDigestHex: digest, target: PublishTargetSchema,
};
export const PlatformPlanBindingSchema = z.object({
  ...targetFields, adapterVersion: token, policyVersion: token, configHash: digest, filesHash: digest,
}).strict();
export type PlatformPlanBinding = z.infer<typeof PlatformPlanBindingSchema>;
export const PlatformPlanSchema = PlatformPlanBindingSchema.extend({
  kind, planId: digest, readiness: PlatformReadinessSchema,
  deviceVerified: z.boolean(), canHandoff: z.boolean(), canUpload: z.boolean(),
  issues: z.array(PlatformIssueSchema), budgets: z.array(PlatformBudgetSchema),
});
export type PlatformPlan = z.infer<typeof PlatformPlanSchema>;

const request = z.object({ kind, ...targetFields, config: PlatformConfigSchema }).strict();
export const PlatformExportRequestSchema = z.discriminatedUnion("action", [
  request.extend({ action: z.literal("inspect") }),
  request.extend({
    action: z.literal("export"), planId: digest,
    authorizedExportRoot: z.string().min(1).max(4096).regex(/^[^\x00-\x1f]+$/),
  }),
]);
export type PlatformExportRequest = z.infer<typeof PlatformExportRequestSchema>;
const receipt = z.object({ kind, ok: z.literal(true), plan: PlatformPlanSchema }).strict();
export const PlatformExportResultSchema = z.union([
  receipt.extend({ action: z.literal("inspect") }),
  receipt.extend({
    action: z.literal("export"), folderName: token, filesHash: digest, zipSha256Hex: digest,
    fileCount: count, bytes: count,
  }),
  z.object({ kind, ok: z.literal(false), code: PlatformErrorCodeSchema, issues: z.array(PlatformIssueSchema) }).strict(),
]);
export type PlatformExportResult = z.infer<typeof PlatformExportResultSchema>;

async function hashCanonical(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(value));
  return bytesToHex(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes)));
}
export const platformConfigHash = (config: PlatformConfig) => hashCanonical(PlatformConfigSchema.parse(config));
export const platformPlanId = (binding: PlatformPlanBinding) =>
  hashCanonical({ kind: "platform-v1", ...PlatformPlanBindingSchema.parse(binding) });
