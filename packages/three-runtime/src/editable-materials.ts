import type * as THREE from "three";
import type { RuntimeEditablePropValue } from "./editable-props.js";

export const MATERIAL_KEYS = ["color", "roughness", "metalness", "opacity", "emissive"] as const;

function slots(mesh: THREE.Mesh): THREE.Material[] {
  return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

export function visibleMaterials(root: THREE.Object3D, meshes?: Set<THREE.Mesh>): THREE.Material[] {
  for (let node = root.parent; node; node = node.parent) {
    if (node.visible === false) return [];
  }
  const materials = new Set<THREE.Material>();
  root.traverseVisible(node => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    meshes?.add(mesh);
    for (const material of slots(mesh)) {
      if (material && material.visible !== false) materials.add(material);
    }
  });
  return [...materials];
}

function replaceSlots(mesh: THREE.Mesh, replacements: ReadonlyMap<THREE.Material, THREE.Material>): void {
  const current = mesh.material;
  if (Array.isArray(current)) {
    if (current.some(mat => replacements.has(mat))) {
      mesh.material = current.map(mat => replacements.get(mat) ?? mat);
    }
  } else {
    const replacement = replacements.get(current);
    if (replacement) mesh.material = replacement;
  }
}

/** One owner per game. Standalone patches leave their new materials on the caller's meshes. */
export class EditableMaterials {
  private readonly originals = new Map<THREE.Material, THREE.Material>();

  constructor(private readonly scene?: THREE.Scene) {}

  forPatch(root: THREE.Object3D, patch: Readonly<Record<string, RuntimeEditablePropValue>>): THREE.Material[] {
    if (!MATERIAL_KEYS.some(key => typeof patch[key] === (key === "color" || key === "emissive" ? "string" : "number"))) {
      return [];
    }

    const selected = new Set<THREE.Mesh>();
    const materials = visibleMaterials(root, selected);
    const candidates = new Set(materials.filter(mat => (mat as THREE.MeshStandardMaterial).isMeshStandardMaterial));
    if (!candidates.size && !this.originals.size) return materials;

    const replacements = new Map<THREE.Material, THREE.Material>();
    this.scan(root, (mesh, mat) => {
      if (selected.has(mesh) || !candidates.delete(mat)) return;
      // Standard and physical clones retain map references but omit shader callbacks.
      const clone = mat.clone();
      clone.onBeforeCompile = mat.onBeforeCompile;
      clone.customProgramCacheKey = mat.customProgramCacheKey;
      replacements.set(mat, clone);
      this.originals.set(clone, this.originals.get(mat) ?? mat);
    });
    if (!replacements.size) return materials;
    for (const mesh of selected) replaceSlots(mesh, replacements);
    return materials.map(mat => replacements.get(mat) ?? mat);
  }

  // A reset or asset replacement may remove the edited entity entirely.
  releaseUnused(): void {
    if (this.scene && this.originals.size) this.scan(this.scene);
  }

  private scan(root: THREE.Object3D, inspect?: (mesh: THREE.Mesh, mat: THREE.Material) => void): void {
    // Hidden meshes still own their slots. Include them even under the selected root.
    const unused = new Set(this.originals.keys());
    const visit = (node: THREE.Object3D) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh) return;
      for (const mat of slots(mesh)) {
        unused.delete(mat);
        inspect?.(mesh, mat);
      }
    };
    let tree = root;
    while (tree.parent) tree = tree.parent;
    tree.traverse(visit);
    if (this.scene && tree !== this.scene) this.scene.traverse(visit);
    for (const mat of unused) {
      this.originals.delete(mat);
      mat.dispose();
    }
  }

  // A starter finish restores its own bindings by identity before releasing its maps.
  release(sources?: readonly THREE.Material[]): void {
    if (!this.originals.size) return;
    const restore = sources
      ? new Map([...this.originals].filter(([, original]) => sources.includes(original)))
      : this.originals;
    if (!restore.size) return;
    this.scene?.traverse(node => {
      if ((node as THREE.Mesh).isMesh) replaceSlots(node as THREE.Mesh, restore);
    });
    for (const mat of restore.keys()) {
      this.originals.delete(mat);
      mat.dispose();
    }
  }
}
