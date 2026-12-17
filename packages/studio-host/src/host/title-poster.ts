import path from "node:path";
import {
  createRestrictedWorkspaceOps, generateCandidateAsset, LedgerConflictError, MAX_IMAGE_BYTES,
  probeImageBytes, readDesignConstraintsFromSourceRev,
} from "@pressmake/core";
import { buildSlotImagePrompt, creatorMediaPolicy, mediaBlocked, projectMediaPolicy } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { GenerateTitlePosterRequestSchema, type GenerateTitlePosterRequest, type SubmitAgentTurnRequest } from "../rpc.js";
import type { OpenProjectSession, StudioHostOpsContext } from "./types.js";

const slotId = "title-backdrop";

async function readPoster(ctx: OpenProjectSession, candidateId: string, signal: AbortSignal) {
  const candidate = ctx.ledger.getAssetCandidate(candidateId);
  if (candidate?.status !== "ready" || candidate.projectId !== ctx.project.projectId ||
      candidate.slotId !== slotId || !candidate.localPath || path.dirname(candidate.localPath) !== ctx.store.candidatesDir) {
    throw new Error("POSTER_UNAVAILABLE");
  }
  const bytes = await createRestrictedWorkspaceOps(ctx.store.candidatesDir).readBytes(path.basename(candidate.localPath), {
    maxFileBytes: MAX_IMAGE_BYTES, signal,
  });
  if (sha256Hex(bytes) !== candidate.contentHash) throw new Error("POSTER_UNAVAILABLE");
  const info = probeImageBytes(bytes, { stillOnly: true });
  return { bytes, info };
}

