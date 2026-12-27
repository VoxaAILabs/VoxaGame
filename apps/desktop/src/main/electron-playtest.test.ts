import { EventEmitter } from "node:events";
import { runInNewContext } from "node:vm";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  LocalCasStore,
  LocalLedger,
  TurnOrchestrator,
  encodePngRgba,
  type CodingSession,
  type EngineAdapter,
} from "@pressmake/core";
import {
  PLAYTEST_SUITE_VERSION,
  evaluatePromotionGate,
  type BuiltArtifact,
  type PlaytestProfile,
  type ProjectMeta,
  type SessionSnapshot,
  type TerminalPlaytest,
} from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import {
  evaluateRestartCleanliness, inPageInstallRecorder, parseDrainedTrajectory,
  IN_PAGE_ARM_INPUT_DELIVERY_FN, IN_PAGE_PAUSE_ACTION_TIMING_FN, IN_PAGE_FINISH_ACTION_TIMING_FN, verifyVisualReviewEvidenceManifestFiles,
} from "@pressmake/playtest/kernel";

const mockPngBytes = vi.hoisted(() => ({ bytes: Buffer.alloc(0), clamped: undefined as Buffer | undefined }));
const browserWindowInstances = vi.hoisted(() => ({
  count: 0,
  destroyedCount: 0,
  viewports: [] as Array<{ w: number; h: number }>,
  restoredViewports: [] as Array<{ w: number; h: number }>,
}));
const mockBehavior = vi.hoisted(() => ({
  phase: "playing" as "menu" | "playing",
  bootReady: true,
  startVisible: false,
  webglContextLost: false,
  completedRequests: [] as Array<{ url: string; statusCode: number; contentType?: string }>,
  cdpException: null as null | {
    text: string;
    url: string;
    lineNumber: number;
    columnNumber: number;
    exception: { className?: string; description?: string; value?: unknown };
  },
  customHarness: null as null | {
    evaluate?: (expr: string, win: { id: number; url: string; width: number; height: number; state: Record<string, unknown> }) => { handled: boolean; value?: unknown };
    cdp?: (method: string, params: Record<string, unknown> | undefined, win: { id: number; url: string; width: number; height: number; state: Record<string, unknown> }) => void;
    paintOverride?: (win: { id: number; url: string; width: number; height: number; state: Record<string, unknown> }) => Buffer | null | undefined;
    onWindowCreated?: (win: { id: number; width: number; height: number }) => void;
    onDocumentLoad?: (url: string, win: { width: number }) => void;
  },
}));
const mockWebRequestListeners = vi.hoisted(() => ({
  onErrorOccurred: null as null | ((details: { url: string; resourceType: string; error: string }) => void),
  onCompleted: null as null | ((details: { url: string; statusCode: number; responseHeaders?: Record<string, string[]>; resourceType?: string }) => void),
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class MockDebugger extends EventEmitter {
    private attached = false;
    constructor(private readonly owner: { id: number; url: string; width: number; height: number; state: Record<string, unknown> }) {
      super();
    }
    attach() { this.attached = true; }
    detach() { this.attached = false; }
    isAttached() { return this.attached; }
    async sendCommand(method: string, params?: Record<string, unknown>) {
      mockBehavior.customHarness?.cdp?.(method, params, this.owner);
      if (method === "Page.captureScreenshot") return { data: mockPngBytes.bytes.toString("base64") };
      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression ?? "");
        const custom = mockBehavior.customHarness?.evaluate?.(expr, this.owner);
        if (custom?.handled) {
          return { result: { value: custom.value } };
        }
        if (expr.includes("webgl2Available")) {
          return { result: { value: { webgl2Available: true, vendor: "MockGPU", renderer: "MockGL", scrollW: 64, clientW: 64, hasCanvas: true, hasHook: true } } };
        }
        if (expr.includes("getBoundingClientRect") && expr.includes("backingWidth")) {
          return { result: { value: { x: 0, y: 0, width: 64, height: 64, backingWidth: 64, backingHeight: 64 } } };
        }
        if (expr.includes("__pmReadDeliveryHealth")) {
          return {
            result: {
              value: {
                __pmDeliveryHealthProbe: true,
                webglContextLost: mockBehavior.webglContextLost,
                webglContextLostCount: mockBehavior.webglContextLost ? 1 : 0,
                webglContextRestored: false,
                hasCanvasContext: true,
                webglDrawCalls: 5,
                canvas2dDrawCalls: 5,
                rafFrames: 6,
                resourceErrors: [],
                runtimeErrors: [],
                audioDecodeErrors: [],
                brokenImages: [],
                brokenMedia: [],
              },
            },
          };
        }
        if (expr.includes("elementFromPoint")) {
          return {
            result: {
              value: mockBehavior.startVisible
                ? { found: true, visible: true, enabled: true, x: 20, y: 20, selector: "#btn-start" }
                : { found: false, visible: false, enabled: false, canvas: true, x: 32, y: 32 },
            },
          };
        }
        if (expr.includes("await h.isReady()")) return { result: { value: mockBehavior.bootReady } };
        if (expr.includes("getSnapshot")) {
          return {
            result: {
              value: {
                schemaVersion: 1,
                tick: 3,
                seed: 42,
                sceneId: "main",
                phase: mockBehavior.phase,
                metrics: { score: 0 },
                recentEvents: [],
                objects: [],
              },
            },
          };
        }
        return { result: { value: true } };
      }
      return {};
    }
  }

  class MockWebContents extends EventEmitter {
    debugger: MockDebugger;
    useClampedSurface = true;
    constructor(private readonly owner: { id: number; url: string; width: number; height: number; state: Record<string, unknown> }) {
      super();
      this.debugger = new MockDebugger(owner);
    }
    setFrameRate() {}
    setAudioMuted() {}
    setWebRTCIPHandlingPolicy() {}
    setWindowOpenHandler() {}
    async loadURL(targetUrl?: string) {
      if (targetUrl) this.owner.url = targetUrl;
      if (targetUrl && targetUrl !== "about:blank") {
        mockBehavior.customHarness?.onDocumentLoad?.(targetUrl, this.owner);
        let origin = "http://127.0.0.1:40000";
        try {
          origin = new URL(targetUrl).origin;
        } catch {
          // ignore
        }
        for (const req of mockBehavior.completedRequests) {
          const fullUrl = req.url.startsWith("http") ? req.url : `${origin}${req.url}`;
          mockWebRequestListeners.onCompleted?.({
            url: fullUrl,
            statusCode: req.statusCode,
            ...(req.contentType ? { responseHeaders: { "content-type": [req.contentType] } } : {}),
          });
        }
        if (mockBehavior.cdpException) {
          this.debugger.emit("message", {}, "Runtime.exceptionThrown", {
            exceptionDetails: {
              ...mockBehavior.cdpException,
              url: mockBehavior.cdpException.url.startsWith("http")
                ? mockBehavior.cdpException.url
                : `${origin}${mockBehavior.cdpException.url}`,
            },
          });
        }
      }
      this.invalidate();
    }
    invalidate() {
      queueMicrotask(() => {
        const overridden = mockBehavior.customHarness?.paintOverride?.(this.owner);
        if (overridden === null) return;
        const png = overridden ?? (this.useClampedSurface ? mockPngBytes.clamped ?? mockPngBytes.bytes : mockPngBytes.bytes);
        this.emit("paint", {}, {}, {
          isEmpty: () => png.byteLength === 0,
          getSize: () => (png.byteLength >= 24 ? { width: png.readUInt32BE(16), height: png.readUInt32BE(20) } : { width: 0, height: 0 }),
          toPNG: () => png,
        });
      });
    }
    async capturePage() {
      const overridden = mockBehavior.customHarness?.paintOverride?.(this.owner);
      if (overridden === null) {
        return { isEmpty: () => true, toPNG: () => Buffer.alloc(0) };
      }
      const png = overridden ?? mockPngBytes.bytes;
      return {
        isEmpty: () => png.byteLength === 0,
        getSize: () => ({ width: this.owner.width, height: this.owner.height }),
        toPNG: () => png,
      };
    }
  }

  class MockBrowserWindow extends EventEmitter {
    webContents: MockWebContents;
    private destroyed = false;
    private readonly owner: { id: number; url: string; width: number; height: number; state: Record<string, unknown> };
    constructor(private readonly opts: { width: number; height: number; enableLargerThanScreen?: boolean }) {
      super();
      browserWindowInstances.count += 1;
      this.owner = { id: browserWindowInstances.count, url: "", width: opts.width, height: opts.height, state: {} };
      this.webContents = new MockWebContents(this.owner);
      browserWindowInstances.viewports.push({ w: opts.width, h: opts.height });
      mockBehavior.customHarness?.onWindowCreated?.({ id: this.owner.id, width: opts.width, height: opts.height });
    }
    setContentSize(w: number, h: number) {
      browserWindowInstances.restoredViewports.push({ w, h });
      if (this.opts.enableLargerThanScreen && w === this.opts.width && h === this.opts.height) {
        this.webContents.useClampedSurface = false;
      }
    }
    loadURL(url?: string) { return this.webContents.loadURL(url); }
    isDestroyed() { return this.destroyed; }
    destroy() {
      if (!this.destroyed) {
        this.destroyed = true;
        browserWindowInstances.destroyedCount += 1;
      }
    }
  }

  return {
    BrowserWindow: MockBrowserWindow,
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        webRequest: {
          onBeforeRequest() {},
          onBeforeSendHeaders() {},
          onCompleted(cb: ((details: { url: string; statusCode: number; responseHeaders?: Record<string, string[]>; resourceType?: string }) => void) | null) {
            mockWebRequestListeners.onCompleted = cb;
          },
          onErrorOccurred(cb: typeof mockWebRequestListeners.onErrorOccurred) {
            mockWebRequestListeners.onErrorOccurred = cb;
          },
        },
        clearStorageData: async () => {},
        clearCache: async () => {},
      }),
    },
  };
});

import {
  ELECTRON_PLAYTEST_DEFAULT_CDP_TIMEOUT_MS,
  ELECTRON_PLAYTEST_RUNNER_DEADLINE_MS,
  ElectronPlaytestRunner,
  assessFastSmokeCanvasFrame,
  recordRestartTrajectory,
} from "./electron-playtest.js";

function makeRichPng(width = 64, height = 64): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = (x * 4) & 255;
      rgba[idx + 1] = (y * 4) & 255;
      rgba[idx + 2] = 180;
      rgba[idx + 3] = 255;
    }
  }
  return encodePngRgba({ width, height, rgba });
}

