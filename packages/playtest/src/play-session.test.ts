import { runInNewContext } from "node:vm";
import { resolveRunnerWebglPolicy } from "./browser.js";
import { effectiveWebGLRequirement, IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN } from "./core-assertions.js";
import * as png from "./png.js";
import { createInputScope, runTimedInput } from "./timed-input.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodePngRgba } from "@pressmake/core";
import type { BuiltArtifact } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { DEFAULT_PLAY_SESSION_IDLE_TTL_MS, PlaytestSessionLifecycle, PlaytestSessionManager, type PlaySessionPage } from "./index.js";
import { comparePlayCameras, IN_PAGE_SCAN_INTERACTIVE_ELEMENTS_FN } from "./play-session.js";

it("normalizes legacy blank projects for both runner and candidate sessions without downgrading hardware", () => {
  const env = { platform: "win32", ci: "true", requireHardware3DEnv: undefined } as const;
  const legacy = { engineId: "three-3d", skeletonId: "blank", requiresWebGL: false };
  expect(effectiveWebGLRequirement(legacy, false)).toBe(true);
  expect(resolveRunnerWebglPolicy(legacy, env).renderingArgs).toEqual(["--enable-unsafe-swiftshader", "--use-angle=swiftshader"]);
  expect(resolveRunnerWebglPolicy({ ...legacy, requireHardware3D: true }, env)).toEqual({
    renderingArgs: [], softwareWebgl: false, relaxedHardwareForSoftwareHost: false,
  });
  for (const project of [{ ...legacy, engineId: "phaser-2d" }, { ...legacy, skeletonId: "custom" }]) {
    expect(effectiveWebGLRequirement(project, false)).toBe(false);
    expect(effectiveWebGLRequirement(project, true)).toBe(true);
    expect(resolveRunnerWebglPolicy(project, env).renderingArgs).toContain("--disable-webgl2");
  }
});

it("observes an actual uncaptured error event and unexpected device loss without consuming the device promise", async () => {
  const error = vi.fn();
  const device = Object.assign(new EventTarget(), {
    lost: Promise.resolve({ reason: "unknown", message: "unexpected reset" }),
  });
  class Adapter { requestDevice() { return Promise.resolve(device); } }
  const window = Object.assign(new EventTarget(), {
    GPUAdapter: Adapter, requestAnimationFrame: vi.fn(), cancelAnimationFrame: vi.fn(), setTimeout, clearTimeout,
  });
  runInNewContext(IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN, {
    window, HTMLCanvasElement: class {}, console: { error }, structuredClone, document: {},
  });
  expect(await new Adapter().requestDevice()).toBe(device);
  device.dispatchEvent(Object.assign(new Event("uncapturederror"), { error: { message: "binding limit" } }));
  await Promise.resolve();
  expect(error).toHaveBeenCalledWith("[WebGPU uncapturederror] binding limit");
  expect(error).toHaveBeenCalledWith("[WebGPU device lost] unexpected reset");
});

function stubPage(close: PlaySessionPage["close"]): PlaySessionPage {
  return {
    evaluate: vi.fn().mockResolvedValue(true),
    clickTarget: vi.fn(), click: vi.fn(), drag: vi.fn(), key: vi.fn(), setViewport: vi.fn(), capture: vi.fn(),
    close,
  };
}

function gate(signal?: AbortSignal) {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  signal?.addEventListener("abort", release, { once: true });
  return { ready, release };
}

