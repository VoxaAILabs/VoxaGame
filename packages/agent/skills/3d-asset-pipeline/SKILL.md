---
name: 3d-asset-pipeline
description: Choose permitted 3D production methods by camera distance, silhouette, motion and runtime budget.
---

# 3D assets

Follow the brief's source restrictions. For `strict-original`, use offline authored geometry, procedural materials or approved sandbox jobs with that origin. Exclude libraries and cloud generation. In `platform-licensed` mode check permissions, licenses and allowed media types. Preserve user originals.

Read the current host's tool list first. Use only listed tools and their schemas. Never launch host Python or Blender, bypass sandbox limits or request private paths. Spend detail on distinctive contours, joints, materials and close interactions.

## CLI MCP

Full `pressmake mcp` has standalone tool names. Check `pressmake_list_skills` for availableTools. The standalone runner without verification cannot commit assets. Voxa3D and ElevenLabs require a configured Desktop host.

- Probe `blender_capabilities`. For `os-sandbox-verified`, call `run_blender_asset_job` with `outputPath` such as `assets/models/hero.glb` and `scriptSource` defining geometry with bpy, bmesh, math and PM_SEED. The host hashes, exports and verifies the model. For library-only capability supply one supported `recipeId` instead of scriptSource. Optional `preserveNodes` lists required names, including sockets named `Socket_*`. Draco defaults on. Use `draco: false` for the raw PBR GLB.
- `optimize_glb_asset` takes `inputPath` and a new `outputPath` under `assets/`. Check assetResult for actual triangle count, bytes, bounds, sockets and Draco coverage.
- When licensed sources are allowed, `materialize_art_kit` copies the bundled CC0 HDRIs and PBR maps into `assets/art-kit/`. To select files, pass `assetIds` such as `["hdri/golden-coast","pbr/asphalt/diff","pbr/asphalt/nor","pbr/asphalt/rough"]`. Use returned paths.
- For simple low-poly props use `pressmake_generate_3d_prop`. Check committed and the resulting revision before referencing files.

## Desktop

Check `pressmake_context` (`action: "blender_capabilities"`). A pending check gives no script permission. Recheck after other work. Use `pressmake_asset` with the advertised action and Desktop schema.

- `run_blender_asset_job` accepts `mode: "sandboxed-script"` after OS verification or `mode: "parametric-library"` for supported recipes. Consider `compile_environment_asset` for repeated elements, LODs and colliders.
- Where permitted, use `generate_3d_model` with an original prompt or authorized references. Queue with `waitSeconds: 0` where supported and collect via `resume_media` with the same operation ID.
- Inspect GLBs with `inspect_glb`. For actor derivatives use `process_3d_actor` (legacy Desktop alias `pressmake_process_3d_actor`).

## Adopt and inspect

Report unmet required methods. Keep authored masters under `art-source/` and runtime assets under `assets/`. Check scale, pivots, orientation, skin, clips, sockets and texture budgets. Preserve material assignments, slot identity, provenance and license in `src/assets.manifest.json`.

For the SDK stage bridge, provide `getObject3D: id => ({object3d: roots[id], camera, box})` for known models with a reusable THREE.Box3. Return null for other IDs. Object descriptors can declare `inspector.material` (procedural or procedural-pbr), `inspector.proceduralAudio` (declared, active or muted) and `inspector.tuningLabels[key]` with labelZh and labelEn.

Verify the intended LOD offline in native gameplay frames at the closest camera, including touch layouts. Compare seams, sliding, penetration and pivots after repair. Keep shadows consistent with lighting. Compare local probes against baked reflections, cap update frequency and resolution, and measure frame intervals.
