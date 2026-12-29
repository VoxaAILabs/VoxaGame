import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  AssetsManifestSchema,
  AssetProvenanceSchema,
  MAX_MODEL3D_FILE_BYTES,
  canonicalJson,
  assertSafeRelativePosixPath,
  isValidSha256Hex,
  type AssetsManifest,
  type AssetProvenance,
  type EditableAssetSlotBinding,
  type MediaJobKind,
  type PersistedEditableDocument,
} from "@pressmake/protocol";
import { isGeneratedSlotVersion, sha256Hex } from "@pressmake/protocol/node";
import {
  MediaJobJournal,
  assertRasterSlotEncoding,
  usesLegacyAssetPath,
  rewriteLegacyAssetReferences,
  recordSlotVersions,
  assertNoSymlinkPath,
  createRestrictedWorkspaceOps,
  probeImageBytes,
  readUiSkinBundleBinding,
  readRegularFileBounded,
  renameWithWindowsRetry,
  upsertCreditsMarkdown,
  validateActorContractFile,
  type ActorContractFile,
} from "@pressmake/core";
import { BINDINGS_PATH, blocksAdoption, diffSlotBindings, type BindingDiff } from "../active-asset-bindings.js";
import { bindingReviewLine, recordBindingReplacement } from "../asset-binding-review.js";
import type { OpenProjectSession } from "../host/types.js";
import {
  CreatorSession,
  audioReceiptFor,
  type AudioReceipt,
  createMediaJobAndIntakeAssetVerifier,
  type CreatorSessionOpenOptions,
  type VerifiedAssetAdoptionVerifier,
  type VerifiedAssetIntakeRecord,
} from "./creator-session.js";

export const MAX_STAGED_ASSET_BYTES = MAX_MODEL3D_FILE_BYTES;
const MAX_ACTOR_CONTRACT_BYTES = 256 * 1024;
const stagedProvenancePath = (safePath: string, hash: string) =>
  `provenance/${sha256Hex(JSON.stringify([hash.toLowerCase(), safePath]))}.json`;
const stagedContractPath = (safePath: string, hash: string) =>
  `actor-contracts/${sha256Hex(JSON.stringify([hash.toLowerCase(), safePath]))}.json`;

function boundActorContract(raw: unknown, modelPath: string, hash: string): ActorContractFile {
  const contract = validateActorContractFile(raw);
  if (contract.sourceGlbPath !== modelPath || contract.sourceGlbSha256.toLowerCase() !== hash.toLowerCase()) {
    throw new Error("角色资料与模型文件不匹配");
  }
  return contract;
}

export type StagedSlotProvenance = Readonly<Pick<AssetProvenance, "source"> &
  Partial<Omit<AssetProvenance, "source">>>;

export interface HostProjectMediaContextOptions {
  /**
   * Optional shared global `media-jobs.sqlite` path injected by the desktop host.
   * All media job reads/writes stay scoped by `projectId`. When omitted (standalone CLI/tests),
   * falls back to `<project>/.pressmake/media-jobs.sqlite`.
   */
  readonly mediaJobsDbPath?: string;
}

export interface HostProjectMediaContext {
  readonly projectId: string;
  readonly mediaJobsDbPath: string;
  readonly mediaJobJournal: MediaJobJournal;
  readonly verifiedIntakeRegistry: Map<string, VerifiedAssetIntakeRecord>;
  readonly stagingAssetRootDir: string;
  readonly assetAdoptionVerifier: VerifiedAssetAdoptionVerifier;
  stageVerifiedAssetBytes(
    adoptedPath: string,
    bytes: Buffer,
    provenance?: StagedSlotProvenance,
    actorContract?: ActorContractFile | null,
  ): Promise<{ readonly safePath: string; readonly contentHash: string; readonly stagedFilePath: string }>;
  readVerifiedSlotBytes(
    adoptedPath: string,
    contentHash: string,
    maxBytes?: number,
  ): Promise<Buffer>;
  getStagedProvenance(adoptedPath: string, contentHash: string): Promise<AssetProvenance | undefined>;
  getStagedActorContract(adoptedPath: string, contentHash: string): Promise<ActorContractFile | null | undefined>;
  registerIntakeRecord(record: VerifiedAssetIntakeRecord): void;
  recordCompletedMediaJob(params: {
    readonly kind: MediaJobKind;
    readonly providerId: string;
    readonly providerAccountId?: string;
    readonly model: string;
    readonly idempotencyKey: string;
    readonly requestFingerprint: string;
    readonly contentHash: string;
    readonly mediaType: string;
    readonly localPath?: string;
    readonly outputPath?: string;
    readonly costUsd?: number;
  }): string;
  close(): void;
}

