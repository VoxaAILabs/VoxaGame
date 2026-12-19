import { ActionFrameSchema, replayStepDuration, type ActionEvidence, type ActionProbe, type GameSnapshot } from "@pressmake/protocol";
import { beginEdges } from "./action-clock.js";
import type { ActionPlan } from "./action-plan.js";
import { replaySequence } from "./experience-replay.js";
import type { ReviewSource } from "./experience-review.js";
import type { TerminalProbeSession } from "./terminal-probe.js";
import type { Region } from "./review-media.js";
import { IN_PAGE_PART_STUDY_FN } from "./scene-audit.js";

export type Binding = { seed: number; startSceneId: string; signal?: AbortSignal };
export type Observation = {
  start: number; end: number; snapshot: GameSnapshot; png: Buffer; partStudy?: import("@pressmake/protocol").ActionFrame["partStudy"];
  canvas?: Region; studyMs?: number; endSnapshot: GameSnapshot;
};
export type ActionRun = { inputs: ActionEvidence["inputs"]; shots: Observation[] };

export function satisfies(state: GameSnapshot, rule: ActionProbe["outcome"]) {
  if (!rule) return true;
  if (rule.operator === "phase") return state.phase === rule.value;
  if (!Object.hasOwn(state.metrics, rule.metric)) return false;
  const v = state.metrics[rule.metric];
  if (rule.operator === "eq") return v === rule.value;
  return typeof v === "number" && (rule.operator === "gte" ? v >= rule.value : v <= rule.value);
}

// The touch equivalent of a corroborated key may have only an id. Resolve
// again in this session after setup. Never click a stale or occluded position.
async function resolveButton(session: TerminalProbeSession, id: string, label: string) {
  const point = await session.evaluate<{ x: number; y: number } | null>(`(() => {
    const matches = Array.from(document.querySelectorAll('button[aria-label]')).filter(b =>
      b.getAttribute('aria-label').trim() === ${JSON.stringify(label)});
    const b = matches[0];
    if (matches.length !== 1 || b.id !== ${JSON.stringify(id)} || b.disabled ||
        !b.checkVisibility({opacityProperty:true, visibilityProperty:true})) return null;
    const r = b.getBoundingClientRect(), x=r.left+r.width/2, y=r.top+r.height/2;
    return r.width && r.height && b.contains(document.elementFromPoint(x,y)) ?
      { x: x/(innerWidth-1), y: y/(innerHeight-1) } : null;
  })()`);
  if (!point || !(point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1)) throw Error("Unreachable labelled control");
  return point;
}

function inspectParts(session: TerminalProbeSession) {
  return session.evaluate<{ canvas?: Region; study: unknown; studyMs: number }>(
    `(() => {
      const now = window.__pmReviewClock.now, start = now();
      const canvas = window.__pmMarkGameplayCanvas?.();
      const study = ${IN_PAGE_PART_STUDY_FN};
      return { canvas, study, studyMs: now()-start };
    })()`)
    .then(({ canvas, study, studyMs }) => {
      const partStudy = ActionFrameSchema.shape.partStudy.safeParse(study).data;
      if (partStudy) return { partStudy, studyMs, ...(canvas ? { canvas } : {}) };
      return;
    }).catch(() => undefined);
}

