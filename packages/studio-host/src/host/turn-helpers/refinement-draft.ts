import { LedgerConflictError } from "@pressmake/core";
import { reviewManifestForEvidence, type PlaytestEvidence, type VisualCriticVerdict } from "@pressmake/protocol";
import { buildBlindVisualCriticPacket, type BlindVisualCriticFrame } from "../../verification/visual-critic.js";
import type { OpenProjectSession } from "../types.js";

/** Author input only. Never a publication pointer, comparison baseline or reusable verification. */
export interface RefinementDraft {
  sourceRev: string;
  verdict: VisualCriticVerdict;
  evidence: PlaytestEvidence;
  frames: readonly BlindVisualCriticFrame[];
}

export async function sealRefinementDraft(
  ctx: OpenProjectSession, workspace: string, expectedSourceRev: string,
  verdict: VisualCriticVerdict, evidence: PlaytestEvidence, evidenceBaseDir: string,
  fallbackEvidenceDir: string, originalPrompt: string, dual: boolean, signal: AbortSignal,
): Promise<RefinementDraft> {
  const manifest = reviewManifestForEvidence(evidence, dual);
  if (!manifest || manifest.artifactDigestHex !== verdict.artifactDigestHex) {
    throw new Error("Refinement evidence does not match the draft");
  }
  // Read before the test cache is retired. Recheck the frame hashes and preserve the
  // exact numbering used by the critic. Only the sealed source survives this review.
  const result = await buildBlindVisualCriticPacket({ manifest, evidenceBaseDir, fallbackEvidenceDir, originalPrompt });
  if (!result.ok || result.packet.evidenceManifestHash !== verdict.evidenceManifestHash) {
    throw new Error("Refinement evidence changed after review");
  }
  const { sourceRev } = await ctx.store.snapshotSource(workspace, signal);
  if (sourceRev !== expectedSourceRev) throw new LedgerConflictError("Refinement source changed after review");
  return { sourceRev, verdict, evidence, frames: result.packet.frames };
}
