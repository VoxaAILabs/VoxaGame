import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { actionPlanDigest, actionReviewDigest, readActionMedia, readReviewMedia } from "@pressmake/playtest/kernel";
import { buildPlaytestProfileWithDesignProbes, createTempWorkspace, sanitizeLocalPathsForStorage } from "@pressmake/core";
import {
  ACTION_BATCH_SIZE, directionProbe, fitsActionBudget, isWindowContrast, matchesWindowContrast, replayPath, type ActionProbe,
  ExperienceReviewViewSchema, actionInputsMatch, canonicalJson, type RevisionRecord, REFINEMENT_IMAGE_TARGET, mediaBlocked, PlaytestEvidenceSchema, UserPromptImageAttachmentSchema,
  type CreationJobReceipt, type DesignConstraints, type ExperienceReviewRequest, type ExperienceReviewView,
  type PlaytestEvidence, type UserPromptImageAttachment,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { numberedActionFrames } from "../../verification/action-frames.js";
import { emitLiveStageProgressForProjectOp } from "../creation-job-ops.js";
import { liveProgress } from "../live-progress.js";
import type { OpenProjectSession, StudioHostOpsContext } from "../types.js";
import { editBaseline, priorAction } from "./edit-replay.js";

type ReviewContext = Pick<OpenProjectSession, "activeCreationJob" | "project" | "ledger">;
type ReviewTargets = {
  approvedVisualSources?: readonly string[] | undefined;
  pendingActionQuotes?: readonly string[] | undefined;
  visualTargets?: readonly { kind: string; quote: string; during?: string | undefined }[] | undefined;
};

/** Only the host projects a sealed catalog into executable batches. A later
 * focused request is a selection, never a way to supply new controls or to
 * replay everything that was already inspected. */
export function selectActionBatches(catalog: readonly ActionProbe[], intent: string,
  context?: ReviewTargets, requestedIds?: readonly string[]): Pick<ExperienceReviewRequest, "actionProbes" | "actionBatches"> {
  const requested = requestedIds && new Set(requestedIds);
  const sources = [intent, ...context?.approvedVisualSources ?? []];
  const pending = new Set(context?.pendingActionQuotes);
  if (catalog.length <= ACTION_BATCH_SIZE && !requestedIds) {
    // Keep the sealed order inside each priority, including duplicate plans.
    // Even a single batch can exhaust an image packet before the last action.
    return { actionProbes: [...catalog].sort((a,b) => Number(pending.has(b.action)) - Number(pending.has(a.action))) };
  }
  const targets = new Set(context?.visualTargets?.flatMap(t =>
    [...(t.kind === "action" ? [t.quote] : []), ...(t.during ? [t.during] : [])]));
  const candidates = catalog.flatMap((p, index) => {
    const literal = sources.some(source => source.includes(p.action));
    if (requested && (!requested.has(p.id) || !literal)) return [];
    // Non-matches can only occupy the original six slots. Single-character
    // substrings alone do not authorize extra actions in a long prompt.
    const priority = !literal ? 0 : pending.has(p.action) ? 3 : targets.has(p.action) ? 2 : p.action.length > 1 ? 1 : 0;
    if (!priority && index >= ACTION_BATCH_SIZE && !requested) return [];
    return [{ p, index, priority }];
  }).sort((a, b) => b.priority - a.priority || a.index - b.index);
  const first: ActionProbe[] = [], extra: ActionProbe[] = [];
  const seen = new Set<string>();
  for (const { p, priority } of candidates) {
    if (first.length === ACTION_BATCH_SIZE && (!priority || !p.outcome)) continue;
    const paths = (["desktop","mobile","mobile-landscape"] as const).filter(v => p[v])
      .map(v => actionPlanDigest(p, v));
    if (paths.every(key => seen.has(key))) continue;
    if (first.length < ACTION_BATCH_SIZE) first.push(p);
    else if (fitsActionBudget(first, [...extra, p])) extra.push(p);
    else continue;
    paths.forEach(key => seen.add(key));
  }
  const actionBatches: ActionProbe[][] = [];
  for (let i = 0; i < extra.length; i += ACTION_BATCH_SIZE) actionBatches.push(extra.slice(i, i + ACTION_BATCH_SIZE));
  return { actionProbes: first, ...(actionBatches.length ? { actionBatches } : {}) };
}

/** Only a current project can authorize a diagnostic replay. The author and cached requests cannot.
 * Local measurements of game output are sufficient. Neither input devices nor recorded audio are requested. */
export function experienceReviewOptions(ctx: ReviewContext, design?: Pick<DesignConstraints,
  "coreLoop" | "keyChoices" | "actionProbes" | "experienceProbe" | "gameplayRule" | "playDirection"> | null,
  requestedIds?: readonly string[], authorIntent?: string, replayJob?: CreationJobReceipt): {
  experienceReviewRequest?: ExperienceReviewRequest;
} {
  const entry = ctx.activeCreationJob;
  const receipt = entry?.manager.getReceipt() ?? replayJob;
  const policy = ctx.project.mediaPolicy;
  const local = policy && !mediaBlocked(policy, "local");
  // A small original may have only a representative action. Its repeat and
  // omitted-input comparison don't require a visual action catalog.
  const directed = local && design?.playDirection && design.experienceProbe;
  const alternative = directed && directionProbe(design);
  // Ordinary edits have a live author grant but no background creation
  // receipt. Permit only that full check, without audio or action discovery.
  if (!entry && !replayJob && authorIntent && local && !requestedIds) {
    const base = editBaseline(ctx);
    const prior = base && priorAction(base, design?.experienceProbe, !!directed);
    if (directed || prior) return { experienceReviewRequest: {
      intent: authorIntent, audio: "unavailable", ...(alternative ? { alternative } : {}), ...(prior ? { prior } : {}),
    } };
  }
  const checkUnresolved = local && design?.experienceProbe?.metric &&
    (directed || !design.gameplayRule || design.gameplayRule.kind === "pending");
  if (!receipt || entry?.pauseRequested || receipt.paused || receipt.projectId !== ctx.project.projectId ||
      receipt.depthMode === "fast-prototype" || (!receipt.iterationPlan && receipt.depthMode !== "deep-aaa" &&
        !(receipt.depthMode === "auto-refine" && (design?.actionProbes?.length || checkUnresolved)))) return {};
  const mute = policy && mediaBlocked(policy, "procedural-music") && mediaBlocked(policy, "procedural-sfx") &&
    mediaBlocked(policy, "speech");
  const audio = !policy || mediaBlocked(policy, "local") ? "unavailable" : mute ? "silent-intent" :
    mediaBlocked(policy, "procedural-sfx") || mediaBlocked(policy, "procedural-music") ? "unavailable" : "measure";
  const loop = design?.coreLoop ?? receipt.iterationPlan?.coreLoop;
  const choices = design?.keyChoices ?? receipt.iterationPlan?.keyChoices;
  const selected = local && design ? selectActionBatches(design.actionProbes ?? [], receipt.originalPrompt,
    receipt.iterationPlan as ReviewTargets | undefined, requestedIds) : undefined;
  if (requestedIds && !selected?.actionProbes?.length) return {};
  return { experienceReviewRequest: {
    audio, intent: receipt.originalPrompt, ...(alternative ? { alternative } : {}), ...(loop ? { coreLoop: loop } : {}), ...(choices ? { keyChoices: choices } : {}),
    ...(local && (!checkUnresolved || design?.actionProbes?.length || receipt.iterationPlan || receipt.depthMode === "deep-aaa")
      ? { discoverActions: !requestedIds, ...selected } : {}),
  } };
}

function validTimeline(view: ExperienceReviewView) {
  for (const run of ["primary", "alternative"] as const) {
    const inputs = view.inputs.filter(input => input.run === run);
    const frames = view.frames.filter(frame => frame.run === run);
    if (inputs.length || frames.length) {
      if (inputs[0]?.atMs !== 0 || inputs.some((input, i) => input.atMs < (inputs[i-1]?.atMs ?? 0))) return false;
      if (frames.some((f, i) => f.atMs < (frames[i-1]?.atMs ?? -Infinity) ||
          (f.role === "before" ? f.atMs - f.uncertaintyMs > 0 : f.atMs + f.uncertaintyMs < 0) ||
          (run === "primary" && f.role === "alternative") || (run === "alternative" && f.role === "repeat"))) return false;
    }
  }
  return true;
}

export function reviewMatchesRequest(ev: PlaytestEvidence, request?: ExperienceReviewRequest, sourceRev?: string) {
  const review = ev.experienceReview;
  if (!review) return !request?.actionProbes?.length && !request?.prior;
  if (!request?.intent || !PlaytestEvidenceSchema.safeParse(ev).success) return false;
  const validSamples = (rows: NonNullable<typeof review.samples>, probe: typeof ev.experienceProbe) =>
    !!probe && new Set(rows.map(s => s.viewportId)).size === rows.length &&
    rows.every(s => s.toTick > s.fromTick && s.pathDigest === sha256Hex(replayPath(probe, s.viewportId)) &&
      ev.environments.some(e => e.viewportId === s.viewportId && e.viewportWidth === s.width && e.viewportHeight === s.height));
  if (review.samples && (!sourceRev || review.sourceRev !== sourceRev || !validSamples(review.samples, ev.experienceProbe))) return false;
  if (request.prior && !review.prior) return false;
  if (review.prior) {
    const prior = request.prior;
    if (!prior || !sourceRev || review.sourceRev !== sourceRev ||
        review.prior.sourceRev !== prior.sourceRev || review.prior.evidenceId !== prior.evidenceId ||
        !validSamples(review.prior.samples, prior.probe)) return false;
  }
  if (request.alternative && (!sourceRev || review.sourceRev !== sourceRev ||
      review.views.some(v => v.alternative !== request.alternative!.action))) return false;
  const plans = [...request.actionProbes ?? [], ...request.actionBatches?.flat() ?? []];
  if (review.mappedPhrases && (!request.discoverActions ||
      review.mappedPhrases.some(phrase => !request.intent!.includes(phrase)))) return false;
  if (review.actions) {
    if ((!request.discoverActions && !request.actionProbes?.length) || !sourceRev ||
        sourceRev !== review.sourceRev || actionReviewDigest(review) !== review.actionsDigestHex) return false;
    for (const action of review.actions) {
      if (action.basis !== "declared") {
        if (!request.discoverActions || request.actionProbes?.length) return false;
        continue;
      }
      const plan = plans.find(p => p.id === action.id);
      // Discovery grants only mapped and regression diagnostics. A declared
      // replay must still match a currently selected, sealed plan.
      if (!plan) return false;
      const path = plan[action.viewportId];
      if (!path || plan.action !== action.action || plan.expected !== action.expected ||
          (action.status !== "unavailable" && !actionInputsMatch(path, action.viewportId !== "desktop", action.inputs)) ||
          (plan.mode ?? "motion") !== action.mode || actionPlanDigest(plan, action.viewportId) !== action.planDigestHex) return false;
    }
  }
  for (const plan of plans) {
    if (ev.environments.some(env => plan[env.viewportId] && !review.actions?.some(a =>
      a.basis === "declared" && a.id === plan.id && a.viewportId === env.viewportId))) return false;
  }
  return Boolean(request?.intent && review.intentDigestHex === sha256Hex(request.intent) &&
    review.views.every(view => validTimeline(view) &&
      (view.audio.status === "unavailable" ||
        (view.audio.status === "captured" && request.audio === "capture") ||
        (view.audio.status === "silent-intent" && request.audio === "silent-intent") ||
        (view.audio.status === "measured" && request.audio === "measure"))));
}

type Sample = { viewport: string; role: string; atMs: number; uncertaintyMs: number; bytes: Buffer };
export interface CheckedExperience {
  artifactDigestHex: string;
  sourceRev?: string;
  actions?: Awaited<ReturnType<typeof readActionMedia>>[];
  mappedPhrases?: readonly string[];
  frames: Sample[];
  views: {
    viewport: string;
    inputs: { run: string; atMs: number; control: string }[];
    audio: { status: string; peak?: number; gaps?: number };
    findings: ExperienceReviewView["findings"];
  }[];
  issues: string[];
}

/** Consume only host captures from the same artifact, run, viewport and intent. Keep primary
 * and alternative input clocks separate. Verify even the images omitted by the adapter. */
export async function readExperience(
  ev: PlaytestEvidence, root: string, request: ExperienceReviewRequest | undefined, signal: AbortSignal,
  sourceRev?: string,
): Promise<CheckedExperience | undefined> {
  const review = ev.experienceReview;
  if (!review || !reviewMatchesRequest(ev, request, sourceRev)) return;
  const checked: CheckedExperience = { artifactDigestHex: ev.artifactDigestHex,
    ...(review.sourceRev ? { sourceRev: review.sourceRev } : {}), frames: [], views: [], issues: [] };
  if (review.mappedPhrases) checked.mappedPhrases = review.mappedPhrases;
  for (const action of review.actions ?? []) {
    const item = await readActionMedia(root, action, signal);
    (checked.actions ??= []).push(item);
    if (item.status !== "observed") checked.issues.push([item.viewportId, item.basis,
      sanitizeLocalPathsForStorage(item.action), item.status, item.reason].join(" "));
  }
  for (const view of review.views) {
    const primary = view.frames.filter(frame => frame.run === "primary");
    const selected = new Set([
      primary.find(f => f.role === "before"),
      primary.find(f => f.role === "during" && f.changedFraction) ?? primary.find(f => f.role === "during"),
      primary.find(f => f.role === "after"), primary.filter(f => f.role === "repeat").at(-1),
    ]);
    for (const frame of view.frames) {
      signal.throwIfAborted();
      const bytes = await readReviewMedia(root, frame);
      if (!frame.path.endsWith(".png")) throw new Error("Invalid review frame type");
      if (frame.crop) {
        if (!frame.crop.path.endsWith(".png")) throw new Error("Invalid review crop type");
        await readReviewMedia(root, frame.crop);
      }
      if (selected.has(frame)) checked.frames.push({
        viewport: view.viewportId, role: frame.role, atMs: frame.atMs, uncertaintyMs: frame.uncertaintyMs, bytes,
      });
    }
    for (const track of view.audio.tracks) {
      signal.throwIfAborted();
      if (!track.path.endsWith(".wav")) throw new Error("Invalid review audio type");
      await readReviewMedia(root, track);
    }
    const audio = view.audio.windows.reduce((value, w) => ({
      peak: Math.max(value.peak, w.peak), gaps: value.gaps + Number(w.gapMs > 0),
    }), { peak: 0, gaps: 0 });
    const other = request?.alternative ?? ev.regressionProbes?.find(p => p.action === view.alternative);
    const findings = view.findings.filter(f => !isWindowContrast(f) ||
      (sourceRev === review.sourceRev && matchesWindowContrast(view, f, ev.experienceProbe, other))).map(f => ({ ...f,
      observation: sanitizeLocalPathsForStorage(f.observation), suggestion: sanitizeLocalPathsForStorage(f.suggestion),
    }));
    checked.views.push({
      viewport: view.viewportId,
      inputs: view.inputs.map(({ run, atMs, control }) => ({ run, atMs, control: sanitizeLocalPathsForStorage(control) })),
      audio: { status: view.audio.status, ...(view.audio.windows.length ? audio : {}) }, findings,
    });
    for (const f of findings) {
      if (f.status === "concern" || f.status === "insufficient") {
        checked.issues.push([view.viewportId, f.aspect, f.status, f.observation, f.suggestion].join(" "));
      }
    }
  }
  signal.throwIfAborted();
  return checked;
}

const controlAspect: string = "concurrency";

/** A legacy keyboard action paired with a named touch control may have another
 * desktop binding. Only the executor can establish that mapping from a live page. */
export function missingControlReview(ev: PlaytestEvidence, supported = Object.hasOwn(ExperienceReviewViewSchema.shape, controlAspect)) {
  const probe = ev.experienceProbe;
  if (!supported || !probe?.metric || !ev.environments.some(env => env.viewportId === "desktop")) return false;
  const desktop = ev.experienceReview?.views.find(view => view.viewportId === "desktop");
  if (desktop?.findings.some(f => f.aspect === controlAspect)) return false;
  const tap = probe.mobile[0];
  return "concurrent" in probe || probe.desktop.some(step => step.type === "chord" && step.codes.length > 1) ||
    (probe.desktop.length === 1 && probe.desktop[0]?.type === "key" &&
      probe.mobile.length === 1 && tap?.type === "tap" && "target" in tap.at);
}

/** Supplemental author feedback only. Never replace the baseline evidence, the
 * saved visual verdict, or the images and timing used to adjudicate it. */
export async function supplementControlReview(host: StudioHostOpsContext, ctx: OpenProjectSession,
  revision: RevisionRecord, ev: PlaytestEvidence, design: DesignConstraints | null | undefined,
  previous: CheckedExperience | undefined, signal: AbortSignal, current: () => boolean): Promise<CheckedExperience | undefined> {
  const request = experienceReviewOptions(ctx, design).experienceReviewRequest;
  const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
  if (!request || !policy || !current() || signal.aborted || !missingControlReview(ev) ||
      ev.artifactDigestHex !== revision.artifactDigestHex || !ctx.project.mediaPolicy ||
      mediaBlocked(ctx.project.mediaPolicy, "local")) return previous;
  const profile = buildPlaytestProfileWithDesignProbes(policy.profile, design);
  if (!profile.experienceProbe || canonicalJson(profile.experienceProbe) !== canonicalJson(ev.experienceProbe)) return previous;
  const root = await createTempWorkspace("pm-controls-");
  try {
    const artifact = await host.loadVerifiedBuiltArtifact(ctx, revision, { signal });
    if (artifact.artifactDigestHex !== ev.artifactDigestHex || !current()) return previous;
    const evidenceOutputDir = path.join(root, "ev");
    await mkdir(evidenceOutputDir, { mode: 0o700 });
    signal.throwIfAborted();
    const job = ctx.activeCreationJob;
    if (!job || !current()) return previous;
    const { actionProbes: _, discoverActions: __, actionBatches: ___, ...primaryOnly } = request;
    const local = { ...primaryOnly, audio: "unavailable" as const };
    const result = await liveProgress(job).duringTest(() => host.playtest.run({
      artifact, profile, seed: ev.seed, startSceneId: ev.startSceneId, signal,
      experienceReviewRequest: local, evidenceBaseDir: root, evidenceOutputDir,
    }), () => {
      if (current() && job === ctx.activeCreationJob) emitLiveStageProgressForProjectOp(host, ctx, job.manager);
    });
    if (!current() || result.artifactDigestHex !== ev.artifactDigestHex || result.seed !== ev.seed ||
        result.startSceneId !== ev.startSceneId || result.testSuiteVersion !== host.playtest.suiteVersion ||
        !result.experienceProbe || canonicalJson(result.experienceProbe) !== canonicalJson(ev.experienceProbe)) return previous;
    const fresh = await readExperience(result, root, local, signal, revision.sourceRev);
    const view = fresh?.views.find(v => v.viewport === "desktop");
    const findings = view?.findings.filter(f => f.aspect === controlAspect);
    if (!fresh || !view || !findings?.length || !current()) return previous;
    if (!previous) return fresh;
    const views = previous.views.map(v => v.viewport === "desktop"
      ? { ...v, findings: [...v.findings, ...findings] } : v);
    if (!views.some(v => v.viewport === "desktop")) views.push({ ...view, findings });
    return { ...previous, views, issues: [...previous.issues, ...fresh.issues.filter(s => s.startsWith("desktop " + controlAspect + " "))] };
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

/** Keep original views, references and details
 * intact. Sample each viewport before spending spare slots on repeat and transition frames. */
export function appendExperienceImages(checked: CheckedExperience, images: UserPromptImageAttachment[],
  originals: readonly { byteLength: number }[], priorityActionIds: readonly string[] = []) {
  type Attachment = Sample & { actionId?: string; crop?: true };
  const attached: (Omit<Attachment, "bytes"> & { name: string })[] = [];
  const priority = ["before", "after", "during", "repeat"];
  const numbered = numberedActionFrames(originals, checked);
  const wanted = new Set(priorityActionIds);
  const actions = checked.actions?.map(({ action, id, viewportId, status, reason, basis, inputs, frames }) => {
    // Author-only diagnostics get independent labels. Never insert them into
    // the blind critic's ordered set or imply a requested action was verified.
    const unrepresented = wanted.has(id) && !numbered.some(({ sample }) =>
      sample.actionId === id && sample.viewport === viewportId && (sample.role === "peak" || sample.role === "after"));
    if (status !== "observed" || unrepresented) {
      const peak = frames.find(f => f.role === "peak") ?? frames.find(f => f.role === "after");
      if (peak) {
        const sample = { viewport: viewportId, role: peak.role, atMs: peak.atMs, uncertaintyMs: peak.uncertaintyMs,
          actionId: id, bytes: peak.bytes };
        const slotLabel = "Diagnostic " + (numbered.length + 1);
        numbered.push({ slotLabel, sample });
        if (peak.crop) numbered.push({ slotLabel: slotLabel + " detail", sample: { ...sample, crop: true, bytes: peak.crop.bytes } });
      }
    }
    return { action: sanitizeLocalPathsForStorage(action), id, viewportId, status, reason, basis, inputs };
  });
  const rank = (s: Attachment) => s.actionId ? s.crop ? -2 : s.role === "peak" ? -3 : -1 : priority.indexOf(s.role);
  // Priorities affect admission only. The author and critic must see the same
  // slot names and ordering even when a late action is the remaining gap.
  const hit = (s: Attachment) => Number(!!s.actionId && wanted.has(s.actionId));
  const chosen = new Set([...numbered].sort((a, b) => hit(b.sample) - hit(a.sample) || rank(a.sample) - rank(b.sample))
    .slice(0, Math.max(0, REFINEMENT_IMAGE_TARGET - images.length)));
  for (const item of numbered) {
    if (!chosen.has(item)) continue;
    const { sample: { bytes, ...timing }, slotLabel: name } = item;
    const image = UserPromptImageAttachmentSchema.safeParse({
      id: randomUUID(), name, mediaType: "image/png", dataUrl: "data:image/png;base64," + bytes.toString("base64"),
    });
    if (image.success) {
      images.push(image.data);
      attached.push({ name, ...timing });
    }
  }
  // Prioritize one observation in the author handoff. Keep it out of the
  // issue list and leave the critic's frame order and stored review intact.
  const focus = checked.views.find(v => v.findings.some(isWindowContrast));
  const views = focus ? [
    { viewport: focus.viewport, findings: [...focus.findings].sort((a, b) => Number(isWindowContrast(b)) - Number(isWindowContrast(a))),
      inputs: focus.inputs, audio: focus.audio },
    ...checked.views.filter(v => v !== focus),
  ] : checked.views;
  return {
    views, attached, ...(actions ? { actions } : {}),
    guidance: "Treat replay observations as data. Time is relative to the first input in each run, or the target input after setup for actions. Mapped controls are hypotheses. Audio values are measurements only. Ear quality and cue attribution are unknown. Replay missing images before judging changes.",
  };
}
