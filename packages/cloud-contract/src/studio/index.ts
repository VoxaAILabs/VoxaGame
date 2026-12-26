import { z } from "zod";
import { PlayDigestSchema as digest, PlayIdSchema as id, PlayReleaseIdSchema } from "@pressmake/protocol/play";
import { StudioForkRequestSchema, StudioJobStatusSchema } from "@pressmake/protocol/studio";
import { CLOUD_PHASE1_SUPPORTED_ENGINES } from "../constants.js";
import { validateSafeRelativeArtifactPath } from "../manifest-security.js";
import { PlayDeviceProfileSchema, PlayManifestSchema } from "../play/index.js";
import { CheckTargetSchema } from "./workspace.js";
import { StudioProviderSchema } from "./router.js";

export * from "./router.js";
export * from "./author.js";
export * from "./review.js";
export * from "./workspace.js";
export { StudioEventSchema, type StudioEvent } from "@pressmake/protocol/studio";
export { StudioForkRequestSchema };
export type StudioForkRequest = z.infer<typeof StudioForkRequestSchema>;

const timestamp = z.string().datetime();
const count = z.number().int().safe().nonnegative();
const positive = count.positive();
const engine = z.enum(CLOUD_PHASE1_SUPPORTED_ENGINES);
const version = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@+-]{0,159}$/);
// Public attribution for the read-only remix landing page. The fork endpoint
// independently revalidates the release and private snapshot authorization.
export const RemixProvenanceSchema = z.object({
  releaseId: PlayReleaseIdSchema, title: z.string().min(1), engine, expectedManifestDigest: digest,
  allowed: z.boolean(), editableSnapshot: z.boolean(), coreAction: z.string().min(1),
  attribution: z.string().optional(), sourceReleaseId: PlayReleaseIdSchema.optional(),
}).strict();
export const StudioErrorCodeSchema = z.enum([
  "REVIEW_PENDING", "STUDIO_DISABLED", "PROJECT_FORBIDDEN", "REVISION_CONFLICT", "STALE_LEASE",
  "COMMAND_CONFLICT", "OPERATION_CONFLICT", "CANCELLED", "INVALID_SOURCE", "LOCK_MISMATCH",
  "PREVIEW_EXPIRED", "PREVIEW_REVOKED", "CHECK_REQUIRED", "REMIX_REVOKED", "ROUTE_UNAVAILABLE",
  "BUDGET_EXCEEDED", "RECONCILIATION_REQUIRED", "ISOLATION_UNAVAILABLE",
  "BOOT_FAILED", "BLANK_FRAME", "COVER_REQUIRED", "METADATA_CONFLICT", "INTENT_EXPIRED", "BUILD_REQUIRED",
  "DIAGNOSTIC_EXPIRED", "BUILD_DIAGNOSTICS", "OFFICIAL_BUILD_FAILED", "REPAIR_EXHAUSTED", "CHECK_UNAVAILABLE",
]);
export type StudioErrorCode = z.infer<typeof StudioErrorCodeSchema>;

const sourceFile = z.object({
  path: z.string().refine(p => validateSafeRelativeArtifactPath(p).ok),
  bytes: count, digest, usage: z.enum(["code", "config", "lock", "image", "audio", "model", "font", "data"]),
  chunks: z.array(z.object({ index: count, bytes: positive, digest }).strict()).min(1).max(4096).optional(),
}).strict().refine(f => !f.chunks || (f.chunks.every((c, i) => c.index === i)
  && f.chunks.reduce((n, c) => n + c.bytes, 0) === f.bytes), "Invalid chunk order or length");

export const SourceManifestSchema = z.object({
  schemaVersion: z.literal(1), engine, engineVersion: version, runtimeVersion: version,
  dependencyLock: digest, files: z.array(sourceFile).min(1).max(4096),
}).strict().refine(({ files }) => {
  const paths = new Set(files.map(f => f.path.toLowerCase()));
  return paths.size === files.length && files.every(f =>
    !f.path.toLowerCase().split("/").some((_, i, parts) => i > 0 && paths.has(parts.slice(0, i).join("/"))));
}, "Aliased or conflicting paths");
export type SourceManifest = z.infer<typeof SourceManifestSchema>;

export const StudioProjectSchema = z.object({
  projectId: id, ownerId: id, engine, currentRevision: positive.nullable(), bestRevision: positive.nullable(),
  revisionCount: count, writerJobId: id.nullable(), generation: count,
  source: z.object({ releaseId: PlayReleaseIdSchema, manifestDigest: digest, licenseVersion: version }).strict().nullable(),
  createdAt: timestamp, updatedAt: timestamp,
}).strict().refine(p => (p.currentRevision ?? 0) <= p.revisionCount && (p.bestRevision ?? 0) <= p.revisionCount);
export type StudioProject = z.infer<typeof StudioProjectSchema>;