function makeInteractiveTestHtml(opts: {
  exposeDebug?: boolean;
  externalLeak?: boolean;
  withAudio?: boolean;
} = {}): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <link rel="icon" href="data:," />
  <style>
    html, body { margin: 0; padding: 0; overflow: hidden; background: #0e2438; color: #f8fafc; font-family: sans-serif; }
    canvas { display: block; width: 100vw; height: 100vh; }
    .hud-btn { position: fixed; z-index: 10; min-width: 48px; min-height: 44px; padding: 10px 16px; border-radius: 8px; border: 1px solid #38bdf8; background: #0f172a; color: #fff; font-size: 14px; }
    #btn-start { left: 20px; top: 20px; }
    #btn-hud-restart { right: 16px; top: 16px; }
    #btn-upgrade-shield { left: 20px; top: 90px; }
    #touch-boost { right: 20px; bottom: 20px; }
    #hud-status { position: fixed; left: 20px; bottom: 20px; z-index: 9; padding: 6px 10px; background: rgba(15, 23, 42, 0.8); }
  </style>
</head>
<body>
  <canvas id="game" width="640" height="360"></canvas>
  <div id="hud-status">Menu</div>
  <button id="btn-start" class="hud-btn">Start</button>
  <button id="btn-hud-restart" class="hud-btn" hidden>Restart</button>
  <button id="btn-upgrade-shield" class="hud-btn" hidden>Shield Upgrade</button>
  <button id="touch-boost" class="hud-btn" data-touch="boost" hidden>Boost</button>
  <script>
    ${opts.externalLeak ? 'fetch("https://example.invalid/telemetry").catch(() => {});' : ""}
    const qs = new URLSearchParams(window.location.search);
    const initialSeed = Number.parseInt(qs.get("seed") ?? "0", 10) || 0;
    const initialScene = qs.get("scene") || "main";
    const canvas = document.getElementById("game");
    const ctx = canvas.getContext("2d");
    const btnStart = document.getElementById("btn-start");
    const btnRestart = document.getElementById("btn-hud-restart");
    const btnUpgrade = document.getElementById("btn-upgrade-shield");
    const btnBoost = document.getElementById("touch-boost");
    const hudStatus = document.getElementById("hud-status");

    let audioCtx = null;
    function triggerTone(freq) {
      ${
        opts.withAudio
          ? `try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        if (!audioCtx) audioCtx = new AC();
        if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq || 440;
        gain.gain.setValueAtTime(0.22, audioCtx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.25);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start();
        osc.stop(audioCtx.currentTime + 0.26);
      } catch {}`
          : ""
      }
    }

    const state = {
      phase: "menu",
      sceneId: initialScene,
      tick: 0,
      seed: initialSeed,
      level: 1,
      score: 0,
      playerX: 100,
      playerY: 180,
      dragCount: 0,
      dragDeltaX: 0,
      upgrades: 0,
      boosts: 0,
      recentEvents: [],
    };
    const keys = new Set();
    let snapshotReads = 0;
    let trustedKeyDown = false;
    let trustedKeyUp = false;

    function syncUi() {
      btnStart.hidden = state.phase !== "menu";
      btnRestart.hidden = state.phase === "menu";
      btnUpgrade.hidden = state.phase !== "upgrade";
      btnBoost.hidden = state.phase !== "playing";
      hudStatus.textContent = "L" + state.level + " " + state.phase + " T" + state.tick;
    }

    btnStart.addEventListener("click", () => {
      state.phase = "playing";
      state.recentEvents.push("start");
      triggerTone(523.25);
      syncUi();
    });

    btnRestart.addEventListener("click", () => {
      state.phase = "playing";
      state.tick = 0;
      state.level = 1;
      state.score = 0;
      state.playerX = 100;
      state.playerY = 180;
      state.upgrades = 0;
      state.boosts = 0;
      state.recentEvents.push("restart");
      syncUi();
    });

    btnUpgrade.addEventListener("click", () => {
      state.upgrades += 1;
      state.phase = "playing";
      state.recentEvents.push("upgrade_shield");
      triggerTone(659.25);
      syncUi();
    });

    btnBoost.addEventListener("click", () => {
      state.boosts += 1;
      state.playerX += 25;
      state.recentEvents.push("touch_boost");
      triggerTone(784);
      syncUi();
    });

    window.addEventListener("keydown", (e) => {
      keys.add(e.code);
      if (e.code === "ArrowRight") trustedKeyDown = e.isTrusted;
    });
    window.addEventListener("keyup", (e) => {
      keys.delete(e.code);
      if (e.code === "ArrowRight") trustedKeyUp = e.isTrusted;
    });

    let pointerStart = null;
    canvas.addEventListener("pointerdown", (e) => { pointerStart = { x: e.clientX, y: e.clientY }; });
    canvas.addEventListener("pointerup", (e) => {
      if (pointerStart) {
        state.dragCount += 1;
        state.dragDeltaX += Math.round(e.clientX - pointerStart.x);
        pointerStart = null;
      }
    });

    function renderFrame() {
      const w = canvas.width;
      const h = canvas.height;
      const pulse = (state.tick % 60) / 60;
      ctx.fillStyle = state.level >= 2 ? "#2b193d" : "#0e2438";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#38bdf8";
      ctx.fillRect(0, Math.round(h * 0.68), w, Math.round(h * 0.32));
      const boxX = (state.playerX + state.tick * 4) % (w - 40);
      const boxY = Math.round(state.playerY + Math.sin(pulse * Math.PI * 2) * 35);
      ctx.fillStyle = state.upgrades > 0 ? "#facc15" : "#f97316";
      ctx.fillRect(boxX, boxY, 44, 44);
    }

    function stepOnce(input) {
      state.tick += 1;
      if (keys.has("ArrowRight") || keys.has("KeyD") || (input && input.right)) {
        state.playerX += 6;
      }
      if (keys.has("ArrowLeft") || keys.has("KeyA") || (input && input.left)) {
        state.playerX -= 6;
      }
      if (state.phase === "playing") {
        state.score += 1;
      }
    }

    function loop() {
      if (state.phase === "playing") {
        stepOnce();
      }
      renderFrame();
      syncUi();
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);

    window.__PRESSMAKE__ = {
      schemaVersion: 1,
      isReady: () => true,
      getSnapshot() {
        return {
          schemaVersion: 1,
          phase: state.phase,
          sceneId: state.sceneId,
          tick: state.tick,
          seed: state.seed,
          metrics: {
            snapshotReads: ++snapshotReads,
            trustedKeyDown,
            trustedKeyUp,
            level: state.level,
            score: state.score,
            playerX: state.playerX,
            playerY: state.playerY,
            dragCount: state.dragCount,
            dragDeltaX: state.dragDeltaX,
            upgrades: state.upgrades,
            boosts: state.boosts,
          },
          recentEvents: state.recentEvents.slice(-10),
          objects: [],
        };
      },
      ${
        opts.exposeDebug
          ? `debug: {
        reset(nextSeed) {
          if (typeof nextSeed === "number" && Number.isSafeInteger(nextSeed)) state.seed = nextSeed;
          state.phase = "playing";
          state.tick = 0;
          state.level = 1;
          state.score = 0;
          syncUi();
          return { ok: true };
        },
        setSeed(nextSeed) {
          state.seed = Number(nextSeed);
          return state.seed;
        },
        step(ticks, input) {
          const count = Math.max(1, Math.min(200, Number(ticks) || 1));
          for (let i = 0; i < count; i += 1) stepOnce(input);
          renderFrame();
          syncUi();
          return state.tick;
        },
        warp(target) {
          if (target && typeof target === "object") {
            if (typeof target.level === "number") state.level = target.level;
            if (typeof target.phase === "string") state.phase = target.phase;
          }
          state.recentEvents.push("debug_warp");
          renderFrame();
          syncUi();
          return { level: state.level, phase: state.phase };
        },
      },`
          : ""
      }
    };
  </script>
</body>
</html>`;
}

async function buildHtmlArtifact(dir: string, html: string): Promise<BuiltArtifact> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "index.html"), html, "utf8");
  const bytes = Buffer.byteLength(html, "utf8");
  const hashed = normalizeAndHashManifest({
    schemaVersion: 1,
    engineId: "phaser-2d",
    entry: "index.html",
    servingProfile: "standard-static",
    files: [
      {
        path: "index.html",
        bytes,
        sha256Hex: sha256Hex(html),
        contentType: "text/html; charset=utf-8",
      },
    ],
    totalBytes: bytes,
  });
  return {
    manifest: hashed.canonicalManifest,
    artifactDigestHex: hashed.artifactDigestHex,
    artifactDigestLabel: hashed.artifactDigestLabel,
    outDir: dir,
    durationMs: 5,
    warnings: [],
  };
}

describe("PlaytestSessionManager — interactive multi-turn Chromium QA", () => {
  let tmpRoot: string;
  const managers: PlaytestSessionManager[] = [];

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pm-play-session-test-"));
  });

  afterEach(async () => {
    while (managers.length > 0) {
      await managers.pop()!.closeAll().catch(() => {});
    }
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("sees trusted overlapping input, short-lived pixels and touch travel in the same Chromium session", async () => {
    const artifact = await buildHtmlArtifact(tmpRoot, `<!doctype html>
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <style>html {touch-action:none;background:#010203}</style><body><script>
      const keys = new Set(), log = [];
      let tick = 0, travel = 0, touching = false;
      const overlap = () => keys.has("KeyW") && keys.has("Space");
      function draw() {
        tick++;
        document.documentElement.style.background = overlap() ? "#f31c02" : touching ? "#03e504" : "#010203";
      }
      onkeydown = e => { if (e.isTrusted) { keys.add(e.code); log.push("+" + e.code); draw(); } };
      addEventListener("keydown", e => { if (e.code === "KeyB") dispatchEvent(new Event("blur")); });
      onkeyup = e => { keys.delete(e.code); log.push("-" + e.code); draw(); };
      addEventListener("touchstart", e => { touching = e.isTrusted; draw(); });
      addEventListener("touchmove", e => { travel = e.touches[0].clientX; draw(); });
      addEventListener("touchend", () => { touching = false; draw(); });
      addEventListener("touchcancel", () => { touching = false; draw(); });
      window.__PRESSMAKE__ = { getSnapshot: () => ({ schemaVersion:1, phase:"playing", sceneId:"main",
        tick, seed:7, metrics:{ overlap:overlap(), w:keys.has("KeyW"), touching, travel }, objects:[], recentEvents:log }) };
      </script>`);
    const manager = new PlaytestSessionManager({ headless: true });
    managers.push(manager);
    const { sessionId } = await manager.open({ artifact });
    const result = await manager.act({ sessionId, actions: [{
      type: "chord", codes: ["KeyW", "Space"], downMs: [0, 120], upMs: [520, 350], holdMs: 520,
      samples: [
        { phase: "held", offsetMs: 0, screenshot: false }, { phase: "held", offsetMs: 125 },
        { phase: "held", offsetMs: 390, screenshot: false }, { phase: "release" },
        { phase: "after", offsetMs: 40, screenshot: false },
      ],
    }] });
    expect(result.failedStep).toBeUndefined();
    const samples = result.actionResults[0]!.samples!;
    expect(result.snapshot?.recentEvents).toEqual(["+KeyW", "+Space", "-Space", "-KeyW"]);
    expect(samples.map(s => [s.snapshot?.metrics.w, s.snapshot?.metrics.overlap])).toEqual([
      [true, false], [true, true], [true, false], [false, false], [false, false],
    ]);
    expect(samples.map(s => s.frameIndex)).toEqual([undefined, 0, undefined, 1, undefined]);
    expect(samples.map(s => s.snapshot?.tick)).toEqual([1, 2, 3, 4, 4]);
    expect(result.frameMetadata).toMatchObject([
      { sourceWidth: 1280, actionIndex: 0, sampleIndex: 1 }, { sampleIndex: 3 }, { sourceWidth: 1280 },
    ]);
    const color = (url: string) => [...png.decodeStandardPngRgba(Buffer.from(url.split(",")[1]!, "base64"))!.pixels.slice(0, 3)];
    expect(result.screenshotDataUrls!.map(color)).toEqual([[243, 28, 2], [1, 2, 3], [1, 2, 3]]);

    // A page-side blur cancels the current chord. Reuse the actual renderer and
    // inspect its event history to verify the browser received both releases.
    await expect(manager.act({ sessionId, actions: [
      { type: "chord", codes: ["KeyW", "KeyB"], holdMs: 4000 },
    ] })).rejects.toMatchObject({ name: "AbortError" });
    const next = await manager.act({ sessionId, actions: [] });
    expect(next.snapshot?.recentEvents.slice(-4)).toEqual(["+KeyW", "+KeyB", "-KeyB", "-KeyW"]);
    expect(next.snapshot?.metrics.w).toBe(false);

    const touch = await manager.act({ sessionId, actions: [
      { type: "viewport", viewport: "mobile" },
      { type: "drag", fromX: 0.1, fromY: 0.5, toX: 0.9, toY: 0.5, durationMs: 500, steps: 4,
        samples: [{ phase: "held", offsetMs: 250 }, { phase: "release", screenshot: false }] },
    ] });
    expect(touch.failedStep).toBeUndefined();
    const [moving, lifted] = touch.actionResults[1]!.samples!;
    expect(moving?.snapshot?.metrics.touching).toBe(true);
    expect(moving?.snapshot?.metrics.travel).toBeGreaterThan(39);
    expect(moving?.snapshot?.metrics.travel).toBeLessThan(351);
    expect(lifted?.snapshot?.metrics.touching).toBe(false);
    expect(touch.screenshotDataUrls!.map(color)).toEqual([[3, 229, 4], [1, 2, 3]]);
    expect(touch.frameMetadata?.[0]).toMatchObject({ actionIndex: 1, sourceWidth: 390 });
    const timed = await manager.act({ sessionId, actions: [
      { type: "tap", actionId: "place", x: .5, y: .3, holdMs: 250,
        samples: [{ phase: "before" }, { phase: "held", offsetMs: 70 }, { phase: "after", offsetMs: 110 }] },
      { type: "viewport", viewport: "desktop" },
    ] });
    expect(timed.actionResults[0]).toMatchObject({ actionId: "place", ok: true });
    const captured = timed.actionResults[0]!.samples!;
    expect(captured.map(s => s.snapshot?.metrics.touching)).toEqual([false, true, false]);
    expect(captured.every(s => s.viewportId === "mobile" && s.sha256Hex?.length === 64)).toBe(true);
    expect(timed.frameMetadata?.map(f => f.sourceWidth)).toEqual([390, 390, 390, 1280]);
  });

  it.each(["abort", "close", "blur", "error", "timeout"])("releases outstanding input before disposal on %s", async reason => {
    const artifact = await buildHtmlArtifact(tmpRoot, "<body>test");
    const controller = new AbortController();
    const started = gate();
    const log: string[] = [];
    const page = stubPage(async () => { log.push("close"); });
    let blur: (() => void) | undefined;
    page.onInputBlur = cancel => { blur = cancel; return () => { blur = undefined; }; };
    page.key = async (code, down, bits) => {
      log.push([code, down ? "+" : "-", bits].join(""));
      if (down && code === "KeyZ") {
        started.release();
        if (reason === "error") throw new Error("dispatch failed after delivery");
      }
    };
    const manager = new PlaytestSessionLifecycle({ openPage: async () => page });
    managers.push(manager);
    const { sessionId } = await manager.open({ artifact });
    const deadline = new AbortController();
    const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    try {
      const act = manager.act({ sessionId, signal: controller.signal, actions: [
        { type: "chord", codes: ["KeyZ", "ShiftRight"], holdMs: 4000 },
      ] });
      await started.ready;
      if (reason === "error") {
        expect((await act).failedStep?.error).toContain("dispatch failed");
      } else {
        const rejected = expect(act).rejects.toThrow(reason === "timeout" ? /timed out/ : /abort/i);
        if (reason === "close") await manager.close(sessionId);
        if (reason === "abort") controller.abort();
        if (reason === "timeout") deadline.abort();
        if (reason === "blur") blur!();
        await rejected;
      }
      expect(log.slice(0, 4)).toEqual(["ShiftRight+8", "KeyZ+8", "KeyZ-8", "ShiftRight-0"]);
    } finally { timer.mockRestore(); }
  });

  it("observes trusted mouse edges including partial releases and a simultaneous modifier", async () => {
    const artifact = await buildHtmlArtifact(tmpRoot, `<!doctype html><body><script>
      let tick = 0, mask = 0, shifted = false;
      window.oncontextmenu = e => e.preventDefault();
      for (const name of ["mousedown","mouseup"]) window.addEventListener(name, e => {
        if (e.isTrusted) { tick++; mask = e.buttons; shifted = e.shiftKey; }
      });
      window.__PRESSMAKE__ = { getSnapshot: () => ({ schemaVersion:1, phase:"playing", sceneId:"main",
        tick, seed:7, metrics:{ mask, shifted }, objects:[], recentEvents:[] }) };
    </script>`);
    const manager = new PlaytestSessionManager({ headless: true });
    managers.push(manager);
    const { sessionId } = await manager.open({ artifact });
    const chord = { type: "chord" as const, at: { x: 0.4, y: 0.5 },
      codes: ["MouseRight", "ShiftLeft", "MouseLeft", "MouseMiddle"],
      downMs: [0, 0, 100, 200], upMs: [300, 520, 500, 400], holdMs: 520,
      samples: [0, 100, 200, 300, 400, 500].map(offsetMs => ({ phase: "held" as const, offsetMs, screenshot: false })) };
    const result = await manager.act({ sessionId, actions: [chord] });
    const action = result.actionResults[0]!;
    expect(action.ok).toBe(true);
    expect(action.events?.filter(e => e.type.startsWith("pointer")).map(e => [e.type, e.button, e.buttons])).toEqual([
      ["pointerdown", 2, 2], ["pointermove", 0, 3], ["pointermove", 1, 7],
      ["pointermove", 2, 5], ["pointermove", 1, 1], ["pointerup", 0, 0],
    ]);
    expect(action.events?.filter(e => e.type.startsWith("mouse")).map(e => [e.button, e.buttons])).toEqual([
      [2, 2], [0, 3], [1, 7], [2, 5], [1, 1], [0, 0],
    ]);
    expect(action.samples?.map(s => [s.pointer?.buttons, s.snapshot?.metrics.mask, s.snapshot?.metrics.shifted]))
      .toEqual([2, 3, 7, 5, 1, 0].map(n => [n, n, true]));
    const mobile = await manager.act({ sessionId, actions: [{ type: "viewport", viewport: "mobile" }, chord] });
    expect(mobile.failedStep?.error).toContain("desktop");
  });

  it.each(["cancel", "dispatch", "blur"])("releases a mixed chord on %s", async reason => {
    const log: string[] = [];
    const started = gate();
    const page = stubPage(async () => { log.push("close"); });
    let blur: () => void;
    page.onInputBlur = cancel => { blur = cancel; return () => {}; };
    page.key = async (code, down) => { log.push(code + (down ? "+" : "-")); };
    page.pointer = async command => {
      if (command.method !== "Input.dispatchMouseEvent") throw Error("unexpected touch");
      const { button, buttons } = command.params;
      log.push(button + buttons);
      if (buttons === 3) {
        started.release();
        if (reason === "dispatch") throw Error("lost acknowledgement");
      }
    };
    const manager = new PlaytestSessionLifecycle({ openPage: async () => page });
    managers.push(manager);
    const { sessionId } = await manager.open({ artifact: await buildHtmlArtifact(tmpRoot, "<body>test") });
    const cancel = new AbortController();
    const act = manager.act({ sessionId, signal: cancel.signal, actions: [
      { type: "chord", codes: ["MouseRight", "KeyW", "MouseLeft"], at: { x: 0.5, y: 0.5 }, holdMs: 4000 },
    ] });
    await started.ready;
    if (reason === "dispatch") expect((await act).failedStep?.error).toContain("lost acknowledgement");
    else {
      const rejection = expect(act).rejects.toMatchObject({ name: "AbortError" });
      if (reason === "blur") blur!(); else cancel.abort();
      await rejection;
    }
    expect(log.slice(0, 6)).toEqual(["right2", "KeyW+", "left3", "left2", "KeyW-", "right0"]);
  });

  it("attempts every key up and retires a page that rejects a release", async () => {
    const events: string[] = [];
    const page = stubPage(async () => { events.push("closed"); });
    page.key = async (code, down) => {
      if (down) return;
      events.push(code);
      if (code === "Space") throw new Error("lost release acknowledgement");
    };
    const manager = new PlaytestSessionLifecycle({ openPage: async () => page });
    managers.push(manager);
    const { sessionId } = await manager.open({ artifact: await buildHtmlArtifact(tmpRoot, "<body>test") });
    await expect(manager.act({ sessionId, actions: [
      { type: "chord", codes: ["KeyW", "Space"], holdMs: 0 },
    ] })).rejects.toThrow(/release failed/);
    expect(events).toEqual(["Space", "KeyW", "closed"]);
    expect(manager.listSessionIds()).toEqual([]);
  });

  it("dispatches touchEnd even when touchStart rejects after reaching the page", async () => {
    const page = stubPage(async () => {});
    const events: string[] = [];
    page.pointer = async ({ params }) => {
      events.push(params.type);
      if (params.type === "touchStart") throw new Error("touch rejected");
    };
    const manager = new PlaytestSessionLifecycle({ openPage: async () => page });
    managers.push(manager);
    const { sessionId } = await manager.open({ artifact: await buildHtmlArtifact(tmpRoot, "<body>test"), viewport: "mobile" });
    const result = await manager.act({ sessionId, actions: [{ type: "drag", fromX: 0, fromY: 0, toX: 1, toY: 1 }] });
    expect(result.failedStep?.error).toContain("touch rejected");
    expect(events).toEqual(["touchStart", "touchEnd"]);
  });

  it("schedules staggered edges on one input clock even with nonzero dispatch cost", async () => {
    const page = stubPage(async () => {});
    const edges: [string, number][] = [];
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      page.key = async (code, down) => {
        edges.push([(down ? "+" : "-") + code, now]);
        now += 3;
      };
      const scope = createInputScope(page, false, new AbortController().signal);
      await runTimedInput(scope, {
        type: "chord", codes: ["KeyW", "Space"], downMs: [0, 20], upMs: [60, 40], holdMs: 60,
        samples: [{ phase: "held", offsetMs: 25 }, { phase: "release" }, { phase: "after", offsetMs: 20 }],
      }, (x, y) => ({ x, y }), async ms => { now += ms; }, (sample, elapsed) => edges.push([sample.phase, elapsed()]));
      expect(edges).toEqual([
        ["+KeyW", 0], ["+Space", 20], ["held", 25], ["-Space", 40], ["-KeyW", 60],
        ["release", 63], ["after", 83],
      ]);
    } finally { clock.mockRestore(); }
  });

  it.each(["desktop", "mobile"] as const)("cancels an active %s drag before closing its page", async viewport => {
    const events: string[] = [];
    const moved = gate();
    const page = stubPage(async () => { events.push("close"); });
    page.pointer = async ({ params }) => {
      events.push(params.type);
      if (params.type === "touchMove" || params.type === "mouseMoved") moved.release();
    };
    const manager = new PlaytestSessionLifecycle({ openPage: async () => page });
    managers.push(manager);
    const { sessionId } = await manager.open({ artifact: await buildHtmlArtifact(tmpRoot, "<body>test"), viewport });
    const cancel = new AbortController();
    const act = manager.act({ sessionId, signal: cancel.signal, actions: [
      { type: "drag", fromX: 0.2, fromY: 0.5, toX: 0.8, toY: 0.5, holdMs: 4000 },
    ] });
    await moved.ready;
    cancel.abort();
    await expect(act).rejects.toMatchObject({ name: "AbortError" });
    expect(events).toEqual(viewport === "mobile" ? ["touchStart", "touchMove", "touchEnd", "close"]
      : ["mousePressed", "mouseMoved", "mouseReleased", "close"]);
  });

  it("does not serialize input deadlines behind a pending held PNG", async () => {
    const page = stubPage(async () => {});
    const pending = gate();
    const released = gate();
    const image = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(255) });
    page.captureInputFrame = async () => { await pending.ready; return image; };
    page.capture = async () => image;
    page.key = async (code, down) => { if (code === "Space" && !down) released.release(); };
    const manager = new PlaytestSessionLifecycle({ openPage: async () => page });
    managers.push(manager);
    const { sessionId } = await manager.open({ artifact: await buildHtmlArtifact(tmpRoot, "<body>test") });
    const act = manager.act({ sessionId, actions: [
      { type: "key", code: "KeyW", holdMs: 25, samples: [{ phase: "held" }] },
      { type: "key", code: "Space", holdMs: 10 },
    ] });
    await released.ready;
    pending.release();
    const result = await act;
    expect(result.screenshotDataUrls).toHaveLength(2);
    expect(result.actionResults[0]?.samples?.[0]).toMatchObject({ phase: "held", heldCodes: ["KeyW"], frameIndex: 0, captureCrossedRelease: true });
  });

  it("keeps optional camera samples separate from main frames and compares only aligned replays", async () => {
    const artifact = await buildHtmlArtifact(tmpRoot, "<div>test</div>");
    const page = stubPage(async () => {});
    const main = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(255) });
    const canvas = encodePngRgba({ width: 4, height: 3, rgba: new Uint8Array(48).fill(150) });
    vi.mocked(page.capture).mockResolvedValue(main);
    vi.mocked(page.key).mockResolvedValue(undefined);
    const camera = {
      type: "PerspectiveCamera", zoom: 1, near: 0.1, far: 100, fov: 50, aspect: 4 / 3,
      left: -4, right: 4, top: 3, bottom: -3, projectionMatrix: { elements: [1] },
      matrixWorld: { elements: [1,0,0,0, 0,1,0,0, 0,0,1,0, 2,3,4,1] },
    };
    const probe = { scene: {}, camera, renderer: { domElement: { width: 4, height: 3 }, toneMappingExposure: 1.2 } };
    let gpu = false, tick = 27;
    const draw = vi.fn((read: () => unknown) => ({
      seed: 33, phase: "playing", sceneId: "garden", tick, png: "data:image/png;base64," + canvas.toString("base64"), audit: read(),
    }));
    const window = {
      __PRESSMAKE_SCENE_PROBE__: { active: probe },
      __pmGetGameplayAuditContext: () => gpu ? {} : { getParameter: () => 1 },
      __pmWebGpuSubmissionCount: () => gpu ? 3 : 0,
      __pmCaptureGameplayAuditFrame: draw as unknown,
    };
    vi.mocked(page.evaluate).mockImplementation(async script =>
      typeof script === "string" && script.includes("__pmCaptureGameplayAuditFrame")
        ? runInNewContext(script, { window, innerWidth: 1280, innerHeight: 720, devicePixelRatio: 2 }) : true);
    const manager = new PlaytestSessionLifecycle({ openPage: async () => page });
    const replay = async (code = "KeyW") => {
      const { sessionId } = await manager.open({ artifact, seed: 33, cameraDiagnostics: true });
      expect((await manager.act({ sessionId, actions: [{ type: "key", code, holdMs: 0 }] })).failedStep).toBeUndefined();
      const result = await manager.capture({ sessionId });
      await manager.close(sessionId);
      return result.cameraDiagnostic;
    };
    try {
      const { sessionId } = await manager.open({ artifact });
      expect(await manager.capture({ sessionId })).not.toHaveProperty("cameraDiagnostic");
      expect(draw).not.toHaveBeenCalled();
      await manager.close(sessionId);
      const gl = await replay();
      expect(gl).toMatchObject({
        status: "ok", seed: 33, tick: 27, inputPhase: "after-key", viewport: "desktop",
        artifactDigestHex: artifact.artifactDigestHex, frameDigestHex: sha256Hex(canvas), mainFrameDigestHex: sha256Hex(main),
        camera: { projection: "perspective", backend: "webgl", position: [2, 3, 4], fov: 50, zoom: 1,
          exposure: 1.2, canvasWidth: 4, canvasHeight: 3, dpr: 2 },
      });
      gpu = true;
      camera.projectionMatrix.elements[0] = -7;
      const other = await replay();
      expect(other).toMatchObject({ camera: { backend: "webgpu" } });
      expect(comparePlayCameras(gl, other).status).toBe("matched");
      expect(comparePlayCameras(gl, await replay("KeyA"))).toEqual({ status: "unavailable", differences: ["inputTraceDigest"] });
      camera.matrixWorld.elements[12] = 5;
      camera.fov = 36;
      camera.aspect = 16 / 9;
      expect(comparePlayCameras(gl, await replay())).toEqual({ status: "drift_detected", differences: ["position", "fov", "aspect"] });
      camera.type = "OrthographicCamera";
      const ortho = await replay();
      expect(ortho).toMatchObject({ camera: { projection: "orthographic", left: -4, right: 4, top: 3, bottom: -3 } });
      camera.left = -2;
      expect(comparePlayCameras(ortho, await replay()).differences).toEqual(["left"]);
      tick++;
      expect(comparePlayCameras(ortho, await replay())).toEqual({ status: "unavailable", differences: ["tick"] });

      const opened = await manager.open({ artifact, cameraDiagnostics: true });
      camera.zoom = NaN;
      expect((await manager.capture(opened)).cameraDiagnostic?.status).toBe("missing");
      camera.zoom = 1;
      const before = JSON.stringify(probe);
      for (const [hook, status] of [
        [undefined, "unavailable"], [() => null, "missing"], [() => { throw Error("failed"); }, "unavailable"],
        [() => new Promise(() => {}), "missing"],
      ] as const) {
        window.__pmCaptureGameplayAuditFrame = hook;
        const result = await manager.capture(opened);
        expect(result.cameraDiagnostic?.status).toBe(status);
        expect(result.buffer).toBe(main);
        expect(result.frames).toHaveLength(1);
        expect(result.firstError).toBeUndefined();
        expect(JSON.stringify(probe)).toBe(before);
      }
      window.__pmCaptureGameplayAuditFrame = draw;
      expect((await manager.capture(opened)).cameraDiagnostic?.status).toBe("ok");
      await manager.act({ sessionId: opened.sessionId, actions: [{ type: "key", code: "" }] });
      expect((await manager.capture(opened)).cameraDiagnostic).toMatchObject({ status: "unavailable", reason: "Incomplete input trace" });
    } finally {
      await manager.closeAll();
    }
  });

  it("does not decode a same-size burst twice for motion and preserves resized deltas", async () => {
    const page = stubPage(async () => {});
    // 4x3 black, 4x3 white and 3x3 gray, all opaque.
    const images = [
      "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAEUlEQVR4nGNgYGD4j4YJCAAAHyIL9Remu0oAAAAASUVORK5CYII=",
      "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAD0lEQVR4nGP4jwYYCAoAAMOnL9EbOor0AAAAAElFTkSuQmCC",
      "iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAYAAABWKLW/AAAAEUlEQVR4nGNoaGj4D8MMODkAr5QWeHnC7UwAAAAASUVORK5CYII=",
    ].map(s => Buffer.from(s, "base64"));
    const manager = new PlaytestSessionLifecycle({ openPage: async () => page });
    const decode = vi.spyOn(png, "decodeStandardPngRgba");
    try {
      const asset = await buildHtmlArtifact(tmpRoot, "<div>test</div>");
      const { sessionId } = await manager.open({ artifact: asset });
      let next = 0;
      vi.mocked(page.capture).mockImplementation(async () => images[next++]!);
      const result = await manager.capture({ sessionId, burstCount: 3, intervalMs: 120 });
      expect(result.frames.map(f => f.metrics.width)).toEqual([4, 4, 3]);
      expect(result.frames.map(f => f.buffer)).toEqual(images);
      expect(result.motionDeltas).toEqual([1, 0.498]);
      // One decode per visual report, one per side of each adjacent pair.
      expect(decode).toHaveBeenCalledTimes(7);
    } finally {
      decode.mockRestore();
      await manager.closeAll();
    }
  });

  it("supports open -> act (click/key/drag/debug/viewport) -> inspect -> burst capture -> close in real Chromium", async () => {
    const artifact = await buildHtmlArtifact(
      path.join(tmpRoot, "game-debug"),
      makeInteractiveTestHtml({ exposeDebug: true, withAudio: true }),
    );
    const manager = new PlaytestSessionManager({ maxSessions: 2 });
    managers.push(manager);

    const opened = await manager.open({
      artifact,
      viewport: "desktop",
      seed: 7,
      sceneId: "arena",
    });
    expect(opened.sessionId).toMatch(/^ps-/);
    expect(opened.viewport).toBe("desktop");
    expect(opened.frameMetadata?.[0]).toMatchObject({ sourceWidth: 1280, sourceHeight: 720, dpr: 1 });
    expect(opened.screenshotDataUrls?.[0]).toMatch(/^data:image\/png;base64,/);
    expect(opened.consoleErrors).toEqual([]);
    expect(opened.pageErrors).toEqual([]);
    expect(opened.snapshot?.phase).toBe("menu");
    expect(opened.snapshot?.metrics.snapshotReads).toBe(1);
    expect(opened.snapshot?.seed).toBe(7);
    expect(opened.snapshot?.sceneId).toBe("arena");
    expect(opened.interactiveElements.map((el) => el.selector)).toContain("#btn-start");
    expect(opened.interactiveElements.map((el) => el.selector)).not.toContain("#btn-hud-restart");

    // 1) Click Start by label, hold ArrowRight key, drag on canvas, and debug warp to level 2 upgrade
    const act1 = await manager.act({
      sessionId: opened.sessionId,
      actions: [
        { type: "click", label: "Start" },
        { type: "key", code: "ArrowRight", holdMs: 240 },
        { type: "drag", fromX: 0.2, fromY: 0.5, toX: 0.65, toY: 0.5, steps: 6 },
        { type: "wait", ms: 120 },
        { type: "debug", command: "warp", level: 2, phase: "upgrade" },
      ],
    });
    expect(act1.screenshotDataUrls).toHaveLength(1);
    expect(act1.actionResults.every((r) => r.ok)).toBe(true);
    expect(act1.actionResults.at(-1)?.debugSupported).toBe(true);
    expect(act1.snapshot?.phase).toBe("upgrade");
    expect(act1.snapshot?.metrics.level).toBe(2);
    expect(Number(act1.snapshot?.metrics.playerX)).toBeGreaterThan(100);
    expect(act1.snapshot?.metrics).toMatchObject({ snapshotReads: 2, trustedKeyDown: true, trustedKeyUp: true });
    expect(Number(act1.snapshot?.metrics.dragCount)).toBeGreaterThanOrEqual(1);
    expect(Number(act1.snapshot?.metrics.dragDeltaX)).toBeGreaterThan(100);
    expect(act1.interactiveElements.map((el) => el.selector)).toContain("#btn-upgrade-shield");

    // 2) Click upgrade button by selector, switch viewport to mobile, tap touch boost
    const act2 = await manager.act({
      sessionId: opened.sessionId,
      actions: [
        { type: "click", selector: "#btn-upgrade-shield" },
        { type: "viewport", viewport: "mobile" },
        { type: "wait", ms: 80 },
        { type: "click", selector: "#touch-boost" },
      ],
    });
    expect(act2.actionResults.every((r) => r.ok)).toBe(true);
    expect(act2.viewport).toBe("mobile");
    expect(act2.snapshot?.phase).toBe("playing");
    expect(act2.snapshot?.metrics.snapshotReads).toBe(3);
    expect(act2.snapshot?.metrics.upgrades).toBe(1);
    expect(act2.snapshot?.metrics.boosts).toBe(1);

    // 3) Inspect DOM layout audit + host audio probe
    const inspected = await manager.inspect({ sessionId: opened.sessionId });
    expect(inspected.viewport).toBe("mobile");
    expect(inspected.snapshot?.metrics.snapshotReads).toBe(4);
    expect(inspected.uiLayoutAudit?.probeDetected).toBe(true);
    expect(inspected.uiLayoutAudit?.passed).toBe(true);
    expect(inspected.hostAudio).toBeDefined();
    expect(inspected.hostAudio!.contextsCreated).toBeGreaterThanOrEqual(1);
    expect(inspected.hostAudio!.peak).toBeGreaterThan(0.005);

    // 4) Burst capture 3 frames and verify motion delta & visual metrics
    const captured = await manager.capture({
      sessionId: opened.sessionId,
      burstCount: 3,
      intervalMs: 140,
    });
    expect(captured.frames).toHaveLength(3);
    // The layout and canvas probes must use the inspected snapshot without invoking the game hook again.
    expect(captured.snapshot?.metrics.snapshotReads).toBe(5);
    expect(Buffer.isBuffer(captured.buffer)).toBe(true);
    expect(captured.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    expect(captured.visualMetrics.width).toBe(390);
    expect(captured.visualMetrics.height).toBe(844);
    expect(captured.visualMetrics.distinctColorBins).toBeGreaterThanOrEqual(3);
    expect(captured.motionDeltas).toHaveLength(2);
    expect(captured.motionDeltas.some((delta) => delta > 0)).toBe(true);

    // 5) Close and ensure idempotency + post-close guard
    const closed = await manager.close({ sessionId: opened.sessionId });
    expect(closed).toEqual({ sessionId: opened.sessionId, closed: true });
    expect(manager.listSessionIds()).toEqual([]);
    await expect(
      manager.act({ sessionId: opened.sessionId, actions: [{ type: "wait", ms: 50 }] }),
    ).rejects.toThrow(/unknown or closed/i);
    await expect(manager.close({ sessionId: opened.sessionId })).resolves.toEqual({
      sessionId: opened.sessionId,
      closed: false,
    });
  }, 45_000);

  it.each(["legacy adapter", "failed batch"])("keeps individually available reads after optional probe errors (%s)", async (mode) => {
    const control = { selector: "#start", label: "Start", role: "button", tag: "button", disabled: false,
      rect: { x: 1, y: 2, width: 44, height: 44 } };
    const evaluate = vi.fn(async (script: string | (() => unknown)) => {
      if (typeof script === "function" && String(script).includes("isReady")) return true;
      if (script === IN_PAGE_SCAN_INTERACTIVE_ELEMENTS_FN) return [control];
      throw new Error("probe unavailable");
    });
    const batch = vi.fn().mockRejectedValue(new Error("transport failed"));
    const page = {
      ...stubPage(async () => {}),
      evaluate: evaluate as PlaySessionPage["evaluate"],
      ...(mode === "failed batch" ? { readback: batch } : {}),
    };
    const manager = new PlaytestSessionLifecycle({ openPage: async () => page });
    const artifact = await buildHtmlArtifact(tmpRoot, "<button id='start'>Start</button>");
    try {
      const opened = await manager.open({ artifact });
      expect(opened).toMatchObject({ snapshot: null, interactiveElements: [control] });
      expect(evaluate).toHaveBeenCalledTimes(3); // Readiness plus the two original reads.
      evaluate.mockClear();

      const acted = await manager.act({ sessionId: opened.sessionId, actions: [] });
      expect(acted).toMatchObject({ snapshot: null, interactiveElements: [control], actionResults: [] });
      expect(acted.hostAudio).toBeUndefined();
      expect(evaluate).toHaveBeenCalledTimes(3);
      evaluate.mockClear();

      const inspected = await manager.inspect({ sessionId: opened.sessionId });
      expect(inspected).toMatchObject({ snapshot: null, interactiveElements: [control] });
      expect(inspected.uiLayoutAudit).toBeUndefined();
      expect(inspected.uiCraftAudit).toBeUndefined();
      expect(inspected.sceneAudit).toBeUndefined();
      expect(evaluate).toHaveBeenCalledTimes(7);
      expect(batch.mock.calls).toEqual(mode === "failed batch" ? [["open"], ["act"], ["inspect"]] : []);
    } finally {
      await manager.closeAll();
    }
  });

  it.each(["throws", "rejects"])("recovers layout and canvas observations when the first inspect snapshot %s", async (failure) => {
    const html = makeInteractiveTestHtml({ withAudio: true }).replace(
      "</body>",
      `<script>
        let reads = 0;
        const readSnapshot = window.__PRESSMAKE__.getSnapshot;
        window.__PRESSMAKE__.getSnapshot = function () {
          if (++reads === 3) {
            const error = new Error("first inspect snapshot unavailable");
            ${failure === "throws" ? "throw error;" : "return Promise.reject(error);"}
          }
          return { ...readSnapshot.call(this), tick: 73 };
        };
      </script></body>`,
    );
    const artifact = await buildHtmlArtifact(tmpRoot, html);
    const manager = new PlaytestSessionManager();
    managers.push(manager);
    const opened = await manager.open({ artifact });
    const acted = await manager.act({ sessionId: opened.sessionId, actions: [{ type: "click", selector: "#btn-start" }] });
    expect(acted.snapshot?.phase).toBe("playing");
    const inspected = await manager.inspect({ sessionId: opened.sessionId });
    expect({
      snapshot: inspected.snapshot,
      phase: inspected.uiLayoutAudit?.phase,
      tick: inspected.uiLayoutAudit?.tick,
      canvasSamples: inspected.uiLayoutAudit?.canvasCredibility?.sampleCount,
    }).toEqual({ snapshot: null, phase: "playing", tick: 73, canvasSamples: 1 });
    expect(inspected.hostAudio?.contextsCreated).toBeGreaterThanOrEqual(1);
    expect(inspected.interactiveElements.map((el) => el.selector)).toContain("#btn-hud-restart");
  });

  it("keeps other browser probes available when the shared snapshot getter throws", async () => {
    const html = makeInteractiveTestHtml({ withAudio: true }).replace(
      "</body>",
      `<script>
        let failedReads = 0;
        window.__PRESSMAKE__.getSnapshot = () => {
          document.getElementById("btn-hud-restart").setAttribute("aria-label", "Read " + ++failedReads);
          throw new Error("snapshot unavailable");
        };
      </script></body>`,
    );
    const artifact = await buildHtmlArtifact(tmpRoot, html);
    const manager = new PlaytestSessionManager();
    managers.push(manager);
    const opened = await manager.open({ artifact });
    expect(opened.snapshot).toBeNull();
    const acted = await manager.act({ sessionId: opened.sessionId, actions: [{ type: "click", selector: "#btn-start" }] });
    expect(acted.actionResults[0]?.ok).toBe(true);
    expect(acted.snapshot).toBeNull();
    expect(acted.hostAudio?.contextsCreated).toBeGreaterThanOrEqual(1);
    const inspected = await manager.inspect({ sessionId: opened.sessionId });
    expect(inspected.snapshot).toBeNull();
    expect(inspected.uiLayoutAudit).toMatchObject({
      probeDetected: true,
      phase: "unknown",
      canvasCredibility: { sampleCount: 0 },
    });
    expect(inspected.uiLayoutAudit?.tick).toBeUndefined();
    expect(inspected.hostAudio?.contextsCreated).toBeGreaterThanOrEqual(1);
    const next = await manager.act({ sessionId: opened.sessionId, actions: [] });
    expect(next.interactiveElements).toEqual(expect.arrayContaining([
      expect.objectContaining({ selector: "#btn-hud-restart", label: "Read 6" }),
    ]));
  });

  it.each(["rejected on abort", "reported recovery on abort", "reported recovery on close"])(
    "skips recovering from a pending batch after the session ends (%s)",
    async (outcome) => {
      const started = gate();
      const closed = gate();
      const candidateClose = vi.fn(async () => { closed.release(); });
      const manualClose = vi.fn(async () => {});
      const candidate = stubPage(candidateClose);
      candidate.readback = async (kind) => {
        if (kind === "open") return { snapshot: null, interactiveElements: [] };
        started.release();
        await closed.ready;
        if (outcome === "rejected on abort") throw new Error("page closed");
        return { snapshot: null, interactiveElements: [], snapshotAuditRecovery: { hasSceneProbe: true } };
      };
      const pages = [stubPage(manualClose), candidate];
      const manager = new PlaytestSessionLifecycle({ openPage: async () => pages.shift()! });
      const artifact = await buildHtmlArtifact(tmpRoot, "<button>Start</button>");
      try {
        const manual = await manager.open({ artifact });
        const opened = await manager.open({ artifact });
        const cancel = new AbortController();
        const inspected = manager.inspect({ sessionId: opened.sessionId, signal: cancel.signal });
        await started.ready;
        if (outcome === "reported recovery on close") {
          await manager.close(opened.sessionId);
          await expect(inspected).resolves.toMatchObject({ sessionId: opened.sessionId, snapshot: null });
        } else {
          const rejected = expect(inspected).rejects.toMatchObject({ name: "AbortError" });
          cancel.abort();
          await rejected;
        }
        expect(candidate.evaluate).toHaveBeenCalledTimes(1); // Open readiness only.
        expect(candidateClose).toHaveBeenCalledTimes(1);
        expect(manualClose).not.toHaveBeenCalled();
        expect(manager.listSessionIds()).toEqual([manual.sessionId]);
        expect((await manager.inspect({ sessionId: manual.sessionId })).sessionId).toBe(manual.sessionId);
      } finally {
        await manager.closeAll();
      }
    },
  );

  it("returns debugSupported: false safely when __PRESSMAKE__.debug is absent and blocks outbound egress", async () => {
    const artifact = await buildHtmlArtifact(
      path.join(tmpRoot, "game-nodebug"),
      makeInteractiveTestHtml({ exposeDebug: false, externalLeak: true }),
    );
    const manager = new PlaytestSessionManager();
    managers.push(manager);

    const opened = await manager.open({ artifact, viewport: "desktop" });
    expect(opened.consoleErrors.some((e) => /Blocked external|Content Security Policy|Refused to/i.test(e))).toBe(true);

    const actRes = await manager.act({
      sessionId: opened.sessionId,
      actions: [
        { type: "debug", command: "warp", level: 3 },
        { type: "click", x: 0.04, y: 0.05 },
      ],
    });
    expect(actRes.failedStep).toMatchObject({ index: 0, type: "debug", error: expect.any(String) });
    expect(actRes.actionResults[0]).toMatchObject({
      index: 0,
      type: "debug",
      ok: false,
      debugSupported: false,
    });
    expect(actRes.actionResults[1]?.ok).toBe(true);
  }, 30_000);

  it("reports source, network and GPU faults on a rotated inspection without losing the key frame", async () => {
    const artifact = await buildHtmlArtifact(tmpRoot, makeInteractiveTestHtml().replace("</body>", `<script>
      console.error("WebGPU uncapturederror: binding buffer size exceeds limit");
      console.error("Shader compile error in fragment stage");
      document.querySelector("canvas").dispatchEvent(new Event("webglcontextlost"));
      fetch("/missing.png");
      setTimeout(() => { throw new Error("broken handler"); }, 1);
    </script></body>`));
    const manager = new PlaytestSessionManager();
    managers.push(manager);
    const opened = await manager.open({ artifact, viewport: "mobile-landscape" });
    expect(opened.firstError).toMatchObject({ kind: "webgpu-limit", viewport: "mobile-landscape" });
    const inspected = await manager.inspect({ sessionId: opened.sessionId });
    expect(inspected.frameMetadata?.[0]).toMatchObject({ sourceWidth: 844, sourceHeight: 390, dpr: 1 });
    expect(inspected.diagnostics?.map(d => d.kind)).toEqual(expect.arrayContaining([
      "webgpu-limit", "shader", "webgl-context", "javascript", "asset-http",
    ]));
    expect(inspected.pageErrors.join(" ")).toContain("broken handler");
  }, 30_000);

  it("aborts a pending debug hook and releases its Chromium and HTTP session", async () => {
    const artifact = await buildHtmlArtifact(path.join(tmpRoot, "pending-debug"), makeInteractiveTestHtml().replace(
      "</body>",
      '<script>window.__PRESSMAKE__.debug = { step: () => new Promise(() => {}) };</script></body>',
    ));
    const closed = vi.fn();
    const manager = new PlaytestSessionManager({ maxSessions: 1, onSessionClosed: closed });
    managers.push(manager);
    const opened = await manager.open({ artifact });
    const cancel = new AbortController();
    const action = manager.act({
      sessionId: opened.sessionId,
      actions: [{ type: "debug", command: "step" }],
      signal: cancel.signal,
    });
    const cancelled = expect(action).rejects.toMatchObject({ name: "AbortError" });
    await new Promise(resolve => setTimeout(resolve, 100));
    await expect(manager.open({ artifact })).rejects.toThrow(/currently busy/);
    cancel.abort();
    await cancelled;
    expect(manager.listSessionIds()).toEqual([]);
    expect(closed).toHaveBeenCalledExactlyOnceWith(opened.sessionId);
    await expect(fetch(opened.url)).rejects.toThrow();
  });

  it("joins a reentrant page close during abort and retires the ID before notifying the host", async () => {
    const artifact = await buildHtmlArtifact(path.join(tmpRoot, "reentrant-close"), makeInteractiveTestHtml({}));
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let insidePage: ReturnType<PlaytestSessionLifecycle["close"]> | undefined;
    let insideCallback: ReturnType<PlaytestSessionLifecycle["close"]> | undefined;
    let calls = 0;
    const closed = vi.fn((id: string) => { insideCallback = manager.close(id); });
    const manager = new PlaytestSessionLifecycle({
      onSessionClosed: closed,
      openPage: async () => stubPage(async () => {
        if (++calls !== 1) return;
        insidePage = manager.close(sessionId);
        entered();
        await gate;
      }),
    });
    managers.push(manager);
    const { sessionId } = await manager.open({ artifact, signal: controller.signal });
    controller.abort();
    const explicit = manager.close(sessionId);
    try {
      await started;
      expect(manager.listSessionIds()).toEqual([]);
      expect(calls).toBe(1);
      expect(closed).not.toHaveBeenCalled();
    } finally {
      release();
    }
    const result = { sessionId, closed: true };
    await expect(Promise.all([explicit, insidePage])).resolves.toEqual([result, result]);
    expect(closed).toHaveBeenCalledExactlyOnceWith(sessionId);
    await expect(insideCallback).resolves.toEqual({ sessionId, closed: false });
  });

  it("reuses a closing slot without evicting an older live session and allows cancelling the wait", async () => {
    const artifact = await buildHtmlArtifact(path.join(tmpRoot, "closing-slot"), makeInteractiveTestHtml({}));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let pages = 0;
    const closed = vi.fn();
    const manager = new PlaytestSessionLifecycle({
      maxSessions: 2,
      onSessionClosed: closed,
      async openPage() {
        const held = ++pages === 2;
        return stubPage(async () => { if (held) await gate; });
      },
    });
    managers.push(manager);
    const manual = await manager.open({ artifact });
    const old = await manager.open({ artifact });
    const closing = manager.close(old.sessionId);
    try {
      const controller = new AbortController();
      const waiting = manager.open({ artifact, signal: controller.signal });
      await expect(manager.inspect({ sessionId: old.sessionId })).rejects.toThrow(/closed/);
      controller.abort();
      await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
      expect(manager.listSessionIds()).toEqual([manual.sessionId]);
      expect(pages).toBe(2);
      const replacement = manager.open({ artifact });
      await expect(manager.inspect({ sessionId: old.sessionId })).rejects.toThrow(/closed/);
      release();
      const next = await replacement;
      await closing;
      expect(manager.listSessionIds()).toEqual([manual.sessionId, next.sessionId]);
      expect(closed).toHaveBeenCalledExactlyOnceWith(old.sessionId);
    } finally {
      release();
    }
  });

  describe("open queue", () => {
    it("removes cancelled waiters without bypassing a failing opener or a queued closeAll", async ({ signal }) => {
      const artifact = await buildHtmlArtifact(tmpRoot, makeInteractiveTestHtml());
      const entered = gate();
      const blocked = gate(signal);
      const order: string[] = [];
      const manager = new PlaytestSessionLifecycle({
        async openPage({ url }) {
          const seed = new URL(url).searchParams.get("seed");
          order.push(`open ${seed}`);
          if (seed === "1") {
            entered.release();
            await blocked.ready;
            throw new Error("page refused");
          }
          return stubPage(async () => { order.push(`close ${seed}`); });
        },
      });
      managers.push(manager);
      const first = manager.open({ artifact, seed: 1 });
      await entered.ready;
      const front = new AbortController();
      const back = new AbortController();
      const second = manager.open({ artifact, seed: 2, signal: front.signal });
      const third = manager.open({ artifact, seed: 3 });
      const closing = manager.closeAll();
      const fourth = manager.open({ artifact, seed: 4, signal: back.signal });
      const fifth = manager.open({ artifact, seed: 5 });
      const all = Promise.allSettled([first, second, third, closing, fourth, fifth]);
      try {
        back.abort();
        front.abort();
        await expect(fourth).rejects.toMatchObject({ name: "AbortError" });
        await expect(second).rejects.toMatchObject({ name: "AbortError" });
        expect(order).toEqual(["open 1"]);
      } finally {
        blocked.release();
      }
      await all;
      await expect(first).rejects.toThrow("page refused");
      await third;
      await closing;
      expect(manager.listSessionIds()).toEqual([(await fifth).sessionId]);
      expect(order).toEqual(["open 1", "open 3", "close 3", "open 5"]);
    });

    it.for([false, true])("uses the first retired ID even if it started closing later (reverse %s)", async (reverse, { signal }) => {
      const artifact = await buildHtmlArtifact(tmpRoot, makeInteractiveTestHtml());
      const release = [gate(signal), gate(signal)];
      let pages = 0;
      const manager = new PlaytestSessionLifecycle({
        async openPage() {
          const blocked = release[pages++];
          return stubPage(async () => { await blocked?.ready; });
        },
      });
      managers.push(manager);
      const a = await manager.open({ artifact });
      const b = await manager.open({ artifact });
      const closingA = manager.close(a.sessionId);
      const next = manager.open({ artifact, seed: 3 });
      const skip = new AbortController();
      const cancelled = manager.open({ artifact, seed: 4, signal: skip.signal });
      const last = manager.open({ artifact, seed: 5 });
      try {
        // The first opener is waiting on a full table before B begins closing.
        await manager.inspect({ sessionId: b.sessionId });
        skip.abort();
        await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
        const closingB = manager.close(b.sessionId);
        expect(pages).toBe(2);
        release[reverse ? 1 : 0]!.release();
        const third = await next;
        expect(third.url).toContain("seed=3");
        expect(pages).toBe(3);
        expect(manager.listSessionIds()).toEqual([third.sessionId]);
        release[reverse ? 0 : 1]!.release();
        const fifth = await last;
        await Promise.all([closingA, closingB]);
        expect(fifth.url).toContain("seed=5");
        expect(manager.listSessionIds()).toEqual([third.sessionId, fifth.sessionId]);
        expect(pages).toBe(4);
      } finally {
        for (const g of release) g.release();
      }
    });

    it.for(["LRU", "TTL"])("cancels a request during its own %s close while close and closeAll still join it", async (cause, { signal }) => {
      const artifact = await buildHtmlArtifact(tmpRoot, makeInteractiveTestHtml());
      const started = gate();
      const blocked = gate(signal);
      const controller = new AbortController();
      const events: string[] = [];
      let pages = 0;
      let now = 0;
      const manager = new PlaytestSessionLifecycle({
        maxSessions: 1,
        now: () => now,
        async openPage() {
          pages++;
          return stubPage(async () => {
            started.release();
            await blocked.ready;
            throw new Error("page close failed");
          });
        },
        onSessionClosed() { events.push("retired"); },
      });
      managers.push(manager);
      const old = await manager.open({ artifact });
      if (cause === "TTL") now += DEFAULT_PLAY_SESSION_IDLE_TTL_MS;
      const opening = manager.open({ artifact, signal: controller.signal });
      await started.ready;
      const close = manager.close(old.sessionId).then(() => events.push("close"));
      const all = manager.closeAll().then(() => events.push("all"));
      try {
        controller.abort();
        await expect(opening).rejects.toMatchObject({ name: "AbortError" });
        await expect(manager.inspect({ sessionId: old.sessionId })).rejects.toThrow(/closed/);
        expect(events).toEqual([]);
        expect(pages).toBe(1);
      } finally {
        blocked.release();
      }
      await Promise.all([close, all]);
      expect(events).toEqual(["retired", "close", "all"]);
      const next = await manager.open({ artifact });
      expect(manager.listSessionIds()).toEqual([next.sessionId]);
    });

    it("wakes a successor when retirement aborts the first waiter and the notification throws", async ({ signal }) => {
      const artifact = await buildHtmlArtifact(tmpRoot, makeInteractiveTestHtml());
      const blocked = gate(signal);
      const controller = new AbortController();
      let pages = 0;
      const manager = new PlaytestSessionLifecycle({
        maxSessions: 1,
        async openPage() {
          pages++;
          return stubPage(() => blocked.ready);
        },
        onSessionClosed() {
          if (controller.signal.aborted) return;
          controller.abort();
          throw new Error("notification failed");
        },
      });
      managers.push(manager);
      const old = await manager.open({ artifact });
      const closing = manager.close(old.sessionId);
      const opening = manager.open({ artifact, signal: controller.signal });
      const successor = manager.open({ artifact });
      await expect(manager.inspect({ sessionId: old.sessionId })).rejects.toThrow(/closed/);
      blocked.release();
      await expect(closing).rejects.toThrow("notification failed");
      await expect(opening).rejects.toMatchObject({ name: "AbortError" });
      const next = await successor;
      expect(manager.listSessionIds()).toEqual([next.sessionId]);
      expect(pages).toBe(2);
    });
  });

  it("enforces maxSessions LRU eviction, idle TTL pruning, and AbortSignal closeAll cleanup", async () => {
    const artifact = await buildHtmlArtifact(
      path.join(tmpRoot, "game-limits"),
      makeInteractiveTestHtml({ exposeDebug: true }),
    );
    let nowMs = 1_000_000;
    const closedEvents: string[] = [];
    const controller = new AbortController();
    const manager = new PlaytestSessionManager({
      maxSessions: 2,
      idleTtlMs: 5_000,
      now: () => nowMs,
      signal: controller.signal,
      onSessionClosed: (id) => closedEvents.push(id),
    });
    managers.push(manager);

    const s1 = await manager.open({ artifact });
    nowMs += 100;
    const s2 = await manager.open({ artifact });
    nowMs += 100;
    // Touch s1 so s2 becomes oldest idle
    await manager.act({ sessionId: s1.sessionId, actions: [{ type: "wait", ms: 20 }] });
    nowMs += 100;

    // Opening s3 should evict s2 (oldest idle)
    const s3 = await manager.open({ artifact });
    expect(closedEvents).toContain(s2.sessionId);
    expect(manager.listSessionIds()).toEqual([s1.sessionId, s3.sessionId]);

    // Advance past idleTtlMs for s1 & s3 -> pruneIdleSessions closes both
    nowMs += 6_000;
    const pruned = await manager.pruneIdleSessions();
    expect(pruned.sort()).toEqual([s1.sessionId, s3.sessionId].sort());
    expect(manager.listSessionIds()).toEqual([]);

    // Re-open and abort manager signal -> automatic closeAll
    const s4 = await manager.open({ artifact });
    expect(manager.listSessionIds()).toEqual([s4.sessionId]);
    controller.abort();
    await vi.waitFor(() => {
      expect(manager.listSessionIds()).toEqual([]);
    });
  }, 45_000);

  it("supports native mobile touch open + touch drag and inspects 3D sceneAudit when __PRESSMAKE_SCENE_PROBE__ is present", async () => {
    const mobileHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <style>
    html, body { margin: 0; padding: 0; overflow: hidden; background: #102030; }
    canvas { display: block; width: 100vw; height: 100vh; touch-action: none; }
    #btn-start { position: fixed; left: 20px; top: 20px; min-width: 56px; min-height: 44px; z-index: 10; }
  </style>
</head>
<body>
  <canvas id="gl" width="390" height="844"></canvas>
  <button id="btn-start">Play</button>
  <script>
    const canvas = document.getElementById("gl");
    const gl = canvas.getContext("webgl2");
    if (gl) {
      const vs = gl.createShader(gl.VERTEX_SHADER);
      gl.shaderSource(vs, "#version 300 es\\nin vec2 p; void main(){ gl_Position = vec4(p,0.0,1.0); }");
      gl.compileShader(vs);
      const fs = gl.createShader(gl.FRAGMENT_SHADER);
      gl.shaderSource(fs, "#version 300 es\\nprecision mediump float; out vec4 o; void main(){ o = vec4(0.2,0.7,0.9,1.0); }");
      gl.compileShader(fs);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5,-0.5, 0.5,-0.5, 0.0,0.5]), gl.STATIC_DRAW);
      gl.useProgram(prog);
      const loc = gl.getAttribLocation(prog, "p");
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.clearColor(0.08, 0.14, 0.24, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    const state = { phase: "menu", tick: 0, touchMoves: 0, touchedStart: false };
    const btn = document.getElementById("btn-start");
    btn.addEventListener("touchstart", () => { state.touchedStart = true; });
    btn.addEventListener("click", () => { state.phase = "playing"; btn.hidden = true; });
    canvas.addEventListener("touchmove", () => { state.touchMoves += 1; });

    const mesh = {
      type: "Mesh",
      isMesh: true,
      name: "HeroShip",
      visible: true,
      castShadow: true,
      receiveShadow: true,
      geometry: { type: "BoxGeometry", attributes: { position: { count: 24 } } },
      material: { type: "MeshStandardMaterial", isMeshStandardMaterial: true },
      children: [],
      parent: null,
    };
    const scene = { type: "Scene", visible: true, children: [mesh], parent: null };
    mesh.parent = scene;
    window.__PRESSMAKE_SCENE_PROBE__ = {
      scene,
      camera: { type: "PerspectiveCamera", isCamera: true, position: { x: 0, y: 2, z: 6 }, projectionMatrix: { elements: [1,0,0,0, 0,1,0,0, 0,0,-1,-1, 0,0,-0.2,0] }, matrixWorldInverse: { elements: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,-6,1] } },
      renderer: { domElement: canvas, shadowMap: { enabled: true }, getContext: () => gl },
    };
    window.__PRESSMAKE__ = {
      schemaVersion: 1,
      getSnapshot() {
        return {
          schemaVersion: 1,
          phase: state.phase,
          sceneId: "gl-stage",
          tick: state.tick,
          seed: 1,
          metrics: { touchMoves: state.touchMoves, touchedStart: state.touchedStart },
          recentEvents: [],
          objects: [],
        };
      },
    };
  </script>
</body>
</html>`;
    const artifact = await buildHtmlArtifact(path.join(tmpRoot, "game-mobile-gl"), mobileHtml);
    const manager = new PlaytestSessionManager();
    managers.push(manager);

    const opened = await manager.open({ artifact, viewport: "mobile", requiresWebGL: true });
    expect(opened.viewport).toBe("mobile");

    const acted = await manager.act({
      sessionId: opened.sessionId,
      actions: [
        { type: "click", selector: "#btn-start" },
        { type: "drag", fromX: 0.3, fromY: 0.7, toX: 0.7, toY: 0.4, steps: 5 },
      ],
    });
    expect(acted.actionResults.every((r) => r.ok)).toBe(true);
    expect(acted.snapshot?.phase).toBe("playing");
    expect(acted.snapshot?.metrics.touchedStart).toBe(true);
    expect(Number(acted.snapshot?.metrics.touchMoves)).toBeGreaterThanOrEqual(1);

    const inspected = await manager.inspect({ sessionId: opened.sessionId });
    expect(inspected.uiLayoutAudit?.probeDetected).toBe(true);
    expect(inspected.sceneAudit?.probeDetected).toBe(true);
    expect(inspected.sceneAudit?.viewportId).toBe("mobile");
    expect(inspected.sceneAudit?.visibleShadowCasterCount).toBe(1);
  }, 30_000);
});