it("drives interactive chords with mapped CDP key values, modifier bits, native samples and reverse release", async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), "pm-input-cdp-"));
  const manager = new ElectronPlaytestRunner().createPlaySessionManager();
  const events: Record<string, unknown>[] = [];
  const previous = mockPngBytes.bytes;
  try {
    const html = "<body>Input";
    await writeFile(path.join(outDir, "index.html"), html);
    const hashed = normalizeAndHashManifest({
      schemaVersion: 1, engineId: "phaser-2d", entry: "index.html", servingProfile: "standard-static",
      files: [{ path: "index.html", bytes: html.length, sha256Hex: sha256Hex(html), contentType: "text/html; charset=utf-8" }],
      totalBytes: html.length,
    });
    mockPngBytes.bytes = makeRichPng();
    mockBehavior.customHarness = { cdp(method, args) {
      if (method === "Input.dispatchKeyEvent") events.push(args!);
    } };
    const { sessionId } = await manager.open({ artifact: {
      manifest: hashed.canonicalManifest, artifactDigestHex: hashed.artifactDigestHex,
      artifactDigestLabel: hashed.artifactDigestLabel, outDir, durationMs: 1, warnings: [],
    } });
    const result = await manager.act({ sessionId, actions: [
      { type: "chord", codes: ["KeyZ", "ShiftRight"], holdMs: 20, samples: [{ phase: "held" }] },
    ] });
    expect(result.failedStep).toBeUndefined();
    expect(result.screenshotDataUrls?.[0]).toBe("data:image/png;base64," + mockPngBytes.bytes.toString("base64"));
    expect(result.actionResults[0]?.samples?.[0]?.frameIndex).toBe(0);
    expect(events).toMatchObject([
      { type: "rawKeyDown", code: "ShiftRight", key: "Shift", location: 2, modifiers: 8 },
      { type: "rawKeyDown", code: "KeyZ", key: "Z", windowsVirtualKeyCode: 90, modifiers: 8 },
      { type: "keyUp", code: "KeyZ", modifiers: 8 }, { type: "keyUp", code: "ShiftRight", modifiers: 0 },
    ]);
  } finally {
    await manager.closeAll();
    mockBehavior.customHarness = null;
    mockPngBytes.bytes = previous;
    await rm(outDir, { recursive: true, force: true });
  }
});

describe("Electron generic restart sampling", () => {
  it.each([15, 18])("stops on the first shared tick after restart at %i and rejects real drift", async startTick => {
    const snapshot = (tick: number, drift = 0) => ({
      schemaVersion: 1 as const, phase: "playing" as const, tick, sceneId: "arena", seed: 42,
      metrics: { distance: tick + drift }, recentEvents: [], objects: [],
    });
    const mode = "generic-interactive";
    const control = parseDrainedTrajectory([snapshot(33), snapshot(36), snapshot(387)], [], mode);
    const run = async (drift: number, terminate: boolean) => {
      let tick = startTick;
      const page = {
        __PRESSMAKE__: { getSnapshot: () => ({
          ...snapshot(tick, tick === 33 ? drift : 0),
          phase: terminate && tick === 32 ? "failed" : "playing",
        }) },
        requestAnimationFrame: () => {}, __pmSampleNow: () => {},
      };
      const evaluate = (expression: string) => runInNewContext(expression, { window: page, structuredClone });
      evaluate(inPageInstallRecorder(mode, false));
      let polls = 0;
      const cdp = Object.assign(new EventEmitter(), {
        sendCommand: async (_method: string, { expression }: { expression: string }) => {
          if (expression.includes("__pmSamples?.at(-1)")) {
            // The first round trip observes the nominal target. The second
            // advances over several real samples before returning to Electron.
            const end = polls++ === 0 ? startTick + 12 : terminate ? 32 : 38;
            for (; tick < end;) {
              tick++;
              page.__pmSampleNow();
            }
          }
          return { result: { value: evaluate(expression) } };
        },
      });
      const handle = { cdp, win: { isDestroyed: () => false, webContents: new EventEmitter() } };
      const drained = await recordRestartTrajectory(
        handle as unknown as Parameters<typeof recordRestartTrajectory>[0], startTick, control.points, mode,
      );
      expect(polls).toBe(2);
      expect(drained.points.at(-1)?.tick).toBe(terminate ? 32 : 33);
      return evaluateRestartCleanliness(snapshot(51), snapshot(387), snapshot(startTick),
        control.points, drained, 42, "arena", mode);
    };
    expect(await run(0, false)).toEqual({ ok: true, detail: "matchedEndTick=33" });
    expect(await run(1, false)).toMatchObject({ ok: false, reason: expect.stringMatching(/diverged/) });
    expect(await run(0, true)).toMatchObject({ ok: false, reason: expect.stringMatching(/no exact control sample/) });
  });
});

