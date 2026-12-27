import { randomUUID } from "node:crypto";
import { LedgerConflictError, mediaPermissionDigest } from "@pressmake/core";
import {
  canonicalJson, summarizeGameplayRule, type CreationJobReceipt, type DesignConstraints, type RevisionRecord,
} from "@pressmake/protocol";
import { CreationJobManager } from "../../director/creation-job.js";
import type { SubmitAgentTurnRequest } from "../../rpc.js";
import type { OpenProjectSession, StudioHostOpsContext } from "../types.js";
import { checkedDirectionHead } from "./direction-repair.js";

const prompts = ["在本机重测并保存修复稿", "Retest and save the repair locally"];
const allowed = new Set(["projectId", "projectSessionId", "expectedRevision", "expectedCasVersion", "prompt", "turnToken",
  "gameplayRepairSourceRev", "applyVerifiedRepair", "verificationTrack", "maxAiRepairRounds"]);

export function localRepairRequested(req: SubmitAgentTurnRequest) {
  if (!("applyVerifiedRepair" in req) || req.applyVerifiedRepair !== true) return false;
  if (!req.projectSessionId || !req.gameplayRepairSourceRev || !prompts.includes(req.prompt) ||
      Object.keys(req).some(k => !allowed.has(k) && req[k as keyof SubmitAgentTurnRequest] !== undefined) ||
      (req.maxAiRepairRounds ?? 0) !== 0 || (req.verificationTrack ?? "full_gate") !== "full_gate")
    throw new LedgerConflictError("Select the repair alone for a full local replay.");
  return true;
}

/** A separate explicit edit, never a continuation of the frozen writer.
 * Restore uses the existing session snapshot and skips the provider entirely. */
export async function applyRepair(host: StudioHostOpsContext, ctx: OpenProjectSession, req: SubmitAgentTurnRequest,
  abortController: AbortController, turnToken: string | undefined, job: CreationJobReceipt, revision: RevisionRecord,
  design: DesignConstraints, proposed: boolean,
  copy: (source: string, workspace: string, signal: AbortSignal) => Promise<void>) {
  const { projectId, expectedCasVersion, expectedRevision } = req;
  const { signal } = abortController;
  const pin = job.refinementDraft!;
  const editor = host.getCreatorSession?.();
  const previous = ctx.ledger.getEvidence(revision.evidenceId);
  const current = () => {
    signal.throwIfAborted();
    const sync = ctx.ledger.getProjectSyncState(projectId);
    const progress = ctx.ledger.creationProgress(projectId)?.snapshot;
    const owner = job.initialAttemptId;
    if (!owner || owner !== job.checkpoint?.attemptId || host.getActiveProject() !== ctx || host.closingProjects.has(ctx) ||
        req.projectSessionId !== ctx.projectSessionId || !sync || sync.previewRev !== expectedRevision ||
        sync.casVersion !== expectedCasVersion || sync.syncedCasVersion !== sync.casVersion || sync.pendingSyncSourceRev ||
        ctx.draftPreview || ctx.activeCreationJob || !editor || host.getCreatorSession?.() !== editor || editor.isClosed() ||
        editor.hasUnsealedEdits() || editor.getBaseSourceRev() !== revision.sourceRev || editor.getBaseCasVersion() !== expectedCasVersion ||
        !progress?.terminal || progress.jobId !== job.jobId || !progress.gameplayRepair?.localRetest ||
        progress.gameplayRepair.sourceRev !== pin.sourceRev || progress.evidenceId !== revision.evidenceId ||
        ctx.ledger.workingHeadForReview(projectId, owner, revision, expectedCasVersion) !== pin.sourceRev ||
        mediaPermissionDigest(job.mediaPolicy) !== mediaPermissionDigest(ctx.project.mediaPolicy))
      throw new LedgerConflictError("The repair or workspace changed. Check the current version and unsaved edits.");
    return sync.workerEpoch;
  };
  if (!previous || !editor || pin.authorRound !== 0 || !pin.ruleQuote || !job.originalPrompt ||
      [...host.pendingWrites].some(w => w.ctx === ctx && w.writesProject && w.abortController !== abortController))
    throw new LedgerConflictError("Local repair unavailable for this version.");
  const workerEpoch = current();
  const checkOwner = async () => {
    const saved = (await CreationJobManager.load(ctx.canonicalWorkspaceDir))?.getReceipt();
    if (!saved || canonicalJson(saved) !== canonicalJson(job) || current() !== workerEpoch)
      throw new LedgerConflictError("The selected repair is no longer current.");
  };
  return host.runOrchestratedTurn({
    ctx, kind: "edit", turnToken, abortController, verificationTrack: "full_gate", maxAiRepairRounds: 0,
    restoreTurn: async (workspace, abort) => {
      await checkOwner();
      const staged = await ctx.store.createIsolatedStagingFromSourceRev(pin.sourceRev, { signal: abort });
      try {
        await copy(staged.stagingWorkspace, workspace, abort);
        await ctx.store.verifyWorkspaceMatchesSourceRev(workspace, pin.sourceRev);
      } finally {
        await staged.cleanup();
      }
    },
    verifyCandidateArtifact: (built, source) => {
      current();
      if (pin.sourceRev !== source || pin.artifactDigestHex !== built.artifactDigestHex)
        throw new LedgerConflictError("The repair no longer builds to the selected version.");
    },
    repairReplay: {
      job,
      async verify(evidence) {
        const matched = proposed
          ? await checkedDirectionHead(ctx, revision, previous, pin.sourceRev, {
              evidence, evidenceBaseDir: ctx.store.storeRoot, artifactDigestHex: pin.artifactDigestHex,
            }, signal, false, job)
          : summarizeGameplayRule(evidence, { design, artifactDigestHex: pin.artifactDigestHex, sourceRev: pin.sourceRev,
              viewports: previous.environments.map(e => e.viewportId) }).status === "passed";
        if (!matched) throw new Error("The measured gameplay improvement did not repeat. Kept the current version.");
        await checkOwner();
      },
    },
    command: {
      commandId: "studio-repair-" + randomUUID(), projectId, workerEpoch, kind: "edit",
      expectedRevision, expectedCasVersion, prompt: req.prompt, verificationTrack: "full_gate",
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    },
  });
}
