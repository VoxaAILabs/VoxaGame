import * as T from 'three'

// Crisp 11:00 AM Amalfi Coast sun direction: warm front-left elevation sculpting facades, curbs, and hero kart.
export const SUN_DIRECTION = new T.Vector3(-0.42, 0.78, 0.46).normalize()
// Pure luminous sunlit azure horizon shared identically by sky dome, ocean fade, and distance haze (zero seam!).
export const HORIZON_COLOR = new T.Color(0xb4e3fc)
export const FOG_COLOR = new T.Color(0xb4e3fc)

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
      if (dir.y >= 0) {
        // Clear sunlit Riviera azure sky gradient for crisp blue sky reflections & luminous cool shadows
        const elev = clamp01(dir.y)
        const hz = Math.pow(1 - elev, 2.6)
        const mid = Math.pow(1 - elev, 0.85)
        r = 0.08 + mid * 0.24 + hz * 0.46
        g = 0.34 + mid * 0.36 + hz * 0.38
        b = 0.92 + mid * 0.22 + hz * 0.16
        // Focused golden sun disc for crisp specular glints on clearcoat bodywork, chrome & water
        const sunDot = Math.max(0, dir.dot(sun))
        const halo = Math.pow(sunDot, 16) * 0.85
        const core = Math.pow(sunDot, 128) * 11.0
        r += halo * 1.08 + core * 1.12
        g += halo * 0.96 + core * 1.02
        b += halo * 0.74 + core * 0.84
      } else {
        // Bright turquoise Mediterranean sea bounce on -X, warm sunlit ivory limestone bounce on +X
        const down = clamp01(-dir.y)
        const landMix = clamp01(dir.x * 0.6 + 0.5)
        const seaR = 0.06
        const seaG = 0.48
        const seaB = 0.66
        const landR = 0.52
        const landG = 0.44
        const landB = 0.30
        const fade = 0.88 - down * 0.42
        r = (seaR * (1 - landMix) + landR * landMix) * fade
        g = (seaG * (1 - landMix) + landG * landMix) * fade
        b = (seaB * (1 - landMix) + landB * landMix) * fade
      }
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

