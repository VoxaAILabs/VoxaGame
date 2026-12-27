import { sanitizeLocalPathsForStorage } from "@pressmake/core";
import type { AuthorShot } from "@pressmake/core/authoring";
import { readActionMedia, readReviewMedia } from "@pressmake/playtest/kernel";
import { MAX_REFERENCE_IMAGE_RAW_BYTES, canonicalJson, directionInputsMatch, type ExperienceReviewRequest, type PlaytestEvidence } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { observedSequence } from "../../verification/action-frames.js";
import { reviewMatchesRequest } from "./experience-review.js";

type Viewport = NonNullable<AuthorShot["viewport"]>;

/** Never equate the main playtest clock with a separate replay. Select one
 * complete observation pair, without joining frames across runs or devices. */
export async function authorReplay(input: {
  evidence: PlaytestEvidence;
  request: ExperienceReviewRequest;
  sourceRev: string;
  remaining: number;
  root: string;
  viewport?: Viewport | undefined;
  keyFrame?: string | undefined;
  signal?: AbortSignal | undefined;
}) {
  const { evidence, request, root, sourceRev, signal = new AbortController().signal } = input;
  const review = evidence.experienceReview;
  if (!review || review.sourceRev !== sourceRev || review.artifactDigestHex !== evidence.artifactDigestHex ||
      review.seed !== evidence.seed || review.sceneId !== evidence.startSceneId ||
      !reviewMatchesRequest(evidence, request, sourceRev)) return;
  const plans = [...request.actionProbes ?? [], ...request.actionBatches?.flat() ?? []];
  const eligible = (view: { viewportId: Viewport; width: number; height: number }) =>
    (!input.viewport || view.viewportId === input.viewport) && evidence.environments.some(e =>
      e.viewportId === view.viewportId && e.viewportWidth === view.width && e.viewportHeight === view.height);
  const runs = (review.actions ?? []).filter(a => eligible(a) && a.status === "observed" && a.basis === "declared" &&
    a.idleCompared && a.diagnostics?.outcome === "confirmed");
  const throughLastInput = (v: Viewport) => {
    const steps = evidence.experienceProbe?.[v] ?? [];
    return steps.slice(0, steps.findLastIndex(step => step.type !== "wait") + 1);
  };
  // Only an explicit quote or the actual ordered control path can prioritize
  // a declaration. A more visible change is a candidate, never a semantic match.
  function priority(run: typeof runs[number]) {
    if (input.keyFrame?.includes(run.action)) return 2;
    const plan = plans.find(p => p.id === run.id)?.[run.viewportId];
    return plan && canonicalJson(plan) === canonicalJson(throughLastInput(run.viewportId)) ? 1 : 0;
  }
  const change = (run: typeof runs[number]) => run.frames.find(f => f.role === "peak")?.changedFraction ?? 0;
  const chosen = runs.sort((a, b) => priority(b) - priority(a) || change(b) - change(a))[0];
  if (chosen) {
    const checked = await readActionMedia(root, chosen, signal, MAX_REFERENCE_IMAGE_RAW_BYTES);
    if (!observedSequence(checked)) return;
    const frames = checked.frames.filter(f => f.role === "after" || f.role === (chosen.mode === "motion" ? "peak" : "before"));
    // Never present half a replay as a transition when its sibling does not fit.
    if (frames.length !== 2 || frames[0]!.bytes.length + frames[1]!.bytes.length > input.remaining) return;
    return {
      frames, viewport: chosen.viewportId, width: chosen.width, height: chosen.height,
      action: sanitizeLocalPathsForStorage(chosen.action), planDigestHex: chosen.planDigestHex,
      basis: priority(chosen) === 2 ? "quoted action" : priority(chosen) === 1 ? "controls through last input" : "visible change",
      eligibleRuns: runs.length, source: "declared replay" as const,
    };
  }
  // Ordinary edits may have only a primary timeline. Do not borrow alternative
  // or repeat frames, call a sampled moment the peak, or imply an outcome.
  const primary = evidence.experienceProbe;
  if (!primary || review.actions?.length) return;
  for (const view of review.views) {
    const steps = primary[view.viewportId];
    if (!steps || !eligible(view) || view.action !== primary.action || !directionInputsMatch(view, "primary", steps)) continue;
    const timeline = view.frames.filter(f => f.run === "primary");
    const during = timeline.filter(f => f.role === "during" && f.changedFraction)
      .sort((a,b) => b.changedFraction! - a.changedFraction!)[0];
    const after = timeline.find(f => f.role === "after");
    if (!during || !after || during.sha256Hex === after.sha256Hex ||
        during.atMs + during.uncertaintyMs >= after.atMs - after.uncertaintyMs) continue;
    const frames = [];
    for (const frame of [during, after]) {
      signal.throwIfAborted();
      if (!frame.path.endsWith(".png")) return;
      const maxBytes = Math.min(input.remaining - (frames[0]?.bytes.length ?? 0), MAX_REFERENCE_IMAGE_RAW_BYTES);
      const bytes = await readReviewMedia(root, frame, { maxBytes, viewport: view });
      frames.push({ ...frame, bytes });
    }
    return { frames, viewport: view.viewportId, width: view.width, height: view.height,
      action: sanitizeLocalPathsForStorage(view.action), planDigestHex: sha256Hex(canonicalJson([view.viewportId, steps])),
      basis: "sampled during primary input", source: "primary replay" as const };
  }
}
