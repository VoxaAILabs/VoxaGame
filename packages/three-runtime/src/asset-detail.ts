import * as THREE from "three";
import { createHeroFramingDolly } from "./camera-3c.js";
import { computeVisibleObjectBounds } from "./visible-object-bounds.js";

export interface SurfaceField {
  /** Width and height in texels. Height defaults to width for a square bake. */
  readonly width: number;
  readonly height?: number;
  /** Surface lengths in the same units as relief. */
  readonly span: readonly [number, number];
  readonly repeat?: boolean;
  /** A signed height and roughness multiplier, sampled at UV texel centers. */
  readonly sample: (u: number, v: number) => { relief: number; roughness: number };
}

/** Bake a caller-authored height field once. No color transform, lighting or style is imposed. */
export function bakeSurfaceField(field: SurfaceField) {
  const { width: w, height: h = w, span: [sx, sy], repeat = false } = field;
  if (![w, h, w * h * 4].every(Number.isSafeInteger) || w < 2 || h < 2 ||
      !(sx > 0 && sy > 0 && Number.isFinite(sx + sy))) throw new RangeError("Invalid surface dimensions");
  const heights = new Float32Array(w * h);
  const normals = new Uint8Array(w * h * 4);
  const roughness = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const value = field.sample((x + 0.5) / w, (y + 0.5) / h);
    heights[i] = value.relief;
    if (!Number.isFinite(heights[i]) || !Number.isFinite(value.roughness)) throw new RangeError("Invalid surface sample");
    roughness.fill(Math.round(255 * THREE.MathUtils.clamp(value.roughness, 0, 1)), i * 4, i * 4 + 3);
    roughness[i * 4 + 3] = 255;
  }
  const n = new THREE.Vector3();
  const read = (x: number, y: number) => heights[((y + h) % h) * w + (x + w) % w]!;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const l = repeat || x > 0 ? x - 1 : x, r = repeat || x < w - 1 ? x + 1 : x;
    const b = repeat || y > 0 ? y - 1 : y, t = repeat || y < h - 1 ? y + 1 : y;
    n.set((read(l, y) - read(r, y)) * w / ((r - l) * sx),
      (read(x, b) - read(x, t)) * h / ((t - b) * sy), 1).normalize();
    const i = (y * w + x) * 4;
    normals[i] = Math.round((n.x + 1) * 127.5);
    normals[i + 1] = Math.round((n.y + 1) * 127.5);
    normals[i + 2] = Math.round((n.z + 1) * 127.5);
    normals[i + 3] = 255;
  }
  function data(bytes: Uint8Array) {
    const texture = new THREE.DataTexture(bytes, w, h);
    if (repeat) texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.generateMipmaps = true;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.needsUpdate = true;
    return texture;
  }
  const normalMap = data(normals), roughnessMap = data(roughness);
  return { normalMap, roughnessMap, dispose() { normalMap.dispose(); roughnessMap.dispose(); } };
}

/**
 * Reversible local study on one mesh, retaining the original material and all
 * authored maps. Each revision is evaluated against the original, never against
 * a previously baked variant. A later external edit invalidates ownership.
 */
export function createSurfaceStudy(mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>) {
  const original = mesh.material;
  if (!mesh.geometry.hasAttribute("uv") || !original.isMeshStandardMaterial ||
      original.normalMap || original.bumpMap || original.roughnessMap ||
      Object.hasOwn(original, "onBeforeCompile")) {
    throw new Error("Use an unbound standard UV surface or compose with the existing shader explicitly");
  }
  let active: { revision: string; material: THREE.MeshStandardMaterial; maps: ReturnType<typeof bakeSurfaceField> } | undefined;
  function owned() { return mesh.material === (active?.material ?? original); }
  function release() {
    active?.maps.dispose();
    active?.material.dispose();
    active = undefined;
  }
  return {
    get revision() { return active?.revision; },
    preview(revision: string, field: SurfaceField) {
      if (!owned() || !revision.trim()) return false;
      const maps = bakeSurfaceField(field);
      if (!owned()) { maps.dispose(); return false; }
      const material = original.clone();
      material.normalMap = maps.normalMap;
      material.roughnessMap = maps.roughnessMap;
      mesh.material = material;
      release();
      active = { revision, material, maps };
      return true;
    },
    restore() {
      const matches = owned();
      if (matches) mesh.material = original;
      release();
      return matches;
    },
  };
}

/** Pose a temporary, independently owned camera for a detail angle. Call with
 * null to restore the exact gameplay transform. Does not move the subject. */
export function createAssetReviewCamera(camera: THREE.PerspectiveCamera, subject: THREE.Object3D) {
  const fit = createHeroFramingDolly(camera);
  const position = camera.position.clone(), orientation = camera.quaternion.clone();
  let active = false;
  function restore() {
    if (!active) return;
    camera.position.copy(position);
    camera.quaternion.copy(orientation);
    camera.updateWorldMatrix(true, false);
    active = false;
  }
  function show(direction: THREE.Vector3 | null, inset = 0.08): boolean {
    if (!direction) { restore(); return true; }
    // A camera-mounted object moves with this lens. Use an independent inspection camera.
    for (let node: THREE.Object3D | null = subject; node; node = node.parent) if (node === camera) return false;
    const bounds = computeVisibleObjectBounds(subject);
    const size = direction.lengthSq();
    if (bounds.isEmpty() || !Number.isFinite(size) || size === 0 ||
        !(inset >= 0 && inset < 0.5) || !camera.matrixAutoUpdate) return false;
    if (camera.parent) {
      camera.parent.updateWorldMatrix(true, false);
      const s = new THREE.Vector3().setFromMatrixScale(camera.parent.matrixWorld);
      if (!(camera.parent.matrixWorld.determinant() > 0) ||
          Math.max(Math.abs(s.x - 1), Math.abs(s.y - 1), Math.abs(s.z - 1)) > 1e-6) return false;
    }
    if (!active) {
      position.copy(camera.position);
      orientation.copy(camera.quaternion);
      active = true;
    }
    const center = bounds.getCenter(new THREE.Vector3());
    const axis = direction.clone().normalize();
    const move = (distance: number) => {
      camera.position.copy(center).addScaledVector(axis, distance);
      camera.parent?.worldToLocal(camera.position);
      camera.lookAt(center);
      camera.updateWorldMatrix(true, false);
    };
    move(camera.near);
    const padding = { top: inset * 1000, bottom: inset * 1000, left: inset * 1000, right: inset * 1000 };
    const framing = fit(bounds, { width: 1000, height: 1000, insets: padding }, camera.far);
    if (!framing?.fullyFits) { restore(); return false; }
    move(camera.near + framing.distance);
    return true;
  }
  return { show, restore };
}
