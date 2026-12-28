import { skyRadiance } from "./weather";
import * as T from "three/webgpu";
import * as DSL from "three/tsl";
import { clock, sun, axis, truckCenter, Ocean, stopSignal, hullWater } from "./sea";
const N = DSL as Record<string, any>;
const { positionWorld: p, vec2, vec3, smoothstep, mix, texture, screenUV } = N;

// Draw only flooded triangles against the resolved scene depth, then refract
// the *actual* bed image. One signed head field feeds the wheels and both banks.
export function inlandWater(
  ocean: Ocean,
  bed: T.BufferGeometry,
  sky: T.Texture,
  maps: Record<string, T.Texture>,
) {
  const g = new T.BufferGeometry(),
    positions: number[] = [],
    depth: number[] = [],
    indices: number[] = [];
  const used = new Map<number, number>(),
    s = 1201,
    f = bed.attributes.facies,
    a = bed.attributes.position;
  const mm = (i: number) => f.getY(i) * 0.51 - 0.064;
  const vertex = (i: number) => {
    const found = used.get(i);
    if (found !== undefined) return found;
    const d = mm(i);
    used.set(i, depth.length);
    positions.push(a.getX(i), a.getY(i) + d, a.getZ(i));
    return depth.push(d) - 1;
  };
  for (let k = 0; k < s * (s - 1); k++) {
    if (k % s === s - 1 || Math.max(mm(k), mm(k + 1), mm(k + s), mm(k + s + 1)) <= 0) continue;
    const i = vertex(k),
      j = vertex(k + 1),
      b = vertex(k + s),
      c = vertex(k + s + 1);
    indices.push(i, b, j, b, c, j);
  }
  g.setIndex(indices);
  g.setAttribute("position", new T.Float32BufferAttribute(positions, 3));
  g.setAttribute("column", new T.Float32BufferAttribute(depth, 1));
  g.computeVertexNormals();
  const mat = new T.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: T.DoubleSide });
  mat.forceSinglePass = true;
  mat.fog = false;
  const uv = p.xz;
  const head = N.attribute("column", "float");
  const drift = uv.sub(vec2(clock.mul(0.012), clock.mul(0.021)));
  const fine = texture(maps.surf, drift.mul(vec2(0.945, 1.74))).rg.sub(0.5);
  const eddies = texture(maps.surf, drift.mul(0.453).add(clock.mul(vec2(-0.043, 0.052)))).rg.sub(0.5);
  const off = uv.sub(truckCenter.xz),
    travel = N.dot(axis, off),
    cross = N.dot(vec2(axis.y, axis.x.negate()), off);
  const dist = vec2(travel.abs().sub(1.32), cross.abs().sub(0.895)).length();
  const wake = dist.mul(39).sub(clock.mul(14)).sin().mul(dist.mul(-2.26).exp()).mul(hullWater.w);
  const noise = fine.mul(0.22).add(eddies.mul(0.314)).mul(0.137).add(wake.mul(0.064));
  const normal = vec3(noise.x, 1, noise.y).normalize(),
    view = N.normalize(N.cameraPosition.sub(p));
  const look = N.reflect(view.negate(), normal);
  const rough = N.float(0.068);
  const skyColor = skyRadiance(sky, look).min(1.624);
  const gleam = N.dot(look, vec3(sun.x, sun.y, sun.z))
    .max(0)
    .pow(rough.mul(rough).reciprocal().mul(4));
  const tire = vec2(travel.abs().sub(1.32), cross.abs().sub(0.895)).div(vec2(0.54, 0.41)).length();
  const shade = tire
    .mul(tire)
    .negate()
    .exp()
    .max(travel.mul(travel).mul(0.226).add(cross.mul(cross).mul(0.864)).negate().exp());
  const ray = look.xz.div(look.y.max(0.123));
  const body = off.add(ray.mul(truckCenter.y.sub(p.y).max(0.12)));
  const u = N.dot(axis, body),
    v = N.dot(vec2(axis.y, axis.x.negate()), body);
  const occluded = smoothstep(0.74, 1.22, v.abs())
    .oneMinus()
    .mul(smoothstep(1.89, 2.56, u.abs()).oneMinus());
  const lamp = off.add(ray.mul(truckCenter.y.sub(p.y).add(0.482).max(0.19)));
  const lampUV = vec2(
    N.dot(axis, lamp).add(2.163),
    N.dot(vec2(axis.y, axis.x.negate()), lamp).abs().sub(0.775),
  );
  const localTail = vec2(travel.add(2.55), cross.abs().sub(0.792))
    .div(vec2(0.799, 0.371))
    .length()
    .pow(2)
    .negate()
    .exp();
  const glow = lampUV
    .div(vec2(0.68, 0.225))
    .length()
    .pow(2)
    .negate()
    .exp()
    .add(localTail.mul(0.044))
    .mul(stopSignal);
  const facing = N.dot(normal, view).abs().clamp(0, 1);
  const F = facing.oneMinus().pow(5).mul(0.98).add(0.02);
  const skyFlux = skyColor.mul(ocean.cinema ? 0.376 : 0.294).add(vec3(1.68, 1.016, 0.357).mul(gleam));
  let mirror = mix(skyFlux, vec3(0.012, 0.016, 0.018), occluded).mul(shade.mul(0.96).oneMinus());
  if (ocean.cinema) {
    const hit = ocean.cinema.trace(N.positionView, look, N.float(0.984));
    const reflection = N.getScreenPosition(
      N.cameraViewMatrix.mul(N.vec4(look, 0)).xyz,
      N.cameraProjectionMatrix,
    );
    const front = N.cameraViewMatrix.mul(N.vec4(look, 0)).z.negate();
    const edge = reflection.sub(0.5).abs();
    const screen = smoothstep(0.388, 0.496, edge.x.max(edge.y))
      .oneMinus()
      .mul(smoothstep(0.31, 0.55, front));
    const scene = texture(ocean.bottom.texture, reflection).rgb.min(2.74);
    const broad = mix(mirror.mul(1.32), scene, screen.mul(0.78));
    mirror = mix(broad, hit.rgb.mul(0.97), hit.a);
  }
  const waterZ = N.positionView.z;
  const zAt = (at: any) =>
    N.perspectiveDepthToViewZ(texture(ocean.bottom.depthTexture, at).r, N.cameraNear, N.cameraFar);
  const gap = waterZ.sub(zAt(screenUV));
  const offset = N.cameraViewMatrix.mul(N.vec4(noise.x, 0, noise.y, 0)).xy.mul(vec2(-0.5625, 1));
  const refracted = screenUV.add(offset.mul(head.max(0).min(0.194)).mul(0.319));
  const hit = smoothstep(0.003, 0.058, waterZ.sub(zAt(refracted)));
  const bottom = texture(ocean.bottom.texture, mix(screenUV, refracted, hit)).rgb;
  const transmission = bottom.mul(vec3(0.324, 0.253, 0.196));
  const edge = head.add(fine.r.mul(0.0023));
  const line = smoothstep(0, edge.fwidth().max(0.0067), edge);
  mat.colorNode = mix(transmission, mirror, ocean.cinema ? F.mul(1.29).add(0.047).min(0.79) : F)
    .add(vec3(0.179, 0.009, 0.004).mul(glow))
    .add(wake.abs().mul(0.023));
  mat.opacityNode = line.mul(smoothstep(0.0001, 0.0052, gap));
  mat.maskNode = gap.greaterThan(0.00005).and(head.greaterThan(0));
  const water = new T.Mesh(g, mat);
  water.name = "Wheel ruts | standing water";
  water.renderOrder = 2;
  ocean.scene.add(water);
}
