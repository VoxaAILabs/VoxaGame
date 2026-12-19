import * as THREE from "three";
import { createHeroFramingDolly } from "./camera-3c.js";
import { computeVisibleObjectBounds } from "./visible-object-bounds.js";

export interface SurfaceField {
  /** Width and height in texels. Height defaults to width for a square bake. */
  readonly width: number;
  readonly height?: number;
  /** Surface lengths in the same units as relief. */
  readonly span: readonly [number, number];
  /** Repeat both directions or only around a closed seam. */
  readonly repeat?: boolean | "u" | "v";
  /** A signed height and roughness multiplier, sampled at UV texel centers. */
  readonly sample: (u: number, v: number) => { relief: number; roughness: number; metalness?: number };
}

function* bake(field: SurfaceField) {
  const { width: w, height: h = w, span: [sx, sy], repeat = false } = field;
  if (![w, h, w * h * 4].every(Number.isSafeInteger) || w < 2 || h < 2 ||
      !(sx > 0 && sy > 0 && Number.isFinite(sx + sy))) throw new RangeError("Invalid surface dimensions");
  const wrapU = repeat === true || repeat === "u", wrapV = repeat === true || repeat === "v";
  let hasMetal = false;
  const heights = new Float32Array(w * h);
  const normals = new Uint8Array(w * h * 4);
  const roughness = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (i && i % 8192 === 0) yield;
    const value = field.sample((x + 0.5) / w, (y + 0.5) / h);
    heights[i] = value.relief;
    if (!Number.isFinite(heights[i]) || !Number.isFinite(value.roughness)) throw new RangeError("Invalid surface sample");
    const gray = Math.round(255 * THREE.MathUtils.clamp(value.roughness, 0, 1));
    roughness[i * 4] = roughness[i * 4 + 1] = gray;
    if (value.metalness !== undefined) {
      if (!Number.isFinite(value.metalness)) throw new RangeError("Invalid metalness");
      hasMetal = true;
    }
    roughness[i * 4 + 2] = Math.round(255 * THREE.MathUtils.clamp(value.metalness ?? 1, 0, 1));
    roughness[i * 4 + 3] = 255;
  }
  const n = new THREE.Vector3();
  const read = (x: number, y: number) => heights[((y + h) % h) * w + (x + w) % w]!;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if ((y * w + x) % 8192 === 0) yield;
    const l = wrapU || x > 0 ? x - 1 : x, r = wrapU || x < w - 1 ? x + 1 : x;
    const b = wrapV || y > 0 ? y - 1 : y, t = wrapV || y < h - 1 ? y + 1 : y;
    n.set((read(l, y) - read(r, y)) * w / ((r - l) * sx),
      (read(x, b) - read(x, t)) * h / ((t - b) * sy), 1).normalize();
    const i = (y * w + x) * 4;
    // Preserve grayscale when the author supplied only roughness.
    if (!hasMetal) roughness[i + 2] = roughness[i + 1]!;
    normals[i] = Math.round((n.x + 1) * 127.5);
    normals[i + 1] = Math.round((n.y + 1) * 127.5);
    normals[i + 2] = Math.round((n.z + 1) * 127.5);
    normals[i + 3] = 255;
  }
  function data(bytes: Uint8Array) {
    const texture = new THREE.DataTexture(bytes, w, h);
    if (wrapU) texture.wrapS = THREE.RepeatWrapping;
    if (wrapV) texture.wrapT = THREE.RepeatWrapping;
    texture.generateMipmaps = true;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.needsUpdate = true;
    return texture;
  }
  const normalMap = data(normals), roughnessMap = data(roughness);
  return { normalMap, roughnessMap, metalnessMap: hasMetal ? roughnessMap : null, dispose() { normalMap.dispose(); roughnessMap.dispose(); } };
}

/** Tangent normals and linear G roughness / B metalness multipliers. */
export function bakeSurfaceField(field: SurfaceField) {
  const job = bake(field);
  let step = job.next();
  while (!step.done) step = job.next();
  return step.value;
}

type Maps = ReturnType<typeof bakeSurfaceField>;

/**
 * Reversible local study. For existing data maps or shaders, pass a composer that
 * creates a fresh material from the original and binds the desired channels.
 * The study owns that material and its baked maps, never the original or its maps.
 */
export function createSurfaceStudy<M extends THREE.Material>(
  mesh: THREE.Mesh<THREE.BufferGeometry, M>,
  compose?: (original: M, maps: Maps) => M,
) {
  const original = mesh.material;
  const standard = original as M & THREE.MeshStandardMaterial;
  if (!mesh.geometry.hasAttribute("uv") || (!compose && (!standard.isMeshStandardMaterial ||
      standard.normalMap || standard.bumpMap || standard.roughnessMap ||
      standard.onBeforeCompile !== THREE.Material.prototype.onBeforeCompile))) {
    throw new Error("Use an unbound standard UV surface or compose with the existing shader explicitly");
  }
  let active: { revision: string; material: M; maps: Maps } | undefined;
  let generation = 0;
  function owned() { return mesh.material === (active?.material ?? original); }
  function release(item: typeof active) {
    item?.maps.dispose();
    item?.material.dispose();
  }
  function install(revision: string, maps: Maps, token: number, signal?: AbortSignal) {
    if (!owned() || token !== generation || signal?.aborted) { maps.dispose(); return false; }
    let material: M;
    try {
      if (compose) {
        material = compose(original, maps);
        if (!material?.isMaterial || material === original || material === active?.material) {
          throw new Error("Surface composition must return a new material");
        }
      } else {
        if (maps.metalnessMap && standard.metalnessMap) throw new Error("Compose existing metalness explicitly");
        material = original.clone();
        const copy = material as M & THREE.MeshStandardMaterial;
        copy.normalMap = maps.normalMap;
        copy.roughnessMap = maps.roughnessMap;
        if (maps.metalnessMap) copy.metalnessMap = maps.metalnessMap;
      }
    } catch (error) {
      maps.dispose();
      throw error;
    }
    if (!owned() || token !== generation || signal?.aborted) {
      release({ revision, material, maps });
      return false;
    }
    const prior = active;
    active = { revision, material, maps };
    mesh.material = material;
    release(prior);
    return true;
  }
  return {
    get revision() { return active?.revision; },
    preview(revision: string, field: SurfaceField) {
      if (!owned() || !revision.trim()) return false;
      const token = ++generation;
      return install(revision, bakeSurfaceField(field), token);
    },
    /** Cooperatively yield on large bakes. Abort, replacement and restore cancel without swapping. */
    async previewAsync(revision: string, field: SurfaceField, signal?: AbortSignal) {
      if (!owned() || !revision.trim() || signal?.aborted) return false;
      const token = ++generation;
      const job = bake(field);
      let start = performance.now();
      while (owned() && token === generation && !signal?.aborted) {
        const step = job.next();
        if (step.done) return install(revision, step.value, token, signal);
        if (performance.now() - start >= 4) {
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          start = performance.now();
        }
      }
      return false;
    },
    restore() {
      generation++;
      const matches = owned();
      if (matches) mesh.material = original;
      const prior = active;
      active = undefined;
      release(prior);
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
