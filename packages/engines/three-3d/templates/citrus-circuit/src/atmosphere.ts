import * as T from 'three'

// Low-angle golden-hour Amalfi Coast sun glowing over the far-left coastal hills beside the lighthouse headland.
// Casts warm amber side-rim light across karts, fur, cliffs & lighthouse without blowing out mid-frame contrast!
export const SUN_DIRECTION = new T.Vector3(-1.0, 0.127, -0.108).normalize()

// Dual-azimuth golden-hour horizon colors shared identically by sky dome, ocean dissolve, and distant headlands (zero seam!).
export const HORIZON_COLOR = new T.Color(0xdcccb8)
export const HORIZON_SUN_COLOR = new T.Color(0xffe0aa)
export const FOG_COLOR = new T.Color(0xe2ceb8)

export interface AtmosphereHandle {
  sunLight: T.DirectionalLight
  hemiLight: T.HemisphereLight
  envMap: T.Texture
  update(time: number, camPos: T.Vector3, heroFocus: T.Vector3, reduced: boolean): void
  dispose(): void
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function createMediterraneanIbl(renderer: T.WebGLRenderer): { envMap: T.Texture; dispose(): void } {
  const w = 256
  const h = 128
  const data = new Uint16Array(w * h * 4)
  const toHalf = T.DataUtils.toHalfFloat
  const dir = new T.Vector3()
  const sun = SUN_DIRECTION
  const sunHoriz = new T.Vector3(sun.x, 0, sun.z).normalize()

  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h
    const theta = (1 - v) * Math.PI
    const sinT = Math.sin(theta)
    const cosT = Math.cos(theta)
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w
      const phi = u * Math.PI * 2 - Math.PI
      dir.set(sinT * Math.cos(phi), cosT, sinT * Math.sin(phi))

      let r = 0
      let g = 0
      let b = 0
      const horizLen = Math.hypot(dir.x, dir.z) || 1
      const azDot = clamp01(((dir.x / horizLen) * sunHoriz.x + (dir.z / horizLen) * sunHoriz.z) * 0.5 + 0.5)
      const warmAz = Math.pow(azDot, 2.2)

      if (dir.y >= 0) {
        // Golden-hour Amalfi sky: warm cream-apricot horizon near sun -> clear cerulean -> twilight azure zenith
        const elev = clamp01(dir.y)
        const hz = Math.pow(1 - elev, 2.8)
        const mid = Math.pow(1 - elev, 1.1)

        // Cool azure base gradient
        r = 0.08 + mid * 0.24 + hz * (0.48 + warmAz * 0.72)
        g = 0.26 + mid * 0.34 + hz * (0.44 + warmAz * 0.44)
        b = 0.64 + mid * 0.26 + hz * (0.46 - warmAz * 0.14)

        // Radiant golden sun disc + broad Mie scatter lobe for crisp metallic clearcoat & goggle reflections
        const sunDot = Math.max(0, dir.dot(sun))
        const mie = Math.pow(sunDot, 7) * 0.75 + Math.pow(sunDot, 28) * 1.4
        const core = Math.pow(sunDot, 160) * 14.0
        r += mie * 1.35 + core * 1.35
        g += mie * 0.88 + core * 1.08
        b += mie * 0.42 + core * 0.72
      } else {
        // Luminous warm-neutral Riviera sea & sunlit limestone bounce (prevents dark navy-black asphalt shadows!)
        const down = clamp01(-dir.y)
        const landMix = clamp01(dir.x * 0.55 + dir.z * 0.25 + 0.5)
        const seaR = 0.24 + warmAz * 0.18
        const seaG = 0.36 + warmAz * 0.12
        const seaB = 0.44
        const landR = 0.54
        const landG = 0.46
        const landB = 0.36
        const fade = 0.90 - down * 0.34
        r = (seaR * (1 - landMix) + landR * landMix) * fade
        g = (seaG * (1 - landMix) + landG * landMix) * fade
        b = (seaB * (1 - landMix) + landB * landMix) * fade
      }
      // Broken ridge at the horizon and oblique highlights in lacquer and visors.
      const ridge = 0.08 + .039 * Math.sin(9*phi) + .04 * Math.sin(17*phi)
      if (dir.y < ridge && dir.y > -.17) { r *= .145; g *= .116; b *= .102 }
      const strip = Math.exp(-(((dir.y - .44 - .17*dir.x)/.064)**2)) * Math.max(0, dir.z*4.2)
      r += strip
      g += strip * .89
      b += strip * .81
      const idx = (y * w + x) * 4
      data[idx] = toHalf(r)
      data[idx + 1] = toHalf(g)
      data[idx + 2] = toHalf(b)
      data[idx + 3] = toHalf(1)
    }
  }

  const equirect = new T.DataTexture(data, w, h, T.RGBAFormat, T.HalfFloatType)
  equirect.mapping = T.EquirectangularReflectionMapping
  equirect.colorSpace = T.LinearSRGBColorSpace
  equirect.needsUpdate = true

  const pmrem = new T.PMREMGenerator(renderer)
  pmrem.compileEquirectangularShader()
  const rt = pmrem.fromEquirectangular(equirect)
  equirect.dispose()
  pmrem.dispose()
  return {
    envMap: rt.texture,
    dispose() {
      rt.dispose()
    },
  }
}

