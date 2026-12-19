---
name: procedural-sculpt-and-foliage
description: Procedural 3D character/boss/creature sculpting with voxel AO, organic 1024x1024 foliage atlas trees, beveled flagstones, and analytical 2-bone IK + secondary bone dynamics.
triggers: [procedural-sculpt, procedural-foliage, sculpt, voxel-ao, boss, creature, dragon, wyrm, monster, hero-rig, organic-tree, foliage, forest, flagstone, ik, two-bone]
---

# Procedural 3D Sculpting, Organic Foliage & Analytical IK

These optional helpers support custom silhouettes, seams, normals and joint motion. Select them by the desired form and camera distance.

## 1. Procedural 3D Sculpting (`@pressmake/three-runtime/procedural-sculpt`)

- `createProceduralSculptBuilder(options?)` / `ProceduralSculptBuilder`:
  - `joint(name, parent, x, y, z)` and `use(boneIndexOrName)` to author articulated skeletons.
  - `addChain({ id, parent?, joints, rings, color, matrix?, sides?, power?, maxChordError?, spread?, hingeAxis? })`: single-call continuous skinned multi-joint branch with automatic normalized per-ring weights, isolated `rig.parts[id]` (`geometry.userData.pressmakeParts`) range for `measureMeshClearance` / `inspectPad`, and orientation-preserving hinge `axis` (pairs directly with `createHingeChain`).
  - 6 core primitives + `membraneGrid`:
    - `loft`: tapered multi-ring along monotonically ascending or descending `y`, with planar end caps (`capStart`/`capEnd` always refer to `rings[0]`/`rings[last]`; explicit end flags take precedence over `openEnds`). Uses hard face normals by default; pass `true` for the 8th positional `smoothNormals` boolean to enable `0.83` blended radial side-wall normals (e.g. `loft(x, z, rings, color, sides, glimmer, phase, true, { capEnd: false })`). Pass `{ part, profile: { power, maxChordError, matrix, blend | influences } }` for UV-mapped adaptive profiles and custom multi-joint weights.
    - `sweep`: parallel-transport curved tube with planar end caps (`capStart`/`capEnd`/`openEnds`, explicit end flags override `openEnds`) and smooth side normals by default when `sides >= 6`.
    - `ball`: analytic-normal ellipsoid.
    - `plate`: 2.5D beveled armor/blade/shield extruded from a **convex 2D polygon** (centroid bevel inset + fan triangulation; concave polygons are not supported) with orientation-preserving `axis`/`matrix`.
    - `drape`: dual-bone cloth/wing/cape with consistent `a–c` double-sided diagonals, fold waves & inlays.
    - `gem`: faceted crystal.
  - Automatic smooth normal blending (default `0.83` analytic + `0.17` face when custom normals are provided), vertical hemisphere bounce shading, and `64×64×96` voxel AO (`bakeVoxelAO`): skips out-of-bounds writes and probes per axis (never clamps coordinates onto grid boundaries); `sampling: "sparse"` (default) marks vertices + edge midpoints with auto-fit scale capped at `14` voxels/unit (still auto-shrinking larger models to fit) for balanced stylized shading, while `sampling: "dense"` adds centroids + long-edge subdivision at full auto-fit scale.
- Materials & instantiation:
  - `createSculptedRimMaterial(opts)` (Phong/Rim): WebGL2/SwiftShader-safe custom `polish` + `glimmer` + Fresnel rim + highlight rolloff. `preset: "stylized-classic" | "default"` and `shininess` (`[1, 1024]`, scaling the shader shininess curve live including runtime `mat.shininess` updates) apply **only** to `createSculptedRimMaterial`. Prefer `preset: "stylized-classic"` for restrained linear rim lighting and classic Phong specular zoning.
  - `createSculptedPbrMaterial(opts)` (PBR `MeshStandardMaterial`): drives `roughness`/`metalness` via `minRoughness`/`maxRoughness`/`minMetalness`/`maxMetalness` plus rim/glimmer/rolloff; does **not** use Rim-only `preset`, `specular`, or `shininess`.
  - `builder.build({ name, materialMode: "rim" | "pbr" | "standard", materialOptions, material })` or `instantiateSculptedRig(template, opts)` returning `{ root, mesh, skeleton, bones, boneList, parts, material, stats, dispose }` (`materialMode: "standard"` creates an unbound `MeshStandardMaterial` directly compatible with `createSurfaceStudy`; passing caller-owned `material` borrows it without disposing on `rig.dispose()`).

