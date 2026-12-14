---
name: sprite-2d-pipeline
description: Prepare 2D artwork, verify alpha and anchor alignment and preserve fair hitboxes.
---

# Sprite and tile workflows

Choose procedural drawing, user art or authorized assets. Keep replacements reversible through stable `assetSlotId` bindings. Preserve the old version until loading and alignment checks pass.

## Transparency and animation

Inspect alpha over light and dark backgrounds. With `pressmake_asset` (`action: "process_image"`), use `bg_remove` and despill for keyed inputs. Inspect interior holes and small detached details before trimming. Keep consistent padding and pivots. For sheets, `grid_split` and `normalize_frames` can align cells to a shared baseline or center. Match pose count, cadence and interpolation to the intended motion.

For pixel art check nearest sampling at actual target scale. For repeating tiles compare seam errors before and after `make_tileable`. For lit sprites inspect normals and highlights when using `derive_pbr`.

## Interaction

Keep text separate from illustration. Align collision geometry with visible contact, telegraph hazards and provide reachable touch targets. Inspect transitions, mirrored frames and edge contacts on desktop and mobile. Check that changing the artwork leaves gameplay and restart intact.
