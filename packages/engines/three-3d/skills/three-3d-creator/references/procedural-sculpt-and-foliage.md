---
name: procedural-sculpt-and-foliage
description: Procedural 3D character/boss/creature sculpting with voxel AO, organic 1024x1024 foliage atlas trees, beveled flagstones, and analytical 2-bone IK + secondary bone dynamics.
triggers: [procedural-sculpt, procedural-foliage, sculpt, voxel-ao, boss, creature, dragon, wyrm, monster, hero-rig, organic-tree, foliage, forest, flagstone, ik, two-bone]
---

# Procedural 3D Sculpting, Organic Foliage & Analytical IK

Prefer these modules over primitive box/cylinder characters and cone trees when building original 3D heroes, bosses, creatures, or lush biomes.

## 1. Procedural 3D Sculpting (`@pressmake/three-runtime/procedural-sculpt`)

- `createProceduralSculptBuilder(options?)` / `ProceduralSculptBuilder`:
  - `joint(name, parent, x, y, z)` and `use(boneIndexOrName)` to author articulated skeletons.
  - 6 core primitives + `membraneGrid`: `loft` (tapered multi-ring with planar end caps & `openEnds`/`capStart`/`capEnd`), `sweep` (parallel-transport curved tube with planar end caps & `openEnds`/`capStart`/`capEnd`), `ball` (analytic-normal ellipsoid), `plate` (2.5D beveled armor/blade/shield with orientation-preserving `axis`/`matrix`), `drape` (dual-bone cloth/wing/cape with consistent double-sided diagonals, fold waves & inlays), `gem` (faceted crystal).
  - Automatic smooth normal blending (default `0.83` analytic + `0.17` face), vertical hemisphere bounce shading, and `64×64×96` auto-fitted per-axis-clamped voxel AO (`bakeVoxelAO`, `sampling: "sparse"` default to avoid over-darkening, or `"dense"` for centroid + long-edge rasterization).
- Materials & instantiation:
  - `createSculptedRimMaterial(opts)` / `createSculptedPbrMaterial(opts)`: WebGL2/SwiftShader-safe custom `polish` + `glimmer` + Fresnel rim + highlight rolloff. Prefer `preset: "stylized-classic"` for restrained linear rim lighting and classic Phong specular zoning (`shininess` scales the shader shininess curve).
  - `builder.build({ name, materialMode: "rim" | "pbr", materialOptions })` or `instantiateSculptedRig(template, opts)` returning `{ root, mesh, skeleton, bones, material, stats, dispose }`.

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
2. **Zoned Mixed Normals & Continuous Joints**: Keep major armor/structural slabs on hard face normals and use `0.83` blended smooth normals on curved horns, rounded limbs, and faces. Author continuous articulated joints with shared edges and gradient bone weights (or seat hard armor plates over mechanical seams), and pass `openEnds: true` on joined `sweep`/`loft` segments to remove hidden interior caps that self-intersect and over-darken voxel AO.
3. **Material, Specular & Rim Zoning**: Assign low `polish` and restrained linear rim lighting to large body surfaces (`createSculptedRimMaterial({ preset: "stylized-classic" })`) and concentrate strong `glimmer` on 1–2 focal landmarks (eyes, crest gem, weapon core). Avoid cranking torso `polish`/specular or wide bright rim halos that produce a greasy plastic sheen.
4. **Per-Channel Visual Verification**: Under a fixed camera, pose, lighting rig, and post-processing setup, inspect sequentially: **pure silhouette → graybox/AO → specular & rim → final color + animated shared-edge continuity & grounded soft contact shadow**.