## 2. Organic Foliage & Beveled Flagstones (`@pressmake/three-runtime/procedural-foliage`)

- `createFoliageAtlasTexture({ seed, anisotropy, palette })`: offscreen 1024×1024 4×4 painterly atlas (broadleaf, pine, grass, wildflowers) with headless fallback.
- `createProceduralFoliageBuilder()` + `addOrganicTree(trunks, leaves, spec)`: multi-tier broadleaf/pine canopies, flared roots, beveled flagstones (`addBeveledFlagstone`), sculpted rocks (`addSculptedRock`).
- `createOrganicFoliageMaterial({ atlas, enableOccluderFade: true })`: wind vertex sway + hero-proximity screen-space dithered occluder dissolve (`injectDitheredOccluderFade`).
- `bakeTerrainVertexAO(geo, stamps)` & `createPainterlyTerrainShaderMaterial(opts)` for grounded terrain contact AO.

## 3. Analytical 2-Bone IK & Secondary Dynamics (`@pressmake/three-runtime/rig`)

- `solveTwoBoneLegGaitIk(input)`: law-of-cosines hip pitch, knee flexion, and flat-ground ankle counter-rotation.
- `solveTwoBoneArmAimIk(upper, lower, hand, opts)`: pole-vector arm aim / bow-draw / strike IK with quaternion `slerp`.
- `createSecondaryBoneDynamics(config)`: spring-damped inertial motion for capes, hair, wings, and tails.

## 4. Empirically Verified Sculpting & Visual Acceptance Principles

Procedural sculpting supports both crisp hard-faceted silhouettes and richly articulated characters/creatures with smooth faces, capes, and weapons; pick between procedural sculpting and **2D reference → Voxa3D image-to-3D** based on surface continuity, rigging topology, and live gameplay-camera readability rather than arbitrary polygon or genre bans.

1. **Target Camera First & Concentrated Massing**: Lock the real gameplay camera, pitch, and screen-height target before adding detail. Verify a graybox silhouette first so chest, head, and grounded stance read as one solid focal mass with 1 strong outer silhouette landmark; avoid high-frequency ornament clutter splitting body mass or matching large subject regions (such as wings/coats) to background or water hues.
2. **Zoned Mixed Normals & Continuous Joints**: Keep major armor/structural slabs on hard face normals (`loft` defaults to hard normals; pass `true` as the 8th positional `smoothNormals` argument where smooth side walls are desired, e.g. `loft(x, z, rings, color, sides, glimmer, phase, true, { capEnd: false })`) and use `0.83` blended smooth normals on curved horns, rounded limbs, and faces. Author continuous articulated joints with shared edges and gradient bone weights (or seat hard armor plates over mechanical seams). To remove hidden interior caps without opening exposed outer tips, use `capStart: false` or `capEnd: false` on the joined end (or `openEnds: true` only when both ends are embedded; cap flags control only end caps and are independent of side-wall normal smoothing).
3. **Material, Specular & Rim Zoning**: Assign low `polish` and restrained linear rim lighting to large body surfaces (`createSculptedRimMaterial({ preset: "stylized-classic" })` — Rim/Phong only) and concentrate strong `glimmer` on 1–2 focal landmarks (eyes, crest gem, weapon core). Avoid cranking torso `polish`/specular or wide bright rim halos that produce a greasy plastic sheen.
4. **Per-Channel Visual Verification**: Under a fixed camera, pose, lighting rig, and post-processing setup, inspect sequentially: **pure silhouette → graybox/AO → specular & rim → final color + animated shared-edge continuity & grounded soft contact shadow**.
