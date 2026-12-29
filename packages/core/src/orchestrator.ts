import { formatDesignConstraintsPromptBlock } from "./authoring/constraints.js";
import { boundGameplayContrast, summarizeGameplayRule } from "@pressmake/protocol";
export { formatDesignConstraintsPromptBlock } from "./authoring/constraints.js";
import { AuthorDraft } from "./author-draft.js";
import { requiresExperienceProbe, formatExperienceProbeSchemaHint } from "@pressmake/protocol";
import { formatProjectDiagnostic } from "./validation-diagnostics.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  creationMediaPolicy, projectMediaPolicy, blockedMediaKinds as blockedKinds,
  CreationTimer, hasPlayableCheckpointEvidence, type PlayableCheckpoint, type CodingRunResult,
  DesignConstraintsSchema,
  GameConfigSchema,
  GameplayModeSchema,
  PlaytestEvidenceSchema,
  TurnCommandSchema,
  buildBoundThreeLookSpec,
  canonicalJson,
  evaluatePromotionGate,
  formatPlaytestFailureDiagnosisZh,
  resolveVisualDeliveryStatus,
  resolveVisualGateMode,
  reviewManifestForEvidence,
  type AiRepairFeedback,
  type BrowserDependencyDiscovery,
  type BuiltArtifact,
  type CodingSkill,
  type CodingSession,
  type DesignConstraints,
  type EngineAdapter,
  type FailedCandidateBaseline,
  type FailedPlaytestDiagnosis,
  FailedPlaytestFrameSchema, type FailedPlaytestFrame,
  type GeneratedTurnImage,
  type PersistedEditableDocument,
  type PlaytestEvidence,
  type PlaytestProfile,
  type ProjectMeta,
  type ResolvedVerificationTrack,
  type RevisionRecord,
  type RuntimeEvent,
  type SessionSnapshot,
  type TurnCommand,
  type TurnEffortMode,
  type TurnVerificationTrack,
  type UserPromptImageAttachment,
  type ViewportId,
  type WorkspaceEditConflict,
} from "@pressmake/protocol";
import { sha256Hex, verifyBuiltArtifactOnDisk } from "@pressmake/protocol/node";
import { probeImageBytes } from "./image-probe.js";
import { projectDependencyGuidance } from "./project-dependencies.js";
import { adoptCandidateIntoSlot } from "./assets.js";
import { hasCandidateProgress } from "./candidate-recovery.js";
import { createVisibleChatTurn } from "./chat-history.js";
import {
  LedgerConflictError,
  LocalLedger,
  type AuthorWrite,
  PromotionGateError,
  buildPlaytestProfileWithDesignProbes,
  canReuseParentEvidenceForDesignProbes,
  computeProjectPolicyHash,
  computeVisualReviewManifestHashes,
} from "./ledger.js";
import { isProcessAlive, withExclusiveWorkspaceLock } from "./lock.js";
import { SandboxViolationError, assertNoSymlinkPath, createRestrictedWorkspaceOps, isOutsideRoot } from "./sandbox.js";
import { LocalCasStore, listChangedSourceEntries } from "./store.js";
import { HistoryCapacityError } from "./recovery-files.js";
import { separateRecoveryLinks } from "./recovery-links.js";
import type { OrchestratorCompilationProvider } from "./compilation-provider.js";
import { classifyTurnTrack } from "./track-classifier.js";
import {
  buildRepairPrompt,
  buildResumeInterruptedPrompt,
  buildResumeRepairPrompt,
  buildSystemPrompt,
  buildUserPrompt,
  resolvePromptToolSurface,
  type BuildSystemPromptOptions,
  type PromptToolSurface,
  type PromptTurnKind,
} from "./prompt-budget.js";

export { buildPlaytestProfileWithDesignProbes, canReuseParentEvidenceForDesignProbes } from "./ledger.js";
export {
  buildSystemPrompt,
  resolvePromptToolSurface,
  type BuildSystemPromptOptions,
  type PromptToolSurface,
  type PromptTurnKind,
} from "./prompt-budget.js";

export class LockedRuleViolationError extends Error {
  readonly code = "LOCKED_RULE_VIOLATION" as const;
  readonly violatedRuleIds: readonly string[];
  constructor(message: string, violatedRuleIds: readonly string[] = [], readonly canAuthorize = false,
      readonly gameplayRuleChange?: { from: string; to: string }) {
    super(message);
    this.name = "LockedRuleViolationError";
    this.violatedRuleIds = violatedRuleIds;
  }
}

class DesignConstraintsValidationError extends PromotionGateError {}

export class WorkspaceEditConflictError extends Error {
  readonly code = "MANUAL_EDIT_CONFLICT";

  constructor(message: string, readonly workspaceConflict: WorkspaceEditConflict, cause?: unknown) {
    super(`MANUAL_EDIT_CONFLICT: ${message}`, { cause });
    this.name = "WorkspaceEditConflictError";
  }
}

class StaleFailureCandidateError extends Error {
  readonly code = "STALE_FAILURE_CANDIDATE";

  constructor(message = "The failed candidate no longer matches the active project baseline. Retry from the current version.") {
    super(message);
  }
}

const NON_USER_ABORT_CODES = new Set([
  "TIME_BUDGET_EXHAUSTED",
  "COST_BUDGET_EXHAUSTED",
  "BUDGET_EXHAUSTED",
  "TURN_TIMEOUT",
]);

function extractStructuredAbortReason(signal?: AbortSignal): { code: string; message: string } | null {
  if (!signal?.aborted) return null;
  const reason = signal.reason;
  if (!reason || typeof reason !== "object") return null;
  const code =
    "code" in reason && typeof (reason as { code?: unknown }).code === "string"
      ? (reason as { code: string }).code
      : undefined;
  const message =
    reason instanceof Error
      ? reason.message
      : "message" in reason && typeof (reason as { message?: unknown }).message === "string"
        ? (reason as { message: string }).message
        : undefined;
  if (code && NON_USER_ABORT_CODES.has(code)) {
    return {
      code,
      message:
        message?.trim() ||
        (code === "COST_BUDGET_EXHAUSTED"
          ? "Cost budget reached"
          : code === "TIME_BUDGET_EXHAUSTED"
            ? "Time budget reached"
            : code === "TURN_TIMEOUT"
              ? "Turn timed out"
              : "Creation budget exhausted"),
    };
  }
  if (message && /creation deadline exceeded|time budget reached|wall[- ]?clock budget/i.test(message)) {
    return { code: "TIME_BUDGET_EXHAUSTED", message: message.trim() };
  }
  if (message && /cost budget reached|cost budget exceeded/i.test(message)) {
    return { code: "COST_BUDGET_EXHAUSTED", message: message.trim() };
  }
  if (message && /creation budget exhausted|budget[_ ]?exhausted/i.test(message)) {
    return { code: "BUDGET_EXHAUSTED", message: message.trim() };
  }
  return null;
}

function assertNotAborted(signal?: AbortSignal, phase = "before commit"): void {
  if (!signal?.aborted) return;
  const structured = extractStructuredAbortReason(signal);
  if (structured) {
    const err = new Error(structured.message);
    (err as { code?: string }).code = structured.code;
    throw err;
  }
  const err = new Error(`Turn cancelled ${phase}`);
  err.name = "AbortError";
  (err as { code?: string }).code = "TURN_CANCELLED";
  throw err;
}

/**
 * Ensures a committed revision's built artifact exists and verifies intact on disk.
 * If an older cold revision's cached `artifacts/<digest>` directory was pruned by CAS GC while its
 * immutable `sourceRev` remains intact, deterministically rebuilds & re-seals it from `sourceRev`
 * strictly binding `expectedArtifactDigestHex` to the committed digest!
 */
export async function ensureSealedArtifactForRevision(params: {
  store: LocalCasStore;
  engine: EngineAdapter;
  revision: RevisionRecord;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ manifest: BuiltArtifact["manifest"]; filesDir: string }> {
  const { store, engine, revision, signal } = params;
  if (await store.hasCachedArtifact(revision.artifactDigestHex)) {
    try {
      const verified = await store.verifySealedArtifact(revision.artifactDigestHex);
      return { manifest: verified.manifest, filesDir: verified.filesDir };
    } catch {
      // Artifact file(s) may be corrupted while content-addressed blobs remain intact: self-heal atomically!
      // If manifest or backing blobs are also corrupted/missing, fail closed so corruption is surfaced!
      const healed = await store.repairSealedArtifactFromBlobs(revision.artifactDigestHex);
      return { manifest: healed.manifest, filesDir: healed.filesDir };
    }
  }
  // Metadata revisions keep the source that originally produced their verified artifact.
  const artifactSourceRev = revision.artifactSourceRev ?? revision.sourceRev;
  await store.verifySealedSource(artifactSourceRev);
  const staging = await store.createIsolatedStagingFromSourceRev(artifactSourceRev);
  try {
    const built = await engine.build(staging.stagingWorkspace, staging.stagingOutDir, {
      timeoutMs: params.timeoutMs ?? 60_000,
      ...(signal ? { signal } : {}),
    });
    const sealed = await store.sealBuiltOutput({
      rawOutDir: built.outDir,
      engineId: built.manifest.engineId,
      entry: built.manifest.entry,
      servingProfile: built.manifest.servingProfile,
      durationMs: built.durationMs,
      warnings: built.warnings,
      expectedArtifactDigestHex: revision.artifactDigestHex,
    });
    return { manifest: sealed.manifest, filesDir: sealed.outDir };
  } finally {
    await staging.cleanup();
  }
}

export interface PlaytestExecutor {
  probeBoot?(params: Omit<Parameters<PlaytestExecutor["run"]>[0], "fastSmoke">):
    Promise<import("@pressmake/protocol").BootObservation>;
  readonly suiteVersion: string;
  run(params: {
    artifact: BuiltArtifact;
    profile: PlaytestProfile;
    seed: number;
    startSceneId: string;
    evidenceOutputDir: string;
    /** Optional base dir for storing portable relative POSIX frame paths in PlaytestEvidence. */
    evidenceBaseDir?: string;
    experienceReviewRequest?: import("@pressmake/protocol").ExperienceReviewRequest;
    /** When true, runs fast single-viewport smoke boot/render verification for authorized fast_tweak turns. */
    fastSmoke?: boolean;
    turnToken?: string;
    signal?: AbortSignal;
  }): Promise<PlaytestEvidence>;
}

// The fallback may be serialized as a failed-playtest card. Its limit is
// measured in data URL characters, including the prefix and base64 padding.
const PNG_PREFIX = "data:image/png;base64,";
const MAX_REPAIR_SCREENSHOT_BYTES = Math.floor((FailedPlaytestFrameSchema.shape.dataUrl.maxLength! - PNG_PREFIX.length) / 4) * 3;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function readSafeEvidencePng(
  raw: string,
  evidenceOutDir: string,
  root: string,
  evidenceBaseDir: string | undefined,
  seen: Set<string>,
): Promise<{ name: string; dataUrl: string } | null> {
  const paths = path.isAbsolute(raw)
    ? [raw]
    : [path.resolve(evidenceOutDir, raw), ...(evidenceBaseDir ? [path.resolve(evidenceBaseDir, raw)] : [])];
  for (const candidate of paths) {
    try {
      const relative = path.relative(evidenceOutDir, candidate);
      const canonicalRelative = path.relative(root, candidate);
      if (isOutsideRoot(relative) && isOutsideRoot(canonicalRelative)) continue;
      await assertNoSymlinkPath(candidate, { leaf: "file" });
      const checked = await realpath(candidate);
      const fromRoot = path.relative(root, checked);
      if (!fromRoot || isOutsideRoot(fromRoot) || seen.has(checked)) continue;
      seen.add(checked);
      const st = await lstat(checked);
      if (!st.isFile() || st.size <= 16 || st.size > MAX_REPAIR_SCREENSHOT_BYTES) continue;
      const handle = await open(
        checked, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
      );
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino || opened.size !== st.size) continue;
        const bytes = Buffer.alloc(st.size + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        if (offset === st.size && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
          const png = bytes.subarray(0, offset);
          // Reject corrupt chunks and trailing data before forwarding the original bytes.
          probeImageBytes(png, { stillOnly: true, maxBytes: MAX_REPAIR_SCREENSHOT_BYTES });
          return {
            name: path.basename(checked),
            dataUrl: PNG_PREFIX + png.toString("base64"),
          };
        }
      } finally {
        await handle.close();
      }
    } catch {
      // Evidence can be absent or unreadable without blocking repair.
    }
  }
  return null;
}

/** Reads up to four representative bounded PNGs from this playtest's own evidence directory. */
export async function readPlaytestScreenshotDataUrls(
  evidence: PlaytestEvidence,
  evidenceOutDir: string,
  evidenceBaseDir?: string,
  maxFrames = 4,
): Promise<string[]> {
  const frames = await readPlaytestFailedFrames(evidence, evidenceOutDir, evidenceBaseDir);
  return frames.slice(0, Math.max(0, maxFrames)).map(frame => frame.dataUrl);
}

/**
 * Reads up to four bounded PNG frames from this playtest's own evidence directory for
 * failure diagnosis UI & targeted resume-repair, prioritizing at least one desktop frame
 * and one mobile frame whenever available.
 */
export async function readPlaytestFailedFrames(
  evidence: PlaytestEvidence,
  evidenceOutDir: string,
  evidenceBaseDir?: string,
): Promise<FailedPlaytestFrame[]> {
  let root: string;
  try {
    await assertNoSymlinkPath(evidenceOutDir, { leaf: "directory" });
    root = await realpath(evidenceOutDir);
  } catch {
    return [];
  }

  const assertionViewport = new Map<string, ViewportId>();
  for (const a of evidence.assertions) {
    if (a.screenshotPath && !assertionViewport.has(a.screenshotPath)) {
      assertionViewport.set(a.screenshotPath, a.viewportId);
    }
  }
  const inferViewport = (rawPath: string): ViewportId | undefined => {
    const mapped = assertionViewport.get(rawPath);
    if (mapped) return mapped;
    const lower = path.basename(rawPath).toLowerCase();
    if (lower.includes("mobile")) return "mobile";
    if (lower.includes("desktop")) return "desktop";
    return undefined;
  };

  interface FrameCandidate {
    raw: string;
    viewportId?: ViewportId;
    failed: boolean;
  }
  const candidates: FrameCandidate[] = [];
  const seenRaw = new Set<string>();
  const pushCandidate = (raw: string | undefined, failed: boolean, explicitViewport?: ViewportId) => {
    if (!raw || seenRaw.has(raw)) return;
    seenRaw.add(raw);
    const viewportId = explicitViewport ?? inferViewport(raw);
    candidates.push({
      raw,
      ...(viewportId ? { viewportId } : {}),
      failed,
    });
  };

  for (const a of evidence.assertions) {
    if (!a.passed && a.screenshotPath) pushCandidate(a.screenshotPath, true, a.viewportId);
  }
  for (const phase of evidence.experienceProbe ? ["before-input", "action", "playing"] : ["playing", "action"]) {
    for (const vp of ["desktop", "mobile"] as const) {
      const match = evidence.contactSheetPaths.find(file => path.basename(file).endsWith(vp + "-" + phase + ".png"));
      pushCandidate(match, false, vp);
    }
  }
  for (const a of evidence.assertions) {
    if (a.passed && a.screenshotPath) pushCandidate(a.screenshotPath, false, a.viewportId);
  }
  for (const framePath of evidence.contactSheetPaths ?? []) {
    pushCandidate(framePath, false);
  }

  const result: FailedPlaytestFrame[] = [];
  const usedRaw = new Set<string>();
  const seenReal = new Set<string>();

  const tryPick = async (predicate: (c: FrameCandidate) => boolean): Promise<boolean> => {
    for (const c of candidates) {
      if (usedRaw.has(c.raw) || !predicate(c)) continue;
      usedRaw.add(c.raw);
      const read = await readSafeEvidencePng(c.raw, evidenceOutDir, root, evidenceBaseDir, seenReal);
      if (read) {
        result.push({
          name: read.name,
          ...(c.viewportId ? { viewportId: c.viewportId } : {}),
          dataUrl: read.dataUrl,
        });
        return true;
      }
    }
    return false;
  };

  const viewports = ["desktop", "mobile"] as const;
  for (const vp of viewports) await tryPick(c => c.failed && c.viewportId === vp);
  for (const vp of viewports) {
    if (!result.some(frame => frame.viewportId === vp)) await tryPick(c => c.viewportId === vp);
  }
  // Fill remaining slots (up to 4) prioritizing failed assertions, then remaining frames.
  while (result.length < 4) {
    if (await tryPick((c) => c.failed)) continue;
    if (await tryPick(() => true)) continue;
    break;
  }

  return result;
}

