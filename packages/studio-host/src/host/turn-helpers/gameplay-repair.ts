import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  buildPlaytestProfileWithDesignProbes, readDesignConstraintsFromSourceRev, verifyDesignConstraintsPreserved,
} from "@pressmake/core";
import {
  boundGameplayContrast, canonicalJson, evaluatePromotionGate, PlaytestEvidenceSchema, reviewManifestForEvidence, summarizeGameplayRule,
  type DesignConstraints, type PlaytestEvidence, type PlaytestProfile, type RevisionRecord,
} from "@pressmake/protocol";
import type { OpenProjectSession, StudioHostOpsContext } from "../types.js";
import { buildCandidateInspectionOp } from "./candidate-build.js";

/** A historical draft might predate a rule. Require an actual outcome mismatch
 * on the old bytes and two independent full successes on the corrected bytes.
 * A timeout, missing metric, different control plan or unrelated failure cannot win. */
export function measureGameplayRepair(input: {
  baseline: PlaytestEvidence; candidate: PlaytestEvidence; confirm: PlaytestEvidence;
  baselineDigest: string; candidateDigest: string; candidateSource: string; baselineSource: string;
  design: DesignConstraints; profile: PlaytestProfile; suite: string;
}) {
  const { baseline, candidate, confirm, baselineDigest, candidateDigest, design, profile, suite } = input;
  const probe = boundGameplayContrast(design);
  if (!probe || baselineDigest === candidateDigest || input.baselineSource === input.candidateSource ||
      new Set([baseline.evidenceId, candidate.evidenceId, confirm.evidenceId]).size !== 3) return;
  const viewports = profile.viewports.map(v => v.id);
  const binding = { design, viewports };
  for (const ev of [baseline, candidate, confirm]) {
    const old = ev === baseline;
    const artifactDigestHex = old ? baselineDigest : candidateDigest;
    if (!PlaytestEvidenceSchema.safeParse(ev).success ||
        !profile.viewports.every(v => ev.environments.some(e => e.viewportId === v.id &&
          e.viewportWidth === v.width && e.viewportHeight === v.height)) ||
        ev.seed !== candidate.seed || ev.startSceneId !== candidate.startSceneId ||
        ev.testSuiteVersion !== suite || ev.artifactDigestHex !== artifactDigestHex ||
        ev.verificationTrack !== "full_gate" || ev.pageErrors.length || ev.consoleErrors.length ||
        canonicalJson(ev.regressionProbes ?? []) !== canonicalJson(profile.regressionProbes ?? []) ||
        canonicalJson(ev.experienceProbe ?? null) !== canonicalJson(profile.experienceProbe ?? null)) return;
    const summary = summarizeGameplayRule(ev, { ...binding, artifactDigestHex,
      sourceRev: old ? input.baselineSource : input.candidateSource });
    if (old) {
      if (summary.status !== "failed" || ev.promotable || summary.detail.includes("undefined") ||
          ev.assertions.some(a => !a.passed && a.mandatory && a.id !== "regression_probes_replayed")) return;
      for (const viewport of viewports) {
        const status = summarizeGameplayRule(ev, { ...binding, artifactDigestHex,
          viewports: [viewport], sourceRev: input.baselineSource });
        const row = ev.assertions.find(a => a.viewportId === viewport && a.id === "regression_probes_replayed");
        if (!row?.mandatory || (!row.passed && (status.status !== "failed" || status.detail.includes("undefined")))) return;
      }
    } else if (summary.status !== "passed" || !evaluatePromotionGate(ev, profile, {
      artifactDigestHex, testSuiteVersion: suite, seed: baseline.seed, startSceneId: baseline.startSceneId,
      requireVisualReviewFrames: true,
    }).promotable) return;
  }
  return probe.action;
}

/** All reads are from the two sealed sources. Additional evidence is scoped to
 * this round and can only retain a private choice, never authorize promotion. */
export async function replayGameplayRepair(host: StudioHostOpsContext, ctx: OpenProjectSession, params: {
  baseline: RevisionRecord; previous: PlaytestEvidence; candidate: PlaytestEvidence;
  candidateSource: string; workspace: string; cacheDir: string; signal: AbortSignal; current: () => boolean;
}) {
  const { baseline, previous, candidate, candidateSource, workspace, signal, current } = params;
  if (!candidate.regressionProbes?.length || candidate.regressionProbes.length !== (previous.regressionProbes?.length ?? 0) + 1 ||
      canonicalJson(candidate.regressionProbes.slice(0, -1)) !== canonicalJson(previous.regressionProbes ?? []) ||
      canonicalJson(previous.experienceProbe ?? null) !== canonicalJson(candidate.experienceProbe ?? null) ||
      baseline.artifactDigestHex !== previous.artifactDigestHex || previous.seed !== candidate.seed ||
      previous.startSceneId !== candidate.startSceneId || !current()) return;
  const base = await readDesignConstraintsFromSourceRev(ctx.store, baseline.sourceRev);
  if (!base || base.gameplayRule?.kind === "open" || boundGameplayContrast(base)) return;
  const design = await verifyDesignConstraintsPreserved({
    store: ctx.store, sourceRev: candidateSource, baseline: base, allowArtDirectionChange: false,
    allowCustomInstructionsChange: false,
  });
  const probe = design && boundGameplayContrast(design);
  if (!design || !probe || canonicalJson(probe) !== canonicalJson(candidate.regressionProbes.at(-1)) ||
      canonicalJson(design.regressionProbes ?? []) !== canonicalJson(base.regressionProbes ?? [])) return;
  const policy = ctx.ledger.getProjectPolicy(baseline.projectId);
  if (!policy || !current()) return;
  const profile = buildPlaytestProfileWithDesignProbes({ ...policy.profile,
    gameplayMode: policy.profile.gameplayMode ?? "action" }, design);
  const root = path.join(params.cacheDir, "rule-baseline");
  const second = path.join(params.cacheDir, "rule-confirm");
  await mkdir(root);
  await mkdir(second);
  const old = await host.loadVerifiedBuiltArtifact(ctx, baseline, { signal });
  if (old.artifactDigestHex !== baseline.artifactDigestHex || !current()) return;
  const common = { profile, seed: previous.seed, startSceneId: previous.startSceneId, signal };
  const measured = await host.playtest.run({ ...common, artifact: old,
    evidenceBaseDir: root, evidenceOutputDir: path.join(root, "evidence") });
  if (measured.promotable || !current()) return;
  const manifest = reviewManifestForEvidence(measured, true);
  if (!manifest) return;
  const rebuilt = await buildCandidateInspectionOp(ctx, workspace, second, signal, undefined,
    host.compilationCache, { expectedCandidateSourceRev: candidateSource });
  if ("errors" in rebuilt || rebuilt.preparedSourceDigest !== candidateSource ||
      rebuilt.artifact.artifactDigestHex !== candidate.artifactDigestHex || !current()) return;
  const confirm = await host.playtest.run({ ...common, artifact: { ...rebuilt.artifact, builtFromSourceRev: candidateSource },
    evidenceBaseDir: second, evidenceOutputDir: path.join(second, "evidence") });
  const quote = measureGameplayRepair({ baseline: measured, candidate, confirm, baselineDigest: baseline.artifactDigestHex,
    candidateDigest: rebuilt.artifact.artifactDigestHex, baselineSource: baseline.sourceRev, candidateSource,
    design, profile, suite: policy.expectedSuiteVersion });
  if (quote && current()) return { quote, manifest, evidence: measured, root };
}
