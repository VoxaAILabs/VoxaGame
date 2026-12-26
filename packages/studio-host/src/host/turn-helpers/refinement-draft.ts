import { LedgerConflictError } from "@pressmake/core";
import {
  reviewManifestForEvidence,
  type PlaytestEvidence,
  type VisualCriticVerdict,
  type VisualReviewEvidenceManifest,
} from "@pressmake/protocol";
import { buildBlindVisualCriticPacket, type BlindVisualCriticFrame } from "../../verification/visual-critic.js";
import type { OpenProjectSession } from "../types.js";

export type RefinementDraftKind = "visual_improvement" | "perf_repair" | "gameplay_repair";

/**
 * Short-lived verified author handoff for an unpromoted improvement.
 * Never a publication pointer, blind A/B anchor, or cross-restart signing proof.
 */
export interface RefinementDraft {
  readonly experience?: import("./experience-review.js").CheckedExperience;
  readonly kind: RefinementDraftKind;
  readonly sourceRev: string;
  readonly artifactDigestHex: string;
  readonly verdict: VisualCriticVerdict;
  readonly evidence: PlaytestEvidence;
  readonly manifest: VisualReviewEvidenceManifest;
  readonly frames: readonly BlindVisualCriticFrame[];
}

export interface SealRefinementDraftParams {
  readonly ctx: OpenProjectSession;
  readonly workspace: string;
  readonly expectedSourceRev: string;
  readonly kind: RefinementDraftKind;
  readonly verdict: VisualCriticVerdict;
  readonly evidence: PlaytestEvidence;
  readonly evidenceBaseDir: string;
  readonly fallbackEvidenceDir: string;
  readonly originalPrompt: string;
  readonly requiresDualViewport: boolean;
  readonly signal: AbortSignal;
}

/**
 * Re-verifies manifest frames on disk and seals the isolated candidate source into CAS
 * before temporary playtest caches are cleaned up.
 */
export async function sealRefinementDraft(params: SealRefinementDraftParams): Promise<RefinementDraft> {
  const {
    ctx,
    workspace,
    expectedSourceRev,
    kind,
    verdict,
    evidence,
    evidenceBaseDir,
    fallbackEvidenceDir,
    originalPrompt,
    requiresDualViewport,
    signal,
  } = params;

  const manifest = reviewManifestForEvidence(evidence, requiresDualViewport);
  if (
    !manifest ||
    evidence.artifactDigestHex !== verdict.artifactDigestHex ||
    manifest.artifactDigestHex !== verdict.artifactDigestHex
  ) {
    throw new Error("Refinement evidence does not match the draft");
  }

  // Read and verify frame hashes before the temporary playtest cache is removed.
  // Preserves exact critic frame numbering and pairs cleanly with #119 shot mapping.
  const packetResult = await buildBlindVisualCriticPacket({
    manifest,
    evidenceBaseDir,
    fallbackEvidenceDir,
    originalPrompt,
  });
  if (!packetResult.ok || packetResult.packet.evidenceManifestHash !== verdict.evidenceManifestHash) {
    throw new Error("Refinement evidence changed after review");
  }

  const { sourceRev } = await ctx.store.snapshotSource(workspace, signal);
  if (sourceRev !== expectedSourceRev) {
    throw new LedgerConflictError("Refinement source changed after review");
  }

  return {
    kind,
    sourceRev,
    artifactDigestHex: verdict.artifactDigestHex,
    verdict,
    evidence,
    manifest,
    frames: packetResult.packet.frames,
  };
}
