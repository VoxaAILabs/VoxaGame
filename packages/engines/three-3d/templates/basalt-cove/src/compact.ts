import type { CoastResources } from "./resources";
import * as T from "three/webgpu";
import * as DSL from "three/tsl";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { clamp, swell, type Drive, type Terrain } from "./physics";
import { driver } from "./driver";
import { clock, sun } from "./sea";
import { daylight } from "./weather";
import { unpack } from "./coast";

const V = T.Vector3;
const N = DSL as Record<string, any>;

export function softwareRasterizer(renderer: T.WebGPURenderer) {
  const gl = renderer.domElement.getContext("webgl2") as WebGL2RenderingContext | null;
  const ext = gl?.getExtension("WEBGL_debug_renderer_info");
  return !!(gl && ext && /swiftshader|llvmpipe|softpipe|software rasterizer|microsoft basic render/i.test(
    gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
  ));
}

// Reconstruct the original full-resolution collision grid from the base shelf
// and the baked changes from the detailed rock scans. Only the draw mesh uses LOD.
async function road() {
  const shelf = await unpack("shelf.bin", true);
  const raw = new Int16Array(shelf), mask = new Uint8Array(shelf);
  const n = 1201;
  const height = new Float32Array(n * n);
  const bits = new Uint32Array(height.buffer);
  const changes = new Uint32Array(await unpack("drive-delta", true));
  if (changes.length !== height.length || shelf.byteLength !== 6 * height.length) throw Error("Incomplete shelf");
  const facies = new Float32Array(4 * height.length);
  for (let i = 0; i < height.length; i++) {
    height[i] = raw[i * 2] / 1000;
    bits[i] ^= changes[i];
    facies[i * 4 + 1] = mask[i * 4 + 3] / 255;
    facies[i * 4 + 3] = mask[4 * height.length + i * 2 + 1] / 255;
  }
  const terrainY: Terrain = (x, z) => {
    const i = clamp((x + 70) * (1200 / 140), 0, n - 1.001);
    const j = clamp((z + 90) * (1200 / 180), 0, n - 1.001);
    const k = (i | 0) + (j | 0) * n, fx = i % 1, fz = j % 1;
    return fx + fz < 1
      ? height[k] * (1 - fx - fz) + height[k + 1] * fx + height[k + n] * fz
      : height[k + n + 1] * (fx + fz - 1) + height[k + n] * (1 - fx) + height[k + 1] * (1 - fz);
  };
  return { terrainY, raw, facies };
}

async function texture(file: string, scale: number, color = true) {
  const r = await fetch("./assets/" + file + ".jpg");
  if (!r.ok) throw Error(file);
  const image = await createImageBitmap(await r.blob(), {
    resizeWidth: 512, resizeHeight: 512, colorSpaceConversion: "none",
  });
  const t = new T.Texture(image);
  t.wrapS = t.wrapT = T.RepeatWrapping;
  t.repeat.setScalar(scale);
  t.colorSpace = color ? T.SRGBColorSpace : T.NoColorSpace;
  t.needsUpdate = true;
  t.addEventListener("dispose", () => image.close());
  return t;
}

type Layout = {
  anchors: number[][]; hull: number[][]; contacts: number[][]; samples: number[][];
  scans: [string, ...number[]][]; marks: number[];
};

