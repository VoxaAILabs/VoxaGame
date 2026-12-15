---
name: 3d-asset-pipeline
description: Choose permitted 3D production methods by camera distance, silhouette, motion and runtime budget.
---

# 3D assets

## Sources and capability

Follow the brief's source restrictions. With `strict-original` use offline authored geometry, procedural materials or approved sandbox jobs with that origin. Exclude external libraries and cloud generation. In `platform-licensed` mode check permissions, license and allowed media types before using library or cloud assets. Preserve user-supplied originals.

Check `pressmake_context` (`action: "blender_capabilities"`) before Blender work. A pending check gives no script permission. Recheck after other work. Use `pressmake_asset` (`action: "run_blender_asset_job"`) only through the host. Never launch host Python or Blender, bypass sandbox limits or request private paths.

## Choose per asset

Spend detail where the camera reveals distinctive contours, joints, materials or close interactions. Combine methods as appropriate.

- **Authored Blender geometry** — `mode: "sandboxed-script"` accepts `scriptSource` with `bpy`, `bmesh`, math and seeded parameters after `os-sandbox-verified`. Define shapes, topology, UVs and material regions. The host handles hashing, export and output checks. Inspect diagnostics and correct the script within the sandbox.
- **Parametric geometry** — `mode: "parametric-library"` works with `library-only` or `os-sandbox-verified`. Select a fitting supported recipe. `compile_environment_asset` is another option for repeated elements, LODs and colliders.
- **Voxa3D** — where permitted, use `generate_3d_model` with an original prompt or authorized references. Choose the animation and rig requirements for the actual role.

If a capability fails, continue with another permitted method. Report any unmet required method. Queue slow work with `waitSeconds: 0` where supported, continue building, collect via `resume_media` using the same operation ID. Avoid repeated submissions and tight polling.

## Adopt and inspect

Keep masters under `art-source/` and runtime assets under `assets/`. Inspect GLBs with `inspect_glb`. For actor derivatives use `process_3d_actor` (legacy `pressmake_process_3d_actor`). Check the returned triangle, texture and byte budgets, scale, pivots, orientation, skin, clips and sockets. Preserve authored material assignments. Keep slot identity, provenance, license and adopted bytes consistent with `src/assets.manifest.json`.

Verify the intended LOD loads offline. Inspect a native gameplay frame at the closest reachable camera and the action most likely to reveal seams, sliding, penetration or a wrong pivot. Compare the same frame after repair, including touch layouts. Use a native pixel crop for fine details.

When the style benefits from reflections, compare a local environment probe or a selectively updated reflection with a simple baked alternative. Keep nearby moving objects and contact shadows consistent with the light direction. Limit probe resolution and update frequency, avoid reflecting the probe surface into itself and compare frame intervals on the target devices. Flat materials and graphic shading can express depth through value separation alone.
