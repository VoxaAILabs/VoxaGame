import { canonicalArtifactRoute, type ArtifactManifest, type GameSnapshot, type ExperienceProbe } from "@pressmake/protocol";
import { isClockMetricKey, isFrameTimingKey, isNonDeterministicAudioAmplitudeKey } from "./core-assertions.js";
import { summarizePostInputDraws } from "./frame-cadence.js";

type Action = Exclude<ExperienceProbe["desktop"][number], { type: "wait" }>;
export interface FirstControlPlan {
  /** Choose an application outcome, e.g. lateral displacement, not a key flag. */
  metric: string;
  first: Action;
  /** A second, opposite movement can test whether control was retained. */
  second?: Action;
  /** Supply the adapter classifier without a playtest dependency on either engine. */
  classifyPlayFileStage?: (path: string, entry: string, bytes: number, options: {
    entryLinkedPaths: ReadonlySet<string>;
  }) => PlayStage;
  stageOverrides?: Readonly<Record<string, PlayStage>>;
}

type Point = { tick: number; ms: number; value: GameSnapshot["metrics"][string] };
type Draw = { tick: number; ms: number; pixels?: number[]; observedMs?: number };
export interface MeterSamples {
  bootMs: number | null;
  titleDwellMs: number | null;
  inputReadyMs: number | null;
  firstMainSceneSubmitMs: number | null;
  deviceLivenessProbeMs: number | null;
  invalid: boolean;
  points: Point[];
  deliveries: Point[];
  draws: Draw[];
}

// Serialized into an isolated, real-clock page before the game. No rAF timestamps
// are mixed with performance.now(), even for consecutive draws.
export function installFirstControlMeter(options: {
  metric: string; seed: number; sceneId: string; phaser: boolean; visual: boolean;
}) {
  const host = window as typeof window & {
    __PRESSMAKE__?: { getSnapshot(): GameSnapshot; isReady?: unknown; getGpuCapabilityProbe?(): { firstFrameMs?: number } };
    __PRESSMAKE_GPU_CAPABILITY_PROBE__?: { firstFrameMs?: number };
    __pmControlTrace: { onDelivery(fn: (e: Event) => void): void };
    __pmSampleFixedStep?: () => void;
    __pmSampleNow?: () => void;
  };
  const now = performance.now.bind(performance);
  performance.setResourceTimingBufferSize?.(2400);
  const data: MeterSamples = {
    bootMs: null, titleDwellMs: null, inputReadyMs: null, firstMainSceneSubmitMs: null,
    deviceLivenessProbeMs: null, invalid: false, points: [], deliveries: [], draws: [],
  };
  let surface: HTMLCanvasElement | undefined;
  let titleStart: number | undefined;
  let playingTick: number | undefined;
  let armed = false;
  const snap = () => host.__PRESSMAKE__?.getSnapshot?.();
  const point = (s: GameSnapshot, ms: number): Point | undefined => {
    const value = s.metrics?.[options.metric];
    if (!(Number.isFinite(value) || typeof value === "boolean" || typeof value === "string") ||
        s.sceneId !== options.sceneId || s.seed !== options.seed || !Number.isSafeInteger(s.tick) ||
        s.tick < 0 || !Object.hasOwn(s.metrics, options.metric)) {
      data.invalid = true;
      return;
    }
    return { tick: s.tick, ms, value: value! };
  };
  const sample = () => {
    try {
      if (data.bootMs === null) return;
      const s = snap();
      if (!s) { data.invalid = true; return; }
      if (s.phase !== "playing") {
        if (playingTick === undefined && s.phase === "menu") titleStart ??= now();
        return;
      }
      playingTick ??= s.tick;
      data.titleDwellMs ??= titleStart === undefined ? 0 : now() - titleStart;
      const p = point(s, now());
      if (!p) return;
      // A snapshot hook alone can exist throughout a Phaser preload.
      if (typeof host.__PRESSMAKE__?.isReady === "function" || p.tick > playingTick) data.inputReadyMs ??= p.ms;
      const prev = data.points.at(-1);
      if (prev && p.tick < prev.tick) data.invalid = true;
      if (p.tick !== prev?.tick && data.points.length < 2400) data.points.push(p);
    } catch { data.invalid = true; }
  };
  host.__pmSampleNow = host.__pmSampleFixedStep = sample;
  const poll = () => { sample(); requestAnimationFrame(poll); };
  const start = (event: Event) => {
    if (event.isTrusted && titleStart !== undefined && playingTick === undefined) data.titleDwellMs ??= now() - titleStart;
  };
  for (const type of ["pointerdown", "touchstart", "keydown"]) window.addEventListener(type, start, true);
  const boot = () => {
    if (data.bootMs !== null) return;
    data.bootMs = now();
    sample();
    requestAnimationFrame(poll);
  };
  const arm = () => {
    // A failed first step must never promote a later delivery to first input.
    if (armed) data.invalid = true;
    armed = true;
    host.__pmControlTrace.onDelivery(e => {
      const ms = now();
      const s = snap();
      if (data.inputReadyMs === null || !e.isTrusted || s?.phase !== "playing" ||
          (e.target instanceof Element && e.target.closest(
            "input,textarea,select,[contenteditable],[role=dialog],[data-pressmake-start],[data-pressmake-restart],#btn-start,#btn-restart"
          ))) return;
      const p = point(s, ms);
      if (p && data.deliveries.length < 2) {
        data.deliveries.push(p);
        armed = false;
      }
    });
  };
  // Only the independent visual replay reads pixels. Sample in the submitting
  // task, after synchronous drawing and before the default buffer is discarded.
  const buffer = options.visual ? new OffscreenCanvas(48, 30).getContext("2d", { willReadFrequently: true }) : null;
  function draw(canvas: HTMLCanvasElement, bound: boolean) {
    const ms = now();
    const s = snap();
    if (!bound && !(options.phaser && s?.phase === "playing" && s.tick > 0)) return false;
    if (surface && canvas !== surface) data.invalid = true;
    if (bound && data.firstMainSceneSubmitMs === null) {
      // Only accept a backend probe already published by the first bound draw.
      // A later recordFirstFrame call may be for the actual scene instead.
      const probe = host.__PRESSMAKE_GPU_CAPABILITY_PROBE__ ?? host.__PRESSMAKE__?.getGpuCapabilityProbe?.();
      const duration = probe?.firstFrameMs;
      if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) data.deviceLivenessProbeMs = duration;
    }
    surface = canvas;
    data.firstMainSceneSubmitMs ??= ms;
    if (s?.phase !== "playing" || data.draws.length >= 2400) return true;
    const frame: Draw = { tick: s.tick, ms };
    data.draws.push(frame);
    if (buffer && data.draws.length <= 120) queueMicrotask(() => {
      try {
        if (snap()?.tick !== frame.tick || !canvas.isConnected) return;
        buffer.drawImage(canvas, 0, 0, 48, 30);
        frame.pixels = Array.from(buffer.getImageData(0, 0, 48, 30).data);
        frame.observedMs = now();
      } catch { /* No pixel evidence for this draw. */ }
    });
    return true;
  }
  document.addEventListener("visibilitychange", () => { if (document.hidden) data.invalid = true; });
  const read = () => {
    if (document.hidden || (surface && !surface.isConnected)) data.invalid = true;
    return data;
  };
  Object.defineProperty(host, "__pmFirstControl", { value: Object.freeze({
    boot, arm, draw, read,
    ready: () => { sample(); return data.inputReadyMs !== null; },
    finished: () => now() >= (data.deliveries[0]?.ms ?? data.inputReadyMs ?? Infinity) + 2100,
  }) });
}

