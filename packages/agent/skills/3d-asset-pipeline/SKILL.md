---
name: 3d-asset-pipeline
description: Produce, normalize, rig, and texture 3D actors and props at full hero (100k) and standard (50k) budgets with CC0 PBR/HDRI and verified GLB contracts.
---

# 3D Asset & Actor Pipeline

## 1. Sourcing & Async Production
- **Reuse & instant 2D->3D props**: Check `pressmake_asset` (`action: "library_search"`) first. Use `inflate_image_to_3d` (`preset: "sign"|"sticker"|"plush"|"food"|"pillow"`) for zero-wait 2D->3D signs/badges/props.
- **Offline environment GLBs**: For cities, roads, terrain, signage, props, or PBR foliage, call `pressmake_asset` (`action: "compile_environment_asset"`) for LOD GLBs + embedded PBR maps + colliders under `assets/env/<slotId>/` instead of hand-coded cylinders or striped canvases in `main.ts`.
- **Async 360° models**: Queue `pressmake_asset` (`action: "generate_3d_model"`, `waitSeconds: 0`) for hero vehicles, characters, and focal props; keep coding and collect via `resume_media` (`waitSeconds: 0`), then run `inspect_glb` -> `pressmake_process_3d_actor`.
- **Open-cockpit vehicles & drivers**: Generate empty-cockpit vehicle (`assetProfile: "articulated-vehicle"`, `budgetTier: "hero"`) and humanoid driver (`assetProfile: "animated-humanoid"`, `posePreset: "t-pose"`, `rig: true`) separately; clone processed vehicles across rivals with distinct liveries.

## 2. Full-Fidelity Budgets (Never Over-Decimate)
- Keep raw high-poly masters immutable under `art-source/` and derive runtime GLBs into `assets/models/` via `pressmake_process_3d_actor`.
- **Default zero-Blender budgets**:
  - **Hero** (`budgetTier: "hero"` / `assetTier: "hero"` / `articulated-vehicle`): **100,000 tris / 2048px / 12 MiB / Draco**.
  - **Standard** (`humanoid_actor` / `creature_actor` / `vehicle_prop` / `environment_prop`): **50,000 tris / 2048px / 8–10 MiB / Draco**.
- **Preserve geometry by default**: Omit `maxTriangles` / `maxGameTriangles` on `pressmake_process_3d_actor` unless intentionally down-capping—compliant 100k hero and 50k standard masters pass through without destructive decimation (default `textureEncoding: "preserve"`, Draco `P16/N12/UV16`).
- **Articulated wheels**: `pressmake_process_3d_actor` (`role: "vehicle_prop"`, `budgetTier: "hero"`) runs automatic zero-Blender wheel separation (`Wheel_FL/FR/RL/RR`) and emits `wheelFit` / `readyForAnimation` in `.actor.json`.

## 3. Rigging, CC0 PBR/HDRI & Manifest
- **Humanoids**: Pass `autoRig: true` on `pressmake_process_3d_actor` (`role: "humanoid_actor"`, `1.75m`, grounded `minY = 0`) for zero-Blender local rigging (22 joints, 8 sockets, 10 locomotion/combat clips) when cloud rigging is unavailable; bind weapons to `hand_item_r` / `hand_item_l` and drive stride by distance + 2-bone IK.
- **CC0 PBR & HDRI (`ambientCG`)**: Call `pressmake_asset` (`action: "search_pbr_materials"` / `"fetch_pbr_material"`, `1K` default, `2K` max; uses OpenGL `NormalGL`, `SRGBColorSpace` color, linear roughness/metalness/AO). Fall back to offline `materialize_art_kit` or procedural PBR when offline.
- **Manifest**: Ship runtime `.glb`, `.actor.json`, textures, and audio under `assets/` and register SHA-256 `adoptedHash` + `provenance.source` (`"generated" | "procedural" | "user-upload" | "library-cc0"`) in `src/assets.manifest.json`.
