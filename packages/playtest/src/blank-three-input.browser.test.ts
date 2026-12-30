import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GameSnapshotSchema, type BuiltArtifact, type EngineAdapter, type GameSnapshot,
} from "@pressmake/protocol";
import { PlayDeclarationsSchema, type PlayDeclarations } from "@pressmake/protocol/play";
import { chromium, type Browser, type Frame } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { chromiumPlatformArgs, chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { PlaywrightPlaytestRunner } from "./runner.js";
import { startSealedArtifactServer, type SealedArtifactServer } from "./server.js";
import { mount, prepareContext } from "./voxa-play/mount.js";
import { checkPolicies } from "./voxa-play/policy.js";

let dir: string;
let adapter: EngineAdapter;
let artifact: BuiltArtifact;
let declarations: PlayDeclarations;
let server: SealedArtifactServer;
let browser: Browser;
let entry: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "blank-three-"));
  const url = new URL("../../engines/three-3d/dist/index.js", import.meta.url).href;
  const { Three3DEngineAdapter } = await import(url);
  adapter = new Three3DEngineAdapter();
  const src = join(dir, "starter");
  await adapter.scaffold(src, "blank", "Blank Three");
  artifact = await adapter.build(src, join(dir, "dist"), { timeoutMs: 60_000 });
  declarations = PlayDeclarationsSchema.parse(JSON.parse(await readFile(join(src, "src/voxa-play.json"), "utf8")));
  server = await startSealedArtifactServer(artifact);
  entry = server.baseUrl + "/" + artifact.manifest.entry;
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({
    headless: true, ...(executablePath ? { executablePath } : {}),
    args: [...chromiumPlatformArgs(), ...chromiumRenderingArgs(true)],
  });
}, 90_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

it("passes every desktop and mobile core assertion with visual review V2 enabled", async () => {
  const profile = adapter.playtestProfile({
    projectId: "blank", name: "Blank Three", engineId: "three-3d", skeletonId: "blank", archetypeId: "original",
    servingProfile: "standard-static", createdAt: new Date().toISOString(),
  });
  profile.visualGateMode = "visual-review-v2";
  const runner = new PlaywrightPlaytestRunner();
  const seed = 0;
  const startSceneId = "main";
  const evidence = await runner.run({
    artifact, profile, seed, startSceneId, evidenceOutputDir: join(dir, "evidence"),
  });
  expect(evidence.verificationTrack).toBe("full_gate");
  expect(evidence.pageErrors).toEqual([]);
  expect(evidence.consoleErrors).toEqual([]);
  expect(evidence.assertions.filter(a => !a.passed)).toEqual([]);
  const core = evidence.assertions.filter(a => profile.mandatoryAssertions.includes(a.id));
  expect(core).toHaveLength(12);
  for (const viewport of ["desktop", "mobile"]) {
    expect(core.filter(a => a.viewportId === viewport).map(a => a.id).sort())
      .toEqual([...profile.mandatoryAssertions].sort());
  }
  expect(evidence.visualGateMode).toBe("visual-review-v2");
  expect(evidence.visualReviewManifests?.map(m => m.viewport.id).sort()).toEqual(["desktop", "mobile"]);
  expect(evidence.qualityAssessment).toBeDefined();
  expect(JSON.stringify(evidence.qualityAssessment)).not.toContain("CANVAS_BLACK_OR_FROZEN");
  console.info("Blank Three", {
    browser: browser.version(), core: core.length, assertions: evidence.assertions.length, visual: evidence.visualDeliveryStatus,
    playable: evidence.playabilityStatus, quality: evidence.qualityAssessment?.rejectionReasons,
  });
  expect(evidence.playabilityStatus).toBe("verified");
}, 120_000);

type GameWindow = Window & {
  __PRESSMAKE__: {
    getSnapshot(): GameSnapshot;
    restart(seed?: number): void;
    getProjectionObjects(): { kind: string; worldPos?: object }[];
  };
};

