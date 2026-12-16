---
name: three-3d-creator
description: Author Three.js worlds with native WebGPU and TSL or optional runtime helpers.
---

# Three.js creation

The bundled Three.js is r180 (`0.180.0`), with WebGPU/TSL and WebGL2 paths. Establish the playable loop, readable action, composition, light direction and convincing contact first.

Offline imports include project-relative modules, `three`, `three/webgpu`, `three/tsl`, `three/addons/*`, `@pressmake/game-sdk`, `@pressmake/three-runtime` and their supported public subpaths. Keep one Three core. Choose the scene graph, shaders, camera, exposure, assets, interface and time step for this work.

## Native rendering

Own the renderer and loop. Initialize the real device, attach its canvas and bind the same scene and camera that you draw. For WebGPU wrap each draw in `renderSceneFrame` so the host can associate the actual submitted frame with gameplay. Await the draw before advancing state. No second render is needed.

```ts
import { registerSceneProbe, renderSceneFrame, unregisterSceneProbe } from "@pressmake/three-runtime";
import type { Scene as GameScene, Camera } from "three";
import type { WebGPURenderer } from "three/webgpu";

export function observe(renderer: WebGPURenderer, scene: GameScene, camera: Camera) {
  const probe = registerSceneProbe({ renderer, scene, camera });
  return {
    draw: () => renderSceneFrame(probe, () => renderer.renderAsync(scene, camera)),
    detach: () => unregisterSceneProbe(probe),
  };
}
```

Keep the gameplay bridge for real input, seeded restart and observable state. Detach before replacing the renderer or camera and dispose owned resources. Verify the actual backend on each device.

## Runtime helpers

Blank uses `await mountOriginalThreeGame({ container, title, selfManagedWorld: true })`. It supplies lifecycle, controls, state and observation while leaving the world untouched. Use the inferred handle or `MountedOriginalThreeGameHandle` to read `game.activeBackend`. Add your own objects in `onInit`. Choose `simulationHz` for your mechanics, interpolate moving poses consistently when needed and reset interpolation on restart.

To use the presentation kit, omit `selfManagedWorld` or set it to false and supply your chosen `lookSpec` or `artRecipe`. Individual helpers are optional. Use `createConfiguredGltfLoader` for offline Draco GLBs.

Self-managed worlds can opt into shared tools. Check the installed runtime exports for availability.

- On high-DPI displays, `resolution-budget` caps drawing-buffer pixel area to limit fill cost. For close-ups of metal or painted finishes, try rectangular softbox studio IBL to shape reflections.
- From `@pressmake/three-runtime/capabilities/world-dressing`, use `createInstancedDressing` for repeated moving details or `mergeRigidDressing` for rigid parts with `fixed: true` under one parent in one edit unit. Batch only verified, noninteractive `decorative: true` meshes. Keep editable objects, colliders, deforming meshes and individually replaceable asset slots separate.
- Give `createMechanicalCueDriver` the existing synth's `playCue` and one detent or contact stream to synchronize clicks, motion pulses and highlights. Respect mute and reduced motion. Call `reset()` on restart.

During authoring, pair references with gameplay captures by shot role and viewpoint. To check motion error, compare expected and sampled poses at matching ticks when timing matters.

Inspect original gameplay frames at the closest usable viewpoint and the contact or transition most likely to expose clipping, aliasing or missing shadows. Repeat the same seeded input after a fix. Check action, recovery and restart at 1280×720, 390×844 and 844×390 where applicable.

For reflective styles, try a local cubemap refreshed when nearby objects move, or a planar reflection for a flat surface when supported. Exclude the reflecting mesh during capture. Check roughness, contact shadows and foreground separation in motion. Compare frame-time percentiles with the effect enabled and disabled. Choose baked light, color grouping or flat shading when those suit the work.

See `references/three-runtime-api.md` for telemetry, clean covers, device handling, audio and signatures. Other references cover optional workflows and genre examples.
