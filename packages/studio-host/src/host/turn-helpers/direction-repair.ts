import { verifyDesignConstraintsPreserved, readDesignConstraintsFromSourceRev } from "@pressmake/core";
import {
  canonicalJson, directionObservation, directionProbe, hasPlayableCheckpointEvidence, mediaBlocked,
  type CreationJobReceipt, type DesignConstraints, type ExperienceReviewView, type PlaytestEvidence, type RevisionRecord,
} from "@pressmake/protocol";
import type { CachedVerifiedCandidatePlaytest, OpenProjectSession } from "../types.js";
import { experienceReviewOptions, readExperience } from "./experience-review.js";
import { assessRefinementPerformance } from "./refinement-decision.js";

// A host label, never free-form game or model text in the workbench's continue command.
export function directionLabel(design: DesignConstraints, english: boolean) {
  switch (design.playDirection?.compare) {
    case "omit-last": return english ? "Effect of the last input" : "最后一步的操作反馈";
    case "repeat-first": return english ? "Effect of changing controls" : "换一种操作的反馈";
    case "quick": return english ? "Effect of release timing" : "松手时机的反馈";
  }
}

export function sameDirection(base: DesignConstraints, next: DesignConstraints) {
  const signature = (d: DesignConstraints) => canonicalJson({
    direction: d.playDirection ?? null, probe: d.experienceProbe ?? null, rule: d.gameplayRule ?? null,
    checks: d.regressionProbes ?? [],
    actions: d.actionProbes ?? [],
  });
  return !!directionProbe(base) && signature(base) === signature(next);
}

function corroborated(view: ExperienceReviewView, design: DesignConstraints, same: boolean) {
  const primary = design.experienceProbe;
  const other = directionProbe(design);
  if (!primary?.metric || !other) return false;
  const { name, equals } = primary.metric;
  for (const run of ["primary", "alternative"] as const) {
    const probe = run === "primary" ? primary : other;
    const path = probe[view.viewportId] ?? probe.mobile;
    const frames = view.frames.filter(f => f.run === run);
    const first = frames.find(f => f.role === "before");
    const end = frames.find(f => f.role === (run === "primary" ? "after" : "alternative"));
    if (!first || first.phase !== "playing" || first.tick == null || end?.tick == null || first.tick >= end.tick ||
        !frames.some(f => f.role === "during") || (end.changedFraction ?? 0) <= 0 || end.sha256Hex === first.sha256Hex ||
        !path.every((step, index) => step.type === "wait" || view.inputs.some(edge => edge.run === run &&
          edge.step === index && edge.atMs >= 0 && edge.atMs <= end.atMs + end.uncertaintyMs))) return false;
    const reached = end.changes.some(c => c.name === name && c.from != null && c.from !== equals && c.to === equals);
    if (reached !== (run === "primary" || same)) return false;
  }
  return true;
}

type Replay = { design: DesignConstraints; evidence: PlaytestEvidence; sourceRev: string };

/** A hypothesis gets a private retry only. Require comparable full checks
 * and two independent devices. Neither an omitted metric nor animation alone
 * is a counterexample. Read and hash the associated media before calling. */
