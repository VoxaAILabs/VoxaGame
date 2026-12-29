import * as T from "three/webgpu";
import * as Nodes from "three/tsl";
import { ao } from "three/addons/tsl/display/GTAONode.js";
import { screenPass, cloudLight, blueNoise } from "./weather";
const N = Nodes as Record<string, any>;
const { vec2, vec3, vec4, texture, float, uniform, smoothstep, screenUV, mix } = N;
const range = (z: any) => N.perspectiveDepthToViewZ(z, float(0.16), float(5400)).negate();

// The pyramid contains minimum linear view distance. Keep it separate from
// radiance: a filtered colour mip cannot tell whether a reflected ray is hidden.
export class Cinema {
  levels: T.RenderTarget[] = [];
  reduce: T.QuadMesh[] = [];
  composite = new T.RenderTarget(1, 1, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(1, 1) });
  resolve?: T.QuadMesh;
  private glare = [0, 1, 2].map(
    () => new T.RenderTarget(1, 1, { type: T.HalfFloatType, depthBuffer: false }),
  );
  private lensPass: T.QuadMesh[] = [];
  private seedGlare() {
    // Integrate luminous areas before diffusion. The same physical kernel
    // covers a native frame and its 2x supersample, independent of pixel ratio.
    const pass = N.Fn(() => {
      const sum = vec3(0).toVar();
      N.Loop(16, ({ i }: any) => {
        const k = float(i);
        const uv = screenUV.add(vec2(k.mod(4), k.div(4).floor()).sub(1.5).div(N.screenSize.mul(4)));
        const c = texture(this.composite.texture, uv).level(0).rgb;
        const y = N.dot(c, vec3(0.2126, 0.7152, 0.0722));
        sum.addAssign(
          c
            .mul(y.sub(0.63).max(0).div(y.add(0.12)))
            .min(7.8)
            .div(16),
        );
      });
      return vec4(sum, 1);
    })();
    this.lensPass.push(screenPass(pass, "Film / HDR highlight area"));
    for (const axis of [0, 1]) {
      const blur = N.Fn(() => {
        const rgb = vec3(0).toVar();
        const total = float(0).toVar();
        N.Loop(19, ({ i }: any) => {
          const r = float(i).sub(9);
          const w = r.mul(r).mul(-0.14).exp().add(r.mul(r).mul(-0.026).exp().mul(0.17));
          const q = screenUV.add((axis ? vec2(0, r) : vec2(r, 0)).div(N.screenSize));
          rgb.addAssign(texture(this.glare[axis].texture, q).level(0).rgb.mul(w));
          total.addAssign(w);
        });
        return vec4(rgb.div(total), 1);
      })();
      this.lensPass.push(screenPass(blur, "Film / diffusion " + axis));
    }
  }
  rawDepth = new T.RenderTarget(1, 1, {
    type: T.HalfFloatType,
    format: T.RGBAFormat,
    depthBuffer: false,
    minFilter: T.NearestFilter,
    magFilter: T.NearestFilter,
  });
  copyDepth: T.QuadMesh;
  ambient: any;
  projection = uniform(new T.Matrix4());
  inverse = uniform(new T.Matrix4());
  eye = uniform(new T.Matrix4());
  // Focus in world metres, aperture in f-stops. Zero bypasses the whole lens path.
  private optics = uniform(new T.Vector2(1, 0));
  private focusM = 1;
  private fNumber = 0;
  filmVisible = false;
  dof(focusM = 1, aperture = 0) {
    if (!Number.isFinite(focusM) || !Number.isFinite(aperture) || focusM < 0.25 || aperture < 0)
      throw new RangeError("Invalid focus or aperture");
    this.focusM = focusM;
    this.fNumber = aperture;
  }
  phase = uniform(0);
  sunDir = uniform(new T.Vector3());
  constructor(
    public source: T.RenderTarget,
    sun: T.Vector3,
  ) {
    this.sunDir.value.copy(sun);
    this.seedGlare();
    const viewAt = (x: number, y: number) => {
      const uv = screenUV.add(vec2(x, y).div(N.screenSize));
      return N.getViewPosition(uv, texture(source.depthTexture, uv).r, this.inverse);
    };
    const center = viewAt(0, 0);
    const axis = (x: number, y: number) => {
      const a = viewAt(x, y).sub(center),
        b = center.sub(viewAt(-x, -y));
      return N.select(a.z.abs().lessThan(b.z.abs()), a, b);
    };
    this.copyDepth = screenPass(
      vec4(N.normalize(N.cross(axis(1, 0), axis(0, -1))), 1),
      "GTAO | discontinuity-aware view normals",
    );
    for (let k = 0; k < 3; k++) {
      const rt = new T.RenderTarget(1, 1, {
        type: T.HalfFloatType,
        format: T.RedFormat,
        minFilter: T.NearestFilter,
        magFilter: T.NearestFilter,
        depthBuffer: false,
      });
      this.levels.push(rt);
      const src = k === 0 ? source.depthTexture! : this.levels[k - 1].texture;
      const fetch = (x: number, y: number) => {
        const depth = texture(src, screenUV.add(vec2(x, y).div(N.screenSize))).r;
        return k === 0 ? range(depth) : depth;
      };
      const z = fetch(-0.25, -0.25).min(fetch(0.25, -0.25)).min(fetch(-0.25, 0.25)).min(fetch(0.25, 0.25));
      this.reduce.push(screenPass(vec4(z, z, z, 1), "Min-z " + k));
    }
  }
  // Project a sequence of expanding view-space intervals. Reject false hits
  // at the back of a depth discontinuity, then refine in the full-res buffer.
  trace(start: any, direction: any, amount: any, guard = false) {
    return N.Fn(() => {
      const hit = vec4(0).toVar();
      const ray = N.cameraViewMatrix.mul(vec4(direction, 0)).xyz;
      const project = (pt: any) => N.getScreenPosition(pt, this.projection);
      N.If(amount.greaterThan(0.015).and(start.z.greaterThan(-75)), () => {
        const lo = float(0.042).toVar();
        N.Loop(14, ({ i }: any) => {
          const it = float(i).add(1);
          const advance = it.mul(0.077).add(it.mul(it).mul(0.055)).mul(start.z.negate().mul(0.067).add(0.79));
          const p = start.add(ray.mul(advance));
          const st = project(p);
          const edge = st.sub(0.5).abs();
          N.If(edge.x.max(edge.y).greaterThan(0.496).or(p.z.greaterThan(-0.19)), () => {
            N.Break();
          });
          const z = p.z.negate();
          const coarse = texture(this.levels[2].texture, st).level(0).r;
          N.If(coarse.lessThan(z.add(0.092)), () => {
            const fine = texture(this.levels[0].texture, st).level(0).r;
            N.If(fine.lessThan(z).and(z.sub(fine).lessThan(1.44)), () => {
              const hi = advance.toVar(),
                low = lo.toVar();
              N.Loop(3, () => {
                const mid = hi.add(low).mul(0.5).toVar();
                const p0 = start.add(ray.mul(mid));
                const scene = range(texture(this.source.depthTexture, project(p0)).level(0).r);
                N.If(p0.z.negate().greaterThan(scene), () => {
                  hi.assign(mid);
                }).Else(() => {
                  low.assign(mid);
                });
              });
              const exact = start.add(ray.mul(hi)),
                uv = project(exact);
              const separation = exact.z
                .negate()
                .sub(range(texture(this.source.depthTexture, uv).level(0).r))
                .abs();
              // Reject SSR hits straddling an occluder, including opposite sides of an outcrop.
              let stableHit = float(1);
              if (guard) {
                const s = vec2(1.19).div(N.screenSize);
                const dz = (step: any) =>
                  range(texture(this.source.depthTexture, uv.add(step)).level(0).r)
                    .add(exact.z)
                    .abs();
                const jump = dz(s)
                  .max(dz(s.negate()))
                  .max(dz(vec2(s.x, s.y.negate())))
                  .max(dz(vec2(s.x.negate(), s.y)));
                stableHit = smoothstep(0.041, 0.181, jump).oneMinus();
              }
              const confidence = smoothstep(0.033, 0.33, separation)
                .oneMinus()
                .mul(smoothstep(0.41, 0.496, edge.x.max(edge.y)).oneMinus())
                .mul(smoothstep(0.18, 0.61, hi))
                .mul(stableHit);
              const softAmt = smoothstep(0.015, 0.065, amount).mul(amount);
              const softConf = smoothstep(0.055, 0.2, confidence).mul(confidence);
              N.If(confidence.greaterThan(0.055), () => {
                hit.assign(
                  vec4(texture(this.source.texture, uv).level(0).rgb.min(3.2), softConf.mul(softAmt)),
                );
                N.Break();
              });
            });
          });
          lo.assign(advance);
        });
      });
      return hit;
    })();
  }
  resize(w: number, h: number) {
    this.composite.setSize(w, h);
    for (const rt of this.glare) rt.setSize(Math.min(640, Math.ceil(w / 3)), Math.min(360, Math.ceil(h / 3)));
    this.rawDepth.setSize(w, h);
    this.levels.forEach((t, i) => t.setSize(Math.ceil(w / (2 << i)), Math.ceil(h / (2 << i))));
  }
  prepare(r: T.WebGPURenderer, c: T.PerspectiveCamera) {
    // 36 mm stills gate cropped to 16:9. Thin lens CoC radius as a
    // fraction of sensor height at infinity. Scale by |1 - focus/Z| per pixel.
    const gate = 0.036 / c.aspect;
    const focalM = gate * 0.5 * c.projectionMatrix.elements[5];
    const aperture = this.filmVisible ? this.fNumber : 0;
    const scale =
      aperture > 0 ? (focalM * focalM) / (2 * gate * aperture * Math.max(0.01, this.focusM - focalM)) : 0;
    this.optics.value.set(this.focusM, scale);
    this.projection.value.copy(c.projectionMatrix);
    this.inverse.value.copy(c.projectionMatrixInverse);
    this.eye.value.copy(c.matrixWorld);
    r.setRenderTarget(this.rawDepth);
    this.copyDepth.render(r);
    for (let i = 0; i < this.reduce.length; i++) {
      r.setRenderTarget(this.levels[i]);
      this.reduce[i].render(r);
    }
    if (!this.resolve) this.construct(c);
    r.setRenderTarget(this.composite);
  }
  construct(c: T.PerspectiveCamera) {
    const src = this.source,
      image = this.composite.texture;
    const occ = (this.ambient = (ao as any)(texture(src.depthTexture), texture(this.rawDepth.texture), c));
    occ.samples.value = 12;
    occ.radius.value = 0.41;
    occ.thickness.value = 0.216;
    occ.resolutionScale = 1;
    const st = screenUV,
      raw = texture(src.depthTexture, st).r,
      z = range(raw);
    const view = N.getViewPosition(st, raw, this.inverse);
    const dir = this.eye.mul(vec4(view.normalize(), 0)).xyz;
    const sun = this.sunDir;
    const point = this.eye.mul(vec4(view, 1)).xyz;
    const texel = vec2(1).div(N.screenSize);
    const read = (i: number, j: number) => texture(image, st.add(texel.mul(vec2(i, j)))).rgb;
    const center = read(0, 0),
      n = read(0, -1),
      s = read(0, 1),
      e = read(1, 0),
      w = read(-1, 0);
    const lum = (a: any) => N.dot(a, vec3(0.2126, 0.7152, 0.0722));
    const l = lum(center);
    const curvature = lum(n)
      .add(lum(s))
      .sub(l.mul(2))
      .abs()
      .add(lum(e).add(lum(w)).sub(l.mul(2)).abs());
    const aa = smoothstep(0.04, 0.336, curvature.div(l.add(0.1))).mul(0.233);
    // Only the opaque foliage shaders write zero alpha in the HDR solid
    // pass. Four-sample resolve yields fractional coverage without a history buffer.
    const leaf = texture(src.texture, st).a.oneMinus().clamp(0, 1);
    const reach = smoothstep(1.8, 7.5, z);
    const filter = leaf.mul(reach.mul(0.33).add(0.395));
    const cross = mix(center, n.add(s).add(e).add(w).mul(0.25), aa.max(filter));
    // Fill tiny gaps between moving blades with a second, diagonal footprint.
    // Keep the vehicle, sky, nearest stems and shoreline on the original resolve.
    const stable = N.Fn(() => {
      const colour = cross.toVar();
      N.If(leaf.greaterThan(0.01).and(reach.greaterThan(0.01)), () => {
        const tap = (i: number, j: number) => texture(image, st.add(texel.mul(vec2(i, j)))).level(0).rgb;
        const diagonal = tap(1.36, 1.36)
          .add(tap(-1.36, 1.36))
          .add(tap(1.36, -1.36))
          .add(tap(-1.36, -1.36))
          .mul(0.25);
        colour.assign(mix(cross, diagonal, leaf.mul(reach).mul(0.605)));
      });
      return colour;
    })();
    const aoTex = occ.getTextureNode();
    const horizon = texture(aoTex.value, st);
    // Keep the pass connection, then average adjacent horizons without smearing the source.
    const aoValue = aoTex.r
      .mul(0.43)
      .add(horizon.sample(st.add(texel)).r.mul(0.19))
      .add(horizon.sample(st.sub(texel)).r.mul(0.19))
      .add(horizon.sample(st.add(texel.mul(vec2(-1, 1)))).r.mul(0.19));
    const micro = N.Fn(() => {
      const shade = float(0).toVar(),
        ambient = vec3(0).toVar();
      const toSun = N.transpose(this.eye).mul(vec4(sun, 0)).xyz;
      N.Loop(5, ({ i }: any) => {
        const d = float(i).add(1);
        const v = view.add(toSun.mul(d.mul(d).mul(0.012)));
        const uv = N.getScreenPosition(v, this.projection).clamp(0.001, 0.999);
        const offset = v.z.negate().sub(range(texture(src.depthTexture, uv).level(0).r));
        shade.assign(
          shade.max(smoothstep(0.009, 0.035, offset).mul(smoothstep(0.07, 0.196, offset).oneMinus())),
        );
        const a = vec2(d.mul(2.4).cos(), d.mul(2.4).sin());
        const at = st.add(texel.mul(a).mul(d.mul(3.3)));
        const gap = range(texture(src.depthTexture, at).level(0).r).sub(z).abs();
        ambient.addAssign(
          texture(src.texture, at)
            .level(0)
            .rgb.min(0.51)
            .mul(smoothstep(0.15, 1.35, gap).oneMinus())
            .mul(0.019),
        );
      });
      return vec4(ambient, shade);
    })();
    const distance = smoothstep(13, 62, z).oneMinus();
    const cavity = aoValue.max(0.25).min(1).oneMinus().mul(distance);
    const shadow = cavity.mul(0.612).add(micro.a.mul(0.145).mul(distance)).min(0.66);
    // The bathymetry and submerged wheels live in the solid pass. Their AO
    // cannot occlude the specular image on top of the air/water interface.
    // Use the actual free-surface depth and integrate a small, two-scale
    // scattering footprint across unresolved glitter and aerated capillaries.
    const front = texture(this.composite.depthTexture, st).r;
    const liquid = N.select(front.lessThan(0.999999), float(1), float(0));
    const depth = range(front);
    const waterGap = z.sub(depth).max(0);
    const column = waterGap.mul(dir.y.abs()).mul(view.length().div(z.max(0.16)));
    const clear = smoothstep(0.54, 0.89, column)
      .oneMinus()
      .mul(smoothstep(0.045, 0.16, dir.y.abs()));
    const contact = leaf.mul(-0.56).add(1);
    const solid = stable.mul(shadow.mul(contact).oneMinus()).add(micro.rgb.mul(cavity).mul(contact));
    const neighbourhood = N.Fn(() => {
      const sqSum = float(0).toVar();
      const flux = vec3(0).toVar();
      N.If(liquid.greaterThan(0.5), () => {
        N.Loop(14, ({ i }: any) => {
          const j = float(i),
            a = j.mul(2.39996);
          const q = st.add(vec2(a.cos(), a.sin()).mul(texel).mul(j.add(0.5).sqrt().mul(1.81)));
          const radiance = texture(image, q).level(0).rgb;
          const qFront = texture(this.composite.depthTexture, q).level(0).r;
          const qLiquid = N.select(qFront.lessThan(0.999999), float(1), float(0));
          const qz = range(qFront);
          const qRaw = range(texture(src.depthTexture, q).level(0).r);
          const agree = smoothstep(0.07, 0.39, qz.sub(depth).abs().div(depth.mul(0.102).add(1)))
            .oneMinus()
            .mul(smoothstep(0.18, 0.85, qRaw.sub(z).abs().div(z.mul(0.12).add(1))).oneMinus())
            .mul(qLiquid);
          const sample = mix(stable, radiance, agree);
          const lSoft = lum(sample).div(lum(sample).mul(0.78).add(1));
          sqSum.addAssign(lSoft.mul(lSoft).mul(1 / 14));
          flux.addAssign(sample.div(lum(sample).mul(0.78).add(1)).mul(1 / 14));
        });
      });
      return vec4(flux, sqSum.sqrt());
    })();
    const diffuse = neighbourhood.xyz;
    // Deep cold North Atlantic scatter & RMS peak-blended solar flare
    const skyScatter = vec3(0.014, 0.032, 0.048);
    const trough = lum(stable);
    const broad = lum(diffuse);
    const flare = smoothstep(0.05, 0.26, broad.sub(trough));
    const incident = smoothstep(0.051, 0.146, broad).mul(0.75).add(0.08);
    const subsurface = skyScatter.mul(trough.mul(-11).exp()).mul(incident);
    const scattered = stable.add(subsurface).mul(0.968).add(diffuse.mul(0.036));
    const transport = mix(scattered, diffuse, flare.mul(0.18));
    const peakSoft = mix(broad, neighbourhood.w, 0.18);
    const solarCone = smoothstep(0.62, 0.96, N.dot(N.reflect(dir, vec3(0, 1, 0)), sun));
    const sunlit = smoothstep(0.12, 0.28, peakSoft).max(solarCone.mul(smoothstep(0.055, 0.135, peakSoft)));
    const airy = smoothstep(0.024, 0.095, broad).mul(sunlit);
    const scatteredSun = vec3(0.022, 0.033, 0.039).mul(trough.mul(-11).exp()).mul(airy);

    const columnLight = vec3(0.0042, 0.0095, 0.013)
      .mul(trough.mul(-16).exp())
      .mul(smoothstep(0.013, 0.275, column).mul(0.47).add(0.61));
    const crisp = stable.add(columnLight).add(subsurface.mul(0.055));
    const gleam = smoothstep(0.065, 0.15, broad).mul(0.8).max(sunlit);
    const refracted = mix(transport, crisp, clear.mul(gleam.oneMinus())).add(scatteredSun);

    // Continuous depth-feathered transition across gap -> 0
    const waterBlend = liquid.mul(smoothstep(0.004, 0.16, waterGap));
    const lit = mix(solid, refracted, waterBlend);

    const scatter = N.Fn(() => {
      const energy = float(0).toVar();
      N.Loop(6, ({ i }: any) => {
        const u = float(i).add(0.5).div(6);
        const q = mix(this.eye[3].xyz, point, u);
        energy.addAssign(cloudLight(q).sub(0.418).max(0).mul(q.y.max(0).mul(-0.012).exp()).div(6));
      });
      return energy;
    })();
    const ahead = N.dot(dir, sun).max(0);
    const air = smoothstep(210, 780, view.length()).mul(smoothstep(1600, 5100, z).oneMinus());
    // Tighter, less peach-saturated Nordic silver-gold volumetric god-ray veil.
    const fog = air.mul(scatter).mul(ahead.pow(8).mul(0.095).add(0.012));
    const veil = mix(vec3(0.28, 0.42, 0.58), vec3(0.95, 0.8, 0.6), ahead.pow(6));
    const halo = N.Fn(() => {
      const light = vec3(0).toVar();
      N.Loop(8, ({ i }: any) => {
        const k = float(i).add(1);
        const q = st.add(vec2(k.mul(2.4).cos(), k.mul(2.4).sin()).mul(texel).mul(k.mul(0.81).add(0.82)));
        const c = texture(image, q).level(0).rgb;
        const hot = lum(c).max(c.r.mul(0.978)).sub(1.25).max(0);
        light.addAssign(c.min(3.0).mul(hot.min(1.8)).mul(0.0057));
      });
      return light;
    })();
    const grain = N.fract(
      N.dot(N.screenCoordinate.xy, vec2(0.06711056, 0.00583715)).add(this.phase).fract().mul(52.982),
    ).sub(0.5);
    const corner = st.sub(0.5).length().pow(2).mul(0.136).oneMinus();
    const isSky = raw.greaterThanEqual(1).and(front.greaterThanEqual(1));
    const linear = N.select(isSky, center, lit)
      .add(veil.mul(fog))
      .add(halo.mul(vec3(0.98, 0.9, 0.78)))
      .mul(corner)
      .mul(N.select(isSky, float(1), grain.mul(0.002).add(1)));
    // Dither once after AgX and the display transfer, directly before UNORM8.
    const optics = this.optics;
    const negative = N.Fn(() => {
      const result = linear.toVar();
      N.If(optics.y.greaterThan(0), () => {
        const z0 = depth.min(z);
        const radius = optics.x.div(z0).oneMinus().abs().mul(optics.y).min(0.0085);
        const px = radius.mul(N.screenSize.y);
        // Fixed sunflower disc in linear HDR. Reject taps from nearer silhouettes
        // on the far side of focus. Keep the focal plane on the sharp resolve.
        N.If(px.greaterThan(0.8), () => {
          const sum = center.toVar();
          const weight = float(1).toVar();
          N.Loop(36, ({ i }: any) => {
            const k = float(i).add(0.5);
            const a = k.mul(2.39996323);
            const offset = vec2(a.cos(), a.sin()).mul(k.div(36).sqrt()).mul(texel).mul(px);
            const q = st.add(offset).clamp(0.0001, 0.9999);
            const t = range(
              texture(src.depthTexture, q).level(0).r.min(texture(this.composite.depthTexture, q).level(0).r),
            );
            const w = smoothstep(0.45, 0.93, t.div(z0.min(optics.x.mul(1.6))));
            sum.addAssign(texture(image, q).level(0).rgb.mul(w));
            weight.addAssign(w);
          });
          const delta = sum.div(weight).sub(center);
          result.addAssign(delta.mul(corner).mul(smoothstep(0.8, 2.8, px)));
        });
        const light = result.max(0);
        const y = lum(light);
        // Steeper toe and warm shoulder in the linear negative. Protect
        // saturated lacquer by tinting the neutrals most strongly.
        const key = smoothstep(0.063, 0.479, y);
        const balance = mix(vec3(0.84, 1.04, 1.11), vec3(1.59, 1.058, 0.697), key);
        const contrast = y.max(0.016).mul(6.9).pow(0.172).clamp(0.688, 1.64);
        const stock = mix(vec3(y), light, 1.128).max(0).mul(balance).mul(contrast);
        const toward = N.dot(dir, sun).clamp(0, 1);
        const glow = texture(this.glare[2].texture, st).level(0).rgb;
        const halation = glow.mul(vec3(0.395, 0.287, 0.199)).add(halo.mul(vec3(1.82, 0.96, 0.44)));
        const sunView = N.transpose(this.eye).mul(vec4(sun, 0)).xyz;
        const disk = N.getScreenPosition(sunView, this.projection);
        const beam = float(0).toVar();
        N.If(sunView.z.lessThan(-0.36).and(toward.greaterThan(0.68)), () => {
          N.Loop(39, ({ i }: any) => {
            const u = float(i).add(0.5).div(39);
            const at = mix(st, disk, u.mul(0.74));
            const guard = smoothstep(0.48, 0.5, at.x.sub(0.5).abs().max(at.y.sub(0.5).abs())).oneMinus();
            const flux = texture(this.glare[2].texture, at.clamp(0.001, 0.999)).level(0).rgb;
            beam.addAssign(lum(flux).min(1.32).mul(guard).mul(u.oneMinus()).div(39));
          });
        });
        const dust = toward
          .pow(11)
          .mul(smoothstep(2, 47, z0))
          .mul(0.056);
        const shafts = beam
          .mul(smoothstep(0.69, 0.97, toward))
          .mul(smoothstep(3, 23, z0))
          .mul(0.365);
        const air = vec3(1, 0.555, 0.211).mul(dust.add(shafts));
        const glint = vec3(0.483, 0.246, 0.059)
          .mul(smoothstep(0.13, 0.68, y))
          .mul(toward.pow(6));
        result.assign(
          stock
            .add(air)
            .add(glint)
            .add(halation)
            .mul(st.sub(0.5).length().pow(2).mul(-0.76).add(1))
            .add(vec3(0.0026, 0.00385, 0.00472)),
        );
      });
      return result;
    })();
    const display = N.renderOutput(vec4(negative, 1), T.AgXToneMapping, T.SRGBColorSpace);
    const dither = N.select(isSky, blueNoise().div(255), float(0));
    this.resolve = screenPass(vec4(display.rgb.add(dither), 1), "AgX | sRGB | sky blue noise");
  }
  finish(r: T.WebGPURenderer, t: number) {
    r.setRenderTarget(null);
    this.phase.value = 0;
    const tone = r.toneMapping,
      space = r.outputColorSpace;
    try {
      r.toneMapping = T.NoToneMapping;
      r.outputColorSpace = T.LinearSRGBColorSpace;
      if (this.optics.value.y > 0) {
        for (let k = 0; k < 3; k++) {
          r.setRenderTarget(this.glare[k]);
          this.lensPass[k].render(r);
        }
        r.setRenderTarget(null);
      }
      this.resolve!.render(r);
    } finally {
      r.toneMapping = tone;
      r.outputColorSpace = space;
    }
  }
  dispose() {
    // Precompilation may sample a texture before its target has been bound.
    // In that case Three has only registered a disposal hook on the texture.
    for (const rt of [this.rawDepth, this.composite, ...this.levels, ...this.glare]) {
      rt.dispose();
      rt.texture.dispose();
    }
    (this.copyDepth.material as T.Material).dispose();
    for (const pass of this.lensPass) (pass.material as T.Material).dispose();
    this.ambient?.dispose();
    for (const a of [...this.reduce, this.resolve]) if (a) (a.material as T.Material).dispose();
  }
}