export async function runAction(source: ReviewSource, ctx: Binding, plan: ActionPlan,
  /** In a fresh run omit only the final control and sample at its measured times. */
  idleAt?: number[]): Promise<ActionRun> {
  const { probe } = plan;
  const path = structuredClone(plan.path);
  const main = path.length - 1;
  const session = await source.open("unavailable");
  const now = () => session.evaluate<number>("window.__pmReviewClock.now()");
  const shots: Observation[] = [];
  let lastTick = -1;
  const read = async () => {
    ctx.signal?.throwIfAborted();
    const s = await session.readSnapshot();
    if (!s || s.seed !== ctx.seed || s.sceneId !== ctx.startSceneId || s.tick < lastTick) {
      throw Error("Action left the bound scene, seed or timeline");
    }
    lastTick = s.tick;
    return s;
  };
  const capture = async () => {
    ctx.signal?.throwIfAborted();
    const start = await now();
    const snapshot = await read();
    // Correlate the analysis with this compositor request, never with another
    // replay. Both calls are inside the published uncertainty interval.
    const [parts, shot] = await Promise.all([
      idleAt ? undefined : inspectParts(session),
      session.sendCdp("Page.captureScreenshot", { format: "png", fromSurface: true }) as Promise<{ data: string }>,
    ]);
    const endSnapshot = await read();
    const end = await now();
    if (!(end >= start && start >= (shots.at(-1)?.end ?? 0)) || !shot.data) throw Error("Invalid action capture");
    shots.push({ start, end, snapshot, endSnapshot, png: Buffer.from(shot.data, "base64"), ...parts });
  };
  const until = async (time: number) => {
    const ms = time - await now();
    if (ms > 0) await session.pause(Math.ceil(ms));
    ctx.signal?.throwIfAborted();
  };
  let flight: Promise<void> | undefined, failed = false, done = false;
  try {
    await session.navigate(source.url, source.bootTimeoutMs);
    await session.waitForBootReady(source.bootTimeoutMs);
    if ((await read()).phase === "menu") {
      await session.triggerRealStart([]);
      lastTick = -1;
    }
    if ((await read()).phase !== "playing") throw Error("Cannot reach playing state");
    const finish = await beginEdges(session);
    let index = -1;
    const before = async () => {
      if (!satisfies(await read(), probe.precondition)) throw Error("Missing precondition after setup");
      await capture();
      if (!satisfies(await read(), probe.precondition)) throw Error("Unstable precondition");
    };
    const target = path[main]!;
    const hold = replayStepDuration(target);
    // One capture in flight, zero PNG decoding on the control path. The
    // scheduler for release is independent of the compositor and measurements.
    const held = async () => {
      const zero = await now();
      const offsets = hold >= 700
        ? [Math.min(45, hold * 0.25), hold * 0.22, hold * 0.38, hold * 0.55, hold * 0.72, hold * 0.86]
        : [Math.min(45, hold * 0.25), hold * 0.55, hold * 0.85];
      if (probe.peakMs !== undefined && probe.peakMs < hold) offsets.push(probe.peakMs);
      for (const t of offsets.sort((a,b) => a-b)) {
        if (done || (shots.at(-1)?.end ?? 0) > zero + t) continue;
        // Do not leave a long pending timer after an early conditional release.
        while (!done) {
          ctx.signal?.throwIfAborted();
          const remaining = Math.ceil(zero + t - await now());
          if (remaining <= 0) break;
          await session.pause(Math.min(40, remaining));
        }
        if (!done) await capture();
      }
    };
    try {
      await replaySequence({ ...probe, settleMs: 0 }, idleAt ? path.slice(0, main) : path, source.viewport, {
        signal: ctx.signal, evaluate: session.evaluate, readSnapshot: read, pause: session.pause,
        beforeStep: async i => {
          index = i;
          if (!await session.evaluate("window.__pmActionClock.step(" + i + ")")) throw Error("Lost action focus");
          if (index !== main) return;
          await before();
          if (plan.basis === "mapped" && target.type === "tap" && "target" in target.at) {
            target.at = await resolveButton(session, target.at.target, probe.action);
          }
        },
        send: async (method, args) => {
          const result = await session.sendCdp(method, args);
          // A held screenshot can never satisfy a released anchor. Avoid
          // queueing an expensive draw-list read ahead of the release edge.
          if (index === main && hold > 0 && probe.mode !== "discrete" && probe.anchor !== "released") {
            flight ??= held().catch(() => { failed = true; });
          }
          return result;
        },
      }, []);
    } finally {
      done = true;
      await flight;
    }
    if (failed) throw Error("Failed to capture while interacting");
    if (idleAt) await before();
    const zero = await now();
    if (idleAt) {
      for (const ms of idleAt) {
        await until(zero + ms);
        await capture();
      }
    } else {
      const bounds = await session.evaluate<[number, number] | null>("window.__pmActionClock.bounds()");
      if (!bounds) throw Error("Missing release or lost focus");
      const [pressed, released] = bounds;
      const ms = probe.observeMs ?? 900;
      const offsets = probe.mode === "discrete" || probe.anchor === "held" ? [] :
        [0, 0.12, 0.28, 0.48, 0.72].map(f => f * ms);
      if (probe.peakMs !== undefined) offsets.push(pressed + probe.peakMs - released);
      // Use actual delivery, including early conditional release or slow ACKs.
      for (const t of offsets.sort((a,b) => a-b)) {
        if (t < 0 || t >= ms || (shots.at(-1)?.end ?? 0) > released + t) continue;
        await until(released + t);
        await capture();
      }
      await until(released + ms);
      await capture();
    }
    const edges = await finish(idleAt ? path.slice(0, main) : path, source.viewport.hasTouch);
    const origin = idleAt ? zero : edges.find(e => e.step === main)?.atMs;
    if (origin === undefined) throw Error("No trusted input");
    await session.drainPendingChecks?.();
    if (session.pageErrors.length || session.consoleErrors.length) throw Error("Console or page errors during action");
    return {
      inputs: edges.map(e => ({ ...e, atMs: e.atMs - origin })),
      shots: shots.map(s => ({ ...s, start: s.start - origin, end: s.end - origin })),
    };
  } finally {
    await session.close();
  }
}
