import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { type Ocean, type Pool, clock, sun, sunlight, surfaceForSpray } from "./sea";
import { skyRadiance } from "./weather";
const N = TSL as Record<string, any>;
const { positionWorld: p, normalize, vec3, vec2, dot, mix, smoothstep, texture } = N;
export const capacity = 12000;

// One closed dielectric ellipsoid per parcel. The long axis follows velocity
// in world space, including when the viewer looks along the jet.
export function parcels(
  ocean: Ocean,
  pool: Pool,
  sky: T.Texture,
  maps: Record<string, T.Texture>,
  fog: boolean,
) {
  const geometry = new T.IcosahedronGeometry(1, 1);
  const properties = new T.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
  properties.setUsage(T.DynamicDrawUsage);
  geometry.setAttribute("parcel", properties);
  const mat = new T.MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
  const traits = N.attribute("parcel", "vec4");
  // Water depth is a continuous extinction term below. The solid pass
  // independently occludes the body and terrain, including submerged tyres.
  mat.depthTest = false;
  if (!fog) {
    geometry.setAttribute("unit", geometry.attributes.position.clone());
    const local = N.attribute("unit", "vec3");
    const wave = local.y.mul(5.4).add(traits.z.mul(13.4));
    const bend = wave.sin().mul(traits.w.abs().mul(0.25).add(0.073));
    const taper = local.y.mul(-0.29).add(0.94).add(wave.mul(1.44).cos().mul(0.115));
    mat.positionNode = vec3(local.x.mul(taper).add(bend), local.y, local.z.mul(taper).sub(bend.mul(0.68)));
  }
  const view = normalize(N.cameraPosition.sub(p)),
    light = vec3(sun.x, sun.y, sun.z);
  const solid = N.perspectiveDepthToViewZ(
    texture(ocean.bottom.depthTexture, N.screenUV).r,
    N.cameraNear,
    N.cameraFar,
  );
  const depth = smoothstep(0, fog ? 0.24 : 0.016, N.positionView.z.sub(solid));
  const lit = sunlight(pool, p);
  const normal = normalize(N.normalWorldGeometry);
  const incidence = dot(normal, view).clamp(0, 1);
  const height = p.y.sub(surfaceForSpray(pool, p.xz));
  const immersion = smoothstep(fog ? -0.08 : -0.047, fog ? 0.162 : 0.041, height);
  const alpha = traits.x.mul(depth).mul(mix(immersion, 1, traits.y));

  const earth = vec3(0.097, 0.064, 0.039).mul(lit.mul(1.21).add(0.55));
  if (fog) {
    // Approximate the integrated column density through each microcloud.
    const mu = dot(view.negate(), light).clamp(-1, 1);
    const phase = N.float(1 - 0.62 * 0.62).div(
      N.float(1 + 0.62 * 0.62)
        .sub(mu.mul(1.24))
        .pow(1.5),
    );
    const radiance = vec3(0.185, 0.24, 0.31).add(
      vec3(0.41, 0.385, 0.341).mul(lit).mul(phase.min(6).mul(0.81).add(0.32)),
    );
    const uv = p.xz
      .add(p.y.mul(vec2(0.68, 1.24)))
      .mul(1.74)
      .sub(clock.mul(vec2(0.48, 0.23)));
    const noise = texture(maps.surf, uv).rg;
    const eddy = texture(maps.lace, uv.mul(1.87).add(noise.mul(0.29))).b;
    const density = smoothstep(0.14, 0.85, noise.r.mul(0.66).add(eddy.mul(0.58)))
      .mul(1.13)
      .add(0.22);
    mat.colorNode = mix(radiance, earth, traits.y);
    mat.opacityNode = alpha.mul(incidence.pow(2.35)).mul(density);
  } else {
    const reflected = N.reflect(view.negate(), normal);
    const refracted = N.refract(view.negate(), normal, 1 / 1.333);
    const spec = skyRadiance(sky, reflected).min(4.8);
    const through = skyRadiance(sky, normalize(vec3(refracted.x, refracted.y.abs(), refracted.z))).min(1.8);
    const distortion = N.cameraViewMatrix
      .mul(N.vec4(refracted.add(view), 0))
      .xy.mul(vec2(0.61, -1))
      .mul(traits.w.abs().mul(0.056).add(0.016))
      .div(N.positionView.z.abs().max(0.6));
    const refraction = texture(ocean.bottom.texture, N.screenUV.add(distortion).clamp(0.002, 0.998)).rgb.min(
      1.65,
    );
    const glass = refraction
      .mul(vec3(0.37, 0.55, 0.61))
      .add(through.mul(vec3(0.073, 0.134, 0.169)))
      .add(vec3(0.008, 0.034, 0.05));
    const glint = dot(reflected, light).max(0).pow(155).mul(lit).mul(9.1);
    const fresnel = incidence.oneMinus().pow(3.8).mul(0.924).add(0.076);
    const facets = traits.z.mul(1.3).add(0.4);
    const edgeLight = reflected.y.mul(4).abs().oneMinus().max(0).pow(2);
    const sparkle = spec
      .mul(facets)
      .mul(lit.mul(0.45).add(0.7))
      .add(vec3(0.38, 0.55, 0.69).mul(edgeLight).mul(0.62));
    const forward = dot(view.negate(), light).clamp(0, 1);
    const sheet = N.select(traits.w.lessThan(0), 1, 0);
    const scatter = sheet
      .mul(smoothstep(0.034, 0.49, height))
      .mul(forward.pow(6).mul(2.21).add(0.075))
      .mul(fresnel.mul(0.85).add(0.15));
    const drop = mix(glass, sparkle, fresnel)
      .add(vec3(1, 0.692, 0.314).mul(scatter).mul(facets))
      .add(vec3(1, 0.86, 0.73).mul(glint))
      .add(through.mul(0.16).mul(traits.z.pow(4)));
    // The fallback draws straight to the display, without Cinema's HDR
    // resolve. Integrate the highlights of subpixel drops before blending.
    const energy = dot(drop, vec3(0.2126, 0.7152, 0.0722));
    const resolved = pool.gpu ? drop : drop.div(energy.mul(2.46).add(1));
    const filament = glass
      .mul(0.59)
      .add(sparkle.mul(fresnel).mul(0.52))
      .add(vec3(1, 0.751, 0.489).mul(glint.mul(1.23).add(scatter.mul(facets).mul(1.5))));
    mat.colorNode = mix(mix(resolved, filament, sheet), earth, traits.y);
    mat.opacityNode = alpha.mul(incidence.mul(0.72).add(0.28)).mul(glint.add(0.8).min(1.6)).min(0.91);
  }
  const mesh = new T.InstancedMesh(geometry, mat, capacity);
  mesh.name = fog ? "Entrained mist" : "Ballistic liquid";
  mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
  mesh.frustumCulled = false;
  mesh.count = 0;
  mesh.renderOrder = fog ? 4 : 3;
  ocean.scene.add(mesh);
  return mesh;
}
