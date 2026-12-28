import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { Ocean, sun } from "./sea";
import { daylight } from "./weather";
const N = TSL as Record<string, any>;
const { texture, vec3, vec4, vec2, normalize, screenUV, mix, smoothstep } = N;

// Add a narrow dielectric lobe over the broad microflake BRDF. Re-use the
// animated panel transforms and only shade fragments matching the solid pass.
export function lacquer(ocean: Ocean, world: T.Scene, sky: T.Texture) {
  const film = ocean.cinema;

  const sources: [T.Mesh, T.Mesh][] = [];
  const m = new T.MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
  const pos = N.positionLocal;
  const normal = N.normalWorldGeometry;
  const hood = smoothstep(0.68, 1.15, pos.z.negate())
    .mul(smoothstep(0.57, 0.87, normal.y))
    .mul(smoothstep(1.346, 1.484, pos.y).oneMinus());
  const view = normalize(N.cameraPosition.sub(N.positionWorld));
  const bead = smoothstep(0.25, 0.35, pos.x.abs()).mul(smoothstep(0.49, 0.41, pos.x.abs()));
  const facet = vec3(
    pos.x.mul(0.085).add(pos.x.sign().mul(bead).mul(0.079)),
    0,
    pos.z.add(1.411).mul(0.179).sub(0.021),
  );
  const slope = N.modelWorldMatrix.mul(vec4(facet, 0)).xyz;
  const crown = normalize(
    N.modelWorldMatrix.mul(vec4(pos.x.mul(0.054), 1, pos.z.add(1.152).mul(0.091), 0)).xyz,
  );
  const curved = mix(normal, crown, hood.mul(smoothstep(1.15, 1.231, pos.y)).mul(0.24));
  // A shallow rolled waistline catches the horizon rather than a flat
  // reflection across the entire height of the doors.
  const waist = normal.y
    .abs()
    .oneMinus()
    .mul(smoothstep(0.7, 0.91, pos.x.abs()));
  const bend = pos.y
    .sub(0.98)
    .mul(9.4)
    .sin()
    .mul(0.099)
    .add(pos.y.sub(0.87).mul(0.234))
    .add(pos.z.mul(4.5).sin().mul(0.022));
  const nw = normalize(curved.add(slope.mul(hood)).add(vec3(0, bend.mul(waist), 0)));
  const ray = N.reflect(view.negate(), nw);
  const st = N.getScreenPosition(N.cameraViewMatrix.mul(vec4(ray, 0)).xyz, N.cameraProjectionMatrix);
  const edge = st.sub(0.5).abs();
  const front = N.cameraViewMatrix.mul(vec4(ray, 0)).z.negate();
  const eligible = smoothstep(0.384, 0.496, edge.x.max(edge.y))
    .oneMinus()
    .mul(smoothstep(0.28, 0.54, front));
  const far = texture(ocean.bottom.texture, st).rgb.min(3.1);
  // Only a view above the silhouette sees the bright cloud vault.
  // Inside the screen, retain the reflected basalt or beach from the depth trace.
  const vault = daylight(sky, ray, sun).min(6.0);
  const contrast = vault.mul(vault.max(0.005).mul(3).pow(0.44)).min(6);
  const ridge = smoothstep(-0.014, 0.065, ray.y);
  let blocked = N.float(0);
  for (const t of [2.45, 4.3, 6.8, 9.8, 13.5, 18, 24, 32, 44, 59]) {
    const probe = N.positionWorld.add(ray.mul(t));
    const uv = probe.xz
      .div(vec2(140, 180))
      .mul(1200 / 1201)
      .add(0.5);
    const delta = texture(ocean.pool.force, uv).level(0).r.sub(probe.y);
    const land = smoothstep(0.5, 0.494, uv.sub(0.5).abs().x.max(uv.sub(0.5).abs().y));
    blocked = blocked.max(smoothstep(-0.009 * t, 0.013 * t, delta).mul(land));
  }
  const skyLight = mix(vec3(0.004, 0.007, 0.009), contrast, ridge.mul(blocked.oneMinus()));
  const horizon = ray.y.sub(0.053).abs().mul(-32).exp().mul(0.48);
  const silver = vec3(0.32, 0.435, 0.51).mul(horizon);
  const hit = film ? film.trace(N.positionView, ray, hood.mul(0.926).oneMinus().mul(0.87)) : vec4(0);
  const alpha = N.dot(nw, view).abs().clamp(0, 1).oneMinus().pow(4.6).mul(0.91).add(0.044);
  const opaque = N.perspectiveDepthToViewZ(
    texture(ocean.bottom.depthTexture, screenUV).r,
    N.cameraNear,
    N.cameraFar,
  );
  m.maskNode = opaque.sub(N.positionView.z).abs().lessThan(opaque.abs().mul(0.00089).add(0.003));
  // A grazing side panel cannot sample a stable reflected horizon from
  // the opaque screen. Fade to the same sky probe as confidence decreases.
  const confidence = smoothstep(0.17, 0.64, N.dot(nw, view).abs()).max(hood);
  const refl = mix(
    mix(skyLight.add(silver.mul(blocked.mul(-0.63).add(1))), far, eligible.mul(confidence).mul(0.56)),
    hit.rgb,
    hit.a.mul(confidence),
  );
  const rim = N.dot(ray, vec3(...sun.toArray()))
    .max(0)
    .pow(170);
  m.colorNode = refl.mul(vec3(0.74, 0.972, 0.882)).add(vec3(1.64, 1.22, 0.62).mul(rim));
  const doorEnd = pos.z.add(0.5805).abs().min(pos.z.sub(0.491).abs()).min(pos.z.sub(1.19).abs());
  const shutLine = N.smoothstep(0.0038, 0.0076, doorEnd)
    .oneMinus()
    .mul(N.smoothstep(0.87, 0.9, pos.x.abs()))
    .mul(N.smoothstep(1.288, 1.319, pos.y).oneMinus());
  m.opacityNode = alpha
    .mul(0.706)
    .add(hood.mul(0.037))
    .add(waist.mul(0.181))
    .min(0.524)
    .mul(shutLine.oneMinus())
    .mul(smoothstep(0.54, 1.03, pos.y));
  // Curved 4 mm polycarbonate. Trace the inner ray into the actual
  // projector image and keep the wire guards in front via resolved depth.
  // Read from the scene render target instead of a cached viewport copy:
  // the latter can retain the previous framebuffer extent after a DPR change.
  const lens = new T.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, depthTest: false });
  lens.positionNode = N.positionLocal;
  const refracted = N.refract(view.negate(), normal, 1 / 1.51);
  const cosine = N.dot(normal, view).abs().clamp(0, 1);
  const path = N.float(0.004).div(N.dot(normal, refracted).abs().max(0.66));
  const endpoint = N.positionView.add(N.cameraViewMatrix.mul(vec4(refracted.mul(path), 0)).xyz);
  const sample = N.getScreenPosition(endpoint, N.cameraProjectionMatrix).clamp(0.001, 0.999);
  const light = texture(ocean.bottom.texture, sample).rgb;
  const reflected = daylight(sky, N.reflect(view.negate(), normal), sun).min(5);
  const auxiliary = smoothstep(0.86, 0.77, pos.y);
  const fresnel = cosine.oneMinus().pow(5).mul(0.869).add(0.067).add(auxiliary.mul(0.063));
  lens.colorNode = mix(light.mul(vec3(0.966, 0.987, 0.994)), reflected, fresnel);
  lens.opacityNode = N.float(1);
  lens.maskNode = opaque.lessThan(N.positionView.z.add(0.00035)).and(N.positionWorld.y.greaterThan(0.015));
  world.traverse((o) => {
    if (o instanceof T.Mesh && o.userData.optic) {
      const cover = new T.Mesh(o.geometry, lens);
      cover.matrixAutoUpdate = false;
      cover.renderOrder = 2;
      cover.name = "Headlamp · refractive cover";
      sources.push([o, cover]);
      ocean.scene.add(cover);
    }
    if (o instanceof T.Mesh && o.userData.coat) {
      const panel = new T.Mesh(o.geometry, m);
      panel.matrixAutoUpdate = false;
      panel.name = "Clearcoat · reflected scene";
      panel.renderOrder = 1;
      sources.push([o, panel]);
      ocean.scene.add(panel);
    }
  });
  ocean.panels = () => {
    for (const [body, panel] of sources) panel.matrix.copy(body.matrixWorld);
  };
}
