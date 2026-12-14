---
name: three-3d-creator
description: Three.js 3D composition, lighting/PBR/reflections, 120 Hz feel, and camera-allocated detail.
---

# Three.js 3D Creator

## 1. Two-Stage Cadence (`playable_draft` -> `visual_review` -> `refining`)
- **Playable draft (<=60s)**: Land `src/main.ts` with clear framing, real lighting, desktop + touch input, core mechanic, outcome, and deterministic reset.
- **Async assets & refinement**: Queue heavy 3D/audio jobs (`waitSeconds: 0`), split modules, adopt assets under `assets/`, and iterate from real frames via `pressmake_verify` (`playtest_candidate`). First playable is a draft, not final visual delivery.

## 2. Composition, Lighting, PBR & Reflections
- **Camera-distance detail & compiled environment GLBs**: Focus hero/0–30m detail via `pressmake_asset` (`action: "compile_environment_asset"`) for street blocks, roads, and terrain GLBs instead of hand-coded cylinders/striped canvases; instance mid/far silhouettes.
- **WebGPU/WebGL2** Use the bound lookSpec and shell weather. For wet roads use `createWetAsphaltSurfaceAsync`, planar on flats, local probes on bends. Set `simulationHz: 120` for 120 Hz racing physics.
- **Offline imports only**: Relative modules, `three`, `three/addons/*`, `@pressmake/game-sdk`, `@pressmake/three-runtime` (`/craft`, `/procedural-sculpt`, `/procedural-foliage`, `/rig`, `/audio-bridge`, `/reactive-water`, `/capabilities/*`).

## 3. Core Feel & 120 Hz Smoothness
- **120 Hz interpolation**: Use `@pressmake/game-sdk` `createFixedStepPresentation` (`capture()`/step, `reset()` on restart, one `sample()`/frame); drive shake/ambient FX with `renderTime += frameDt`.
- **Minimal HUD**: Keep `1280x720` and `390x844` unobstructed (`touch-action: none`); add custom UI skins or explicit direct-edit bindings only when requested.

```ts
import { Group, Mesh, MeshStandardMaterial, SphereGeometry, type AnimationClip } from "three";
import lookSpec from "./look-spec.json";
import { createActorAnimationGraph, mountOriginalThreeGame } from "@pressmake/three-runtime";

export async function mountOriginalSample(container: HTMLElement, clips: readonly AnimationClip[] = []) {
  let held = false, touch = false, t = 0, z = 0;
  const hero = new Group();
  let anim: ReturnType<typeof createActorAnimationGraph> | null = null;
  container.tabIndex = 0;
  container.onkeydown = e => { if (e.code === "KeyW") held = true; };
  container.onkeyup = e => { if (e.code === "KeyW") held = false; };
  container.onblur = () => { held = false; };
  return await mountOriginalThreeGame({
    requestedBackend: "auto", simulationHz: 60,
    container, lookSpec, title: "3D",
    touchActions: [{ id: "boost", label: "Boost", kind: "button", side: "right", accent: true }],
    onInit(ctx) {
      hero.add(new Mesh(new SphereGeometry(0.6, 24, 16), new MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.35 })));
      ctx.scene.add(hero); ctx.setFocalObject(hero); anim = createActorAnimationGraph(hero, clips);
    },
    onStart() { container.focus(); },
    onTouchAction(id, active) { if (id === "boost") touch = active; },
    onReset() { t = 0; z = 0; held = touch = false; hero.position.set(0, 0, 0); },
    onFixedStep(c, dt) { if (c.phase !== "playing") return; t += dt; if (held || touch) z = Math.max(-6, z - dt * 5); anim?.update(dt); },
    onFrame(_c, dt) { void dt; hero.position.z = z; },
    getState() { return { metrics: { t: Number(t.toFixed(3)), z: Number(z.toFixed(2)) }, objects: [{ objectId: "hero", kind: "hero", label: "Hero", object3d: hero }] }; },
  });
}
```

Refs (`references/`): `three-runtime-api`, `live-growth-workflow`, `driving-presets`, `procedural-sculpt-and-foliage`, `custom-vfx-authoring`, `racing-audio`, `vib3-visual-kits`, `combat-and-telemetry`.
