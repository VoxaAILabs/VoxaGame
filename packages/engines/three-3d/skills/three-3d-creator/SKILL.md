---
name: three-3d-creator
description: Author Three.js worlds with native WebGPU and TSL or optional runtime helpers.
---

# Three.js creation

Three.js r180 (`0.180.0`) supports WebGPU/TSL and WebGL2. Prioritize play, legible action, composition, lighting and contact.

Use one Three core. Import locally or from `three`, `three/webgpu`, `three/tsl`, `three/addons/*`, `@pressmake/game-sdk`, `@pressmake/three-runtime` and supported public subpaths.

## Native rendering

Initialize the device and attach its canvas. Bind the actual scene and camera. Wrap each WebGPU draw in `renderSceneFrame` and await it before advancing state. Never redraw for the probe.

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

Keep real input, seeded restart and observable state on the gameplay bridge. Detach before replacing camera or renderer, dispose resources and verify each device's backend.

## Simultaneous controls

Mouse pointerdown/up cover only first press and last release. Read `buttons` on pointermove too (left 1, right 2, middle 4), or use SDK `bindMouseButtons(canvas, (buttons, pressed, released) => …)`. Track touch IDs and key aliases independently. Clear on restart, cancel, blur and lock loss. Dispose listeners.

Test both release orders and single controls in `play_session`. Sample before, during and after overlap and on release. Mix keys into `{"type":"chord","codes":["MouseRight","MouseLeft"],"at":{"x":0.5,"y":0.5},"downMs":[0,250],"upMs":[900,700],"holdMs":900}` as needed. Reuse in `experienceProbe.desktop` without samples. For supported pairs add `"concurrent":{"heldCode":"MouseRight","actionCode":"MouseLeft","heldMetric":"bracing","at":{"x":0.5,"y":0.5}}` to `experienceProbe`. Verify reversible held state and an independent action outcome in `metric` using the actual controls.

## Runtime helpers

Blank uses `await mountOriginalThreeGame({ container, title, selfManagedWorld: true })` for lifecycle, input, state and observation. Read `game.activeBackend` on the inferred handle or `MountedOriginalThreeGameHandle`. Author in `onInit`, set `simulationHz`, interpolate poses and reset on restart.

For presentation helpers omit `selfManagedWorld` or set false and pass `lookSpec` or `artRecipe`. Load offline Draco GLBs with `createConfiguredGltfLoader`.

Check exports before using optional helpers.

- Cap high-DPI pixel area with `resolution-budget`. Try rectangular softbox studio IBL for metal or paint.
- Use `@pressmake/three-runtime/capabilities/world-dressing` for verified, noninteractive `decorative: true` meshes. Use `createInstancedDressing` for repeated moving parts, `mergeRigidDressing` for `fixed: true` parts sharing a parent and edit unit. Exclude editable, colliding, deforming or replaceable parts.
- Sync motion, highlights and sound via `createMechanicalCueDriver`, synth `playCue` and one detent or contact stream. Honor mute and reduced motion. Call `reset()` on restart.

Match references by view, role and tick. Inspect clipping, aliasing, shadows and contact up close during action, recovery and restart. Replay identical seed and inputs at 1280×720, 390×844 and 844×390 as applicable.

Exclude the reflector from local cubemap or planar captures. Compare separation in motion and frame-time percentiles with effects on/off. Consider baked or flat shading.

See `references/three-runtime-api.md` for telemetry, clean covers, devices, audio and signatures.

See `references/live-growth-workflow.md` for close-view UV profiles (`createProfileGeometry`), continuous multi-joint skinning (`createProceduralSculptBuilder` / `addChain` + `createHingeChain` + `measureMeshClearance`), contact handoffs and penetration checks (`createTwoBoneContact`, `createSocketFollower`), local surface relief (`createSurfaceStudy`), retargeting and shot studies.

## Offline modules

Prefer engine, SDK and relative imports. In `voxa.project.json` preserve entries, workers and style. New projects can start with `{"version":1,"entry":"src/main.ts","style":"src/style.css"}`. Map names to exact versions in `dependencyRequests` for host review. Only use approved, licensed SHA-256 locks in `dependencies`, including transitive imports. Never install or load parent or network packages.
