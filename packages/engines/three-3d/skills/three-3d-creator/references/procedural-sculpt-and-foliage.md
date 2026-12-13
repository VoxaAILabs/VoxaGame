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
  - 6 core primitives + `membraneGrid`: `loft` (tapered multi-ring with caps), `sweep` (parallel-transport curved tube), `ball` (analytic-normal ellipsoid), `plate` (2.5D beveled armor/blade/shield with `axis`/`matrix`), `drape` (dual-bone cloth/wing/cape with configurable fold waves & inlays), `gem` (faceted crystal).
  - Automatic smooth normal blending (default 83% analytic + 17% face), vertical hemisphere bounce shading, and `64×64×96` auto-fitted voxel AO (`bakeVoxelAO`).
- Materials & instantiation:
  - `createSculptedRimMaterial(opts)` / `createSculptedPbrMaterial(opts)`: WebGL2/SwiftShader-safe custom `polish` + `glimmer` + Fresnel rim + highlight rolloff.
  - `builder.build({ name, materialMode: "rim" | "pbr" })` or `instantiateSculptedRig(template, opts)` returning `{ root, mesh, skeleton, bones, material, stats, dispose }`.

## 2. Organic Foliage & Beveled Flagstones (`@pressmake/three-runtime/procedural-foliage`)

- `createFoliageAtlasTexture({ seed, anisotropy, palette })`: offscreen 1024×1024 4×4 painterly atlas (broadleaf, pine, grass, wildflowers) with headless fallback.
- `createProceduralFoliageBuilder()` + `addOrganicTree(trunks, leaves, spec)`: multi-tier broadleaf/pine canopies, flared roots, beveled flagstones (`addBeveledFlagstone`), sculpted rocks (`addSculptedRock`).
- `createOrganicFoliageMaterial({ atlas, enableOccluderFade: true })`: wind vertex sway + hero-proximity screen-space dithered occluder dissolve (`injectDitheredOccluderFade`).
- `bakeTerrainVertexAO(geo, stamps)` & `createPainterlyTerrainShaderMaterial(opts)` for grounded terrain contact AO.

## 3. Analytical 2-Bone IK & Secondary Dynamics (`@pressmake/three-runtime/rig`)

- `solveTwoBoneLegGaitIk(input)`: law-of-cosines hip pitch, knee flexion, and flat-ground ankle counter-rotation.
- `solveTwoBoneArmAimIk(upper, lower, hand, opts)`: pole-vector arm aim / bow-draw / strike IK with quaternion `slerp`.
- `createSecondaryBoneDynamics(config)`: spring-damped inertial motion for capes, hair, wings, and tails.
