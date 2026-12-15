import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  AssetsManifestSchema,
  BlenderAssetJobOrderSchema, BlenderAssetJobReceiptSchema, BlenderLibraryRecipeIdSchema,
  BlenderSourceProvenanceSchema,
  DEFAULT_BLENDER_MAX_OUTPUT_BYTES, DEFAULT_BLENDER_WALL_CLOCK_SEC,
  Local3dPreserveNodesSchema, Local3dFailureDetailSchema, Local3dFailureReasonCodeSchema, Local3dSlotIdSchema, Local3dStrictVersionSchema,
  canRunBlenderJobMode, canonicalJson, isOfflineArtSourcePath, mediaBlocked,
  type AdoptLocal3dRequest, type AdoptLocal3dResult, type BlenderAssetJobReceipt,
  type BlenderCapabilityReport, type BlenderLibraryRecipeId,
  type CancelLocal3dRequest, type DiscardLocal3dRequest, type Local3dCapabilities, type Local3dCandidate,
  type Local3dFailureDetail, type Local3dFailureStage,
  type Local3dModel, type Local3dOriginalResult, type Local3dProgress, type Local3dRootTarget,
  type Local3dSlotPreviewIssue, type Local3dSlotPreviewResult,
  type Local3dStageDurations, type Local3dWorkerStart, type ModelSourceOrigin, type ModelSourceReasonCode,
  type PrepareLocal3dSlotPreviewRequest, type ReadLocal3dOriginalRequest, type ReadLocal3dRequest,
  type ResolveModelSourceRequest, type ResolveModelSourceResult,
  type StartLocal3dResult, type UndoLocal3dSlotReplaceRequest, type UndoLocal3dSlotReplaceResult,
  type UserPromptImageAttachment,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  assertNoSymlinkPath, buildActorContractFromInspection, buildWheelFitFromDetectedNodes,
  createRestrictedWorkspaceOps, createTempWorkspace, inspectGlbBufferAsync, inspectGlbRigMetadata,
  local3dPermissionDigest, openSourceSnapshotForCommit,
  prepareLocal3dReference, readRegularFileBounded, resolveHealthyTempDir,
  validateActorContractFile, type ActorContractFile, type GlbInspectionReport,
} from "@pressmake/core";
import { evaluateModelSlotFit } from "../model-slot-fit.js";
import type { OpenProjectSession, StudioHostOpsContext, StudioHostOptions } from "./types.js";
import { modelClipNames, runVerifiedAssetWriteOp } from "./asset-ops.js";
import {
  applyParamOverridesToLibraryParams, buildEditableParamsFromLibrary,
  checkReceipt, GLB_LIMIT, inferLocal3dCategory, inspectCandidate, isWorkshopScriptCompatible,
  Local3dStructuredError, override, parseModel, Repairable, RESPONSE_LIMIT, VERIFIED_SCRIPT_LIMIT, savedLibraryRecipe, savedRecipe,
  synthesizeEditableScriptParams, systemPrompt, triangles,
  type EditableRecipe, type ModelOutput,
} from "./local-3d-recipe.js";

const unavailable: Local3dModel = { modelDataLocality: "unknown", supportsInlineImages: false };
type Identity = Pick<Local3dWorkerStart, "projectId" | "sessionId">;
type Stage = Local3dProgress["stage"];

const SLOT_ADOPTIONS_REL_PATH = "assets/slot-adoptions.json";
const ASSET_PRODUCTION_JOBS_REL_PATH = ".pressmake/asset-production-jobs.json";
const MANIFEST_REL_PATH = "src/assets.manifest.json";
const LOCAL_WORKSHOP_MODEL_RE = /^assets\/models\/(local-[a-f0-9]{32})-v1\.glb$/;
const MAX_SOURCE_REFS = 128;
const SOURCE_REF_TTL_MS = 30 * 60_000;
const MAX_SLOT_PREVIEW_TOKENS = 64;
const SLOT_PREVIEW_TOKEN_TTL_MS = 15 * 60_000;
const MAX_SLOT_UNDO_RECORDS = 32;
const SLOT_UNDO_TTL_MS = 30 * 60_000;

const WorkshopSlotReplaceRecordSchema = z.object({
  schemaVersion: z.literal(1),
  slotId: Local3dSlotIdSchema,
  targetRelPath: z.string().min(1).max(400),
  assetId: z.string().regex(/^local-[a-f0-9]{32}$/),
  glbHash: z.string().regex(/^[a-f0-9]{64}$/),
  commandBase: z.string().regex(/^studio-local3d-local-[a-f0-9]{32}$/),
}).strict();

const workshopSlotReplaceRelPath = (slotId: string) => `art-source/workshop-slots/${slotId}.json`;

type IssuedSlotPreviewToken = {
  readonly token: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly ctx: OpenProjectSession;
  readonly epoch: number;
  readonly candidateId: string;
  readonly slotId: string;
  readonly targetRelPath: string;
  readonly candidateGlbSha256: string;
  readonly rootGlbSha256: string;
  readonly sourceRev: string;
  readonly policyDigest: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
};

type IssuedSlotUndoRecord = {
  readonly token: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly ctx: OpenProjectSession;
  readonly epoch: number;
  readonly candidateId: string;
  readonly slotId: string;
  readonly targetRelPath: string;
  readonly previousSourceRev: string;
  readonly replacedSourceRev: string;
  readonly previousGlbSha256: string;
  readonly replacedGlbSha256: string;
  readonly replacedFiles: ReadonlyArray<{
    readonly relPath: string;
    readonly expectedCurrentSha256: string;
    readonly restoreFromPrevious: boolean;
  }>;
  readonly issuedAt: number;
  readonly expiresAt: number;
  consumed: boolean;
  undoing: boolean;
};

interface SlotAdoptionRecordView {
  readonly slotId: string;
  readonly jobId: string;
  readonly jobKey: string;
  readonly track: string;
  readonly outputRelDir: string;
  readonly artifactDigestHex: string;
  readonly primaryGlbRelPath: string;
  readonly entries: ReadonlyArray<{
    readonly slotId?: string;
    readonly lodTier: string;
    readonly glbRelPath: string;
    readonly glbSha256Hex: string;
  }>;
  readonly provenanceRelPath?: string;
  readonly provenanceSha256Hex?: string;
}

interface PersistedJobRecordView {
  readonly jobKey: string;
  readonly jobId: string;
  readonly slotId: string;
  readonly track: string;
  readonly outputRelDir: string;
  readonly artifactDigestHex?: string;
  readonly entries: ReadonlyArray<{
    readonly slotId?: string;
    readonly lodTier: string;
    readonly glbRelPath: string;
    readonly glbSha256Hex: string;
  }>;
  readonly adopted?: boolean;
  readonly adoptedCasVersion?: number;
  readonly blenderReceipt?: BlenderAssetJobReceipt;
  readonly sourcePath?: string;
  readonly sourceInputs?: Record<string, string>;
  readonly rawHashes?: Record<string, string>;
  readonly adoptedParams?: Record<string, unknown>;
  readonly assetReceipt?: {
    readonly scriptSourceSha256?: string;
    readonly inputAssetHashes?: Record<string, string>;
  };
}

type IssuedSourceRef = {
  readonly token: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly ctx: OpenProjectSession;
  readonly epoch: number;
  readonly sourceRev: string;
  readonly targetRelPath: string;
  readonly targetGlbSha256: string;
  readonly recipeDigest: string;
  readonly policyDigest: string;
  readonly editKind: "script_refine" | "params_only";
  readonly category: StartLocal3dRequestCategory;
  readonly slotIds: readonly string[];
  readonly canReplaceSlot: boolean;
  readonly recipe: EditableRecipe;
  readonly sourceFiles: ReadonlyArray<{ readonly relPath: string; readonly sha256Hex: string }>;
  readonly issuedAt: number;
  readonly expiresAt: number;
};

type StartLocal3dRequestCategory = Local3dWorkerStart["category"];

type Job = {
  ctx: OpenProjectSession;
  request: Local3dWorkerStart;
  fingerprint: string;
  result: StartLocal3dResult;
  state: Local3dCandidate;
  policy: string;
  epoch: number;
  sourceRev: string | null;
  controller: AbortController;
  expiresAt: number;
  settled: Promise<void>;
  touched: number;
  refs: number;
  bytes: number;
  root?: string;
  recipe?: EditableRecipe;
  parent?: Job;
  parentHash?: string;
  snapshotHash?: string;
  sourceRef?: IssuedSourceRef;
  rootTarget?: Local3dRootTarget;
  rootSlotIds?: readonly string[];
  previewed?: boolean;
  adopting?: boolean;
  conflicted?: boolean;
  inheritedReference?: boolean;
  adopted?: AdoptLocal3dResult;
  startedAtMs: number;
  blenderVersion?: string;
  lastStage: Local3dFailureStage;
  stageEnteredAtMs: number;
  stageDurationsMs: Partial<Record<Local3dFailureStage, number>>;
  attempt: number;
  repairRounds: number;
  cleanupFailed?: boolean;
  lastOutputFiles?: number;
  lastTotalBytes?: number;
};

const hasBoundSlot = (job: Job) => Boolean(job.request.slotContext || job.rootSlotIds?.length);

function createLocal3dDiagnosticId(): string {
  return `l3d_${randomBytes(4).toString("hex")}`;
}

function normalizeStrictBlenderVersion(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (trimmed && Local3dStrictVersionSchema.safeParse(trimmed).success) {
    return trimmed;
  }
  return "unknown";
}

function mapRunnerProgressToFailureStage(stage: string): Local3dFailureStage | undefined {
  switch (stage) {
    case "probing_capabilities":
      return "capability";
    case "acquiring_slot":
    case "waiting_in_flight":
    case "waiting_in_progress":
    case "running_blender":
      return "blender_exec";
    case "scanning_outputs":
      return "output_scan";
    case "baking_pbr":
      return "pbr_bake";
    case "optimizing_lods":
      return "lod_optimize";
    case "promoting_outputs":
      return "publish";
    default:
      return undefined;
  }
}
const ttl = 30 * 60_000;
const jobTimeoutMs = 900_000;
const blenderTaskTimeoutSec = DEFAULT_BLENDER_WALL_CLOCK_SEC;
const blenderTaskTimeoutMs = blenderTaskTimeoutSec * 1000;
const maxRetainedCandidates = 6;
const maxBytes = 384 * 1024 * 1024;
const active = new Set<Job>();
const terminal = (stage: Stage) => ["preview_ready", "failed", "cancelled"].includes(stage);
const paths = (asset: string) => ({
  py: "art-source/" + asset + "/v1.py", json: "art-source/" + asset + "/v1.json",
  glb: "assets/models/" + asset + "-v1.glb",
});
const commandId = (asset: string) => "studio-local3d-" + asset;

function retainsSlotAnimations(before: Buffer, after: Buffer, required: readonly string[] = []): boolean {
  const names = new Set(modelClipNames(after));
  return [...modelClipNames(before), ...required].every(name => names.has(name));
}

function rebuildSlotActor(
  previous: ActorContractFile, bytes: Buffer, hash: string, inspection: GlbInspectionReport,
): ActorContractFile {
  const rig = inspectGlbRigMetadata(bytes, previous.role, inspection);
  const bounds = inspection.bounds;
  const wheelFit = previous.role === "vehicle_prop" && rig.wheelBounds && bounds
    ? buildWheelFitFromDetectedNodes({
        glbSha256: hash, source: "glb-wheel-nodes", wheels: rig.wheelBounds,
        vehicleCenter: [
          (bounds.min[0] + bounds.max[0]) / 2,
          (bounds.min[1] + bounds.max[1]) / 2,
          (bounds.min[2] + bounds.max[2]) / 2,
        ],
      })
    : undefined;
  const next = buildActorContractFromInspection({
    actorId: previous.actorId, role: previous.role, stylePreset: previous.stylePreset,
    sourceGlbPath: previous.sourceGlbPath, sourceGlbSha256: hash, targetHeightMeters: previous.heightMeters,
    inspection, ...rig,
    ...(wheelFit ? { wheelFit } : {}),
    ...(previous.styleMode ? { styleMode: previous.styleMode } : {}),
    ...(previous.facingYawDeg !== undefined ? { facingYawDeg: previous.facingYawDeg } : {}),
    ...(previous.clipMap ? { clipMap: previous.clipMap } : {}),
    ...(previous.socketMap ? { socketMap: previous.socketMap } : {}),
  });
  if (previous.readyForAnimation && !next.readyForAnimation) throw new Error("PREVIEW_NOT_ADOPTABLE");
  return next;
}

export function local3dCapabilities(report: BlenderCapabilityReport | undefined, model: Local3dModel,
  blocked: boolean): Local3dCapabilities {
  const reasonCode = blocked ? "policy_blocked" : !report?.available ? "no_blender" :
    !report.gltfExporterAvailable ? "no_gltf_exporter" :
    report.verificationStatus === "pending" || report.verificationStatus === "verifying" ? "probing" :
    report.verificationStatus === "unsupported" ? "sandbox_unsupported" :
    !canRunBlenderJobMode(report, "sandboxed-script") ? "sandbox_unverified" :
    !model.activeModelLabel ? "no_chat_model" : "ready";
  return { ...model, reasonCode, eligible: reasonCode === "ready",
    ...(report?.version ? { blenderVersion: report.version } : {}),
    ...(report ? { sandboxMode: report.sandboxMode } : {}),
    canConvertBlend: Boolean(report?.available && report.gltfExporterAvailable) };
}

function waitForShared<T>(work: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function reapOrphans() {
  const root = await realpath(resolveHealthyTempDir());
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const match = /^pm-local-3d-([1-9]\d{0,8})-[A-Za-z0-9]{6}$/.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    try {
      const stat = await lstat(dir);
      if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077)) continue;
      try { process.kill(Number(match[1]), 0); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") await rm(dir, { recursive: true, force: true });
      }
    } catch { /* A concurrent cleanup may have won. */ }
  }
}

function baseline(
  ctx: OpenProjectSession,
  req: Pick<Local3dWorkerStart, "slotContext" | "referenceImage">,
  inheritedReference = false,
  extraSlotIds: readonly string[] = [],
) {
  const project = ctx.ledger.getProject(ctx.project.projectId);
  const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
  if (!project || !sync) throw new Error("MISSING_PROJECT");
  const slotIds = [...new Set([req.slotContext?.slotId, ...extraSlotIds].filter((s): s is string => Boolean(s)))];
  const scopes = slotIds.length > 0 ? slotIds.map(slot => ({ slot })) : [{}];
  const policies = [project.mediaPolicy, ctx.project.mediaPolicy];
  for (const scope of scopes) {
    if (policies.some(p => mediaBlocked(p, "local", scope) ||
      ((inheritedReference || req.referenceImage) && (mediaBlocked(p, "reference", scope) || mediaBlocked(p, "user", scope))))) {
      throw new Error("POLICY_BLOCKED");
    }
  }
  const sourceRev = sync.previewRev === null ? sync.baselineSourceRev :
    ctx.ledger.getRevision(ctx.project.projectId, sync.previewRev)?.sourceRev ?? null;
  const usesReference = Boolean(inheritedReference || req.referenceImage);
  return { sync, sourceRev, policy: JSON.stringify(policies.map(p => local3dPermissionDigest(p, slotIds, usesReference))) };
}

function extractLibraryRecipeIdFromLicense(license: string): BlenderLibraryRecipeId | undefined {
  const match = /^pressmake-host-library:([a-z0-9-]+):/.exec(license);
  if (!match?.[1]) return undefined;
  const parsed = BlenderLibraryRecipeIdSchema.safeParse(match[1]);
  return parsed.success ? parsed.data : undefined;
}

function matchesAdoptedJobSlot(slot: SlotAdoptionRecordView | undefined, job: PersistedJobRecordView): boolean {
  const primary = job.entries.find(e => e.lodTier === "near-0-30m") ?? job.entries[0];
  return Boolean(
    slot && primary &&
    slot.jobId === job.jobId &&
    slot.outputRelDir === job.outputRelDir &&
    Array.isArray(slot.entries) &&
    slot.slotId === job.slotId &&
    slot.track === job.track &&
    slot.jobKey === job.jobKey &&
    slot.artifactDigestHex === job.artifactDigestHex &&
    slot.primaryGlbRelPath === primary.glbRelPath &&
    canonicalJson(slot.entries) === canonicalJson(job.entries),
  );
}

