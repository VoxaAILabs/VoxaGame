import type { CheckResult, RuleCheck, SourceManifest, StudioJob, StudioProject, StudioRevision } from "@pressmake/cloud-contract";
import type { PreviewMoment, StudioModelChoice, StudioStart } from "@pressmake/protocol/studio";
import type { CloudRouter, MediaInput, Operation, Provider, TextResult } from "./router.js";
import type { BaseProject, Change, SourceAccess, SourcePolicy } from "./vfs.js";
import type { Decision, PlaytestTarget, Review } from "./quality.js";
import type { Media, TuningPatch } from "./tools.js";
import type { CurrentSource, ReadRange } from "./current-observations.js";

export interface RoutePolicy {
  choice: StudioModelChoice;
  billingUnit: string;
  budget: number;
}
export interface AuthorPolicy {
  text: RoutePolicy;
  media: Partial<Record<Media["kind"], RoutePolicy>>;
  permittedProviders: Provider[];
  allowExternalAssets: boolean;
  mediaLicense?: string;
  source: SourcePolicy;
  toolchainDigest: string;
}
export type Origin =
  | { kind: "blank" }
  | { kind: "template"; templateId: string; templateVersion: string }
  | { kind: "remix"; releaseId: string; expectedManifestDigest: string; editableDigest?: string; authorized: boolean };

export type Submission =
  | { kind: "text"; operation: Operation }
  | { kind: "media"; operation: Operation; input: MediaInput };
export type Phase =
  | { stage: "editing" }
  | { stage: "submitted" | "pending_reconciliation"; submission: Submission }
  | { stage: "reply"; reply: TextResult; turn?: number }
  | { stage: "waiting_media"; operation: Operation; input: MediaInput; externalJobId: string }
  | { stage: "waiting_decision"; question: string }
  | { stage: "building"; target: PlaytestTarget }
  | { stage: "waiting_playtest"; target: PlaytestTarget; artifactDigest: string }
  | { stage: "done"; decision: Decision; bestRevisionId: number | null };

export interface Checkpoint {
  version: 1;
  // Absent on legacy requests whose original prompt must still be reproducible.
  projectionVersion?: 1;
  projectionLimit?: number;
  identity: string;
  priorEditsDigest?: string;
  baseProject?: BaseProject;
  step: number;
  policyDigest?: string;
  deferredMedia?: number;
  stagedAssets?: { path: string; digest: string; operationId: string; license: string | null }[];
  preview?: { revision: number; sourceManifestDigest: string };
  malformedTurns?: number;
  repeatedReads?: number;
  toolErrors?: number;
  repairCycles?: number;
  repairTextTurns?: number;
  failedManifest?: string;
  lastDiagnosticHash?: string;
  manifest: SourceManifest;
  history: { tool: string; result: unknown; turn?: number; path?: string; offset?: number; query?: string;
    range?: ReadRange; current?: CurrentSource }[];
  decisions: string[];
  phase: Phase;
}

export type Resume =
  | { kind: "decision"; answer: string }
  | { kind: "unknown"; operationId: string; externalJobId: string }
  | { kind: "review"; review?: Review }
  | { kind: "media"; externalJobId: string; operationId: string; digest: string; bytes: number;
      usage: number; triangles?: number; rigged?: boolean; clips?: Record<string, string> }
  | { kind: "reconciled"; operationId: string; requestDigest: string;
      result: "not_executed" | TextResult | { externalJobId: string } };

export interface AuthorLease {
  job: StudioJob;
  project: StudioProject;
  start: StudioStart;
  priorEdits?: (string | {question: string; answer: string})[];
  deviceChecks?: CheckResult[];
  ruleChecks?: RuleCheck[];
  edit?: { moment?: PreviewMoment; commandId: string; prompt: string; modelChoice?: StudioModelChoice };
  // Approved scaffold, template snapshot or independent authorized fork.
  origin: Origin;
  source: SourceManifest;
  sourceManifestDigest: string;
  policy: AuthorPolicy;
  checkpoint?: Checkpoint;
  resume?: Resume;
  scene?: unknown;
  signal: AbortSignal;
}

export interface Fence {
  jobId: string;
  projectId: string;
  userId: string;
  baseRevision: number;
  leaseOwner: string;
  generation: number;
  expectedCheckpoint: string | null;
}
export interface Commit {
  checkpoint: Checkpoint;
  checkpointDigest: string;
  status: "running" | "waiting" | "succeeded";
  change?: Change;
  // Only a submission commit authorizes spending. The control plane reserves
  // once per logical operation and stores its binding across all generations.
  reserve?: Operation;
  settle?: { operation: Operation; usage: number; receiptDigest: string };
  seal?: StudioRevision;
  // Compare best with expectedBest and retain the previous mounted draft.
  adopt?: { expectedBest: number | null; revision: number };
}
export interface AuthorControl {
  claim(signal: AbortSignal): Promise<AuthorLease | null>;
  // Return only the current lease. The scheduler renews it during long streams.
  current(fence: Fence, signal: AbortSignal): Promise<StudioJob>;
  access(fence: Fence): SourceAccess;
  // Apply only on the exact mounted parent. Deduplicate by the fenced reply
  // checkpoint. A disconnected viewer can still load the persisted revision.
  preview(fence: Fence, patch: TuningPatch, signal: AbortSignal): Promise<"applied" | "unmounted">;
  // Atomic conditional write of staged CAS roots, operations, previews and
  // events. Recheck tenant, writer, generation, expiry, cancellation, parent,
  // expectedCheckpoint and catalog authority at commit. False fences the runner.
  commit(fence: Fence, update: Commit, signal: AbortSignal): Promise<boolean>;
}
export type ComposeContext = (input: {
  brief: string; priorEdits?: NonNullable<AuthorLease["priorEdits"]>; edit: string | null; engine: SourceManifest["engine"]; locks: string[];
  skeleton?: string; remix?: boolean; hasDesignFile?: boolean; mediaLicense?: string; decisions?: {question: string; answer: string}[];
  mediaPolicy: AuthorPolicy["media"]; phase: "create" | "edit" | "repair"; capabilities: Provider[];
}) => { system: string; context?: unknown; includesBrief?: boolean; directionPatches?: boolean; sourceOnly?: boolean; policyDigest: string; availableMedia?: readonly string[] };

export interface AuthorRuntime {
  composeContext?: ComposeContext;
  stagePreview?(manifestDigest: string): Promise<number | null>;
  control: AuthorControl;
  router: CloudRouter;
  signal: AbortSignal;
  now?: () => Date;
}