function buildSkyDome(): { mesh: T.Mesh; dispose(): void } {
  const geo = new T.SphereGeometry(2200, 48, 32)
  const mat = new T.ShaderMaterial({
    side: T.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      uSunDir: { value: SUN_DIRECTION.clone() },
      uZenith: { value: new T.Color(0x1362d6) },
      uMidSky: { value: new T.Color(0x41a8f5) },
      uHorizon: { value: HORIZON_COLOR.clone() },
      uSunHalo: { value: new T.Color(0xfff4d6) },
    },
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uSunDir;
      uniform vec3 uZenith;
      uniform vec3 uMidSky;
      uniform vec3 uHorizon;
      uniform vec3 uSunHalo;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        float y = clamp(d.y, 0.0, 1.0);
        // Pure smooth continuous 11AM Riviera sky gradient: sunlit pale-azure horizon -> luminous azure -> cobalt zenith
        vec3 sky = mix(uHorizon, uMidSky, smoothstep(0.0, 0.28, y));
        sky = mix(sky, uZenith, smoothstep(0.22, 0.85, y));
        // Subtle warm golden glow tightly around the sun direction only
        float sunDot = max(0.0, dot(d, normalize(uSunDir)));
        float mie = pow(sunDot, 22.0) * 0.24 + pow(sunDot, 160.0) * 0.68;
        sky += uSunHalo * mie;
        // Exact continuous match at and below d.y = 0 so distant ocean dissolves seamlessly with zero sky arc!
        if (d.y < 0.0) {
          sky = uHorizon;
        }
        gl_FragColor = vec4(sky, 1.0);
      }
    `,
  })
  const mesh = new T.Mesh(geo, mat)
  mesh.renderOrder = -10
  return {
    mesh,
    dispose() {
      geo.dispose()
      mat.dispose()
    },
  }
}

// Bright sunlit Amalfi cumulus cloud formations with crisp cream tops and soft sky-blue undersides.
function buildCumulusDeck(): { group: T.Group; mat: T.ShaderMaterial; dispose(): void } {
  const group = new T.Group()
  let seed = 8191
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }

  const unit = new T.IcosahedronGeometry(1, 2)
  const uPos = unit.getAttribute('position')
  const uNorm = unit.getAttribute('normal')

  const p: number[] = []
  const n: number[] = []
  const c: number[] = []
  const idx: number[] = []
  const v = new T.Vector3()
  const nv = new T.Vector3()
  const mat4 = new T.Matrix4()
  const nMat = new T.Matrix3()

  function addPuff(
    cx: number, cy: number, cz: number,
    sx: number, sy: number, sz: number,
    ry: number, localH: number, variant: number,
  ) {
    mat4.makeRotationY(ry).scale(new T.Vector3(sx, sy, sz)).setPosition(cx, cy, cz)
    nMat.getNormalMatrix(mat4)
    const base = p.length / 3
    for (let j = 0; j < uPos.count; j++) {
      v.fromBufferAttribute(uPos, j)
      const py = v.y < 0 ? v.y * 0.40 : v.y
      const bump = 1 + 0.10 * Math.sin(v.x * 3.7 + variant * 5) * Math.cos(v.z * 3.3 - variant * 4)
      v.set(v.x * bump, py * bump, v.z * bump).applyMatrix4(mat4)
      p.push(v.x, v.y, v.z)
      nv.fromBufferAttribute(uNorm, j).applyNormalMatrix(nMat).normalize()
      n.push(nv.x, nv.y, nv.z)
      const hNorm = clamp01((py + 0.5) * 0.65 + localH * 0.35)
      c.push(hNorm, clamp01(0.5 + nv.y * 0.5), variant)
    }
    if (unit.index) {
      for (let j = 0; j < unit.index.count; j++) idx.push(base + unit.index.getX(j))
    } else {
      for (let j = 0; j < uPos.count; j++) idx.push(base + j)
    }
  }

  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * Math.PI * 2 + (rand() - 0.5) * 0.14
    const dist = 300 + rand() * 180
    const alt = 58 + rand() * 64
    const cx = Math.sin(a) * dist
    const cz = Math.cos(a) * dist
    const puffs = 5 + Math.floor(rand() * 4)
    const scale = 1.25 + rand() * 0.95
    const dirX = Math.cos(a)
    const dirZ = -Math.sin(a)
    for (let k = 0; k < puffs; k++) {
      const t = (k / (puffs - 1) - 0.5) * 2
      const span = t * (17 + rand() * 7) * scale
      const depth = (rand() - 0.5) * 9 * scale
      const arch = Math.max(0, 1 - t * t)
      const rx = (8.5 + arch * 8 + rand() * 4) * scale
      const ry = (4.4 + arch * 7.2 + rand() * 2.5) * scale
      const rz = (7.2 + arch * 5 + rand() * 3) * scale
      addPuff(
        cx + dirX * span + Math.sin(a) * depth,
        alt + arch * 4.8 * scale + (rand() - 0.5) * 2.0,
        cz + dirZ * span + Math.cos(a) * depth,
        rx, ry, rz, a + rand(), arch, rand(),
      )
    }
  }

  unit.dispose()
  const geo = new T.BufferGeometry()
  geo.setAttribute('position', new T.Float32BufferAttribute(p, 3))
  geo.setAttribute('normal', new T.Float32BufferAttribute(n, 3))
  geo.setAttribute('color', new T.Float32BufferAttribute(c, 3))
  geo.setIndex(idx)

  const mat = new T.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    fog: false,
    uniforms: {
      uSunDir: { value: SUN_DIRECTION.clone() },
      uHorizon: { value: HORIZON_COLOR.clone() },
    },
    vertexShader: `
      attribute vec3 color;
      varying vec3 vWorldNormal;
      varying vec3 vWorldPos;
      varying vec3 vCloudData;
      void main() {
        vCloudData = color;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vWorldNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform vec3 uSunDir;
      uniform vec3 uHorizon;
      varying vec3 vWorldNormal;
      varying vec3 vWorldPos;
      varying vec3 vCloudData;
      void main() {
        vec3 N = normalize(vWorldNormal);
        vec3 L = normalize(uSunDir);
        vec3 V = normalize(cameraPosition - vWorldPos);
        float ndl = dot(N, L) * 0.5 + 0.5;
        float top = clamp(vCloudData.x * 0.72 + (N.y * 0.5 + 0.5) * 0.28, 0.0, 1.0);
        // Clean airy sunlit summer cumulus: warm cream-white crowns, luminous sky-azure undersides
        vec3 shadowCol = vec3(0.68, 0.82, 0.96);
        vec3 midCol = vec3(0.91, 0.95, 0.98);
        vec3 litCol = vec3(0.98, 0.97, 0.93);
        vec3 col = mix(shadowCol, midCol, smoothstep(0.16, 0.62, top));
        col = mix(col, litCol, smoothstep(0.42, 0.92, ndl * 0.68 + top * 0.32));
        float dist = length(vWorldPos.xz - cameraPosition.xz);
        float haze = smoothstep(320.0, 680.0, dist);
        col = mix(col, uHorizon, haze * 0.52);
        float edgeSoft = smoothstep(0.05, 0.42, abs(dot(N, V)));
        float alpha = clamp((0.88 - haze * 0.35) * mix(0.65, 1.0, edgeSoft), 0.0, 0.92);
        gl_FragColor = vec4(col, alpha);
      }
    `,
  })

  const mesh = new T.Mesh(geo, mat)
  mesh.renderOrder = -5
  group.add(mesh)
  return {
    group,
    mat,
    dispose() {
      geo.dispose()
      mat.dispose()
    },
  }
}

export function createAtmosphere(scene: T.Scene, renderer: T.WebGLRenderer): AtmosphereHandle {
  // Khronos PBR Neutral tone mapping rolls off sunlit highlights cleanly while preserving vibrant
  // citrus orange, sunny gold, racing red, and azure chroma (eliminates ACES orange-to-peach washout!).
  renderer.toneMapping = T.NeutralToneMapping
  renderer.toneMappingExposure = 1.02
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = T.PCFSoftShadowMap

  // Matched bright Mediterranean sky IBL via PMREMGenerator.
  const ibl = createMediterraneanIbl(renderer)
  scene.environment = ibl.envMap
  scene.environmentIntensity = 0.62

  // Crisp light azure coastal aerial perspective (preserves crystal-clear mid-range village vibrancy).
  scene.fog = new T.FogExp2(FOG_COLOR.getHex(), 0.00175)

  // Bright 11:00 AM warm Amalfi sunlight casting crisp sculpting shadows.
  const sunLight = new T.DirectionalLight(0xfff5de, 2.55)
  sunLight.castShadow = true
  sunLight.shadow.mapSize.set(2048, 2048)
  sunLight.shadow.bias = -0.00038
  sunLight.shadow.normalBias = 0.032
  const frustum = 30
  Object.assign(sunLight.shadow.camera, {
    left: -frustum,
    right: frustum,
    top: frustum,
    bottom: -frustum,
    near: 2,
    far: 125,
  })
  scene.add(sunLight, sunLight.target)

  // Luminous Riviera sky-azure hemisphere light + warm sunlit limestone bounce (shadows glow cool blue!).
  const hemiLight = new T.HemisphereLight(0x7ac7ff, 0xd8a872, 1.08)
  scene.add(hemiLight)

  // Subtle azure sea-sky fill opposite the sun so shadowed facades & kart undersides stay clean & luminous.
  const skyFill = new T.DirectionalLight(0x74c2ff, 0.56)
  skyFill.position.set(22, 16, -28)
  scene.add(skyFill)

  const sky = buildSkyDome()
  const clouds = buildCumulusDeck()
  scene.add(sky.mesh, clouds.group)

  const texelWorld = (frustum * 2) / 2048
  const sunOffset = SUN_DIRECTION.clone().multiplyScalar(56)

  return {
    sunLight,
    hemiLight,
    envMap: ibl.envMap,
    update(time: number, camPos: T.Vector3, heroFocus: T.Vector3, reduced: boolean) {
      const sx = Math.round(heroFocus.x / texelWorld) * texelWorld
      const sy = Math.round(heroFocus.y / texelWorld) * texelWorld
      const sz = Math.round(heroFocus.z / texelWorld) * texelWorld
      sunLight.target.position.set(sx, sy, sz)
      sunLight.position.set(sx + sunOffset.x, sy + sunOffset.y, sz + sunOffset.z)
      sunLight.target.updateMatrixWorld()

      sky.mesh.position.copy(camPos)
      clouds.group.position.set(camPos.x, 0, camPos.z)
      if (!reduced) {
        clouds.group.rotation.y = time * 0.004
      }
    },
    dispose() {
      sky.dispose()
      clouds.dispose()
      ibl.dispose()
      if (scene.environment === ibl.envMap) scene.environment = null
    },
  }
}
