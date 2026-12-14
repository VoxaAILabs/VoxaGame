import { realpath } from "node:fs/promises";
import path from "node:path";
import { LedgerConflictError } from "@pressmake/core";
import type {
  OpenProjectSession, StudioCodingSessionFactoryParams, StudioHostOpsContext,
} from "../types.js";
import type { createStagedAssetProducer } from "../creation-job-ops.js";
import { playtestCandidateWorkspaceOp } from "./playtest-evidence.js";

/** One grant per author invocation, including repairs. No author evidence enters the seal cache. */
export function refinementTools(
  host: StudioHostOpsContext, ctx: OpenProjectSession, workspace: string,
  assets: ReturnType<typeof createStagedAssetProducer>, brief: string,
  signal: AbortSignal, current: () => boolean,
) {
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  const sessionIds = new Set<string>();
  const sessions = new Map<string, { candidateSourceDigest: string; artifactDigestHex?: string }>();
  const pending = new Set<Promise<unknown>>();
  function check(requested?: string) {
    active.throwIfAborted();
    if (!current() || host.getActiveProject() !== ctx || (requested !== undefined && requested !== workspace)) {
      throw new LedgerConflictError("Invalid or expired refinement workspace grant");
    }
  }
  function guarded<T>(requested: string | undefined, fn: () => Promise<T>): Promise<T> {
    const work = (async () => {
      check(requested);
      if (await realpath(workspace) !== path.resolve(workspace)) throw new Error("Refinement workspace was redirected");
      check(requested);
      const result = await fn();
      check(requested);
      return result;
    })();
    pending.add(work);
    return work.finally(() => { pending.delete(work); });
  }
  const prepareSnapshot = (copy: string) => assets.checkStagedAssets(copy);
  const callbacks: Required<Pick<StudioCodingSessionFactoryParams, "produceStageAsset" | "playSession" | "playtestCandidate">> = {
    produceStageAsset: spec => guarded(undefined, () => assets.produceAsset(spec, workspace)),
    playtestCandidate: opts => guarded(opts?.candidateWorkspaceDir, async () => {
      const verification = AbortSignal.any([active, opts?.signal, opts?.sourceRevocationSignal, opts?.evidenceCancelSignal]
        .filter((s): s is AbortSignal => !!s));
      const result = await playtestCandidateWorkspaceOp(host, {
        candidateWorkspaceDir: workspace, privateCandidate: true, trustedCreatorRequest: brief, probeRequired: true,
        signal: verification,
        ...(opts?.seed !== undefined ? { seed: opts.seed } : {}),
        ...(opts?.sceneId ? { sceneId: opts.sceneId } : {}),
        ...(opts?.viewports ? { viewports: opts.viewports } : {}),
        prepareSnapshot,
      });
      verification.throwIfAborted();
      if (opts?.expectedCandidateSourceRev && result.candidateSourceDigest !== opts.expectedCandidateSourceRev) {
        throw new LedgerConflictError("Stale refinement source digest");
      }
      return result;
    }),
    playSession: args => guarded(args.candidateWorkspaceDir, async () => {
      const sessionSignal = args.sourceRevocationSignal ? AbortSignal.any([active, args.sourceRevocationSignal]) : active;
      sessionSignal.throwIfAborted();
      const id = args.sessionId?.trim();
      const previous = id && sessions.get(id);
      if (args.action !== "open" && args.action !== "close" && previous &&
          await ctx.store.computeSourceDigest(workspace, active) !== previous.candidateSourceDigest) {
        throw new LedgerConflictError("Candidate edited. Close and reopen the play session to capture the new source.");
      }
      check();
      const result = await host.handlePlaySessionAction(
        { ...args, candidateWorkspaceDir: workspace },
        { sessionIds, signal: sessionSignal, beforeBuild: prepareSnapshot },
      );
      if (result.ok && args.action === "open" && result.sessionId && result.candidateSourceDigest) {
        sessions.set(result.sessionId, {
          candidateSourceDigest: result.candidateSourceDigest,
          ...(result.artifactDigestHex ? { artifactDigestHex: result.artifactDigestHex } : {}),
        });
      }
      if (args.action === "close") {
        if (id) sessions.delete(id);
        else sessions.clear();
      }
      const source = result.sessionId && sessions.get(result.sessionId);
      if (result.ok && args.action !== "close" && (!source ||
          (args.expectedCandidateSourceRev && args.expectedCandidateSourceRev !== source.candidateSourceDigest))) {
        throw new LedgerConflictError("Missing or stale play session source");
      }
      return source ? { ...result, ...source } : result;
    }),
  };

  return {
    callbacks,
    async drain() {
      lifetime.abort(new LedgerConflictError("Refinement authoring ended"));
      await Promise.allSettled(pending);
      await Promise.allSettled([...sessionIds].map(async sessionId => {
        try { await host.getPlaySessionManager()?.close({ sessionId }); }
        finally { await host.cleanupPlaySessionTmpDir(sessionId); }
      }));
      sessions.clear();
      sessionIds.clear();
    },
  };
}
