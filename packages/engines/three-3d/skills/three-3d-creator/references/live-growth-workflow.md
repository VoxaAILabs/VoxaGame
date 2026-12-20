---
name: live-growth-workflow
description: Build and refine close-view forms, articulated multi-joint rigs, grip handoffs, local surfaces and shot studies.
triggers: [close-up, closeup, near-field, articulated, articulation, hinge, joint, limb, wrist, gripper, grip, grasp, release, pick up, handoff, flexible, bend, contact, retarget, ik, anchor, sculpt, surface, material, showcase, turntable, live-growth, graybox, playable, prototype, hot-swap, progressive, preview, streaming, milestone, first-playable, 近看, 近景, 特写, 关节, 弯曲, 卷曲, 软体, 手臂, 转腕, 握持, 放开, 转交, 交接, 穿插, 轮廓, 接触, 动画, 贴地, 材质, 雕塑, 展台, 精修, 渐进, 灰盒, 原型]
---

# Close-view forms, articulation, surfaces and iteration

Use these tools on first creation as well as later refinement whenever a subject is seen up close, articulates across multiple joints, holds or transfers props, or carries tactile surface relief. Keep intentionally flat, distant, or rigid silhouettes simple.

## Articulated forms, joints and contact

Start from the silhouette at the closest intended pose. Block out cross sections through the load path, taper and recenter them, then add shoulders, bevels or creases where reflections break. Use distinct pivots at articulated boundaries; prefer one continuous skinned bend over stacked rigid beads. Keep rigid independent parts as separate nodes on real pivot axes.

The helpers below are independently reusable from `@pressmake/three-runtime`. No builder is required. Use native `THREE.Bone` links for `createHingeChain` and `createTwoBoneContact`, an object for `createSocketFollower`, and a compatible mesh for `createSurfaceStudy`. Both `syncSkinnedMeshWorld` and `measureMeshClearance` accept native `THREE.SkinnedMesh` or `THREE.Mesh`. Call `builder.addChain(...)` repeatedly on one shared `ProceduralSculptBuilder` to author multi-branch articulated rigs in one `SkinnedMesh` (one draw call) with automatic smooth joint weights, isolated `rig.parts[id]` ranges, and orientation-preserving hinge axes (including mirrored transforms). Pass `materialMode: "standard"` (or a caller-owned `material`) when pairing a rig with `createSurfaceStudy`.

```ts
import * as T from "three";
import {
  createProfileGeometry, createSurfaceStudy, createTwoBoneContact, createSocketFollower,
  createProceduralSculptBuilder, createHingeChain, measureMeshClearance,
  type SurfaceField, type SocketFit,
} from "@pressmake/three-runtime";

export function section(sag: number, field: SurfaceField, signal: AbortSignal) {
  const geometry = createProfileGeometry([
    [0, .19, .12], [.04, .22, .15], [.62, .16, .13, .02, -.04], [.65, .14, .11, .02, -.04],
  ], { power: [4, 4, 2, 2], sides: 8, maxChordError: sag });
  const original = new T.MeshStandardMaterial({ roughness: 1, metalness: 1 });
  const mesh = new T.Mesh(geometry, original);
  const surface = createSurfaceStudy(mesh);
  const ready = surface.previewAsync("local", field, signal);
  return { mesh, ready, dispose() { surface.restore(); geometry.dispose(); original.dispose(); } };
}

export function woven(width: number, span: [number, number], threads: number, height: number): SurfaceField {
  return { width, span, repeat: "u", sample(u, v) {
    const weave = Math.sin(2 * Math.PI * threads * u) * Math.cos(2 * Math.PI * threads * v);
    const seam = Math.exp(-((v - .18) ** 2) * 3000);
    return { relief: height * (weave + 2 * seam), roughness: .77 + .08 * weave, metalness: 0 };
  } };
}

// One continuous multi-joint branch. Repeat addChain on a shared builder for branching rigs.
export function flex(
  matrix: T.Matrix4,
  distance: (world: T.Vector3) => number,
  field?: SurfaceField,
  signal?: AbortSignal,
) {
  const builder = createProceduralSculptBuilder({ bakeAO: false, verticalShading: false, smoothNormalBlend: 1 });
  const branch = builder.addChain({
    id: "branch", matrix, color: 0xabcabc, sides: 12,
    joints: [0, .4, .7],
    rings: [[0, .10], [.32, .09], [.4, .10], [.5, .09], [.7, .085], [.82, .08], [1, .055]],
  });
  const rig = builder.build({ materialMode: "standard" });
  const surface = field ? createSurfaceStudy(rig.mesh) : null;
  const ready = surface && field ? surface.previewAsync("skin", field, signal) : Promise.resolve(false);
  const range = rig.parts[branch.part];
  const chain = createHingeChain(branch.joints.map(i => ({ joint: rig.boneList[i]!, axis: branch.axis, limits: [0, 1.5] })));
  const clearance = () => measureMeshClearance(rig.mesh, distance, { range });
  try {
    const angles = chain.fit([.65, 1.2, .9], clearance, 10, signal);
    return { rig, angles, chain, range, clearance, ready, dispose() { surface?.restore(); rig.dispose(); } };
  } catch (error) { surface?.restore(); rig.dispose(); throw error; }
}

export function bind(prop: T.Object3D, upper: T.Object3D, lower: T.Object3D, end: T.Object3D) {
  const carrier = createSocketFollower(prop);
  const limb = createTwoBoneContact(upper, lower, end);
  return {
    support(target: T.Object3D, pad: T.Vector3, pole: T.Vector3, bend: [number, number]) {
      return limb.solve({ target, offset: pad, pole, bend });
    },
    transfer(socket: T.Object3D, fit: SocketFit) {
      const before = carrier.measure(socket, fit);
      return { before, accepted: carrier.hold(socket, fit) };
    },
    follow: carrier.update, release: carrier.release, inspectPad: carrier.inspectPad,
    reset() { carrier.release(); limb.reset(); },
  };
}
```

