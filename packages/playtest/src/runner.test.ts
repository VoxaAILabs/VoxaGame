import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { evaluateCreatorBoot } from "@pressmake/core";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { directionFeedback, PlaytestEvidenceSchema, type PlaytestProfile } from "@pressmake/protocol";
import { chromium } from "playwright-core";
import { resolveChromiumBinary } from "./browser.js";
import { decodeStandardPngRgba } from "./png.js";
import { IN_PAGE_FIND_START_TARGET, runStartProbe, type StartTarget } from "./core-assertions.js";
import { PlaywrightPlaytestRunner } from "./runner.js";
import { readReviewMedia } from "./experience-review.js";
import { verifyVisualReviewEvidenceManifestFiles } from "./visual-review-evidence.js";

it("skips fallback gestures only for already playing replays and still starts canvas and keyboard menus", async () => {
  for (const canvas of [true, false]) {
    let playing = true;
    const options: Parameters<typeof runStartProbe>[0] = {
      locate: async () => ({ visible: false, enabled: false, x: 50, y: 50, canvas, safeKey: true }),
      tap: async () => { playing = true; }, space: async () => { playing = true; },
      isPlaying: async () => playing, delay: async () => {}, touch: canvas, trace: [],
      requirePlaying: true, hasReplayInput: true, width: 100, height: 100,
    };
    await runStartProbe(options);
    expect(options.trace).toEqual([]);
    playing = false;
    await runStartProbe(options);
    const actions = canvas ? ["pointer_tap"] : ["key_down", "key_up"];
    expect(options.trace.map(step => step.action)).toEqual(actions);
    options.trace.length = 0;
    await runStartProbe({ ...options, hasReplayInput: false });
    expect(options.trace.map(step => step.action)).toEqual(actions);
  }
});

it.each(["disabled", "obscured"])("rejects %s Start even if a replay reports playing", async reason => {
  vi.useFakeTimers();
  try {
    const probe = runStartProbe({
      locate: async () => ({ visible: true, enabled: false, reason, x: 10, y: 10 }),
      tap: async () => {}, space: async () => {}, isPlaying: async () => true,
      delay: ms => new Promise(resolve => setTimeout(resolve, ms)), touch: false, trace: [],
      requirePlaying: true, hasReplayInput: true, width: 100, height: 100,
    });
    const failure = expect(probe).rejects.toThrow(reason);
    await vi.advanceTimersByTimeAsync(1000);
    await failure;
  } finally { vi.useRealTimers(); }
});

it.each([true, false])("bounds start polling even when a snapshot never resolves (visible Start: %s)", async visible => {
  vi.useFakeTimers();
  try {
    const tap = vi.fn(async () => {});
    const probe = runStartProbe({
      locate: async () => ({ visible, enabled: visible, canvas: true, x: 20, y: 20 }),
      tap, space: async () => {}, isPlaying: () => new Promise(() => {}),
      delay: async () => {}, touch: false, trace: [], requirePlaying: true, hasReplayInput: true, width: 100, height: 100,
    });
    const failure = expect(probe).rejects.toThrow(/playing/);
    await vi.advanceTimersByTimeAsync(2500);
    await failure;
    expect(tap).toHaveBeenCalledTimes(visible ? 1 : 0);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("targets a real actionable start after settings and waits through a delayed transition", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    for (const touch of [false, true]) {
      const page = await browser.newPage({ viewport: { width: 400, height: 700 }, hasTouch: touch });
      await page.setContent(`<button onclick="document.title='wrong'">Settings</button>
        <button data-pressmake-start hidden>Start</button>
        <button id="go" ${touch ? 'aria-label="Start game"' : 'data-pressmake-start'} disabled
          style="position:fixed; bottom:20px" onclick="if(event.isTrusted) setTimeout(() => document.title='playing', 300)">Go</button>
        <script>setTimeout(() => document.getElementById('go').disabled=false, 100)</script>`);
      const locate = () => page.evaluate<StartTarget>(IN_PAGE_FIND_START_TARGET);
      expect(await runStartProbe({ touch, width: 400, height: 700, trace: [], locate, requirePlaying: true, hasReplayInput: true,
        delay: ms => page.waitForTimeout(ms), space: () => page.keyboard.press("Space"),
        isPlaying: async () => await page.title() === "playing",
        tap: (x, y) => touch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y),
      })).toBe(true);
      expect(await page.title()).toBe("playing");
      await page.setContent('<button id="btn-start">Start</button><div style="position:fixed;inset:0"></div>');
      expect(await locate()).toMatchObject({ enabled: false, reason: "obscured" });
      await page.setContent('<button style="position:fixed;inset:0">Settings</button>');
      expect(await locate()).toMatchObject({ visible: false, canvas: false });
      await page.close();
    }
  } finally { await browser.close(); }
});

