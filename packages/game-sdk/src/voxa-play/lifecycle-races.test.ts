import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  createVoxaPlayAudioManager,
  createVoxaPlayEnvelope,
  createVoxaPlayRuntime,
  type CreateVoxaPlayRuntimeOptions,
  type PlayDeclarations,
  type VoxaPlayEnvelope,
  type VoxaPlayPayloadMap,
} from "./index.js";

const declarations: PlayDeclarations = {
  viewportMode: "responsive", minViewport: { width: 320, height: 360 }, safeArea: true, fit: "contain",
  inputCapabilities: [{ devices: ["touch"], touchPoints: 1, gestures: ["tap"] }],
  audio: { required: false, supportsMute: true }, graphics: { backend: "canvas2d", memoryRisk: "low" },
  lifecycle: { version: 1, pause: true, resume: true, teardown: true, timeoutMs: 1000 },
  replay: { mode: "native" }, requiredFeatures: [],
  experience: { start: "Start", coreAction: "Jump", observableResult: "Jumped", restart: "Restart" },
};
const identity = { buildId: "build_1", artifactDigest: "a".repeat(64), mountId: "races", generation: 1 };
const gesture = { isTrusted: true };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// Drain all runnable continuations without settling any of the controlled promises.
const drain = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture(options: Partial<CreateVoxaPlayRuntimeOptions> = {}) {
  const emitted: VoxaPlayEnvelope[] = [];
  const runtime = createVoxaPlayRuntime({
    declarations, identity, windowObject: null, documentObject: null,
    onEmit: e => emitted.push(e), ...options,
  });
  let seq = 0;
  function send<T extends keyof VoxaPlayPayloadMap>(type: T, id: string, payload: VoxaPlayPayloadMap[T]) {
    runtime.receive(createVoxaPlayEnvelope(identity, ++seq, id, type, payload) as VoxaPlayEnvelope);
  }
  return { runtime, emitted, send };
}

function mediaElement() {
  return {
    muted: false, paused: false,
    pause() { this.paused = true; },
    play() { this.paused = false; },
  };
}

