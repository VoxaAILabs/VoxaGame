import * as T from "three/webgpu";
import type { lab } from "./coast";
import type { CoastResources } from "./resources";
import type { Ocean } from "./sea";
import type { Drive } from "./physics";

export function canUpgrade(renderer: T.WebGPURenderer, desktopDevice?: GPUDevice) {
  const { connection } = navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string };
  };
  if (typeof renderer.compileAsync !== "function" || typeof renderer.waitForGPU !== "function" ||
    matchMedia("(pointer: coarse)").matches || connection?.saveData ||
    ["2g", "slow-2g"].includes(connection?.effectiveType ?? "")) return false;
  // A split Workbench pane can be smaller than a phone on a capable desktop.
  if (desktopDevice) return !desktopDevice.adapterInfo?.isFallbackAdapter &&
    typeof desktopDevice.createRenderPipelineAsync === "function";
  return Math.min(screen.width, screen.height, innerWidth, innerHeight) >= 600;
}

export async function precompile(
  renderer: T.WebGPURenderer,
  camera: T.PerspectiveCamera,
  detail: Awaited<ReturnType<typeof lab>>,
  ocean: Ocean,
  resources: CoastResources,
  vehicle: Drive,
) {
  const { world, maps } = detail;
  const film = ocean.cinema!;
  for (const t of Object.values(maps)) {
    await resources.checkpoint();
    renderer.initTexture(t);
  }

  // Build the environment explicitly so a failed upgrade can release both
  // the filtered map and the generator's scratch targets on the live renderer.
  await resources.checkpoint();
  const originalTarget = renderer.getRenderTarget();
  const generator = new T.PMREMGenerator(renderer) as T.PMREMGenerator & {
    fromEquirectangular(texture: T.Texture): T.RenderTarget;
  };
  try {
    const environment = resources.own(generator.fromEquirectangular(world.environment!));
    environment.texture.name = world.environment!.name;
    world.environment = environment.texture;
  } finally {
    renderer.setRenderTarget(originalTarget);
    generator.dispose();
  }

  // Three builds the render list synchronously and then awaits GPU pipelines.
  // Restore the compact renderer state before yielding, even on a rejected pass.
  async function compile(target: T.RenderTarget | null, scene: T.Scene | T.QuadMesh) {
    await resources.checkpoint();
    const previous = renderer.getRenderTarget();
    const shadows = renderer.shadowMap.enabled;
    const tone = renderer.toneMapping, space = renderer.outputColorSpace;
    let work;
    try {
      renderer.shadowMap.enabled = true;
      renderer.setRenderTarget(target);
      if (!target) {
        renderer.toneMapping = T.NoToneMapping;
        renderer.outputColorSpace = T.LinearSRGBColorSpace;
      }
      const eye = scene instanceof T.QuadMesh ? scene.camera : target === ocean.mirror ? ocean.reflect : camera;
      work = renderer.compileAsync(scene, eye);
    } finally {
      renderer.setRenderTarget(previous);
      renderer.shadowMap.enabled = shadows;
      renderer.toneMapping = tone;
      renderer.outputColorSpace = space;
    }
    await work;
    resources.signal.throwIfAborted();
    if (renderer._isDeviceLost) throw Error("Device lost");
  }

  // Use the real cameras, lights and attachment formats so Three reuses the
  // pipelines on the first live draw. Slice the CPU side of compileAsync too.
  camera.updateMatrixWorld();
  ocean.reflect.copy(camera);
  async function prepare(scene: T.Scene, targets: T.RenderTarget[]) {
    scene.updateMatrixWorld();
    const meshes: { mesh: T.Mesh; visible: boolean; culled: boolean; mask: number }[] = [];
    scene.traverse((mesh) => {
      if (!(mesh instanceof T.Mesh)) return;
      meshes.push({ mesh, visible: mesh.visible, culled: mesh.frustumCulled, mask: mesh.layers.mask });
      mesh.visible = true;
      mesh.frustumCulled = false;
      mesh.layers.disableAll();
    });
    try {
      for (let i = 0; i < meshes.length;) {
        const first = meshes[i].mesh;
        let count = 1;
        // Most terrain tiles share one pipeline. New materials and instances
        // can each require a full TSL build even with asynchronous compilation.
        if (!(first instanceof T.InstancedMesh)) {
          while (count < 20 && meshes[i + count]?.mesh.material === first.material &&
            !(meshes[i + count].mesh instanceof T.InstancedMesh)) count++;
        }
        const batch = meshes.slice(i, i + count);
        for (const { mesh, mask } of batch) mesh.layers.mask = mask;
        for (const target of targets) await compile(target, scene);
        for (const { mesh } of batch) mesh.layers.disableAll();
        i += batch.length;
      }
    } finally {
      if (!resources.signal.aborted) {
        for (const { mesh, visible, culled, mask } of meshes) {
          mesh.visible = visible;
          mesh.frustumCulled = culled;
          mesh.layers.mask = mask;
        }
      }
    }
  }
  await prepare(world, [ocean.bottom, ocean.mirror]);
  film.construct(camera);
  await prepare(ocean.scene, [film.composite]);
  await compile(null, film.resolve!);
  // Submit the water solver, shadow and depth passes once without resolving
  // to the canvas. Compact remains the only visible scene during preparation.
  await resources.checkpoint();
  const previous = renderer.getRenderTarget();
  const shadows = renderer.shadowMap.enabled;
  try {
    renderer.shadowMap.enabled = true;
    detail.pool.update(0, vehicle, []);
    detail.pose(vehicle);
    detail.focus(camera);
    ocean.draw(renderer, world, camera, false);
  } finally {
    renderer.setRenderTarget(previous);
    renderer.shadowMap.enabled = shadows;
  }
  await renderer.waitForGPU();
  resources.signal.throwIfAborted();
  if (renderer._isDeviceLost) throw Error("Device lost");
}
