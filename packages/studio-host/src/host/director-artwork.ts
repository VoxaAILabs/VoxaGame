import { computeCanonicalFingerprint, sha256Hex } from "@pressmake/protocol/node";
import { randomUUID } from "node:crypto";
import { mediaPermissionDigest, probeImageBytes } from "@pressmake/core";
import { authorStudy } from "@pressmake/core/authoring";
import { creatorTargets, type AuthorTarget } from "./author-references.js";
import { MAX_REFERENCE_IMAGE_RAW_BYTES, mediaBlocked, mediaDecision, type UserPromptImageAttachment } from "@pressmake/protocol";
import { readCreatorMediaLimits, type DesignConstraints } from "@pressmake/protocol";
import path from "node:path";
import { DirectorAsyncMediaBridge } from "../director/director-async-media-bridge.js";
import type { OpenProjectSession, StudioHostOpsContext } from "./types.js";

/**
 * Compatibility facade bridging turn-level director artwork hooks into the unified
 * project-level `DirectorAsyncMediaBridge` (no separate 90-second turn-coupled side-chain).
 */
export function startDirectorArtwork(params: {
  host: Pick<StudioHostOpsContext, "mediaProviderFactory">;
  ctx: OpenProjectSession;
  constraints: DesignConstraints;
  originalRequest?: string;
  turnToken: string | undefined;
  signal: AbortSignal;
}) {
  const { host, ctx, constraints, turnToken } = params;
  if (mediaBlocked(ctx.project.mediaPolicy, "model3d") && mediaDecision(ctx.project.mediaPolicy, "image") !== "allow") return undefined;
  if (readCreatorMediaLimits("", ctx.project.mediaPolicy).blocked.includes("image") || !host.mediaProviderFactory) return undefined;
  if ([constraints.creatorRequest, params.originalRequest].some(request =>
    request && readCreatorMediaLimits(request).blocked.includes("image"),
  )) return undefined;
  // A visual study must never become a background texture or a managed slot.
  const assetPlan = (constraints.directorSpec?.assetPlan ?? []).filter(item =>
    item.id !== "director-mood-backdrop" && !/参考图?|概念图|关键画面|\b(reference|concept|key[ -]?frame|mood[ -]?board)\b/iu.test(item.role));
  if (assetPlan.length === 0) return undefined;

  const bridge = ctx.directorMediaBridge ??= new DirectorAsyncMediaBridge({
    journalDbPath: path.join(ctx.metaDir, "director-media.sqlite"),
    detachFromTurnCancellation: true,
  });
  const enqueued = bridge.enqueuePlannedArtwork({
    projectId: ctx.project.projectId,
    ledger: ctx.ledger,
    store: ctx.store,
    mediaProviderFactory: host.mediaProviderFactory,
    assetPlan,
    constraints,
    ...(constraints.creatorRequest ? { creatorRequest: constraints.creatorRequest } : {}),
    ...(turnToken ? { turnToken } : {}),
    signal: params.signal,
    maxItems: 1,
  });

  const job = enqueued.jobs[0];
  if (!job) {
    return undefined;
  }

  let closed = false;
  return {
    jobId: job.jobId,
    slotId: job.slotId,
    fallback: job.fallback,
    guidance: enqueued.guidance,
    bridge,
    async apply(workspaceDir: string) {
      if (closed || params.signal.aborted) return;
      const current = bridge.getJob(job.jobId);
      if (!current?.candidate || current.candidate.status !== "ready") return;
      try {
        await bridge.adoptReadyCandidate({ jobId: job.jobId, workspaceDir, signal: params.signal });
      } catch {
        // Optional artwork never blocks a build; the declared fallback stays authoritative.
      }
    },
    close() {
      closed = true;
    },
  };
}

/** No operation is submitted here. A desktop author may have already requested
 * a composition via generate_image. Only collect that exact, completed receipt.
 * Keep the reader in the originating turn's closure, never in shared job state. */
export function authorTargets(params: {
  host: Pick<StudioHostOpsContext, "mediaProviderFactory" | "getActiveProject" | "getMediaContext">;
  ctx: OpenProjectSession;
  images?: readonly UserPromptImageAttachment[] | undefined;
  originalRequest: string;
  initial: boolean;
  turnToken: string | undefined;
  signal: AbortSignal;
}) {
  const { ctx, host, originalRequest, signal, turnToken } = params;
  const { projectId, mediaPolicy } = ctx.project;
  const supplied = creatorTargets(params.images, mediaPolicy);
  if (!supplied.length && (params.images?.length || !params.initial || !host.mediaProviderFactory ||
      !authorStudy(mediaPolicy, "initial", originalRequest))) return;
  const session = ctx.projectSessionId;
  const permission = mediaPermissionDigest(mediaPolicy);
  const current = () => !signal.aborted && host.getActiveProject() === ctx && ctx.project.projectId === projectId &&
    ctx.projectSessionId === session && permission === mediaPermissionDigest(ctx.project.mediaPolicy);
  return {
    images: supplied.map(t => t.image),
    async read(attemptId: string): Promise<AuthorTarget[]> {
      if (!current()) return [];
      if (supplied.length) return supplied;
      try {
        const study = authorStudy(ctx.project.mediaPolicy, attemptId, originalRequest);
        const media = host.getMediaContext?.();
        if (!study || media?.projectId !== projectId) return [];
        const { outputPath, viewport } = study;
        const idempotencyKey = computeCanonicalFingerprint({ scope: turnToken ?? attemptId, kind: "image", outputPath });
        const lookup = () => media.mediaJobJournal.getJobByOperationId(projectId, "image", idempotencyKey);
        const job = lookup();
        if (job?.status !== "completed" || !job.contentHash || job.collectionOptions?.outputPath !== outputPath ||
            mediaBlocked(ctx.project.mediaPolicy, "reference", { provider: job.providerId, slot: outputPath })) return [];
        const handle = await host.mediaProviderFactory?.({ projectId, turnToken, caller: "director" });
        if (!current() || !handle?.provider.fetchJobArtifact) return [];
        const result = await handle.provider.fetchJobArtifact({ providerAccountId: handle.providerAccountId, idempotencyKey }, signal);
        const bytes = Buffer.from(result.bytes);
        const info = probeImageBytes(bytes, { maxBytes: MAX_REFERENCE_IMAGE_RAW_BYTES, stillOnly: true });
        const latest = lookup();
        if (!current() || !latest || latest.jobId !== job.jobId || latest.version !== job.version ||
            latest.status !== "completed" || latest.contentHash !== job.contentHash || info.mediaType !== result.mediaType ||
            job.mediaType !== info.mediaType || sha256Hex(bytes) !== job.contentHash) return [];
        return [{
          image: { id: randomUUID(), name: "Generated composition study", mediaType: result.mediaType,
            dataUrl: "data:" + result.mediaType + ";base64," + bytes.toString("base64") },
          reference: { number: 1, source: "generated-study", width: info.width, height: info.height, sha256Hex: job.contentHash, viewport, phase: "action" },
        }];
      } catch {
        return [];
      }
    },
  };
}
