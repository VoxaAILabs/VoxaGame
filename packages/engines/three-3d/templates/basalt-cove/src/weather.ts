import type { CoastResources } from "./resources";
import * as T from "three/webgpu";
import * as DSL from "three/tsl";
const N = DSL as Record<string, any>;
const { texture, vec2, vec3, uniform } = N;

const advection = uniform(new T.Vector2());
let shadow: T.DataTexture | undefined;
let noise: T.DataTexture | undefined;
async function periodic(file: string, side: number, resources: CoastResources) {
  const response = await fetch("./assets/" + file, { signal: resources.signal });
  if (!response.ok) throw Error(file);
  const data = new Uint8Array(await response.arrayBuffer());
  resources.signal.throwIfAborted();
  if (data.length !== side * side) throw Error("Invalid field " + file);
  const t = new T.DataTexture(data, side, side, T.RedFormat);
  t.wrapS = t.wrapT = T.RepeatWrapping;
  t.minFilter = t.magFilter = T.NearestFilter;
  t.needsUpdate = true;
  t.name = file;
  return resources.own(t);
}
export async function prepareSky(resources: CoastResources) {
  const fields = await Promise.all([
    periodic("transmittance.bin", 1024, resources),
    periodic("blue-noise.bin", 128, resources),
  ]);
  resources.signal.throwIfAborted();
  [shadow, noise] = fields;
}
export function cloudLight(pos: any) {
  if (!shadow) return N.float(1);
  // Keep the terrain below the 16-sampler limit. Interpolate four unfiltered
  // texels with explicit wrap, including the last-to-first texel transition.
  const map = shadow;
  const cell = pos.xz.div(4600).add(0.5).add(advection).mul(1024).sub(0.5);
  const f = N.fract(cell);
  const tap = (x: number, y: number) =>
    N.textureLoad(map, N.ivec2(N.fract(cell.floor().add(vec2(x, y)).div(1024)).mul(1024))).r;
  const flux = N.mix(N.mix(tap(0, 0), tap(1, 0), f.x), N.mix(tap(0, 1), tap(1, 1), f.x), f.y);
  return flux.mul(0.705).add(0.428);
}
export function blueNoise() {
  return texture(noise!, N.screenCoordinate.xy.div(128)).level(0).r.sub(0.5);
}
export function updateDeck(t: number) {
  // Projected solar transmittance travels at 6.94 m/s. No sky texture updates.
  advection.value.set(t * -0.00146, t * 0.00038);
}
export function clearDeck() {
  shadow = noise = undefined;
}

