import * as T from "three";

import { rounded } from "./scenery.ts";
import { clamp, type Pose } from "./state.ts";
import { HULL_SECTIONS as SECTIONS, inWater } from "./river.ts";

function hullGeometry(inboard: boolean): T.BufferGeometry {
  const positions: number[] = [],
    colors: number[] = [],
    faces: number[] = [],
    uvs: number[] = [];
  const steps = 18;
  const keel = new T.Color("#24504e"),
    paint = new T.Color("#458178"),
    boot = new T.Color("#d7cfaa"),
    tint = new T.Color();
  SECTIONS.forEach(([z, b, h, keelY], row) => {
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      const angle = Math.PI * (t - 0.5);
      const low = keelY + (inboard ? 0.098 : 0);
      const x = Math.sin(angle) * (b - (inboard ? 0.031 : 0));
      const y = low + (h - low) * (1 - Math.cos(angle));
      positions.push(x, y, z);
      const edge = Math.abs(2 * t - 1);
      tint
        .copy(keel)
        .lerp(paint, Math.min(edge * 1.08, 1))
        .lerp(boot, edge ** 10 * 0.74);
      colors.push(tint.r, tint.g, tint.b);
      uvs.push(t, (z + 1.96) / 3.53);
      if (row && k) {
        const a = row * (steps + 1) + k,
          b = a - (steps + 1);
        faces.push(a, b - 1, a - 1, a, b, b - 1);
      }
    }
  });
  const g = new T.BufferGeometry();
  g.setIndex(faces);
  g.setAttribute("position", new T.Float32BufferAttribute(positions, 3));
  g.setAttribute("uv", new T.Float32BufferAttribute(uvs, 2));
  g.setAttribute("color", new T.Float32BufferAttribute(colors, 3));
  g.computeVertexNormals();
  return g;
}

function extMesh(
  parent: T.Object3D,
  g: T.BufferGeometry,
  material: T.Material,
  at: [number, number, number],
  scale: [number, number, number] = [1, 1, 1],
): T.Mesh {
  const p = new T.Mesh(g, material);
  p.position.set(...at);
  p.scale.set(...scale);
  p.castShadow = true;
  p.receiveShadow = true;
  parent.add(p);
  return p;
}

function tube(parent: T.Object3D, material: T.Material, points: T.Vector3[], radius: number, closed = false): T.Mesh {
  return extMesh(
    parent,
    new T.TubeGeometry(
      new T.CatmullRomCurve3(points, closed, "centripetal"),
      Math.max(12, points.length * 4),
      radius,
      7,
      closed,
    ),
    material,
    [0, 0, 0],
  );
}

