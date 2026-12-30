import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as THREE from "three";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";
import { afterEach, expect, it, vi } from "vitest";
import {
  applyArtKitEnvironment, createDetachableDebrisSystem, createStudioIblEnvironment, createWetSlickMaterial, fitGlbToSlot,
} from "./index.js";

afterEach(() => { vi.restoreAllMocks(); });

function fixture() {
  const scene = new THREE.Scene();
  const renderer = {
    compile: vi.fn(), shadowMap: { enabled: false, type: THREE.BasicShadowMap },
    toneMapping: THREE.NoToneMapping, outputColorSpace: THREE.LinearSRGBColorSpace, toneMappingExposure: 1,
  } as unknown as THREE.WebGLRenderer;
  const target = new THREE.WebGLRenderTarget(16, 16);
  const dispose = vi.spyOn(target, "dispose");
  const bake = vi.spyOn(THREE.PMREMGenerator.prototype, "fromScene").mockReturnValue(target);
  const hdr = vi.spyOn(THREE.PMREMGenerator.prototype, "fromEquirectangular").mockReturnValue(target);
  return { renderer, scene, dispose, bake, hdr, target };
}

it.each(["morning", "noon", "sunset", "twilight", "night_floodlit"] as const)(
  "bakes and releases the %s offline dome and restores the previous bindings", async mood => {
    const { renderer, scene, dispose, bake, target } = fixture();
    const previous = scene.environment = new THREE.Texture();
    vi.spyOn(HDRLoader.prototype, "loadAsync").mockRejectedValue(new Error("offline"));
    const env = applyArtKitEnvironment(renderer, scene, { mood });
    expect(await env.ready).toBe("procedural");
    expect(bake.mock.calls[0]![0].children[0]).toBeInstanceOf(THREE.Mesh);
    expect(scene.environment).toBe(target.texture);
    expect(scene.background).toBe(target.texture);
    expect(renderer.toneMapping).toBe(THREE.ACESFilmicToneMapping);
    expect(renderer.outputColorSpace).toBe(THREE.SRGBColorSpace);
    expect(renderer.shadowMap).toMatchObject({ enabled: true, type: THREE.PCFSoftShadowMap });
    const [key, rim] = env.lights.children.filter(node => node instanceof THREE.DirectionalLight);
    expect(key!.castShadow).toBe(true);
    expect(rim!.intensity).toBeGreaterThan(0);
    if (mood === "sunset") {
      expect(key!.color.r).toBeGreaterThan(key!.color.b);
      expect(key!.position.clone().normalize().y).toBeLessThan(0.25);
    }
    expect(env.lights.children.filter(node => node instanceof THREE.SpotLight))
      .toHaveLength(mood === "night_floodlit" ? 4 : 0);
    env.dispose();
    env.dispose();
    expect(dispose).toHaveBeenCalledOnce();
    expect(scene.environment).toBe(previous);
    expect(scene.background).toBeNull();
    expect(scene.children).toHaveLength(0);
    expect(renderer.toneMapping).toBe(THREE.NoToneMapping);
    expect(renderer.shadowMap.enabled).toBe(false);
  },
);

it("releases late RGBE loads without replacing the active map", async () => {
  const { renderer, scene, dispose, hdr } = fixture();
  const source = new THREE.DataTexture(), stale = new THREE.DataTexture();
  const release = vi.spyOn(source, "dispose"), abandon = vi.spyOn(stale, "dispose");
  const load = vi.spyOn(HDRLoader.prototype, "loadAsync").mockResolvedValueOnce(stale).mockResolvedValueOnce(source);
  const first = applyArtKitEnvironment(renderer, scene);
  const second = applyArtKitEnvironment(renderer, scene, { mood: "sunset", background: false });
  expect(await first.ready).toBe("disposed");
  expect(await second.ready).toBe("hdr");
  expect(load).toHaveBeenLastCalledWith("./assets/art-kit/hdri/golden-coast.hdr");
  expect(hdr).toHaveBeenCalledOnce();
  expect(hdr).toHaveBeenCalledWith(source);
  expect(release).toHaveBeenCalledOnce();
  expect(abandon).toHaveBeenCalledOnce();
  expect(scene.background).toBeNull();
  first.dispose();
  expect(dispose).not.toHaveBeenCalled();
  second.dispose();
  expect(dispose).toHaveBeenCalledOnce();
});