describe("VoxaPlay command races", () => {
  it.each(["PAUSE", "CONTEXT_LOST", "TEARDOWN"] as const)("invalidates a slow RESUME on %s", async stop => {
    const hook = deferred();
    const media = mediaElement();
    const { runtime, send, emitted } = fixture({
      hooks: { onResume: () => hook.promise },
      audio: { initialMuted: false, getMediaElements: () => [media] },
    });
    send("PAUSE", "p1", {});
    await drain();
    send("RESUME", "r1", {});
    if (stop === "CONTEXT_LOST") runtime.notifyContextLost(true);
    else send(stop, "p2", {});
    expect(runtime.inputOwner).toBe(false);
    expect(media).toMatchObject({ muted: true, paused: true });
    hook.resolve();
    await drain();
    expect(runtime.paused).toBe(true);
    expect(runtime.audio.paused).toBe(true);
    expect(media).toMatchObject({ muted: true, paused: true });
    expect(emitted.filter(e => e.requestId === "r1")).toEqual([]);
  });

  it("keeps lifecycle replies independent of SET_MUTED and rejects an obsolete pause", async () => {
    const start = deferred(), pause = deferred(), resume = deferred();
    const { runtime, send, emitted } = fixture({
      hooks: { onStart: () => start.promise, onPause: () => pause.promise, onResume: () => resume.promise },
    });
    send("START", "s", { mode: "instant" });
    send("SET_MUTED", "m1", { muted: false });
    start.resolve();
    await drain();
    send("PAUSE", "p", {});
    send("RESUME", "r", {});
    send("SET_MUTED", "m2", { muted: true });
    resume.resolve();
    await drain();
    send("PAUSE", "p2", {});
    pause.resolve();
    await drain();
    expect(runtime.audio.muted).toBe(true);
    expect(emitted.filter(e => e.type !== "AUDIO_STATE").map(e => e.requestId)).toEqual(["s", "r", "p2"]);
  });

  it("suppresses a late audio resume and a superseded mute reply", async () => {
    const resume = deferred(), unlock = deferred();
    const media = mediaElement();
    const { send, emitted, runtime } = fixture({
      audio: {
        initialMuted: false, getMediaElements: () => [media], isUserActivationActive: () => true,
        onResume: () => resume.promise, onUnlockInGesture: () => unlock.promise,
      },
    });
    send("RESUME", "r", {});
    await drain();
    send("SET_MUTED", "unmute", { muted: false });
    send("SET_MUTED", "mute", { muted: true });
    send("PAUSE", "p", {});
    unlock.resolve();
    resume.resolve();
    await drain();
    expect(media).toMatchObject({ muted: true, paused: true });
    expect(runtime.audio.paused).toBe(true);
    expect(emitted.map(e => e.requestId)).toEqual(["p"]);
  });

  it("deduplicates a title START through notifyStarted and cancels pending title input on pause", async () => {
    const onStart = vi.fn();
    const { runtime, send, emitted } = fixture({ hooks: { onStart } });
    send("START", "s1", { mode: "title" });
    await drain();
    send("START", "s1", { mode: "title" });
    runtime.notifyStarted("first");
    send("START", "s1", { mode: "title" });
    send("START", "s2", { mode: "title" });
    send("PAUSE", "p", {});
    runtime.notifyStarted("late");
    await drain();
    expect(onStart).toHaveBeenCalledTimes(2);
    expect(runtime.roundId).toBe("first");
    expect(emitted.map(e => e.requestId)).toEqual(["s1", "s1", "p"]);
  });

  it("shares in-flight replay work, caches the result and never replays an obsolete success", async () => {
    const hook = deferred();
    const onReplay = vi.fn(() => hook.promise);
    const { send, emitted } = fixture({ hooks: { onReplay } });
    const replay = () => send("REQUEST_REPLAY", "game", { roundId: "round2" });
    replay();
    replay();
    expect(onReplay).toHaveBeenCalledTimes(1);
    expect(emitted).toHaveLength(0);
    hook.resolve();
    await drain();
    expect(emitted.map(e => e.type)).toEqual(["REPLAYED"]);
    replay();
    expect(emitted.map(e => e.type)).toEqual(["REPLAYED", "REPLAYED"]);
    send("PAUSE", "p", {});
    replay();
    await drain();
    expect(emitted.map(e => e.type)).toEqual(["REPLAYED", "REPLAYED", "PAUSED"]);
    expect(onReplay).toHaveBeenCalledTimes(1);
  });

  it.each(["START", "REQUEST_REPLAY"] as const)("turns a synchronous %s throw into a retryable error", async type => {
    const hook = vi.fn().mockImplementationOnce(() => { throw Error("hook"); });
    const { send, emitted } = fixture({ hooks: { onStart: hook, onReplay: hook } });
    const attempt = () => type === "START" ? send(type, "x", { mode: "instant" }) : send(type, "x", { roundId: "next" });
    expect(attempt).not.toThrow();
    await drain();
    expect(emitted).toMatchObject([{
      requestId: "x", type: "ERROR", payload: { code: type === "START" ? "START_FAILED" : "REPLAY_FAILED", recoverable: true },
    }]);
    attempt();
    await drain();
    expect(hook).toHaveBeenCalledTimes(2);
    expect(emitted[1]?.type).toBe(type === "START" ? "STARTED" : "REPLAYED");
  });
});

