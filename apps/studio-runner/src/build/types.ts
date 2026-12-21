import { z } from "zod";
import {
  PlayManifestSchema,
  StudioBuildSchema,
  type Diagnostic,
  type PlayManifest,
  type StudioBuild,
} from "@pressmake/cloud-contract";
import type { ValidationIssue } from "@pressmake/protocol";
import { PlayDigestSchema, PlayIdSchema } from "@pressmake/protocol/play";

/**
 * Default resource environment limits applied to native esbuild child invocations
 * on every runner node so single-slot compilation stays bounded under 2C/2G limits.
 */
export const DEFAULT_NATIVE_BUILD_ENV = Object.freeze({
  GOMAXPROCS: "1",
  GOMEMLIMIT: "192MiB",
} as const);

/**
 * Default cgroup v2 memory & temporary storage boundaries for the merged
 * studio-runner node (1550 MiB parent = 760 MiB orchestration + 600 MiB build + 190 MiB headroom).
 */
export const DEFAULT_BUILD_CGROUP_LIMITS = Object.freeze({
  parentGroupMiB: 1550,
  orchestrationSubgroupMiB: 760,
  buildSubgroupMiB: 600,
  headroomMiB: 190,
  tmpMaxBytes: 256 * 1024 * 1024,
} as const);

export const BuildDiagnosticCodeSchema = z.enum([
  "OOM",
  "CRASH",
  "TIMEOUT",
  "CANCELLED",
  "SUPERSEDED",
  "VALIDATION_ERROR",
  "BUNDLE_ERROR",
  "TYPE_ERROR",
  "LOCK_MISMATCH",
  "SANDBOX_VIOLATION",
  "ARTIFACT_INTEGRITY_ERROR",
  "ISOLATION_UNAVAILABLE",
  "UNKNOWN",
]);
export type BuildDiagnosticCode = z.infer<typeof BuildDiagnosticCodeSchema>;

const position = z.number().int().positive().safe();
const diagnosticText = (bytes: number) => z.string().min(1).refine(s => Buffer.byteLength(s) <= bytes);
export const BuildDiagnosticDetailSchema = z.object({
  kind: z.enum(["tsc", "esbuild", "schema"]),
  diagnostics: z.array(z.object({
    file: diagnosticText(200),
    line: position,
    col: position,
    code: z.string().regex(/^(?:TS[1-9]\d{0,7}|BUNDLE_ERROR|SCHEMA_INVALID)$/),
    message: diagnosticText(320),
  }).strict()).min(1).max(8),
}).strict().refine(({ kind, diagnostics }) =>
  diagnostics.every(item => (item.code === "BUNDLE_ERROR") === (kind === "esbuild") &&
    (item.code === "SCHEMA_INVALID") === (kind === "schema")));
// Completion is the public cloud wire shape. The isolated repair envelope
// below additionally supports structured schema diagnostics.
export type BuildDiagnosticDetail = Diagnostic;

export const BuildDiagnosticsEnvelopeSchema = z.object({
  code: z.literal("BUILD_DIAGNOSTICS"),
  jobId: PlayIdSchema,
  manifestDigest: PlayDigestSchema,
  toolchainDigest: PlayDigestSchema,
  detail: BuildDiagnosticDetailSchema,
}).strict().refine(value => Buffer.byteLength(JSON.stringify(value)) <= 4096);
export type BuildDiagnosticsEnvelope = z.infer<typeof BuildDiagnosticsEnvelopeSchema>;

// The supervisor completion API only accepts TS and bundle error codes.
// Keep the exact schema code in the isolated envelope and repair checkpoint.
function completionDetail(detail: BuildDiagnosticsEnvelope["detail"]): BuildDiagnosticDetail {
  if (detail.kind !== "schema") return { ...detail, kind: detail.kind };
  return { kind: "bundle", diagnostics: detail.diagnostics.map(item => ({
    ...item, code: "BUNDLE_ERROR", message: "SCHEMA_INVALID " + item.message,
  })) };
}

export class BuildDiagnosticsError extends Error {
  constructor(readonly envelope: BuildDiagnosticsEnvelope) {
    super("BUILD_DIAGNOSTICS");
  }
  get detail() { return completionDetail(this.envelope.detail); }
}

