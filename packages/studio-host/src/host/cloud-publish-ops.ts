import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  CLOUD_PHASE1_SUPPORTED_ENGINES,
  CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES,
  inferAllowedCloudContentType,
  validatePublishManifest,
  validateSafeRelativeArtifactPath,
  type CloudPublishManifestFile,
  type CloudSupportedEngineId,
  type CloudSupportedServingProfile,
} from "@pressmake/cloud-contract";
import { PromotionGateError, assertNoSymlinkPath, withExclusiveWorkspaceLock } from "@pressmake/core";
import { synchronizeCloudCover } from "./cloud-cover.js";
import {
  PrepareSealedArtifactForCloudPublishRequestSchema,
  type PrepareSealedArtifactForCloudPublishRequest,
  type PrepareSealedArtifactForCloudPublishResult,
} from "../rpc.js";
import { assertCreatorDistribution, ensureCreatorDistribution, creatorTargetKey } from "./creator-distribution.js";
import type { StudioHostOpsContext } from "./types.js";

function isSupportedCloudEngine(engineId: string): engineId is CloudSupportedEngineId {
  return (CLOUD_PHASE1_SUPPORTED_ENGINES as readonly string[]).includes(engineId);
}

function isSupportedCloudServingProfile(
  profile: string,
): profile is CloudSupportedServingProfile {
  return (CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES as readonly string[]).includes(profile);
}

/**
 * Verifies publish gates and sealed CAS integrity for PressMake Cloud Phase 1,
 * returning ONLY canonical directory/file metadata and optional cover path —
 * cover bytes and artifact contents stay local.
 */
export async function prepareSealedArtifactForCloudPublishOp(
  host: StudioHostOpsContext,
  rawReq: PrepareSealedArtifactForCloudPublishRequest,
  externalSignal?: AbortSignal,
): Promise<PrepareSealedArtifactForCloudPublishResult> {
  const req = PrepareSealedArtifactForCloudPublishRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

  if (!isSupportedCloudEngine(ctx.project.engineId)) {
    throw new Error(
      `[UNSUPPORTED_ENGINE] PressMake Cloud Phase 1 does not support engine "${ctx.project.engineId}". Only ${CLOUD_PHASE1_SUPPORTED_ENGINES.join(", ")} are supported; export a ZIP or desktop build instead.`,
    );
  }

  return host.trackMaintenanceOp(ctx, async (ac) => {
    const signal = externalSignal ? AbortSignal.any([ac.signal, externalSignal]) : ac.signal;
    signal.throwIfAborted();
    const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
    try {
      return await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
        const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
        const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
        if (!rev || !sync || ctx.needsRepair || ctx.busyByOtherProcess || sync.pendingSyncSourceRev || sync.syncedCasVersion !== sync.casVersion ||
            (req.expectedCasVersion !== undefined && req.expectedCasVersion !== sync.casVersion) ||
            (req.expectedDigestHex && req.expectedDigestHex !== rev.artifactDigestHex)) {
          throw new PromotionGateError("Cloud publish target changed");
        }
        const artifact = await host.loadVerifiedBuiltArtifact(ctx, rev, {
          alreadyHoldingMaintenanceLease: true,
          signal,
        });
        const verified = await ctx.store.verifySealedArtifact(rev.artifactDigestHex, signal);

        if (verified.manifest.engineId !== ctx.project.engineId) {
          throw new Error(
            `[MANIFEST_INVALID] Sealed artifact engineId "${verified.manifest.engineId}" does not match project engine "${ctx.project.engineId}"`,
          );
        }
        if (!isSupportedCloudEngine(verified.manifest.engineId)) {
          throw new Error(
            `[UNSUPPORTED_ENGINE] PressMake Cloud Phase 1 does not support engine "${verified.manifest.engineId}"`,
          );
        }
        if (!isSupportedCloudServingProfile(verified.manifest.servingProfile)) {
          throw new Error(
            `[UNSUPPORTED_SERVING_PROFILE] PressMake Cloud Phase 1 does not support servingProfile "${verified.manifest.servingProfile}". Only ${CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES.join(", ")} is supported.`,
          );
        }

        await assertNoSymlinkPath(verified.filesDir, { leaf: "directory" });
        const canonicalFilesDir = await realpath(verified.filesDir);

        const files: CloudPublishManifestFile[] = [];
        let totalBytes = 0;
        for (const file of verified.manifest.files) {
          signal.throwIfAborted();
          const pathCheck = validateSafeRelativeArtifactPath(file.path);
          if (!pathCheck.ok) {
            throw new Error(`[${pathCheck.error.code}] ${pathCheck.error.message}`);
          }
          const mimeCheck = inferAllowedCloudContentType(pathCheck.value);
          if (!mimeCheck.ok) {
            throw new Error(`[${mimeCheck.error.code}] ${mimeCheck.error.message}`);
          }
          const absFilePath = path.join(canonicalFilesDir, pathCheck.value);
          await assertNoSymlinkPath(absFilePath, { leaf: "file" });
          const canonicalFile = await realpath(absFilePath);
          const relCheck = path.relative(canonicalFilesDir, canonicalFile);
          if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
            throw new Error(
              `[PATH_UNSAFE] Sealed artifact file escapes canonical filesDir: ${pathCheck.value}`,
            );
          }
          const normalizedSha = file.sha256Hex.toLowerCase();
          totalBytes += file.bytes;
          files.push({
            path: pathCheck.value,
            bytes: file.bytes,
            sha256Hex: normalizedSha,
            contentType: mimeCheck.value.contentType,
          });
        }

        files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

        const manifestCheck = validatePublishManifest({
          schemaVersion: 1,
          engineId: verified.manifest.engineId,
          servingProfile: verified.manifest.servingProfile,
          entry: verified.manifest.entry,
          artifactDigestHex: rev.artifactDigestHex.toLowerCase(),
          files,
          totalBytes,
        });
        if (!manifestCheck.ok) {
          throw new Error(`[${manifestCheck.error.code}] ${manifestCheck.error.message}`);
        }

        if (req.publication === "public") {
          await ensureCreatorDistribution(host, ctx, rev, artifact, lease, sync.casVersion, signal);
        } else {
          ctx.ledger.assertRevisionPublishable(rev.projectId, rev.revision, { allowPreviewPublish: true });
        }
        const proof = await assertCreatorDistribution(ctx, rev, sync.casVersion);
        const cover = req.includeCover === false ? null :
          (await synchronizeCloudCover(ctx, rev, signal, { verified })).cover;
        host.assertNotClosing(ctx);

        signal.throwIfAborted();
        ctx.ledger.assertActiveLease(rev.projectId, lease.leaseId, lease.workerEpoch);
        return {
          targetKey: creatorTargetKey(proof),
          casVersion: sync.casVersion,
          revision: rev.revision,
          projectId: ctx.project.projectId,
          projectName: ctx.project.name,
          workspaceDir: ctx.canonicalWorkspaceDir,
          engineId: manifestCheck.value.engineId,
          servingProfile: manifestCheck.value.servingProfile,
          sourceRev: rev.sourceRev,
          entry: manifestCheck.value.entry,
          artifactDigestHex: manifestCheck.value.artifactDigestHex,
          artifactDigestLabel: rev.artifactDigestLabel,
          filesDir: canonicalFilesDir,
          totalBytes: manifestCheck.value.totalBytes,
          files: manifestCheck.value.files,
          ...(cover ? { coverImagePath: cover.path, coverSha256Hex: cover.sha } : {}),
        };
      });
    } finally {
      host.safeReleaseMaintenanceLease(ctx, lease.leaseId);
    }
  }, { writesProject: true });
}
