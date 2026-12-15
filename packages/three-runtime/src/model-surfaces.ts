import type { Mesh, MeshStandardMaterial } from "three";
import type { GLTFLoaderPlugin, GLTFParser } from "three/addons/loaders/GLTFLoader.js";

// Texture references would keep replaced maps alive. Store only source channel names
// and a small shape sample on the mesh, so clones and material swaps stay observable.
export function modelSurfacePlugin(parser: GLTFParser): GLTFLoaderPlugin {
  return {
    name: "PressMakeModelSurfaces",
    afterRoot({ scene }) {
      scene.traverse(node => {
        const mesh = node as Mesh;
        if (!mesh.isMesh) return;
        const positions = mesh.geometry.attributes.position;
        if (!positions?.count) return;
        const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        const sources = materials.slice(0, 8).map(material => {
          const index = parser.associations.get(material)?.materials;
          const definition = index === undefined ? undefined : parser.json.materials?.[index];
          const pbr = definition?.pbrMetallicRoughness;
          const declared = { map: pbr?.baseColorTexture, normalMap: definition?.normalTexture,
            roughnessMap: pbr?.metallicRoughnessTexture, metalnessMap: pbr?.metallicRoughnessTexture };
          const channels = (Object.keys(declared) as Array<keyof typeof declared>)
            .filter(key => declared[key] || (material as MeshStandardMaterial)[key]?.isTexture);
          return { material: material.name.slice(0, 80), channels };
        });
        // Diagnostic only. This sample cannot prove equality or replace artifact hashes.
        let sample = positions.count;
        for (let i = 0; i < positions.count; i += Math.ceil(positions.count / 32)) {
          for (const n of [positions.getX(i), positions.getY(i), positions.getZ(i)]) {
            sample = Math.imul(sample ^ Math.round(n * 10000), 16777619);
          }
        }
        mesh.userData.pressmakeSurfaceSource = { sources, positionSample: (sample >>> 0).toString(16) };
      });
      return null;
    },
  };
}
