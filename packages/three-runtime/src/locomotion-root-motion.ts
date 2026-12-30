import * as THREE from "three";

const ROOT_MOTION_NODE_RE = /(?:^|[._:/| -])(hips?|pelvis|root|armature|bip01|mixamorighips)$/i;
const TRAVEL_THRESHOLD = 0.05; // Preserve the per-axis X/Z test, measured in actor meters.

// Only the linear part acts on key deltas and tangent vectors. Stop after the mixer
// root (visual or presentation pivot), before the live gameplay transform.
function parentToActor(
  node: THREE.Object3D,
  root: THREE.Object3D,
  animated: ReadonlySet<THREE.Object3D>,
): THREE.Matrix3 {
  const transform = new THREE.Matrix3();
  const linear = new THREE.Matrix3();
  const gram = new THREE.Matrix3();
  for (let parent = node.parent; parent !== root.parent; parent = parent.parent) {
    // Keep the legacy local X/Z filter when a single static, uniform frame is unavailable.
    if (!parent || animated.has(parent)) return transform.identity();
    if (parent.matrixAutoUpdate) parent.updateMatrix();
    linear.setFromMatrix4(parent.matrix);
    // A uniform scale times an orthogonal matrix has A^T A = s^2 I, including
    // for imported matrixAutoUpdate=false nodes and mirrored coordinate frames.
    const g = gram.copy(linear).transpose().multiply(linear).elements;
    const scaleSq = g[0];
    const uniform = scaleSq > 0 && g.every((v, i) =>
      Math.abs(v - (i % 4 === 0 ? scaleSq : 0)) <= scaleSq * 1e-6);
    if (!uniform) return transform.identity();
    transform.premultiply(linear);
  }
  const determinant = transform.determinant();
  return Number.isFinite(determinant) && Number.isFinite(1 / determinant) ? transform : transform.identity();
}

// Test the internal extrema of a glTF Hermite segment, in addition to its keys.
// A tangent-only excursion can return to zero even at the segment midpoint.
function cubicTravels(start: number, end: number, out: number, incoming: number): boolean {
  const a = 2 * (start - end) + out + incoming;
  const b = 3 * (end - start) - 2 * out - incoming;
  const reachesThreshold = (t: number) => t > 0 && t < 1 &&
    Math.abs(((a * t + b) * t + out) * t + start) >= TRAVEL_THRESHOLD;
  // Solve 3a t^2 + 2b t + out = 0.
  if (a === 0) return b !== 0 && reachesThreshold(-out / (2 * b));
  const discriminant = b * b - 3 * a * out;
  if (discriminant <= 0) return false;
  const q = -b - (b < 0 ? -1 : 1) * Math.sqrt(discriminant);
  return reachesThreshold(q / (3 * a)) || reachesThreshold(out / q);
}

function hasHorizontalTravel(
  track: THREE.KeyframeTrack,
  toActor: THREE.Matrix3,
  first: THREE.Vector3,
  cubic: boolean,
): boolean {
  const previous = new THREE.Vector3();
  const delta = new THREE.Vector3();
  const outgoing = new THREE.Vector3();
  const incoming = new THREE.Vector3();
  for (let i = 1; i < track.times.length; i++) {
    const offset = cubic ? i * 9 + 3 : i * 3;
    delta.fromArray(track.values, offset).sub(first).applyMatrix3(toActor);
    if (Math.abs(delta.x) >= TRAVEL_THRESHOLD || Math.abs(delta.z) >= TRAVEL_THRESHOLD) return true;
    if (cubic) {
      const duration = track.times[i]! - track.times[i - 1]!;
      outgoing.fromArray(track.values, offset - 6).applyMatrix3(toActor).multiplyScalar(duration);
      incoming.fromArray(track.values, offset - 3).applyMatrix3(toActor).multiplyScalar(duration);
      if (cubicTravels(previous.x, delta.x, outgoing.x, incoming.x) ||
          cubicTravels(previous.z, delta.z, outgoing.z, incoming.z)) return true;
      previous.copy(delta);
    }
  }
  return false;
}

/** Prepare once at bind time. Unchanged clips can still be shared by all instances. */
export function makeLocomotionInPlace(
  clip: THREE.AnimationClip,
  root: THREE.Object3D,
  hipsBone?: THREE.Object3D,
): THREE.AnimationClip {
  const animated = new Set<THREE.Object3D>();
  const targets = new Map<number, THREE.Object3D>();
  for (const [index, track] of clip.tracks.entries()) {
    const { nodeName, objectName, propertyName, propertyIndex } = THREE.PropertyBinding.parseTrackName(track.name);
    if (objectName || !["position", "rotation", "quaternion", "scale", "matrix"].includes(propertyName)) continue;
    const node = THREE.PropertyBinding.findNode(root, nodeName);
    if (!(node instanceof THREE.Object3D)) continue;
    animated.add(node);
    if (propertyName === "position" && propertyIndex === undefined &&
        (node === root || node === hipsBone || ROOT_MOTION_NODE_RE.test(node.name))) targets.set(index, node);
  }

  let copy: THREE.AnimationClip | undefined;
  for (const [index, node] of targets) {
    const track = clip.tracks[index]!;
    // GLTFLoader marks its custom factory, which isn't part of the public KeyframeTrack type.
    const factory = "createInterpolant" in track ? track.createInterpolant : undefined;
    const cubic = typeof factory === "function" && "isInterpolantFactoryMethodGLTFCubicSpline" in factory &&
      factory.isInterpolantFactoryMethodGLTFCubicSpline === true;
    if (track.getValueSize() !== (cubic ? 9 : 3) || track.times.length < 2) continue;
    const toActor = parentToActor(node, root, animated);
    const firstOffset = cubic ? 3 : 0;
    const first = new THREE.Vector3().fromArray(track.values, firstOffset);
    if (!hasHorizontalTravel(track, toActor, first, cubic)) continue;

    // KeyframeTrack.clone preserves the interpolant factory. A cubic key is
    // [in tangent, position, out tangent]. Only positions have a first-key offset.
    copy ??= clip.clone();
    const values = copy.tracks[index]!.values;
    const toParent = toActor.clone().invert();
    const delta = new THREE.Vector3();
    for (let i = 0; i < values.length; i += 3) {
      if (i === firstOffset) continue;
      const position = !cubic || i % 9 === 3;
      delta.fromArray(values, i);
      if (position) delta.sub(first);
      delta.applyMatrix3(toActor);
      delta.set(0, delta.y, 0).applyMatrix3(toParent);
      if (position) delta.add(first);
      delta.toArray(values, i);
    }
  }
  return copy ?? clip;
}