async function readPersistedAssetJobsReadOnly(ctx: OpenProjectSession): Promise<PersistedJobRecordView[]> {
  if (ctx.assetProductionJobs) {
    return ctx.assetProductionJobs.getPersistedRecords() as unknown as PersistedJobRecordView[];
  }
  const filePath = path.join(ctx.canonicalWorkspaceDir, ASSET_PRODUCTION_JOBS_REL_PATH);
  try {
    await assertNoSymlinkPath(filePath, { leaf: "file", allowMissing: true });
    const raw = await readRegularFileBounded(filePath, 8 * 1024 * 1024);
    const parsed = JSON.parse(raw.toString("utf8")) as { schemaVersion?: unknown; jobs?: Record<string, unknown> } | null;
    if (!parsed || parsed.schemaVersion !== 1 || !parsed.jobs || typeof parsed.jobs !== "object") return [];
    const out: PersistedJobRecordView[] = [];
    for (const item of Object.values(parsed.jobs)) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.jobKey !== "string" || typeof rec.jobId !== "string" || typeof rec.slotId !== "string" ||
          typeof rec.track !== "string" || typeof rec.outputRelDir !== "string" || !Array.isArray(rec.entries)) {
        continue;
      }
      const receiptParse = rec.blenderReceipt !== undefined
        ? BlenderAssetJobReceiptSchema.safeParse(rec.blenderReceipt)
        : null;
      out.push({
        jobKey: rec.jobKey,
        jobId: rec.jobId,
        slotId: rec.slotId,
        track: rec.track,
        outputRelDir: rec.outputRelDir,
        ...(typeof rec.artifactDigestHex === "string" ? { artifactDigestHex: rec.artifactDigestHex } : {}),
        entries: rec.entries as PersistedJobRecordView["entries"],
        adopted: rec.adopted === true,
        ...(typeof rec.adoptedCasVersion === "number" ? { adoptedCasVersion: rec.adoptedCasVersion } : {}),
        ...(receiptParse?.success ? { blenderReceipt: receiptParse.data } : {}),
        ...(typeof rec.sourcePath === "string" ? { sourcePath: rec.sourcePath } : {}),
        ...(rec.sourceInputs && typeof rec.sourceInputs === "object"
          ? { sourceInputs: rec.sourceInputs as Record<string, string> } : {}),
        ...(rec.rawHashes && typeof rec.rawHashes === "object"
          ? { rawHashes: rec.rawHashes as Record<string, string> } : {}),
        ...(rec.adoptedParams && typeof rec.adoptedParams === "object"
          ? { adoptedParams: rec.adoptedParams as Record<string, unknown> } : {}),
        ...(rec.assetReceipt && typeof rec.assetReceipt === "object"
          ? { assetReceipt: rec.assetReceipt as NonNullable<PersistedJobRecordView["assetReceipt"]> } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function classifyCloudProvider(providerId: string): { origin: "voxa3d" | "cloud"; providerName: string } {
  const trimmed = providerId.trim();
  if (/^voxa(?:[-_ ]?3d)?$/i.test(trimmed)) {
    return { origin: "voxa3d", providerName: "Voxa3D" };
  }
  return { origin: "cloud", providerName: trimmed };
}

function creditsHasBlendOrigin(creditsText: string | null, relPath: string): boolean {
  if (!creditsText) return false;
  const targetCell = `\`${relPath}\``;
  for (const line of creditsText.split(/\r?\n/)) {
    if (line.includes(targetCell) && /`blend:[^`]+`/.test(line)) {
      return true;
    }
  }
  return false;
}

async function readParent(ctx: OpenProjectSession, sourceRev: string | null, rel: string, signal: AbortSignal) {
  const asset = path.posix.basename(rel, "-v1.glb");
  const files = paths(asset);
  const revision = ctx.ledger.getCommittedAttemptByCommandBase(ctx.project.projectId, commandId(asset))?.committedRevision;
  const original = revision && ctx.ledger.getRevision(ctx.project.projectId, revision)?.sourceRev;
  if (!original || !sourceRev || rel !== files.glb) throw new Error("UNTRUSTED_RECIPE");
  const current = await ctx.store.openSourceSnapshot(sourceRev);
  const committed = await ctx.store.openSourceSnapshot(original);
  for (const name of Object.values(files)) {
    const hash = current.files.find(f => f.path === name)?.sha256Hex;
    if (!hash || hash !== committed.files.find(f => f.path === name)?.sha256Hex) throw new Error("PARENT_CONFLICT");
  }
  const [script, json, glb] = await Promise.all([current.readFile(files.py, VERIFIED_SCRIPT_LIMIT),
    current.readFile(files.json, VERIFIED_SCRIPT_LIMIT), current.readFile(rel, GLB_LIMIT)]);
  signal.throwIfAborted();
  if (!script || !json || !glb) throw new Error("MISSING_RECIPE");
  const metadata = savedRecipe.parse(JSON.parse(json.toString()));
  if (sha256Hex(script) !== metadata.scriptHash || sha256Hex(glb) !== metadata.glbHash) throw new Error("PARENT_CONFLICT");
  const recipe: EditableRecipe = { kind: "script", ...metadata, script: script.toString() };
  return { recipe, glb };
}

export class Local3dOps {
  private readonly jobs = new Map<string, Job>();
  private readonly seen = new Map<string, string>();
  private readonly sourceRefs = new Map<string, IssuedSourceRef>();
  private readonly slotPreviewTokens = new Map<string, IssuedSlotPreviewToken>();
  private readonly slotUndoRecords = new Map<string, IssuedSlotUndoRecord>();
  private timer?: NodeJS.Timeout;
  private readonly cleanup = new Set<Promise<void>>();
  constructor(private readonly host: StudioHostOpsContext,
    private readonly options: Pick<StudioHostOptions, "probeLocal3dModel" | "onLocal3dProgress">) {
    if (options.probeLocal3dModel) this.trackCleanup(reapOrphans());
  }

  private trackCleanup(task: Promise<void>) {
    this.cleanup.add(task);
    void task.catch(() => {}).finally(() => this.cleanup.delete(task));
  }

  private project(identity: Identity) {
    const ctx = this.host.requireProject();
    this.host.assertMatchingProjectId(ctx, identity.projectId, identity.sessionId);
    this.host.assertNotClosing(ctx);
    return ctx;
  }

  private check(job: Job, signal = job.controller.signal) {
    signal.throwIfAborted();
    const ctx = this.project(job.state);
    const latest = baseline(ctx, job.request, job.inheritedReference, job.rootSlotIds);
    if (ctx !== job.ctx || latest.sync.workerEpoch !== job.epoch) throw new Error("SESSION_CHANGED");
    if (latest.policy !== job.policy) throw new Error("POLICY_CHANGED");
    return latest;
  }

  private enterStage(job: Job, next: Local3dFailureStage) {
    const now = Date.now();
    const delta = Math.max(0, Math.round(now - job.stageEnteredAtMs));
    job.stageDurationsMs[job.lastStage] = Math.min(86_400_000, (job.stageDurationsMs[job.lastStage] ?? 0) + delta);
    job.lastStage = next;
    job.stageEnteredAtMs = now;
  }

  private snapshotStageDurations(job: Job): Local3dStageDurations | undefined {
    const now = Date.now();
    const delta = Math.max(0, Math.round(now - job.stageEnteredAtMs));
    const merged: Partial<Record<Local3dFailureStage, number>> = {
      ...job.stageDurationsMs,
      [job.lastStage]: Math.min(86_400_000, (job.stageDurationsMs[job.lastStage] ?? 0) + delta),
    };
    const cleaned: Record<string, number> = {};
    for (const [k, v] of Object.entries(merged)) {
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
        cleaned[k] = Math.min(86_400_000, Math.round(v));
      }
    }
    return Object.keys(cleaned).length > 0 ? (cleaned as Local3dStageDurations) : undefined;
  }

  private emit(job: Job, stage: Stage, errorCode?: string, failureDetail?: Local3dFailureDetail) {
    const s = job.state;
    const event: Local3dProgress = {
      projectId: s.projectId,
      sessionId: s.sessionId,
      jobId: s.jobId,
      candidateId: s.candidateId,
      sequence: ++s.sequence,
      stage,
      ...(errorCode ? { errorCode } : {}),
      ...(failureDetail ? { failureDetail } : {}),
    };
    Object.assign(s, event);
    this.options.onLocal3dProgress?.(event);
  }

  private async probe(signal?: AbortSignal) {
    return this.host.blenderExecutor?.probeCapabilities({ verifySandbox: true, ...(signal ? { signal } : {}) })
      .catch(() => undefined);
  }

  private sweepSourceRefs() {
    const now = Date.now();
    for (const [token, entry] of this.sourceRefs) {
      if (entry.expiresAt <= now) this.sourceRefs.delete(token);
    }
    if (this.sourceRefs.size > MAX_SOURCE_REFS) {
      const oldest = [...this.sourceRefs.values()].sort((a, b) => a.issuedAt - b.issuedAt);
      for (const entry of oldest.slice(0, this.sourceRefs.size - MAX_SOURCE_REFS)) {
        this.sourceRefs.delete(entry.token);
      }
    }
  }

  private sweepSlotPreviewTokens() {
    const now = Date.now();
    for (const [token, entry] of this.slotPreviewTokens) {
      if (entry.expiresAt <= now) this.slotPreviewTokens.delete(token);
    }
    if (this.slotPreviewTokens.size > MAX_SLOT_PREVIEW_TOKENS) {
      const oldest = [...this.slotPreviewTokens.values()].sort((a, b) => a.issuedAt - b.issuedAt);
      for (const entry of oldest.slice(0, this.slotPreviewTokens.size - MAX_SLOT_PREVIEW_TOKENS)) {
        this.slotPreviewTokens.delete(entry.token);
      }
    }
  }

  private issueSlotPreviewToken(
    input: Omit<IssuedSlotPreviewToken, "token" | "issuedAt" | "expiresAt">,
  ): IssuedSlotPreviewToken {
    this.sweepSlotPreviewTokens();
    const now = Date.now();
    const token = "sp_" + randomBytes(24).toString("base64url");
    const entry: IssuedSlotPreviewToken = {
      ...input,
      token,
      issuedAt: now,
      expiresAt: now + SLOT_PREVIEW_TOKEN_TTL_MS,
    };
    this.slotPreviewTokens.set(token, entry);
    return entry;
  }

  private sweepSlotUndoRecords() {
    const now = Date.now();
    for (const [token, entry] of this.slotUndoRecords) {
      if (!entry.undoing && (entry.consumed || entry.expiresAt <= now)) {
        this.slotUndoRecords.delete(token);
      }
    }
    if (this.slotUndoRecords.size > MAX_SLOT_UNDO_RECORDS) {
      const oldest = [...this.slotUndoRecords.values()]
        .filter(e => !e.undoing)
        .sort((a, b) => a.issuedAt - b.issuedAt);
      for (const entry of oldest.slice(0, Math.max(0, this.slotUndoRecords.size - MAX_SLOT_UNDO_RECORDS))) {
        this.slotUndoRecords.delete(entry.token);
      }
    }
  }

  private issueSlotUndoRecord(
    input: Omit<IssuedSlotUndoRecord, "token" | "issuedAt" | "expiresAt" | "consumed" | "undoing">,
  ): IssuedSlotUndoRecord {
    this.sweepSlotUndoRecords();
    const now = Date.now();
    const token = "su_" + randomBytes(24).toString("base64url");
    const entry: IssuedSlotUndoRecord = {
      ...input,
      token,
      issuedAt: now,
      expiresAt: now + SLOT_UNDO_TTL_MS,
      consumed: false,
      undoing: false,
    };
    this.slotUndoRecords.set(token, entry);
    return entry;
  }

  private issueSourceRef(input: Omit<IssuedSourceRef, "token" | "recipeDigest" | "issuedAt" | "expiresAt">): IssuedSourceRef {
    this.sweepSourceRefs();
    const now = Date.now();
    const token = "sr_" + randomBytes(24).toString("base64url");
    const recipeDigest = sha256Hex(canonicalJson({
      editKind: input.editKind,
      category: input.category,
      targetRelPath: input.targetRelPath,
      targetGlbSha256: input.targetGlbSha256,
      sourceFiles: input.sourceFiles,
      recipeKind: input.recipe.kind,
      seed: input.recipe.seed,
      preserveNodes: input.recipe.preserveNodes,
      ...(input.recipe.kind === "script"
        ? { scriptHash: input.recipe.scriptHash, params: input.recipe.params ?? null }
        : { recipeId: input.recipe.recipeId, rawRecipeParams: input.recipe.rawRecipeParams }),
    }));
    const entry: IssuedSourceRef = {
      ...input,
      token,
      recipeDigest,
      issuedAt: now,
      expiresAt: now + SOURCE_REF_TTL_MS,
    };
    this.sourceRefs.set(token, entry);
    return entry;
  }

  private async verifySourceRefFiles(
    ctx: OpenProjectSession,
    sourceRev: string,
    ref: IssuedSourceRef,
    signal: AbortSignal,
  ): Promise<Buffer> {
    const snapshot = await ctx.store.openSourceSnapshot(sourceRev);
    const diskOps = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir, { maxFileBytes: GLB_LIMIT });
    let targetGlbBytes: Buffer | null = null;
    for (const file of ref.sourceFiles) {
      signal.throwIfAborted();
      const snapEntry = snapshot.files.find(f => f.path === file.relPath);
      if (!snapEntry || snapEntry.sha256Hex !== file.sha256Hex) {
        throw new Error("PARENT_CONFLICT");
      }
      let diskBytes: Buffer;
      try {
        diskBytes = await diskOps.readBytes(file.relPath, { maxFileBytes: GLB_LIMIT, signal });
      } catch {
        throw new Error("PARENT_CONFLICT");
      }
      if (sha256Hex(diskBytes) !== file.sha256Hex) {
        throw new Error("PARENT_CONFLICT");
      }
      if (file.relPath === ref.targetRelPath) {
        targetGlbBytes = await snapshot.readFile(file.relPath, GLB_LIMIT);
      }
    }
    signal.throwIfAborted();
    if (!targetGlbBytes || sha256Hex(targetGlbBytes) !== ref.targetGlbSha256) {
      throw new Error("PARENT_CONFLICT");
    }
    return targetGlbBytes;
  }

  checkReference(req: Identity & Pick<Local3dWorkerStart, "slotContext">) {
    baseline(this.project(req), req, true);
    return true;
  }

  async capabilities(identity?: Identity) {
    if (identity) this.project(identity);
    const [report, model] = await Promise.all([this.probe(),
      this.options.probeLocal3dModel?.().catch(() => undefined)]);
    let blocked = false;
    if (identity) {
      const ctx = this.project(identity);
      try { baseline(ctx, {}); } catch { blocked = true; }
    }
    return local3dCapabilities(report, this.host.codingSessionFactory && model || unavailable, blocked);
  }

  async resolveModelSource(req: ResolveModelSourceRequest): Promise<ResolveModelSourceResult> {
    const ctx = this.project(req);
    const relPath = req.relPath;
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const projectRow = ctx.ledger.getProject(ctx.project.projectId);
    if (!sync || !projectRow) throw new Error("MISSING_PROJECT");
    const currentSourceRev = sync.previewRev === null
      ? sync.baselineSourceRev
      : ctx.ledger.getRevision(ctx.project.projectId, sync.previewRev)?.sourceRev ?? null;
    if (!currentSourceRev) {
      return {
        relPath, sourceRev: null, origin: "unknown", editKind: "none",
        slotIds: [], canReplaceSlot: false, reasonCode: "missing_file",
      };
    }
    if (req.sourceRev && req.sourceRev !== currentSourceRev) {
      return {
        relPath, sourceRev: currentSourceRev, origin: "unknown", editKind: "none",
        slotIds: [], canReplaceSlot: false, reasonCode: "snapshot_disk_mismatch",
      };
    }
    const snapshot = await ctx.store.openSourceSnapshot(currentSourceRev);
    const diskOps = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir, { maxFileBytes: GLB_LIMIT });
    let diskBytes: Buffer;
    try {
      diskBytes = await diskOps.readBytes(relPath, { maxFileBytes: GLB_LIMIT });
    } catch {
      return {
        relPath, sourceRev: currentSourceRev, origin: "unknown", editKind: "none",
        slotIds: [], canReplaceSlot: false, reasonCode: "missing_file",
      };
    }
    const diskSha256 = sha256Hex(diskBytes);
    const snapEntry = snapshot.files.find(f => f.path === relPath);
    if (!snapEntry || snapEntry.sha256Hex !== diskSha256) {
      return {
        relPath, sourceRev: currentSourceRev, glbSha256: diskSha256,
        origin: "unknown", editKind: "visual_remake_only",
        slotIds: [], canReplaceSlot: false, reasonCode: "snapshot_disk_mismatch",
      };
    }
    const targetGlbSha256 = diskSha256;

    const readVerifiedSnapFile = async (fileRel: string, limit: number): Promise<{
      readonly bytes: Buffer;
      readonly sha256Hex: string;
      readonly tamperedOnDisk: boolean;
    } | null> => {
      const entry = snapshot.files.find(f => f.path === fileRel);
      if (!entry) return null;
      const snapBytes = await snapshot.readFile(fileRel, limit);
      if (!snapBytes || sha256Hex(snapBytes) !== entry.sha256Hex) return null;
      let tamperedOnDisk = false;
      try {
        const disk = await diskOps.readBytes(fileRel, { maxFileBytes: limit });
        if (sha256Hex(disk) !== entry.sha256Hex) tamperedOnDisk = true;
      } catch {
        tamperedOnDisk = true;
      }
      return { bytes: snapBytes, sha256Hex: entry.sha256Hex, tamperedOnDisk };
    };

    const manifestFile = await readVerifiedSnapFile(MANIFEST_REL_PATH, 4 * 1024 * 1024);
    const manifestParsed = manifestFile
      ? (() => {
          try { return AssetsManifestSchema.safeParse(JSON.parse(manifestFile.bytes.toString("utf8"))); }
          catch { return null; }
        })()
      : null;
    const manifest = manifestParsed?.success ? manifestParsed.data : null;

    const slotAdoptionsFile = await readVerifiedSnapFile(SLOT_ADOPTIONS_REL_PATH, 4 * 1024 * 1024);
    const slotAdoptions = slotAdoptionsFile
      ? (() => {
          try {
            const parsed = JSON.parse(slotAdoptionsFile.bytes.toString("utf8")) as {
              schemaVersion?: unknown;
              slots?: Record<string, SlotAdoptionRecordView>;
            } | null;
            return parsed?.schemaVersion === 1 && parsed.slots && typeof parsed.slots === "object"
              ? parsed.slots
              : null;
          } catch { return null; }
        })()
      : null;

    const manifestSlotsAtPath = manifest?.slots.filter(
      s => s.kind === "model3d" && s.adoptedPath.toLowerCase() === relPath.toLowerCase(),
    ) ?? [];
    const manifestMatchingSlots = manifestSlotsAtPath.filter(
      s => s.adoptedPath === relPath && s.adoptedHash.toLowerCase() === targetGlbSha256,
    );
    const adoptionMatchingSlotIds = slotAdoptions
      ? Object.values(slotAdoptions)
          .filter(s => s.primaryGlbRelPath === relPath &&
            s.entries.some(e => e.glbRelPath === relPath && e.glbSha256Hex.toLowerCase() === targetGlbSha256))
          .map(s => s.slotId)
      : [];
    const slotIds = [...new Set([...manifestMatchingSlots.map(s => s.slotId), ...adoptionMatchingSlotIds])];
    const canReplaceSlot =
      !isOfflineArtSourcePath(relPath) &&
      manifestMatchingSlots.length === 1 &&
      manifestSlotsAtPath.length === 1 &&
      slotIds.length === 1;

    const policies = [projectRow.mediaPolicy, ctx.project.mediaPolicy];
    const policyScopes = slotIds.length > 0 ? slotIds.map(slot => ({ slot })) : [{}];
    const localPolicyBlocked = policyScopes.some(scope => policies.some(p => mediaBlocked(p, "local", scope)));
    const referenceBlocked = policyScopes.some(scope => policies.some(p =>
      mediaBlocked(p, "reference", scope) || mediaBlocked(p, "user", scope)));
    const sourcePolicy = (usesReference: boolean) =>
      JSON.stringify(policies.map(p => local3dPermissionDigest(p, slotIds, usesReference)));
    const policyDigest = sourcePolicy(false);

    const actorRelPath = relPath.replace(/\.glb$/i, ".actor.json");
    const actorFile = await readVerifiedSnapFile(actorRelPath, 2 * 1024 * 1024);
    let actorContract: ActorContractFile | null = null;
    if (actorFile && !actorFile.tamperedOnDisk) {
      try {
        const parsed = validateActorContractFile(JSON.parse(actorFile.bytes.toString("utf8")));
        if (parsed.sourceGlbPath === relPath && parsed.sourceGlbSha256.toLowerCase() === targetGlbSha256) {
          actorContract = parsed;
        }
      } catch {
        // Ignore invalid or unbound .actor.json sidecars.
      }
    }
    const derivedFromHash = actorContract?.originalSourceGlbSha256?.toLowerCase();

    const scriptLimit = {
      reasonCode: "script_too_large_for_text_edit" as const,
      editLimitBytes: RESPONSE_LIMIT,
    };
    const makeResult = (extra: Omit<ResolveModelSourceResult, "relPath" | "sourceRev" | "glbSha256" | "slotIds" | "canReplaceSlot">): ResolveModelSourceResult => ({
      relPath,
      sourceRev: currentSourceRev,
      glbSha256: targetGlbSha256,
      slotIds,
      canReplaceSlot,
      ...extra,
    });

    // 0. Verified workshop single-slot replacement provenance: art-source/workshop-slots/<slotId>.json
    if (manifestMatchingSlots.length === 1) {
      const matchedSlot = manifestMatchingSlots[0]!;
      const slotRecordRel = workshopSlotReplaceRelPath(matchedSlot.slotId);
      const slotRecordFile = await readVerifiedSnapFile(slotRecordRel, 64 * 1024);
      if (slotRecordFile) {
        if (slotRecordFile.tamperedOnDisk) {
          return makeResult({ origin: "blender", editKind: "visual_remake_only", reasonCode: "script_tampered" });
        }
        let parsedSlotRecordRaw: unknown = null;
        try { parsedSlotRecordRaw = JSON.parse(slotRecordFile.bytes.toString("utf8")); } catch { parsedSlotRecordRaw = null; }
        const slotRecordParsed = WorkshopSlotReplaceRecordSchema.safeParse(parsedSlotRecordRaw);
        if (slotRecordParsed.success &&
            slotRecordParsed.data.slotId === matchedSlot.slotId &&
            slotRecordParsed.data.targetRelPath === relPath &&
            slotRecordParsed.data.glbHash === targetGlbSha256) {
          const rec = slotRecordParsed.data;
          const suite = paths(rec.assetId);
          const revision = ctx.ledger.getCommittedAttemptByCommandBase(ctx.project.projectId, rec.commandBase)?.committedRevision;
          const originalSourceRev = revision ? ctx.ledger.getRevision(ctx.project.projectId, revision)?.sourceRev : null;
          if (!originalSourceRev) {
            return makeResult({ origin: "unknown", editKind: "visual_remake_only", reasonCode: "unverified_duplicate_or_copy" });
          }
          const committed = await ctx.store.openSourceSnapshot(originalSourceRev);
          const committedGlbHash = committed.files.find(f => f.path === relPath)?.sha256Hex;
          const committedSlotRecHash = committed.files.find(f => f.path === slotRecordRel)?.sha256Hex;
          const committedJsonHash = committed.files.find(f => f.path === suite.json)?.sha256Hex;
          const jsonFile = await readVerifiedSnapFile(suite.json, VERIFIED_SCRIPT_LIMIT);
          if (!committedGlbHash || committedGlbHash !== targetGlbSha256 ||
              !committedSlotRecHash || committedSlotRecHash !== slotRecordFile.sha256Hex ||
              !jsonFile || jsonFile.tamperedOnDisk ||
              !committedJsonHash || committedJsonHash !== jsonFile.sha256Hex) {
            return makeResult({ origin: "blender", editKind: "visual_remake_only", reasonCode: "script_tampered" });
          }
          let rawJson: unknown = null;
          try { rawJson = JSON.parse(jsonFile.bytes.toString("utf8")); } catch { rawJson = null; }
          const libParsed = savedLibraryRecipe.safeParse(rawJson);
          if (libParsed.success) {
            const meta = libParsed.data;
            if (meta.glbHash !== targetGlbSha256) {
              return makeResult({ origin: "blender", editKind: "visual_remake_only", category: meta.category, reasonCode: "script_tampered" });
            }
            const editableParams = buildEditableParamsFromLibrary(meta.recipeId, meta.rawRecipeParams);
            if (!editableParams) {
              return makeResult({
                origin: "blender", editKind: "visual_remake_only", category: meta.category,
                recipeId: meta.recipeId, reasonCode: "script_incompatible",
              });
            }
            if (localPolicyBlocked || (meta.referenceHash && referenceBlocked)) {
              return makeResult({
                origin: "blender", editKind: "none", category: meta.category,
                recipeId: meta.recipeId, reasonCode: "policy_blocked",
              });
            }
            const issued = this.issueSourceRef({
              projectId: req.projectId,
              sessionId: req.sessionId,
              ctx,
              epoch: sync.workerEpoch,
              sourceRev: currentSourceRev,
              targetRelPath: relPath,
              targetGlbSha256,
              policyDigest: sourcePolicy(Boolean(meta.referenceHash)),
              editKind: "params_only",
              category: meta.category,
              slotIds,
              canReplaceSlot,
              recipe: { kind: "library", ...meta, params: editableParams },
              sourceFiles: [
                { relPath, sha256Hex: targetGlbSha256 },
                { relPath: slotRecordRel, sha256Hex: slotRecordFile.sha256Hex },
                { relPath: suite.json, sha256Hex: jsonFile.sha256Hex },
              ],
            });
            return makeResult({
              origin: "blender",
              editKind: "params_only",
              sourceRef: issued.token,
              params: editableParams,
              category: meta.category,
              recipeId: meta.recipeId,
              reasonCode: "verified_workshop_recipe",
            });
          }
          const scriptMetaParsed = savedRecipe.safeParse(rawJson);
          if (!scriptMetaParsed.success) {
            return makeResult({ origin: "blender", editKind: "visual_remake_only", reasonCode: "script_tampered" });
          }
          const meta = scriptMetaParsed.data;
          const committedPyHash = committed.files.find(f => f.path === suite.py)?.sha256Hex;
          const pyFile = await readVerifiedSnapFile(suite.py, VERIFIED_SCRIPT_LIMIT);
          if (!pyFile) {
            return makeResult({ origin: "blender", editKind: "visual_remake_only", category: meta.category, reasonCode: "inline_script_missing" });
          }
          if (pyFile.tamperedOnDisk || !committedPyHash || committedPyHash !== pyFile.sha256Hex ||
              pyFile.sha256Hex !== meta.scriptHash || meta.glbHash !== targetGlbSha256) {
            return makeResult({ origin: "blender", editKind: "visual_remake_only", category: meta.category, reasonCode: "script_tampered" });
          }
          const scriptText = pyFile.bytes.toString("utf8");
          const compat = isWorkshopScriptCompatible(scriptText, meta.preserveNodes, meta.params);
          if (!compat.ok) {
            return makeResult({ origin: "blender", editKind: "visual_remake_only", category: meta.category,
              ...(compat.reason === "SCRIPT_TOO_LARGE_FOR_TEXT_EDIT" ? scriptLimit : { reasonCode: "script_incompatible" }) });
          }
          if (localPolicyBlocked || (meta.referenceHash && referenceBlocked)) {
            return makeResult({ origin: "blender", editKind: "none", category: meta.category, reasonCode: "policy_blocked" });
          }
          const issued = this.issueSourceRef({
            projectId: req.projectId,
            sessionId: req.sessionId,
            ctx,
            epoch: sync.workerEpoch,
            sourceRev: currentSourceRev,
            targetRelPath: relPath,
            targetGlbSha256,
            policyDigest: sourcePolicy(Boolean(meta.referenceHash)),
            editKind: compat.paramsOnly ? "params_only" : "script_refine",
            category: meta.category,
            slotIds,
            canReplaceSlot,
            recipe: { kind: "script", ...meta, preserveNodes: compat.preserveNodes, script: scriptText },
            sourceFiles: [
              { relPath, sha256Hex: targetGlbSha256 },
              { relPath: slotRecordRel, sha256Hex: slotRecordFile.sha256Hex },
              { relPath: suite.json, sha256Hex: jsonFile.sha256Hex },
              { relPath: suite.py, sha256Hex: pyFile.sha256Hex },
            ],
          });
          return makeResult({
            origin: "blender",
            editKind: compat.paramsOnly ? "params_only" : "script_refine",
            sourceRef: issued.token,
            ...(meta.params ? { params: meta.params } : {}),
            category: meta.category,
            ...(compat.paramsOnly ? scriptLimit : { reasonCode: "verified_workshop_recipe" }),
          });
        }
      }
    }

    // 1. Workshop saved model suite: assets/models/local-<32hex>-v1.glb + art-source/local-<32hex>/v1.{json,py?}
    const workshopMatch = LOCAL_WORKSHOP_MODEL_RE.exec(relPath);
    if (workshopMatch) {
      const asset = workshopMatch[1]!;
      const suite = paths(asset);
      const revision = ctx.ledger.getCommittedAttemptByCommandBase(ctx.project.projectId, commandId(asset))?.committedRevision;
      const originalSourceRev = revision ? ctx.ledger.getRevision(ctx.project.projectId, revision)?.sourceRev : null;
      if (!originalSourceRev) {
        return makeResult({
          origin: "unknown",
          editKind: "visual_remake_only",
          reasonCode: "unverified_duplicate_or_copy",
        });
      }
      const committed = await ctx.store.openSourceSnapshot(originalSourceRev);
      const committedGlbHash = committed.files.find(f => f.path === suite.glb)?.sha256Hex;
      const committedJsonHash = committed.files.find(f => f.path === suite.json)?.sha256Hex;
      const jsonFile = await readVerifiedSnapFile(suite.json, VERIFIED_SCRIPT_LIMIT);
      if (!committedGlbHash || committedGlbHash !== targetGlbSha256 || !jsonFile ||
          jsonFile.tamperedOnDisk || !committedJsonHash || committedJsonHash !== jsonFile.sha256Hex) {
        return makeResult({
          origin: "blender",
          editKind: "visual_remake_only",
          reasonCode: "script_tampered",
        });
      }
      let rawJson: unknown;
      try { rawJson = JSON.parse(jsonFile.bytes.toString("utf8")); } catch { rawJson = null; }
      const libParsed = savedLibraryRecipe.safeParse(rawJson);
      if (libParsed.success) {
        const meta = libParsed.data;
        if (meta.glbHash !== targetGlbSha256) {
          return makeResult({ origin: "blender", editKind: "visual_remake_only", category: meta.category, reasonCode: "script_tampered" });
        }
        const editableParams = buildEditableParamsFromLibrary(meta.recipeId, meta.rawRecipeParams);
        if (!editableParams) {
          return makeResult({
            origin: "blender", editKind: "visual_remake_only", category: meta.category,
            recipeId: meta.recipeId, reasonCode: "script_incompatible",
          });
        }
        if (localPolicyBlocked || (meta.referenceHash && referenceBlocked)) {
          return makeResult({
            origin: "blender", editKind: "none", category: meta.category,
            recipeId: meta.recipeId, reasonCode: "policy_blocked",
          });
        }
        const issued = this.issueSourceRef({
          projectId: req.projectId,
          sessionId: req.sessionId,
          ctx,
          epoch: sync.workerEpoch,
          sourceRev: currentSourceRev,
          targetRelPath: relPath,
          targetGlbSha256,
          policyDigest: sourcePolicy(Boolean(meta.referenceHash)),
          editKind: "params_only",
          category: meta.category,
          slotIds,
          canReplaceSlot,
          recipe: { kind: "library", ...meta, params: editableParams },
          sourceFiles: [
            { relPath: suite.glb, sha256Hex: targetGlbSha256 },
            { relPath: suite.json, sha256Hex: jsonFile.sha256Hex },
          ],
        });
        return makeResult({
          origin: "blender",
          editKind: "params_only",
          sourceRef: issued.token,
          params: editableParams,
          category: meta.category,
          recipeId: meta.recipeId,
          reasonCode: "verified_workshop_recipe",
        });
      }

      const scriptMetaParsed = savedRecipe.safeParse(rawJson);
      if (!scriptMetaParsed.success) {
        return makeResult({ origin: "blender", editKind: "visual_remake_only", reasonCode: "script_tampered" });
      }
      const meta = scriptMetaParsed.data;
      const committedPyHash = committed.files.find(f => f.path === suite.py)?.sha256Hex;
      const pyFile = await readVerifiedSnapFile(suite.py, VERIFIED_SCRIPT_LIMIT);
      if (!pyFile) {
        return makeResult({ origin: "blender", editKind: "visual_remake_only", category: meta.category, reasonCode: "inline_script_missing" });
      }
      if (pyFile.tamperedOnDisk || !committedPyHash || committedPyHash !== pyFile.sha256Hex ||
          pyFile.sha256Hex !== meta.scriptHash || meta.glbHash !== targetGlbSha256) {
        return makeResult({ origin: "blender", editKind: "visual_remake_only", category: meta.category, reasonCode: "script_tampered" });
      }
      const scriptText = pyFile.bytes.toString("utf8");
      const compat = isWorkshopScriptCompatible(scriptText, meta.preserveNodes, meta.params);
      if (!compat.ok) {
        return makeResult({ origin: "blender", editKind: "visual_remake_only", category: meta.category,
          ...(compat.reason === "SCRIPT_TOO_LARGE_FOR_TEXT_EDIT" ? scriptLimit : { reasonCode: "script_incompatible" }) });
      }
      if (localPolicyBlocked || (meta.referenceHash && referenceBlocked)) {
        return makeResult({ origin: "blender", editKind: "none", category: meta.category, reasonCode: "policy_blocked" });
      }
      const issued = this.issueSourceRef({
        projectId: req.projectId,
        sessionId: req.sessionId,
        ctx,
        epoch: sync.workerEpoch,
        sourceRev: currentSourceRev,
        targetRelPath: relPath,
        targetGlbSha256,
        policyDigest: sourcePolicy(Boolean(meta.referenceHash)),
        editKind: compat.paramsOnly ? "params_only" : "script_refine",
        category: meta.category,
        slotIds,
        canReplaceSlot,
        recipe: { kind: "script", ...meta, preserveNodes: compat.preserveNodes, script: scriptText },
        sourceFiles: [
          { relPath: suite.glb, sha256Hex: targetGlbSha256 },
          { relPath: suite.json, sha256Hex: jsonFile.sha256Hex },
          { relPath: suite.py, sha256Hex: pyFile.sha256Hex },
        ],
      });
      return makeResult({
        origin: "blender",
        editKind: compat.paramsOnly ? "params_only" : "script_refine",
        sourceRef: issued.token,
        ...(meta.params ? { params: meta.params } : {}),
        category: meta.category,
        ...(compat.paramsOnly ? scriptLimit : { reasonCode: "verified_workshop_recipe" }),
      });
    }

    // 2. Adopted main-creation Blender job & verified derivation chain (PR 3 provenance + legacy job proof)
    const persistedJobs = await readPersistedAssetJobsReadOnly(ctx);
    let sawUnverifiedBlenderSlotForTarget = false;
    if (slotAdoptions && !slotAdoptionsFile?.tamperedOnDisk) {
      for (const slot of Object.values(slotAdoptions)) {
        if (slot.track !== "blender-managed") continue;
        const directEntry = slot.entries.find(
          e => e.glbRelPath === relPath && e.glbSha256Hex.toLowerCase() === targetGlbSha256,
        );
        const derivedEntry = derivedFromHash
          ? slot.entries.find(e => e.glbSha256Hex.toLowerCase() === derivedFromHash)
          : undefined;
        const matchedJob = persistedJobs.find(
          job => job.track === "blender-managed" &&
            job.adopted === true &&
            job.blenderReceipt?.status === "completed" &&
            matchesAdoptedJobSlot(slot, job),
        );
        const directRawMatch = Boolean(
          matchedJob?.blenderReceipt?.rawGlbRelPath === relPath &&
          matchedJob.rawHashes?.[relPath]?.toLowerCase() === targetGlbSha256,
        );
        const derivedRawMatch = Boolean(
          derivedFromHash &&
          matchedJob?.blenderReceipt?.rawGlbRelPath &&
          matchedJob.rawHashes?.[matchedJob.blenderReceipt.rawGlbRelPath]?.toLowerCase() === derivedFromHash,
        );
        const matchesThisTarget = Boolean(directEntry || derivedEntry || directRawMatch || derivedRawMatch);
        if (!matchesThisTarget) continue;

        if (!matchedJob) {
          sawUnverifiedBlenderSlotForTarget = true;
          continue;
        }
        const ledgerProvesAdoption =
          sync.previewRev !== null ||
          (matchedJob.adoptedCasVersion !== undefined && matchedJob.adoptedCasVersion <= sync.casVersion);
        if (!ledgerProvesAdoption) {
          sawUnverifiedBlenderSlotForTarget = true;
          continue;
        }
        const receipt = matchedJob.blenderReceipt!;
        const baseSourceFiles: Array<{ relPath: string; sha256Hex: string }> = [
          { relPath, sha256Hex: targetGlbSha256 },
          { relPath: SLOT_ADOPTIONS_REL_PATH, sha256Hex: slotAdoptionsFile!.sha256Hex },
          ...(actorContract && actorFile ? [{ relPath: actorRelPath, sha256Hex: actorFile.sha256Hex }] : []),
        ];

        // 2A. PR 3 art-source/<assetId>/<version>/provenance.json
        if (slot.provenanceRelPath) {
          if (!isOfflineArtSourcePath(slot.provenanceRelPath)) {
            return makeResult({ origin: "blender", editKind: "visual_remake_only", reasonCode: "script_tampered" });
          }
          const provFile = await readVerifiedSnapFile(slot.provenanceRelPath, 1024 * 1024);
          if (!provFile || provFile.tamperedOnDisk ||
              (slot.provenanceSha256Hex && provFile.sha256Hex !== slot.provenanceSha256Hex)) {
            return makeResult({ origin: "blender", editKind: "visual_remake_only", reasonCode: "script_tampered" });
          }
          let provJson: unknown;
          try { provJson = JSON.parse(provFile.bytes.toString("utf8")); } catch { provJson = null; }
          const provParsed = BlenderSourceProvenanceSchema.safeParse(provJson);
          if (!provParsed.success) {
            return makeResult({ origin: "blender", editKind: "visual_remake_only", reasonCode: "script_tampered" });
          }
          const prov = provParsed.data;
          const provMatchesArtifact =
            prov.jobKey === matchedJob.jobKey &&
            prov.slotId === matchedJob.slotId &&
            prov.artifacts.artifactDigestHex === matchedJob.artifactDigestHex &&
            (
              (prov.artifacts.primaryGlbRelPath === relPath && prov.artifacts.primaryGlbSha256Hex === targetGlbSha256) ||
              (prov.artifacts.rawGlbRelPath === relPath && prov.artifacts.rawGlbSha256Hex === targetGlbSha256) ||
              prov.artifacts.lodEntries.some(e => e.glbRelPath === relPath && e.glbSha256Hex === targetGlbSha256) ||
              Boolean(derivedFromHash && (
                prov.artifacts.primaryGlbSha256Hex === derivedFromHash ||
                prov.artifacts.rawGlbSha256Hex === derivedFromHash ||
                prov.artifacts.lodEntries.some(e => e.glbSha256Hex === derivedFromHash)
              ))
            );
          if (!provMatchesArtifact) {
            return makeResult({ origin: "blender", editKind: "visual_remake_only", category: prov.category, reasonCode: "script_tampered" });
          }

          if (prov.mode === "parametric-library") {
            const licenseRecipe = extractLibraryRecipeIdFromLicense(receipt.validation.licenseProvenance);
            if (!prov.recipeId || (licenseRecipe && licenseRecipe !== prov.recipeId)) {
              return makeResult({ origin: "blender", editKind: "visual_remake_only", category: prov.category, reasonCode: "script_tampered" });
            }
            const editableParams = buildEditableParamsFromLibrary(prov.recipeId, prov.params.actual);
            if (!editableParams) {
              return makeResult({
                origin: "blender", editKind: "visual_remake_only", category: prov.category,
                recipeId: prov.recipeId, reasonCode: "script_incompatible",
              });
            }
            if (localPolicyBlocked) {
              return makeResult({
                origin: "blender", editKind: "none", category: prov.category,
                recipeId: prov.recipeId, reasonCode: "policy_blocked",
              });
            }
            const libRecipe: EditableRecipe = {
              kind: "library",
              version: 1,
              mode: "parametric-library",
              recipeId: prov.recipeId,
              rawRecipeParams: structuredClone(prov.params.actual),
              category: prov.category,
              seed: prov.seed,
              glbHash: targetGlbSha256,
              origin: "strict-original",
              blenderVersion: prov.toolVersions.blenderVersion,
              optimizerVersion: prov.toolVersions.optimizerVersion,
              maxTriangles: triangles(prov.category),
              params: editableParams,
              preserveNodes: prov.preserveNodes,
            };
            if (libRecipe.preserveNodes.length === 0) {
              return makeResult({
                origin: "blender", editKind: "visual_remake_only", category: prov.category,
                recipeId: prov.recipeId, reasonCode: "script_incompatible",
              });
            }
            const issued = this.issueSourceRef({
              projectId: req.projectId,
              sessionId: req.sessionId,
              ctx,
              epoch: sync.workerEpoch,
              sourceRev: currentSourceRev,
              targetRelPath: relPath,
              targetGlbSha256,
              policyDigest,
              editKind: "params_only",
              category: prov.category,
              slotIds,
              canReplaceSlot,
              recipe: libRecipe,
              sourceFiles: [
                ...baseSourceFiles,
                { relPath: slot.provenanceRelPath, sha256Hex: provFile.sha256Hex },
              ],
            });
            return makeResult({
              origin: "blender",
              editKind: "params_only",
              sourceRef: issued.token,
              params: editableParams,
              category: prov.category,
              recipeId: prov.recipeId,
              reasonCode: "verified_blender_library_recipe",
            });
          }

          // prov.mode === "sandboxed-script"
          if (!prov.scriptRelPath || !prov.scriptSourceSha256) {
            return makeResult({
              origin: "blender",
              editKind: "visual_remake_only",
              category: prov.category,
              reasonCode: prov.artifacts.rawBlendRelPath ? "blend_only_no_script" : "inline_script_missing",
            });
          }
          const scriptFile = await readVerifiedSnapFile(prov.scriptRelPath, VERIFIED_SCRIPT_LIMIT);
          if (!scriptFile) {
            return makeResult({ origin: "blender", editKind: "visual_remake_only", category: prov.category, reasonCode: "inline_script_missing" });
          }
          if (scriptFile.tamperedOnDisk ||
              scriptFile.sha256Hex !== prov.scriptSourceSha256 ||
              (matchedJob.assetReceipt?.scriptSourceSha256 && matchedJob.assetReceipt.scriptSourceSha256 !== prov.scriptSourceSha256)) {
            return makeResult({ origin: "blender", editKind: "visual_remake_only", category: prov.category, reasonCode: "script_tampered" });
          }
          for (const inputItem of prov.inputs) {
            const inFile = await readVerifiedSnapFile(inputItem.relPath, 32 * 1024 * 1024);
            if (!inFile || inFile.tamperedOnDisk || inFile.sha256Hex !== inputItem.sha256Hex) {
              return makeResult({ origin: "blender", editKind: "visual_remake_only", category: prov.category, reasonCode: "script_tampered" });
            }
          }
          if (prov.inputs.length > 0) {
            return makeResult({ origin: "blender", editKind: "visual_remake_only", category: prov.category, reasonCode: "script_incompatible" });
          }
          const scriptText = scriptFile.bytes.toString("utf8");
          const editableParams = prov.params.editable ?? synthesizeEditableScriptParams(scriptText, prov.params.actual);
          const compat = isWorkshopScriptCompatible(scriptText, prov.preserveNodes, editableParams);
          if (!compat.ok) {
            return makeResult({ origin: "blender", editKind: "visual_remake_only", category: prov.category,
              ...(compat.reason === "SCRIPT_TOO_LARGE_FOR_TEXT_EDIT" ? scriptLimit : { reasonCode: "script_incompatible" }) });
          }
          if (localPolicyBlocked) {
            return makeResult({ origin: "blender", editKind: "none", category: prov.category, reasonCode: "policy_blocked" });
          }
          const scriptRecipe: EditableRecipe = {
            kind: "script",
            version: 1,
            mode: "sandboxed-script",
            category: prov.category,
            seed: prov.seed,
            scriptHash: prov.scriptSourceSha256,
            glbHash: targetGlbSha256,
            origin: "strict-original",
            blenderVersion: prov.toolVersions.blenderVersion,
            optimizerVersion: prov.toolVersions.optimizerVersion,
            maxTriangles: triangles(prov.category),
            ...(editableParams ? { params: editableParams } : {}),
            preserveNodes: compat.preserveNodes,
            script: scriptText,
          };
          const issued = this.issueSourceRef({
            projectId: req.projectId,
            sessionId: req.sessionId,
            ctx,
            epoch: sync.workerEpoch,
            sourceRev: currentSourceRev,
            targetRelPath: relPath,
            targetGlbSha256,
            policyDigest,
            editKind: compat.paramsOnly ? "params_only" : "script_refine",
            category: prov.category,
            slotIds,
            canReplaceSlot,
            recipe: scriptRecipe,
            sourceFiles: [
              ...baseSourceFiles,
              { relPath: slot.provenanceRelPath, sha256Hex: provFile.sha256Hex },
              { relPath: prov.scriptRelPath, sha256Hex: scriptFile.sha256Hex },
            ],
          });
          return makeResult({
            origin: "blender",
            editKind: compat.paramsOnly ? "params_only" : "script_refine",
            sourceRef: issued.token,
            ...(editableParams ? { params: editableParams } : {}),
            category: prov.category,
            ...(compat.paramsOnly ? scriptLimit : { reasonCode: "verified_blender_provenance" }),
          });
        }

        // 2B. Legacy main-creation Blender job (pre-PR3, no provenance.json)
        const legacyRecipeId = receipt.mode === "parametric-library"
          ? extractLibraryRecipeIdFromLicense(receipt.validation.licenseProvenance)
          : undefined;
        const legacyCategory = inferLocal3dCategory({
          ...(legacyRecipeId ? { recipeId: legacyRecipeId } : {}),
          ...(actorContract?.role ? { actorRole: actorContract.role } : {}),
          preserveNodes: receipt.validation.preservedNodeNames,
          slotId: matchedJob.slotId,
          ...(manifestMatchingSlots[0]?.label ? { slotLabel: manifestMatchingSlots[0].label } : {}),
          glbRelPath: relPath,
        });
        if (receipt.mode === "parametric-library") {
          if (!legacyRecipeId) {
            return makeResult({ origin: "blender", editKind: "visual_remake_only", category: legacyCategory, reasonCode: "script_incompatible" });
          }
          const rawActual = matchedJob.adoptedParams ?? {};
          const editableParams = buildEditableParamsFromLibrary(legacyRecipeId, rawActual);
          if (!editableParams) {
            return makeResult({
              origin: "blender", editKind: "visual_remake_only", category: legacyCategory,
              recipeId: legacyRecipeId, reasonCode: "script_incompatible",
            });
          }
          if (localPolicyBlocked) {
            return makeResult({
              origin: "blender", editKind: "none", category: legacyCategory,
              recipeId: legacyRecipeId, reasonCode: "policy_blocked",
            });
          }
          const preserveNodes = receipt.validation.preservedNodeNames;
          if (!preserveNodes.length || !Local3dPreserveNodesSchema.safeParse(preserveNodes).success) {
            return makeResult({
              origin: "blender", editKind: "visual_remake_only", category: legacyCategory,
              recipeId: legacyRecipeId, reasonCode: "script_incompatible",
            });
          }
          const libRecipe: EditableRecipe = {
            kind: "library",
            version: 1,
            mode: "parametric-library",
            recipeId: legacyRecipeId,
            rawRecipeParams: structuredClone(rawActual),
            category: legacyCategory,
            seed: receipt.seed,
            glbHash: targetGlbSha256,
            origin: "strict-original",
            blenderVersion: receipt.blenderVersion ?? "unknown",
            optimizerVersion: receipt.optimizerVersion,
            maxTriangles: triangles(legacyCategory),
            params: editableParams,
            preserveNodes,
          };
          const issued = this.issueSourceRef({
            projectId: req.projectId,
            sessionId: req.sessionId,
            ctx,
            epoch: sync.workerEpoch,
            sourceRev: currentSourceRev,
            targetRelPath: relPath,
            targetGlbSha256,
            policyDigest,
            editKind: "params_only",
            category: legacyCategory,
            slotIds,
            canReplaceSlot,
            recipe: libRecipe,
            sourceFiles: baseSourceFiles,
          });
          return makeResult({
            origin: "blender",
            editKind: "params_only",
            sourceRef: issued.token,
            params: editableParams,
            category: legacyCategory,
            recipeId: legacyRecipeId,
            reasonCode: "verified_blender_library_recipe",
          });
        }

        // Legacy sandboxed-script job
        const expectedScriptSha = matchedJob.assetReceipt?.scriptSourceSha256;
        if (!matchedJob.sourcePath || !expectedScriptSha) {
          return makeResult({
            origin: "blender",
            editKind: "visual_remake_only",
            category: legacyCategory,
            reasonCode: receipt.rawBlendRelPath ? "blend_only_no_script" : "inline_script_missing",
          });
        }
        const legacyScriptFile = await readVerifiedSnapFile(matchedJob.sourcePath, VERIFIED_SCRIPT_LIMIT);
        if (!legacyScriptFile) {
          return makeResult({ origin: "blender", editKind: "visual_remake_only", category: legacyCategory, reasonCode: "inline_script_missing" });
        }
        if (legacyScriptFile.tamperedOnDisk || legacyScriptFile.sha256Hex !== expectedScriptSha) {
          return makeResult({ origin: "blender", editKind: "visual_remake_only", category: legacyCategory, reasonCode: "script_tampered" });
        }
        const inputHashes = matchedJob.assetReceipt?.inputAssetHashes ?? {};
        for (const [name, inputRel] of Object.entries(matchedJob.sourceInputs ?? {})) {
          const expected = inputHashes[name];
          const inFile = await readVerifiedSnapFile(inputRel, 32 * 1024 * 1024);
          if (!expected || !inFile || inFile.tamperedOnDisk || inFile.sha256Hex !== expected) {
            return makeResult({ origin: "blender", editKind: "visual_remake_only", category: legacyCategory, reasonCode: "script_tampered" });
          }
        }
        if (Object.keys(inputHashes).length > 0) {
          return makeResult({ origin: "blender", editKind: "visual_remake_only", category: legacyCategory, reasonCode: "script_incompatible" });
        }
        const legacyScript = legacyScriptFile.bytes.toString("utf8");
        const editableParams = synthesizeEditableScriptParams(legacyScript, matchedJob.adoptedParams);
        const compat = isWorkshopScriptCompatible(legacyScript, receipt.validation.preservedNodeNames, editableParams);
        if (!compat.ok) {
          return makeResult({ origin: "blender", editKind: "visual_remake_only", category: legacyCategory,
            ...(compat.reason === "SCRIPT_TOO_LARGE_FOR_TEXT_EDIT" ? scriptLimit : { reasonCode: "script_incompatible" }) });
        }
        if (localPolicyBlocked) {
          return makeResult({ origin: "blender", editKind: "none", category: legacyCategory, reasonCode: "policy_blocked" });
        }
        const legacyRecipe: EditableRecipe = {
          kind: "script",
          version: 1,
          mode: "sandboxed-script",
          category: legacyCategory,
          seed: receipt.seed,
          scriptHash: expectedScriptSha,
          glbHash: targetGlbSha256,
          origin: "strict-original",
          blenderVersion: receipt.blenderVersion ?? "unknown",
          optimizerVersion: receipt.optimizerVersion,
          maxTriangles: triangles(legacyCategory),
          ...(editableParams ? { params: editableParams } : {}),
          preserveNodes: compat.preserveNodes,
          script: legacyScript,
        };
        const issued = this.issueSourceRef({
          projectId: req.projectId,
          sessionId: req.sessionId,
          ctx,
          epoch: sync.workerEpoch,
          sourceRev: currentSourceRev,
          targetRelPath: relPath,
          targetGlbSha256,
          policyDigest,
          editKind: compat.paramsOnly ? "params_only" : "script_refine",
          category: legacyCategory,
          slotIds,
          canReplaceSlot,
          recipe: legacyRecipe,
          sourceFiles: [
            ...baseSourceFiles,
            { relPath: matchedJob.sourcePath, sha256Hex: legacyScriptFile.sha256Hex },
          ],
        });
        return makeResult({
          origin: "blender",
          editKind: compat.paramsOnly ? "params_only" : "script_refine",
          sourceRef: issued.token,
          ...(editableParams ? { params: editableParams } : {}),
          category: legacyCategory,
          ...(compat.paramsOnly ? scriptLimit : { reasonCode: "verified_legacy_blender_script" }),
        });
      }
    }

    if (sawUnverifiedBlenderSlotForTarget) {
      return makeResult({
        origin: "unknown",
        editKind: "visual_remake_only",
        reasonCode: "unverified_duplicate_or_copy",
      });
    }

    // 3. Detect unverified copy of another verified local/Blender GLB at a different path (no valid derivation)
    const copiedFromOtherVerifiedPath = snapshot.files.some(
      f => f.path !== relPath &&
        f.sha256Hex === targetGlbSha256 &&
        (LOCAL_WORKSHOP_MODEL_RE.test(f.path) || f.path.startsWith("assets/blender/jobs/")),
    );

    // 4. Completed media journal receipts + project manifest + CREDITS.md .blend conversion evidence
    type OriginEvidence = {
      readonly origin: Exclude<ModelSourceOrigin, "unknown">;
      readonly providerName?: string;
      readonly reasonCode: ModelSourceReasonCode;
    };
    const signals: OriginEvidence[] = [];

    const journal = this.host.getMediaContext?.()?.mediaJobJournal;
    if (journal) {
      const completedJobs = journal.listJobs({
        projectId: ctx.project.projectId,
        kind: "model3d",
        status: "completed",
      });
      for (const job of completedJobs) {
        const hash = job.contentHash?.toLowerCase();
        if (!hash) continue;
        if (hash === targetGlbSha256 || (derivedFromHash && hash === derivedFromHash)) {
          const classified = classifyCloudProvider(job.providerId);
          signals.push({
            origin: classified.origin,
            providerName: classified.providerName,
            reasonCode: "cloud_generated",
          });
        }
      }
    }

    const creditsFile = await readVerifiedSnapFile("CREDITS.md", 1024 * 1024);
    const hasBlendCredit = creditsHasBlendOrigin(
      creditsFile && !creditsFile.tamperedOnDisk ? creditsFile.bytes.toString("utf8") : null,
      relPath,
    );
    if (hasBlendCredit) {
      signals.push({ origin: "blender", reasonCode: "blend_only_no_script" });
    }

    for (const slot of manifestMatchingSlots) {
      const prov = slot.provenance;
      if (prov.source === "user-upload") {
        if (prov.license === "See the source .blend file") {
          signals.push({ origin: "blender", reasonCode: "blend_only_no_script" });
        } else {
          signals.push({ origin: "user-upload", reasonCode: "user_uploaded" });
        }
      } else if (prov.source === "generated" && prov.provider?.trim()) {
        const classified = classifyCloudProvider(prov.provider);
        signals.push({
          origin: classified.origin,
          providerName: classified.providerName,
          reasonCode: "cloud_generated",
        });
      }
    }

    const inferredCategory = actorContract?.role || manifestMatchingSlots.length > 0
      ? inferLocal3dCategory({
          ...(actorContract?.role ? { actorRole: actorContract.role } : {}),
          ...(manifestMatchingSlots[0]?.slotId ? { slotId: manifestMatchingSlots[0].slotId } : {}),
          ...(manifestMatchingSlots[0]?.label ? { slotLabel: manifestMatchingSlots[0].label } : {}),
          glbRelPath: relPath,
        })
      : undefined;

    if (signals.length > 0) {
      const uniqueKeys = new Set(signals.map(s => `${s.origin}:${s.providerName ?? ""}`));
      if (uniqueKeys.size > 1) {
        return makeResult({
          origin: "unknown",
          editKind: "visual_remake_only",
          ...(inferredCategory ? { category: inferredCategory } : {}),
          reasonCode: "conflicting_evidence",
        });
      }
      const agreed = signals[0]!;
      return makeResult({
        origin: agreed.origin,
        ...(agreed.providerName ? { providerName: agreed.providerName } : {}),
        editKind: "visual_remake_only",
        ...(inferredCategory ? { category: inferredCategory } : {}),
        reasonCode: agreed.reasonCode,
      });
    }

    if (copiedFromOtherVerifiedPath) {
      return makeResult({
        origin: "unknown",
        editKind: "visual_remake_only",
        ...(inferredCategory ? { category: inferredCategory } : {}),
        reasonCode: "unverified_duplicate_or_copy",
      });
    }

    return makeResult({
      origin: "unknown",
      editKind: "visual_remake_only",
      ...(inferredCategory ? { category: inferredCategory } : {}),
      reasonCode: "no_verified_evidence",
    });
  }

  start(request: Local3dWorkerStart): StartLocal3dResult {
    const ctx = this.project(request);
    const fingerprint = sha256Hex(canonicalJson(request));
    const existing = this.seen.get(request.idempotencyKey);
    if (existing) {
      const previous = this.jobs.get(existing);
      if (!previous) throw new Error("CANDIDATE_EXPIRED");
      if (previous.fingerprint !== fingerprint) throw new Error("IDEMPOTENCY_CONFLICT");
      return previous.result;
    }
    this.sweep();
    this.sweepSourceRefs();
    if (active.size >= 2) throw new Error("LOCAL_3D_BUSY");

    const parent = request.parentCandidateId ? this.get({ ...request, candidateId: request.parentCandidateId }) : undefined;
    if (parent && (!parent.recipe || parent.state.stage !== "preview_ready" || parent.state.category !== request.category)) {
      throw new Error("INVALID_PARENT");
    }
    if (parent?.recipe?.kind === "library" && !request.paramOverrides) {
      throw new Error("PARAMS_ONLY_SOURCE");
    }

    let sourceRef: IssuedSourceRef | undefined;
    if (request.parentSourceRef) {
      const issued = this.sourceRefs.get(request.parentSourceRef);
      if (!issued || issued.expiresAt <= Date.now()) {
        throw new Error("SOURCE_REF_EXPIRED");
      }
      if (issued.ctx !== ctx || issued.projectId !== request.projectId || issued.sessionId !== request.sessionId) {
        throw new Error("SOURCE_REF_EXPIRED");
      }
      if (issued.category !== request.category) {
        throw new Error("INVALID_PARENT");
      }
      if (issued.editKind === "params_only" && !request.paramOverrides) {
        throw new Error("PARAMS_ONLY_SOURCE");
      }
      sourceRef = issued;
    }

    const inheritedRootSlotIds = [...new Set([
      ...(parent?.rootSlotIds ?? sourceRef?.slotIds ?? []),
      ...(parent?.request.slotContext ? [parent.request.slotContext.slotId] : []),
    ])];
    const inheritedReference = Boolean(
      parent?.inheritedReference ||
      parent?.recipe?.referenceHash ||
      parent?.request.referenceImage ||
      sourceRef?.recipe.referenceHash,
    );
    const { policy, sync, sourceRev } = baseline(ctx, request, inheritedReference, inheritedRootSlotIds);
    if (sourceRef) {
      if (sync.workerEpoch !== sourceRef.epoch || sourceRev !== sourceRef.sourceRev) {
        throw new Error("SOURCE_REF_EXPIRED");
      }
      if (baseline(ctx, {}, Boolean(sourceRef.recipe.referenceHash), sourceRef.slotIds).policy !== sourceRef.policyDigest) {
        throw new Error("POLICY_CHANGED");
      }
    }

    const rootTarget: Local3dRootTarget | undefined = parent?.rootTarget
      ? structuredClone(parent.rootTarget)
      : sourceRef
        ? {
            assetRelPath: sourceRef.targetRelPath,
            glbSha256: sourceRef.targetGlbSha256,
            sourceRev: sourceRef.sourceRev,
            category: sourceRef.category,
            slotIds: [...sourceRef.slotIds],
            canReplaceSlot: sourceRef.canReplaceSlot,
            editKind: sourceRef.editKind,
            ...(sourceRef.recipe.kind === "library" ? { recipeId: sourceRef.recipe.recipeId } : {}),
          }
        : undefined;

    const preceding = [...active].at(-1);
    const result = { candidateId: randomUUID(), jobId: randomUUID(), queued: Boolean(preceding) };
    const state: Local3dCandidate = {
      ...unavailable, projectId: request.projectId, sessionId: request.sessionId, category: request.category,
      candidateId: result.candidateId, jobId: result.jobId, sequence: 0, stage: preceding ? "queued" : "probing",
      modelCalls: 0, adoptable: false, expectedRevision: sync.previewRev ?? 0, expectedCasVersion: sync.casVersion,
      ...(request.parentCandidateId ? { parentCandidateId: request.parentCandidateId } : {}),
      ...(request.parentAssetRelPath ? { parentAssetRelPath: request.parentAssetRelPath } : {}),
      ...(request.parentSourceRef ? { parentSourceRef: request.parentSourceRef } : {}),
      ...(rootTarget ? { rootTarget: structuredClone(rootTarget) } : {}),
      ...(parent?.state.original ? { original: structuredClone(parent.state.original) } : {}),
    };
    const now = Date.now();
    const job: Job = {
      ctx, state, request: structuredClone(request), fingerprint, result, sourceRev, policy,
      epoch: sync.workerEpoch, controller: new AbortController(), expiresAt: now + jobTimeoutMs,
      touched: now, refs: 0, bytes: 0,
      startedAtMs: now,
      lastStage: "capability",
      stageEnteredAtMs: now,
      stageDurationsMs: {},
      attempt: 1,
      repairRounds: 0,
      settled: Promise.resolve(),
      ...(parent ? { parent } : {}),
      ...(sourceRef ? { sourceRef } : {}),
      ...(rootTarget ? { rootTarget } : {}),
      ...(inheritedRootSlotIds.length > 0 ? { rootSlotIds: [...inheritedRootSlotIds] } : {}),
      ...(inheritedReference ? { inheritedReference: true } : {}),
    };
    if (parent) parent.refs++;
    this.seen.set(request.idempotencyKey, result.candidateId);
    this.jobs.set(result.candidateId, job);
    active.add(job);
    this.emit(job, state.stage);
    let timeout: AbortSignal | undefined;
    const policyWatch = setInterval(() => {
      try { this.check(job); }
      catch { job.controller.abort(); }
    }, 500);
    policyWatch.unref();
    const isParamOnlyRebuild = Boolean(request.paramOverrides && (parent || sourceRef || request.parentAssetRelPath));
    const isLibraryRebuild = Boolean(
      (parent?.recipe?.kind === "library") || (sourceRef?.recipe.kind === "library"),
    );
    const pin = isParamOnlyRebuild
      ? Promise.resolve(undefined)
      : Promise.resolve().then(() => this.options.probeLocal3dModel?.(state.jobId)).catch(() => undefined);
    job.settled = this.host.trackMaintenanceOp(ctx, async ac => {
      const queueSignal = AbortSignal.any([job.controller.signal, ac.signal]);
      if (preceding) {
        await waitForShared(preceding.settled, queueSignal);
        this.check(job, queueSignal);
        this.emit(job, "probing");
      }
      // Execution deadline starts strictly after dequeue so queued wait never burns execution time.
      const execStartedAt = Date.now();
      job.startedAtMs = execStartedAt;
      job.stageEnteredAtMs = execStartedAt;
      job.expiresAt = execStartedAt + jobTimeoutMs;
      timeout = AbortSignal.timeout(jobTimeoutMs);
      const signal = AbortSignal.any([queueSignal, timeout]);
      const [report, model] = await waitForShared(Promise.all([this.probe(signal), pin]), signal);
      if (report?.version) job.blenderVersion = report.version;
      this.check(job, signal);
      if (isParamOnlyRebuild) {
        const mode = isLibraryRebuild ? "parametric-library" : "sandboxed-script";
        if (!report?.available) throw new Error("NO_BLENDER");
        if (!report.gltfExporterAvailable) throw new Error("NO_GLTF_EXPORTER");
        if (report.verificationStatus === "pending" || report.verificationStatus === "verifying") throw new Error("PROBING");
        if (report.verificationStatus === "unsupported") throw new Error("SANDBOX_UNSUPPORTED");
        if (!canRunBlenderJobMode(report, mode)) throw new Error("SANDBOX_UNVERIFIED");
      } else {
        const caps = local3dCapabilities(report, model || unavailable, false);
        if (!caps.eligible || !model || !this.host.codingSessionFactory) throw new Error(caps.reasonCode.toUpperCase());
        if (request.referenceImage && !model.supportsInlineImages) throw new Error("IMAGE_UNSUPPORTED");
        Object.assign(state, model);
      }
      await this.build(job, signal);
      this.check(job, signal);
    }).finally(() => clearInterval(policyWatch)).then(() => this.finish(job, "preview_ready"), async error => {
      // The main process deliberately redacts provider errors. The worker still owns
      // the deadline and can distinguish a slow author from an explicit cancellation.
      const outerTimedOut = Boolean(timeout?.aborted);
      const isBlenderTimeout = error instanceof Local3dStructuredError && error.errorCode === "BLENDER_TIMEOUT";
      const timedOut = outerTimedOut || (!isBlenderTimeout && error?.name === "TimeoutError");
      const aborted = job.controller.signal.aborted || (!timedOut && !isBlenderTimeout && error?.name === "AbortError");
      if (aborted) {
        await this.finish(job, "cancelled");
        return;
      }
      const authoring =
        state.stage === "authoring_script" ||
        state.stage === "repairing" ||
        job.lastStage === "model_generation";
      let code: string;
      let baseDetail: Local3dFailureDetail;
      if (timedOut) {
        code = authoring ? "MODEL_TIMEOUT" : "TIMEOUT";
        baseDetail = {
          stage: authoring ? "model_generation" : job.lastStage,
          reasonCode: authoring ? "MODEL_TIMEOUT" : "TIMEOUT",
        };
      } else if (error instanceof Local3dStructuredError) {
        code = /^[A-Z0-9_]{1,80}$/.test(error.errorCode) ? error.errorCode : "LOCAL_3D_FAILED";
        baseDetail = { ...error.failureDetail };
      } else {
        const message = error instanceof Error ? error.message : "";
        code = /^[A-Z0-9_]{1,80}$/.test(message) ? message : "LOCAL_3D_FAILED";
        const parsedReason = Local3dFailureReasonCodeSchema.safeParse(code);
        baseDetail = {
          stage: job.lastStage,
          reasonCode: parsedReason.success ? parsedReason.data : "LOCAL_3D_FAILED",
        };
      }
      const nowMs = Date.now();
      const stageDurationsMs = this.snapshotStageDurations(job);
      const candidateDetail = {
        ...baseDetail,
        diagnosticId: createLocal3dDiagnosticId(),
        category: job.request.category,
        blenderVersion: normalizeStrictBlenderVersion(job.blenderVersion),
        attempt: Math.max(1, Math.min(16, job.attempt)),
        elapsedMs: Math.max(0, Math.min(86_400_000, Math.round(nowMs - job.startedAtMs))),
        remainingBudgetMs: Math.max(0, Math.min(86_400_000, Math.round(job.expiresAt - nowMs))),
        ...(stageDurationsMs ? { stageDurationsMs } : {}),
        resourceCounts: {
          modelCalls: Math.max(0, Math.min(64, job.state.modelCalls)),
          repairRounds: Math.max(0, Math.min(16, job.repairRounds)),
          ...(job.lastOutputFiles !== undefined ? { outputFiles: Math.max(0, Math.min(1024, job.lastOutputFiles)) } : {}),
          ...(job.lastTotalBytes !== undefined ? { totalBytes: Math.max(0, Math.min(2_147_483_647, job.lastTotalBytes)) } : {}),
        },
        ...(job.cleanupFailed ? { cleanupFailed: true } : {}),
      };
      const parsedDetail = Local3dFailureDetailSchema.safeParse(candidateDetail);
      const failureDetail: Local3dFailureDetail = parsedDetail.success
        ? parsedDetail.data
        : {
            diagnosticId: candidateDetail.diagnosticId,
            stage: job.lastStage,
            reasonCode: "LOCAL_3D_FAILED",
          };
      await this.finish(job, "failed", code, failureDetail);
    });
    return result;
  }

  private async finish(job: Job, stage: Stage, errorCode?: string, failureDetail?: Local3dFailureDetail) {
    if (job.parent) {
      job.parent.refs--;
      job.parent.touched = Date.now();
      delete job.parent;
    }
    if (stage === "preview_ready" && job.controller.signal.aborted) stage = "cancelled";
    if (stage !== "preview_ready" && job.root) {
      await rm(job.root, { recursive: true, force: true }).catch(() => {
        job.cleanupFailed = true;
      });
    }
    if (job.request.referenceImage && "dataBase64" in job.request.referenceImage) job.request.referenceImage.dataBase64 = "";
    active.delete(job);
    job.touched = Date.now();
    const boundSlot = hasBoundSlot(job);
    const stats = job.state.stats;
    job.state.adoptable = stage === "preview_ready" && stats?.intake.status === "eligible-for-scene-review" &&
      (!boundSlot || job.state.category !== "character" || stats.pose === "t-pose");
    if (stage === "preview_ready" && stats && job.state.category !== "prop") {
      // A static copy waives only the wheel/pose promise. All geometry, skin,
      // texture, hash, policy and CAS checks still apply.
      job.state.staticAdoptable = stats.intake.issues.every(issue => issue === "missing-independent-wheels");
    }
    const finalDetail =
      stage === "failed" && failureDetail && job.cleanupFailed && !failureDetail.cleanupFailed
        ? { ...failureDetail, cleanupFailed: true }
        : failureDetail;
    this.emit(job, stage, errorCode, finalDetail);
    this.sweep();
  }

  private sweep() {
    const saved = [...this.jobs.values()].filter(j => terminal(j.state.stage)).sort((a,b) => a.touched-b.touched);
    let count = saved.length, bytes = saved.reduce((n,j) => n+j.bytes, 0);
    for (const j of saved) {
      if (j.adopting || j.refs || (count <= maxRetainedCandidates && bytes <= maxBytes && Date.now()-j.touched < ttl)) continue;
      count--;
      bytes -= j.bytes;
      this.trackCleanup(this.remove(j));
    }
    clearTimeout(this.timer);
    if (this.jobs.size) {
      this.timer = setTimeout(() => this.sweep(), 30_000);
      this.timer.unref();
    }
  }

  private async remove(j: Job) {
    this.jobs.delete(j.result.candidateId);
    if (j.root) await rm(j.root, { recursive: true, force: true });
  }

  private async model(job: Job, root: string, signal: AbortSignal, prompt: string, image?: UserPromptImageAttachment) {
    this.check(job, signal);
    const workspaceDir = path.join(root, "empty"), privateTmpDir = path.join(root, "private");
    await Promise.all([mkdir(workspaceDir, { mode: 0o700 }), mkdir(privateTmpDir, { mode: 0o700 })]);
    const attemptId = randomUUID();
    const session = await this.host.codingSessionFactory!({
      project: job.ctx.project, workspaceDir, turnToken: job.state.jobId, purpose: "local-3d",
    });
    // Share the post-dequeue job deadline across probe, authoring and repairs. A single
    // detailed script can use the unused repair time. Blender retains its own 600s cap.
    this.check(job, signal);
    const abort = () => { void session.cancel(attemptId).catch(() => {}); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      job.state.modelCalls++;
      const result = await session.run({
        attemptId, workspaceDir, privateTmpDir, mode: "text", signal,
        systemPrompt: systemPrompt(job.request, Boolean(job.state.before), job.blenderVersion, hasBoundSlot(job)), userPrompt: prompt,
        ...(image ? { userAttachments: [image] } : {}),
        command: { kind: "edit", commandId: attemptId, projectId: job.state.projectId, prompt: "Local Blender",
          expectedRevision: 0, expectedCasVersion: 0, workerEpoch: job.epoch,
          createdAt: new Date().toISOString(), expiresAt: new Date(job.expiresAt).toISOString() },
      });
      this.check(job, signal);
      if (result.attemptId !== attemptId || result.disposition !== "settled" || !result.settled ||
          result.cancelled || result.errorMessage || !result.finalText.trim()) {
        throw new Local3dStructuredError("MODEL_FAILED", {
          stage: "model_generation",
          reasonCode: "MODEL_FAILED",
        });
      }
      if (Buffer.byteLength(result.finalText) > RESPONSE_LIMIT) {
        throw new Local3dStructuredError("RESPONSE_LIMIT", {
          stage: "model_generation",
          reasonCode: "RESPONSE_LIMIT",
        });
      }
      return result.finalText;
    } finally {
      signal.removeEventListener("abort", abort);
      await session.awaitSettled(attemptId);
    }
  }

  private async build(job: Job, signal: AbortSignal) {
    const req = job.request;
    const root = job.root = await createTempWorkspace("pm-local-3d-" + process.pid + "-");
    this.check(job, signal);
    const boundSlot = hasBoundSlot(job);
    let parent: EditableRecipe | undefined = job.parent?.recipe;
    if (job.parent) {
      await this.bytes(job.parent);
      job.state.before = structuredClone(job.parent.state.stats!);
      if (job.parent.state.original) {
        job.state.original = structuredClone(job.parent.state.original);
      }
    } else if (job.sourceRef) {
      const ref = job.sourceRef;
      const latest = this.check(job, signal);
      if (latest.sourceRev !== ref.sourceRev) throw new Error("SOURCE_REF_EXPIRED");
      const origBytes = await this.verifySourceRefFiles(job.ctx, ref.sourceRev, ref, signal);
      parent = structuredClone(ref.recipe);
      if (parent.category !== req.category) throw new Error("INVALID_PARENT");
      const origStats = await inspectCandidate(origBytes, req.category, parent.preserveNodes, signal, boundSlot);
      job.state.before = origStats;
      job.state.original = structuredClone(origStats);
    } else if (req.parentAssetRelPath) {
      const prior = await readParent(job.ctx, job.sourceRev, req.parentAssetRelPath, signal);
      parent = prior.recipe;
      if (parent.category !== req.category) throw new Error("INVALID_PARENT");
      const origStats = await inspectCandidate(prior.glb, req.category, parent.preserveNodes, signal, boundSlot);
      job.state.before = origStats;
      job.state.original = structuredClone(origStats);
      if (job.sourceRev) {
        job.rootTarget = {
          assetRelPath: req.parentAssetRelPath,
          glbSha256: parent.glbHash,
          sourceRev: job.sourceRev,
          category: req.category,
          slotIds: req.slotContext?.slotId ? [req.slotContext.slotId] : [],
          canReplaceSlot: false,
          editKind: "script_refine",
        };
        job.state.rootTarget = structuredClone(job.rootTarget);
      }
    }
    if (parent) {
      job.parentHash = parent.glbHash;
      if (!job.inheritedReference && parent.referenceHash) {
        // A sealed parent can reveal reference use only after hash verification.
        this.check(job, signal);
        job.inheritedReference = true;
        job.policy = baseline(job.ctx, req, true, job.rootSlotIds).policy;
      }
      this.check(job, signal);
    }

    // Parametric-library param-only rebuild (zero model calls)
    if (parent?.kind === "library") {
      if (!req.paramOverrides) throw new Error("PARAMS_ONLY_SOURCE");
      const { rawRecipeParams, editableParams } = applyParamOverridesToLibraryParams(
        parent.recipeId,
        parent.rawRecipeParams,
        req.paramOverrides,
      );
      const dir = path.join(root, "0");
      await mkdir(dir, { mode: 0o700 });
      let libPrimaryError = false;
      try {
        const work = path.join(dir, "build");
        await mkdir(work, { mode: 0o700 });
        const maxTriangles = triangles(req.category);
        const order = BlenderAssetJobOrderSchema.parse({
          jobId: job.state.jobId,
          slotId: "local-model",
          seed: parent.seed,
          mode: "parametric-library",
          recipeId: parent.recipeId,
          originMode: "strict-original",
          preserveNodes: parent.preserveNodes,
          wallClockLimitSec: blenderTaskTimeoutSec,
          recipeParams: rawRecipeParams,
          lodTargets: { lod0MaxTris: maxTriangles },
          maxOutputBytes: DEFAULT_BLENDER_MAX_OUTPUT_BYTES,
        });
        const blenderTimeout = AbortSignal.timeout(blenderTaskTimeoutMs);
        const timed = AbortSignal.any([signal, blenderTimeout]);
        this.check(job, timed);
        this.enterStage(job, "blender_exec");
        let receipt: BlenderAssetJobReceipt;
        try {
          receipt = await this.host.blenderExecutor!.runAssetJob(order, {
            workspaceDir: work,
            outputRelDir: "assets/preview",
            previewScope: true,
            signal: timed,
            onProgress: stage => {
              if (timed.aborted) return;
              const mapped = mapRunnerProgressToFailureStage(stage);
              if (mapped) this.enterStage(job, mapped);
              if (stage === "running_blender" || stage === "baking_pbr" || stage === "optimizing_lods") {
                this.emit(job, stage);
              }
            },
          });
        } catch (runErr) {
          if (blenderTimeout.aborted && !signal.aborted) {
            throw new Local3dStructuredError("BLENDER_TIMEOUT", {
              stage: "blender_exec",
              reasonCode: "BLENDER_TIMEOUT",
              receiptStatus: "timed_out",
            });
          }
          throw runErr;
        }
        job.lastOutputFiles = receipt.lodEntries?.length ?? 0;
        job.lastTotalBytes = receipt.totalBytes ?? 0;
        if (receipt.blenderVersion) job.blenderVersion = receipt.blenderVersion;
        if (blenderTimeout.aborted && !signal.aborted) {
          throw new Local3dStructuredError("BLENDER_TIMEOUT", {
            stage: "blender_exec",
            reasonCode: "BLENDER_TIMEOUT",
            receiptStatus: "timed_out",
          });
        }
        this.check(job, timed);
        checkReceipt(receipt);
        const lod = receipt.lodEntries.find(item => item.lodTier === "near-0-30m");
        if (!lod || !lod.glbRelPath.startsWith("assets/preview/")) {
          throw new Local3dStructuredError("INVALID_LOD", { stage: "intake", reasonCode: "INVALID_LOD" });
        }
        const bytes = await createRestrictedWorkspaceOps(work).readBytes(lod.glbRelPath, { maxFileBytes: GLB_LIMIT });
        if (sha256Hex(bytes) !== lod.glbSha256Hex) {
          throw new Local3dStructuredError("GLB_HASH_MISMATCH", { stage: "intake", reasonCode: "GLB_HASH_MISMATCH" });
        }
        this.enterStage(job, "intake");
        this.emit(job, "inspecting_mesh");
        const stats = await inspectCandidate(bytes, req.category, parent.preserveNodes, signal, boundSlot);
        if (stats.sha256 === parent.glbHash) {
          throw new Local3dStructuredError("UNCHANGED_OUTPUT", { stage: "intake", reasonCode: "UNCHANGED_OUTPUT", ruleId: "unchanged_output" });
        }
        const metadata = savedLibraryRecipe.parse({
          version: 1,
          mode: "parametric-library",
          recipeId: parent.recipeId,
          rawRecipeParams,
          category: req.category,
          seed: parent.seed,
          maxTriangles,
          glbHash: stats.sha256,
          parentHash: parent.glbHash,
          ...(parent.referenceHash ? { referenceHash: parent.referenceHash } : {}),
          origin: parent.origin,
          blenderVersion: receipt.blenderVersion ?? "unknown",
          optimizerVersion: receipt.optimizerVersion,
          params: editableParams,
          preserveNodes: parent.preserveNodes,
        });
        this.enterStage(job, "publish");
        await writeFile(path.join(root, "candidate.glb"), bytes, { flag: "wx", mode: 0o600 });
        job.recipe = { kind: "library", ...metadata };
        job.bytes = bytes.length + Buffer.byteLength(JSON.stringify(job.recipe));
        job.state.params = metadata.params;
        job.state.stats = stats;
        return;
      } catch (err) {
        libPrimaryError = true;
        throw err;
      } finally {
        try {
          await rm(dir, { recursive: true, force: true });
        } catch {
          job.cleanupFailed = true;
          this.trackCleanup(rm(dir, { recursive: true, force: true }).catch(() => {}));
          if (!libPrimaryError) {
            // Cleanup failed without a primary error: isolate and continue safe reclamation.
          }
        }
      }
    }

    if (parent && !req.paramOverrides && Buffer.byteLength(parent.script) > RESPONSE_LIMIT) {
      throw new Local3dStructuredError("PARAMS_ONLY_SOURCE", { stage: "capability", reasonCode: "PARAMS_ONLY_SOURCE" });
    }
    let image: UserPromptImageAttachment | undefined;
    if (req.referenceImage) {
      this.check(job, signal);
      const ref = req.referenceImage;
      const input = "dataBase64" in ref ? Buffer.from(ref.dataBase64, "base64") :
        job.sourceRev && await (await job.ctx.store.openSourceSnapshot(job.sourceRev)).readFile(ref.workspaceRelPath, 10 * 1024 * 1024);
      if (!input) throw new Error("INVALID_REFERENCE");
      job.snapshotHash = sha256Hex(input);
      image = await prepareLocal3dReference(input);
    }
    const seed = parent?.seed ?? randomInt(1, 2 ** 31);
    const seenErrors = new Set<string>(), seenResponses = new Set<string>();
    const brief = { brief: req.prompt, edit: req.editInstruction, category: req.category,
      ...(parent ? {
        script: parent.script,
        scriptHash: parent.scriptHash,
        ...(parent.params ? { params: parent.params } : {}),
        preserveNodes: parent.preserveNodes,
      } : {}) };
    let repair: { prior: string; diagnostic: string; guidance?: string } | undefined;
    let lastEditFailure: Local3dFailureDetail | undefined;
    for (let round = 0; ; round++) {
      this.check(job, signal);
      job.attempt = round + 1;
      const dir = path.join(root, String(round));
      await mkdir(dir, { mode: 0o700 });
      let text = "";
      let roundPrimaryError = false;
      try {
        let output: ModelOutput;
        if (req.paramOverrides && parent) output = override(parent, req.paramOverrides);
        else {
          this.enterStage(job, "model_generation");
          this.emit(job, round ? "repairing" : "authoring_script");
          text = await this.model(job, dir, signal, JSON.stringify({ ...brief, repair }), image);
          if (seenResponses.has(sha256Hex(text))) {
            if (lastEditFailure) throw new Local3dStructuredError("INVALID_EDIT", lastEditFailure);
            throw new Local3dStructuredError("REPEATED_OUTPUT", {
              stage: "model_generation",
              reasonCode: "REPEATED_OUTPUT",
            });
          }
          seenResponses.add(sha256Hex(text));
          output = parseModel(text, parent);
        }
        const scriptHash = sha256Hex(output.script);
        const work = path.join(dir, "build");
        await mkdir(work, { mode: 0o700 });
        await writeFile(path.join(work, "model.py"), output.script, { flag: "wx", mode: 0o600 });
        const maxTriangles = triangles(req.category);
        const order = BlenderAssetJobOrderSchema.parse({
          jobId: job.state.jobId, slotId: "local-model", seed, mode: "sandboxed-script", originMode: "strict-original",
          scriptSourceSha256: scriptHash, preserveNodes: output.preserveNodes, wallClockLimitSec: blenderTaskTimeoutSec,
          recipeParams: output.params
            ? Object.fromEntries(Object.entries(output.params).map(([key, p]) => [key, p.value]))
            : {},
          lodTargets: { lod0MaxTris: maxTriangles }, maxOutputBytes: DEFAULT_BLENDER_MAX_OUTPUT_BYTES,
        });
        const blenderTimeout = AbortSignal.timeout(blenderTaskTimeoutMs);
        const timed = AbortSignal.any([signal, blenderTimeout]);
        this.check(job, timed);
        this.enterStage(job, "blender_exec");
        let receipt: BlenderAssetJobReceipt;
        try {
          receipt = await this.host.blenderExecutor!.runAssetJob(order, {
            workspaceDir: work, outputRelDir: "assets/preview", scriptPath: "model.py", previewScope: true,
            ...(output.materialStyle ? { materialStyle: output.materialStyle } : {}),
            signal: timed, onProgress: stage => {
              if (timed.aborted) return;
              const mapped = mapRunnerProgressToFailureStage(stage);
              if (mapped) this.enterStage(job, mapped);
              if (stage === "running_blender" || stage === "baking_pbr" || stage === "optimizing_lods") {
                this.emit(job, stage);
              }
            },
          });
        } catch (runErr) {
          if (blenderTimeout.aborted && !signal.aborted) {
            throw new Local3dStructuredError("BLENDER_TIMEOUT", {
              stage: "blender_exec",
              reasonCode: "BLENDER_TIMEOUT",
              receiptStatus: "timed_out",
            });
          }
          throw runErr;
        }
        job.lastOutputFiles = receipt.lodEntries?.length ?? 0;
        job.lastTotalBytes = receipt.totalBytes ?? 0;
        if (receipt.blenderVersion) job.blenderVersion = receipt.blenderVersion;
        if (blenderTimeout.aborted && !signal.aborted) {
          throw new Local3dStructuredError("BLENDER_TIMEOUT", {
            stage: "blender_exec",
            reasonCode: "BLENDER_TIMEOUT",
            receiptStatus: "timed_out",
          });
        }
        this.check(job, timed);
        checkReceipt(receipt);
        const lod = receipt.lodEntries.find(item => item.lodTier === "near-0-30m");
        if (!lod || !lod.glbRelPath.startsWith("assets/preview/")) {
          throw new Local3dStructuredError("INVALID_LOD", { stage: "intake", reasonCode: "INVALID_LOD" });
        }
        const bytes = await createRestrictedWorkspaceOps(work).readBytes(lod.glbRelPath, { maxFileBytes: GLB_LIMIT });
        if (sha256Hex(bytes) !== lod.glbSha256Hex) {
          throw new Local3dStructuredError("GLB_HASH_MISMATCH", { stage: "intake", reasonCode: "GLB_HASH_MISMATCH" });
        }
        this.enterStage(job, "intake");
        this.emit(job, "inspecting_mesh");
        const stats = await inspectCandidate(bytes, req.category, output.preserveNodes, signal, boundSlot);
        if (stats.sha256 === parent?.glbHash) {
          throw new Local3dStructuredError("UNCHANGED_OUTPUT", {
            stage: "intake",
            reasonCode: "UNCHANGED_OUTPUT",
            ruleId: "unchanged_output",
          });
        }
        const referenceHash = job.snapshotHash ?? parent?.referenceHash;
        const metadata = savedRecipe.parse({
          version: 1, category: req.category, seed, maxTriangles, scriptHash, glbHash: stats.sha256,
          parentHash: parent?.glbHash, referenceHash, origin: referenceHash ? "user-reference" : "strict-original",
          blenderVersion: receipt.blenderVersion ?? "unknown", optimizerVersion: receipt.optimizerVersion,
          ...(output.params ? { params: output.params } : {}),
          preserveNodes: output.preserveNodes,
          ...(output.materialStyle ? { materialStyle: output.materialStyle } : {}),
        });
        this.enterStage(job, "publish");
        await writeFile(path.join(root, "candidate.glb"), bytes, { flag: "wx", mode: 0o600 });
        job.recipe = { kind: "script", ...metadata, script: output.script };
        job.bytes = bytes.length + Buffer.byteLength(JSON.stringify(job.recipe));
        if (metadata.params) job.state.params = metadata.params;
        job.state.stats = stats;
        return;
      } catch (error) {
        roundPrimaryError = true;
        this.check(job, signal);
        if (!(error instanceof Repairable) || Boolean(req.paramOverrides && parent)) throw error;
        lastEditFailure = error.errorCode === "INVALID_EDIT" ? error.failureDetail : undefined;
        const isDuplicate = seenErrors.has(error.repairSignature);
        if (round >= 2 || isDuplicate) {
          if (error.errorCode === "BLENDER_FAILED") {
            throw new Local3dStructuredError("BLENDER_SCRIPT_REPAIR_EXHAUSTED", {
              ...error.failureDetail,
              ...(!error.failureDetail.ruleId
                ? { ruleId: isDuplicate ? "repair_duplicate_error" : "repair_budget_exhausted" }
                : {}),
            });
          }
          throw error;
        }
        seenErrors.add(error.repairSignature);
        job.repairRounds++;
        repair = {
          prior: text,
          diagnostic: error.repairSignature,
          ...(error.repairHint ? { guidance: error.repairHint } : {}),
        };
      } finally {
        try {
          await rm(dir, { recursive: true, force: true });
        } catch {
          job.cleanupFailed = true;
          this.trackCleanup(rm(dir, { recursive: true, force: true }).catch(() => {}));
          if (!roundPrimaryError) {
            // Cleanup failed without a primary error: isolate and continue safe reclamation.
          }
        }
      }
    }
  }

  private get(req: DiscardLocal3dRequest) {
    const ctx = this.project(req);
    const job = this.jobs.get(req.candidateId);
    if (!job || job.ctx !== ctx || (terminal(job.state.stage) && Date.now()-job.touched >= ttl && !job.refs)) {
      throw new Error("CANDIDATE_EXPIRED");
    }
    job.touched = Date.now();
    return job;
  }

  private async bytes(job: Job) {
    if (!job.recipe || !job.root || job.state.stage !== "preview_ready") throw new Error("NOT_READY");
    const bytes = await createRestrictedWorkspaceOps(job.root).readBytes("candidate.glb", { maxFileBytes: GLB_LIMIT });
    if (sha256Hex(bytes) !== job.recipe.glbHash || job.recipe.glbHash !== job.state.stats?.sha256 ||
        (job.recipe.kind === "script" && sha256Hex(job.recipe.script) !== job.recipe.scriptHash)) {
      throw new Error("CANDIDATE_HASH_MISMATCH");
    }
    return bytes;
  }

  async read(req: ReadLocal3dRequest): Promise<Local3dCandidate> {
    const j = this.get(req);
    if (!req.includeGlb || j.state.stage !== "preview_ready") return structuredClone(j.state);
    j.refs++;
    try {
      return await this.host.trackMaintenanceOp(j.ctx, async ac => {
        this.check(j, ac.signal);
        const bytes = await this.bytes(j);
        this.check(j, ac.signal);
        j.previewed = true;
        return { ...structuredClone(j.state), glbBase64: bytes.toString("base64") };
      });
    } finally { j.refs--; }
  }

  async readOriginal(req: ReadLocal3dOriginalRequest): Promise<Local3dOriginalResult> {
    const j = this.get(req);
    const rootTarget = j.rootTarget;
    if (!rootTarget) throw new Error("NO_ORIGINAL_TARGET");
    j.refs++;
    try {
      return await this.host.trackMaintenanceOp(j.ctx, async ac => {
        this.check(j, ac.signal);
        const snap = await j.ctx.store.openSourceSnapshot(rootTarget.sourceRev);
        const entry = snap.files.find(f => f.path === rootTarget.assetRelPath);
        if (!entry || entry.sha256Hex !== rootTarget.glbSha256) {
          throw new Error("ORIGINAL_HASH_MISMATCH");
        }
        let glbBase64: string | undefined;
        if (req.includeGlb !== false) {
          const bytes = await snap.readFile(rootTarget.assetRelPath, GLB_LIMIT);
          ac.signal.throwIfAborted();
          if (!bytes || sha256Hex(bytes) !== rootTarget.glbSha256) {
            throw new Error("ORIGINAL_HASH_MISMATCH");
          }
          glbBase64 = bytes.toString("base64");
        }
        this.check(j, ac.signal);
        return {
          projectId: req.projectId,
          sessionId: req.sessionId,
          candidateId: req.candidateId,
          rootAssetRelPath: rootTarget.assetRelPath,
          rootGlbSha256: rootTarget.glbSha256,
          rootSourceRev: rootTarget.sourceRev,
          category: rootTarget.category,
          slotIds: [...rootTarget.slotIds],
          canReplaceSlot: rootTarget.canReplaceSlot,
          ...(j.state.original ? { stats: structuredClone(j.state.original) } : {}),
          ...(glbBase64 !== undefined ? { glbBase64 } : {}),
        };
      });
    } finally { j.refs--; }
  }

  async prepareSlotPreview(req: PrepareLocal3dSlotPreviewRequest): Promise<Local3dSlotPreviewResult> {
    const j = this.get(req);
    const { ctx, state, recipe } = j;
    const { sync, sourceRev } = this.check(j);
    if (state.stage !== "preview_ready" || !recipe || !state.stats) {
      throw new Error("NOT_READY");
    }
    const rootTarget = j.rootTarget;
    if (!rootTarget) throw new Error("NO_ORIGINAL_TARGET");
    if (!sourceRev) throw new Error("MISSING_PROJECT");

    j.refs++;
    try {
      return await this.host.trackMaintenanceOp(ctx, async ac => {
        this.check(j, ac.signal);
        const candidateBytes = await this.bytes(j);
        ac.signal.throwIfAborted();
        const stats = state.stats!;
        const issues: Local3dSlotPreviewIssue[] = [];
        const addIssue = (issue: Local3dSlotPreviewIssue) => {
          if (!issues.includes(issue)) issues.push(issue);
        };

        if (!rootTarget.canReplaceSlot || !rootTarget.slotIds.includes(req.slotId)) {
          addIssue("root_target_mismatch");
        }
        if (rootTarget.glbSha256 !== req.expectedRootGlbSha256) {
          addIssue("root_hash_mismatch");
        }
        if ((req.sourceRev && req.sourceRev !== rootTarget.sourceRev) || sourceRev !== rootTarget.sourceRev) {
          addIssue("source_rev_mismatch");
        }

        let slotPolicyDigest = "";
        try {
          slotPolicyDigest = baseline(ctx, { slotContext: { slotId: req.slotId } }, j.inheritedReference, [req.slotId]).policy;
        } catch (err) {
          if (err instanceof Error && err.message === "POLICY_BLOCKED") {
            addIssue("policy_blocked");
          } else {
            throw err;
          }
        }

        const snap = await ctx.store.openSourceSnapshot(sourceRev);
        const diskOps = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir, { maxFileBytes: GLB_LIMIT });
        const manifestSnapEntry = snap.files.find(f => f.path === MANIFEST_REL_PATH);
        const manifestSnapBytes = manifestSnapEntry ? await snap.readFile(MANIFEST_REL_PATH, 4 * 1024 * 1024) : null;
        let manifestDiskOk = false;
        if (manifestSnapEntry && manifestSnapBytes && sha256Hex(manifestSnapBytes) === manifestSnapEntry.sha256Hex) {
          try {
            const diskManifest = await diskOps.readBytes(MANIFEST_REL_PATH, { maxFileBytes: 4 * 1024 * 1024, signal: ac.signal });
            manifestDiskOk = sha256Hex(diskManifest) === manifestSnapEntry.sha256Hex;
          } catch {
            manifestDiskOk = false;
          }
        }
        const manifestParsed = manifestSnapBytes && manifestDiskOk
          ? (() => {
              try { return AssetsManifestSchema.safeParse(JSON.parse(manifestSnapBytes.toString("utf8"))); }
              catch { return null; }
            })()
          : null;
        const manifest = manifestParsed?.success ? manifestParsed.data : null;
        const slot = manifest?.slots.find(s => s.slotId === req.slotId && s.kind === "model3d");
        let targetRelPath = rootTarget.assetRelPath;
        let beforeBytes: Buffer | null = null;
        if (!slot) {
          addIssue(manifestDiskOk ? "slot_not_found" : "source_rev_mismatch");
        } else {
          targetRelPath = slot.adoptedPath;
          const sharedCount = manifest!.slots.filter(
            s => s.adoptedPath.toLowerCase() === slot.adoptedPath.toLowerCase(),
          ).length;
          if (sharedCount !== 1 || isOfflineArtSourcePath(slot.adoptedPath)) {
            addIssue("slot_path_shared");
          }
          if (slot.adoptedPath !== rootTarget.assetRelPath) {
            addIssue("root_target_mismatch");
          }
          const targetSnapEntry = snap.files.find(f => f.path === slot.adoptedPath);
          const snapBytes = targetSnapEntry ? await snap.readFile(slot.adoptedPath, GLB_LIMIT) : null;
          let diskSha: string | null = null;
          try {
            const diskTarget = await diskOps.readBytes(slot.adoptedPath, { maxFileBytes: GLB_LIMIT, signal: ac.signal });
            diskSha = sha256Hex(diskTarget);
          } catch {
            diskSha = null;
          }
          if (!targetSnapEntry || !snapBytes ||
              slot.adoptedHash.toLowerCase() !== req.expectedRootGlbSha256 ||
              targetSnapEntry.sha256Hex !== req.expectedRootGlbSha256 ||
              sha256Hex(snapBytes) !== req.expectedRootGlbSha256 ||
              diskSha !== req.expectedRootGlbSha256) {
            addIssue("root_hash_mismatch");
          }
          if (snapBytes) beforeBytes = snapBytes;
        }

        const afterInspection = await inspectGlbBufferAsync(candidateBytes, { signal: ac.signal, maxFileBytes: GLB_LIMIT });
        const beforeInspection = beforeBytes
          ? await inspectGlbBufferAsync(beforeBytes, { signal: ac.signal, maxFileBytes: GLB_LIMIT }).catch(() => null)
          : null;

        if (beforeBytes && !beforeInspection) addIssue("intake_not_eligible");
        const beforeWheels = beforeBytes && beforeInspection
          ? inspectGlbRigMetadata(beforeBytes, "vehicle_prop", beforeInspection).wheelNodes.length
          : undefined;
        const afterWheels = stats.intake.actual.wheelNodes;

        // Strictly enforce M1: movable/articulated slots NEVER accept non-articulated/static replacements.
        if (stats.intake.issues.includes("missing-independent-wheels") ||
            ((state.category === "vehicle" || (beforeWheels !== undefined && beforeWheels >= 2)) &&
              afterWheels < Math.max(2, beforeWheels ?? 2))) {
          addIssue("missing_independent_wheels");
        }
        if (stats.intake.issues.includes("missing-humanoid-rig") ||
            (beforeInspection?.hasSkinningAttributes && !afterInspection.hasSkinningAttributes)) {
          addIssue("missing_humanoid_rig");
        }
        if (state.category === "character" && stats.pose !== "t-pose") {
          addIssue("pose_not_t_pose");
        }
        const beforeAnimCount = beforeInspection
          ? (beforeInspection.playableAnimationCount ?? beforeInspection.animationCount)
          : 0;
        const afterAnimCount = afterInspection.playableAnimationCount ?? afterInspection.animationCount;
        if (afterAnimCount < beforeAnimCount ||
            (beforeBytes && beforeInspection?.animationCount && !retainsSlotAnimations(beforeBytes, candidateBytes))) {
          addIssue("missing_required_animations");
        }
        if (stats.intake.issues.includes("triangle-budget")) addIssue("triangle_budget");
        if (stats.intake.issues.includes("byte-budget")) addIssue("byte_budget");
        if (!state.adoptable && issues.length === 0) {
          addIssue("intake_not_eligible");
        }

        if (beforeInspection && slot) {
          const fit = evaluateModelSlotFit(beforeInspection, afterInspection, {
            slotId: slot.slotId,
            slotLabel: slot.label,
            adoptedPath: slot.adoptedPath,
          });
          // The committed GLB must be byte-identical to the preview. No normalization runs later.
          if (fit.status === "rejected" || fit.needsNormalization) {
            addIssue(fit.reasons.includes("triangle_budget") ? "triangle_budget" : "bounds_aspect_mismatch");
          }
          if (beforeInspection.pivotGrounded && !stats.grounded) {
            addIssue("grounding_mismatch");
          }
        }

        const beforeSize = beforeInspection?.bounds?.size;
        const afterSize = stats.size;
        const scaleRatio: readonly [number, number, number] | undefined = beforeSize
          ? [
              beforeSize[0] > 1e-5 ? Number((afterSize[0] / beforeSize[0]).toFixed(3)) : 1,
              beforeSize[1] > 1e-5 ? Number((afterSize[1] / beforeSize[1]).toFixed(3)) : 1,
              beforeSize[2] > 1e-5 ? Number((afterSize[2] / beforeSize[2]).toFixed(3)) : 1,
            ]
          : undefined;
        const beforeTriangles = beforeInspection?.triangleCount;
        const afterTriangles = stats.intake.actual.triangles;
        const metrics: Local3dSlotPreviewResult["metrics"] = {
          ...(beforeSize ? { beforeSize: [beforeSize[0], beforeSize[1], beforeSize[2]] as const } : {}),
          afterSize: [afterSize[0], afterSize[1], afterSize[2]] as const,
          ...(scaleRatio ? { scaleRatio } : {}),
          ...(beforeTriangles !== undefined ? { beforeTriangles, triangleDelta: afterTriangles - beforeTriangles } : {}),
          afterTriangles,
          ...(beforeInspection ? { beforeGrounded: beforeInspection.pivotGrounded } : {}),
          afterGrounded: stats.grounded,
          orientationChecked: true,
          ...(beforeWheels !== undefined ? { wheelNodesBefore: beforeWheels } : {}),
          ...(state.category === "vehicle" || (beforeWheels !== undefined && beforeWheels > 0)
            ? { wheelNodesAfter: afterWheels }
            : {}),
          ...(stats.pose ? { pose: stats.pose } : {}),
        };

        if (this.check(j, ac.signal).sourceRev !== sourceRev) addIssue("source_rev_mismatch");
        if (issues.length === 0 && slot) {
          const issued = this.issueSlotPreviewToken({
            projectId: req.projectId,
            sessionId: req.sessionId,
            ctx,
            epoch: sync.workerEpoch,
            candidateId: req.candidateId,
            slotId: req.slotId,
            targetRelPath: slot.adoptedPath,
            candidateGlbSha256: recipe.glbHash,
            rootGlbSha256: req.expectedRootGlbSha256,
            sourceRev,
            policyDigest: slotPolicyDigest,
          });
          return {
            projectId: req.projectId,
            sessionId: req.sessionId,
            candidateId: req.candidateId,
            slotId: req.slotId,
            slotLabel: slot.label,
            targetRelPath: slot.adoptedPath,
            compatible: true,
            status: "compatible",
            previewToken: issued.token,
            issues: [],
            metrics,
            rootGlbSha256: req.expectedRootGlbSha256,
            candidateGlbSha256: recipe.glbHash,
            sourceRev,
            expiresAtIso: new Date(issued.expiresAt).toISOString(),
          };
        }

        return {
          projectId: req.projectId,
          sessionId: req.sessionId,
          candidateId: req.candidateId,
          slotId: req.slotId,
          ...(slot?.label ? { slotLabel: slot.label } : {}),
          targetRelPath,
          compatible: false,
          status: "incompatible",
          issues,
          metrics,
          rootGlbSha256: req.expectedRootGlbSha256,
          candidateGlbSha256: recipe.glbHash,
          sourceRev,
        };
      });
    } finally {
      j.refs--;
    }
  }

  async cancel(req: CancelLocal3dRequest) {
    const ctx = this.project(req);
    const job = [...this.jobs.values()].find(j => j.state.jobId === req.jobId && j.ctx === ctx);
    if (!job) throw new Error("UNKNOWN_JOB");
    if (!terminal(job.state.stage)) job.controller.abort();
    await job.settled;
  }

  async discard(req: DiscardLocal3dRequest) {
    const j = this.get(req);
    if (j.refs || j.adopting || !terminal(j.state.stage)) throw new Error("CANDIDATE_BUSY");
    await this.remove(j);
  }

  async adopt(req: AdoptLocal3dRequest): Promise<AdoptLocal3dResult> {
    const j = this.get(req);
    const { ctx, state, recipe } = j;
    const { sync, sourceRev } = this.check(j);
    const disposition = req.disposition ?? "save_new";

    if (disposition === "replace_slot") {
      if (!j.previewed || !recipe || state.category !== req.category || !state.adoptable || req.saveAsStatic) {
        throw new Error("PREVIEW_NOT_ADOPTABLE");
      }
      if (j.adopting || ctx.activeCreationJob || ctx.backgroundReview || sync.activeAttemptId || sync.pendingSyncSourceRev ||
          sync.syncedCasVersion !== sync.casVersion) throw new Error("PROJECT_BUSY");
      this.sweepSlotPreviewTokens();
      const previewEntry = req.previewToken ? this.slotPreviewTokens.get(req.previewToken) : undefined;
      if (!previewEntry || previewEntry.expiresAt <= Date.now()) {
        throw new Error("SLOT_PREVIEW_EXPIRED");
      }
      if (previewEntry.ctx !== ctx ||
          previewEntry.projectId !== req.projectId ||
          previewEntry.sessionId !== req.sessionId ||
          previewEntry.epoch !== sync.workerEpoch ||
          previewEntry.candidateId !== req.candidateId ||
          previewEntry.slotId !== req.slotId ||
          previewEntry.candidateGlbSha256 !== recipe.glbHash ||
          !j.rootTarget ||
          previewEntry.rootGlbSha256 !== j.rootTarget.glbSha256) {
        throw new Error("INVALID_SLOT_PREVIEW_TOKEN");
      }
      if (j.adopted) throw new Error("PREVIEW_NOT_ADOPTABLE");
      const slotPolicy = baseline(ctx, { slotContext: { slotId: previewEntry.slotId } }, j.inheritedReference, [previewEntry.slotId]);
      if (slotPolicy.policy !== previewEntry.policyDigest) {
        throw new Error("POLICY_CHANGED");
      }
      if (!sourceRev || sourceRev !== previewEntry.sourceRev) {
        throw new Error("SLOT_TARGET_CONFLICT");
      }
      if ((sync.previewRev ?? 0) !== req.expectedRevision || sync.casVersion !== req.expectedCasVersion) {
        j.conflicted = true;
        throw new Error("LOCAL_3D_CAS_CONFLICT");
      }
      const replaceAssetId = "local-" + state.candidateId.replaceAll("-", "");
      const suite = paths(replaceAssetId);
      const slotRecordRel = workshopSlotReplaceRelPath(previewEntry.slotId);
      const targetRelPath = previewEntry.targetRelPath;
      const actorRelPath = targetRelPath.replace(/\.glb$/i, ".actor.json");
      const isScriptRecipe = recipe.kind === "script";
      const scriptText = isScriptRecipe ? recipe.script : undefined;
      const recipeJson = isScriptRecipe
        ? (() => { const { kind: _k, script: _s, ...metadata } = recipe; return JSON.stringify(metadata); })()
        : (() => { const { kind: _k, ...metadata } = recipe; return JSON.stringify(metadata); })();
      const slotRecordJson = JSON.stringify({
        schemaVersion: 1,
        slotId: previewEntry.slotId,
        targetRelPath,
        assetId: replaceAssetId,
        glbHash: recipe.glbHash,
        commandBase: commandId(replaceAssetId),
      }, null, 2) + "\n";

      type StagedSlotReplaceEvidence = {
        readonly manifestHash: string;
        readonly updatedActorJson?: string;
        readonly updatedActorHash?: string;
        readonly replacedFiles: ReadonlyArray<{
          readonly relPath: string;
          readonly expectedCurrentSha256: string;
          readonly restoreFromPrevious: boolean;
        }>;
      };

      j.adopting = true;
      let replaceStageError: Error | null = null;
      try {
        // Reserve the candidate before the first await, including the disk preflight.
        const disk = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir, { maxFileBytes: GLB_LIMIT });
        const liveTarget = await disk.readBytes(targetRelPath, { maxFileBytes: GLB_LIMIT }).catch(() => null);
        if (!liveTarget || sha256Hex(liveTarget) !== previewEntry.rootGlbSha256) throw new Error("SLOT_TARGET_CONFLICT");
        if (previewEntry.expiresAt <= Date.now() || !this.slotPreviewTokens.has(previewEntry.token)) {
          throw new Error("SLOT_PREVIEW_EXPIRED");
        }
        const result = await runVerifiedAssetWriteOp<StagedSlotReplaceEvidence>(this.host, {
          projectId: req.projectId, projectSessionId: req.sessionId, expectedRevision: req.expectedRevision,
          expectedCasVersion: req.expectedCasVersion, turnToken: "local-3d-write-" + req.writeToken,
        }, `Replace 3D model slot ${previewEntry.slotId} (${targetRelPath})`, async (workspace, signal) => {
          try {
          this.check(j, signal);
          const currentSlotPolicy = baseline(ctx, { slotContext: { slotId: previewEntry.slotId } }, j.inheritedReference, [previewEntry.slotId]);
          if (currentSlotPolicy.policy !== previewEntry.policyDigest) throw new Error("POLICY_CHANGED");
          if (currentSlotPolicy.sourceRev !== previewEntry.sourceRev) throw new Error("SLOT_TARGET_CONFLICT");

          const candidateBytes = await this.bytes(j);
          if (sha256Hex(candidateBytes) !== previewEntry.candidateGlbSha256) {
            throw new Error("CANDIDATE_HASH_MISMATCH");
          }

          const prevSnap = await ctx.store.openSourceSnapshot(previewEntry.sourceRev);
          const diskOps = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir, { maxFileBytes: GLB_LIMIT });
          const wsOps = createRestrictedWorkspaceOps(workspace, { maxFileBytes: GLB_LIMIT });

          // Verify target GLB matches expected root hash across snapshot, live disk, and staged workspace.
          const snapTargetEntry = prevSnap.files.find(f => f.path === targetRelPath);
          let diskTargetBytes: Buffer;
          let wsTargetBytes: Buffer;
          try {
            [diskTargetBytes, wsTargetBytes] = await Promise.all([
              diskOps.readBytes(targetRelPath, { maxFileBytes: GLB_LIMIT, signal }),
              wsOps.readBytes(targetRelPath, { maxFileBytes: GLB_LIMIT, signal }),
            ]);
          } catch {
            throw new Error("SLOT_TARGET_CONFLICT");
          }
          if (!snapTargetEntry ||
              snapTargetEntry.sha256Hex !== previewEntry.rootGlbSha256 ||
              sha256Hex(diskTargetBytes) !== previewEntry.rootGlbSha256 ||
              sha256Hex(wsTargetBytes) !== previewEntry.rootGlbSha256) {
            throw new Error("SLOT_TARGET_CONFLICT");
          }

          // Verify manifest matches snapshot and live disk without drift, and slot uniquely owns targetRelPath.
          const snapManifestEntry = prevSnap.files.find(f => f.path === MANIFEST_REL_PATH);
          let diskManifestBytes: Buffer;
          let wsManifestBytes: Buffer;
          try {
            [diskManifestBytes, wsManifestBytes] = await Promise.all([
              diskOps.readBytes(MANIFEST_REL_PATH, { maxFileBytes: 4 * 1024 * 1024, signal }),
              wsOps.readBytes(MANIFEST_REL_PATH, { maxFileBytes: 4 * 1024 * 1024, signal }),
            ]);
          } catch {
            throw new Error("SLOT_TARGET_CONFLICT");
          }
          if (!snapManifestEntry ||
              sha256Hex(diskManifestBytes) !== snapManifestEntry.sha256Hex ||
              sha256Hex(wsManifestBytes) !== snapManifestEntry.sha256Hex) {
            throw new Error("SLOT_TARGET_CONFLICT");
          }
          // Validate ownership with the schema, but keep extensions and absent optional fields intact.
          const rawManifest = JSON.parse(wsManifestBytes.toString("utf8")) as { slots: Record<string, unknown>[] };
          const manifest = AssetsManifestSchema.parse(rawManifest);
          const matchingSlots = manifest.slots.filter(
            s => s.adoptedPath.toLowerCase() === targetRelPath.toLowerCase(),
          );
          const targetSlot = manifest.slots.find(s => s.slotId === previewEntry.slotId && s.kind === "model3d");
          if (!targetSlot || matchingSlots.length !== 1 ||
              targetSlot.adoptedPath !== targetRelPath ||
              targetSlot.adoptedHash.toLowerCase() !== previewEntry.rootGlbSha256) {
            throw new Error("SLOT_TARGET_CONFLICT");
          }

          // Re-verify M1 movable requirements inside exclusive transaction against live target bytes.
          const beforeInspect = await inspectGlbBufferAsync(wsTargetBytes, { signal, maxFileBytes: GLB_LIMIT });
          const afterInspect = await inspectGlbBufferAsync(candidateBytes, { signal, maxFileBytes: GLB_LIMIT });
          const beforeWheels = inspectGlbRigMetadata(wsTargetBytes, "vehicle_prop", beforeInspect).wheelNodes.length;
          const afterWheels = state.stats?.intake.actual.wheelNodes ?? 0;
          if ((state.category === "vehicle" || beforeWheels >= 2) &&
              (state.stats?.intake.issues.includes("missing-independent-wheels") ||
                afterWheels < Math.max(2, beforeWheels))) {
            throw new Error("PREVIEW_NOT_ADOPTABLE");
          }
          if ((beforeInspect.hasSkinningAttributes && !afterInspect.hasSkinningAttributes) ||
              (state.category === "character" && state.stats?.pose !== "t-pose")) {
            throw new Error("PREVIEW_NOT_ADOPTABLE");
          }

          const license = recipe.kind === "library"
            ? `pressmake-host-library:${recipe.recipeId}:v1`
            : "Original asset generated via local Blender";
          const nextManifest = {
            ...rawManifest,
            slots: rawManifest.slots.map(s => s.slotId === previewEntry.slotId
              ? {
                  ...s,
                  adoptedHash: recipe.glbHash,
                  provenance: {
                    source: "generated" as const,
                    provider: "Blender",
                    license,
                  },
                }
              : s),
          };
          const nextManifestText = `${JSON.stringify(nextManifest, null, 2)}\n`;
          const nextManifestBytes = Buffer.from(nextManifestText, "utf8");
          const nextManifestHash = sha256Hex(nextManifestBytes);

          // Geometry-derived fields (including wheelFit) must be bound to the new GLB.
          let updatedActorJson: string | undefined;
          let updatedActorHash: string | undefined;
          const prevActorEntry = prevSnap.files.find(f => f.path === actorRelPath);
          if (prevActorEntry) {
            let parsedActor: ActorContractFile;
            try {
              const prevActorBytes = await wsOps.readBytes(actorRelPath, { maxFileBytes: 2 * 1024 * 1024, signal });
              if (sha256Hex(prevActorBytes) !== prevActorEntry.sha256Hex) throw new Error("SLOT_TARGET_CONFLICT");
              parsedActor = validateActorContractFile(JSON.parse(prevActorBytes.toString("utf8")));
            } catch {
              signal.throwIfAborted();
              throw new Error("SLOT_TARGET_CONFLICT");
            }
            if (parsedActor.sourceGlbPath !== targetRelPath ||
                parsedActor.sourceGlbSha256.toLowerCase() !== previewEntry.rootGlbSha256) {
              throw new Error("SLOT_TARGET_CONFLICT");
            }
            if (parsedActor.clipMap && !retainsSlotAnimations(wsTargetBytes, candidateBytes, Object.values(parsedActor.clipMap))) {
              throw new Error("PREVIEW_NOT_ADOPTABLE");
            }
            const nextActor = rebuildSlotActor(parsedActor, candidateBytes, recipe.glbHash, afterInspect);
            updatedActorJson = `${JSON.stringify(nextActor, null, 2)}\n`;
            updatedActorHash = sha256Hex(Buffer.from(updatedActorJson, "utf8"));
          }

          const prevHadSlotRecord = prevSnap.files.some(f => f.path === slotRecordRel);
          const prevHadSuiteJson = prevSnap.files.some(f => f.path === suite.json);
          const prevHadSuitePy = scriptText !== undefined && prevSnap.files.some(f => f.path === suite.py);

          // Write updated GLB, manifest, optional actor sidecar, and offline provenance suite under art-source/.
          await wsOps.writeBytes(targetRelPath, candidateBytes, {
            maxFileBytes: GLB_LIMIT, expectedBaseHash: previewEntry.rootGlbSha256, signal,
          });
          await wsOps.writeBytes(MANIFEST_REL_PATH, nextManifestBytes, {
            maxFileBytes: 4 * 1024 * 1024, expectedBaseHash: snapManifestEntry.sha256Hex, signal,
          });
          if (updatedActorJson !== undefined && prevActorEntry) {
            await wsOps.writeBytes(actorRelPath, Buffer.from(updatedActorJson, "utf8"), {
              maxFileBytes: 2 * 1024 * 1024, expectedBaseHash: prevActorEntry.sha256Hex, signal,
            });
          }
          const recipeBuf = Buffer.from(recipeJson, "utf8");
          const slotRecBuf = Buffer.from(slotRecordJson, "utf8");
          const scriptBuf = scriptText !== undefined ? Buffer.from(scriptText, "utf8") : undefined;
          if (scriptBuf !== undefined) {
            await wsOps.writeBytes(suite.py, scriptBuf, {
              maxFileBytes: GLB_LIMIT, expectedBaseHash: null, claimCreation: true, signal,
            });
          }
          await wsOps.writeBytes(suite.json, recipeBuf, {
            maxFileBytes: GLB_LIMIT, expectedBaseHash: null, claimCreation: true, signal,
          });
          await wsOps.writeBytes(slotRecordRel, slotRecBuf, {
            maxFileBytes: 64 * 1024,
            ...(prevHadSlotRecord
              ? { expectedBaseHash: prevSnap.files.find(f => f.path === slotRecordRel)!.sha256Hex }
              : { expectedBaseHash: null, claimCreation: true }),
            signal,
          });

          const replacedFiles: Array<{ relPath: string; expectedCurrentSha256: string; restoreFromPrevious: boolean }> = [
            { relPath: targetRelPath, expectedCurrentSha256: recipe.glbHash, restoreFromPrevious: true },
            { relPath: MANIFEST_REL_PATH, expectedCurrentSha256: nextManifestHash, restoreFromPrevious: true },
            { relPath: slotRecordRel, expectedCurrentSha256: sha256Hex(slotRecBuf), restoreFromPrevious: prevHadSlotRecord },
            { relPath: suite.json, expectedCurrentSha256: sha256Hex(recipeBuf), restoreFromPrevious: prevHadSuiteJson },
          ];
          if (scriptBuf !== undefined) {
            replacedFiles.push({
              relPath: suite.py,
              expectedCurrentSha256: sha256Hex(scriptBuf),
              restoreFromPrevious: prevHadSuitePy,
            });
          }
          if (updatedActorHash !== undefined) {
            replacedFiles.push({
              relPath: actorRelPath,
              expectedCurrentSha256: updatedActorHash,
              restoreFromPrevious: true,
            });
          }

          return {
            manifestHash: nextManifestHash,
            ...(updatedActorJson !== undefined && updatedActorHash !== undefined
              ? { updatedActorJson, updatedActorHash }
              : {}),
            replacedFiles,
          };
          } catch (err) {
            replaceStageError = err instanceof Error ? err : new Error(String(err));
            throw replaceStageError;
          }
        }, (staged, artifact, candidateSource) => {
          this.check(j);
          const source = openSourceSnapshotForCommit(ctx.store.storeRoot, candidateSource);
          if ((scriptText !== undefined && source.readFile(suite.py) !== scriptText) ||
              source.readFile(suite.json) !== recipeJson ||
              source.readFile(slotRecordRel) !== slotRecordJson ||
              source.files.find(file => file.path === targetRelPath)?.sha256Hex !== recipe.glbHash ||
              source.files.find(file => file.path === MANIFEST_REL_PATH)?.sha256Hex !== staged.manifestHash ||
              (staged.updatedActorHash !== undefined &&
                source.files.find(file => file.path === actorRelPath)?.sha256Hex !== staged.updatedActorHash) ||
              artifact.manifest.files.some(file => isOfflineArtSourcePath(file.path)) ||
              artifact.manifest.files.find(file => file.path === targetRelPath)?.sha256Hex !== recipe.glbHash) {
            throw new Error("LOCAL_3D_BUILD_MISMATCH");
          }
        }, commandId(replaceAssetId) + "-r" + req.writeToken);

        if (!result.committed) {
          if (replaceStageError) throw replaceStageError;
          return { committed: false, workspaceSyncPending: false };
        }
        this.slotPreviewTokens.delete(previewEntry.token);
        const undoRecord = result.assetResult && result.revision ? this.issueSlotUndoRecord({
          projectId: req.projectId,
          sessionId: req.sessionId,
          ctx,
          epoch: sync.workerEpoch,
          candidateId: previewEntry.candidateId,
          slotId: previewEntry.slotId,
          targetRelPath,
          previousSourceRev: previewEntry.sourceRev,
          replacedSourceRev: result.revision.sourceRev,
          previousGlbSha256: previewEntry.rootGlbSha256,
          replacedGlbSha256: recipe.glbHash,
          replacedFiles: result.assetResult.replacedFiles,
        }) : undefined;
        j.adopted = {
          committed: true,
          workspaceSyncPending: Boolean(result.workspaceSyncPending),
          ...(result.revision ? { revision: result.revision.revision } : {}),
          assetRelPath: targetRelPath,
          adoptedRelPath: targetRelPath,
          sha256: recipe.glbHash,
          disposition: "replace_slot",
          replacedSlotId: previewEntry.slotId,
        };
        return undoRecord ? { ...j.adopted, undoToken: undoRecord.token } : j.adopted;
      } finally {
        j.adopting = false;
      }
    }

    if (!j.previewed || !recipe || state.category !== req.category ||
        !(req.saveAsStatic ? state.staticAdoptable : state.adoptable)) {
      throw new Error("PREVIEW_NOT_ADOPTABLE");
    }
    if (j.adopted?.disposition === "replace_slot") throw new Error("PREVIEW_NOT_ADOPTABLE");
    if (j.adopted) return j.adopted;
    if (j.adopting || ctx.activeCreationJob || ctx.backgroundReview || sync.activeAttemptId || sync.pendingSyncSourceRev ||
        sync.syncedCasVersion !== sync.casVersion) throw new Error("PROJECT_BUSY");
    const stale = state.expectedRevision !== req.expectedRevision || state.expectedCasVersion !== req.expectedCasVersion;
    if ((sync.previewRev ?? 0) !== req.expectedRevision || sync.casVersion !== req.expectedCasVersion ||
        (stale && (!j.conflicted || !req.saveAsNew || j.request.slotContext))) {
      j.conflicted = true;
      throw new Error("LOCAL_3D_CAS_CONFLICT");
    }
    const asset = "local-" + state.candidateId.replaceAll("-", "");
    const files = paths(asset);
    const displayOnly = Boolean(req.saveAsStatic || (state.staticAdoptable && !hasBoundSlot(j)));
    const isScriptRecipe = recipe.kind === "script";
    const scriptText = isScriptRecipe ? recipe.script : undefined;
    const json = isScriptRecipe
      ? (() => { const { kind: _k, script: _s, ...metadata } = recipe; return JSON.stringify(displayOnly ? { ...metadata, displayOnly: true } : metadata); })()
      : (() => { const { kind: _k, ...metadata } = recipe; return JSON.stringify(displayOnly ? { ...metadata, displayOnly: true } : metadata); })();
    j.adopting = true;
    try {
      const result = await runVerifiedAssetWriteOp(this.host, {
        projectId: req.projectId, projectSessionId: req.sessionId, expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion, turnToken: "local-3d-write-" + req.writeToken,
      }, "Save Local Blender model " + files.glb, async (workspace, signal) => {
        this.check(j, signal);
        if (j.request.parentAssetRelPath) {
          const prior = await readParent(ctx, sourceRev, j.request.parentAssetRelPath, signal);
          if (prior.recipe.glbHash !== j.parentHash) throw new Error("PARENT_CONFLICT");
        } else if (j.rootTarget) {
          if (!sourceRev) throw new Error("PARENT_CONFLICT");
          const currentSnap = await ctx.store.openSourceSnapshot(sourceRev);
          const rootEntry = currentSnap.files.find(f => f.path === j.rootTarget!.assetRelPath);
          if (!rootEntry || rootEntry.sha256Hex !== j.rootTarget.glbSha256) {
            throw new Error("PARENT_CONFLICT");
          }
          if (j.sourceRef) {
            const checkRef = sourceRev === j.rootTarget.sourceRev
              ? j.sourceRef
              : {
                  ...j.sourceRef,
                  sourceFiles: j.sourceRef.sourceFiles.filter(f => f.relPath !== SLOT_ADOPTIONS_REL_PATH),
                };
            await this.verifySourceRefFiles(ctx, sourceRev, checkRef, signal);
          }
        }
        const ref = j.request.referenceImage;
        if (ref && "workspaceRelPath" in ref) {
          const bytes = sourceRev && await (await ctx.store.openSourceSnapshot(sourceRev)).readFile(ref.workspaceRelPath, 10*1024*1024);
          if (!bytes || sha256Hex(bytes) !== j.snapshotHash) throw new Error("REFERENCE_CONFLICT");
        }
        const bytes = await this.bytes(j);
        this.check(j, signal);
        const ops = createRestrictedWorkspaceOps(workspace, { maxFileBytes: GLB_LIMIT });
        const exclusive = { maxFileBytes: GLB_LIMIT, expectedBaseHash: null, claimCreation: true, signal };
        if (scriptText !== undefined) {
          await ops.writeBytes(files.py, Buffer.from(scriptText), exclusive);
        }
        await ops.writeBytes(files.json, Buffer.from(json), exclusive);
        await ops.writeBytes(files.glb, bytes, exclusive);
        return files.glb;
      }, (_, artifact, candidateSource) => {
        this.check(j);
        const source = openSourceSnapshotForCommit(ctx.store.storeRoot, candidateSource);
        if ((scriptText !== undefined && source.readFile(files.py) !== scriptText) ||
            source.readFile(files.json) !== json ||
            source.files.find(file => file.path === files.glb)?.sha256Hex !== recipe.glbHash ||
            artifact.manifest.files.some(file => isOfflineArtSourcePath(file.path)) ||
            artifact.manifest.files.find(file => file.path === files.glb)?.sha256Hex !== recipe.glbHash) {
          throw new Error("LOCAL_3D_BUILD_MISMATCH");
        }
      }, commandId(asset) + "-r" + req.writeToken);
      if (!result.committed) return { committed: false, workspaceSyncPending: false };
      return j.adopted = { committed: true, workspaceSyncPending: Boolean(result.workspaceSyncPending),
        ...(result.revision ? { revision: result.revision.revision } : {}),
        assetRelPath: files.glb, adoptedRelPath: files.glb, sha256: recipe.glbHash, disposition: "save_new" };
    } finally { j.adopting = false; }
  }

  async undoSlotReplace(req: UndoLocal3dSlotReplaceRequest): Promise<UndoLocal3dSlotReplaceResult> {
    const ctx = this.project(req);
    this.sweepSlotUndoRecords();
    const record = this.slotUndoRecords.get(req.undoToken);
    if (!record || record.consumed || record.expiresAt <= Date.now() ||
        record.ctx !== ctx || record.projectId !== req.projectId || record.sessionId !== req.sessionId) {
      throw new Error("UNDO_TOKEN_EXPIRED");
    }
    const { sync, sourceRev } = baseline(ctx, { slotContext: { slotId: record.slotId } }, false, [record.slotId]);
    if (sync.workerEpoch !== record.epoch) {
      throw new Error("UNDO_TOKEN_EXPIRED");
    }
    if (record.undoing || ctx.activeCreationJob || ctx.backgroundReview || sync.activeAttemptId ||
        sync.pendingSyncSourceRev || sync.syncedCasVersion !== sync.casVersion) {
      throw new Error("PROJECT_BUSY");
    }
    if ((sync.previewRev ?? 0) !== req.expectedRevision || sync.casVersion !== req.expectedCasVersion) {
      throw new Error("LOCAL_3D_CAS_CONFLICT");
    }
    if (!sourceRev || sourceRev !== record.replacedSourceRev) throw new Error("UNDO_TARGET_CONFLICT");
    record.undoing = true;
    let undoStageError: Error | null = null;
    try {
      const preDiskOps = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir, { maxFileBytes: GLB_LIMIT });
      for (const item of record.replacedFiles) {
        const liveBytes = await preDiskOps.readBytes(item.relPath, { maxFileBytes: GLB_LIMIT }).catch(() => null);
        if (!liveBytes || sha256Hex(liveBytes) !== item.expectedCurrentSha256) {
          throw new Error("UNDO_TARGET_CONFLICT");
        }
      }
      if (record.expiresAt <= Date.now()) throw new Error("UNDO_TOKEN_EXPIRED");
      type StagedUndoEvidence = {
        readonly expectedRestoredHashes: ReadonlyArray<{ readonly relPath: string; readonly sha256Hex: string }>;
        readonly expectedRemovedPaths: readonly string[];
      };
      const result = await runVerifiedAssetWriteOp<StagedUndoEvidence>(this.host, {
        projectId: req.projectId,
        projectSessionId: req.sessionId,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        turnToken: "local-3d-write-" + req.writeToken,
      }, `Undo 3D model slot replacement ${record.slotId} (${record.targetRelPath})`, async (workspace, signal) => {
        try {
        const latest = baseline(ctx, { slotContext: { slotId: record.slotId } }, false, [record.slotId]);
        if (latest.sync.workerEpoch !== record.epoch) throw new Error("SESSION_CHANGED");
        if (latest.sourceRev !== record.replacedSourceRev) throw new Error("UNDO_TARGET_CONFLICT");

        const currentSnap = await ctx.store.openSourceSnapshot(latest.sourceRev);
        const prevSnap = await ctx.store.openSourceSnapshot(record.previousSourceRev);
        const diskOps = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir, { maxFileBytes: GLB_LIMIT });
        const wsOps = createRestrictedWorkspaceOps(workspace, { maxFileBytes: GLB_LIMIT });

        // Strictly verify disk, workspace, and snapshot STILL equal the exact replaced hashes (zero silent clobber!).
        for (const item of record.replacedFiles) {
          signal.throwIfAborted();
          const snapEntry = currentSnap.files.find(f => f.path === item.relPath);
          let diskBytes: Buffer;
          let wsBytes: Buffer;
          try {
            [diskBytes, wsBytes] = await Promise.all([
              diskOps.readBytes(item.relPath, { maxFileBytes: GLB_LIMIT, signal }),
              wsOps.readBytes(item.relPath, { maxFileBytes: GLB_LIMIT, signal }),
            ]);
          } catch {
            throw new Error("UNDO_TARGET_CONFLICT");
          }
          if (!snapEntry ||
              snapEntry.sha256Hex !== item.expectedCurrentSha256 ||
              sha256Hex(diskBytes) !== item.expectedCurrentSha256 ||
              sha256Hex(wsBytes) !== item.expectedCurrentSha256) {
            throw new Error("UNDO_TARGET_CONFLICT");
          }
        }

        const expectedRestoredHashes: Array<{ relPath: string; sha256Hex: string }> = [];
        const expectedRemovedPaths: string[] = [];

        for (const item of record.replacedFiles) {
          signal.throwIfAborted();
          if (item.restoreFromPrevious) {
            const origEntry = prevSnap.files.find(f => f.path === item.relPath);
            const origBytes = origEntry ? await prevSnap.readFile(item.relPath, GLB_LIMIT) : null;
            if (!origEntry || !origBytes || sha256Hex(origBytes) !== origEntry.sha256Hex) {
              throw new Error("UNDO_TARGET_CONFLICT");
            }
            if (item.relPath === record.targetRelPath && origEntry.sha256Hex !== record.previousGlbSha256) {
              throw new Error("UNDO_TARGET_CONFLICT");
            }
            await wsOps.writeBytes(item.relPath, origBytes, {
              maxFileBytes: GLB_LIMIT,
              expectedBaseHash: item.expectedCurrentSha256,
              signal,
            });
            expectedRestoredHashes.push({ relPath: item.relPath, sha256Hex: origEntry.sha256Hex });
          } else {
            const absTarget = path.join(workspace, ...item.relPath.split("/"));
            await assertNoSymlinkPath(absTarget, { leaf: "file", allowMissing: true });
            await rm(absTarget, { force: true });
            expectedRemovedPaths.push(item.relPath);
          }
        }

        return { expectedRestoredHashes, expectedRemovedPaths };
        } catch (err) {
          undoStageError = err instanceof Error ? err : new Error(String(err));
          throw undoStageError;
        }
      }, (staged, artifact, candidateSource) => {
        const source = openSourceSnapshotForCommit(ctx.store.storeRoot, candidateSource);
        for (const restored of staged.expectedRestoredHashes) {
          if (source.files.find(f => f.path === restored.relPath)?.sha256Hex !== restored.sha256Hex) {
            throw new Error("LOCAL_3D_BUILD_MISMATCH");
          }
        }
        for (const removed of staged.expectedRemovedPaths) {
          if (source.files.some(f => f.path === removed)) {
            throw new Error("LOCAL_3D_BUILD_MISMATCH");
          }
        }
        if (artifact.manifest.files.some(file => isOfflineArtSourcePath(file.path)) ||
            artifact.manifest.files.find(file => file.path === record.targetRelPath)?.sha256Hex !== record.previousGlbSha256) {
          throw new Error("LOCAL_3D_BUILD_MISMATCH");
        }
      }, `studio-local3d-undo-${record.slotId}-r${req.writeToken}`);

      if (!result.committed) {
        if (undoStageError) throw undoStageError;
        return { committed: false, workspaceSyncPending: false };
      }
      record.consumed = true;
      this.slotUndoRecords.delete(record.token);
      return {
        committed: true,
        workspaceSyncPending: Boolean(result.workspaceSyncPending),
        ...(result.revision ? { revision: result.revision.revision } : {}),
        restoredSlotId: record.slotId,
        restoredRelPath: record.targetRelPath,
        restoredSha256: record.previousGlbSha256,
      };
    } finally {
      record.undoing = false;
    }
  }

  async close() {
    const jobs = [...this.jobs.values()];
    for (const j of jobs) if (!terminal(j.state.stage)) j.controller.abort();
    await Promise.allSettled(jobs.map(j => j.settled));
    clearTimeout(this.timer);
    this.seen.clear();
    this.sourceRefs.clear();
    this.slotPreviewTokens.clear();
    this.slotUndoRecords.clear();
    await Promise.allSettled([...jobs.map(j => this.remove(j)), ...this.cleanup]);
  }
}
