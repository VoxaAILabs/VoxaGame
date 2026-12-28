import * as T from "three/webgpu";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { positionLocal, positionWorld } from "three/tsl";
import { clip } from "./sea";
import type { Drive } from "./physics";
const V = T.Vector3;
export function underbody(scene: T.Scene, chassis: T.Object3D, grit: T.Texture) {
  const cast = 0x454442,
    graphite = 0x262829,
    steel = 0x98928a,
    black = 0x151817;
  const parts: T.BufferGeometry[] = [];
  function add(g: T.BufferGeometry, c: number, x: number, y: number, z: number) {
    const p = g.index ? g.toNonIndexed() : g;
    p.translate(x, y, z);
    const rgb = new T.Color(c);
    const a = new T.BufferAttribute(new Float32Array(p.attributes.position.count * 3), 3);
    for (let i = 0; i < a.count; i++) a.setXYZ(i, rgb.r, rgb.g, rgb.b);
    p.setAttribute("color", a);
    parts.push(p);
  }
  function box(x: number, y: number, z: number, w: number, h: number, d: number, c: number, angle = 0) {
    add(new T.BoxGeometry(w, h, d).rotateX(angle), c, x, y, z);
  }
  function bake(parent: T.Object3D) {
    const mesh = new T.Mesh(
      mergeGeometries(parts),
      new T.MeshStandardNodeMaterial({
        vertexColors: true,
        metalness: 0.21,
        roughness: 0.83,
        metalnessMap: grit,
        side: T.FrontSide,
      }),
    );
    // Explicit node dependency refreshes model uniforms on every pass,
    // including the first draw after a manual replay jumps in world space.
    mesh.material.positionNode = positionLocal;
    mesh.material.maskNode = positionWorld.y.greaterThan(clip);
    mesh.userData.driveline = true;
    parts.length = 0;
    mesh.castShadow = mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }
  // Pressed floor, gearbox cradle, fuel cell and ribbed bash plates.
  box(0, 0.704, 0, 1.067, 0.137, 4.16, graphite);
  for (const z of [-0.93, -0.38, 0.45, 1.84]) box(0, 0.52, z, 1.29, 0.115, 0.11, cast);
  box(0.28, 0.491, 0.47, 0.56, 0.274, 1.13, graphite);
  for (const z of [0.18, 0.79]) box(0.28, 0.35, z, 0.569, 0.038, 0.088, steel);
  box(-0.05, 0.479, -0.29, 0.624, 0.307, 0.97, cast);

  box(0, 0.324, -0.59, 0.91, 0.047, 0.69, cast);
  for (const z of [-0.59]) {
    const a = z < -1 ? 0.353 : 0;
    for (const x of [-0.31, -0.155, 0, 0.155, 0.31]) box(x, 0.288, z, 0.044, 0.028, 0.52, graphite, a);
    for (const x of [-0.38, 0.38])
      for (const u of [-0.23, 0.23])
        add(new T.CylinderGeometry(0.026, 0.024, 0.028, 6), steel, x, 0.291 - u * Math.sin(a), z + u);
  }
  for (const side of [-1, 1]) {
    box(side * 0.506, 0.54, 0, 0.086, 0.152, 3.55, graphite);
    for (const z of [-1.32, 1.32]) {
      // Closed return flange, inboard back plate, boxed ends and lower frame lips.
      // Leave only the tyre sweep and moving hub unobstructed.
      const profile = new T.Shape();
      const arc = (r: number, i: number) => [
        Math.cos((i * Math.PI) / 40) * r,
        Math.sin((i * Math.PI) / 40) * r,
      ];
      // The leading quarter must clear the trail. Shorten both radii of
      // the closed return at the same station and omit its old box cap.
      const start = z < 0 ? 5 : 0;
      const a = arc(0.558, start);
      profile.moveTo(a[0], a[1]);
      for (let i = start + 1; i <= 40; i++) {
        const [u, v] = arc(0.558, i);
        profile.lineTo(u, v);
      }
      profile.lineTo(-0.508, 0);
      for (let i = 39; i >= start; i--) {
        const [u, v] = arc(0.508, i);
        profile.lineTo(u, v);
      }
      profile.closePath();
      const shell = new T.ExtrudeGeometry(profile, { depth: 0.367, bevelEnabled: false })
        .translate(0, 0, -0.1835)
        .rotateY(Math.PI / 2);
      add(shell, black, side * 0.868, 0.434, z);
      const back = new T.Shape();
      back.moveTo(z < 0 ? 0.23 : 0.549, -0.133);
      if (z < 0) back.lineTo(0.484, 0.222);
      for (let i = start; i <= 40; i++) {
        const [u, v] = arc(0.549, i);
        back.lineTo(u, v);
      }
      back.lineTo(-0.549, -0.133);
      back.closePath();
      add(
        new T.ExtrudeGeometry(back, { depth: 0.058, bevelEnabled: false })
          .translate(0, 0, -0.029)
          .rotateY(Math.PI / 2),
        graphite,
        side * 0.548,
        0.434,
        z,
      );
      const cut = z < 0 ? 0.275 : 0;
      box(side * 0.488, 0.553, z + cut * 0.5, 0.114, 0.497, 1.08 - cut, graphite);
      box(side * 0.486, 0.345, z + cut * 0.5, 0.118, 0.077, 1.064 - cut, black);
      for (const angle of [-0.85, -0.58, 0.58, 0.85]) {
        const radius = 0.497;
        box(
          side * 0.804,
          0.434 + Math.cos(angle) * radius,
          z + Math.sin(angle) * radius,
          0.249,
          0.021,
          0.044,
          cast,
          angle,
        );
      }
      for (const end of [-1, 1]) {
        if (z < 0 && end < 0) continue;
        box(side * 0.858, 0.424, z + end * 0.527, 0.347, 0.26, 0.064, black);
        box(side * 0.781, 0.342, z + end * 0.498, 0.286, 0.055, 0.152, graphite);
        box(side * 0.741, 0.36, z + end * 0.425, 0.124, 0.068, 0.165, cast);
      }
    }
  }
  // Continuous passenger floor, clear of both shock towers.
  box(0, 0.641, 0, 1.618, 0.156, 1.504, graphite);
  for (const z of [-1.32, 1.32]) {
    add(new T.CylinderGeometry(0.021, 0.021, 1.082, 32).rotateZ(Math.PI / 2), 0x212728, 0, 0.467, z - 0.269);
  }
  const darken = parts.length;
  const path = new T.CatmullRomCurve3(
    [
      [-0.34, 0.58, -1.83],
      [-0.41, 0.409, -0.61],
      [-0.48, 0.399, 0.67],
      [-0.49, 0.674, 1.31],
      [-0.52, 0.485, 1.91],
      [-0.74, 0.394, 2.18],
    ].map((a) => new V(...a)),
  );
  add(new T.TubeGeometry(path, 52, 0.044, 12, false), 0x1c1917, 0, 0, 0);
  const end = path.getPoint(1),
    direction = path.getTangent(1);
  for (const [rad, delta, c] of [
    [0.044, 0.0, 0x302820],
    [0.039, 0.003, 0x0e0f0e],
  ]) {
    const rim = new T.CylinderGeometry(rad, rad, 0.009, 20);
    rim.applyQuaternion(new T.Quaternion().setFromUnitVectors(new V(0, 1, 0), direction));
    const pt = end.clone().addScaledVector(direction, delta);
    add(rim, c, pt.x, pt.y, pt.z);
  }
  add(new T.CylinderGeometry(0.127, 0.127, 0.813, 16).rotateX(1.57), 0x241e1b, -0.451, 0.421, 0.11);
  for (const z of [-0.29, 0.5])
    add(new T.CylinderGeometry(0.131, 0.131, 0.035, 16).rotateX(1.57), 0x332e29, -0.45, 0.42, z);
  // Heat-blued exhaust, narrow rolled seams and oxidised retainer bands.
  for (const z of [-0.266, -0.176, 0.39, 0.483]) {
    add(new T.TorusGeometry(0.127, 0.0045, 6, 22), 0x432e22, -0.451, 0.421, z);
  }
  for (const part of parts.slice(darken)) {
    const a = part.attributes.position,
      b = part.attributes.color;
    for (let i = 0; i < a.count; i++) {
      const stain =
        0.57 +
        0.19 * Math.sin(28 * a.getZ(i) + 17 * a.getX(i)) +
        0.22 * Math.cos(82 * a.getY(i) + 48 * a.getZ(i));
      b.setXYZ(i, b.getX(i) * (stain + 0.19), b.getY(i) * stain, b.getZ(i) * stain);
    }
  }
  bake(chassis);
  const axles = [-1, 1].map((side) => {
    add(new T.CylinderGeometry(0.083, 0.083, 1.81, 64).rotateZ(1.571), graphite, 0, 0, 0);
    // Stepped cast housing with a machined perimeter and cooling ribs.
    const profile = [
      [0, -0.15],
      [0.102, -0.15],
      [0.151, -0.118],
      [0.187, -0.062],
      [0.197, 0.055],
      [0.202, 0.091],
      [0.207, 0.123],
      [0.188, 0.136],
      [0, 0.136],
    ];
    add(
      new T.LatheGeometry(
        profile.map(([x, y]) => new T.Vector2(x, y)),
        96,
      )
        .rotateX((side * Math.PI) / 2)
        .scale(1.09, 1, 1),
      graphite,
      0,
      0,
      0,
    );
    if (side > 0) for (const x of [-0.087, -0.044, 0, 0.044, 0.087])
      box(x, 0, side * 0.208, 0.017, 0.219 - Math.abs(x) * 0.54, 0.022, cast);
    add(new T.CylinderGeometry(0.197, 0.208, 0.084, 96).rotateX(1.571), graphite, 0, 0, side * 0.164);

    for (const x of [-0.68, -0.48, 0.48, 0.68])
      add(new T.CylinderGeometry(0.099, 0.099, 0.092, 64).rotateZ(1.571), cast, x, 0, 0);
    // Half-shaft bellows, boot clips and the face of the diff guard.
    for (const s of [-1, 1]) {
      for (let i = 0; i < 7; i++)
        add(
          new T.CylinderGeometry(0.095 + i * 0.002, 0.105 + i * 0.002, 0.017, 28).rotateZ(Math.PI / 2),
          i === 0 || i === 6 ? steel : black,
          s * (0.607 + i * 0.019),
          0,
          0,
        );
      const end = new T.CylinderGeometry(0.063, 0.063, 0.153, 28);
      if(side>0) add(end, cast, s * 0.144, -0.063, side * 0.159);
    }
    if (side < 0) {
      // Revolve a smooth crown tangent to the outer gasket flange.
      const crown = (r: number) => 0.211 + 0.064 * Math.max(0, 1 - (r / 0.161) ** 2) ** 2;
      const profile = Array.from({length:81},(_,i) => {
        const r = 0.161 * i / 80;
        return new T.Vector2(r, crown(r));
      });
      for (let j=0;j<=24;j++) {
        const t=j*Math.PI/48;
        profile.push(new T.Vector2(0.193+0.022*Math.sin(t),0.189+0.022*Math.cos(t)));
      }
      profile.push(new T.Vector2(0.215,0.157),new T.Vector2(0.186,0.133),new T.Vector2(0,0.133));
      const dome = new T.LatheGeometry(profile.reverse(),320).rotateX(-Math.PI/2);
      const vertices = dome.attributes.position, normals = dome.attributes.normal;
      const height = (x:number,y:number) => {
        let h = crown(Math.hypot(x,y));
        for (const cx of [-0.082,-0.041,0,0.041,0.082]) {
          const d = ((x-cx)/0.016)**2 + (y/(0.119-4*cx*cx))**6;
          if (d<1) h+=0.0105*(1-d)**2;
        }
        return h;
      };
      const eps=0.00003;
      for(let j=0;j<vertices.count;j++) {
        const x=vertices.getX(j),y=vertices.getY(j);
        if(vertices.getZ(j)>-0.209 || Math.hypot(x,y)>0.162)continue;
        vertices.setZ(j,-height(x,y));
        const n = new V(height(x-eps,y)-height(x+eps,y),height(x,y-eps)-height(x,y+eps),-2*eps).normalize();
        normals.setXYZ(j,n.x,n.y,n.z);
      }
      add(dome,0x717578,0,0,0);
      for(let i=0;i<12;i++){
        const t=(i+0.5)*Math.PI/6,x=0.179*Math.cos(t),y=0.179*Math.sin(t);
        add(new T.CylinderGeometry(0.016,0.016,0.006,40).rotateX(Math.PI/2),graphite,x,y,-0.213);
        add(new T.CylinderGeometry(0.0105,0.0118,0.013,6).rotateX(Math.PI/2),0x777878,x,y,-0.221);
      }
    } else {
    const shield = new T.LatheGeometry(
      [
        [0.001, 0.251],
        [0.038, 0.251],
        [0.068, 0.2506],
        [0.081, 0.25],
        [0.094, 0.247],
        [0.112, 0.24],
        [0.129, 0.232],
        [0.156, 0.212],
        [0.196, 0.211],
        [0.202, 0.209],
        [0.208, 0.204],
        [0.213, 0.193],
        [0.215, 0.184],
        [0.215, 0.162],
        [0.19, 0.14],
        [0.001, 0.14],
      ].map(([r, d]) => new T.Vector2(r, d)),
      112,
    ).rotateX((side * Math.PI) / 2);
    add(shield, 0x444848, 0, 0, 0);
    for (let i = 0; i < 12; i++) {
      const t = ((i + 0.5) * Math.PI) / 6;
      const x = 0.176 * Math.cos(t),
        y = 0.176 * Math.sin(t);
      add(new T.CylinderGeometry(0.019, 0.019, 0.006, 20).rotateX(Math.PI / 2), graphite, x, y, side * 0.213);
      add(new T.CylinderGeometry(0.013, 0.013, 0.016, 6).rotateX(Math.PI / 2), steel, x, y, side * 0.22);
    }
    for (const x of [-0.061, 0, 0.061])
      box(x, -0.012, side * 0.25, 0.011, 0.167 - 0.6 * Math.abs(x), 0.018, 0x605d55);
    add(
      new T.CylinderGeometry(0.017, 0.017, 0.014, 6).rotateX(Math.PI / 2),
      steel,
      0.095,
      0.014,
      side * 0.25,
    );
    }
    for (const s of [-1, 1]) {
      box(s * 0.653, -0.047, 0.093, 0.063, 0.058, 0.215, cast);
      add(
        new T.CylinderGeometry(0.053, 0.053, 0.086, 32).rotateZ(Math.PI / 2),
        graphite,
        s * 0.65,
        -0.04,
        0.189,
      );
      add(new T.CylinderGeometry(0.024, 0.024, 0.098, 6).rotateZ(Math.PI / 2), steel, s * 0.65, -0.04, 0.189);
    }
    const axle = bake(scene);
    add(new T.CylinderGeometry(0.059, 0.059, 1, 12), 0x665f51, 0, 0, 0);
    for (const y of [-0.39, 0.39]) add(new T.CylinderGeometry(0.084, 0.084, 0.122, 16), steel, 0, y, 0);
    const drive = bake(scene);
    return (d: Drive, i: number) => {
      const left = d.wheels[i].center,
        right = d.wheels[i + 1].center;
      axle.position.lerpVectors(left, right, 0.5);
      const x = right.clone().sub(left).normalize(),
        z = x
          .clone()
          .cross(new V(0, 1, 0).applyQuaternion(d.car.q))
          .normalize();
      axle.quaternion.setFromRotationMatrix(new T.Matrix4().makeBasis(x, z.clone().cross(x), z));
      const pt = new V(0, -0.18, 0).applyQuaternion(d.car.q).add(d.car.p);
      drive.position.lerpVectors(pt, axle.position, 0.5);
      drive.scale.y = pt.distanceTo(axle.position);
      drive.quaternion.setFromUnitVectors(new V(0, 1, 0), pt.sub(axle.position).normalize());
      drive.rotateY(d.wheels[i].spin * 3.59);
    };
  });
  return (d: Drive) => axles.forEach((a, i) => a(d, i * 2));
}