describe("ElectronPlaytestRunner fastSmoke mode", () => {
  it("assesses blank vs rendered canvas frames accurately", () => {
    const w = 32;
    const h = 32;
    const blank = new Uint8Array(w * h * 4).fill(20);
    const blankRes = assessFastSmokeCanvasFrame(
      { width: w, height: h, channels: 4, pixels: blank },
      { x: 0, y: 0, width: w, height: h, backingWidth: w, backingHeight: h },
      { width: w, height: h },
    );
    expect(blankRes.nonBlank).toBe(false);

    const rich = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rich[i * 4] = (i * 11) & 255;
      rich[i * 4 + 1] = (i * 5) & 255;
      rich[i * 4 + 2] = 200;
      rich[i * 4 + 3] = 255;
    }
    const richRes = assessFastSmokeCanvasFrame(
      { width: w, height: h, channels: 4, pixels: rich },
      { x: 0, y: 0, width: w, height: h, backingWidth: w, backingHeight: h },
      { width: w, height: h },
    );
    expect(richRes.nonBlank).toBe(true);
    expect(richRes.distinctColorBins).toBeGreaterThanOrEqual(2);
  });

  it("restores a clamped Windows surface and emits exact-size, digest-bound evidence for the first viewport", async () => {
    mockPngBytes.bytes = makeRichPng(1280, 720);
    mockPngBytes.clamped = makeRichPng(1024, 720);
    browserWindowInstances.count = 0;
    browserWindowInstances.viewports = [];
    browserWindowInstances.restoredViewports = [];
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-electron-smoke-"));
    const outDir = path.join(root, "artifact");
    const evidenceDir = path.join(root, "evidence");
    try {
      const html = "<!doctype html><html><body><canvas></canvas></body></html>";
      const htmlBytes = Buffer.from(html, "utf8");
      const fileHash = sha256Hex(htmlBytes);
      const { mkdir } = await import("node:fs/promises");
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, "index.html"), htmlBytes);
      const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [
          {
            path: "index.html",
            bytes: htmlBytes.byteLength,
            sha256Hex: fileHash,
            contentType: "text/html; charset=utf-8",
          },
        ],
        totalBytes: htmlBytes.byteLength,
      });
      const artifact: BuiltArtifact = {
        manifest: canonicalManifest,
        artifactDigestHex,
        artifactDigestLabel,
        outDir,
        durationMs: 1,
        warnings: [],
      };
      const profile: PlaytestProfile = {
        engineId: "phaser-2d",
        gameplayMode: "action",
        requiresPressMakeHook: true,
        requiresWebGL: false,
        requireHardware3D: false,
        requireAudioResponse: false,
        allowSmokePromotion: false,
        bootTimeoutMs: 5000,
        defaultSeed: 42,
        defaultSceneId: "main",
        viewports: [
          { id: "desktop", width: 1280, height: 720, hasTouch: false, deviceScaleFactor: 1 },
          { id: "mobile", width: 390, height: 844, hasTouch: true, deviceScaleFactor: 1 },
        ],
        mandatoryAssertions: ["boot_no_errors", "start_enters_playing"],
        waivedConsolePatterns: [],
      };

      const runner = new ElectronPlaytestRunner();
      const run = (evidenceOutputDir: string) => runner.run({
        artifact,
        profile,
        seed: 42,
        startSceneId: "main",
        evidenceOutputDir,
        evidenceBaseDir: root,
        fastSmoke: true,
      });
      const evidence = await run(evidenceDir);

      expect(browserWindowInstances.count).toBe(1);
      expect(browserWindowInstances.viewports).toEqual([{ w: 1280, h: 720 }]);
      expect(browserWindowInstances.restoredViewports).toEqual([{ w: 1280, h: 720 }]);
      expect(evidence.verificationLevel).toBe("boot_smoke_only");
      expect(evidence.smokePromotionAuthorized).toBe(true);
      expect(evidence.verificationTrack).toBe("fast_tweak");
      expect(evidence.needsFullShipCheck).toBe(true);
      expect(evidence.promotable).toBe(true);
      expect(evidence.assertions.map((a) => a.id)).toEqual(["boot_no_errors", "fast_smoke_render"]);
      expect(evidence.contactSheetPaths).toEqual(["evidence/frames/01-desktop-smoke.png"]);
      const frame = await readFile(path.join(root, evidence.contactSheetPaths[0]!));
      expect(frame.equals(mockPngBytes.bytes)).toBe(true);
      expect(evidence.assertions.find((a) => a.id === "fast_smoke_render")?.screenshotSha256Hex).toBe(sha256Hex(frame));
      const gate = evaluatePromotionGate(evidence, profile, {
        artifactDigestHex,
        testSuiteVersion: runner.suiteVersion,
        seed: 42,
        startSceneId: "main",
        allowFastTrackSmoke: true,
      });
      expect(gate.promotable).toBe(true);
      const saved = JSON.parse(await readFile(path.join(evidenceDir, "evidence.json"), "utf8")) as { needsFullShipCheck?: boolean };
      expect(saved.needsFullShipCheck).toBe(true);

      // A wrongly sized compositor frame must fail before the ledger can see it.
      mockPngBytes.bytes = mockPngBytes.clamped;
      const clipped = await run(path.join(root, "evidence-clipped"));
      expect(clipped.promotable).toBe(false);
      expect(clipped.contactSheetPaths).toEqual([]);
      expect(clipped.pageErrors.join("\n")).toContain("PNG dimensions 1024x720 do not match 1280x720");
    } finally {
      mockPngBytes.clamped = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("selects mobile viewport for 9:16 portrait templates and rejects inert Start buttons stuck on menu", async () => {
    mockPngBytes.bytes = makeRichPng(390, 844);
    browserWindowInstances.count = 0;
    browserWindowInstances.viewports = [];
    mockBehavior.phase = "playing";
    mockBehavior.startVisible = false;
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-electron-portrait-"));
    const outDir = path.join(root, "artifact");
    const evidenceDir = path.join(root, "evidence");
    try {
      const html = "<!doctype html><html><body><canvas></canvas></body></html>";
      const htmlBytes = Buffer.from(html, "utf8");
      const fileHash = sha256Hex(htmlBytes);
      const { mkdir } = await import("node:fs/promises");
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, "index.html"), htmlBytes);
      const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [
          {
            path: "index.html",
            bytes: htmlBytes.byteLength,
            sha256Hex: fileHash,
            contentType: "text/html; charset=utf-8",
          },
        ],
        totalBytes: htmlBytes.byteLength,
      });
      const artifact: BuiltArtifact = {
        manifest: canonicalManifest,
        artifactDigestHex,
        artifactDigestLabel,
        outDir,
        durationMs: 1,
        warnings: [],
      };
      const portraitProfile: PlaytestProfile = {
        engineId: "phaser-2d",
        skeletonId: "gate-rush",
        gameplayMode: "action",
        requiresPressMakeHook: true,
        requiresWebGL: false,
        requireHardware3D: false,
        requireAudioResponse: false,
        allowSmokePromotion: false,
        bootTimeoutMs: 5000,
        defaultSeed: 42,
        defaultSceneId: "main",
        viewports: [
          { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
          { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
        ],
        mandatoryAssertions: ["boot_no_errors"],
        waivedConsolePatterns: [],
      };

      const runner = new ElectronPlaytestRunner();
      const portraitEvidence = await runner.run({
        artifact,
        profile: portraitProfile,
        seed: 42,
        startSceneId: "main",
        evidenceOutputDir: evidenceDir,
        evidenceBaseDir: root,
        fastSmoke: true,
      });
      expect(browserWindowInstances.count).toBe(1);
      expect(browserWindowInstances.viewports).toEqual([{ w: 390, h: 844 }]);
      expect(portraitEvidence.promotable).toBe(true);
      expect(portraitEvidence.environments[0]?.viewportId).toBe("mobile");
      expect(portraitEvidence.contactSheetPaths).toEqual(["evidence/frames/01-mobile-smoke.png"]);
      expect(portraitEvidence.gpuCapabilityProbe).toBeDefined();
      expect(portraitEvidence.gpuCapabilityProbe?.activeBackend).toBe("webgl2");
      expect(portraitEvidence.gpuCapabilityProbe?.deviceLostCount).toBe(0);

      // Inert Start button that stays on "menu" MUST fail fastSmoke!
      mockBehavior.phase = "menu";
      mockBehavior.startVisible = true;
      const inertEvidence = await runner.run({
        artifact,
        profile: portraitProfile,
        seed: 42,
        startSceneId: "main",
        evidenceOutputDir: path.join(root, "evidence-inert"),
        evidenceBaseDir: root,
        fastSmoke: true,
      });
      expect(inertEvidence.promotable).toBe(false);
      expect(inertEvidence.verificationLevel).toBe("failed");
      expect(inertEvidence.assertions.find((a) => a.id === "boot_no_errors")?.passed).toBe(false);
      expect(inertEvidence.assertions.find((a) => a.id === "boot_no_errors")?.message).toMatch(
        /did not transition game out of 'menu'/i,
      );
    } finally {
      mockBehavior.phase = "playing";
      mockBehavior.startVisible = false;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("blocks blank white frame, WebGL context loss, and critical 404 texture while passing dark-scene nocturnal games and harmless .map 404s", async () => {
    const makeSolidPng = (w: number, h: number, r: number, g: number, b: number) => {
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        rgba[i * 4] = r;
        rgba[i * 4 + 1] = g;
        rgba[i * 4 + 2] = b;
        rgba[i * 4 + 3] = 255;
      }
      return encodePngRgba({ width: w, height: h, rgba });
    };
    const makeDarkNocturnalPng = (w: number, h: number) => {
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        rgba[i * 4] = 4;
        rgba[i * 4 + 1] = 8;
        rgba[i * 4 + 2] = 18;
        rgba[i * 4 + 3] = 255;
      }
      for (let y = 26; y < 44; y++) {
        for (let x = 22; x < 38; x++) {
          const idx = (y * w + x) * 4;
          rgba[idx] = 0;
          rgba[idx + 1] = 245;
          rgba[idx + 2] = 212;
        }
      }
      for (let y = 14; y < 22; y++) {
        for (let x = 48; x < 56; x++) {
          const idx = (y * w + x) * 4;
          rgba[idx] = 255;
          rgba[idx + 1] = 183;
          rgba[idx + 2] = 3;
        }
      }
      return encodePngRgba({ width: w, height: h, rgba });
    };

    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-electron-health-"));
    const outDir = path.join(root, "artifact");
    try {
      const html = "<!doctype html><html><body><canvas></canvas></body></html>";
      const htmlBytes = Buffer.from(html, "utf8");
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, "index.html"), htmlBytes);
      const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [{ path: "index.html", bytes: htmlBytes.byteLength, sha256Hex: sha256Hex(htmlBytes), contentType: "text/html; charset=utf-8" }],
        totalBytes: htmlBytes.byteLength,
      });
      const artifact: BuiltArtifact = { manifest: canonicalManifest, artifactDigestHex, artifactDigestLabel, outDir, durationMs: 1, warnings: [] };
      const profile: PlaytestProfile = {
        engineId: "phaser-2d",
        gameplayMode: "action",
        requiresPressMakeHook: true,
        requiresWebGL: false,
        requireHardware3D: false,
        requireAudioResponse: false,
        allowSmokePromotion: false,
        bootTimeoutMs: 5000,
        defaultSeed: 42,
        defaultSceneId: "main",
        viewports: [{ id: "desktop", width: 64, height: 64, hasTouch: false, deviceScaleFactor: 1 }],
        mandatoryAssertions: ["boot_no_errors"],
        waivedConsolePatterns: [],
      };
      const runner = new ElectronPlaytestRunner();

      // 1. Legitimate dark-scene nocturnal game + harmless .map 404 -> 100% PASS!
      mockPngBytes.bytes = makeDarkNocturnalPng(64, 64);
      mockBehavior.webglContextLost = false;
      mockBehavior.completedRequests = [{ url: "/assets/main.js.map", statusCode: 404 }];
      mockBehavior.cdpException = null;
      const darkEv = await runner.run({
        artifact, profile, seed: 42, startSceneId: "main",
        evidenceOutputDir: path.join(root, "ev-dark"), evidenceBaseDir: root, fastSmoke: true,
      });
      expect(darkEv.promotable).toBe(true);
      expect(darkEv.assertions.find((a) => a.id === "fast_smoke_render")?.message).toContain("valid dark scene");

      mockBehavior.bootReady = false;
      const unready = await runner.run({
        artifact, profile: { ...profile, bootTimeoutMs: 80 }, seed: 42, startSceneId: "main",
        evidenceOutputDir: path.join(root, "ev-unready"), evidenceBaseDir: root, fastSmoke: true,
      });
      expect(unready.promotable).toBe(false);
      expect(unready.pageErrors.join("\n")).toContain("Game did not become ready");
      mockBehavior.bootReady = true;

      // 2. Pure white blank canvas -> REJECTED!
      mockPngBytes.bytes = makeSolidPng(64, 64, 255, 255, 255);
      mockBehavior.completedRequests = [];
      const whiteEv = await runner.run({
        artifact, profile, seed: 42, startSceneId: "main",
        evidenceOutputDir: path.join(root, "ev-white"), evidenceBaseDir: root, fastSmoke: true,
      });
      expect(whiteEv.promotable).toBe(false);
      expect(whiteEv.assertions.find((a) => a.id === "fast_smoke_render")?.message).toContain("BLANK_WHITE");

      // 3. WebGL context lost -> REJECTED!
      mockPngBytes.bytes = makeDarkNocturnalPng(64, 64);
      mockBehavior.webglContextLost = true;
      const lostEv = await runner.run({
        artifact, profile, seed: 42, startSceneId: "main",
        evidenceOutputDir: path.join(root, "ev-lost"), evidenceBaseDir: root, fastSmoke: true,
      });
      expect(lostEv.promotable).toBe(false);
      expect(lostEv.assertions.find((a) => a.id === "fast_smoke_render")?.message).toContain("CONTEXT_LOST");

      // 4. Critical missing texture 404 -> REJECTED with exact URL!
      mockBehavior.webglContextLost = false;
      mockBehavior.completedRequests = [{ url: "/assets/hero-atlas.png", statusCode: 404 }];
      const missingEv = await runner.run({
        artifact, profile, seed: 42, startSceneId: "main",
        evidenceOutputDir: path.join(root, "ev-missing"), evidenceBaseDir: root, fastSmoke: true,
      });
      expect(missingEv.promotable).toBe(false);
      expect(missingEv.consoleErrors.join("\n")).toContain("/assets/hero-atlas.png");
    } finally {
      mockBehavior.bootReady = true;
      mockBehavior.webglContextLost = false;
      mockBehavior.completedRequests = [];
      mockBehavior.cdpException = null;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("integrates with TurnOrchestrator to keep playable v1 intact on bad candidates, promote on round-1 self-repair, and abort cleanly after 2 failed repair rounds", async () => {
    const makeSolidPng = (w: number, h: number, r: number, g: number, b: number) => {
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = 255;
      }
      return encodePngRgba({ width: w, height: h, rgba });
    };
    const makeDarkPlayablePng = (w: number, h: number) => {
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        rgba[i * 4] = 5; rgba[i * 4 + 1] = 10; rgba[i * 4 + 2] = 20; rgba[i * 4 + 3] = 255;
      }
      for (let y = 20; y < 44; y++) {
        for (let x = 20; x < 44; x++) {
          const idx = (y * w + x) * 4;
          rgba[idx] = 0; rgba[idx + 1] = 245; rgba[idx + 2] = 212;
        }
      }
      return encodePngRgba({ width: w, height: h, rgba });
    };

    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-orch-crash-guard-"));
    const ws = path.join(root, "workspace");
    const metaDir = path.join(ws, ".pressmake");
    await mkdir(path.join(ws, "src"), { recursive: true });

    const profile: PlaytestProfile = {
      engineId: "phaser-2d",
      gameplayMode: "action",
      requiresPressMakeHook: true,
      requiresWebGL: false,
      requireHardware3D: false,
      allowSmokePromotion: false,
      bootTimeoutMs: 5000,
      defaultSeed: 42,
      defaultSceneId: "main",
      viewports: [{ id: "desktop", width: 64, height: 64, hasTouch: false, deviceScaleFactor: 1 }],
      mandatoryAssertions: ["boot_no_errors"],
      waivedConsolePatterns: [],
    };

    const fakeEngine: EngineAdapter = {
      id: "phaser-2d",
      displayName: "Phaser 2D",
      servingProfile: "standard-static",
      skeletons: () => [{ id: "sunlit-cove", name: "Sunlit Cove", description: "fixture" }],
      async scaffold(targetDir) {
        await mkdir(path.join(targetDir, "src"), { recursive: true });
        await writeFile(path.join(targetDir, "src", "main.ts"), "export const mode = 'playable-dark-v1';\n", "utf8");
      },
      async validate() {
        return { ok: true, issues: [], durationMs: 1 };
      },
      async build(workspaceDir, outDir) {
        const src = await readFile(path.join(workspaceDir, "src", "main.ts"), "utf8");
        const html = `<!doctype html><html><body data-mode="${src.trim()}"><canvas></canvas></body></html>`;
        const buf = Buffer.from(html, "utf8");
        await mkdir(outDir, { recursive: true });
        await writeFile(path.join(outDir, "index.html"), buf);
        const hashed = normalizeAndHashManifest({
          schemaVersion: 1,
          engineId: "phaser-2d",
          entry: "index.html",
          servingProfile: "standard-static",
          files: [{ path: "index.html", bytes: buf.byteLength, sha256Hex: sha256Hex(buf), contentType: "text/html; charset=utf-8" }],
          totalBytes: buf.byteLength,
        });
        return {
          manifest: hashed.canonicalManifest,
          artifactDigestHex: hashed.artifactDigestHex,
          artifactDigestLabel: hashed.artifactDigestLabel,
          outDir,
          durationMs: 1,
          warnings: [],
        };
      },
      playtestProfile: () => profile,
      systemPromptGuidance: () => "fixture",
    };

    const runner = new ElectronPlaytestRunner();
    const store = new LocalCasStore(path.join(metaDir, "cas"));
    await store.init();
    const ledger = new LocalLedger(path.join(metaDir, "ledger.sqlite"));
    const project: ProjectMeta = {
      projectId: "proj-crash-guard",
      name: "Crash Guard E2E",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      servingProfile: "standard-static",
      createdAt: "2026-12-07T00:00:00.000Z",
    };
    ledger.createProject(project);
    await fakeEngine.scaffold(ws, "sunlit-cove", "Crash Guard E2E");

    let snap: SessionSnapshot = {
      formatVersion: 1,
      adapterKind: "mock",
      provider: "openai",
      modelId: "stub-model",
      headerJson: "{}",
      entriesJson: "[]",
      activeLeafId: null,
      savedAt: "2026-12-07T00:00:00.000Z",
    };
    const receivedRepairDetails: string[][] = [];

    const stubSession: CodingSession = {
      adapterKind: "mock",
      async run(req) {
        if (req.repairFeedback) {
          receivedRepairDetails.push([...req.repairFeedback.details]);
        }
        if (req.command.kind === "edit" && req.command.prompt.includes("round1-fix")) {
          const nextMode = !req.repairFeedback ? "broken-blank-frame" : "repaired-dark-v2";
          await writeFile(path.join(req.workspaceDir, "src", "main.ts"), `export const mode = '${nextMode}';\n`, "utf8");
        } else if (req.command.kind === "edit" && req.command.prompt.includes("always-fail-2-rounds")) {
          const roundIdx = req.repairFeedback?.round ?? 0;
          const brokenModes = ["broken-startup-crash", "broken-missing-texture", "broken-webgl-lost"];
          await writeFile(
            path.join(req.workspaceDir, "src", "main.ts"),
            `export const mode = '${brokenModes[roundIdx] ?? "broken-blank-frame"}';\n`,
            "utf8",
          );
        }
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: req.repairFeedback ? `Self-repair round ${req.repairFeedback.round}` : "Initial candidate",
          inputTokens: 100,
          outputTokens: 50,
          costUsd: 0.001,
          provider: "openai",
          modelId: "stub-model",
          snapshot: snap,
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() { return snap; },
      async restore(s) { snap = s; },
    };

    const orch = new TurnOrchestrator({
      project,
      workspaceDir: ws,
      ledger,
      store,
      engine: fakeEngine,
      session: stubSession,
      playtest: {
        suiteVersion: runner.suiteVersion,
        async run(runParams) {
          const html = await readFile(path.join(runParams.artifact.outDir, "index.html"), "utf8");
          mockBehavior.webglContextLost = false;
          mockBehavior.completedRequests = [];
          mockBehavior.cdpException = null;
          mockPngBytes.bytes = makeDarkPlayablePng(64, 64);

          if (html.includes("broken-blank-frame")) {
            mockPngBytes.bytes = makeSolidPng(64, 64, 255, 255, 255);
          } else if (html.includes("broken-startup-crash")) {
            mockBehavior.cdpException = {
              text: "Uncaught",
              url: "/src/main.js",
              lineNumber: 11,
              columnNumber: 4,
              exception: { className: "TypeError", description: "TypeError: hero is undefined\n    at boot (/src/main.js:12:5)" },
            };
          } else if (html.includes("broken-missing-texture")) {
            mockBehavior.completedRequests = [{ url: "/assets/missing-boss.png", statusCode: 404 }];
          } else if (html.includes("broken-webgl-lost")) {
            mockBehavior.webglContextLost = true;
          }

          const smokeEv = await runner.run({ ...runParams, fastSmoke: true });
          if (!runParams.fastSmoke && smokeEv.promotable) {
            return {
              ...smokeEv,
              verificationLevel: "gameplay_verified",
              verificationTrack: "full_gate",
              needsFullShipCheck: false,
              smokePromotionAuthorized: false,
            };
          }
          return smokeEv;
        },
      },
    });

    try {
      // 1. Commit playable dark-scene v1 (full_gate lineage)
      mockPngBytes.bytes = makeDarkPlayablePng(64, 64);
      const v1 = await orch.execute(
        {
          commandId: "cmd-guard-v1",
          projectId: project.projectId,
          expectedRevision: 0,
          expectedCasVersion: 0,
          workerEpoch: 1,
          kind: "create",
          prompt: "Bootstrap playable dark-scene v1",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-07T00:00:01.000Z",
        },
      );
      expect(v1.committed, v1.errorMessage).toBe(true);
      expect(v1.revision?.revision).toBe(1);

      // 2. Path A: Round 0 emits blank white frame -> blocked -> Round 1 self-repairs and promotes v2!
      const p1 = ledger.getProject(project.projectId)!.pointers;
      const v2 = await orch.execute(
        {
          commandId: "cmd-guard-v2",
          projectId: project.projectId,
          expectedRevision: p1.previewRev!,
          expectedCasVersion: p1.casVersion,
          workerEpoch: p1.workerEpoch,
          kind: "edit",
          prompt: "round1-fix",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-07T00:00:02.000Z",
        },
        undefined,
        { verificationTrack: "fast_tweak", maxAiRepairRounds: 2 },
      );
      expect(v2.committed, v2.errorMessage).toBe(true);
      expect(v2.revision?.revision).toBe(2);
      expect(v2.repairAttempts).toBe(1);
      expect(receivedRepairDetails[0]?.join("\n")).toContain("BLANK_WHITE");
      expect(await readFile(path.join(ws, "src", "main.ts"), "utf8")).toContain("repaired-dark-v2");

      // 3. Path B: 2 consecutive repair rounds still fail (startup crash -> missing texture -> WebGL lost)
      //    MUST abort safely (PLAYTEST_REJECTED, repairAttempts=2) and keep v2 intact on disk & ledger!
      const p2 = ledger.getProject(project.projectId)!.pointers;
      const failedTurn = await orch.execute(
        {
          commandId: "cmd-guard-v3-fail",
          projectId: project.projectId,
          expectedRevision: p2.previewRev!,
          expectedCasVersion: p2.casVersion,
          workerEpoch: p2.workerEpoch,
          kind: "edit",
          prompt: "always-fail-2-rounds",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-07T00:00:03.000Z",
        },
        undefined,
        { verificationTrack: "fast_tweak", maxAiRepairRounds: 2 },
      );
      expect(failedTurn.committed).toBe(false);
      expect(failedTurn.errorCode).toBe("PLAYTEST_REJECTED");
      expect(failedTurn.repairAttempts).toBe(2);
      expect(failedTurn.keptRevision).toBe(2);
      expect(failedTurn.failedDiagnosis?.stage).toBe("playtest");
      // Repair round 1 received startup crash with /src/main.js:12:5; round 2 received /assets/missing-boss.png!
      expect(receivedRepairDetails[1]?.join("\n")).toContain("/src/main.js:12:5");
      expect(receivedRepairDetails[2]?.join("\n")).toContain("/assets/missing-boss.png");
      // Playable v2 on disk & ledger was NEVER overwritten!
      expect(ledger.getProject(project.projectId)!.pointers.previewRev).toBe(2);
      expect(await readFile(path.join(ws, "src", "main.ts"), "utf8")).toBe(
        "export const mode = 'repaired-dark-v2';\n",
      );
    } finally {
      ledger.close();
      mockBehavior.webglContextLost = false;
      mockBehavior.completedRequests = [];
      mockBehavior.cdpException = null;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("item339 Suite 1.1.0: routes finite terminal/wheel profiles away from fastSmoke, aggregates 1.1.0 terminal+wheel evidence, fails on missing checkpoint PNGs, and cleans up all windows on cancellation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-electron-110-"));
    const outDir = path.join(root, "artifact");
    try {
      const html = "<!doctype html><html><body><canvas></canvas></body></html>";
      const htmlBytes = Buffer.from(html, "utf8");
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, "index.html"), htmlBytes);
      const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "three-3d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [{ path: "index.html", bytes: htmlBytes.byteLength, sha256Hex: sha256Hex(htmlBytes), contentType: "text/html; charset=utf-8" }],
        totalBytes: htmlBytes.byteLength,
      });
      const artifact: BuiltArtifact = { manifest: canonicalManifest, artifactDigestHex, artifactDigestLabel, outDir, durationMs: 1, warnings: [] };

      const finiteContract: TerminalPlaytest = {
        kind: "finite",
        requireRestartAfterOutcome: true,
        outcomes: [
          {
            outcome: "cleared",
            action: "Accelerate across finish line",
            expected: "Crosses finish line and opens outcome dialog",
            setup: { hookId: "near_finish" },
            desktop: [{ type: "key", code: "KeyW", holdMs: 60 }],
            mobile: [{ type: "tap", at: { target: "throttle" }, holdMs: 60 }],
            metric: { name: "ringsPassed", equals: 3 },
            settleMs: 50,
          },
        ],
      };

      const runner = new ElectronPlaytestRunner();
      expect(runner.suiteVersion).toBe(PLAYTEST_SUITE_VERSION);
      expect(runner.suiteVersion).toBe("1.1.0");

      // 1. Endless terminalPlaytest STILL allows fastSmoke!
      mockPngBytes.bytes = makeRichPng(1280, 720);
      browserWindowInstances.count = 0;
      browserWindowInstances.destroyedCount = 0;
      const endlessProfile: PlaytestProfile = {
        engineId: "three-3d",
        gameplayMode: "action",
        requiresPressMakeHook: true,
        requiresWebGL: false,
        requireHardware3D: false,
        requireAudioResponse: false,
        allowSmokePromotion: false,
        bootTimeoutMs: 5000,
        defaultSeed: 42,
        defaultSceneId: "main",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        mandatoryAssertions: ["boot_no_errors"],
        terminalPlaytest: { kind: "endless" },
        waivedConsolePatterns: [],
      };
      const inputs: string[] = [];
      const boot = () => runner.probeBoot({
        artifact, profile: { ...endlessProfile, requiresFourWheelRotation: true, terminalPlaytest: finiteContract,
          uiCraftProfile: "fighting-ui-v1" },
        seed: 42, startSceneId: "main", evidenceOutputDir: path.join(root, "ev-boot"), evidenceBaseDir: root,
      });
      mockBehavior.phase = "menu";
      mockBehavior.customHarness = { cdp: (method) => { if (method.startsWith("Input.dispatch")) inputs.push(method); } };
      try {
        const result = await boot();
        expect(result).toMatchObject({ rendered: true, contextLost: false, sceneMatched: true, pageErrors: [], consoleErrors: [] });
        expect(result).not.toHaveProperty("smokePromotionAuthorized");
        expect(result).not.toHaveProperty("promotable");
        expect(browserWindowInstances.count).toBe(1);
        mockBehavior.webglContextLost = true;
        expect(await boot()).toMatchObject({ contextLost: true, rendered: false });
        expect(inputs).toEqual([]);
      } finally {
        mockBehavior.customHarness = null;
        mockBehavior.phase = "playing";
        mockBehavior.webglContextLost = false;
        browserWindowInstances.count = 0;
        browserWindowInstances.destroyedCount = 0;
      }

      const endlessSmoke = await runner.run({
        artifact,
        profile: endlessProfile,
        seed: 42,
        startSceneId: "main",
        evidenceOutputDir: path.join(root, "ev-endless-smoke"),
        evidenceBaseDir: root,
        fastSmoke: true,
      });
      expect(endlessSmoke.testSuiteVersion).toBe("1.1.0");
      expect(endlessSmoke.verificationLevel).toBe("boot_smoke_only");
      expect(browserWindowInstances.count).toBe(1);

      // Helper harness simulating full-gate control + input + terminal active/idle + wheel windows
      const makeFullGateHarness = (opts: {
        failOutcomeCapture?: boolean;
        abortOnWindowCount?: { count: number; ac: AbortController };
      }) => {
        const frameA = makeRichPng(1280, 720);
        const portrait = makeRichPng(390, 844);
        const frameB = (() => {
          const rgba = new Uint8Array(1280 * 720 * 4);
          for (let y = 0; y < 720; y++) {
            for (let x = 0; x < 1280; x++) {
              const idx = (y * 1280 + x) * 4;
              rgba[idx] = ((x + 90) * 5) & 255;
              rgba[idx + 1] = ((y + 60) * 3) & 255;
              rgba[idx + 2] = 60;
              rgba[idx + 3] = 255;
            }
          }
          return encodePngRgba({ width: 1280, height: 720, rgba });
        })();
        let paintFlip = 0;
        const quatFromAxis = (axis: "x" | "y", angle: number): [number, number, number, number] => {
          const half = angle / 2;
          const s = Math.sin(half);
          const c = Math.cos(half);
          return axis === "x" ? [s, 0, 0, c] : [0, s, 0, c];
        };
        const getWinState = (win: { state: Record<string, unknown> }) => {
          if (!win.state.init) {
            win.state.init = true;
            win.state.phase = "menu";
            win.state.tick = 0;
            win.state.playerX = 160;
            win.state.playerY = 220;
            win.state.ringsPassed = 0;
            win.state.carZ = 0;
            win.state.spinRad = 0;
            win.state.steerRad = 0;
            win.state.gasHeld = false;
            win.state.rightHeld = false;
            win.state.setupDone = false;
            win.state.outcomeDialogOpen = false;
            win.state.recentEvents = [] as string[];
            win.state.deliveryTick = null as number | null;
          }
          return win.state as {
            phase: "menu" | "playing" | "cleared";
            tick: number;
            playerX: number;
            playerY: number;
            ringsPassed: number;
            carZ: number;
            spinRad: number;
            steerRad: number;
            gasHeld: boolean;
            rightHeld: boolean;
            setupDone: boolean;
            outcomeDialogOpen: boolean;
            recentEvents: string[];
            deliveryTick: number | null;
          };
        };
        const stepWin = (st: ReturnType<typeof getWinState>, ticks = 1) => {
          if (st.phase !== "playing") return;
          for (let i = 0; i < ticks; i++) {
            st.tick += 1;
            if (st.gasHeld) {
              st.carZ -= 0.25;
              st.spinRad += 0.35;
              st.playerY -= 1.2;
            }
            if (st.rightHeld) {
              st.playerX += 3.5;
              st.steerRad = 0.32;
            }
            if (st.setupDone && st.gasHeld && st.tick >= 6) {
              st.phase = "cleared";
              st.ringsPassed = 3;
              st.recentEvents = ["finish_crossed"];
              st.outcomeDialogOpen = true;
              break;
            }
          }
        };
        const makeSnap = (st: ReturnType<typeof getWinState>) => ({
          schemaVersion: 1,
          phase: st.phase,
          tick: st.tick,
          seed: 42,
          sceneId: "circuit",
          metrics: {
            score: st.gasHeld ? 10 : 0,
            hull: 3,
            maxHull: 3,
            ringsPassed: st.ringsPassed,
            upgradeCount: 0,
            boostCharge: 1,
            playerX: st.playerX,
            playerY: st.playerY,
            audioMuted: false,
            audioUnlocked: true,
            audioContextState: "running",
            audioCueCount: 1,
            audioPeakDelta: 0.2,
          },
          recentEvents: [...st.recentEvents],
          objects: [],
        });

        return {
          onWindowCreated: (w: { id: number }) => {
            if (opts.abortOnWindowCount && w.id >= opts.abortOnWindowCount.count) {
              opts.abortOnWindowCount.ac.abort();
            }
          },
          paintOverride: (win: { state: Record<string, unknown>; width?: number }) => {
            if (win.width === 390) return portrait;
            const st = getWinState(win);
            if (opts.failOutcomeCapture && st.outcomeDialogOpen) {
              return null;
            }
            if (st.setupDone || st.recentEvents.includes("game_restart")) {
              return st.outcomeDialogOpen ? frameB : frameA;
            }
            paintFlip += 1;
            return paintFlip % 2 === 0 ? frameB : frameA;
          },
          cdp: (method: string, params: Record<string, unknown> | undefined, win: { state: Record<string, unknown> }) => {
            const st = getWinState(win);
            if (method === "Input.dispatchTouchEvent" && params?.type === "touchStart" && st.phase === "playing") {
              st.deliveryTick ??= st.tick;
              st.gasHeld = true;
            }
            if ((method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") ||
                (method === "Input.dispatchTouchEvent" && params?.type === "touchEnd")) {
              const x = Number(params.x ?? 0);
              const y = Number(params.y ?? 0);
              if (st.phase === "menu") {
                st.phase = "playing";
                st.tick = 1;
              } else if (st.outcomeDialogOpen && x === 640 && y === 420) {
                st.phase = "playing";
                st.tick = 1;
                st.ringsPassed = 0;
                st.carZ = 0;
                st.setupDone = false;
                st.gasHeld = false;
                st.rightHeld = false;
                st.outcomeDialogOpen = false;
                st.recentEvents = ["game_restart"];
              }
            }
            if (method === "Input.dispatchKeyEvent") {
              const code = String(params?.code ?? "");
              const down = params?.type === "rawKeyDown";
              if (down && st.phase === "playing" && st.deliveryTick === null) {
                st.deliveryTick = st.tick;
              }
              if (code === "KeyW" || code === "ArrowUp" || code === "Space") {
                st.gasHeld = down;
                if (down && st.setupDone) stepWin(st, 6);
              }
              if (code === "KeyD" || code === "ArrowRight") st.rightHeld = down;
              if (code === "KeyR" && down) {
                st.phase = "playing";
                st.tick = 1;
                st.playerX = 160;
                st.playerY = 220;
                st.gasHeld = false;
                st.rightHeld = false;
                st.deliveryTick = null;
                st.recentEvents = [];
              }
            }
          },
          evaluate: (expr: string, win: { state: Record<string, unknown> }) => {
            const st = getWinState(win);
            if (expr.includes("webgl2Available") || expr.includes("__pmReadDeliveryHealth") || expr.includes("await h.isReady()")) {
              return { handled: false };
            }
            if (expr.includes("prepareTerminalScenario")) {
              st.setupDone = true;
              return { handled: true, value: { invoked: true, snapshot: makeSnap(st) } };
            }
            if (expr.includes("visibleOutcomeDialogCount")) {
              return {
                handled: true,
                value: {
                  visibleOutcomeDialogCount: st.outcomeDialogOpen ? 1 : 0,
                  outcomeOwner: st.outcomeDialogOpen ? "shell" : "unknown",
                  visibleErrorOverlay: false,
                  restartButton: st.outcomeDialogOpen
                    ? { found: true, clickable: true, x: 640, y: 420, selectorHint: "#btn-restart" }
                    : { found: false, clickable: false, x: 0, y: 0, selectorHint: "" },
                  dialogTags: st.outcomeDialogOpen ? ["#shell-outcome"] : [],
                },
              };
            }
            if (expr.includes("__PRESSMAKE_VEHICLE_WHEEL_RIGS__")) {
              const positions: Record<string, [number, number, number]> = {
                fl: [-0.85, 0.35, st.carZ - 1.5],
                fr: [0.85, 0.35, st.carZ - 1.5],
                rl: [-0.88, 0.35, st.carZ + 1.45],
                rr: [0.88, 0.35, st.carZ + 1.45],
              };
              return {
                handled: true,
                value: {
                  probeDetected: true,
                  heroDetected: true,
                  heroWorldPos: [0, 0, st.carZ],
                  heroWorldQuat: [0, 0, 0, 1],
                  usedFallbackOrAccentOnly: false,
                  wheels: (["fl", "fr", "rl", "rr"] as const).map((role) => {
                    const isFront = role.startsWith("f");
                    const steerQ = isFront ? quatFromAxis("y", st.steerRad) : [0, 0, 0, 1];
                    const spinQ = quatFromAxis("x", st.spinRad);
                    return {
                      role,
                      spinNodeName: `Wheel_${role}_spin_pivot`,
                      steerNodeName: `Wheel_${role}_steer_pivot`,
                      spinNodeId: `spin-${role}`,
                      steerNodeId: `steer-${role}`,
                      hasVisibleGeometry: true,
                      isFallbackOrAccent: false,
                      spinLocalQuat: spinQ,
                      steerLocalQuat: steerQ,
                      spinWorldQuat: spinQ,
                      steerWorldQuat: steerQ,
                      spinWorldPos: positions[role],
                      caliper: {
                        id: `caliper-${role}`,
                        name: `caliper_${role}`,
                        hasVisibleGeometry: true,
                        localQuat: [0, 0, 0, 1],
                        worldQuat: steerQ,
                      },
                    };
                  }),
                },
              };
            }
            if (expr.includes("__pmSamples?.at(-1)")) {
              stepWin(st, 35);
              return { handled: true, value: { tick: st.tick, phase: st.phase } };
            }
            if (expr.includes("__pmSampleNow")) {
              const pts = Array.from({ length: 30 }, (_, idx) => {
                const tick = idx + 1;
                const moved = st.deliveryTick !== null && tick > st.deliveryTick;
                return {
                  schemaVersion: 1,
                  phase: "playing",
                  tick,
                  seed: 42,
                  sceneId: "circuit",
                  metrics: {
                    score: moved ? 15 : 0,
                    hull: 3,
                    maxHull: 3,
                    ringsPassed: 0,
                    upgradeCount: 0,
                    boostCharge: 1,
                    playerX: moved ? 160 + (tick - st.deliveryTick!) * 4 : 160,
                    playerY: 220,
                  },
                  recentEvents: [],
                  objects: [],
                };
              });
              return { handled: true, value: { samples: pts, errors: [] } };
            }
            if (expr.includes("window.__pmInputDelivery")) {
              return {
                handled: true,
                value: st.deliveryTick !== null ? { tick: st.deliveryTick, recentEvents: [], snapshot: makeSnap(st) } : null,
              };
            }
            if (expr.includes("elementFromPoint")) {
              if (expr.includes("#btn-start")) {
                return { handled: true, value: { found: true, visible: st.phase === "menu", enabled: true, x: 640, y: 360 } };
              }
              return { handled: true, value: { found: false, visible: false, enabled: false, x: 0, y: 0 } };
            }
            if (expr.includes("window.__pmInputDelivery = null") || expr.includes("window.__pmRecActive") || expr.includes("__pmStopQualityWindow") || expr.includes("window.__pmSamples = []")) {
              return { handled: true, value: undefined };
            }
            if (expr.includes("typeof window.__PRESSMAKE__.step") || expr.includes("typeof window.__pmCaptureGameplayAuditFrame")) {
              return { handled: true, value: false };
            }
            if (expr.includes("window.__PRESSMAKE__ && window.__PRESSMAKE__.getSnapshot") || expr.includes("window.__PRESSMAKE__?.getSnapshot?.()")) {
              stepWin(st, 2);
              return { handled: true, value: makeSnap(st) };
            }
            return { handled: false };
          },
        };
      };

      // 2. Finite terminalPlaytest + requiresFourWheelRotation routes away from fastSmoke into full_gate and aggregates 1.1.0 evidence!
      mockPngBytes.bytes = makeRichPng(1280, 720);
      browserWindowInstances.count = 0;
      browserWindowInstances.destroyedCount = 0;
      mockBehavior.customHarness = makeFullGateHarness({});
      const strictProfile: PlaytestProfile = {
        engineId: "three-3d",
        gameplayMode: "action",
        requiresPressMakeHook: true,
        requiresWebGL: false,
        requireHardware3D: false,
        requireAudioResponse: false,
        allowSmokePromotion: false,
        bootTimeoutMs: 5000,
        defaultSeed: 42,
        defaultSceneId: "circuit",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        mandatoryAssertions: [
          "boot_no_errors",
          "seed_and_scene_bound",
          "start_transitions_to_playing",
          "real_input_moves_player",
          "restart_resets_state_cleanly",
          "no_horizontal_overflow",
        ],
        terminalPlaytest: finiteContract,
        requiresFourWheelRotation: true,
        waivedConsolePatterns: [],
      };
      const fullEvidence = await runner.run({
        artifact,
        profile: strictProfile,
        seed: 42,
        startSceneId: "circuit",
        evidenceOutputDir: path.join(root, "ev-full-110"),
        evidenceBaseDir: root,
        // Even when caller requests fastSmoke: true, finite terminal + wheel profile MUST route to full_gate!
        fastSmoke: true,
      });
      expect(fullEvidence.testSuiteVersion).toBe("1.1.0");
      expect(
        fullEvidence.verificationLevel,
        JSON.stringify({
          assertions: fullEvidence.assertions,
          terminal: fullEvidence.terminalEvidence,
          wheel: fullEvidence.wheelRotationEvidence,
          consoleErrors: fullEvidence.consoleErrors,
          pageErrors: fullEvidence.pageErrors,
        }),
      ).toBe("gameplay_verified");
      expect(fullEvidence.promotable).toBe(true);
      expect(fullEvidence.terminalEvidence).toHaveLength(1);
      expect(fullEvidence.terminalEvidence?.[0]).toMatchObject({
        viewportId: "desktop",
        outcome: "cleared",
        passed: true,
        restartedCleanly: true,
        visibleOutcomeDialogCount: 1,
      });
      expect(fullEvidence.wheelRotationEvidence).toHaveLength(1);
      expect(fullEvidence.wheelRotationEvidence?.[0]).toMatchObject({
        viewportId: "desktop",
        wheelCount: 4,
        passed: true,
        usedFallbackOrAccentOnly: false,
      });
      expect(fullEvidence.assertions.find((a) => a.id === "terminal_outcome_reachable")?.passed).toBe(true);
      expect(fullEvidence.assertions.find((a) => a.id === "vehicle_wheel_rotation")?.passed).toBe(true);
      expect(browserWindowInstances.destroyedCount).toBe(browserWindowInstances.count);

      // 2b. Under visual-review-v2, ElectronPlaytestRunner emits a digest-bound visualReviewEvidence manifest + verifiable PNG frames!
      browserWindowInstances.count = 0;
      browserWindowInstances.destroyedCount = 0;
      const harness = makeFullGateHarness({});
      const timingEvents: string[] = [];
      mockBehavior.customHarness = {
        ...harness,
        evaluate(expr, win) {
          if (expr === IN_PAGE_PAUSE_ACTION_TIMING_FN) timingEvents.push("pause-" + win.width);
          if (expr === IN_PAGE_FINISH_ACTION_TIMING_FN) timingEvents.push("finish-" + win.width);
          return harness.evaluate(expr, win);
        },
        paintOverride(win) {
          if (timingEvents.at(-1) === "pause-" + win.width) timingEvents.push("capture-" + win.width);
          return harness.paintOverride(win);
        },
      };
      const v2EvDir = path.join(root, "ev-full-visual-v2");
      const v2Evidence = await runner.run({
        artifact,
        profile: {
          ...strictProfile,
          viewports: [...strictProfile.viewports, { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true }],
          visualGateMode: "visual-review-v2",
        },
        seed: 42,
        startSceneId: "circuit",
        evidenceOutputDir: v2EvDir,
        evidenceBaseDir: root,
      });
      expect(v2Evidence.visualGateMode).toBe("visual-review-v2");
      expect(timingEvents).toEqual(["pause-1280", "capture-1280", "finish-1280",
        "pause-390", "capture-390", "finish-390"]);
      expect(v2Evidence.visualDeliveryStatus).toBe("pending_visual_review");
      expect(v2Evidence.visualReviewEvidence).toBeDefined();
      expect(v2Evidence.visualReviewEvidence!.artifactDigestHex).toBe(artifact.artifactDigestHex);
      expect(v2Evidence.visualReviewEvidence!.frames.length).toBeGreaterThanOrEqual(1);
      const manifestOnDisk = JSON.parse(
        await readFile(path.join(v2EvDir, "visual-review-manifest.json"), "utf8"),
      );
      expect(manifestOnDisk).toEqual(v2Evidence.visualReviewEvidence);
      const mobile = JSON.parse(await readFile(path.join(v2EvDir, "visual-review-manifest-mobile.json"), "utf8"));
      expect(v2Evidence.visualReviewManifests).toEqual([manifestOnDisk, mobile]);
      expect(mobile.viewport).toEqual({ id: "mobile", width: 390, height: 844, dpr: 1 });
      expect(mobile.artifactDigestHex).toBe(artifact.artifactDigestHex);
      expect(mobile.inputTraceDigest).toBe(manifestOnDisk.inputTraceDigest);
      expect((await verifyVisualReviewEvidenceManifestFiles(mobile, root)).ok).toBe(true);
      const verifiedFrames = await verifyVisualReviewEvidenceManifestFiles(
        v2Evidence.visualReviewEvidence!,
        root,
      );
      expect(verifiedFrames.ok, verifiedFrames.errors.join("; ")).toBe(true);
      expect(verifiedFrames.verifiedFrames).toBe(v2Evidence.visualReviewEvidence!.frames.length);
      expect(v2Evidence.gpuCapabilityProbe).toBeDefined();
      expect(["webgpu", "webgpu-force-webgl", "webgl2", "unavailable"]).toContain(
        v2Evidence.gpuCapabilityProbe?.activeBackend,
      );
      expect(browserWindowInstances.destroyedCount).toBe(browserWindowInstances.count);

      // Interrupt the first viewport at boot and the next after its successful control run.
      browserWindowInstances.count = 0;
      browserWindowInstances.destroyedCount = 0;
      let desktopLoads = 0;
      mockBehavior.customHarness = {
        ...makeFullGateHarness({}),
        onDocumentLoad(url, win) {
          if (win.width === 1280 && ++desktopLoads === 1) return;
          const error = "net::ERR_INTERNET_DISCONNECTED";
          mockWebRequestListeners.onErrorOccurred?.({ url, resourceType: "mainFrame", error });
          if (win.width === 1280) {
            mockWebRequestListeners.onErrorOccurred?.({ url: new URL("/sprite.png", url).href, resourceType: "image", error });
          }
          throw Object.assign(new Error("Failed to load " + url), { code: "ERR_INTERNET_DISCONNECTED" });
        },
      };
      const interrupted = await runner.run({
        artifact,
        profile: {
          ...strictProfile,
          viewports: [{ id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true }, ...strictProfile.viewports],
        },
        seed: 42,
        startSceneId: "circuit",
        evidenceOutputDir: path.join(root, "ev-interrupted"),
        evidenceBaseDir: root,
      });
      expect(interrupted).toMatchObject({
        promotable: false, verificationLevel: "failed", pageErrors: [],
        consoleErrors: [expect.stringContaining("/sprite.png")],
        qualityAssessment: { tier: "unverified", rejectionReasons: [] },
      });
      expect(interrupted.assertions.filter(a => !a.passed)).toHaveLength(2);
      for (const [viewportId, phase] of [["mobile", "control"], ["desktop", "input"]]) {
        const failure = interrupted.assertions.find(a => !a.passed && a.viewportId === viewportId);
        expect(failure).toMatchObject({ id: "playtest_navigation", mandatory: true });
        expect(failure?.message).toContain(phase + " navigation failed: net::ERR_INTERNET_DISCONNECTED.");
        expect(failure?.message).toContain("not measured");
        expect(failure?.message).not.toContain("127.0.0.1");
      }
      const passed = interrupted.assertions.filter(a => a.passed);
      expect(passed.every(a => a.viewportId === "desktop")).toBe(true);
      expect(passed.map(a => a.id).sort()).toEqual([
        "boot_no_errors", "no_horizontal_overflow", "seed_and_scene_bound", "start_transitions_to_playing",
      ]);
      expect(browserWindowInstances.count).toBe(3);
      expect(browserWindowInstances.destroyedCount).toBe(3);

      // 3. Missing outcome PNG capture MUST fail terminal run and MUST NOT append missing frame to contactSheetPaths!
      browserWindowInstances.count = 0;
      browserWindowInstances.destroyedCount = 0;
      mockBehavior.customHarness = makeFullGateHarness({ failOutcomeCapture: true });
      const missingPngEv = await runner.run({
        artifact,
        profile: strictProfile,
        seed: 42,
        startSceneId: "circuit",
        evidenceOutputDir: path.join(root, "ev-missing-png"),
        evidenceBaseDir: root,
      });
      expect(missingPngEv.promotable).toBe(false);
      expect(missingPngEv.terminalEvidence?.[0]?.passed).toBe(false);
      expect(missingPngEv.terminalEvidence?.[0]?.outcomeScreenshotPath).toBeUndefined();
      expect(missingPngEv.contactSheetPaths.some((p) => p.includes("terminal-cleared-outcome.png"))).toBe(false);
      expect(browserWindowInstances.destroyedCount).toBe(browserWindowInstances.count);

      // 4. Mid-run AbortSignal cancellation MUST reject with AbortError and destroy EVERY opened BrowserWindow!
      browserWindowInstances.count = 0;
      browserWindowInstances.destroyedCount = 0;
      const cancelAc = new AbortController();
      mockBehavior.customHarness = makeFullGateHarness({ abortOnWindowCount: { count: 3, ac: cancelAc } });
      await expect(
        runner.run({
          artifact,
          profile: strictProfile,
          seed: 42,
          startSceneId: "circuit",
          evidenceOutputDir: path.join(root, "ev-cancel"),
          evidenceBaseDir: root,
          signal: cancelAc.signal,
        }),
      ).rejects.toThrow(/cancelled/i);
      expect(browserWindowInstances.count).toBeGreaterThanOrEqual(3);
      expect(browserWindowInstances.destroyedCount).toBe(browserWindowInstances.count);
    } finally {
      mockBehavior.customHarness = null;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Y2: relaxes runner fallback deadline to 180_000 ms and default CDP call timeout to 15_000 ms", async () => {
    expect(ELECTRON_PLAYTEST_RUNNER_DEADLINE_MS).toBe(180_000);
    expect(ELECTRON_PLAYTEST_DEFAULT_CDP_TIMEOUT_MS).toBe(15_000);

    mockPngBytes.bytes = makeRichPng(1280, 720);
    mockPngBytes.clamped = null;
    const scheduledDelays: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (typeof delay === "number") scheduledDelays.push(delay);
      return origSetTimeout(fn as (...a: unknown[]) => void, delay, ...args);
    }) as typeof setTimeout);
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-electron-y2-"));
    const outDir = path.join(root, "artifact");
    const evidenceDir = path.join(root, "evidence");
    try {
      const htmlBytes = Buffer.from("<!doctype html><html><body><canvas></canvas></body></html>", "utf8");
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, "index.html"), htmlBytes);
      const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [
          {
            path: "index.html",
            bytes: htmlBytes.byteLength,
            sha256Hex: sha256Hex(htmlBytes),
            contentType: "text/html; charset=utf-8",
          },
        ],
        totalBytes: htmlBytes.byteLength,
      });
      const artifact: BuiltArtifact = {
        manifest: canonicalManifest,
        artifactDigestHex,
        artifactDigestLabel,
        outDir,
        durationMs: 1,
        warnings: [],
      };
      const profile: PlaytestProfile = {
        engineId: "phaser-2d",
        gameplayMode: "action",
        requiresPressMakeHook: true,
        requiresWebGL: false,
        requireHardware3D: false,
        requireAudioResponse: false,
        allowSmokePromotion: true,
        bootTimeoutMs: 5_000,
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        mandatoryAssertions: ["boot_no_errors"],
        defaultSeed: 1,
        defaultSceneId: "main",
      };
      const runner = new ElectronPlaytestRunner();
      await runner.run({
        artifact,
        profile,
        seed: 1,
        startSceneId: "main",
        evidenceOutputDir: evidenceDir,
        fastSmoke: true,
      });
      expect(scheduledDelays).toContain(180_000);
      expect(scheduledDelays).not.toContain(90_000);
      expect(scheduledDelays).toContain(15_000);
      expect(scheduledDelays).not.toContain(10_000);
    } finally {
      timeoutSpy.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("item354 proves pre-restart gesture-unlock audio across non-3D and 3D engines in Electron (retained unlock, clean relock, recovered control, silent/missing/mute/cue-leak failures, and exemptions)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-electron-item354-"));
    const outDir = path.join(root, "artifact");
    await mkdir(outDir, { recursive: true });
    const htmlBytes = Buffer.from("<!doctype html><html><body><canvas></canvas></body></html>", "utf8");
    await writeFile(path.join(outDir, "index.html"), htmlBytes);

    const makeArtifact = (engineId: "phaser-2d" | "three-3d"): BuiltArtifact => {
      const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId,
        entry: "index.html",
        servingProfile: "standard-static",
        files: [{ path: "index.html", bytes: htmlBytes.byteLength, sha256Hex: sha256Hex(htmlBytes), contentType: "text/html; charset=utf-8" }],
        totalBytes: htmlBytes.byteLength,
      });
      return { manifest: canonicalManifest, artifactDigestHex, artifactDigestLabel, outDir, durationMs: 1, warnings: [] };
    };

    const frameA = makeRichPng(1280, 720);
    const frameB = (() => {
      const rgba = new Uint8Array(1280 * 720 * 4);
      for (let y = 0; y < 720; y++) {
        for (let x = 0; x < 1280; x++) {
          const idx = (y * 1280 + x) * 4;
          rgba[idx] = ((x + 110) * 5) & 255;
          rgba[idx + 1] = ((y + 70) * 3) & 255;
          rgba[idx + 2] = 40;
          rgba[idx + 3] = 255;
        }
      }
      return encodePngRgba({ width: 1280, height: 720, rgba });
    })();
    const portraitA = makeRichPng(390, 844);
    const portraitB = (() => {
      const rgba = new Uint8Array(390 * 844 * 4);
      for (let y = 0; y < 844; y++) {
        for (let x = 0; x < 390; x++) {
          const idx = (y * 390 + x) * 4;
          rgba[idx] = ((x + 70) * 7) & 255;
          rgba[idx + 1] = ((y + 40) * 5) & 255;
          rgba[idx + 2] = 30;
          rgba[idx + 3] = 255;
        }
      }
      return encodePngRgba({ width: 390, height: 844, rgba });
    })();

    const runScenario = async (opts: {
      tag: string;
      engineId: "phaser-2d" | "three-3d";
      viewports?: PlaytestProfile["viewports"];
      relockOnRestart?: boolean;
      missingHostAudio?: boolean;
      silentGraph?: boolean;
      muteAfterUnlock?: boolean;
      muteBeforeRestart?: boolean;
      leakCueOnRestart?: boolean;
      sparseInitialControl?: boolean;
      replayRegression?: boolean;
      failRetryHostAudio?: boolean;
      postResetInflatedPeak?: number;
      requireAudioResponse?: boolean;
    }) => {
      let winSeq = 0;
      let paintToggle = 0;
      const prematureInputs: string[] = [];
      const neverUnlockedHost = {
        contextsCreated: 0, contextStates: [], destinationConnections: 0,
        runningSamples: 0, renderedSeconds: 0, peak: 0, meanRms: 0, maxRms: 0, activeTriggers: 0,
      };
      const unlockedAudibleHost = {
        contextsCreated: 1, contextStates: ["running"], destinationConnections: 2,
        runningSamples: 12, renderedSeconds: 0.42, peak: 0.38, meanRms: 0.11, maxRms: 0.22, activeTriggers: 2,
      };
      const silentHost = {
        contextsCreated: 1, contextStates: ["running"], destinationConnections: 1,
        runningSamples: 12, renderedSeconds: 0.42, peak: 0, meanRms: 0, maxRms: 0, activeTriggers: 0,
      };

      const getState = (win: { state: Record<string, unknown> }) => {
        if (!win.state.init) {
          winSeq += 1;
          win.state.init = true;
          win.state.seq = winSeq;
          win.state.tick = 1;
          win.state.soundStarted = false;
          win.state.audioUnlocked = false;
          win.state.audioContextState = "locked";
          win.state.audioMuted = true;
          win.state.audioCueCount = 0;
          win.state.audioOutputPeak = 0;
          win.state.deliveryTick = null as number | null;
          win.state.restarted = false;
          win.state.isControl = winSeq % 2 === 1 && !opts.sparseInitialControl ? true : winSeq === 1;
          win.state.isRetryControl = opts.sparseInitialControl && winSeq === 3;
        }
        return win.state as {
          seq: number;
          tick: number;
          soundStarted: boolean;
          audioUnlocked: boolean;
          audioContextState: string;
          audioMuted: boolean;
          audioCueCount: number;
          audioOutputPeak: number;
          deliveryTick: number | null;
          restarted: boolean;
          isRetryControl: boolean;
        };
      };

      const makeSnap = (st: ReturnType<typeof getState>, tickOverride?: number, overrides?: Partial<Record<string, unknown>>) => {
        const effectiveSoundStarted =
          overrides && "soundStarted" in overrides ? Boolean(overrides.soundStarted) : st.soundStarted;
        return {
          schemaVersion: 1,
          phase: "playing",
          tick: tickOverride ?? st.tick,
          seed: 42,
          sceneId: "storm",
          recentEvents: [],
          objects: [
            { objectId: "canoe", sceneId: "storm", kind: "actor", label: "Canoe", screenBounds: { x: effectiveSoundStarted ? 0.55 : 0.4, y: 0.5, w: 0.14, h: 0.1 } },
          ],
          metrics: {
            score: 0,
            soundStarted: st.soundStarted,
            audioUnlocked: st.audioUnlocked,
            audioContextState: st.audioContextState,
            audioMuted: st.audioMuted,
            audioCueCount: st.audioCueCount,
            audioOutputPeak: st.audioOutputPeak,
            ...overrides,
          },
        };
      };

      mockBehavior.phase = "playing";
      mockBehavior.startVisible = false;
      mockBehavior.bootReady = true;
      mockBehavior.webglContextLost = false;
      mockBehavior.completedRequests = [];
      mockBehavior.cdpException = null;
      mockPngBytes.bytes = frameA;
      mockPngBytes.clamped = undefined;
      browserWindowInstances.count = 0;

      mockBehavior.customHarness = {
        paintOverride: (win) => {
          paintToggle += 1;
          if (win.width === 390) return paintToggle % 2 === 0 ? portraitB : portraitA;
          return paintToggle % 2 === 0 ? frameB : frameA;
        },
        cdp: (method, params, win) => {
          const st = getState(win);
          // The game already reports playing. Neither an idle window nor a
          // replay waiting for its first tracked action may unlock it early.
          if (!win.state.armed && method.startsWith("Input.dispatch")) {
            prematureInputs.push(`window ${st.seq}: ${method} ${params?.type}`);
          }
          const triggerUnlock = () => {
            // The quality pass replays this gesture after restart. Advance
            // from the live clock instead of jumping back to the first input.
            st.deliveryTick = st.restarted ? st.tick : 20;
            st.tick = st.deliveryTick + 2;
            st.soundStarted = true;
            st.audioUnlocked = true;
            st.audioContextState = "running";
            st.audioMuted = Boolean(opts.muteAfterUnlock);
            st.audioCueCount = 2;
            st.audioOutputPeak = 0.38;
          };
          const triggerRestart = () => {
            st.restarted = true;
            st.tick = 1;
            st.soundStarted = false;
            st.audioCueCount = opts.leakCueOnRestart ? 2 : 0;
            if (opts.relockOnRestart) {
              st.audioUnlocked = false;
              st.audioContextState = "locked";
              st.audioMuted = true;
              st.audioOutputPeak = 0;
            } else {
              st.audioOutputPeak = 0;
            }
          };
          if (method === "Input.dispatchKeyEvent" && params?.type === "rawKeyDown") {
            const code = String(params.code ?? "");
            if (code === "KeyM") triggerUnlock();
            else if (code === "KeyR") triggerRestart();
          }
          if (method === "Input.dispatchMouseEvent" && params?.type === "mousePressed") {
            const x = Number(params.x ?? 0);
            const y = Number(params.y ?? 0);
            if (Math.abs(x - 320) <= 20 && Math.abs(y - 38) <= 20) triggerRestart();
          }
          if (method === "Input.dispatchTouchEvent" && params?.type === "touchStart") {
            const pt = (params.touchPoints as Array<{ x: number; y: number }> | undefined)?.[0];
            const x = Number(pt?.x ?? -1);
            const y = Number(pt?.y ?? -1);
            if (Math.abs(x - 52) <= 15 && Math.abs(y - 38) <= 15) triggerUnlock();
            else if (Math.abs(x - 320) <= 20 && Math.abs(y - 38) <= 20) triggerRestart();
          }
        },
        evaluate: (expr, win) => {
          const st = getState(win);
          if (expr === IN_PAGE_ARM_INPUT_DELIVERY_FN) win.state.armed = true;
          if (expr.includes("webgl2Available") || expr.includes("__pmReadDeliveryHealth") || expr.includes("await h.isReady()")) {
            return { handled: false };
          }
          if (expr.includes("__PRESSMAKE_HOST_AUDIO_PROBE__")) {
            if (opts.missingHostAudio) return { handled: true, value: null };
            if (st.isRetryControl && opts.failRetryHostAudio) return { handled: true, value: null };
            if (st.restarted && opts.postResetInflatedPeak !== undefined) {
              return {
                handled: true,
                value: {
                  ...unlockedAudibleHost,
                  contextStates: opts.relockOnRestart ? ["suspended"] : ["running"],
                  peak: opts.postResetInflatedPeak,
                  activeTriggers: 9,
                },
              };
            }
            if (st.deliveryTick !== null) {
              if (!st.restarted && opts.muteBeforeRestart) st.audioMuted = true;
              return { handled: true, value: opts.silentGraph ? silentHost : unlockedAudibleHost };
            }
            return { handled: true, value: neverUnlockedHost };
          }
          if (expr.includes("data-pm-action") && expr.includes("sound")) {
            return { handled: true, value: { x: 52, y: 38 } };
          }
          if (expr.includes("elementFromPoint") && expr.includes("restart")) {
            return { handled: true, value: { found: true, visible: true, enabled: true, x: 320, y: 38 } };
          }
          if (expr.includes("elementFromPoint")) {
            return { handled: true, value: { found: false, visible: false, enabled: false, canvas: true, x: 32, y: 32 } };
          }
          if (expr.includes("__pmSampleNow")) {
            if (st.restarted) {
              const pts = [20, 21, 22, 23, 36].map((t) => makeSnap(st, t));
              return { handled: true, value: { samples: pts, errors: [] } };
            }
            if (st.deliveryTick !== null) {
              const pre = makeSnap(st, 20, {
                soundStarted: false, audioUnlocked: false, audioContextState: "locked", audioMuted: true, audioCueCount: 0, audioOutputPeak: 0,
              });
              const postTicks = [21, 22, 23].map((t) => makeSnap(st, t));
              return { handled: true, value: { samples: [pre, ...postTicks], errors: [] } };
            }
            // Control run: if sparseInitialControl and first window, omit post-input ticks 21..23 to trigger recoverGenericControlCoverage!
            const ctrlTicks = opts.sparseInitialControl && st.seq === 1
              ? [1, 10, 20, 36]
              : [1, 10, 20, 21, 22, 23, 36];
            return { handled: true, value: { samples: ctrlTicks.map((t) => makeSnap(st, t)), errors: [] } };
          }
          if (expr === "window.__pmInputDelivery ?? null") {
            return {
              handled: true,
              value: st.deliveryTick !== null
                ? {
                    tick: 20,
                    recentEvents: [],
                    snapshot: makeSnap(st, 20, {
                      soundStarted: false,
                      audioUnlocked: false,
                      audioContextState: "locked",
                      audioMuted: true,
                      audioCueCount: 0,
                      audioOutputPeak: 0,
                    }),
                  }
                : null,
            };
          }
          if (expr.includes("__pmSamples?.at(-1)")) {
            st.tick = st.restarted ? 36 : Math.max(st.tick, 36);
            return { handled: true, value: { tick: st.tick, phase: "playing" } };
          }
          if (expr.includes("window.__pmInputDelivery = null") || expr.includes("window.__pmRecActive") || expr.includes("__pmStopQualityWindow") || expr.includes("window.__pmSamples = []") || expr.includes("__pmPauseActionTiming") || expr.includes("__pmFinishActionTiming")) {
            return { handled: true, value: expr.includes("__pmStopQualityWindow") ? [] : undefined };
          }
          if (expr.includes("typeof window.__PRESSMAKE__.step") || expr.includes("typeof window.__pmCaptureGameplayAuditFrame") || expr.includes("typeof window.__PRESSMAKE__.setReviewCamera")) {
            return { handled: true, value: false };
          }
          if (expr.includes("window.__PRESSMAKE__?.restart")) {
            st.tick = 1;
            return { handled: true, value: makeSnap(st, 1) };
          }
          if (expr.includes("window.__PRESSMAKE__ && window.__PRESSMAKE__.getSnapshot") || expr.includes("window.__PRESSMAKE__?.getSnapshot?.()")) {
            st.tick += 1;
            return { handled: true, value: makeSnap(st) };
          }
          return { handled: false };
        },
      };

      const profile: PlaytestProfile = {
        engineId: opts.engineId,
        skeletonId: "blank",
        archetypeId: opts.engineId === "three-3d" ? "custom-3d-runtime" : "custom-2d-runtime",
        gameplayMode: "generic-interactive",
        visualGateMode: "visual-review-v2",
        defaultSeed: 42,
        defaultSceneId: "storm",
        requiresWebGL: opts.engineId === "three-3d",
        requireHardware3D: false,
        requiresPressMakeHook: true,
        ...(opts.requireAudioResponse !== undefined ? { requireAudioResponse: opts.requireAudioResponse } : {}),
        bootTimeoutMs: 5_000,
        mandatoryAssertions: [
          "boot_no_errors",
          "no_horizontal_overflow",
          "seed_and_scene_bound",
          "start_transitions_to_playing",
          "real_input_moves_player",
          "restart_resets_state_cleanly",
        ],
        viewports: opts.viewports ?? [
          { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
          { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
        ],
        experienceProbe: {
          action: "Unlock storm audio",
          expected: "Sound starts and unlocks audio",
          metric: { name: "soundStarted", equals: true },
          settleMs: 100,
          desktop: [{ type: "key", code: "KeyM", holdMs: 50 }],
          mobile: [{ type: "tap", at: { target: "sound" }, holdMs: 50 }],
        },
      };

      const evidence = await new ElectronPlaytestRunner().run({
        artifact: makeArtifact(opts.engineId),
        profile: opts.replayRegression ? {
          ...profile,
          regressionProbes: [{
            ...profile.experienceProbe!,
            desktop: [{ type: "key", code: "KeyM", holdMs: 130 }],
            mobile: [{ type: "tap", at: { target: "sound" }, holdMs: 130 }],
          }],
        } : profile,
        seed: 42,
        startSceneId: "storm",
        evidenceOutputDir: path.join(root, `ev-${opts.tag}`),
        evidenceBaseDir: root,
      });
      expect(prematureInputs, opts.tag).toEqual([]);
      return evidence;
    };

    try {
      // 1. Non-3D (phaser-2d) dual-viewport retained unlock -> PASSES (proves three-3d-only restriction removed!)
      const retained2d = await runScenario({ tag: "2d-retained", engineId: "phaser-2d", relockOnRestart: false, replayRegression: true });
      expect(retained2d.assertions.filter(a => a.id === "regression_probes_replayed" && a.passed)).toHaveLength(2);
      expect(retained2d.assertions.filter((a) => !a.passed && a.mandatory)).toEqual([]);
      expect(retained2d.promotable, JSON.stringify(retained2d.qualityAssessment?.rejectionReasons)).toBe(true);
      expect(retained2d.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness")?.passed).toBe(true);

      // 2. Non-3D (phaser-2d) AND 3D (three-3d) clean relock -> PASSES with pre-restart gesture unlock provenance!
      const relock2d = await runScenario({
        tag: "2d-relock",
        engineId: "phaser-2d",
        relockOnRestart: true,
        postResetInflatedPeak: 0.91,
      });
      expect(relock2d.assertions.filter((a) => !a.passed && a.mandatory)).toEqual([]);
      expect(relock2d.promotable, JSON.stringify(relock2d.qualityAssessment?.rejectionReasons)).toBe(true);
      const relock2dAudio = relock2d.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness");
      expect(relock2dAudio?.passed).toBe(true);
      expect(relock2dAudio?.detail).toContain("verified pre-restart gesture unlock vs independent idle");
      // Pre-reset action peak (0.38), NOT post-reset inflated peak (0.91)!
      expect(relock2dAudio?.detail).toContain("peak=0.38");
      expect(relock2dAudio?.detail).not.toContain("peak=0.91");

      const relock3d = await runScenario({
        tag: "3d-relock",
        engineId: "three-3d",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        relockOnRestart: true,
      });
      expect(relock3d.promotable, JSON.stringify(relock3d.qualityAssessment?.rejectionReasons)).toBe(true);
      expect(relock3d.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness")?.detail)
        .toContain("verified pre-restart gesture unlock vs independent idle");

      // 3. Recovered control path uses saved pre-restart B observation + recovered A observation (NEVER post-restart peak!)
      const recoveredPass = await runScenario({
        tag: "2d-recovered-pass",
        engineId: "phaser-2d",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        relockOnRestart: true,
        sparseInitialControl: true,
        postResetInflatedPeak: 0.97,
      });
      expect(recoveredPass.assertions.filter((a) => !a.passed && a.mandatory)).toEqual([]);
      expect(recoveredPass.promotable, JSON.stringify(recoveredPass.qualityAssessment?.rejectionReasons)).toBe(true);
      const recoveredAudioDetail = recoveredPass.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness")?.detail ?? "";
      expect(recoveredAudioDetail).toContain("verified pre-restart gesture unlock");
      expect(recoveredAudioDetail).toContain("peak=0.38");
      expect(recoveredAudioDetail).not.toContain("peak=0.97");

      // 4. Recovered control with retry host-audio read failure cannot invent positive proof -> FAILS audio_responsiveness!
      const recoveredMissingHost = await runScenario({
        tag: "2d-recovered-missing-host",
        engineId: "phaser-2d",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        relockOnRestart: true,
        sparseInitialControl: true,
        failRetryHostAudio: true,
      });
      expect(recoveredMissingHost.promotable).toBe(false);
      expect(recoveredMissingHost.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness")?.passed).toBe(false);

      // 5. Missing host data -> FAILS audio_responsiveness!
      const missingHost = await runScenario({
        tag: "2d-missing-host",
        engineId: "phaser-2d",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        relockOnRestart: true,
        missingHostAudio: true,
      });
      expect(missingHost.promotable).toBe(false);
      expect(missingHost.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness")?.passed).toBe(false);

      // 6. Silent graph -> FAILS audio_responsiveness and flags host_audio_matches_report!
      const silentEv = await runScenario({
        tag: "2d-silent-graph",
        engineId: "phaser-2d",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        relockOnRestart: true,
        silentGraph: true,
      });
      expect(silentEv.promotable).toBe(false);
      expect(silentEv.assertions.some((a) => a.id === "host_audio_matches_report" && !a.passed)).toBe(true);
      expect(silentEv.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness")?.passed).toBe(false);

      // 7. Explicit mute after unlock -> FAILS audio_responsiveness!
      const mutedAfter = await runScenario({
        tag: "2d-muted-after",
        engineId: "phaser-2d",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        relockOnRestart: false,
        muteAfterUnlock: true,
      });
      expect(mutedAfter.promotable).toBe(false);
      expect(mutedAfter.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness")?.passed).toBe(false);

      // A mute between the trajectory drain and restart invalidates an otherwise clean relock.
      const lateMute = await runScenario({
        tag: "2d-mute-before-restart", engineId: "phaser-2d",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        relockOnRestart: true, muteBeforeRestart: true,
      });
      expect(lateMute.assertions.filter(a => a.mandatory && !a.passed)).toEqual([]);
      expect(lateMute.qualityAssessment?.checks.find(c => c.id === "audio_responsiveness")?.passed).toBe(false);
      expect(lateMute.promotable).toBe(false);

      // 8. Non-reset audioCueCount on restart -> FAILS restart_resets_state_cleanly!
      const leakCue = await runScenario({
        tag: "2d-leak-cue",
        engineId: "phaser-2d",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        relockOnRestart: false,
        leakCueOnRestart: true,
      });
      expect(leakCue.promotable).toBe(false);
      expect(leakCue.assertions.find((a) => a.id === "restart_resets_state_cleanly")?.passed).toBe(false);

      // 9. Disabled audio (requireAudioResponse=false) exempts silent/locked cleanly, whereas requireAudioResponse=true strictly enforces!
      const exemptEv = await runScenario({
        tag: "2d-audio-exempt",
        engineId: "phaser-2d",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        relockOnRestart: true,
        missingHostAudio: true,
        requireAudioResponse: false,
      });
      expect(exemptEv.promotable).toBe(true);
      expect(exemptEv.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness")).toMatchObject({
        required: false,
        passed: true,
      });
      const forcedEv = await runScenario({
        tag: "2d-audio-forced",
        engineId: "phaser-2d",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        relockOnRestart: true,
        missingHostAudio: true,
        requireAudioResponse: true,
      });
      expect(forcedEv.promotable).toBe(false);
      expect(forcedEv.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness")?.passed).toBe(false);
    } finally {
      mockBehavior.customHarness = null;
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
