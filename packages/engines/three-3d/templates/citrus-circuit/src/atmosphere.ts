import * as T from 'three'

export const SUN_DIRECTION = new T.Vector3(-0.48, 0.70, 0.53).normalize()
export const FOG_COLOR = new T.Color(0xc5e5f6)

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
    const theta = (1 - v) * Math.PI // 0 = +Y zenith, PI = -Y nadir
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
        // Upper hemisphere: radiant Riviera sky gradient
        const elev = clamp01(dir.y)
        const hz = Math.pow(1 - elev, 2.2)
        const mid = Math.pow(1 - elev, 0.7)
        // Zenith deep cobalt -> cerulean -> warm sunlit coastal horizon
        r = 0.14 + mid * 0.42 + hz * 0.68
        g = 0.36 + mid * 0.48 + hz * 0.52
        b = 0.88 + mid * 0.25 + hz * 0.24
        // Warm golden solar aureole + crisp specular sun disc for metallic/clearcoat glints
        const sunDot = Math.max(0, dir.dot(sun))
        const halo = Math.pow(sunDot, 10) * 1.15
        const core = Math.pow(sunDot, 96) * 9.5
        r += halo * 1.15 + core * 1.12
        g += halo * 0.92 + core * 0.96
        b += halo * 0.58 + core * 0.72
        // Soft sunlit cumulus bounce band around horizon
        const cloudBand = Math.exp(-Math.pow((elev - 0.16) / 0.11, 2)) * 0.22
        r += cloudBand * 1.05
        g += cloudBand * 0.98
        b += cloudBand * 0.88
      } else {
        // Lower hemisphere: turquoise Mediterranean sea bounce on -X, warm limestone/terracotta village bounce on +X
        const down = clamp01(-dir.y)
        const landMix = clamp01(dir.x * 0.6 + 0.5)
        const seaR = 0.10
        const seaG = 0.42
        const seaB = 0.54
        const landR = 0.44
        const landG = 0.34
        const landB = 0.24
        const fade = 0.85 - down * 0.45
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
  const geo = new T.SphereGeometry(960, 48, 32)
  const mat = new T.ShaderMaterial({
    side: T.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      uSunDir: { value: SUN_DIRECTION.clone() },
      uZenith: { value: new T.Color(0x1b6ed0) },
      uMidSky: { value: new T.Color(0x5ab7f3) },
      uHorizon: { value: FOG_COLOR.clone() },
      uWarmHorizon: { value: new T.Color(0xffebc2) },
      uSunColor: { value: new T.Color(0xfff4d6) },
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
      uniform vec3 uWarmHorizon;
      uniform vec3 uSunColor;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        float y = clamp(d.y, 0.0, 1.0);
        // Rayleigh sky ramp: horizon -> cerulean -> cobalt zenith
        vec3 sky = mix(uHorizon, uMidSky, smoothstep(0.0, 0.28, y));
        sky = mix(sky, uZenith, smoothstep(0.22, 0.88, y));
        // Subtle warm coastal horizon glow toward the afternoon sun azimuth
        float sunDot = max(0.0, dot(d, normalize(uSunDir)));
        float hzGlow = pow(1.0 - y, 4.5) * (0.32 + 0.68 * pow(sunDot, 2.2));
        sky = mix(sky, uWarmHorizon, clamp(hzGlow * 0.58, 0.0, 0.65));
        // Soft Mie halo + gentle unclipped solar disk
        float mie = pow(sunDot, 16.0) * 0.34 + pow(sunDot, 140.0) * 0.85;
        sky += uSunColor * mie;
        // Blend slightly below horizon into sea-mist tone for seamless ocean transition
        if (d.y < 0.0) {
          sky = mix(uHorizon, vec3(0.45, 0.72, 0.86), clamp(-d.y * 4.0, 0.0, 1.0));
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

// Soft sunlit Mediterranean cumulus clouds with warm tops, cool azure-violet undersides,
// and sun-facing silver rim (zero flat clipped-white low-poly spheres).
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
  const c: number[] = [] // R: local height 0..1, G: puff center factor, B: cloud variant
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
      // Gently flatten cloud base for authentic flat-bottomed fair-weather Mediterranean cumulus
      const py = v.y < 0 ? v.y * 0.42 : v.y
      // Soft organic bumpiness per vertex
      const bump = 1 + 0.11 * Math.sin(v.x * 3.7 + variant * 5) * Math.cos(v.z * 3.3 - variant * 4)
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

  // Ring of 26 sculpted multi-puff cumulus formations framing the bay horizon
  for (let i = 0; i < 26; i++) {
    const a = (i / 26) * Math.PI * 2 + (rand() - 0.5) * 0.14
    const dist = 240 + rand() * 145
    const alt = 38 + rand() * 52
    const cx = Math.sin(a) * dist
    const cz = Math.cos(a) * dist
    const puffs = 5 + Math.floor(rand() * 4)
    const scale = 1.15 + rand() * 0.95
    const dirX = Math.cos(a)
    const dirZ = -Math.sin(a)
    for (let k = 0; k < puffs; k++) {
      const t = (k / (puffs - 1) - 0.5) * 2
      const span = t * (16 + rand() * 7) * scale
      const depth = (rand() - 0.5) * 9 * scale
      const arch = Math.max(0, 1 - t * t)
      const rx = (8 + arch * 8 + rand() * 4) * scale
      const ry = (4.2 + arch * 6.8 + rand() * 2.5) * scale
      const rz = (7 + arch * 5 + rand() * 3) * scale
      addPuff(
        cx + dirX * span + Math.sin(a) * depth,
        alt + arch * 4.5 * scale + (rand() - 0.5) * 2.2,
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
      uFogColor: { value: FOG_COLOR.clone() },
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
      uniform vec3 uFogColor;
      varying vec3 vWorldNormal;
      varying vec3 vWorldPos;
      varying vec3 vCloudData;
      void main() {
        vec3 N = normalize(vWorldNormal);
        vec3 L = normalize(uSunDir);
        vec3 V = normalize(cameraPosition - vWorldPos);
        float ndl = dot(N, L) * 0.5 + 0.5;
        float top = clamp(vCloudData.x * 0.72 + (N.y * 0.5 + 0.5) * 0.28, 0.0, 1.0);
        // Warm cream sunlit top, soft lavender-blue shadowed underside (zero harsh 1.0 white clipping)
        vec3 shadowCol = vec3(0.67, 0.77, 0.89);
        vec3 midCol = vec3(0.89, 0.91, 0.93);
        vec3 litCol = vec3(0.97, 0.94, 0.86);
        vec3 col = mix(shadowCol, midCol, smoothstep(0.18, 0.65, top));
        col = mix(col, litCol, smoothstep(0.45, 0.95, ndl * 0.7 + top * 0.3));
        // Subtle warm silver lining when viewed near sun direction
        float rim = pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 2.4) * pow(max(0.0, dot(-V, L)), 2.0);
        col += vec3(0.16, 0.13, 0.08) * rim;
        // Atmospheric perspective fade at extreme distance
        float dist = length(vWorldPos.xz - cameraPosition.xz);
        float haze = smoothstep(230.0, 520.0, dist);
        col = mix(col, uFogColor, haze * 0.55);
        float edgeSoft = smoothstep(0.04, 0.36, abs(dot(N, V)));
        float alpha = clamp((0.88 - haze * 0.35) * mix(0.68, 1.0, edgeSoft), 0.0, 0.92);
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
  // Calibrated ACES Filmic tone mapping for smooth sunlit highlight roll-off (no chalky clipping).
  renderer.toneMapping = T.ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.02
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = T.PCFSoftShadowMap

  // Matched procedural Mediterranean IBL via PMREMGenerator.
  const ibl = createMediterraneanIbl(renderer)
  scene.environment = ibl.envMap
  scene.environmentIntensity = 0.86

  // Crisp atmospheric coastal haze tuned to preserve near/mid racing clarity while softening distant cliffs.
  scene.fog = new T.FogExp2(FOG_COLOR.getHex(), 0.0029)

  // Golden afternoon Mediterranean sun casting sculpting raking shadows.
  const sunLight = new T.DirectionalLight(0xfff0d2, 2.75)
  sunLight.castShadow = true
  sunLight.shadow.mapSize.set(2048, 2048)
  sunLight.shadow.bias = -0.00038
  sunLight.shadow.normalBias = 0.032
  const frustum = 28
  Object.assign(sunLight.shadow.camera, {
    left: -frustum,
    right: frustum,
    top: frustum,
    bottom: -frustum,
    near: 2,
    far: 120,
  })
  scene.add(sunLight, sunLight.target)

  // Cool azure Mediterranean sky fill + warm terracotta/limestone ground bounce.
  const hemiLight = new T.HemisphereLight(0xc2e4ff, 0xa87d52, 0.96)
  scene.add(hemiLight)

  // Subtle cool sea-bounce rim light from opposite the sun so shadowed forms retain rich depth.
  const seaBounce = new T.DirectionalLight(0x88d4f4, 0.45)
  seaBounce.position.set(18, 12, -26)
  scene.add(seaBounce)

  const sky = buildSkyDome()
  const clouds = buildCumulusDeck()
  scene.add(sky.mesh, clouds.group)

  const texelWorld = (frustum * 2) / 2048
  const sunOffset = SUN_DIRECTION.clone().multiplyScalar(54)

  return {
    sunLight,
    hemiLight,
    envMap: ibl.envMap,
    update(time: number, camPos: T.Vector3, heroFocus: T.Vector3, reduced: boolean) {
      // Snap directional shadow target to shadow-texel grid to eliminate shadow crawl at 120Hz.
      const sx = Math.round(heroFocus.x / texelWorld) * texelWorld
      const sy = Math.round(heroFocus.y / texelWorld) * texelWorld
      const sz = Math.round(heroFocus.z / texelWorld) * texelWorld
      sunLight.target.position.set(sx, sy, sz)
      sunLight.position.set(sx + sunOffset.x, sy + sunOffset.y, sz + sunOffset.z)
      sunLight.target.updateMatrixWorld()

      sky.mesh.position.copy(camPos)
      clouds.group.position.set(camPos.x, 0, camPos.z)
      if (!reduced) {
        clouds.group.rotation.y = time * 0.0045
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