// Rotate the sphere about two orthogonal axes. This changes neither the angular
// diameter of the sun nor the aspect of low clouds. Source peak is
// (5013,1942), top-down pixel indices at 8192 x 4096.
export function skydir(dir: any) {
  const az = 0.7037136864425378,
    tilt = 0.08091748656096757 - 0.27084;
  const radial = dir.x.mul(Math.cos(-0.63)).add(dir.z.mul(Math.sin(-0.63)));
  const cross = dir.z.mul(Math.cos(-0.63)).sub(dir.x.mul(Math.sin(-0.63)));
  const h = radial.mul(Math.cos(tilt)).sub(dir.y.mul(Math.sin(tilt)));
  const y = radial.mul(Math.sin(tilt)).add(dir.y.mul(Math.cos(tilt)));
  return vec3(
    h.mul(Math.cos(az)).sub(cross.mul(Math.sin(az))),
    y,
    h.mul(Math.sin(az)).add(cross.mul(Math.cos(az))),
  );
}
export function skyRadiance(sky: T.Texture, ray: any) {
  // Restore the common two-stop offset before any grading.
  return texture(sky, N.equirectUV(skydir(N.normalize(ray))))
    .level(0)
    .rgb.mul(4)
    .mul(0.274);
}
export function waterSky(skyProbe: T.Texture, ray: any, lod: any) {
  // Mip-filtered linear sky reflection with Y-luminance soft shoulder:
  // preserves natural Nordic sky hues without per-channel clipping into pink/peach camo blotches!
  const rgb = texture(skyProbe, N.equirectUV(skydir(N.normalize(ray))))
    .level(lod)
    .rgb.mul(4)
    .mul(0.274);
  const y = N.dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  const excess = y.sub(0.65).max(0);
  const yOut = y.min(0.65).add(excess.div(excess.div(1.25).add(1)));
  return rgb.mul(yOut.div(y.max(0.00001)));
}
// A common horizontal in-scatter radiance for sky, distant water and exposed shore.
export function seaAir(ray: any, sun: T.Vector3) {
  const mu = N.dot(N.normalize(vec3(ray.x, 0.0001, ray.z)), vec3(sun.x, 0, sun.z)).clamp(0, 1);
  return vec3(0.043, 0.065, 0.083).add(vec3(0.077, 0.055, 0.032).mul(mu.pow(6)));
}
export function daylight(sky: T.Texture, ray: any, sun: T.Vector3) {
  const look = skydir(N.normalize(ray));
  const toward = N.dot(ray, vec3(...sun.toArray())).clamp(0, 1);
  // The lower hemisphere of the capture is featureless. Bring in a measured
  // cloud bank by a second rigid rotation, keeping unit vertical angular scale.
  const q = N.normalize(ray);
  const alt = N.normalize(vec3(look.x, q.y.add(0.175), look.z));
  const bank = texture(sky, N.equirectUV(alt)).level(0).rgb.mul(1.096).min(2.35);
  const weight = N.smoothstep(0.004, 0.076, look.y).max(N.smoothstep(0.155, 0.275, q.y));
  const rgb = N.mix(bank, skyRadiance(sky, ray), weight);
  const warm = toward.pow(8);
  const y = N.dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  const hue = N.mix(rgb, vec3(y), 0.225).mul(N.mix(vec3(0.61, 0.818, 1.13), vec3(1.58, 1.085, 0.612), warm));
  const film = hue.mul(y.max(0.03).mul(3.12).pow(0.58)).div(y.mul(0.64).add(1));
  const cloud = film
    .add(rgb.mul(vec3(0.129, 0.117, 0.099)))
    .add(vec3(0.44, 0.261, 0.096).mul(toward.pow(600)));
  return N.mix(seaAir(q, sun), cloud, N.smoothstep(-0.002, 0.088, q.y));
}

export function screenPass(node: any, name: string) {
  const m = new T.NodeMaterial();
  m.fragmentNode = node;
  m.depthWrite = false;
  m.depthTest = false;
  m.name = name;
  return new T.QuadMesh(m);
}

// A single extinction integral for the entire coast. Integrate the
// exponential marine layer analytically along the sightline, including
// horizontal rays. Scattering replaces extinguished light once, after BRDF.
export function marineAir(surface: any, sun: T.Vector3) {
  const eye = N.cameraPosition;
  const offset = N.positionWorld.sub(eye);
  const range = offset.length().max(0.001);
  const h0 = eye.y.max(0).mul(0.0167);
  const h1 = N.positionWorld.y.max(0).mul(0.0167);
  const delta = h1.sub(h0).abs();
  const layer = h0
    .min(h1)
    .negate()
    .exp()
    .mul(
      N.select(
        delta.lessThan(0.001),
        delta.mul(-0.5).add(1),
        delta.negate().exp().oneMinus().div(delta.max(0.001)),
      ),
    );
  const depth = range.mul(layer.mul(0.000319).add(0.000097));
  const transmittance = depth.negate().exp();
  const forward = N.dot(offset.div(range), vec3(sun.x, sun.y, sun.z)).clamp(0, 1);
  const sky = N.mix(vec3(0.115, 0.185, 0.275), vec3(0.195, 0.275, 0.378), N.smoothstep(390, 3450, range));
  const glow = N.mix(sky, vec3(0.44, 0.37, 0.3), forward.pow(7));
  return N.mix(glow, surface, transmittance);
}
