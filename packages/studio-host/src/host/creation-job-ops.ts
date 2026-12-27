import {
  BLENDER_RUNNER_VERSION,
  DEFAULT_RECIPE_PRESERVE_NODES,
  checkBlenderPythonScriptSafety,
  mediaPermissionDigest,
  modelScope,
  prepareBlenderSource,
  resolveBlenderParams,
  stageModelVisible,
} from "@pressmake/core";
import { requiresRealisticLighting, mediaBlocked, type CodingRunResult } from "@pressmake/protocol";
import { sha256Hex as hashText, isOfflineBlendMaster } from "@pressmake/protocol/node";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ENVIRONMENT_ASSET_COMPILER_VERSION,
  LedgerConflictError,
  assertNoSymlinkPath,
  compileEnvironmentAssetOrder,
  createRestrictedWorkspaceOps,
  type TurnExecutionResult,
  type VerifiedSourceSnapshot,
  resolveWorkspacePath,
  withExclusiveWorkspaceLock,
} from "@pressmake/core";
import {
  AssetsManifestSchema,
  AssetStageReceiptSchema,
  BlenderLibraryRecipeIdSchema,
  BlenderLodTargetsSchema,
  BlenderSourceProvenanceSchema,
  CREATION_HEARTBEAT_MS,
  DEFAULT_BLENDER_MAX_OUTPUT_BYTES,
  DeepCreationBudgetSchema,
  MAX_BLENDER_OUTPUT_BYTES,
  StageExecutionReceiptSchema,
  assertHonestStageReceipts,
  isOfflineArtSourcePath,
  truncateCreationDiagnostic,
  canonicalJson,
  defaultDeepCreationBudget,
  type BlenderAssetJobOrder,
  type BlenderCapabilityReport,
  type BlenderLibraryRecipeId,
  type BlenderSourceProvenance,
  type RevisionRecord,
  type PlaytestEvidence,
  BlenderAssetJobReceiptSchema,
  type CreationJobReceipt,
  type CodingStageRoutingContext,
  type CreationDepthMode,
  type DeepCreationBudget,
  type DeepCreationStageId,
  type LiveStageProgressSnapshot,
  type StageExecutionReceipt,
  type StageModelAssignment,
  readCreatorMediaLimits,
  type VisualCriticDefect,
  type VisualCriticDimensionId,
  type VisualReviewDefect,
  type ViewportId,
} from "@pressmake/protocol";
import {
  buildEditableParamsFromLibrary,
  inferLocal3dCategory,
  synthesizeEditableScriptParams,
} from "./local-3d-recipe.js";
import {
  AssetProductionJobManager,
  type EnvironmentAssetCompiler,
  type SlotAdoptionContext,
  type SlotAdoptionHandler,
  type AssetProductionJobSpec,
  type PersistedAssetJobRecord,
  type SlotRevertParams,
} from "../director/asset-production-jobs.js";
import { buildLiveStageProgressSnapshot, CreationJobManager, creationElapsedMs, detectHardRequirementGaps,
  isTerminalCreationJob } from "../director/creation-job.js";
import {
  StageModelRouter,
  buildStageBoundedContext,
  inferCreationDepthMode,
  type SealedArtifactSummary,
} from "../director/stage-model-router.js";
import {
  CancelCreationJobRequestSchema,
  GetCreationJobProgressRequestSchema,
  PauseCreationJobRequestSchema,
  ResumeCreationJobRequestSchema,
  type CancelCreationJobRequest,
  type CreationJobControlResult,
  type GetCreationJobProgressRequest,
  type PauseCreationJobRequest,
  type ResumeCreationJobRequest,
} from "../rpc.js";
import { readyLocalAssetTools } from "../director/stage-model-router.js";
import { assetUpgradeGuidance, bootstrapPlayableScope } from "../director/fast-first-playable-director.js";
import { updateBlankProjectConstraintsOp } from "./turn-helpers/constraints-updates.js";
import { createDeterministicStudioSession } from "../project-lifecycle.js";
import type { ActiveCreationJobEntry, OpenProjectSession, StudioHostOpsContext } from "./types.js";
import { artifactSceneAudit } from "./turn-helpers/surface-feedback.js";
import { confirmAuthorRun, parseReviewFailureNote } from "./turn-helpers/creation-metering.js";
import { hasRegisteredVisualCritic } from "./turn-helpers/agent-turn.js";
import { evaluateExplicitFrameRateGaps } from "./turn-helpers/refinement-decision.js";

const SLOT_ADOPTIONS_REL_PATH = "assets/slot-adoptions.json";
const SLOT_ROLLBACKS_REL_PATH = ".pressmake/asset-jobs/slot-rollbacks.json";

type SnapshotInput = { readonly path: string; readonly sha256Hex: string };

export function hasPublishedRefinement(
  before: readonly SnapshotInput[], after: readonly SnapshotInput[],
  previousDigest: string | undefined, publishedDigest: string,
): boolean {
  if (!previousDigest || previousDigest === publishedDigest) return false;
  // The engine may consume entries, workers, styles and their dependencies from any tracked folder.
  const inputs = (files: readonly SnapshotInput[]) => new Map(files
    .filter(({ path }) => !path.split("/").includes(".pressmake") && path !== SLOT_ADOPTIONS_REL_PATH &&
      !isOfflineArtSourcePath(path) && !isOfflineBlendMaster(path) && !/\.(?:md|markdown)$/i.test(path))
    .map(file => [file.path, file.sha256Hex]));
  const prior = inputs(before);
  const current = inputs(after);
  if (prior.size !== current.size) return true;
  for (const [file, digest] of current) if (prior.get(file) !== digest) return true;
  return false;
}

interface PersistedSlotAdoptionRecord {
  readonly slotId: string;
  readonly jobId: string;
  readonly jobKey: string;
  readonly track: SlotAdoptionContext["track"];
  readonly outputRelDir: string;
  readonly artifactDigestHex: string;
  readonly primaryGlbRelPath: string;
  readonly scriptPath?: string;
  readonly entries: SlotAdoptionContext["entries"];
  readonly provenanceRelPath?: string;
  readonly provenanceSha256Hex?: string;
  readonly adoptedAtIso: string;
}

interface StagedBlenderSourceContext {
  readonly order: BlenderAssetJobOrder;
  readonly scriptSource?: string;
  readonly originalScriptPath?: string;
  readonly inputData?: ReadonlyMap<string, Uint8Array>;
  readonly originalInputs?: Readonly<Record<string, string>>;
  readonly adoptedParams?: Record<string, unknown>;
  readonly ignoredParams?: string[];
  readonly supportedParams?: Record<string, unknown>;
  readonly policyDigest: string | null;
  readonly rawHashes?: Readonly<Record<string, string>>;
}

interface PersistedSlotAdoptionsFile {
  readonly schemaVersion: 1;
  readonly slots: Record<string, PersistedSlotAdoptionRecord>;
  readonly updatedAtIso: string;
}

interface PersistedSlotRollbackEntry {
  readonly projectId?: string;
  readonly attemptId?: string;
  readonly baseCasVersion?: number;
  readonly token: string;
  readonly slotId: string;
  /** Host-only anchor for the exact binding issued before the candidate can edit it. */
  readonly slotDigest?: string;
  /** Monotonic even if the author first installs the manifest after production. */
  readonly manifestBound?: boolean;
  readonly previousSlotRecord: PersistedSlotAdoptionRecord | null;
  /** Version 1 tokens from before per-slot rollback. */
  readonly previousManifestRaw?: string | null;
  readonly previousSlot?: AssetSlot | null;
  readonly jobKey?: string;
  readonly adoptedPath?: string;
  readonly adoptedHash?: string;
  readonly createdAtIso: string;
}

interface PersistedSlotRollbacksFile {
  readonly schemaVersion: 1;
  readonly rollbacks: Record<string, PersistedSlotRollbackEntry>;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function normalizePosixRel(rel: string): string {
  return rel.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/^\/+|\/+$/g, "");
}

async function atomicWriteJsonFile(absPath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(tmpPath, absPath);
}

