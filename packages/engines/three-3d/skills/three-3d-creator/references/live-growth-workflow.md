---
name: live-growth-workflow
description: Revise exposed forms and surfaces, solve joints and transfer grips with measured residuals.
triggers: [close-up, handoff, articulation, near-field, 近看, 近景, 特写, 关节, 转交, 交接, 穿插, 轮廓, contact, retarget, ik, anchor, 接触, 动画, 握持, 贴地, 精修, live-growth, graybox, greybox, prototype, playable, milestone, hot-swap, preview, streaming, progressive, first-playable, 渐进, 实时预览, 灰盒, 亮屏骨架, 实时成长, 首屏可玩, 原型]
---

# Iterating on a playable scene

For a rapid prototype, try a simple interactive version while slow assets are pending. A finished visual element or existing template is equally suitable. Keep validated states recoverable and preserve the creator's current edits.

## Replace safely

Queue permitted media asynchronously where available. Continue designing the core action. Collect the original operation with `resume_media` and inspect the actual output before swapping.
Check scale, pivot, material slots, rig and animation at gameplay distance. Load replacements before detaching the old model and release only unshared resources.
Keep stable IDs and a working fallback on failure. Report missing required assets.

## Check each change

Use real inputs, inspect the action frame on desktop and touch, and repeat a restart. Check the final version with all host-selected viewports. A successful compile is only a preview milestone.

## Decide what deserves a close pass

Start with the creator's selection, closest playable compositions, recurring silhouettes and consequential contacts. Use approved references and the existing composition and material language, or choose an original direction if open. Let later creator intent revise it. Keep source, slot, license, reference hashes and the matching version together. Keep small changes local.

For a shot study, import `createAssetStudy` from `@pressmake/game-sdk`. Use stable object IDs. Call `study.mark(id, "contact")` at physical engagement and `study.mark(id, "interaction")` on a real use. Inspect `study.rank(selectedId)` for projected screen area, frequency, peak tick and counts. Mark once per event. An occluded projection can overstate coverage. Verify pixels before choosing work. Reset on restart.

Use `createAssetStudy({action: () => currentAction})` with stable simulation action IDs. Check `study.rank(undefined, id)` within each action, including brief reveals, against the full `study.rank()`. Inspect the peak tick and neighboring frames. Treat projection and labels as leads. A small moving joint may matter more than a large background. Keep intentionally flat or quiet areas simple.

An author handoff may include `assetReview`. Match each detail to its original, then compare the same input and phase after a small change. With `pressmake_verify` use `action: "play_session"`, `sessionAction: "open"`, then `"act"` and `"capture"` with the returned sessionId. Inspect both full images and `crop: {x,y,width,height}` in source pixels. For a sequence use burstCount and intervalMs. Close the session and reopen after edits. If actionProbes are supplied, match the action, actual control, precondition, engagement and outcome to observable simulation metrics. Keep input and metrics truthful. Compare approach, contact, sustained motion, transfer, release, recovery and re-entry where applicable. Include a miss or interruption. A marker alone cannot establish contact. Preserve the previous source until actual use, motion and the host review support replacement.

Pass `assetStudy: study` to `mountOriginalThreeGame` during inspection with `getState` descriptors bound to visible objects. Read `snapshot.metrics.assetStudy`. In an independent loop call `study.sample(tick, [{objectId, screenBounds: computeScreenBounds(subject, camera, scene)}])` at selected simulation ticks, including absence. Omit this optional work during ordinary play.

## Revise a model or surface

Use an offline builder, a permitted managed job or authorized library or external media as appropriate for each part. For a managed source, check `pressmake_context` with `action: "blender_capabilities"`. Only after `os-sandbox-verified` use `pressmake_asset` with `action: "run_blender_asset_job"`, the existing `slotId`, `mode: "sandboxed-script"`, `seed` and editable `scriptPath`. Copy a retained read-only script to a new editable source before editing. Preserve required inputs. Prefer explicit shader inputs for authored shading. Set the Blender material property `mat["pressmakeViewportOnly"] = True` for intentional viewport overrides of untouched default shading. Do not launch the tool directly. Check the staged receipt and actual runtime LOD via `loadConfiguredGlb(loader, url, signal, adoptedHash, slotId)`. Never substitute a preview for a verified deliverable.