export function buildSkiff(scene: T.Scene, timber: T.MeshStandardMaterial, rail: T.MeshStandardMaterial) {
  const root = new T.Group();
  root.name = "Reedlight skiff";
  const hull = new T.Group();
  root.add(hull);
  scene.add(root);
  const painted = new T.MeshPhysicalMaterial({
    color: "#f8fae4",
    vertexColors: true,
    roughness: 0.33,
    clearcoat: 0.64,
    clearcoatRoughness: 0.32,
    side: T.DoubleSide,
  });
  const inner = timber.clone();
  inner.side = T.DoubleSide;
  const rope = new T.MeshStandardMaterial({ color: "#e4ca9b", roughness: 0.94 });
  const brass = new T.MeshPhysicalMaterial({ color: "#b67c4c", metalness: 0.42, roughness: 0.36, clearcoat: 0.33 });
  const rim = new T.MeshPhysicalMaterial({ color: "#efe2be", roughness: 0.4, clearcoat: 0.45 });
  const keel = new T.MeshPhysicalMaterial({ color: "#4f7770", roughness: 0.41, clearcoat: 0.43 });
  extMesh(hull, hullGeometry(false), painted, [0, 0, 0]);
  extMesh(hull, hullGeometry(true), inner, [0, 0, 0]);
  const stern = new T.Shape();
  stern.moveTo(-0.5, 0.54);
  stern.lineTo(0.5, 0.54);
  stern.quadraticCurveTo(0.36, -0.27, 0, -0.267);
  stern.quadraticCurveTo(-0.36, -0.27, -0.5, 0.54);
  extMesh(
    hull,
    new T.ExtrudeGeometry(stern, { depth: 0.036, bevelThickness: 0.022, bevelSize: 0.019, bevelSegments: 2 }),
    rail,
    [0, 0, 1.53],
  );
  const boundary = SECTIONS.map(([z, beam, y]) => new T.Vector3(-beam, y, z));
  boundary.push(...[...SECTIONS].reverse().map(([z, beam, y]) => new T.Vector3(beam, y, z)));
  tube(hull, rim, boundary, 0.057, true);
  tube(
    hull,
    keel,
    boundary.map((p) =>
      p
        .clone()
        .multiply(new T.Vector3(0.972, 1, 1))
        .add(new T.Vector3(0, -0.102, 0)),
    ),
    0.034,
    true,
  );
  for (let i = -2; i <= 2; i++)
    rounded(hull, timber, [0.194, 0.064, 2.57 - Math.abs(i) * 0.33], [i * 0.201, -0.049, 0.109], 0.023);
  for (const z of [-0.691, 0.84, 1.26]) {
    rounded(hull, timber, [z === 1.26 ? 1.05 : 1.31, 0.116, z === 1.26 ? 0.26 : 0.51], [0, 0.284, z], 0.042);
    for (const x of [-0.47, 0.47]) extMesh(hull, new T.SphereGeometry(0.026, 8, 6), brass, [x, 0.351, z]);
  }
  for (const x of [-0.388, 0.388]) {
    rounded(hull, brass, [0.067, 0.31, 0.039], [x, 0.37, 1.593], 0.018);
    for (const y of [0.27, 0.459]) extMesh(hull, new T.SphereGeometry(0.021, 10, 8), rim, [x, y, 1.614]);
  }
  // Fitted leather mailbag on the aft thwart. Brass clasps and a folded flap.
  const bag = new T.Group();
  bag.position.set(-0.273, 0.342, 1.275);
  hull.add(bag);
  const hide = new T.MeshStandardMaterial({ color: "#8e4228", roughness: 0.64 });
  const flap = new T.MeshStandardMaterial({ color: "#bf6332", roughness: 0.58 });
  rounded(bag, hide, [0.364, 0.278, 0.182], [0, 0.139, 0], 0.052);
  rounded(bag, flap, [0.372, 0.154, 0.083], [0, 0.202, 0.072], 0.032);
  for (const x of [-0.108, 0.108]) {
    rounded(bag, hide, [0.041, 0.228, 0.036], [x, 0.163, 0.103], 0.013);
    rounded(bag, brass, [0.065, 0.042, 0.038], [x, 0.13, 0.116], 0.011);
  }
  tube(
    bag,
    hide,
    [-1, 0, 1].map((i) => new T.Vector3(i * 0.091, i ? 0.264 : 0.329, 0)),
    0.018,
  );
  const lantern = new T.Group();
  rounded(hull, rail, [0.71, 0.086, 0.25], [0, 0.505, -1.52], 0.04);
  lantern.position.set(0, 0.548, -1.52);
  hull.add(lantern);
  const lanternGlass = new T.MeshPhysicalMaterial({
    color: "#ffd897",
    emissive: "#fd9e3b",
    emissiveIntensity: 1.5,
    clearcoat: 0.64,
    roughness: 0.28,
  });
  rounded(lantern, brass, [0.25, 0.1, 0.25], [0, 0.048, 0], 0.04);
  rounded(lantern, lanternGlass, [0.193, 0.228, 0.193], [0, 0.205, 0], 0.032);
  rounded(lantern, brass, [0.25, 0.082, 0.25], [0, 0.333, 0], 0.037);
  for (const x of [-0.094, 0.094])
    for (const z of [-0.094, 0.094]) rounded(lantern, brass, [0.024, 0.227, 0.024], [x, 0.197, z], 0.007);
  extMesh(lantern, new T.TorusGeometry(0.076, 0.014, 5, 21), brass, [0, 0.408, 0]);
  const lamp = new T.PointLight("#ffab60", 0.4, 2.8, 2);
  lamp.position.set(0, 0.28, 0.02);
  lantern.add(lamp);
  for (let i = 0; i < 3; i++) {
    const coil = extMesh(
      hull,
      new T.TorusGeometry(0.129 - i * 0.006, 0.019, 7, 32),
      rope,
      [0.265, 0.361 + i * 0.035, 1.27],
      [1.21, 0.68, 1],
    );
    coil.rotation.x = -Math.PI / 2;
  }
  // Strakes follow the same elliptic sections as the dry-volume mask.
  for (const side of [-1, 1]) {
    for (const t of [0.67, 0.84]) {
      tube(
        hull,
        t === 0.67 ? keel : brass,
        SECTIONS.map(
          ([z, b, h, k]) =>
            new T.Vector3(side * (b * Math.sin((t * Math.PI) / 2) + 0.006), h - (h - k) * Math.cos((t * Math.PI) / 2), z),
        ),
        0.014,
      );
    }
  }
  const pilot = new T.Group();
  pilot.position.set(0, 0.342, -0.691);
  hull.add(pilot);
  const gripMaterial = new T.MeshStandardMaterial({ color: "#663522", roughness: 0.64 });
  const oars = [-1, 1].map((side) => {
    // The pin and the shaft share their centre. Only the blade feathers.
    const group = new T.Group();
    group.position.set(side * 0.767, 0.641, 0.064);
    hull.add(group);
    rounded(hull, brass, [0.146, 0.084, 0.238], [side * 0.751, 0.473, 0.064], 0.032);
    extMesh(hull, new T.CylinderGeometry(0.038, 0.064, 0.134, 16), brass, [side * 0.767, 0.533, 0.064]);
    extMesh(group, new T.TorusGeometry(0.066, 0.025, 10, 32), brass, [0, 0, 0]).rotation.y = Math.PI / 2;
    const rod = (mat: T.Material, from: number, to: number, r: number) => {
      const shaft = extMesh(group, new T.CylinderGeometry(r, r, to - from, 16), mat, [(side * (from + to)) / 2, 0, 0]);
      shaft.rotation.z = Math.PI / 2;
      return shaft;
    };
    const shaft = rod(timber, -0.29, 1.28, 0.043);
    rod(brass, -0.31, -0.268, 0.049);
    const handle = rod(gripMaterial, -0.523, -0.291, 0.037);
    for (const stop of [-0.527, -0.509, -0.311]) rod(brass, stop, stop + 0.009, 0.042);
    rod(gripMaterial, -0.083, 0.083, 0.049);
    const grip = new T.Group();
    grip.position.copy(handle.position);
    group.add(grip);
    const blade = new T.Group();
    group.add(blade);
    const shape = new T.Shape();
    shape.moveTo(1.08, 0.035);
    shape.bezierCurveTo(1.23, 0.041, 1.32, 0.145, 1.52, 0.147);
    shape.quadraticCurveTo(1.77, 0.174, 1.77, 0.087);
    shape.lineTo(1.77, -0.087);
    shape.quadraticCurveTo(1.77, -0.174, 1.52, -0.147);
    shape.bezierCurveTo(1.32, -0.145, 1.23, -0.041, 1.08, -0.035);
    const leaf = extMesh(
      blade,
      new T.ExtrudeGeometry(shape, { depth: 0.032, bevelThickness: 0.009, bevelSize: 0.009, bevelSegments: 3 }),
      timber,
      [0, 0, -0.016],
    );
    leaf.scale.x = side;
    for (const x of [1.553, 1.62])
      rounded(blade, x === 1.62 ? keel : rim, [x === 1.62 ? 0.081 : 0.024, 0.318, 0.056], [x * side, 0, 0], 0.01);
    const tip = new T.Object3D();
    tip.position.set(side * 1.7, -0.119, 0);
    blade.add(tip);
    return { side, group, blade, shaft, handle, grip, tip, world: new T.Vector3(), wasWet: false, lift: 0 };
  });

  return {
    root,
    deck: hull,
    pilot,
    oars,
    reset() {
      oars.forEach((oar) => {
        oar.wasWet = false;
        oar.lift = 0;
      });
    },
    animate(pose: Pose, seconds: number, dt: number) {
      const { stroke, pull, helm } = pose;
      const power = Math.max(Math.abs(pull), Math.abs(helm));
      root.position.set(pose.x, 0.066 + Math.sin(seconds * 1.84) * 0.026, pose.z);
      root.rotation.y = pose.yaw;
      hull.rotation.set(
        0.019 * Math.cos(seconds * 2.08) - pose.speed * 0.004 + 0.012 * power * Math.sin(stroke),
        0,
        Math.sin(seconds * 1.96) * 0.026 + pose.turn * 0.037,
      );
      pilot.rotation.set(-0.098 * pull * Math.cos(stroke), Math.PI, -0.065 * helm, "YXZ");
      for (const oar of oars) {
        const { side, group, blade, tip, world } = oar;
        const reach = clamp(pull - side * helm * 0.83, -1, 1);
        const effort = Math.abs(reach);
        const catchDepth = Math.tanh(3.8 * Math.sin(stroke));
        const sweep = 0.034 * Math.sin(seconds * 1.54) - 0.465 * reach * Math.cos(stroke);
        const dip = 0.235 + 0.034 * Math.sin(seconds * 1.75) + effort * (0.071 + 0.184 * catchDepth);
        group.rotation.set(0, -side * sweep, -side * dip, "YZX");
        blade.rotation.x = 0.69 * (1 - catchDepth * effort);
        tip.getWorldPosition(world);
        const nearRail = inWater(world.x, world.z) ? 0 : 1;
        oar.lift += (nearRail - oar.lift) * (1 - Math.exp(-16 * dt));
        group.rotation.z = side * (-dip * (1 - oar.lift) + 0.29 * oar.lift);
        tip.getWorldPosition(world);
      }
      lamp.intensity = 0.72 + Math.sin(seconds * 3.1) * 0.054;
    },
  };
}
