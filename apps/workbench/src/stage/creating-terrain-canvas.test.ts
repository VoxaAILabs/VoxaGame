import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveStageProgressSnapshot } from "@pressmake/protocol";
import { setActiveWorkbenchLocale } from "../i18n/runtime-locale.js";
import {
  TERRAIN_STAGE_BG,
  TERRAIN_STATIC_PHASE_SEC,
  createCreatingTerrainCanvasController,
  drawParametricTerrainRelief,
  resolveCreatingStageState,
} from "./creating-terrain-canvas.js";

const CJK_RE = /[\u4e00-\u9fff]/;

interface MockCanvasContext {
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  fillRect: ReturnType<typeof vi.fn>;
  beginPath: ReturnType<typeof vi.fn>;
  moveTo: ReturnType<typeof vi.fn>;
  lineTo: ReturnType<typeof vi.fn>;
  closePath: ReturnType<typeof vi.fn>;
  fill: ReturnType<typeof vi.fn>;
  stroke: ReturnType<typeof vi.fn>;
  arc: ReturnType<typeof vi.fn>;
  ellipse: ReturnType<typeof vi.fn>;
  setTransform: ReturnType<typeof vi.fn>;
  strokeAlphas: number[];
  strokeWidths: number[];
}

function createMockCanvas(width = 960, height = 600) {
  const strokeAlphas: number[] = [];
  const strokeWidths: number[] = [];
  const ctx: MockCanvasContext = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(() => {
      const m = /rgba\(\s*244\s*,\s*246\s*,\s*252\s*,\s*([0-9.]+)\s*\)/.exec(ctx.strokeStyle);
      if (m) {
        strokeAlphas.push(Number(m[1]));
        strokeWidths.push(ctx.lineWidth);
      }
    }),
    arc: vi.fn(),
    ellipse: vi.fn(),
    setTransform: vi.fn(),
    strokeAlphas,
    strokeWidths,
  };

  const canvas = {
    width: 0,
    height: 0,
    getBoundingClientRect: () => ({
      width,
      height,
      top: 0,
      left: 0,
      right: width,
      bottom: height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
    getContext: (kind: string) => (kind === "2d" ? (ctx as unknown as CanvasRenderingContext2D) : null),
  } as unknown as HTMLCanvasElement;

  return { canvas, ctx };
}

function makeDeepProgress(overrides: Partial<LiveStageProgressSnapshot> = {}): LiveStageProgressSnapshot {
  return {
    jobId: "job-1",
    depthMode: "deep-aaa",
    activeStage: "asset-production",
    waitingFor: "assets",
    hasOwner: true,
    paused: false,
    resumable: true,
    terminal: false,
    bestRevision: 0,
    elapsedMs: 12_000,
    estimatedCostUsd: 0.12,
    heartbeatAtIso: new Date().toISOString(),
    stageReceipts: [],
    activeAssetJobs: [],
    unmetRequirements: [],
    ...overrides,
  };
}

describe("creating-terrain-canvas", () => {
  afterEach(() => {
    setActiveWorkbenchLocale("zh-CN");
  });

  it("manages rAF and ResizeObserver lifecycle cleanly with zero leaks on stop, auto-stop, and dispose", () => {
    const { canvas, ctx } = createMockCanvas(1024, 640);
    const frameCallbacks = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const requestFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      frameCallbacks.set(id, cb);
      return id;
    });
    const cancelFrame = vi.fn((id: number) => {
      frameCallbacks.delete(id);
    });
    const observe = vi.fn();
    const disconnect = vi.fn();
    const createResizeObserver = vi.fn(
      () => ({ observe, disconnect, unobserve: vi.fn() }) as unknown as ResizeObserver,
    );

    let hidden = false;
    const controller = createCreatingTerrainCanvasController(canvas, {
      shouldAutoStop: () => hidden,
      getDevicePixelRatio: () => 2,
      matchMedia: () =>
        ({
          matches: false,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
      requestFrame,
      cancelFrame,
      createResizeObserver,
    });

    // Start attaches observer + Retina buffer + initial render + 1 rAF
    controller.setStep(1);
    controller.start();
    expect(controller.isRunning()).toBe(true);
    expect(canvas.width).toBe(2048);
    expect(canvas.height).toBe(1280);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(requestFrame).toHaveBeenCalledTimes(1);

    // Calling start() again while active is idempotent
    controller.start();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(requestFrame).toHaveBeenCalledTimes(1);

    // Step one rAF tick
    const cb1 = [...frameCallbacks.values()][0]!;
    frameCallbacks.clear();
    cb1(1600);
    expect(requestFrame).toHaveBeenCalledTimes(2);
    expect(ctx.stroke).toHaveBeenCalled();

    // Stop immediately cancels rAF and disconnects ResizeObserver
    controller.stop();
    expect(controller.isRunning()).toBe(false);
    expect(cancelFrame).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(frameCallbacks.size).toBe(0);

    // Restart and verify shouldAutoStop terminates cleanly when banner is hidden
    controller.start();
    expect(controller.isRunning()).toBe(true);
    hidden = true;
    const cb2 = [...frameCallbacks.values()][0]!;
    frameCallbacks.clear();
    cb2(1616);
    expect(controller.isRunning()).toBe(false);
    expect(disconnect).toHaveBeenCalledTimes(2);

    // Dispose permanently prevents restart
    hidden = false;
    controller.dispose();
    controller.start();
    expect(controller.isRunning()).toBe(false);
  });

  it("renders a single static frame with zero rAF scheduling under prefers-reduced-motion: reduce", () => {
    const { canvas, ctx } = createMockCanvas(960, 580);
    const requestFrame = vi.fn(() => 1);
    const cancelFrame = vi.fn();
    const listeners: Array<() => void> = [];
    const mql = {
      matches: true,
      addEventListener: vi.fn((_ev: string, fn: () => void) => {
        listeners.push(fn);
      }),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList;

    const controller = createCreatingTerrainCanvasController(canvas, {
      getDevicePixelRatio: () => 2,
      matchMedia: () => mql,
      requestFrame,
      cancelFrame,
      createResizeObserver: () =>
        ({ observe: vi.fn(), disconnect: vi.fn(), unobserve: vi.fn() }) as unknown as ResizeObserver,
    });

    controller.setStep(2);
    controller.start();
    expect(controller.isReducedMotion()).toBe(true);
    expect(controller.isRunning()).toBe(false);
    expect(requestFrame).not.toHaveBeenCalled();
    expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 960, 580);
    expect(ctx.stroke).toHaveBeenCalled();

    // Changing step in reduced-motion redraws statically without scheduling rAF
    const strokeCountBefore = ctx.stroke.mock.calls.length;
    controller.setStep(3);
    expect(ctx.stroke.mock.calls.length).toBeGreaterThan(strokeCountBefore);
    expect(requestFrame).not.toHaveBeenCalled();

    // Dynamic toggle off reduced-motion resumes rAF; toggling back on cancels rAF
    (mql as { matches: boolean }).matches = false;
    for (const fn of listeners) fn();
    expect(requestFrame).toHaveBeenCalledTimes(1);

    (mql as { matches: boolean }).matches = true;
    for (const fn of listeners) fn();
    expect(cancelFrame).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("renders flat #0a0b0e background, crisp luminous ridges, optical scan on step 4, and zero pins", () => {
    const { ctx: ctxStep2 } = createMockCanvas(960, 600);
    drawParametricTerrainRelief(
      ctxStep2 as unknown as CanvasRenderingContext2D,
      TERRAIN_STATIC_PHASE_SEC,
      960,
      600,
      1,
    );

    // Flat studio dark fill (0% banding) + occlusion skirts + ridges + 0 pin circles
    expect(ctxStep2.fillRect).toHaveBeenCalledWith(0, 0, 960, 600);
    expect(ctxStep2.arc).not.toHaveBeenCalled();
    expect(ctxStep2.ellipse).not.toHaveBeenCalled();
    expect(ctxStep2.strokeAlphas.length).toBeGreaterThan(400);
    expect(Math.max(...ctxStep2.strokeAlphas)).toBeGreaterThan(0.65);

    // Dot grid keeps a 24px quiet margin around all four corners
    const dotCalls = ctxStep2.fillRect.mock.calls.filter(
      (args) => args[2] === 1 && args[3] === 1,
    ) as Array<[number, number, number, number]>;
    expect(dotCalls.length).toBeGreaterThan(100);
    for (const [x, y] of dotCalls) {
      expect(x).toBeGreaterThanOrEqual(24);
      expect(x).toBeLessThanOrEqual(960 - 24);
      expect(y).toBeGreaterThanOrEqual(24);
      expect(y).toBeLessThanOrEqual(600 - 24);
    }

    // Step 4 (st >= 2.7) applies luminous optical scan boost across ridges
    const { ctx: ctxStep4 } = createMockCanvas(960, 600);
    drawParametricTerrainRelief(
      ctxStep4 as unknown as CanvasRenderingContext2D,
      TERRAIN_STATIC_PHASE_SEC,
      960,
      600,
      3,
    );
    expect(ctxStep4.arc).not.toHaveBeenCalled();
    expect(Math.max(...ctxStep4.strokeWidths)).toBeGreaterThan(Math.max(...ctxStep2.strokeWidths));
  });

  it.each(["zh-CN", "en-US"] as const)("starts at step one without events in %s", (locale) => {
    setActiveWorkbenchLocale(locale);
    for (const activeTurnPhase of ["Thinking and editing code", "Editing code", "Build", "Making 3D assets"]) {
      const view = resolveCreatingStageState({ engineId: "phaser-2d", activeTurnPhase, liveTimeline: [] });
      expect(view.stepIndex).toBe(0);
      expect(view.steps.some(step => step.state === "done")).toBe(false);
      expect(view.hudStepText).toContain("01 / 04");
      if (locale === "zh-CN") {
        for (const label of [view.hudDomain, view.hudStepText, view.stateShort, view.tickerTag]) {
          expect(label).toMatch(CJK_RE);
        }
      } else {
        expect(view.stateShort).toBe("Understanding your idea");
      }
    }
  });

  it("keeps completed work across thinking pulses and skips failed or unobserved assets", () => {
    const thinking = { id: "thinking", kind: "thinking", label: "Thinking", startedAtMs: 3, status: "running" } as const;
    const build = { id: "build", kind: "build", label: "Build", startedAtMs: 2, status: "done" } as const;
    const asset = { id: "asset", kind: "asset", label: "Image", startedAtMs: 1, status: "done" } as const;
    const deep = makeDeepProgress({ activeStage: "visual-critic", waitingFor: "review" });
    expect(resolveCreatingStageState({ liveTimeline: [asset, build, thinking], deepStageProgress: deep })
      .steps.map(s => s.state)).toEqual(["done", "done", "done", "active"]);
    expect(resolveCreatingStageState({ liveTimeline: [{ ...asset, status: "error" }, build, thinking] })
      .steps.map(s => s.state)).toEqual(["done", "pending", "active", "pending"]);
    const playtest = { ...build, id: "test", kind: "playtest", label: "Check", startedAtMs: 3 } as const;
    expect(resolveCreatingStageState({ liveTimeline: [asset, build, playtest, thinking] })
      .steps.map(s => s.state)).toEqual(["done", "done", "done", "active"]);
    const receipt = { stage: "asset-production", status: "completed", assignedProviderId: "provider",
      assignedModelId: "model", wallTimeMs: 100, updatedAtIso: new Date().toISOString() } as const;
    expect(resolveCreatingStageState({ liveTimeline: [thinking], deepStageProgress: {
      ...deep, stageReceipts: [receipt], activeStage: "targeted-refinement", waitingFor: "refinement",
    } }).steps.map(s => s.state)).toEqual(["done", "done", "active", "pending"]);
  });

  it("keeps the last substantive activity across thinking pulses and prioritizes active work", () => {
    setActiveWorkbenchLocale("en-US");
    const thinking = { id: "think", label: "Thinking", kind: "thinking", status: "running", startedAtMs: 0 } as const;
    const work = resolveCreatingStageState({
      liveTimeline: [
        { id: "build", label: "Write file", kind: "tool", status: "done", startedAtMs: 0 }, thinking,
      ],
    });
    expect(work.tickerTag).toBe("BUILD");
    expect(work.steps[1]?.state).toBe("pending");
    expect(work.hudStepText).not.toContain("v1");
    const assets = resolveCreatingStageState({
      liveTimeline: [thinking],
      deepStageProgress: makeDeepProgress({
        activeStage: "bootstrap-playable", waitingFor: "entry",
        activeAssetJobs: [{ jobId: "1", slotId: "sky", label: "Sky", status: "running", track: "zero-blender" }],
      }),
    });
    expect(assets.tickerTag).toBe("ASSET");
  });

  it("does not project file names, diagnostic JSON or casual playtest language as a running check", () => {
    const input = {
      liveTimeline: [{
        id: "tool-1", kind: "tool", status: "done", startedAtMs: 0, label: "读取文件",
        target: "/tmp/src/checkpoint.ts", summary: JSON.stringify({ candidateSourceDigest: "d".repeat(64), playtest: true }),
      }] as const,
      liveStatusMessage: "正在检查 /tmp/test.json",
      deepStageProgress: makeDeepProgress({ activeStage: "bootstrap-playable", waitingFor: "entry" }),
    };
    for (const locale of ["zh-CN", "en-US"] as const) {
      setActiveWorkbenchLocale(locale);
      const view = resolveCreatingStageState(input);
      expect(view.stepIndex).toBe(0);
      expect(view.tickerText).not.toMatch(/tmp|checkpoint|json|candidateSourceDigest|dddd/);
      const testing = resolveCreatingStageState({ ...input, deepStageProgress: {
        ...input.deepStageProgress, previewActivity: { testing: true },
      } });
      expect(testing.stateShort).toMatch(/正在自动试玩|Running playtest/);
      const missing = resolveCreatingStageState({ ...input, deepStageProgress: {
        ...input.deepStageProgress, previewActivity: { testing: false, checkpointCandidateId: null },
      } });
      expect(missing.stateShort).toMatch(/暂不可用|unavailable/);
    }
  });

  it("maps real creation progress across steps 0..3 for 3D & 2D projects with 0 CJK leaks in en-US", () => {
    setActiveWorkbenchLocale("en-US");
    // Step 0: Plan / initial phase
    const s0 = resolveCreatingStageState({
      engineId: "three-3d",
      activeTurnPhase: "准备更新",
    });
    expect(s0.stepIndex).toBe(0);
    expect(s0.hudDomain).toBe("WORLD TOPOLOGY");
    expect(s0.hudStepText).toBe("STEP 01 / 04");
    expect(s0.tickerTag).toBe("PLAN");
    expect(s0.steps.map((s) => s.state)).toEqual(["active", "pending", "pending", "pending"]);

    // Step 1: Asset production with live Blender job
    const s1 = resolveCreatingStageState({
      engineId: "three-3d",
      deepStageProgress: makeDeepProgress({
        activeStage: "asset-production",
        waitingFor: "assets",
        activeAssetJobs: [
          {
            jobId: "asset-job-1",
            slotId: "hero-sports-car-lod0",
            track: "blender-managed",
            label: "主角跑车",
            status: "running",
          },
        ],
      }),
    });
    expect(s1.stepIndex).toBe(1);
    expect(s1.hudStepText).toBe("STEP 02 / 04");
    expect(s1.tickerTag).toBe("ASSET");
    expect(s1.tickerText).toContain("Blender");
    expect(s1.steps.map((s) => s.state)).toEqual(["done", "active", "pending", "pending"]);

    // Step 2: 2D project building gameplay
    const s2 = resolveCreatingStageState({
      engineId: "phaser-2d",
      liveTimeline: [{ id: "build", kind: "build", label: "Build", status: "running", startedAtMs: 1 }],
    });
    expect(s2.stepIndex).toBe(2);
    expect(s2.hudDomain).toBe("STAGE CANVAS");
    expect(s2.hudStepText).toBe("STEP 03 / 04");
    expect(s2.tickerTag).toBe("BUILD");
    expect(s2.steps.map((s) => s.state)).toEqual(["done", "pending", "active", "pending"]);

    // Step 3: Automated playtest / visual critic
    const s3 = resolveCreatingStageState({
      engineId: "three-3d",
      deepStageProgress: makeDeepProgress({
        activeStage: "visual-critic",
        waitingFor: "review",
      }),
    });
    expect(s3.stepIndex).toBe(3);
    expect(s3.hudStepText).toBe("STEP 04 / 04");
    expect(s3.tickerTag).toBe("PLAYTEST");
    expect(s3.steps.map((s) => s.state)).toEqual(["done", "pending", "pending", "active"]);

    // en-US mode guarantees 0 CJK leaks even when backend sends Chinese tool/status text
    setActiveWorkbenchLocale("en-US");
    const enCases = [
      resolveCreatingStageState({
        engineId: "three-3d",
        activeTurnPhase: "准备更新",
        liveTimeline: [
          { id: "1", kind: "thinking", label: "深度思考（已推演 1.2k 字）", status: "running", startedAtMs: 0 },
        ],
      }),
      resolveCreatingStageState({
        engineId: "three-3d",
        deepStageProgress: makeDeepProgress({
          activeStage: "asset-production",
          waitingFor: "assets",
          activeAssetJobs: [
            { jobId: "asset-job-2", slotId: "hero-sports-car-lod0", track: "blender-managed", label: "主角跑车", status: "running" },
          ],
        }),
      }),
      resolveCreatingStageState({
        engineId: "phaser-2d",
        activeTurnPhase: "打包游戏",
        liveStatusMessage: "正在构建可玩草稿…",
        liveTimeline: [
          { id: "2", kind: "tool", label: "修改代码", target: "src/game.ts", status: "running", startedAtMs: 0 },
        ],
      }),
      resolveCreatingStageState({
        engineId: "three-3d",
        activeTurnPhase: "自动试玩检查",
        liveTimeline: [
          { id: "3", kind: "playtest", label: "双视口自动试玩验收", status: "running", startedAtMs: 0 },
        ],
      }),
    ];

    expect(enCases[0]!.steps.map((s) => s.label)).toEqual(["Plan", "Assets", "Build", "Playtest"]);
    for (const c of enCases) {
      for (const value of [c.hudDomain, c.hudStepText, c.stateShort, c.tickerTag, c.tickerText, ...c.steps.map((s) => s.label)]) {
        expect(value.length).toBeGreaterThan(0);
        expect(CJK_RE.test(value), `CJK leaked into en-US creating stage: "${value}"`).toBe(false);
      }
    }
  });

  it("removes all CSS radial-gradient banding and legacy spinner markup from blank creating stage", () => {
    const workbenchSrcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
    const css = fs.readFileSync(path.join(workbenchSrcDir, "styles", "blank-stage-craft.css"), "utf8");
    const html = fs.readFileSync(path.join(workbenchSrcDir, "partials", "stage-pane.html"), "utf8");

    expect(css).not.toMatch(/radial-gradient/i);
    expect(css).toContain(TERRAIN_STAGE_BG);
    expect(css).not.toContain("blank-creating-ring");
    expect(css).not.toContain("blank-creating-indicator");
    expect(css).not.toContain("pmBlankRingSpin");

    expect(html).toContain('id="blank-creating-canvas"');
    expect(html).toContain('id="blank-creating-rail"');
    expect(html).toContain('id="blank-creating-ticker"');
    expect(html).not.toContain("blank-creating-ring");
    expect(html).not.toContain("blank-creating-indicator");
  });
});
