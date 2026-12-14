---
name: live-growth-workflow
description: Optional rapid prototyping and reversible asynchronous asset adoption.
triggers: [live-growth, graybox, greybox, prototype, playable, milestone, hot-swap, preview, streaming, progressive, first-playable, 渐进, 实时预览, 灰盒, 亮屏骨架, 实时成长, 首屏可玩, 原型]
---

# Iterating on a playable scene

For a rapid prototype, try a simple interactive version while slow assets are pending. A finished visual element or existing template is equally suitable. Keep validated states recoverable and preserve the creator's current edits.

## Replace safely

Queue permitted media asynchronously where available. Continue designing the core action. Collect the original operation with `resume_media` and inspect the actual output before swapping.
Keep sprite anchors, animation timing and collision shapes consistent across replacements. Check alpha edges over light and dark backgrounds.
Keep stable IDs and a working fallback on failure. Report missing required assets.

## Check each change

Use real inputs, inspect the action frame on desktop and touch, and repeat a restart. Check the final version with all host-selected viewports. A successful compile is only a preview milestone.