function fitPaint(scene: THREE.Scene) {
  const material = new THREE.MeshStandardMaterial({ metalness: 0.9, roughness: 0.14 });
  fitGlbToSlot(new THREE.Mesh(new THREE.BoxGeometry(), material), { scene });
  expect(material.metalness).toBe(0.7);
  return material;
}

it("restores only the current stage's fits when a missing HDR falls back to the sky", async () => {
  const { renderer, scene } = fixture();
  vi.spyOn(HDRLoader.prototype, "loadAsync").mockResolvedValueOnce(new THREE.DataTexture())
    .mockRejectedValueOnce(new Error("404"));
  const first = applyArtKitEnvironment(renderer, scene);
  const stale = fitPaint(scene);
  const second = applyArtKitEnvironment(renderer, scene);
  const current = fitPaint(scene);
  current.envMapIntensity = 2;
  expect(await first.ready).toBe("disposed");
  expect(await second.ready).toBe("procedural");
  expect(stale).toMatchObject({ metalness: 0.7, roughness: 0.25, envMapIntensity: 1.05 });
  expect(current).toMatchObject({ metalness: 0.9, roughness: 0.14, envMapIntensity: 2 });
  second.dispose();
});

it("keeps a newer studio binding when an art-kit HDR arrives late", async () => {
  const { renderer, scene, hdr } = fixture();
  vi.spyOn(HDRLoader.prototype, "loadAsync").mockResolvedValue(new THREE.DataTexture());
  const stage = applyArtKitEnvironment(renderer, scene);
  const stale = fitPaint(scene);
  const studio = createStudioIblEnvironment(null, scene);
  expect(await stage.ready).toBe("disposed");
  expect(hdr).not.toHaveBeenCalled();
  expect(stale.metalness).toBe(0.7);
  expect(scene.environment).toBe(studio.texture());
  stage.dispose();
  studio.dispose();
});

it("cleans up pending materials if PMREM baking fails", async () => {
  const { renderer, scene, hdr } = fixture();
  vi.spyOn(HDRLoader.prototype, "loadAsync").mockResolvedValue(new THREE.DataTexture());
  hdr.mockImplementationOnce(() => { throw new Error("bake failed"); });
  const stage = applyArtKitEnvironment(renderer, scene);
  const paint = fitPaint(scene);
  const remove = vi.spyOn(paint, "removeEventListener");
  await expect(stage.ready).rejects.toThrow("bake failed");
  expect(remove).toHaveBeenCalledOnce();
  expect(scene.environment).toBeNull();
  expect(paint.metalness).toBe(0.7);
  stage.dispose();
});

it("keeps just one additional tint uniform for instanced physical water and oil", () => {
  for (const oil of [0, 0.3]) {
    const material = createWetSlickMaterial({ oil });
    const shader = { ...THREE.ShaderLib.physical, uniforms: {} };
    material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    expect(Object.keys(shader.uniforms)).toEqual(["slickSky"]);
    expect(shader.fragmentShader).toContain("slickFbm");
    expect(shader.fragmentShader).toContain("iridescenceThickness");
    expect(shader.fragmentShader).toContain("grazing");
    expect(material.depthWrite).toBe(false);
    material.dispose();
  }
});