describe("VoxaPlay audio races", () => {
  it("cuts media synchronously while both unlock and suspend hooks are pending", async () => {
    const unlock = deferred(), suspend = deferred();
    const media = mediaElement();
    const onUnlockInGesture = vi.fn(() => unlock.promise);
    const audio = createVoxaPlayAudioManager({
      initialMuted: false, getMediaElements: () => [media], onUnlockInGesture, onSuspend: () => suspend.promise,
    });
    const play = vi.spyOn(media, "play");
    const unlocking = audio.notifyUserGesture(gesture);
    expect(onUnlockInGesture).toHaveBeenCalledTimes(1);
    const pausing = audio.pause();
    const calls = play.mock.calls.length;
    expect(media).toMatchObject({ muted: true, paused: true });
    unlock.resolve();
    await unlocking;
    expect(play).toHaveBeenCalledTimes(calls);
    expect(media).toMatchObject({ muted: true, paused: true });
    suspend.resolve();
    await pausing;
  });

  it("silences resources published by a lazy engine after the gesture was cancelled", async () => {
    const unlock = deferred();
    const media = mediaElement();
    let available = false;
    const ctx = {
      state: "running",
      async suspend() { this.state = "suspended"; },
      async resume() { this.state = "running"; },
      async close() { this.state = "closed"; },
    };
    const audio = createVoxaPlayAudioManager({
      initialMuted: false,
      getMediaElements: () => available ? [media] : [],
      getAudioContext: () => available ? ctx : null,
      async onUnlockInGesture() { await unlock.promise; available = true; },
    });
    const unlocking = audio.notifyUserGesture(gesture);
    await audio.pause();
    unlock.resolve();
    expect(await unlocking).toBe("muted");
    expect(media).toMatchObject({ muted: true, paused: true });
    expect(ctx.state).toBe("suspended");
  });

  it("does not let a late suspend hook mute or pause a newer trusted resume", async () => {
    const suspend = deferred();
    const media = mediaElement();
    const audio = createVoxaPlayAudioManager({
      initialMuted: false, getMediaElements: () => [media],
      async onSuspend() { await suspend.promise; media.muted = true; },
    });
    const pausing = audio.pause();
    expect(await audio.resume(gesture)).toBe("audible");
    suspend.resolve();
    await pausing;
    expect(media).toMatchObject({ muted: false, paused: false });
    expect(audio.wireState).toBe("audible");
  });

  it("repairs a late native suspend of a running context after RESUME", async () => {
    const suspend = deferred();
    const ctx = {
      state: "running",
      async suspend() { await suspend.promise; this.state = "suspended"; },
      async resume() { this.state = "running"; },
      async close() { this.state = "closed"; },
    };
    const audio = createVoxaPlayAudioManager({ initialMuted: false, getAudioContext: () => ctx });
    const pausing = audio.pause();
    await drain();
    await audio.resume();
    suspend.resolve();
    await pausing;
    expect(ctx.state).toBe("running");
    expect(audio.wireState).toBe("audible");
  });

  it.each(["pause", "mute", "teardown"])("silences late native play and resume after %s", async stop => {
    const play = deferred(), resume = deferred();
    const media = { ...mediaElement(), paused: true, async play() { await play.promise; this.paused = false; } };
    const ctx = {
      state: "suspended",
      async suspend() { this.state = "suspended"; },
      async resume() { await resume.promise; this.state = "running"; },
      async close() { this.state = "closed"; },
    };
    const audio = createVoxaPlayAudioManager({
      initialMuted: false, getAudioContext: () => ctx, getMediaElements: () => [media],
    });
    const unlocking = audio.notifyUserGesture(gesture);
    await drain();
    if (stop === "mute") await audio.setMuted(true);
    else if (stop === "pause") await audio.pause();
    else await audio.teardown();
    play.resolve();
    await drain();
    expect(media).toMatchObject({ paused: true, muted: true });
    resume.resolve();
    await unlocking;
    expect(ctx.state).toBe(stop === "teardown" ? "closed" : "suspended");
    expect(media).toMatchObject({ paused: true, muted: true });
    expect(audio.wireState).toBe("muted");
  });
});

