import * as T from "three";
import type { buildSkiff } from "./boat.ts";
import { DECK_PILE, RIDER_STOPS, riderScale } from "./stack.ts";
import { clamp, type Run } from "./state.ts";

export type LoadRider = () => Promise<{ scene: T.Group }>;
export type RiderMaps = Record<"honey" | "bristle" | "shade", string>;
type Skiff = ReturnType<typeof buildSkiff>;

async function wardrobe(load: LoadRider, maps?: RiderMaps) {
  const loader = new T.TextureLoader();
  const texture = (name: keyof RiderMaps) => loader.loadAsync(maps?.[name] ?? "./assets/models/" + name + ".webp");
  const [{ scene }, map, normalMap, packed] = await Promise.all([
    load(),
    texture("honey"),
    texture("bristle"),
    texture("shade"),
  ]);
  for (const image of [map, normalMap, packed]) {
    image.flipY = false;
    image.anisotropy = 4;
  }
  map.colorSpace = T.SRGBColorSpace;
  const skin = (roughness: number, metalness = 0) =>
    new T.MeshStandardMaterial({ vertexColors: true, roughness, metalness, side: T.DoubleSide });
  const fur = (details: T.MeshStandardMaterialParameters = {}) => {
    const mat = new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, side: T.DoubleSide, ...details });
    mat.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <normal_fragment_begin>", "#include <normal_fragment_begin>\nnormal *= faceDirection;")
        .replace(
          "#include <opaque_fragment>",
          `
          float rim = pow(1.-clamp(dot(normal,normalize(vViewPosition)),0.,1.),3.);
          outgoingLight += rim * vec3(.235,.105,.043) * smoothstep(-.68,.62,normal.y);
          #include <opaque_fragment>`,
        );
    };
    return mat;
  };
  const yarn = new Uint8Array(96 * 96 * 4);
  for (let i = 0; i < 96 * 96; i++) {
    const x = i % 96,
      y = Math.floor(i / 96);
    yarn.set([128 + 53 * Math.sin(((x + y) * Math.PI) / 3), 128 + 61 * Math.sin(((y - x) * Math.PI) / 4), 239, 255], 4 * i);
  }
  const weave = new T.DataTexture(yarn, 96, 96);
  weave.wrapS = weave.wrapT = T.RepeatWrapping;
  weave.repeat.set(9, 2);
  weave.generateMipmaps = true;
  weave.minFilter = T.LinearMipmapLinearFilter;
  weave.magFilter = T.LinearFilter;
  weave.needsUpdate = true;
  const cloth = (roughness: number) =>
    new T.MeshStandardMaterial({
      vertexColors: true,
      side: T.DoubleSide,
      normalMap: weave,
      normalScale: new T.Vector2(0.35, 0.35),
      roughness,
    });
  const finishes: Record<string, T.Material> = {
    Face: fur({ map, normalMap, normalScale: new T.Vector2(0.56, 0.56), aoMap: packed, roughnessMap: packed }),
    Wool: fur({ map, normalMap, normalScale: new T.Vector2(0.31, 0.31), roughnessMap: packed }),
    Hair: fur({ roughness: 1 }),
    Hide: skin(0.71),
    Knit: cloth(0.87),
    Glass: skin(0.19, 0.12),
    Spark: new T.MeshBasicMaterial({ vertexColors: true }),
    Twill: cloth(0.75),
    Brass: skin(0.32, 0.48),
  };
  const pieces = new Map<string, T.Mesh>();
  scene.traverse((obj) => {
    if (!(obj instanceof T.Mesh)) return;
    pieces.set(obj.name, obj);
  });
  return { scene, pieces, finishes };
}
type Kit = Awaited<ReturnType<typeof wardrobe>>;

