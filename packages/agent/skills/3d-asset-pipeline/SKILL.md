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

- **Authored Blender geometry** — `mode: "sandboxed-script"` accepts custom `bpy`/`bmesh` scripts for any bespoke PBR mesh (vehicles, stadium domes, props, landmarks) after `os-sandbox-verified`, not limited to built-in presets. Define shapes, topology, UVs and material regions. The host handles hashing, export and output checks.
- **Parametric geometry** — `mode: "parametric-library"` works with `library-only` or `os-sandbox-verified`. Select a fitting supported recipe. `compile_environment_asset` is another option for repeated elements, LODs and colliders.
- **Voxa3D** — when configured and not prohibited by the creator, queue 1–3 async `generate_3d_model` jobs (`waitSeconds: 0`) early in Phase 1 for bespoke hero subjects/landmarks, then collect via `resume_media` and hot-swap (or bind in Phase 2). Choose rig/animation for the role.

If a capability fails, continue with another permitted method. Report any unmet required method. Queue slow work with `waitSeconds: 0` where supported, continue building, collect via `resume_media` using the same operation ID. Avoid repeated submissions and tight polling.

## Adopt and inspect

Keep masters under `art-source/` and runtime assets under `assets/`. Inspect GLBs with `inspect_glb`. For actor derivatives use `process_3d_actor` (legacy `pressmake_process_3d_actor`). Check the returned triangle, texture and byte budgets, scale, pivots, orientation, skin, clips and sockets. Preserve authored material assignments. Keep slot identity, provenance, license and adopted bytes consistent with `src/assets.manifest.json`.

Verify that the winning version loads the intended LOD offline. Inspect it at gameplay distance, in motion and at both viewport sizes. A completed job alone proves neither adoption nor visibility.