export interface TurnExecutionResult {
  attemptId: string;
  committed: boolean;
  replayed?: boolean;
  /** Identity issued by the successful SQLite publication, before any asynchronous file work. */
  publication?: { baseSourceRev: string; baseCasVersion: number; casVersion: number; workerEpoch: number };
  revision?: RevisionRecord;
  artifact?: BuiltArtifact;
  evidence?: PlaytestEvidence;
  keptRevision: number | null;
  /** True when SQLite commit succeeded but post-commit workspace sync failed and remains pending self-heal. */
  workspaceSyncPending?: boolean;
  workspaceSyncSuperseded?: boolean;
  workspaceBackupDir?: string;
  /** Exact synchronous SQLite commit duration in milliseconds (measured for warm rollback SLA). */
  sqlCommitMs?: number;
  /** Locked rule IDs that require the creator's approval. */
  violatedRuleIds?: string[];
  gameplayRuleChange?: { from: string; to: string };
  lockedRuleCandidate?: FailedCandidateBaseline & { candidateSourceRev: string };
  /** Sealed CAS candidate snapshot preserved when an agent turn was cancelled or interrupted mid-run. */
  resumableCandidate?: FailedCandidateBaseline & { candidateSourceRev: string };
  /** Number of in-turn automatic AI self-repair rounds executed before settling. */
  repairAttempts?: number;
  /** Final concise assistant reply text for agent turns. */
  assistantMessage?: string;
  /** Images produced natively during the turn (e.g., Codex built-in imageGeneration). */
  generatedImages?: GeneratedTurnImage[];
  /** Aggregated token & cost metrics for this turn (including any in-turn repair rounds). */
  usage?: {
    provider: string;
    modelId: string;
    inputTokens: number;
    cachedInputTokens?: number;
    contextInputTokens?: number;
    outputTokens: number;
    costUsd: number;
  };
  /** True when the final promotion gate reused a cryptographically matching in-turn candidate playtest bundle. */
  reusedCandidatePlaytest?: boolean;
  /** Resolved dual-track verification mode executed for this turn (`fast_tweak` | `full_gate`). */
  verificationTrack?: ResolvedVerificationTrack;
  /** True when this build passed fast smoke verification and still recommends a full ship check before Share/Publish. */
  needsFullShipCheck?: boolean;
  /** Structured Chinese failure diagnosis + desktop/mobile screenshots + failed candidate CAS snapshot ref. */
  failedDiagnosis?: FailedPlaytestDiagnosis;
  workspaceConflict?: WorkspaceEditConflict;
  errorCode?: string;
  errorMessage?: string;
}

interface AuthorSession {
  projectId: string;
  sessionId: string;
  signal: AbortSignal;
  current: () => boolean;
  onLease?: (writer: AuthorWrite) => void;
  /** Only a host-reviewed continuation may replace its own frozen baseline. */
  workingHeadAttemptId?: string;
  onPlayable?: (checkpoint: PlayableCheckpoint, artifact: BuiltArtifact, evidence: PlaytestEvidence) => Promise<CodingRunResult | undefined>;
}

// Keep the live grant on the host side of provider, worker and chat adapters.
const authorScope = new AsyncLocalStorage<AuthorSession>();
export function withAuthorSession<T>(session: AuthorSession, execute: () => Promise<T>): Promise<T> {
  return authorScope.run(session, execute);
}

export interface TurnOrchestratorDeps {
  project: ProjectMeta;
  workspaceDir: string;
  ledger: LocalLedger;
  store: LocalCasStore;
  engine: EngineAdapter & Partial<BrowserDependencyDiscovery>;
  session: CodingSession;
  /** Pass the verified loop and choices to the host separately from the executor's IPC payload. */
  playtest: Omit<PlaytestExecutor, "run"> & {
    /** Only a host-bound, explicitly preserved flat transition can supply a
     * loss key. Neither the notice nor untrusted observations grant a repair. */
    compareEdit?(previous: RevisionRecord, evidence: PlaytestEvidence, sourceRev: string,
      artifactDigestHex: string): {
        verdict: "preserved" | "outcome_lost" | "different_outcome" | "unverified";
        detail: string; notice?: string; lossKey?: string;
      } | undefined;
    run(params: Parameters<PlaytestExecutor["run"]>[0],
      design?: Pick<DesignConstraints, "coreLoop" | "keyChoices" | "experienceProbe" | "gameplayRule" | "playDirection" | "actionProbes">): Promise<PlaytestEvidence>;
  };
  /** Optional shared compilation receipt provider injected by the host (replaces separate validate+build). */
  compilationProvider?: OrchestratorCompilationProvider;
  /** Optional external staging root outside `.pressmake/` and `/tmp` for single-materialize zero-double-copy turns. */
  externalStagingBaseDir?: string;
  /** A recovery-only orchestrator leaves policy registration to the project opener. */
  deferPolicyRegistration?: boolean;
  buildTimeoutMs?: number;
  onPhaseHook?: (
    phase: "after_agent" | "after_disk_flush" | "after_sql_commit" | "after_commit",
  ) => Promise<void> | void;
}

export interface ExecuteTurnOptions {
  /** A full in-turn check can bind a rule before a first revision exists. */
  gameplayGuard?: (candidate: DesignConstraints | undefined) => void;
  /** Host-only exact user turn, never a model instruction or repair diagnostic. */
  gameplayRuleEdit?: string;
  /** Host-only notification for a retained interactive candidate. */
  registerDraftPreview?: (notify: (source?: string) => void) => () => void;
  /** Initial creator submission on a newly initialized original project. */
  originalRequest?: string;
  /** Explicit app-layer authorization allowing specific locked rule IDs to be modified/removed. */
  authorizedRuleChangeIds?: readonly string[];
  /** Set only for a creator's project-instructions save. */
  allowCustomInstructionsChange?: boolean;
  /** Set only for a creator's Art Style Bible save. */
  allowArtDirectionChange?: boolean;
  skills?: readonly CodingSkill[];
  /** Optional extra system prompt blocks (e.g. explicitly invoked $skill bodies). */
  extraSystemPromptBlocks?: readonly string[];
  /** Optional live stage screenshot data URL passed to multimodal / Codex coding agents. */
  stageScreenshotDataUrl?: string;
  /** Optional creator-pasted/dropped reference images & annotated screenshots. */
  userAttachments?: readonly UserPromptImageAttachment[];
  /** Optional sealed CAS sourceRev from a previous failed candidate for targeted resume-repair (never commits unverified drafts). */
  resumeFromCandidateSourceRev?: string;
  resumeCandidateBaseline?: FailedCandidateBaseline;
  /** Structured failure diagnosis carried into round-0 prompt when resuming from a failed candidate. */
  resumeFailureContext?: {
    stage?: "validation" | "build" | "playtest";
    summary: string;
    details: string[];
    screenshotDataUrls?: string[];
  };
  /** Maximum automatic in-turn AI self-repair rounds on validation/build/playtest failure (default 0). */
  maxAiRepairRounds?: number;
  approvedPlanContext?: string;
  recordVisibleChat?: boolean;
  visibleUserPrompt?: string;
  signal?: AbortSignal;
  /** Check the active workspace before staging and again under the promotion lock. */
  verifyActiveWorkspace?: (baselineSourceRev: string) => Promise<void>;
  /** The captured live source when publishing explicitly adopted workspace edits. */
  expectedLiveSourceRev?: string;
  /** Trusted host edit of design-constraints.json only. The sealed source diff is checked before reuse. */
  metadataOnly?: boolean;
  /** Host-only inverse of a reviewed turn, applied in the private staging directory. */
  restoreTurn?: (workspaceDir: string, signal: AbortSignal) => Promise<void>;
  /** Optional per-turn effort mode (`auto` | `fast` | `deep`). */
  effortMode?: TurnEffortMode;
  /** Optional verification track override (`auto` | `fast_tweak` | `full_gate`). Overrides `command.verificationTrack`. */
  verificationTrack?: TurnVerificationTrack;
  /** Active host tool catalog surface (`unified` | `legacy`) used to align system prompt tool instructions. */
  toolSurface?: PromptToolSurface;
  /** Optional in-turn verified playtest evidence reuse hook (strictly bound to artifactDigestHex, profile, seed, sceneId & suiteVersion). */
  tryReuseVerifiedEvidence?: (params: {
    artifactDigestHex: string;
    profile: PlaytestProfile;
    seed: number;
    startSceneId: string;
    testSuiteVersion: string;
    evidenceOutDir: string;
    evidenceBaseDir: string;
    fastSmoke?: boolean;
    signal?: AbortSignal;
  }) => Promise<PlaytestEvidence | null>;
  /** Check operation-specific requirements on the verified, sealed build before playtesting it. */
  verifyCandidateArtifact?: (artifact: BuiltArtifact, sourceRev: string) => void;
  applyReadyDirectorArtwork?: (workspaceDir: string) => Promise<void>;
}

/**
 * Engine-agnostic Turn Orchestrator enforcing Press Make's core invariants:
 * 1) Strict project ownership check, DB-bound PlaytestPolicy, exclusive write lease,
 *    idempotent replay, monotonic CAS, and workerEpoch fencing
 * 2) Per-attempt isolated working copy (`attemptWork`): live `workspaceDir` is NEVER mutated
 *    during edits or failure recovery — fenced old workers CANNOT overwrite newer commits!
 * 3) Single sealed `sourceRev` snapshot used for locked-rule verification, `engine.validate`,
 *    `engine.build`, attempt build binding, and `commitVerifiedRevision`!
 * 4) Lease-protected live workspace sync (`assertActiveLease` -> `restoreSource` -> `completeWorkspaceSync`)
 *    and unified process-restart recovery (`recoverAfterProcessRestart`)!
 */
export interface FullShipVerificationResult {
  revision: RevisionRecord;
  promotable: boolean;
  evidence: PlaytestEvidence;
  reasons: string[];
  alreadyFullVerified?: boolean;
  failedDiagnosis?: FailedPlaytestDiagnosis;
}

interface FullShipVerificationOptions {
  revision?: number;
  seed?: number;
  startSceneId?: string;
  skipIfAlreadyVerified?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: RuntimeEvent) => void;
}

export class TurnOrchestrator {
  private readonly buildTimeoutMs: number;

  constructor(private readonly deps: TurnOrchestratorDeps) {
    this.buildTimeoutMs = deps.buildTimeoutMs ?? 120_000;
    if (!deps.deferPolicyRegistration) this.ensureProjectPolicyRegistered();
  }

  private ensureProjectPolicyRegistered(): void {
    const existing = this.deps.ledger.getProject(this.deps.project.projectId);
    if (!existing) return;
    const storedPolicy = this.deps.ledger.getProjectPolicy(this.deps.project.projectId);
    const baseProfile = this.deps.engine.playtestProfile(this.deps.project);
    const profile: PlaytestProfile =
      storedPolicy?.profile.visualGateMode !== undefined && baseProfile.visualGateMode === undefined
        ? { ...baseProfile, visualGateMode: storedPolicy.profile.visualGateMode }
        : baseProfile;
    this.deps.ledger.registerProjectPolicy(
      this.deps.project.projectId,
      profile,
      this.deps.playtest.suiteVersion,
    );
  }

  /**
   * Unified cold-start / crash recovery entry for CLI & Desktop processes:
   * - Checks OS-level liveness of `active_owner_pid` before taking over!
   * - NEVER hijacks a still-alive worker unless `forceTakeover: true` is explicitly requested
   * - Acquires OS-level `withExclusiveWorkspaceLock` before fencing/reconciling live `workspaceDir`
   */
  async recoverAfterProcessRestart(opts?: {
    forceTakeover?: boolean;
    preserveDisplacedWorkspace?: boolean;
  }): Promise<{ fencedDeadWorker: boolean; reconciled: boolean; workspaceBackupDir?: string }> {
    return withExclusiveWorkspaceLock(this.deps.store.locksDir, this.deps.workspaceDir, async () => {
      const sync = this.deps.ledger.getProjectSyncState(this.deps.project.projectId);
      if (!sync) return { fencedDeadWorker: false, reconciled: false };
      let fencedDeadWorker = false;
      if (sync.activeAttemptId !== null) {
        const ownerAlive =
          sync.activeOwnerPid !== null && isProcessAlive(sync.activeOwnerPid);
        if (ownerAlive && !opts?.forceTakeover) {
          // Live worker still owns this project — do NOT hijack it!
          return { fencedDeadWorker: false, reconciled: false };
        }
        this.deps.ledger.bumpWorkerEpoch(this.deps.project.projectId);
        fencedDeadWorker = true;
      }
      let workspaceBackupDir: string | undefined;
      const reconciled = await this.reconcileWorkspaceLocked((backupDir) => { workspaceBackupDir = backupDir; });
      return { fencedDeadWorker, reconciled, ...(workspaceBackupDir ? { workspaceBackupDir } : {}) };
    });
  }

  /**
   * Aligns live workspace & CodingSession to SQLite's authoritative pointer under the
   * cross-process exclusive workspace lock.
   */
  async reconcileWorkspaceWithLedger(): Promise<boolean> {
    const quick = this.deps.ledger.getProjectSyncState(this.deps.project.projectId);
    if (
      !quick ||
      quick.activeAttemptId !== null ||
      (quick.pendingSyncSourceRev === null && quick.syncedCasVersion >= quick.casVersion)
    ) {
      return false;
    }
    return withExclusiveWorkspaceLock(this.deps.store.locksDir, this.deps.workspaceDir, () =>
      this.reconcileWorkspaceLocked(),
    );
  }

  private async reconcileWorkspaceLocked(onWorkspaceBackup?: (backupDir: string) => void): Promise<boolean> {
    const sync = this.deps.ledger.getProjectSyncState(this.deps.project.projectId);
    if (!sync) return false;
    if (sync.activeAttemptId !== null) return false;

    const needsSync =
      sync.pendingSyncSourceRev !== null || sync.syncedCasVersion < sync.casVersion;
    if (!needsSync) return false;

    // A matching digest alone cannot detect an interrupted hard-link install.
    // If detaching fails the ledger must remain pending for the next opener.
    await separateRecoveryLinks(this.deps.workspaceDir);
    let targetSourceRev: string | null = sync.pendingSyncSourceRev;
    let targetSnapshot: SessionSnapshot | null = null;

    if (sync.previewRev !== null) {
      const rev = this.deps.ledger.getRevision(this.deps.project.projectId, sync.previewRev);
      if (rev) {
        targetSourceRev = rev.sourceRev;
      }
      targetSnapshot = this.deps.ledger.getSessionSnapshot(
        this.deps.project.projectId,
        sync.previewRev,
      );
    } else {
      targetSourceRev = targetSourceRev ?? sync.baselineSourceRev;
      targetSnapshot = sync.baselineSessionSnapshot;
    }

    if (targetSourceRev) {
      // Crash recovery can see external edits or a partial restore. Keep the displaced files
      // even when the original baseline can no longer be inferred from the ledger.
      const { store, workspaceDir } = this.deps;
      const liveSourceRev = await store.computeSourceDigest(workspaceDir);
      if (liveSourceRev === targetSourceRev) {
        await store.verifySealedSource(targetSourceRev);
      } else {
        const backupDir = await store.restoreSource(targetSourceRev, workspaceDir, {
          retainBackup: true,
          beforeApply: async () => {
            if (await store.computeSourceDigest(workspaceDir) !== liveSourceRev) {
              throw new WorkspaceEditConflictError("Workspace changed during recovery. External edits were preserved.", {
                reason: "changed", changedFiles: [], changedFileCount: 0,
              });
            }
          },
        });
        if (backupDir) onWorkspaceBackup?.(backupDir);
        if (await store.computeSourceDigest(workspaceDir) !== targetSourceRev) {
          throw new LedgerConflictError(`Workspace changed during recovery. Sync remains pending.${backupDir ? " Displaced files: " + backupDir : ""}`);
        }
      }
    }
    if (targetSnapshot) {
      await this.deps.session.restore(targetSnapshot);
    }
    this.deps.ledger.markWorkspaceSynced(this.deps.project.projectId, sync.casVersion);
    return true;
  }