- **Multi-branch rigs & custom weights**: Give each branch its own `id`, `parent`, `matrix`, `joints`, flexion limits and closure timing; `addChain` bridges roots into `parent` when rings start before `joints[0]` and isolates `rig.parts[id]` so one branch's fit or `inspectPad` never collides with another. For explicit custom weights per ring, `loft` still accepts `{ part, profile: { matrix, influences } }` (up to 4 `[joint, weight]` pairs per station) or `{ profile: { blend: { bone, weights } } }`.
- **Fitting & replay**: Fit once per load in its grip frame with `chain.fit(targetAngles, () => measureMeshClearance(rig.mesh, distance, { range }), steps, signal)`. Replay at zero allocation with `chain.apply(angles, weight, fromAngles)`. `fit` restores the prior pose, returns `null` for an obstructed rest pose and throws on cancellation. A non-null pose may still leave a gap or clip a thin obstacle between samples — check the returned clearance, full blend, wrist turns and adjacent parts. Cache compatible poses, invalidate on geometry/scale/bind changes, restore with `chain.reset()` and dispose on teardown.
- **Contact, retargeting & handoff**: Use `resolveActorSockets` with explicit anchors when available and calibrate bounds-derived guesses against visible surfaces. Call `retargetMotionClip(clip, sourceRoot, targetRoot, [{ source, target }])` in rest poses (`basis` for axis corrections, `translationScale` only for translating links) and feed clips into `createActorAnimationGraph` (`transitionTo(state, { syncPhase: true })` for loops). In `onSample` after mixer evaluation, apply independent local joint rotations from rest, solve the carrying chain (`createTwoBoneContact`), call `carrier.update()` to follow the prop, then solve secondary pads against children of the prop. Keep targets independent of their own chains and use positive uniform link scales. Check `reachable`, `applied` and `errorWorld`; flexion limits run from `0` (straight) to `π` (folded).
- **Transfer, release & penetration checks**: On exact `playOneShot` markers, gate handoffs with `transfer(socket, { grip, gripRotation, maxGapWorld, maxAngle })`. Rejection leaves the original holder active; advance simulation ownership only on success, then release the outgoing support independently. `release()` preserves the last pose in the prop's parent for simulation to take over. Reset on interruption, teleport or restart. On inspection ticks (including wrist turns and extreme poses), call `inspectPad(rig.mesh, innerBox, rig.parts[id])` using a conservative prop-local `Box3` inside the solid (excluding rounded edges/gaps). `inspectPad` checks triangles including edge crossings and returns `null` when unavailable. `measureMeshClearance` samples vertices, edge points and centroids and throws on invalid input. Both call `syncSkinnedMeshWorld`. For custom posed-vertex checks, stop if it returns `false`. Verify visible penetration in the rendered crop.

