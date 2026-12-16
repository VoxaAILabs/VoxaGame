import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { evaluateCreatorBoot } from "@pressmake/core";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { PlaytestEvidenceSchema } from "@pressmake/protocol";
import { chromium } from "playwright-core";
import { resolveChromiumBinary } from "./browser.js";
import { decodeStandardPngRgba } from "./png.js";
import { IN_PAGE_FIND_START_TARGET, runStartProbe, type StartTarget } from "./core-assertions.js";
import { PlaywrightPlaytestRunner } from "./runner.js";
import { verifyVisualReviewEvidenceManifestFiles } from "./visual-review-evidence.js";

it("bounds start polling even when a snapshot never resolves", async () => {
  vi.useFakeTimers();
  try {
    const probe = runStartProbe({
      locate: async () => ({ visible: true, enabled: true, x: 20, y: 20 }),
      tap: async () => {}, space: async () => {}, isPlaying: () => new Promise(() => {}),
      delay: async () => {}, touch: false, trace: [], requirePlaying: true, width: 100, height: 100,
    });
    const failure = expect(probe).rejects.toThrow(/playing/);
    await vi.advanceTimersByTimeAsync(2500);
    await failure;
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
      expect(await runStartProbe({ touch, width: 400, height: 700, trace: [], locate, requirePlaying: true,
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
    });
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
        expect(manifest.qualityTier).toBe("high-desktop");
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
}, 90000);


it("item339 probes a custom menu without scripted input or strict category replay and blocks runtime faults", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-boot-"));
  try {
    const runner = new PlaywrightPlaytestRunner();
    const profile = {
      engineId: "phaser-2d", defaultSeed: 0, defaultSceneId: "dock", requiresWebGL: false,
      requiresPressMakeHook: true, requiresFourWheelRotation: true, uiCraftProfile: "fighting-ui-v1",
      mandatoryAssertions: ["boot_no_errors"], bootTimeoutMs: 1000,
      viewports: [{ id: "desktop", width: 640, height: 360, isMobile: false, hasTouch: false }],
    } as const;
    async function sample(script: string) {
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
        profile, seed: 0, startSceneId: "dock", evidenceBaseDir: root, evidenceOutputDir: path.join(root, "evidence"),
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
    expect((await sample("")).passed).toBe(false);
    expect((await sample("paint(); Promise.reject(new Error('runtime failure'))")).passed).toBe(false);
    expect((await sample("paint(); new Image().src='/missing.png'")).passed).toBe(false);
    expect((await sample("paint(); fetch('https://invalid.example/game.js').catch(()=>{})")).passed).toBe(false);
    expect((await sample("paint(); window.__PRESSMAKE__.isReady = () => false")).passed).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