async function readJsonFileOrNull<T>(absPath: string): Promise<T | null> {
  try {
    const raw = await readFile(absPath, "utf8");
    return JSON.parse(raw) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Production Track A environment asset compiler adapter wrapping `@pressmake/core`'s
 * `compileEnvironmentAssetOrder` with strict workspace containment.
 */
export function createHostEnvironmentAssetCompiler(): EnvironmentAssetCompiler {
  return {
    compilerVersion: ENVIRONMENT_ASSET_COMPILER_VERSION,
    async compileEnvironmentAsset(order, ctx) {
      const outputAbsDir = await resolveWorkspacePath(ctx.workspaceDir, ctx.outputRelDir);
      const compiled = await compileEnvironmentAssetOrder(order, outputAbsDir, {
        relPathPrefix: normalizePosixRel(ctx.outputRelDir),
        ...(ctx.lodTiers ? { lodTiers: ctx.lodTiers } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(ctx.onProgress
          ? {
              onProgress: (ev) => {
                ctx.onProgress?.(ev.phase, ev.label);
              },
            }
          : {}),
      });
      return compiled.receipt;
    },
  };
}

const MANIFEST_PATH = "src/assets.manifest.json";
type AssetSlot = ReturnType<typeof AssetsManifestSchema.parse>["slots"][number];
type SlotChange =
  | { adopt: SlotAdoptionContext; scriptPath?: string; blenderSource?: StagedBlenderSourceContext }
  | { revert: SlotRevertParams };

function sanitizeProvenanceSegment(raw: string, fallback = "asset"): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[^a-zA-Z0-9]+/, "").slice(0, 100);
  return cleaned || fallback;
}

function extractLibraryRecipeIdFromLicense(license: string): BlenderLibraryRecipeId | undefined {
  const match = /^pressmake-host-library:([a-z0-9-]+):/.exec(license);
  if (!match?.[1]) return undefined;
  const parsed = BlenderLibraryRecipeIdSchema.safeParse(match[1]);
  return parsed.success ? parsed.data : undefined;
}

async function writeBlenderSourceProvenance(
  ctx: OpenProjectSession,
  workspace: string,
  adoption: SlotAdoptionContext,
  slot: AssetSlot | undefined,
  sourceContext: StagedBlenderSourceContext | undefined,
  now: string,
): Promise<{ readonly provenanceRelPath: string; readonly provenanceSha256Hex: string } | null> {
  if (adoption.track !== "blender-managed" || adoption.blenderReceipt?.status !== "completed") {
    return null;
  }
  const receipt = adoption.blenderReceipt;
  const primary = adoption.entries.find(e => e.lodTier === "near-0-30m") ?? adoption.entries[0];
  if (!primary) return null;

  const managerRecord = ctx.assetProductionJobs
    ?.getPersistedRecords()
    .find(r => r.jobKey === adoption.jobKey && r.slotId === adoption.slotId);
  const ops = createRestrictedWorkspaceOps(workspace, { maxFileBytes: MAX_BLENDER_OUTPUT_BYTES });
  const mode = sourceContext?.order.mode ?? receipt.mode;
  const recipeId = mode === "parametric-library"
    ? (sourceContext?.order.recipeId ?? extractLibraryRecipeIdFromLicense(receipt.validation.licenseProvenance))
    : undefined;

  let scriptSource = sourceContext?.scriptSource;
  let scriptSourceSha256 = sourceContext?.order.scriptSourceSha256 ?? managerRecord?.assetReceipt?.scriptSourceSha256;
  const originalScriptPath = sourceContext?.originalScriptPath ?? managerRecord?.sourcePath;

  if (mode === "sandboxed-script" && scriptSource === undefined && originalScriptPath && scriptSourceSha256) {
    try {
      const bytes = await ops.readBytes(originalScriptPath, { maxFileBytes: 1024 * 1024 });
      if (sha256Hex(bytes) === scriptSourceSha256) {
        const text = bytes.toString("utf8");
        if (Buffer.from(text, "utf8").equals(bytes)) {
          scriptSource = text;
        }
      }
    } catch {
      // Missing or unreadable script path falls through without fabricating source text.
    }
  }
  if (mode === "sandboxed-script" && scriptSource !== undefined) {
    const actualScriptSha = sha256Hex(Buffer.from(scriptSource, "utf8"));
    if (scriptSourceSha256 && actualScriptSha !== scriptSourceSha256) {
      throw new Error("Blender source script SHA-256 mismatch during provenance retention");
    }
    scriptSourceSha256 = actualScriptSha;
    const safety = checkBlenderPythonScriptSafety(scriptSource, scriptSourceSha256);
    if (!safety.ok) {
      throw new Error(`Unsafe Blender script rejected during provenance retention: ${safety.violations.join(", ")}`);
    }
  }

  const assetId = `blender-${sanitizeProvenanceSegment(adoption.slotId, "slot")}`;
  const version = `v-${adoption.jobKey.slice(0, 16)}`;
  const baseDir = `art-source/${assetId}/${version}`;
  const provenanceRelPath = `${baseDir}/provenance.json`;
  if (!isOfflineArtSourcePath(provenanceRelPath)) {
    throw new Error("Blender provenance path must stay inside offline art-source/");
  }

  let scriptRelPath: string | undefined;
  if (mode === "sandboxed-script" && scriptSource !== undefined && scriptSourceSha256) {
    scriptRelPath = `${baseDir}/source.py`;
    if (!isOfflineArtSourcePath(scriptRelPath)) {
      throw new Error("Blender source script path must stay inside offline art-source/");
    }
    await ops.writeBytes(scriptRelPath, Buffer.from(scriptSource, "utf8"), { maxFileBytes: 1024 * 1024 });
  }

  const expectedInputHashes =
    sourceContext?.order.inputAssetHashes ?? managerRecord?.assetReceipt?.inputAssetHashes ?? {};
  const originalInputs = sourceContext?.originalInputs ?? managerRecord?.sourceInputs ?? {};
  const inputEntries: BlenderSourceProvenance["inputs"] = [];
  const inputMap = new Map<string, Uint8Array>();
  if (sourceContext?.inputData) {
    for (const [name, data] of sourceContext.inputData.entries()) {
      inputMap.set(name, data);
    }
  } else if (mode === "sandboxed-script") {
    for (const [name, rel] of Object.entries(originalInputs)) {
      const expected = expectedInputHashes[name];
      if (!expected) continue;
      try {
        const bytes = await ops.readBytes(rel, { maxFileBytes: 32 * 1024 * 1024 });
        if (sha256Hex(bytes) === expected) inputMap.set(name, bytes);
      } catch {
        // Ignore missing inputs during fallback provenance capture.
      }
    }
  }
  for (const name of [...inputMap.keys()].sort()) {
    const bytes = inputMap.get(name)!;
    const hash = sha256Hex(bytes);
    const expected = expectedInputHashes[name];
    if (expected && hash !== expected) {
      throw new Error(`Blender input SHA-256 mismatch for "${name}" during provenance retention`);
    }
    const safeName = sanitizeProvenanceSegment(name, "input");
    const relPath = `${baseDir}/inputs/${safeName}`;
    if (!isOfflineArtSourcePath(relPath)) {
      throw new Error("Blender input provenance path must stay inside offline art-source/");
    }
    await ops.writeBytes(relPath, Buffer.from(bytes), { maxFileBytes: 32 * 1024 * 1024 });
    inputEntries.push({
      name,
      relPath,
      sha256Hex: hash,
      ...(originalInputs[name] ? { originalPath: normalizePosixRel(originalInputs[name]!) } : {}),
      bytes: bytes.byteLength,
    });
  }

  const rawHashes = sourceContext?.rawHashes ?? managerRecord?.rawHashes ?? {};
  const resolveRawHash = async (rel: string | undefined): Promise<string | undefined> => {
    if (!rel) return undefined;
    const known = rawHashes[rel]?.toLowerCase();
    if (known && /^[a-f0-9]{64}$/.test(known)) return known;
    try {
      const bytes = await ops.readBytes(rel, { maxFileBytes: MAX_BLENDER_OUTPUT_BYTES });
      return sha256Hex(bytes);
    } catch {
      return undefined;
    }
  };
  const [rawGlbSha256Hex, rawBlendSha256Hex] = await Promise.all([
    resolveRawHash(receipt.rawGlbRelPath),
    resolveRawHash(receipt.rawBlendRelPath),
  ]);

  const preserveNodes = [...new Set([
    ...(recipeId ? DEFAULT_RECIPE_PRESERVE_NODES[recipeId] : []),
    ...(sourceContext?.order.preserveNodes ?? []),
    ...receipt.validation.preservedNodeNames,
  ].map(name => name.trim()).filter(Boolean))];

  const actualParams: Record<string, unknown> = structuredClone(
    sourceContext?.adoptedParams ??
    managerRecord?.adoptedParams ??
    sourceContext?.order.recipeParams ??
    {},
  );
  const supportedParams = sourceContext?.supportedParams ?? managerRecord?.supportedParams;
  const ignoredParams = sourceContext?.ignoredParams ?? managerRecord?.ignoredParams;
  const editableParams = mode === "parametric-library" && recipeId
    ? buildEditableParamsFromLibrary(recipeId, actualParams)
    : mode === "sandboxed-script" && scriptSource
      ? synthesizeEditableScriptParams(scriptSource, actualParams)
      : undefined;

  const category = inferLocal3dCategory({
    ...(recipeId ? { recipeId } : {}),
    preserveNodes,
    slotId: adoption.slotId,
    ...(slot?.label ? { slotLabel: slot.label } : {}),
    glbRelPath: primary.glbRelPath,
  });
  const lodTargets = BlenderLodTargetsSchema.parse(sourceContext?.order.lodTargets ?? {});
  const provenance = BlenderSourceProvenanceSchema.parse({
    schemaVersion: 1,
    assetId,
    version,
    origin: "blender",
    track: "blender-managed",
    jobId: adoption.jobId,
    jobKey: adoption.jobKey,
    slotId: adoption.slotId,
    mode,
    originMode: receipt.originMode,
    seed: receipt.seed,
    ...(recipeId ? { recipeId, recipeVersion: BLENDER_RUNNER_VERSION } : {}),
    ...(scriptRelPath ? { scriptRelPath } : {}),
    ...(scriptSourceSha256 ? { scriptSourceSha256 } : {}),
    ...(originalScriptPath ? { originalScriptPath: normalizePosixRel(originalScriptPath) } : {}),
    params: {
      actual: actualParams,
      ...(supportedParams && Object.keys(supportedParams).length > 0 ? { supported: supportedParams } : {}),
      ...(ignoredParams && ignoredParams.length > 0 ? { ignored: [...ignoredParams] } : {}),
      ...(editableParams ? { editable: editableParams } : {}),
    },
    inputs: inputEntries,
    preserveNodes,
    coordinateConvention: {
      upAxis: "Z",
      forwardAxis: "-Y",
      units: "meters",
      groundedAtZ0: true,
    },
    toolVersions: {
      blenderVersion: receipt.blenderVersion ?? "unknown",
      optimizerVersion: receipt.optimizerVersion,
      runnerVersion: primary.provenance.compilerVersion,
      platform: receipt.platform,
    },
    category,
    purpose: {
      role: category === "vehicle" ? "vehicle_prop" : category === "character" ? "humanoid_actor" : "environment_prop",
      profile: category === "vehicle" ? "articulated-vehicle" : category === "character" ? "static-humanoid" : "static",
      archetype: primary.archetype,
    },
    budget: {
      lod0MaxTris: lodTargets.lod0MaxTris,
      lod1MaxTris: lodTargets.lod1MaxTris,
      lod2MaxTris: lodTargets.lod2MaxTris,
      maxOutputBytes: sourceContext?.order.maxOutputBytes ?? DEFAULT_BLENDER_MAX_OUTPUT_BYTES,
      preserveArticulatedNodes: lodTargets.preserveArticulatedNodes,
    },
    policy: {
      policyDigest: sourceContext?.policyDigest ?? mediaPermissionDigest(ctx.project.mediaPolicy) ?? null,
      sandboxMode: receipt.sandboxMode,
      offlineOnly: sourceContext?.order.offlineOnly ?? true,
    },
    source: {
      licenseProvenance: receipt.validation.licenseProvenance,
      originMode: receipt.originMode,
    },
    artifacts: {
      primaryGlbRelPath: primary.glbRelPath,
      primaryGlbSha256Hex: primary.glbSha256Hex.toLowerCase(),
      ...(receipt.rawGlbRelPath && rawGlbSha256Hex
        ? { rawGlbRelPath: receipt.rawGlbRelPath, rawGlbSha256Hex } : {}),
      ...(receipt.rawBlendRelPath && rawBlendSha256Hex
        ? { rawBlendRelPath: receipt.rawBlendRelPath, rawBlendSha256Hex } : {}),
      lodEntries: adoption.entries.map(entry => ({
        lodTier: entry.lodTier,
        glbRelPath: entry.glbRelPath,
        glbSha256Hex: entry.glbSha256Hex.toLowerCase(),
        triangleCount: entry.triangleCount,
        materialCount: entry.materialCount,
      })),
      artifactDigestHex: adoption.artifactDigestHex.toLowerCase(),
    },
    createdAtIso: receipt.completedAtIso || now,
  });

  const provenanceBytes = Buffer.from(`${JSON.stringify(provenance, null, 2)}\n`, "utf8");
  const provenanceSha256Hex = sha256Hex(provenanceBytes);
  await ops.writeBytes(provenanceRelPath, provenanceBytes, { maxFileBytes: 1024 * 1024 });
  return { provenanceRelPath, provenanceSha256Hex };
}

function slotGuard(host: StudioHostOpsContext, ctx: OpenProjectSession,
  request: Pick<SlotAdoptionContext, "workerEpoch" | "expectedCasVersion">, owner?: string) {
  host.assertNotClosing(ctx);
  const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
  if (host.getActiveProject() !== ctx || !sync || sync.workerEpoch !== request.workerEpoch ||
      sync.casVersion !== request.expectedCasVersion || sync.activeAttemptId !== (owner ?? null) ||
      sync.pendingSyncSourceRev !== null || sync.syncedCasVersion !== sync.casVersion) {
    throw new LedgerConflictError("Asset slot CAS, worker epoch or active attempt changed");
  }
  return sync;
}

async function copySlotFiles(candidateDir: string, targetDir: string, adoption: SlotAdoptionContext) {
  const expectedRoot = `assets/${adoption.track === "zero-blender" ? "env" : "blender"}/jobs/${adoption.slotId}/${adoption.jobKey}`;
  if (adoption.outputRelDir !== expectedRoot) throw new Error("Invalid asset job output root");
  const files = new Map<string, string | undefined>();
  for (const entry of adoption.entries) files.set(entry.glbRelPath, entry.glbSha256Hex);
  for (const rel of [adoption.blenderReceipt?.rawBlendRelPath, adoption.blenderReceipt?.rawGlbRelPath]) {
    if (rel && !files.has(rel)) files.set(rel, undefined);
  }
  if (adoption.environmentReceipt) {
    files.set(`${expectedRoot}/slot-manifest.json`, undefined);
    files.set(`${expectedRoot}/receipt.json`, undefined);
  }
  const source = createRestrictedWorkspaceOps(candidateDir, { maxFileBytes: MAX_BLENDER_OUTPUT_BYTES });
  const target = createRestrictedWorkspaceOps(targetDir, { maxFileBytes: MAX_BLENDER_OUTPUT_BYTES });
  for (const [rel, hash] of files) {
    if (!rel.startsWith(`${expectedRoot}/`)) throw new Error("Asset escaped job output root");
    const bytes = await source.readBytes(rel);
    if (!bytes.length || (hash && sha256Hex(bytes) !== hash.toLowerCase())) throw new Error(`Invalid asset SHA-256: ${rel}`);
    await target.writeBytes(rel, bytes);
  }
}

// Only mutate a leased staging workspace. Rollback metadata lives outside tracked source.
async function applySlotChange(ctx: OpenProjectSession, workspace: string, change: SlotChange) {
  const manager = ctx.assetProductionJobs!;
  const files = createRestrictedWorkspaceOps(workspace);
  const load = async <T>(rel: string) => readJsonFileOrNull<T>(
    await resolveWorkspacePath(workspace, rel, { allowMissingLeaf: true }));
  const now = new Date().toISOString();
  const adoptions = await load<PersistedSlotAdoptionsFile>(SLOT_ADOPTIONS_REL_PATH);
  const slots = { ...adoptions?.slots };
  const slotId = "adopt" in change ? change.adopt.slotId : change.revert.slotId;
  const current = slots[slotId];
  const raw = await load<ReturnType<typeof AssetsManifestSchema.parse>>(MANIFEST_PATH);
  if (raw) AssetsManifestSchema.parse(raw);
  const index = raw?.slots.findIndex(s => s.slotId === slotId) ?? -1;
  const slot = raw?.slots[index];
  const rollbackFile = path.join(ctx.canonicalWorkspaceDir, SLOT_ROLLBACKS_REL_PATH);
  await assertNoSymlinkPath(rollbackFile, { leaf: "file", allowMissing: true });
  const history = await readJsonFileOrNull<PersistedSlotRollbacksFile>(rollbackFile) ??
    { schemaVersion: 1, rollbacks: {} } as PersistedSlotRollbacksFile;
  let token: string;
  let updated: AssetSlot | undefined;
  if ("adopt" in change) {
    const adoption = change.adopt;
    const primary = adoption.entries.find(e => e.lodTier === "near-0-30m") ?? adoption.entries[0];
    if (!primary) throw new Error("Asset has no verified GLB");
    await copySlotFiles(manager.candidateDir, workspace, adoption);
    const provenance = await writeBlenderSourceProvenance(
      ctx,
      workspace,
      adoption,
      slot,
      change.blenderSource,
      now,
    );
    const adoptedPath = primary.glbRelPath;
    const adoptedHash = primary.glbSha256Hex;
    slots[slotId] = {
      slotId, jobId: adoption.jobId, jobKey: adoption.jobKey, track: adoption.track,
      outputRelDir: adoption.outputRelDir, artifactDigestHex: adoption.artifactDigestHex,
      ...(change.scriptPath ? { scriptPath: normalizePosixRel(change.scriptPath) } : {}),
      primaryGlbRelPath: adoptedPath, entries: adoption.entries,
      ...(provenance ? {
        provenanceRelPath: provenance.provenanceRelPath,
        provenanceSha256Hex: provenance.provenanceSha256Hex,
      } : {}),
      adoptedAtIso: now,
    };
    if (slot) {
      updated = adoption.track === "blender-managed"
        ? {
            ...slot,
            adoptedPath,
            adoptedHash,
            provenance: {
              source: "procedural",
              license: adoption.blenderReceipt?.validation.licenseProvenance ?? "pressmake-blender-local",
              provider: "blender",
            },
          }
        : { ...slot, adoptedPath, adoptedHash };
    }
    token = `rb_${randomUUID()}`;
    history.rollbacks[token] = {
      projectId: ctx.project.projectId, baseCasVersion: adoption.expectedCasVersion,
      ...(ctx.ledger.getProjectSyncState(ctx.project.projectId)?.activeAttemptId
        ? { attemptId: ctx.ledger.getProjectSyncState(ctx.project.projectId)!.activeAttemptId! } : {}),
      token, slotId, previousSlotRecord: current ?? null, previousSlot: slot ?? null,
      jobKey: adoption.jobKey, adoptedPath, adoptedHash, createdAtIso: now,
      ...(adoption.track === "blender-managed" ? { slotDigest: slotBindingDigest(slots[slotId]!) } : {}),
    };
    // Prewrite the undo data. It is unreachable unless publication succeeds and
    // the manager associates the token with this specific job.
    await atomicWriteJsonFile(rollbackFile, history);
  } else {
    const { rollbackToken, primaryEntry, jobKey } = change.revert;
    token = rollbackToken;
    const undo = history.rollbacks[token];
    const pathAfter = undo?.adoptedPath ?? primaryEntry?.glbRelPath;
    const hashAfter = undo?.adoptedHash ?? primaryEntry?.glbSha256Hex;
    if (!undo || undo.token !== token || undo.slotId !== slotId || !current ||
        current.jobKey !== (undo.jobKey ?? jobKey) || current.jobKey !== jobKey ||
        current.primaryGlbRelPath !== pathAfter ||
        !current.entries.some(e => e.glbRelPath === pathAfter && e.glbSha256Hex === hashAfter)) {
      throw new LedgerConflictError("Rollback token does not match the current slot adoption");
    }
    const actual = await files.readBytes(current.primaryGlbRelPath, { maxFileBytes: MAX_BLENDER_OUTPUT_BYTES });
    if (sha256Hex(actual) !== hashAfter?.toLowerCase()) throw new LedgerConflictError("Adopted GLB has changed");
    const previous = undo.previousSlot ?? (undo.previousManifestRaw
      ? AssetsManifestSchema.parse(JSON.parse(undo.previousManifestRaw)).slots.find(s => s.slotId === slotId)
      : undefined);
    if (previous) {
      if (previous.slotId !== slotId || !slot || slot.adoptedPath !== pathAfter || slot.adoptedHash !== hashAfter) {
        throw new LedgerConflictError("Manifest slot has changed since adoption");
      }
      updated = previous;
    }
    if (undo.previousSlotRecord) slots[slotId] = undo.previousSlotRecord;
    else delete slots[slotId];
  }
  if (raw && updated) {
    raw.slots[index] = updated;
    AssetsManifestSchema.parse(raw);
    await files.writeText(MANIFEST_PATH, JSON.stringify(raw, null, 2) + "\n");
  }
  await files.writeText(SLOT_ADOPTIONS_REL_PATH, JSON.stringify({ schemaVersion: 1, slots, updatedAtIso: now }, null, 2) + "\n");
  return token;
}

async function publishSlotChange(host: StudioHostOpsContext, ctx: OpenProjectSession, change: SlotChange) {
  const request = "adopt" in change ? change.adopt : change.revert;
  const sync = slotGuard(host, ctx, request);
  const projectId = ctx.project.projectId;
  return host.trackProjectWrite(ctx, undefined, async abortController => {
    const { signal } = abortController;
    let token: string | undefined;
    const stage = async (dir: string, owner: string) =>
      withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
        signal.throwIfAborted();
        slotGuard(host, ctx, request, owner);
        token = await applySlotChange(ctx, dir, change);
      }, { signal });
    let result: TurnExecutionResult;
    if (sync.previewRev === null) {
      result = await updateBlankProjectConstraintsOp(host, ctx, sync.casVersion, stage, signal);
    } else {
      const session = createDeterministicStudioSession(ctx.ledger.getSessionSnapshot(projectId, sync.previewRev) ?? undefined);
      const summary = `${"adopt" in change ? "Adopt" : "Revert"} asset slot ${request.slotId}`;
      const now = Date.now();
      result = await host.runOrchestratedTurn({
        ctx, kind: "edit", abortController, turnToken: undefined, maxAiRepairRounds: 0,
        sessionOverride: {
          ...session,
          async run(req) {
            await stage(req.workspaceDir, req.attemptId);
            return {
              attemptId: req.attemptId, disposition: "settled", settled: true, cancelled: false,
              finalText: summary, inputTokens: 0, outputTokens: 0, costUsd: 0,
              provider: "pressmake-local", modelId: "asset-slot", snapshot: await session.exportSnapshot(),
            };
          },
        },
        command: {
          commandId: `slot-${randomUUID()}`, projectId, kind: "edit", prompt: summary,
          expectedRevision: sync.previewRev, expectedCasVersion: sync.casVersion, workerEpoch: sync.workerEpoch,
          createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 30 * 60_000).toISOString(),
        },
      });
    }
    if (!result.committed || result.workspaceSyncPending || !token) {
      throw new Error(result.errorMessage ?? "Asset slot publication did not finish syncing");
    }
    const nextCasVersion = sync.casVersion + 1;
    await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
      slotGuard(host, ctx, { ...request, expectedCasVersion: nextCasVersion });
      if ("revert" in change) {
        const file = path.join(ctx.canonicalWorkspaceDir, SLOT_ROLLBACKS_REL_PATH);
        const history = await readJsonFileOrNull<PersistedSlotRollbacksFile>(file);
        if (history) {
          delete history.rollbacks[change.revert.rollbackToken];
          await atomicWriteJsonFile(file, history);
        }
      }
    });
    return { nextCasVersion, rollbackToken: token };
  });
}