export function bodyProfile(chassis: T.Object3D) {
  // The GLB uses ground level for Y=0. Use exactly the same offset as chassis.pose().
  const skin = new Map<string, T.Vector3>(),
    cells = new Map<string, T.Vector3>();
  const inv = chassis.matrixWorld.clone().invert();
  chassis.traverse((obj) => {
    if (!(obj instanceof T.Mesh)) return;
    // The driver is internal and articulated. Only sample rigid exterior panels.
    for (let n: T.Object3D | null = obj; n && n !== chassis; n = n.parent)
      if (/^(Explorer|Helm|Upper[LR]|Lower[LR])$/.test(n.name)) return;
    const a = obj.geometry.attributes.position;
    const transform = inv.clone().multiply(obj.matrixWorld);
    const seen = new Set<string>();
    const keep = (p: T.Vector3) => {
      if (p.y < 0.74) return;
      const key = [p.x, p.y, p.z].map((x) => Math.round(x * 1000)).join("/");
      if (seen.has(key)) return;
      seen.add(key);
      p.y -= 0.58;
      const bin = [p.x, p.y, p.z].map((x) => Math.floor(x * 22)).join("/");
      if ((skin.get(bin)?.lengthSq() ?? 0) < p.lengthSq()) skin.set(bin, p);
      const bucket = Math.floor(p.x * 5) + ":" + Math.floor(p.z * 5);
      if ((cells.get(bucket)?.y ?? -99) < p.y) cells.set(bucket, p);
    };
    for (let i = 0; i < a.count; i++) keep(new V().fromBufferAttribute(a, i).applyMatrix4(transform));
    // Long triangles on the box lid, rails, hood and glass need face samples as well.
    const ix = obj.geometry.index;
    const read = (i: number) => new V().fromBufferAttribute(a, ix ? ix.getX(i) : i).applyMatrix4(transform);
    for (let i = 0; i < (ix ? ix.count : a.count); i += 3) {
      const p = read(i),
        q = read(i + 1),
        r = read(i + 2);
      if (Math.max(p.y, q.y, r.y) < 0.95) continue;
      const n = Math.min(12, Math.ceil(Math.max(p.distanceTo(q), p.distanceTo(r), q.distanceTo(r)) / 0.105));
      if (n <= 1) continue;
      q.sub(p);
      r.sub(p);
      for (let j = 0; j <= n; j++)
        for (let k = 0; k <= n - j; k++)
          keep(
            p
              .clone()
              .addScaledVector(q, j / n)
              .addScaledVector(r, k / n),
          );
    }
  });
  return { samples: [...skin.values()], contacts: [...cells.values()] };
}