export class RepairExhausted extends Error {
  readonly detail: BuildDiagnosticDetail;
  constructor(failure: BuildDiagnosticsEnvelope["detail"]) {
    super("REPAIR_EXHAUSTED");
    this.detail = completionDetail(failure);
  }
}

export interface BuildDiagnostic {
  readonly code: BuildDiagnosticCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly oomKilled?: boolean;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
  readonly issues?: readonly ValidationIssue[];
}

export type BuildEngineId = "phaser-2d" | "three-3d";
export type BuildReceiptKind = "preview" | "official";
export type SemanticCheckState = "pending" | "passed" | "failed";
export type PlayTransferTier = "fast" | "enhanced" | "heavy";

export interface BuildReceiptIdentity {
  readonly buildId: string;
  readonly projectId: string;
  readonly revision: number;
  readonly jobId: string;
  readonly engine: BuildEngineId;
  readonly sourceManifestDigest: string;
  readonly compilerDigest: string;
  readonly dependencyLock: string;
  readonly runtimeVersion: string;
  readonly overlayDigest: string;
  readonly publishConfigDigest: string;
  readonly policyVersion: string;
}

/**
 * Fast native esbuild preview receipt. Always explicitly marked
 * `kind: "preview"`, `official: false`, and `semanticCheck: "pending"` so it
 * can never impersonate a verified official build.
 */
export interface PreviewBuildReceipt extends BuildReceiptIdentity {
  readonly kind: "preview";
  readonly official: false;
  readonly semanticCheck: "pending";
  readonly status: "sealed";
  readonly artifactDigest: string;
  readonly artifactDigestLabel: string;
  readonly outDir: string;
  readonly playManifest?: PlayManifest;
  readonly playManifestDigest?: string;
  readonly transferTier?: PlayTransferTier;
  readonly durationMs: number;
  readonly bundleDurationMs?: number;
  readonly warnings: readonly string[];
  readonly issuedAt: string;
}

export type RemountReason = "artifact_digest_changed" | "semantic_check_failed";

/**
 * Official build verification receipt emitted after full TypeScript semantic
 * check, dependency lock check, and sealed official rebuild.
 */
export interface OfficialBuildReceipt extends BuildReceiptIdentity {
  readonly kind: "official";
  readonly official: true;
  readonly studioBuildKind: "formal";
  readonly semanticCheck: "passed" | "failed";
  readonly status: "verified" | "rejected";
  readonly artifactDigest: string | null;
  readonly artifactDigestLabel?: string;
  readonly outDir?: string;
  readonly previewBuildId?: string;
  readonly previewArtifactDigest?: string;
  readonly remountRequired: boolean;
  readonly remountReason?: RemountReason;
  readonly playManifest?: PlayManifest;
  readonly playManifestDigest?: string;
  readonly transferTier?: PlayTransferTier;
  readonly diagnostics: readonly BuildDiagnostic[];
  readonly durationMs: number;
  readonly bundleDurationMs?: number;
  readonly warnings: readonly string[];
  readonly issuedAt: string;
}

export type BuildReceipt = PreviewBuildReceipt | OfficialBuildReceipt;

export type BuildTaskOutcome<T extends BuildReceipt> =
  | { readonly ok: true; readonly status: "completed"; readonly receipt: T }
  | {
      readonly ok: false;
      readonly status: "superseded";
      readonly supersededByBuildId: string;
      readonly supersededByRevision: number;
      readonly diagnostic: BuildDiagnostic;
    }
  | {
      readonly ok: false;
      readonly status: "failed" | "cancelled";
      readonly diagnostic: BuildDiagnostic;
      readonly receipt?: OfficialBuildReceipt;
    };