function createHostSlotAdoptionHandler(host: StudioHostOpsContext, ctx: OpenProjectSession): SlotAdoptionHandler {
  return {
    async adoptSlot(adopt) {
      try {
        return { adopted: true, ...await publishSlotChange(host, ctx, { adopt }) };
      } catch (error) {
        return { adopted: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
    async revertSlot(revert) {
      try {
        const { nextCasVersion } = await publishSlotChange(host, ctx, { revert });
        return { reverted: true, nextCasVersion };
      } catch (error) {
        return { reverted: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

export function progressMatchesRevisionArtifact(
  source: {
    readonly stageReceipts?: readonly { readonly artifactDigestHex?: string | undefined }[] | undefined;
    readonly runs?: readonly { readonly artifactDigestHex?: string | undefined }[] | undefined;
  },
  artifactDigestHex: string | undefined,
): boolean {
  const digests = new Set<string>();
  for (const entry of source.stageReceipts ?? []) {
    const normalized = entry.artifactDigestHex?.trim().toLowerCase();
    if (normalized) digests.add(normalized);
  }
  for (const entry of source.runs ?? []) {
    const normalized = entry.artifactDigestHex?.trim().toLowerCase();
    if (normalized) digests.add(normalized);
  }
  if (digests.size === 0) return true;
  const target = artifactDigestHex?.trim().toLowerCase();
  return Boolean(target && digests.has(target));
}

const missingLocation = "No private location available for the Codex isolation probe.";
const legacyProbe = "Codex preflight failed: " + missingLocation + " -> " + missingLocation;

// Zero usage is not a dispatch receipt. For old, untyped records require the exact
// host-generated preflight chain, including the independent stage and failure records.
function blockedRefinementRun(job: CreationJobReceipt) {
  const run = job.runs?.at(-1);
  const stage = job.stageReceipts?.find(item => item.stage === "targeted-refinement");
  const failure = job.refinementFailures?.at(-1);
  if (job.stage !== "stopped_with_gaps" || !run?.runId || !run.attemptId || !stage || !failure ||
      job.refinementRetryRunId || run.runId !== stage.runId || run.attemptId !== stage.attemptId ||
      run.assignedModelId !== stage.assignedModelId || (run.outcome && run.outcome !== stage.outcome) ||
      Date.parse(failure.recordedAt) < Date.parse(run.updatedAtIso) ||
      Date.parse(failure.recordedAt) > Date.parse(stage.updatedAtIso) ||
      Date.parse(stage.updatedAtIso) > Date.parse(job.updatedAt) ||
      run.repairIndex !== 0 || run.stepCount !== 0 || run.estimatedCostUsd !== 0 ||
      stage.outcome !== "refinement_author_failed" || failure.outcome !== stage.outcome ||
      failure.assetJobKeys.length || failure.comparison || failure.candidateSourceRev !== failure.baselineSourceRev ||
      [stage, run].some(s => s.stage !== "targeted-refinement" || s.status !== "failed" ||
        s.actualProviderId !== "codex-cli" || s.assignedProviderId !== "codex-cli" || s.actualModelId !== "unknown" ||
        s.inputTokens !== 0 || s.outputTokens !== 0 || s.modelHandoff || s.attemptActions?.length ||
        s.attemptFailures?.length || s.stepCount || s.timing?.toolRoundTripMs ||
        (s.timing && (Object.keys(s.timing.marks).length || Object.values(s.timing.counts).some(Boolean))))) return;
  if (run.refinementDispatch !== stage.refinementDispatch) return;
  if (run.refinementDispatch === "codex_isolation_unavailable" ||
      (run.refinementDispatch === undefined && run.timing && stage.timing &&
        canonicalJson(run.timing) === canonicalJson(stage.timing) &&
        (run.unmetNote === legacyProbe || run.unmetNote === missingLocation) &&
        stage.unmetNote === run.unmetNote && failure.error === run.unmetNote)) {
    return run;
  }
}

function retryAvailable(host: StudioHostOpsContext, ctx: OpenProjectSession, job: CreationJobReceipt) {
  const run = blockedRefinementRun(job);
  const checkpoint = job.checkpoint;
  const budget = job.budget;
  const { projectId } = ctx.project;
  if (!run || !checkpoint || !budget?.allowPauseResume || job.projectId !== projectId ||
      ctx.activeCreationJob || host.getActiveTurnCtx() || ctx.assetProductionJobs?.hasPendingBatches() ||
      !host.codingSessionFactory || !host.visualCriticAdapter || job.paused || !job.playabilityVerified ||
      job.refinementDraft || job.targetedRefinementPlan?.stopReason || job.deliverableRevision ||
      job.initialAttemptId !== checkpoint.attemptId || job.activeDraftRevision !== checkpoint.revision ||
      job.stageReceipts?.some(s => s.status === "cancelled" || s.status === "running") ||
      !job.depthMode || !["deep-aaa", "auto-refine"].includes(job.depthMode) ||
      Math.max(job.refinementRound, job.refinementRoundsCompleted ?? 0) >= Math.min(job.maxRefinementRounds,
        budget.maxRefinementRounds, host.maxVisualRefinementRounds ?? Infinity) ||
      !new StageModelRouter({ depthMode: job.depthMode, budget, assignments: [] }).remainingBudgetMs(creationElapsedMs(job), job.totalEstimatedCostUsd ?? 0) ||
      mediaPermissionDigest(job.mediaPolicy) !== mediaPermissionDigest(ctx.project.mediaPolicy) ||
      mediaPermissionDigest(job.mediaPolicy) !== mediaPermissionDigest(ctx.ledger.getProject(projectId)?.mediaPolicy)) return false;
  const saved = ctx.ledger.creationProgress(projectId);
  const progress = saved?.snapshot;
  const usage = buildLiveStageProgressSnapshot(job);
  const sync = ctx.ledger.getProjectSyncState(projectId);
  const failure = job.refinementFailures!.at(-1)!;
  if (!saved || !progress?.terminal || progress.jobId !== job.jobId || saved.reusesParentArtifact ||
      !sync || sync.activeAttemptId || sync.pendingSyncSourceRev || sync.syncedCasVersion !== checkpoint.casVersion ||
      saved.revision !== checkpoint.revision || saved.casVersion !== checkpoint.casVersion ||
      saved.artifactDigestHex !== checkpoint.artifactDigestHex || failure.baselineArtifactDigestHex !== saved.artifactDigestHex ||
      failure.baselineRevision !== saved.revision || failure.casVersion !== saved.casVersion ||
      JSON.stringify(progress.stageReceipts) !== JSON.stringify(job.stageReceipts) ||
      progress.inputTokens !== usage.inputTokens || progress.outputTokens !== usage.outputTokens ||
      progress.totalTokens !== usage.totalTokens || progress.stepCount !== usage.stepCount ||
      progress.estimatedCostUsd !== job.totalEstimatedCostUsd || progress.depthMode !== job.depthMode ||
      !ctx.ledger.matchesUnstartedRefinement(projectId, checkpoint.attemptId, run.updatedAtIso, failure.recordedAt)) return false;
  const revision = ctx.ledger.getRevision(projectId, saved.revision);
  const origin = revision && ctx.ledger.getAttemptByCommandId(revision.commandId);
  const verdict = ctx.ledger.getEvidence(saved.evidenceId)?.visualCriticVerdict;
  return revision?.sourceRev === failure.baselineSourceRev && origin?.status === "committed" &&
    origin.attemptId === checkpoint.attemptId && origin.committedRevision === saved.revision &&
    origin.prompt === job.originalPrompt && hashText(job.originalPrompt) === job.promptSha256 &&
    verdict?.decision === "needs_targeted_refinement" && verdict.blindIsolationVerified &&
    verdict.artifactDigestHex === saved.artifactDigestHex && hashText(canonicalJson(verdict)) === job.latestCriticVerdictHash;
}

export async function verifyRetrySource(ctx: OpenProjectSession, source: string, signal: AbortSignal) {
  await ctx.store.verifySealedSource(source, signal);
  if (await ctx.store.computeSourceDigest(ctx.canonicalWorkspaceDir, signal) !== source) {
    throw new LedgerConflictError("The current workspace no longer matches the verified refinement checkpoint");
  }
}

// Derive authority on each read. Never persist a retry grant in a rollback snapshot.
function withRefinementRetry(host: StudioHostOpsContext, ctx: OpenProjectSession, job: CreationJobReceipt,
  progress: LiveStageProgressSnapshot): LiveStageProgressSnapshot {
  if (!blockedRefinementRun(job) && !(progress.terminal && progress.stageReceipts.some(stage =>
      stage.outcome === "refinement_author_failed" && stage.refinementDispatch === "codex_isolation_unavailable"))) return progress;
  let resumable = false;
  try { resumable = retryAvailable(host, ctx, job); } catch { /* An incomplete ledger cannot authorize a retry. */ }
  return { ...progress, refinementBlocker: "codex_isolation_unavailable", resumable };
}

function recoverableReviewReceipt(job: CreationJobReceipt) {
  const vc = job.stageReceipts?.find(stage => stage.stage === "visual-critic");
  if (!vc || job.paused || !job.playabilityVerified || !job.checkpoint || job.deliverableRevision ||
      job.refinementRetryRunId || job.targetedRefinementPlan?.stopReason === "user_cancelled" ||
      job.stageReceipts?.some(stage => stage.status === "cancelled" || stage.stage === "targeted-refinement")) {
    return undefined;
  }
  if (job.stage === "stopped_with_gaps" && job.visualReviewStatus === "pending_visual_review" &&
      vc.status === "skipped_unmet" && vc.outcome === "critic_unavailable" &&
      parseReviewFailureNote(vc.unmetNote)?.phase !== "cancelled") {
    return vc;
  }
  if (job.stage === "visual_review" && (vc.status === "pending" || vc.status === "running" || vc.status === "completed" ||
      (vc.status === "skipped_unmet" && vc.outcome === "critic_unavailable" &&
        parseReviewFailureNote(vc.unmetNote)?.phase !== "cancelled"))) {
    return vc;
  }
  return undefined;
}

function reviewRecoveryAvailable(host: StudioHostOpsContext, ctx: OpenProjectSession, job: CreationJobReceipt): boolean {
  const vc = recoverableReviewReceipt(job);
  const checkpoint = job.checkpoint;
  const { projectId } = ctx.project;
  if (!vc || !checkpoint || job.projectId !== projectId ||
      ctx.activeCreationJob || host.getActiveTurnCtx() || ctx.backgroundReview ||
      ctx.assetProductionJobs?.hasPendingBatches() ||
      !(host.visualCriticAdapter || hasRegisteredVisualCritic(projectId)) ||
      job.initialAttemptId !== checkpoint.attemptId || job.activeDraftRevision !== checkpoint.revision) {
    return false;
  }
  const depthMode = job.depthMode ?? inferCreationDepthMode(job.originalPrompt);
  const budget = job.budget ?? defaultDeepCreationBudget(depthMode);
  if (!new StageModelRouter({ depthMode, budget, assignments: [] }).remainingBudgetMs(
      creationElapsedMs(job), job.totalEstimatedCostUsd ?? 0)) {
    return false;
  }
  if (mediaPermissionDigest(job.mediaPolicy) !== mediaPermissionDigest(ctx.project.mediaPolicy) ||
      mediaPermissionDigest(job.mediaPolicy) !== mediaPermissionDigest(ctx.ledger.getProject(projectId)?.mediaPolicy)) {
    return false;
  }
  const sync = ctx.ledger.getProjectSyncState(projectId);
  if (!sync || sync.activeAttemptId || sync.pendingSyncSourceRev ||
      sync.previewRev !== checkpoint.revision || sync.casVersion !== checkpoint.casVersion ||
      sync.syncedCasVersion !== checkpoint.casVersion) {
    return false;
  }
  const revision = ctx.ledger.getRevision(projectId, checkpoint.revision);
  if (!revision || revision.artifactDigestHex !== checkpoint.artifactDigestHex) return false;
  const evidence = ctx.ledger.getEvidence(revision.evidenceId);
  if (!evidence || (!evidence.visualReviewManifests?.length && !evidence.visualReviewEvidence?.frames.length)) {
    return false;
  }
  if (evidence.visualCriticVerdict && evidence.visualCriticVerdict.decision !== "pending_visual_review") {
    return false;
  }
  return true;
}

function withReviewRecovery(host: StudioHostOpsContext, ctx: OpenProjectSession, job: CreationJobReceipt,
  progress: LiveStageProgressSnapshot): LiveStageProgressSnapshot {
  if (progress.resumable || progress.paused || progress.hasOwner || !recoverableReviewReceipt(job)) return progress;
  let resumable = false;
  try { resumable = reviewRecoveryAvailable(host, ctx, job); } catch { /* An incomplete ledger cannot authorize recovery. */ }
  return resumable ? { ...progress, resumable: true } : progress;
}

function withRevisionStatus(
  ctx: OpenProjectSession, snapshot: LiveStageProgressSnapshot,
  saved: ReturnType<OpenProjectSession["ledger"]["creationProgress"]>, persist = false,
) {
  if (
    !saved ||
    saved.reusesParentArtifact ||
    saved.revision !== snapshot.bestRevision ||
    !progressMatchesRevisionArtifact(snapshot, saved.artifactDigestHex)
  ) {
    return snapshot;
  }
  const { snapshot: previous, revision: _revision, reusesParentArtifact: _reuse, visualDeliveryStatus, ...metadata } = saved;
  const current = { ...snapshot, ...metadata, visualDeliveryStatus: visualDeliveryStatus ?? snapshot.visualDeliveryStatus };
  if (persist && (current.terminal || previous?.evidenceId !== current.evidenceId || previous?.jobId !== current.jobId)) {
    ctx.ledger.recordCreationProgress(ctx.project.projectId, current);
  }
  return current;
}

export function emitLiveStageProgressForProjectOp(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
  manager: CreationJobManager,
  opts?: {
    readonly attemptId?: string;
    readonly turnToken?: string;
    readonly elapsedMs?: number;
  },
): LiveStageProgressSnapshot {
  const activeAssetJobs = ctx.assetProductionJobs?.getActiveAssetJobSnapshots() ?? [];
  const owner = ctx.activeCreationJob;
  const progress = manager.buildLiveStageProgressSnapshot(activeAssetJobs, {
    hasOwner: owner?.manager === manager && !!owner.owner && !owner.owner.abortController.signal.aborted,
    ...(activeAssetJobs.some(j => j.status === "running" || j.status === "queued")
      ? { waitingFor: "assets" as const } : owner?.waitingFor ? { waitingFor: owner.waitingFor } : {}),
  });
  if (host.getActiveProject() !== ctx || host.closingProjects.has(ctx) ||
      manager.getReceipt().projectId !== ctx.project.projectId ||
      (ctx.activeCreationJob && ctx.activeCreationJob.manager !== manager)) return progress;
  // Runs are omitted from the wire snapshot, so check their provenance before persisting.
  const saved = progress.bestRevision ? ctx.ledger.creationProgress(ctx.project.projectId) : null;
  const snapshot = withReviewRecovery(host, ctx, manager.getReceipt(),
    withRefinementRetry(host, ctx, manager.getReceipt(),
      saved && progressMatchesRevisionArtifact(manager.getReceipt(), saved.artifactDigestHex)
        ? withRevisionStatus(ctx, progress, saved, true) : progress));
  host.emit(
    {
      type: "live_stage_progress",
      snapshot,
    },
    opts?.attemptId,
    opts?.turnToken ?? ctx.activeCreationJob?.turnToken,
    ctx,
  );
  return snapshot;
}

export async function openOrGetAssetProductionJobManagerOp(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
): Promise<AssetProductionJobManager> {
  const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
  const liveCas = sync?.casVersion ?? 0;
  const liveEpoch = sync?.workerEpoch ?? 1;

  if (ctx.assetProductionJobs) {
    ctx.assetProductionJobs.setCurrentCasVersion(liveCas);
    return ctx.assetProductionJobs;
  }

  if (ctx.openingAssetJobs) return ctx.openingAssetJobs;
  const opening = openManager(host, ctx, liveCas, liveEpoch);
  ctx.openingAssetJobs = opening;
  try {
    return await opening;
  } finally {
    delete ctx.openingAssetJobs;
  }
}

async function openManager(host: StudioHostOpsContext, ctx: OpenProjectSession, liveCas: number, liveEpoch: number) {
  const candidateDir = path.join(ctx.canonicalWorkspaceDir, ".pressmake", "asset-jobs", "candidates");
  await assertNoSymlinkPath(candidateDir, { leaf: "directory", allowMissing: true });
  await mkdir(candidateDir, { recursive: true });
  const environmentCompiler =
    host.environmentAssetCompiler ?? createHostEnvironmentAssetCompiler();
  const slotAdoptionHandler = host.slotAdoptionHandlerFactory
    ? host.slotAdoptionHandlerFactory(ctx)
    : createHostSlotAdoptionHandler(host, ctx);

  const manager = await AssetProductionJobManager.open({
    projectDir: ctx.canonicalWorkspaceDir,
    candidateDir,
    ...(host.blenderExecutor ? { blenderExecutor: host.blenderExecutor } : {}),
    environmentCompiler,
    slotAdoptionHandler,
    initialCasVersion: liveCas,
    workerEpoch: liveEpoch,
    onProgress: () => {
      if (ctx.activeCreationJob) {
        try {
          emitLiveStageProgressForProjectOp(host, ctx, ctx.activeCreationJob.manager);
        } catch {
          // Isolate progress event emission failures
        }
      }
    },
  });
  host.assertNotClosing(ctx);
  manager.setCurrentCasVersion(liveCas);
  ctx.assetProductionJobs = manager;
  return manager;
}

function resolveNextResumeStageForReceipt(manager: CreationJobManager): DeepCreationStageId | undefined {
  const receipt = manager.getReceipt();
  if (receipt.checkpoint) return receipt.stage === "refining" ? "targeted-refinement" : "visual-critic";
  const depthMode = receipt.depthMode ?? inferCreationDepthMode(receipt.originalPrompt);
  const budget = receipt.budget ?? defaultDeepCreationBudget(depthMode);
  const router = new StageModelRouter({
    depthMode,
    budget,
    assignments: [] as StageModelAssignment[],
  });
  return router.resumeFromReceipt(receipt).nextResumeStage;
}

function assertCurrentProject(
  host: StudioHostOpsContext, ctx: OpenProjectSession,
  req: GetCreationJobProgressRequest, signal: AbortSignal,
): void {
  signal.throwIfAborted();
  host.assertNotClosing(ctx);
  if (host.getActiveProject() !== ctx) throw new Error("Project session has changed");
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
}

export async function getCreationJobProgressOp(
  host: StudioHostOpsContext, rawReq: GetCreationJobProgressRequest | undefined, signal: AbortSignal,
): Promise<LiveStageProgressSnapshot | null> {
  const ctx = host.requireProject();
  const req = GetCreationJobProgressRequestSchema.parse(rawReq ?? {
    projectId: ctx.project.projectId, projectSessionId: ctx.projectSessionId,
  });
  assertCurrentProject(host, ctx, req, signal);
  const loaded = ctx.activeCreationJob?.manager ?? await CreationJobManager.load(ctx.canonicalWorkspaceDir);
  assertCurrentProject(host, ctx, req, signal);
  const active = ctx.activeCreationJob;
  const manager = active?.manager ?? loaded;
  const receipt = manager?.getReceipt();
  if (receipt && receipt.projectId !== req.projectId) return null;
  // An unfinished job can be paused before its first publication. Its current
  // preview is the input to that job and need not appear in any stage receipt.
  const unpublished = receipt && !receipt.activeDraftRevision && !isTerminalCreationJob(receipt);
  const saved = unpublished ? null : ctx.ledger.creationProgress(req.projectId, { allowRollback: !active });
  if (!active && !unpublished) {
    // Metadata edits share their parent's exact digest and evidence, but never its job.
    if (saved?.reusesParentArtifact) return null;
    const snapshot = saved?.snapshot;
    if (!manager || receipt?.activeDraftRevision !== saved?.revision ||
        (snapshot && snapshot.casVersion !== saved?.casVersion)) {
      if (!snapshot?.terminal || !progressMatchesRevisionArtifact(snapshot, saved?.artifactDigestHex)) return null;
      // Historical progress can follow a rollback. A private repair requires
      // its original publication CAS and a matching receipt on disk.
      const { gameplayRepair: _expired, ...history } = snapshot;
      return withRevisionStatus(ctx, history, saved);
    }
    if (saved && receipt && !progressMatchesRevisionArtifact(receipt, saved.artifactDigestHex)) return null;
  }
  if (!manager) return null;
  const progress = withReviewRecovery(host, ctx, manager.getReceipt(),
    withRefinementRetry(host, ctx, manager.getReceipt(), withRevisionStatus(ctx, manager.buildLiveStageProgressSnapshot(ctx.assetProductionJobs?.getActiveAssetJobSnapshots() ?? [],
      { hasOwner: !!active?.owner && !active.owner.abortController.signal.aborted,
        ...(active?.waitingFor ? { waitingFor: active.waitingFor } : {}) }), saved)));
  if (receipt && progress.terminal && progress.refinementBlocker && progress.resumable) {
    try {
      await verifyRetrySource(ctx, receipt.refinementFailures!.at(-1)!.baselineSourceRev, signal);
      if (!retryAvailable(host, ctx, receipt)) progress.resumable = false;
    } catch {
      progress.resumable = false;
    }
    assertCurrentProject(host, ctx, req, signal);
  } else if (receipt && !progress.paused && !progress.hasOwner && !progress.refinementBlocker && progress.resumable &&
      recoverableReviewReceipt(receipt) && receipt.checkpoint) {
    try {
      const rev = ctx.ledger.getRevision(req.projectId, receipt.checkpoint.revision);
      if (!rev) {
        progress.resumable = false;
      } else {
        await verifyRetrySource(ctx, rev.sourceRev, signal);
        if (!reviewRecoveryAvailable(host, ctx, receipt)) progress.resumable = false;
      }
    } catch {
      progress.resumable = false;
    }
    assertCurrentProject(host, ctx, req, signal);
  }
  return progress;
}

type ScheduleResume = (
  manager: CreationJobManager, stage: DeepCreationStageId, ctx: OpenProjectSession, retryRunId?: string,
  explicitReviewResume?: boolean,
) => Promise<LiveStageProgressSnapshot>;

async function controlCreationJob(
  host: StudioHostOpsContext, req: PauseCreationJobRequest, signal: AbortSignal,
  action: "pause" | "resume" | "cancel", schedule?: ScheduleResume,
): Promise<CreationJobControlResult> {
  const ctx = host.requireProject();
  const assertCurrent = () => assertCurrentProject(host, ctx, req, signal);
  assertCurrent();
  const entry = ctx.activeCreationJob;
  const turn = host.getActiveTurnCtx();
  const expectedId = req.jobId ?? entry?.manager.getReceipt().jobId ??
    (await CreationJobManager.load(ctx.canonicalWorkspaceDir))?.getReceipt().jobId;
  const fail = (reason: string): CreationJobControlResult => ({ ok: false, reason, resumable: false });
  const locked = <T>(fn: () => Promise<T>) =>
    withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, fn, { signal });
  const loadCurrent = async () => {
    const disk = await CreationJobManager.load(ctx.canonicalWorkspaceDir);
    assertCurrent();
    const receipt = disk?.getReceipt();
    if (receipt?.jobId !== expectedId || (receipt && receipt.projectId !== req.projectId) ||
        (ctx.activeCreationJob && ctx.activeCreationJob !== entry) ||
        (host.getActiveTurnCtx() && host.getActiveTurnCtx() !== turn) ||
        (entry && entry.manager.getReceipt().jobId !== expectedId)) return undefined;
    return ctx.activeCreationJob?.manager ?? disk;
  };
  const emit = (manager: CreationJobManager) => {
    assertCurrent();
    if (manager.getReceipt().jobId !== expectedId) throw new Error("Creation job changed");
    const snapshot = emitLiveStageProgressForProjectOp(host, ctx, manager,
      req.turnToken ? { turnToken: req.turnToken } : {});
    return { ok: true, jobId: snapshot.jobId, paused: snapshot.paused,
      resumable: snapshot.resumable, snapshot };
  };
  const decision = await locked(async () => {
    const manager = await loadCurrent();
    if (manager === undefined) return fail("Creation job ID or active attempt mismatch");
    if (req.turnToken && req.turnToken !== (ctx.activeCreationJob?.turnToken ?? host.getActiveTurnCtx()?.turnToken)) {
      return fail("Creation job turnToken mismatch");
    }
    if (manager && turn && !entry) return fail("Active turn does not own this creation job");
    if (action === "resume" && "retryRunId" in req && typeof req.retryRunId === "string") {
      const runId = req.retryRunId;
      const job = manager?.getReceipt();
      if (!manager || !job || !req.jobId || req.projectSessionId !== ctx.projectSessionId || entry || turn || ctx.backgroundReview ||
          job.runs?.at(-1)?.runId !== runId || !retryAvailable(host, ctx, job)) return fail("Refinement retry is unavailable");
      const source = job.refinementFailures!.at(-1)!.baselineSourceRev;
      try {
        await verifyRetrySource(ctx, source, signal);
      } catch {
        assertCurrent();
        return fail("The current workspace no longer matches the verified refinement checkpoint");
      }
      assertCurrent();
      if (!retryAvailable(host, ctx, job)) return fail("Refinement checkpoint changed");
      await manager.claimRefinementRetry(runId);
      return { manager, stage: "targeted-refinement" as const, retryRunId: runId };
    }
    if (action === "resume" && manager && !("retryRunId" in req && req.retryRunId !== undefined)) {
      const job = manager.getReceipt();
      if (recoverableReviewReceipt(job)) {
        if (!req.jobId || req.projectSessionId !== ctx.projectSessionId || entry || turn || ctx.backgroundReview ||
            !reviewRecoveryAvailable(host, ctx, job)) return fail("Visual review resume is unavailable");
        const rev = ctx.ledger.getRevision(req.projectId, job.checkpoint!.revision);
        if (!rev) return fail("Visual review checkpoint revision is missing");
        try {
          await verifyRetrySource(ctx, rev.sourceRev, signal);
        } catch {
          assertCurrent();
          return fail("The current workspace no longer matches the verified review checkpoint");
        }
        assertCurrent();
        if (!reviewRecoveryAvailable(host, ctx, job)) return fail("Visual review checkpoint changed");
        await manager.resumeVisualReview();
        return { manager, stage: "visual-critic" as const, explicitReviewResume: true };
      }
    }
    if (manager && isTerminalCreationJob(manager.getReceipt())) return fail("Creation job has ended");
    if (action === "cancel") {
      if (manager) host.getMediaContext?.()?.mediaJobJournal.cancelStageModel(ctx.project.projectId, manager.getReceipt().jobId);
      const assets = ctx.assetProductionJobs;
      if (!manager && !turn && !assets?.hasPendingBatches()) return fail("No active creation job");
      // Never hold the filesystem lock while waiting for the orchestrator to release its lease.
      const drain = assets?.cancelAndWait();
      const stopped = turn && host.getActiveTurnCtx() === turn
        ? host.cancelActiveTurn({ projectId: req.projectId, projectSessionId: ctx.projectSessionId,
            ...(turn.turnToken ? { turnToken: turn.turnToken } : {}) })
        : undefined;
      // Visual review can still own the outer project write after the SQL turn settled.
      const owner = entry?.owner;
      if (owner && !turn) owner.abortController.abort();
      return { drain: Promise.all([drain, stopped, owner?.settledPromise.catch(() => {})]) };
    }
    if (!manager) return fail("No persisted creation job");
    // Cancelling is always allowed. A consumed retry cannot be paused and
    // resumed through the ordinary job path, which would replay the author.
    if (manager.getReceipt().refinementRetryRunId) return fail("Refinement retry already consumed");
    const active = ctx.activeCreationJob;
    if (action === "pause") {
      await manager.pauseJob(req.reason);
      if (active) {
        active.pauseRequested = true;
        if (req.reason) active.pauseReason = req.reason;
        active.router?.pause(req.reason);
        ctx.backgroundReview?.controller.abort(new Error("Paused by creator"));
      }
      return emit(manager);
    }
    if (!manager.getReceipt().paused) return fail("Creation job is not paused");
    const pausedJob = manager.getReceipt();
    if (pausedJob.checkpoint && pausedJob.stageReceipts?.some(r => r.stage === "visual-critic" && r.status === "paused")) {
      const revision = ctx.ledger.getRevision(req.projectId, pausedJob.checkpoint.revision);
      if (!req.jobId || req.projectSessionId !== ctx.projectSessionId || !revision ||
          mediaPermissionDigest(pausedJob.mediaPolicy) !== mediaPermissionDigest(ctx.project.mediaPolicy) ||
          mediaPermissionDigest(pausedJob.mediaPolicy) !== mediaPermissionDigest(ctx.ledger.getProject(req.projectId)?.mediaPolicy)) {
        return fail("Paused review authorization changed");
      }
      try {
        await verifyRetrySource(ctx, revision.sourceRev, signal);
      } catch {
        assertCurrent();
        return fail("Paused review source changed");
      }
      assertCurrent();
    }
    const stage = resolveNextResumeStageForReceipt(manager);
    if (!stage) return fail("No unfinished stage");
    if (!active || !turn || turn.state.sqlCommitted) {
      return { manager, stage, boundary: active?.owner?.settledPromise };
    }
    await manager.resumeJob();
    active.pauseRequested = false;
    delete active.pauseReason;
    active.router?.resume();
    return { ...emit(manager), nextResumeStage: stage };
  });
  if ("drain" in decision) {
    await decision.drain;
    return locked(async () => {
      const manager = await loadCurrent();
      if (manager === undefined) return fail("Creation job changed during cancellation");
      if (!manager) return { ok: true, cancelled: true, paused: false, resumable: false, snapshot: null };
      if (isTerminalCreationJob(manager.getReceipt())) {
        return manager.getReceipt().stageReceipts?.some(r => r.status === "cancelled")
          ? { ...emit(manager), cancelled: true } : fail("Creation job has ended");
      }
      await manager.cancelJob(req.reason ?? "Cancelled by creator");
      return { ...emit(manager), cancelled: true };
    });
  }
  if ("manager" in decision) {
    assertCurrent();
    try {
      await decision.boundary;
      assertCurrent();
      const snapshot = await schedule!(decision.manager, decision.stage, ctx, decision.retryRunId, decision.explicitReviewResume);
      assertCurrent();
      if (snapshot.jobId !== expectedId || snapshot.paused) return fail("Resume did not start");
      return { ok: true, jobId: snapshot.jobId, paused: false, resumable: snapshot.resumable,
        nextResumeStage: decision.stage, snapshot };
    } catch (error) {
      assertCurrent();
      return fail(error instanceof Error ? error.message : String(error));
    }
  }
  return decision;
}

export function pauseCreationJobOp(host: StudioHostOpsContext, rawReq: PauseCreationJobRequest, signal: AbortSignal) {
  return controlCreationJob(host, PauseCreationJobRequestSchema.parse(rawReq), signal, "pause");
}

export function resumeCreationJobOp(
  host: StudioHostOpsContext, rawReq: ResumeCreationJobRequest, signal: AbortSignal, schedule: ScheduleResume,
) {
  return controlCreationJob(host, ResumeCreationJobRequestSchema.parse(rawReq), signal, "resume", schedule);
}

export function cancelCreationJobOp(host: StudioHostOpsContext, rawReq: CancelCreationJobRequest, signal: AbortSignal) {
  return controlCreationJob(host, CancelCreationJobRequestSchema.parse(rawReq), signal, "cancel");
}

export function registerActiveCreationJob(
  ctx: OpenProjectSession,
  entry: ActiveCreationJobEntry,
): () => void {
  ctx.activeCreationJob = entry;
  return () => {
    if (ctx.activeCreationJob === entry) {
      delete ctx.activeCreationJob;
    }
  };
}

type BlenderRunner = NonNullable<StudioHostOpsContext["blenderExecutor"]>;
const warmProbes = new WeakMap<BlenderRunner, { flight: Promise<BlenderCapabilityReport>; until: number }>();

export function prewarmBlender(executor: BlenderRunner | undefined) {
  if (!executor) return;
  const current = warmProbes.get(executor);
  if (current && current.until > Date.now()) return current.flight;
  const flight = Promise.resolve().then(() => executor.warmSandboxVerification?.() ??
    executor.probeCapabilities({ verifySandbox: true })).catch((): BlenderCapabilityReport => {
      warmProbes.delete(executor); // A transient failure must not poison the next project.
      return { available: false, gltfExporterAvailable: false, sandboxMode: "unavailable",
        supportedRecipes: [], maxConcurrency: 1, defaultWallClockSec: 180, reason: "Blender verification failed" };
    });
  const entry = { flight, until: Infinity };
  warmProbes.set(executor, entry);
  void flight.then(report => {
    if (!report.available || !report.gltfExporterAvailable || report.sandboxMode === "unavailable" || report.verificationStatus === "failed") {
      if (warmProbes.get(executor) === entry) warmProbes.delete(executor);
    } else entry.until = Date.now() + 5_000;
  });
  return flight;
}

/** Bound only the waiter. Seatbelt verification remains shared across turns and projects. */
export async function blenderStageContext(executor: BlenderRunner | undefined, signal?: AbortSignal):
  Promise<Pick<CodingStageRoutingContext, "blenderCapability" | "blenderProbePending">> {
  signal?.throwIfAborted();
  const flight = prewarmBlender(executor);
  if (!flight) return {};
  let timer: NodeJS.Timeout | undefined;
  let abort: (() => void) | undefined;
  const timeout = new Promise<undefined>((resolve, reject) => {
    timer = setTimeout(() => resolve(undefined), 2_500);
    abort = () => reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
  });
  try {
    const blenderCapability = await Promise.race([flight, timeout]);
    return blenderCapability ? { blenderCapability } : { blenderProbePending: true };
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
  }
}

function slotBindingDigest(slot: PersistedSlotAdoptionRecord) {
  // A cached retry may publish the earlier sealed copy of the identical job.
  // The timestamp belongs to the undo grant, not to the source binding.
  const { adoptedAtIso: _timestamp, ...binding } = slot;
  return sha256Hex(Buffer.from(canonicalJson(binding)));
}

function matchesSlot(slot: PersistedSlotAdoptionRecord | undefined, job: PersistedAssetJobRecord) {
  const primary = job.entries.find(e => e.lodTier === "near-0-30m") ?? job.entries[0];
  return !!slot && !!primary && slot.jobId === job.jobId && slot.outputRelDir === job.outputRelDir && Array.isArray(slot.entries) && slot.slotId === job.slotId && slot.track === job.track &&
    slot.jobKey === job.jobKey && slot.artifactDigestHex === job.artifactDigestHex &&
    slot.primaryGlbRelPath === primary.glbRelPath && canonicalJson(slot.entries) === canonicalJson(job.entries);
}

/** Explicit tri-state provenance status: never silently treat missing legacy provenance as cryptographically verified, and forbid downgrading bound items. */
export type BlenderProvenanceStatus = "verified" | "insufficient_provenance" | "mismatch";

export interface BlenderProvenanceCheckResult {
  readonly status: BlenderProvenanceStatus;
  readonly reason?: string;
  readonly provenance?: BlenderSourceProvenance;
}

export function verifyManifestSlotBinding(
  manifestSlot: Pick<AssetSlot, "kind" | "adoptedPath" | "adoptedHash"> | undefined,
  adopted: Pick<PersistedSlotAdoptionRecord, "entries">,
  options?: { readonly wasManifestBound?: boolean },
): BlenderProvenanceStatus {
  if (!manifestSlot) {
    return options?.wasManifestBound ? "mismatch" : "insufficient_provenance";
  }
  const matches =
    manifestSlot.kind === "model3d" &&
    adopted.entries.some(
      (entry) =>
        entry.glbRelPath === manifestSlot.adoptedPath &&
        entry.glbSha256Hex.toLowerCase() === manifestSlot.adoptedHash?.toLowerCase(),
    );
  return matches ? "verified" : "mismatch";
}

export function verifyAssetStageReceipt(
  job: PersistedAssetJobRecord,
  casVersion: number,
  options?: { readonly requireAdopted?: boolean },
): BlenderProvenanceStatus {
  if ((job.status !== "completed" && job.status !== "reused_cache") || job.track !== "blender-managed") {
    return "mismatch";
  }
  const trace = job.assetReceipt;
  if (!trace) return "insufficient_provenance";
  const receipt = job.blenderReceipt;
  if (!AssetStageReceiptSchema.safeParse(trace).success || !receipt ||
      !BlenderAssetJobReceiptSchema.safeParse(receipt).success || receipt.status !== "completed" ||
      receipt.slotId !== job.slotId || !job.blenderJobReceipts.includes(receipt.jobKey) ||
      canonicalJson(receipt.lodEntries) !== canonicalJson(job.entries) ||
      (receipt.mode === "sandboxed-script" && !trace.scriptSourceSha256) ||
      job.entries.some(entry => entry.slotId !== job.slotId || !entry.glbRelPath.startsWith(job.outputRelDir + "/"))) {
    return "mismatch";
  }
  const baseMatches =
    trace.jobKey === job.jobKey &&
    trace.slotId === job.slotId &&
    trace.outputSha256Hex === job.artifactDigestHex &&
    canonicalJson(trace.lodEntries) === canonicalJson(job.entries);
  if (!baseMatches) return "mismatch";
  if (options?.requireAdopted || job.adopted || job.adoptedCasVersion !== undefined ||
      trace.stages[2] === "adopted" || trace.adoptedCasVersion !== undefined) {
    const adoptedMatches =
      job.adopted &&
      trace.stages[2] === "adopted" &&
      trace.adoptedCasVersion === job.adoptedCasVersion &&
      job.adoptedCasVersion !== undefined &&
      job.adoptedCasVersion <= casVersion;
    if (!adoptedMatches) return "mismatch";
  }
  return "verified";
}

/**
 * Verifies Blender slot provenance (provenance.json, retained offline script copy, editable scriptPath,
 * pinned inputs, raw GLB/Blend when recorded, and LOD set) aligned with `local-3d-ops.ts` (#106)
 * without requiring `adopted=true` or breaking `#111` LOD0-only previews.
 */
export async function verifyBlenderSlotProvenance(
  slot: PersistedSlotAdoptionRecord,
  readBytes: (relPath: string) => Promise<Uint8Array | null>,
  matchesFileHash: (relPath: string, expectedSha256Hex: string) => boolean | Promise<boolean>,
  options?: {
    readonly job?: PersistedAssetJobRecord;
    readonly previousSlot?: PersistedSlotAdoptionRecord;
    readonly expectedProvenanceRelPath?: string;
    readonly expectedProvenanceSha256Hex?: string;
    readonly expectedScriptPath?: string;
  },
): Promise<BlenderProvenanceCheckResult> {
  const prev = options?.previousSlot;
  const hadProvenanceBinding = Boolean(
    prev?.provenanceRelPath ||
    prev?.provenanceSha256Hex ||
    options?.expectedProvenanceRelPath ||
    options?.expectedProvenanceSha256Hex,
  );
  const expectedScriptPath = options?.expectedScriptPath ?? prev?.scriptPath;
  if (expectedScriptPath && slot.scriptPath !== expectedScriptPath) {
    return { status: "mismatch", reason: "Bound scriptPath was removed or changed" };
  }
  if (!slot.provenanceRelPath && !slot.provenanceSha256Hex) {
    if (hadProvenanceBinding) {
      return { status: "mismatch", reason: "Cannot downgrade a provenance-bound slot by stripping provenance fields" };
    }
    return { status: "insufficient_provenance", reason: "Legacy slot has no retained provenance.json" };
  }
  if (!slot.provenanceRelPath || !slot.provenanceSha256Hex || !isOfflineArtSourcePath(slot.provenanceRelPath)) {
    return { status: "mismatch", reason: "Incomplete or non-offline provenance reference" };
  }
  if (
    (prev?.provenanceRelPath && slot.provenanceRelPath !== prev.provenanceRelPath) ||
    (prev?.provenanceSha256Hex && slot.provenanceSha256Hex !== prev.provenanceSha256Hex) ||
    (options?.expectedProvenanceRelPath && slot.provenanceRelPath !== options.expectedProvenanceRelPath) ||
    (options?.expectedProvenanceSha256Hex && slot.provenanceSha256Hex !== options.expectedProvenanceSha256Hex)
  ) {
    return { status: "mismatch", reason: "Provenance path or digest changed" };
  }
  try {
    const bytes = await readBytes(slot.provenanceRelPath);
    if (!bytes || sha256Hex(bytes) !== slot.provenanceSha256Hex.toLowerCase()) {
      return { status: "mismatch", reason: "Provenance file missing or digest mismatch" };
    }
    const parsed = BlenderSourceProvenanceSchema.safeParse(JSON.parse(Buffer.from(bytes).toString("utf8")));
    if (!parsed.success) {
      return { status: "mismatch", reason: "Invalid provenance schema" };
    }
    const proof = parsed.data;
    if (
      proof.jobId !== slot.jobId ||
      proof.jobKey !== slot.jobKey ||
      proof.slotId !== slot.slotId ||
      proof.artifacts.artifactDigestHex.toLowerCase() !== slot.artifactDigestHex.toLowerCase() ||
      proof.artifacts.primaryGlbRelPath !== slot.primaryGlbRelPath ||
      proof.artifacts.primaryGlbSha256Hex.toLowerCase() !==
        slot.entries.find(entry => entry.glbRelPath === slot.primaryGlbRelPath)?.glbSha256Hex.toLowerCase()
    ) {
      return { status: "mismatch", reason: "Provenance metadata does not match slot adoption" };
    }
    if (
      proof.artifacts.lodEntries.length !== slot.entries.length ||
      !slot.entries.every((entry) =>
        proof.artifacts.lodEntries.some(
          (lod) =>
            lod.lodTier === entry.lodTier &&
            lod.glbRelPath === entry.glbRelPath &&
            lod.triangleCount === entry.triangleCount && lod.materialCount === entry.materialCount &&
            lod.glbSha256Hex.toLowerCase() === entry.glbSha256Hex.toLowerCase(),
        ),
      )
    ) {
      return { status: "mismatch", reason: "Provenance LOD entries do not match slot entries" };
    }
    const job = options?.job;
    if (job) {
      if (
        !matchesSlot(slot, job) ||
        job.blenderReceipt?.mode !== proof.mode || job.blenderReceipt.seed !== proof.seed ||
        job.blenderReceipt.originMode !== proof.originMode || job.blenderReceipt.sandboxMode !== proof.policy.sandboxMode
      ) {
        return { status: "mismatch", reason: "Job record does not match slot adoption" };
      }
      const trace = job.assetReceipt;
      if (!trace) return { status: "insufficient_provenance", reason: "No issued stage receipt" };
      if (trace.scriptSourceSha256?.toLowerCase() !== proof.scriptSourceSha256?.toLowerCase() ||
          new Set(proof.inputs.map(input => input.name)).size !== proof.inputs.length ||
          canonicalJson(trace.inputAssetHashes) !== canonicalJson(Object.fromEntries(
            proof.inputs.map(input => [input.name, input.sha256Hex])))) {
        return { status: "mismatch", reason: "Script or input digests diverged from production receipt" };
      }
    }
    if (proof.mode === "sandboxed-script" && (!proof.scriptRelPath || !proof.scriptSourceSha256)) {
      return { status: "mismatch", reason: "Retained Blender script binding missing" };
    }
    if (proof.scriptRelPath) {
      if (
        !isOfflineArtSourcePath(proof.scriptRelPath) ||
        !proof.scriptSourceSha256 ||
        !(await matchesFileHash(proof.scriptRelPath, proof.scriptSourceSha256.toLowerCase()))
      ) {
        return { status: "mismatch", reason: "Retained Blender source script missing or tampered" };
      }
    }
    const expectedScriptDigest = (job?.assetReceipt?.scriptSourceSha256 ?? proof.scriptSourceSha256)?.toLowerCase();
    const editable = slot.scriptPath ?? proof.originalScriptPath;
    if (editable) {
      if ((proof.originalScriptPath && proof.originalScriptPath !== editable) ||
          !expectedScriptDigest || !(await matchesFileHash(editable, expectedScriptDigest))) {
        return { status: "mismatch", reason: "Editable Blender script missing or tampered" };
      }
    }
    for (const input of proof.inputs) {
      if (
        !isOfflineArtSourcePath(input.relPath) ||
        (input.originalPath && !(await matchesFileHash(input.originalPath, input.sha256Hex.toLowerCase()))) ||
        !(await matchesFileHash(input.relPath, input.sha256Hex.toLowerCase()))
      ) {
        return { status: "mismatch", reason: `Retained input "${input.name}" missing or tampered` };
      }
    }
    // Check raw GLB & raw Blend whenever recorded on provenance OR produced by a full production job
    // (preserving #111 preview LOD0 jobs where rawGlbRelPath/rawBlendRelPath are legitimately omitted).
    const { rawGlbRelPath, rawGlbSha256Hex, rawBlendRelPath, rawBlendSha256Hex } = proof.artifacts;
    const jobRawGlb = job?.blenderReceipt?.rawGlbRelPath;
    const jobRawGlbHash = jobRawGlb ? job.rawHashes?.[jobRawGlb]?.toLowerCase() : undefined;
    if (Boolean(rawGlbRelPath) !== Boolean(rawGlbSha256Hex) ||
        (job && (rawGlbRelPath !== jobRawGlb || rawGlbSha256Hex?.toLowerCase() !== jobRawGlbHash))) {
      return { status: "mismatch", reason: "Provenance raw GLB metadata diverged from job receipt" };
    }
    if (rawGlbRelPath) {
      if (!rawGlbSha256Hex || !(await matchesFileHash(rawGlbRelPath, rawGlbSha256Hex.toLowerCase()))) {
        return { status: "mismatch", reason: "Raw GLB missing or tampered" };
      }
    }
    const jobRawBlend = job?.blenderReceipt?.rawBlendRelPath;
    const jobRawBlendHash = jobRawBlend ? job.rawHashes?.[jobRawBlend]?.toLowerCase() : undefined;
    if (Boolean(rawBlendRelPath) !== Boolean(rawBlendSha256Hex) ||
        (job && (rawBlendRelPath !== jobRawBlend || rawBlendSha256Hex?.toLowerCase() !== jobRawBlendHash))) {
      return { status: "mismatch", reason: "Provenance raw .blend metadata diverged from job receipt" };
    }
    if (rawBlendRelPath) {
      if (!rawBlendSha256Hex || !(await matchesFileHash(rawBlendRelPath, rawBlendSha256Hex.toLowerCase()))) {
        return { status: "mismatch", reason: "Raw .blend missing or tampered" };
      }
    }
    return { status: "verified", provenance: proof };
  } catch {
    return { status: "mismatch", reason: "Failed to read or parse provenance" };
  }
}

function verifySnapshotBlenderProvenance(
  slot: PersistedSlotAdoptionRecord,
  source: VerifiedSourceSnapshot,
  options?: Parameters<typeof verifyBlenderSlotProvenance>[3],
) {
  return verifyBlenderSlotProvenance(
    slot,
    (rel) => source.readFile(rel, 1024 * 1024),
    (rel, digest) => source.files.some((f) => f.path === rel && f.sha256Hex.toLowerCase() === digest.toLowerCase()),
    options,
  );
}

/** A later round may add slots. Only the Host's verified replacement can change an existing Blender slot. */
export async function preservesBlenderAdoption(ctx: OpenProjectSession, sourceRev: string, workspace: string,
  staged: ReadonlyMap<string, { jobKey: string }>) {
  try {
    const bytes = await ctx.store.readSourceFile(sourceRev, SLOT_ADOPTIONS_REL_PATH);
    if (!bytes) return false;
    const tracked = createRestrictedWorkspaceOps(workspace, { maxFileBytes: MAX_BLENDER_OUTPUT_BYTES });
    const next = JSON.parse(await tracked.readText(SLOT_ADOPTIONS_REL_PATH)) as PersistedSlotAdoptionsFile;
    const slots = (JSON.parse(bytes) as PersistedSlotAdoptionsFile).slots;
    const priorManifestRaw = await ctx.store.readSourceFile(sourceRev, MANIFEST_PATH);
    const priorManifest = priorManifestRaw ? AssetsManifestSchema.parse(JSON.parse(priorManifestRaw)) : undefined;
    const nextManifestRaw = await readJsonFileOrNull<ReturnType<typeof AssetsManifestSchema.parse>>(
      await resolveWorkspacePath(workspace, MANIFEST_PATH, { allowMissingLeaf: true }),
    );
    const nextManifest = nextManifestRaw ? AssetsManifestSchema.parse(nextManifestRaw) : undefined;
    const files = await ctx.store.openSourceSnapshot(sourceRev);
    const workspaceMatches = async (rel: string, digest: string) => {
      try {
        return sha256Hex(await tracked.readBytes(rel)) === digest.toLowerCase();
      } catch {
        return false;
      }
    };
    const jobs = ctx.assetProductionJobs?.getPersistedRecords();
    let retained = false;
    for (const slot of Object.values(slots)) {
      if (slot.track !== "blender-managed") continue;
      const candidate = next.slots[slot.slotId];
      if (candidate?.track !== "blender-managed") return false;
      const wasManifestBound = Boolean(priorManifest?.slots.some((s) => s.slotId === slot.slotId));
      const binding = nextManifest?.slots.find((s) => s.slotId === slot.slotId);
      if (verifyManifestSlotBinding(binding, candidate, { wasManifestBound }) === "mismatch") return false;
      // Staged entries and all their LOD bytes were checked in the Host's build snapshot.
      if (staged.get(slot.slotId)?.jobKey === candidate.jobKey) {
        retained = true;
        continue;
      }
      if (canonicalJson(candidate) !== canonicalJson(slot)) return false;
      if (slot.scriptPath) {
        const snapScript = files.files.find((f) => f.path === slot.scriptPath);
        if (!snapScript || !(await workspaceMatches(slot.scriptPath, snapScript.sha256Hex))) return false;
      }
      const job = jobs?.find(record => record.jobKey === slot.jobKey && record.slotId === slot.slotId);
      if (!job && slot.provenanceRelPath) return false;
      if (job && (!matchesSlot(slot, job) || verifyAssetStageReceipt(job,
          ctx.ledger.getProjectSyncState(ctx.project.projectId)?.casVersion ?? -1,
          { requireAdopted: true }) !== "verified")) return false;
      const snapProv = await verifySnapshotBlenderProvenance(slot, files, job ? { job } : {});
      const diskProv = await verifyBlenderSlotProvenance(
        candidate,
        (rel) => tracked.readBytes(rel).catch(() => null),
        workspaceMatches,
        { previousSlot: slot, ...(job ? { job } : {}) },
      );
      if (snapProv.status === "mismatch" || diskProv.status === "mismatch") return false;
      if (snapProv.status === "verified" && diskProv.status !== "verified") return false;
      for (const lod of slot.entries) {
        const source = files.files.find(file => file.path === lod.glbRelPath);
        if (!source || source.sha256Hex !== lod.glbSha256Hex ||
            sha256Hex(await tracked.readBytes(lod.glbRelPath)) !== source.sha256Hex) return false;
        retained = true;
      }
    }
    return retained;
  } catch {
    return false;
  }
}

/** Enumerate only host-issued operations. A legacy creation has exactly one unnamed grant. */
export function stageModelGrants(journal: import("@pressmake/core").MediaJobJournal, projectId: string,
  scope: import("@pressmake/protocol").StageModelScope) {
  const legacy = journal.stageModel(projectId, scope);
  if (legacy) return [{ grant: legacy, operationId: undefined }];
  return journal.listJobs({ projectId, kind: "model3d" }).flatMap(job => {
    const stage = job.collectionOptions?.stageModel;
    if (stage?.creationJobId !== scope.creationJobId || stage.policyDigest !== scope.policyDigest) return [];
    const operationId = job.idempotencyKey;
    const grant = journal.stageModel(projectId, scope, operationId);
    return grant && !grant.adoptedDigest ? [{ grant, operationId }] : [];
  });
}

async function verifiedBlenderAdoptions(ctx: OpenProjectSession, revision: RevisionRecord, casVersion: number) {
  const adopted: string[] = [];
  const projectId = ctx.project.projectId;
  const records = ctx.assetProductionJobs?.getPersistedRecords().filter(job => job.adopted && job.track === "blender-managed");
  if (!records?.length) return adopted;
  try {
    const bytes = await ctx.store.readSourceFile(revision.sourceRev, SLOT_ADOPTIONS_REL_PATH);
    if (!bytes) return adopted;
    const slots = (JSON.parse(bytes) as PersistedSlotAdoptionsFile).slots;
    const files = await ctx.store.openSourceSnapshot(revision.sourceRev);
    const manifestBytes = await ctx.store.readSourceFile(revision.sourceRev, MANIFEST_PATH);
    const manifest = manifestBytes !== null ? AssetsManifestSchema.parse(JSON.parse(manifestBytes)) : undefined;
    // Carry forward historical manifest/provenance bindings from the prior revision to block silent downgrade edits.
    const priorRevision = revision.parentRevision ? ctx.ledger.getRevision(projectId, revision.parentRevision) : null;
    const priorManifestBytes = priorRevision ? await ctx.store.readSourceFile(priorRevision.sourceRev, MANIFEST_PATH) : null;
    const priorManifest = priorManifestBytes ? AssetsManifestSchema.parse(JSON.parse(priorManifestBytes)) : undefined;
    const priorSlotsBytes = priorRevision ? await ctx.store.readSourceFile(priorRevision.sourceRev, SLOT_ADOPTIONS_REL_PATH) : null;
    const priorSlots = priorSlotsBytes ? (JSON.parse(priorSlotsBytes) as PersistedSlotAdoptionsFile).slots : undefined;
    const rollbackFile = path.join(ctx.canonicalWorkspaceDir, SLOT_ROLLBACKS_REL_PATH);
    await assertNoSymlinkPath(rollbackFile, { leaf: "file", allowMissing: true });
    const history = await readJsonFileOrNull<PersistedSlotRollbacksFile>(rollbackFile);
    let updatedHistory = false;
    for (const record of records) {
      const slot = slots?.[record.slotId];
      if (!slot || !record.blenderReceipt || !matchesSlot(slot, record) ||
          verifyAssetStageReceipt(record, casVersion, { requireAdopted: true }) !== "verified") continue;
      const priorSameJob = priorSlots?.[record.slotId]?.jobKey === record.jobKey ? priorSlots[record.slotId] : undefined;
      // Match the host-issued binding even after two or more metadata edits. A new
      // adoption of a cached job may legitimately bind a different editable script.
      const grant = record.rollbackToken ? history?.rollbacks[record.rollbackToken] : undefined;
      if (record.rollbackToken && (!grant || grant.token !== record.rollbackToken ||
          (grant.projectId && grant.projectId !== projectId) || grant.slotId !== slot.slotId || grant.jobKey !== record.jobKey ||
          (grant.slotDigest && grant.slotDigest !== slotBindingDigest(slot)))) continue;
      const binding = manifest?.slots.find(s => s.slotId === slot.slotId);
      const wasManifestBound = Boolean(grant?.manifestBound || grant?.previousSlot ||
        priorManifest?.slots.some(s => s.slotId === slot.slotId));
      if (verifyManifestSlotBinding(binding, slot, { wasManifestBound }) === "mismatch") {
        continue;
      }
      const provCheck = await verifySnapshotBlenderProvenance(slot, files, {
        job: record,
        ...(!grant?.slotDigest && priorSameJob ? { previousSlot: priorSameJob } : {}),
      });
      if (provCheck.status !== "verified" || !record.entries.every(lod =>
          files.files.some(file => file.path === lod.glbRelPath && file.sha256Hex === lod.glbSha256Hex))) continue;
      if (history && grant && binding && !grant.previousSlot && !grant.manifestBound) {
        history.rollbacks[grant.token] = { ...grant, manifestBound: true };
        updatedHistory = true;
      }
      adopted.push(record.blenderReceipt.jobKey);
    }
    if (updatedHistory) {
      // Under the same project lock as slot adoption. Preserve all undo payloads.
      const live = ctx.ledger.getProjectSyncState(projectId);
      if (live?.casVersion !== casVersion || live.previewRev !== revision.revision) return [];
      await atomicWriteJsonFile(rollbackFile, history);
    }
  } catch {
    // Corrupt metadata cannot establish adoption. Still checkpoint the current gaps.
    return [];
  }
  return adopted;
}

// Called under the project lock. A cached job or a generated but unused file is not adoption.
export async function refreshCreationChecks(ctx: OpenProjectSession, manager: CreationJobManager,
  revision: RevisionRecord, proof: PlaytestEvidence, casVersion: number, attemptId: string, userEdit = false,
  journal?: import("@pressmake/core").MediaJobJournal) {
  const projectId = ctx.project.projectId;
  if (proof.artifactDigestHex !== revision.artifactDigestHex || !proof.promotable) {
    throw new LedgerConflictError("Creation checkpoint evidence changed");
  }
  const adopted = await verifiedBlenderAdoptions(ctx, revision, casVersion);
  const sync = ctx.ledger.getProjectSyncState(projectId);
  if (sync?.casVersion !== casVersion || sync.previewRev !== revision.revision ||
      ctx.ledger.getRevision(projectId, revision.revision)?.artifactDigestHex !== proof.artifactDigestHex) {
    throw new LedgerConflictError("Creation checkpoint lost its revision");
  }
  if (adopted.length) ctx.ledger.recordBlenderAdoption(projectId, revision.revision, proof.artifactDigestHex, adopted);
  if (userEdit) await manager.recordVerifiedEdit(revision.revision, proof.visualDeliveryStatus === "visual_passed");
  const previous = manager.getReceipt();
  const required = previous.hardConstraints.includes("External 3D model");
  const scope = modelScope(previous.jobId, ctx.project.mediaPolicy, revision.revision - 1, casVersion - 1, required);
  if (!userEdit && journal && scope) {
    const source = await ctx.store.openSourceSnapshot(revision.sourceRev);
    const latest = ctx.ledger.getProjectSyncState(projectId);
    if (latest?.previewRev !== revision.revision || latest.casVersion !== casVersion ||
        latest.workerEpoch !== sync.workerEpoch || latest.activeAttemptId) throw new LedgerConflictError("Expired media handoff");
    for (const { grant, operationId } of stageModelGrants(journal, projectId, scope)) {
      const visible = grant.intakeHash && grant.job.status === "completed" &&
        source.files.some(file => file.path === grant.target && file.sha256Hex === grant.intakeHash) &&
        stageModelVisible(proof, grant.intakeHash);
      journal.advanceStageModel(projectId, scope, { casVersion, revision: revision.revision,
        ...(visible ? { adoptedDigest: proof.artifactDigestHex } : {}) }, operationId);
      if (visible && grant.intakeHash) {
        ctx.ledger.recordStageModelProof(projectId, revision.revision, proof.artifactDigestHex, grant.intakeHash);
      }
    }
  }
  const { check, gaps } = ctx.ledger.creationMachineChecks(projectId, revision.revision, proof);
  const frameRateGaps = evaluateExplicitFrameRateGaps(proof, [previous.originalPrompt, ...previous.hardConstraints])
    .map(gap => gap.message);
  const mergedGaps = [...new Set([...gaps, ...frameRateGaps])];
  await manager.checkpoint({
    ...(!userEdit ? { checkpoint: { revision: revision.revision, artifactDigestHex: proof.artifactDigestHex, casVersion, attemptId } } : {}),
    machineChecks: [...(previous.machineChecks ?? []), check].slice(-128),
    unmetRequirements: mergedGaps, blenderJobReceipts: [...new Set([...(previous.blenderJobReceipts ?? []), ...adopted])].slice(-64),
  });
}

export interface StagedAssetGrant {
  readonly jobKey: string;
  readonly token: string;
  readonly blenderJobReceipts: readonly string[];
  readonly provenanceRelPath?: string;
  readonly provenanceSha256Hex?: string;
  readonly scriptPath?: string;
  readonly manifestBound?: boolean;
}

export type ReplacementVerificationStatus =
  | "verified"
  | "stale_model_loaded"
  | "observation_missing"
  | "no_replaced_slots"
  | "no_baseline_observation";

export type ReplacementMissingReason =
  | "viewport_audit_missing"
  | "probe_not_detected"
  | "occluded"
  | "truncated_or_unseen";

export interface ReplacementVerificationGap {
  readonly status: "stale_model_loaded" | "observation_missing";
  readonly slotId: string;
  readonly viewport: ViewportId;
  readonly previousJobKey: string;
  readonly nextJobKey: string;
  readonly observedStaleHashes: readonly string[];
  readonly allowedNextHashes: readonly string[];
  readonly missingReason?: ReplacementMissingReason;
  readonly message: string;
}

export interface ReplacementVerificationResult {
  readonly status: ReplacementVerificationStatus;
  readonly checkedSlots: readonly string[];
  readonly gaps: readonly ReplacementVerificationGap[];
}

/** Produce into an isolated candidate. Only the winning, published source can confirm adoption. */
export function createStagedAssetProducer(params: {
  host: StudioHostOpsContext;
  ctx: OpenProjectSession;
  workerEpoch: number;
  expectedCasVersion: number;
  attemptId?: string;
  /** Verified staged grants carried forward from a sealed private draft (never from a rejected edit). */
  initialStaged?: ReadonlyMap<string, StagedAssetGrant>;
  ownsCandidate: () => boolean;
  signal?: AbortSignal;
}) {
  const { host, ctx, workerEpoch, expectedCasVersion, attemptId, ownsCandidate } = params;
  const staged = new Map<string, StagedAssetGrant>(params.initialStaged);
  const sessionId = ctx.projectSessionId;
  const projectId = ctx.project.projectId;
  const latest = new Map<string, symbol>();
  async function produceAsset(spec: AssetProductionJobSpec, workspace: string) {
    const slot = spec.order.slotId;
    const version = Symbol();
    const policy = mediaPermissionDigest(ctx.project.mediaPolicy);
    latest.set(slot, version);
    const assertCurrent = () => {
      params.signal?.throwIfAborted();
      if (!ownsCandidate() || path.resolve(workspace) === path.resolve(ctx.canonicalWorkspaceDir) ||
          latest.get(slot) !== version || ctx.projectSessionId !== sessionId || ctx.project.projectId !== projectId ||
          policy !== mediaPermissionDigest(ctx.project.mediaPolicy) || mediaBlocked(ctx.project.mediaPolicy, "local", { slot })) {
        throw new LedgerConflictError("Asset production requires the active isolated attempt");
      }
      slotGuard(host, ctx, { workerEpoch, expectedCasVersion }, attemptId);
    };
    assertCurrent();
    const jobs = await host.getAssetProductionJobManager();
    const readSlot = async () => {
      const file = await resolveWorkspacePath(workspace, SLOT_ADOPTIONS_REL_PATH, { allowMissingLeaf: true });
      const state = await readJsonFileOrNull<PersistedSlotAdoptionsFile>(file);
      const manifestFile = await resolveWorkspacePath(workspace, MANIFEST_PATH, { allowMissingLeaf: true });
      const manifest = await readJsonFileOrNull<ReturnType<typeof AssetsManifestSchema.parse>>(manifestFile);
      const binding = manifest?.slots.find(entry => entry.slotId === slot);
      return {
        digest: canonicalJson([state?.slots[slot] ?? null, binding ?? null]),
        manifestBound: Boolean(binding),
      };
    };
    const initialSlot = await readSlot();
    // The durable job manager lives in the project. Resolve mutable input paths in the
    // leased workspace and give it only the exact, digest-bound bytes for this invocation.
    let pinned: AssetProductionJobSpec & { inputData?: ReadonlyMap<string, Uint8Array> } = spec;
    let blenderSourceBase: Omit<StagedBlenderSourceContext, "rawHashes"> | undefined;
    if (spec.track === "blender-managed") {
      if (spec.scriptPath || spec.inputs) {
        const prepared = await prepareBlenderSource(spec.order, { ...spec, workspaceDir: workspace,
          ...(params.signal ? { signal: params.signal } : {}) });
        pinned = { track: spec.track, jobId: spec.jobId, order: prepared.order,
          ...(prepared.scriptSource === undefined ? {} : { scriptSource: prepared.scriptSource }),
          ...(prepared.data.size ? { inputData: prepared.data } : {}) };
        blenderSourceBase = {
          order: structuredClone(prepared.order),
          ...(prepared.scriptSource === undefined ? {} : { scriptSource: prepared.scriptSource }),
          ...(spec.scriptPath ? { originalScriptPath: spec.scriptPath } : {}),
          ...(prepared.data.size ? { inputData: new Map(prepared.data) } : {}),
          ...(spec.inputs ? { originalInputs: { ...spec.inputs } } : {}),
          adoptedParams: structuredClone(prepared.adoptedParams),
          ignoredParams: [...prepared.ignoredParams],
          supportedParams: structuredClone(prepared.supportedParams),
          policyDigest: policy ?? null,
        };
      } else {
        const effectiveOrder: BlenderAssetJobOrder = structuredClone(spec.order);
        if (spec.params) {
          effectiveOrder.recipeParams = { ...effectiveOrder.recipeParams, ...spec.params };
        }
        const resolvedParams = resolveBlenderParams(effectiveOrder);
        blenderSourceBase = {
          order: effectiveOrder,
          ...(spec.scriptSource === undefined ? {} : { scriptSource: spec.scriptSource }),
          adoptedParams: structuredClone(resolvedParams.adoptedParams),
          ignoredParams: [...resolvedParams.ignoredParams],
          supportedParams: structuredClone(resolvedParams.supportedParams),
          policyDigest: policy ?? null,
        };
      }
    }
    assertCurrent();
    const batch = await jobs.runBatch([pinned], {
      adoptOnComplete: false, verifySandbox: true, ...(params.signal ? { signal: params.signal } : {}),
    });
    assertCurrent();
    const job = batch.records[0];
    if (!job?.artifactDigestHex || (job.status !== "completed" && job.status !== "reused_cache")) {
      const message = job?.errorMessage || "Asset production did not complete";
      throw new Error(spec.track === "blender-managed" && spec.scriptPath
        ? message.replaceAll("<sandboxed-script>", () => spec.scriptPath!) : message);
    }
    if (pinned.track === "blender-managed" && pinned.scriptSource !== undefined &&
        job.assetReceipt?.scriptSourceSha256 !== sha256Hex(Buffer.from(pinned.scriptSource))) {
      throw new LedgerConflictError("Model source digest changed");
    }
    if (job.track === "blender-managed" && verifyAssetStageReceipt(job, expectedCasVersion) !== "verified") {
      throw new LedgerConflictError("Invalid Blender production receipt");
    }
    const { blenderReceipt, environmentReceipt, ...record } = job;
    const adopt: SlotAdoptionContext = {
      ...record, artifactDigestHex: job.artifactDigestHex, workerEpoch, expectedCasVersion,
      ...(blenderReceipt ? { blenderReceipt } : {}),
      ...(environmentReceipt ? { environmentReceipt } : {}),
    };
    const blenderSource: StagedBlenderSourceContext | undefined = blenderSourceBase
      ? {
          ...blenderSourceBase,
          ...(job.adoptedParams ? { adoptedParams: structuredClone(job.adoptedParams) } : {}),
          ...(job.ignoredParams ? { ignoredParams: [...job.ignoredParams] } : {}),
          ...(job.supportedParams ? { supportedParams: structuredClone(job.supportedParams) } : {}),
          ...(job.rawHashes ? { rawHashes: { ...job.rawHashes } } : {}),
        }
      : undefined;
    await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
      assertCurrent();
      if (job.slotId !== slot || job.track !== spec.track || job.baseline?.workerEpoch !== workerEpoch ||
          job.baseline.casVersion !== expectedCasVersion) throw new LedgerConflictError("Asset baseline changed");
      const before = (await ctx.store.snapshotSource(workspace, params.signal)).sourceRev;
      if ((await readSlot()).digest !== initialSlot.digest) throw new LedgerConflictError("Slot edited during production");
      if (spec.track === "blender-managed" && pinned.track === "blender-managed" && (spec.scriptPath || spec.inputs)) {
        await prepareBlenderSource(pinned.order, { ...spec, workspaceDir: workspace,
          ...(params.signal ? { signal: params.signal } : {}) });
      }
      const isolated = await ctx.store.createIsolatedStagingFromSourceRev(before, params.signal ? { signal: params.signal } : {});
      try {
        // Inline source is retained in provenance. An unrelated file with identical bytes
        // does not establish an editable source path.
        const scriptPath = spec.track === "blender-managed" && spec.scriptPath
          ? normalizePosixRel(spec.scriptPath)
          : undefined;
        const token = await applySlotChange(ctx, isolated.stagingWorkspace, {
          adopt: structuredClone(adopt),
          ...(scriptPath ? { scriptPath } : {}),
          ...(blenderSource ? { blenderSource } : {}),
        });
        const stagedAdoptions = await readJsonFileOrNull<PersistedSlotAdoptionsFile>(
          await resolveWorkspacePath(isolated.stagingWorkspace, SLOT_ADOPTIONS_REL_PATH, { allowMissingLeaf: true }),
        );
        const stagedSlot = stagedAdoptions?.slots[job.slotId];
        const after = (await ctx.store.snapshotSource(isolated.stagingWorkspace, params.signal)).sourceRev;
        await ctx.store.restoreSource(after, workspace, {
          expectedDisplacedSourceRev: before, assertCurrent,
          beforeApply: async () => {
            await ctx.store.verifyWorkspaceMatchesSourceRev(workspace, before);
            assertCurrent();
          },
        });
        staged.set(job.slotId, {
          jobKey: job.jobKey,
          token,
          manifestBound: initialSlot.manifestBound,
          ...(scriptPath ? { scriptPath } : {}),
          blenderJobReceipts: [...job.blenderJobReceipts],
          ...(stagedSlot?.provenanceRelPath ? { provenanceRelPath: stagedSlot.provenanceRelPath } : {}),
          ...(stagedSlot?.provenanceSha256Hex ? { provenanceSha256Hex: stagedSlot.provenanceSha256Hex } : {}),
        });
      } finally {
        await isolated.cleanup();
      }
    }, params.signal ? { signal: params.signal } : undefined);
    return job;
  }

  async function checkStagedAssets(workspace: string) {
    if (!staged.size) return;
    const tracked = createRestrictedWorkspaceOps(workspace, { maxFileBytes: MAX_BLENDER_OUTPUT_BYTES });
    const { slots } = JSON.parse(await tracked.readText(SLOT_ADOPTIONS_REL_PATH)) as PersistedSlotAdoptionsFile;
    const jobs = ctx.assetProductionJobs ?? await host.getAssetProductionJobManager();
    const records = jobs.getPersistedRecords();
    const manifestRaw = await readJsonFileOrNull<ReturnType<typeof AssetsManifestSchema.parse>>(
      await resolveWorkspacePath(workspace, MANIFEST_PATH, { allowMissingLeaf: true }),
    );
    const manifest = manifestRaw ? AssetsManifestSchema.parse(manifestRaw) : undefined;
    const workspaceMatches = async (rel: string, digest: string) => {
      try {
        return sha256Hex(await tracked.readBytes(rel)) === digest.toLowerCase();
      } catch {
        return false;
      }
    };
    for (const [slot, { jobKey, scriptPath, manifestBound, provenanceRelPath, provenanceSha256Hex }] of staged) {
      const job = records.find(record => record.jobKey === jobKey && record.slotId === slot);
      if (!job || !matchesSlot(slots[slot], job)) throw new Error(`Staged asset slot changed: ${slot}`);
      if (job.track === "blender-managed" &&
          (!provenanceRelPath || !provenanceSha256Hex || verifyAssetStageReceipt(job, expectedCasVersion) !== "verified")) {
        throw new Error(`Staged asset receipt or provenance changed: ${slot}`);
      }
      const binding = slots[slot]!;
      const entry = manifest?.slots.find(s => s.slotId === slot);
      if (verifyManifestSlotBinding(entry, binding, { wasManifestBound: Boolean(manifestBound) }) === "mismatch") {
        throw new Error(`Staged asset manifest changed: ${slot}`);
      }
      if (binding.scriptPath !== scriptPath ||
          (scriptPath && !(await workspaceMatches(scriptPath, job.assetReceipt?.scriptSourceSha256 ?? "")))) {
        throw new Error(`Model source changed. Rebuild this slot from ${scriptPath ?? slot}`);
      }
      for (const lod of job.entries) {
        if (sha256Hex(await tracked.readBytes(lod.glbRelPath)) !== lod.glbSha256Hex) {
          throw new Error(`Staged asset digest changed: ${lod.glbRelPath}`);
        }
      }
      const provCheck = await verifyBlenderSlotProvenance(
        binding,
        (rel) => tracked.readBytes(rel).catch(() => null),
        workspaceMatches,
        {
          job,
          ...(provenanceRelPath ? { expectedProvenanceRelPath: provenanceRelPath } : {}),
          ...(provenanceSha256Hex ? { expectedProvenanceSha256Hex: provenanceSha256Hex } : {}),
          ...(scriptPath ? { expectedScriptPath: scriptPath } : {}),
        },
      );
      if (provCheck.status === "mismatch" || (provenanceRelPath && provCheck.status !== "verified")) {
        throw new Error(`Staged asset provenance changed: ${slot}`);
      }
    }
  }

  async function confirm(manager: CreationJobManager, revision: RevisionRecord, casVersion: number, stillPublished: () => boolean) {
    if (!staged.size || casVersion !== expectedCasVersion + 1 || !stillPublished()) return;
    const bytes = await ctx.store.readSourceFile(revision.sourceRev, SLOT_ADOPTIONS_REL_PATH);
    const adopted: PersistedSlotAdoptionsFile | null = bytes ? JSON.parse(bytes.toString()) : null;
    const source = await ctx.store.openSourceSnapshot(revision.sourceRev);
    const manifestBytes = await ctx.store.readSourceFile(revision.sourceRev, MANIFEST_PATH);
    const manifest = manifestBytes ? AssetsManifestSchema.parse(JSON.parse(manifestBytes)) : undefined;
    for (const [slot, { jobKey, token, blenderJobReceipts, scriptPath, manifestBound, provenanceRelPath, provenanceSha256Hex }] of staged) {
      const published = adopted?.slots[slot];
      const job = ctx.assetProductionJobs?.getPersistedRecords().find(r => r.jobKey === jobKey && r.slotId === slot);
      if (job?.track === "blender-managed" &&
          (!provenanceRelPath || !provenanceSha256Hex || verifyAssetStageReceipt(job, casVersion) !== "verified")) continue;
      const entry = manifest?.slots.find(s => s.slotId === slot);
      const manifestStatus = published
        ? verifyManifestSlotBinding(entry, published, { wasManifestBound: Boolean(manifestBound) })
        : "mismatch";
      const provCheck = published
        ? await verifySnapshotBlenderProvenance(published, source, {
            ...(job ? { job } : {}),
            ...(provenanceRelPath ? { expectedProvenanceRelPath: provenanceRelPath } : {}),
            ...(provenanceSha256Hex ? { expectedProvenanceSha256Hex: provenanceSha256Hex } : {}),
            ...(scriptPath ? { expectedScriptPath: scriptPath } : {}),
          })
        : { status: "mismatch" as const };
      const provenanceMatches = provCheck.status !== "mismatch" && (!provenanceRelPath || provCheck.status === "verified");
      const scriptMatches = published?.scriptPath === scriptPath &&
        (!scriptPath || source.files.some(f => f.path === scriptPath && f.sha256Hex === job?.assetReceipt?.scriptSourceSha256));
      if (stillPublished() && provenanceMatches && scriptMatches && manifestStatus !== "mismatch" &&
          job?.artifactDigestHex && published && matchesSlot(published, job) &&
          job.entries.every(lod => source.files.some(f => f.path === lod.glbRelPath && f.sha256Hex === lod.glbSha256Hex))) {
        await ctx.assetProductionJobs!.confirmStagedAdoption(jobKey, token, casVersion);
        for (const key of blenderJobReceipts) {
          if (job.blenderReceipt?.status === "completed" && key === job.blenderReceipt.jobKey) {
            await manager.recordBlenderJobReceipt(key, { casGuard: stillPublished });
          }
        }
      }
    }
  }

  /**
   * Verifies ONLY target Blender slots actually replaced in `staged` across desktop/mobile viewports.
   * Distinguishes definite stale-version loads (`stale_model_loaded`) from missing/occluded/truncated
   * observations (`observation_missing`), and never checks un-replaced slots.
   */
  async function verifyReplacedSlotUsage(
    sourceRev: string,
    baseline: PlaytestEvidence | undefined,
    candidate: PlaytestEvidence,
  ): Promise<ReplacementVerificationResult> {
    if (!staged.size) {
      return { status: "no_replaced_slots", checkedSlots: [], gaps: [] };
    }
    const bytes = await ctx.store.readSourceFile(sourceRev, SLOT_ADOPTIONS_REL_PATH);
    if (!bytes) {
      return { status: "no_replaced_slots", checkedSlots: [], gaps: [] };
    }
    const { slots: priorSlots } = JSON.parse(bytes.toString()) as PersistedSlotAdoptionsFile;
    const jobs = ctx.assetProductionJobs?.getPersistedRecords() ?? [];
    const before = baseline && artifactSceneAudit(baseline);
    const after = artifactSceneAudit(candidate);
    const nextJobs = new Map(jobs.filter(job => staged.get(job.slotId)?.jobKey === job.jobKey)
      .map(job => [job.slotId, job]));
    // Hash-only evidence is ambiguous if another slot also owns the same bytes.
    // Include both retained slots and other simultaneous replacements.
    const indexOwners = (slots: (PersistedSlotAdoptionRecord | PersistedAssetJobRecord)[]) => {
      const owners = new Map<string, Set<string>>();
      for (const slot of slots) {
        for (const entry of slot.entries) {
          const hash = entry.glbSha256Hex.toLowerCase();
          const ids = owners.get(hash) ?? new Set<string>();
          ids.add(slot.slotId);
          owners.set(hash, ids);
        }
      }
      return owners;
    };
    const priorOwners = indexOwners(Object.values(priorSlots));
    const candidateOwners = indexOwners([...Object.values(priorSlots), ...nextJobs.values()]);

    const checkedSlots: string[] = [];
    const gaps: ReplacementVerificationGap[] = [];
    let unobserved = false;
    for (const [slotId, replacement] of staged) {
      const prior = priorSlots[slotId];
      const next = nextJobs.get(slotId);
      if (prior?.track !== "blender-managed" || next?.track !== "blender-managed" || replacement.jobKey === prior.jobKey) continue;
      const allowedNextHashes = [...new Set(next.entries
        .filter(entry => !/(?:^|[./_-])raw\.glb$/i.test(entry.glbRelPath))
        .map(entry => entry.glbSha256Hex.toLowerCase()))];
      const allowedNextSet = new Set(allowedNextHashes);
      const priorHashes = new Set(prior.entries.map(entry => entry.glbSha256Hex.toLowerCase()));
      if (priorHashes.size === allowedNextSet.size && allowedNextHashes.every(hash => priorHashes.has(hash))) continue;

      const observations = (audit: typeof after, owners: typeof priorOwners) => {
        const views = new Map<ViewportId, Set<string>>();
        for (const view of audit?.viewports ?? []) {
          if (!view.probeDetected || !view.viewportId) continue;
          const models = views.get(view.viewportId) ?? new Set<string>();
          for (const hash of view.visibleModelHashes ?? []) {
            const tags = view.visibleModelSlots?.filter(tag => tag.hash === hash);
            const ids = owners.get(hash);
            if (tags?.length ? tags.some(tag => tag.slotId === slotId) : ids?.size === 1 && ids.has(slotId)) {
              models.add(hash);
            }
          }
          views.set(view.viewportId, models);
        }
        return views;
      };
      const observed = observations(after, candidateOwners);
      const viewportsToCheck = new Set<ViewportId>();
      for (const [viewport, hashes] of observations(before, priorOwners)) {
        if ([...hashes].some(hash => priorHashes.has(hash))) viewportsToCheck.add(viewport);
      }
      for (const [viewport, hashes] of observed) {
        if ([...hashes].some(hash => !allowedNextSet.has(hash))) viewportsToCheck.add(viewport);
      }
      // Unseen optional scenery has no baseline action view to compare. Never
      // report it as verified or impose new visibility requirements on it.
      if (!viewportsToCheck.size) {
        unobserved = true;
        continue;
      }
      checkedSlots.push(slotId);
      for (const viewport of viewportsToCheck) {
        const observedView = after?.viewports.find(v => v.viewportId === viewport);
        const observedHashes = observed.get(viewport);
        const observedStaleHashes = [...(observedHashes ?? [])].filter(hash => !allowedNextSet.has(hash));
        // An old draw remains a regression even when the new asset also drew.
        if (observedStaleHashes.length > 0) {
          gaps.push({
            status: "stale_model_loaded",
            slotId,
            viewport,
            previousJobKey: prior.jobKey,
            nextJobKey: replacement.jobKey,
            observedStaleHashes,
            allowedNextHashes,
            message: `Replaced model slot "${slotId}" still rendered stale artifact hash in the ${viewport} action view.`,
          });
        } else if (!observedHashes?.size) {
          const missingReason: ReplacementMissingReason = !observedView
            ? "viewport_audit_missing"
            : !observedView.probeDetected
              ? "probe_not_detected"
              : (observedView.heroOcclusionRatio ?? 0) >= 0.5
                ? "occluded"
                : "truncated_or_unseen";
          gaps.push({
            status: "observation_missing",
            slotId,
            viewport,
            previousJobKey: prior.jobKey,
            nextJobKey: replacement.jobKey,
            observedStaleHashes: [],
            allowedNextHashes,
            missingReason,
            message: `Replaced model slot "${slotId}" was not observed in the ${viewport} action view (${missingReason}); recapture to verify visibility.`,
          });
        }
      }
    }

    if (!checkedSlots.length) {
      return { status: unobserved ? "no_baseline_observation" : "no_replaced_slots", checkedSlots, gaps };
    }
    if (gaps.some((g) => g.status === "stale_model_loaded")) {
      return { status: "stale_model_loaded", checkedSlots, gaps };
    }
    if (gaps.length > 0) {
      return { status: "observation_missing", checkedSlots, gaps };
    }
    return { status: "verified", checkedSlots, gaps: [] };
  }

  return { produceAsset, checkStagedAssets, confirm, staged, verifyReplacedSlotUsage };
}

export interface DeepStageTurnContext {
  readonly manager: CreationJobManager;
  readonly router: StageModelRouter;
  readonly depthMode: CreationDepthMode;
  readonly stage: DeepCreationStageId;
  readonly stageRouting: CodingStageRoutingContext;
  readonly produceAsset: (spec: AssetProductionJobSpec, workspace: string) => Promise<PersistedAssetJobRecord>;
  readonly beginRun: () => void;
  readonly finishRun: (run: CodingRunResult, settled: boolean) => void;
  readonly recordStageReceipt: (receipt: StageExecutionReceipt) => void;
  readonly flushStageReceipts: (result: TurnExecutionResult) => Promise<void>;
  readonly emitProgress: (attemptId?: string) => LiveStageProgressSnapshot;
  readonly isPausedAtStageBoundary: () => boolean;
  readonly dispose: () => void;
}

export interface PrepareDeepStageTurnRoutingParams {
  readonly host: StudioHostOpsContext;
  readonly ctx: OpenProjectSession;
  readonly depthMode: CreationDepthMode;
  readonly originalPrompt: string;
  readonly isInitialCreate: boolean;
  readonly startedAtIso?: string;
  readonly attemptId: string;
  readonly expectedRevision: number;
  readonly expectedCasVersion: number;
  readonly workerEpoch: number;
  readonly resumeJobId?: string;
  readonly resumedCandidate?: { attemptId: string; sourceRev: string };
  readonly turnToken?: string;
  readonly sealedArtifact?: SealedArtifactSummary;
  readonly stageOverride?: DeepCreationStageId;
  readonly stageAssignments?: Partial<Record<DeepCreationStageId, StageModelAssignment>>;
  readonly preferredProviderId?: string;
  readonly preferredModelId?: string;
  readonly budgetOverride?: Partial<Omit<DeepCreationBudget, "mode">>;
  readonly signal?: AbortSignal;
}

/**
 * Prepares a deep-creation stage boundary (`auto-refine` / `deep-aaa`) for a real StudioHost turn:
 * - Resumes a paused/in-progress `CreationJobManager` from disk or starts a new job with budget
 * - Builds bounded stage context via `buildStageBoundedContext` (never dumping full chat transcripts)
 * - Probes read-only `blenderCapability` from the host's controlled `blenderExecutor`
 * - Wires real-time `StageExecutionReceipt` persistence (with `assertHonestStageReceipts`) and
 *   `live_stage_progress` event emission to Workbench
 */
export async function prepareDeepStageTurnRoutingOp(
  params: PrepareDeepStageTurnRoutingParams,
): Promise<DeepStageTurnContext> {
  const { host, ctx, depthMode, originalPrompt, isInitialCreate, turnToken } = params;
  const { attemptId, expectedRevision, expectedCasVersion, workerEpoch } = params;
  const projectId = ctx.project.projectId;
  const sessionId = ctx.projectSessionId;
  const ownsAttempt = () => {
    if (params.signal?.aborted || host.getActiveProject() !== ctx || host.closingProjects.has(ctx) ||
        ctx.project.projectId !== projectId || ctx.projectSessionId !== sessionId) return false;
    const sync = ctx.ledger.getProjectSyncState(projectId);
    return sync?.activeAttemptId === attemptId && sync.workerEpoch === workerEpoch &&
      sync.casVersion === expectedCasVersion && (sync.previewRev ?? 0) === expectedRevision;
  };
  const blenderContext = await blenderStageContext(host.blenderExecutor, params.signal);
  const manager = await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
    const existing = await CreationJobManager.load(ctx.canonicalWorkspaceDir);
    const receipt = existing?.getReceipt();
    if (!ownsAttempt() || (receipt && receipt.projectId !== projectId)) {
      throw new LedgerConflictError("Creation job attempt lost write authority");
    }
    if (params.resumeJobId && (receipt?.jobId !== params.resumeJobId || !receipt.paused ||
        isTerminalCreationJob(receipt) || (existing && resolveNextResumeStageForReceipt(existing) !== params.stageOverride))) {
      throw new LedgerConflictError("Paused job or resume stage changed");
    }
    if (existing && receipt && (!isInitialCreate || params.resumeJobId) && !isTerminalCreationJob(receipt)) {
      if (receipt.depthMode !== depthMode) {
        await existing.configureDepthMode({ depthMode, casGuard: ownsAttempt });
      }
      if (receipt.paused) await existing.resumeJob({ casGuard: ownsAttempt });
      return existing;
    }
    const gaps = detectHardRequirementGaps(originalPrompt);
    if (ctx.project.engineId === "three-3d" && requiresRealisticLighting(originalPrompt)) {
      gaps.hardConstraints.push("Realistic 3D lighting");
    }
    if (modelScope("check", ctx.project.mediaPolicy, 0, 0, false) &&
        /(?:must|require[d]?|必须|务必|指定).{0,50}(?:voxa[ -]?3d|meshy|external (?:generated )?(?:3d )?models?|外部生成模型)/iu.test(originalPrompt)) {
      gaps.hardConstraints.push("External 3D model");
    }
    const started = await CreationJobManager.start(ctx.canonicalWorkspaceDir, {
      ...(isInitialCreate ? { initialAttemptId: attemptId } : {}),
      ...(params.resumedCandidate && receipt && receipt.originalPrompt === originalPrompt &&
          (!receipt.initialAttemptId || receipt.initialAttemptId === params.resumedCandidate.attemptId) &&
          !receipt.checkpoint && receipt.targetedRefinementPlan?.stopReason !== "user_cancelled" ? { jobId: receipt.jobId } : {}),
      projectId, originalPrompt, depthMode, hardConstraints: gaps.hardConstraints, unmetRequirements: gaps.unmetRequirements,
      ...(params.budgetOverride ? { budget: params.budgetOverride } : {}),
      ...(ctx.project.mediaPolicy ? { mediaPolicy: ctx.project.mediaPolicy } : {}),
      ...(params.startedAtIso ? { now: params.startedAtIso } : {}),
    });
    if (isInitialCreate) ctx.ledger.bindCreationRequirements(projectId, attemptId, gaps.hardConstraints);
    return started;
  }, params.signal ? { signal: params.signal } : undefined);
  const baseBudget = manager.getReceipt().budget ?? defaultDeepCreationBudget(depthMode);
  const budget = params.budgetOverride
    ? DeepCreationBudgetSchema.parse({ ...baseBudget, ...params.budgetOverride, mode: depthMode })
    : baseBudget;
  let resumedNextStage: DeepCreationStageId | undefined;
  const assignmentsList: StageModelAssignment[] = params.stageAssignments
    ? Object.values(params.stageAssignments).filter(
        (entry): entry is StageModelAssignment => Boolean(entry),
      )
    : [];
  const router = new StageModelRouter({
    depthMode,
    budget,
    assignments: assignmentsList,
  });
  const receipt = manager.getReceipt();
  if ((receipt.stageReceipts?.length ?? 0) > 0) {
    resumedNextStage = router.resumeFromReceipt(receipt).nextResumeStage;
  }

  const stage: DeepCreationStageId =
    params.stageOverride ??
    resumedNextStage ??
    (isInitialCreate ? "bootstrap-playable" : "targeted-refinement");

  const boundedTargetDefects: VisualCriticDefect[] = receipt.openDefects.map(
    (defect: VisualReviewDefect, idx: number) => {
      const dimensionMap: Record<VisualReviewDefect["category"], VisualCriticDimensionId> = {
        composition_depth: "composition_spatial_depth",
        geometry_scale: "geometry_proportion",
        lighting_pbr_reflection: "lighting_pbr_reflections",
        atmosphere_palette: "atmosphere_color_cohesion",
        motion_camera: "motion_camera_craft",
        gameplay_readability: "gameplay_readability",
        brief_requirement_gap: "gameplay_readability",
      };
      return {
        defectId: defect.id ?? `open-defect-${idx + 1}`,
        severity: defect.severity === "critical" ? "blocker" : defect.severity,
        dimension: dimensionMap[defect.category],
        frameIds: [defect.frameRef],
        regionHint: defect.regionHint,
        observedProblem: defect.summary ?? defect.requirementGap ?? defect.reproducibleCheck,
        targetSlotOrModule: defect.regionHint.slice(0, 200),
        reproducibleCheck: defect.reproducibleCheck,
      };
    },
  );

  const boundedContext = buildStageBoundedContext({
    stage,
    originalPrompt: receipt.originalPrompt || originalPrompt,
    hardConstraints: receipt.hardConstraints,
    ...(params.sealedArtifact ? { sealedArtifact: params.sealedArtifact } : {}),
    ...(boundedTargetDefects.length > 0 ? { targetDefects: boundedTargetDefects } : {}),
  });

  const stageAssignment = params.stageAssignments?.[stage] ?? router.getPrimaryAssignment(stage);
  const tools = readyLocalAssetTools({
    engineId: ctx.project.engineId, depthMode, blenderCapability: blenderContext.blenderCapability,
    offlineCompiler: true, proceduralArtOnly: readCreatorMediaLimits(receipt.originalPrompt).proceduralArtOnly,
    ...(stage === "bootstrap-playable" ? { bootstrapBrief: receipt.originalPrompt } : {}),
  });
  const mediaScope = modelScope(receipt.jobId, ctx.project.mediaPolicy, expectedRevision, expectedCasVersion,
    receipt.hardConstraints.includes("External 3D model"));
  const stageRouting: CodingStageRoutingContext = {
    stage, jobId: receipt.jobId, projectSessionId: sessionId,
    ...(mediaScope ? { mediaScope } : {}),
    mediaBudgetAvailable: budget.maxCostUsd === undefined || (receipt.totalEstimatedCostUsd ?? 0) < budget.maxCostUsd,
    ...blenderContext,
    depthMode,
    deepCreationBudget: budget,
    ...(stageAssignment ? { stageAssignment } : {}),
    ...(params.stageAssignments ? { stageAssignments: params.stageAssignments } : {}),
    ...(params.preferredProviderId ? { preferredProviderId: params.preferredProviderId } : {}),
    ...(params.preferredModelId ? { preferredModelId: params.preferredModelId } : {}),
    boundedContextPrompt: isInitialCreate && stage === "bootstrap-playable"
      ? bootstrapPlayableScope(receipt.originalPrompt, tools, depthMode, ctx.project.engineId === "three-3d")
      : [
          stage === "asset-production" || stage === "targeted-refinement"
            ? assetUpgradeGuidance(ctx.project.engineId, receipt.hardConstraints, boundedTargetDefects, stage === "asset-production", tools)
            : "",
          boundedContext.promptText,
        ].filter(Boolean).join("\n\n"),
  };

  const owner = [...host.pendingWrites].find(write => write.ctx === ctx &&
    write.writesProject && write.abortController.signal === params.signal);
  const entry: ActiveCreationJobEntry = {
    attemptId,
    ...(owner ? { owner } : {}),
    manager,
    router,
    ...(turnToken ? { turnToken } : {}),
    pauseRequested: false,
    startedAtMs: Date.now(), waitingFor: "entry",
  };
  const unregister = registerActiveCreationJob(ctx, entry);
  const startingReceipt = StageExecutionReceiptSchema.parse({
    stage, status: "running",
    assignedProviderId: stageAssignment?.providerId ?? params.preferredProviderId ?? "unassigned",
    assignedModelId: stageAssignment?.modelId ?? params.preferredModelId ?? "unassigned",
    wallTimeMs: 0, updatedAtIso: new Date().toISOString(),
  });
  try {
    await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
      if (!ownsAttempt() || ctx.activeCreationJob !== entry || isTerminalCreationJob(manager.getReceipt())) {
        throw new LedgerConflictError("Stage lost its attempt");
      }
      if (!manager.getReceipt().paused) await manager.recordStageReceipt(startingReceipt);
    }, params.signal ? { signal: params.signal } : undefined);
  } catch (error) {
    unregister();
    throw error;
  }

  // Provider telemetry is provisional until the host seals this attempt.
  let repairIndex = -1;
  let invalidRun = false;
  let settledRuns = 0;
  const runs = new Map<number, StageExecutionReceipt>();
  const emitProgress = (attemptId?: string): LiveStageProgressSnapshot =>
    emitLiveStageProgressForProjectOp(host, ctx, manager, {
      ...(attemptId ? { attemptId } : {}),
      ...(turnToken ? { turnToken } : {}),
    });

  const recordStageReceipt = (rawReceipt: StageExecutionReceipt): void => {
    const parsed = StageExecutionReceiptSchema.parse(rawReceipt.unmetNote
      ? { ...rawReceipt, unmetNote: truncateCreationDiagnostic(rawReceipt.unmetNote) } : rawReceipt);
    assertHonestStageReceipts([parsed]);
    if (ctx.activeCreationJob !== entry) return;
    const previous = runs.get(repairIndex);
    if (parsed.stage !== stage || (parsed.attemptId && parsed.attemptId !== attemptId) ||
        (previous?.runId && parsed.runId !== previous.runId)) {
      invalidRun = true;
      runs.set(repairIndex, { ...startingReceipt, status: "failed", unmetNote: "Receipt identity mismatch" });
      return;
    }
    if (previous && (previous.status === "failed" || previous.status === "cancelled" ||
        previous.status === "skipped_unmet" || previous.status === "paused")) return;
    // Callback and return report the same run, including engineering retries.
    runs.set(repairIndex, { ...parsed, attemptId, repairIndex: Math.max(0, repairIndex) });
    entry.waitingFor = "verification";
  };

  const { produceAsset, confirm, staged } = createStagedAssetProducer({
    host, ctx, workerEpoch, expectedCasVersion, attemptId,
    ownsCandidate: () => ownsAttempt() && ctx.activeCreationJob === entry,
    ...(params.signal ? { signal: params.signal } : {}),
  });

  // The original rollback grant is stored outside the candidate. Reconstruct only for an
  // authenticated failed v0 attempt whose exact sealed files also survived this publication.
  async function restoreStagedGrants() {
    const resume = params.resumedCandidate;
    if (!isInitialCreate || expectedRevision !== 0 || !resume ||
        mediaPermissionDigest(ctx.project.mediaPolicy) !== mediaPermissionDigest(ctx.ledger.getProject(projectId)?.mediaPolicy)) return;
    const failed = ctx.ledger.getFailedCandidate(projectId, resume.attemptId, resume.sourceRev);
    if (!failed || failed.baseRevision !== 0 || failed.baseCasVersion !== expectedCasVersion ||
        failed.candidateSourceRev !== resume.sourceRev) return;
    const priorBytes = await ctx.store.readSourceFile(resume.sourceRev, SLOT_ADOPTIONS_REL_PATH);
    if (!priorBytes) return;
    const rollbackFile = path.join(ctx.canonicalWorkspaceDir, SLOT_ROLLBACKS_REL_PATH);
    await assertNoSymlinkPath(rollbackFile, { leaf: "file", allowMissing: true });
    const history = await readJsonFileOrNull<PersistedSlotRollbacksFile>(rollbackFile);
    if (!history) return;
    const prior = JSON.parse(priorBytes.toString()) as PersistedSlotAdoptionsFile;
    const snapshot = await ctx.store.openSourceSnapshot(resume.sourceRev);
    const jobs = await host.getAssetProductionJobManager();
    for (const job of jobs.getPersistedRecords()) {
      if (mediaBlocked(ctx.project.mediaPolicy, "local", { slot: job.slotId })) continue;
      const slot = prior?.slots?.[job.slotId];
      if (staged.has(job.slotId) || job.adopted || !job.artifactDigestHex || !job.entries.length ||
          !["completed", "reused_cache"].includes(job.status) || !matchesSlot(slot, job) ||
          job.entries.some(lod => lod.slotId !== job.slotId || !lod.glbRelPath.startsWith(job.outputRelDir + "/") ||
            !snapshot.files.some(file => file.path === lod.glbRelPath && file.sha256Hex === lod.glbSha256Hex))) continue;
      const grant = Object.entries(history.rollbacks).find(([token, entry]) =>
        token === entry.token && entry.projectId === projectId && entry.attemptId === failed.attemptId &&
        entry.baseCasVersion === expectedCasVersion && entry.createdAtIso === slot!.adoptedAtIso &&
        entry.slotId === job.slotId && entry.jobKey === job.jobKey && entry.adoptedPath === slot!.primaryGlbRelPath &&
        job.entries.some(lod => lod.glbRelPath === entry.adoptedPath && lod.glbSha256Hex === entry.adoptedHash));
      if (grant && (!grant[1].slotDigest || grant[1].slotDigest === slotBindingDigest(slot!))) staged.set(job.slotId, {
        jobKey: job.jobKey,
        token: grant[0],
        blenderJobReceipts: job.blenderJobReceipts,
        ...(slot?.provenanceRelPath ? { provenanceRelPath: slot.provenanceRelPath } : {}),
        ...(slot?.provenanceSha256Hex ? { provenanceSha256Hex: slot.provenanceSha256Hex } : {}),
        manifestBound: Boolean(grant[1].previousSlot),
        ...(slot?.scriptPath ? { scriptPath: slot.scriptPath } : {}),
      });
    }
  }

  const flushStageReceipts = async (result: TurnExecutionResult) => {
    const history = [...runs.values()];
    const reported = history.at(-1) ?? startingReceipt;
    if (result.replayed || result.attemptId !== attemptId) return;
    await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
      const disk = await CreationJobManager.load(ctx.canonicalWorkspaceDir);
      const sync = ctx.ledger.getProjectSyncState(projectId);
      if (host.getActiveProject() !== ctx || host.closingProjects.has(ctx) ||
          ctx.projectSessionId !== sessionId || ctx.activeCreationJob !== entry ||
          disk?.getReceipt().jobId !== receipt.jobId || isTerminalCreationJob(disk.getReceipt()) ||
          !sync || sync.workerEpoch !== workerEpoch ||
          (sync.activeAttemptId !== null && sync.activeAttemptId !== attemptId) ||
          sync.casVersion !== (result.publication?.casVersion ?? expectedCasVersion) ||
          (sync.previewRev ?? 0) !== (result.revision?.revision ?? expectedRevision)) return;
      const { revision, publication } = result;
      const published = revision && ctx.ledger.getRevision(projectId, revision.revision);
      const proof = published && ctx.ledger.getEvidence(published.evidenceId);
      const verifiedPublication = result.committed && revision && publication && !result.workspaceSyncPending &&
        !params.signal?.aborted && sync.casVersion === expectedCasVersion + 1 && sync.previewRev === expectedRevision + 1 &&
        published?.artifactDigestHex === revision.artifactDigestHex && published.sourceRev === revision.sourceRev &&
        ctx.ledger.getAttemptByCommandId(published.commandId)?.attemptId === attemptId &&
        proof?.promotable && proof.artifactDigestHex === revision.artifactDigestHex &&
        (!result.evidence || (result.evidence.promotable && result.evidence.artifactDigestHex === proof.artifactDigestHex));
      if (verifiedPublication) {
        const stillPublished = () => {
          const latest = ctx.ledger.getProjectSyncState(projectId);
          return !params.signal?.aborted && ctx.activeCreationJob === entry && host.getActiveProject() === ctx &&
            !host.closingProjects.has(ctx) && ctx.projectSessionId === sessionId &&
            latest?.workerEpoch === workerEpoch && latest.casVersion === sync.casVersion &&
            latest.previewRev === sync.previewRev && !latest.activeAttemptId;
        };
        if (stillPublished()) await restoreStagedGrants();
        await confirm(manager, revision, sync.casVersion, stillPublished);
      }
      const { artifactDigestHex: _claimed, unmetNote, ...telemetry } = reported;
      const actions = history.flatMap(run => run.attemptActions ?? []);
      const failures = history.flatMap(run => run.attemptFailures ?? []);
      // The final verified artifact supersedes failed candidate probes and optional
      // asset jobs. Other failures still require a successful retry of that operation.
      // Unknown violations (e.g. unauthorized_write) must continue to block handoff.
      const recovered = (name: string) =>
        (name.startsWith("model_optional:") && history.some(run => run.modelHandoff &&
          !run.modelHandoff.required && name === "model_optional:" + run.modelHandoff.operationId &&
          ["failed", "unknown_outcome"].includes(run.modelHandoff.status))) ||
        /^(pressmake_)?(playtest_candidate|play_session|simulate_game|run_blender_asset_job|compile_environment_asset)$/.test(name) ||
        (/^(pressmake_|godot_|asset\.|audio\.)/.test(name) && actions.includes(name));
      const settled = !invalidRun && settledRuns > 0 && settledRuns === repairIndex + 1;
      const unsafe = !settled || failures.some(name => !recovered(name)) || history.some(run =>
        (run.artifactDigestHex && run.artifactDigestHex !== result.revision?.artifactDigestHex) ||
        run.status === "cancelled" || run.status === "paused" || run.status === "skipped_unmet");
      let status = reported.status;
      const isBudgetLimit =
        result.errorCode === "TIME_BUDGET_EXHAUSTED" ||
        result.errorCode === "COST_BUDGET_EXHAUSTED" ||
        result.errorCode === "BUDGET_EXHAUSTED";
      if (status === "completed" || status === "pending" || status === "running" ||
          (status === "failed" && settled && (stage === "bootstrap-playable" || stage === "targeted-refinement"))) {
        if (unsafe || !verifiedPublication || params.signal?.aborted) {
          status = isBudgetLimit
            ? "skipped_unmet"
            : result.errorCode === "CANCELLED" || result.errorCode === "TURN_CANCELLED" || params.signal?.aborted || history.some(r => r.status === "cancelled")
              ? "cancelled"
              : "failed";
        } else {
          let proven = false;
          if (stage === "final-ship-gate") {
            proven = proof.verificationTrack === "full_gate" && !proof.needsFullShipCheck &&
              proof.visualDeliveryStatus === "visual_passed";
          } else if (stage === "visual-critic") {
            proven = proof.visualDeliveryStatus === "visual_passed";
          } else if (stage === "bootstrap-playable") {
            proven = proof.verificationLevel === "gameplay_verified" && !proof.needsFullShipCheck &&
              proof.playabilityStatus !== "failed" && revision.sourceRev !== publication.baseSourceRev;
          } else if (revision.sourceRev !== publication.baseSourceRev) {
            const [before, after] = await Promise.all([
              ctx.store.openSourceSnapshot(publication.baseSourceRev),
              ctx.store.openSourceSnapshot(revision.sourceRev),
            ]);
            if (stage === "asset-production") {
              const prior = new Map(before.files.map(file => [file.path, file.sha256Hex]));
              proven = after.files.some(file =>
                file.bytes > 0 && prior.get(file.path) !== file.sha256Hex &&
                [...staged.keys()].some(slot => file.path.startsWith("assets/blender/jobs/" + slot + "/") || file.path.startsWith("assets/env/jobs/" + slot + "/")));
            } else {
              const previous = ctx.ledger.getRevision(projectId, expectedRevision);
              proven = hasPublishedRefinement(before.files, after.files, previous?.artifactDigestHex, revision.artifactDigestHex);
            }
          }
          status = proven ? "completed" : "failed";
        }
      }
      if (history.length) {
        const recorded = [...(receipt.runs ?? []), ...history].slice(-64);
        const confirmed = status === "completed" && verifiedPublication && !entry.pauseRequested &&
          !params.signal?.aborted && !manager.getReceipt().paused && reported.repairIndex === repairIndex;
        await manager.checkpoint({
          runs: confirmed ? confirmAuthorRun(recorded, reported, revision!.artifactDigestHex) : recorded,
        });
      }
      await manager.recordStageReceipt({
        ...telemetry, status, attemptId, updatedAtIso: new Date().toISOString(),
        wallTimeMs: Math.max(0, Date.now() - entry.startedAtMs),
        inputTokens: history.reduce((n, run) => n + (run.inputTokens ?? 0), 0),
        outputTokens: history.reduce((n, run) => n + (run.outputTokens ?? 0), 0),
        estimatedCostUsd: history.reduce((n, run) => n + (run.estimatedCostUsd ?? 0), 0),
        ...(actions.length ? { attemptActions: actions.slice(-128) } : {}),
        attemptFailures: failures.slice(-128),
        ...(isBudgetLimit ? { outcome: "budget_exhausted" as const } : {}),
        ...(status === "completed" ? { artifactDigestHex: revision!.artifactDigestHex }
          : { unmetNote: truncateCreationDiagnostic(result.errorMessage || unmetNote || "Awaiting verified stage output") }),
      });
    });
  };

  const measuredRun = (run: CodingRunResult, provisional = run.stageReceipt ?? startingReceipt): StageExecutionReceipt => ({
    ...provisional, stage, attemptId,
    actualProviderId: provisional.actualProviderId ?? run.provider, actualModelId: provisional.actualModelId ?? run.modelId,
    inputTokens: provisional.inputTokens ?? run.inputTokens, outputTokens: provisional.outputTokens ?? run.outputTokens,
    estimatedCostUsd: provisional.estimatedCostUsd ?? run.costUsd,
  });
  const pulse = setInterval(() => {
    if (ctx.activeCreationJob === entry && !params.signal?.aborted) emitProgress(attemptId);
  }, CREATION_HEARTBEAT_MS);
  pulse.unref();
  return {
    beginRun: () => { ++repairIndex; entry.waitingFor = "entry"; },
    finishRun: (run, settled) => {
      if (!settled || run.attemptId !== attemptId) invalidRun = true;
      else ++settledRuns;
      runs.set(repairIndex, measuredRun(run, runs.get(repairIndex)));
    },
    manager,
    router,
    depthMode,
    stage,
    stageRouting,
    produceAsset,
    recordStageReceipt,
    flushStageReceipts,
    emitProgress,
    isPausedAtStageBoundary: () =>
      Boolean(entry.pauseRequested || router.isPaused() || manager.getReceipt().paused),
    dispose: () => { clearInterval(pulse); unregister(); },
  };
}
