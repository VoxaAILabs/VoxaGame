import path from "node:path";
import { mkdir, rm } from "node:fs/promises";
import { buildPlaytestProfileWithDesignProbes, createTempWorkspace } from "@pressmake/core";
import { canonicalJson, mediaBlocked, type DesignConstraints, type PlaytestEvidence, type RevisionRecord } from "@pressmake/protocol";
import { actionRuns } from "../../verification/action-frames.js";
import type { OpenProjectSession, StudioHostOpsContext } from "../types.js";
import { experienceReviewOptions, readExperience, type CheckedExperience } from "./experience-review.js";

export const readSourceExperience: (
  ev: PlaytestEvidence, root: string, request: Parameters<typeof readExperience>[2], signal: AbortSignal, sourceRev: string,
) => ReturnType<typeof readExperience> = readExperience;

/** An earlier release may have saved only the representative replay. Discover
 * local controls once before asking for an edit. This ephemeral diagnostic
 * cannot be attached to a verdict or change a previous blind slot number. */
export async function supplementActionDiagnostics(host: StudioHostOpsContext, ctx: OpenProjectSession,
  revision: RevisionRecord, proof: PlaytestEvidence, design: DesignConstraints | null | undefined,
  previous: CheckedExperience | undefined, signal: AbortSignal, current: () => boolean) {
  const request = experienceReviewOptions(ctx, design).experienceReviewRequest;
  if (!request || !("discoverActions" in request) || !request.discoverActions ||
      !ctx.project.mediaPolicy || mediaBlocked(ctx.project.mediaPolicy, "local") ||
      (previous && actionRuns(previous).length) || !current() ||
      revision.artifactDigestHex !== proof.artifactDigestHex ||
      (revision.artifactSourceRev && revision.artifactSourceRev !== revision.sourceRev)) return previous;
  const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
  if (!policy) return previous;
  const profile = buildPlaytestProfileWithDesignProbes(policy.profile, design);
  if (canonicalJson(profile.experienceProbe ?? null) !== canonicalJson(proof.experienceProbe ?? null)) return previous;
  const root = await createTempWorkspace("pm-action-diagnostic-");
  try {
    signal.throwIfAborted();
    const artifact = await host.loadVerifiedBuiltArtifact(ctx, revision, { signal });
    if (artifact.artifactDigestHex !== proof.artifactDigestHex || artifact.builtFromSourceRev !== revision.sourceRev) return previous;
    const evidenceOutputDir = path.join(root, "evidence");
    await mkdir(evidenceOutputDir, { mode: 0o700 });
    signal.throwIfAborted();
    if (!current()) return previous;
    const local = { ...request, audio: "unavailable" as const };
    const result = await host.playtest.run({ artifact, profile, seed: proof.seed, startSceneId: proof.startSceneId,
      signal, experienceReviewRequest: local, evidenceBaseDir: root, evidenceOutputDir });
    if (!current() || result.artifactDigestHex !== proof.artifactDigestHex || result.seed !== proof.seed ||
        result.startSceneId !== proof.startSceneId || result.testSuiteVersion !== host.playtest.suiteVersion ||
        canonicalJson(result.experienceProbe ?? null) !== canonicalJson(proof.experienceProbe ?? null)) return previous;
    const fresh = await readSourceExperience(result, root, local, signal, revision.sourceRev);
    if (!fresh || !current()) return previous;
    const actions = actionRuns(fresh).filter(run => run.status !== "observed");
    if (!actions.length) return previous;
    return { ...(previous ?? { artifactDigestHex: proof.artifactDigestHex,
      frames: [], views: [], issues: [] }), actions } as CheckedExperience;
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}