/** Preview is a paid, journaled candidate. Only Apply can change the game's source. */
export async function generateTitlePosterOp(host: StudioHostOpsContext, raw: GenerateTitlePosterRequest) {
  const req = GenerateTitlePosterRequestSchema.parse(raw);
  const { projectId, turnToken, expectedRevision, expectedCasVersion } = req;
  const ctx = host.requireProject();
  host.assertMatchingProjectId(ctx, projectId, req.projectSessionId);
  host.assertNotClosing(ctx);
  if (ctx.needsRepair) throw new Error("POSTER_UNAVAILABLE");
  if (host.getActiveTurnCtx() || [...host.pendingWrites].some(write => write.writesProject)) throw new Error("PROJECT_BUSY");
  const checkRevision = () => {
    if (ctx.ledger.getProjectSyncState(projectId)?.activeAttemptId) throw new Error("PROJECT_BUSY");
    const base = host.resolveCurrentSourceRev(ctx);
    if (base.revision !== expectedRevision || base.casVersion !== expectedCasVersion) {
      throw new LedgerConflictError("Stale poster preview");
    }
    return base.sourceRev;
  };
  return host.trackProjectWrite(ctx, turnToken, async ({ signal }) => {
    const sourceRev = checkRevision();
    await host.verifyActiveWorkspace(ctx, sourceRev, signal);
    const constraints = await readDesignConstraintsFromSourceRev(ctx.store, sourceRev);
    const project = ctx.project;
    const currentPolicy = () => ctx.ledger.getProject(projectId)?.mediaPolicy ?? project.mediaPolicy;
    const stored = currentPolicy();
    const prior = projectMediaPolicy(constraints?.creatorRequest, stored);
    const policy = creatorMediaPolicy("", { prior, approvedRules: [
      { source: "image", effect: "allow", origin: "creator", evidence: "Generate Title Poster" },
    ] });
    if (mediaBlocked(policy, "image", { slot: slotId })) throw new Error("CREATOR_MEDIA_RESTRICTED");
    const handle = await host.mediaProviderFactory?.({ projectId, turnToken, caller: "workbench" });
    if (!handle) throw new Error("IMAGE_PROVIDER_REQUIRED");
    const { provider, modelName, providerAccountId } = handle;
    const prompt = buildSlotImagePrompt({
      slot: { slotId, kind: "poster" }, constraints, projectName: project.name,
      basePrompt: [
        "Create distinctive text-free 16:9 key art for the title screen. Use one clear focal point and cinematic depth.",
        "Leave quiet negative space for the title above and the Start button below. No typography or interface elements.",
        project.worldTheme && "World: " + project.worldTheme,
        project.lookPreset && "Look: " + project.lookPreset,
        "Genre: " + (constraints?.archetypeId ?? project.archetypeId ?? project.skeletonId),
      ].filter(Boolean).join("\n"),
    });
    signal.throwIfAborted();
    checkRevision();
    const idempotencyKey = "poster-" + turnToken;
    const candidate = await generateCandidateAsset({
      projectId, provider, modelName, ledger: ctx.ledger, store: ctx.store, signal,
      request: { slotId, prompt, providerAccountId, idempotencyKey, aspectRatio: "16:9",
        transparentBackground: false, references: [] },
    });
    if (candidate.status !== "ready") {
      signal.throwIfAborted();
      throw new Error(candidate.errorMessage ?? "POSTER_UNAVAILABLE");
    }
    const { candidateId } = candidate;
    ctx.ledger.upsertAssetGenerationOp({
      projectId, providerAccountId, idempotencyKey, logicalFingerprint: candidate.requestFingerprint,
      slotId, candidateId, provider: candidate.provider, model: candidate.model, costUsd: candidate.costUsd ?? 0,
      generationInput: { effectivePrompt: prompt, provider: provider.id, model: modelName,
        aspectRatio: "16:9", transparentBackground: false, previewOnly: true },
    });
    const { bytes, info } = await readPoster(ctx, candidateId, signal);
    const source = await ctx.store.openSourceSnapshot(sourceRev);
    const preferred = "assets/title-backdrop" + info.extension;
    const relPath = source.files.some(file => file.path.toLowerCase() === preferred)
      ? "assets/title-backdrop-" + candidateId + info.extension : preferred;
    signal.throwIfAborted();
    checkRevision();
    // An intervening turn may have changed permissions without committing a revision.
    if (JSON.stringify(currentPolicy()) !== JSON.stringify(stored)) throw new LedgerConflictError("Stale poster preview");
    ctx.ledger.setCreatorMediaPolicy(projectId, policy, expectedCasVersion);
    project.mediaPolicy = policy;
    ctx.titlePoster = { candidateId, expectedRevision, expectedCasVersion, relPath };
    return { candidateId, relPath, width: info.width, height: info.height,
      dataUrl: "data:" + info.mediaType + ";base64," + bytes.toString("base64") };
  });
}

/** Materialize only the current preview, only inside the isolated edit attempt.
 * A retry may find identical bytes. Never replace an unrelated existing file. */
export async function stageTitlePoster(ctx: OpenProjectSession, req: SubmitAgentTurnRequest,
  workspaceDir: string, signal: AbortSignal) {
  const pin = ctx.titlePoster;
  if (!pin || pin.candidateId !== req.titlePosterCandidateId || pin.expectedRevision !== req.expectedRevision ||
      pin.expectedCasVersion !== req.expectedCasVersion || workspaceDir === ctx.canonicalWorkspaceDir) {
    throw new LedgerConflictError("Stale poster preview");
  }
  const { relPath } = pin;
  const { bytes, info } = await readPoster(ctx, pin.candidateId, signal);
  await createRestrictedWorkspaceOps(workspaceDir).writeBytes(relPath, bytes, {
    maxFileBytes: MAX_IMAGE_BYTES, expectedBaseHash: null, signal,
  });
  return `Use the existing ${relPath} (${info.width}x${info.height}, sha256 ${sha256Hex(bytes)}) as a poster slot in src/assets.manifest.json. Render it behind the existing title screen controls. Do not generate or redraw artwork. Keep gameplay unchanged.`;
}
