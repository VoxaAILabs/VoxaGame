import * as THREE from "three";

export interface Hinge {
  joint: THREE.Object3D;
  /** Axis in the joint's own rest frame. */
  axis: THREE.Vector3;
  /** Allowed radians relative to the captured pose. Must include zero. */
  limits: readonly [number, number];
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