export async function compactCoast(resources: CoastResources) {
  const { terrainY, raw, facies } = await road();
  const layout: Layout = JSON.parse(new TextDecoder().decode(await unpack("drive-geometry", true)));
  const vectors = (rows: number[][]) => rows.map(p => new V().fromArray(p));
  const anchors = vectors(layout.anchors);
  const profile = { samples: vectors(layout.samples), contacts: vectors(layout.contacts) };
  const hull = vectors(layout.hull);
  const loader = new GLTFLoader();
  const load = async (name: string) => (await loader.parseAsync(await unpack(name + "-lod.glb", true), "./assets/")).scene;
  const car = await load("atlas");
  const cliffs = await load("headlands");
  const cliff = await load("coastal_cliff_02");
  const sky = await new T.TextureLoader().loadAsync("./assets/sky-lod.jpg");
  sky.flipY = false;
  sky.wrapS = T.RepeatWrapping;
  sky.colorSpace = T.SRGBColorSpace;
  const maps = {
    sky,
    road: await texture("rock", 1),
    rock: await texture("bedding", 1),
    sandP: await texture("sandP", 1, false),
    water: await texture("surf", 1, false),
  };
  Object.assign(resources.maps, maps);
  const { world } = resources;
  world.backgroundNode = daylight(sky, N.positionWorldDirection, sun).mul(1.65);
  world.fog = new T.FogExp2(0x7a8f9e, 0.0036);
  const key = new T.DirectionalLight(0xffc284, 5.2);
  key.position.copy(sun).multiplyScalar(50);
  world.add(key, new T.HemisphereLight(0xb1d1ef, 0x797067, 1.35));

  const ground = new T.PlaneGeometry(140, 180, 240, 240).rotateX(-Math.PI / 2);
  const pos = ground.attributes.position;
  const colors = new T.BufferAttribute(new Float32Array(pos.count * 3), 3);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i), y = terrainY(x, z);
    // Keep ledges on the scan surfaces instead of stretching the collision envelope up vertical walls.
    const base = raw[2 * ((i % 241) * 5 + Math.floor(i / 241) * 5 * 1201)] / 1000;
    pos.setY(i, y - Math.max(0, y - base - 0.27) * 0.9);
    const dry = clamp((y + 0.15) * 1.9);
    let visibility = 1;
    for (const distance of [0.85, 2.1, 4.5, 8, 16, 26]) {
      const obstruction = terrainY(x + sun.x * distance, z + sun.z * distance) - y - sun.y * distance;
      visibility = Math.min(visibility, 1 - 0.48 * clamp(obstruction / 0.45));
    }
    colors.setXYZ(i, (0.11 + 0.18 * dry) * visibility, (0.19 + 0.21 * dry) * visibility,
      (0.26 + 0.34 * dry) * visibility);
  }
  ground.computeVertexNormals();
  ground.setAttribute("color", colors);
  const p = N.positionWorld;
  function stoneColor(map: T.Texture, scale: number) {
    const uv = p.mul(scale), normal = N.normalWorldGeometry;
    const weight = normal.mul(normal);
    return N.texture(map, uv.zy).rgb.mul(weight.x)
      .add(N.texture(map, uv.xz).rgb.mul(weight.y))
      .add(N.texture(map, uv.xy).rgb.mul(weight.z));
  }
  const roadMat = new T.MeshLambertNodeMaterial();
  const centre = N.uniform(new T.Vector3()), heading = N.uniform(new T.Vector2());
  const relative = p.xz.sub(centre.xz);
  const contact = N.vec2(N.dot(relative, heading), N.dot(relative, N.vec2(heading.y, heading.x.negate())))
    .div(N.vec2(2.9, 1.51)).length();
  const shade = N.mix(0.19, 1, N.smoothstep(0.46, 1.09, contact));
  roadMat.colorNode = stoneColor(maps.road, 0.49).mul(N.attribute("color", "vec3")).mul(shade);
  world.add(new T.Mesh(ground, roadMat));

  const rockMat = new T.MeshLambertNodeMaterial();
  rockMat.colorNode = stoneColor(maps.rock, 0.19).mul(N.vec3(0.32, 0.39, 0.54));
  for (const [name, ...matrix] of layout.scans) {
    const base = (cliffs.getObjectByName(name) ?? cliff.getObjectByName(name)) as T.Mesh;
    const geo = base.geometry;
    if (!geo.attributes.normal) geo.computeVertexNormals();
    const rock = new T.Mesh(geo, rockMat);
    rock.matrixAutoUpdate = false;
    rock.matrix.fromArray(matrix);
    world.add(rock);
  }
  const stoneShape = ((await loader.loadAsync("./assets/boulder_01.glb")).scene.children[0] as T.Mesh).geometry.center();
  const stone = new T.Mesh(stoneShape, rockMat);
  stone.scale.set(0.35, 0.391, 0.321);
  world.add(stone);
  const chip = ((await loader.loadAsync("./assets/chip.glb")).scene.children[0] as T.Mesh).geometry.center();
  const waymarks = new T.InstancedMesh(chip, rockMat, layout.marks.length / 16);
  waymarks.instanceMatrix.array.set(layout.marks);
  world.add(waymarks);
  for (const a of anchors) {
    const rock = new T.Mesh(chip, rockMat);
    rock.position.copy(a);
    rock.position.y -= 0.44;
    rock.scale.set(1.04, 1.97, 0.79);
    world.add(rock);
  }
  // Keep the surveyed mountain silhouette with one sample every ten cells.
  const dem = new Int16Array(await unpack("westfjords.bin", true), 0, 1121 * 1121);
  const ridge = new T.PlaneGeometry(14280, 14280, 112, 112).rotateX(-Math.PI / 2);
  for (let i = 0; i < ridge.attributes.position.count; i++) {
    const h = dem[(i % 113) * 10 + Math.floor(i / 113) * 10 * 1121] / 64;
    ridge.attributes.position.setY(i, h > 0 ? h : -80);
  }
  ridge.computeVertexNormals();
  const distant = new T.MeshLambertNodeMaterial({ fog: false });
  distant.colorNode = N.mix(N.vec3(0.09, 0.127, 0.165), N.vec3(0.44, 0.5, 0.59), N.smoothstep(134, 310, p.y));
  world.add(new T.Mesh(ridge, distant));

  // Detail the continuous swell with the same two advected surf layers as the coast.
  const water = new T.PlaneGeometry(240, 240, 96, 96).rotateX(-Math.PI / 2);
  // Space the outer rings out to the horizon while retaining the shallow-water cells.
  const spread = (v: number) => v + Math.sign(v) * 0.93 * Math.max(0, Math.abs(v) - 102) ** 3;
  const grid = water.attributes.position;
  for (let i = 0; i < grid.count; i++) grid.setXYZ(i, spread(grid.getX(i)), 0, spread(grid.getZ(i)));
  const surface = new T.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, fog: false });
  const waveUV = p.xz.add(p.zx.mul(0.26));
  const waveA = N.texture(maps.water, waveUV.mul(0.061).add(clock.mul(0.015))).rg.sub(0.5);
  const waveB = N.texture(maps.water, p.zx.mul(0.183).sub(clock.mul(0.034))).rg.sub(0.5);
  const slope = waveA.add(waveB.mul(0.51));
  const normal = N.normalize(N.vec3(slope.x.mul(0.47), 1, slope.y.mul(0.47)));
  const ray = N.normalize(p.sub(N.cameraPosition));
  const mirror = N.reflect(ray, normal);
  const fresnel = N.dot(ray.negate(), normal).clamp(0, 1).oneMinus().pow(4);
  const seaColor = N.vec3(0.013, 0.077, 0.093).mul(slope.x.mul(0.82).add(0.76));
  const glint = N.dot(mirror, N.vec3(...sun.toArray())).clamp(0, 1).pow(180);
  surface.colorNode = N.mix(seaColor, daylight(sky, mirror, sun), fresnel.mul(0.81).add(0.12))
    .add(N.vec3(1.9, 1.33, 0.79).mul(glint));
  surface.opacityNode = N.mix(fresnel.mul(0.31).add(0.67), 1, N.smoothstep(40, 92, p.xz.length()));
  world.add(new T.Mesh(water, surface));
  const chassis = car.getObjectByName("Chassis")!;
  const steerDriver = driver(chassis);
  car.traverse(o => {
    if (!(o instanceof T.Mesh)) return;
    const src = o.material;
    const mat = new T.MeshPhongMaterial({
      color: src.color, vertexColors: !!o.geometry.attributes.color,
      shininess: 5 + (1 - src.roughness) * 65, specular: 0x383e42,
    });
    if (/^Field$|^Sage$/.test(src.name)) mat.color.setHex(0x385644);
    if (/^Glass$|^Tint$/.test(src.name)) {
      mat.transparent = true;
      mat.opacity = 0.6;
      mat.color.setHex(0x314854);
    }
    if (src.name === "LED" || src.name === "Daylight") mat.emissive.setHex(0xffecd0);
    o.material = mat;
  });
  world.add(chassis);
  const wheels = Array.from({length: 4}, () => car.getObjectByName("Wheel")!.clone());
  world.add(...wheels);
  const calipers = wheels.map(() => car.getObjectByName("Caliper")!.clone());
  world.add(...calipers);
  function pose(d: Drive, time: number) {
    const { p, q } = d.car;
    chassis.position.copy(p).add(new V(0, -0.58, 0).applyQuaternion(q));
    chassis.quaternion.copy(q);
    steerDriver(d.steering);
    centre.value.copy(p);
    const forward = new V(0, 0, -1).applyQuaternion(q);
    heading.value.set(forward.x, forward.z).normalize();
    d.wheels.forEach((w, i) => {
      const wheel = wheels[i];
      wheel.position.copy(w.center);
      wheel.quaternion.copy(q);
      if (i < 2) wheel.rotateY(d.steering);
      calipers[i].position.copy(w.center);
      calipers[i].quaternion.copy(wheel.quaternion);
      calipers[i].scale.x = Math.sign(w.x);
      wheel.rotateX(w.spin);
      wheel.scale.x = Math.sign(w.x);
    });
    stone.visible = !!d.stone;
    if (d.stone) {
      stone.position.copy(d.stone.p);
      stone.quaternion.copy(d.stone.q);
    }

    const a = water.attributes.position;
    for (let i = 0; i < a.count; i++) {
      const x = a.getX(i), z = a.getZ(i);
      if (Math.abs(x) > 120 || Math.abs(z) > 120) continue;
      const r = Math.hypot(x - p.x, z - p.z);
      a.setY(i, swell(x, z, time) + Math.sin(r * 3 - time * 5) * d.depth * Math.exp(-r * 0.28));
    }
    a.needsUpdate = true;
  }
  return { world, maps, terrainY, hull, profile, pose, key, anchors, waymarks, facies };
}
