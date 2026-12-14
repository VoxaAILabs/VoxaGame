import * as THREE from "three";

const boundsTempBox = new THREE.Box3();
const boundsTempMatrix = new THREE.Matrix4();
const boundsInstanceMatrix = new THREE.Matrix4();
const boundsSpriteLocal = new THREE.Box3(
  new THREE.Vector3(-0.5, -0.5, 0),
  new THREE.Vector3(0.5, 0.5, 0),
);

function isBoundsIgnored(node: THREE.Object3D): boolean {
  return !node.visible || node.userData?.ignoreBounds === true;
}

export function hasVisibleBoundsAncestry(object3d: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = object3d; cur; cur = cur.parent) {
    if (isBoundsIgnored(cur)) return false;
  }
  return true;
}

/**
 * Computes a world-space `THREE.Box3` across renderable meshes/lines/points/sprites under
 * `object3d`, strictly skipping any node with `visible === false` (including descendants of an
 * invisible ancestor) or `userData.ignoreBounds === true`.
 */
export function computeVisibleObjectBounds(
  object3d: THREE.Object3D,
  target: THREE.Box3 = new THREE.Box3(),
): THREE.Box3 {
  target.makeEmpty();
  if (!hasVisibleBoundsAncestry(object3d)) return target;

  object3d.parent?.updateWorldMatrix(true, false);
  // Three updates a SkinnedMesh's bindMatrixInverse in updateMatrixWorld, not updateWorldMatrix.
  object3d.updateMatrixWorld(true);

  const visit = (node: THREE.Object3D): void => {
    if (isBoundsIgnored(node)) return;

    const instanced = node as THREE.InstancedMesh;
    const skinned = node as THREE.SkinnedMesh;
    const mesh = node as THREE.Mesh;
    const line = node as THREE.Line;
    const points = node as THREE.Points;
    const sprite = node as THREE.Sprite;
    const material = mesh.material;
    const drawsGeometry = Array.isArray(material)
      ? material.some((item) => item?.visible === true)
      : material?.visible !== false;

    if (drawsGeometry && instanced.isInstancedMesh) {
      const geom = instanced.geometry;
      const count = Math.min(instanced.instanceMatrix.count, Math.max(0, Math.floor(instanced.count)));
      if (geom && count > 0) {
        if (!geom.boundingBox) geom.computeBoundingBox();
        if (geom.boundingBox && !geom.boundingBox.isEmpty()) {
          for (let i = 0; i < count; i++) {
            instanced.getMatrixAt(i, boundsInstanceMatrix);
            boundsTempMatrix.multiplyMatrices(instanced.matrixWorld, boundsInstanceMatrix);
            boundsTempBox.copy(geom.boundingBox).applyMatrix4(boundsTempMatrix);
            target.union(boundsTempBox);
          }
        }
      }
    } else if (drawsGeometry && skinned.isSkinnedMesh) {
      const geom = skinned.geometry;
      if (skinned.skeleton && geom?.getAttribute("position")) {
        skinned.computeBoundingBox();
        if (skinned.boundingBox && !skinned.boundingBox.isEmpty()) {
          boundsTempBox.copy(skinned.boundingBox).applyMatrix4(skinned.matrixWorld);
          target.union(boundsTempBox);
        }
      } else if (geom) {
        if (!geom.boundingBox) geom.computeBoundingBox();
        if (geom.boundingBox && !geom.boundingBox.isEmpty()) {
          boundsTempBox.copy(geom.boundingBox).applyMatrix4(skinned.matrixWorld);
          target.union(boundsTempBox);
        }
      }
    } else if (drawsGeometry && (mesh.isMesh || line.isLine || points.isPoints)) {
      const geom = (mesh as { geometry?: THREE.BufferGeometry }).geometry;
      if (geom) {
        if (!geom.boundingBox) geom.computeBoundingBox();
        if (geom.boundingBox && !geom.boundingBox.isEmpty()) {
          boundsTempBox.copy(geom.boundingBox).applyMatrix4(node.matrixWorld);
          target.union(boundsTempBox);
        }
      }
    } else if (drawsGeometry && sprite.isSprite) {
      boundsTempBox.copy(boundsSpriteLocal).applyMatrix4(sprite.matrixWorld);
      target.union(boundsTempBox);
    }

    for (const child of node.children) {
      visit(child);
    }
  };

  visit(object3d);
  return target;
}