async function snapshot(frame: Frame) {
  return GameSnapshotSchema.parse(await frame.evaluate(() => (window as unknown as GameWindow).__PRESSMAKE__.getSnapshot()));
}

it.each(["Enter", "Space"])("starts with %s without counting the start press or its repeats", async key => {
  const page = await browser.newPage();
  try {
    await page.goto(entry + "?seed=17");
    await page.getByRole("button", { name: "Start", exact: true }).waitFor();
    await page.keyboard.down(key);
    await page.keyboard.down(key);
    await page.keyboard.up(key);
    expect(await snapshot(page.mainFrame())).toMatchObject({
      phase: "playing", seed: 17, metrics: { score: 0, audioCueCount: 0 }, recentEvents: [],
    });
    await page.keyboard.press("Space");
    expect((await snapshot(page.mainFrame())).metrics.score).toBe(1);
    await page.mouse.move(640, 360);
    await page.mouse.down();
    await page.mouse.move(648, 360);
    expect(Number((await snapshot(page.mainFrame())).metrics.playerX)).toBeGreaterThan(0);
    await page.mouse.move(640, 360);
    await page.mouse.up();
    expect((await snapshot(page.mainFrame())).metrics).toMatchObject({ score: 1, playerX: 0 });
    await page.mouse.click(640, 360);
    expect((await snapshot(page.mainFrame())).metrics.score).toBe(2);
    for (const [code, axis, sign] of [
      ["ArrowLeft", "playerX", -1], ["d", "playerX", 1], ["a", "playerX", -1],
      ["w", "playerZ", -1], ["s", "playerZ", 1],
    ] as const) {
      const before = Number((await snapshot(page.mainFrame())).metrics[axis]);
      await page.keyboard.down(code);
      await expect.poll(async () => sign * (Number((await snapshot(page.mainFrame())).metrics[axis]) - before),
        { timeout: 5_000 })
        .toBeGreaterThan(0);
      await page.keyboard.up(code);
    }
    expect((await snapshot(page.mainFrame())).metrics.score).toBe(2);
  } finally {
    await page.close();
  }
});

// A suspended game context freezes its analyser history. Tap each destination in
// parallel and let a single independent audio clock age out previous samples.
const installMeter = `(() => {
  const meters = [];
  let receiver;
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (to, ...args) {
    const result = connect.call(this, to, ...args);
    if (to === this.context.destination) {
      const sink = this.context.createMediaStreamDestination();
      connect.call(this, sink, args[0] ?? 0);
      if (!receiver) {
        receiver = new AudioContext({ sinkId: { type: "none" } });
        void receiver.resume();
      }
      const capture = receiver.createMediaStreamSource(sink.stream);
      const meter = receiver.createAnalyser();
      meter.fftSize = 32768;
      capture.connect(meter);
      meters.push({ sink, capture, meter });
    }
    return result;
  };
  const samples = new Float32Array(32768);
  window.readOutput = () => {
    let peak = 0;
    for (const { meter } of meters) {
      meter.getFloatTimeDomainData(samples);
      for (const value of samples) peak = Math.max(peak, Math.abs(value));
    }
    return { peak, seconds: receiver?.currentTime ?? 0 };
  };
  window.closeMeter = async () => {
    window.removeEventListener("pagehide", window.closeMeter);
    AudioNode.prototype.connect = connect;
    const tracks = meters.flatMap(({ sink }) => sink.stream.getTracks());
    for (const { capture } of meters) capture.disconnect();
    for (const track of tracks) track.stop();
    meters.length = 0;
    await receiver?.close();
    return receiver?.state === "closed" && tracks.every(track => track.readyState === "ended");
  };
  window.addEventListener("pagehide", window.closeMeter);
})()`;

