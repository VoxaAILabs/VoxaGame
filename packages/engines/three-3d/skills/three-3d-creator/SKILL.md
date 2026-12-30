---
name: three-3d-creator
description: Build Three.js worlds with WebGPU/TSL or WebGL2, articulated motion and contact.
---

# Three.js creation

Use one Three r180 core. Import locally or from `three`, `three/webgpu`, `three/tsl`, `three/addons/*`, `@pressmake/game-sdk`, `@pressmake/three-runtime` and supported subpaths.

## Rendering and lifecycle

Blank uses `await mountOriginalThreeGame({ container, title, selfManagedWorld: true })`. Check `game.activeBackend`, build in `onInit`, set `simulationHz` and interpolate poses. For starter presentation omit `selfManagedWorld` and pass `lookSpec` or `artRecipe`.

For native WebGPU, initialize the device and attach its canvas. Await each draw before advancing state. Observe the actual scene without redrawing.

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

Keep real input, state and seeded restart on the gameplay bridge. Detach before replacing the camera or renderer. Dispose resources and listeners.

## Simultaneous controls

Use SDK `bindMouseButtons` or read `buttons` on pointermove as well as down/up. Track touch IDs and key aliases separately. Clear on restart, cancel, blur and lock loss.

In `play_session` test single controls and both release orders. Sample before, during and after overlap. Replay the chord in `experienceProbe.desktop` without samples, e.g. `{"type":"chord","codes":["MouseRight","MouseLeft"],"at":{"x":0.5,"y":0.5},"downMs":[0,250],"upMs":[900,700],"holdMs":900}`. Use `concurrent` to verify a reversible `heldMetric` and independent action `metric`.

## Materials, impacts and sound

- Use sculpted PBR GLBs from Blender, Voxa3D or licensed art-kit assets. Check pivots, scale and contact shadows. Load Draco via `createConfiguredGltfLoader`.
- For self-managed WebGL2 use `const rig = applyArtKitEnvironment(renderer, scene, { mood: "sunset" })`. Await `rig.ready` and dispose on teardown. Use `hdrUrl: false` for the offline sky.
- Share `createWetSlickMaterial({ oil: 0.3 })` across varied UV planes above asphalt. Use zero for water.
- Use `createDetachableDebrisSystem(scene, { onImpact })` for tumbling parts, sparks and skid ribbons. Update in seconds and reset on restart.
- Layer recordings or ElevenLabs effects. Share one `createVoxaPlayAudioManager` from `@pressmake/game-sdk/voxa-play` as `externalAudio` and VoxaPlay `audio` with `autoBindUserGestures: false`. Register all contexts and media. Use `getOutputGate` and `onUnlockInGesture`. With `starterAudio: false`, `onAudioUnlock` gets no context. Verify mute, suspension and closure.

## Checks and references

Keep primary probes short. On finite terminal paths, named `checkpoint` waits separate up to four stages. Each needs input and allows six steps and 12 s of waits. Cap total waits at 24 s and presses or contacts at 24.

Cap pixels via `resolution-budget`. Exclude reflectors from their captures. Check action, recovery and restart at 1280x720, 390x844 and 844x390. Compare frame times with effects on and off. Respect reduced motion.

Use `@pressmake/three-runtime/capabilities/world-dressing` only for noninteractive `decorative: true` meshes. Instance moving copies. Merge fixed parts sharing a parent and edit unit. Sync motion and sound with `createMechanicalCueDriver`.

See `references/three-runtime-api.md` for devices, audio and telemetry. See `references/live-growth-workflow.md` for `createProfileGeometry`, `addChain`, `createHingeChain`, `measureMeshClearance`, `syncSkinnedMeshWorld`, `createTwoBoneContact` and `createSocketFollower`.

Preserve entries, workers and style in `voxa.project.json`. Request exact versions in `dependencyRequests`. Use only approved, licensed SHA-256 locks in `dependencies`, including transitive imports. Never load parent or network packages.
