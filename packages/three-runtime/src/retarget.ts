import * as THREE from "three";

export interface MotionBinding {
  source: THREE.Object3D;
  target: THREE.Object3D;
  /** Optional correction from source actor axes to target actor axes. */
  basis?: THREE.Quaternion;
  /** Explicit unit conversion for translated links only. Omit to preserve target lengths. */
  translationScale?: number;
}

function parentRest(joint: THREE.Object3D, root: THREE.Object3D) {
  const q = new THREE.Quaternion();
  if (joint === root) return q;
  for (let p = joint.parent; p; p = p.parent) {
    if (p === root) return q;
    q.premultiply(p.quaternion);
  }
  throw new Error("Motion binding is outside the supplied rig");
}

/**
 * Convert articulated local deltas between rest frames. Pass both rigs in
 * their reference poses. Actor placement, scale, unmapped channels and
 * target link translations are deliberately independent of the source.
 * Returned tracks address this exact target instance, including duplicate names.
 */
export function retargetMotionClip(
  clip: THREE.AnimationClip, sourceRoot: THREE.Object3D, targetRoot: THREE.Object3D,
  bindings: readonly MotionBinding[],
): THREE.AnimationClip {
  if (clip.blendMode === THREE.AdditiveAnimationBlendMode) throw new Error("Retarget absolute keys before converting to additive motion");
  const bySource = new Map<THREE.Object3D, MotionBinding>();
  const targets = new Set<THREE.Object3D>();
  for (const binding of bindings) {
    if (bySource.has(binding.source) || targets.has(binding.target)) throw new Error("Ambiguous motion binding");
    if (binding.translationScale !== undefined && !(Number.isFinite(binding.translationScale) && binding.translationScale > 0)) {
      throw new RangeError("Expected a positive translation scale");
    }
    if (binding.basis && !(Math.abs(binding.basis.lengthSq() - 1) < 1e-5)) throw new RangeError("Expected a unit basis");
    bySource.set(binding.source, binding);
    targets.add(binding.target);
  }
  const tracks: THREE.KeyframeTrack[] = [];
  const q = new THREE.Quaternion(), v = new THREE.Vector3();
  for (const track of clip.tracks) {
    const { nodeName, objectName, objectIndex, propertyName, propertyIndex } = THREE.PropertyBinding.parseTrackName(track.name);
    if (objectName && objectName !== "bones" || propertyIndex !== undefined) continue;
    const name = objectName === "bones" ? objectIndex : nodeName;
    const node = THREE.PropertyBinding.findNode(sourceRoot, name) as THREE.Object3D | null;
    const binding = node && bySource.get(node);
    if (!binding) continue;
    const { source, target, translationScale } = binding;
    const rotation = propertyName === "quaternion";
    if (!rotation && !(propertyName === "position" && translationScale !== undefined)) continue;
    const left = parentRest(target, targetRoot).invert();
    if (binding.basis) left.multiply(binding.basis);
    left.multiply(parentRest(source, sourceRoot)).normalize();
    const right = source.quaternion.clone().invert().multiply(left.clone().invert()).multiply(target.quaternion);
    const copy = track.clone();
    copy.name = target.uuid + "." + propertyName;
    const width = rotation ? 4 : 3;
    const size = copy.getValueSize();
    if ((size !== width && size !== width * 3) || !copy.validate()) throw new Error("Invalid motion keys");
    for (let i = 0; i < copy.values.length; i += width) {
      // glTF cubic tracks store in-tangent, value, out-tangent. Tangents
      // transform linearly and must never be translated or normalized.
      const tangent = size !== width && i % size !== width;
      if (rotation) {
        q.fromArray(copy.values, i).premultiply(left).multiply(right);
        if (!tangent) {
          if (!q.lengthSq()) throw new Error("Degenerate quaternion key");
          q.normalize();
        }
        q.toArray(copy.values, i);
      } else {
        v.fromArray(copy.values, i);
        if (!tangent) v.sub(source.position);
        v.applyQuaternion(left).multiplyScalar(translationScale!);
        if (!tangent) v.add(target.position);
        v.toArray(copy.values, i);
      }
    }
    if (!copy.values.every(Number.isFinite) || !copy.times.every(Number.isFinite)) throw new Error("Nonfinite motion keys");
    tracks.push(copy);
  }
  if (!tracks.length) throw new Error("No mapped rotation or translation tracks");
  return new THREE.AnimationClip(clip.name, clip.duration, tracks, clip.blendMode);
}
