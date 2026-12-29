import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluatePromotionGate, GameSnapshotSchema, type BuiltArtifact, type EngineAdapter, type GameSnapshot,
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
  dir = await mkdtemp(join(tmpdir(), "blank-phaser-"));
  const url = new URL("../../engines/phaser-2d/dist/index.js", import.meta.url).href;
  const { Phaser2DEngineAdapter } = await import(url);
  adapter = new Phaser2DEngineAdapter();
  const src = join(dir, "starter");
  await adapter.scaffold(src, "blank", "Blank Phaser");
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
    projectId: "blank", name: "Blank Phaser", engineId: "phaser-2d", skeletonId: "blank", archetypeId: "original",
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
  expect(evidence.assertions).toHaveLength(12);
  for (const viewport of ["desktop", "mobile"]) {
    expect(evidence.assertions.filter(a => a.viewportId === viewport).map(a => a.id).sort())
      .toEqual([...profile.mandatoryAssertions].sort());
  }
  const gate = evaluatePromotionGate(evidence, profile, {
    artifactDigestHex: artifact.artifactDigestHex, testSuiteVersion: runner.suiteVersion, seed, startSceneId,
    requireVisualDelivery: true,
  });
  // A neutral starter demonstrates controls but still needs visual work before promotion.
  expect(evidence.visualGateMode).toBe("visual-review-v2");
  expect(evidence.visualReviewManifests?.map(m => m.viewport.id).sort()).toEqual(["desktop", "mobile"]);
  expect(gate.promotable).toBe(false);
  expect(gate.reasons.some(message => message.includes("visualDeliveryStatus"))).toBe(true);
  console.info("Blank Phaser", {
    browser: browser.version(), assertions: evidence.assertions.length, visual: evidence.visualDeliveryStatus,
    playable: evidence.playabilityStatus, delivery: gate.promotable, quality: evidence.qualityAssessment?.rejectionReasons,
  });
  expect(evidence.playabilityStatus).toBe("verified");
}, 120_000);

type GameWindow = Window & { __PRESSMAKE__: { getSnapshot(): GameSnapshot; reset(seed?: number): void } };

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
    await page.mouse.move(700, 360);
    expect((await snapshot(page.mainFrame())).metrics.playerX).toBe(700);
    await page.mouse.move(640, 360);
    await page.mouse.up();
    expect((await snapshot(page.mainFrame())).metrics).toMatchObject({ score: 1, playerX: 640 });
    await page.mouse.click(640, 360);
    expect((await snapshot(page.mainFrame())).metrics.score).toBe(2);
  } finally {
    await page.close();
  }
});