it.each(["feed_desktop", "feed_portrait"] as const)(
  "%s separates drags, taps and held input across UI, R, VoxaPlay and bridge resets",
  async policy => {
    const { width, height, deviceProfile } = checkPolicies[policy];
    const mobile = policy === "feed_portrait";
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: mobile, isMobile: mobile });
    const faults = { pageErrors: 0, missingAssets: 0, blockedRequests: 0 };
    const parent = "http://127.0.0.1:" + (server.port === 18080 ? 18081 : 18080);
    try {
      await prepareContext(context, parent, entry, faults);
      await context.addInitScript(installMeter);
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => {
        if (message.type() === "error") errors.push(message.text());
      });
      const game = await mount(page, {
        policy, deviceProfile, policyVersion: "v1", declarations, releaseId: "blankstarter",
        artifactDigest: artifact.artifactDigestHex, challenge: randomBytes(32).toString("base64url"),
      }, parent, entry, false);
      const { child, send, receive } = game;
      const read = () => snapshot(child);
      const output = () => child.evaluate<{ peak: number; seconds: number }>("window.readOutput()");
      // On busy CI hosts the audio clock can take longer than a wall second to
      // advance 300 ms or clear the analyser history between cues.
      const audioPoll = { interval: 25, timeout: 5_000 };
      const measurePeak = async (baseline: number) => {
        let peak = 0;
        let seconds = 0;
        await expect.poll(async () => {
          const sample = await output();
          peak = Math.max(peak, sample.peak);
          seconds = sample.seconds - baseline;
          return seconds;
        }, audioPoll).toBeGreaterThan(0.3);
        return { peak, seconds };
      };
      const cdp = await context.newCDPSession(page);
      const touch = (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", dx = 0) =>
        cdp.send("Input.dispatchTouchEvent", {
          type, touchPoints: type === "touchEnd" || type === "touchCancel" ? [] : [{ x: width / 2 + dx, y: height / 2 }],
        });
      const button = async (name: string) => {
        const target = child.getByRole("button", { name, exact: true });
        expect(await target.isVisible()).toBe(true);
        const rect = (await target.boundingBox())!;
        const x = rect.x + rect.width / 2;
        const y = rect.y + rect.height / 2;
        if (mobile) await page.touchscreen.tap(x, y);
        else await page.mouse.click(x, y);
      };
      const screenshots = process.env.PRESSMAKE_BLANK_THREE_SCREENSHOTS;
      const capture = (name: string) => page.screenshot(screenshots ? { path: join(screenshots, name + ".png") } : {});
      // Exclude the HUD. An updated score or mute label cannot stand in for a changed WebGL frame.
      const frameHash = async () => createHash("sha256").update(await page.screenshot({
        clip: { x: 0, y: 80, width, height: height - 80 },
      })).digest("hex");
      const camera = () => child.evaluate(() => (window as unknown as GameWindow).__PRESSMAKE__.getProjectionObjects()
        .find(object => object.kind === "camera")?.worldPos);
      const start = await send("START", { mode: "title" });
      await page.clock.runFor(96);
      expect(await read()).toMatchObject({ phase: "menu", tick: 0, metrics: { score: 0 } });
      if (!mobile && screenshots) await capture("desktop-menu");
      await button("Start");
      await receive("STARTED", start);
      const canvas = (await child.locator("canvas").boundingBox())!;
      expect(canvas).toMatchObject({ width, height });
      const initialCamera = await camera();
      expect(initialCamera).toBeDefined();
      expect(await read()).toMatchObject({ phase: "playing", metrics: { score: 0, audioMuted: true }, recentEvents: [] });

      // Blur must discard both a held key and an unfinished tap. Cancel must let a fresh touch begin.
      await page.keyboard.down("ArrowLeft");
      if (mobile) await touch("touchStart");
      await child.evaluate(() => window.dispatchEvent(new Event("blur")));
      await page.clock.runFor(96);
      await page.keyboard.up("ArrowLeft");
      if (mobile) {
        await touch("touchEnd");
        await touch("touchStart");
        await touch("touchCancel");
      }
      // A paused host owns input. Neither a held direction nor a half-finished tap may survive.
      await page.keyboard.down("ArrowLeft");
      if (mobile) await touch("touchStart");
      await receive("PAUSED", await send("PAUSE", {}));
      await page.keyboard.press("r");
      await page.keyboard.press("m");
      expect(await read()).toMatchObject({ phase: "paused", metrics: { audioMuted: true } });
      await receive("RESUMED", await send("RESUME", {}));
      if (mobile) await touch("touchEnd");
      await page.clock.runFor(64);
      await page.keyboard.up("ArrowLeft");
      expect(await read()).toMatchObject({ phase: "playing", metrics: { score: 0, playerX: 0 } });
      const unmute = await receive("AUDIO_STATE", await send("SET_MUTED", { muted: false }));
      expect(["audible", "blocked"]).toContain(unmute.payload.state);
      const results = [];
      for (const resetBy of ["button", "key", "replay", "bridge"] as const) {
        const muted = resetBy === "key" || resetBy === "bridge";
        if (resetBy === "key" || resetBy === "replay") {
          await button("Mute");
          expect((await receive("AUDIO_STATE")).payload.state).toBe(muted ? "muted" : "audible");
        }
        if (resetBy === "bridge") {
          expect((await receive("AUDIO_STATE", await send("SET_MUTED", { muted: true }))).payload.state).toBe("muted");
        }
        expect(await child.locator("#btn-mute").getAttribute("aria-pressed")).toBe(String(muted));
        const before = await read();
        if (resetBy === "replay") expect(before.metrics.audioContextState).toBe("running");
        expect(before).toMatchObject({
          phase: "playing", seed: 42, recentEvents: [],
          metrics: { score: 0, playerX: 0, playerZ: 0, audioMuted: muted, audioCueCount: 0, pulse: 0 },
        });
        const idleHash = await frameHash();
        await expect.poll(async () => (await output()).peak, audioPoll).toBe(0);
        const movementStart = await output();
        if (mobile) {
          await touch("touchStart");
          for (const dx of [30, 60, 90, 120]) await touch("touchMove", dx);
          await touch("touchEnd");
        } else {
          await page.keyboard.down("ArrowRight");
          await page.clock.runFor(192);
          await page.keyboard.up("ArrowRight");
        }
        if (resetBy === "button" && unmute.payload.state === "blocked") {
          expect((await receive("AUDIO_STATE")).payload.state).toBe("audible");
        }
        const moved = await read();
        const dx = Number(moved.metrics.playerX);
        expect(dx).toBeGreaterThan(0);
        const grabCues = mobile && !muted ? 1 : 0;
        expect(moved).toMatchObject({ metrics: { score: 0, playerZ: 0, audioCueCount: grabCues }, recentEvents: [] });
        expect(moved.metrics.audioContextState).toBe(muted ? "suspended" : "running");
        const grab = mobile ? await measurePeak(movementStart.seconds) : undefined;
        const grabPeak = grab?.peak;
        if (mobile && muted) expect(grabPeak).toBe(0);
        if (mobile && !muted) expect(grabPeak).toBeGreaterThan(0.0005);
        await page.clock.runFor(96);
        expect((await read()).metrics.playerX).toBe(dx);
        const movedHash = await frameHash();
        expect(movedHash).not.toBe(idleHash);
        if (resetBy === "button" && screenshots) await capture(mobile ? "mobile-playing" : "desktop-playing");

        // Wait out all previous audio before measuring this one confirmation.
        await expect.poll(async () => (await output()).peak, audioPoll).toBe(0);
        const baseline = await output();
        if (mobile) {
          await touch("touchStart");
          await touch("touchMove", 7);
          expect((await read()).metrics.score).toBe(0);
          await touch("touchEnd");
        } else await page.keyboard.press("Space");
        const confirmed = await read();
        expect(confirmed).toMatchObject({
          metrics: { score: 1, playerX: dx, playerZ: 0, pulse: 1, audioCueCount: muted ? 0 : grabCues + 1 },
          recentEvents: ["score"],
        });
        const { peak, seconds } = await measurePeak(baseline.seconds);
        if (muted) expect(peak).toBe(0);
        else expect(peak).toBeGreaterThan(0.005);
        await page.clock.runFor(48);
        expect(await frameHash()).not.toBe(movedHash);
        await page.keyboard.down("KeyW");
        if (mobile && resetBy !== "button") await touch("touchStart");
        await page.clock.runFor(64);
        const held = await read();
        expect(Number(held.metrics.playerZ)).toBeLessThan(0);
        if (resetBy === "button") await button("Restart");
        if (resetBy === "key") await page.keyboard.press("r");
        if (resetBy === "replay") await receive("REPLAYED", await send("REQUEST_REPLAY", { roundId: "next" }));
        if (resetBy === "bridge") await child.evaluate(() => (window as unknown as GameWindow).__PRESSMAKE__.restart(7));
        const reset = await read();
        results.push({ resetBy, dx, score: confirmed.metrics.score, muted, peak, seconds, grabPeak, grabSeconds: grab?.seconds,
          audioContextState: moved.metrics.audioContextState, ticks: [held.tick, reset.tick],
          frames: [idleHash.slice(0, 12), movedHash.slice(0, 12)] });
        expect(reset).toMatchObject({
          phase: "playing", seed: resetBy === "bridge" ? 7 : 42, tick: 0, recentEvents: [],
          metrics: { playerX: 0, playerZ: 0, score: 0, audioMuted: muted, audioCueCount: 0, pulse: 0 },
        });
        expect(await camera()).toEqual(initialCamera);
        if (mobile && resetBy !== "button") await touch("touchEnd");
        await page.clock.runFor(128);
        await page.keyboard.up("KeyW");
        const idle = await read();
        expect(idle.tick).toBeGreaterThan(0);
        expect(idle.metrics).toMatchObject({ playerX: 0, playerZ: 0, score: 0 });
        expect(await frameHash()).toBe(idleHash);
      }
      if (mobile) await page.touchscreen.tap(width / 2, height / 2);
      else await page.keyboard.press("Space");
      expect(await read()).toMatchObject({ seed: 7, metrics: { score: 1, audioCueCount: 0 } });

      // Negative control: a second graph bypassing the muted mixer must still
      // produce a nonzero reading. Chromium's silent sink keeps it off speakers.
      const silent = await measurePeak((await output()).seconds);
      expect(silent.peak).toBe(0);
      const rogue = await child.evaluateHandle(() => {
        const ctx = new AudioContext({ sinkId: { type: "none" } } as AudioContextOptions);
        const source = ctx.createConstantSource();
        source.offset.value = 0.25;
        source.connect(ctx.destination);
        source.start();
        void ctx.resume();
        return ctx;
      });
      try {
        const leak = await measurePeak((await output()).seconds);
        expect(leak.peak).toBeCloseTo(0.25);
        console.info(policy, "parallel graph", leak);
      } finally {
        await rogue.evaluate(ctx => ctx.close());
        await rogue.dispose();
      }
      await receive("DISPOSED", await send("TEARDOWN", {}));
      expect(await child.evaluate(() => "__PRESSMAKE__" in window)).toBe(false);
      expect(await child.evaluate("window.closeMeter()")).toBe(true);
      expect(faults, errors.join("\n")).toEqual({ pageErrors: 0, missingAssets: 0, blockedRequests: 0 });
      await game.close();
      console.info(policy, "initial unmute", unmute.payload.state, results);
    } finally {
      await context.close();
    }
  }, 90_000,
);