export function directionGain(before: Replay, after: Replay) {
  const a = before.evidence, b = after.evidence;
  if (!sameDirection(before.design, after.design) || before.sourceRev === after.sourceRev ||
      a.evidenceId === b.evidenceId || a.artifactDigestHex === b.artifactDigestHex ||
      a.seed !== b.seed || a.startSceneId !== b.startSceneId || a.testSuiteVersion !== b.testSuiteVersion ||
      !a.environments.some(e => e.viewportId === "desktop") || !a.environments.some(e => e.viewportId !== "desktop") ||
      a.environments.length !== b.environments.length) return false;
  let improved = false;
  for (const { design, evidence: ev, sourceRev } of [before, after]) {
    const review = ev.experienceReview;
    if (!hasPlayableCheckpointEvidence(ev) || ev.verificationTrack !== "full_gate" ||
        ev.pageErrors.length || ev.consoleErrors.length || !review?.intentDigestHex || review.sourceRev !== sourceRev ||
        review.artifactDigestHex !== ev.artifactDigestHex || review.sceneId !== ev.startSceneId || review.seed !== ev.seed ||
        canonicalJson(ev.experienceProbe ?? null) !== canonicalJson(design.experienceProbe) ||
        canonicalJson(ev.regressionProbes ?? []) !== canonicalJson(a.regressionProbes ?? []) ||
        (ev === b && a.experienceReview?.intentDigestHex !== review.intentDigestHex)) return false;
    for (const env of a.environments) {
      const id = env.viewportId;
      const view = review.views.find(v => v.viewportId === id);
      if (!view || view.width !== env.viewportWidth || view.height !== env.viewportHeight ||
          !ev.environments.some(e => e.viewportId === id && e.viewportWidth === view.width && e.viewportHeight === view.height) ||
          !view.findings.some(f => f.aspect === "feedback" && f.status === "observed") ||
          !["real_input_moves_player", "representative_action_replayed"].every(key =>
            ev.assertions.some(r => r.viewportId === id && r.id === key && r.mandatory && r.passed))) return false;
      const result = directionObservation(design, view);
      if (!corroborated(view, design, result?.status === "concern")) return false;
      if (ev === a && result?.status === "concern") improved = true;
      else if (result?.status !== "observed") return false;
      if (ev === b && view.findings.some(f => f.status === "concern" && f.aspect !== "skip" &&
          !a.experienceReview?.views.find(v => v.viewportId === id)?.findings.some(old =>
            old.aspect === f.aspect && old.status === "concern"))) return false;
    }
    if (ev === b && a.experienceReview?.actions?.some(run => run.status === "observed" &&
        !review.actions?.some(next => next.status === "observed" && next.planDigestHex === run.planDigestHex &&
          next.viewportId === run.viewportId && next.id === run.id))) return false;
  }
  return improved;
}

/** A later in-turn check already has a verified source and an independent
 * frozen baseline. Without a visual reviewer keep it available as a private
 * edit source only. Never replace the playable revision or transfer approval. */
export async function checkedDirectionHead(ctx: OpenProjectSession, revision: RevisionRecord, proof: PlaytestEvidence,
  sourceRev: string, next: Pick<CachedVerifiedCandidatePlaytest, "artifactDigestHex" | "evidence" | "evidenceBaseDir">,
  signal: AbortSignal, english: boolean, replayJob?: CreationJobReceipt) {
  const policy = ctx.project.mediaPolicy;
  if (!policy || mediaBlocked(policy, "local") || revision.artifactSourceRev ||
      revision.evidenceId !== proof.evidenceId || revision.artifactDigestHex !== proof.artifactDigestHex ||
      next.artifactDigestHex !== next.evidence.artifactDigestHex || !next.evidence.experienceReview ||
      !proof.experienceReview || !next.evidence.experienceReview.views.length) return;
  const base = await readDesignConstraintsFromSourceRev(ctx.store, revision.sourceRev);
  if (!base?.playDirection?.compare) return;
  const design = await verifyDesignConstraintsPreserved({ store: ctx.store, sourceRev, baseline: base,
    allowArtDirectionChange: false, allowCustomInstructionsChange: false });
  if (!design || !sameDirection(base, design)) return;
  const checks = [base.creatorRequest ?? "", ...base.userHardConstraints ?? []];
  if (assessRefinementPerformance(proof, next.evidence, checks).status !== "passed") return;
  for (const [ev, root, source, doc] of [
    [proof, ctx.store.storeRoot, revision.sourceRev, base],
    [next.evidence, next.evidenceBaseDir, sourceRev, design],
  ] as const) {
    const request = experienceReviewOptions(ctx, doc, undefined, undefined, replayJob).experienceReviewRequest;
    if (!request?.alternative || !await readExperience(ev, root, request, signal, source)) return;
  }
  if (directionGain({ evidence: proof, sourceRev: revision.sourceRev, design: base },
      { evidence: next.evidence, sourceRev, design })) return directionLabel(design, english);
}
