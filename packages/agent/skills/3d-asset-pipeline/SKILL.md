---
name: 3d-asset-pipeline
description: Dual-track 3D production (Track A zero-Blender & Track B controlled Blender sandbox) with full hero (100k) / standard (50k) budgets, origin-mode boundaries, and verified GLB contracts.
---

# 3D Asset & Actor Pipeline (Dual-Track)

## 1. Track Selection & Origin-Mode Boundaries
- New realistic heroes use `run_blender_asset_job` with `hero-sports-car-lod0` or a verified custom script. Use `compile_environment_asset` for street blocks. Legacy `generate_kitbash` is for drafts and old saves only. Never ship it as a realistic hero car or street.
- **Check capability first**: Call `pressmake_context` (`action: "blender_capabilities"`) when considering Track B; never ask the user for Blender paths or treat Blender as an external manual step.
- **Origin modes**:
  - `strict-original`: 100% offline procedural/sandbox geometry + embedded PBR (`compile_environment_asset` or `run_blender_asset_job` with `originMode: "strict-original"`). Do not mix external library/cloud assets when locked.
  - `platform-licensed`: Permits `library_search`, CC0 `ambientCG` PBR/HDRI (`search_pbr_materials`/`fetch_pbr_material`, `1K` default / `2K` max, OpenGL `NormalGL`, `SRGBColorSpace` color), and cloud 3D (`generate_3d_model`).

## 2. Track A — Zero-Blender (Default & Auto-Fallback)
- **Offline environment GLBs**: Call `pressmake_asset` (`action: "compile_environment_asset"`) for streets, roads, terrain, signage, landmarks, or foliage -> LOD GLBs + embedded PBR PNGs + colliders under `assets/env/<slotId>/`.
- **2D->3D props & reuse**: Check `library_search` first (in `platform-licensed`); use `inflate_image_to_3d` (`sign|sticker|plush|food|pillow`) for instant props.
- **Cloud only when permitted**: Start with original front/rear ¾ references for Voxa3D 100k. Queue `pressmake_asset` (`action: "generate_3d_model"`, `waitSeconds: 0`) for hero vehicles/characters; keep coding, collect via `resume_media` (`waitSeconds: 0`), then run `inspect_glb` -> `process_3d_actor`. Generate open-cockpit vehicle (`articulated-vehicle`, `hero`) and humanoid driver (`animated-humanoid`, `t-pose`, `rig: true`) separately.

## 3. Track B — Controlled Blender Sandbox (When Probed Available)
- **Invoke strictly via `pressmake_asset` (`action: "run_blender_asset_job"`)** writing under `assets/blender/<slotId>/` (never raw host Python/shell):
  - `mode: "parametric-library"` (allowed in `library-only` or `os-sandbox-verified`): recipes `hero-sports-car-lod0`, `hero-character-rigged`, `architectural-facade-block`, `street-prop-hero`, `terrain-cliff-setpiece`.
  - `mode: "sandboxed-script"` (only after OS verification, macOS Seatbelt `os-sandbox-verified`. Supply `scriptSource` for geometry, host computes `scriptSourceSha256`, UV/PBR and LODs. Re-probe pending verification).
- **Fail-closed fallback**: On `unavailable` or `sandbox_rejected`, switch directly to Track A (`compile_environment_asset` / Voxa 3D) without stalling.

## 4. Full-Fidelity Budgets, Rigging & Manifest
- Keep high-poly masters under `art-source/` and derive runtime GLBs into `assets/models/` via `process_3d_actor`: **Hero** `100,000 tris / 2048px / 12 MiB / Draco`; **Standard** `50,000 tris / 2048px / 8–10 MiB / Draco`. Omit `maxTriangles` unless down-capping (default `textureEncoding: "preserve"`, Draco `P16/N12/UV16`).
- **Vehicles & humanoids**: `process_3d_actor` (legacy `pressmake_process_3d_actor`) auto-separates `Wheel_FL/FR/RL/RR` (`role: "vehicle_prop"`) and runs local rigging (`autoRig: true`, `1.75m`, `minY = 0`, 22 joints, 8 sockets, 10 clips) when cloud rigging is unavailable.
- **Manifest**: Register shipped runtime `.glb`, `.actor.json`, textures, and audio under `assets/` with SHA-256 `adoptedHash` + `provenance.source` (`"generated" | "procedural" | "user-upload" | "library-cc0"`) in `src/assets.manifest.json`.
