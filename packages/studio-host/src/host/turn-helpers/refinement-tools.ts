import type { CandidateTargets } from "./author-shots.js";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { LedgerConflictError } from "@pressmake/core";
import type {
  OpenProjectSession, StudioCodingSessionFactoryParams, StudioHostOpsContext, StudioPlaySessionActionRequest,
} from "../types.js";
import type { createStagedAssetProducer } from "../creation-job-ops.js";
import { playtestCandidateWorkspaceOp } from "./playtest-evidence.js";

/** One grant per author invocation, including repairs. No author evidence enters the seal cache. */
export function refinementTools(
  host: StudioHostOpsContext, ctx: OpenProjectSession, workspace: string,
  assets: ReturnType<typeof createStagedAssetProducer>, brief: string,
  signal: AbortSignal, current: () => boolean, authorTargets?: CandidateTargets,
) {
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  const sessionIds = new Set<string>();
  type Request = StudioPlaySessionActionRequest & { sourceRevocationSignal?: AbortSignal; replayOnRefresh?: boolean };
  type Trace = NonNullable<Request["actions"]>;
  const sessions = new Map<string, {
    candidateSourceDigest: string; artifactDigestHex: string;
    settings: Pick<Request, "seed" | "sceneId" | "viewport">;
    trace: Trace | null;
  }>();
  // Serialize opens, replacements and input history within this grant.
  let queue = Promise.resolve();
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
  async function play(args: Request) {
    const signal = AbortSignal.any([active, args.signal, args.sourceRevocationSignal].filter((s): s is AbortSignal => !!s));
    const invoke = (request: StudioPlaySessionActionRequest) => {
      check(args.candidateWorkspaceDir);
      signal.throwIfAborted();
      return host.handlePlaySessionAction({ ...request, signal, candidateWorkspaceDir: workspace },
        { sessionIds, signal, beforeBuild: prepareSnapshot });
    };
    const id = args.sessionId?.trim();
    const previous = id ? sessions.get(id) : undefined;
    if (args.action !== "open" && (id || args.action !== "close") && (!id || !previous || !sessionIds.has(id))) {
      return { action: args.action, ok: false, errorMessage: "Unknown or retired refinement session" };
    }
    if (args.action === "close") {
      const result = await invoke(args);
      if (result.ok) {
        if (id) sessions.delete(id);
        else sessions.clear();
      }
      return result;
    }
    const currentDigest = async () => {
      if (await realpath(workspace) !== path.resolve(workspace)) throw new LedgerConflictError("Refinement workspace was redirected");
      const digest = await ctx.store.computeSourceDigest(workspace, signal);
      check();
      signal.throwIfAborted();
      return digest;
    };
    const digest = await currentDigest();
    if (args.expectedCandidateSourceRev && args.expectedCandidateSourceRev !== digest) {
      throw new LedgerConflictError("Stale refinement source digest");
    }
    let sid = id;
    const refresh = args.action !== "open" && previous && previous.candidateSourceDigest !== digest;
    const replay = refresh && args.replayOnRefresh ? previous.trace : [];
    if (!replay) throw new LedgerConflictError("Cannot replay an incomplete, debug or oversized input trace");
    const ensureBound = async (result: Awaited<ReturnType<typeof invoke>>) => {
      if (!sid || result.sessionId !== sid || !sessionIds.has(sid) || await currentDigest() !== digest) {
        throw new LedgerConflictError("Missing or stale play session source or identity");
      }
      const source = sessions.get(sid);
      if (!source || source.candidateSourceDigest !== digest ||
          (result.candidateSourceDigest && result.candidateSourceDigest !== digest) ||
          (result.artifactDigestHex && result.artifactDigestHex !== source.artifactDigestHex)) {
        throw new LedgerConflictError("Play session does not match the current candidate");
      }
      return source;
    };
    if (args.action === "open" || refresh) {
      const settings = refresh ? previous.settings : {
        ...(args.seed !== undefined ? { seed: args.seed } : {}),
        ...(args.sceneId ? { sceneId: args.sceneId } : {}),
        ...(args.viewport ? { viewport: args.viewport } : {}),
      };
      const owned = new Set(sessionIds);
      const opened = await invoke({ action: "open", ...settings, expectedCandidateSourceRev: digest });
      sid = opened.sessionId;
      if (!sid && !opened.ok) return { ...opened, action: args.action };
      if (!sid || owned.has(sid) || !sessionIds.has(sid) || sessions.has(sid)) {
        throw new LedgerConflictError("Invalid replacement play session identity");
      }
      try {
        if (opened.candidateSourceDigest !== digest || !opened.artifactDigestHex || await currentDigest() !== digest) {
          throw new LedgerConflictError("Stale refinement build");
        }
        sessions.set(sid, { candidateSourceDigest: digest, artifactDigestHex: opened.artifactDigestHex, settings, trace: [] });
        if (refresh && id) {
          const retired = await invoke({ action: "close", sessionId: id });
          if (!retired.ok || retired.sessionId !== id) throw new LedgerConflictError("Failed to retire previous session");
          sessions.delete(id);
        }
      } catch (error) {
        sessions.delete(sid);
        sessionIds.delete(sid);
        await host.getPlaySessionManager()?.close({ sessionId: sid }).catch(() => {});
        await host.cleanupPlaySessionTmpDir(sid);
        throw error;
      }
      if (args.action === "open" || !opened.ok) {
        await ensureBound(opened);
        return { ...opened, action: args.action, ...(refresh ? { refreshedFrom: id } : {}) };
      }
      if (replay.length) {
        // Reproduce the input clock, including any post-release interval. Old observations
        // do not describe the fresh build and must not consume its image budget.
        const actions = replay.map(step => {
          if (!("samples" in step) || !step.samples?.length) return step;
          const { samples, ...input } = step;
          const offsetMs = Math.max(...samples.map(s => s.phase === "after" ? s.offsetMs ?? 0 : 0));
          return offsetMs ? { ...input, samples: [{ phase: "after" as const, offsetMs, screenshot: false }] } : input;
        });
        const replayed = await invoke({ action: "act", sessionId: sid, actions });
        const source = await ensureBound(replayed);
        if (!replayed.ok || replayed.actionResults?.length !== replay.length || replayed.actionResults.some(step => !step.ok)) {
          source.trace = null;
          return { ...replayed, ok: false, refreshedFrom: id, replayFailed: true, candidateSourceDigest: digest,
            artifactDigestHex: source.artifactDigestHex, errorMessage: replayed.errorMessage ?? "Replay failed" };
        }
        source.trace = replay.slice();
      }
    }
    const result = await invoke({ ...args, sessionId: sid! });
    const source = await ensureBound(result);
    if (args.action === "act" && source.trace) {
      const steps = args.actions ?? [];
      source.trace = result.ok && result.actionResults?.length === steps.length && result.actionResults.every(step => step.ok) &&
        source.trace.length + steps.length <= 25 && !steps.some(step => step.type === "debug")
        ? [...source.trace, ...structuredClone(steps)] : null;
    }
    return { ...result, candidateSourceDigest: digest, artifactDigestHex: source.artifactDigestHex,
      ...(refresh ? { refreshedFrom: id, replayedSteps: replay.length } : {}) };
  }

  const callbacks = {
    produceStageAsset: spec => guarded(undefined, () => assets.produceAsset(spec, workspace)),
    playtestCandidate: opts => guarded(opts?.candidateWorkspaceDir, async () => {
      const verification = AbortSignal.any([active, opts?.signal, opts?.sourceRevocationSignal, opts?.evidenceCancelSignal]
        .filter((s): s is AbortSignal => !!s));
      const result = await playtestCandidateWorkspaceOp(host, {
        candidateWorkspaceDir: workspace, privateCandidate: true, trustedCreatorRequest: brief, probeRequired: true,
        signal: verification, ...(authorTargets ? { authorTargets } : {}),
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
    playSession: (args: Request) => {
      const work = queue.then(() => guarded(args.candidateWorkspaceDir, () => play(args)));
      queue = work.then(() => {}, () => {});
      return work;
    },
  } satisfies Required<Pick<StudioCodingSessionFactoryParams, "produceStageAsset" | "playSession" | "playtestCandidate">>;

  return {
    callbacks,
    async drain() {
      lifetime.abort(new LedgerConflictError("Refinement authoring ended"));
      await queue;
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