// Observe each real destination connection in parallel. The simulation clock is controlled by
// the mount, but the analyser history and the elapsed time below use the browser audio clock.
const installMeter = `(() => {
  const meters = [];
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (to, ...args) {
    const result = connect.call(this, to, ...args);
    if (to === this.context.destination) {
      const meter = this.context.createAnalyser();
      meter.fftSize = 32768;
      connect.call(this, meter);
      meters.push(meter);
    }
    return result;
  };
  const samples = new Float32Array(32768);
  window.readOutput = () => {
    let peak = 0;
    let seconds = 0;
    for (const meter of meters) {
      meter.getFloatTimeDomainData(samples);
      for (const value of samples) peak = Math.max(peak, Math.abs(value));
      seconds = Math.max(seconds, meter.context.currentTime);
    }
    return { peak, seconds };
  };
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
        await expect.poll(async () => {
          const sample = await output();
          peak = Math.max(peak, sample.peak);
          return sample.seconds - baseline;
        }, audioPoll).toBeGreaterThan(0.3);
        return peak;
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
      const start = await send("START", { mode: "title" });
      await page.clock.runFor(96);
      expect(await read()).toMatchObject({ phase: "menu", tick: 0, metrics: { score: 0 } });
      await button("Start");
      await receive("STARTED", start);
      const canvas = (await child.locator("canvas").boundingBox())!;
      expect(canvas.width / canvas.height).toBeCloseTo(16 / 9, 2);
      expect(canvas.width).toBeCloseTo(width, 0);
      expect(await read()).toMatchObject({ phase: "playing", metrics: { score: 0 }, recentEvents: [] });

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
      const unmute = await receive("AUDIO_STATE", await send("SET_MUTED", { muted: false }));
      expect(["audible", "blocked"]).toContain(unmute.payload.state);
      const results = [];
      for (const resetBy of ["button", "key", "replay", "bridge"] as const) {
        const muted = resetBy === "replay" || resetBy === "bridge";
        const before = await read();
        expect(before).toMatchObject({
          phase: "playing", seed: 42, recentEvents: [],
          metrics: { score: 0, playerX: 640, playerY: 360, audioCueCount: 0, effectsSettled: true },
        });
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
        const dx = Number(moved.metrics.playerX) - 640;
        expect(dx).toBeGreaterThan(0);
        if (mobile) expect(dx).toBeCloseTo(120 * 1280 / canvas.width, 1);
        const grabCues = mobile && !muted ? 1 : 0;
        expect(moved).toMatchObject({ metrics: { score: 0, audioCueCount: grabCues }, recentEvents: [] });
        if (mobile) {
          const grabPeak = await measurePeak(movementStart.seconds);
          if (muted) expect(grabPeak).toBe(0);
          else expect(grabPeak).toBeGreaterThan(0.0005);
        }
        await page.clock.runFor(144);
        expect((await read()).metrics.playerX).toBe(moved.metrics.playerX);

        // Wait out all previous audio before measuring this one confirmation.
        await expect.poll(async () => (await output()).peak, audioPoll).toBe(0);
        const baseline = await output();
        if (mobile) {
          await touch("touchStart");
          expect((await read()).metrics.score).toBe(0);
          await touch("touchEnd");
        } else await page.keyboard.press("Space");
        const confirmed = await read();
        expect(confirmed).toMatchObject({
          metrics: { score: 1, playerX: moved.metrics.playerX, audioCueCount: muted ? 0 : grabCues + 1 }, recentEvents: ["confirm"],
        });
        const peak = await measurePeak(baseline.seconds);
        if (muted) expect(peak).toBe(0);
        else expect(peak).toBeGreaterThan(0.005);
        if (resetBy === "key") {
          expect((await receive("AUDIO_STATE", await send("SET_MUTED", { muted: true }))).payload.state).toBe("muted");
        }
        await page.keyboard.down("ArrowRight");
        if (mobile && resetBy !== "button") await touch("touchStart");
        await page.clock.runFor(64);
        const held = await read();
        expect(Number(held.metrics.playerX)).toBeGreaterThan(Number(moved.metrics.playerX));
        if (resetBy === "button") await button("Restart");
        if (resetBy === "key") await page.keyboard.press("r");
        if (resetBy === "replay") await receive("REPLAYED", await send("REQUEST_REPLAY", { roundId: "next" }));
        if (resetBy === "bridge") await child.evaluate(() => (window as unknown as GameWindow).__PRESSMAKE__.reset(7));
        const reset = await read();
        results.push({ resetBy, dx, score: confirmed.metrics.score, muted, peak, ticks: [held.tick, reset.tick] });
        expect(reset).toMatchObject({
          phase: "playing", seed: resetBy === "bridge" ? 7 : 42, tick: 0, recentEvents: [],
          metrics: { playerX: 640, playerY: 360, score: 0, audioCueCount: 0, elapsedSeconds: 0, effectsSettled: true },
        });
        if (mobile && resetBy !== "button") await touch("touchEnd");
        await page.clock.runFor(128);
        await page.keyboard.up("ArrowRight");
        const idle = await read();
        expect(idle.tick).toBeGreaterThan(0);
        expect(idle.metrics).toMatchObject({ playerX: 640, playerY: 360, score: 0 });
      }
      if (mobile) await page.touchscreen.tap(width / 2, height / 2);
      else await page.keyboard.press("Space");
      expect(await read()).toMatchObject({ seed: 7, metrics: { score: 1, audioCueCount: 0 } });
      expect(faults, errors.join("\n")).toEqual({ pageErrors: 0, missingAssets: 0, blockedRequests: 0 });
      console.info(policy, results);
      await game.close();
    } finally {
      await context.close();
    }
  }, 90_000,
);
