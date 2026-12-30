---
name: three-3d-creator
description: Author Three.js worlds with WebGPU/TSL or optional articulated skinning, clearance, contact and surface helpers.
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

## Materials, impacts and sound

- Sculpt the hero silhouette and moving parts in Blender or Voxa3D, or select a licensed art-kit PBR GLB. Check scale, material maps, pivots and contact shadows in play. Reserve `BoxGeometry` for blocking or collision. Instance varied silhouettes for crowds.
- In a self-managed WebGL2 world use `applyArtKitEnvironment(renderer, scene, { mood: "sunset" })` from `@pressmake/three-runtime`. Await `ready`. Stage `assets/art-kit/hdri/` with alpine-day for morning/noon, golden-coast for sunset or night-city for twilight/night_floodlit (all .hdr). Use `hdrUrl: false` for the offline sky. Mark shadow casters and receivers. Dispose the rig before replacing the renderer.
- Share `createWetSlickMaterial({ oil: 0.3 })` on varied UV planes just above asphalt. Set oil to zero for water. Inspect grazing reflections and soft edges, avoid dotted canvas stamps. Dispose the material.
- Use `createDetachableDebrisSystem(scene, { onImpact })` for tumbling parts and contact sparks. Call `detach(part, { kind: "wheel", velocity, spin, radius })` on a centered rigid child, `update(dt)` in seconds, `skids.stamp(x,y,z,heading,intensity)` during slip and `skids.breakTrack()` on release. Reset on restart and dispose on teardown.
- Layer licensed recordings or available ElevenLabs effects with ambience and impacts. Keep synth cues supplemental. For custom audio pass one `createVoxaPlayAudioManager` from `@pressmake/game-sdk/voxa-play` as game `externalAudio` and VoxaPlay `audio` with `autoBindUserGestures: false`. Register every context and media element, route the mix through a dedicated unity `getOutputGate`, and unlock in `onUnlockInGesture`. With `starterAudio: false`, `onAudioUnlock` receives no context. For a runtime-owned shared context use the one passed to `onAudioUnlock`. Verify silence, suspension and closure to prevent AUDIO_LEAK.

For long finite rounds only, end each intermediate stage with a named conditional wait such as `{"type":"wait","checkpoint":"lap 2","until":{"condition":{"operator":"gte","metric":"lap","value":2},"timeoutMs":8000}}` in the terminal path. Allow up to four stages, each with real input, six steps and 12 s of waits, up to 24 s and 24 presses/contacts total. Keep the primary action short.

- Cap high-DPI pixel area with `resolution-budget`. Try rectangular softbox studio IBL for metal or paint.
- Use `@pressmake/three-runtime/capabilities/world-dressing` for verified, noninteractive `decorative: true` meshes. Use `createInstancedDressing` for repeated moving parts, `mergeRigidDressing` for `fixed: true` parts sharing a parent and edit unit. Exclude editable, colliding, deforming or replaceable parts.
- Sync motion, highlights and sound via `createMechanicalCueDriver`, synth `playCue` and one detent or contact stream. Honor mute and reduced motion. Call `reset()` on restart.

Match view, role, tick, seed and inputs. Check clipping, aliasing, shadows and contact in action, recovery and restart at 1280×720, 390×844 and 844×390 as applicable.

Exclude the reflector from local cubemap or planar captures. Compare separation in motion and frame-time percentiles with effects on/off. Consider baked or flat shading.

See `references/three-runtime-api.md` for telemetry, covers, devices, audio and signatures.

See `references/live-growth-workflow.md` for `createProfileGeometry`, continuous multi-joint skinning (`createProceduralSculptBuilder` / `addChain`, `createHingeChain`, `measureMeshClearance`, `syncSkinnedMeshWorld`), contact (`createTwoBoneContact`, `createSocketFollower`), `createSurfaceStudy`, retargeting and shot studies.

## Offline modules

Prefer engine, SDK and relative imports. In `voxa.project.json` preserve entries, workers and style. New projects can start with `{"version":1,"entry":"src/main.ts","style":"src/style.css"}`. Map names to exact versions in `dependencyRequests` for host review. Only use approved, licensed SHA-256 locks in `dependencies`, including transitive imports. Never install or load parent or network packages.
