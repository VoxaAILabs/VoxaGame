import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sha256Hex } from "@pressmake/protocol/node";
import { expect, it } from "vitest";
import { chromium, chromiumPlatformArgs, chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN } from "./core-assertions.js";
import { evaluateDeliverableQuality, IN_PAGE_RUN_SCENE_AUDIT_FN, parseSceneAuditViewportReport } from "./quality-gate.js";

const candidate = `
import * as THREE from "three";
import { createConfiguredGltfLoader, loadConfiguredGlb, registerSceneProbe, renderSceneFrame } from "@pressmake/three-runtime";

async function boot() {
  const renderer = new THREE.WebGLRenderer();
  renderer.setSize(640, 360);
  document.getElementById("three-root")!.append(renderer.domElement);
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(45, 640/360, 0.1, 100);
  scene.background = new THREE.Color(0x183054);
  camera.position.set(0, 0, 6);
  const hero = new THREE.Group();
  scene.add(hero);
  if (location.search === "?boxes") {
    for (let i = 0; i < 48; i++) {
      const box = new THREE.Mesh(new THREE.BoxGeometry(.52,.52,.52),
        new THREE.MeshBasicMaterial({ color: i % 2 ? 0xff9e21 : 0x42c8cc }));
      box.position.set((i%8 - 3.5)*.7, (Math.floor(i/8) - 2.5)*.7, -1);
      scene.add(box);
    }
    hero.add(new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.5, .4), new THREE.MeshBasicMaterial({ color: 0xff4060 })));
  } else {
    const { scene: model } = await loadConfiguredGlb(createConfiguredGltfLoader(), "assets/subject.glb",
      new AbortController().signal, location.hash.slice(1));
    const bounds = new THREE.Box3().setFromObject(model);
    model.position.sub(bounds.getCenter(new THREE.Vector3()));
    hero.scale.setScalar(2.6 / bounds.getSize(new THREE.Vector3()).length());
    hero.add(model);
    const sky = new THREE.DataTexture(new Uint8Array(64*32*4).fill(200), 64, 32);
    sky.mapping = THREE.EquirectangularReflectionMapping;
    sky.needsUpdate = true;
    scene.environment = sky;
    scene.add(new THREE.HemisphereLight(0xffeed0, 0x6897bf, 2));
  }
  const probe = registerSceneProbe({ renderer, scene, camera, auditOriginalGeometry: true, getHeroObject: () => hero });
  let tick = 0;
  Object.assign(window, { __PRESSMAKE__: { getSnapshot: () => ({ seed: 42, sceneId: "main", phase: "playing", tick }) } });
  hero.position.x = -1;
  window.addEventListener("keydown", e => { if (e.isTrusted && e.code === "ArrowRight") hero.position.x = 1; });
  async function draw() {
    tick++;
    await renderSceneFrame(probe, () => renderer.render(scene, camera));
    requestAnimationFrame(draw);
  }
  await draw();
}
void boot();`;

it("scores the submitted GLB and PBR scene separately from an unlit box arena", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({
    headless: true, ...(executablePath ? { executablePath } : {}),
    args: [...chromiumPlatformArgs(), ...chromiumRenderingArgs(true)],
  });
  const root = await mkdtemp(path.join(os.tmpdir(), "voxa-craft-"));
  try {
    const moduleUrl = new URL("../../engines/three-3d/dist/index.js", import.meta.url).href;
    const { Three3DEngineAdapter } = await import(moduleUrl);
    const engine = new Three3DEngineAdapter();
    const src = path.join(root, "src"), out = path.join(root, "out");
    await engine.scaffold(src, "blank", "Craft");
    await writeFile(path.join(src, "src/main.ts"), candidate);
    const artifact = await engine.build(src, out, { timeoutMs: 30000 });
    const glb = await readFile(new URL("../../engines/three-3d/templates/basalt-cove/assets/boulder_01.glb", import.meta.url));
    const digest = sha256Hex(glb);
    const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
    await page.addInitScript(IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN);
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== "http://localhost") return route.abort();
      if (url.pathname === "/assets/subject.glb") return route.fulfill({ body: glb, contentType: "model/gltf-binary" });
      return ["/index.html", "/assets/main.js", "/assets/style.css"].includes(url.pathname)
        ? route.fulfill({ path: path.join(out, url.pathname) }) : route.abort();
    });
    const capture = () => page.evaluate<{ png: string; tick: number; audit: unknown }>(
      "window.__pmCaptureGameplayAuditFrame(() => " + IN_PAGE_RUN_SCENE_AUDIT_FN + ")",
    );
    for (const mode of ["boxes", "model"]) {
      await page.goto("http://localhost/index.html?" + mode + "#" + digest);
      await page.waitForFunction("window.__pmReadGameplayCanvas()?.frameTiming?.frameCount >= 3");
      const before = await capture();
      await page.keyboard.press("ArrowRight");
      const after = await capture();
      const actionPng = Buffer.from(after.png.split(",")[1]!, "base64");
      const audit = parseSceneAuditViewportReport(after.audit, "desktop", "standard-pbr", undefined, undefined,
        { mode: "visual-review-v2" })!;
      expect(audit.environmentActive).toBe(mode === "model");
      expect(audit.visibleModelHashes).toEqual(mode === "model" ? [digest] : []);
      const result = evaluateDeliverableQuality({
        artifactDigestHex: artifact.artifactDigestHex, suiteVersion: "2", archetypeId: "custom-3d-runtime",
        visualGateMode: "visual-review-v2", lookPreset: "standard-pbr", requireAudioResponse: false, requireHardware3D: false,
        frames: { playingViewport: "desktop", actionViewport: "desktop", playingTick: before.tick, actionTick: after.tick,
          playingPng: Buffer.from(before.png.split(",")[1]!, "base64"), actionPng, inputExercised: true },
        runtime: { rendererBackend: "webgl2", degraded: false,
          sceneAudit: { ...audit, actionFrame: { tick: after.tick, sha256Hex: sha256Hex(actionPng) } } },
      });
      if (mode === "model") {
        expect(result.score0to10, result.rejectionReasons.join(" ")).toBe(10);
      } else {
        expect(result.rejectionReasons.join(" ")).toContain("PRIMITIVE_WORLD_GEOMETRY");
        expect(result.rejectionReasons.join(" ")).toContain("UNLIT_WORLD_MATERIALS");
        expect(result.score0to10).toBeLessThanOrEqual(5.5);
      }
    }
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