function dress(kit: Kit, id: number, software: boolean) {
  const captain = id < 0,
    rider = RIDER_STOPS[id];
  const body = new T.Group(),
    head = new T.Group();
  const eyes: T.Mesh[] = [],
    ears: T.Mesh[] = [];
  head.position.set(0, 0.635, -0.045);
  body.add(head);
  if (!kit.pieces.has("Pelt") || !kit.pieces.has("Mitt")) {
    // A remixed model slot can contain an independent GLB with no named joints.
    const replacement = kit.scene.clone();
    const bounds = new T.Box3().setFromObject(replacement);
    const size = bounds.getSize(new T.Vector3());
    const scale = 0.98 / Math.max(0.001, size.x, size.y, size.z);
    replacement.scale.multiplyScalar(scale);
    replacement.position.copy(bounds.getCenter(new T.Vector3())).setY(bounds.min.y).multiplyScalar(-scale);
    body.add(replacement);
  } else
    for (const [name, source] of kit.pieces) {
      if (name === "Mitt" || (name === "Dispatch" && captain) || (!captain && ["Crown", "Badge"].includes(name))) continue;
      const finish = (source.material as T.Material).name;
      if (finish === "Hair" && (software || !captain)) continue;
      const mesh = source.clone();
      mesh.material = kit.finishes[finish]!;
      if (finish === "Knit" || (rider && ["Face", "Wool", "Hide"].includes(finish))) {
        mesh.material = mesh.material.clone();
        mesh.material.onBeforeCompile = kit.finishes[finish]!.onBeforeCompile;
        (mesh.material as T.MeshStandardMaterial).color.set(finish === "Knit" ? (rider?.tint ?? "#bd3421") : rider!.coat);
      }
      mesh.castShadow = finish !== "Hair" && finish !== "Spark";
      mesh.receiveShadow = true;
      if (["Coat", "Hocks", "Kerchief", "Dispatch", "Pile"].includes(name)) body.add(mesh);
      else {
        mesh.position.sub(head.position);
        head.add(mesh);
        if (name.startsWith("Ear")) {
          // The captain folds each ear beneath the band. Passengers keep
          // the full upright shell and the same independent twitch pivot.
          if (captain) {
            const side = Math.sign(mesh.position.x);
            mesh.position.x += side * 0.031;
            mesh.position.y -= 0.123;
            mesh.rotation.set(0, -side * 0.46, 0, "YXZ");
            mesh.scale.y = 0.72;
          }
          ears.push(mesh);
        }
        if (name === "Crown" || name === "Badge") mesh.position.y += 0.009;
        if (finish === "Glass" || finish === "Spark") eyes.push(mesh);
      }
    }
  function animate(seconds: number, run: Run, stacked = false) {
    const phase = seconds * (1.35 + 0.037 * id) + id * 2.41;
    const blink = 1 - 0.93 * Math.pow(Math.max(0, Math.cos(phase)), 145);
    for (const eye of eyes) eye.scale.y = blink;
    ears.forEach((ear, i) => {
      ear.rotation.x = 0.41 * Math.pow(Math.max(0, Math.sin(phase * 1.73 + i)), 52);
    });
    if (captain) {
      head.rotation.set(
        0.075 + 0.045 * Math.sin(run.stroke) * run.pull,
        0.16 * (run.phase === "menu" ? 1 : run.helm) + 0.071 * Math.sin(seconds * 1.46),
        0.043 * Math.sin(seconds * 1.72),
      );
    } else head.rotation.y = (stacked ? 0.052 : 0.17) * Math.sin(phase);
  }
  return { body, animate };
}