it("tumbles, rebounds, loses spin, recycles and restores the actual detached wheel", () => {
  const scene = new THREE.Scene(), axle = new THREE.Group(), wheel = new THREE.Mesh();
  axle.position.set(3, 2, 0);
  wheel.position.set(0.5, 0, 0);
  axle.add(wheel);
  scene.add(axle);
  const hit = vi.fn();
  const system = createDetachableDebrisSystem(scene, {
    capacity: 2, gravity: 10, restitution: 0.5, onImpact: hit, skids: { maxMarks: 4 },
  });
  const launch = { radius: 0.25, velocity: new THREE.Vector3(1, 0, 0), spin: new THREE.Vector3(0, 0, 4) };
  system.detach(wheel, { ...launch, kind: "wheel" });
  expect(wheel.position.toArray()).toEqual([3.5, 2, 0]);
  const start = wheel.quaternion.clone();
  system.update(0.1);
  const firstAngle = wheel.quaternion.angleTo(start);
  expect(firstAngle).toBeGreaterThan(0.35);
  expect(wheel.position.y).toBeCloseTo(1.95);
  for (let i = 0; i < 5; ++i) system.update(0.1);
  expect(hit).toHaveBeenCalledWith(wheel.position, expect.closeTo(5.92, 1), "wheel");
  const after = wheel.quaternion.clone();
  system.update(0.1);
  expect(wheel.position.y).toBeGreaterThan(0.25);
  expect(wheel.quaternion.angleTo(after)).toBeLessThan(firstAngle);
  system.reset();
  expect(wheel.parent).toBe(axle);
  expect(wheel.position.toArray()).toEqual([0.5, 0, 0]);
  const a = system.spawn(new THREE.Vector3(), launch) as THREE.Mesh;
  const tire = system.spawn(new THREE.Vector3(), { ...launch, kind: "wheel" }) as THREE.Mesh;
  expect(tire.geometry).toBeInstanceOf(THREE.TorusGeometry);
  expect(system.spawn(new THREE.Vector3(), { ...launch, lifetime: 0.05 })).toBe(a);
  system.update(0.1);
  expect(a.visible).toBe(false);
  const release = vi.spyOn(a.geometry, "dispose"), userAsset = vi.spyOn(wheel.geometry, "dispose");
  for (let i = 0; i < 10; i++) system.skids.stamp(0, 0, -i, 0, 0.6);
  expect(system.skids.mesh.geometry.drawRange.count).toBe(24);
  system.detach(wheel, launch);
  system.dispose();
  system.dispose();
  expect(release).toHaveBeenCalledOnce();
  expect(userAsset).not.toHaveBeenCalled();
  expect(scene.children).toEqual([axle]);
  expect(wheel.parent).toBe(axle);
});

