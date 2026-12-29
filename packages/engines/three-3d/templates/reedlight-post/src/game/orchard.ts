import * as T from "three";
import { SHORE, WATER_CENTER } from "./river.ts";
import { randomStream, smooth, type Pose } from "./state.ts";

// Build the margins as overlapping ridges, far beyond the playable boundary.
// The water and bed meet them below the mist instead of at a square edge.
export function orchard(scene: T.Scene, breeze: { value: number }) {
  const random = randomStream(8212);
  const hills = new T.InstancedMesh(new T.SphereGeometry(1, 32, 18), new T.MeshStandardMaterial({ roughness: 1 }), 64);
  const place = new T.Object3D();
  for (let i = 0; i < hills.count; i++) {
    const angle = i * 2.39996;
    const radius = 52 + random() * 14;
    place.position.set(Math.cos(angle) * radius, -2, Math.sin(angle) * radius + WATER_CENTER.z);
    place.scale.set(10 + random() * 4, 4 + random() * 4 + (radius - 52) * 0.39, 9 + random() * 4);
    place.updateMatrix();
    hills.setMatrixAt(i, place.matrix);
    hills.setColorAt(i, new T.Color("#387772").lerp(new T.Color("#98ae59"), random() * 0.84));
  }
  scene.add(hills);
  // A second, lower bank catches the reflections below the distant ridges.
  const forest = new T.InstancedMesh(new T.IcosahedronGeometry(1, 1), new T.MeshStandardMaterial({ roughness: 1 }), 720);
  for (let i = 0; i < forest.count; i++) {
    const a = i * 2.39996;
    const radius = 41 + random() * 7;
    const size = 0.87 + random() * 1.11;
    place.position.set(Math.cos(a) * radius, -0.48, Math.sin(a) * radius + WATER_CENTER.z);
    place.scale.set(size, 0.78 + size * (0.61 + random() * 0.72), size);
    place.rotation.set(0, a, 0);
    place.updateMatrix();
    forest.setMatrixAt(i, place.matrix);
    forest.setColorAt(i, new T.Color("#37735c").lerp(new T.Color("#aabd59"), random() * 0.85));
  }
  scene.add(forest);
  const leaf = new T.IcosahedronGeometry(1, 2);
  const p = leaf.getAttribute("position"),
    tint = new T.Color();
  const colours: number[] = [];
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i),
      y = p.getY(i),
      z = p.getZ(i);
    const noise = 0.55 * Math.sin(x * 8 + z * 4) * Math.cos(y * 9 - x * 4) + 0.45 * Math.cos(x * 12 - y * 4 + z * 5);
    const r = 1 + noise * 0.146;
    p.setXYZ(i, x * r, y * r, z * r);
    tint.set("#3b6046").lerp(new T.Color("#fff2b8"), smooth(-0.82, 0.89, y + noise * 0.56));
    colours.push(tint.r, tint.g, tint.b);
  }
  leaf.setAttribute("color", new T.Float32BufferAttribute(colours, 3));
  const leaves = new T.MeshStandardMaterial({ roughness: 0.97, vertexColors: true });
  leaves.onBeforeCompile = (shader) => {
    shader.uniforms.uBreeze = breeze;
    shader.vertexShader =
      "uniform float uBreeze;\n" +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        `
      #include <begin_vertex>
      transformed.x+=.043*sin(1.42*uBreeze+instanceMatrix[3].x*1.4+transformed.y);
    `,
      );
  };
  const sprays = document.createElement("canvas");
  sprays.width = sprays.height = 128;
  const ink = sprays.getContext("2d")!;
  for (let i = 0; i < 97; i++) {
    const a = i * 2.4,
      r = 10 + random() * 48;
    ink.fillStyle = ["#fffcbd", "#ceea9b", "#e4efa6", "#afce82"][i % 4]!;
    ink.beginPath();
    ink.ellipse(64 + Math.sin(a) * r, 64 + Math.cos(a) * r, 3 + random() * 4, 7 + random() * 5, a, 0, Math.PI * 2);
    ink.fill();
  }
  const sprayMap = new T.CanvasTexture(sprays);
  sprayMap.colorSpace = T.SRGBColorSpace;
  const spraysMaterial = new T.MeshStandardMaterial({ map: sprayMap, alphaTest: 0.44, roughness: 0.84, side: T.DoubleSide });
  const card = new T.PlaneGeometry(2, 2);
  const wood = new T.MeshStandardMaterial({ color: "#77523a", roughness: 0.92 });
  const bark = new T.CylinderGeometry(0.57, 1, 1, 9);
  const trees = SHORE.map((bank, index) => {
    const boughs = new T.InstancedMesh(bark, wood, 7);
    const crowns = new T.InstancedMesh(leaf, leaves, 54);
    const tips = new T.InstancedMesh(card, spraysMaterial, crowns.count);
    const tree = new T.Group();
    const height = 1.39 + random() * 0.87;
    tree.position.set(bank.x, bank.height - 0.18, bank.z);
    tree.add(boughs, crowns, tips);
    scene.add(tree);
    const dir = new T.Vector3(),
      up = new T.Vector3(0, 1, 0);
    const base = new T.Color(index % 3 === 1 ? "#b1c554" : "#70af55");
    for (let i = 0; i < 7; i++) {
      const a = i * 2.4 + index * 1.3;
      const len = i === 0 ? 0.19 : 0.77 + random() * 0.88;
      const x = Math.cos(a) * len,
        z = Math.sin(a) * len;
      const y = i === 0 ? height + 0.76 : height + 0.5 - random() * 0.97;
      const start = new T.Vector3(0, i === 0 ? -0.14 : 0.48 + random() * 0.49, 0);
      const end = new T.Vector3(x, y, z);
      dir.subVectors(end, start);
      place.position.lerpVectors(start, end, 0.5);
      place.scale.set(i === 0 ? 0.235 : 0.113, dir.length(), i === 0 ? 0.235 : 0.113);
      place.quaternion.setFromUnitVectors(up, dir.normalize());
      place.updateMatrix();
      boughs.setMatrixAt(i, place.matrix);
      for (let j = i; j < crowns.count; j += 7) {
        const theta = j * 1.882;
        const offset = j < 7 ? 0 : 0.51 + random() * 0.47;
        const size = j < 7 ? 1.026 : 0.27 + random() * 0.43;
        place.position.set(x + Math.cos(theta) * offset, y + random() * 0.61, z + Math.sin(theta) * offset);
        place.scale.set(size, size * (0.55 + random() * 0.42), size * 0.92);
        place.rotation.set(0, theta, 0.31 * Math.cos(theta));
        place.updateMatrix();
        crowns.setMatrixAt(j, place.matrix);
        crowns.setColorAt(
          j,
          base
            .clone()
            .lerp(new T.Color("#226857"), random() * 0.54)
            .multiplyScalar(0.82 + random() * 0.43),
        );
        place.rotation.set(-0.68, theta, 0.14 * Math.cos(theta));
        place.position.y += size * 0.39;
        place.scale.set(size * 1.24, size * 1.13, 1);
        place.updateMatrix();
        tips.setMatrixAt(j, place.matrix);
        tips.setColorAt(j, base.clone().lerp(new T.Color("#518942"), random() * 0.81));
      }
    }
    crowns.castShadow = crowns.receiveShadow = boughs.castShadow = true;
    return tree;
  });
  // Open a clear line of sight to the player along both chase angles.
  return (boat: Pose) => {
    for (const tree of trees) {
      const x = tree.position.x - boat.x,
        z = tree.position.z - boat.z;
      const edge = Math.min(Math.abs(x - z * 0.45), Math.abs(x - z * 0.16));
      const near = smooth(-1, 2, z) * (1 - smooth(5, 9, z)) * (1 - smooth(1, 4.7, edge));
      tree.scale.setScalar(1 - 0.81 * near);
    }
  };
}