it("preserves lifecycle and audio invariants across 1,000 seeded schedules", async () => {
  const totals = {
    commands: 0, retries: 0, resolutions: 0, lateResolutions: 0, replies: 0, resumes: 0,
    plays: 0, hooks: 0, contextLosses: 0, cleanups: 0,
  };
  for (let seed = 1; seed <= 1000; seed++) {
    let state = seed;
    function pick(n: number) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor(state / 2 ** 32 * n);
    }
    const pending: Array<() => void> = [];
    function delay() {
      return new Promise<void>(resolve => pending.push(resolve));
    }
    let lifecycle = "", mute = "", dispatching = "";
    let paused = false, muted = false, disposed = false;
    let cleanups = 0, teardownHooks = 0, postDisposePlays = 0, disposedReplies = 0;
    const invocations = new Map<string, number>();
    function hook() {
      invocations.set(dispatching, (invocations.get(dispatching) ?? 0) + 1);
      return delay();
    }
    const media = {
      ...mediaElement(), paused: true,
      async play() {
        totals.plays++;
        if (disposed) postDisposePlays++;
        await delay();
        this.paused = false;
      },
    };
    const ctx = {
      state: "suspended",
      async suspend() { await delay(); this.state = "suspended"; },
      async resume() { await delay(); this.state = "running"; },
      async close() { this.state = "closed"; },
    };
    const { runtime, send, emitted } = fixture({
      hooks: {
        onStart: hook, onPause: hook, onResume: hook, onReplay: hook,
        onTeardown() { teardownHooks++; return delay(); },
      },
      audio: {
        initialMuted: false, getMediaElements: () => [media], getAudioContext: () => ctx,
        onUnlockInGesture: delay, onSuspend: delay, onResume: delay,
      },
    });
    runtime.resources.addCleanup(() => { cleanups++; });
    const retries: Array<() => void> = [];
    const expectedHooks = new Set<string>();
    const check = (valid: boolean, detail: string) => {
      if (!valid) throw Error(`Seed ${seed}, request ${dispatching}: ${detail}`);
    };
    async function verify() {
      await drain();
      for (const { type, requestId, payload } of emitted.splice(0)) {
        if (type === "DISPOSED") {
          disposedReplies++;
          check(disposed && requestId === "end", "unexpected disposal");
        } else if (type === "AUDIO_STATE") {
          check(!disposed && (requestId.startsWith("audio_") || requestId === mute), "stale audio reply");
          if ("state" in payload && payload.state === "audible") check(!paused && !muted, "audible while silent");
        } else if (type !== "CONTEXT_LOST") {
          check(!disposed && requestId === lifecycle && type !== "ERROR", `unexpected ${type} for ${requestId}`);
          totals.replies++;
        }
      }
      check(runtime.paused === paused && runtime.disposed === disposed, "lifecycle mismatch");
      check(runtime.audio.muted === muted, "mute intent changed");
      if (paused || muted || disposed) check(media.muted && media.paused, "live media during silence");
      check(postDisposePlays === 0, "play after teardown");
    }
    async function resolveOne() {
      if (!pending.length) return;
      totals.resolutions++;
      if (disposed) totals.lateResolutions++;
      pending.splice(pick(pending.length), 1)[0]!();
      await verify();
    }
    const end = 20 + pick(21);
    void runtime.notifyUserGesture(gesture);
    for (let step = 0; step < end; step++) {
      const id = `cmd_${step}`;
      const action = pick(12);
      if (action <= 5) {
        const type = (["PAUSE", "RESUME", "SET_MUTED", "REQUEST_REPLAY", "START", "SET_MUTED"] as const)[action]!;
        const nextMuted = pick(2) === 1;
        if (type === "SET_MUTED") {
          mute = id;
          muted = nextMuted;
        } else {
          lifecycle = id;
          expectedHooks.add(id);
          paused = type === "PAUSE";
          if (type === "PAUSE" || type === "RESUME") mute = "";
        }
        const issue = () => {
          dispatching = id;
          if (type === "SET_MUTED") send(type, id, { muted: nextMuted });
          else if (type === "REQUEST_REPLAY") send(type, id, { roundId: id });
          else if (type === "START") send(type, id, { mode: "instant" });
          else send(type, id, {});
        };
        retries.push(issue);
        totals.commands++;
        issue();
        if (type === "RESUME") {
          totals.resumes++;
          const now = (step + 1) * 600_000;
          check(runtime.stepClock(now) === 0 && runtime.stepClock(now + 16) === 0.016, "resume dt");
        }
      } else if (action === 6) {
        paused = true;
        lifecycle = mute = "";
        totals.contextLosses++;
        runtime.notifyContextLost(true);
      } else if (action === 7 && retries.length) {
        totals.retries++;
        retries[pick(retries.length)]!();
      } else if (action === 8) {
        void runtime.notifyUserGesture(gesture);
      } else if (action === 9) {
        while (pending.length) await resolveOne();
      } else {
        await resolveOne();
      }
      await verify();
    }
    disposed = paused = true;
    send("TEARDOWN", "end", {});
    send("TEARDOWN", "again", {});
    runtime.dispose();
    send("RESUME", "late", {});
    void runtime.notifyUserGesture(gesture);
    await verify();
    while (pending.length) await resolveOne();
    check(ctx.state === "closed", "context reopened");
    check(cleanups === 1 && teardownHooks === 1 && disposedReplies === 1, "teardown count");
    check(invocations.size === expectedHooks.size && [...expectedHooks].every(id => invocations.get(id) === 1),
      "missing or duplicate hook invocation");
    totals.hooks += invocations.size;
    totals.cleanups += cleanups;
  }
  expect(totals.cleanups).toBe(1000);
  expect(Math.min(totals.replies, totals.resumes, totals.plays, totals.retries)).toBeGreaterThan(0);
  console.info("VoxaPlay seeded schedules", totals);
});

