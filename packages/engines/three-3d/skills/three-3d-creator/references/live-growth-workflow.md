---
name: live-growth-workflow
description: Reversible asset adoption, local edits, camera exposure, anchors and motion events.
triggers: [contact, retarget, ik, anchor, 接触, 动画, 握持, 贴地, 精修, live-growth, graybox, greybox, prototype, playable, milestone, hot-swap, preview, streaming, progressive, first-playable, 渐进, 实时预览, 灰盒, 亮屏骨架, 实时成长, 首屏可玩, 原型]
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

An author handoff may include `assetReview`. Match each detail to its original, then compare the same input and phase after a small change. With `pressmake_verify` use `action: "play_session"`, `sessionAction: "open"`, then `"act"` and `"capture"` with the returned sessionId. Inspect both full images and `crop: {x,y,width,height}` in source pixels. For a sequence use burstCount and intervalMs. Close the session and reopen after edits. Preserve the previous source until actual use, motion and the host review support replacement.

Pass `assetStudy: study` to `mountOriginalThreeGame` during inspection with `getState` descriptors bound to visible objects. Read `snapshot.metrics.assetStudy`. In an independent loop call `study.sample(tick, [{objectId, screenBounds: computeScreenBounds(subject, camera, scene)}])` at selected simulation ticks, including absence. Omit this optional work during ordinary play.

## Revise a model or surface

Use an offline builder, a permitted managed job or authorized library or external media as appropriate for each part. For a managed source, check `pressmake_context` with `action: "blender_capabilities"`. Only after `os-sandbox-verified` use `pressmake_asset` with `action: "run_blender_asset_job"`, the existing `slotId`, `mode: "sandboxed-script"`, `seed` and editable `scriptPath`. Copy a retained read-only script to a new editable source before editing. Preserve required inputs. Prefer explicit shader inputs for authored shading. Set the Blender material property `mat["pressmakeViewportOnly"] = True` for intentional viewport overrides of untouched default shading. Do not launch the tool directly. Check the staged receipt and actual runtime LOD via `loadConfiguredGlb(loader, url, signal, adoptedHash, slotId)`. Never substitute a preview for a verified deliverable.

On an unbound standard UV mesh, `const study = createSurfaceStudy(mesh)` then `study.preview(revision, {width, height, span: [lengthU, lengthV], sample: (u, v) => ({relief, roughness})})` bakes caller-designed relief in span units and roughness multipliers. Design the field in editable source and bake once per revision. Compare silhouettes separately. Call `study.restore()` on rejection or teardown. Keep existing custom maps and shaders. For a second angle use `const view = createAssetReviewCamera(camera, subject)`, then `onReviewCamera: angle => view.show(angle ? directionFromSubject : null)`. The author chooses the direction. For lens-mounted subjects use a separate inspection camera. Preserve the gameplay camera for primary evidence.

## Motion and contact

From `@pressmake/three-runtime`, call `retargetMotionClip(clip, sourceRoot, targetRoot, [{source, target}])` with both rigs in rest pose and one binding per mapped joint. Add `basis` for coordinate corrections and `translationScale` only on translating links. Feed returned clips into the target graph. Match looping phase with `graph.transitionTo(state, {syncPhase: true})`.

```ts
const limb = createTwoBoneContact(upper, lower, end);
const payload = createSocketFollower(prop, localGrip);
// contactSocket is a child of end at the local pad offset.
const graph = createActorAnimationGraph(actor, clips, {
  onSample() {
    const result = limb.solve({ target: movingSocket, pole, offset: pad });
    // Check applied, reachable and errorWorld before confirming contact in simulation.
    payload.update();
  }
});
graph.playOneShot(clipName, { events: [
  { at: graspPhase, name: "hold", callback: () => payload.hold(contactSocket) },
  { at: releasePhase, name: "release", callback: () => payload.release() }
] });
```

Use rigid positive uniform link scales. For foot planting supply a grounded world target, sole offset and orientation. For freely articulated machines choose the real joint chain and bend direction. Reset bend history on teleports. Do not drive the target from its own constrained chain. Keep collision authority in simulation. An event contact can use a live `anchor` and the shared bus to synchronize presentation. Release preserves the prop pose in its existing parent.
