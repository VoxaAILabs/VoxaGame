import { createHash } from "node:crypto";
import { generateProceduralGlbBuffer } from "@pressmake/core";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { resolveChromiumBinary } from "./browser.js";
import { IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN, IN_PAGE_READ_GAMEPLAY_CANVAS_FN } from "./core-assertions.js";
import { IN_PAGE_READ_CAMERA_FN, IN_PAGE_RUN_SCENE_AUDIT_FN, parseSceneAuditViewportReport, parseRenderObservation } from "./scene-audit.js";
import { decodeStandardPngRgba } from "./png.js";
import type { GameplayCanvasProbe } from "./assertion-primitives.js";

// Exercise the sealed resolver and the real renderer, including its postprocessing
// and MSAA resolve pass. Never import WebGPU modules from an external server.
const candidate = `
import * as THREE from "three";
import { mountOriginalThreeGame, createWetAsphaltSurfaceAsync, createConfiguredGltfLoader, loadConfiguredGlb, type WetAsphaltSurfaceHandle } from "@pressmake/three-runtime";
const sign = new THREE.Mesh(new THREE.BoxGeometry(1.45, 1.05, 0.24), new THREE.MeshBasicMaterial({ color: 0xff0020 }));
sign.position.set(-1.4, 1.9, 0);
let road: WetAsphaltSurfaceHandle | undefined;
async function boot() {
  const game = await mountOriginalThreeGame({
    title: "Wet road", container: document.getElementById("three-root"), simulationHz: 60,
    requestedBackend: location.search.includes("webgl2") ? "webgl2" : "auto",
    lookSpec: { presetId: "standard-pbr", atmosphereIntent: "cyberpunk-rain", dynamicWeather: true, iblPreset: "night-city" },
    shellOptions: { cameraPosition: [0, 2.4, 7], cameraLookAt: [0, 0, 0], bloom: false },
    onInit(ctx) { ctx.scene.add(sign); ctx.setFocalObject(sign); },
    onFrame(ctx, dt) { road?.update(dt, ctx.camera, ctx.scene, ctx.renderer); },
  });
  const backend = game.activeBackend === "webgpu" ? "webgpu" : "webgl2";
  road = await createWetAsphaltSurfaceAsync({ backend, width: 16, length: 32,
    wetness: 1, puddleCoverage: 1, viewportWidth: 800, viewportHeight: 450 });
  game.scene.add(road.group);
  game.restart(42, true);
  Object.assign(window, {
    pose(x: number, color: number, enabled: boolean) {
      sign.position.x = x;
      sign.material.color.setHex(color);
      road!.setReflectionsEnabled(enabled);
    },
    async showModel(hash: string) {
      const { scene } = await loadConfiguredGlb(createConfiguredGltfLoader(), "assets/subject.glb", new AbortController().signal, hash);
      scene.position.set(0, 1, 0);
      game.scene.add(scene);
      Object.assign(window, { moveModel: () => { scene.position.x = 500; } });
    },
    async curve() {
      const surface = await createWetAsphaltSurfaceAsync({ backend, geometryKind: "curved" });
      road!.group.visible = false;
      game.scene.add(surface.group);
      surface.update(1/60, game.camera, game.scene, game.renderer);
      return surface.getState();
    },
  });
}
void boot();
`;

const nativeCandidate = `
import { BoxGeometry, Mesh, PerspectiveCamera, Scene } from "three";
import { MeshBasicNodeMaterial, WebGPURenderer } from "three/webgpu";
import { vec3 } from "three/tsl";
import { registerSceneProbe, renderSceneFrame, unregisterSceneProbe } from "@pressmake/three-runtime";

async function boot() {
  const renderer = new WebGPURenderer({ antialias: true });
  await renderer.init();
  renderer.setSize(800, 450);
  document.getElementById("three-root")!.append(renderer.domElement);
  const scene = new Scene(), camera = new PerspectiveCamera(55, 800/450, 0.1, 50);
  camera.position.z = 3;
  const material = new MeshBasicNodeMaterial();
  material.colorNode = vec3(1, 0.2, 0.1);
  const subject = new Mesh(new BoxGeometry(1.6, 1.6, 1.6), material);
  scene.add(subject);
  const probe = registerSceneProbe({ renderer, scene, camera, getHeroObject: () => subject });
  let tick = 0;
  Object.assign(window, {
    __PRESSMAKE__: { getSnapshot: () => ({ seed: 42, sceneId: "main", phase: "playing", tick }) },
    pose: (x: number) => { subject.position.x = x; },
    dispose: () => { unregisterSceneProbe(probe); },
  });
  async function draw() {
    tick++;
    await renderSceneFrame(probe, () => renderer.renderAsync(scene, camera));
    requestAnimationFrame(draw);
  }
  await draw();
}
void boot();
`;