it("keeps native media and Web Audio in sync with trusted gestures in headless Chromium", async () => {
  const { chromium, resolveChromiumBinary } = await import("../../../playtest/src/browser.js");
  const { build } = createRequire(new URL("../../../engines/three-3d/package.json", import.meta.url))("esbuild");
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("./audio.ts", import.meta.url))],
    bundle: true, write: false, globalName: "sdk",
  });
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage();
    await page.setContent('<button>Enable audio</button><audio loop></audio>');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(async () => {
      // Five seconds of local silent PCM. No network, system volume or playback policy changes.
      const media = document.querySelector("audio")!;
      const wav = new Uint8Array(44 + 80000);
      const header = new DataView(wav.buffer);
      wav.set(new TextEncoder().encode("RIFF    WAVEfmt "));
      header.setUint32(4, wav.length - 8, true);
      header.setUint32(16, 16, true);
      header.setUint16(20, 1, true);
      header.setUint16(22, 1, true);
      header.setUint32(24, 8000, true);
      header.setUint32(28, 16000, true);
      header.setUint16(32, 2, true);
      header.setUint16(34, 16, true);
      wav.set(new TextEncoder().encode("data"), 36);
      header.setUint32(40, wav.length - 44, true);
      media.src = URL.createObjectURL(new Blob([wav], { type: "audio/wav" }));
      const ctx = new AudioContext();
      await ctx.suspend();
      const calls: string[] = [];
      let inside = false;
      const record = (name: string) => calls.push(inside && navigator.userActivation.isActive ? name : "outside");
      const play = media.play.bind(media), resume = ctx.resume.bind(ctx);
      media.play = () => { record("play"); return play(); };
      ctx.resume = () => { record("resume"); return resume(); };
      let finishUnlock!: () => void, finishSuspend!: () => void;
      const unlock = new Promise<void>(resolve => { finishUnlock = resolve; });
      const suspend = new Promise<void>(resolve => { finishSuspend = resolve; });
      const { sdk } = window as unknown as { sdk: typeof import("./audio.js") };
      const audio = sdk.createVoxaPlayAudioManager({
        initialMuted: false,
        getMediaElements: () => [media],
        getAudioContext: () => ctx,
        onUnlockInGesture() { record("unlock"); return unlock; },
        onSuspend: () => suspend,
      });
      document.querySelector("button")!.onpointerdown = event => {
        inside = event.isTrusted;
        if (audio.paused) void audio.resume(event);
        else void audio.notifyUserGesture(event);
        inside = false;
      };
      const sample = () => ({
        paused: media.paused, muted: media.muted, time: media.currentTime, context: ctx.state, calls,
      });
      Object.assign(window, { audio, sample, finishUnlock, finishSuspend });
    });
    const sample = () => page.evaluate<{ paused: boolean; muted: boolean; time: number; context: string; calls: string[] }>("sample()");
    await page.locator("button").click();
    await page.waitForFunction("sample().time > 0.05 && sample().context === 'running'");
    const playing = await sample();
    expect(playing).toMatchObject({ paused: false, muted: false, calls: ["unlock", "resume", "play"] });
    const cut = await page.evaluate("window.pausing = audio.pause(); finishUnlock(); sample()");
    expect(cut).toMatchObject({ paused: true, muted: true });
    await page.waitForFunction("sample().context === 'suspended'");
    const stopped = await sample();
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 150)));
    expect(await sample()).toEqual(stopped);
    await page.locator("button").click();
    await page.waitForFunction(`sample().time > ${stopped.time} + 0.05 && sample().context === 'running'`);
    await page.evaluate("finishSuspend(); pausing");
    const resumed = await sample();
    expect(resumed).toMatchObject({ paused: false, muted: false, context: "running", calls: [...playing.calls, ...playing.calls] });
    await page.evaluate("audio.teardown()");
    await page.locator("button").click();
    const closed = await sample();
    expect(closed).toMatchObject({ paused: true, muted: true, context: "closed", calls: resumed.calls });
    console.info("VoxaPlay Chromium", browser.version(), { playing, stopped, resumed, closed });
  } finally {
    await browser.close();
  }
});