export interface BuildSubmission {
  readonly buildId: string;
  readonly projectId: string;
  readonly revision: number;
  readonly jobId: string;
  readonly engine: BuildEngineId;
  readonly toolchainDigest: string;
  readonly sourceManifestDigest: string;
  readonly compilerDigest: string;
  readonly dependencyLock: string;
  readonly runtimeVersion: string;
  readonly overlayDigest: string;
  readonly publishConfigDigest: string;
  readonly policyVersion: string;
  readonly inputDir: string;
  readonly outDir: string;
  readonly officialOutDir?: string;
  readonly tmpDir?: string;
  readonly releaseId?: string;
  readonly previewMinify?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface PreviewSubmissionHandle {
  readonly buildId: string;
  readonly projectId: string;
  readonly revision: number;
  /** Resolves as soon as the fast native esbuild preview bundle finishes (or is superseded/fails). */
  readonly preview: Promise<BuildTaskOutcome<PreviewBuildReceipt>>;
  /**
   * Resolves when the follow-up asynchronous TypeScript semantic check + dependency lock +
   * full official rebuild settles on the same single-slot heavy queue.
   */
  readonly officialVerification: Promise<BuildTaskOutcome<OfficialBuildReceipt>>;
}

export interface SchedulerSnapshot {
  readonly activeCount: number;
  readonly peakConcurrency: number;
  readonly queuedOfficialCount: number;
  readonly queuedVerifyCount: number;
  readonly queuedPreviewCount: number;
  readonly completedCount: number;
  readonly failedCount: number;
  readonly oomCount: number;
  readonly coalescedCount: number;
  readonly remountRequiredCount: number;
}

export function isOfficialBuildReceipt(receipt: BuildReceipt): receipt is OfficialBuildReceipt {
  return receipt.kind === "official" && receipt.official === true;
}

export function assertOfficialBuildReceipt(receipt: BuildReceipt): OfficialBuildReceipt {
  if (!isOfficialBuildReceipt(receipt) || receipt.status !== "verified" || receipt.semanticCheck !== "passed") {
    throw new Error(
      `Receipt "${receipt.buildId}" is not a verified official build (kind=${receipt.kind}, semanticCheck=${receipt.semanticCheck}, status=${receipt.status})`,
    );
  }
  return receipt;
}

/**
 * Reconciles a fast preview artifact digest against the official rebuild digest
 * and semantic verification outcome to determine whether preview & device
 * evidence must remount to the sealed official artifact.
 */
export function reconcilePreviewAndOfficialDigest(params: {
  readonly previewArtifactDigest?: string;
  readonly officialArtifactDigest: string | null;
  readonly semanticCheckPassed: boolean;
}): { readonly remountRequired: boolean; readonly remountReason?: RemountReason } {
  if (!params.semanticCheckPassed) {
    return {
      remountRequired: params.previewArtifactDigest !== undefined,
      ...(params.previewArtifactDigest !== undefined ? { remountReason: "semantic_check_failed" as const } : {}),
    };
  }
  if (
    params.previewArtifactDigest !== undefined &&
    params.officialArtifactDigest !== null &&
    params.previewArtifactDigest !== params.officialArtifactDigest
  ) {
    return {
      remountRequired: true,
      remountReason: "artifact_digest_changed",
    };
  }
  return { remountRequired: false };
}

/**
 * Converts a runner PreviewBuildReceipt or OfficialBuildReceipt into the frozen
 * `@pressmake/cloud-contract` StudioBuild wire record.
 */
export function toStudioBuildRecord(receipt: BuildReceipt): StudioBuild {
  if (!receipt.artifactDigest) {
    throw new Error(`Cannot serialize StudioBuild record without a sealed artifactDigest (buildId=${receipt.buildId})`);
  }
  return StudioBuildSchema.parse({
    buildId: PlayIdSchema.parse(receipt.buildId),
    projectId: PlayIdSchema.parse(receipt.projectId),
    revision: receipt.revision,
    sourceManifestDigest: PlayDigestSchema.parse(receipt.sourceManifestDigest),
    compilerDigest: PlayDigestSchema.parse(receipt.compilerDigest),
    dependencyLock: PlayDigestSchema.parse(receipt.dependencyLock),
    runtimeVersion: receipt.runtimeVersion,
    overlayDigest: PlayDigestSchema.parse(receipt.overlayDigest),
    publishConfigDigest: PlayDigestSchema.parse(receipt.publishConfigDigest),
    policyVersion: receipt.policyVersion,
    artifactDigest: PlayDigestSchema.parse(receipt.artifactDigest),
    kind: receipt.kind === "preview" ? "preview" : "formal",
    status: receipt.kind === "preview" ? "sealed" : receipt.status,
  });
}

/** Validates an emitted PlayManifest strictly against the frozen cloud-contract schema. */
export function validateEmittedPlayManifest(manifest: unknown): PlayManifest {
  return PlayManifestSchema.parse(manifest);
}