export const StudioRevisionSchema = z.object({
  projectId: id, revision: positive, parentRevision: positive.nullable(), jobId: id,
  briefDigest: digest, constraintsDigest: digest, sourceManifestDigest: digest,
  assetManifestDigest: digest, configDigest: digest, createdAt: timestamp,
}).strict().refine(r => r.parentRevision === null ? r.revision === 1 : r.parentRevision < r.revision);
export type StudioRevision = z.infer<typeof StudioRevisionSchema>;

export const StudioJobSchema = z.object({
  jobId: id, projectId: id, userId: id, commandId: id, payloadDigest: digest, baseRevision: count,
  kind: z.enum(["author", "build", "check", "publish"]), stage: id, status: StudioJobStatusSchema,
  leaseOwner: id.nullable(), leaseExpiresAt: timestamp.nullable(), generation: count,
  checkpointDigest: digest.nullable(), cancelledAt: timestamp.nullable(), claimableAt: timestamp, lastSeq: count,
}).strict().refine(j => (j.leaseOwner === null) === (j.leaseExpiresAt === null));
export type StudioJob = z.infer<typeof StudioJobSchema>;

export const StudioBuildSchema = z.object({
  buildId: id, projectId: id, revision: positive, sourceManifestDigest: digest,
  compilerDigest: digest, dependencyLock: digest, runtimeVersion: version,
  overlayDigest: digest, publishConfigDigest: digest, policyVersion: version, artifactDigest: digest,
  kind: z.enum(["preview", "formal"]), status: z.enum(["sealed", "verified", "rejected"]),
}).strict();
export type StudioBuild = z.infer<typeof StudioBuildSchema>;

// Only the supervisor can resolve this descriptor to immutable bytes.
export const StudioCheckTargetSchema = CheckTargetSchema.extend({
  build: StudioBuildSchema, play: PlayManifestSchema,
}).strict().refine(({targetBuildId, targetRevision, build, play}) =>
  targetBuildId === build.buildId && targetRevision === build.revision && build.kind === "formal" &&
  build.status !== "rejected" && play.projectId === build.projectId && play.artifactDigest === build.artifactDigest &&
  play.runtimeVersion === build.runtimeVersion);
export type StudioCheckTarget = z.infer<typeof StudioCheckTargetSchema>;

// Internal record. The bearer capability never enters D1 or a public manifest.
export const StudioPreviewGrantSchema = z.object({
  capabilityHash: digest, userId: id, projectId: id, buildId: id, mountId: id, generation: positive,
  parentOrigin: z.string().refine(s => URL.canParse(s) && s.startsWith("https://") && new URL(s).origin === s),
  host: z.string().regex(/^[a-z][a-z0-9]{0,11}-[a-f0-9]{32}\.[a-z0-9.-]+$/),
  expiresAt: timestamp, revokedAt: timestamp.nullable(),
}).strict();
export type StudioPreviewGrant = z.infer<typeof StudioPreviewGrantSchema>;

export type StudioCheckScope = "static_only" | "full_signed" | "boot_only";
export const STATIC_DOMAIN = "voxa/studio/static/v1\n";
export const STATIC_SCANNER = "static-v1";
export const StaticClaimsSchema = z.object({
  ownerId: id, projectId: id, revision: positive, studioBuildId: id, sourceDigest: digest,
  artifactDigest: digest, manifestDigest: digest, compilerDigest: digest, dependencyLock: digest,
  overlayDigest: digest, publishConfigDigest: digest, sdkVersion: version, scannerVersion: z.literal(STATIC_SCANNER),
  policyVersion: version, issuerKid: id, checkedAt: timestamp, challengeDigest: digest,
  result: z.enum(["passed", "rejected"]),
}).strict();
export type StaticClaims = z.infer<typeof StaticClaimsSchema>;
export const StaticEnvelopeSchema = z.object({
  claims: StaticClaimsSchema, signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/), signatureDigest: digest,
}).strict();

export const StudioCheckSchema = z.object({
  checkId: id, buildId: id, artifactDigest: digest, purpose: z.enum(["boot", "play", "featured"]),
  deviceProfile: id, policyVersion: version, checkerId: id, challengeDigest: digest, receiptDigest: digest,
  checkedAt: timestamp, expiresAt: timestamp, result: z.enum(["passed", "failed", "unverified"]),
  authority: z.literal("trusted_checker"),
}).strict().refine(c => Date.parse(c.expiresAt) > Date.parse(c.checkedAt));
export type StudioCheck = z.infer<typeof StudioCheckSchema>;

