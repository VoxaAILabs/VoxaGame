---
name: three-3d-creator
description: Three.js 3D composition, lighting/PBR/reflections, 120 Hz feel, and camera-allocated detail.
---

# Three.js 3D Creator

## 1. Two-Stage Cadence (`playable_draft` -> `visual_review` -> `refining`)
- **Playable draft (<=60s)**: Frame a lit subject, desktop + touch controls, goal and reset. Use ready local Blender/Env assets in v1 for subjects and near detail.
- Queue slower jobs (`waitSeconds: 0`). Adopt under `assets/`, verify real `pressmake_verify` (`playtest_candidate`) frames.

## 2. Lighting, PBR & Reflections
- Load GLBs via `createConfiguredGltfLoader`. Use `compile_environment_asset` near, instance far.
- WebGPU/WebGL2: use lookSpec and shell weather. One `createPathSurface` ribbon + `bindWetLayer` (`createWetAsphaltSurfaceAsync` on that mesh). Never overlay a mirror plane.
- Offline only: relative, `three`, `three/addons/*`, `@pressmake/game-sdk`, `@pressmake/three-runtime` and public subpaths.

## 3. Core Feel & 120 Hz Smoothness
- For 120 Hz physics set `simulationHz: 120`. Use SDK `createFixedStepPresentation` (`capture()`/step, `reset()` on restart, one `sample()`/frame), FX `renderTime += frameDt`.
- Keep `1280x720` and `390x844` clear (`touch-action: none`). Custom skins and direct edits by request.

```ts
import { Group, Mesh, MeshStandardMaterial, SphereGeometry, type AnimationClip } from "three";
import { createActorAnimationGraph, mountOriginalThreeGame, type BoundThreeLookSpecInput } from "@pressmake/three-runtime";

export async function mountOriginalSample(container: HTMLElement, lookSpec: BoundThreeLookSpecInput, clips: readonly AnimationClip[] = []) {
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

Exact TS in `references/three-runtime-api.md` and `driving-presets.md`. Skip `node_modules/@pressmake` scans.
Refs: `live-growth-workflow`, `procedural-sculpt-and-foliage`, `custom-vfx-authoring`, `racing-audio`, `vib3-visual-kits`, `combat-and-telemetry`.