export function createHostProjectMediaContext(
  ctx: Pick<OpenProjectSession, "metaDir" | "canonicalWorkspaceDir"> & { project: { projectId: string } },
  options?: HostProjectMediaContextOptions,
): HostProjectMediaContext {
  const configuredDbPath = options?.mediaJobsDbPath?.trim();
  const mediaJobsDbPath = configuredDbPath
    ? path.resolve(configuredDbPath)
    : path.join(ctx.metaDir, "media-jobs.sqlite");
  const mediaJobJournal = new MediaJobJournal(mediaJobsDbPath);
  return createMediaContext(ctx, mediaJobJournal, path.join(ctx.metaDir, "staged-assets"));
}

function createMediaContext(
  ctx: Pick<OpenProjectSession, "canonicalWorkspaceDir"> & { project: { projectId: string } },
  mediaJobJournal: MediaJobJournal,
  stagingAssetRootDir: string,
): HostProjectMediaContext {
  const projectId = ctx.project.projectId;
  const verifiedIntakeRegistry = new Map<string, VerifiedAssetIntakeRecord>();
  const assetAdoptionVerifier = createMediaJobAndIntakeAssetVerifier({
    projectId,
    mediaJobJournal,
    verifiedIntakeRegistry,
    assetRootDir: ctx.canonicalWorkspaceDir,
    stagingAssetRootDir,
    maxAssetBytes: MAX_STAGED_ASSET_BYTES,
  });

  const provenanceFile = (safePath: string, hash: string): string =>
    path.join(stagingAssetRootDir, stagedProvenancePath(safePath, hash));

  return {
    projectId,
    mediaJobsDbPath: mediaJobJournal.dbPath,
    mediaJobJournal,
    verifiedIntakeRegistry,
    stagingAssetRootDir,
    assetAdoptionVerifier,
    async stageVerifiedAssetBytes(adoptedPath, bytes, provenance, actorContract) {
      if (bytes.byteLength <= 0 || bytes.byteLength > MAX_STAGED_ASSET_BYTES) {
        throw new Error(`Asset size (${bytes.byteLength}B) exceeds allowed limit`);
      }
      const safePath = assertSafeRelativePosixPath(adoptedPath.replace(/^\.\//, ""));
      if (!safePath.startsWith("assets/")) throw new Error("Asset slot destinations must be under assets/");
      const contentHash = sha256Hex(bytes);
      if (actorContract !== undefined) {
        if (!/\.glb$/i.test(safePath)) throw new Error("Actor contracts require a GLB asset");
        if (actorContract) boundActorContract(actorContract, safePath, contentHash);
      }
      const destFile = path.join(stagingAssetRootDir, contentHash, safePath);
      const destDir = path.dirname(destFile);
      await assertNoSymlinkPath(destDir, { leaf: "directory", allowMissing: true });
      await mkdir(destDir, { recursive: true });
      await assertNoSymlinkPath(destDir, { leaf: "directory" });
      await assertNoSymlinkPath(destFile, { leaf: "file", allowMissing: true });
      const tmpFile = path.join(destDir, `.tmp-${randomUUID().slice(0, 8)}`);
      try {
        await writeFile(tmpFile, bytes, { flag: "wx" });
        await renameWithWindowsRetry(tmpFile, destFile);
      } catch (err) {
        await rm(tmpFile, { force: true }).catch(() => {});
        throw err;
      }
      if (provenance) {
        const file = provenanceFile(safePath, contentHash);
        const directory = path.dirname(file);
        await assertNoSymlinkPath(directory, { leaf: "directory", allowMissing: true });
        await mkdir(directory, { recursive: true });
        await assertNoSymlinkPath(file, { leaf: "file", allowMissing: true });
        const temporary = path.join(directory, `.tmp-${randomUUID()}`);
        try {
          const metadata = AssetProvenanceSchema.parse({ ...provenance, license: provenance.license ?? "Unspecified" });
          await writeFile(temporary, JSON.stringify(metadata), { flag: "wx" });
          await renameWithWindowsRetry(temporary, file);
        } finally {
          await rm(temporary, { force: true }).catch(() => {});
        }
      }
      if (actorContract !== undefined) {
        await createRestrictedWorkspaceOps(stagingAssetRootDir).writeBytes(
          stagedContractPath(safePath, contentHash),
          Buffer.from(`${JSON.stringify(actorContract, null, 2)}\n`),
          { maxFileBytes: MAX_ACTOR_CONTRACT_BYTES },
        );
      }
      return { safePath, contentHash, stagedFilePath: destFile };
    },
    async readVerifiedSlotBytes(adoptedPath, contentHash, maxBytes = MAX_STAGED_ASSET_BYTES) {
      const safePath = assertSafeRelativePosixPath(adoptedPath.replace(/^\.\//, ""));
      const normalizedHash = contentHash.toLowerCase();
      if (!isValidSha256Hex(normalizedHash)) throw new Error("Invalid asset SHA-256");
      const candidates = [
        path.join(stagingAssetRootDir, normalizedHash, safePath),
        path.join(ctx.canonicalWorkspaceDir, safePath),
      ];
      let lastError = "Asset file not found";
      for (const candidatePath of candidates) {
        try {
          await assertNoSymlinkPath(candidatePath, { leaf: "file" });
          const buf = await readRegularFileBounded(candidatePath, maxBytes);
          const actual = sha256Hex(buf);
          if (actual === normalizedHash) return buf;
          lastError = `SHA-256 mismatch for "${safePath}" (expected ${normalizedHash}, got ${actual})`;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }
      }
      throw new Error(`Verified asset "${safePath}" (${normalizedHash.slice(0, 12)}) unavailable: ${lastError}`);
    },
    async getStagedProvenance(adoptedPath, contentHash) {
      const safePath = assertSafeRelativePosixPath(adoptedPath.replace(/^\.\//, ""));
      try {
        const raw = await readRegularFileBounded(provenanceFile(safePath, contentHash), 16 * 1024);
        return AssetProvenanceSchema.parse(JSON.parse(raw.toString("utf8")));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    async getStagedActorContract(adoptedPath, contentHash) {
      const safePath = assertSafeRelativePosixPath(adoptedPath.replace(/^\.\//, ""));
      try {
        const bytes = await createRestrictedWorkspaceOps(stagingAssetRootDir)
          .readBytes(stagedContractPath(safePath, contentHash), { maxFileBytes: MAX_ACTOR_CONTRACT_BYTES });
        const raw: unknown = JSON.parse(bytes.toString("utf8"));
        return raw === null ? null : boundActorContract(raw, safePath, contentHash);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    registerIntakeRecord(record) {
      verifiedIntakeRegistry.set(record.assetId, {
        ...record,
        contentHash: record.contentHash.toLowerCase(),
      });
    },
    recordCompletedMediaJob(params) {
      const claimed = mediaJobJournal.claimSubmission({
        projectId,
        kind: params.kind,
        providerId: params.providerId,
        providerAccountId: params.providerAccountId ?? "default",
        model: params.model,
        idempotencyKey: params.idempotencyKey,
        requestFingerprint: params.requestFingerprint.toLowerCase(),
        ...(params.outputPath ? { collectionOptions: { outputPath: params.outputPath } } : {}),
      });
      if (claimed.job.status === "completed") {
        return claimed.job.jobId;
      }
      const completed = mediaJobJournal.recordCompleted(claimed.job.jobId, {
        contentHash: params.contentHash.toLowerCase(),
        mediaType: params.mediaType,
        ...(params.localPath ? { localPath: params.localPath } : {}),
        ...(params.costUsd !== undefined ? { costUsd: params.costUsd } : {}),
      });
      return completed.jobId;
    },
    close() {
      verifiedIntakeRegistry.clear();
      if (mediaJobJournal.isOpen()) {
        mediaJobJournal.close();
      }
    },
  };
}

export type PublishIntake = (persist: () => Promise<void>) => Promise<void>;

// Called under the session's mutation or promotion fence. Keep the destination
// locks through the journal commit, so compensation cannot race a later edit.
async function publishIntake(
  root: string, entries: ReadonlyMap<string, Buffer>, legacyAudio: ReadonlySet<string>, persist: () => Promise<void>,
) {
  if (!entries.size) return persist();
  await assertNoSymlinkPath(root, { leaf: "directory", allowMissing: true });
  await mkdir(root, { recursive: true });
  const limits = { maxFileBytes: MAX_STAGED_ASSET_BYTES };
  const ops = createRestrictedWorkspaceOps(root, limits);
  await ops.withWriteLocks!([...entries.keys()], async files => {
    const rollback: Array<() => Promise<void>> = [];
    try {
      for (const [file, data] of entries) {
        const previous = await files.readBytes(file).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          return undefined;
        });
        if (previous?.equals(data)) continue;
        // Legacy journals may still reference this cache. An accepted edit
        // has its own receipt in the journal; do not relabel the shared copy.
        if (previous && legacyAudio.has(file)) continue;
        if (previous && !file.startsWith("provenance/") && !file.startsWith("actor-contracts/")) {
          throw new Error(`Staged asset changed at its content-addressed path: ${file}`);
        }
        const written = await files.writeBytes(file, data, previous
          ? { ...limits, expectedBaseHash: sha256Hex(previous) }
          : { ...limits, expectedBaseHash: null, claimCreation: true });
        if (written.created === false) continue;
        const { identity } = await ops.statFile(file);
        rollback.push(async () => {
          if ((await ops.statFile(file)).identity !== identity) return;
          if (previous) await files.writeBytes(file, previous, { ...limits, expectedBaseHash: sha256Hex(data) });
          else await files.deleteFile(file, sha256Hex(data));
        });
      }
      await persist();
    } catch (error) {
      for (const revert of rollback.reverse()) await revert().catch(reason =>
        console.warn("[studio-host] Could not revert staged asset", reason));
      throw error;
    }
  });
}

/** Only the session that accepts the verified command may publish its files. */
export async function withAssetIntake<T>(
  ctx: OpenProjectSession, parent: HostProjectMediaContext,
  run: (intake: HostProjectMediaContext, publish: PublishIntake) => Promise<T>,
): Promise<T> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-asset-intake-"));
  try {
    const local = createMediaContext(ctx, parent.mediaJobJournal, root);
    const files = new Map<string, Buffer>();
    const legacyAudio = new Set<string>();
    const owns = (file: string, hash: string) => files.has(hash + "/" + file);
    return await run({
      ...local,
      // Other slots, including an earlier unsaved edit, use their own staging.
      readVerifiedSlotBytes: (file, hash, limit) =>
        (owns(file, hash) ? local : parent).readVerifiedSlotBytes(file, hash, limit),
      getStagedProvenance: (file, hash) =>
        (files.has(stagedProvenancePath(file, hash)) ? local : parent).getStagedProvenance(file, hash),
      getStagedActorContract: (file, hash) =>
        (files.has(stagedContractPath(file, hash)) ? local : parent).getStagedActorContract(file, hash),
      async stageVerifiedAssetBytes(file, bytes, provenance, contract) {
        const saved = await local.stageVerifiedAssetBytes(file, bytes, provenance, contract);
        const { contentHash, safePath } = saved;
        files.set(contentHash + "/" + safePath, bytes);
        if (provenance) {
          const receipt = await local.getStagedProvenance(safePath, contentHash);
          const key = stagedProvenancePath(safePath, contentHash);
          files.set(key, Buffer.from(JSON.stringify(receipt)));
          if (/\.wav$/i.test(safePath)) legacyAudio.add(key);
        }
        if (contract !== undefined) {
          files.set(stagedContractPath(safePath, contentHash), Buffer.from(JSON.stringify(contract, null, 2) + "\n"));
        }
        return saved;
      },
      close() { /* The journal belongs to the project. */ },
    }, persist => publishIntake(parent.stagingAssetRootDir, files, legacyAudio, persist));
  } finally {
    await rm(root, { recursive: true, force: true }).catch(error =>
      console.warn("[studio-host] Could not remove private asset intake", error));
  }
}

export async function openHostCreatorSession(
  params: Omit<CreatorSessionOpenOptions, "assetAdoptionVerifier"> & {
    readonly mediaContext: HostProjectMediaContext | null;
    readonly history?: Pick<OpenProjectSession, "ledger" | "store">;
  },
): Promise<CreatorSession> {
  const { mediaContext, history, ...openOpts } = params;
  return CreatorSession.open({
    ...openOpts,
    ...(history ? { readCheckpointManifest: async (revision: number, sourceRev: string) => {
      if (history.ledger.getRevision(params.projectId, revision)?.sourceRev !== sourceRev) return null;
      const raw = await history.store.readSourceFile(sourceRev, "src/assets.manifest.json");
      return raw ? AssetsManifestSchema.parse(JSON.parse(raw)) : null;
    } } : {}),
    ...(mediaContext ? { assetAdoptionVerifier: mediaContext.assetAdoptionVerifier } : {}),
  });
}

async function applyVerifiedAssetSlotsToWorkspaceDir(
  workDir: string,
  stagedUpdates: readonly {
    readonly slot: EditableAssetSlotBinding;
    readonly safePath: string;
    readonly bytes: Buffer;
    readonly provenance?: StagedSlotProvenance;
    readonly actorContract?: ActorContractFile | null;
  }[],
): Promise<void> {
  if (stagedUpdates.length === 0) return;
  const ops = createRestrictedWorkspaceOps(workDir);
  const manifest = await ops.readText("src/assets.manifest.json").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  const parsed = manifest && AssetsManifestSchema.safeParse(JSON.parse(manifest));
  const eventSlots = new Set(parsed && parsed.success
    ? parsed.data.slots.filter(slot => slot.audioEvent).map(slot => slot.slotId) : []);
  const created = new Map<string, string>();
  for (const update of stagedUpdates) {
    const generated = isGeneratedSlotVersion({ slotId: update.slot.slotId, path: update.safePath, hash: update.slot.adoptedHash });
    const written = await ops.writeBytes(update.safePath, update.bytes, {
      maxFileBytes: MAX_STAGED_ASSET_BYTES,
      ...(generated || eventSlots.has(update.slot.slotId) ? { expectedBaseHash: null, claimCreation: true } : {}),
    });
    if (generated && written.created && written.identity) created.set(update.safePath, written.identity);
    if (update.slot.kind === "model3d" && update.actorContract !== undefined) {
      const contractPath = update.safePath.replace(/\.glb$/i, ".actor.json");
      if (contractPath === update.safePath) throw new Error("Actor contracts require a GLB asset");
      let previous: Buffer | undefined;
      try {
        previous = await ops.readBytes(contractPath, { maxFileBytes: MAX_ACTOR_CONTRACT_BYTES });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (previous && validateActorContractFile(JSON.parse(previous.toString("utf8"))).sourceGlbPath !== update.safePath) {
        throw new Error("对应的角色资料文件已被其他模型使用");
      }
      if (update.actorContract) {
        await ops.writeText(contractPath, `${JSON.stringify(update.actorContract, null, 2)}\n`);
      } else if (previous) {
        await ops.deleteFile(contractPath, sha256Hex(previous));
      }
    }
  }
  if (!parsed || !parsed.success) return;
  const bySlotId = new Map(stagedUpdates.map((u) => [u.slot.slotId, u]));
  const pathReplacements = new Map<string, string>();
  const modelCredits: Array<{ targetPath: string; sha256: string; license: string }> = [];
  const updatedSlots: AssetsManifest["slots"] = parsed.data.slots.map((existing) => {
    const update = bySlotId.get(existing.slotId);
    if (!update) return existing;
    const prevPath = existing.adoptedPath.replace(/^\.?\//, "");
    if (prevPath && prevPath !== update.safePath && usesLegacyAssetPath(existing, parsed.data.slots)) {
      pathReplacements.set(prevPath, update.safePath);
    }
    const nextProvenance = update.provenance
      ? AssetProvenanceSchema.parse({ ...update.provenance, license: update.provenance.license ?? "Unspecified" })
      : existing.provenance;
    let posterDims: { expectedWidth: number; expectedHeight: number } | undefined;
    if (existing.kind === "poster") {
      try {
        const probed = probeImageBytes(update.bytes);
        posterDims = { expectedWidth: probed.width, expectedHeight: probed.height };
      } catch {
        // Keep existing dimensions if bytes are non-raster
      }
    }
    if (existing.kind === "model3d" && nextProvenance.source === "user-upload") {
      modelCredits.push({
        targetPath: update.safePath,
        sha256: update.slot.adoptedHash.toLowerCase(),
        license: nextProvenance.license,
      });
    }
    return {
      ...existing,
      ...(posterDims ?? {}),
      adoptedPath: update.safePath,
      adoptedHash: update.slot.adoptedHash.toLowerCase(),
      provenance: nextProvenance,
    };
  });
  await ops.writeText(
    "src/assets.manifest.json",
    `${JSON.stringify({ ...parsed.data, slots: updatedSlots }, null, 2)}\n`,
  );

  await rewriteLegacyAssetReferences(ops, "src/assets.manifest.json", pathReplacements);
  await recordSlotVersions(workDir, updatedSlots, created);

  for (const credit of modelCredits) {
    let credits: string | null = null;
    try {
      credits = await ops.readText("CREDITS.md");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    await ops.writeBytes(
      "CREDITS.md",
      Buffer.from(
        upsertCreditsMarkdown(credits, {
          targetPath: credit.targetPath,
          sourceId: `local-model:${credit.sha256.slice(0, 12)}`,
          attribution: { license: credit.license },
        }),
      ),
      { maxFileBytes: 2 * 1024 * 1024 },
    );
  }
}

// For a legacy, unsealed local WAV the old cache may describe a different
// take. It cannot grant a procedural license. Preserve the file as project
// supplied with rights unspecified until a verified receipt is available.
async function legacyProvenance(slot: EditableAssetSlotBinding, media: HostProjectMediaContext) {
  const cached = await media.getStagedProvenance(slot.adoptedPath, slot.adoptedHash);
  if (slot.kind === "audio" && (!cached || cached.source === "procedural")) {
    return { source: "user-upload" as const, license: "Unspecified" };
  }
  return cached;
}

/**
 * Verifies every declared asset slot binding prior to `promoteToRevision`:
 * - Slots matching `baselineSourceRev` (or untouched legacy placeholder manifests) require no copy.
 * - Slots updated through `CreatorSession.dispatchVerifiedAssetAdoption` are re-verified byte-for-byte
 *   against disk/staging SHA-256 and returned as an `applyVerifiedAssets(workDir)` callback so the
 *   orchestrator seals the exact verified asset bytes, `src/assets.manifest.json`, and
 *   `src/editable-document.json` atomically into the new CAS revision.
 */
export async function preparePromotedAssetSlotSync(params: {
  readonly ctx: Pick<OpenProjectSession, "store" | "engine">;
  readonly baselineSourceRev: string;
  readonly slots: readonly EditableAssetSlotBinding[];
  readonly audioReceipts?: ReadonlyMap<string, AudioReceipt>;
  readonly uiSkinDescriptors?: PersistedEditableDocument["uiSkinDescriptors"];
  readonly mediaContext: HostProjectMediaContext | null;
}): Promise<{ readonly applyVerifiedAssets?: (workDir: string) => Promise<void> }> {
  if (params.slots.length === 0 && !params.uiSkinDescriptors) return {};
  const source = await params.ctx.store.openSourceSnapshot(params.baselineSourceRev);
  const byPath = new Map(source.files.map((file) => [file.path, file.sha256Hex]));
  const legacyRaw = await params.ctx.store.readSourceFile(params.baselineSourceRev, "src/assets.manifest.json");
  const legacyManifest = legacyRaw ? AssetsManifestSchema.safeParse(JSON.parse(legacyRaw)) : null;
  const legacySlots = new Map(
    legacyManifest?.success ? legacyManifest.data.slots.map((slot) => [slot.slotId, slot]) : [],
  );

  const stagedUpdates: Array<{
    readonly slot: EditableAssetSlotBinding;
    readonly safePath: string;
    readonly bytes: Buffer;
    readonly provenance?: StagedSlotProvenance;
    readonly actorContract?: ActorContractFile | null;
  }> = [];

  for (const slot of params.slots) {
    const safePath = assertSafeRelativePosixPath(slot.adoptedPath.replace(/^\.\//, ""));
    const legacy = legacySlots.get(slot.slotId);
    const audio = audioReceiptFor(slot, params.audioReceipts?.get(slot.slotId));
    const isCurrentBinding = legacy?.kind === slot.kind &&
      legacy.adoptedPath.replace(/^\.\//, "") === safePath &&
      legacy.adoptedHash.toLowerCase() === slot.adoptedHash.toLowerCase();
    const isInSealedSource = byPath.get(safePath) === slot.adoptedHash.toLowerCase();
    if ((isCurrentBinding && (!audio || canonicalJson(audio.provenance) === canonicalJson(legacy.provenance))) ||
        (!legacy && isInSealedSource)) continue;
    if (legacy) assertRasterSlotEncoding(legacy);

    if (!params.mediaContext) {
      throw new Error(`Checkpoint asset "${slot.slotId}" is missing from the sealed source or its digest differs`);
    }
    // An undo may reference bytes already in CAS under the old URL. The
    // manifest and runtime references still need to be switched back.
    const bytes = isInSealedSource
      ? await source.readFile(safePath, MAX_STAGED_ASSET_BYTES)
      : await params.mediaContext.readVerifiedSlotBytes(safePath, slot.adoptedHash);
    if (!bytes || sha256Hex(bytes) !== slot.adoptedHash.toLowerCase()) {
      throw new Error(`Checkpoint asset "${slot.slotId}" does not match its digest`);
    }
    const provenance = audio?.provenance ?? await legacyProvenance(slot, params.mediaContext);
    const actorContract = slot.kind === "model3d"
      ? await params.mediaContext.getStagedActorContract(safePath, slot.adoptedHash)
      : undefined;
    stagedUpdates.push({
      slot,
      safePath,
      bytes,
      ...(provenance ? { provenance } : {}),
      ...(actorContract !== undefined ? { actorContract } : {}),
    });
  }

  if (stagedUpdates.length === 0 && !params.uiSkinDescriptors) return {};
  return {
    applyVerifiedAssets: async (workDir) => {
      if (params.ctx.engine.verifyRasterSlotConsumer) {
        const ops = createRestrictedWorkspaceOps(workDir, { maxFileBytes: 16 * 1024 * 1024 });
        for (const { slot } of stagedUpdates) await params.ctx.engine.verifyRasterSlotConsumer(slot.slotId, ops.readBytes, true);
      }
      // Check the final staged actor and the actual atlas layout before any writes.
      const diffs: BindingDiff[] = [];
      if (byPath.has(BINDINGS_PATH)) {
        const ops = createRestrictedWorkspaceOps(workDir);
        for (const update of stagedUpdates) {
          const legacy = legacySlots.get(update.slot.slotId);
          if (!legacy || legacy.kind !== update.slot.kind) continue;
          diffs.push(...await diffSlotBindings(source, legacy, {
            path: update.safePath, bytes: update.bytes, digest: update.slot.adoptedHash, actor: update.actorContract,
            readFile: (file, maxFileBytes) => ops.readBytes(file, { maxFileBytes }).catch((error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return null;
              throw error;
            }),
          }));
        }
        const blocker = diffs.find(blocksAdoption);
        if (blocker) throw new Error(bindingReviewLine(blocker));
      }
      await applyVerifiedAssetSlotsToWorkspaceDir(workDir, stagedUpdates);
      await syncUiSkinDescriptors(workDir, params);
      if (diffs.length) {
        const manifest = await createRestrictedWorkspaceOps(workDir)
          .readBytes("src/assets.manifest.json", { maxFileBytes: 4 * 1024 * 1024 }).catch(() => null);
        if (manifest) recordBindingReplacement(params.ctx.store, params.baselineSourceRev, sha256Hex(manifest), diffs);
      }
    },
  };
}

async function syncUiSkinDescriptors(
  workDir: string,
  params: {
    readonly slots: readonly EditableAssetSlotBinding[];
    readonly uiSkinDescriptors?: PersistedEditableDocument["uiSkinDescriptors"];
    readonly mediaContext: HostProjectMediaContext | null;
  },
): Promise<void> {
  if (!params.uiSkinDescriptors) return;
  const ops = createRestrictedWorkspaceOps(workDir);
  const maxFileBytes = 128 * 1024;
  for (const [descriptorPath, hash] of Object.entries(params.uiSkinDescriptors)) {
    const previous = await ops.readBytes(descriptorPath, { maxFileBytes }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    const previousHash = previous ? sha256Hex(previous) : null;
    if (!hash) {
      if (previous) {
        const binding = readUiSkinBundleBinding(previous);
        if (binding.descriptorPath !== descriptorPath) throw new Error("UI skin descriptor path mismatch");
        await ops.deleteFile(descriptorPath, previousHash!);
      }
      continue;
    }
    const bytes = previousHash === hash && previous
      ? previous
      : await params.mediaContext?.readVerifiedSlotBytes(descriptorPath, hash, maxFileBytes);
    if (!bytes || sha256Hex(bytes) !== hash) throw new Error("UI skin descriptor does not match its verified digest");
    const binding = readUiSkinBundleBinding(bytes);
    const matchesSlot = (id: string, image: { path: string; sha256: string }) =>
      params.slots.some((slot) => slot.slotId === id && slot.adoptedHash.toLowerCase() === image.sha256 &&
        slot.adoptedPath.replace(/^\.\//, "") === image.path);
    if (binding.descriptorPath !== descriptorPath || !matchesSlot(binding.emblemSlotId, binding.emblem) ||
        !matchesSlot(binding.frameSlotId, binding.frame)) {
      throw new Error("UI skin descriptor does not match the active emblem and frame slots");
    }
    const manifestPath = "src/assets.manifest.json";
    const manifest = AssetsManifestSchema.parse(JSON.parse(await ops.readText(manifestPath)));
    const slots = [...manifest.slots];
    for (const [slotId, image] of [[binding.emblemSlotId, binding.emblem], [binding.frameSlotId, binding.frame]] as const) {
      const png = await ops.readBytes(image.path, { maxFileBytes: MAX_STAGED_ASSET_BYTES });
      if (sha256Hex(png) !== image.sha256) throw new Error(`UI skin asset "${image.path}" does not match its verified digest`);
      const slot = slots.find((entry) => entry.slotId === slotId);
      if (slot) {
        if (slot.adoptedPath.replace(/^\.\//, "") !== image.path || slot.adoptedHash.toLowerCase() !== image.sha256) {
          throw new Error(`UI skin asset "${image.path}" does not match its manifest slot`);
        }
        continue;
      }
      const { width, height } = probeImageBytes(png, { stillOnly: true });
      const provenance = await params.mediaContext?.getStagedProvenance(image.path, image.sha256);
      slots.push({
        slotId, kind: "sprite", label: params.slots.find((entry) => entry.slotId === slotId)!.label,
        adoptedPath: image.path, adoptedHash: image.sha256, expectedWidth: width, expectedHeight: height,
        maxAspectDelta: 0.5, provenance: {
          ...provenance, source: provenance?.source ?? "generated", license: provenance?.license ?? "ai-generated",
        },
      });
    }
    if (slots.length !== manifest.slots.length) {
      await ops.writeText(manifestPath, `${JSON.stringify(AssetsManifestSchema.parse({ ...manifest, slots }), null, 2)}\n`);
    }
    if (previousHash !== hash) {
      if (previous) {
        const old = readUiSkinBundleBinding(previous);
        if (old.descriptorPath !== descriptorPath || old.emblemSlotId !== binding.emblemSlotId ||
            old.frameSlotId !== binding.frameSlotId) throw new Error("Cannot replace another UI skin descriptor");
      }
      await ops.writeBytes(descriptorPath, bytes, { maxFileBytes, expectedBaseHash: previousHash });
    }
  }
}

/**
 * Copies any staged verified CreatorSession asset bytes into a temporary draft-checkpoint
 * staging directory before `snapshotSource` + `verifyCheckpointAssetBindings`.
 */
export async function syncStagedAssetsIntoCheckpointDir(params: {
  readonly tmpDir: string;
  readonly slots: readonly EditableAssetSlotBinding[];
  readonly audioReceipts?: ReadonlyMap<string, AudioReceipt>;
  readonly uiSkinDescriptors?: PersistedEditableDocument["uiSkinDescriptors"];
  readonly mediaContext: HostProjectMediaContext | null;
}): Promise<void> {
  if (!params.mediaContext || params.slots.length === 0) return;
  const updates: Array<{
    readonly slot: EditableAssetSlotBinding;
    readonly safePath: string;
    readonly bytes: Buffer;
    readonly provenance?: StagedSlotProvenance;
    readonly actorContract?: ActorContractFile | null;
  }> = [];
  for (const slot of params.slots) {
    const safePath = assertSafeRelativePosixPath(slot.adoptedPath.replace(/^\.\//, ""));
    const normalizedHash = slot.adoptedHash.toLowerCase();
    const stagedPath = path.join(params.mediaContext.stagingAssetRootDir, normalizedHash, safePath);
    try {
      await assertNoSymlinkPath(stagedPath, { leaf: "file" });
      const bytes = await readRegularFileBounded(stagedPath, MAX_STAGED_ASSET_BYTES);
      if (sha256Hex(bytes) === normalizedHash) {
        const provenance = audioReceiptFor(slot, params.audioReceipts?.get(slot.slotId))?.provenance ??
          await legacyProvenance(slot, params.mediaContext);
        const actorContract = slot.kind === "model3d"
          ? await params.mediaContext.getStagedActorContract(safePath, normalizedHash)
          : undefined;
        updates.push({ slot, safePath, bytes, ...(provenance ? { provenance } : {}),
          ...(actorContract !== undefined ? { actorContract } : {}) });
      }
    } catch (error) {
      if (slot.kind === "model3d" && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // Not staged in `.pressmake/staged-assets`; leave workspace file untouched for normal CAS verification.
    }
  }
  await applyVerifiedAssetSlotsToWorkspaceDir(params.tmpDir, updates);
  await syncUiSkinDescriptors(params.tmpDir, params);
}
