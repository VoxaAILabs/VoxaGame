import * as T from "three/webgpu";
const V = T.Vector3;

// All pivots use the exported chassis coordinates. The rim, grips and gloves
// share a rigid shaft, so the grips never slide relative to the leather.
export function driver(chassis: T.Object3D) {
  const helm = chassis.getObjectByName("Helm")!;
  const spindle = new V(0, 0.32, 0.94741754).normalize();
  const up = new V(0, 1, 0);
  const arms = [-1, 1].map((sign) => {
    const side = sign < 0 ? "L" : "R";
    const upper = chassis.getObjectByName("Upper" + side)!;
    const lower = chassis.getObjectByName("Lower" + side)!;
    const shoulder = new V(-0.406 + sign * 0.177, 1.416, 0.087);
    const rest = new V(sign * 0.182, -0.01 * spindle.z, 0.01 * spindle.y).addScaledVector(spindle, 0.065);
    const pole = new V(sign * 0.29, -1, 0.16);
    const wrist = new V(), elbow = new V(), axis = new V(), reach = new V();
    function bone(obj: T.Object3D, start: T.Vector3, end: T.Vector3) {
      obj.position.copy(start);
      obj.scale.y = reach.subVectors(end, start).length();
      obj.quaternion.setFromUnitVectors(up, reach.normalize());
    }
    return () => {
      wrist.copy(rest).applyQuaternion(helm.quaternion).add(helm.position);
      const length = axis.subVectors(wrist, shoulder).length();
      axis.normalize();
      const along = (length * length + 0.224 ** 2 - 0.212 ** 2) / (2 * length);
      const drop = Math.sqrt(Math.max(0, 0.224 ** 2 - along * along));
      elbow.copy(pole).addScaledVector(axis, -pole.dot(axis)).normalize()
        .multiplyScalar(drop).add(shoulder).addScaledVector(axis, along);
      bone(upper, shoulder, elbow);
      bone(lower, elbow, wrist);
    };
  });
  return (steering: number) => {
    // Short lock keeps both hands below the driver's eyeline.
    const angle = steering * 1.65;
    chassis.userData.helm = angle;
    helm.quaternion.setFromAxisAngle(spindle, angle);
    for (const solve of arms) solve();
  };
}
