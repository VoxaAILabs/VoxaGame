import { isAuthorStudyPath } from "@pressmake/core/authoring";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  ArtRecipeFamilyIdSchema,
  AssetProvenanceSchema,
  AssetsManifestSchema,
  assertSafeRelativePosixPath,
  canonicalJson,
  CreatorCheckpointResultSchema,
  CreatorSessionPostCommitHandoffSchema,
  CreatorSessionSnapshotSchema,
  EditCommandResultSchema,
  EditCommandSchema,
  EditableAssetSlotBindingSchema,
  EditableDocumentViewSchema,
  EditableEntityBindingSchema,
  GameConfigSchema,
  StagePatchAckSchema,
  UiSkinDescriptorBindingsSchema,
  UiSkinDescriptorPathSchema,
  UiSkinPngPathSchema,
  UiSkinSha256Schema,
  VerifiedAssetAdoptionCommandSchema,
  type AssetProvenance,
  type AssetsManifest,
  type CreatorCheckpointResult,
  type CreatorSessionPostCommitHandoff,
  type CreatorSessionSnapshot,
  type DispatchEditCommandResponse,
  type EditCommand,
  type EditCommandApplyPolicy,
  type EditCommandInput,
  type EditCommandRejectionCode,
  type EditCommandResult,
  type EditCommandTarget,
  type EditImpactScope,
  type EditPatchRecord,
  type EditPatchValue,
  type EditableAssetSlotBinding,
  type EditableDocumentView,
  type EditableEntityBinding,
  type EditablePropSpec,
  type GameConfig,
  type StagePatchAck,
  type TuningParamSpec,
  type VerifiedAssetAdoptionCommandInput,
  type VerifiedAssetAdoptionSource,
} from "@pressmake/protocol";
import { assertNoSymlinkPath, readRegularFileBounded, workspaceRecoveryInventory, workspaceRecoveryPaths, type MediaJobJournal, type TurnExecutionResult } from "@pressmake/core";
import { computeTrackedSourceDigest, sha256Hex } from "@pressmake/protocol/node";
import type { RestoreCreatorCheckpointRequest } from "../rpc.js";
import type { CheckpointEdit } from "./named-checkpoints.js";

import { publishMirroredDraft, recoverMirroredDraft } from "./draft-config-mirror.js";
export { archiveCreatorDraftJournal } from "./draft-journal-storage.js";
import {
  DraftJournalConflict, DraftJournalStorage, JOURNAL_FILE, SESSION_SUBDIR, archiveJournalLocked,
  appendCheckpointLocked, assertSessionDirUsable, atomicWriteJson, journalVersion, readDraftBase, tryReadJson, withDraftWorkspaceLock, type ReadDraftBase,
} from "./draft-journal-storage.js";

const CONFIG_DRAFT_FILE = "config.draft.json";
const ENTITY_PATCHES_FILE = "entity-patches.json";
const CHECKPOINTS_FILE = "checkpoints.json";
const MAX_UNDO_ENTRIES = 200;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export interface CreatorSessionDraftStep {
  readonly forwardCommand: EditCommand;
  readonly inverseCommand: EditCommand;
  readonly coalesceKey?: string;
  readonly targetKey: string;
  readonly verifiedAssetAdoption?: boolean;
}

export interface CapturedCreatorDraftState {
  readonly projectId: string;
  readonly projectSessionEpoch: number;
  readonly oldBaseRev: string;
  readonly baseCasVersion?: number;
  readonly journalVersion?: string;
  readonly baseConfig: GameConfig;
  readonly baseDocument: EditableDocumentView;
  readonly documentView: EditableDocumentView;
  readonly documentRevision: number;
  readonly sealedDocumentRevision: number;
  readonly dirty: boolean;
  readonly undoStack: readonly CreatorSessionDraftStep[];
  readonly redoStack: readonly CreatorSessionDraftStep[];
  readonly entityPatchOverlay: Record<string, Record<string, EditPatchValue>>;
  readonly lastCheckpointId: string | null;
}

// Byte identity is shared by multiple takes. Attribution belongs to an
// accepted operation, never to the path alone. Keep it out of RPC patches.
export type AudioReceipt = Pick<EditableAssetSlotBinding, "slotId" | "adoptedPath" | "adoptedHash"> & {
  readonly provenance: AssetProvenance;
};

export function audioReceiptFor(slot: EditableAssetSlotBinding, receipt?: AudioReceipt): AudioReceipt | undefined {
  if (slot.kind !== "audio" || !receipt || receipt.slotId !== slot.slotId ||
      receipt.adoptedHash !== slot.adoptedHash || receipt.adoptedPath !== slot.adoptedPath) return;
  const parsed = AssetProvenanceSchema.safeParse(receipt.provenance);
  if (!parsed.success) return;
  return { slotId: slot.slotId, adoptedPath: slot.adoptedPath, adoptedHash: slot.adoptedHash, provenance: parsed.data };
}

interface UndoStackEntry extends CreatorSessionDraftStep {
  readonly checkpoint?: { checkpointId: string; baseSourceRev: string; additional: CreatorSessionDraftStep[] };
  readonly audioBefore?: AudioReceipt;
  readonly audioAfter?: AudioReceipt;
  readonly unmaterializedUiSkinSlots?: readonly string[];
  readonly skinUndoBaseline?: { readonly sourceRev: string; readonly dirty: boolean };
  readonly paramBaseline?: { readonly sourceRev: string; readonly sealedRevision: number; readonly dirty: boolean };
}

interface VerifiedUiSkinEdit {
  readonly operationId: string;
  readonly projectSessionEpoch: number;
  readonly expectedDocumentRevision: number;
  readonly emblem: Pick<VerifiedAssetAdoptionCheckInput, "slotId" | "assetId" | "adoptedPath" | "contentHash">;
  readonly frame: VerifiedUiSkinEdit["emblem"];
  readonly descriptorPath: string;
  readonly descriptorHash: string;
  readonly previousDescriptorHash: string | null;
  readonly unmaterializedSlots: readonly string[];
  readonly signal: AbortSignal;
}

export interface VerifiedAssetAdoptionCheckInput {
  readonly projectId: string;
  readonly slotId: string;
  readonly slotKind: EditableAssetSlotBinding["kind"];
  readonly assetId: string;
  readonly adoptedPath: string;
  readonly contentHash: string;
  readonly verificationSource: VerifiedAssetAdoptionSource;
}

export interface VerifiedAssetAdoptionCheckResult {
  readonly verified: boolean;
  readonly reason?: string;
}

export interface VerifiedAssetAdoptionVerifier {
  (input: VerifiedAssetAdoptionCheckInput): Promise<VerifiedAssetAdoptionCheckResult> | VerifiedAssetAdoptionCheckResult;
  verifyReference(adoptedPath: string, contentHash: string): Promise<VerifiedAssetAdoptionCheckResult>;
}

export interface VerifiedAssetIntakeRecord {
  readonly assetId: string;
  readonly projectId: string;
  readonly adoptedPath: string;
  readonly contentHash: string;
  readonly slotId?: string;
}

/**
 * Production asset adoption verifier backed by a project's `MediaJobJournal` and/or
 * verified asset-service intake registry, with byte-level SHA-256 verification on disk.
 */