function buildSkyDome(): { mesh: T.Mesh; mat: T.ShaderMaterial; dispose(): void } {
  const geo = new T.SphereGeometry(2200, 56, 36)
  const mat = new T.ShaderMaterial({
    side: T.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      uTime: { value: 0 },
      uSunDir: { value: SUN_DIRECTION.clone() },
      uZenith: { value: new T.Color(0x144f8f) },
      uMidSky: { value: new T.Color(0x669fc3) },
      uHorizonCool: { value: HORIZON_COLOR.clone() },
      uHorizonWarm: { value: HORIZON_SUN_COLOR.clone() },
      uApricot: { value: new T.Color(0xffc78b) },
      uSunCore: { value: new T.Color(0xfff4d4) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uSunDir;
      uniform vec3 uZenith;
      uniform vec3 uMidSky;
      uniform vec3 uHorizonCool;
      uniform vec3 uHorizonWarm;
      uniform vec3 uApricot;
      uniform vec3 uSunCore;
      varying vec3 vDir;

      float sHash(vec2 p) {
        p = fract(p * vec2(127.1, 311.7));
        p += dot(p, p + 34.5);
        return fract(p.x * p.y);
      }

      float sNoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(sHash(i), sHash(i + vec2(1.0, 0.0)), f.x),
          mix(sHash(i + vec2(0.0, 1.0)), sHash(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }

      float fbmCloud(vec2 p) {
        float sum = 0.0;
        float amp = 0.52;
        mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
        for (int i = 0; i < 4; i++) {
          sum += amp * sNoise(p);
          p = rot * p * 2.08 + vec2(11.3, 5.7);
          amp *= 0.48;
        }
        return sum;
      }

      void main() {
        vec3 d = normalize(vDir);
        vec3 sun = normalize(uSunDir);
        float y = clamp(d.y, 0.0, 1.0);

        // Azimuthal warmth matching ocean horizon blend 1:1 (warm golden glow near sun, clear Riviera blue opposite)
        vec2 dHz = normalize(d.xz + vec2(1e-5));
        vec2 sHz = normalize(sun.xz + vec2(1e-5));
        float azDot = clamp(dot(dHz, sHz) * 0.5 + 0.5, 0.0, 1.0);
        float sunAz = pow(azDot, 2.6);

        vec3 horizonCol = mix(uHorizonCool, uHorizonWarm, sunAz);

        // Multi-stop Pixar golden-hour sky gradient:
        // Pale golden horizon -> warm apricot/peach transition -> clear cerulean -> serene twilight-azure zenith
        vec3 lowSky = mix(horizonCol, uApricot, smoothstep(0.01, 0.14, y) * (1.0 - smoothstep(0.14, 0.34, y)) * (0.28 + 0.72 * sunAz));
        vec3 sky = mix(lowSky, uMidSky, smoothstep(0.015, 0.235, y));
        sky = mix(sky, uZenith, smoothstep(0.30, 0.86, y));

        // Controlled warm Mie golden sun haze (< 1.15 linear so zero milky bloom washout!) + compact HDR sun core!
        float sunDot = max(0.0, dot(d, sun));
        float broadGlow = pow(sunDot, 9.) * 0.11 * (1.0 - smoothstep(0.16, 0.54, y));
        float midHalo = pow(sunDot, 38.0) * 0.22;
        float innerHalo = pow(sunDot, 160.0) * 0.85;
        float sunDisc = smoothstep(0.9965, 0.9993, sunDot) * 2.6;
        sky += vec3(1.0, 0.68, 0.32) * broadGlow;
        sky += vec3(1.0, 0.80, 0.48) * midHalo;
        sky = min(sky, vec3(1.22, 1.06, 0.88));
        sky += uSunCore * (innerHalo + sunDisc);

        // Delicate wispy golden-backlit coastal clouds (stratocumulus & cirrus streaks, zero clunky puff spheres!)
        if (d.y > 0.02) {
          vec2 cloudUv = d.xz / (d.y + 0.16);
          vec2 drift = vec2(uTime * 0.008, -uTime * 0.004);
          // Elongated coastal wind-swept cloud wisps
          float c1 = fbmCloud(cloudUv * vec2(0.55, 1.25) + drift + vec2(1.4, 2.7));
          float c2 = fbmCloud(cloudUv * vec2(1.35, 2.60) - drift * 0.6 + vec2(7.2, 3.1));
          float wisps = smoothstep(0.441, 0.756, c1 * 0.72 + c2 * 0.28);
          // Secondary high cirrus streaks
          float cirrus = smoothstep(0.46, 0.798, fbmCloud(cloudUv * vec2(0.32, 1.85) + drift * 0.4 + vec2(19.0, 4.0))) * 0.42;
          float cloudMask = clamp(wisps + cirrus, 0.0, 1.0);
          // Fade out smoothly near horizon and zenith so sky stays serene & clean
          cloudMask *= smoothstep(0.025, 0.13, d.y) * (1.0 - smoothstep(0.42, 0.78, d.y));

          // Golden backlit cloud edges + warm cream tops + soft coastal blue-lavender shadow bases
          float edgeRim = smoothstep(0.25, 0.85, c2) * (0.45 + 0.55 * pow(sunDot, 2.0));
          vec3 cloudShadow = mix(vec3(0.54, 0.66, 0.82), vec3(0.84, 0.64, 0.52), sunAz * 0.72);
          vec3 cloudLit = mix(vec3(0.96, 0.90, 0.84), vec3(1.22, 0.96, 0.66), clamp(sunAz * 0.7 + pow(sunDot, 4.0) * 0.6, 0.0, 1.0));
          vec3 cloudCol = mix(cloudShadow, cloudLit, clamp(0.35 + edgeRim * 0.65, 0.0, 1.0));
          // Silver-gold lining directly around sun direction
          cloudCol += vec3(1.15, 0.82, 0.42) * pow(sunDot, 12.0) * (1.0 - wisps * 0.45) * 0.55;
          sky = mix(sky, cloudCol, cloudMask * 0.605);
        }

        // Exact continuous match at/below horizon so distant ocean merges with zero seam!
        if (d.y < 0.0) {
          sky = horizonCol + vec3(1.0, 0.76, 0.42) * (pow(max(0.0, dot(vec3(d.x, 0.0, d.z), sun)), 5.0) * 0.32);
        }
        gl_FragColor = vec4(sky, 1.0);
      }
    `,
  })
  const mesh = new T.Mesh(geo, mat)
  mesh.renderOrder = -10
  return {
    mesh,
    mat,
    dispose() {
      geo.dispose()
      mat.dispose()
    },
  }
}

export function createAtmosphere(scene: T.Scene, renderer: T.WebGLRenderer): AtmosphereHandle {
  // NeutralToneMapping preserves rich fiery metallic orange & warm golden chroma while rolling off HDR sun/flames smoothly!
  renderer.toneMapping = T.NeutralToneMapping
  renderer.toneMappingExposure = 1.04
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = T.PCFSoftShadowMap

  const ibl = createMediterraneanIbl(renderer)
  scene.environment = ibl.envMap
  scene.environmentIntensity = 0.72

  // Warm golden-coastal atmospheric perspective (aerial depth across cliffs, village & lighthouse headland)
  const aerial = new T.FogExp2(FOG_COLOR.getHex(), 0.00392)
  scene.fog = aerial

  // Low golden late-afternoon Mediterranean sun casting crisp soft-edged sculpting shadows (tightened 24m frustum eliminates jaggies!)
  const sunLight = new T.DirectionalLight(0xffce8a, 3.58)
  sunLight.castShadow = true
  sunLight.shadow.mapSize.set(2048, 2048)
  sunLight.shadow.bias = -0.00024
  sunLight.shadow.normalBias = 0.022
  sunLight.shadow.radius = 2.8
  const frustum = 24
  Object.assign(sunLight.shadow.camera, {
    left: -frustum,
    right: frustum,
    top: frustum,
    bottom: -frustum,
    near: 2,
    far: 145,
  })
  scene.add(sunLight, sunLight.target)

  // Luminous warm-neutral Riviera sky-ground hemisphere bounce so chase tarmac & cliff shadows NEVER crush to navy-black!
  const hemiLight = new T.HemisphereLight(0xcdddf3, 0xb18770, 1.29)
  scene.add(hemiLight)

  // Balanced cool-neutral Riviera sea-sky fill opposite the sun (clean readable shadows without oversaturated indigo!)
  const skyFill = new T.DirectionalLight(0xffecdb, .93)
  skyFill.position.set(34, 22, 26)
  scene.add(skyFill)

  // Subtle warm limestone cliff/road grazing bounce lifting underbody suspension & tire tread detail
  const bounceLight = new T.DirectionalLight(0xe8ad74, 0.53)
  bounceLight.position.set(-14, 7, 22)
  scene.add(bounceLight)

  const sky = buildSkyDome()
  scene.add(sky.mesh)

  const texelWorld = (frustum * 2) / 2048
  const sunOffset = SUN_DIRECTION.clone().multiplyScalar(68)

  return {
    sunLight,
    hemiLight,
    envMap: ibl.envMap,
    update(time: number, camPos: T.Vector3, heroFocus: T.Vector3, reduced: boolean) {
      aerial.density = .00392 / (1 + .014 * Math.max(0, camPos.y - 11))
      const sx = Math.round(heroFocus.x / texelWorld) * texelWorld
      const sy = Math.round(heroFocus.y / texelWorld) * texelWorld
      const sz = Math.round(heroFocus.z / texelWorld) * texelWorld
      sunLight.target.position.set(sx, sy, sz)
      sunLight.position.set(sx + sunOffset.x, sy + sunOffset.y, sz + sunOffset.z)
      sunLight.target.updateMatrixWorld()

      sky.mesh.position.copy(camPos)
      if (!reduced) {
        sky.mat.uniforms.uTime.value = time
      }
    },
    dispose() {
      sky.dispose()
      ibl.dispose()
      if (scene.environment === ibl.envMap) scene.environment = null
    },
  }
}
