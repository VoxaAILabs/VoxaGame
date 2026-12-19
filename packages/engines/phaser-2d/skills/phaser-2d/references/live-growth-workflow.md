---
name: live-growth-workflow
description: Revise exposed sprites and pin moving layers through mirrored parents and marker transitions.
triggers: [close-up, handoff, articulation, near-field, 近看, 近景, 特写, 关节, 转交, 交接, 穿插, 轮廓, contact, retarget, ik, anchor, 接触, 动画, 握持, 贴地, 精修, live-growth, graybox, greybox, prototype, playable, milestone, hot-swap, preview, streaming, progressive, first-playable, 渐进, 实时预览, 灰盒, 亮屏骨架, 实时成长, 首屏可玩, 原型]
---

# Iterating on a playable scene

For a rapid prototype, try a simple interactive version while slow assets are pending. A finished visual element or existing template is equally suitable. Keep validated states recoverable and preserve the creator's current edits.

## Replace safely

Queue permitted media asynchronously where available. Continue designing the core action. Collect the original operation with `resume_media` and inspect the actual output before swapping.
Keep sprite anchors, animation timing and collision shapes consistent across replacements. Check alpha edges over light and dark backgrounds.
Keep stable IDs and a working fallback on failure. Report missing required assets.

## Check each change

Use real inputs, inspect the action frame on desktop and touch, and repeat a restart. Check the final version with all host-selected viewports. A successful compile is only a preview milestone.

## Decide what deserves a close pass

Start with the creator's selection, closest playable compositions, recurring silhouettes and consequential contacts. Use approved references and the existing composition and material language, or choose an original direction if open. Let later creator intent revise it. Keep source, slot, license, reference hashes and the matching version together. Keep small changes local.

For a shot study, import `createAssetStudy` from `@pressmake/game-sdk`. Use stable object IDs. Call `study.mark(id, "contact")` at physical engagement and `study.mark(id, "interaction")` on a real use. Inspect `study.rank(selectedId)` for projected screen area, frequency, peak tick and counts. Mark once per event. An occluded projection can overstate coverage. Verify pixels before choosing work. Reset on restart.

Use `createAssetStudy({action: () => currentAction})` with stable simulation action IDs. Check `study.rank(undefined, id)` within each action, including brief reveals, against the full `study.rank()`. Inspect the peak tick and neighboring frames. Treat projection and labels as leads. A small moving joint may matter more than a large background. Keep intentionally flat or quiet areas simple.

An author handoff may include `assetReview`. Match each detail to its original, then compare the same input and phase after a small change. With `pressmake_verify` use `action: "play_session"`, `sessionAction: "open"`, then `"act"` and `"capture"` with the returned sessionId. Inspect both full images and `crop: {x,y,width,height}` in source pixels. For a sequence use burstCount and intervalMs. Close the session and reopen after edits. If actionProbes are supplied, match the action, actual control, precondition, engagement and outcome to observable simulation metrics. Keep input and metrics truthful. Compare approach, contact, sustained motion, transfer, release, recovery and re-entry where applicable. Include a miss or interruption. A marker alone cannot establish contact. Preserve the previous source until actual use, motion and the host review support replacement.

## Sprite motion and sockets

Use `createStageDirectEditBridge({assetStudy: study, getObjects, getStateSummary})` for projection snapshots or call `study.sample(tick, objects)` on selected simulation ticks with normalized screenBounds. Include empty frames. During inspection expose `JSON.stringify(study.rank(selectedId))` as a snapshot metric. Omit the study during ordinary play.

Use local pixel pivots, signed scales and radians. For a Phaser sprite use displayOriginX/Y as pivot and include flipX/Y in the signed scale when mapping art points. Supply parent containers nearest first. Keep all layers in the same camera space. Animate secondary rotation from the base pose each sample, then pin after applying transforms. Map sockets per animation frame when the art moves inside a crop.

```ts
import { createMotionTimeline, anchorPoint2D, pinAnchor2D, type AnchorFrame2D, type AnchorPoint } from "@pressmake/game-sdk";

export function layerMotion(arm: AnchorFrame2D, parents: AnchorFrame2D[], socket: AnchorPoint,
  prop: AnchorFrame2D, propParents: AnchorFrame2D[], grip: AnchorPoint, duration: number) {
  const rest = arm.rotation ?? 0, initial = { x: prop.x, y: prop.y };
  let held = false;
  function pin() {
    return pinAnchor2D(prop, grip, anchorPoint2D(arm, socket, parents), propParents);
  }
  const clock = createMotionTimeline({
    duration, markers: [{ at: .2, name: "catch" }, { at: .8, name: "release" }],
    sample(phase) {
      arm.rotation = rest + .45 * Math.sin(Math.PI * phase);
      if (held) held = pin();
    },
    fire(marker) { held = marker.name === "catch" && pin(); },
  });
  return {
    step: clock.advance,
    reset() { held = false; clock.reset(); arm.rotation = rest; Object.assign(prop, initial); },
  };
}
```

Place the incoming sprite at the catch pose before engagement. For a transfer, compare both world anchors, switch only when aligned and keep the previous carrier on a failed fit. Animate rear and front layers around a held object using actual scene depth. Keep occlusion and collision consistent on flips and after release. Apply pixel snapping once in common space for crisp pixel art. Test missed contacts and reset during overlap. Drive sound and effects once from real markers.