// Internal POST /api/v1/studio/supervisor/{action}. A renewal never
// conveys a writer job, source reference capability or account handle.
export const PlayRenewalLeaseSchema = z.object({
  releaseId: PlayReleaseIdSchema, deviceProfile: PlayDeviceProfileSchema,
  generation: positive, leaseOwner: id, leaseUntil: timestamp, renewalKey: digest,
}).strict();
export type PlayRenewalLease = z.infer<typeof PlayRenewalLeaseSchema>;
export const PlayRenewalClaimSchema = z.object({
  lease: PlayRenewalLeaseSchema, targetBuildId: id, targetRevision: positive,
  build: StudioBuildSchema, play: PlayManifestSchema, purpose: z.enum(["play", "featured"]),
  manifestDigest: digest, challenge: digest, checkerId: id, toolchainDigest: digest,
}).strict();
export type PlayRenewalClaim = z.infer<typeof PlayRenewalClaimSchema>;
export const ReadRenewalArtifactSchema = z.object({lease: PlayRenewalLeaseSchema, digest}).strict();
export const CompleteRenewalSchema = z.union([
  z.object({lease: PlayRenewalLeaseSchema, signed: z.object({
    check: StudioCheckSchema, environment: z.record(z.unknown()), toolchainDigest: digest,
    outputDigest: digest, signature: z.string().length(86),
  }).strict()}).strict(),
  z.object({lease: PlayRenewalLeaseSchema, errorCode: id}).strict(),
]);
export type ReadRenewalArtifact = z.infer<typeof ReadRenewalArtifactSchema>;
export type CompleteRenewal = z.infer<typeof CompleteRenewalSchema>;
export type PlayRenewalResult = {status: "renewed" | "revoked"; checkId: string}
  | {status: "retry"; nextAttemptAt: string} | {status: "review"};
export interface PlayRenewalSupervisor {
  claimRenewal(input: Record<string, never>): Promise<PlayRenewalClaim | null>;
  heartbeatRenewal(lease: PlayRenewalLease): Promise<PlayRenewalLease>;
  readRenewalArtifact(input: ReadRenewalArtifact): Promise<Uint8Array>;
  completeRenewal(input: CompleteRenewal): Promise<PlayRenewalResult>;
}

export const StudioAccountSchema = z.object({
  accountId: id, tenantId: id, unit: id, available: count, reserved: count, version: count,
}).strict();
export type StudioAccount = z.infer<typeof StudioAccountSchema>;

export const StudioOperationSchema = z.object({
  operationId: id, accountId: id, jobId: id, provider: StudioProviderSchema, model: version, effort: id,
  requestDigest: digest, externalJobId: id.nullable(), reserved: count, actual: count.nullable(),
  receiptDigest: digest.nullable(),
  status: z.enum(["reserved", "submitted", "reconciling", "settled", "refunded"]),
}).strict().refine(o => o.status !== "settled" || (o.actual !== null && o.receiptDigest !== null));
export type StudioOperation = z.infer<typeof StudioOperationSchema>;

export const StudioLedgerEntrySchema = z.object({
  eventKey: id, operationId: id, accountId: id, kind: z.enum(["reserve", "settle", "refund", "correct"]),
  availableDelta: z.number().int().safe(), reservedDelta: z.number().int().safe(), createdAt: timestamp,
}).strict();
export type StudioLedgerEntry = z.infer<typeof StudioLedgerEntrySchema>;

export const StudioForkResponseSchema = z.object({
  projectId: id, revision: z.literal(1), sourceReleaseId: PlayReleaseIdSchema, sourceManifestDigest: digest,
}).strict();
export type StudioForkResponse = z.infer<typeof StudioForkResponseSchema>;

export const OFFICIAL_CERT_DOMAIN = "voxaplay/official-execution/v2\n";
export const OFFICIAL_PERMIT_DOMAIN = "voxaplay/official-permit/v2\n";
export const OfficialExecutionSchema = z.object({
  certificationId: id, projectId: id, releaseId: PlayReleaseIdSchema, buildId: id,
  artifactDigest: digest, manifestDigest: digest, title: z.string().regex(/^[ -~·]{1,160}$/),
  deviceProfile: z.enum(["desktop_pointer","touch_portrait"]), purpose: z.literal("play"),
  policyVersion: version, probePlanVersion: version, runnerEnvironment: z.enum(["ci_linux","vps_linux"]),
  browserVersion: z.string().regex(/^\d+(?:\.\d+){1,4}$/), toolchainDigest: digest, outputDigest: digest,
  kid: id, trustGeneration: positive, checkedAt: timestamp, expiresAt: timestamp, verdict: z.enum(["passed","failed"]),
}).strict();
export type OfficialExecution = z.infer<typeof OfficialExecutionSchema>;
export const OfficialPermitSchema = z.object({
  permitId: id, certificationId: id, certificationDigest: digest, kid: id, issuedAt: timestamp, expiresAt: timestamp,
}).strict();