async function launchKit(entries = "") {
  const { chromium, chromiumRenderingArgs, resolveChromiumBinary } = await import("../../playtest/src/browser.js");
  const { build } = createRequire(new URL("../../engines/three-3d/package.json", import.meta.url))("esbuild");
  type PluginHost = {
    onLoad(options: { filter: RegExp }, load: (args: { path: string }) => Promise<{ contents: string }>): void;
  };
  const bundle = await build({
    stdin: { contents: 'export * as T from "three"; export * from "./high-craft-stage.ts";' + entries,
      resolveDir: fileURLToPath(new URL(".", import.meta.url)) },
    loader: { ".wasm": "binary" }, external: ["fs", "path"], define: { "import.meta.url": "undefined" },
    // Expose Three's UMD decoder to the inline Draco loader, as the Three adapter does.
    plugins: [{ name: "draco", setup(host: PluginHost) {
      host.onLoad({ filter: /draco_wasm_wrapper\.js$/ }, async ({ path }) => ({
        contents: (await readFile(path, "utf8")) + "\nexport default DracoDecoderModule;",
      }));
    } }],
    globalName: "kit", bundle: true, write: false,
  });
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, args: chromiumRenderingArgs(true),
    ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
    page.on("pageerror", error => errors.push(error.message));
    await page.route("https://kit.test/**", route => {
      const url = route.request().url();
      if (url.endsWith("golden-coast.hdr")) return route.fulfill({
        path: fileURLToPath(new URL("../../core/assets/art-kit/hdri/golden-coast.hdr", import.meta.url)),
      });
      if (url.endsWith("supercar_hero.glb")) return route.fulfill({
        path: fileURLToPath(new URL("../../engines/three-3d/templates/unbound-nightline/assets/models/supercar_hero.glb", import.meta.url)),
      });
      return route.fulfill({ contentType: "text/html", body: "<canvas></canvas>" });
    });
    await page.goto("https://kit.test/");
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    return { browser, page, errors };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

it("renders identical supercar paint in WebGL2 whether fitting before or after HDR", async () => {
  const { browser, page, errors } = await launchKit(`
    export { fitGlbToSlot } from "./manifest-model-loader.ts";
    export { createConfiguredGltfLoader, loadConfiguredGlb } from "./actor-loader.ts";
  `);
  try {
    const [early, late] = await page.evaluate(async () => {
      type Kit = typeof import("./high-craft-stage.js") & typeof import("./manifest-model-loader.js") &
        typeof import("./actor-loader.js") & { T: typeof THREE };
      const { T, applyArtKitEnvironment, fitGlbToSlot, loadConfiguredGlb, createConfiguredGltfLoader } =
        (window as unknown as { kit: Kit }).kit;
      const renderer = new T.WebGLRenderer({ antialias: true });
      if (!(renderer.getContext() instanceof WebGL2RenderingContext)) throw new Error("Expected WebGL2");
      renderer.setSize(640, 360);
      const camera = new T.PerspectiveCamera(33, 640 / 360, 0.01, 100);
      camera.position.set(4, 2.4, 5);
      camera.lookAt(0, 0.68, 0);
      async function capture(fitFirst: boolean) {
        const scene = new T.Scene();
        scene.background = new T.Color(0x273240);
        const glb = await loadConfiguredGlb(createConfiguredGltfLoader(), "/supercar_hero.glb",
          new AbortController().signal, "30c1b2e70fda65c8aafdf3d5efe6b6b78c0dcc729b4d9d8a664db353a9470b72");
        const meshes: THREE.Mesh[] = [];
        const materials = new Set<THREE.MeshStandardMaterial>();
        glb.scene.traverse(node => {
          if (node instanceof T.Mesh) {
            meshes.push(node);
            for (const mat of Array.isArray(node.material) ? node.material : [node.material]) {
              if (mat instanceof T.MeshStandardMaterial) materials.add(mat);
            }
          }
        });
        const paint = [...materials].find(m => m.name === "body_paint")!;
        const factors = (m: THREE.MeshStandardMaterial) => [m.metalness, m.roughness, m.envMapIntensity];
        const maps = () => [...materials].flatMap(m => [m.map, m.metalnessMap, m.roughnessMap, m.normalMap, m.envMap]);
        const originals = maps();
        const stage = applyArtKitEnvironment(renderer, scene, { mood: "sunset", background: false });
        if (!fitFirst) await stage.ready;
        const fitted = fitGlbToSlot(glb.scene, { scene, targetHeight: 1.5 });
        scene.add(fitted.root);
        const atFit = { lit: Boolean(scene.environment), paint: factors(paint) };
        if (fitFirst) renderer.render(scene, camera);
        const source = await stage.ready;
        renderer.render(scene, camera);
        const result = {
          source, atFit, bounds: fitted.fittedBounds, triangles: renderer.info.render.triangles,
          shadows: renderer.shadowMap.enabled && meshes.every(mesh => mesh.castShadow && mesh.receiveShadow),
          pmrem: scene.environment?.mapping === T.CubeUVReflectionMapping,
          mapsUnchanged: maps().every((map, i) => map === originals[i]),
          materials: [...materials].map(m => ({ name: m.name, factors: factors(m) })),
          paint: factors(paint), error: renderer.getContext().getError(), png: renderer.domElement.toDataURL(),
        };
        stage.dispose();
        for (const mesh of meshes) mesh.geometry.dispose();
        for (const mat of materials) mat.dispose();
        return result;
      }
      try { return [await capture(true), await capture(false)] as const; }
      finally { renderer.dispose(); }
    });
    const dir = process.env.PRESSMAKE_IBL_CAPTURE_DIR;
    if (dir) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "fit-before-hdr.png"), Buffer.from(early.png.split(",")[1]!, "base64"));
      await writeFile(join(dir, "hdr-before-fit.png"), Buffer.from(late.png.split(",")[1]!, "base64"));
    }
    expect(errors).toEqual([]);
    expect(early.atFit).toEqual({ lit: false, paint: [0.7, 0.25, 1.05] });
    expect(late.atFit.lit).toBe(true);
    for (const result of [early, late]) {
      expect(result.source).toBe("hdr");
      expect(result.error).toBe(0);
      expect(result.shadows).toBe(true);
      expect(result.pmrem).toBe(true);
      expect(result.triangles).toBeGreaterThan(1000);
      expect(result.mapsUnchanged).toBe(true);
      expect(result.paint).toEqual([expect.closeTo(0.9, 5), expect.closeTo(0.14, 5), 1]);
    }
    expect(early.bounds).toEqual(late.bounds);
    expect(early.materials).toEqual(late.materials);
    expect(early.png === late.png).toBe(true);
  } finally { await browser.close(); }
}, 45_000);