## Surface relief, profiles and draw budget

- **Adaptive profiles**: `createProfileGeometry` takes `[y, rx, rz?, zOff?, xOff?]` rows with `power` (2 = elliptical, higher = broader flats) and optional `maxChordError` set from projected contour sag divided by pixels per local unit (omit for deliberate facets). The side seam repeats U; end caps use separate planar UVs overlapping the side chart (use `capStart: false` / `capEnd: false` for distinct end materials).
- **Local surface relief**: Choose `relief` in the same units as `span` and mask locally (directional grooves + polished edge roughness for metal; tread depth + zero metalness for rubber; weave aligned to cut + fold creases for cloth). `SurfaceField` multiplies material `roughness` and `metalness` (`materialMode: "standard"` sets `roughness: 1, metalness: 0`; set `rig.material.metalness = 1` or pass a custom `material` for metallic fields) and needs real lighting/environment for reflective finishes. Preserve UV layout, color space and original textures. For custom shaders use `createSurfaceStudy(mesh, (original, maps) => freshMaterial)` or `bakeSurfaceField(field)` and bind tangent normals, linear roughness G and optional metalness B explicitly. Abort stale async bakes, check the returned boolean and dispose only owned resources.
- **Second angle & batching**: For an inspection angle without moving the subject, use `createAssetReviewCamera(camera, subject).show(direction)` and restore with `null` (use an independent camera for lens-mounted subjects). For static rigid pieces sharing one material, `mergeStaticProps([{ id, geometry, matrix }], { material })` preserves `geometry.userData.pressmakeParts`. Keep distinct materials, custom attributes, editable pieces, skin and moving parts separate. For repeated decorative leaves/trim, reuse geometry/material or use `createInstancedDressing` (`update(dirtyIds)`, `chunk.sources[instanceId]`). Compare first draw, steady frames, contacts and silhouettes in matched shots before adopting.

## Decide what deserves a close pass

Start with the creator's selection, closest playable compositions, recurring silhouettes and consequential contacts. Keep source, slot, license, reference hashes and matching version together.

For a shot study, import `createAssetStudy` from `@pressmake/game-sdk` with stable object IDs and optional `{ action: () => currentAction }`. Call `study.mark(id, "contact")` at physical engagement and `study.mark(id, "interaction")` on real use (once per event; reset on restart). Pass `assetStudy: study` to `mountOriginalThreeGame` during inspection (read `snapshot.metrics.assetStudy`), or call `study.sample(tick, [{ objectId, screenBounds: computeScreenBounds(subject, camera, scene) }])` in an independent loop; omit during ordinary play. Compare `study.rank(undefined, actionId)` for brief reveals against `study.rank(selectedId)`. Occluded projections can overstate coverage and a small moving joint can matter more than a large background — verify actual pixels.

With `pressmake_verify` use `action: "play_session"` (`open`, `act`, `capture` with full frame and source-pixel `crop: { x, y, width, height }`, `burstCount`/`intervalMs` for sequences, `close` and reopen after edits). Match `assetReview` / `actionProbes` against real controls, preconditions and simulation metrics across approach, contact, sustained motion, transfer, release, recovery, re-entry and a miss or interruption.

## Safe replacement and iteration

For a rapid prototype or progressive live-growth, keep validated states recoverable and preserve creator edits. Queue permitted media asynchronously where available, collect with `resume_media` and inspect scale, pivot, material slots, rig and animation at gameplay distance before swapping. Load replacements before detaching the old model, keep stable IDs and working fallbacks, release only unshared resources and report missing required assets.

For a managed Blender source, check `pressmake_context` (`action: "blender_capabilities"`). Only after `os-sandbox-verified` use `pressmake_asset` (`action: "run_blender_asset_job"`, existing `slotId`, `mode: "sandboxed-script"`, `seed`, editable `scriptPath`; copy retained read-only scripts before editing). Prefer explicit shader inputs; set `mat["pressmakeViewportOnly"] = True` for intentional viewport overrides. Never launch Blender directly. Verify the runtime LOD via `loadConfiguredGlb(loader, url, signal, adoptedHash, slotId)`. After every change, check real desktop and touch inputs, action frames, repeated restarts and all host-selected viewports.