export function createMediaJobAndIntakeAssetVerifier(options: {
  readonly projectId: string;
  readonly mediaJobJournal?: Pick<MediaJobJournal, "getJob">;
  readonly verifiedIntakeRegistry?: ReadonlyMap<string, VerifiedAssetIntakeRecord>;
  readonly assetRootDir: string;
  /** Optional content-addressed staging root (`.pressmake/staged-assets/<sha256>/<adoptedPath>`) for uncommitted CreatorSession adoptions. */
  readonly stagingAssetRootDir?: string;
  readonly maxAssetBytes?: number;
}): VerifiedAssetAdoptionVerifier {
  const maxAssetBytes = Math.max(1024, options.maxAssetBytes ?? 64 * 1024 * 1024);

  const checkFileHash = async (filePath: string, expectedHash: string): Promise<VerifiedAssetAdoptionCheckResult> => {
    try {
      await assertNoSymlinkPath(filePath, { leaf: "file" });
      const actualHash = sha256Hex(await readRegularFileBounded(filePath, maxAssetBytes));
      return actualHash === expectedHash ? { verified: true } : {
        verified: false, reason: `Adopted asset file SHA-256 mismatch on disk (expected ${expectedHash}, got ${actualHash})`,
      };
    } catch (err) {
      return { verified: false, reason: `Adopted asset file missing or unreadable: ${err instanceof Error ? err.message : String(err)}` };
    }
  };

  const verifyReference = async (adoptedPath: string, contentHash: string): Promise<VerifiedAssetAdoptionCheckResult> => {
    const hash = UiSkinSha256Schema.safeParse(contentHash);
    if (!hash.success) return { verified: false, reason: "Invalid asset SHA-256" };
    const normalizedHash = hash.data;
    let safeRelPath: string;
    try {
      safeRelPath = assertSafeRelativePosixPath(adoptedPath.replace(/^\.\//, ""));
    } catch (err) {
      return { verified: false, reason: `Invalid adoptedPath: ${err instanceof Error ? err.message : String(err)}` };
    }
    const workspaceCheck = await checkFileHash(path.join(options.assetRootDir, safeRelPath), normalizedHash);
    if (workspaceCheck.verified) return workspaceCheck;
    if (options.stagingAssetRootDir) {
      const stagedPath = path.join(options.stagingAssetRootDir, normalizedHash, safeRelPath);
      const stagedCheck = await checkFileHash(stagedPath, normalizedHash);
      if (stagedCheck.verified) return stagedCheck;
      return {
        verified: false,
        reason: `${workspaceCheck.reason ?? "Workspace file mismatch"}; staged asset check failed: ${stagedCheck.reason ?? "mismatch"}`,
      };
    }
    return workspaceCheck;
  };

  return Object.assign(async (input: VerifiedAssetAdoptionCheckInput): Promise<VerifiedAssetAdoptionCheckResult> => {
    if (input.projectId !== options.projectId) {
      return { verified: false, reason: `Cross-project asset adoption rejected ("${input.projectId}")` };
    }
    const normalizedHash = input.contentHash.toLowerCase();

    if (input.verificationSource === "media_job_journal") {
      if (!options.mediaJobJournal) {
        return { verified: false, reason: "MediaJobJournal is not configured for verified asset adoption" };
      }
      const job = options.mediaJobJournal.getJob(input.assetId);
      if (!job) {
        return { verified: false, reason: `Media job "${input.assetId}" was not found in MediaJobJournal` };
      }
      if (job.projectId !== options.projectId) {
        return { verified: false, reason: `Media job "${input.assetId}" belongs to a different project` };
      }
      if (isAuthorStudyPath(job.collectionOptions?.outputPath)) {
        return { verified: false, reason: "An author composition study is not an asset slot" };
      }
      if (job.status !== "completed") {
        return { verified: false, reason: `Media job "${input.assetId}" is not completed (status=${job.status})` };
      }
      if (!job.contentHash || job.contentHash.toLowerCase() !== normalizedHash) {
        return { verified: false, reason: `Media job "${input.assetId}" contentHash does not match requested hash` };
      }
      const expectedKind = input.slotKind === "model3d" ? "model3d" : input.slotKind === "audio" ? "audio" : "image";
      const jobKind = job.kind === "speech" || job.kind === "sfx" || job.kind === "music" ? "audio" : job.kind;
      if (jobKind !== expectedKind || (job.collectionOptions?.outputPath && job.collectionOptions.outputPath !== input.adoptedPath)) {
        return { verified: false, reason: "Media job kind or recorded destination does not match the target slot" };
      }
    } else if (input.verificationSource === "asset_service_intake") {
      const intake = options.verifiedIntakeRegistry?.get(input.assetId);
      if (!intake) {
        return { verified: false, reason: `Asset intake record "${input.assetId}" was not found` };
      }
      if (intake.projectId !== options.projectId) {
        return { verified: false, reason: `Asset intake record "${input.assetId}" belongs to a different project` };
      }
      if ((intake.slotId && intake.slotId !== input.slotId) || intake.adoptedPath !== input.adoptedPath || intake.contentHash.toLowerCase() !== normalizedHash) {
        return { verified: false, reason: `Asset intake record "${input.assetId}" path or contentHash mismatch` };
      }
    } else {
      return { verified: false, reason: `Unsupported verificationSource "${String(input.verificationSource)}"` };
    }

    return verifyReference(input.adoptedPath, normalizedHash);
  }, { verifyReference });
}

interface PersistedCreatorSessionJournal {
  readonly mirror?: { readonly sourceRev: string; readonly baseConfig: GameConfig };
  readonly generation?: string;
  readonly baseCasVersion?: number;
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly baseSourceRev?: string;
  readonly documentRevision: number;
  readonly sealedDocumentRevision?: number;
  readonly activeRuntimeRevision: number;
  readonly lastStageAckRevision: number;
  readonly dirty: boolean;
  readonly lastCheckpointId: string | null;
  readonly documentView: EditableDocumentView;
  readonly audioReceipts?: AudioReceipt[];
  readonly undoStack: UndoStackEntry[];
  readonly redoStack: UndoStackEntry[];
  readonly entityPatchOverlay: Record<string, Record<string, EditPatchValue>>;
  readonly postCommitHandoff?: CreatorSessionPostCommitHandoff;
  readonly processedOpFingerprints?: Array<[string, string]>;
  readonly processedOpResults?: Array<[string, EditCommandResult]>;
  readonly updatedAt: string;
}

export interface CreatorCheckpointRecord {
  readonly checkpointId: string;
  readonly projectId: string;
  readonly documentRevision: number;
  readonly sourceRev?: string;
  readonly committedRevision: number | null;
  readonly label?: string;
  readonly createdAt: string;
}

export interface RuntimeProjectedEntityInput {
  readonly objectId: string;
  readonly sceneId?: string | undefined;
  readonly label: string;
  readonly kind: string;
  readonly parentId?: string | undefined;
  readonly tuningKeys?: readonly string[] | undefined;
  readonly assetSlotId?: string | null | undefined;
  readonly editableProps?:
    | readonly {
        readonly key: string;
        readonly label?: string | undefined;
        readonly group?: "prop" | "camera" | "material" | "transform" | undefined;
        readonly type: "number" | "boolean" | "string" | "color";
        readonly min?: number | undefined;
        readonly max?: number | undefined;
        readonly step?: number | undefined;
        readonly unit?: string | undefined;
        readonly options?: readonly string[] | undefined;
        readonly defaultValue?: EditPatchValue | undefined;
        readonly applyPolicy?: EditCommandApplyPolicy | undefined;
        readonly aliases?: readonly string[] | undefined;
      }[]
    | undefined;
  readonly props?: Readonly<Record<string, EditPatchValue>> | undefined;
  readonly aliases?: readonly string[] | undefined;
}

export interface CreatorSessionOpenOptions {
  readonly readCommittedBase?: ReadDraftBase;
  /** Checks that the numbered revision is still at its original publication CAS. */
  readonly isOriginalRevisionGeneration?: (revision: number, sourceRev: string, casVersion: number) => boolean;
  /** Only the host can resolve project-scoped, sealed legacy receipts. */
  readonly readCheckpointManifest?: (revision: number, sourceRev: string) => Promise<AssetsManifest | null>;
  readonly acquireArchiveLease?: () => () => void;
  readonly startFromCommittedSource?: boolean;
  readonly expectedJournalVersion?: string;
  readonly expectedSourceRev?: string;
  readonly workspaceDir: string;
  readonly projectId: string;
  readonly projectSessionId?: string;
  readonly projectSessionEpoch: number;
  readonly engineId: string;
  readonly skeletonId?: string;
  /** Optional explicit initial entities when no `src/editable-document.json` exists yet. */
  readonly initialEntities?: readonly EditableEntityBinding[];
  /** Optional explicit initial ArtRecipe ID when no `src/editable-document.json` specifies one. */
  readonly initialArtRecipeId?: string;
  /** Optional explicit initial asset slots when no `src/assets.manifest.json` exists yet. */
  readonly initialAssetSlots?: readonly EditableAssetSlotBinding[];
  /** Authoritative verifier required for `dispatchVerifiedAssetAdoption` (MediaJobJournal / asset intake). */
  readonly assetAdoptionVerifier?: VerifiedAssetAdoptionVerifier;
  readonly cameraEntityId?: string;
  /** Keep false under StudioHost so sealed CAS workspace files remain untouched until checkpoint promotion. */
  readonly syncWorkspaceConfig?: boolean;
}

export interface AckStageRevisionInput {
  readonly projectSessionEpoch: number;
  readonly appliedRevision: number;
  readonly ok: boolean;
  readonly operationId?: string | undefined;
  readonly entityId?: string | undefined;
  readonly appliedProps?: Record<string, EditPatchValue> | undefined;
  /** Independent same-port sample taken after the current tuning operation. */
  readonly tuningReadback?: Record<string, number | boolean> | undefined;
  readonly applyPolicy?: EditCommandApplyPolicy | undefined;
  readonly error?: string | undefined;
}

export interface AckStageRevisionResult {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly ack: StagePatchAck;
  readonly snapshot: CreatorSessionSnapshot;
}

export interface CreateCheckpointOptions {
  readonly expectedDraft?: { documentRevision: number; casVersion: number };
  readonly projectSessionEpoch?: number;
  readonly label?: string;
  readonly persistToCas?: (draft: {
    readonly configDraft: GameConfig;
    readonly entityPatchOverlay: Record<string, Record<string, EditPatchValue>>;
    readonly documentView: EditableDocumentView;
  }) => Promise<{ readonly sourceRev?: string; readonly committedRevision: number | null }>;
}

export function snapToGrid(value: number, min?: number, max?: number, step?: number): number {
  let clamped = value;
  if (typeof min === "number" && Number.isFinite(min)) clamped = Math.max(min, clamped);
  if (typeof max === "number" && Number.isFinite(max)) clamped = Math.min(max, clamped);
  if (typeof step === "number" && Number.isFinite(step) && step > 0) {
    const origin = typeof min === "number" && Number.isFinite(min) ? min : 0;
    clamped = Number((origin + Math.round((clamped - origin) / step) * step).toFixed(6));
    if (typeof min === "number" && Number.isFinite(min)) clamped = Math.max(min, clamped);
    if (typeof max === "number" && Number.isFinite(max)) clamped = Math.min(max, clamped);
  }
  return clamped;
}

function targetIdentityKey(target: EditCommandTarget): string {
  switch (target.kind) {
    case "param":
      return `param:${target.key ?? "*"}`;
    case "entity_prop":
      return `entity_prop:${target.entityId}`;
    case "asset_slot":
      return `asset_slot:${target.slotId}:${target.entityId ?? ""}`;
    case "ui_skin":
      return `ui_skin:${target.descriptorPath}`;
    case "camera":
      return `camera:${target.entityId ?? target.cameraId ?? "main-camera"}`;
    case "material":
      return `material:${target.entityId}:${target.materialSlot ?? ""}`;
    case "transform":
      return `transform:${target.entityId}`;
  }
}

function impactScopeForTarget(target: EditCommandTarget): EditImpactScope {
  switch (target.kind) {
    case "param":
      return "declared_param";
    case "asset_slot":
    case "ui_skin":
      return "asset_slot";
    case "entity_prop":
    case "camera":
    case "material":
    case "transform":
      return "object_prop";
  }
}

export function sanitizePropAgainstSpec(
  spec: EditablePropSpec,
  raw: EditPatchValue,
): { ok: true; value: EditPatchValue } | { ok: false; reason: string } {
  if (spec.type === "boolean") {
    return typeof raw === "boolean"
      ? { ok: true, value: raw }
      : { ok: false, reason: `Property "${spec.key}" requires a boolean value` };
  }
  if (spec.type === "number") {
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      return { ok: false, reason: `Property "${spec.key}" requires a finite number` };
    }
    return { ok: true, value: snapToGrid(raw, spec.min, spec.max, spec.step) };
  }
  if (spec.type === "color") {
    if (typeof raw !== "string" || !HEX_COLOR_RE.test(raw.trim())) {
      return { ok: false, reason: `Property "${spec.key}" requires a valid hex color` };
    }
    return { ok: true, value: raw.trim().toLowerCase() };
  }
  if (spec.type === "string") {
    if (typeof raw !== "string") {
      return { ok: false, reason: `Property "${spec.key}" requires a string value` };
    }
    if (spec.options && spec.options.length > 0 && !spec.options.includes(raw)) {
      return {
        ok: false,
        reason: `Property "${spec.key}" must be one of: ${spec.options.join(", ")}`,
      };
    }
    return { ok: true, value: raw };
  }
  return { ok: false, reason: `Unsupported prop type for "${spec.key}"` };
}

export function sanitizeParamAgainstSpec(
  spec: TuningParamSpec,
  raw: EditPatchValue,
): { ok: true; value: number | boolean } | { ok: false; reason: string } {
  if (spec.type === "boolean") {
    return typeof raw === "boolean"
      ? { ok: true, value: raw }
      : { ok: false, reason: `Parameter "${spec.key}" requires a boolean value` };
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { ok: false, reason: `Parameter "${spec.key}" requires a finite number` };
  }
  return { ok: true, value: snapToGrid(raw, spec.min, spec.max, spec.step) };
}

function toAssetSlotBindings(manifest: AssetsManifest | null): EditableAssetSlotBinding[] {
  if (!manifest) return [];
  return manifest.slots.map((slot) => ({
    slotId: slot.slotId,
    kind: slot.kind,
    label: slot.label,
    adoptedPath: slot.adoptedPath,
    adoptedHash: slot.adoptedHash,
  }));
}

function configForDocument(base: GameConfig, document: EditableDocumentView): GameConfig {
  return GameConfigSchema.parse({ ...base, specs: document.specs, values: document.values });
}

function cloneDocumentView(doc: EditableDocumentView): EditableDocumentView {
  return structuredClone(doc);
}

function latestAdoption(stack: UndoStackEntry[] | undefined, slotId: string) {
  return Array.isArray(stack) ? stack.findLast(step => step.verifiedAssetAdoption &&
    step.forwardCommand.target.kind === "asset_slot" && step.forwardCommand.target.slotId === slotId) : undefined;
}

// The active take is the last applied adoption of this slot, even when the
// most recent operation undid a different take with identical bytes.
async function recoverAudioReceipt(
  slot: EditableAssetSlotBinding,
  applied: UndoStackEntry | undefined,
  undone: UndoStackEntry | undefined,
  projectId: string,
  sessionDir: string,
  readManifest: CreatorSessionOpenOptions["readCheckpointManifest"],
): Promise<AudioReceipt> {
  const { slotId, adoptedPath, adoptedHash } = slot;
  const unproven: AudioReceipt = {
    slotId, adoptedPath, adoptedHash, provenance: { source: "user-upload", license: "Unspecified" },
  };
  const patch = applied?.forwardCommand.patch ?? undone?.inverseCommand.patch;
  if (patch?.adoptedPath !== adoptedPath || patch.adoptedHash !== adoptedHash) return unproven;
  const recorded = audioReceiptFor(slot, applied?.audioAfter) ?? audioReceiptFor(slot, undone?.audioBefore);
  if (recorded) return recorded;
  if (!readManifest) return unproven;

  // Redo rewrites inverse revisions. Only the original forward operation
  // identifies the checkpoint that can vouch for this particular take.
  const revision = applied ? applied.forwardCommand.expectedDocumentRevision + 1
    : undone?.forwardCommand.expectedDocumentRevision;
  const records = await tryReadJson<CreatorCheckpointRecord[]>(path.join(sessionDir, CHECKPOINTS_FILE));
  if (!Array.isArray(records)) return unproven;
  const matches = records.filter(r => r?.projectId === projectId && r.documentRevision === revision && r.committedRevision !== null);
  const record = matches.at(-1);
  if (!record?.committedRevision || !record.sourceRev || matches.some(r => r.sourceRev !== record.sourceRev) ||
      records.some(r => r?.projectId === projectId && r.committedRevision === record.committedRevision &&
        r.documentRevision !== revision)) return unproven;
  const manifest = await readManifest(record.committedRevision, record.sourceRev);
  const original = manifest?.slots.find(s => s.slotId === slotId && s.kind === "audio");
  return audioReceiptFor(slot, original) ?? unproven;
}

async function restorePendingAudio(
  receipts: Map<string, AudioReceipt>, slots: readonly EditableAssetSlotBinding[],
  journal: PersistedCreatorSessionJournal, frontier: number, options: CreatorSessionOpenOptions,
) {
  if (journal.documentRevision <= frontier) return;
  // An undo moves an old entry to redo without changing its original
  // revision. Use the accepted operation's revision to detect that movement.
  // A tuning edit or image swap must leave every untouched audio slot alone.
  const changed = new Set<string>();
  for (const [, result] of journal.processedOpResults ?? []) {
    const target = result.inverseCommand?.target;
    if (result.status === "accepted" && !result.coalesced && result.documentRevision > frontier &&
        result.documentRevision <= journal.documentRevision && target?.kind === "asset_slot") changed.add(target.slotId);
  }
  for (const slot of slots) {
    if (slot.kind !== "audio") continue;
    const applied = latestAdoption(journal.undoStack, slot.slotId);
    const undone = latestAdoption(journal.redoStack, slot.slotId);
    const pending = changed.has(slot.slotId) || (applied?.inverseCommand.expectedDocumentRevision ?? 0) > frontier ||
      (!journal.processedOpResults?.length && undone);
    if (!pending && audioReceiptFor(slot, receipts.get(slot.slotId))) continue;
    const saved = Array.isArray(journal.audioReceipts)
      ? audioReceiptFor(slot, journal.audioReceipts.find(r => r?.slotId === slot.slotId)) : undefined;
    // A pre-fix reopen could have copied the sealed receipt into the journal.
    // Prefer the actual step over that projection. The saved per-slot receipt
    // still covers edits that have fallen out of both bounded history stacks.
    const receipt = !applied && !undone && saved ? saved :
      await recoverAudioReceipt(slot, applied, undone, journal.projectId,
        path.join(options.workspaceDir, SESSION_SUBDIR), options.readCheckpointManifest);
    receipts.set(slot.slotId, receipt);
  }
}

// Legacy workshop writes could seal S in the manifest while leaving A in the
// editable file. Only the first unsealed edit of this slot has that stale base.
// Never retarget a later explicit choice of A, or a step in sealed history.
function restoreEventBindings(
  slots: readonly EditableAssetSlotBinding[], sealed: readonly EditableAssetSlotBinding[],
  events: ReadonlySet<string>, editable: ReadonlyMap<string, EditableAssetSlotBinding>,
  journal: PersistedCreatorSessionJournal, frontier: number,
) {
  return slots.map(slot => {
    if (!events.has(slot.slotId)) return slot;
    const base = sealed.find(s => s.slotId === slot.slotId);
    if (!base) return slot;
    const old = editable.get(slot.slotId);
    const same = (binding: { adoptedHash?: unknown; adoptedPath?: unknown }) =>
      old && binding.adoptedHash === old.adoptedHash && binding.adoptedPath === old.adoptedPath;
    if (!old || same(base)) return journal.documentRevision === frontier ? base : slot;

    const pending = (step: UndoStackEntry) => step.verifiedAssetAdoption &&
      step.forwardCommand.target.kind === "asset_slot" && step.forwardCommand.target.slotId === slot.slotId &&
      step.inverseCommand.expectedDocumentRevision > frontier;
    const applied = Array.isArray(journal.undoStack) && journal.undoStack.find(pending);
    const first = applied || (Array.isArray(journal.redoStack) && journal.redoStack.findLast(pending));
    if (first && same(first.inverseCommand.patch)) {
      const patch = { adoptedHash: base.adoptedHash, adoptedPath: base.adoptedPath };
      first.inverseCommand.patch = patch;
      const cached = journal.processedOpResults?.find(([id]) => id === first.forwardCommand.operationId)?.[1];
      if (cached?.inverseCommand && same(cached.inverseCommand.patch)) cached.inverseCommand.patch = patch;
    }
    return journal.documentRevision === frontier || (!applied && same(slot)) ? base : slot;
  });
}

/**
 * Single authoritative Phase 1 creator state machine.
 * Owns projectSessionEpoch, documentRevision, activeRuntimeRevision, lastStageAckRevision,
 * undo/redo stack (with slider coalescing), fast atomic draft journal persistence (<300ms),
 * and CAS/ledger-backed checkpointing.
 */
export class CreatorSession {
  private readonly workspaceDir: string;
  private readonly sessionDir: string;
  private readonly syncWorkspaceConfig: boolean;
  private readonly projectId: string;
  private readonly projectSessionId?: string;
  private readonly projectSessionEpoch: number;
  private readonly assetAdoptionVerifier?: VerifiedAssetAdoptionVerifier;
  private readonly readCheckpointManifest: CreatorSessionOpenOptions["readCheckpointManifest"];

  private baseSourceRev: string;
  private baseConfig: GameConfig;
  private readonly baseDocument: EditableDocumentView;
  private documentView: EditableDocumentView;
  private documentRevision: number;
  private sealedDocumentRevision: number;
  private activeRuntimeRevision: number;
  private lastStageAckRevision: number;
  // A remount must restore the draft under fresh operation IDs.
  private pendingLiveTuning = new Set<string>();
  private readonly restoredOperations = new Set<string>();
  private dirty: boolean;
  private lastCheckpointId: string | null;
  private undoStack: UndoStackEntry[] = [];
  private audioReceipts: Map<string, AudioReceipt>;
  private redoStack: UndoStackEntry[] = [];
  private entityPatchOverlay: Record<string, Record<string, EditPatchValue>> = {};
  private postCommitHandoff: CreatorSessionPostCommitHandoff | null = null;
  private readonly archivedJournalFile: string | null = null;
  private readonly processedOpFingerprints = new Map<string, string>();
  private readonly processedOpResults = new Map<string, EditCommandResult>();
  private readonly listeners = new Set<(snapshot: CreatorSessionSnapshot) => void>();
  private readonly openOptions: CreatorSessionOpenOptions;
  private storage: DraftJournalStorage;
  private published: { snapshot: CreatorSessionSnapshot; baseConfig: GameConfig; baseSourceRev: string };
  private closed = false;
  private mutationChain: Promise<unknown> = Promise.resolve();
  private promotingAsset = false;

  private captureState() {
    return { documentView: structuredClone(this.documentView), documentRevision: this.documentRevision,
        pendingLiveTuning: new Set(this.pendingLiveTuning),
        activeRuntimeRevision: this.activeRuntimeRevision, lastStageAckRevision: this.lastStageAckRevision,
        dirty: this.dirty, lastCheckpointId: this.lastCheckpointId, baseSourceRev: this.baseSourceRev,
        sealedDocumentRevision: this.sealedDocumentRevision,
        baseConfig: structuredClone(this.baseConfig),
        undoStack: structuredClone(this.undoStack), redoStack: structuredClone(this.redoStack),
        audioReceipts: this.getAudioReceipts(),
        entityPatchOverlay: structuredClone(this.entityPatchOverlay),
        postCommitHandoff: structuredClone(this.postCommitHandoff),
        processed: new Map(this.processedOpResults), fingerprints: new Map(this.processedOpFingerprints) };
  }

  private restoreState(saved: ReturnType<CreatorSession["captureState"]>): void {
    const { processed, fingerprints, ...state } = saved;
    Object.assign(this, state);
    this.processedOpFingerprints.clear();
    for (const [key, value] of fingerprints) this.processedOpFingerprints.set(key, value);
    this.processedOpResults.clear();
    for (const [key, value] of processed) this.processedOpResults.set(key, value);
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.mutationChain.then(async () => {
      const saved = this.captureState();
      try { return await task(); } catch (error) {
        this.restoreState(saved);
        if (error instanceof DraftJournalConflict && error.sameBase && !this.closed) {
          const fresh = await withDraftWorkspaceLock(this.workspaceDir, () =>
            CreatorSession.openLocked({ ...this.openOptions, startFromCommittedSource: false, expectedSourceRev: this.baseSourceRev }, true));
          this.restoreState(fresh.captureState());
          this.storage = fresh.storage;
          this.published = fresh.published;
        }
        throw error;
      }
    });
    this.mutationChain = run.catch(() => {});
    return run;
  }

  private constructor(params: {
    openOptions: CreatorSessionOpenOptions;
    storage: DraftJournalStorage;
    workspaceDir: string;
    projectId: string;
    projectSessionId?: string;
    projectSessionEpoch: number;
    syncWorkspaceConfig: boolean;
    baseSourceRev: string;
    baseConfig: GameConfig;
    baseDocument: EditableDocumentView;
    documentView: EditableDocumentView;
    documentRevision: number;
    sealedDocumentRevision?: number;
    activeRuntimeRevision: number;
    lastStageAckRevision: number;
    dirty: boolean;
    lastCheckpointId: string | null;
    undoStack: UndoStackEntry[];
    redoStack: UndoStackEntry[];
    audioReceipts: Map<string, AudioReceipt>;
    entityPatchOverlay: Record<string, Record<string, EditPatchValue>>;
    postCommitHandoff?: CreatorSessionPostCommitHandoff | null;
    archivedJournalFile?: string | null;
    processedOpResults?: Array<[string, EditCommandResult]>;
    previousRuntimeRevision?: number;
    processedOpFingerprints?: Array<[string, string]>;
    assetAdoptionVerifier?: VerifiedAssetAdoptionVerifier;
    readCheckpointManifest?: CreatorSessionOpenOptions["readCheckpointManifest"];
  }) {
    this.openOptions = params.openOptions;
    this.storage = params.storage;
    this.readCheckpointManifest = params.readCheckpointManifest;
    this.workspaceDir = params.workspaceDir;
    this.sessionDir = path.join(params.workspaceDir, SESSION_SUBDIR);
    this.syncWorkspaceConfig = params.syncWorkspaceConfig;
    this.projectId = params.projectId;
    if (params.projectSessionId) this.projectSessionId = params.projectSessionId;
    this.projectSessionEpoch = params.projectSessionEpoch;
    if (params.assetAdoptionVerifier) this.assetAdoptionVerifier = params.assetAdoptionVerifier;
    this.baseSourceRev = params.baseSourceRev;
    this.baseConfig = structuredClone(params.baseConfig);
    this.baseDocument = cloneDocumentView(params.baseDocument);
    this.documentView = cloneDocumentView(params.documentView);
    this.documentRevision = params.documentRevision;
    this.sealedDocumentRevision = params.sealedDocumentRevision ?? 0;
    this.activeRuntimeRevision = params.activeRuntimeRevision;
    this.lastStageAckRevision = params.lastStageAckRevision;
    this.dirty = params.dirty;
    this.lastCheckpointId = params.lastCheckpointId;
    this.undoStack = structuredClone(params.undoStack);
    this.redoStack = structuredClone(params.redoStack);
    this.audioReceipts = structuredClone(params.audioReceipts);
    this.entityPatchOverlay = structuredClone(params.entityPatchOverlay);
    this.postCommitHandoff = params.postCommitHandoff ? structuredClone(params.postCommitHandoff) : null;
    this.archivedJournalFile = params.archivedJournalFile ?? null;
    for (const [key, fingerprint] of params.processedOpFingerprints ?? []) this.processedOpFingerprints.set(key, fingerprint);
    for (const [key, result] of params.processedOpResults ?? []) {
      const saved = EditCommandResultSchema.parse(result);
      this.processedOpResults.set(key, saved);
      // Processed operations remain idempotent after reopening, but even a
      // reused numeric epoch must not let their delayed receipts bind anew.
      if (saved.documentRevision === this.documentRevision) this.restoredOperations.add(key);
      if (saved.documentRevision > (params.previousRuntimeRevision ?? 0) &&
          saved.inverseCommand?.target.kind === "param" && saved.applyPolicy === "live") {
        for (const field of Object.keys(saved.normalizedPatch ?? {})) {
          if (Object.hasOwn(this.documentView.values, field)) this.pendingLiveTuning.add(field);
        }
      }
    }
    this.published = this.capturePublication();
  }

  static open(options: CreatorSessionOpenOptions): Promise<CreatorSession> {
    return withDraftWorkspaceLock(options.workspaceDir, () => CreatorSession.openLocked(options));
  }

  private static async openLocked(options: CreatorSessionOpenOptions, restoreOnly = false): Promise<CreatorSession> {
    await assertSessionDirUsable(options.workspaceDir);
    const journalPath = path.join(options.workspaceDir, SESSION_SUBDIR, JOURNAL_FILE);
    await recoverMirroredDraft(options.workspaceDir, journalPath);
    const workspaceRev = await computeTrackedSourceDigest(options.workspaceDir);
    const persisted = await tryReadJson<PersistedCreatorSessionJournal>(journalPath);
    const restoreMirror = options.syncWorkspaceConfig && !options.startFromCommittedSource &&
      persisted?.schemaVersion === 1 && persisted.projectId === options.projectId && persisted.mirror?.sourceRev === workspaceRev &&
      typeof persisted.baseSourceRev === "string";
    const baseSourceRev = restoreMirror ? persisted.baseSourceRev! : workspaceRev;
    if (options.expectedSourceRev && options.expectedSourceRev !== baseSourceRev) {
      if (restoreOnly) throw new DraftJournalConflict(false);
      throw new Error("Workspace source changed after the committed revision");
    }
    const rawConfig = restoreMirror ? persisted.mirror!.baseConfig : await tryReadJson<unknown>(path.join(options.workspaceDir, "src", "config.json"));
    const parsedConfig = rawConfig
      ? GameConfigSchema.parse(rawConfig)
      : GameConfigSchema.parse({ schemaVersion: 1, specs: [], values: {} });

    const rawManifest = await tryReadJson<unknown>(
      path.join(options.workspaceDir, "src", "assets.manifest.json"),
    );
    let parsedManifest: AssetsManifest | null = null;
    if (rawManifest) {
      const res = AssetsManifestSchema.safeParse(rawManifest);
      if (res.success) parsedManifest = res.data;
    }

    const rawEditableDoc = await tryReadJson<Record<string, unknown>>(
      path.join(options.workspaceDir, "src", "editable-document.json"),
    );
    const declaredEntities: EditableEntityBinding[] = [];
    let cameraEntityId = options.cameraEntityId;
    let initialArtRecipeId = options.initialArtRecipeId;
    let persistedEditableSlots: EditableAssetSlotBinding[] = [];

    if (rawEditableDoc && typeof rawEditableDoc.artRecipeId === "string" && rawEditableDoc.artRecipeId.trim()) {
      initialArtRecipeId = rawEditableDoc.artRecipeId.trim();
    }
    if (rawEditableDoc && Array.isArray(rawEditableDoc.assetSlots)) {
      for (const rawSlot of rawEditableDoc.assetSlots) {
        const parsedSlot = EditableAssetSlotBindingSchema.safeParse(rawSlot);
        if (parsedSlot.success) persistedEditableSlots.push(parsedSlot.data);
      }
    }

    if (rawEditableDoc && Array.isArray(rawEditableDoc.entities)) {
      const persistedOverlay =
        rawEditableDoc.entityPatchOverlay &&
        typeof rawEditableDoc.entityPatchOverlay === "object" &&
        !Array.isArray(rawEditableDoc.entityPatchOverlay)
          ? (rawEditableDoc.entityPatchOverlay as Record<string, Record<string, unknown>>)
          : null;
      for (const rawEnt of rawEditableDoc.entities) {
        const parsed = EditableEntityBindingSchema.safeParse(rawEnt);
        if (parsed.success) {
          const entOverlay = persistedOverlay?.[parsed.data.entityId];
          if (entOverlay && typeof entOverlay === "object" && !Array.isArray(entOverlay)) {
            const mergedProps = { ...parsed.data.props };
            for (const [k, v] of Object.entries(entOverlay)) {
              if (
                v === null ||
                typeof v === "string" ||
                typeof v === "boolean" ||
                (typeof v === "number" && Number.isFinite(v))
              ) {
                mergedProps[k] = v;
              }
            }
            declaredEntities.push({ ...parsed.data, props: mergedProps });
          } else {
            declaredEntities.push(parsed.data);
          }
        }
      }
      if (!cameraEntityId && typeof rawEditableDoc.cameraEntityId === "string" && rawEditableDoc.cameraEntityId.trim()) {
        cameraEntityId = rawEditableDoc.cameraEntityId.trim();
      }
    } else if (options.initialEntities && options.initialEntities.length > 0) {
      for (const ent of options.initialEntities) {
        declaredEntities.push(EditableEntityBindingSchema.parse(ent));
      }
    }

    if (!cameraEntityId) {
      cameraEntityId = declaredEntities.find((e) => e.kind === "camera")?.entityId;
    }

    const manifestSlots = toAssetSlotBindings(parsedManifest);
    const audioReceipts = new Map<string, AudioReceipt>();
    for (const slot of parsedManifest?.slots ?? []) {
      const receipt = audioReceiptFor(slot, slot);
      if (receipt) audioReceipts.set(slot.slotId, receipt);
    }
    // Older workshop saves changed only the manifest. Its event bindings are
    // the sounds played by the sealed game, including after a cold reopen.
    const eventSlots = new Set(parsedManifest?.slots.filter(slot => slot.audioEvent).map(slot => slot.slotId));
    const persistedSlotsById = new Map(persistedEditableSlots.map((slot) => [slot.slotId, slot]));
    const defaultAssetSlots =
      manifestSlots.length > 0
        ? manifestSlots.map((slot) => {
            const saved = persistedSlotsById.get(slot.slotId);
            return saved?.kind === slot.kind && !eventSlots.has(slot.slotId) ? saved : slot;
          })
        : persistedEditableSlots.length > 0
          ? persistedEditableSlots
          : (options.initialAssetSlots ?? []).map((slot) => EditableAssetSlotBindingSchema.parse(slot));

    const defaultDoc = EditableDocumentViewSchema.parse({
      schemaVersion: 1,
      projectId: options.projectId,
      engineId: options.engineId,
      ...(options.skeletonId ? { skeletonId: options.skeletonId } : {}),
      ...(initialArtRecipeId ? { artRecipeId: initialArtRecipeId } : {}),
      documentRevision: 0,
      specs: parsedConfig.specs,
      values: { ...parsedConfig.values },
      entities: declaredEntities,
      assetSlots: defaultAssetSlots,
      ...(rawEditableDoc?.uiSkinDescriptors !== undefined
        ? { uiSkinDescriptors: UiSkinDescriptorBindingsSchema.parse(rawEditableDoc.uiSkinDescriptors) }
        : {}),
      ...(cameraEntityId ? { cameraEntityId } : {}),
      updatedAt: new Date().toISOString(),
    });

    const committed = readDraftBase(options.workspaceDir, options.projectId, options.readCommittedBase);
    if (committed && committed.sourceRev !== baseSourceRev) throw new DraftJournalConflict(false);
    const storage = new DraftJournalStorage(options.workspaceDir, options.projectId, journalPath, persisted, options.readCommittedBase, committed?.casVersion);
    // A legacy source hash has no generation evidence after the first ledger advance.
    // Standalone workspaces have no ledger; a CAS-bound journal requires its reader.
    if (persisted?.baseCasVersion !== undefined && !committed) throw new DraftJournalConflict(false);
    let ambiguousLegacyBase = !!persisted && persisted.baseCasVersion === undefined && !!committed && committed.casVersion !== 0;
    if (ambiguousLegacyBase && persisted?.projectId === options.projectId && persisted.baseSourceRev === baseSourceRev &&
        persisted.lastCheckpointId && committed) {
      const records = await tryReadJson<CreatorCheckpointRecord[]>(path.join(path.dirname(journalPath), CHECKPOINTS_FILE))
        .catch(() => null); // An unreadable index cannot certify the legacy generation.
      const checkpoint = Array.isArray(records) && records.find((record) => record.checkpointId === persisted.lastCheckpointId &&
        record.projectId === options.projectId && record.sourceRev === baseSourceRev &&
        record.documentRevision <= persisted.documentRevision);
      if (checkpoint && checkpoint.committedRevision !== null) {
        ambiguousLegacyBase = committed.originalRevision !== checkpoint.committedRevision &&
          !options.isOriginalRevisionGeneration?.(checkpoint.committedRevision, baseSourceRev, committed.casVersion);
      }
    }
    if (restoreMirror) storage.mirroredSourceRev = workspaceRev;
    const newerJournal = options.expectedJournalVersion !== undefined && options.expectedJournalVersion !== storage.version;
    if (
      (!options.startFromCommittedSource || newerJournal) && persisted &&
      (!ambiguousLegacyBase && (persisted.baseCasVersion === undefined || persisted.baseCasVersion === committed?.casVersion)) &&
      persisted.schemaVersion === 1 &&
      persisted.projectId === options.projectId &&
      (!persisted.mirror || restoreMirror) && persisted.baseSourceRev === baseSourceRev
    ) {
      const parsedView = EditableDocumentViewSchema.safeParse(persisted.documentView);
      if (parsedView.success) {
        const handoff = CreatorSessionPostCommitHandoffSchema.safeParse(persisted.postCommitHandoff);
        let sealedDocumentRevision = persisted.sealedDocumentRevision ?? 0;
        if (persisted.sealedDocumentRevision === undefined) {
          try {
            const checkpoints = await tryReadJson<CreatorCheckpointRecord[]>(path.join(path.dirname(journalPath), CHECKPOINTS_FILE));
            sealedDocumentRevision = checkpoints?.findLast((record) => record.projectId === options.projectId &&
              record.sourceRev === baseSourceRev && record.committedRevision !== null)?.documentRevision ?? 0;
          } catch (error) {
            console.warn("[studio-host] failed to read legacy creator checkpoint history", { projectId: options.projectId, error });
            // Without the source frontier, do not treat legacy history as pending edits.
            sealedDocumentRevision = persisted.documentRevision;
          }
        }
        const restoredView = parsedView.data;
        // Ensure latest asset slots, declared entities, and art recipe stay coherent while preserving draft edits
        const restoredEntities =
          restoredView.entities.length > 0 ? restoredView.entities : defaultDoc.entities;
        const restoredCameraEntityId =
          restoredView.cameraEntityId ?? defaultDoc.cameraEntityId;
        const mergedView = EditableDocumentViewSchema.parse({
          ...restoredView,
          engineId: options.engineId,
          ...(options.skeletonId ? { skeletonId: options.skeletonId } : {}),
          ...(restoredView.artRecipeId
            ? { artRecipeId: restoredView.artRecipeId }
            : defaultDoc.artRecipeId
              ? { artRecipeId: defaultDoc.artRecipeId }
              : {}),
          entities: restoredEntities,
          ...(restoredCameraEntityId ? { cameraEntityId: restoredCameraEntityId } : {}),
          assetSlots: restoreEventBindings(
            restoredView.assetSlots.length ? restoredView.assetSlots : defaultDoc.assetSlots,
            defaultDoc.assetSlots, eventSlots, persistedSlotsById, persisted, sealedDocumentRevision,
          ),
        });
        await restorePendingAudio(audioReceipts, mergedView.assetSlots, persisted, sealedDocumentRevision, options);
        return new CreatorSession({
          openOptions: options, storage,
          workspaceDir: options.workspaceDir,
          projectId: options.projectId,
          ...(options.projectSessionId ? { projectSessionId: options.projectSessionId } : {}),
          projectSessionEpoch: options.projectSessionEpoch,
          syncWorkspaceConfig: options.syncWorkspaceConfig === true,
          baseSourceRev,
          baseConfig: parsedConfig,
          baseDocument: defaultDoc,
          documentView: mergedView,
          audioReceipts,
          readCheckpointManifest: options.readCheckpointManifest,
          documentRevision: Math.max(0, persisted.documentRevision),
          sealedDocumentRevision,
          // A new epoch has no attached runtime. Historical ACKs cannot certify a new stage instance.
          activeRuntimeRevision: 0,
          lastStageAckRevision: 0,
          dirty: Boolean(persisted.dirty),
          lastCheckpointId: persisted.lastCheckpointId ?? null,
          processedOpResults: persisted.processedOpResults ?? [],
          previousRuntimeRevision: persisted.activeRuntimeRevision,
          processedOpFingerprints: persisted.processedOpFingerprints ?? [],
          undoStack: Array.isArray(persisted.undoStack) ? persisted.undoStack : [],
          redoStack: Array.isArray(persisted.redoStack) ? persisted.redoStack : [],
          entityPatchOverlay:
            persisted.entityPatchOverlay && typeof persisted.entityPatchOverlay === "object"
              ? persisted.entityPatchOverlay
              : {},
          ...(handoff.success ? { postCommitHandoff: handoff.data } : {}),
          ...(options.assetAdoptionVerifier ? { assetAdoptionVerifier: options.assetAdoptionVerifier } : {}),
        });
      }
    }

    if (restoreOnly) throw new DraftJournalConflict(false);
    let archivedJournalFile: string | null = null;
    let initialHandoff: CreatorSessionPostCommitHandoff | null = null;
    if (persisted) {
      if (options.acquireArchiveLease) {
        // Re-read the source and journal under the lease before archiving the old draft.
        const { acquireArchiveLease, ...lockedOptions } = options;
        const release = acquireArchiveLease();
        try {
          return await CreatorSession.openLocked(lockedOptions);
        } finally {
          release();
        }
      }
      // Keep the old journal in place until the new journal is durable. If close or
      // a failed write interrupts the handoff, startup can still discover the draft.
      archivedJournalFile = await archiveJournalLocked(path.dirname(journalPath), persisted, true);
      const hadPersistedDraft =
        Boolean(persisted.dirty) ||
        (persisted.sealedDocumentRevision !== undefined && persisted.documentRevision > persisted.sealedDocumentRevision) ||
        (persisted.entityPatchOverlay &&
          typeof persisted.entityPatchOverlay === "object" &&
          Object.values(persisted.entityPatchOverlay).some(
            (props) => props && typeof props === "object" && Object.keys(props).length > 0,
          ));
      if (hadPersistedDraft || ambiguousLegacyBase) {
        initialHandoff = CreatorSessionPostCommitHandoffSchema.parse({
          status: "archived_conflict",
          ...(typeof persisted.baseSourceRev === "string" && persisted.baseSourceRev.trim()
            ? { oldBaseRev: persisted.baseSourceRev.trim().slice(0, 128) }
            : {}),
          newBaseRev: baseSourceRev,
          replayedParamKeys: [],
          replayedStepCount: 0,
          conflicts: [],
          archivedJournalFile,
          reason: ambiguousLegacyBase
            ? "Previous draft has no CAS version and its original generation cannot be verified. The journal was archived for recovery."
            : "Previous draft journal was archived when opening the committed workspace source",
          recordedAt: new Date().toISOString(),
        });
      }
    }
    const session = new CreatorSession({
      openOptions: options, storage,
      workspaceDir: options.workspaceDir,
      projectId: options.projectId,
      ...(options.projectSessionId ? { projectSessionId: options.projectSessionId } : {}),
      projectSessionEpoch: options.projectSessionEpoch,
      syncWorkspaceConfig: options.syncWorkspaceConfig === true,
      baseSourceRev,
      baseConfig: parsedConfig,
      baseDocument: defaultDoc,
      documentView: defaultDoc,
      audioReceipts,
      readCheckpointManifest: options.readCheckpointManifest,
      documentRevision: 0,
      activeRuntimeRevision: 0,
      lastStageAckRevision: 0,
      dirty: false,
      lastCheckpointId: null,
      undoStack: [],
      redoStack: [],
      entityPatchOverlay: {},
      ...(initialHandoff ? { postCommitHandoff: initialHandoff } : {}),
      ...(archivedJournalFile ? { archivedJournalFile } : {}),
      ...(options.assetAdoptionVerifier ? { assetAdoptionVerifier: options.assetAdoptionVerifier } : {}),
    });
    if (archivedJournalFile && !options.startFromCommittedSource) {
      try {
        const cas = await storage.assertCurrent(baseSourceRev);
        await session.writeJournalFilesLocked(cas);
      } catch (error) {
        console.warn("[studio-host] failed to persist creator journal after startup archive", { projectId: options.projectId, error });
        if (initialHandoff) {
          await session.setPostCommitHandoff({
            ...initialHandoff,
            status: "reopen_failed",
            reason: "Previous draft was archived, but the new session journal could not be saved",
          });
        }
      }
    }
    return session;
  }

  getJournalVersion(): string { return this.storage.version; }

  getBaseCasVersion(): number | undefined { return this.storage.baseCasVersion; }

  getOpenedJournalVersion(): string { return this.storage.openedVersion; }

  getEpoch(): number {
    return this.projectSessionEpoch;
  }

  getProjectId(): string {
    return this.projectId;
  }

  getAudioReceipts(): Map<string, AudioReceipt> {
    return structuredClone(this.audioReceipts);
  }

  getDocumentRevision(): number {
    return this.published.snapshot.documentRevision;
  }

  getBaseSourceRev(): string {
    return this.published.baseSourceRev;
  }

  getBaseConfig(): GameConfig {
    return structuredClone(this.published.baseConfig);
  }

  getBaseDocument(): EditableDocumentView {
    return cloneDocumentView(this.baseDocument);
  }

  getArchivedJournalFile(): string | null {
    return this.archivedJournalFile;
  }

  getSessionDir(): string {
    return this.sessionDir;
  }

  /** Project-relative locations, including retained configs from other sessions. */
  getRecoveryPaths(): Promise<string[]> {
    return workspaceRecoveryPaths(this.workspaceDir);
  }

  getRecoveryInfo() {
    return workspaceRecoveryInventory(this.workspaceDir);
  }

  isClosed(): boolean {
    return this.closed;
  }

  async drain(): Promise<void> {
    await this.mutationChain;
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
  }

  /**
   * Atomically drains any in-flight edits, captures the settled pending draft state for
   * post-commit handoff, and closes this epoch so no late edits can race past capture.
   */
  capturePendingDraftAndClose(): Promise<CapturedCreatorDraftState> {
    return this.serialize(async () => {
      const captured: CapturedCreatorDraftState = {
        projectId: this.projectId,
        projectSessionEpoch: this.projectSessionEpoch,
        oldBaseRev: this.baseSourceRev,
        ...(this.storage.baseCasVersion !== undefined ? { baseCasVersion: this.storage.baseCasVersion } : {}),
        journalVersion: this.storage.version,
        baseConfig: structuredClone(this.baseConfig),
        baseDocument: cloneDocumentView(this.baseDocument),
        documentView: cloneDocumentView(this.documentView),
        documentRevision: this.documentRevision,
        sealedDocumentRevision: this.sealedDocumentRevision,
        dirty: this.dirty,
        undoStack: structuredClone(this.undoStack),
        redoStack: structuredClone(this.redoStack),
        entityPatchOverlay: structuredClone(this.entityPatchOverlay),
        lastCheckpointId: this.lastCheckpointId,
      };
      this.closed = true;
      this.listeners.clear();
      return captured;
    });
  }

  setPostCommitHandoff(
    handoff: CreatorSessionPostCommitHandoff | null,
    opts?: { readonly persist?: boolean },
  ): Promise<CreatorSessionSnapshot> {
    return this.serialize(async () => {
      this.postCommitHandoff = handoff ? CreatorSessionPostCommitHandoffSchema.parse(handoff) : null;
      if (opts?.persist) {
        await this.persistAtomic();
      } else {
        const { postCommitHandoff: _old, ...rest } = this.published.snapshot;
        this.published.snapshot = this.postCommitHandoff ? { ...rest, postCommitHandoff: this.postCommitHandoff } : rest;
      }
      this.emitSnapshot();
      return this.getSnapshot();
    });
  }

  subscribe(listener: (snapshot: CreatorSessionSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitSnapshot(): void {
    if (this.closed || this.listeners.size === 0) return;
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Listener errors never corrupt session state.
      }
    }
  }

  // Reads are synchronous even from a checkpoint or promotion callback that owns
  // the mutation queue. Only a successful journal write advances the public view.
  getSnapshot(): CreatorSessionSnapshot {
    return structuredClone(this.published.snapshot);
  }

  private capturePublication() {
    return { snapshot: this.buildWorkingSnapshot(), baseConfig: this.baseConfig, baseSourceRev: this.baseSourceRev };
  }

  private buildWorkingSnapshot(): CreatorSessionSnapshot {
    const nonEmptyOverlay: Record<string, Record<string, EditPatchValue>> = {};
    for (const [entityId, props] of Object.entries(this.entityPatchOverlay)) {
      if (props && Object.keys(props).length > 0) {
        nonEmptyOverlay[entityId] = { ...props };
      }
    }
    return CreatorSessionSnapshotSchema.parse({
      projectId: this.projectId,
      ...(this.projectSessionId ? { projectSessionId: this.projectSessionId } : {}),
      projectSessionEpoch: this.projectSessionEpoch,
      documentRevision: this.documentRevision,
      activeRuntimeRevision: this.activeRuntimeRevision,
      lastStageAckRevision: this.lastStageAckRevision,
      dirty: this.dirty,
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      undoCount: this.undoStack.length,
      redoCount: this.redoStack.length,
      lastCheckpointId: this.lastCheckpointId,
      documentView: cloneDocumentView(this.documentView),
      ...(Object.keys(nonEmptyOverlay).length > 0 ? { entityPatchOverlay: nonEmptyOverlay } : {}),
      ...(this.postCommitHandoff ? { postCommitHandoff: structuredClone(this.postCommitHandoff) } : {}),
    });
  }

  getBaseConfigValues(): Record<string, number | boolean> {
    return { ...this.published.baseConfig.values };
  }

  async getCheckpointRecord(checkpointId: string): Promise<CreatorCheckpointRecord | null> {
    await this.drain();
    const records = (await tryReadJson<CreatorCheckpointRecord[]>(path.join(this.sessionDir, CHECKPOINTS_FILE))) ?? [];
    return records.find((record) => record.checkpointId === checkpointId && record.projectId === this.projectId) ?? null;
  }

  async findCommittedCheckpointRecord(revision: number, sourceRev: string): Promise<CreatorCheckpointRecord | null> {
    await this.drain();
    const records = (await tryReadJson<CreatorCheckpointRecord[]>(path.join(this.sessionDir, CHECKPOINTS_FILE))) ?? [];
    return records.findLast((record) => record.projectId === this.projectId &&
      record.committedRevision === revision && record.sourceRev === sourceRev) ?? null;
  }

  /** Capture after earlier edits persist; start the host write before releasing the queue.
   * Return the turn promise inside an object so promotion never waits on its own drain. */
  captureForPromotion<T>(start: (draft: {
    snapshot: CreatorSessionSnapshot;
    configDraft: GameConfig;
    baseValues: Record<string, number | boolean>;
  }) => T): Promise<T> {
    return this.serialize(async () => {
      if (this.closed) throw new Error("CreatorSession is closed");
      const draft = { snapshot: this.getSnapshot(), configDraft: this.getConfigDraft(), baseValues: this.getBaseConfigValues() };
      // Start only after checking the durable draft. The callback may queue a turn that drains this session.
      const { result } = await this.storage.withCurrent(this.baseSourceRev, async () => ({ result: start(draft) }));
      return result;
    });
  }

  /** Carry this session's durable history across the sealed source it produced. */
  rebaseAfterPromotion(sourceRev: string, documentRevision: number, assertPublication?: () => void, expectedCasVersion?: number): Promise<void> {
    return this.serialize(async () => {
      if (this.baseSourceRev === sourceRev && !this.dirty &&
          this.openOptions.readCommittedBase?.().casVersion === this.storage.baseCasVersion) {
        await this.checkCurrentDraft();
        return;
      }
      const actualSourceRev = await computeTrackedSourceDigest(this.workspaceDir);
      if (actualSourceRev !== sourceRev) throw new Error("Promoted workspace does not match its sealed source");
      this.baseSourceRev = sourceRev;
      this.sealedDocumentRevision = documentRevision;
      this.dirty = this.documentRevision !== documentRevision;
      if (!this.dirty) this.entityPatchOverlay = {};
      await this.storage.withCurrent(sourceRev, (cas) => {
        assertPublication?.();
        if (expectedCasVersion !== undefined && cas !== expectedCasVersion) throw new DraftJournalConflict(false);
        return this.writeJournalFilesLocked(cas);
      }, true);
    });
  }

  async appendCheckpointRecord(record: CreatorCheckpointRecord): Promise<void> {
    if (record.projectId !== this.projectId) throw new Error("Checkpoint belongs to a different project");
    await this.serialize(() => this.storage.withCurrent(this.baseSourceRev, async (cas) => {
      if (!this.closed) this.lastCheckpointId = record.checkpointId;
      await appendCheckpointLocked(path.join(this.sessionDir, CHECKPOINTS_FILE), record,
        this.closed ? undefined : () => this.writeJournalFilesLocked(cas));
    }));
  }

  getEntityPatchOverlay(): Record<string, Record<string, EditPatchValue>> {
    return structuredClone(this.published.snapshot.entityPatchOverlay ?? {});
  }

  getConfigDraft(): GameConfig {
    return configForDocument(this.published.baseConfig, this.published.snapshot.documentView);
  }

  /**
   * Merges runtime-projected entities (from `stage-bridge`) into the document view
   * while preserving persisted draft overrides on top.
   */
  syncRuntimeEntities(
    entities: readonly RuntimeProjectedEntityInput[],
    projectSessionEpoch = this.projectSessionEpoch,
    runWrite?: (task: () => Promise<CreatorSessionSnapshot>) => Promise<CreatorSessionSnapshot>,
  ): Promise<CreatorSessionSnapshot> {
    return this.serialize(async () => {
      if (this.closed || projectSessionEpoch !== this.projectSessionEpoch) return this.getSnapshot();
      const task = () => this.syncRuntimeEntitiesLocked(entities, projectSessionEpoch);
      return runWrite ? runWrite(task) : task();
    });
  }

  private async syncRuntimeEntitiesLocked(
    entities: readonly RuntimeProjectedEntityInput[],
    projectSessionEpoch = this.projectSessionEpoch,
  ): Promise<CreatorSessionSnapshot> {
    if (this.closed || projectSessionEpoch !== this.projectSessionEpoch) {
      return this.getSnapshot();
    }
    const existingById = new Map(this.documentView.entities.map((e) => [e.entityId, e]));
    let changed = false;

    for (const raw of entities) {
      const entityId = raw.objectId.trim();
      if (!entityId) continue;
      const existing = existingById.get(entityId);
      const overlay = this.entityPatchOverlay[entityId] ?? {};
      const incomingProps = raw.props ?? {};
      const mergedProps: Record<string, EditPatchValue> = {
        ...(existing?.props ?? {}),
        ...incomingProps,
        ...overlay,
      };
      const incomingEditableProps = raw.editableProps
        ? raw.editableProps.map((spec) => ({
            ...spec,
            group: spec.group ?? (raw.kind === "camera" ? "camera" : "prop"),
            applyPolicy: spec.applyPolicy ?? "live",
            ...(spec.options ? { options: [...spec.options] } : {}),
            ...(spec.aliases ? { aliases: [...spec.aliases] } : {}),
          }))
        : existing?.editableProps ?? [];

      const binding = EditableEntityBindingSchema.parse({
        entityId,
        sceneId: raw.sceneId ?? existing?.sceneId ?? "main",
        label: raw.label || existing?.label || entityId,
        kind: raw.kind || existing?.kind || "prop",
        ...(raw.parentId ?? existing?.parentId ? { parentId: raw.parentId ?? existing?.parentId } : {}),
        tuningKeys: raw.tuningKeys?.length ? [...raw.tuningKeys] : existing?.tuningKeys ?? [],
        assetSlotId: raw.assetSlotId !== undefined ? raw.assetSlotId : (existing?.assetSlotId ?? null),
        editableProps: incomingEditableProps,
        props: mergedProps,
        ...(raw.aliases?.length
          ? { aliases: [...raw.aliases] }
          : existing?.aliases?.length
            ? { aliases: [...existing.aliases] }
            : {}),
      });
      if (canonicalJson(existing ?? null) !== canonicalJson(binding)) {
        existingById.set(entityId, binding);
        changed = true;
      }
    }

    if (changed) {
      const mergedEntities = [...existingById.values()];
      const cameraEntityId =
        this.documentView.cameraEntityId ??
        mergedEntities.find((e) => e.kind === "camera")?.entityId;
      this.documentView = EditableDocumentViewSchema.parse({
        ...this.documentView,
        entities: mergedEntities,
        ...(cameraEntityId ? { cameraEntityId } : {}),
        updatedAt: new Date().toISOString(),
      });
      await this.persistAtomic();
      this.emitSnapshot();
    }
    return this.getSnapshot();
  }

  private reject(
    operationId: string,
    rejectionCode: EditCommandRejectionCode,
    reason: string,
    impactScope: EditImpactScope,
    applyPolicy: EditCommandApplyPolicy = "live",
  ): DispatchEditCommandResponse {
    const result = EditCommandResultSchema.parse({
      status: "rejected",
      operationId,
      rejectionCode,
      reason,
      impactScope,
      documentRevision: this.documentRevision,
      requiresBuild: false,
      applyPolicy,
    });
    return { result, snapshot: this.getSnapshot() };
  }

  private checkCurrentDraft(): Promise<void> {
    return this.storage.withCurrent(this.baseSourceRev, async () => {});
  }

  private conflictResult(operationId: string, error: unknown): DispatchEditCommandResponse {
    if (!(error instanceof DraftJournalConflict)) throw error;
    return this.reject(operationId, "REVISION_CONFLICT", error.message, "unknown");
  }

  dispatchEditCommand(rawCmd: EditCommandInput, isBaseCurrent?: () => boolean): Promise<DispatchEditCommandResponse> {
    return this.serialize(async () => {
      if (isBaseCurrent && !isBaseCurrent()) {
        return this.reject(rawCmd.operationId, "REVISION_CONFLICT", "Stage version changed", "unknown");
      }
      return this.dispatchEditCommandLocked(rawCmd);
    })
      .catch((error) => this.conflictResult(rawCmd.operationId, error));
  }

  /**
   * Authenticated asset-slot adoption command path: verifies the target `assetId`/`contentHash`
   * against the project's `MediaJobJournal` or verified asset intake registry before updating
   * `documentView.assetSlots`, records a real reversible entry in `undoStack`, and persists atomically.
   * Raw unverified `dispatchEditCommand({ target: { kind: "asset_slot" } })` remains strictly rejected!
   */
  dispatchVerifiedAssetAdoption(
    rawCmd: VerifiedAssetAdoptionCommandInput,
  ): Promise<DispatchEditCommandResponse> {
    return this.serialize(() => {
      if (this.promotingAsset) throw new Error("Another asset promotion is pending");
      return this.dispatchVerifiedAssetAdoptionLocked(rawCmd);
    }).catch((error) => this.conflictResult(rawCmd.operationId, error));
  }

  /** Verify an adoption against an isolated history. A failed turn has nothing
   * to undo, even if another edit has since won the document revision. */
  prepareAssetEdit(verifier = this.assetAdoptionVerifier) {
    return this.serialize(async () => {
      if (this.closed) throw new Error("CreatorSession cannot prepare an asset edit");
      if (this.promotingAsset) throw new Error("Another asset promotion is pending");
      const before = this.captureState();
      const draft = new CreatorSession({
        ...before, openOptions: this.openOptions, storage: this.storage,
        ...(this.readCheckpointManifest ? { readCheckpointManifest: this.readCheckpointManifest } : {}),
        workspaceDir: this.workspaceDir, projectId: this.projectId,
        ...(this.projectSessionId ? { projectSessionId: this.projectSessionId } : {}),
        projectSessionEpoch: this.projectSessionEpoch, syncWorkspaceConfig: false,
        baseDocument: this.baseDocument, processedOpResults: [...before.processed],
        processedOpFingerprints: [...before.fingerprints],
        ...(verifier ? { assetAdoptionVerifier: verifier } : {}),
      });
      let reserved = false;
      const check = () => {
        if (this.closed || this.documentRevision !== before.documentRevision ||
            this.baseSourceRev !== before.baseSourceRev || (this.promotingAsset && !reserved)) {
          throw new Error("CreatorSession changed while preparing asset adoption");
        }
      };
      const publish = () => {
        check();
        // Preserve live stage ACKs received while the build was running.
        this.restoreState({ ...draft.captureState(), activeRuntimeRevision: this.activeRuntimeRevision,
          lastStageAckRevision: this.lastStageAckRevision, pendingLiveTuning: new Set(this.pendingLiveTuning) });
      };
      return {
        dispatch: (command: VerifiedAssetAdoptionCommandInput, audio?: AssetProvenance) =>
          draft.dispatchVerifiedAssetAdoptionLocked(command, true, audio),
        getAudioReceipts: () => draft.getAudioReceipts(),
        publishDraft: (
          validate: () => void,
          publishFiles?: (persist: () => Promise<void>) => Promise<void>,
        ) => this.serialize(async () => {
          validate();
          check();
          const persist = async () => {
            validate();
            publish();
            await this.persistAtomic();
          };
          // Cached results and no-op adoptions must not relabel an existing
          // binding. Keep the file transaction inside the session write fence.
          if (publishFiles && draft.documentRevision !== before.documentRevision) await publishFiles(persist);
          else await persist();
          this.emitSnapshot();
        }),
        // Called inside captureForPromotion. Host writes already fence regular
        // editor commands. Fence other verified adoptions until the turn settles.
        reserve: () => {
          check();
          reserved = this.promotingAsset = true;
        },
        onSqlCommitted: publish,
        release: () => {
          if (reserved) reserved = this.promotingAsset = false;
        },
      };
    });
  }

  /** Verify and update both slots and the descriptor in a single durable history entry. */
  dispatchVerifiedUiSkinAdoption(
    edit: VerifiedUiSkinEdit,
    startPromotion?: (snapshot: CreatorSessionSnapshot) => Promise<{ turn: Promise<TurnExecutionResult> }>,
  ): Promise<DispatchEditCommandResponse & { promotion?: Promise<TurnExecutionResult> }> {
    return this.serialize(async () => {
      const { operationId, projectSessionEpoch, expectedDocumentRevision, signal } = edit;
      const reject = (code: EditCommandRejectionCode, reason: string) => this.reject(operationId, code, reason, "asset_slot");
      if (this.closed) return reject("SESSION_CLOSED", "CreatorSession is closed");
      if (projectSessionEpoch !== this.projectSessionEpoch || expectedDocumentRevision !== this.documentRevision) {
        return reject("REVISION_CONFLICT", "The CreatorSession draft changed before UI skin adoption");
      }
      if (startPromotion && this.dirty) {
        return reject("REVISION_CONFLICT", "请先保存当前创作草稿，再采用 UI 皮肤到版本");
      }
      const descriptorPath = UiSkinDescriptorPathSchema.parse(edit.descriptorPath);
      const descriptorHash = UiSkinSha256Schema.parse(edit.descriptorHash);
      const verifier = this.assetAdoptionVerifier;
      if (!verifier || edit.emblem.slotId === edit.frame.slotId) {
        return reject("UNDECLARED_TARGET", "UI skin adoption requires two distinct verified slots");
      }
      for (const asset of [edit.emblem, edit.frame]) {
        const slot = this.documentView.assetSlots.find((entry) => entry.slotId === asset.slotId);
        if (!slot) return reject("UNDECLARED_TARGET", `Unknown asset slot "${asset.slotId}"`);
        const verified = await verifier({
          ...asset,
          adoptedPath: UiSkinPngPathSchema.parse(asset.adoptedPath),
          contentHash: UiSkinSha256Schema.parse(asset.contentHash),
          projectId: this.projectId,
          slotKind: slot.kind,
          verificationSource: "asset_service_intake",
        });
        if (!verified.verified) return reject("INVALID_PATCH_VALUE", verified.reason ?? "Skin asset verification failed");
      }
      const descriptor = await verifier.verifyReference(descriptorPath, descriptorHash);
      signal.throwIfAborted();
      if (this.closed) return reject("SESSION_CLOSED", "CreatorSession closed during UI skin verification");
      if (!descriptor.verified) return reject("INVALID_PATCH_VALUE", descriptor.reason ?? "Skin descriptor verification failed");

      const beforePromotion = startPromotion ? this.captureState() : undefined;
      const command = EditCommandSchema.parse({
        operationId,
        projectSessionEpoch,
        expectedDocumentRevision,
        target: { kind: "ui_skin", emblemSlotId: edit.emblem.slotId, frameSlotId: edit.frame.slotId, descriptorPath },
        patch: {
          emblemPath: edit.emblem.adoptedPath,
          emblemHash: edit.emblem.contentHash,
          framePath: edit.frame.adoptedPath,
          frameHash: edit.frame.contentHash,
          descriptorHash,
        },
        source: "inspector",
        label: "采用 2 资产 UI 皮肤",
      });
      const outcome = await this.applyValidatedCommand(command, {
        recordHistory: true,
        startMs: performance.now(),
        allowVerifiedAssetSlot: true,
        ...(startPromotion ? { deferPersistence: true } : {}),
        previousUiSkinDescriptorHash: edit.previousDescriptorHash,
        unmaterializedUiSkinSlots: edit.unmaterializedSlots,
      });
      if (!startPromotion || !beforePromotion || outcome.result.status !== "accepted") return outcome;

      const { started } = await this.storage.withCurrent(this.baseSourceRev, async () => ({ started: startPromotion(outcome.snapshot) }));
      const { turn } = await started;
      const restoreIfUnchanged = () => this.serialize(async () => {
        // Host writes fence the draft during promotion. Never undo edits from a newer session.
        if (!this.closed && this.documentRevision === outcome.snapshot.documentRevision) {
          this.restoreState(beforePromotion);
        }
      });
      const promotion = turn.then(async (result) => {
        if (!result.committed) await restoreIfUnchanged();
        return result;
      }, async (error: unknown) => {
        await restoreIfUnchanged();
        throw error;
      });
      return { ...outcome, promotion };
    }).catch((error) => this.conflictResult(edit.operationId, error));
  }

  private async dispatchVerifiedAssetAdoptionLocked(
    rawCmd: VerifiedAssetAdoptionCommandInput,
    deferPersistence = false,
    audio?: AssetProvenance,
  ): Promise<DispatchEditCommandResponse> {
    const startMs = performance.now();
    const parsed = VerifiedAssetAdoptionCommandSchema.safeParse(rawCmd);
    if (!parsed.success) {
      const fallbackOpId =
        rawCmd && typeof rawCmd === "object" && typeof (rawCmd as { operationId?: unknown }).operationId === "string"
          ? ((rawCmd as { operationId: string }).operationId.trim() || "invalid-adoption-op")
          : "invalid-adoption-op";
      return this.reject(
        fallbackOpId,
        "INVALID_PATCH_VALUE",
        parsed.error.issues.map((i) => i.message).join("; "),
        "asset_slot",
      );
    }
    const cmd = parsed.data;
    if (this.closed) {
      return this.reject(cmd.operationId, "SESSION_CLOSED", "CreatorSession is closed", "asset_slot", cmd.applyPolicy);
    }
    if (cmd.projectSessionEpoch !== this.projectSessionEpoch) {
      return this.reject(
        cmd.operationId,
        "STALE_EPOCH",
        `Stale projectSessionEpoch=${cmd.projectSessionEpoch}; active epoch is ${this.projectSessionEpoch}`,
        "asset_slot",
        cmd.applyPolicy,
      );
    }

    let safePath: string;
    try {
      safePath = assertSafeRelativePosixPath(cmd.adoptedPath);
      if (!safePath.startsWith("assets/")) throw new Error("Asset slot destinations must be under assets/");
    } catch (err) {
      return this.reject(
        cmd.operationId,
        "INVALID_PATCH_VALUE",
        err instanceof Error ? err.message : "Invalid adoptedPath",
        "asset_slot",
        cmd.applyPolicy,
      );
    }

    const normalizedHash = cmd.contentHash.toLowerCase();
    const syntheticCmd: EditCommand = EditCommandSchema.parse({
      operationId: cmd.operationId,
      projectSessionEpoch: cmd.projectSessionEpoch,
      expectedDocumentRevision: cmd.expectedDocumentRevision,
      target: {
        kind: "asset_slot",
        slotId: cmd.slotId,
        ...(cmd.entityId ? { entityId: cmd.entityId } : {}),
      },
      patch: {
        adoptedPath: safePath,
        adoptedHash: normalizedHash,
      },
      applyPolicy: cmd.applyPolicy,
      source: cmd.source,
      ...(cmd.label ? { label: cmd.label } : {}),
    });

    const existing = this.processedOpResults.get(cmd.operationId);
    if (existing) {
      if (this.processedOpFingerprints.get(cmd.operationId) !== this.commandFingerprint(syntheticCmd, audio)) {
        return this.reject(
          cmd.operationId,
          "INVALID_PATCH_VALUE",
          "operationId was already used for a different command",
          "asset_slot",
          cmd.applyPolicy,
        );
      }
      await this.checkCurrentDraft();
      return { result: existing, snapshot: this.getSnapshot() };
    }

    if (cmd.expectedDocumentRevision !== this.documentRevision) {
      return this.reject(
        cmd.operationId,
        "REVISION_CONFLICT",
        `Expected documentRevision=${cmd.expectedDocumentRevision}, actual=${this.documentRevision}`,
        "asset_slot",
        cmd.applyPolicy,
      );
    }

    const slot = this.documentView.assetSlots.find((s) => s.slotId === cmd.slotId);
    if (!slot) {
      return this.reject(
        cmd.operationId,
        "UNDECLARED_TARGET",
        `Unknown asset slot "${cmd.slotId}"`,
        "asset_slot",
        cmd.applyPolicy,
      );
    }
    if (cmd.entityId && !this.documentView.entities.some((entity) => entity.entityId === cmd.entityId && entity.assetSlotId === cmd.slotId)) {
      return this.reject(cmd.operationId, "UNDECLARED_TARGET", "Entity is not bound to the requested asset slot", "asset_slot", cmd.applyPolicy);
    }

    if (!this.assetAdoptionVerifier) {
      return this.reject(
        cmd.operationId,
        "UNDECLARED_TARGET",
        "Verified asset adoption requires a configured MediaJobJournal or asset intake verifier",
        "asset_slot",
        cmd.applyPolicy,
      );
    }

    const verification = await this.assetAdoptionVerifier({
      projectId: this.projectId,
      slotId: cmd.slotId,
      slotKind: slot.kind,
      assetId: cmd.assetId,
      adoptedPath: safePath,
      contentHash: normalizedHash,
      verificationSource: cmd.verificationSource,
    });
    if (this.closed) return this.reject(cmd.operationId, "SESSION_CLOSED", "CreatorSession closed during asset verification", "asset_slot", cmd.applyPolicy);
    if (!verification.verified) {
      return this.reject(
        cmd.operationId,
        "INVALID_PATCH_VALUE",
        verification.reason ?? "Asset adoption failed provenance/content verification",
        "asset_slot",
        cmd.applyPolicy,
      );
    }

    return this.applyValidatedCommand(syntheticCmd, {
      recordHistory: true,
      deferPersistence,
      startMs,
      allowVerifiedAssetSlot: true,
      ...(audio && slot.kind === "audio" ? { audio: {
        slotId: slot.slotId, adoptedHash: normalizedHash, adoptedPath: safePath, provenance: audio,
      } } : {}),
    });
  }

  dispatchEditCommandsAtomically(
    commands: readonly EditCommandInput[],
    opts?: { readonly postCommitHandoff?: CreatorSessionPostCommitHandoff | null },
  ): Promise<void> {
    return this.serialize(async () => {
      for (const command of commands) {
        const expectedNext = this.documentRevision + 1;
        const { result } = await this.dispatchEditCommandLocked(command, true);
        if (result.status !== "accepted" || this.documentRevision !== expectedNext) {
          throw new Error(`Edit "${command.operationId}" rejected: ${result.reason ?? "command was already applied"}`);
        }
      }
      if (opts && "postCommitHandoff" in opts) {
        this.postCommitHandoff = opts.postCommitHandoff
          ? CreatorSessionPostCommitHandoffSchema.parse(opts.postCommitHandoff)
          : null;
      }
      await this.persistAtomic();
      this.emitSnapshot();
    });
  }

  private async dispatchEditCommandLocked(rawCmd: EditCommandInput, deferPersistence = false): Promise<DispatchEditCommandResponse> {
    const startMs = performance.now();
    const parsed = EditCommandSchema.safeParse(rawCmd);
    if (!parsed.success) {
      const fallbackOpId =
        rawCmd && typeof rawCmd === "object" && typeof (rawCmd as { operationId?: unknown }).operationId === "string"
          ? ((rawCmd as { operationId: string }).operationId.trim() || "invalid-op")
          : "invalid-op";
      return this.reject(
        fallbackOpId,
        "INVALID_PATCH_VALUE",
        parsed.error.issues.map((i) => i.message).join("; "),
        "unknown",
      );
    }

    const cmd = parsed.data;
    const scope = impactScopeForTarget(cmd.target);

    if (this.closed) {
      return this.reject(cmd.operationId, "SESSION_CLOSED", "CreatorSession is closed", scope, cmd.applyPolicy);
    }
    if (cmd.projectSessionEpoch !== this.projectSessionEpoch) {
      return this.reject(
        cmd.operationId,
        "STALE_EPOCH",
        `Stale projectSessionEpoch=${cmd.projectSessionEpoch}; active epoch is ${this.projectSessionEpoch}`,
        scope,
        cmd.applyPolicy,
      );
    }

    if (cmd.target.kind === "asset_slot" || cmd.target.kind === "ui_skin") {
      return this.reject(cmd.operationId, "UNDECLARED_TARGET",
        "Asset slots require verified asset adoption; raw path/hash patches are unsupported", scope, cmd.applyPolicy);
    }
    const existing = this.processedOpResults.get(cmd.operationId);
    if (existing) {
      if (this.processedOpFingerprints.get(cmd.operationId) !== this.commandFingerprint(cmd)) {
        return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", "operationId was already used for a different command", scope, cmd.applyPolicy);
      }
      await this.checkCurrentDraft();
      return { result: existing, snapshot: this.getSnapshot() };
    }

    if (cmd.expectedDocumentRevision !== this.documentRevision) {
      return this.reject(
        cmd.operationId,
        "REVISION_CONFLICT",
        `Expected documentRevision=${cmd.expectedDocumentRevision}, actual=${this.documentRevision}`,
        scope,
        cmd.applyPolicy,
      );
    }

    return this.applyValidatedCommand(cmd, { recordHistory: true, startMs, deferPersistence });
  }

  private commandFingerprint(cmd: EditCommand, audio?: AssetProvenance): string {
    return canonicalJson({ target: cmd.target, patch: cmd.patch, applyPolicy: cmd.applyPolicy, ...(audio ? { audio } : {}) });
  }

  private async applyValidatedCommand(
    cmd: EditCommand,
    opts: {
      recordHistory: boolean;
      startMs: number;
      deferPersistence?: boolean;
      allowVerifiedAssetSlot?: boolean;
      audio?: AudioReceipt | undefined;
      previousUiSkinDescriptorHash?: string | null;
      unmaterializedUiSkinSlots?: readonly string[];
    },
  ): Promise<DispatchEditCommandResponse> {
    const scope = impactScopeForTarget(cmd.target);
    const normalizedPatch: EditPatchRecord = {};
    const inversePatch: EditPatchRecord = {};
    let effectivePolicy: EditCommandApplyPolicy = cmd.applyPolicy;

    const nextValues = { ...this.documentView.values };
    const nextEntities = this.documentView.entities.map((e) => ({
      ...e,
      props: { ...e.props },
    }));
    const nextSlots = this.documentView.assetSlots.map((s) => ({ ...s }));
    let audioBefore: AudioReceipt | undefined;
    let audioAfter: AudioReceipt | undefined;
    let nextUiSkinDescriptors = this.documentView.uiSkinDescriptors;
    const nextOverlay = structuredClone(this.entityPatchOverlay);
    let nextArtRecipeId = this.documentView.artRecipeId;

    if (cmd.target.kind === "param") {
      const specByKey = new Map(this.documentView.specs.map((s) => [s.key, s]));
      for (const [key, rawVal] of Object.entries(cmd.patch)) {
        if (cmd.target.key && key !== cmd.target.key) {
          return this.reject(
            cmd.operationId,
            "UNDECLARED_PROP",
            `Patch key "${key}" does not match targeted parameter "${cmd.target.key}"`,
            "unknown",
            cmd.applyPolicy,
          );
        }
        if (key === "artRecipeId") {
          const parsedRecipe = ArtRecipeFamilyIdSchema.safeParse(rawVal);
          if (!parsedRecipe.success) {
            return this.reject(
              cmd.operationId,
              "INVALID_PATCH_VALUE",
              `Unknown ArtRecipe family "${String(rawVal)}"`,
              scope,
              cmd.applyPolicy,
            );
          }
          const prevRecipeId = nextArtRecipeId ?? "sunlit-craft-ceramic";
          normalizedPatch.artRecipeId = parsedRecipe.data;
          inversePatch.artRecipeId = prevRecipeId;
          nextArtRecipeId = parsedRecipe.data;
          continue;
        }
        const spec = specByKey.get(key);
        if (!spec) {
          return this.reject(
            cmd.operationId,
            "UNDECLARED_PROP",
            `Undeclared tuning parameter "${key}"`,
            "unknown",
            cmd.applyPolicy,
          );
        }
        const sanitized = sanitizeParamAgainstSpec(spec, rawVal);
        if (!sanitized.ok) {
          return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", sanitized.reason, scope, cmd.applyPolicy);
        }
        const prevVal = nextValues[key] ?? spec.defaultValue;
        normalizedPatch[key] = sanitized.value;
        inversePatch[key] = prevVal;
        nextValues[key] = sanitized.value;

        // Keep any camera/entity mirrored prop synchronized when a tuning key changes.
        for (const ent of nextEntities) {
          if (ent.tuningKeys.includes(key) && ent.editableProps.some((p) => p.key === key)) {
            ent.props[key] = sanitized.value;
            nextOverlay[ent.entityId] = { ...(nextOverlay[ent.entityId] ?? {}), [key]: sanitized.value };
          }
        }
      }
    } else if (cmd.target.kind === "ui_skin") {
      const { descriptorPath, emblemSlotId, frameSlotId } = cmd.target;
      if (!opts.allowVerifiedAssetSlot || emblemSlotId === frameSlotId) {
        return this.reject(cmd.operationId, "UNDECLARED_TARGET", "UI skins require verified adoption", scope);
      }
      const descriptorHash = UiSkinSha256Schema.nullable().safeParse(cmd.patch.descriptorHash);
      if (!descriptorHash.success) {
        return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", "Invalid UI skin descriptor hash", scope);
      }
      for (const [role, slotId] of [["emblem", emblemSlotId], ["frame", frameSlotId]] as const) {
        const pathKey = `${role}Path`;
        const hashKey = `${role}Hash`;
        const slot = nextSlots.find((entry) => entry.slotId === slotId);
        const rawPath = cmd.patch[pathKey];
        const rawHash = cmd.patch[hashKey];
        if (!slot || typeof rawPath !== "string" || typeof rawHash !== "string") {
          return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", `Invalid UI skin ${role} binding`, scope);
        }
        const nextPath = assertSafeRelativePosixPath(rawPath.replace(/^\.\//, ""));
        const nextHash = rawHash.toLowerCase();
        if (!opts.recordHistory && !opts.unmaterializedUiSkinSlots?.includes(slotId)) {
          const verified = await this.assetAdoptionVerifier?.verifyReference(nextPath, UiSkinSha256Schema.parse(nextHash));
          if (this.closed || !verified?.verified) {
            return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", verified?.reason ?? "Skin asset cannot be restored", scope);
          }
        }
        normalizedPatch[pathKey] = rawPath;
        normalizedPatch[hashKey] = rawHash;
        inversePatch[pathKey] = slot.adoptedPath;
        inversePatch[hashKey] = slot.adoptedHash;
        slot.adoptedPath = rawPath;
        slot.adoptedHash = rawHash;
      }
      if (!opts.recordHistory && descriptorHash.data) {
        const verified = await this.assetAdoptionVerifier?.verifyReference(descriptorPath, descriptorHash.data);
        if (this.closed || !verified?.verified) {
          return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", verified?.reason ?? "Skin descriptor cannot be restored", scope);
        }
      }
      inversePatch.descriptorHash = nextUiSkinDescriptors && Object.hasOwn(nextUiSkinDescriptors, descriptorPath)
        ? nextUiSkinDescriptors[descriptorPath]!
        : opts.previousUiSkinDescriptorHash ?? null;
      normalizedPatch.descriptorHash = descriptorHash.data;
      nextUiSkinDescriptors = { ...nextUiSkinDescriptors, [descriptorPath]: descriptorHash.data };
    } else if (cmd.target.kind === "asset_slot") {
      if (!opts.allowVerifiedAssetSlot) {
        // Asset adoption must verify bytes, provenance and slot contracts through the verified adoption command path.
        return this.reject(cmd.operationId, "UNDECLARED_TARGET",
          "Asset slots require verified asset adoption; raw path/hash patches are unsupported", "asset_slot", cmd.applyPolicy);
      }
      const targetSlotId = cmd.target.slotId;
      const slotIdx = nextSlots.findIndex((s) => s.slotId === targetSlotId);
      if (slotIdx === -1) {
        return this.reject(
          cmd.operationId,
          "UNDECLARED_TARGET",
          `Unknown asset slot "${targetSlotId}"`,
          "asset_slot",
          cmd.applyPolicy,
        );
      }
      const nextPath = cmd.patch.adoptedPath;
      const nextHash = cmd.patch.adoptedHash;
      if (typeof nextPath !== "string" || typeof nextHash !== "string" || Object.keys(cmd.patch).length !== 2) {
        return this.reject(
          cmd.operationId,
          "INVALID_PATCH_VALUE",
          "Verified asset slot command requires adoptedPath and adoptedHash strings",
          "asset_slot",
          cmd.applyPolicy,
        );
      }
      if (!opts.recordHistory) {
        const reference = await this.assetAdoptionVerifier?.verifyReference(nextPath, nextHash);
        if (this.closed || !reference?.verified) {
          return this.reject(cmd.operationId, this.closed ? "SESSION_CLOSED" : "INVALID_PATCH_VALUE",
            reference?.reason ?? "Verified asset reference cannot be restored", "asset_slot", cmd.applyPolicy);
        }
      }
      const prevSlot = nextSlots[slotIdx]!;
      normalizedPatch.adoptedPath = nextPath;
      normalizedPatch.adoptedHash = nextHash;
      inversePatch.adoptedPath = prevSlot.adoptedPath;
      inversePatch.adoptedHash = prevSlot.adoptedHash;
      nextSlots[slotIdx] = {
        ...prevSlot,
        adoptedPath: nextPath,
        adoptedHash: nextHash,
      };
      audioBefore = audioReceiptFor(prevSlot, this.audioReceipts.get(prevSlot.slotId));
      audioAfter = audioReceiptFor(nextSlots[slotIdx]!, opts.audio);
    } else {
      // entity_prop | camera | material | transform
      const resolvedEntityId =
        cmd.target.kind === "camera"
          ? (cmd.target.entityId ?? cmd.target.cameraId ?? this.documentView.cameraEntityId ??
              nextEntities.find((e) => e.kind === "camera")?.entityId)
          : cmd.target.entityId;
      const entity = resolvedEntityId
        ? nextEntities.find((e) => e.entityId === resolvedEntityId)
        : undefined;
      if (!entity) {
        return this.reject(
          cmd.operationId,
          "UNDECLARED_TARGET",
          `Unknown entity target "${resolvedEntityId ?? "(none)"}"`,
          "unknown",
          cmd.applyPolicy,
        );
      }

      const propSpecByKey = new Map(entity.editableProps.map((p) => [p.key, p]));
      const paramSpecByKey = new Map(this.documentView.specs.map((s) => [s.key, s]));

      for (const [key, rawVal] of Object.entries(cmd.patch)) {
        const propSpec = propSpecByKey.get(key);
        if (propSpec) {
          const sanitized = sanitizePropAgainstSpec(propSpec, rawVal);
          if (!sanitized.ok) {
            return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", sanitized.reason, scope, cmd.applyPolicy);
          }
          const prevVal =
            Object.hasOwn(entity.props, key)
              ? entity.props[key]!
              : (propSpec.defaultValue ?? (propSpec.type === "boolean" ? false : propSpec.type === "number" ? (propSpec.min ?? 0) : ""));
          normalizedPatch[key] = sanitized.value;
          inversePatch[key] = prevVal;
          entity.props[key] = sanitized.value;
          nextOverlay[entity.entityId] = {
            ...(nextOverlay[entity.entityId] ?? {}),
            [key]: sanitized.value,
          };
          if (propSpec.applyPolicy === "next_restart") {
            effectivePolicy = "next_restart";
          }
          // Mirror into config values when the key is also a declared tuning spec.
          const mirroredParam = paramSpecByKey.get(key);
          if (mirroredParam && entity.tuningKeys.includes(key) && (typeof sanitized.value === "number" || typeof sanitized.value === "boolean")) {
            nextValues[key] = sanitized.value;
          }
          continue;
        }

        // Allow camera target to patch declared tuningKeys bound to the camera entity
        if (cmd.target.kind === "camera" && entity.tuningKeys.includes(key)) {
          const paramSpec = paramSpecByKey.get(key);
          if (paramSpec) {
            const sanitized = sanitizeParamAgainstSpec(paramSpec, rawVal);
            if (!sanitized.ok) {
              return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", sanitized.reason, scope, cmd.applyPolicy);
            }
            const prevVal = nextValues[key] ?? paramSpec.defaultValue;
            normalizedPatch[key] = sanitized.value;
            inversePatch[key] = prevVal;
            nextValues[key] = sanitized.value;
            entity.props[key] = sanitized.value;
            nextOverlay[entity.entityId] = {
              ...(nextOverlay[entity.entityId] ?? {}),
              [key]: sanitized.value,
            };
            continue;
          }
        }

        return this.reject(
          cmd.operationId,
          "UNDECLARED_PROP",
          `Property "${key}" is not declared on entity "${entity.entityId}"`,
          "unknown",
          cmd.applyPolicy,
        );
      }
    }

    // Check if any value actually changed
    let hasChange = !!audioAfter && (!audioBefore ||
      canonicalJson(audioBefore.provenance) !== canonicalJson(audioAfter.provenance));
    for (const [key, nextVal] of Object.entries(normalizedPatch)) {
      if (!Object.is(inversePatch[key], nextVal)) {
        hasChange = true;
        break;
      }
    }

    if (!hasChange) {
      const noOpInverse: EditCommand = EditCommandSchema.parse({
        operationId: `inv-${cmd.operationId}`,
        projectSessionEpoch: this.projectSessionEpoch,
        expectedDocumentRevision: this.documentRevision,
        target: cmd.target,
        patch: inversePatch,
        applyPolicy: effectivePolicy,
        source: "undo_redo",
        ...(cmd.label ? { label: cmd.label } : {}),
      });
      const result = EditCommandResultSchema.parse({
        status: "accepted",
        operationId: cmd.operationId,
        normalizedPatch,
        inverseCommand: noOpInverse,
        impactScope: scope,
        documentRevision: this.documentRevision,
        requiresBuild: false,
        applyPolicy: effectivePolicy,
        coalesced: true,
        persistedMs: Math.round((performance.now() - opts.startMs) * 100) / 100,
      });
      this.processedOpFingerprints.set(cmd.operationId, this.commandFingerprint(cmd, audioAfter?.provenance));
      this.processedOpResults.set(cmd.operationId, result);
      if (opts.recordHistory && !opts.deferPersistence) await this.persistAtomic();
      result.persistedMs = Math.round((performance.now() - opts.startMs) * 100) / 100;
      return { result, snapshot: opts.deferPersistence ? this.buildWorkingSnapshot() : this.getSnapshot() };
    }

    const paramBaseline = opts.recordHistory ? this.paramBaseline(cmd) : undefined;
    const skinUndoBaseline = cmd.target.kind === "ui_skin"
      ? { sourceRev: this.baseSourceRev, dirty: this.dirty }
      : undefined;
    const nextRevision = this.documentRevision + 1;
    if (cmd.target.kind === "param" && effectivePolicy === "live") {
      for (const key of Object.keys(normalizedPatch)) {
        if (Object.hasOwn(nextValues, key)) this.pendingLiveTuning.add(key);
      }
    }
    if (audioBefore) this.audioReceipts.delete(audioBefore.slotId);
    if (audioAfter) this.audioReceipts.set(audioAfter.slotId, audioAfter);
    this.documentRevision = nextRevision;
    this.dirty = true;
    this.entityPatchOverlay = nextOverlay;
    this.documentView = EditableDocumentViewSchema.parse({
      ...this.documentView,
      ...(nextArtRecipeId ? { artRecipeId: nextArtRecipeId } : {}),
      documentRevision: nextRevision,
      values: nextValues,
      entities: nextEntities,
      assetSlots: nextSlots,
      ...(nextUiSkinDescriptors ? { uiSkinDescriptors: nextUiSkinDescriptors } : {}),
      updatedAt: new Date().toISOString(),
    });

    const normalizedForward: EditCommand = EditCommandSchema.parse({
      ...cmd,
      patch: normalizedPatch,
      applyPolicy: effectivePolicy,
    });
    const inverseCommand: EditCommand = EditCommandSchema.parse({
      operationId: `inv-${cmd.operationId}`,
      projectSessionEpoch: this.projectSessionEpoch,
      expectedDocumentRevision: nextRevision,
      target: cmd.target,
      patch: inversePatch,
      applyPolicy: effectivePolicy,
      source: "undo_redo",
      ...(cmd.label ? { label: `Undo: ${cmd.label}` } : {}),
    });

    let coalesced = false;
    if (opts.recordHistory) {
      const targetKey = targetIdentityKey(cmd.target);
      const top = this.undoStack.at(-1);
      if (
        cmd.coalesceKey &&
        top &&
        top.inverseCommand.expectedDocumentRevision > this.sealedDocumentRevision &&
        paramBaseline?.dirty !== false &&
        top.coalesceKey === cmd.coalesceKey &&
        top.targetKey === targetKey
      ) {
        // Coalesce rapid drags into 1 undo step: keep original pre-drag inverse patch for touched keys!
        const mergedInversePatch: EditPatchRecord = { ...inversePatch, ...top.inverseCommand.patch };
        const mergedForwardPatch: EditPatchRecord = { ...top.forwardCommand.patch, ...normalizedPatch };
        this.undoStack[this.undoStack.length - 1] = {
          coalesceKey: cmd.coalesceKey,
          targetKey,
          ...(top.paramBaseline ? { paramBaseline: top.paramBaseline } : {}),
          forwardCommand: EditCommandSchema.parse({
            ...normalizedForward,
            patch: mergedForwardPatch,
          }),
          inverseCommand: EditCommandSchema.parse({
            ...top.inverseCommand,
            expectedDocumentRevision: nextRevision,
            patch: mergedInversePatch,
          }),
        };
        coalesced = true;
      } else {
        this.undoStack.push({
          ...(cmd.coalesceKey ? { coalesceKey: cmd.coalesceKey } : {}),
          targetKey,
          forwardCommand: normalizedForward,
          inverseCommand,
          ...(opts.allowVerifiedAssetSlot ? { verifiedAssetAdoption: true } : {}),
          ...(audioBefore ? { audioBefore } : {}),
          ...(audioAfter ? { audioAfter } : {}),
          ...(opts.unmaterializedUiSkinSlots?.length ? { unmaterializedUiSkinSlots: opts.unmaterializedUiSkinSlots } : {}),
          ...(skinUndoBaseline ? { skinUndoBaseline } : {}),
          ...(paramBaseline ? { paramBaseline } : {}),
        });
        if (this.undoStack.length > MAX_UNDO_ENTRIES) {
          this.undoStack.splice(0, this.undoStack.length - MAX_UNDO_ENTRIES);
        }
      }
      this.redoStack = [];
    }

    const persistedMs = Math.round((performance.now() - opts.startMs) * 100) / 100;

    const result = EditCommandResultSchema.parse({
      status: "accepted",
      operationId: cmd.operationId,
      normalizedPatch,
      inverseCommand,
      impactScope: scope,
      documentRevision: nextRevision,
      requiresBuild: false,
      applyPolicy: effectivePolicy,
      ...(coalesced ? { coalesced: true } : {}),
      persistedMs,
    });
    this.processedOpFingerprints.set(cmd.operationId, this.commandFingerprint(cmd, audioAfter?.provenance));
    this.processedOpResults.set(cmd.operationId, result);
    if (opts.recordHistory && !opts.deferPersistence) {
      await this.persistAtomic();
      result.persistedMs = Math.round((performance.now() - opts.startMs) * 100) / 100;
      this.emitSnapshot();
    }
    return { result, snapshot: opts.deferPersistence ? this.buildWorkingSnapshot() : this.getSnapshot() };
  }

  hasUnsealedEdits(): boolean {
    // Older draft-only checkpoints could clear dirty while leaving a live edit.
    const snap = this.getSnapshot();
    return snap.dirty || !!snap.entityPatchOverlay || this.differsFromBase(snap.documentView);
  }

  private differsFromBase(view: EditableDocumentView): boolean {
    return canonicalJson(view.values) !== canonicalJson(this.baseConfig.values) ||
      view.artRecipeId !== this.baseDocument.artRecipeId ||
      canonicalJson(view.assetSlots) !== canonicalJson(this.baseDocument.assetSlots) ||
      canonicalJson(view.uiSkinDescriptors ?? null) !== canonicalJson(this.baseDocument.uiSkinDescriptors ?? null);
  }

  private paramBaseline(cmd: EditCommand) {
    if (cmd.target.kind !== "param") return;
    return { sourceRev: this.baseSourceRev, sealedRevision: this.sealedDocumentRevision, dirty: this.dirty };
  }

  // Each stack stores the state to return to. A save may keep the same source
  // hash, and a redo can itself return to the saved side of an edit.
  private reverseParamStep(entry: UndoStackEntry, before: UndoStackEntry["paramBaseline"]): UndoStackEntry {
    if (!before) return entry;
    const baseline = entry.paramBaseline;
    if (baseline?.sourceRev === this.baseSourceRev && baseline.sealedRevision === this.sealedDocumentRevision) {
      // Applying the inverse also writes mirrored tuning props. Drop only
      // mirrors restored to their base value, leaving other overrides intact.
      for (const entity of this.documentView.entities) {
        const overlay = this.entityPatchOverlay[entity.entityId];
        if (!overlay) continue;
        for (const key of entity.tuningKeys) {
          if (Object.hasOwn(entry.forwardCommand.patch, key) && entity.editableProps.some(prop => prop.key === key) &&
              Object.is(overlay[key], this.baseConfig.values[key])) {
            delete overlay[key];
          }
        }
        if (!Object.keys(overlay).length) delete this.entityPatchOverlay[entity.entityId];
      }
      this.dirty = baseline.dirty || Object.keys(this.entityPatchOverlay).length > 0 || this.differsFromBase(this.documentView);
    }
    return { ...entry, paramBaseline: before };
  }

  restoreCheckpoint(req: RestoreCreatorCheckpointRequest, load: () => Promise<CheckpointEdit[]>): Promise<CreatorSessionSnapshot> {
    return this.serialize(() => this.storage.withCurrent(this.baseSourceRev, async cas => {
      if (this.closed || this.syncWorkspaceConfig || this.postCommitHandoff?.status === "reopen_failed" ||
          req.projectId !== this.projectId || req.projectSessionId !== this.projectSessionId ||
          req.projectSessionEpoch !== this.projectSessionEpoch || req.expectedDraft.documentRevision !== this.documentRevision ||
          req.expectedDraft.casVersion !== cas) throw new Error("Checkpoint draft changed");
      if (this.hasUnsealedEdits()) throw new Error("Unsaved edits must be saved or discarded before restoring");
      const edits = await load();
      const [first, ...additional] = await this.applyCheckpointEdits(edits);
      if (!first || this.closed) throw new Error("Checkpoint draft changed");
      this.undoStack.push({ ...first, checkpoint: { checkpointId: req.checkpointId, baseSourceRev: this.baseSourceRev, additional } });
      if (this.undoStack.length > MAX_UNDO_ENTRIES) this.undoStack.shift();
      this.redoStack = [];
      await this.writeJournalFilesLocked(cas);
      this.emitSnapshot();
      return this.getSnapshot();
    }));
  }

  // Use the normal validators and inverses, but publish the entire group only once.
  private async applyCheckpointEdits(edits: CheckpointEdit[]) {
    const steps: CreatorSessionDraftStep[] = [];
    for (const { target, patch } of edits) {
      const forwardCommand = EditCommandSchema.parse({ target, patch, operationId: `snapshot-${randomUUID()}`,
        source: "undo_redo", projectSessionEpoch: this.projectSessionEpoch, expectedDocumentRevision: this.documentRevision });
      const { result } = await this.applyValidatedCommand(forwardCommand, { recordHistory: false, startMs: performance.now() });
      if (result.status !== "accepted" || !result.inverseCommand || !result.normalizedPatch ||
          canonicalJson(result.normalizedPatch) !== canonicalJson(patch)) {
        throw new Error("Incompatible checkpoint edit");
      }
      steps.push({ forwardCommand, inverseCommand: result.inverseCommand, targetKey: targetIdentityKey(target) });
    }
    return steps;
  }

  private async moveCheckpoint(entry: UndoStackEntry, undo: boolean, operationId: string): Promise<DispatchEditCommandResponse> {
    const group = entry.checkpoint!;
    const steps = [entry, ...group.additional];
    await this.applyCheckpointEdits(undo ? steps.reverse().map(step => step.inverseCommand) : steps.map(step => step.forwardCommand));
    if (undo && group.baseSourceRev === this.baseSourceRev) {
      this.entityPatchOverlay = {};
      this.dirty = false;
    }
    (undo ? this.redoStack : this.undoStack).push(entry);
    await this.persistAtomic();
    this.emitSnapshot();
    return { snapshot: this.getSnapshot(), result: EditCommandResultSchema.parse({
      status: "accepted", operationId, impactScope: "unknown", documentRevision: this.documentRevision,
      requiresBuild: false, applyPolicy: "live",
    }) };
  }

  undo(projectSessionEpoch = this.projectSessionEpoch, expectedOperationId?: string): Promise<DispatchEditCommandResponse & { appliedCommand?: EditCommand }> {
    return this.serialize(() => this.undoLocked(projectSessionEpoch, expectedOperationId))
      .catch((error) => this.conflictResult(expectedOperationId ?? "undo", error));
  }

  discardDraft(projectSessionEpoch: number, documentRevision: number): Promise<DispatchEditCommandResponse> {
    return this.serialize(async () => {
      const startMs = performance.now();
      const operationId = `discard-draft-${randomUUID().slice(0, 8)}`;
      if (this.closed || projectSessionEpoch !== this.projectSessionEpoch || documentRevision !== this.documentRevision) {
        return this.reject(operationId, "STALE_EPOCH", "The draft changed before it could be discarded", "unknown");
      }

      this.documentRevision++;
      this.documentView = { ...cloneDocumentView(this.baseDocument), documentRevision: this.documentRevision, updatedAt: new Date().toISOString() };
      this.dirty = false;
      this.entityPatchOverlay = {};
      this.postCommitHandoff = null;
      this.undoStack = [];
      this.redoStack = [];
      this.activeRuntimeRevision = 0;
      this.lastStageAckRevision = 0;
      this.pendingLiveTuning.clear();
      this.processedOpResults.clear();
      this.processedOpFingerprints.clear();
      await this.persistAtomic();
      this.emitSnapshot();
      return {
        result: EditCommandResultSchema.parse({
          status: "accepted", operationId, impactScope: "unknown", documentRevision: this.documentRevision,
          requiresBuild: false, applyPolicy: "live", persistedMs: Math.round(performance.now() - startMs),
        }),
        snapshot: this.getSnapshot(),
      };
    }).catch((error) => this.conflictResult("discard-draft", error));
  }

  private async historyAudio(entry: UndoStackEntry, forward: boolean): Promise<AudioReceipt | undefined> {
    const command = forward ? entry.forwardCommand : entry.inverseCommand;
    const target = command.target;
    if (!entry.verifiedAssetAdoption || target.kind !== "asset_slot") return;
    const slot = this.documentView.assetSlots.find(s => s.slotId === target.slotId);
    const { adoptedPath, adoptedHash } = command.patch;
    if (slot?.kind !== "audio" || typeof adoptedPath !== "string" || typeof adoptedHash !== "string") return;
    const binding = { ...slot, adoptedPath, adoptedHash };
    return recoverAudioReceipt(binding, forward ? entry : latestAdoption(this.undoStack, slot.slotId),
      forward ? undefined : entry, this.projectId, this.sessionDir, this.readCheckpointManifest);
  }

  private async undoLocked(
    projectSessionEpoch = this.projectSessionEpoch,
    expectedOperationId?: string,
  ): Promise<DispatchEditCommandResponse & { appliedCommand?: EditCommand }> {
    const startMs = performance.now();
    const opId = `undo-${randomUUID().slice(0, 8)}`;
    if (this.closed) {
      return this.reject(opId, "SESSION_CLOSED", "CreatorSession is closed", "unknown");
    }
    if (projectSessionEpoch !== this.projectSessionEpoch) {
      return this.reject(
        opId,
        "STALE_EPOCH",
        `Stale projectSessionEpoch=${projectSessionEpoch}; active epoch is ${this.projectSessionEpoch}`,
        "unknown",
      );
    }
    if (expectedOperationId !== undefined && this.undoStack.at(-1)?.forwardCommand.operationId !== expectedOperationId) {
      return this.reject(opId, "REVISION_CONFLICT", "The asset preview is no longer the latest edit", "asset_slot");
    }
    const entry = this.undoStack.pop();
    if (!entry) {
      return this.reject(opId, "NO_OP", "Nothing to undo", "unknown");
    }
    if (entry.checkpoint) return this.moveCheckpoint(entry, true, opId);
    const before = this.paramBaseline(entry.forwardCommand);
    const commandToRun: EditCommand = EditCommandSchema.parse({
      ...entry.inverseCommand,
      operationId: opId,
      projectSessionEpoch: this.projectSessionEpoch,
      expectedDocumentRevision: this.documentRevision,
      source: "undo_redo",
    });
    const outcome = await this.applyValidatedCommand(commandToRun, {
      recordHistory: false,
      startMs,
      ...(entry.verifiedAssetAdoption ? { allowVerifiedAssetSlot: true } : {}),
      audio: await this.historyAudio(entry, false),
      ...(entry.unmaterializedUiSkinSlots ? { unmaterializedUiSkinSlots: entry.unmaterializedUiSkinSlots } : {}),
    });
    if (outcome.result.status !== "accepted") {
      this.undoStack.push(entry);
      return { ...outcome, snapshot: this.getSnapshot() };
    }
    this.redoStack.push(this.reverseParamStep(entry, before));
    if (entry.skinUndoBaseline?.sourceRev === this.baseSourceRev) this.dirty = entry.skinUndoBaseline.dirty;
    await this.persistAtomic();
    this.emitSnapshot();
    return {
      result: outcome.result,
      snapshot: this.getSnapshot(),
      appliedCommand: commandToRun,
    };
  }

  redo(projectSessionEpoch = this.projectSessionEpoch): Promise<DispatchEditCommandResponse & { appliedCommand?: EditCommand }> {
    return this.serialize(() => this.redoLocked(projectSessionEpoch))
      .catch((error) => this.conflictResult("redo", error));
  }

  private async redoLocked(
    projectSessionEpoch = this.projectSessionEpoch,
  ): Promise<DispatchEditCommandResponse & { appliedCommand?: EditCommand }> {
    const startMs = performance.now();
    const opId = `redo-${randomUUID().slice(0, 8)}`;
    if (this.closed) {
      return this.reject(opId, "SESSION_CLOSED", "CreatorSession is closed", "unknown");
    }
    if (projectSessionEpoch !== this.projectSessionEpoch) {
      return this.reject(
        opId,
        "STALE_EPOCH",
        `Stale projectSessionEpoch=${projectSessionEpoch}; active epoch is ${this.projectSessionEpoch}`,
        "unknown",
      );
    }
    const entry = this.redoStack.pop();
    if (!entry) {
      return this.reject(opId, "NO_OP", "Nothing to redo", "unknown");
    }
    if (entry.checkpoint) return this.moveCheckpoint(entry, false, opId);
    const before = this.paramBaseline(entry.forwardCommand);
    const commandToRun: EditCommand = EditCommandSchema.parse({
      ...entry.forwardCommand,
      operationId: opId,
      projectSessionEpoch: this.projectSessionEpoch,
      expectedDocumentRevision: this.documentRevision,
      source: "undo_redo",
    });
    const outcome = await this.applyValidatedCommand(commandToRun, {
      recordHistory: false,
      startMs,
      ...(entry.verifiedAssetAdoption ? { allowVerifiedAssetSlot: true } : {}),
      audio: await this.historyAudio(entry, true),
    });
    if (outcome.result.status !== "accepted") {
      this.redoStack.push(entry);
      return { ...outcome, snapshot: this.getSnapshot() };
    }
    this.undoStack.push({ ...this.reverseParamStep(entry, before), inverseCommand: outcome.result.inverseCommand ?? entry.inverseCommand });
    await this.persistAtomic();
    this.emitSnapshot();
    return {
      result: outcome.result,
      snapshot: this.getSnapshot(),
      appliedCommand: commandToRun,
    };
  }

  ackStageRevision(input: AckStageRevisionInput): Promise<AckStageRevisionResult> {
    return this.serialize(() => this.ackStageRevisionLocked(input)).catch((error) => {
      if (!(error instanceof DraftJournalConflict)) throw error;
      const { projectSessionEpoch: _epoch, ...fields } = input;
      return { accepted: false, reason: error.message, ack: StagePatchAckSchema.parse(fields), snapshot: this.getSnapshot() };
    });
  }

  private async ackStageRevisionLocked(input: AckStageRevisionInput): Promise<AckStageRevisionResult> {
    const ack = StagePatchAckSchema.parse({
      ok: input.ok,
      ...(input.operationId ? { operationId: input.operationId } : {}),
      appliedRevision: input.appliedRevision,
      ...(input.entityId ? { entityId: input.entityId } : {}),
      appliedProps: input.appliedProps ?? {},
      applyPolicy: input.applyPolicy ?? "live",
      ...(input.error ? { error: input.error } : {}),
    });

    if (this.closed) {
      return { accepted: false, reason: "SESSION_CLOSED", ack, snapshot: this.getSnapshot() };
    }
    if (input.projectSessionEpoch !== this.projectSessionEpoch) {
      return { accepted: false, reason: "STALE_EPOCH", ack, snapshot: this.getSnapshot() };
    }
    if (!ack.ok) {
      return {
        accepted: false,
        reason: ack.error ?? "STAGE_PATCH_REJECTED",
        ack,
        snapshot: this.getSnapshot(),
      };
    }
    if (ack.appliedRevision !== this.documentRevision) {
      return {
        accepted: false,
        reason: `Stage ACK revision ${ack.appliedRevision} does not match documentRevision ${this.documentRevision}`,
        ack,
        snapshot: this.getSnapshot(),
      };
    }
    const accepted = ack.operationId ? this.processedOpResults.get(ack.operationId) : undefined;
    const target = accepted?.inverseCommand?.target;
    const expectedEntity = target && target.kind !== "param" && target.kind !== "asset_slot" && target.kind !== "ui_skin"
      ? (target.kind === "camera" ? target.entityId ?? target.cameraId ?? this.documentView.cameraEntityId : target.entityId) : undefined;
    if (target?.kind === "ui_skin" || (expectedEntity && expectedEntity !== ack.entityId) || !accepted ||
        accepted.status !== "accepted" || accepted.documentRevision !== ack.appliedRevision ||
        accepted.inverseCommand?.projectSessionEpoch !== this.projectSessionEpoch || this.restoredOperations.has(accepted.operationId) ||
        accepted.applyPolicy !== ack.applyPolicy ||
        Object.keys(accepted.normalizedPatch ?? {}).length !== Object.keys(ack.appliedProps).length ||
        Object.entries(accepted.normalizedPatch ?? {}).some(([key, value]) => !Object.is(value, ack.appliedProps[key]))) {
      return { accepted: false, reason: "ACK_COMMAND_MISMATCH", ack, snapshot: this.getSnapshot() };
    }

    // An ACK certifies the entire revision. A different key (or an object
    // operation) alone cannot settle a prior missed or rolled-back tuning edit.
    const observed = input.tuningReadback ?? ack.appliedProps;
    for (const key of this.pendingLiveTuning) {
      if (target?.kind !== "param" || ack.applyPolicy !== "live" ||
          !Object.hasOwn(observed, key) || !Object.is(observed[key], this.documentView.values[key])) {
        return { accepted: false, reason: "STAGE_TUNING_PENDING", ack, snapshot: this.getSnapshot() };
      }
    }
    this.pendingLiveTuning.clear();
    const changed =
      ack.appliedRevision !== this.lastStageAckRevision ||
      (ack.applyPolicy === "live" && ack.appliedRevision !== this.activeRuntimeRevision);

    this.lastStageAckRevision = ack.appliedRevision;
    if (ack.applyPolicy === "live") {
      this.activeRuntimeRevision = ack.appliedRevision;
    }
    if (changed) {
      await this.persistAtomic();
      this.emitSnapshot();
    } else {
      await this.checkCurrentDraft();
    }
    return { accepted: true, ack, snapshot: this.getSnapshot() };
  }

  createCheckpoint(opts: CreateCheckpointOptions = {}): Promise<CreatorCheckpointResult> {
    const startMs = performance.now();
    return this.serialize(() => this.createCheckpointLocked(opts)).catch((error) => {
      if (!(error instanceof DraftJournalConflict)) throw error;
      return CreatorCheckpointResultSchema.parse({ ok: false, reason: error.message,
        documentRevision: this.documentRevision, committedRevision: null,
        persistedMs: Math.round(performance.now() - startMs), snapshot: this.getSnapshot() });
    });
  }

  private async createCheckpointLocked(opts: CreateCheckpointOptions): Promise<CreatorCheckpointResult> {
    const startMs = performance.now();
    if (this.closed) {
      return CreatorCheckpointResultSchema.parse({
        ok: false,
        documentRevision: this.documentRevision,
        committedRevision: null,
        persistedMs: Math.round((performance.now() - startMs) * 100) / 100,
        snapshot: this.getSnapshot(),
        reason: "CreatorSession is closed",
      });
    }
    if (
      opts.projectSessionEpoch !== undefined &&
      opts.projectSessionEpoch !== this.projectSessionEpoch
    ) {
      return CreatorCheckpointResultSchema.parse({
        ok: false,
        documentRevision: this.documentRevision,
        committedRevision: null,
        persistedMs: Math.round((performance.now() - startMs) * 100) / 100,
        snapshot: this.getSnapshot(),
        reason: `Stale projectSessionEpoch=${opts.projectSessionEpoch}`,
      });
    }

    if (opts.expectedDraft && (opts.expectedDraft.documentRevision !== this.documentRevision ||
        opts.expectedDraft.casVersion !== this.storage.baseCasVersion)) throw new Error("Checkpoint draft changed");
    const configDraft = this.getConfigDraft();
    const overlay = this.getEntityPatchOverlay();
    let sourceRev: string | undefined;
    let committedRevision: number | null = null;
    if (opts.persistToCas) {
      await this.checkCurrentDraft();
      const casOutcome = await opts.persistToCas({
        configDraft,
        entityPatchOverlay: overlay,
        documentView: cloneDocumentView(this.documentView),
      });
      sourceRev = casOutcome.sourceRev;
      committedRevision = casOutcome.committedRevision;
    }

    const checkpointId = `chk-${this.documentRevision}-${randomUUID().slice(0, 8)}`;
    const record: CreatorCheckpointRecord = {
      checkpointId,
      projectId: this.projectId,
      documentRevision: this.documentRevision,
      ...(sourceRev ? { sourceRev } : {}),
      committedRevision,
      ...(opts.label ? { label: opts.label } : {}),
      createdAt: new Date().toISOString(),
    };
    this.lastCheckpointId = checkpointId;
    if (!opts.expectedDraft) {
      this.dirty = false;
      this.postCommitHandoff = null;
    }
    if (!opts.expectedDraft && committedRevision !== null) {
      this.baseConfig = structuredClone(configDraft);
      this.sealedDocumentRevision = this.documentRevision;
    }

    await this.storage.withCurrent(this.baseSourceRev, (cas) =>
      appendCheckpointLocked(path.join(this.sessionDir, CHECKPOINTS_FILE), record, () => this.writeJournalFilesLocked(cas)));
    this.emitSnapshot();

    return CreatorCheckpointResultSchema.parse({
      ok: true,
      checkpointId,
      documentRevision: this.documentRevision,
      committedRevision,
      persistedMs: Math.round((performance.now() - startMs) * 100) / 100,
      snapshot: this.getSnapshot(),
    });
  }

  // Ordinary writes have just matched the session's pinned generation under the
  // workspace lock. A rebase passes the newly validated generation explicitly.
  private async writeJournalFilesLocked(baseCasVersion = this.storage.baseCasVersion): Promise<void> {
    const journal: PersistedCreatorSessionJournal = {
      generation: randomUUID(),
      ...(baseCasVersion !== undefined ? { baseCasVersion } : {}),
      schemaVersion: 1,
      projectId: this.projectId,
      baseSourceRev: this.baseSourceRev,
      documentRevision: this.documentRevision,
      sealedDocumentRevision: this.sealedDocumentRevision,
      activeRuntimeRevision: this.activeRuntimeRevision,
      lastStageAckRevision: this.lastStageAckRevision,
      dirty: this.dirty,
      lastCheckpointId: this.lastCheckpointId,
      documentView: cloneDocumentView(this.documentView),
      undoStack: structuredClone(this.undoStack),
      redoStack: structuredClone(this.redoStack),
      audioReceipts: [...this.audioReceipts.values()],
      entityPatchOverlay: structuredClone(this.entityPatchOverlay),
      ...(this.postCommitHandoff ? { postCommitHandoff: structuredClone(this.postCommitHandoff) } : {}),
      processedOpResults: [...this.processedOpResults],
      processedOpFingerprints: [...this.processedOpFingerprints],
      updatedAt: new Date().toISOString(),
    };
    const publication = this.capturePublication();
    const configDraft = configForDocument(this.baseConfig, this.documentView);
    // Finish every derived write before publishing either the journal or the tracked config.
    const prepareDerivedFiles = async () => {
      const derivedWrites = await Promise.allSettled([
        atomicWriteJson(path.join(this.sessionDir, CONFIG_DRAFT_FILE), configDraft),
        atomicWriteJson(path.join(this.sessionDir, ENTITY_PATCHES_FILE), this.entityPatchOverlay),
      ]);
      for (const write of derivedWrites) {
        if (write.status === "rejected") throw write.reason;
      }
    };
    const journalPath = path.join(this.sessionDir, JOURNAL_FILE);
    if (this.syncWorkspaceConfig) {
      this.storage.mirroredSourceRev = await publishMirroredDraft(this.workspaceDir, journalPath, journal, configDraft,
        this.baseConfig, this.storage.mirroredSourceRev ?? this.baseSourceRev, prepareDerivedFiles);
    } else {
      await prepareDerivedFiles();
      await atomicWriteJson(journalPath, journal);
    }
    this.storage.version = journalVersion(journal);
    this.storage.baseCasVersion = baseCasVersion;
    this.published = publication;
  }

  private persistAtomic(): Promise<void> {
    return this.storage.withCurrent(this.baseSourceRev, () => this.writeJournalFilesLocked());
  }
}