  async execute(
    rawCommand: TurnCommand,
    onEvent?: (event: RuntimeEvent) => void,
    options?: ExecuteTurnOptions,
  ): Promise<TurnExecutionResult> {
    const acceptedAt = Date.now();
    const command = TurnCommandSchema.parse(rawCommand);
    if (command.projectId !== this.deps.project.projectId) {
      throw new LedgerConflictError(
        `Command projectId "${command.projectId}" does not match orchestrator project "${this.deps.project.projectId}"`,
      );
    }

    this.ensureProjectPolicyRegistered();
    const verifyActiveWorkspace = options?.verifyActiveWorkspace;
    if (!verifyActiveWorkspace) await this.reconcileWorkspaceWithLedger();

    // Fail before a new attempt can hide the interrupted one or invoke a model.
    if (verifyActiveWorkspace && options?.resumeCandidateBaseline && options.resumeFromCandidateSourceRev) {
      const sync = this.deps.ledger.getProjectSyncState(command.projectId);
      const base = sync?.previewRev ? this.deps.ledger.getRevision(command.projectId, sync.previewRev)?.sourceRev
        : sync?.baselineSourceRev;
      if (base && base === options.resumeCandidateBaseline.baseSourceRev) await verifyActiveWorkspace(base);
    }

    // Event listener errors must NEVER abort execution or leak a DB lease!
    const safeEmit = (ev: RuntimeEvent) => {
      try {
        onEvent?.(ev);
      } catch {
        // Listener errors isolated from transactional engine
      }
    };

    const attemptId = randomUUID();
    let begin: ReturnType<LocalLedger["beginOrReplayAttempt"]>;
    try {
      begin = this.deps.ledger.beginOrReplayAttempt(command, attemptId,
        options?.resumeFromCandidateSourceRev ? options.resumeCandidateBaseline?.attemptId : undefined);
    } catch (err) {
      if (options?.resumeFromCandidateSourceRev && err instanceof LedgerConflictError) {
        const current = this.deps.ledger.getProjectSyncState(command.projectId);
        if (current && ((current.previewRev ?? 0) !== command.expectedRevision ||
            current.casVersion !== command.expectedCasVersion ||
            (options.resumeCandidateBaseline && this.deps.ledger.hasNewerAuthor(command.projectId, options.resumeCandidateBaseline.attemptId)))) {
          const stale = new StaleFailureCandidateError();
          return {
            attemptId, committed: false, keptRevision: current.previewRev,
            errorCode: stale.code, errorMessage: stale.message,
          };
        }
      }
      throw err;
    }

    if (begin.replayed) {
      const existing = begin.attempt;
      const current = this.deps.ledger.getProjectSyncState(command.projectId);
      const committed = existing.status === "committed";
      const superseded = committed && current && (current.casVersion !== existing.baseCasVersion + 1 ||
        current.workerEpoch !== existing.workerEpoch);
      return {
        attemptId: existing.attemptId,
        committed,
        replayed: true,
        ...(begin.revision ? { revision: begin.revision } : {}),
        ...(begin.revision?.verificationTrack ? { verificationTrack: begin.revision.verificationTrack } : {}),
        ...(begin.revision?.needsFullShipCheck !== undefined
          ? { needsFullShipCheck: begin.revision.needsFullShipCheck }
          : {}),
        ...(committed && current && (current.pendingSyncSourceRev || current.syncedCasVersion < current.casVersion)
          ? { workspaceSyncPending: true } : {}),
        ...(superseded ? { workspaceSyncSuperseded: true } : {}),
        keptRevision: current?.previewRev ?? null,
        ...(existing.errorCode ? { errorCode: existing.errorCode } : {}),
        ...(existing.errorMessage ? { errorMessage: existing.errorMessage } : {}),
      };
    }

    const attempt = begin.attempt;
    const priorRev =
      attempt.baseRevision > 0
        ? this.deps.ledger.getRevision(command.projectId, attempt.baseRevision)
        : null;
    const priorSnapshot =
      attempt.baseRevision > 0
        ? this.deps.ledger.getSessionSnapshot(command.projectId, attempt.baseRevision)
        : null;

    const author = authorScope.getStore();
    let writer: AuthorWrite | undefined;
    let timer = new CreationTimer();
    let reportRound = 0;
    let reportSource: string | undefined;
    let reportEvidence: PlaytestEvidence | undefined;
    const saveReport = () => {
      try {
        this.deps.ledger.recordCreationReport(command.projectId, attemptId, reportRound, timer.summary, reportSource, reportEvidence);
      } catch { /* Metrics cannot determine publication. */ }
    };
    let baselineSnapshot: SessionSnapshot | null = priorSnapshot;
    let attemptWork:
      | { stagingWorkspace: string; stagingOutDir: string; privateTmpDir: string; cleanup: () => Promise<void> }
      | null = null;

    const commitState: Pick<TurnExecutionResult, "revision" | "publication"> = {};
    let workspaceBackupDir: string | undefined;
    let committedArtifact: BuiltArtifact | undefined;
    let committedEvidence: PlaytestEvidence | undefined;
    let committedSummary = `${command.kind} update`;
    let sqlCommitMs: number | undefined;
    let repairAttempts = 0;
    let reusedCandidatePlaytest = false;
    let resolvedTrack: ResolvedVerificationTrack | undefined;
    let resolvedNeedsFullShipCheck: boolean | undefined;
    let assistantMessage: string | undefined;
    const generatedImages: GeneratedTurnImage[] = [];
    let turnUsage: TurnExecutionResult["usage"] | undefined;
    let failedDiagnosis: FailedPlaytestDiagnosis | undefined;
    let lockedRuleCandidate: TurnExecutionResult["lockedRuleCandidate"];
    let turnBaselineSourceRev = priorRev?.sourceRev ?? null;
    let failureBaselineRef: FailedCandidateBaseline | undefined;
    let attemptWorkDirForResume: string | null = null;
    let preAgentWorkspaceRev: string | null = null;
    let agentStarted = false;
    let agentStopped = false;
    let resumeSourceRevRef: string | undefined;

    const progressFromDiagnosis = () => {
      const candidate = failedDiagnosis?.candidateSourceRev;
      return failureBaselineRef && hasCandidateProgress(failureBaselineRef.baseSourceRev, candidate)
        ? { ...failureBaselineRef, candidateSourceRev: candidate } : undefined;
    };
    const sealPartialCandidateIfChanged = async (): Promise<
      (FailedCandidateBaseline & { candidateSourceRev: string }) | undefined
    > => {
      if (!agentStarted || !agentStopped || !attemptWorkDirForResume || !turnBaselineSourceRev || !failureBaselineRef) {
        return undefined;
      }
      const sealAc = new AbortController();
      const sealTimer = setTimeout(() => sealAc.abort(), 15_000);
      sealTimer.unref?.();
      try {
        const snap = await this.deps.store.snapshotSource(attemptWorkDirForResume, sealAc.signal);
        if (!snap.sourceRev || snap.sourceRev === turnBaselineSourceRev) {
          return undefined;
        }
        if (!resumeSourceRevRef && preAgentWorkspaceRev && snap.sourceRev === preAgentWorkspaceRev) {
          return undefined;
        }
        return { ...failureBaselineRef, candidateSourceRev: snap.sourceRev };
      } catch {
        return undefined;
      } finally {
        clearTimeout(sealTimer);
      }
    };

    try {
      if (author && (author.projectId !== command.projectId || author.signal !== options?.signal)) {
        throw new LedgerConflictError("Mismatched author session");
      }
      writer = this.deps.ledger.bindAuthor({
        projectId: command.projectId, sessionId: author?.sessionId ?? command.commandId, attemptId,
        workerEpoch: command.workerEpoch, baseRevision: attempt.baseRevision, casVersion: attempt.baseCasVersion,
      }, () => !options?.signal?.aborted && (author?.current() ?? true),
      author && (command.kind === "create" || command.kind === "edit") ? {
        originalRequest: options?.originalRequest ?? options?.visibleUserPrompt ?? command.prompt,
        ...(options?.approvedPlanContext ? { approvedPlan: options.approvedPlanContext } : {}),
      } : undefined);
      author?.onLease?.(writer);
      timer.summary.queueMs = Math.max(0, Date.now() - acceptedAt);
      // Preserve initial scaffold & empty session baseline inside lease-protected try block!
      if (attempt.baseRevision === 0) {
        const syncBefore = this.deps.ledger.getProjectSyncState(command.projectId);
        if (syncBefore?.baselineSourceRev && syncBefore.baselineSessionSnapshot) {
          turnBaselineSourceRev = syncBefore.baselineSourceRev;
          baselineSnapshot = syncBefore.baselineSessionSnapshot;
        } else {
          const sess = await this.deps.session.exportSnapshot();
          turnBaselineSourceRev = await withExclusiveWorkspaceLock(this.deps.store.locksDir, this.deps.workspaceDir, async () => {
            const snap = await this.deps.store.snapshotSource(this.deps.workspaceDir);
            this.deps.ledger.assertActiveLease(command.projectId, attemptId, command.workerEpoch);
            this.deps.ledger.setProjectBaseline(command.projectId, snap.sourceRev, sess);
            return this.deps.ledger.getProjectSyncState(command.projectId)!.baselineSourceRev;
          });
          baselineSnapshot = sess;
        }
      }

      const baselineSourceRev = turnBaselineSourceRev;
      if (!baselineSourceRev) {
        throw new Error(`Missing baseline sourceRev for revision v${attempt.baseRevision}`);
      }
      const resumeSourceRev = options?.resumeFromCandidateSourceRev;
      const approvingLockedRules = Boolean(resumeSourceRev && options?.authorizedRuleChangeIds?.length);
      if (resumeSourceRev) {
        const requested = options?.resumeCandidateBaseline;
        const failed = requested && this.deps.ledger.getFailedCandidate(command.projectId, requested.attemptId, resumeSourceRev);
        if (!requested || !failed || !hasCandidateProgress(baselineSourceRev, resumeSourceRev) || failed.candidateSourceRev !== resumeSourceRev ||
            failed.baseSourceRev !== requested.baseSourceRev || failed.baseSourceRev !== baselineSourceRev ||
            failed.baseRevision !== requested.baseRevision || failed.baseRevision !== attempt.baseRevision ||
            failed.baseCasVersion !== requested.baseCasVersion || failed.baseCasVersion !== attempt.baseCasVersion ||
            (approvingLockedRules && failed.errorCode !== "LOCKED_RULE_VIOLATION")) {
          throw new StaleFailureCandidateError();
        }
        try {
          await this.deps.store.verifySealedSource(resumeSourceRev);
        } catch {
          throw new StaleFailureCandidateError("The failed candidate snapshot is missing or pruned. Retry from the current version.");
        }
      }
      await verifyActiveWorkspace?.(baselineSourceRev);
      assertNotAborted(options?.signal, "before staging");

      const failureBaseline: FailedCandidateBaseline = {
        attemptId,
        baseRevision: attempt.baseRevision,
        baseCasVersion: attempt.baseCasVersion,
        baseSourceRev: baselineSourceRev,
      };
      if (resumeSourceRev && author && !approvingLockedRules) {
        // Retain a newly accepted resume even if this attempt dies before its first edit.
        this.deps.ledger.recordPrivateDraft(writer, baselineSourceRev, resumeSourceRev);
      }
      failureBaselineRef = failureBaseline;
      resumeSourceRevRef = resumeSourceRev;
      safeEmit({
        type: "turn_started",
        commandId: command.commandId,
        attemptId,
        baseRevision: attempt.baseRevision,
        timestamp: new Date().toISOString(),
      });

      // Prepare the replacement first for guarded turns, then check and commit at the apply boundary.
      const promoteWorkspace = async (
        sourceRev: string,
        commit: () => { nextCasVersion: number; rollbackSnapshot?: SessionSnapshot },
        designConstraintsOnly = false,
      ) => {
        let committed: ReturnType<typeof commit> | undefined;
        let admission: Awaited<ReturnType<LocalCasStore["admitWorkspaceHistory"]>> | undefined;
        const assertLease = () => this.deps.ledger.assertActiveLease(command.projectId, attemptId, command.workerEpoch);
        const verifyBase = verifyActiveWorkspace ?? (async (expected: string) => {
          if (await this.deps.store.computeSourceDigest(this.deps.workspaceDir, options?.signal) !== expected) {
            throw new LedgerConflictError("Workspace source changed before publishing the verified version");
          }
        });
        const assertPublicationBase = async () => {
          assertLease();
          await verifyBase(baselineSourceRev);
          assertLease();
        };
        // A CLI-style publisher may be taken over after SQL has set pending_sync.
        // Publish under the draft lock, then reacquire and recheck ownership and
        // source before applying files. A fenced publisher cannot apply its copy.
        if (!verifyActiveWorkspace) {
          await withExclusiveWorkspaceLock(this.deps.store.locksDir, this.deps.workspaceDir, async () => {
            assertLease();
            admission = await this.deps.store.admitWorkspaceHistory(this.deps.workspaceDir, baselineSourceRev, sourceRev);
            await assertPublicationBase();
            committed = commit();
          });
          await this.deps.onPhaseHook?.("after_sql_commit");
        }
        await withExclusiveWorkspaceLock(this.deps.store.locksDir, this.deps.workspaceDir, async () => {
          assertLease();
          try {
            workspaceBackupDir = await this.deps.store.restoreSource(sourceRev, this.deps.workspaceDir, {
              expectedDisplacedSourceRev: options?.expectedLiveSourceRev ?? baselineSourceRev,
              ...(admission ? { admission } : {}),
              ...(options?.expectedLiveSourceRev ? { publishedSourceRev: baselineSourceRev } : {}),
              ...(designConstraintsOnly ? { designConstraintsOnly: true } : {}),
              beforeApply: async () => {
                await assertPublicationBase();
                if (!committed) {
                  committed = commit();
                  await this.deps.onPhaseHook?.("after_sql_commit");
                  if (options?.expectedLiveSourceRev &&
                      await this.deps.store.computeSourceDigest(this.deps.workspaceDir) !== options.expectedLiveSourceRev) {
                    throw new LedgerConflictError("Workspace changed after SQL publication; external edits remain in place");
                  }
                }
              },
            });
          } catch (err) {
            // A symlink or special file can invalidate the move plan before beforeApply runs.
            if (verifyActiveWorkspace && !commitState.revision && err instanceof SandboxViolationError) {
              await verifyActiveWorkspace(baselineSourceRev);
            }
            throw err;
          }
          if (!committed) throw new Error("Verified revision was not committed");
          if (await this.deps.store.computeSourceDigest(this.deps.workspaceDir) !== sourceRev) {
            throw new LedgerConflictError("Workspace changed during materialization. Sync remains pending.");
          }
          if (committed.rollbackSnapshot) await this.deps.session.restore(committed.rollbackSnapshot);
          this.deps.ledger.completeWorkspaceSync({
            projectId: command.projectId,
            attemptId,
            expectedWorkerEpoch: command.workerEpoch,
            expectedCasVersion: committed.nextCasVersion,
          });
        });
      };

      // Rollback reuses the verified revision and its artifact without creating a new revision.
      if (command.kind === "rollback") {
        const targetPreview = this.deps.ledger.getRevision(
          command.projectId,
          command.rollbackTargetRevision,
        );
        if (!targetPreview) {
          throw new Error(`Target revision v${command.rollbackTargetRevision} not found`);
        }
        // Verify sealed source & ensure sealed artifact exists (rebuilding deterministically if cold-pruned!)
        await this.deps.store.verifySealedSource(targetPreview.sourceRev);
        await this.deps.store.preflightRollback(this.deps.workspaceDir, baselineSourceRev, targetPreview.sourceRev);
        await ensureSealedArtifactForRevision({
          store: this.deps.store,
          engine: this.deps.engine,
          revision: targetPreview,
          ...(options?.signal ? { signal: options.signal } : {}),
        });

        await promoteWorkspace(targetPreview.sourceRev, () => {
          assertNotAborted(options?.signal, "before rollback commit");
          const sqlT0 = performance.now();
          const rolled = this.deps.ledger.rollbackPreviewPointer({
            writer: writer!,
            projectId: command.projectId,
            attemptId,
            commandId: command.commandId,
            targetRevision: command.rollbackTargetRevision,
            expectedRevision: command.expectedRevision,
            expectedCasVersion: command.expectedCasVersion,
            expectedWorkerEpoch: command.workerEpoch,
          });
          sqlCommitMs = Math.round((performance.now() - sqlT0) * 100) / 100;
          commitState.revision = rolled.target;
          commitState.publication = { baseSourceRev: baselineSourceRev, baseCasVersion: attempt.baseCasVersion,
            casVersion: rolled.pointers.casVersion, workerEpoch: command.workerEpoch };
          committedSummary = `Rolled back to v${rolled.target.revision}`;
          return { nextCasVersion: rolled.pointers.casVersion, rollbackSnapshot: rolled.snapshot };
        });
      } else {
        const metadataEdit = options?.metadataOnly && verifyActiveWorkspace && command.kind === "edit" &&
          !resumeSourceRev && !options.verifyCandidateArtifact;
        // P0-1 & M3.3: Materialize candidate ONCE via CoW/streaming (externally outside `.pressmake/` when configured)!
        attemptWork = await this.deps.store.createIsolatedStagingFromSourceRev(
          resumeSourceRev ?? baselineSourceRev,
          this.deps.externalStagingBaseDir
            ? { externalBaseDir: this.deps.externalStagingBaseDir }
            : undefined,
        );
        const workDir = attemptWork.stagingWorkspace;
        attemptWorkDirForResume = workDir;
        if (!metadataEdit) await this.deps.engine.prepareCandidateWorkspace?.(workDir);

        const baselineConstraints = await readDesignConstraintsFromSourceRev(
          this.deps.store,
          baselineSourceRev,
        );

        let preAgentHostMutated = false;
        const { engineId, skeletonId, lookPreset, worldTheme, sceneAuditPolicy } = this.deps.project;
        if (command.kind === "create" && options?.originalRequest && !resumeSourceRev &&
            engineId === "three-3d" && skeletonId === "blank" && lookPreset) {
          const lookPath = path.join(workDir, "src", "look-spec.json");
          const legacyStarterLook = `${JSON.stringify(buildBoundThreeLookSpec(), null, 2)}\n`;
          const decoupledStarterLook = `${JSON.stringify(buildBoundThreeLookSpec({ strictLegacyLookLock: false }), null, 2)}\n`;
          const file = await lstat(lookPath).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return undefined;
          });
          // Refresh only the untouched scaffold, inside the candidate owned by this attempt's lease.
          const currentLookText = file?.isFile() &&
            (file.size === Buffer.byteLength(legacyStarterLook) || file.size === Buffer.byteLength(decoupledStarterLook))
            ? await readFile(lookPath, "utf8")
            : undefined;
          if (currentLookText === legacyStarterLook || currentLookText === decoupledStarterLook) {
            const look = buildBoundThreeLookSpec({
              prompt: baselineConstraints?.creatorRequest ?? options.originalRequest,
              lookPreset,
              strictLegacyLookLock: false,
              ...(worldTheme ? { worldTheme } : {}),
              ...(sceneAuditPolicy ? { sceneAuditPolicy } : {}),
            });
            await writeFile(lookPath, `${JSON.stringify(look, null, 2)}\n`, "utf8");
            preAgentHostMutated = true;
          }
        }

        if ((options?.originalRequest || (command.kind === "create" && resumeSourceRev)) &&
            baselineConstraints && !baselineConstraints.creatorRequest) {
          const resumed = resumeSourceRev ? await readDesignConstraintsFromSourceRev(this.deps.store, resumeSourceRev) : null;
          const creatorRequest = resumed?.creatorRequest ?? options?.originalRequest;
          if (creatorRequest?.trim()) {
            baselineConstraints.creatorRequest = creatorRequest;
            if (!resumed?.creatorRequest) {
              const design = { ...(resumed ?? baselineConstraints), creatorRequest };
              await writeFile(path.join(workDir, "design-constraints.json"), JSON.stringify(design, null, 2) + "\n");
              preAgentHostMutated = true;
            }
          }
        }
        preAgentWorkspaceRev = preAgentHostMutated
          ? (await this.deps.store.snapshotSource(workDir, options?.signal)).sourceRev
          : (resumeSourceRev ?? baselineSourceRev);

        const nextRevision = this.deps.ledger.getNextRevision(command.projectId);
        let summary = `${command.kind} update`;
        let nextSessionSnapshot: SessionSnapshot;

        const maxAiRepairRounds =
          !approvingLockedRules && (command.kind === "create" || command.kind === "edit")
            ? Math.max(0, Math.min(3, Math.trunc(options?.maxAiRepairRounds ?? 0)))
            : 0;
        let repairFeedback: AiRepairFeedback | undefined;
        let sourceRev!: string;
        let sealedArtifact!: BuiltArtifact;
        let evidence!: PlaytestEvidence;
        let reuseParentEvidence = false;
        const policy = this.deps.ledger.getProjectPolicy(command.projectId)!;
        const profile: PlaytestProfile = { ...policy.profile, gameplayMode: policy.profile.gameplayMode ?? "action" };
        const seed = command.abScenario?.seed ?? profile.defaultSeed;
        const startSceneId = command.abScenario?.sceneId ?? profile.defaultSceneId;
        const currentPolicyHash = computeProjectPolicyHash(policy);
        const drift =
          priorRev !== null
            ? this.deps.ledger.getFastTrackDriftStatus(
                command.projectId,
                priorRev.revision,
                currentPolicyHash,
              )
            : {
                hasVerifiedAncestor: false,
                lastFullRevision: null,
                lastFullSourceRev: null,
                consecutiveFastTweaks: 0,
              };
        const parentPassedFullGate = priorRev !== null && drift.hasVerifiedAncestor;
        const lastFullConstraints =
          drift.lastFullSourceRev && drift.lastFullSourceRev !== baselineSourceRev
            ? await readDesignConstraintsFromSourceRev(this.deps.store, drift.lastFullSourceRev)
            : baselineConstraints;
        const baselinePlaytestMode = await readPlaytestModeFromSourceRev(this.deps.store, baselineSourceRev);
        const requestedTrack = options?.verificationTrack ?? command.verificationTrack;
        const classificationPrompt =
          command.kind === "create" || command.kind === "edit"
            ? command.prompt
            : command.kind === "tune_apply"
              ? "apply tuning patch"
              : "adopt asset swap";
        const bindCandidate = () => this.deps.ledger.recordAttemptBuildCandidate({
          projectId: command.projectId,
          attemptId,
          expectedWorkerEpoch: command.workerEpoch,
          baseSourceRev: baselineSourceRev,
          sourceRev,
          artifactDigestHex: sealedArtifact.artifactDigestHex,
          seed,
          startSceneId,
        });

        let lastFailure: string | undefined;
        const stalled = (failure: string) => {
          const fingerprint = sha256Hex(canonicalJson([sourceRev, failure]));
          const repeated = lastFailure === fingerprint;
          lastFailure = fingerprint;
          return repeated;
        };
        const gameplayGuard = options?.gameplayGuard ?? createGameplayGuard(baselineConstraints);
        for (let round = 0; ; round++) {
          if (round) {
            saveReport();
            timer = new CreationTimer();
            reportRound = round;
            reportSource = undefined;
            reportEvidence = undefined;
          }
          if (options?.restoreTurn) {
            if (command.kind !== "edit" || !baselineSnapshot || !options.signal || !options.verifyActiveWorkspace ||
                !options.verifyCandidateArtifact || requestedTrack !== "full_gate" || maxAiRepairRounds ||
                resumeSourceRev || options.recordVisibleChat || options.tryReuseVerifiedEvidence) {
              throw new Error("Invalid local turn restoration");
            }
            await options.restoreTurn(workDir, options.signal);
            summary = command.prompt;
            nextSessionSnapshot = baselineSnapshot;
          } else if (approvingLockedRules && round === 0) {
            summary = "Approved changes to locked rules";
            nextSessionSnapshot = baselineSnapshot ?? (await this.deps.session.exportSnapshot());
          } else if (command.kind === "tune_apply") {
            if (Object.keys(command.tuningPatch).length > 0) {
              await applyTuningPatch(workDir, command.tuningPatch);
            }
            if (command.editableDocument) {
              await applyEditableDocument(workDir, command.editableDocument);
            }
            const tuneParts = Object.entries(command.tuningPatch).map(([k, v]) => `${k}=${String(v)}`);
            if (command.editableDocument) {
              tuneParts.push(`editable-document(${command.editableDocument.entities.length})`);
            }
            summary = `Apply tuning: ${tuneParts.join(", ")}`;
            nextSessionSnapshot = baselineSnapshot ?? (await this.deps.session.exportSnapshot());
          } else if (command.kind === "adopt_asset") {
            const cand = this.deps.ledger.getAssetCandidate(command.adoptAsset.candidateId);
            if (!cand) {
              throw new Error(`Candidate not found: ${command.adoptAsset.candidateId}`);
            }
            await this.deps.engine.verifyRasterSlotConsumer?.(command.adoptAsset.slotId,
              createRestrictedWorkspaceOps(workDir, { maxFileBytes: 16 * 1024 * 1024 }).readText, true);
            const adopted = await adoptCandidateIntoSlot({
              projectId: command.projectId,
              workspaceDir: workDir,
              slotId: command.adoptAsset.slotId,
              candidate: cand,
            });
            summary = `Adopt asset ${adopted.adoptedHash.slice(0, 8)} into slot ${adopted.slotId}`;
            nextSessionSnapshot = baselineSnapshot ?? (await this.deps.session.exportSnapshot());
          } else {
            if (round === 0) {
              summary = command.prompt.slice(0, 120);
            }
            const constraintsContext = baselineConstraints
              ? formatDesignConstraintsPromptBlock(baselineConstraints)
              : "";
            const initialResumeFeedback: AiRepairFeedback | undefined =
              round === 0 && options?.resumeFailureContext
                ? {
                    round: 1,
                    stage: options.resumeFailureContext.stage ?? "playtest",
                    summary: options.resumeFailureContext.summary,
                    details: options.resumeFailureContext.details,
                    ...(options.resumeFailureContext.screenshotDataUrls?.length
                      ? { screenshotDataUrls: options.resumeFailureContext.screenshotDataUrls.slice(0, 4) }
                      : {}),
                  }
                : undefined;
            const activeRepairFeedback = repairFeedback ?? initialResumeFeedback;
            const turnKind: PromptTurnKind = activeRepairFeedback
              ? "repair"
              : command.kind === "edit"
                ? "edit"
                : "create";
            const creatorRequests = [baselineConstraints?.creatorRequest, options?.visibleUserPrompt ?? options?.originalRequest ?? command.prompt]
              .filter((request): request is string => Boolean(request));
            const prior = projectMediaPolicy(baselineConstraints?.creatorRequest,
              this.deps.ledger.getProject(command.projectId)?.mediaPolicy ?? this.deps.project.mediaPolicy);
            const mediaPolicy = resumeSourceRev ? prior : creationMediaPolicy(creatorRequests.at(-1) ?? "", {
              prior, origin: options?.approvedPlanContext ? "approved" : "creator",
            });
            const blockedMediaKinds = blockedKinds(mediaPolicy);
            const dependencyGuidance = await projectDependencyGuidance(this.deps.engine, workDir, options?.signal);
            const systemPrompt = buildSystemPrompt(
              this.deps.project,
              constraintsContext,
              [...(options?.extraSystemPromptBlocks ?? []), dependencyGuidance],
              {
                ...(options?.toolSurface ? { toolSurface: options.toolSurface } : {}),
                turnKind,
                mediaPolicy,
                creatorRequests,
              },
            );
            const baseUserPrompt = repairFeedback
              ? buildRepairPrompt(command, repairFeedback)
              : initialResumeFeedback
                ? buildResumeRepairPrompt(
                    command,
                    initialResumeFeedback,
                    options?.resumeFromCandidateSourceRev,
                  )
                : round === 0 && options?.resumeFromCandidateSourceRev && !approvingLockedRules
                  ? buildResumeInterruptedPrompt(command, options.resumeFromCandidateSourceRev)
                  : buildUserPrompt(command);
            const userPrompt = [
              options?.visibleUserPrompt && !baseUserPrompt.includes(options.visibleUserPrompt)
                ? `[Creator's Original Request]\n${options.visibleUserPrompt}\n\n[Supplemental draft]\n${baseUserPrompt}`
                : baseUserPrompt,
              options?.approvedPlanContext,
            ].filter(Boolean).join("\n\n");

            agentStarted = true;
            agentStopped = false;
            const modelStart = Date.now();
            const draft = author && options?.registerDraftPreview && !approvingLockedRules
              ? new AuthorDraft(this.deps.ledger, this.deps.store, writer, workDir, baselineSourceRev, preAgentWorkspaceRev, options.signal)
              : undefined;
            const unregister = draft && options?.registerDraftPreview?.(source => draft.candidate(source));
            let runResult: CodingRunResult;
            try {
              runResult = await this.deps.session.run({
                attemptId,
                command,
                workspaceDir: workDir,
                privateTmpDir: attemptWork.privateTmpDir,
                mode: "execute",
                ...(options?.effortMode ? { effortMode: options.effortMode } : {}),
                baseRevision: attempt.baseRevision,
                nextRevision,
                baseSourceRev: baselineSourceRev,
                baselineArtDirection: baselineConstraints?.artDirection ?? null,
                mediaPolicy,
                ...(blockedMediaKinds.length ? { blockedMediaKinds } : {}),
                ...(options?.skills ? { skills: options.skills } : {}),
                ...(options?.resumeFromCandidateSourceRev
                  ? { resumeFromCandidateSourceRev: options.resumeFromCandidateSourceRev }
                  : {}),
                systemPrompt,
                userPrompt,
                ...(round === 0 && !resumeSourceRev && options?.stageScreenshotDataUrl
                  ? { stageScreenshotDataUrl: options.stageScreenshotDataUrl }
                  : {}),
                ...(round === 0 && options?.userAttachments?.length
                  ? { userAttachments: [...options.userAttachments] }
                  : {}),
                ...(activeRepairFeedback ? { repairFeedback: activeRepairFeedback } : {}),
                ...(options?.signal ? { signal: options.signal } : {}),
              }, event => {
                draft?.observe(event);
                safeEmit(event);
              });
              await this.deps.session.awaitSettled(attemptId);
            } finally {
              unregister?.();
              await draft?.close();
            }
            agentStopped = true;
            if (runResult.stageReceipt?.timing) timer.include(runResult.stageReceipt.timing);
            else timer.summary.modelWaitMs += Math.max(0, Date.now() - modelStart);

            this.deps.ledger.recordCost({
              entryId: randomUUID(),
              projectId: command.projectId,
              attemptId,
              category: "llm",
              provider: runResult.provider,
              model: runResult.modelId,
              inputTokens: runResult.inputTokens,
              outputTokens: runResult.outputTokens,
              costUsd: runResult.costUsd,
              succeeded: runResult.settled && !runResult.cancelled && !runResult.errorMessage,
              createdAt: new Date().toISOString(),
            }, command.workerEpoch);

            const latestContextInputTokens =
              typeof runResult.contextInputTokens === "number" && runResult.contextInputTokens > 0
                ? runResult.contextInputTokens
                : turnUsage?.contextInputTokens;
            turnUsage = {
              provider: runResult.provider,
              modelId: runResult.modelId,
              inputTokens: (turnUsage?.inputTokens ?? 0) + runResult.inputTokens,
              ...(((turnUsage?.cachedInputTokens ?? 0) + (runResult.cachedInputTokens ?? 0)) > 0
                ? { cachedInputTokens: (turnUsage?.cachedInputTokens ?? 0) + (runResult.cachedInputTokens ?? 0) }
                : {}),
              ...(latestContextInputTokens !== undefined ? { contextInputTokens: latestContextInputTokens } : {}),
              outputTokens: (turnUsage?.outputTokens ?? 0) + runResult.outputTokens,
              costUsd: Number(((turnUsage?.costUsd ?? 0) + runResult.costUsd).toFixed(6)),
            };

            if (runResult.generatedImages?.length) {
              for (const img of runResult.generatedImages) {
                generatedImages.push(img);
                safeEmit({
                  type: "asset_generated",
                  attemptId,
                  assetId: img.id,
                  filename: img.filename,
                  mediaType: img.mediaType,
                  source: img.source,
                  ...(img.prompt ? { prompt: img.prompt } : {}),
                  timestamp: new Date().toISOString(),
                });
              }
            }

            if (runResult.cancelled) {
              const nonUserAbort = extractStructuredAbortReason(options?.signal);
              const resumableCandidate =
                (await sealPartialCandidateIfChanged()) ?? progressFromDiagnosis();
              if (baselineSnapshot) {
                await this.deps.session.restore(baselineSnapshot);
              }
              if (nonUserAbort) {
                this.deps.ledger.finishAttemptUnsuccessful({
                  projectId: command.projectId,
                  attemptId,
                  commandId: command.commandId,
                  expectedRevision: command.expectedRevision,
                  expectedCasVersion: command.expectedCasVersion,
                  expectedWorkerEpoch: command.workerEpoch,
                  status: "failed",
                  ...(resumableCandidate
                    ? {
                        failureCandidate: {
                          baseSourceRev: resumableCandidate.baseSourceRev,
                          candidateSourceRev: resumableCandidate.candidateSourceRev,
                        },
                      }
                    : {}),
                  errorCode: nonUserAbort.code,
                  errorMessage: nonUserAbort.message,
                });
                safeEmit({
                  type: "turn_failed",
                  attemptId,
                  code: nonUserAbort.code,
                  message: nonUserAbort.message,
                  keptRevision: priorRev?.revision ?? null,
                  timestamp: new Date().toISOString(),
                });
                return {
                  attemptId,
                  committed: false,
                  keptRevision: priorRev?.revision ?? null,
                  ...(resumableCandidate ? { resumableCandidate } : {}),
                  ...(repairAttempts > 0 ? { repairAttempts } : {}),
                  ...(turnUsage ? { usage: turnUsage } : {}),
                  errorCode: nonUserAbort.code,
                  errorMessage: nonUserAbort.message,
                };
              }
              this.deps.ledger.finishAttemptUnsuccessful({
                projectId: command.projectId,
                attemptId,
                commandId: command.commandId,
                expectedRevision: command.expectedRevision,
                expectedCasVersion: command.expectedCasVersion,
                expectedWorkerEpoch: command.workerEpoch,
                status: "cancelled",
                ...(resumableCandidate
                  ? {
                      failureCandidate: {
                        baseSourceRev: resumableCandidate.baseSourceRev,
                        candidateSourceRev: resumableCandidate.candidateSourceRev,
                      },
                    }
                  : {}),
                errorCode: "CANCELLED",
                errorMessage: "Turn was cancelled",
              });
              safeEmit({ type: "turn_cancelled", attemptId, timestamp: new Date().toISOString() });
              return {
                attemptId,
                committed: false,
                keptRevision: priorRev?.revision ?? null,
                ...(resumableCandidate ? { resumableCandidate } : {}),
                ...(repairAttempts > 0 ? { repairAttempts } : {}),
                ...(turnUsage ? { usage: turnUsage } : {}),
                errorCode: "CANCELLED",
                errorMessage: "Turn was cancelled",
              };
            }

            if (!runResult.settled || runResult.errorMessage) {
              throw new Error(runResult.errorMessage ?? "Agent session did not settle cleanly");
            }

            nextSessionSnapshot = runResult.snapshot;
            if (runResult.finalText.trim()) {
              assistantMessage = runResult.finalText.trim();
              summary = assistantMessage.split("\n")[0]!.slice(0, 140);
            }
            if (round === 0) {
              await this.deps.onPhaseHook?.("after_agent");
            }
          }

          // P0-3: Snapshot private working copy ONCE into immutable sealed `sourceRev`,
          // then perform constraints check, validate, AND build ALL on THAT EXACT sealed `sourceRev`!
          await options?.applyReadyDirectorArtwork?.(workDir);
          if (command.kind === "create" && !approvingLockedRules) {
            await removeUnapprovedInitialLocks(workDir, baselineConstraints, options?.authorizedRuleChangeIds);
          }
          timer.mark("writeEnd");
          sourceRev = (await this.deps.store.snapshotSource(workDir, options?.signal, {
            workspaceDir: this.deps.workspaceDir,
            expectedDisplacedSourceRev: options?.expectedLiveSourceRev ?? baselineSourceRev,
            publishedSourceRev: baselineSourceRev,
          })).sourceRev;
          timer.mark("stableSnapshot");
          reportSource = sourceRev;
          if (author && options?.registerDraftPreview && agentStarted && !approvingLockedRules &&
              sourceRev !== baselineSourceRev && sourceRev !== preAgentWorkspaceRev) {
            this.deps.ledger.recordPrivateDraft(writer, baselineSourceRev, sourceRev);
          }
          if (author?.onPlayable) {
            this.deps.ledger.recordWorkingHead(writer, sourceRev);
            const frozen = this.deps.ledger.getCreationPointers(command.projectId, attemptId).playableCheckpoint;
            if (frozen) reportSource = sourceRev = frozen.sourceRev;
          }
          let designError: string | undefined;
          const ruleEdit: RuleEdit | undefined = options?.gameplayRuleEdit && options.recordVisibleChat && command.kind === "edit" && !round &&
            ((!resumeSourceRev && author && !options.authorizedRuleChangeIds?.length) ||
              (approvingLockedRules && sourceRev === resumeSourceRev && requestedTrack === "full_gate"))
            ? { request: options.gameplayRuleEdit, baseSourceRev: baselineSourceRev, baseRevision: attempt.baseRevision,
              approving: approvingLockedRules } : undefined;
          const candidateDesign: DesignConstraints | undefined = await verifyDesignConstraintsPreserved({
            store: this.deps.store,
            sourceRev,
            baseline: baselineConstraints,
            ...(ruleEdit ? { ruleEdit } : {}),
            ...(options?.authorizedRuleChangeIds
              ? { authorizedRuleChangeIds: options.authorizedRuleChangeIds }
              : {}),
            allowCustomInstructionsChange: options?.allowCustomInstructionsChange ?? false,
            allowArtDirectionChange: options?.allowArtDirectionChange ?? false,
          }).catch((error: unknown) => {
            if (error instanceof DesignConstraintsValidationError) {
              designError = error.message;
              return undefined;
            }
            if (error instanceof LockedRuleViolationError && error.canAuthorize) {
              lockedRuleCandidate = { ...failureBaseline, candidateSourceRev: sourceRev };
            }
            throw error;
          });

          // Confirmation reuses the exact sealed proposal without an author
          // round. The persisted lock check above covers that transition.
          if (!designError && !options?.restoreTurn && !ruleEdit?.approving) gameplayGuard(candidateDesign);
          const candidateProfile = buildPlaytestProfileWithDesignProbes(profile, candidateDesign);
          const candidatePlaytestMode = await readPlaytestModeFromSourceRev(this.deps.store, sourceRev);
          const changedSourceFiles = await listChangedSourceFiles(this.deps.store, baselineSourceRev, sourceRev);
          const cumulativeChangedFiles = drift.lastFullSourceRev === baselineSourceRev
            ? changedSourceFiles
            : drift.lastFullSourceRev
              ? await listChangedSourceFiles(this.deps.store, drift.lastFullSourceRev, sourceRev)
              : undefined;
          const unchangedParentProbes = canReuseParentEvidenceForDesignProbes(candidateDesign, baselineConstraints);
          const trackDecision = classifyTurnTrack({
            ...(requestedTrack ? { requestedTrack } : metadataEdit ? { requestedTrack: "fast_tweak" } : {}),
            ...(options?.effortMode ? { effortMode: options.effortMode } : {}),
            hasPlayableParent: priorRev !== null,
            parentPassedFullGate,
            prompt: classificationPrompt,
            changedSourceFiles,
            changedGameplayMode: candidatePlaytestMode !== baselinePlaytestMode,
            changedProbes: !unchangedParentProbes || !canReuseParentEvidenceForDesignProbes(candidateDesign, lastFullConstraints) ||
              Boolean(candidateDesign && boundGameplayContrast(candidateDesign, { acceptRevision: true }) &&
                changedSourceFiles.includes("src/config.json")),
            consecutiveFastTweaks: drift.consecutiveFastTweaks,
            ...(cumulativeChangedFiles ? { cumulativeChangedFiles } : {}),
          });
          if (
            !designError && metadataEdit &&
            priorRev &&
            unchangedParentProbes
          ) {
            const parentEvidence = this.deps.ledger.getEvidence(priorRev.evidenceId);
            const parentFastSmoke = Boolean(
              parentEvidence?.verificationLevel === "boot_smoke_only" &&
                parentEvidence.smokePromotionAuthorized &&
                trackDecision.track === "fast_tweak" &&
                parentEvidence.assertions.some((a) => a.id === "fast_smoke_render" && a.screenshotSha256Hex),
            );
            if (parentEvidence && (parentEvidence.verificationLevel === "gameplay_verified" || parentFastSmoke) &&
                evaluatePromotionGate(parentEvidence, candidateProfile, {
              artifactDigestHex: priorRev.artifactDigestHex,
              testSuiteVersion: policy.expectedSuiteVersion,
              seed,
              startSceneId,
              ...(parentFastSmoke ? { allowFastTrackSmoke: true } : {}),
            }).promotable && await changesOnlyDesignConstraints(this.deps.store, baselineSourceRev, sourceRev)) {
              const verified = await this.deps.store.verifySealedArtifact(priorRev.artifactDigestHex).catch(() => null);
              if (verified?.manifest.engineId === this.deps.engine.id) {
                sealedArtifact = {
                  manifest: verified.manifest,
                  artifactDigestHex: priorRev.artifactDigestHex,
                  artifactDigestLabel: priorRev.artifactDigestLabel,
                  outDir: verified.filesDir,
                  durationMs: 0,
                  warnings: [],
                };
                evidence = parentEvidence;
                reuseParentEvidence = true;
                resolvedTrack =
                  parentEvidence.verificationTrack ??
                  (parentEvidence.verificationLevel === "boot_smoke_only" ? "fast_tweak" : "full_gate");
                resolvedNeedsFullShipCheck =
                  parentEvidence.needsFullShipCheck ??
                  (parentEvidence.verificationLevel === "boot_smoke_only");
                bindCandidate();
                break;
              }
            }
          }

          const missingProbe = requiresExperienceProbe({ originalCreate: Boolean(options?.originalRequest),
            visibleTurn: Boolean(options?.recordVisibleChat), baselineHasProbe: Boolean(baselineConstraints?.experienceProbe) }) &&
            !candidateDesign?.experienceProbe;
          if (designError || missingProbe ||
              (candidatePlaytestMode !== undefined && candidatePlaytestMode !== profile.gameplayMode)) {
            const validationError = designError ?? (missingProbe
              ? "Define design-constraints.json.experienceProbe with the player's representative action and real desktop/touch controls, then verify its result. " + formatExperienceProbeSchemaHint()
              : `Unauthorized playtestMode change in src/config.json: candidate requested "${candidatePlaytestMode}", but project policy requires "${profile.gameplayMode}"`);
            if (!stalled(validationError) && round < maxAiRepairRounds && !options?.signal?.aborted) {
              repairAttempts = round + 1;
              repairFeedback = {
                round: repairAttempts,
                stage: "validation",
                summary: validationError,
                details: [validationError],
              };
              safeEmit({
                type: "ai_repair_started",
                attemptId,
                repairAttempt: repairAttempts,
                stage: "validation",
                reason: validationError,
                timestamp: new Date().toISOString(),
              });
              continue;
            }
            if (!options?.signal?.aborted) {
              failedDiagnosis = formatPlaytestFailureDiagnosisZh({
                stage: "validation",
                reasons: [validationError],
                candidateSourceRev: sourceRev,
              });
            }
            throw new PromotionGateError(validationError);
          }
          const buildStaging = await this.deps.store.createIsolatedStagingFromSourceRev(
            sourceRev,
            options?.signal ? { signal: options.signal } : undefined,
          );
          let buildStageFailure: { stage: "validation" | "build"; message: string; details: string[] } | null = null;
          try {
            timer.mark("compileStart");
            safeEmit({ type: "build_started", attemptId, timestamp: new Date().toISOString() });
            const buildStart = Date.now();
            const buildLimits = {
              timeoutMs: this.buildTimeoutMs,
              ...(options?.signal ? { signal: options.signal } : {}),
            };
            let compiled: Awaited<ReturnType<OrchestratorCompilationProvider["validateAndBuild"]>> | null = null;
            let validation: Awaited<ReturnType<EngineAdapter["validate"]>>;
            try {
              if (this.deps.compilationProvider) {
                compiled = await this.deps.compilationProvider.validateAndBuild({
                  engine: this.deps.engine,
                  workspaceDir: buildStaging.stagingWorkspace,
                  outDir: buildStaging.stagingOutDir,
                  limits: buildLimits,
                });
                validation = compiled.validation;
              } else {
                validation = await this.deps.engine.validate(buildStaging.stagingWorkspace, buildLimits);
              }
            } catch (compileErr) {
              assertNotAborted(options?.signal, "during build");
              const errText = compileErr instanceof Error ? compileErr.message : String(compileErr);
              if (round < maxAiRepairRounds) {
                safeEmit({ type: "build_finished", attemptId, ok: false, durationMs: Date.now() - buildStart, timestamp: new Date().toISOString() });
                buildStageFailure = { stage: "build", message: `Build failed: ${errText}`, details: [errText] };
                validation = { ok: false, issues: [], durationMs: Date.now() - buildStart };
              } else {
                failedDiagnosis = formatPlaytestFailureDiagnosisZh({ stage: "build", reasons: [errText], candidateSourceRev: sourceRev });
                throw compileErr;
              }
            }
            if (!buildStageFailure && !validation.ok) {
              const sourceRoot = await realpath(buildStaging.stagingWorkspace);
              const details = validation.issues
                .filter((i) => i.severity === "error")
                .map((i) => formatProjectDiagnostic(i, sourceRoot));
              const msg = details.join("; ");
              safeEmit({
                type: "build_finished",
                attemptId,
                ok: false,
                durationMs: Date.now() - buildStart,
                timestamp: new Date().toISOString(),
              });
              buildStageFailure = {
                stage: "validation",
                message: `Validation failed: ${msg || "unknown error"}`,
                details: details.length ? details : ["unknown validation error"],
              };
            } else if (!buildStageFailure) {
              try {
                const rawBuilt = compiled
                  ? (() => {
                      if (!compiled.artifact) throw new Error("Shared compilation provider returned no artifact");
                      return compiled.artifact;
                    })()
                  : await this.deps.engine.build(
                      buildStaging.stagingWorkspace,
                      buildStaging.stagingOutDir,
                      buildLimits,
                    );
                // P0-3: Verify BOTH the actual in-memory bytes built by the engine AND post-build staging match `sourceRev`!
                if (
                  rawBuilt.builtFromSourceRev !== undefined &&
                  rawBuilt.builtFromSourceRev !== sourceRev
                ) {
                  throw new Error(
                    `Built artifact sourceRev mismatch: builtFromSourceRev=${rawBuilt.builtFromSourceRev}, expected=${sourceRev}`,
                  );
                }
                await this.deps.store.verifyWorkspaceMatchesSourceRev(
                  buildStaging.stagingWorkspace,
                  sourceRev,
                );
                sealedArtifact = await this.deps.store.sealBuiltOutput({
                  rawOutDir: rawBuilt.outDir,
                  engineId: this.deps.engine.id,
                  entry: rawBuilt.manifest.entry,
                  servingProfile: rawBuilt.manifest.servingProfile,
                  durationMs: rawBuilt.durationMs,
                  warnings: rawBuilt.warnings,
                  expectedArtifactDigestHex: rawBuilt.artifactDigestHex,
                });
                if (sealedArtifact.artifactDigestHex !== rawBuilt.artifactDigestHex) {
                  throw new Error(
                    `Sealed artifact digest mismatch: sealed=${sealedArtifact.artifactDigestHex}, builder=${rawBuilt.artifactDigestHex}`,
                  );
                }
                await verifyBuiltArtifactOnDisk(sealedArtifact);
                options?.verifyCandidateArtifact?.(sealedArtifact, sourceRev);
              } catch (buildErr) {
                assertNotAborted(options?.signal, "during build");
                const errText = buildErr instanceof Error ? buildErr.message : String(buildErr);
                if (round < maxAiRepairRounds) {
                  safeEmit({
                    type: "build_finished",
                    attemptId,
                    ok: false,
                    durationMs: Date.now() - buildStart,
                    timestamp: new Date().toISOString(),
                  });
                  buildStageFailure = {
                    stage: "build",
                    message: `Build failed: ${errText}`,
                    details: [errText],
                  };
                } else {
                  failedDiagnosis = formatPlaytestFailureDiagnosisZh({
                    stage: "build",
                    reasons: [errText],
                    candidateSourceRev: sourceRev,
                  });
                  throw buildErr;
                }
              }
            }
          } finally {
            timer.mark("compileEnd");
            timer.summary.buildMs += Math.max(0, Date.now() - (timer.summary.marks.compileStart ?? Date.now()));
            await buildStaging.cleanup();
          }

          if (buildStageFailure) {
            if (!stalled(buildStageFailure.message) && round < maxAiRepairRounds && !options?.signal?.aborted) {
              repairAttempts = round + 1;
              repairFeedback = {
                round: repairAttempts,
                stage: buildStageFailure.stage,
                summary: buildStageFailure.message,
                details: buildStageFailure.details,
              };
              safeEmit({
                type: "ai_repair_started",
                attemptId,
                repairAttempt: repairAttempts,
                stage: buildStageFailure.stage,
                reason: buildStageFailure.message,
                timestamp: new Date().toISOString(),
              });
              continue;
            }
            if (!options?.signal?.aborted) {
              failedDiagnosis = formatPlaytestFailureDiagnosisZh({
                stage: buildStageFailure.stage,
                reasons: buildStageFailure.details.length
                  ? buildStageFailure.details
                  : [buildStageFailure.message],
                candidateSourceRev: sourceRev,
              });
            }
            throw new Error(buildStageFailure.message);
          }

          safeEmit({
            type: "build_finished",
            attemptId,
            ok: true,
            artifactDigestLabel: sealedArtifact.artifactDigestLabel,
            durationMs: sealedArtifact.durationMs,
            timestamp: new Date().toISOString(),
          });

          // Bind sealed `(sourceRev, artifactDigestHex, seed, startSceneId)` onto DB attempt BEFORE playtest!
          bindCandidate();

          resolvedTrack = trackDecision.track;
          const isFastTweak = resolvedTrack === "fast_tweak";

          safeEmit({ type: "playtest_started", attemptId, timestamp: new Date().toISOString() });
          const evidenceOutDir = path.join(
            this.deps.store.evidenceDir,
            round === 0 ? attemptId : `${attemptId}-r${round}`,
          );

          const reviewStart = Date.now();
          const reusedEvidence = options?.tryReuseVerifiedEvidence
            ? await options
                .tryReuseVerifiedEvidence({
                  artifactDigestHex: sealedArtifact.artifactDigestHex,
                  profile: candidateProfile,
                  seed,
                  startSceneId,
                  testSuiteVersion: policy.expectedSuiteVersion,
                  evidenceOutDir,
                  evidenceBaseDir: this.deps.store.storeRoot,
                  ...(isFastTweak ? { fastSmoke: true } : {}),
                  ...(options?.signal ? { signal: options.signal } : {}),
                })
                .catch(() => null)
            : null;
          const rawEvidence =
            reusedEvidence ??
            (await this.deps.playtest.run({
              artifact: { ...sealedArtifact, builtFromSourceRev: sourceRev },
              profile: candidateProfile,
              seed,
              startSceneId,
              evidenceOutputDir: evidenceOutDir,
              evidenceBaseDir: this.deps.store.storeRoot,
              fastSmoke: isFastTweak,
              ...(options?.signal ? { signal: options.signal } : {}),
            }, candidateDesign && {
              coreLoop: candidateDesign.coreLoop, keyChoices: candidateDesign.keyChoices,
              experienceProbe: candidateDesign.experienceProbe, gameplayRule: candidateDesign.gameplayRule,
              ...(candidateDesign.playDirection ? { playDirection: candidateDesign.playDirection } : {}),
              ...("actionProbes" in candidateDesign ? { actionProbes: candidateDesign.actionProbes } : {}),
            }));
          reusedCandidatePlaytest = Boolean(reusedEvidence);
          const reusedFullVerified = Boolean(
            reusedEvidence && reusedEvidence.verificationLevel === "gameplay_verified",
          );
          resolvedNeedsFullShipCheck = reusedFullVerified
            ? false
            : rawEvidence.needsFullShipCheck ?? isFastTweak;
          evidence = {
            ...rawEvidence,
            verificationTrack: rawEvidence.verificationTrack ?? (reusedFullVerified ? "full_gate" : resolvedTrack),
            needsFullShipCheck: resolvedNeedsFullShipCheck,
          };

          reportEvidence = evidence;
          timer.mark("verify");
          timer.summary.reviewWaitMs += Math.max(0, Date.now() - reviewStart);
          // A cached replay has no new browser frame or input dispatch.
          if (!reusedEvidence) {
            const first = Math.min(...evidence.environments.map(env => env.frameTiming?.firstSceneFrameMs ?? Infinity));
            if (Number.isFinite(first) && first <= Date.now() - reviewStart) timer.mark("firstBrowserFrame", reviewStart + Math.round(first));
            if (evidence.gestureProbeEvidence?.some(g => g.dispatched)) timer.mark("inputDelivered");
            if (evidence.gestureProbeEvidence?.some(g => g.stateChanged && g.dispatched)) timer.mark("stateChanged");
          }
          const gate = evaluatePromotionGate(evidence, candidateProfile, {
            artifactDigestHex: sealedArtifact.artifactDigestHex,
            testSuiteVersion: policy.expectedSuiteVersion,
            seed,
            startSceneId,
            allowFastTrackSmoke: isFastTweak,
          });
          if (gate.promotable && ruleEdit?.approving && candidateDesign?.gameplayRuleRevision?.baseSourceRev === baselineSourceRev) {
            const replay = summarizeGameplayRule(evidence, {
              design: candidateDesign, acceptRevision: true, sourceRev,
              artifactDigestHex: sealedArtifact.artifactDigestHex, viewports: profile.viewports.map(v => v.id),
            });
            if (reusedEvidence || replay.status !== "passed") {
              gate.promotable = false;
              gate.reasons.push("The revised gameplay rule needs a fresh, complete replay of both paths.");
            }
          }

          const compare = this.deps.playtest.compareEdit;
          const parent = command.kind === "edit" && options?.recordVisibleChat && !resumeSourceRev && priorRev &&
            priorRev.sourceRev === baselineSourceRev && !isFastTweak ? priorRev : undefined;
          let comparison = parent && compare?.(parent, evidence, sourceRev, sealedArtifact.artifactDigestHex);
          const pinned = (ev: PlaytestEvidence) => parent && ev.evidenceId !== parent.evidenceId &&
            ev.artifactDigestHex === sealedArtifact.artifactDigestHex && ev.experienceReview?.sourceRev === sourceRev &&
            ev.experienceReview.prior?.sourceRev === parent.sourceRev && ev.experienceReview.prior.evidenceId === parent.evidenceId;
          // Function scoped so a later round with a different source cannot
          // spend a second slot on continuity, even after another gate failure.
          var continuityRepairSpent: true | undefined;
          let confirmedLoss = false;
          if (gate.promotable && parent && compare && comparison?.lossKey && pinned(evidence) &&
              (comparison.verdict === "outcome_lost" || comparison.verdict === "different_outcome") &&
              !options?.authorizedRuleChangeIds?.length && !ruleEdit?.approving &&
              baselineConstraints?.gameplayRule?.kind !== "open" && candidateDesign?.gameplayRule?.kind !== "open" &&
              candidateDesign && !candidateDesign.gameplayRuleRevision) {
            // Reopen the sealed build directly. Never use the in-turn cache
            // twice or attach the diagnostic run to the primary media bundle.
            assertNotAborted(options?.signal, "before edit recheck");
            const digest = sealedArtifact.artifactDigestHex;
            const verified = await this.deps.store.verifySealedArtifact(digest, options?.signal);
            const fresh = await this.deps.playtest.run({
              artifact: { ...sealedArtifact, manifest: verified.manifest, outDir: verified.filesDir, builtFromSourceRev: sourceRev },
              profile: candidateProfile, seed, startSceneId,
              evidenceOutputDir: evidenceOutDir + "-continuity", evidenceBaseDir: this.deps.store.storeRoot,
              ...(options?.signal ? { signal: options.signal } : {}),
            }, {
              coreLoop: candidateDesign.coreLoop, keyChoices: candidateDesign.keyChoices,
              experienceProbe: candidateDesign.experienceProbe, gameplayRule: candidateDesign.gameplayRule,
            }).catch(() => undefined);
            assertNotAborted(options?.signal, "after edit recheck");
            this.deps.ledger.assertActiveLease(command.projectId, attemptId, command.workerEpoch);
            await this.deps.store.verifySealedArtifact(digest, options?.signal);
            if (fresh && fresh.evidenceId !== evidence.evidenceId && pinned(fresh) &&
                canonicalJson(fresh.experienceProbe ?? null) === canonicalJson(evidence.experienceProbe ?? null) &&
                evaluatePromotionGate(fresh, candidateProfile, {
                  artifactDigestHex: digest, testSuiteVersion: policy.expectedSuiteVersion, seed, startSceneId,
                }).promotable) {
              const repeated = compare(parent, fresh, sourceRev, digest);
              confirmedLoss = repeated?.lossKey === comparison.lossKey &&
                (repeated.verdict === "outcome_lost" || repeated.verdict === "different_outcome");
            }
            if (confirmedLoss) {
              gate.promotable = false;
              gate.reasons.push("An explicitly preserved action stopped producing its saved result on two independent checks.");
              reportEvidence = evidence = { ...evidence, promotable: false };
            } else {
              comparison = { verdict: "unverified", detail: "The second check did not confirm the same loss." };
            }
          }
          const passedCount = evidence.assertions.filter((a) => a.passed).length;
          safeEmit({
            type: "playtest_finished",
            attemptId,
            promotable: gate.promotable,
            passedCount,
            totalCount: evidence.assertions.length,
            durationMs: evidence.durationMs,
            timestamp: new Date().toISOString(),
          });

          await this.deps.store.saveEvidenceBundle(evidence);
          assertNotAborted(options?.signal, "after evidence save");

          if (!gate.promotable) {
            if (!(confirmedLoss && continuityRepairSpent) && !stalled(canonicalJson(gate.reasons)) &&
                round < maxAiRepairRounds && !options?.signal?.aborted) {
              if (confirmedLoss) continuityRepairSpent = true;
              const failedAssertions = evidence.assertions
                .filter((a) => !a.passed)
                .map((a) => `${a.name}: ${a.message ?? "failed"}`);
              const consoleErrors = evidence.consoleErrors
                .slice(0, 5)
                .map((e) => `console: ${e}`);
              const details = [...gate.reasons, ...failedAssertions, ...consoleErrors];
              if (comparison) details.unshift(comparison.detail);
              const screenshotDataUrls = await readPlaytestScreenshotDataUrls(
                evidence, evidenceOutDir, this.deps.store.storeRoot,
              );
              repairAttempts = round + 1;
              repairFeedback = {
                round: repairAttempts,
                stage: "playtest",
                summary: `Playtest rejected candidate: ${gate.reasons.join("; ")}`,
                details,
                ...(screenshotDataUrls.length ? { screenshotDataUrls } : {}),
                seed,
                startSceneId,
              };
              safeEmit({
                type: "ai_repair_started",
                attemptId,
                repairAttempt: repairAttempts,
                stage: "playtest",
                reason: repairFeedback.summary,
                timestamp: new Date().toISOString(),
              });
              continue;
            }

            const errMsg = `Playtest gate rejected candidate (${evidence.verificationLevel}): ${gate.reasons.join("; ")}`;
            const failedFrames = await readPlaytestFailedFrames(
              evidence,
              evidenceOutDir,
              this.deps.store.storeRoot,
            );
            const playtestDiagnosis = formatPlaytestFailureDiagnosisZh({
              stage: "playtest",
              reasons: gate.reasons,
              evidence,
              frames: failedFrames,
              candidateSourceRev: sourceRev,
              candidateDigestHex: sealedArtifact.artifactDigestHex,
            });
            // Only restore in-memory session; live workspaceDir was NEVER mutated!
            if (baselineSnapshot) {
              await this.deps.session.restore(baselineSnapshot);
            }
            this.deps.ledger.finishAttemptUnsuccessful({
              projectId: command.projectId,
              attemptId,
              commandId: command.commandId,
              expectedRevision: command.expectedRevision,
              expectedCasVersion: command.expectedCasVersion,
              expectedWorkerEpoch: command.workerEpoch,
              status: "rejected",
              candidateDigestHex: sealedArtifact.artifactDigestHex,
              failureCandidate: { baseSourceRev: baselineSourceRev, candidateSourceRev: sourceRev },
              evidence: { ...evidence, promotable: false },
              errorCode: "PLAYTEST_REJECTED",
              errorMessage: errMsg,
            });
            safeEmit({
              type: "turn_failed",
              attemptId,
              code: "PLAYTEST_REJECTED",
              message: errMsg,
              keptRevision: priorRev?.revision ?? null,
              timestamp: new Date().toISOString(),
            });
            return {
              attemptId,
              committed: false,
              artifact: sealedArtifact,
              evidence,
              keptRevision: priorRev?.revision ?? null,
              ...(resolvedTrack ? { verificationTrack: resolvedTrack } : {}),
              ...(resolvedNeedsFullShipCheck !== undefined
                ? { needsFullShipCheck: resolvedNeedsFullShipCheck }
                : {}),
              ...(repairAttempts > 0 ? { repairAttempts } : {}),
              ...(assistantMessage ? { assistantMessage } : {}),
              ...(generatedImages.length ? { generatedImages } : {}),
              ...(turnUsage ? { usage: turnUsage } : {}),
              failedDiagnosis: { ...playtestDiagnosis, ...(hasCandidateProgress(baselineSourceRev, sourceRev) ? { baseline: failureBaseline } : {}) },
              errorCode: "PLAYTEST_REJECTED",
              errorMessage: errMsg,
            };
          }

          if (comparison?.notice) assistantMessage = (assistantMessage ?? summary) + "\n\n" + comparison.notice;
          break;
        }

        // M3.3 Pre-commit recoverability check: guarantee sealed `sourceRev` & every blob are intact before SQLite commit!
        // The guarded metadata restore already verifies every source blob under the lock before committing.
        if (!reuseParentEvidence) await this.deps.store.assertSourceRecoverable(sourceRev);

        if (author?.onPlayable && !reuseParentEvidence && hasPlayableCheckpointEvidence(evidence)) {
          await this.deps.store.verifySealedArtifact(sealedArtifact.artifactDigestHex, options?.signal);
          await verifyActiveWorkspace?.(baselineSourceRev);
          const priorCheckpoint = this.deps.ledger.getCreationPointers(command.projectId, attemptId).playableCheckpoint;
          if (priorCheckpoint && (priorCheckpoint.sourceRev !== sourceRev ||
              priorCheckpoint.artifactDigestHex !== sealedArtifact.artifactDigestHex ||
              priorCheckpoint.policyDigest !== currentPolicyHash)) {
            throw new PromotionGateError("Playable build drifted before formal verification");
          }
          const checkpoint = priorCheckpoint ?? this.deps.ledger.freezePlayable({
            writer, projectId: command.projectId, attemptId, commandId: command.commandId,
            expectedRevision: command.expectedRevision, expectedCasVersion: command.expectedCasVersion,
            expectedWorkerEpoch: command.workerEpoch, sourceRev, artifactDigestHex: sealedArtifact.artifactDigestHex,
            artifactDigestLabel: sealedArtifact.artifactDigestLabel, evidence,
          });
          saveReport();
          agentStopped = false;
          const continuation = await author.onPlayable(checkpoint, structuredClone(sealedArtifact),
            priorCheckpoint ? this.deps.ledger.getEvidence(checkpoint.evidenceId)! : structuredClone(evidence));
          agentStopped = true;
          this.deps.ledger.assertAuthor(writer);
          if (continuation && (continuation.cancelled || continuation.attemptId !== attemptId)) {
            throw new LedgerConflictError("Continuation was cancelled or belongs to another attempt");
          }
          if (continuation) {
            const { provider, modelId: model, inputTokens, outputTokens, costUsd } = continuation;
            this.deps.ledger.recordCost({ entryId: randomUUID(), projectId: command.projectId, attemptId,
              provider, model, inputTokens, outputTokens, costUsd, category: "llm", createdAt: new Date().toISOString(),
              succeeded: continuation.settled && !continuation.cancelled && !continuation.errorMessage }, command.workerEpoch);
            if (turnUsage) {
              turnUsage.costUsd += costUsd;
              turnUsage.inputTokens += inputTokens;
              turnUsage.outputTokens += outputTokens;
            }
            const continued = new CreationTimer();
            if (continuation.stageReceipt?.timing) continued.include(continuation.stageReceipt.timing);
            continued.mark("writeEnd");
            let continuedSource: string | undefined;
            if (continuation.settled && !continuation.errorMessage && continuation.disposition === "settled") {
              await options?.applyReadyDirectorArtwork?.(workDir);
              if (command.kind === "create" && !approvingLockedRules) {
                await removeUnapprovedInitialLocks(workDir, baselineConstraints, options?.authorizedRuleChangeIds);
              }
              continuedSource = (await this.deps.store.snapshotSource(workDir, options?.signal)).sourceRev;
              continued.mark("stableSnapshot");
              this.deps.ledger.recordWorkingHead(writer, continuedSource);
            }
            this.deps.ledger.recordCreationReport(command.projectId, attemptId, reportRound + 1, continued.summary, continuedSource);
          }
          await this.deps.store.verifySealedArtifact(sealedArtifact.artifactDigestHex, options?.signal);
        }
        await this.deps.onPhaseHook?.("after_disk_flush");

        await promoteWorkspace(sourceRev, () => {
          assertNotAborted(options?.signal, "before SQLite commit");
          const committed = this.deps.ledger.commitVerifiedRevision({
            writer: writer!,
            ...(author?.workingHeadAttemptId ? { workingHeadAttemptId: author.workingHeadAttemptId } : {}),
            projectId: command.projectId,
            attemptId,
            commandId: command.commandId,
            expectedRevision: command.expectedRevision,
            expectedCasVersion: command.expectedCasVersion,
            expectedWorkerEpoch: command.workerEpoch,
            sourceRev,
            artifactDigestHex: sealedArtifact.artifactDigestHex,
            artifactDigestLabel: sealedArtifact.artifactDigestLabel,
            evidence,
            ...(reuseParentEvidence ? { reuseParentEvidence: true } : {}),
            ...(resolvedTrack === "fast_tweak" ? { allowFastTrackSmoke: true } : {}),
            sessionSnapshot: nextSessionSnapshot,
            ...(options?.recordVisibleChat && (command.kind === "create" || command.kind === "edit")
              ? { visibleChat: createVisibleChatTurn(options.visibleUserPrompt ?? command.prompt, assistantMessage ?? summary, nextSessionSnapshot.adapterKind) }
              : {}),
            summary,
            expectedTestSuiteVersion: this.deps.playtest.suiteVersion,
          });
          timer.mark("promote");
          commitState.revision = committed.revision;
          commitState.publication = { baseSourceRev: baselineSourceRev, baseCasVersion: attempt.baseCasVersion,
            casVersion: committed.nextCasVersion, workerEpoch: command.workerEpoch };
          committedArtifact = sealedArtifact;
          committedEvidence = evidence;
          committedSummary = summary;
          return { nextCasVersion: committed.nextCasVersion };
        }, reuseParentEvidence);
      }
    } catch (err) {
      const committedRevision = commitState.revision;
      if (committedRevision) {
        // SQLite commit ALREADY succeeded (e.g., workspace sync threw or was fenced right after commit).
        // Release this exiting attempt's active lease while preserving `pending_sync_source_rev` &
        // `synced_cas_version < cas_version` so the next turn reconciles cleanly without deadlocking!
        try {
          this.deps.ledger.releaseCommittedAttemptLease({
            projectId: command.projectId,
            attemptId,
            expectedWorkerEpoch: command.workerEpoch,
          });
        } catch {
          // Lease was already released or fenced by a newer worker epoch
        }
        const current = this.deps.ledger.getProjectSyncState(command.projectId);
        const superseded = current && (current.workerEpoch !== command.workerEpoch ||
          current.casVersion !== commitState.publication?.casVersion);
        const pending = !current || current.pendingSyncSourceRev !== null || current.syncedCasVersion < current.casVersion;
        const pendingTrack = resolvedTrack ?? committedRevision.verificationTrack;
        const pendingNeedsShip = resolvedNeedsFullShipCheck ?? committedRevision.needsFullShipCheck;
        return {
          attemptId,
          committed: true,
          ...(commitState.publication ? { publication: commitState.publication } : {}),
          workspaceSyncPending: pending,
          ...(superseded ? { workspaceSyncSuperseded: true } : {}),
          ...(workspaceBackupDir ? { workspaceBackupDir } : {}),
          errorMessage: err instanceof Error ? err.message : String(err),
          revision: committedRevision,
          ...(committedArtifact ? { artifact: committedArtifact } : {}),
          ...(committedEvidence ? { evidence: committedEvidence } : {}),
          ...(pendingTrack ? { verificationTrack: pendingTrack } : {}),
          ...(pendingNeedsShip !== undefined ? { needsFullShipCheck: pendingNeedsShip } : {}),
          ...(sqlCommitMs !== undefined ? { sqlCommitMs } : {}),
          keptRevision: current ? current.previewRev : committedRevision.revision,
        };
      }

      const rawCode =
        err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
          ? (err as { code: string }).code
          : "TURN_ERROR";
      const nonUserAbort = extractStructuredAbortReason(options?.signal);
      const isNonUserLimitAbort = Boolean(nonUserAbort) || NON_USER_ABORT_CODES.has(rawCode);
      const message = nonUserAbort?.message ?? (err instanceof Error ? err.message : String(err));
      const isCancelled =
        !isNonUserLimitAbort &&
        (Boolean(options?.signal?.aborted) ||
          rawCode === "TURN_CANCELLED" ||
          rawCode === "ABORT_ERR" ||
          (err instanceof Error && err.name === "AbortError"));
      const typedCode = isCancelled
        ? "TURN_CANCELLED"
        : nonUserAbort
          ? nonUserAbort.code
          : rawCode;
      const terminalStatus = isCancelled ? "cancelled" : "failed";
      const workspaceConflict = !isCancelled && err instanceof WorkspaceEditConflictError
        ? err.workspaceConflict : undefined;
      if (agentStarted && !agentStopped) {
        let settleTimer: NodeJS.Timeout | undefined;
        try {
          await this.deps.session.cancel(attemptId).catch(() => {});
          const settled = await Promise.race([
            this.deps.session.awaitSettled(attemptId).then(() => true, () => false),
            new Promise<boolean>((resolve) => {
              settleTimer = setTimeout(() => resolve(false), 10_000);
              settleTimer.unref?.();
            }),
          ]);
          if (settled) agentStopped = true;
        } finally {
          if (settleTimer) clearTimeout(settleTimer);
        }
      }
      if (!isCancelled && !isNonUserLimitAbort && failedDiagnosis && turnBaselineSourceRev && hasCandidateProgress(turnBaselineSourceRev, failedDiagnosis.candidateSourceRev)) {
        failedDiagnosis.baseline = {
          attemptId, baseRevision: attempt.baseRevision, baseCasVersion: attempt.baseCasVersion,
          baseSourceRev: turnBaselineSourceRev,
        };
      }
      const resumableCandidate =
        !(err instanceof HistoryCapacityError) && !lockedRuleCandidate && (!failedDiagnosis?.candidateSourceRev || isCancelled || isNonUserLimitAbort)
          ? (await sealPartialCandidateIfChanged()) ?? progressFromDiagnosis()
          : undefined;

      // NEVER mutate live workspaceDir on failure/fencing/cancel — only restore in-memory session if we still hold lease!
      try {
        this.deps.ledger.assertActiveLease(command.projectId, attemptId, command.workerEpoch);
        if (baselineSnapshot) {
          await this.deps.session.restore(baselineSnapshot);
        }
      } catch {
        // Lease was fenced by newer worker — do NOT touch shared state!
      }

      try {
        this.deps.ledger.finishAttemptUnsuccessful({
          projectId: command.projectId,
          attemptId,
          commandId: command.commandId,
          expectedRevision: command.expectedRevision,
          expectedCasVersion: command.expectedCasVersion,
          expectedWorkerEpoch: command.workerEpoch,
          status: terminalStatus,
          ...(!isCancelled && lockedRuleCandidate
            ? { failureCandidate: lockedRuleCandidate }
            : failedDiagnosis?.baseline && failedDiagnosis.candidateSourceRev
              ? {
                  failureCandidate: {
                    baseSourceRev: failedDiagnosis.baseline.baseSourceRev,
                    candidateSourceRev: failedDiagnosis.candidateSourceRev,
                  },
                }
              : resumableCandidate
                ? {
                    failureCandidate: {
                      baseSourceRev: resumableCandidate.baseSourceRev,
                      candidateSourceRev: resumableCandidate.candidateSourceRev,
                    },
                  }
                : {}),
          errorCode: typedCode,
          errorMessage: message,
        });
      } catch {
        // Attempt was already fenced or finalized
      }

      safeEmit({
        type: "turn_failed",
        attemptId,
        code: typedCode,
        message,
        keptRevision: priorRev?.revision ?? null,
        ...(workspaceConflict ? { workspaceConflict } : {}),
        timestamp: new Date().toISOString(),
      });
      const violatedRuleIds =
        !isCancelled && err instanceof LockedRuleViolationError && err.canAuthorize ? [...err.violatedRuleIds] : undefined;
      return {
        attemptId,
        committed: false,
        keptRevision: priorRev?.revision ?? null,
        ...(violatedRuleIds?.length ? { violatedRuleIds } : {}),
        ...(violatedRuleIds?.length && err instanceof LockedRuleViolationError && err.gameplayRuleChange
          ? { gameplayRuleChange: err.gameplayRuleChange } : {}),
        ...(!isCancelled && lockedRuleCandidate ? { lockedRuleCandidate } : {}),
        ...(resumableCandidate ? { resumableCandidate } : {}),
        ...(repairAttempts > 0 ? { repairAttempts } : {}),
        ...(assistantMessage ? { assistantMessage } : {}),
        ...(generatedImages.length ? { generatedImages } : {}),
        ...(turnUsage ? { usage: turnUsage } : {}),
        ...(failedDiagnosis && !isCancelled ? { failedDiagnosis } : {}),
        ...(workspaceConflict ? { workspaceConflict } : {}),
        errorCode: typedCode,
        errorMessage: message,
      };
    } finally {
      saveReport();
      if (attemptWork) {
        await attemptWork.cleanup().catch(() => {});
      }
    }

    const committedRevision = commitState.revision;
    if (!committedRevision) throw new Error("Turn finished without a committed revision");
    // Post-commit hooks & events run strictly AFTER SQLite commit + lease release!
    try {
      await this.deps.onPhaseHook?.("after_commit");
    } catch {
      // Surface-safe
    }
    safeEmit({
      type: "turn_settled",
      attemptId,
      committedRevision: committedRevision.revision,
      summary: committedSummary,
      timestamp: new Date().toISOString(),
    });

    const finalTrack = resolvedTrack ?? committedRevision.verificationTrack;
    const finalNeedsFullShipCheck =
      resolvedNeedsFullShipCheck ?? committedRevision.needsFullShipCheck;
    return {
      attemptId,
      committed: true,
      ...(commitState.publication ? { publication: commitState.publication } : {}),
      revision: committedRevision,
      ...(workspaceBackupDir ? { workspaceBackupDir } : {}),
      ...(committedArtifact ? { artifact: committedArtifact } : {}),
      ...(committedEvidence ? { evidence: committedEvidence } : {}),
      ...(finalTrack ? { verificationTrack: finalTrack } : {}),
      ...(finalNeedsFullShipCheck !== undefined ? { needsFullShipCheck: finalNeedsFullShipCheck } : {}),
      ...(sqlCommitMs !== undefined ? { sqlCommitMs } : {}),
      ...(repairAttempts > 0 ? { repairAttempts } : {}),
      ...(reusedCandidatePlaytest ? { reusedCandidatePlaytest: true } : {}),
      ...(assistantMessage ? { assistantMessage } : {}),
      ...(generatedImages.length ? { generatedImages } : {}),
      ...(turnUsage ? { usage: turnUsage } : {}),
      keptRevision: committedRevision.revision,
    };
  }

  /**
   * Runs an on-demand strict full-gate (`gameplay_verified`) playtest against an already committed
   * revision's sealed artifact (defaulting to current `previewRev`) so Share/Publish can upgrade a
   * fast-tracked (`boot_smoke_only`) build before distribution.
   */
  async runFullShipVerification(options: FullShipVerificationOptions = {}): Promise<FullShipVerificationResult> {
    assertNotAborted(options?.signal, "before ship verification");
    this.ensureProjectPolicyRegistered();
    const projectId = this.deps.project.projectId;
    const lease = this.deps.ledger.acquireMaintenanceLease(projectId);
    try {
      return await withExclusiveWorkspaceLock(this.deps.store.locksDir, this.deps.workspaceDir, () => {
        assertNotAborted(options.signal, "before ship verification");
        return this.verifyShipUnderLease(lease, options);
      }, options.signal ? { signal: options.signal } : undefined);
    } finally {
      this.deps.ledger.releaseMaintenanceLease(projectId, lease.leaseId);
    }
  }

  private async verifyShipUnderLease(
    lease: { leaseId: string; workerEpoch: number },
    options: FullShipVerificationOptions,
  ): Promise<FullShipVerificationResult> {
    const projectId = this.deps.project.projectId;
    const proj = this.deps.ledger.getProject(projectId);
    if (!proj) throw new Error(`Project not found: ${projectId}`);
    const targetRevNum = options?.revision ?? proj.pointers.previewRev;
    if (targetRevNum === null) {
      throw new Error(`Project "${projectId}" has no committed revision to verify`);
    }
    const rev = this.deps.ledger.getRevision(projectId, targetRevNum);
    if (!rev) {
      throw new Error(`Revision v${targetRevNum} not found for project "${projectId}"`);
    }
    const policy = this.deps.ledger.getProjectPolicy(projectId);
    if (!policy) {
      throw new PromotionGateError(`Project "${projectId}" has no trusted DB PlaytestPolicy registered`);
    }
    const baseProfile: PlaytestProfile = {
      ...policy.profile,
      gameplayMode: policy.profile.gameplayMode ?? "action",
    };
    const design = await readDesignConstraintsFromSourceRev(this.deps.store, rev.sourceRev);
    const candidateProfile = buildPlaytestProfileWithDesignProbes(baseProfile, design);
    const seed = options?.seed ?? candidateProfile.defaultSeed;
    const startSceneId = options?.startSceneId ?? candidateProfile.defaultSceneId;

    const ensured = await ensureSealedArtifactForRevision({
      store: this.deps.store,
      engine: this.deps.engine,
      revision: rev,
      timeoutMs: this.buildTimeoutMs,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    assertNotAborted(options.signal, "after verifying sealed artifact");
    if (options?.skipIfAlreadyVerified) {
      const existingEvidence = this.deps.ledger.getCurrentShipEvidence(rev);
      if (
        existingEvidence &&
        existingEvidence.verificationLevel === "gameplay_verified" &&
        rev.needsFullShipCheck !== true &&
        rev.verificationTrack !== "fast_tweak"
      ) {
        let reusable = false;
        try {
          this.deps.ledger.verifyFullShipEvidence({
            projectId,
            revision: rev,
            evidence: existingEvidence,
            seed: options.seed ?? existingEvidence.seed,
            startSceneId: options.startSceneId ?? existingEvidence.startSceneId,
            expectedTestSuiteVersion: this.deps.playtest.suiteVersion,
          });
          reusable = true;
        } catch (err) {
          if (!(err instanceof PromotionGateError)) throw err;
          reusable = false;
        }
        if (reusable) {
          return {
            revision: rev,
            promotable: true,
            evidence: existingEvidence,
            reasons: [],
            alreadyFullVerified: true,
          };
        }
      }
    }

    assertNotAborted(options?.signal, "before full ship playtest");
    const sealedArtifact: BuiltArtifact = {
      manifest: ensured.manifest,
      artifactDigestHex: rev.artifactDigestHex,
      artifactDigestLabel: rev.artifactDigestLabel,
      outDir: ensured.filesDir,
      durationMs: 0,
      warnings: [],
    };
    const verificationAttemptId = `ship-v${rev.revision}-${randomUUID().slice(0, 8)}`;
    const evidenceOutDir = path.join(this.deps.store.evidenceDir, verificationAttemptId);
    const safeEmit = (ev: RuntimeEvent) => {
      try {
        options?.onEvent?.(ev);
      } catch {
        // isolate listener errors
      }
    };
    safeEmit({
      type: "playtest_started",
      attemptId: verificationAttemptId,
      timestamp: new Date().toISOString(),
    });
    const rawEvidence = await this.deps.playtest.run({
      artifact: sealedArtifact,
      profile: candidateProfile,
      seed,
      startSceneId,
      evidenceOutputDir: evidenceOutDir,
      evidenceBaseDir: this.deps.store.storeRoot,
      fastSmoke: false,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    let evidence: PlaytestEvidence = {
      ...rawEvidence,
      verificationTrack: "full_gate",
      needsFullShipCheck: rawEvidence.verificationLevel !== "gameplay_verified",
    };

    // A background verdict can replace the evidence pointer without changing the project CAS.
    // Re-read after the playtest, then compare this pointer again in the write transaction.
    const currentRevision = this.deps.ledger.getRevision(projectId, targetRevNum);
    if (!currentRevision || currentRevision.artifactDigestHex !== rev.artifactDigestHex ||
        currentRevision.sourceRev !== rev.sourceRev) {
      throw new LedgerConflictError("Revision changed during ship verification");
    }
    const isVisualReviewV2 = resolveVisualGateMode(evidence, candidateProfile) === "visual-review-v2";
    if (isVisualReviewV2 && !evidence.visualCriticVerdict) {
      // Carry forward the target revision's current verdict ONLY when both evidence records bind
      // the same artifact digest, exact merged visual-review manifest hash, and intact on-disk frames.
      const currentEvidence = this.deps.ledger.getCurrentShipEvidence(currentRevision);
      const priorVerdict = currentEvidence?.visualCriticVerdict;
      if (
        currentEvidence &&
        priorVerdict &&
        evidence.artifactDigestHex === rev.artifactDigestHex &&
        currentEvidence.artifactDigestHex === rev.artifactDigestHex &&
        (!priorVerdict.coverage || priorVerdict.coverage.sourceRev === (rev.artifactSourceRev ?? rev.sourceRev)) &&
        priorVerdict.artifactDigestHex === rev.artifactDigestHex
      ) {
        const priorManifest = reviewManifestForEvidence(currentEvidence);
        const freshManifest = reviewManifestForEvidence(evidence);
        if (priorManifest && freshManifest) {
          const priorHashes = computeVisualReviewManifestHashes(priorManifest);
          const freshHashes = computeVisualReviewManifestHashes(freshManifest);
          const manifestMatches =
            priorHashes.contentHash === freshHashes.contentHash &&
            (priorVerdict.evidenceManifestHash === freshHashes.contentHash ||
              priorVerdict.evidenceManifestHash === freshHashes.rawHash);
          if (manifestMatches) {
            let bothVerified = false;
            try {
              this.deps.ledger.verifyVisualReviewManifestFiles(currentEvidence);
              this.deps.ledger.verifyVisualReviewManifestFiles(evidence, verificationAttemptId);
              bothVerified = true;
            } catch {
              bothVerified = false;
            }
            if (bothVerified) {
              const preservedStatus =
                evidence.visualDeliveryStatus === "visual_needs_refinement" ||
                evidence.visualAssessment?.visualDeliveryStatus === "visual_needs_refinement"
                  ? "visual_needs_refinement"
                  : resolveVisualDeliveryStatus(currentEvidence, candidateProfile);
              evidence = PlaytestEvidenceSchema.parse({
                ...evidence,
                ...(priorVerdict.coverage && priorVerdict.experienceReviewHash && !evidence.experienceReview
                  ? { experienceReview: currentEvidence.experienceReview } : {}),
                visualCriticVerdict: priorVerdict,
                visualDeliveryStatus: preservedStatus,
                ...(evidence.visualAssessment
                  ? {
                      visualAssessment: {
                        ...evidence.visualAssessment,
                        visualDeliveryStatus: preservedStatus,
                      },
                    }
                  : {}),
              });
            }
          }
        }
      }
    }

    const gate = evaluatePromotionGate(evidence, candidateProfile, {
      artifactDigestHex: rev.artifactDigestHex,
      testSuiteVersion: policy.expectedSuiteVersion,
      seed,
      startSceneId,
      allowFastTrackSmoke: false,
      ...(isVisualReviewV2 ? { requireVisualReviewFrames: true } : {}),
    });
    let passed = gate.promotable && evidence.verificationLevel === "gameplay_verified";
    const reasons = passed
      ? []
      : gate.reasons.length
        ? gate.reasons
        : [`Full ship check requires gameplay_verified evidence (got ${evidence.verificationLevel})`];
    let persistedEvidence: PlaytestEvidence = passed
      ? { ...evidence, verificationTrack: "full_gate", needsFullShipCheck: false }
      : {
          ...evidence,
          verificationLevel: "failed",
          promotable: false,
          verificationTrack: "full_gate",
          needsFullShipCheck: true,
        };

    assertNotAborted(options.signal, "before saving ship verification");
    await this.deps.store.saveEvidenceBundle(persistedEvidence);
    assertNotAborted(options?.signal, "before recording ship verification");

    let updatedRevision: RevisionRecord | undefined;
    if (passed) {
      try {
        updatedRevision = this.deps.ledger.recordFullShipVerification({
          projectId,
          revision: rev.revision,
          expectedEvidenceId: currentRevision.evidenceId,
          evidence: persistedEvidence,
          seed,
          startSceneId,
          attemptId: verificationAttemptId,
          expectedTestSuiteVersion: this.deps.playtest.suiteVersion,
          lease,
        });
      } catch (err) {
        if (!(err instanceof PromotionGateError)) throw err;
        passed = false;
        reasons.push(err.message);
        persistedEvidence = { ...evidence, verificationLevel: "failed", promotable: false, needsFullShipCheck: true };
        await this.deps.store.saveEvidenceBundle(persistedEvidence);
        assertNotAborted(options.signal, "before recording failed ship verification");
      }
    }
    if (!passed) {
      updatedRevision = this.deps.ledger.recordFailedShipVerification({
        projectId,
        revision: rev.revision,
        expectedEvidenceId: currentRevision.evidenceId,
        evidence: persistedEvidence,
        attemptId: verificationAttemptId,
        lease,
      });
      safeEmit({
        type: "playtest_finished",
        attemptId: verificationAttemptId,
        promotable: false,
        passedCount: persistedEvidence.assertions.filter((a) => a.passed).length,
        totalCount: persistedEvidence.assertions.length,
        durationMs: persistedEvidence.durationMs,
        timestamp: new Date().toISOString(),
      });
      const failedFrames = await readPlaytestFailedFrames(
        persistedEvidence,
        evidenceOutDir,
        this.deps.store.storeRoot,
      );
      const failedDiagnosis = formatPlaytestFailureDiagnosisZh({
        stage: "playtest",
        reasons,
        evidence: persistedEvidence,
        frames: failedFrames,
        candidateSourceRev: rev.sourceRev,
        candidateDigestHex: rev.artifactDigestHex,
      });
      return {
        revision: updatedRevision,
        promotable: false,
        evidence: persistedEvidence,
        reasons,
        failedDiagnosis,
      };
    }

    safeEmit({
      type: "playtest_finished",
      attemptId: verificationAttemptId,
      promotable: true,
      passedCount: persistedEvidence.assertions.filter((a) => a.passed).length,
      totalCount: persistedEvidence.assertions.length,
      durationMs: persistedEvidence.durationMs,
      timestamp: new Date().toISOString(),
    });
    return {
      revision: updatedRevision!,
      promotable: true,
      evidence: persistedEvidence,
      reasons: [],
    };
  }
}

async function applyTuningPatch(
  workspaceDir: string,
  patch: Record<string, number | boolean>,
): Promise<void> {
  const ops = createRestrictedWorkspaceOps(workspaceDir);
  await ops.updateJsonFile("src/config.json", (parsed) => {
    const config = GameConfigSchema.parse(parsed);
    return GameConfigSchema.parse({
      ...config,
      values: { ...config.values, ...patch },
    });
  });
}

async function applyEditableDocument(
  workspaceDir: string,
  editableDocument: PersistedEditableDocument,
): Promise<void> {
  const ops = createRestrictedWorkspaceOps(workspaceDir, { maxFileBytes: 2 * 1024 * 1024 });
  await ops.writeText("src/editable-document.json", `${JSON.stringify(editableDocument, null, 2)}\n`);
}

export async function removeUnapprovedInitialLocks(
  workspaceDir: string,
  baseline: DesignConstraints | null,
  authorizedIds: readonly string[] = [],
): Promise<void> {
  const file = "design-constraints.json";
  const exists = await lstat(path.join(workspaceDir, file)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!exists) return;
  const ops = createRestrictedWorkspaceOps(workspaceDir, { maxFileBytes: 1024 * 1024 });
  let raw: { lockedRules?: unknown[] } | null;
  const contents = await ops.readText(file);
  try {
    raw = JSON.parse(contents);
  } catch {
    // Let validation report the original malformed document.
    return;
  }
  if (!Array.isArray(raw?.lockedRules)) return;
  const allowed = new Set([...authorizedIds, ...(baseline?.lockedRules.map((rule) => rule.id) ?? [])]);
  const lockedRules = raw.lockedRules.filter((rule) =>
    rule && typeof rule === "object" && "id" in rule && typeof rule.id === "string" && allowed.has(rule.id),
  );
  if (lockedRules.length !== raw.lockedRules.length) {
    await ops.writeText(file, JSON.stringify({ ...raw, lockedRules }, null, 2) + "\n");
  }
}

async function readPlaytestModeFromSourceRev(store: LocalCasStore, sourceRev: string) {
  const source = await store.openSourceSnapshot(sourceRev);
  const raw = await source.readFile("src/config.json", 1024 * 1024);
  if (raw === null) return undefined;
  let config: { playtestMode?: unknown } | null;
  try {
    config = JSON.parse(raw.toString("utf8"));
  } catch {
    // The engine reports malformed config during validation.
    return undefined;
  }
  return GameplayModeSchema.safeParse(config?.playtestMode).data;
}

export async function readDesignConstraintsFromSourceRev(
  store: LocalCasStore,
  sourceRev: string,
): Promise<DesignConstraints | null> {
  const source = await store.openSourceSnapshot(sourceRev);
  const raw = await source.readFile("design-constraints.json", 1024 * 1024);
  if (raw === null) return null;
  return DesignConstraintsSchema.parse(JSON.parse(raw.toString("utf8")));
}

async function listChangedSourceFiles(store: LocalCasStore, previous: string, next: string): Promise<string[]> {
  if (previous === next) return [];
  const [before, after] = await Promise.all([
    store.openSourceSnapshot(previous),
    store.openSourceSnapshot(next),
  ]);
  return listChangedSourceEntries(before.files, after.files);
}

/** A refreshed bookkeeping timestamp alone is not a new author candidate. */
export async function hasAuthorChanges(store: LocalCasStore, previous: string, next: string) {
  if (previous === next) return false;
  if (!await changesOnlyDesignConstraints(store, previous, next)) return true;
  const design = async (sourceRev: string) => {
    const data = await store.readSourceFile(sourceRev, "design-constraints.json");
    if (!data) return null;
    const { updatedAt: _timestamp, ...content } = JSON.parse(data);
    return canonicalJson(content);
  };
  try {
    return await design(previous) !== await design(next);
  } catch {
    return true; // Invalid edits still go through formal verification and failure recording.
  }
}

async function changesOnlyDesignConstraints(store: LocalCasStore, previous: string, next: string): Promise<boolean> {
  const [before, after] = await Promise.all([store.openSourceSnapshot(previous), store.openSourceSnapshot(next)]);
  const runtimeFiles = (snapshot: typeof before) => snapshot.files.filter((entry) => entry.path !== "design-constraints.json");
  const oldFiles = runtimeFiles(before);
  const newFiles = runtimeFiles(after);
  return after.files.some((file) => file.path === "design-constraints.json") &&
    oldFiles.length === newFiles.length && oldFiles.every((entry, index) => {
      const other = newFiles[index]!;
      return entry.path === other.path && entry.sha256Hex === other.sha256Hex && entry.bytes === other.bytes && entry.ownedBySlot === other.ownedBySlot;
    });
}

/** Retain the first executable selection through failed trials and automatic repairs.
 * Incomplete plans may still acquire real controls and metrics. */
export function createGameplayGuard(previous?: DesignConstraints | null) {
  let selected = previous;
  return (candidate?: DesignConstraints) => {
    const prior = selected?.gameplayRule;
    if (canonicalJson(selected?.gameplayRuleRevision ?? null) !== canonicalJson(candidate?.gameplayRuleRevision ?? null))
      throw new LockedRuleViolationError("A revised gameplay rule requires a new creator request and confirmation.");
    if (selected && prior && prior.kind !== "open" && (selected.creatorRequest?.includes(prior.quote) ||
        selected.gameplayRuleRevision?.quote === prior.quote)) {
      const current = candidate?.gameplayRule;
      if (!candidate || !current || current.kind === "open" || current.quote !== prior.quote ||
          (boundGameplayContrast(selected, { acceptRevision: true }) && (
            canonicalJson(current) !== canonicalJson(prior) ||
            canonicalJson(candidate.experienceProbe ?? null) !== canonicalJson(selected.experienceProbe) ||
            !boundGameplayContrast(candidate, { acceptRevision: true })))) {
        throw new LockedRuleViolationError("Preserve the creator rule and both gameplay paths. Do not remove a verified contrast to pass a check.", ["gameplayRule"]);
      }
    }
    if (candidate?.gameplayRule && candidate.gameplayRule.kind !== "open") selected = candidate;
  };
}

type RuleEdit = { request: string; baseSourceRev: string; baseRevision: number; approving: boolean };

/** The workbench displays unrecognized lock ids verbatim. Keep the full
 * replacement quote visible and never let an unrelated pinned id stand in. */
function gameplayAmendment(base: DesignConstraints, candidate: DesignConstraints, edit?: RuleEdit) {
  const revision = candidate.gameplayRuleRevision;
  if (!edit || !revision || revision.baseSourceRev !== edit.baseSourceRev || revision.baseRevision !== edit.baseRevision ||
      !edit.request.includes(revision.quote) || candidate.gameplayRule?.kind !== "contrast" ||
      candidate.gameplayRule.quote !== revision.quote) return;
  const prior = boundGameplayContrast(base, { acceptRevision: true });
  const replacement = boundGameplayContrast(candidate, { acceptRevision: true });
  if (!prior || !replacement || prior.action === replacement.action) return;
  const check = (probe: NonNullable<DesignConstraints["experienceProbe"]>) =>
    canonicalJson({ ...probe, action: "", expected: "" });
  if (check(prior) === check(replacement) && check(base.experienceProbe!) === check(candidate.experienceProbe!)) return;
  if (/[\p{Cc}\p{Cf}]/u.test(prior.action + revision.quote) ||
      canonicalJson(base.lockedRules) !== canonicalJson(candidate.lockedRules)) return;
  return { from: prior.action, to: revision.quote };
}

export async function verifyDesignConstraintsPreserved(params: {
  store: LocalCasStore;
  sourceRev: string;
  baseline: DesignConstraints | null;
  ruleEdit?: RuleEdit;
  authorizedRuleChangeIds?: readonly string[];
  allowCustomInstructionsChange: boolean;
  allowArtDirectionChange: boolean;
}): Promise<DesignConstraints | undefined> {
  const source = await params.store.openSourceSnapshot(params.sourceRev);
  const candidateRaw = await source.readFile("design-constraints.json", 1024 * 1024);

  if (params.baseline && candidateRaw === null) {
    throw new LockedRuleViolationError(
      "Agent deleted design-constraints.json containing creator constraints",
      params.baseline.lockedRules.map((r) => r.id),
    );
  }
  if (candidateRaw === null) {
    return;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(candidateRaw.toString("utf8"));
  } catch (err) {
    throw new DesignConstraintsValidationError(
      `Invalid design-constraints.json: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const parsed = DesignConstraintsSchema.safeParse(raw);
  if (!parsed.success) {
    // A typo in a mutable field must not mask a simultaneous edit to a protected field.
    // Validate just the protected portion against the known-good baseline, including
    // only the locked prefix of regressionProbes (new probes are editable).
    const base = params.baseline;
    if (base && raw && typeof raw === "object" && !Array.isArray(raw)) {
      const doc = raw as Record<string, unknown>;
      const lockedCount = base.regressionProbes?.length ?? 0;
      const protectedFields = DesignConstraintsSchema.safeParse({
        ...base, creatorRequest: doc.creatorRequest, lockedRules: doc.lockedRules,
        gameplayRuleRevision: doc.gameplayRuleRevision,
        ...(boundGameplayContrast(base, { acceptRevision: true }) ? { gameplayRule: doc.gameplayRule, experienceProbe: doc.experienceProbe } : {}),
        ...(!params.allowCustomInstructionsChange ? { customInstructions: doc.customInstructions } : {}),
        ...(!params.allowArtDirectionChange ? { artDirection: doc.artDirection } : {}),
        ...(lockedCount ? { regressionProbes: Array.isArray(doc.regressionProbes)
          ? doc.regressionProbes.slice(0, lockedCount) : doc.regressionProbes } : {}),
      });
      if (!protectedFields.success) {
        throw new LockedRuleViolationError("Invalid protected fields in design-constraints.json: " + protectedFields.error.message);
      }
      assertDesignLocksPreserved(protectedFields.data, params, false);
    }
    const details = parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`);
    if (parsed.error.issues.some(issue => ["experienceProbe", "regressionProbes", "gameplayRule"].includes(String(issue.path[0])))) {
      details.push(formatExperienceProbeSchemaHint());
    }
    throw new DesignConstraintsValidationError("Invalid design-constraints.json: " + details.join("\n"));
  }
  assertDesignLocksPreserved(parsed.data, params, true);
  return parsed.data;
}

function assertDesignLocksPreserved(
  candidate: DesignConstraints,
  params: Parameters<typeof verifyDesignConstraintsPreserved>[0],
  validDocument: boolean,
): void {
  if (candidate.creatorRequest !== params.baseline?.creatorRequest) {
    throw new LockedRuleViolationError("Preserve the original creatorRequest; put evolving design decisions in coreLoop, visualDirection and signatureMoment.");
  }
  if (!params.allowCustomInstructionsChange && candidate.customInstructions !== params.baseline?.customInstructions) {
    throw new LockedRuleViolationError("Project customInstructions can only be changed by the creator in project settings");
  }
  if (
    !params.allowArtDirectionChange &&
    JSON.stringify(candidate.artDirection ?? null) !== JSON.stringify(params.baseline?.artDirection ?? null)
  ) {
    throw new LockedRuleViolationError("Project artDirection (Art Style Bible) can only be changed by the creator in Assets settings");
  }

  if (!params.baseline) {
    createGameplayGuard()(candidate);
    return;
  }

  const authorized = new Set(params.authorizedRuleChangeIds ?? []);
  const baselineById = new Map(params.baseline.lockedRules.map((r) => [r.id, r]));
  const candidateById = new Map(candidate.lockedRules.map((r) => [r.id, r]));
  const violatedIds: string[] = [];
  const messages: string[] = [];

  for (const baseRule of params.baseline.lockedRules) {
    if (authorized.has(baseRule.id)) continue;
    const current = candidateById.get(baseRule.id);
    if (!current) {
      violatedIds.push(baseRule.id);
      messages.push(
        `Locked rule "${baseRule.id}" ("${baseRule.statement}") was deleted without app authorization`,
      );
      continue;
    }
    if (
      current.statement !== baseRule.statement ||
      current.lockedAtRevision !== baseRule.lockedAtRevision ||
      current.category !== baseRule.category
    ) {
      violatedIds.push(baseRule.id);
      messages.push(`Locked rule "${baseRule.id}" was mutated without app authorization`);
    }
  }

  // Also forbid AI from silently adding unauthorized locked rules!
  for (const candRule of candidate.lockedRules) {
    if (baselineById.has(candRule.id)) continue;
    if (authorized.has(candRule.id)) continue;
    violatedIds.push(candRule.id);
    messages.push(
      `Locked rule "${candRule.id}" ("${candRule.statement}") was added without explicit user authorization`,
    );
  }

  const ruleViolationCount = violatedIds.length;
  const baseRegressionProbes = params.baseline.regressionProbes ?? [];
  if (baseRegressionProbes.length > 0) {
    const candidateRegressionProbes = candidate.regressionProbes ?? [];
    if (candidateRegressionProbes.length < baseRegressionProbes.length) {
      violatedIds.push("regressionProbes");
      messages.push(
        `Locked regressionProbes (${baseRegressionProbes.length}) cannot be deleted or reduced (found ${candidateRegressionProbes.length}); append new probes instead`,
      );
    } else {
      for (let i = 0; i < baseRegressionProbes.length; i++) {
        if (canonicalJson(candidateRegressionProbes[i]) !== canonicalJson(baseRegressionProbes[i])) {
          violatedIds.push(`regressionProbes[${i}]`);
          messages.push(
            `Locked regressionProbes[${i}] ("${baseRegressionProbes[i]!.action}") was modified or removed; only appending new regressionProbes is allowed`,
          );
        }
      }
    }
  }

  const change = validDocument && !violatedIds.length && gameplayAmendment(params.baseline, candidate, params.ruleEdit);
  // Quotes can each be 320 characters. Keep the RPC identifier independent
  // of localized text and bind it to the immutable candidate under review.
  const changeId = "gameplay:" + params.sourceRev;
  if (change && !baselineById.has(changeId)) {
    if (!params.ruleEdit?.approving) {
      throw new LockedRuleViolationError("Gameplay rule change requires creator confirmation.", [changeId], true, change);
    }
    if (params.authorizedRuleChangeIds?.length !== 1 || !authorized.has(changeId)) throw new StaleFailureCandidateError();
  } else {
    createGameplayGuard(params.baseline)(candidate);
  }
  if (violatedIds.length > 0) {
    throw new LockedRuleViolationError(
      messages.join("; "),
      [...new Set(violatedIds)],
      validDocument && violatedIds.length === ruleViolationCount,
    );
  }
}