### Shape at the exposed scale

Start with the silhouette at the closest intended pose. Block out cross sections through the load path, taper and recenter them, then add a shoulder, bevel or opening where the contour or reflection breaks. Use distinct pivots at articulated boundaries. Prefer one continuous bend over stacked joint beads. For deliberately faceted work choose a few sides or flat shading. Check the result in motion before increasing sampling.

The following functions are independently reusable. Profile rows are [y, radiusX, radiusZ, offsetZ, offsetX]. Set local sag from the projected contour error you can see, divided by pixels per local unit at that shot. Omit it for fixed facets. Rebuild only on a design or quality change. The shared side seam repeats U. End caps have separate planar UVs overlapping the side chart. For distinct end materials use open ends and author separate caps.

```ts
import * as T from "three";
import {
  createProfileGeometry, createSurfaceStudy, createTwoBoneContact, createSocketFollower,
  createProceduralSculptBuilder, createHingeChain,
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
    const weave = Math.sin(2*Math.PI*threads*u) * Math.cos(2*Math.PI*threads*v);
    const seam = Math.exp(-((v-.18)**2) * 3000);
    return { relief: height * (weave + 2*seam), roughness: .77 + .08*weave, metalness: 0 };
  }};
}

// One continuous branch. Repeat in a shared builder for a branching rig.
// Supply a signed distance to the actual load in world coordinates.
export function flex(matrix: T.Matrix4, distance: (world: T.Vector3) => number, signal?: AbortSignal) {
  const builder = createProceduralSculptBuilder({bakeAO:false, smoothNormalBlend:1});
  const joints = [0,.4,.7].map((y,i) => {
    const p = new T.Vector3(0,y,0).applyMatrix4(matrix);
    return builder.joint(String(i), i-1, p.x,p.y,p.z);
  });
  builder.use(0).loft(0,0, [[0,.10],[.32,.09],[.4,.10],[.5,.09],[.7,.085],[.82,.08],[1,.055]],
    0xabcabc, 12,0,0,true, {profile:{matrix, influences:[
      [[0,1]], [[0,1]], [[0,.5],[1,.5]], [[1,1]], [[1,.5],[2,.5]], [[2,1]], [[2,1]],
    ]}});
  const rig = builder.build();
  rig.root.updateMatrixWorld(true);
  const axis = new T.Vector3(1,0,0).transformDirection(matrix);
  const chain = createHingeChain(joints.map(i => ({joint:rig.boneList[i]!, axis, limits:[0,1.5]})));
  const a = new T.Vector3(), b = a.clone(), p = a.clone();
  const count = rig.mesh.geometry.getAttribute("position").count;
  function clearance() {
    let gap = Infinity;
    for (let i=0; i<count; i++) {
      const j = i%3===2 ? i-2 : i+1;
      rig.mesh.getVertexPosition(i,a).applyMatrix4(rig.mesh.matrixWorld);
      rig.mesh.getVertexPosition(j,b).applyMatrix4(rig.mesh.matrixWorld);
      for (let k=0; k<4; k++) gap = Math.min(gap, distance(p.lerpVectors(a,b,k/4)));
    }
    return gap;
  }
  try {
    const angles = chain.fit([.65,1.2,.9], clearance, 10, signal);
    return {rig, angles, chain, clearance};
  } catch (error) { rig.dispose(); throw error; }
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

Choose relief in the same units as span and mask it locally. For brushed metal use directional grooves and a roughness change at polished edges. For rubber vary tread depth and wear around loaded areas with zero metalness. For cloth align thread direction to the cut and fold at compression. Vary structure first. Inspect moving highlights and distant shimmer. The field multiplies material values. In the example both bases are 1, so always specify metalness. Supply a real environment for reflective finishes.

Preserve UV layout, color space and existing maps. For custom shaders use `createSurfaceStudy(mesh, (original, maps) => freshMaterial)` or `bakeSurfaceField(field)` and bind tangent normals, linear roughness G and optional metalness B explicitly. Reuse original textures without modifying them. Dispose only owned resources. Abort stale work and check the returned boolean. For a second angle use `createAssetReviewCamera(camera, subject).show(direction)` then restore on that handle. Use an independent camera for lens-mounted subjects.

For static pieces with one material, `mergeStaticProps([{id, geometry, matrix}], {material})` preserves source ranges in `geometry.userData.pressmakeParts` as id/start/count in index entries. Keep distinct materials, extra shader attributes, editable pieces, skin and independently moving parts separate.

For repeated rigid trim, reuse the same geometry and material objects. Sharing materials alone does not combine draws. For verified decorative leaves use `createInstancedDressing` from the world-dressing capability. Keep instance transforms current with `update(dirtyIds)`, retain `chunk.sources[instanceId]`, and keep actual interactive nodes independent. Compare first draw, steady frames, contacts and silhouette in the same shots before adopting.

### Continuous branches and grip changes

For several moving links, `flex` above uses `profile.influences` instead of a single blend. Each station names up to four joints with positive total weight. Transform joint origins and the profile into the same bind frame. Give separate branches their own axes, flexion stops, spacing, contact surfaces and closure timing. Bridge the branch roots into the parent with overlapping weighted transitions or an authored continuous skin. Turn the base and vary the support pose to expose hidden seams.

Fit once per load in its intended grip frame. Use `chain.apply(angles, weight, fromAngles)` to replay a mix or omit the third argument to start at rest. The sampled sweep restores the previous pose, returns null for an obstructed start and throws on cancellation. A non-null pose may still miss the surface. Check the gap, the full blend and adjacent geometry before transferring. A narrow obstacle can fall between samples. Refine spacing, test posed triangles and inspect the real crop. Bound work to the relevant skin range. Cache compatible poses and invalidate on geometry, scale or bind changes. Restore with `chain.reset()` and dispose the rig on teardown.

### Contact and motion

Use `resolveActorSockets` with explicit anchors when available. Calibrate any bounds-derived guess against visible surfaces. For flexible joints, the sculpt builder's `loft` accepts a final `{profile: {power: 2, blend: {bone: nextJoint, weights: [0, .35, .8, 1]}}}` for four stations and an active primary bone. Vary the weights through a fold. For rigid hinges retain separate nodes and real pivot axes. See `procedural-sculpt-and-foliage.md`.

Call `retargetMotionClip(clip, sourceRoot, targetRoot, [{source, target}])` in rest poses. Specify basis for axis corrections and translationScale only for translating links. Feed clips into `createActorAnimationGraph`. Use `graph.transitionTo(state, {syncPhase: true})` for loops. In onSample after mixer evaluation, apply independent local joint rotations from a rest pose, solve the carrying chain, follow the prop, then solve other pads against children of the prop. Keep targets independent of their own chains. Use positive uniform link scales. Check reachable, applied and errorWorld. Flexion limits run from straight at 0 to folded at π. Unreachable poses need a changed stance or an intentional miss.

On exact playOneShot markers, check `transfer(socket, {grip, gripRotation, maxGapWorld, maxAngle})` for the incoming holder. Match the second pad before switching. Rejection leaves the original holder active. Advance simulation ownership only on success. Then release the outgoing support independently. Release preserves the last pose in the prop parent. Use a stable parent and hand velocity to simulation. Reset on interruption, teleport or restart and restore authored poses. Avoid double-firing cues.

Inspect extreme poses for wrist and pad clearance, changing link lengths and sudden orientation flips. After updating matrices and the skeleton, call `inspectPad(mesh, innerBox, range)` on a suspect part. Use a conservative prop-local Box3 inside the solid, excluding rounded edges and gaps. Omit range for the whole mesh or pass a part range from pressmakeParts. Check overlaps and firstTriangle. Null means unavailable. This tests posed triangles, including edge crossings, without GPU-only displacement or occlusion. Sample on inspection ticks only. Split large surfaces into ranges and stop on cancellation. Compare the gameplay crop with a second angle and check visible penetration separately.
