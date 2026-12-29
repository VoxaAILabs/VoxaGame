import { surveyGrid } from "./field";
import type { CoastResources } from "./resources";
import { cloudLight, daylight, seaAir } from "./weather";
import * as T from "three/webgpu";
import * as DSL from "three/tsl";
import { sun, clock, clip } from "./sea";
const N = DSL as Record<string, any>;
const { positionWorld: p, vec2, vec3, normalize, mix, smoothstep, texture } = N;

// Cartesian survey of Ísafjarðardjúp. Distances and heights use the same
// reduction. No mirrored, repeated or generated ridgelines. See PROVENANCE.json.
export async function seascape(resources: CoastResources, sky: T.Texture, dem: ArrayBuffer) {
  const { world, maps } = resources;
  const n = 1121,
    h = new Int16Array(dem, 0, n * n);
  if (dem.byteLength !== 4 * n * n) throw Error("Incomplete Westfjords DEM");
  const rock = new T.MeshBasicNodeMaterial();
  rock.fog = false;
  const normal = N.normalWorldGeometry;
  const sight = p.sub(N.cameraPosition);
  const ray = normalize(sight),
    d = sight.length();
  const k = vec3(...sun.toArray());
  const f = N.dot(ray, k).clamp(0, 1);
  // Thin irregular lava flows outcrop in benches on steep slopes. Sample the
  // original cliff survey and its tangent normals in three projections.
  const survey = N.attribute("shelter", "vec2");
  const w = normal.abs().pow(3);
  const W = w.div(N.dot(w, vec3(1)).max(0.0001));
  const bank = texture(maps.surf, p.xz.mul(0.00135).add(clock.mul(vec2(-0.00059, 0.00039)))).b;
  const grain = texture(maps.face, p.xz.mul(0.0029)).r;
  const bedding = p.y
    .add(p.x.mul(0.014))
    .sub(p.z.mul(0.021))
    .add(grain.mul(8.2))
    .add(p.z.mul(0.017).add(p.x.mul(0.012)).sin().mul(1.7));
  const u = vec3(p.x, bedding.mul(1.68), p.z).mul(0.0132);
  function tri(key: string) {
    const a = texture(maps[key], u.zy).rgb,
      b = texture(maps[key], u.xz).rgb,
      c = texture(maps[key], u.xy).rgb;
    return a.mul(W.x).add(b.mul(W.y)).add(c.mul(W.z));
  }
  const cliff = tri("bedding");
  const crack = tri("beddingN").xy.sub(0.5);
  const tangent = normalize(N.cross(normal, vec3(0.01, 0.998, 0.017)).add(vec3(0.002, 0, 0)));
  const across = normalize(N.cross(tangent, normal));
  const ledge = bedding.mul(0.594).add(bedding.mul(0.237).sin().mul(0.89)).add(cliff.g.mul(1.47));
  const step = N.sin(ledge);
  const steep = smoothstep(0.94, 0.49, normal.y);
  const relief = crack.y.mul(1.88).add(step.mul(0.39).mul(steep));
  const nrm = normalize(normal.add(tangent.mul(crack.x.mul(1.43))).add(across.mul(relief)));
  const beam = nrm.dot(k).max(0).mul(cloudLight(p)).mul(survey.x.mul(0.78).add(0.22));
  const lateral = N.dot(nrm, vec3(-0.29, 0.51, 0.81)).max(0);
  const face = cliff.r.mul(2.27).add(0.45).clamp(0.42, 1.61);
  const bands = smoothstep(-0.98, -0.63, step).mul(0.42).add(0.58);
  const gravel = texture(maps.face, vec2(p.x.add(p.z.mul(0.61)), p.y.mul(0.61)).mul(0.015)).r;
  const shelves = smoothstep(0.78, 0.98, nrm.y).mul(mix(0.7, 1.2, grain));
  const lava = mix(vec3(0.016, 0.019, 0.024), vec3(0.056, 0.051, 0.046), shelves)
    .mul(face)
    .mul(bands)
    .mul(survey.y.mul(-0.53).add(1.25));
  // Snow remains in lee-side hollows and on the crests. Break it up with
  // survey albedo and slope so the snow line never forms a continuous cap.
  // Vary deposition by watershed at two scales. Narrow snow veins follow
  // downhill creases and disappear at fractured, windward outcrops.
  const lee = texture(maps.surf, vec2(p.x.add(p.z.mul(0.57)), p.z.sub(p.x.mul(0.52))).mul(0.00176)).r;
  const runout = texture(
    maps.face,
    vec2(p.x.sub(p.z.mul(0.7)), p.y.mul(0.42).add(p.z.mul(0.17))).mul(0.0067),
  ).g;
  const accumulation = survey.y
    .mul(0.64)
    .add(nrm.y.mul(0.279))
    .add(gravel.mul(0.36))
    .add(cliff.g.mul(0.38))
    .add(survey.x.oneMinus().mul(0.093))
    .sub(beam.mul(0.109))
    .add(lee.mul(0.29))
    .add(runout.mul(0.59));
  const frost = smoothstep(98, 230, p.y.add(grain.mul(73)).add(lee.mul(62)))
    .mul(smoothstep(0.889, 1.023, accumulation))
    .mul(smoothstep(0.23, 0.56, nrm.y))
    .mul(smoothstep(0.037, 0.18, gravel).mul(0.29).add(0.71));
  const light = vec3(0.279, 0.349, 0.437)
    .add(vec3(0.68, 0.78, 0.91).mul(lateral))
    .add(vec3(4.28, 3.3, 2.19).mul(beam));
  const ground = mix(lava, vec3(0.487, 0.558, 0.621), frost).mul(light);
  const low = p.y.max(0).div(bank.mul(88).add(3)).negate().exp();
  const extinction = d.mul(low.mul(0.000195).add(0.000065).add(f.pow(8).mul(0.000043)));
  const haze = vec3(0.078, 0.114, 0.146).add(vec3(0.061, 0.046, 0.031).mul(f.pow(5)));
  const air = mix(
    ground,
    haze,
    extinction
      .mul(vec3(-0.89, -1, -1.13))
      .exp()
      .oneMinus(),
  );
  const horizon = daylight(sky, ray, sun);
  const mist = smoothstep(0, bank.mul(29).add(3), p.y).oneMinus();
  rock.colorNode = mix(mix(air, seaAir(ray, sun), mist), horizon, smoothstep(3710, 4940, d));
  rock.maskNode = p.y.greaterThan(clip);
  const g = await surveyGrid(resources, n, 14280, 14280, (i) => h[i] / 64);
  const shelter = new T.BufferAttribute(new Uint16Array(2 * n * n), 2, true);
  const channels = new Uint8Array(dem, 2 * n * n);
  for (let i = 0; i < channels.length; i++) shelter.array[i] = channels[i] * 257;
  // Share normals across tile boundaries. Do not submit empty ocean cells.
  for (let y = 0; y < n - 1; y += 140)
    for (let x = 0; x < n - 1; x += 140) {
      await resources.checkpoint();
      const index: number[] = [];
      for (let j = y; j < y + 140; j++)
        for (let i = x; i < x + 140; i++) {
          const a = j * n + i,
            b = a + n;
          if (Math.max(h[a], h[b], h[a + 1], h[b + 1]) > 0) index.push(a, b, a + 1, b, b + 1, a + 1);
        }
      if (!index.length) continue;
      const tile = new T.BufferGeometry();
      tile.setAttribute("position", g.attributes.position);
      tile.setAttribute("normal", g.attributes.normal);
      tile.setAttribute("shelter", shelter);
      tile.setIndex(index);
      tile.boundingSphere = new T.Sphere(new T.Vector3((x - 490) * 12.75, 175, (y - 490) * 12.75), 1280);
      const m = new T.Mesh(tile, rock);
      m.name = "Ísafjarðardjúp " + x + " / " + y;
      m.matrixAutoUpdate = false;
      world.add(m);
    }
  const obj = new T.Object3D();
  // Cambered, tapered gull wings and a forked tail.
  const wing = new T.BufferGeometry(),
    xyz: number[] = [];
  for (const s of [-1, 1])
    xyz.push(
      0,
      0.05,
      -0.33,
      s * 0.47,
      0.184,
      -0.11,
      0,
      0,
      0.26,
      0,
      0,
      0.26,
      s * 0.47,
      0.184,
      -0.11,
      s * 0.41,
      0.07,
      0.12,
      s * 0.47,
      0.184,
      -0.11,
      s * 1.03,
      -0.033,
      0.17,
      s * 0.41,
      0.07,
      0.12,
      0,
      0.06,
      -0.21,
      s * 0.151,
      0.03,
      0.43,
      0,
      0,
      0.37,
    );
  wing.setAttribute("position", new T.Float32BufferAttribute(xyz, 3));
  wing.computeVertexNormals();
  const birds = new T.InstancedMesh(
    wing,
    new T.MeshBasicMaterial({ color: 0x2e373a, side: T.DoubleSide }),
    6,
  );
  birds.frustumCulled = false;
  world.add(birds);
  return (t: number) => {
    for (let i = 0; i < 6; i++) {
      const a = t * (0.086 + i * 0.004) + i * 1.617,
        r = 21 + i * 1.82;
      obj.position.set(
        (i < 3 ? -61 : 126) + r * Math.cos(a),
        20 + 2.6 * i + 1.2 * Math.sin(a * 1.87),
        (i < 3 ? -92 : 66) + r * Math.sin(a),
      );
      obj.rotation.set(0.084 * Math.sin(a), Math.PI - a, 0.41 * Math.cos(a * 1.67));
      obj.scale.setScalar(1.01 + 0.048 * (i % 4));
      obj.updateMatrix();
      birds.setMatrixAt(i, obj.matrix);
    }
    birds.instanceMatrix.needsUpdate = true;
  };
}
