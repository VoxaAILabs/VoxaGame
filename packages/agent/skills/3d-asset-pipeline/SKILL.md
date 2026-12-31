---
name: 3d-asset-pipeline
description: Choose permitted 3D production methods by silhouette, motion and runtime budget.
---

Use listed host tools only. Never launch Blender or Python directly or bypass isolation. Respect source limits. For `strict-original` use original geometry and procedural materials. Libraries and cloud require permission and license checks. Preserve originals.

## CLI MCP

Check the server's `tools/list` response. Writes require full `pressmake mcp`. Voxa3D and ElevenLabs require Desktop.

- Probe `blender_capabilities`. Call `run_blender_asset_job` with a new `assets/*.glb` outputPath and a supported recipeId or, only after `os-sandbox-verified`, scriptSource using bpy, bmesh, math and PM_SEED. Host handles hashing and export. List required `Socket_*` nodes in preserveNodes. Set `draco: false` for raw PBR.
- `optimize_glb_asset` takes inputPath and a new outputPath under assets/. Check committed and assetResult for bytes, triangles, bounds, sockets and Draco coverage.
- `materialize_art_kit` copies CC0 HDRIs and PBR maps to assets/art-kit/. Optional assetIds include hdri/golden-coast and pbr/asphalt/diff. Use `pressmake_generate_3d_prop` for simple props.

## Desktop

Probe `pressmake_context` (action `blender_capabilities`). Use listed `pressmake_asset` actions with Desktop schemas.

- `run_blender_asset_job` supports parametric-library or OS-verified sandboxed-script. Try `compile_environment_asset` for repeated geometry. Inspect via `inspect_glb`. Process actors via `process_3d_actor` (legacy Desktop alias `pressmake_process_3d_actor`).
- Use authorized references for `generate_3d_model`. Collect via `resume_media` with the same operation ID.

## Check

Wheeled GLBs require actor processing (`vehicle_prop`, new output) with separate wheels or `wheelFit`. Optimization alone cannot rig wheels. See `three-3d-creator/references/driving-presets.md` for spin, steering and PBR.

Verify offline LODs, pivots, materials, slot provenance and motion at the closest gameplay camera. For stage selection return `{object3d, camera, box}` from `getObject3D` with a reusable THREE.Box3. Declare inspector.material (procedural or procedural-pbr), inspector.proceduralAudio (declared, active or muted) and inspector.tuningLabels[key] with labelZh and labelEn.