it("returns both viewport manifests for the same self-managed scene, matching real clean action frames", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-dual-viewport-"));
  try {
    const moduleUrl = new URL("../../engines/three-3d/dist/index.js", import.meta.url).href;
    const { Three3DEngineAdapter } = await import(moduleUrl);
    const engine = new Three3DEngineAdapter();
    const workspace = path.join(root, "blank");
    await engine.scaffold(workspace, "blank", "Focus");
    // A pristine blank deliberately has nothing to draw. Exercise a real authored scene.
    const entry = path.join(workspace, "src/main.ts");
    await writeFile(entry, 'import * as THREE from "three";\n' + (await readFile(entry, "utf8"))
      .replace("event.preventDefault();", 'event.preventDefault(); game.context.triggerAudioEvent("action");')
      .replace("onInit(_ctx) {", `starterAudio: true,
      onInit(ctx) {
        ctx.scene.background = new THREE.Color(0x334455);
        const mark = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 1.4),
          new THREE.MeshBasicMaterial({ color: 0xff9955 }));
        mark.position.x = -0.55;
        ctx.scene.add(mark);
        ctx.setFocalObject(mark);
      },
      onFrame(ctx) {
        const mark = ctx.scene.children[0]!;
        mark.position.x = actionCount ? 0.55 : -0.55;`));
    const artifact = await engine.build(workspace, path.join(root, "out"), { timeoutMs: 30000 });
    const evidence = await new PlaywrightPlaytestRunner().run({
      artifact,
      profile: {
        ...engine.playtestProfile({ skeletonId: "blank", archetypeId: "generic-interactive" }),
        visualGateMode: "visual-review-v2",
        lookPreset: "stylized-cel",
        experienceProbe: {
          action: "Focus", expected: "Activate",
          desktop: [{ type: "key", code: "Space", holdMs: 350 }],
          mobile: [{ type: "tap", at: { target: "action" } }],
          metric: { name: "actionCount", equals: 1 }, settleMs: 100,
        },
      },
      seed: 42, startSceneId: "main", evidenceOutputDir: path.join(root, "evidence"), evidenceBaseDir: root,
      experienceReviewRequest: { audio: "unavailable", intent: "Move the marker", actionProbes: [{
        id: "mark", action: "Move the marker", expected: "The cube moves to the right", mode: "discrete",
        desktop: [{ type: "key", code: "Space", holdMs: 150 }], mobile: [{ type: "tap", at: { target: "action" } }],
        outcome: { operator: "eq", metric: "actionCount", value: 1 }, observeMs: 250,
      }] },
    });
    const review = PlaytestEvidenceSchema.parse(evidence).experienceReview!;
    expect(review.sourceRev).toEqual(artifact.builtFromSourceRev);
    expect(review.actions?.map(a => [a.viewportId, a.status, a.frames.map(f => f.role)])).toEqual([
      ["desktop", "observed", ["before", "after"]], ["mobile", "observed", ["before", "after"]],
    ]);
    const feedback = directionFeedback({ experienceProbe: evidence.experienceProbe }, evidence);
    expect(feedback).toContain('desktop "mark" target distinguished from idle');
    expect(feedback).toContain('mobile "mark" target distinguished from idle');
    expect(feedback).toContain("Later consequences remain unverified");
    expect(evidence).toMatchObject({
      behaviorSummaries: expect.arrayContaining([expect.objectContaining({
        artifactDigestHex: artifact.artifactDigestHex, seed: 42,
        viewport: expect.objectContaining({ id: "desktop" }), firstFeedbackMs: expect.any(Number),
      })]),
    });
    expect(evidence.pageErrors).toEqual([]);
    expect(evidence.consoleErrors).toEqual([]);
    expect(evidence.assertions.filter(a => !a.passed && a.mandatory)).toEqual([]);
    expect(evidence.visualDeliveryStatus).toBe("pending_visual_review");
    expect(evidence.promotable, JSON.stringify(evidence.qualityAssessment?.rejectionReasons)).toBe(true);
    const markerCenter = async (file: string) => {
      const { pixels, width, channels } = decodeStandardPngRgba(await readFile(path.join(root, "evidence", "frames", file)));
      let count = 0, sum = 0;
      for (let i = 0; i < pixels.length; i += channels) {
        const r = pixels[i]!, g = pixels[i + 1]!, b = pixels[i + 2]!;
        if (r > g + 35 && g > b + 25) {
          count++;
          sum += (i / channels) % width;
        }
      }
      expect(count, file).toBeGreaterThan(100);
      return sum / count / width;
    };
    const manifests = evidence.visualReviewManifests!;
    expect(manifests.map(m => m.viewport)).toEqual([
      { id: "desktop", width: 1280, height: 720, dpr: 1 },
      { id: "mobile", width: 390, height: 844, dpr: 1 },
    ]);
    expect(evidence.visualReviewEvidence).toEqual(manifests[0]);
    const trace = JSON.parse(await readFile(path.join(root, "evidence", "trace.json"), "utf8"));
    expect(trace.renderObservations).toHaveLength(2);
    for (const manifest of manifests) {
      const viewport = manifest.viewport.id;
      const before = await markerCenter(`02-${viewport}-before-input.png`);
      const after = await markerCenter(`03-${viewport}-action.png`);
      expect(after, JSON.stringify({ viewport, before, after })).toBeGreaterThan(before + 0.05);
      expect(evidence).toMatchObject({ behaviorSummaries: expect.arrayContaining([
        expect.objectContaining({ viewport: expect.objectContaining({ id: viewport }), firstFeedbackMs: expect.any(Number) }),
      ]) });
      const env = evidence.environments.find(e => e.viewportId === manifest.viewport.id)!;
      expect(env.frameTiming!.frameCount).toBeGreaterThan(1);
      expect(env.frameTiming!.steadyIntervals).toBeGreaterThanOrEqual(10);
      expect(env.frameTiming!.steadyIntervals).toBeLessThan(env.frameTiming!.frameCount - 5);
      expect(env.frameTiming!.steadyP50Ms).toBeGreaterThan(0);
      expect(manifest.artifactDigestHex).toBe(artifact.artifactDigestHex);
      expect(manifest.inputTraceDigest).toBe(manifests[0]!.inputTraceDigest);
      expect(new Set(manifest.frames.map(f => f.kind))).toEqual(new Set(["clean_frame", "hud_frame", "burst_frame"]));
      expect((await verifyVisualReviewEvidenceManifestFiles(manifest, root)).ok).toBe(true);
      const action = manifest.frames.find(f => f.id.endsWith("-clean-action"))!;
      const audit = evidence.sceneAudit?.viewports.find(v => v.viewportId === manifest.viewport.id);
      expect(audit?.actionFrame).toEqual({ tick: action.tick, sha256Hex: action.sha256Hex });
      expect(trace.renderObservations).toContainEqual(expect.objectContaining({
        viewport: manifest.viewport.id, tick: action.tick, sha256Hex: action.sha256Hex,
        materialCount: expect.any(Number),
      }));
      if (manifest.backend === "webgpu") {
        // The self-managed shell classifies the physical adapter, independent
        // of portrait emulation. A redacted hardware probe selects medium.
        const gpu = evidence.gpuCapabilityProbe!;
        expect(gpu.activeBackend).toBe("webgpu");
        expect(gpu.isSoftwareFallback).toBe(false);
        expect(manifest.qualityTier, JSON.stringify(gpu)).toBe(
          gpu.confidence === "verified" ? "high-desktop" : "balanced-laptop",
        );
        expect(audit?.webgpuSubmittedFrames).toBeGreaterThan(1);
        expect(env.frameTiming?.source).toBe("webgpu-submit");
      }
    }
    expect(PlaytestEvidenceSchema.safeParse({
      ...evidence, visualReviewManifests: [manifests[0], { ...manifests[1], artifactDigestHex: "f".repeat(64) }],
    }).success).toBe(false);
    expect(PlaytestEvidenceSchema.safeParse({ ...evidence, visualReviewManifests: [manifests[0], manifests[0]] }).success).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 135_000);


it("item339 probes a custom menu without scripted input or strict category replay and blocks runtime faults", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-boot-"));
  try {
    const runner = new PlaywrightPlaytestRunner();
    const profile = {
      engineId: "phaser-2d", defaultSeed: 0, defaultSceneId: "dock", requiresWebGL: false,
      requiresPressMakeHook: true, requiresFourWheelRotation: true, uiCraftProfile: "fighting-ui-v1",
      mandatoryAssertions: ["boot_no_errors"], bootTimeoutMs: 10_000,
      viewports: [{ id: "desktop", width: 640, height: 360, isMobile: false, hasTouch: false }],
    } as const;
    async function sample(script: string, bootTimeoutMs: number = profile.bootTimeoutMs) {
      const files = [
        ["index.html", '<!doctype html><canvas width="640" height="360"></canvas><script src="./game.js"></script>'],
        ["game.js", `
          const ctx = document.querySelector("canvas").getContext("2d");
          const paint = () => { ctx.fillStyle = "#073142"; ctx.fillRect(0,0,640,360);
            ctx.fillStyle = "#eeeeee"; ctx.fillText("Embark at dusk",32,52); };
          for (const event of ["keydown", "click", "pointerdown", "touchstart"])
            addEventListener(event, () => { throw new Error("unexpected input"); });
          window.__PRESSMAKE__ = { isReady: () => true, getSnapshot: () => ({
            schemaVersion: 1, tick: 0, seed: 0, sceneId: "dock", phase: "menu", objects: [], metrics: {}, recentEvents: [],
          }) };
          ${script}`],
      ] as const;
      const outDir = path.join(root, "files");
      await mkdir(outDir, { recursive: true });
      for (const [name, content] of files) await writeFile(path.join(outDir, name), content);
      const manifest = normalizeAndHashManifest({
        schemaVersion: 1, engineId: "phaser-2d", entry: "index.html", servingProfile: "standard-static",
        files: files.map(([name, content]) => ({ path: name, bytes: Buffer.byteLength(content),
          sha256Hex: sha256Hex(Buffer.from(content)), contentType: name.endsWith(".js")
            ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8" })),
        totalBytes: files.reduce((n, [, text]) => n + Buffer.byteLength(text), 0),
      });
      const params = {
        profile: { ...profile, bootTimeoutMs }, seed: 0, startSceneId: "dock", evidenceBaseDir: root, evidenceOutputDir: path.join(root, "evidence"),
        artifact: { ...manifest, manifest: manifest.canonicalManifest, outDir, durationMs: 0, warnings: [] },
      };
      const observation = await runner.probeBoot(params);
      expect(observation).not.toHaveProperty("promotable");
      expect(observation).not.toHaveProperty("smokePromotionAuthorized");
      return { observation, passed: evaluateCreatorBoot(observation, profile, {
        ...params, artifactDigestHex: manifest.artifactDigestHex, testSuiteVersion: runner.suiteVersion,
      }) };
    }
    const menu = await sample("paint()");
    expect(menu.passed, JSON.stringify(menu.observation)).toBe(true);
    expect(menu.observation.environment.gameplayCanvasBackend).toBe("canvas2d");
    expect(menu.observation.environment.actionFrameCadence).toBeUndefined();
    const empty = await sample("");
    expect(empty.passed).toBe(false);
    expect(empty.observation.environment.gameplayCanvasBackend).toBeUndefined();
    expect((await sample("paint(); Promise.reject(new Error('runtime failure'))")).passed).toBe(false);
    expect((await sample("paint(); new Image().src='/missing.png'")).passed).toBe(false);
    expect((await sample("paint(); fetch('https://invalid.example/game.js').catch(()=>{})")).passed).toBe(false);
    for (const fill of ["#000", "#fff"]) {
      expect((await sample(`ctx.fillStyle = '${fill}'; ctx.fillRect(0, 0, 640, 360)`)).passed).toBe(false);
    }
    const stalled = await sample("paint(); window.__PRESSMAKE__.isReady = () => false", 1000);
    expect(stalled.passed).toBe(false);
    expect(stalled.observation.pageErrors.join(" ")).toContain("1000 ms boot budget");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

describe("item354 gesture audio and delayed HUD in Chromium", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), "pm-item354-audio-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  const runner = new PlaywrightPlaytestRunner();

  async function build2dFixture(
    dirName: string,
    opts: {
      mode: "retained-unlock" | "clean-relock" | "silent-graph" | "idle-only-music" | "leak-cue-on-restart" | "delayed-visual";
      delayedEventTick?: number;
      keepIdleMusic?: boolean;
      canvasAction?: boolean;
    },
  ) {
    const outDir = path.join(root, dirName);
    await mkdir(outDir, { recursive: true });
    const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #0b132b; }
    canvas { display: block; width: 100vw; height: 100vh; }
    #sound { position: fixed; left: 16px; top: 16px; min-width: 72px; min-height: 44px; z-index: 10; }
    #btn-hud-restart { position: fixed; right: 16px; top: 16px; min-width: 72px; min-height: 44px; z-index: 10; }
    #btn-start { position: fixed; left: 50%; top: 50%; transform: translate(-50%,-50%); min-width: 96px; min-height: 48px; z-index: 20; }
  </style>
</head>
<body>
  <canvas id="game"></canvas>
  ${opts.mode === "idle-only-music" ? '<button id="btn-start" data-pressmake-start>Start</button>' : ""}
  <button id="sound" data-pm-action="sound">Sound</button>
  <button id="btn-hud-restart" data-pressmake-restart>Restart</button>
  <script src="./game.js"></script>
</body>
</html>`;
    const js = `
(() => {
  const MODE = ${JSON.stringify(opts.mode)};
  const DELAYED_TICK = ${JSON.stringify(opts.delayedEventTick ?? 45)};
  const canvas = document.getElementById("game");
  const ctx = canvas.getContext("2d");
  const soundBtn = document.getElementById("sound");
  const restartBtn = document.getElementById("btn-hud-restart");
  const startBtn = document.getElementById("btn-start");

  let phase = MODE === "idle-only-music" ? "menu" : "playing";
  let seed = 42;
  let tick = 1;
  let soundStarted = false;
  let actionTick = 0;
  const eventVisible = () => MODE === "delayed-visual" && soundStarted && tick - actionTick >= DELAYED_TICK;
  let audioUnlocked = false;
  let audioContextState = "locked";
  let audioMuted = true;
  let audioCueCount = 0;
  let audioOutputPeak = 0;
  let ac = null;
  let gainNode = null;
  let osc = null;
  let rightOffset = 0;

  function resize() {
    canvas.width = Math.max(320, window.innerWidth);
    canvas.height = Math.max(240, window.innerHeight);
  }
  resize();
  window.addEventListener("resize", resize);

  function startRealAudio(volume) {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!ac) {
      ac = new Ctor();
      gainNode = ac.createGain();
      gainNode.gain.value = volume;
      osc = ac.createOscillator();
      osc.frequency.value = 320;
      osc.connect(gainNode);
      gainNode.connect(ac.destination);
      osc.start();
    } else if (gainNode) {
      gainNode.gain.value = volume;
    }
    if (ac.state === "suspended") void ac.resume();
    audioUnlocked = true;
    audioContextState = "running";
    audioMuted = false;
  }

  function unlockWithAction() {
    if (phase !== "playing" || soundStarted) return;
    soundStarted = true;
    actionTick = tick;
    if (MODE === "idle-only-music") {
      // Action does NOT emit any new sound cue on top of start BGM.
      return;
    }
    if (MODE === "silent-graph") {
      startRealAudio(0);
      audioCueCount += 2;
      audioOutputPeak = 0.4;
      return;
    }
    startRealAudio(0.32);
    audioCueCount += 1;
    audioOutputPeak = 0.32;
  }

  function resetRun(nextSeed) {
    if (typeof nextSeed === "number" && Number.isFinite(nextSeed)) seed = nextSeed;
    phase = "playing";
    tick = 1;
    soundStarted = false;
    rightOffset = 0;
    if (MODE === "idle-only-music" && ${Boolean(opts.keepIdleMusic)}) return;
    if (MODE === "leak-cue-on-restart") {
      // Intentionally leak audioCueCount across restart!
      return;
    }
    audioCueCount = 0;
    if (MODE === "clean-relock" || MODE === "idle-only-music") {
      if (gainNode) gainNode.gain.value = 0;
      if (ac && ac.state === "running") void ac.suspend();
      audioUnlocked = false;
      audioContextState = "locked";
      audioMuted = true;
      audioOutputPeak = 0;
    } else if (audioUnlocked) {
      audioOutputPeak = MODE === "silent-graph" ? 0 : 0.12;
    }
  }

  if (startBtn) {
    startBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      phase = "playing";
      startBtn.style.display = "none";
      startRealAudio(0.28);
      audioCueCount = 1;
      audioOutputPeak = 0.28;
    });
  }

  soundBtn.addEventListener("click", (e) => { if (e.isTrusted) unlockWithAction(); });
  if (${Boolean(opts.canvasAction)}) canvas.addEventListener("pointerdown", (e) => { if (e.isTrusted) unlockWithAction(); });
  soundBtn.addEventListener("touchstart", (e) => { if (e.isTrusted) { e.preventDefault(); unlockWithAction(); } }, { passive: false });
  restartBtn.addEventListener("click", (e) => { if (e.isTrusted) resetRun(seed); });
  restartBtn.addEventListener("touchstart", (e) => { if (e.isTrusted) { e.preventDefault(); resetRun(seed); } }, { passive: false });
  window.addEventListener("keydown", (e) => {
    if (!e.isTrusted) return;
    if (e.code === "KeyM") unlockWithAction();
    if (e.code === "KeyR") resetRun(seed);
    if (e.code === "ArrowRight" || e.code === "Space") rightOffset = Math.min(80, rightOffset + 12);
  });

  function draw() {
    const w = canvas.width, h = canvas.height;
    const sky = ctx.createLinearGradient(0, 0, 0, h * 0.55);
    sky.addColorStop(0, "#10203b");
    sky.addColorStop(1, "#2a4a75");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h * 0.55);
    const sea = ctx.createLinearGradient(0, h * 0.55, 0, h);
    sea.addColorStop(0, "#0b3a53");
    sea.addColorStop(1, "#061b29");
    ctx.fillStyle = sea;
    ctx.fillRect(0, h * 0.55, w, h * 0.45);
    // Rich horizon bands and storm accents for visual variance (non-repeating wave motion across ticks)
    ctx.fillStyle = "#5aa9e6";
    for (let i = 0; i < 6; i++) {
      const waveX = Math.round((w * (i + 0.5)) / 6 + Math.sin(tick * 0.19 + i * 1.1) * 28);
      ctx.fillRect(waveX, Math.round(h * 0.62 + i * 16), 36, 6);
    }
    const cx = Math.round(w * 0.42 + rightOffset + (soundStarted ? w * 0.14 : 0));
    const cy = Math.round(h * 0.62);
    ctx.fillStyle = soundStarted ? "#38bdf8" : "#94a3b8";
    ctx.fillRect(cx - 48, cy - 22, 96, 44);
    if (eventVisible()) {
      // Distinctive orange/gold marker visible ONLY once delayed event threshold is reached!
      ctx.fillStyle = "#ff7a00";
      ctx.fillRect(Math.round(w * 0.2), Math.round(h * 0.14), Math.round(w * 0.6), Math.round(h * 0.3));
    }
  }

  function loop() {
    if (phase === "playing") tick += 1;
    draw();
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);

  window.__PRESSMAKE__ = {
    isReady: () => true,
    restart: (nextSeed) => { resetRun(nextSeed); return window.__PRESSMAKE__.getSnapshot(); },
    getSnapshot: () => ({
      schemaVersion: 1,
      phase,
      tick,
      seed,
      sceneId: "storm",
      recentEvents: [],
      objects: [
        { objectId: "canoe", sceneId: "storm", kind: "actor", label: "Canoe", screenBounds: { x: soundStarted ? 0.5 : 0.36, y: 0.52, w: 0.15, h: 0.1 } },
      ],
      metrics: {
        score: 0,
        soundStarted,
        elapsedSeconds: Number((tick / 60).toFixed(3)),
        eventVisible: eventVisible(),
        audioMuted,
        audioUnlocked,
        audioContextState,
        audioCueCount,
        audioOutputPeak,
      },
    }),
  };
})();`;
    await writeFile(path.join(outDir, "index.html"), html, "utf8");
    await writeFile(path.join(outDir, "game.js"), js, "utf8");
    const files = [
      ["index.html", html, "text/html; charset=utf-8"],
      ["game.js", js, "text/javascript; charset=utf-8"],
    ] as const;
    const manifest = normalizeAndHashManifest({
      schemaVersion: 1,
      engineId: "phaser-2d",
      entry: "index.html",
      servingProfile: "standard-static",
      files: files.map(([name, content, contentType]) => ({
        path: name,
        bytes: Buffer.byteLength(content),
        sha256Hex: sha256Hex(Buffer.from(content)),
        contentType,
      })),
      totalBytes: files.reduce((n, [, c]) => n + Buffer.byteLength(c), 0),
    });
    return { ...manifest, manifest: manifest.canonicalManifest, outDir, durationMs: 0, warnings: [] };
  }

  const base2dProfile: PlaytestProfile = {
    engineId: "phaser-2d",
    skeletonId: "blank",
    archetypeId: "custom-2d-runtime",
    gameplayMode: "generic-interactive",
    visualGateMode: "visual-review-v2",
    defaultSeed: 42,
    defaultSceneId: "storm",
    requiresWebGL: false,
    requireHardware3D: false,
    requiresPressMakeHook: true,
    bootTimeoutMs: 10_000,
    mandatoryAssertions: [
      "boot_no_errors",
      "no_horizontal_overflow",
      "seed_and_scene_bound",
      "start_transitions_to_playing",
      "real_input_moves_player",
      "restart_resets_state_cleanly",
    ],
    viewports: [
      { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
      { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
    ],
    experienceProbe: {
      action: "Enable storm sound",
      expected: "Sound unlocks and plays audibly",
      metric: { name: "soundStarted", equals: true },
      settleMs: 220,
      desktop: [{ type: "key", code: "KeyM", holdMs: 120 }],
      mobile: [{ type: "tap", at: { target: "sound" }, holdMs: 120 }],
    },
  };

  it("leaves a live full-screen canvas untouched until the declared desktop, touch and regression inputs", async () => {
    const artifact = await build2dFixture("canvas", { mode: "retained-unlock", canvasAction: true });
    const tap = { type: "tap", at: { x: 0.32, y: 0.65 } } as const;
    const action = base2dProfile.experienceProbe!;
    const evidenceOutputDir = path.join(root, "ev-canvas");
    const evidence = await runner.run({
      artifact, seed: 42, startSceneId: "storm", evidenceOutputDir, evidenceBaseDir: root,
      profile: {
        ...base2dProfile,
        experienceProbe: { ...action, mobile: [tap] },
        regressionProbes: [{ ...action, desktop: [tap], mobile: [{ ...tap, at: { x: 0.75, y: 0.6 } }] }],
      },
    });
    expect(evidence.assertions.filter(a => a.mandatory && !a.passed)).toEqual([]);
    expect(evidence.assertions.filter(a => a.id === "regression_probes_replayed" && a.passed)).toHaveLength(2);
    expect(evidence.qualityAssessment?.checks.find(c => c.id === "audio_responsiveness")?.passed).toBe(true);
    const { traceSteps } = JSON.parse(await readFile(path.join(evidenceOutputDir, "trace.json"), "utf8"));
    for (const { steps, viewportId } of traceSteps) {
      expect(steps[0]).toMatchObject(viewportId === "desktop" ? { action: "key_down", key: "KeyM" } : { action: "pointer_tap" });
      expect(steps.filter((s: { tick: number }) => s.tick === 0)).toEqual([]);
    }
  }, 60_000);

  it("stops at the first mobile navigation failure without blaming gameplay on either device", async () => {
    const artifact = await build2dFixture("2d-navigation", { mode: "retained-unlock" });
    const launch = chromium.launch.bind(chromium);
    let mobile = 0;
    const spy = vi.spyOn(chromium, "launch").mockImplementationOnce(async options => {
      const browser = await launch(options);
      const open = browser.newContext.bind(browser);
      vi.spyOn(browser, "newContext").mockImplementation(async opts => {
        const context = await open(opts);
        if (opts?.isMobile && ++mobile === 2) {
          context.on("page", page => {
            vi.spyOn(page, "goto").mockRejectedValueOnce(
              Error("page.goto: net::ERR_NO_BUFFER_SPACE at http://127.0.0.1:43210/?private=value"),
            );
          });
        }
        return context;
      });
      return browser;
    });
    try {
      const evidence = await runner.run({
        artifact, profile: base2dProfile, seed: 42, startSceneId: "storm",
        evidenceOutputDir: path.join(root, "navigation"), evidenceBaseDir: root,
      });
      expect(evidence.promotable).toBe(false);
      expect(evidence.verificationLevel).toBe("failed");
      expect(evidence.assertions.filter(a => !a.passed)).toEqual([expect.objectContaining({
        viewportId: "mobile", id: "playtest_navigation", mandatory: true,
        message: "input navigation failed: net::ERR_NO_BUFFER_SPACE. Input, restart and quality not measured.",
      })]);
      expect(evidence.assertions.find(a => a.viewportId === "desktop" && a.id === "restart_resets_state_cleanly")?.passed).toBe(true);
      expect(evidence.assertions.some(a => a.viewportId === "mobile" && a.id === "restart_resets_state_cleanly")).toBe(false);
      expect(evidence.qualityAssessment).toMatchObject({ tier: "unverified", rejectionReasons: [] });
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it("checks retained unlock and both delayed action frames against the same capture roles", async () => {
    // 1. 2D fixture: Retained audio unlock on restart (keyboard on desktop + touch on mobile) -> PASSES both restart and audio_responsiveness!
    const retainedArtifact = await build2dFixture("2d-retained", { mode: "retained-unlock" });
    const retainedEv = await runner.run({
      artifact: retainedArtifact,
      profile: base2dProfile,
      seed: 42,
      startSceneId: "storm",
      evidenceOutputDir: path.join(root, "ev-2d-retained"),
      evidenceBaseDir: root,
      experienceReviewRequest: { audio: "capture", intent: "Choose a safe crossing and prepare for the next storm." },
    });
    expect(retainedEv.environments.map(env => env.viewportId)).toEqual(["desktop", "mobile"]);
    const review = PlaytestEvidenceSchema.parse(retainedEv).experienceReview!;
    expect(review.views.map(v => v.viewportId)).toEqual(["desktop", "mobile"]);
    for (const view of review.views) {
      expect(view.inputs[0]).toMatchObject({ atMs: 0, control: view.viewportId === "desktop" ? "KeyM" : "touch" });
      expect(view.frames.map(f => f.role)).toEqual(expect.arrayContaining(["before", "during", "after", "repeat"]));
      expect(view.frames[0]!.atMs).toBeLessThan(0);
      expect(view.frames.at(-1)!.atMs).toBeGreaterThan(0);
      expect(view.findings).toContainEqual(expect.objectContaining({ aspect: "intent", status: "insufficient" }));
      expect(view.audio.status).toBe("captured");
      expect(view.audio.windows.some(w => w.atMs >= 0 && w.rms > 0)).toBe(true);
      expect((await readReviewMedia(root, view.audio.tracks[0]!)).toString("ascii", 8, 12)).toBe("WAVE");
      const frame = view.frames.find(f => f.role === "after")!;
      expect(decodeStandardPngRgba(await readReviewMedia(root, frame)).width).toBe(view.width);
      expect(decodeStandardPngRgba(await readReviewMedia(root, frame.crop!)).width).toBe(frame.crop!.width);
    }
    for (const env of retainedEv.environments) {
      expect(env.gameplayCanvasBackend).toBe("canvas2d");
      expect(env.frameTiming).toBeUndefined();
      expect(env.actionFrameCadence?.mode).toBe("representative-action-raf");
      expect(env.actionFrameCadence?.intervals).toBeGreaterThanOrEqual(10);
    }
    expect(retainedEv.assertions.filter((a) => !a.passed && a.mandatory)).toEqual([]);
    expect(retainedEv.promotable, JSON.stringify(retainedEv.qualityAssessment?.rejectionReasons)).toBe(true);
    expect(retainedEv.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness")?.passed).toBe(true);

    // 6. Delayed visible state on BOTH native desktop and mobile action PNGs + baseline without wait keeps unchanged capture count
    const delayedArtifact = await build2dFixture("2d-delayed", { mode: "delayed-visual", delayedEventTick: 45 });
    const delayedEvDir = path.join(root, "ev-2d-delayed");
    const delayedEv = await runner.run({
      artifact: delayedArtifact,
      profile: {
        ...base2dProfile,
        experienceProbe: {
          action: "Enable sound and wait for delayed event",
          expected: "Sound starts and bright orange milestone appears",
          metric: { name: "soundStarted", equals: true },
          settleMs: 200,
          desktop: [
            { type: "key", code: "KeyM", holdMs: 120 },
            { type: "wait", until: { condition: { operator: "eq", metric: "eventVisible", value: true }, timeoutMs: 8_000 } },
          ],
          mobile: [
            { type: "tap", at: { target: "sound" }, holdMs: 120 },
            { type: "wait", until: { condition: { operator: "eq", metric: "eventVisible", value: true }, timeoutMs: 8_000 } },
          ],
        },
      },
      seed: 42,
      startSceneId: "storm",
      evidenceOutputDir: delayedEvDir,
      evidenceBaseDir: root,
    });
    expect(delayedEv.promotable, JSON.stringify(delayedEv.qualityAssessment?.rejectionReasons)).toBe(true);
    const orangeFraction = (bytes: Buffer) => {
      const { pixels, channels } = decodeStandardPngRgba(bytes);
      let orange = 0;
      const total = pixels.length / channels;
      for (let i = 0; i < pixels.length; i += channels) {
        if (pixels[i]! > 220 && pixels[i + 1]! > 90 && pixels[i + 1]! < 160 && pixels[i + 2]! < 40) orange += 1;
      }
      return orange / total;
    };
    expect(delayedEv.visualReviewManifests?.map(m => m.viewport.id)).toEqual(["desktop", "mobile"]);
    for (const { id, width, height } of base2dProfile.viewports) {
      const manifest = delayedEv.visualReviewManifests!.find(m => m.viewport.id === id)!;
      const action = manifest.frames.find(f => f.kind === "hud_frame" && f.cameraLabel === "hud-action")!;
      const bytes = await readFile(path.join(delayedEvDir, "frames", `03-${id}-action.png`));
      expect(action.sha256Hex).toBe(sha256Hex(bytes));
      expect((await verifyVisualReviewEvidenceManifestFiles(manifest, root)).ok).toBe(true);
      const png = decodeStandardPngRgba(bytes);
      expect([png.width, png.height]).toEqual([width, height]);
      expect(orangeFraction(bytes)).toBeGreaterThan(0.1);
      expect(orangeFraction(await readFile(path.join(delayedEvDir, "frames", `02-${id}-before-input.png`)))).toBe(0);
    }
    // Baseline capture count without wait matches delayed run capture count (no extra frame roles invented)
    expect(delayedEv.visualReviewManifests?.map((m) => m.frames.length)).toEqual(
      retainedEv.visualReviewManifests?.map((m) => m.frames.length),
    );
  }, 120_000);

  it("accepts clean relock but blocks a leaked cue count after restart", async () => {
    // 2. 2D fixture: Clean relock on restart -> PASSES restart AND audio_responsiveness via pre-restart gesture unlock provenance!
    const relockArtifact = await build2dFixture("2d-relock", { mode: "clean-relock" });
    const relockEv = await runner.run({
      artifact: relockArtifact,
      profile: base2dProfile,
      seed: 42,
      startSceneId: "storm",
      evidenceOutputDir: path.join(root, "ev-2d-relock"),
      evidenceBaseDir: root,
    });
    expect(relockEv.assertions.filter((a) => !a.passed && a.mandatory)).toEqual([]);
    expect(relockEv.experienceReview).toBeUndefined();
    expect(relockEv.promotable, JSON.stringify(relockEv.qualityAssessment?.rejectionReasons)).toBe(true);
    const relockAudio = relockEv.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness");
    expect(relockAudio?.passed).toBe(true);
    expect(relockAudio?.detail).toContain("verified pre-restart gesture unlock vs independent idle");

    // 5. 2D negative: Non-reset audioCueCount on restart -> FAILS restart_resets_state_cleanly!
    const leakCueArtifact = await build2dFixture("2d-leak-cue", { mode: "leak-cue-on-restart" });
    const leakCueEv = await runner.run({
      artifact: leakCueArtifact,
      profile: { ...base2dProfile, viewports: base2dProfile.viewports.slice(0, 1) },
      seed: 42,
      startSceneId: "storm",
      evidenceOutputDir: path.join(root, "ev-2d-leak-cue"),
      evidenceBaseDir: root,
    });
    expect(leakCueEv.promotable).toBe(false);
    const restartAssert = leakCueEv.assertions.find((a) => a.id === "restart_resets_state_cleanly");
    expect(restartAssert?.passed).toBe(false);
    expect(restartAssert?.message).toContain("audioCueCount");
  }, 90_000);

  it("rejects silent and idle-only output, including music across restart", async () => {
    // 3. 2D negative: Silent graph claiming fake cues -> FAILS audio_responsiveness and host_audio_matches_report!
    const silentArtifact = await build2dFixture("2d-silent", { mode: "silent-graph" });
    const silentEv = await runner.run({
      artifact: silentArtifact,
      profile: { ...base2dProfile, viewports: base2dProfile.viewports.slice(0, 1) },
      seed: 42,
      startSceneId: "storm",
      evidenceOutputDir: path.join(root, "ev-2d-silent"),
      evidenceBaseDir: root,
    });
    expect(silentEv.promotable).toBe(false);
    expect(silentEv.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness")?.passed).toBe(false);
    expect(silentEv.assertions.some((a) => a.id === "host_audio_matches_report" && !a.passed)).toBe(true);

    // 4. 2D negative: Idle-only music (BGM started before action, zero new cues on action, relocked on reset) -> FAILS audio_responsiveness!
    const idleMusicArtifact = await build2dFixture("2d-idle-music", { mode: "idle-only-music" });
    const idleMusicEv = await runner.run({
      artifact: idleMusicArtifact,
      profile: { ...base2dProfile, viewports: base2dProfile.viewports.slice(0, 1) },
      seed: 42,
      startSceneId: "storm",
      evidenceOutputDir: path.join(root, "ev-2d-idle-music"),
      evidenceBaseDir: root,
    });
    expect(idleMusicEv.promotable).toBe(false);
    expect(idleMusicEv.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness")?.passed).toBe(false);

    // Music can also continue across a clean restart. Its cumulative peak still belongs to start.
    const continuousMusic = await build2dFixture("2d-continuous-music", { mode: "idle-only-music", keepIdleMusic: true });
    const musicEv = await runner.run({
      artifact: continuousMusic,
      profile: { ...base2dProfile, viewports: base2dProfile.viewports.slice(0, 1) },
      seed: 42, startSceneId: "storm",
      evidenceOutputDir: path.join(root, "ev-2d-continuous-music"), evidenceBaseDir: root,
    });
    expect(musicEv.assertions.filter(a => a.mandatory && !a.passed)).toEqual([]);
    expect(musicEv.qualityAssessment?.checks.find(c => c.id === "audio_responsiveness")?.passed).toBe(false);
    expect(musicEv.promotable).toBe(false);
  }, 90_000);

  it("cancels a stalled idle run during a long conditional wait", async () => {
    const delayedArtifact = await build2dFixture("2d-delayed", { mode: "delayed-visual" });
    // The long wait also extends control A. Cancellation must interrupt that idle run.
    const abortController = new AbortController();
    // Starting the timer before Chromium launches can pass without testing the idle run.
    const launch = chromium.launch.bind(chromium);
    let cancelledDuringIdle = false;
    const spy = vi.spyOn(chromium, "launch").mockImplementationOnce(async options => {
      const browser = await launch(options);
      const open = browser.newContext.bind(browser);
      vi.spyOn(browser, "newContext").mockImplementation(async opts => {
        const context = await open(opts);
        context.on("page", page => {
          const wait = page.waitForTimeout.bind(page);
          vi.spyOn(page, "waitForTimeout").mockImplementation(async ms => {
            if (ms < 12_000) return wait(ms);
            const pending = wait(ms);
            const timer = setTimeout(() => abortController.abort(new Error("user_cancelled")), 1200);
            try {
              await pending;
            } catch (error) {
              cancelledDuringIdle = abortController.signal.aborted;
              throw error;
            } finally {
              clearTimeout(timer);
            }
          });
        });
        return context;
      });
      return browser;
    });
    try {
      await expect(
        runner.run({
          artifact: delayedArtifact,
          profile: {
            ...base2dProfile,
            viewports: base2dProfile.viewports.slice(0, 1),
            experienceProbe: {
              action: "Wait for unreachable milestone",
              expected: "Cancelled before timeout",
              metric: { name: "soundStarted", equals: true },
              desktop: [
                { type: "key", code: "KeyM", holdMs: 80 },
                { type: "wait", until: { condition: { operator: "gte", metric: "elapsedSeconds", value: 999 }, timeoutMs: 12_000 } },
              ],
              mobile: [
                { type: "tap", at: { target: "sound" }, holdMs: 80 },
                { type: "wait", until: { condition: { operator: "gte", metric: "elapsedSeconds", value: 999 }, timeoutMs: 12_000 } },
              ],
            },
          },
          seed: 42,
          startSceneId: "storm",
          evidenceOutputDir: path.join(root, "ev-2d-cancelled"),
          evidenceBaseDir: root,
          signal: abortController.signal,
        }),
      ).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(cancelledDuringIdle).toBe(true);
  }, 30_000);
});

it("item354 verifies pre-restart gesture audio after clean relock in a real 3D Chromium fixture", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-item354-three-audio-"));
  const runner = new PlaywrightPlaytestRunner();
  try {
    const moduleUrl = new URL("../../engines/three-3d/dist/index.js", import.meta.url).href;
    const { Three3DEngineAdapter } = await import(moduleUrl);
    const threeEngine = new Three3DEngineAdapter();
    const threeWorkspace = path.join(root, "three-locked");
    await threeEngine.scaffold(threeWorkspace, "blank", "Storm3D");
    const threeMainPath = path.join(threeWorkspace, "src/main.ts");
    const origThreeMain = await readFile(threeMainPath, "utf8");
    const patchedThreeMain = 'import * as THREE from "three";\n' + origThreeMain
      .replace(
        "  let actionCount = 0;",
        `  let actionCount = 0;
  let soundStarted = false;
  let audioUnlocked = false;
  let audioContextState = "locked";
  let audioMuted = true;
  let audioCueCount = 0;
  let audioOutputPeak = 0;
  let ac: AudioContext | null = null;
  let gainNode: GainNode | null = null;
  function unlockCustomAudio() {
    if (soundStarted) return;
    soundStarted = true;
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!ac) {
      ac = new Ctor();
      gainNode = ac.createGain();
      gainNode.gain.value = 0.3;
      const osc = ac.createOscillator();
      osc.frequency.value = 280;
      osc.connect(gainNode);
      gainNode.connect(ac.destination);
      osc.start();
    } else if (gainNode) {
      gainNode.gain.value = 0.3;
    }
    if (ac.state === "suspended") void ac.resume();
    audioUnlocked = true;
    audioContextState = "running";
    audioMuted = false;
    audioCueCount += 1;
    audioOutputPeak = 0.3;
  }`,
      )
      .replace(
        "onInit(_ctx) {",
        `onInit(ctx) {
        ctx.scene.background = new THREE.Color(0x1f3552);
        const mark = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 1.4),
          new THREE.MeshBasicMaterial({ color: 0xff8833 }));
        mark.position.x = -0.55;
        ctx.scene.add(mark);
        ctx.setFocalObject(mark);
      },
      onFrame(ctx) {
        const mark = ctx.scene.children[0]!;
        mark.position.x = soundStarted ? 0.55 : -0.55;`,
      )
      .replace(
        "onReset() { actionCount = 0; },",
        `onReset() {
        actionCount = 0;
        soundStarted = false;
        audioCueCount = 0;
        audioUnlocked = false;
        audioContextState = "locked";
        audioMuted = true;
        audioOutputPeak = 0;
        if (gainNode) gainNode.gain.value = 0;
        if (ac && ac.state === "running") void ac.suspend();
      },`,
      )
      .replace(
        "getState() { return { metrics: { actionCount } }; },",
        "getState() { return { metrics: { actionCount, soundStarted, audioUnlocked, audioContextState, audioMuted, audioCueCount, audioOutputPeak } }; },",
      )
      .replace(
        'if (event.code !== "Space" || event.repeat || event.defaultPrevented || game.phase !== "playing") return;',
        'if (event.code !== "KeyM" || event.repeat || event.defaultPrevented || game.phase !== "playing") return;',
      )
      .replace(
        'if (game.phase === "playing") game.context.setStatusText(String(++actionCount));',
        'if (game.phase === "playing") { unlockCustomAudio(); game.context.setStatusText(String(++actionCount)); }',
      );
    await writeFile(threeMainPath, patchedThreeMain, "utf8");
    const threeArtifact = await threeEngine.build(threeWorkspace, path.join(root, "three-out"), { timeoutMs: 30_000 });
    const threeProfile: PlaytestProfile = {
      ...threeEngine.playtestProfile({ skeletonId: "blank", archetypeId: "generic-interactive" }),
      visualGateMode: "visual-review-v2",
      lookPreset: "stylized-cel",
      experienceProbe: {
        action: "Unlock 3D storm audio",
        expected: "3D sound unlocks and boat shifts",
        metric: { name: "soundStarted", equals: true },
        settleMs: 220,
        desktop: [{ type: "key", code: "KeyM", holdMs: 120 }],
        mobile: [{ type: "tap", at: { target: "action" }, holdMs: 120 }],
      },
    };
    const threeEv = await runner.run({
      artifact: threeArtifact,
      profile: threeProfile,
      seed: 42,
      startSceneId: "main",
      evidenceOutputDir: path.join(root, "ev-3d-relock"),
      evidenceBaseDir: root,
    });
    expect(threeEv.assertions.filter((a) => !a.passed && a.mandatory)).toEqual([]);
    expect(threeEv.promotable, JSON.stringify(threeEv.qualityAssessment?.rejectionReasons)).toBe(true);
    expect(threeEv.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness")?.detail)
      .toContain("verified pre-restart gesture unlock vs independent idle");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);