it("renders the bundled HDR, fallback and 128 wet instances in WebGL2", async () => {
  const { browser, page, errors } = await launchKit();
  try {
    const result = await page.evaluate(async () => {
      const { kit } = window as unknown as { kit: typeof import("./high-craft-stage.js") & { T: typeof THREE } };
      const { T } = kit;
      const renderer = new T.WebGLRenderer({ alpha: true });
      renderer.setSize(256, 128);
      const scene = new T.Scene(), camera = new T.OrthographicCamera(-8, 8, 4, -4, 0.1, 50);
      camera.position.set(0, 10, 0);
      camera.up.set(0, 0, -1);
      camera.lookAt(0, 0, 0);
      const mat = kit.createWetSlickMaterial();
      const planes = new T.InstancedMesh(new T.PlaneGeometry().rotateX(-Math.PI / 2), mat, 128);
      for (let i = 0; i < 128; i++)
        planes.setMatrixAt(i, new T.Matrix4().makeTranslation(i % 16 - 7.5, 0, Math.floor(i / 16) - 3.5));
      scene.add(planes);
      const gl = renderer.getContext(), pixels = new Uint8Array(256 * 128 * 4);
      const results = [];
      for (const hdrUrl of [false, undefined] as const) {
        const env = kit.applyArtKitEnvironment(renderer, scene, { mood: "sunset", background: false,
          ...(hdrUrl === false ? { hdrUrl } : {}) });
        const source = await env.ready;
        renderer.render(scene, camera);
        gl.readPixels(0, 0, 256, 128, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        let covered = 0;
        for (let i = 3; i < pixels.length; i += 4) if (pixels[i]! > 50) covered++;
        results.push({ source, covered, error: gl.getError(), calls: renderer.info.render.calls });
        env.dispose();
      }
      renderer.dispose();
      return results;
    });
    expect(errors).toEqual([]);
    expect(result.map(r => r.source)).toEqual(["procedural", "hdr"]);
    for (const sample of result) {
      expect(sample.error).toBe(0);
      expect(sample.calls).toBe(1);
      expect(sample.covered).toBeGreaterThan(4000);
      expect(sample.covered).toBeLessThan(20000);
    }
    console.info("Wet slick WebGL2", result);
  } finally { await browser.close(); }
}, 45_000);