function isBusinessMetric(name: string) {
  return !isClockMetricKey(name) && !isFrameTimingKey(name) && !isNonDeterministicAudioAmplitudeKey(name) &&
    !/^(audio|dtMs$|speedrunMs$|input|key(?:Down|Pressed)|pointer|touch|steering$|buttons?Pressed)/i.test(name);
}

const time = (ms: unknown) => typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? Number(ms.toFixed(2)) : null;
const since = (start: number | null, end: number | null) =>
  start !== null && end !== null && end >= start ? time(end - start) : null;

function pixelDifference(a: Draw, b: Draw) {
  if (a.pixels?.length !== 48 * 30 * 4 || a.pixels.length !== b.pixels?.length) return null;
  let changed = 0;
  for (let i = 0; i < a.pixels.length; i += 4) {
    if (!a.pixels[i + 3] || !b.pixels[i + 3]) continue;
    for (let channel = i; channel < i + 3; channel++) {
      if (Math.abs(a.pixels[channel]! - b.pixels[channel]!) > 24) { changed++; break; }
    }
  }
  return changed;
}

// Two idle runs establish a same-tick noise floor for ambient animation.
// A draw or a changed snapshot on its own never supplies pixel evidence.
function visibleConsequence(active: MeterSamples, idle: MeterSamples, repeat: MeterSamples, verified: Point, limit: number) {
  if (repeat.invalid || repeat.deliveries.length) return null;
  const baseline = new Map(idle.draws.map(d => [d.tick, d]));
  const other = new Map(repeat.draws.map(d => [d.tick, d]));
  for (const draw of active.draws) {
    if (draw.tick < verified.tick || draw.ms < verified.ms || !draw.observedMs ||
        draw.observedMs < draw.ms || draw.observedMs >= limit) continue;
    const a = baseline.get(draw.tick), b = other.get(draw.tick);
    if (!a || !b) continue;
    const noise = pixelDifference(a, b);
    if (noise === null) continue;
    if (Math.min(pixelDifference(a, draw) ?? 0, pixelDifference(b, draw) ?? 0) > 2 * noise + 4) return time(draw.observedMs);
  }
  return null;
}

