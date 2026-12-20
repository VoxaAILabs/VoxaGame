import * as THREE from "three";

export interface Hinge {
  joint: THREE.Object3D;
  /** Axis in the joint's own rest frame. */
  axis: THREE.Vector3;
  /** Allowed radians relative to the captured pose. Must include zero. */
  limits: readonly [number, number];
}

export interface MeshClearanceOptions {
  /** Optional triangle-index range (e.g. from `rig.parts` or `geometry.userData.pressmakeParts`). */
  readonly range?: { readonly start: number; readonly count: number };
  /** Subdivisions per triangle edge in addition to vertices and centroid (default 3). */
  readonly edgeSamples?: number;
}

/**
 * Sync world transforms and SkinnedMesh bone/bindMatrixInverse state before
 * reading posed CPU vertex positions via `mesh.getVertexPosition(...)`.
 */
export function syncSkinnedMeshWorld(mesh: THREE.Mesh): boolean {
  mesh.updateWorldMatrix(true, false);
  if ("isSkinnedMesh" in mesh && (mesh as THREE.SkinnedMesh).isSkinnedMesh) {
    const skinned = mesh as THREE.SkinnedMesh;
    const bones = skinned.skeleton?.bones;
    if (!bones?.length) return false;
    const boneSet = new Set<THREE.Object3D>(bones);
    for (const bone of bones) {
      if (!bone.parent || !boneSet.has(bone.parent)) bone.updateWorldMatrix(true, true);
    }
    skinned.updateWorldMatrix(true, false);
    const bindSource =
      skinned.bindMode === THREE.DetachedBindMode ? skinned.bindMatrix : skinned.matrixWorld;
    const bindDet = bindSource.determinant();
    if (!Number.isFinite(bindDet) || !bindDet) return false;
    skinned.bindMatrixInverse.copy(bindSource).invert();
  }
  const worldDet = mesh.matrixWorld.determinant();
  return Number.isFinite(worldDet) && worldDet !== 0;
}

/**
 * Minimum signed separation of a posed Mesh or SkinnedMesh against a world-space
 * signed distance callback (negative inside). Handles indexed and non-indexed
 * geometry, optional part ranges, and syncs SkinnedMesh matrices before sampling.
 */
export function measureMeshClearance(
  mesh: THREE.Mesh,
  distance: (world: THREE.Vector3) => number,
  options?: MeshClearanceOptions,
): number {
  const geometry = mesh.geometry;
  const pos = geometry?.getAttribute("position");
  if (!pos || "isInstancedMesh" in mesh || "isBatchedMesh" in mesh) {
    throw new RangeError("Unsupported mesh for clearance measurement");
  }
  const index = geometry.index;
  const total = index?.count ?? pos.count;
  const { start, count } = options?.range ?? { start: 0, count: total };
  const edgeSamples = options?.edgeSamples ?? 3;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(count) ||
    start < 0 ||
    count <= 0 ||
    start % 3 !== 0 ||
    count % 3 !== 0 ||
    start + count > total ||
    !Number.isSafeInteger(edgeSamples) ||
    edgeSamples < 1
  ) {
    throw new RangeError("Invalid mesh clearance range");
  }
  if (!syncSkinnedMeshWorld(mesh)) throw new RangeError("Singular mesh transform");

  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const p = new THREE.Vector3();
  // Distance functions often consume their argument in place (sub, applyMatrix4).
  const sample = new THREE.Vector3();
  let gap = Infinity;
  const probe = (point: THREE.Vector3) => {
    if (!Number.isFinite(point.lengthSq())) throw new RangeError("Non-finite mesh vertex");
    const value = distance(sample.copy(point));
    if (!Number.isFinite(value)) throw new RangeError("Invalid clearance distance");
    if (value < gap) gap = value;
  };
  for (let i = start; i < start + count; i += 3) {
    mesh.getVertexPosition(index ? index.getX(i) : i, a).applyMatrix4(mesh.matrixWorld);
    mesh.getVertexPosition(index ? index.getX(i + 1) : i + 1, b).applyMatrix4(mesh.matrixWorld);
    mesh.getVertexPosition(index ? index.getX(i + 2) : i + 2, c).applyMatrix4(mesh.matrixWorld);
    probe(a);
    probe(b);
    probe(c);
    for (let k = 1; k < edgeSamples; k++) {
      const t = k / edgeSamples;
      probe(p.lerpVectors(a, b, t));
      probe(p.lerpVectors(b, c, t));
      probe(p.lerpVectors(c, a, t));
    }
    probe(p.copy(a).add(b).add(c).multiplyScalar(1 / 3));
  }
  return gap;
}

