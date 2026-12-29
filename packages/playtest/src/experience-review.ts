import {
  ACTION_RUN_LIMIT, MAX_VISUAL_REVIEW_BYTES, ExperienceReviewRequestSchema, ExperienceReviewSchema, ExperienceReviewViewSchema, canonicalJson,
  ReplaySampleSchema, actionInputsMatch, isWindowContrast, replayPath, type ReplaySample,
  type AssertionResult, type ExperienceProbe, type ExperienceReview, type ExperienceReviewRequest,
  type ExperienceReviewView, type GameSnapshot, type PlaytestProfile, type TerminalOutcomeRunEvidence, type ViewportPreset,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { isClockMetricKey, isFrameTimingKey, isNonDeterministicAudioAmplitudeKey } from "./core-assertions.js";
import { replaySequence, resolveExperienceProbeSequence } from "./experience-replay.js";
import { compareReviewPixels, createReviewStore, cropOriginal, readReviewPixels } from "./review-media.js";
import { storeGameAudio, type ReviewFile, type StoreMedia } from "./review-audio.js";
import { reviewFindings } from "./review-findings.js";
import { mappedControls, reviewConcurrent } from "./concurrent-review.js";
import type { TerminalProbeSession } from "./terminal-probe.js";
import { actionPlans, actionReviewDigest, readLegends, uncoveredBindings, type Legend } from "./action-plan.js";
import { inspectAction } from "./action-evidence.js";

export { readActionMedia, readReviewMedia } from "./review-media.js";
export { actionPlanDigest, actionReviewDigest } from "./action-plan.js";
export { hostAudioProbeScript } from "./representative-audio.js";
type AudioMode = ExperienceReviewRequest["audio"];
type Frame = ExperienceReviewView["frames"][number];
type Input = ExperienceReviewView["inputs"][number];
type Edge = Input & { point?: [number, number] };
const MAX_COMPARISON_PADDING_MS = 1500;
export interface ReviewSource {
  viewport: ViewportPreset;
  url: string;
  bootTimeoutMs: number;
  open: (mode: AudioMode) => Promise<TerminalProbeSession>;
}
interface ReviewContext {
  seed: number;
  startSceneId: string;
  artifact: { artifactDigestHex: string; builtFromSourceRev?: string | undefined };
  fastSmoke?: boolean | undefined;
  profile: PlaytestProfile;
  experienceReviewRequest?: ExperienceReviewRequest;
  evidenceOutputDir: string;
  evidenceBaseDir?: string;
  signal?: AbortSignal;
}

function stateDelta(a: GameSnapshot | null, b: GameSnapshot | null): Frame["changes"] {
  if (!a || !b || a.seed !== b.seed || a.sceneId !== b.sceneId || b.tick < a.tick) return [];
  const keys = new Set([...Object.keys(a.metrics), ...Object.keys(b.metrics)]);
  return [...keys].filter(k => !isClockMetricKey(k) && !isFrameTimingKey(k) &&
    !isNonDeterministicAudioAmplitudeKey(k) && a.metrics[k] !== b.metrics[k])
    .map(name => ({ name, from: a.metrics[name] ?? null, to: b.metrics[name] ?? null }));
}

function chooseAlternative(ctx: ReviewContext, viewport: ViewportPreset, request: ExperienceReviewRequest,
  probe: ExperienceProbe) {
  const sequence = resolveExperienceProbeSequence(probe, viewport);
  const other = [request.alternative, ...ctx.profile.regressionProbes ?? []].find(candidate =>
    candidate && canonicalJson(resolveExperienceProbeSequence(candidate, viewport)) !== canonicalJson(sequence));
  if (other) return { probe: other, omitted: false };
  const actions = sequence.filter(s => s.type !== "wait");
  const { metric: _, finalState: _state, ...base } = probe;
  // With no existing contrast, spend the same single alternative slot on
  // a subset of a simultaneous input. Do not guess bindings or change waits.
  if (actions.length === 1) {
    const step = actions[0]!;
    if (!probe.metric || probe.concurrent || ("until" in step && step.until)) return;
    const reduced = step.type === "chord" && !step.downMs && !step.upMs && !step.at &&
      step.codes.length > 1 && new Set(step.codes).size === step.codes.length
      ? { ...step, codes: step.codes.slice(1) }
      : viewport.hasTouch && step.type === "multiTap" && step.points.length > 1
        ? { ...step, points: step.points.slice(1) } : undefined;
    if (!reduced) return;
    return { probe: { ...base, action: "Omit one simultaneous control",
      [viewport.id]: sequence.map(input => input === step ? reduced : input) }, omitted: false };
  }
  if (!actions.length) return;
  // Remove the first choice, preserving the downstream controls. Do not treat
  // this shorter path as an authored strategy or a proof of a skip exploit.
  const rest = sequence.slice(sequence.indexOf(actions[0]!) + 1);
  return { probe: { ...base, action: "Omit first control and attempt the remaining inputs", [viewport.id]: rest },
    omitted: true };
}

// A diagnostic variant can inherit the primary outcome wait even though it
// has no required outcome of its own. Observe it at the primary horizon
// instead. Keep the original plans for delivery checks and all other replays.
function inheritsOutcomeWait(primary: ExperienceProbe, other: ExperienceProbe, viewport: ViewportPreset) {
  if (!primary.metric || primary.finalState || other.metric || other.finalState) return false;
  const last = resolveExperienceProbeSequence(primary, viewport).at(-1);
  const inherited = resolveExperienceProbeSequence(other, viewport).at(-1);
  if (last?.type !== "wait" || inherited?.type !== "wait" || canonicalJson(last) !== canonicalJson(inherited)) return false;
  const { condition } = last.until;
  return condition.operator === "eq" && condition.metric === primary.metric.name &&
    condition.value === primary.metric.equals;
}

type Capture = { file: ReviewFile; role: Frame["role"]; start: number; end: number; readAt: number; snapshot: GameSnapshot | null };
async function persistFrames(samples: Capture[], zero: number, run: Frame["run"], store: StoreMedia, ctx: ReviewContext) {
  const root = ctx.evidenceBaseDir ?? ctx.evidenceOutputDir;
  const frames: Frame[] = [];
  const initial = samples.find(s => s.role === "before");
  const base = initial && await readReviewPixels(root, initial.file);
  let best: ReturnType<typeof compareReviewPixels>;
  for (const sample of samples) {
    ctx.signal?.throwIfAborted();
    const { file, start, end, snapshot, role } = sample;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    const image = await readReviewPixels(root, file);
    const diff = base && compareReviewPixels(base, image);
    if (diff && diff.peak > (best?.peak ?? 0)) best = diff;
    const before = initial?.snapshot ?? null;
    frames.push({
      ...file, run, role, atMs: (start + end) / 2 - zero, uncertaintyMs: (end - start) / 2,
      tick: snapshot?.tick ?? null, phase: snapshot?.phase ?? null, changedFraction: diff?.fraction ?? null,
      changes: stateDelta(before, snapshot),
      events: snapshot?.recentEvents.filter(e => !before?.recentEvents.includes(e)) ?? [],
    });
  }
  if (best) {
    for (const frame of frames) {
      ctx.signal?.throwIfAborted();
      if (frame.changedFraction === null) continue;
      const bytes = cropOriginal(await readReviewPixels(root, frame), best.region);
      frame.crop = { ...best.region, ...await store(bytes, "png") };
    }
  }
  return frames;
}

// Record state even on a completed input sequence whose postcondition failed.
// A failed dispatch, missing release or a timeout before the outcome read is a gap.
function sampleAction(view: ViewportPreset, probe: ExperienceProbe, prior: ExperienceReviewRequest["prior"],
  outcome: { before: GameSnapshot; after: GameSnapshot }, edges: (Edge & { down: boolean })[]) {
  const { before, after } = outcome;
  if (before.phase !== "playing" || before.seed !== after.seed || before.sceneId !== after.sceneId ||
      after.tick <= before.tick) return;
  const sequence = probe[view.id] ?? probe.mobile;
  if (!actionInputsMatch(sequence, view.hasTouch, edges) ||
      edges.some(edge => (edge.control === "touch" || edge.control.startsWith("Mouse")) &&
        (!edge.point || edge.point.length !== 2 || !edge.point.every(Number.isFinite)))) return;
  const names = new Set([probe.metric?.name, probe.finalState?.name, prior?.probe.metric?.name,
    prior?.probe.finalState?.name, ...prior?.metrics ?? [], ...stateDelta(before, after).map(change => change.name)]);
  const metrics = [...names].flatMap(name => {
    if (!name || name.length > 80 || !Object.hasOwn(before.metrics, name) || !Object.hasOwn(after.metrics, name) ||
        isClockMetricKey(name) || isFrameTimingKey(name) || isNonDeterministicAudioAmplitudeKey(name)) return [];
    const from = before.metrics[name], to = after.metrics[name];
    return typeof from === typeof to && String(from).length <= 120 && String(to).length <= 120 ? [{ name, from, to }] : [];
  }).slice(0, 6);
  const positions = (s: GameSnapshot) => new Map(s.objects.filter(o => o.sceneId === before.sceneId)
    .map(o => [o.objectId, JSON.stringify(o.screenBounds ?? null)]));
  const a = positions(before), b = positions(after);
  const objects = [...new Set([...a.keys(), ...b.keys()])].filter(id => id.length <= 128 && a.get(id) !== b.get(id));
  return ReplaySampleSchema.safeParse({
    viewportId: view.id, width: view.width, height: view.height, fromTick: before.tick, toTick: after.tick,
    pathDigest: sha256Hex(replayPath(probe, view.id)),
    controlsDigest: sha256Hex(canonicalJson(edges.map(i => [i.step, i.down, i.control, i.point ?? null]))),
    metrics, objects: objects.slice(0, 4),
    events: after.recentEvents.filter(e => e && e.length <= 128 && !before.recentEvents.includes(e)).slice(0, 4),
  }).data;
}

async function play(source: ReviewSource, ctx: ReviewContext, probe: ExperienceProbe,
  run: Frame["run"], audio: AudioMode, store?: StoreMedia, horizonMs?: number) {
  const session = await source.open(audio);
  const { viewport } = source;
  const now = () => session.evaluate<number>("window.__pmReviewClock.now()");
  const validState = async () => {
    const state = await session.readSnapshot();
    return state?.seed === ctx.seed && state.sceneId === ctx.startSceneId ? state : null;
  };
  const samples: Capture[] = [];
  let outcome: { before: GameSnapshot; after: GameSnapshot } | undefined;
  let lost = false;
  const capture = async (role: Frame["role"]) => {
    if (!store) return;
    ctx.signal?.throwIfAborted();
    try {
      const start = await now();
      const shot = await session.sendCdp("Page.captureScreenshot", { format: "png", fromSurface: true }) as { data: string };
      const end = await now();
      const png = Buffer.from(shot.data, "base64");
      if (!png.length) throw Error("Missing screenshot");
      // Stream original frames. Long conditional waits must not retain a movie in RAM.
      const snapshot = await validState();
      const readAt = role === "after" || role === "alternative" ? await now() : end;
      samples.push({ role, start, end, snapshot, readAt, file: await store(png, "png") });
    } catch {
      ctx.signal?.throwIfAborted();
      lost = true;
    }
  };
  try {
    await session.navigate(source.url, source.bootTimeoutMs);
    await session.waitForBootReady(source.bootTimeoutMs);
    const initial = await validState();
    if (initial?.phase === "menu") await session.triggerRealStart([]);
    if ((await validState())?.phase !== "playing") throw Error("Could not start bound review scene");
    const mapped = store && viewport.id === "desktop" && run === "primary" && !probe.concurrent
      ? await mappedControls(session, probe).catch(() => undefined) : undefined;
    const legends = store && ctx.experienceReviewRequest?.discoverActions &&
      viewport.id === "desktop" && run === "primary" ? await readLegends(session).catch(() => []) : [];
    const sequence = resolveExperienceProbeSequence(probe, viewport);
    const target = run === "alternative" && horizonMs !== undefined && ctx.profile.experienceProbe?.metric;
    const watch = target ? { seed: ctx.seed, sceneId: ctx.startSceneId, metric: target } : undefined;
    const directed = !!ctx.experienceReviewRequest?.alternative;
    const sampleOutcome = run === "alternative" && !ctx.profile.regressionProbes?.includes(probe) &&
      horizonMs !== undefined && ctx.profile.experienceProbe &&
      inheritsOutcomeWait(ctx.profile.experienceProbe, probe, viewport);
    const playback = sampleOutcome ? sequence.slice(0, -1) : sequence;
    const firstControl = sequence.findIndex(step => step.type !== "wait");
    const replay = async (repeat: boolean) => {
      const { metric: _, finalState: _state, ...withoutMetric } = probe;
      let done = false;
      // At most one real compositor read in flight. Never delay key release or
      // touch end for a screenshot, and never substitute a cached paint.
      const collect = async () => {
        // Preserve the primary and repeat. Long waits must never write an unbounded movie.
        for (let n = 0; !done && !lost && n < 5; n++) {
          await capture(repeat ? "repeat" : "during");
          if (!done) await session.pause(45);
        }
      };
      let flight: Promise<void> | undefined;
      try {
        await replaySequence(repeat ? withoutMetric : probe, playback, viewport, {
          signal: ctx.signal,
          send: async (method, args) => {
            const receipt = await session.sendCdp(method, args);
            if (store) flight ??= collect().catch(() => { lost = true; });
            return receipt;
          },
          readSnapshot: validState, pause: session.pause, evaluate: session.evaluate,
          onOutcome: (before, after) => { if (!repeat && run === "primary") outcome = { before, after }; },
          beforeStep: async (index) => {
            // A preparatory wait can span a countdown or a prior transition.
            if (!repeat && index === firstControl) {
              await session.evaluate("window.__pmReviewClock.start(" + (watch ? JSON.stringify(watch) : "") + ")");
              await capture("before");
            }
            await session.evaluate("window.__pmReviewClock.step(" + (index + (repeat ? sequence.length : 0)) + ")");
          },
        }, []);
        return true;
      } catch {
        ctx.signal?.throwIfAborted();
        return false;
      } finally {
        done = true;
        await flight;
      }
    };
    const completed = await replay(false);
    const start = samples.find(s => s.role === "before");
    // A final screenshot also takes time. For a detached outcome wait, use
    // up to the existing padding cap even if the gap just exceeds it. Only
    // the measured end samples can establish comparability in reviewFindings.
    const align = async () => {
      if (!start || !completed || horizonMs === undefined) return false;
      const elapsed = await session.evaluate<number | null>("window.__pmReviewClock.elapsed()");
      if (elapsed === null) return false;
      const gap = horizonMs - elapsed;
      if (gap > 0 && (sampleOutcome || gap <= MAX_COMPARISON_PADDING_MS)) {
        await session.pause(Math.min(MAX_COMPARISON_PADDING_MS, Math.ceil(gap)));
        return true;
      }
      return false;
    };
    if (directed) await align();
    await capture(run === "primary" ? "after" : "alternative");
    const end = samples.at(-1);
    // Keep the regression frame and postcondition at their original time.
    // Take only a state reading if a shorter path needs time to catch up.
    let reading = end?.snapshot, readAt = end?.readAt;
    if (!directed && await align()) {
      reading = await validState();
      readAt = await now();
    }
    let repeated = false;
    if (store && completed && run === "primary" && (await validState())?.phase === "playing") {
      repeated = await replay(true);
      await capture("repeat");
    }
    const report = await session.evaluate<{ inputs: Edge[]; releases?: Edge[]; windows: unknown;
      outcome?: "reached" | "sampled" | "unknown" }>(
      "(() => { window.__PRESSMAKE_HOST_AUDIO_PROBE__?.read(); return window.__pmReviewClock.finish() })()");
    const zero = report.inputs[0]?.atMs;
    if (zero === undefined || !Number.isFinite(zero)) throw Error("No trusted input delivered");
    const inputs = report.inputs.map(({ control, atMs, step }) => ({ run, step, control, atMs: atMs - zero }));
    const initialInputs = report.inputs.filter(i => i.step < sequence.length);
    const allEdges = [...report.inputs.map(e => ({ ...e, down: true })),
      ...(report.releases ?? []).map(e => ({ ...e, down: false }))].sort((a,b) => a.atMs - b.atMs);
    const edges = allEdges.filter(e => e.step < sequence.length);
    const delivered = !!end && edges.every(e => e.atMs >= zero && e.atMs <= end.start) &&
      actionInputsMatch([...sequence], viewport.hasTouch, edges);
    const repeat = samples.at(-1);
    const repeatDelivered = repeated && repeat?.role === "repeat" && allEdges.every(e => e.atMs <= repeat.start) &&
      actionInputsMatch([...sequence, ...sequence], viewport.hasTouch, allEdges);
    const holds = sequence.map((step, index) => {
      if (step.type !== "key" && step.type !== "tap") return;
      const input = initialInputs.find(i => i.step === index);
      const release = report.releases?.find(r => r.step === index && r.control === input?.control);
      return input && release && release.atMs >= input.atMs ? release.atMs - input.atMs : undefined;
    });
    await session.drainPendingChecks?.();
    return {
      // Compare the actual delivered controls locally. Do not send coordinates or raw clocks to the reviewer.
      start: start?.snapshot, end: reading, holds, delivered,
      repeat: repeatDelivered ? repeat.snapshot : undefined,
      ...(watch ? { outcome: report.outcome ?? "unknown" as const } : {}),
      horizonMs: readAt === undefined ? undefined : readAt - zero,
      controls: canonicalJson(edges.map(i => [i.control, i.down, i.point ?? null])),
      mapped, legends,
      sample: outcome && !session.pageErrors.length && !session.consoleErrors.length
        ? sampleAction(viewport, probe, ctx.experienceReviewRequest?.prior, outcome, edges) : undefined,
      inputs, frames: store ? await persistFrames(samples, zero, run, store, ctx) : [],
      audio: store ? await storeGameAudio(audio, report.windows, zero, store) : undefined,
      completed: completed && !lost && !session.pageErrors.length && !session.consoleErrors.length,
    };
  } finally {
    await session.close();
  }
}

/** Post-verification diagnostic replay. No new mandatory checks, no gate mutations. */
export async function collectExperienceReview(ctx: ReviewContext, sources: ReviewSource[],
  assertions: AssertionResult[], terminals: TerminalOutcomeRunEvidence[]): Promise<ExperienceReview | undefined> {
  const probe = ctx.profile.experienceProbe;
  const request = ExperienceReviewRequestSchema.safeParse(ctx.experienceReviewRequest).data;
  if (!request || ctx.fastSmoke || !sources.length) return;
  const views: ExperienceReviewView[] = [];
  const samples: ReplaySample[] = [], prior: ReplaySample[] = [];
  let legends: Legend[] = [];
  const unknown = () => { ctx.signal?.throwIfAborted(); return undefined; };
  for (const source of sources) {
    ctx.signal?.throwIfAborted();
    const { id: viewportId, width, height } = source.viewport;
    const saved = request.prior?.probe;
    const same = saved && probe && replayPath(saved, viewportId) === replayPath(probe, viewportId);
    // "only" disables media collection, never a device. A normal primary gets
    // first use of the session, including when its declared outcome changed.
    const collectPrior = async (current?: ReplaySample) => {
      if (!saved || (same && current && [saved.metric, saved.finalState].every(check =>
        !check || current.metrics.some(m => m.name === check.name)))) return;
      if (ctx.profile.regressionProbes?.some(p => replayPath(p, viewportId) === replayPath(saved, viewportId) &&
          canonicalJson(p.metric ?? null) === canonicalJson(saved.metric ?? null) &&
          canonicalJson(p.finalState ?? null) === canonicalJson(saved.finalState ?? null))) return;
      // If the retained primary already succeeds, spend its normal bounded
      // outcome wait on the dropped final state. Do not dispatch again.
      const watchFinal = same && saved.finalState && saved.metric && probe.metric &&
        canonicalJson(probe.metric) === canonicalJson(saved.metric) &&
        canonicalJson(probe.finalState ?? null) !== canonicalJson(saved.finalState);
      const observation = watchFinal ? { ...saved, metric: saved.finalState, finalState: saved.metric } : saved;
      const rerun = await play(source, ctx, observation, "primary", "unavailable").catch(unknown);
      if (rerun?.sample) prior.push(rerun.sample);
    };
    if (!probe || request.prior?.only) {
      await collectPrior();
      continue;
    }
    const store = await createReviewStore(ctx.evidenceOutputDir, ctx.evidenceBaseDir).catch(unknown);
    const alternative = chooseAlternative(ctx, source.viewport, request, probe);
    const primary = store && await play(source, ctx, probe, "primary", request.audio, store).catch(unknown);
    if (primary?.completed && primary.legends.length) legends = primary.legends;
    const horizon = probe.metric && primary?.completed && primary.delivered ? primary.horizonMs : undefined;
    const other = primary && store && alternative &&
      await play(source, ctx, alternative.probe, "alternative", "unavailable", store, horizon).catch(unknown);
    ctx.signal?.throwIfAborted();
    const view: ExperienceReviewView = {
      viewportId, width, height, action: probe.action, expected: probe.expected,
      ...(alternative ? { alternative: alternative.probe.action } : {}),
      frames: [...primary?.frames ?? [], ...other?.frames ?? []],
      inputs: [...primary?.inputs ?? [], ...other?.inputs ?? []],
      audio: primary?.audio ?? { status: request.audio === "silent-intent" ? "silent-intent" : "unavailable",
        windows: [], tracks: [] },
      findings: [],
    };
    // Reuse the aligned end readings, including a padded regression whose
    // original screenshot and postcondition may precede the common horizon.
    const includeContrast = ctx.profile.viewports.some(v => v.id === viewportId && v.width === width &&
      v.height === height && v.hasTouch === source.viewport.hasTouch && v.isMobile === source.viewport.isMobile) &&
      !views.some(v => v.findings.some(isWindowContrast));
    view.findings = reviewFindings({
      view, probe, sequence: resolveExperienceProbeSequence(probe, source.viewport), request,
      primaryCompleted: primary?.completed === true, otherCompleted: other?.completed === true,
      distinctInputs: Boolean(primary && other && primary.controls !== other.controls),
      ...(primary ? { primary } : {}),
      ...(alternative && other ? { alternate: { sample: other, probe: alternative.probe } } : {}),
      omitted: alternative?.omitted === true,
      assertions: assertions.filter(a => a.viewportId === viewportId),
      terminals: terminals.filter(t => t.viewportId === viewportId && t.sceneId === ctx.startSceneId && t.seed === ctx.seed),
    }, includeContrast);
    // An inferred keyboard equivalent also needs the normal independent idle
    // comparison. A failed primary is not evidence of a mouse-specific regression.
    const mapped = primary?.mapped && (!primary.completed || !assertions.some(a => a.viewportId === viewportId &&
      a.id === "representative_action_replayed" && a.passed)) ? null : primary?.mapped;
    await reviewConcurrent(source, ctx, probe, mapped, view);
    const valid = ExperienceReviewViewSchema.safeParse(view);
    if (valid.success) {
      views.push(valid.data);
      if (primary?.sample) samples.push(primary.sample);
    }
    await collectPrior(valid.success ? primary?.sample : undefined);
  }
  const review: ExperienceReview = {
    version: 1, artifactDigestHex: ctx.artifact.artifactDigestHex, seed: ctx.seed, sceneId: ctx.startSceneId,
    ...(ctx.artifact.builtFromSourceRev ? {
      sourceRev: ctx.artifact.builtFromSourceRev,
      ...(samples.length ? { samples } : {}),
      ...(request.prior ? { prior: {
        sourceRev: request.prior.sourceRev, evidenceId: request.prior.evidenceId, samples: prior,
      } } : {}),
    } : {}),
    ...(request.intent ? { intentDigestHex: sha256Hex(request.intent) } : {}), views,
  };
  if (request.intent && (request.actionProbes?.length || request.discoverActions)) {
    const actions: NonNullable<ExperienceReview["actions"]> = [];
    const seenPlans = new Set<string>(); // The executable digest includes the viewport.
    const stores = new Map<string, StoreMedia>();
    const batches = [request.actionProbes, ...request.actionBatches ?? []];
    let remainingBytes = MAX_VISUAL_REVIEW_BYTES;
    for (const [batchIndex, actionProbes] of batches.entries()) {
      ctx.signal?.throwIfAborted();
      if (batchIndex && !ctx.artifact.builtFromSourceRev) break;
      for (const source of sources) {
        const viewport = source.viewport.id;
        const verified = assertions.some(a => a.id === "representative_action_replayed" &&
          a.viewportId === viewport && a.passed);
        const plans = actionPlans({ ...request, actionProbes }, source.viewport,
          probe, ctx.profile.regressionProbes ?? [], verified ? legends : []);
        if (!plans.length) continue;
        const store = stores.get(viewport) ?? await createReviewStore(ctx.evidenceOutputDir, ctx.evidenceBaseDir).catch(unknown);
        if (!store) continue;
        stores.set(viewport, store);
        const bounded: StoreMedia = (bytes, type) => {
          if (bytes.length > remainingBytes) {
            remainingBytes = 0;
            throw Error("Supplemental action media limit reached");
          }
          remainingBytes -= bytes.length;
          return store(bytes, type);
        };
        for (const plan of plans) {
          ctx.signal?.throwIfAborted();
          if (actions.length >= ACTION_RUN_LIMIT || actions.some(a => a.id === plan.probe.id && a.viewportId === viewport)) continue;
          actions.push(await inspectAction(source, ctx, plan, batchIndex ? bounded : store, seenPlans,
            batchIndex > 0 && !remainingBytes));
        }
      }
    }
    if (actions.length) {
      review.actions = actions;
      if (ctx.artifact.builtFromSourceRev) review.sourceRev = ctx.artifact.builtFromSourceRev;
      if (review.sourceRev && probe && assertions.some(a => a.viewportId === "desktop" &&
          a.id === "representative_action_replayed" && a.passed)) {
        const phrases = uncoveredBindings(request, probe, legends);
        if (phrases.length) review.mappedPhrases = phrases;
      }
      review.actionsDigestHex = actionReviewDigest(review);
    }
  }
  ctx.signal?.throwIfAborted();
  return ExperienceReviewSchema.safeParse(review).data;
}
