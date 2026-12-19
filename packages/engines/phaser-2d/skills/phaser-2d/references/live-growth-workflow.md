---
name: live-growth-workflow
description: Reversible asset adoption, local edits, camera exposure, anchors and motion events.
triggers: [contact, retarget, ik, anchor, 接触, 动画, 握持, 贴地, 精修, live-growth, graybox, greybox, prototype, playable, milestone, hot-swap, preview, streaming, progressive, first-playable, 渐进, 实时预览, 灰盒, 亮屏骨架, 实时成长, 首屏可玩, 原型]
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

An author handoff may include `assetReview`. Match each detail to its original, then compare the same input and phase after a small change. With `pressmake_verify` use `action: "play_session"`, `sessionAction: "open"`, then `"act"` and `"capture"` with the returned sessionId. Inspect both full images and `crop: {x,y,width,height}` in source pixels. For a sequence use burstCount and intervalMs. Close the session and reopen after edits. Preserve the previous source until actual use, motion and the host review support replacement.

## Sprite motion and sockets

Use `createStageDirectEditBridge({assetStudy: study, getObjects, getStateSummary})` for projection snapshots or call `study.sample(tick, objects)` on selected simulation ticks with normalized screenBounds. Include empty frames. During inspection expose `JSON.stringify(study.rank(selectedId))` as a snapshot metric. Omit the study during ordinary play.

Import the following helpers from `@pressmake/game-sdk`. Use a common parent coordinate space, local pixel pivots, signed scaleX/scaleY and rotation in radians. Map the same socket across art revisions. Advance on simulation seconds, pause with simulation, and reset at restart. Dispatch actual effects and sound once per marker.

```ts
const timeline = createMotionTimeline({
  duration, markers: [{ at: catchPhase, name: "catch" }, { at: releasePhase, name: "release" }],
  sample(phase) {
    pose(phase);
    if (carrying) pinAnchor2D(prop, localGrip, anchorPoint2D(carrier, socket));
  },
  fire(marker) {
    carrying = marker.name === "catch";
    if (carrying) pinAnchor2D(prop, localGrip, anchorPoint2D(carrier, socket));
  }
});
```