// Sweep a tapered sleeve from a moving shoulder to the heel of the palm.
// The hand itself inherits the oar transform directly, including at the rail.
function bindArm(skiff: Skiff, oar: Skiff["oars"][number], kit: Kit) {
  const hand = kit.pieces.get("Mitt")?.clone();
  if (!hand) return () => {};
  hand.material = kit.finishes.Hide!;
  hand.castShadow = hand.receiveShadow = true;
  oar.grip.add(hand);
  const bands = 14,
    sides = 20,
    stride = sides + 1,
    uv: number[] = [],
    indices: number[] = [],
    colors: number[] = [];
  const pos = new T.BufferAttribute(new Float32Array((bands + 1) * stride * 3), 3).setUsage(T.DynamicDrawUsage);
  const g = new T.BufferGeometry();
  for (let i = 0; i <= bands; i++) {
    const t = i / bands;
    const c = new T.Color("#be763d").lerp(new T.Color("#934929"), t ** 3);
    for (let j = 0; j <= sides; j++) {
      // Run the coat grain from shoulder to wrist. Split the UV seam on
      // the inside so each ring wraps without stretching its final face.
      uv.push(0.27 + 0.46 * t, 0.05 + 0.9 * (j / sides));
      colors.push(c.r, c.g, c.b);
      const a = i * stride + j;
      if (i && j) indices.push(a - stride - 1, a - stride, a - 1, a - stride, a, a - 1);
    }
  }
  const normals = new T.BufferAttribute(new Float32Array(pos.array.length), 3).setUsage(T.DynamicDrawUsage);
  g.setAttribute("position", pos);
  g.setAttribute("normal", normals);
  g.setAttribute("uv", new T.Float32BufferAttribute(uv, 2));
  g.setAttribute("color", new T.Float32BufferAttribute(colors, 3));
  g.setIndex(indices);
  const arm = new T.Mesh(g, kit.finishes.Wool);
  arm.name = "Foreleg";
  arm.frustumCulled = false;
  arm.castShadow = arm.receiveShadow = true;
  skiff.deck.add(arm);
  const curve = new T.QuadraticBezierCurve3();
  const centre = new T.Vector3(),
    axis = new T.Vector3(),
    cross = new T.Vector3(),
    up = new T.Vector3(0, 1, 0),
    dir = new T.Vector3(),
    radial = new T.Vector3(),
    chest = new T.Vector3(),
    shoulder = new T.Vector3();
  return () => {
    const { side, grip, group } = oar;
    chest.set(0, 0.296, 0.059).applyMatrix4(skiff.pilot.matrix);
    curve.v0.set(-side * 0.244, 0.273, -0.087).applyMatrix4(skiff.pilot.matrix);
    curve.v2.set(0, 0.033, -0.047).add(grip.position).applyMatrix4(group.matrix);
    curve.v1.lerpVectors(curve.v0, curve.v2, 0.47);
    curve.v1.x += side * 0.174;
    curve.v1.y -= 0.115;
    for (let i = 0; i <= bands; i++) {
      const t = i / bands;
      curve.getPoint(t, centre);
      curve.getTangent(t, dir);
      axis.crossVectors(up, dir).normalize();
      cross.crossVectors(dir, axis);
      const root = 1 - T.MathUtils.smoothstep(t, 0.04, 0.41);
      const radius = 0.115 - 0.049 * t + 0.017 * Math.sin(t * Math.PI);
      for (let j = 0; j <= sides; j++) {
        const a = (2 * Math.PI * j) / sides + (side > 0 ? Math.PI : 0);
        radial.copy(axis).multiplyScalar(Math.cos(a)).addScaledVector(cross, Math.sin(a));
        const k = i * stride + j;
        const x = centre.x + radius * radial.x;
        const y = centre.y + radius * radial.y;
        const z = centre.z + radius * radial.z;
        pos.setXYZ(k, x, y, z);
        // Round the root into the chest and share normals across the seam.
        shoulder.set(x, y, z).sub(chest).normalize();
        radial.lerp(shoulder, root).normalize();
        normals.setXYZ(k, radial.x, radial.y, radial.z);
      }
    }
    pos.needsUpdate = true;
    normals.needsUpdate = true;
  };
}

export function createCapys(scene: T.Scene, skiff: Skiff, software: boolean, load: LoadRider, maps?: RiderMaps) {
  const riders: ReturnType<typeof dress>[] = [];
  let driver: ReturnType<typeof dress> | undefined;
  let arms: Array<() => void> = [];
  const ready = wardrobe(load, maps).then((kit) => {
    driver = dress(kit, -1, software);
    skiff.pilot.add(driver.body);
    arms = skiff.oars.map((oar) => bindArm(skiff, oar, kit));
    RIDER_STOPS.forEach((rider, id) => {
      const actor = dress(kit, id, software);
      actor.body.name = rider.name;
      scene.add(actor.body);
      riders.push(actor);
    });
  });
  return {
    ready,
    update(run: Run, seconds: number) {
      driver?.animate(seconds, run);
      skiff.pilot.updateMatrix();
      for (const update of arms) update();
      riders.forEach(({ body, animate }, id) => {
        const r = run.pile.riders[id]!;
        const mounted = r.mode === "stacked";
        animate(seconds, run, mounted);
        const parent = mounted ? skiff.deck : scene;
        if (body.parent !== parent) parent.add(body);
        const scale = riderScale(id);
        body.scale.set(scale * (1 + r.pressure * 0.06), scale * (1 - r.pressure * 0.11), scale);
        if (mounted) return;
        const bob = r.mode === "waiting" || r.mode === "swimming" ? 0.027 * Math.sin(seconds * 2.64 + id * 1.12) : 0;
        body.position.set(r.x, r.y + bob, r.z);
        body.rotation.set(r.pitch, r.turn, r.roll, "ZXY");
      });
      // Constrain compressed contact surfaces in stack order. An unbounded
      // spring displacement still controls the risk meter and ejection.
      let y = DECK_PILE.y;
      for (const id of run.pile.order) {
        const actor = riders[id];
        if (!actor) break;
        const { body } = actor,
          r = run.pile.riders[id]!;
        const roll = clamp(r.roll * 0.54, -0.14, 0.14);
        const pitch = clamp(r.pitch * 0.42, -0.095, 0.095);
        body.position.set(0.16 * Math.tanh(r.x * 2.3), y, DECK_PILE.z + 0.09 * Math.tanh((r.z - DECK_PILE.z) * 2));
        body.rotation.set(pitch, Math.PI + (id % 2 ? 0.06 : 0.29), roll, "ZXY");
        y += body.scale.y * 0.958 * Math.cos(roll) * Math.cos(pitch);
      }
    },
  };
}