it.for(["webgpu", "webgl2", "native"])("binds the submitted %s action to the live camera and materials", { timeout: 60000 }, async (backend, ctx) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-road-audit-"));
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const errors: string[] = [];
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 450 } });
    page.on("pageerror", e => errors.push(e.message));
    page.on("console", m => {
      if (m.type() === "error" || /validation error|invalid (wgsl|shader)/i.test(m.text())) errors.push(m.text());
    });
    await page.addInitScript(IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN);
    await page.route("http://localhost/**", route => route.fulfill({ body: "<canvas></canvas>", contentType: "text/html" }));
    await page.goto("http://localhost/");
    if (backend !== "webgl2") {
      const available = await page.evaluate(`(async () => {
        const adapter = await navigator.gpu?.requestAdapter();
        if (!adapter) return false;
        const device = await adapter.requestDevice();
        const context = document.querySelector("canvas").getContext("webgpu");
        context.configure({ device, format: navigator.gpu.getPreferredCanvasFormat() });
        context.getCurrentTexture().createView();
        device.queue.submit([]);
        return true;
      })()`);
      if (!available && process.env.PRESSMAKE_REQUIRE_HARDWARE_3D !== "1") ctx.skip();
      expect(available).toBe(true);
      expect(await page.evaluate(IN_PAGE_READ_GAMEPLAY_CANVAS_FN)).toBeNull();
    }
    const moduleUrl = new URL("../../engines/three-3d/dist/index.js", import.meta.url).href;
    const { Three3DEngineAdapter } = await import(moduleUrl);
    const engine = new Three3DEngineAdapter();
    const src = path.join(root, "src"), out = path.join(root, "out");
    await engine.scaffold(src, "blank", "Wet road");
    await writeFile(path.join(src, "src/main.ts"), backend === "native" ? nativeCandidate : candidate);
    await engine.build(src, out, { timeoutMs: 30000 });
    await page.unrouteAll();
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      return url.origin === "http://localhost" && ["/index.html", "/assets/main.js", "/assets/style.css"].includes(url.pathname)
        ? route.fulfill({ path: path.join(out, url.pathname) }) : route.abort();
    });
    await page.goto("http://localhost/index.html?" + backend);
    await page.waitForFunction("typeof window.pose === 'function' && window.__pmReadGameplayCanvas()?.frameTiming?.frameCount >= 3");
    const observed = await page.evaluate<GameplayCanvasProbe>(IN_PAGE_READ_GAMEPLAY_CANVAS_FN);
    expect(observed.backend).toBe(backend === "native" ? "webgpu" : backend);
    const cameraFrame = await page.evaluate(`window.__pmCaptureGameplayAuditFrame(() => ${IN_PAGE_READ_CAMERA_FN})
      .then(frame => frame && { ...frame, png: frame.png.slice(0, 22) })`);
    expect(cameraFrame, errors.join("\n")).toMatchObject({
      seed: 42, phase: "playing", tick: expect.any(Number), png: expect.stringMatching(/^data:image\/png/),
      audit: {
        backend: backend === "webgl2" ? "webgl" : "webgpu", projection: "perspective",
        ...(backend === "native" ? { position: [0, 0, 3], fov: 55, canvasWidth: 800, canvasHeight: 450 } : {}),
      },
    });
    if (backend === "native") {
      expect(observed.frameTiming?.source).toBe("webgpu-submit");
      const frame = await page.evaluate<{ tick: number; audit: unknown }>(
        `window.__pmCaptureGameplayAuditFrame(() => ${IN_PAGE_RUN_SCENE_AUDIT_FN})`,
      );
      expect(frame?.tick, errors.join("\n")).toBeGreaterThan(0);
      const audit = parseSceneAuditViewportReport(frame.audit, "desktop");
      expect(audit?.probeDetected).toBe(true);
      expect(audit?.webgpuSubmittedFrames).toBeGreaterThan(1);
      expect(audit?.worldLuminanceSpreadP95P10).toBeGreaterThan(0);
      expect(parseRenderObservation(frame.audit)).toMatchObject({
        backend: "webgpu", subjectMeshCount: 1, materialCount: 1,
      });
      await page.evaluate("window.dispose()");
      expect(await page.evaluate("window.__PRESSMAKE_SCENE_PROBE__")).toBeUndefined();
      expect(errors).toEqual([]);
      return;
    }
    const capture = async (x: number, color: number, on: boolean) => {
      const frame = await page.evaluate<{ png: string; tick: number; audit: unknown }>(
        `(window.pose(${x}, ${color}, ${on}), window.__pmCaptureGameplayAuditFrame(() => ${IN_PAGE_RUN_SCENE_AUDIT_FN}))`,
      );
      expect(frame?.tick, errors.join("\n")).toBeGreaterThan(0);
      const audit = parseSceneAuditViewportReport(frame.audit, "desktop");
      expect(audit?.probeDetected).toBe(true);
      const observation = parseRenderObservation(frame.audit);
      expect(observation).toMatchObject({
        backend: backend === "webgpu" ? "webgpu" : "webgl",
        subjectMeshCount: 1, materialCount: 1, bloomEnabled: false,
      });
      expect(observation?.materialIds).toHaveLength(1);
      if (x > 0) expect(observation).toMatchObject({ comparedMeshes: 1, changedMaterialBindings: 0 });
      expect(observation?.projectedBounds).toHaveLength(4);
      expect(audit?.worldLuminanceSpreadP95P10).toBeDefined();
      expect(audit?.heroClipped).toBe(Math.abs(x) > 5);
      if (backend === "webgpu") expect(audit?.webgpuSubmittedFrames).toBeGreaterThan(1);
      else expect(audit?.webgpuSubmittedFrames).toBeUndefined();
      const { pixels, width, height, channels } = decodeStandardPngRgba(Buffer.from(frame.png.split(",")[1]!, "base64"));
      // Screen projection of (±1.4, -1.9, 0), below the visible object.
      const pixel = (u: number, v: number, k: number) =>
        pixels[(Math.floor(v*height/450)*width + Math.floor(u*width/800))*channels+k]!;
      const mean = (cx: number, k: number) => {
        let sum = 0;
        for (let v = 305; v < 327; v++) for (let u = cx-14; u < cx+14; u++) sum += pixel(u, v, k);
        return sum / 616;
      };
      let spikes = 0;
      for (let v = 350; v < 410; v++) for (let u = 320; u < 480; u++) {
        if (Math.abs(pixel(u,v,1) - pixel(u+1,v,1)) > 30) spikes++;
      }
      expect(spikes / 9600).toBeLessThan(0.02);
      return { left: mean(329,0), right: mean(471,0), green: mean(471,1) };
    };
    const left = await capture(-1.4, 0xff0020, true);
    const right = await capture(1.4, 0xff0020, true);
    const cyan = await capture(1.4, 0x00ffff, true);
    const off = await capture(1.4, 0x00ffff, false);
    const cropped = await capture(7, 0x00ffff, true);
    expect(left.left - right.left).toBeGreaterThan(18);
    expect(right.right - left.right).toBeGreaterThan(18);
    expect(cyan.green - right.green).toBeGreaterThan(18);
    expect(cyan.green - off.green).toBeGreaterThan(18);
    expect(cyan.green - cropped.green).toBeGreaterThan(18);
    expect(await page.evaluate("window.curve()")).toMatchObject({
      localProbeCaptures: 1, hasWebGpuReflector: false, strategy: { activeStrategy: "probe-only", usesSsr: false },
    });
    const { glbBuffer } = generateProceduralGlbBuffer({ preset: "crate" });
    const hash = createHash("sha256").update(glbBuffer).digest("hex");
    await page.route("**/assets/subject.glb", route => route.fulfill({
      body: Buffer.from(glbBuffer), contentType: "model/gltf-binary",
    }));
    await expect(page.evaluate('window.showModel("' + "0".repeat(64) + '")')).rejects.toThrow(/digest mismatch/);
    await page.evaluate('window.showModel("' + hash + '")');
    const modelHashes = async () => {
      const frame = await page.evaluate<{ audit: unknown }>(
        "window.__pmCaptureGameplayAuditFrame(() => " + IN_PAGE_RUN_SCENE_AUDIT_FN + ")",
      );
      return parseSceneAuditViewportReport(frame.audit, "desktop")?.visibleModelHashes;
    };
    expect(await modelHashes()).toEqual([hash]);
    await page.evaluate("window.moveModel()");
    expect(await modelHashes()).toEqual([]);
    await page.close();
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
