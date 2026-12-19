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

## Simultaneous controls

When controls can overlap, track them independently. A mouse emits pointerdown only on its first press and pointerup on its last release. Track `buttons` on pointermove too (left 1, right 2, middle 4), or use `bindMouseButtons(canvas, (buttons, pressed, released) => …)` from `@pressmake/game-sdk`. Clear on restart, cancel, blur and lock loss. Preserve independent touch IDs and keyboard aliases. Dispose listeners on teardown.

Test both release orders in `play_session`. For example, `{"type":"chord","codes":["MouseRight","MouseLeft"],"at":{"x":0.5,"y":0.5},"downMs":[0,250],"upMs":[900,700],"holdMs":900}` also works in `experienceProbe.desktop`. Mix key codes as needed. In the session add held samples before, during and after overlap, then sample release. Compare actual outcomes against each single control. For a supported pair add e.g. `"concurrent":{"heldCode":"MouseRight","actionCode":"MouseLeft","heldMetric":"bracing","at":{"x":0.5,"y":0.5}}` to `experienceProbe`. Expose a reversible held state and a separate `metric` for the action's result, such as a completed placement. Avoid substituting animation or a keyboard shortcut for that test.

## Runtime helpers

Blank uses `await mountOriginalThreeGame({ container, title, selfManagedWorld: true })`. It supplies lifecycle, controls, state and observation while leaving the world untouched. Use the inferred handle or `MountedOriginalThreeGameHandle` to read `game.activeBackend`. Add your own objects in `onInit`. Choose `simulationHz` for your mechanics, interpolate moving poses consistently when needed and reset interpolation on restart.

To use the presentation kit, omit `selfManagedWorld` or set it to false and supply your chosen `lookSpec` or `artRecipe`. Individual helpers are optional. Use `createConfiguredGltfLoader` for offline Draco GLBs.

Self-managed worlds can opt into shared tools. Check the installed runtime exports for availability.

- On high-DPI displays, `resolution-budget` caps drawing-buffer pixel area to limit fill cost. For close-ups of metal or painted finishes, try rectangular softbox studio IBL to shape reflections.
- From `@pressmake/three-runtime/capabilities/world-dressing`, use `createInstancedDressing` for repeated moving details or `mergeRigidDressing` for rigid parts with `fixed: true` under one parent in one edit unit. Batch only verified, noninteractive `decorative: true` meshes. Keep editable objects, colliders, deforming meshes and individually replaceable asset slots separate.
- Give `createMechanicalCueDriver` the existing synth's `playCue` and one detent or contact stream to synchronize clicks, motion pulses and highlights. Respect mute and reduced motion. Call `reset()` on restart.

Match captures to references by view, shot role and simulation tick. At the closest playable view, inspect clipping, aliasing and shadows during action, recovery and restart. Replay the same seed and input at 1280×720, 390×844 and 844×390 where applicable.

For reflections try a local cubemap or planar capture, omitting the reflector. Check separation and contact in motion. Compare frame-time percentiles with and without the effect. Baked light or flat shading may suit the work.

See `references/three-runtime-api.md` for telemetry, clean covers, device handling, audio and signatures. Other references cover optional workflows and genre examples.

For close interactions, read `references/live-growth-workflow.md` for shot assessment, retargeting, grip and release, reversible materials and inspection angles.

## Offline modules

Prefer engine, SDK and relative imports. In `voxa.project.json` preserve entries, workers and style. New projects can start with `{"version":1,"entry":"src/main.ts","style":"src/style.css"}`. Map names to exact versions in `dependencyRequests` for host review. Only use approved, licensed SHA-256 locks in `dependencies`, including transitive imports. Never install or load parent or network packages.
