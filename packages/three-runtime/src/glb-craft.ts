import type * as THREE from "three";

export interface PbrRoughnessFloorOptions {
  readonly minRoughness: number;
  readonly maxMetalness?: number;
  /** Match material names. Exclusion takes precedence, including on shared materials. */
  readonly includeNames?: RegExp;
  readonly excludeNames?: RegExp;
}

// Uniforms belong to the material, never to the (possibly shared) packed texture.
// A weak key avoids owning either the material or its compiled programs.
const floors = /* @__PURE__ */ new WeakMap<THREE.MeshStandardMaterial, { value: number }>();

function guardRoughnessMap(material: THREE.MeshStandardMaterial, minimum: number) {
  const existing = floors.get(material);
  if (existing) {
    existing.value = Math.max(existing.value, minimum);
    return;
  }

  const floor = { value: minimum };
  floors.set(material, floor);
  const compile = material.onBeforeCompile;
  const cacheKey = material.customProgramCacheKey;
  // Three's default key reads this.onBeforeCompile, which we are about to replace.
  material.customProgramCacheKey = function () {
    return cacheKey.call(this) + "|voxaRoughnessFloor|" + compile.toString();
  };
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    const chunk = "#include <roughnessmap_fragment>";
    if (!shader.fragmentShader.includes(chunk)) return;
    shader.uniforms.voxaRoughnessFloor = floor;
    shader.fragmentShader = "uniform float voxaRoughnessFloor;\n" +
      shader.fragmentShader.replace(chunk, chunk + "\nroughnessFactor = max(roughnessFactor, voxaRoughnessFloor);");
  };
  material.needsUpdate = true;
}

/** Tighten scalar PBR limits in place. Preserve material, map and shader ownership. */
export function applyPbrRoughnessFloor(root: THREE.Object3D, options: PbrRoughnessFloorOptions): void {
  const { minRoughness, maxMetalness } = options;
  for (const limit of [minRoughness, maxMetalness ?? 1]) {
    if (!Number.isFinite(limit) || limit < 0 || limit > 1) throw new RangeError("Expected a PBR limit in [0, 1]");
  }
  const include = options.includeNames && new RegExp(options.includeNames);
  const exclude = options.excludeNames && new RegExp(options.excludeNames);
  const visited = new Set<THREE.Material>();
  root.traverse(node => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      const pbr = mat as THREE.MeshStandardMaterial;
      // Physical materials inherit isMeshStandardMaterial.
      if (!pbr?.isMeshStandardMaterial || visited.has(pbr)) continue;
      visited.add(pbr);
      if (include) include.lastIndex = 0;
      if (exclude) exclude.lastIndex = 0;
      if ((include && !include.test(pbr.name)) || exclude?.test(pbr.name)) continue;
      pbr.roughness = Math.max(pbr.roughness, minRoughness);
      if (maxMetalness !== undefined) pbr.metalness = Math.min(pbr.metalness, maxMetalness);
      if (pbr.roughnessMap && minRoughness > 0) guardRoughnessMap(pbr, minRoughness);
    }
  });
}

export type AssetForwardAxis = "+Z" | "-Z" | "+X" | "-X";

/** Keep authored local transforms intact. Apply gameplay yaw to a parent of the returned group. */
export function wrapAssetFacingMinusZ(
  Group: typeof THREE.Group, asset: THREE.Object3D, rawForwardAxis: AssetForwardAxis,
): THREE.Group {
  const parent = asset.parent;
  if (asset instanceof Group && asset.userData.voxaAlignedMinusZ) return asset;
  if (parent instanceof Group && parent.userData.voxaAlignedMinusZ) return parent;

  // Undo the source heading: positive Three Y rotation takes +X to -Z.
  const aligned = new Group();
  aligned.rotation.y = { "+Z": Math.PI, "-Z": 0, "+X": Math.PI / 2, "-X": -Math.PI / 2 }[rawForwardAxis];
  aligned.userData.voxaAlignedMinusZ = true;
  aligned.add(asset);
  parent?.add(aligned);
  return aligned;
}

/** Motion within five degrees of rotated local -Z by default. Stationary motion has no direction. */
export function verifyForwardMotionAlignment(
  headingRadians: number,
  velocityXZ: { readonly x: number; readonly z: number },
  toleranceRadians = Math.PI / 36,
): boolean {
  if (!(toleranceRadians >= 0 && toleranceRadians <= Math.PI)) throw new RangeError("Invalid angular tolerance");
  const { x, z } = velocityXZ;
  const speed = Math.hypot(x, z);
  const along = -Math.sin(headingRadians) * x - Math.cos(headingRadians) * z;
  return speed > 0 && Number.isFinite(speed) && along / speed >= Math.cos(toleranceRadians) - Number.EPSILON;
}