/**
 * Articulate a serial chain from its captured pose. Fit once for each grip or
 * load, then replay the angles at simulation time. No names, length edits,
 * orientation constraints on the parent or allocations per apply().
 */
export function createHingeChain(hinges: readonly Hinge[]) {
  if (!hinges.length) throw new RangeError("Expected at least one hinge");
  const links = Array.from(hinges, ({ joint, axis, limits: [min, max] }, i) => {
    if (i) {
      let p = joint.parent;
      while (p && p !== hinges[i - 1]!.joint) p = p.parent;
      if (!p) throw new Error("Expected a chain in root-to-tip order");
    }
    if (!(min <= 0 && max >= 0 && Number.isFinite(max - min) && axis.lengthSq() > 0 &&
        Number.isFinite(axis.lengthSq()) && joint.matrixAutoUpdate)) throw new RangeError("Invalid hinge");
    return { joint, axis: axis.clone().normalize(), min, max, rest: joint.quaternion.clone() };
  });
  const delta = new THREE.Quaternion();
  const root = links[0]!.joint;
  const zero = links.map(() => 0);
  function valid(pose: readonly number[]) {
    if (pose.length !== links.length) return false;
    for (let i = 0; i < links.length; i++) if (!Number.isFinite(pose[i])) return false;
    return true;
  }
  function turn(i: number, angle: number) {
    const link = links[i]!;
    link.joint.quaternion.copy(link.rest).multiply(delta.setFromAxisAngle(link.axis, angle));
  }
  function apply(to: readonly number[], weight = 1, from: readonly number[] = zero) {
    if (!valid(from) || !valid(to) || !Number.isFinite(weight)) throw new RangeError("Invalid hinge pose");
    const t = THREE.MathUtils.clamp(weight, 0, 1);
    for (let i = 0; i < links.length; i++) {
      const { min, max } = links[i]!;
      turn(i, THREE.MathUtils.lerp(THREE.MathUtils.clamp(from[i]!, min, max),
        THREE.MathUtils.clamp(to[i]!, min, max), t));
    }
    root.updateWorldMatrix(true, true);
  }
  return {
    apply,
    reset() { apply(zero); },
    /** Sweep from rest, proximal first. Return the last nonpenetrating angles
     * without committing a pose. clearance(i) reads the posed chain and returns
     * a signed separation (negative inside). Choose steps fine enough to detect
     * the smallest obstacle. This sampled fit cannot guarantee a clear blend. */
    fit(to: readonly number[], clearance: (i: number) => number, steps = 12, signal?: AbortSignal) {
      if (!valid(to) || !Number.isSafeInteger(steps) || steps < 1) throw new RangeError("Invalid hinge sweep");
      signal?.throwIfAborted();
      const saved = links.map(l => l.joint.quaternion.clone());
      try {
        apply(zero);
        const angles = zero.slice();
        for (const [i, { joint, min, max }] of links.entries()) {
          function clear(angle: number) {
            signal?.throwIfAborted();
            turn(i, angle);
            joint.updateWorldMatrix(false, true);
            const gap = clearance(i);
            signal?.throwIfAborted();
            if (!Number.isFinite(gap)) throw new RangeError("Invalid hinge clearance");
            return gap >= 0;
          }
          if (!clear(0)) return null;
          const target = THREE.MathUtils.clamp(to[i]!, min, max);
          let safe = 0;
          for (let k = 1; k <= steps; k++) {
            let next = target * (k / steps);
            if (clear(next)) {
              safe = next;
              continue;
            }
            for (let n = 0; n < 14; n++) {
              const mid = (safe + next) / 2;
              if (clear(mid)) safe = mid;
              else next = mid;
            }
            turn(i, safe);
            joint.updateWorldMatrix(false, true);
            break;
          }
          angles[i] = safe;
        }
        signal?.throwIfAborted();
        return angles;
      } finally {
        links.forEach((link, i) => link.joint.quaternion.copy(saved[i]!));
        root.updateWorldMatrix(true, true);
      }
    },
  };
}