export function summarizeFirstControl(metric: string, active: MeterSamples, idle: MeterSamples, repeat?: MeterSamples) {
  const [first, second] = active.deliveries;
  const ready = time(active.inputReadyMs);
  const delivered = !active.invalid && first && ready !== null && first.ms >= ready ? time(first.ms) : null;
  const limit = second?.ms ?? Infinity;
  const control = new Map(idle.points.map(p => [p.tick, p.value]));
  const duplicate = repeat && new Map(repeat.points.map(p => [p.tick, p.value]));
  const matches = (tick: number) => control.has(tick) && (!duplicate || control.get(tick) === duplicate.get(tick));
  const paired = first && delivered !== null && isBusinessMetric(metric) && !idle.invalid && !idle.deliveries.length &&
    matches(first.tick) && first.value === control.get(first.tick);
  const verified = paired ? active.points.find(p => p.ms >= first.ms && p.ms < limit && p.tick > first.tick &&
    matches(p.tick) && p.value !== first.value && p.value !== control.get(p.tick)) : undefined;
  const changed = time(verified?.ms);
  const visible = verified && repeat ? visibleConsequence(active, idle, repeat, verified, limit) : null;
  // A second trusted delivery while playing measures reachability. Require a
  // reversal of the original displacement before reporting responsive steering.
  const reversal = second && verified && second.tick >= verified.tick &&
    typeof second.value === "number" && typeof first?.value === "number"
    ? active.points.find(p => p.tick > second.tick && p.ms >= second.ms && typeof p.value === "number" &&
        (p.value - Number(second.value)) * (Number(second.value) - Number(first.value)) < 0) : undefined;
  return {
    startup: {
      navigationStart: 0, bootReadyMs: time(active.bootMs),
      firstMainSceneSubmitMs: time(active.firstMainSceneSubmitMs), inputReadyMs: ready,
      titleDwellMs: time(active.titleDwellMs),
    },
    // The backend reports a duration from its own initialization, not a
    // navigation-relative timestamp. It can include an empty-scene warmup.
    deviceLivenessProbeMs: time(active.deviceLivenessProbeMs),
    postInput: {
      firstDeliveredGameplayInputMs: delivered, firstVerifiedStateChangeMs: changed,
      firstVisibleConsequenceMs: visible,
      inputToVerifiedMs: since(delivered, changed), inputToVisibleMs: since(delivered, visible),
      cadence: delivered === null || repeat ? null : summarizePostInputDraws(active.draws.map(d => d.ms), delivered),
      secondDeliveredMs: delivered !== null && second && second.ms > delivered ? time(second.ms) : null,
      secondActionReadyMs: reversal && second ? since(time(second.ms), time(reversal.ms)) : null,
    },
  };
}

type PlayStage = "first_paint" | "first_interactive" | "next_segment" | "high_detail";

// Only same-origin paths cross the page boundary for the in-memory join.
// Body size after HTTP decompression is distinct from image or model decoding.
export function readCompletedResources() {
  const localPath = (name: string) => {
    const url = new URL(name, location.href);
    return url.origin === location.origin && url.protocol === location.protocol ? url.pathname : null;
  };
  const links = Array.from(document.querySelectorAll("script[src],link[href]"), el =>
    localPath(el.getAttribute("src") ?? el.getAttribute("href") ?? "")?.slice(1));
  const resources = (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).flatMap(e => {
    const path = localPath(e.name);
    return path && e.responseStatus === 200 && e.responseEnd > 0 ? [{
      path, bytes: e.decodedBodySize, encodedBytes: e.encodedBodySize, startMs: e.startTime, completedMs: e.responseEnd,
    }] : [];
  });
  return { links, resources };
}

export function correlateSealedResources(
  manifest: ArtifactManifest, observed: ReturnType<typeof readCompletedResources>,
  plan: Pick<FirstControlPlan, "classifyPlayFileStage" | "stageOverrides">,
) {
  const files = new Map(manifest.files.map(file => [canonicalArtifactRoute(file.path), file]));
  const entryLinkedPaths = new Set(observed.links.filter((path): path is string => typeof path === "string"));
  return observed.resources.flatMap(entry => {
    const file = files.get(entry.path);
    const startMs = time(entry.startMs), completedMs = time(entry.completedMs);
    if (!file || file.bytes !== entry.bytes || !/^[0-9a-f]{64}$/.test(file.sha256Hex) ||
        !Number.isSafeInteger(entry.encodedBytes) || entry.encodedBytes < 0 ||
        startMs === null || completedMs === null || !completedMs || startMs > completedMs) return [];
    const stage = file.path === manifest.entry ? "first_paint"
      : plan.stageOverrides?.[file.path] ??
        plan.classifyPlayFileStage?.(file.path, manifest.entry, file.bytes, { entryLinkedPaths }) ??
        (entryLinkedPaths.has(file.path) || file.path === "assets/main.js" || file.path === "assets/style.css"
          ? "first_paint" : "unknown");
    return [{
      sha256Hex: file.sha256Hex, bytes: file.bytes, encodedBytes: entry.encodedBytes, startMs, completedMs,
      stage: ["first_paint", "first_interactive", "next_segment", "high_detail"].includes(stage) ? stage : "unknown",
      decodeMs: null, mainSceneUseMs: null,
    }];
  });
}
