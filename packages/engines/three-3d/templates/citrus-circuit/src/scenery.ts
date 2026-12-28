import * as T from 'three'
import { pos, heading, length, gate } from './race'
import { PIER_CENTER_S, PIER_OPEN_MAX, PIER_OPEN_MIN } from './road'
import { HILL_PATHS, ISLETS, SEA_LEVEL, distanceToHillPath, sampleTerrainHeight, sampleTrackRelation } from './terrain'
import { SUN_DIRECTION } from './atmosphere'
import { applyWorldBreakup, type CitrusTextures } from './textures'

const { PI, sin, cos, abs } = Math
const D = [-1, 1] as const
const tau = PI * 2

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function makeRand(seedInit: number) {
  let seed = seedInit >>> 0
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
}

interface Bucket {
  p: number[]
  n: number[]
  c: number[]
  uv: number[]
  i: number[]
}

function createBucket(): Bucket {
  return { p: [], n: [], c: [], uv: [], i: [] }
}

function buildBucket(
  b: Bucket,
  mat: T.Material,
  parent: T.Object3D,
  castShadow = true,
  receiveShadow = true,
): T.Mesh | null {
  if (!b.p.length) return null
  const g = new T.BufferGeometry()
  g.setAttribute('position', new T.Float32BufferAttribute(b.p, 3))
  g.setAttribute('normal', new T.Float32BufferAttribute(b.n, 3))
  g.setAttribute('color', new T.Float32BufferAttribute(b.c, 3))
  g.setAttribute('uv', new T.Float32BufferAttribute(b.uv, 2))
  g.setIndex(b.i)
  const m = new T.Mesh(g, mat)
  m.castShadow = castShadow
  m.receiveShadow = receiveShadow
  parent.add(m)
  return m
}

// The citrus crown core provides depth behind the open sprays.
function createLeafTuftGeo(wobble: number, seedInit: number): T.BufferGeometry {
  const g = new T.SphereGeometry(1, 12, 9)
  const p = g.getAttribute('position')
  for (let k = 0; k < p.count; k++) {
    const x = p.getX(k)
    const y = p.getY(k)
    const z = p.getZ(k)
    const w =
      1 +
      wobble *
        (sin(x * 4.2 + seedInit) * cos(z * 3.9 - seedInit * 0.7) * 0.62 +
          sin(y * 4.8 + x * 2.4 + seedInit * 1.3) * 0.38)
    p.setXYZ(k, x * w, y * w, z * w)
  }
  g.computeVertexNormals()
  return g
}

// Narrow bent blades leave space for backlight between the seed heads.
function createGrassTuftGeo(): T.BufferGeometry {
  const pos: number[] = [],
    uv: number[] = [],
    indices: number[] = []
  const jitter = makeRand(6584)
  for (let blade = 0; blade < 29; blade++) {
    const a = blade * 2.4
    const height = 0.38 + jitter() * 0.54
    const width = 0.009 + jitter() * 0.01
    const bend = 0.2 + jitter() * 0.62
    const offset = jitter() * 0.18
    for (let i = 0; i <= 4; i++) {
      const t = i * 0.25
      const r = offset + bend * t * t
      const base = pos.length / 3
      for (const side of D) {
        const w = width * side * (1 - 0.97 * t)
        pos.push(r * cos(a) - w * sin(a) + t * t * 0.185, height * (t - 0.38 * bend * t * t), r * sin(a) + w * cos(a))
        uv.push(0.5 + side * 0.5, t)
      }
      if (i) indices.push(base - 2, base - 1, base, base, base - 1, base + 1)
    }
  }
  const g = new T.BufferGeometry()
  g.setAttribute('position', new T.Float32BufferAttribute(pos, 3))
  g.setAttribute('uv', new T.Float32BufferAttribute(uv, 2))
  g.setIndex(indices)
  g.computeVertexNormals()
  return g
}

function createStratifiedRockGeo(seedInit: number): T.BufferGeometry {
  // Follow one set of dipping fracture planes through the full height of
  // each outcrop. Vary bedding along the joint, never per triangle.
  const sides = 34
  const rings = 21
  const posArr: number[] = []
  const idxArr: number[] = []
  const phase = seedInit * 1.82
  for (let r = 0; r < rings; r++) {
    const t = r / (rings - 1)
    const shoulder = 1.12 - .34*t - .38*Math.pow(t,12)
    for (let k = 0; k < sides; k++) {
      const a = k*tau/sides
      const yaw = a + .088*t + .035*sin(3*a+phase)
      const joint = sin(5*yaw + .82*t + phase) + .46*cos(11*yaw+phase)
      const gouge = Math.pow(Math.max(0, 1-abs(joint)*1.62), 2)
      const layer = .032*sin(t*38+2*sin(a)+phase) + .023*sin(9*a+t*28)
      const radius = shoulder * (1 - 0.257 * gouge + 0.089 * sin(4 * a + phase) + 0.048 * sin(7 * yaw - 2 * t) + layer)
      const y = 1.96*t - 1 + .063*sin(3*yaw+phase) + .024*cos(5*a+t*11) + .018*sin(k*3+r)
      const x = Math.sign(cos(yaw))*Math.pow(abs(cos(yaw)),.68)
      const z = Math.sign(sin(yaw))*Math.pow(abs(sin(yaw)),.68)
      posArr.push(x*radius+.29*(t-.5), y, z*radius+.19*(t-.5))
    }
  }
  const topCenter = posArr.length / 3
  posArr.push(0, 0.96, 0)
  const botCenter = posArr.length / 3
  posArr.push(0, -1.0, 0)

  for (let r = 0; r < rings - 1; r++) {
    for (let s = 0; s < sides; s++) {
      const sNext = (s + 1) % sides
      const a = r * sides + s
      const b = r * sides + sNext
      const c = (r + 1) * sides + s
      const d = (r + 1) * sides + sNext
      idxArr.push(a, c, b, b, c, d)
    }
  }
  const topRing = (rings - 1) * sides
  for (let s = 0; s < sides; s++) {
    const sNext = (s + 1) % sides
    idxArr.push(topRing + s, topCenter, topRing + sNext)
    idxArr.push(sNext, botCenter, s)
  }

  const indexed = new T.BufferGeometry()
  indexed.setAttribute('position', new T.Float32BufferAttribute(posArr, 3))
  indexed.setIndex(idxArr)
  indexed.computeVertexNormals()
  return indexed
}

// Exact triangular prism gable geometry in local YZ plane (z in [-0.5,+0.5], y in [0,1], thickness x in [-0.5,+0.5]).
// Eliminates rotated-cone triangular wings jutting outside villa roofs!
function createGablePrismGeo(): T.BufferGeometry {
  const pts: number[] = []
  const uvs: number[] = []
  function tri(a: [number, number, number], b: [number, number, number], c: [number, number, number]) {
    pts.push(...a, ...b, ...c)
    uvs.push(0, 0, 1, 0, 0.5, 1)
  }
  function quad(
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number],
  ) {
    tri(a, b, c)
    tri(a, c, d)
  }
  // +X face (outward normal +X)
  tri([0.5, 0, 0.5], [0.5, 0, -0.5], [0.5, 1, 0])
  // -X face (outward normal -X)
  tri([-0.5, 0, -0.5], [-0.5, 0, 0.5], [-0.5, 1, 0])
  // Sloped roof caps + bottom
  quad([-0.5, 0, 0.5], [0.5, 0, 0.5], [0.5, 1, 0], [-0.5, 1, 0])
  quad([0.5, 0, -0.5], [-0.5, 0, -0.5], [-0.5, 1, 0], [0.5, 1, 0])
  quad([-0.5, 0, -0.5], [0.5, 0, -0.5], [0.5, 0, 0.5], [-0.5, 0, 0.5])
  const g = new T.BufferGeometry()
  g.setAttribute('position', new T.Float32BufferAttribute(pts, 3))
  g.setAttribute('uv', new T.Float32BufferAttribute(uvs, 2))
  g.computeVertexNormals()
  return g
}

// Curved billowing triangular sail geometry with realistic camber.
function createSailGeo(width: number, height: number, camber: number, side: number): T.BufferGeometry {
  const segU = 6
  const segV = 8
  const p: number[] = []
  const uv: number[] = []
  const idx: number[] = []
  for (let iv = 0; iv <= segV; iv++) {
    const v = iv / segV
    const span = width * (1 - v * 0.96)
    for (let iu = 0; iu <= segU; iu++) {
      const u = iu / segU
      const x = side * (0.12 + u * span)
      const y = 1.05 + v * height
      const belly = sin(u * PI) * sin(v * PI) * camber
      p.push(x, y, belly)
      uv.push(u, v)
    }
  }
  const stride = segU + 1
  for (let iv = 0; iv < segV; iv++) {
    for (let iu = 0; iu < segU; iu++) {
      const a = iv * stride + iu
      const b = a + 1
      const c = a + stride
      const d = c + 1
      idx.push(a, b, c, b, d, c)
    }
  }
  const g = new T.BufferGeometry()
  g.setAttribute('position', new T.Float32BufferAttribute(p, 3))
  g.setAttribute('uv', new T.Float32BufferAttribute(uv, 2))
  g.setIndex(idx)
  g.computeVertexNormals()
  return g
}

export interface SceneryHandle {
  update(time: number, front: boolean, reduced: boolean): void
  setBanner(title: string): void
  dispose(): void
}

export function buildMediterraneanScenery(
  scene: T.Scene,
  textures: CitrusTextures,
  title: string,
  canvasTex: (w: number, h: number, fn: (c: CanvasRenderingContext2D) => void) => T.CanvasTexture,
  markReef: (x: number, z: number, radius: number) => void,
): SceneryHandle {
  const disposables: Array<{ dispose(): void }> = []
  const rand = makeRand(2323)
  const worldGroup = new T.Group()
  const gateSet = new T.Group()
  scene.add(worldGroup, gateSet)

  // --- Shared Sunlit Stylized-Realistic PBR Material Buckets ---
  const stuccoMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.stucco.map,
      normalMap: textures.stucco.normalMap,
      normalScale: new T.Vector2(0.55, 0.55),
      roughnessMap: textures.stucco.roughnessMap,
      roughness: 0.88,
      metalness: 0.0,
      vertexColors: true,
    }),
    { scale: 0.38, colorStrength: 0.166, roughStrength: 0.125, sunHighlightWarmth: 0.08 },
  )

  const roofMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.terracotta.map,
      normalMap: textures.terracotta.normalMap,
      normalScale: new T.Vector2(1.15, 1.15),
      roughnessMap: textures.terracotta.roughnessMap,
      roughness: 0.82,
      metalness: 0.02,
      vertexColors: true,
    }),
    { scale: 0.41, colorStrength: 0.14, roughStrength: 0.13 },
  )

  const stoneMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.masonry.map,
      normalMap: textures.masonry.normalMap,
      normalScale: new T.Vector2(0.85, 0.85),
      roughnessMap: textures.masonry.roughnessMap,
      roughness: 0.88,
      metalness: 0.0,
      vertexColors: true,
    }),
    { scale: 0.06, colorStrength: 0.06, roughStrength: 0.08 },
  )

  // TRUE WORLD-SPACE TRIPLANAR COASTAL LIMESTONE CLIFF MATERIAL:
  // Projects high-frequency limestone strata & fracture relief across XY/YZ/XZ planes by abs(worldNormal)^4 ->
  // 0% UV stretching, 0% pixelated mosaic blocks, crisp sunlit golden faces & cool Mediterranean crevices!
  const rockMat = new T.MeshStandardMaterial({
    roughness: 0.90,
    metalness: 0.0,
    vertexColors: true,
  })
  rockMat.customProgramCacheKey = () => 'citrus-coastal-limestone-triplanar-v5'
  rockMat.onBeforeCompile = (shader) => {
    shader.uniforms.uSunDir = { value: SUN_DIRECTION.clone() }
    shader.uniforms.uRockMap = { value: textures.karst }
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vRockWorldPos;
        varying vec3 vRockWorldNorm;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 rwp = modelMatrix * vec4(transformed, 1.0);
        vRockWorldPos = rwp.xyz;
        vRockWorldNorm = normalize(mat3(modelMatrix) * objectNormal);`,
      )
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec3 uSunDir;
        uniform sampler2D uRockMap;
        varying vec3 vRockWorldPos;
        varying vec3 vRockWorldNorm;
        vec3 sampleTriplanar(sampler2D tex, vec3 wp, vec3 wN, float scale) {
          vec3 w = pow(abs(wN), vec3(4.0));
          w /= (w.x + w.y + w.z + 1e-5);
          vec3 cx = texture2D(tex, wp.zy * scale).rgb;
          vec3 cy = texture2D(tex, wp.xz * scale).rgb;
          vec3 cz = texture2D(tex, wp.xy * scale).rgb;
          return cx * w.x + cy * w.y + cz * w.z;
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        vec3 wN = normalize(vRockWorldNorm);
        // High-contrast dual-scale world-space triplanar limestone strata & fracture relief (crisp even at 6m close-up!)
        vec3 triMacro = sampleTriplanar(uRockMap, vRockWorldPos, wN, 0.112);
        vec3 triFine = sampleTriplanar(uRockMap, vRockWorldPos + vec3(4.3, 1.7, -2.9), wN, 0.378);
        vec3 triTex = mix(triMacro, triFine, 0.42);
        float sunFace = clamp(dot(wN, normalize(uSunDir)) * 0.5 + 0.5, 0.0, 1.0);
        vec3 rockTint = mix(vec3(0.80, 0.85, 0.94), vec3(1.16, 1.00, 0.82), sunFace);
        // Natural sun-baked Mediterranean olive scrub/moss strictly on flat upper cliff shelves
        float ledgeMoss = smoothstep(0.68, 0.92, wN.y) * smoothstep(0.8, 4.2, vRockWorldPos.y);
        vec3 finalRock = mix(triTex * rockTint, vec3(0.34, 0.43, 0.24), ledgeMoss * 0.45);
        // Deep wet dark tidal waterline band smoothly grounding cliffs into the Mediterranean sea!
        float wetBand = 1.0 - smoothstep(${(SEA_LEVEL - 0.15).toFixed(2)}, ${(SEA_LEVEL + 1.25).toFixed(2)}, vRockWorldPos.y);
        float seam = abs(fract(vRockWorldPos.y*.83+vRockWorldPos.x*.18+triMacro.r*.145)-.5);
        float stratification = .81 + .23*smoothstep(.008,.062,seam);
        diffuseColor.rgb *= finalRock * stratification * 1.09 * mix(1.0,.44,wetBand*.88);`,
      )
      .replace(
        '#include <opaque_fragment>',
        `float bounce = (1.-smoothstep(10.,44.,length(vViewPosition))) * (1.-wetBand);
        outgoingLight += diffuseColor.rgb * vec3(.47,.39,.303)*bounce;
        #include <opaque_fragment>`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        vec3 wNb = normalize(vRockWorldNorm);
        float hRk = dot(sampleTriplanar(uRockMap, vRockWorldPos, wNb, 0.24), vec3(0.333)) * 0.62 +
                    dot(sampleTriplanar(uRockMap, vRockWorldPos + vec3(2.1, 5.7, 3.3), wNb, 0.68), vec3(0.333)) * 0.38;
        vec3 rkDx = dFdx(vViewPosition);
        vec3 rkDy = dFdy(vViewPosition);
        vec3 rkGrad = normalize(cross(rkDy, normal) * dFdx(hRk) + cross(normal, rkDx) * dFdy(hRk) + vec3(1e-6));
        // Preserve flat breaks in the bedding between the broader smooth lobes.
        vec3 plane = normalize(cross(dFdx(vViewPosition),dFdy(vViewPosition)));
        normal = normalize(mix(normal,plane,.27) - rkGrad * .148);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        float wetR = 1.0 - smoothstep(${(SEA_LEVEL - 0.15).toFixed(2)}, ${(SEA_LEVEL + 1.05).toFixed(2)}, vRockWorldPos.y);
        roughnessFactor = mix(roughnessFactor, 0.26, wetR * 0.80);`,
      )
  }

  const woodMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.wood.map,
      normalMap: textures.wood.normalMap,
      normalScale: new T.Vector2(0.75, 0.75),
      roughnessMap: textures.wood.roughnessMap,
      roughness: 0.80,
      metalness: 0.02,
      vertexColors: true,
    }),
    { scale: 0.15, colorStrength: 0.06, roughStrength: 0.08 },
  )

  const breezeUniform = { value: 0 }
  const breezeAmpUniform = { value: 1 }

  const foliageMat = new T.MeshStandardMaterial({
    map: textures.foliage.map,
    normalMap: textures.foliage.normalMap,
    normalScale: new T.Vector2(0.78, 0.78),
    roughnessMap: textures.foliage.roughnessMap,
    roughness: 0.86,
    metalness: 0.0,
    envMapIntensity: 0.36,
    vertexColors: true,
  })
  // Golden-hour breeze sway + warm sunlit olive-gold canopy backlighting & deep cool pine shadow undersides!
  foliageMat.customProgramCacheKey = () => 'citrus-foliage-golden-v3'
  foliageMat.onBeforeCompile = (shader) => {
    shader.uniforms.uBreezeTime = breezeUniform
    shader.uniforms.uBreezeAmp = breezeAmpUniform
    shader.uniforms.uSunDir = { value: SUN_DIRECTION.clone() }
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uBreezeTime;
        uniform float uBreezeAmp;
        varying vec3 vLeafWorldNorm;
        varying vec3 vLeafWorldPos;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        float swayPhase = position.x * 0.42 + position.z * 0.37 + position.y * 0.25;
        float swayHeight = smoothstep(0.6, 4.5, position.y);
        float sway = sin(uBreezeTime * 1.9 + swayPhase) * 0.065 * swayHeight * uBreezeAmp;
        transformed.x += sway;
        transformed.z += cos(uBreezeTime * 1.45 + swayPhase * 1.2) * 0.048 * swayHeight * uBreezeAmp;
        vLeafWorldNorm = normalize(mat3(modelMatrix) * objectNormal);
        vLeafWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`,
      )
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec3 uSunDir;
        varying vec3 vLeafWorldNorm;
        varying vec3 vLeafWorldPos;`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        // Warm golden sunlit leaf crowns & cool deep pine-teal shadowed undersides
        float crownLit = smoothstep(-0.30, 0.78, vLeafWorldNorm.y);
        float sunFace = clamp(dot(normalize(vLeafWorldNorm), normalize(uSunDir)) * 0.5 + 0.5, 0.0, 1.0);
        vec3 leafGrad = mix(vec3(0.62, 0.78, 0.86), vec3(1.18, 1.04, 0.72), clamp(crownLit * 0.65 + sunFace * 0.35, 0.0, 1.0));
        diffuseColor.rgb *= leafGrad;`,
      )
      .replace(
        '#include <opaque_fragment>',
        `// Translucent golden-hour subsurface backlight glow along sunlit umbrella pine & citrus rims!
        vec3 lv = normalize(cameraPosition - vLeafWorldPos);
        vec3 ls = normalize(uSunDir);
        float backGlow = pow(max(0.0, dot(lv, -ls)), 2.6) * (0.45 + 0.55 * clamp(vLeafWorldNorm.y * 0.5 + 0.5, 0.0, 1.0));
        outgoingLight += diffuseColor.rgb * vec3(1.15, 0.78, 0.28) * backGlow * 0.42;
        #include <opaque_fragment>`,
      )
  }

  const trimMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.stucco.map,
      normalMap: textures.stucco.normalMap,
      normalScale: new T.Vector2(0.32, 0.32),
      roughnessMap: textures.stucco.roughnessMap,
      roughness: 0.56,
      metalness: 0.02,
      vertexColors: true,
    }),
    { scale: 0.2, colorStrength: 0.04, roughStrength: 0.06 },
  )

  // Scatter shallow pits over the peel. Wrapping the height samples keeps
  // the longitude seam continuous, and mipmaps suppress sparkle at speed.
  const peelRand = makeRand(318)
  const peel = canvasTex(256, 128, (ctx) => {
    const field = new Float32Array(256 * 128)
    const index = (x: number, y: number) => (x & 255) + (y & 127) * 256
    for (let n = 0; n < 1540; n++) {
      const px = Math.floor(peelRand() * 256),
        py = Math.floor(peelRand() * 128)
      const depth = 0.18 + 0.62 * peelRand()
      for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) field[index(px + i, py + j)] -= depth * Math.exp(-0.63 * (i * i + j * j))
    }
    const tile = ctx.createImageData(256, 128)
    for (let y = 0; y < 128; y++)
      for (let x = 0; x < 256; x++) {
        const k = index(x, y) * 4
        tile.data[k] = 128 + 123 * (field[index(x - 1, y)] - field[index(x + 1, y)])
        tile.data[k + 1] = 128 + 123 * (field[index(x, y + 1)] - field[index(x, y - 1)])
        tile.data[k + 2] = 240
        tile.data[k + 3] = 255
      }
    ctx.putImageData(tile, 0, 0)
  })
  peel.colorSpace = T.NoColorSpace
  peel.wrapS = T.RepeatWrapping
  disposables.push(peel)
  const fruitMat = new T.MeshPhysicalMaterial({
    normalMap: peel,
    normalScale: new T.Vector2(0.79, 0.79),
    color: 0xffe6c9,
    roughness: 0.49,
    metalness: 0.0,
    clearcoat: 0.14,
    clearcoatRoughness: 0.22,
    vertexColors: true,
  })

  const metalMat = new T.MeshStandardMaterial({
    roughness: 0.32,
    metalness: 0.75,
    vertexColors: true,
  })

  const glassMat = new T.MeshPhysicalMaterial({
    roughness: 0.08,
    metalness: 0.16,
    clearcoat: 1.0,
    clearcoatRoughness: 0.06,
    envMapIntensity: 1.45,
    vertexColors: true,
  })

  const beaconMat = new T.MeshStandardMaterial({
    color: 0xfff5d4,
    emissive: 0xffd262,
    emissiveIntensity: 2.55,
    roughness: 0.20,
    metalness: 0.06,
    toneMapped: false,
  })

  const clothMat = new T.MeshStandardMaterial({
    roughness: 0.84,
    metalness: 0.0,
    side: T.DoubleSide,
    vertexColors: true,
  })
  clothMat.customProgramCacheKey = () => 'citrus-cloth-flutter-v2'
  clothMat.onBeforeCompile = (shader) => {
    shader.uniforms.uBreezeTime = breezeUniform
    shader.uniforms.uBreezeAmp = breezeAmpUniform
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uBreezeTime;
        uniform float uBreezeAmp;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        float fPhase = position.x * 0.85 + position.z * 0.85;
        transformed.z += sin(uBreezeTime * 4.4 + fPhase) * 0.045 * uBreezeAmp;`,
      )
  }

  disposables.push(
    stuccoMat,
    roofMat,
    stoneMat,
    rockMat,
    woodMat,
    foliageMat,
    trimMat,
    fruitMat,
    metalMat,
    glassMat,
    beaconMat,
    clothMat,
  )

  // Reusable primitive geometries
  const cube = new T.BoxGeometry(1, 1, 1)
  const sphereMed = new T.SphereGeometry(1, 14, 10)
  const sphereHi = new T.SphereGeometry(1, 20, 14)
  const torus = new T.TorusGeometry(1, 0.04, 8, 24)
  const leafA = createLeafTuftGeo(0.20, 1.3)
  const leafB = createLeafTuftGeo(0.22, 4.7)
  const grassTuft = createGrassTuftGeo()
  const rockA = createStratifiedRockGeo(2.1)
  const rockB = createStratifiedRockGeo(7.4)
  const gablePrism = createGablePrismGeo()
  const cone8 = new T.ConeGeometry(1, 1, 8)
  const cone12 = new T.ConeGeometry(1, 1, 12)
  const cylCache = new Map<string, T.BufferGeometry>()
  function getCyl(topRatio: number, sides: number): T.BufferGeometry {
    const k = `${topRatio.toFixed(2)}:${sides}`
    let g = cylCache.get(k)
    if (!g) {
      g = new T.CylinderGeometry(topRatio, 1, 1, sides)
      cylCache.set(k, g)
    }
    return g
  }

  const bStucco = createBucket()
  const bRoof = createBucket()
  const bStone = createBucket()
  const bRock = createBucket()
  const bWood = createBucket()
  const bFoliage = createBucket()
  const bNeedles = createBucket()
  const spray = new T.PlaneGeometry(1,1,3,2)
  const sprayP = spray.getAttribute('position')
  for (let k = 0; k < sprayP.count; k++) {
    sprayP.setZ(k, .22 - .55*sprayP.getX(k)**2 - .38*sprayP.getY(k)**2)
  }
  spray.computeVertexNormals()
  const pineMat = new T.MeshStandardMaterial({
    map: textures.needles,
    alphaTest: 0.31,
    side: T.DoubleSide,
    vertexColors: true,
    roughness: 0.85,
    alphaToCoverage: true,
  })
  pineMat.onBeforeCompile = shader => {
    shader.uniforms.pineSun = { value: SUN_DIRECTION }
    shader.fragmentShader =
      'uniform vec3 pineSun;\n' +
      shader.fragmentShader.replace(
        '#include <opaque_fragment>',
        `float through = pow(max(0.,dot(normalize(vViewPosition), -mat3(viewMatrix)*pineSun)),5.);
       outgoingLight += diffuseColor.rgb * (vec3(.22,.21,.145)+vec3(.85,.67,.225)*through);
       #include <opaque_fragment>`)
  }
  disposables.push(spray, pineMat)
  const bTrim = createBucket()
  const bFruit = createBucket()
  const bMetal = createBucket()
  const bGlass = createBucket()
  const bBeacon = createBucket()
  const bCloth = createBucket()

  const gStone = createBucket()
  const gTrim = createBucket()
  const gMetal = createBucket()
  const gFruit = createBucket()
  const gFoliage = createBucket()

  const origin = new T.Matrix4()
  const tmpM = new T.Matrix4()
  const tmpN = new T.Matrix3()
  const tmpV = new T.Vector3()
  const tmpNV = new T.Vector3()
  const tmpCol = new T.Color()

  function setFrame(x = 0, y = 0, z = 0, ry = 0) {
    origin.makeRotationY(ry).setPosition(x, y, z)
  }

  function placeOnTrack(s: number, lat = 0, dy = 0, yawOffset = 0, useTerrain = false) {
    const v = pos(s, lat, 0)
    const y = (useTerrain ? sampleTerrainHeight(v.x, v.z) : v.y) + dy
    setFrame(v.x, y, v.z, heading(s) + yawOffset)
  }

  function stamp(
    bucket: Bucket,
    g: T.BufferGeometry,
    colHex: number,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    rz = 0,
    rx = 0,
    ry = 0,
    opts: { ao?: number; splash?: number; uvScale?: number; uvWorld?: boolean } = {},
  ) {
    tmpM
      .makeRotationFromEuler(new T.Euler(rx, ry, rz, 'YXZ'))
      .scale(new T.Vector3(sx, sy, sz))
      .setPosition(x, y, z)
      .premultiply(origin)
    if (bucket === bRock && Math.abs(tmpM.elements[13] - SEA_LEVEL) < sy) {
      markReef(tmpM.elements[12], tmpM.elements[14], Math.sqrt(sx * sz) * 0.91)
    }
    tmpN.getNormalMatrix(tmpM)
    tmpCol.setHex(colHex)
    const start = bucket.p.length / 3
    const P = g.getAttribute('position')
    const norm = g.getAttribute('normal')
    const U = g.getAttribute('uv')
    const aoAmt = opts.ao ?? 0.14
    const splashAmt = opts.splash ?? 0
    const uvS = opts.uvScale ?? 1
    for (let j = 0; j < P.count; j++) {
      tmpV.fromBufferAttribute(P, j)
      const localY = tmpV.y
      tmpV.applyMatrix4(tmpM)
      bucket.p.push(tmpV.x, tmpV.y, tmpV.z)
      tmpNV.fromBufferAttribute(norm, j).applyNormalMatrix(tmpN).normalize()
      bucket.n.push(tmpNV.x, tmpNV.y, tmpNV.z)
      const hFrac = clamp01(localY + 0.5)
      let shade = (1 - aoAmt) + aoAmt * hFrac
      if (bucket === bStucco || bucket === bRoof || bucket === bWood) {
        const weather = sin(tmpV.x * 4.38 + tmpV.y * 0.54) * cos(tmpV.z * 2.52 + tmpV.y * 0.64)
        shade *= (0.938 + 0.065 * weather) * (bucket === bStucco && localY > 0 ? 0.87 : 1)
      }
      if (bucket === bRock) {
        const fault = sin(tmpV.y*2.7 + .78*tmpV.x + .35*tmpV.z)
        shade *= (.81 + .13*fault + .09*sin(tmpV.x*5 + tmpV.z*3)) * (.78 + .22*tmpNV.y)
      }
      if (splashAmt > 0 && hFrac < 0.16) {
        const gFac = 1 - hFrac / 0.16
        shade *= 1 - gFac * splashAmt
      }
      bucket.c.push(tmpCol.r * shade, tmpCol.g * shade, tmpCol.b * shade)
      if (opts.uvWorld) {
        if (abs(tmpNV.y) > 0.65) {
          bucket.uv.push(tmpV.x * 0.22 * uvS, tmpV.z * 0.22 * uvS)
        } else if (abs(tmpNV.x) > abs(tmpNV.z)) {
          bucket.uv.push(tmpV.z * 0.22 * uvS, tmpV.y * 0.22 * uvS)
        } else {
          bucket.uv.push(tmpV.x * 0.22 * uvS, tmpV.y * 0.22 * uvS)
        }
      } else if (U) {
        bucket.uv.push(U.getX(j) * uvS, U.getY(j) * uvS)
      } else {
        bucket.uv.push(tmpV.x * 0.25 * uvS, tmpV.z * 0.25 * uvS)
      }
    }
    if (g.index) {
      for (let j = 0; j < g.index.count; j++) bucket.i.push(start + g.index.getX(j))
    } else {
      for (let j = 0; j < P.count; j++) bucket.i.push(start + j)
    }
  }

  // Sunlit Amalfi Riviera palette — vibrant, clean, joyful!
  const ivory = 0xf7f1e3
  const warmStone = 0xeee3cc
  const vermilion = 0xe43d2f
  const aegean = 0x12848e
  const cobalt = 0x2664a8
  const darkIron = 0x2a374b
  const brass = 0xf0b22c
  const timber = 0xa86438
  const darkWood = 0x724226
  const orangeCol = 0xff840e
  const lemonCol = 0xf8d420

  // --- Recessed Reflective Window with Stone Frame, Cream Mullions & Louvered Shutters (supports front +Z or rear -Z!) ---
  function addWindow(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    shutterCol: number,
    shutterAjar = 0.08,
    hasBalcony = false,
    shutterW = 0.36,
    facing = 1,
  ) {
    const f = facing
    stamp(bStone, cube, warmStone, x, y, z + f * 0.03, w + 0.24, h + 0.26, 0.10, 0, 0, 0, { ao: 0.12 })
    stamp(bGlass, cube, 0x1b4b6e, x, y, z + f * 0.09, w * 0.88, h * 0.88, 0.06, 0, 0, 0, { ao: 0.06 })
    stamp(bWood, cube, ivory, x, y, z + f * 0.135, 0.06, h * 0.88, 0.04, 0, 0, 0, { ao: 0.05 })
    stamp(bWood, cube, ivory, x, y + h * 0.08, z + f * 0.135, w * 0.88, 0.06, 0.04, 0, 0, 0, { ao: 0.05 })
    stamp(bStone, cube, ivory, x, y - h * 0.54, z + f * 0.16, w + 0.34, 0.13, 0.30, 0, 0, 0, { ao: 0.10 })
    for (const s of D) {
      const openAngle = s * f * (0.12 + shutterAjar)
      stamp(
        bWood,
        cube,
        shutterCol,
        x + s * (w * 0.5 + shutterW * 0.5 + 0.05),
        y,
        z + f * 0.14,
        shutterW,
        h + 0.04,
        0.08,
        0,
        0,
        openAngle,
        { ao: 0.12 },
      )
    }
    if (hasBalcony && f > 0) {
      stamp(bStone, cube, warmStone, x, y - h * 0.62, z + 0.42, w + 0.82, 0.16, 0.76, 0, 0, 0, { ao: 0.14 })
      stamp(bMetal, cube, darkIron, x, y - h * 0.12, z + 0.75, w + 0.74, 0.055, 0.055, 0, 0, 0, { ao: 0.06 })
      for (let b = -3; b <= 3; b++) {
        stamp(bMetal, cube, darkIron, x + b * ((w + 0.66) / 6), y - h * 0.36, z + 0.75, 0.038, 0.52, 0.038)
      }
      for (const s of D) {
        stamp(bMetal, cube, darkIron, x + s * (w * 0.5 + 0.34), y - h * 0.12, z + 0.42, 0.055, 0.055, 0.68)
      }
      stamp(bTrim, cube, 0xd4623c, x, y - h * 0.50, z + 0.54, w * 0.78, 0.20, 0.22, 0, 0, 0, { ao: 0.14 })
      for (let k = -1; k <= 1; k++) {
        stamp(bFoliage, leafA, 0x4ca63e, x + k * 0.30, y - h * 0.36, z + 0.58, 0.22, 0.18, 0.22)
        if ((k + 1) % 2 === 0) {
          stamp(bTrim, leafB, 0xec3f78, x + k * 0.25, y - h * 0.30, z + 0.65, 0.14, 0.13, 0.14)
        }
      }
    }
  }

  // --- 1. Six Distinct Sunlit Amalfi Villa & Townhouse Archetypes ---
  const stuccoPalette = [0xfbe0a2, 0xf8f2e4, 0xf6b898, 0xc2e2d4, 0xf5cc9e, 0xf2b4a4]
  const roofPalette = [0xe05832, 0xd24628, 0xe87438, 0x1c928e, 0xc84e2e]
  const shutterPalette = [0x14828e, 0x2e8254, 0x266298, 0x925632, 0x3b8a6c]

  function buildVilla(
    wx: number,
    wz: number,
    yaw: number,
    variant: number,
    scale = 1.0,
    opts: { overrideH?: number; suppressAwning?: boolean; hillsideTerrace?: boolean } = {},
  ) {
    const groundY = sampleTerrainHeight(wx, wz)
    setFrame(wx, groundY, wz, yaw)

    const arch = variant % 6
    const w = (arch === 1 ? 5.6 : arch === 2 ? 7.8 : arch === 5 ? 6.0 : 6.7) * scale
    const d = (arch === 1 ? 5.2 : arch === 2 ? 6.4 : 5.8) * scale
    const h = (opts.overrideH ?? (arch === 1 ? 8.6 : arch === 5 ? 4.8 : 5.5 + rand() * 2.6)) * scale
    const wallCol = stuccoPalette[variant % stuccoPalette.length]
    const roofCol = roofPalette[(variant + (arch === 3 ? 3 : 0)) % roofPalette.length]
    const shutCol = shutterPalette[(variant + arch) % shutterPalette.length]

    // Size each foundation against the lowest corner of its footprint.
    const floor = Math.min(
      ...D.flatMap((x) =>
        D.map((z) => {
          const corner = new T.Vector3(x * (w * 0.5 + 0.7), 0, z * (d * 0.5 + 0.7)).applyMatrix4(origin)
          return sampleTerrainHeight(corner.x, corner.z)
        }),
      ),
    )
    const plinthH = Math.max(opts.hillsideTerrace ? 6.2 : 4.2, groundY - floor + 3.9)
    const padExtra = opts.hillsideTerrace ? 1.05 : 0.34
    stamp(bStone, cube, warmStone, 0, -plinthH * 0.5 + 0.85, 0, w + padExtra, plinthH, d + padExtra, 0, 0, 0, {
      ao: 0.22,
      splash: 0.14,
      uvWorld: true,
      uvScale: 2.45,
    })
    if (plinthH > 6) {
      // A stepped toe keys the foundation into the rock below the door.
      stamp(bStone, cube, 0xc6a88a, 0, 0.36 - plinthH * 0.5, 0, w + padExtra + 0.37, plinthH, d + padExtra + 0.41, 0, 0, 0, {
        ao: 0.44,
        uvWorld: true,
        uvScale: 2.45,
      })
      for (let n = 0; n < 6; n++) {
        stamp(
          bStone,
          cube,
          n % 2 ? 0xd2b492 : 0xdcbfa2,
          0,
          0.81 - n * 0.22 - plinthH * 0.5,
          d / 2 + 0.14 + n * 0.215,
          1.75 + n * 0.054,
          plinthH,
          0.52,
          0,
          0,
          0,
          { ao: 0.38, uvWorld: true, uvScale: 2.16 },
        )
      }
    }
    if (opts.hillsideTerrace) {
      stamp(bStone, cube, ivory, 0, 0.9, 0, w + padExtra + 0.22, 0.18, d + padExtra + 0.22, 0, 0, 0, { ao: 0.08 })
    }
    // Clean sunlit Amalfi plaster body
    stamp(bStucco, cube, wallCol, 0, h * 0.5 + 0.45, 0, w, h, d, 0, 0, 0, {
      ao: 0.1,
      splash: 0.06,
      uvWorld: true,
    })

    if (arch === 1 || arch === 4) {
      for (const sx of D) {
        for (const sz of D) {
          for (let q = 0; q < Math.floor(h / 0.92); q++) {
            const odd = q % 2 === 0
            stamp(
              bStone,
              cube,
              ivory,
              sx * (w * 0.5 + 0.02),
              1.1 + q * 0.88,
              sz * (d * 0.5 + 0.02),
              odd ? 0.4 : 0.26,
              0.4,
              odd ? 0.26 : 0.4,
              0,
              0,
              0,
              { ao: 0.08 },
            )
          }
        }
      }
    }

    const eaveY = h + 0.42
    stamp(bStone, cube, ivory, 0, eaveY - 0.14, 0, w + 0.46, 0.24, d + 0.46, 0, 0, 0, { ao: 0.12 })
    const rafters = Math.max(4, Math.round(w / 1.15))
    for (let r = 0; r < rafters; r++) {
      const rx = ((r / (rafters - 1)) - 0.5) * (w + 0.1)
      stamp(bWood, cube, darkWood, rx, eaveY - 0.25, d * 0.5 + 0.26, 0.13, 0.14, 0.52)
      stamp(bWood, cube, darkWood, rx, eaveY - 0.25, -d * 0.5 - 0.26, 0.13, 0.14, 0.52)
    }

    const roofPitch = 0.46
    const slopeLen = (d * 0.5 + 0.65) / cos(roofPitch)
    const ridgeY = eaveY + (d * 0.5 + 0.1) * Math.tan(roofPitch)
    for (const s of D) {
      stamp(
        bRoof,
        cube,
        roofCol,
        0,
        eaveY + (ridgeY - eaveY) * 0.48,
        s * (d * 0.26 + 0.16),
        w + 0.88,
        0.28,
        slopeLen,
        0,
        s * roofPitch,
        0,
        { ao: 0.12, uvWorld: true, uvScale: 1.45 },
      )
    }
    // Exact flush triangular-prism gable end-walls (ZERO protruding triangular wings outside villa walls!)
    for (const s of D) {
      const gableH = ridgeY - eaveY
      stamp(bStucco, gablePrism, wallCol, s * (w * 0.5 - 0.11), eaveY - 0.04, 0, 0.22, gableH + 0.08, d - 0.06, 0, 0, 0, {
        ao: 0.1,
        uvWorld: true,
      })
    }
    stamp(bRoof, getCyl(1, 10), roofCol, 0, ridgeY + 0.12, 0, 0.22, w + 0.96, 0.22, PI / 2, 0, 0, { ao: 0.08 })

    const chimX = (arch % 2 === 0 ? 1 : -1) * w * 0.26
    stamp(bStucco, cube, ivory, chimX, ridgeY + 0.55, -d * 0.12, 0.76, 1.82, 0.76, 0, 0, 0, { ao: 0.12, uvWorld: true })
    stamp(bRoof, cube, roofCol, chimX, ridgeY + 1.52, -d * 0.12, 0.96, 0.22, 0.96, 0, 0, 0, { ao: 0.08 })
    stamp(bTrim, getCyl(0.75, 10), 0xd2643c, chimX, ridgeY + 1.76, -d * 0.12, 0.16, 0.34, 0.16)

    const frontZ = d * 0.5
    const narrow = w < 6.2
    const winW = (narrow ? 0.84 : 1.05) * scale
    const winH = 1.46 * scale
    const shutW = (narrow ? 0.26 : 0.36) * scale
    const ajar = (rand() - 0.5) * 0.14

    stamp(bStone, cube, warmStone, 0, 1.55, frontZ + 0.04, 1.42, 2.5, 0.16, 0, 0, 0, { ao: 0.16 })
    stamp(bWood, cube, arch % 2 === 0 ? darkWood : timber, 0, 1.52, frontZ + 0.12, 1.1, 2.26, 0.1, 0, 0, 0, { ao: 0.14 })
    stamp(bMetal, sphereMed, brass, 0.34, 1.48, frontZ + 0.2, 0.06, 0.06, 0.06)
    stamp(bStone, cube, ivory, 0, 0.36, frontZ + 0.28, 1.72, 0.22, 0.54, 0, 0, 0, { ao: 0.14 })

    // Ground & upper windows with guaranteed clearance from the doorway stone frame (ZERO shutter overlap!)
    const groundOff = narrow ? w * 0.345 : w * 0.31
    for (const s of D) {
      addWindow(s * groundOff, 1.85, frontZ, winW, winH * 0.9, shutCol, ajar, false, shutW, 1)
      if (h >= 7.2) {
        addWindow(s * w * 0.29, 4.65, frontZ, winW, winH * 0.92, shutCol, ajar * 0.7, false, shutW, 1)
      }
      if (h >= 4.2) {
        addWindow(
          s * w * 0.29,
          h - 1.25,
          frontZ,
          winW,
          winH,
          shutCol,
          -ajar,
          arch === 1 || arch === 2 || arch === 4,
          shutW,
          1,
        )
      }
    }
    if (h >= 6.8 && !narrow) {
      addWindow(0, h - 1.25, frontZ, winW * 1.02, winH * 0.95, shutCol, ajar * 0.5, true, shutW, 1)
    }
    stamp(bMetal, cube, darkIron, 0.86, 2.38, frontZ + 0.18, 0.08, 0.08, 0.22)
    stamp(bBeacon, sphereMed, 0xffe8a4, 0.86, 2.28, frontZ + 0.28, 0.085, 0.12, 0.085)

    // Striped 3D scalloped coastal shop awning (suppressed behind citrus stalls so ZERO awning/pole intersections!)
    if (!opts.suppressAwning && (arch === 0 || arch === 2 || arch === 4)) {
      const awnY = 3.12
      const stripeCount = Math.max(7, Math.round(w / 0.56))
      const stripeW = (w + 0.12) / stripeCount
      const awnCol = arch === 4 ? aegean : vermilion
      for (let k = 0; k < stripeCount; k++) {
        const sx = -w * 0.5 + (k + 0.5) * stripeW
        const col = k % 2 === 0 ? awnCol : ivory
        stamp(bTrim, cube, col, sx, awnY, frontZ + 0.62, stripeW + 0.01, 0.11, 1.38, 0, 0.38, 0, { ao: 0.1 })
        stamp(bTrim, cube, col, sx, awnY - 0.36, frontZ + 1.24, stripeW + 0.01, 0.28, 0.09, 0, 0, 0, { ao: 0.1 })
        stamp(bTrim, getCyl(1, 8), col, sx, awnY - 0.5, frontZ + 1.24, stripeW * 0.48, 0.09, stripeW * 0.48, 0, PI / 2, 0)
      }
      for (const s of D) {
        stamp(bMetal, cube, darkIron, s * (w * 0.46), awnY - 0.42, frontZ + 0.58, 0.055, 0.055, 1.22, 0, -0.45, 0)
      }
    }

    if (arch === 2 && !opts.suppressAwning) {
      const px = w * 0.5 + 1.35
      for (const sz of D) {
        stamp(bWood, cube, darkWood, px + 1.1, 1.65, sz * (d * 0.36), 0.18, 3.3, 0.18, 0, 0, 0, { ao: 0.16 })
      }
      for (let k = -2; k <= 2; k++) {
        stamp(bWood, cube, timber, px, 3.22, k * 0.95, 2.75, 0.12, 0.12)
      }
      for (let k = -2; k <= 2; k++) {
        stamp(bFoliage, leafA, 0x4ca63e, px + (rand() - 0.5) * 0.8, 3.44, k * 0.85, 0.7, 0.34, 0.66)
      }
    }

    // Side & rear (-Z) facade shuttered windows so NO villa ever exposes a blank windowless wall in overview!
    for (const side of D) {
      const sideX = side * (w * 0.5)
      stamp(bStone, cube, warmStone, sideX + side * 0.03, h * 0.56, 0, 0.1, 1.44, 1.2, 0, 0, 0, { ao: 0.12 })
      stamp(bGlass, cube, 0x1b4b6e, sideX + side * 0.085, h * 0.56, 0, 0.06, 1.16, 0.92)
      stamp(bWood, cube, ivory, sideX + side * 0.125, h * 0.56, 0, 0.04, 1.16, 0.06)
    }
    const rearZ = -d * 0.5
    for (const s of D) {
      addWindow(s * w * 0.27, h - 1.35, rearZ, winW * 0.92, winH * 0.92, shutCol, 0.08, false, shutW * 0.9, -1)
    }
    addWindow(0, 2.05, rearZ, winW * 0.95, winH * 0.9, shutCol, -0.06, false, shutW * 0.9, -1)
  }

  // --- 2. Crisp Sunlit Stylized-Realistic Foliage Kit (Zero Clay Spheres!) ---
  function addCitrusTree(wx: number, wz: number, scale: number, isLemon = false) {
    const gy = sampleTerrainHeight(wx, wz)
    const leanX = (rand() - 0.5) * 0.14
    const leanZ = (rand() - 0.5) * 0.14
    setFrame(wx, gy - 0.22, wz, rand() * tau)

    stamp(bWood, getCyl(0.72, 8), darkWood, 0, 0.75 * scale, 0, 0.28 * scale, 1.65 * scale, 0.28 * scale, leanX, leanZ, 0, {
      ao: 0.24,
    })
    // Splay the roots into the downslope side, past the sampled heightfield.
    stamp(bWood, getCyl(0.58, 12), darkWood, 0, -2 * scale, 0, 0.47 * scale, 4.66 * scale, 0.47 * scale, 0, 0, 0, { ao: 0.43 })
    for (let k = 0; k < 4; k++) {
      const a = (k * PI) / 2
      stamp(bRock, k % 2 ? rockA : rockB, 0xab9473, cos(a) * 0.48, -0.72, sin(a) * 0.48, 0.64, 1.07, 0.62, 0.25, -0.21, a, { ao: 0.45 })
      stamp(bNeedles, spray, 0x8f9b68, cos(a) * 0.57, 0.39, sin(a) * 0.57, 1.97, 1.35, 0.59, 0.23, -0.66, a)
    }
    const crownBase = 1.55 * scale
    for (let b = 0; b < 3; b++) {
      const a = b * (tau / 3) + rand() * 0.55
      const tilt = 0.28 + rand() * 0.22
      stamp(
        bWood,
        getCyl(0.55, 7),
        timber,
        cos(a) * 0.42 * scale,
        crownBase + 0.58 * scale,
        sin(a) * 0.42 * scale,
        0.15 * scale,
        1.35 * scale,
        0.15 * scale,
        -cos(a) * tilt,
        sin(a) * tilt,
        0,
        { ao: 0.18 },
      )
    }

    // Sun-baked Mediterranean olive & dark citrus leaf tufts (ZERO neon-lime green!)
    const leafTones = [0x2a4f2d, 0x385e32, 0x496d36, 0x58763b, 0x315630]
    const clusterOffsets: readonly [number, number, number, number, number][] = [
      [0, 3.45, 0, 1.28, 1.02],
      [0.95, 2.85, 0.45, 1.1, 0.88],
      [-0.92, 2.92, 0.52, 1.06, 0.86],
      [0.25, 2.95, -0.96, 1.08, 0.85],
      [-0.65, 3.65, -0.45, 0.94, 0.8],
      [0.74, 3.55, -0.36, 0.9, 0.76],
      [-0.22, 2.65, 0.95, 0.92, 0.76],
      [0.12, 4.18, 0.14, 0.86, 0.72],
      [0.52, 4.02, 0.52, 0.68, 0.56],
      [-0.58, 3.92, 0.34, 0.66, 0.54],
    ]
    const fCol = isLemon ? lemonCol : orangeCol
    for (let k = 0; k < clusterOffsets.length; k++) {
      const [ox, oy, oz, rx, ry] = clusterOffsets[k]
      const jitter = 0.86 + rand() * 0.28
      const px = (ox + (rand() - 0.5) * 0.22) * scale
      const py = (oy + (rand() - 0.5) * 0.16) * scale
      const pz = (oz + (rand() - 0.5) * 0.22) * scale
      const rX = rx * jitter * scale
      const rY = ry * jitter * scale
      for (let sprig = 0; sprig < 8; sprig++) {
        const a = sprig * 2.4 + k
        stamp(
          bNeedles,
          spray,
          sprig % 2 ? 0xa2aa48 : 0x85903e,
          px + 0.72 * rX * cos(a),
          py + 0.32 * rY * cos(sprig),
          pz + 0.72 * rX * sin(a),
          rX * 1.56,
          rY * 1.72,
          1,
          0.67 * sin(k + sprig),
          -0.28 - 0.29 * cos(sprig),
          a,
        )
      }
      // Higher tufts receive warmer sunlit tones
      const tone = oy > 3.7 ? 0x59743a : leafTones[(k + Math.floor(rand() * 2)) % leafTones.length]
      stamp(bFoliage, k % 2 === 0 ? leafA : leafB, tone, px, py, pz, rX * 0.76, rY * 0.83, rX * (0.72 + rand() * 0.14), rand(), rand(), rand(), {
        ao: 0.24,
      })
      if (k > 0 && k < 8) {
        for (let f = 0; f < 2; f++) {
          const fa = rand() * tau
          const fx = px + cos(fa) * rX * 0.78
          const fy = py + (rand() - 0.35) * rY * 0.62
          const fz = pz + sin(fa) * rX * 0.78
          const fr = (0.17 + rand() * 0.055) * scale
          stamp(bFruit, sphereMed, fCol, fx, fy, fz, fr, fr * (isLemon ? 1.24 : 0.94), fr, 0, 0, 0, { ao: 0.08 })
        }
      }
    }
  }

  function addCypress(wx: number, wz: number, scale: number) {
    const gy = sampleTerrainHeight(wx, wz)
    setFrame(wx, gy - 0.25, wz, rand() * tau)
    stamp(bWood, getCyl(0.65, 7), darkWood, 0, 0.8 * scale, 0, 0.20 * scale, 1.7 * scale, 0.20 * scale, 0, 0, 0, { ao: 0.24 })
    const tiers = 6
    const tones = [0x21442c, 0x2a5232, 0x346036, 0x3e6b3a]
    for (let t = 0; t < tiers; t++) {
      const f = t / (tiers - 1)
      const y = (1.6 + t * 0.96) * scale
      const r = (0.96 * (1 - f * 0.62) + (rand() - 0.5) * 0.10) * scale
      const h = (1.62 - f * 0.30) * scale
      stamp(
        bFoliage,
        t % 2 === 0 ? leafA : leafB,
        tones[t % tones.length],
        (rand() - 0.5) * 0.10 * scale,
        y,
        (rand() - 0.5) * 0.10 * scale,
        r,
        h,
        r * (0.92 + rand() * 0.14),
        (rand() - 0.5) * 0.10,
        (rand() - 0.5) * 0.10,
        rand() * PI,
        { ao: 0.22 },
      )
    }
    stamp(bFoliage, cone8, 0x315b34, 0, (1.6 + tiers * 0.92) * scale, 0, 0.34 * scale, 1.45 * scale, 0.34 * scale, 0, 0, 0, {
      ao: 0.16,
    })
  }

  // Tapered branches share the wood batch with the gnarled trunks.
  function stampSmoothBranch(
    pts: readonly T.Vector3[],
    rStart: number,
    rEnd: number,
    colHex: number,
    tubularSegs = 8,
    radialSegs = 7,
  ) {
    const curve = new T.CatmullRomCurve3(pts as T.Vector3[])
    const geo = new T.TubeGeometry(curve, tubularSegs, 1, radialSegs, false)
    const pAttr = geo.getAttribute('position')
    const nAttr = geo.getAttribute('normal')
    const centers = curve.getPoints(tubularSegs)
    const tmpP = new T.Vector3()
    const tmpN = new T.Vector3()
    for (let ir = 0; ir <= tubularSegs; ir++) {
      const f = ir / tubularSegs
      const rad = rStart + (rEnd - rStart) * f + (ir === 0 ? rStart * 0.22 : 0)
      const cPt = centers[ir]
      for (let is = 0; is <= radialSegs; is++) {
        const idx = ir * (radialSegs + 1) + is
        tmpP.fromBufferAttribute(pAttr, idx)
        tmpN.fromBufferAttribute(nAttr, idx)
        pAttr.setXYZ(idx, cPt.x + tmpN.x * rad, cPt.y + tmpN.y * rad, cPt.z + tmpN.z * rad)
      }
    }
    geo.computeVertexNormals()
    stamp(bWood, geo, colHex, 0, 0, 0, 1, 1, 1, 0, 0, 0, { ao: 0.22 })
    geo.dispose()
  }

  function addUmbrellaPine(wx: number, wz: number, scale: number, overrideY?: number, leanYaw?: number, extraReach = 1.0) {
    const gy = overrideY ?? sampleTerrainHeight(wx, wz)
    const yaw = leanYaw ?? rand() * tau
    setFrame(wx, gy - 0.35, wz, yaw)

    const jitter = makeRand(Math.round(wx * 593 + wz * 571))
    const h = 4.12 + jitter() * 0.82
    const lean = (0.46 + jitter() * 0.66) * extraReach
    const point = (x: number, y: number, z: number) => new T.Vector3(x * scale, y * scale, z * scale)
    const knot = point(lean, h, 0.17)
    stampSmoothBranch(
      [
        point(0, -1.82, 0),
        point(0, 0, 0),
        point(0.27, 1.55, -0.13),
        point(lean * 0.53, 2.4, 0.16),
        point(lean * 0.67, h - 0.89, 0.26),
        knot,
      ],
      0.284 * scale,
      0.155 * scale,
      0x654536,
      12,
      9,
    )

    // Each fork has its own sprays. Tilt the lower boughs out and the
    // inner ones upright so both the chase and overhead views have volume.
    for (let k = 0; k < 9; k++) {
      const a = k * 2.4 + 0.38 * jitter()
      const reach = (k < 6 ? 2.24 : 0.79) + jitter() * 0.81
      const top = h + 2.61 - reach * 0.461 + jitter() * 0.59
      const elbow = point(lean + cos(a) * reach * 0.57, h + 0.41 + jitter() * 0.39, 0.18 + sin(a) * reach * 0.55)
      const end = point(lean + cos(a) * reach, top, 0.18 + sin(a) * reach)
      stampSmoothBranch([knot, elbow, end], 0.135 * scale, 0.046 * scale, 0x6a4937, 6, 6)
      for (const side of [-1, 1]) {
        const tip = end.clone().add(point(cos(a + side * 1.42) * 0.76, 0.23 + jitter() * 0.48, sin(a + side * 1.42) * 0.84))
        stampSmoothBranch([elbow, end.clone().lerp(tip, 0.31), tip], 0.054 * scale, 0.018 * scale, 0x725039, 4, 5)
        for (let j = 0; j < 11; j++) {
          const az = 2.4 * j + jitter()
          const radius = (0.35 + 0.56 * jitter()) * scale
          const sz = (0.96 + jitter() * 0.93) * scale
          const hue = [0x747f53, 0xb1b575, 0x687954, 0xdac982, 0x849358][j % 5]
          stamp(
            bNeedles,
            spray,
            hue,
            tip.x + radius * cos(az),
            tip.y + (0.4 * jitter() - 0.24) * scale,
            tip.z + radius * sin(az),
            sz,
            sz * 0.89,
            0.66 * sz,
            (jitter() - 0.5) * 1.25,
            -0.26 - jitter() * 1.22,
            az,
            { ao: 0.38 },
          )
        }
      }
    }
  }

  // Authentic sun-baked Mediterranean olive/sage/rosemary coastal shrub (ZERO neon cartoon lime green!)
  function addCoastalShrub(wx: number, wz: number, scale: number, blossomCol?: number) {
    const gy = sampleTerrainHeight(wx, wz)
    setFrame(wx, gy - 0.08, wz, rand() * tau)
    const baseGreens = [0x2a4526, 0x36522c, 0x2f4b28]
    const tipGreens = [0x4c6633, 0x5e7539, 0x455f30]
    for (let k = 0; k < 3; k++) {
      const a = (k / 3) * tau + rand() * 0.5
      const rad = (0.28 + rand() * 0.20) * scale
      const sx = (0.44 + rand() * 0.14) * scale
      const sy = (0.34 + rand() * 0.12) * scale
      stamp(
        bFoliage,
        k % 2 === 0 ? leafA : leafB,
        baseGreens[k % baseGreens.length],
        cos(a) * rad,
        sy * 0.58,
        sin(a) * rad,
        sx,
        sy,
        sx * (0.88 + rand() * 0.22),
        (rand() - 0.5) * 0.35,
        (rand() - 0.5) * 0.35,
        rand() * PI,
        { ao: 0.26 },
      )
    }
    for (let k = 0; k < 3; k++) {
      const a = (k / 3) * tau + 0.5 + rand() * 0.4
      const rad = k === 0 ? 0.06 * scale : (0.24 + rand() * 0.22) * scale
      const sx = (0.28 + rand() * 0.12) * scale
      const sy = (0.24 + rand() * 0.10) * scale
      stamp(
        bFoliage,
        k % 2 === 0 ? leafB : leafA,
        tipGreens[k % tipGreens.length],
        cos(a) * rad,
        (0.46 + (k === 0 ? 0.16 : rand() * 0.14)) * scale,
        sin(a) * rad,
        sx,
        sy,
        sx,
        rand(),
        rand(),
        rand(),
        { ao: 0.16 },
      )
    }
    if (blossomCol !== undefined) {
      for (let f = 0; f < 5; f++) {
        const a = rand() * tau
        const rad = (0.14 + rand() * 0.38) * scale
        stamp(
          bTrim,
          leafB,
          blossomCol,
          cos(a) * rad,
          (0.42 + rand() * 0.30) * scale,
          sin(a) * rad,
          0.11 * scale,
          0.09 * scale,
          0.11 * scale,
          rand(),
          rand(),
          rand(),
          { ao: 0.08 },
        )
      }
    }
  }

  // Grounded angular stratified coastal limestone sea-stack rock formation sunk deeply below SEA_LEVEL (-3.2m -> ZERO floating rocks!)
  function addSeaRock(wx: number, wz: number, sx: number, sy: number, sz: number, colHex = 0xd2be9e) {
    const gy = sampleTerrainHeight(wx, wz)
    const baseY = Math.min(gy, SEA_LEVEL - 1.6)
    const totalH = Math.max(sy * 1.45, (Math.max(gy, SEA_LEVEL + 0.6) - baseY) + sy * 0.75)
    setFrame(wx, baseY + totalH * 0.45, wz, rand() * tau)
    stamp(bRock, rand() > 0.5 ? rockA : rockB, colHex, 0, 0, 0, sx, totalH * 0.55, sz, (rand() - 0.5) * 0.12, (rand() - 0.5) * 0.12, 0, {
      ao: 0.28,
      splash: 0.28,
      uvWorld: true,
    })
  }

  // --- 3. Near-Range Artisan Citrus Market Stands & Breathing-Room Cafe Terraces ---
  function addCrate(x: number, y: number, z: number, ry: number, fruitColor: number, scale = 1.0) {
    const s = scale
    stamp(bWood, cube, timber, x, y + 0.24 * s, z, 0.78 * s, 0.48 * s, 0.56 * s, 0, 0, ry, { ao: 0.18 })
    stamp(bWood, cube, darkWood, x, y + 0.44 * s, z, 0.70 * s, 0.10 * s, 0.48 * s, 0, 0, ry, { ao: 0.12 })
    for (let u = -1; u <= 1; u++) {
      for (let v = -1; v <= 1; v++) {
        const fx = x + (u * 0.19 * cos(ry) - v * 0.14 * sin(ry)) * s
        const fz = z + (u * 0.19 * sin(ry) + v * 0.14 * cos(ry)) * s
        const fy = y + (0.50 + (u === 0 && v === 0 ? 0.08 : rand() * 0.04)) * s
        const fr = (0.095 + rand() * 0.025) * s
        stamp(bFruit, sphereMed, fruitColor, fx, fy, fz, fr, fr * 0.94, fr)
      }
    }
  }

  function addMarketStand(s: number, lat: number) {
    placeOnTrack(s, lat, 0, -0.88 * Math.sign(lat), true)
    stamp(bStone, cube, warmStone, 0, -1.53, 0, 6.2, 3.21, 3.0, 0, 0, 0, { ao: 0.2, uvWorld: true })
    stamp(bWood, cube, timber, 0, 0.70, 0, 5.75, 1.32, 2.48, 0, 0, 0, { ao: 0.18, uvWorld: true })
    stamp(bWood, cube, 0xe8b058, 0, 1.38, 0, 5.98, 0.18, 2.74, 0, 0, 0, { ao: 0.10 })
    for (let u = -1; u <= 1; u++) {
      stamp(bWood, cube, 0xe4a65a, u * 1.78, 0.78, 1.27, 1.56, 0.88, 0.10, 0, 0, 0, { ao: 0.12 })
    }
    // Four sturdy corner posts cleanly tucked UNDER the awning (ZERO brown vertical tips poking through top!)
    for (const sx of D) {
      for (const sz of D) {
        stamp(bWood, cube, darkWood, sx * 2.66, 1.84, sz * 1.04, 0.17, 3.68, 0.17, 0, 0, 0, { ao: 0.16 })
      }
    }
    for (let j = -5; j <= 5; j++) {
      const col = j % 2 === 0 ? 0xda6329 : 0xefd6ad
      stamp(bTrim, cube, col, j * 0.56, 3.96, 0, 0.57, 0.16, 3.68, 0, 0.17, 0, { ao: 0.10 })
      stamp(bTrim, cube, col, j * 0.56, 3.50, 1.78, 0.57, 0.44, 0.12, 0, 0, 0, { ao: 0.10 })
      stamp(bTrim, getCyl(1, 8), col, j * 0.56, 3.28, 1.78, 0.28, 0.12, 0.28, 0, PI / 2, 0)
    }
    for (let tray = -2; tray <= 2; tray++) {
      const tx = tray * 1.08
      const fCol = tray % 2 === 0 ? orangeCol : lemonCol
      stamp(bWood, cube, darkWood, tx, 1.55, 0.2, 0.96, 0.14, 1.55, 0, 0.18, 0, { ao: 0.12 })
      for (let k = 0; k < 7; k++) {
        const fx = tx + ((k % 3) - 1) * 0.27 + (rand() - 0.5) * 0.08
        const fz = -0.35 + Math.floor(k / 3) * 0.38 + (rand() - 0.5) * 0.10
        const fy = 1.74 - fz * 0.18 + (k === 4 ? 0.12 : rand() * 0.05)
        const fr = 0.155 + rand() * 0.045
        stamp(bFruit, sphereMed, fCol, fx, fy, fz, fr, fr * 0.94, fr)
      }
    }
    // Slatted counter front, a shadowed skirt, and the crate supports.
    stamp(bWood,cube,0x592e1d,0,.26,1.29,5.79,.24,.1,0,0,0,{ao:.29})
    for(let n=0;n<13;n++) {
      stamp(bWood,cube,n%2 ? 0xbc743b : 0xab602e,(n-6)*.416,.81,1.354,.397,.85,.052,0,0,0,{ao:.38,uvWorld:true,uvScale:2.16})
    }
    for(const side of D) stamp(bWood,cube,darkWood,side*2.68,1.62,1.68,.112,3.24,.115)
    stamp(bFruit,sphereHi,0xf5871c, 0, 4.57, 0, .852, .797, .778, 0, 0, 0, {ao:.48})
    stamp(bWood, getCyl(0.6, 6), darkWood, 0, 5.42, 0, 0.07, 0.26, 0.07)
    stamp(bFoliage, leafA, 0x44ae3e, 0.48, 5.38, 0.05, 0.56, 0.16, 0.28, 0.45, 0, 0.2)
    stamp(bFoliage, leafB, 0x5cc042, -0.36, 5.30, 0.12, 0.42, 0.13, 0.22, -0.38, 0, -0.3)

    // Grounded tilted slatted crates tucked neatly onto the stall plinth well clear of the garden wall coping!
    addCrate(-2.10, 0.0, 1.32, 0.18, orangeCol, 0.90)
    addCrate(-1.98, 0.42, 1.28, -0.16, lemonCol, 0.82)
    addCrate(2.12, 0.0, 1.34, -0.22, orangeCol, 0.92)
    stamp(bTrim, getCyl(0.55, 10), 0xd2643c, -2.95, 0.44, 0.72, 0.30, 0.86, 0.30, 0, 0, 0, { ao: 0.18 })
    stamp(bTrim, getCyl(1.15, 10), 0xdc6e44, -2.95, 0.88, 0.72, 0.18, 0.20, 0.18)
  }

  function addCafeCorner(s: number, lat: number, stripeCol: number) {
    placeOnTrack(s, lat, 0, rand() * tau, true)
    // Paved stone bistro terrace slab so cafe umbrella & table sit cleanly with generous breathing space!
    stamp(bStone, getCyl(1.0, 10), warmStone, 0, -0.14, 0, 2.35, 0.48, 2.35, 0, 0, 0, { ao: 0.16, uvWorld: true })
    stamp(bStone, getCyl(0.85, 8), ivory, 0, 0.20, 0, 0.42, 0.28, 0.42, 0, 0, 0, { ao: 0.16 })
    stamp(bWood, getCyl(1, 8), darkWood, 0, 1.52, 0, 0.062, 2.82, 0.062)
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * tau
      const col = k % 2 === 0 ? stripeCol : ivory
      stamp(
        bTrim,
        cone8,
        col,
        cos(a) * 0.62,
        2.82,
        sin(a) * 0.62,
        0.72,
        0.38,
        0.72,
        -cos(a) * 0.22,
        sin(a) * 0.22,
        a,
        { ao: 0.10 },
      )
    }
    stamp(bMetal, sphereMed, brass, 0, 3.10, 0, 0.09, 0.12, 0.09)
    stamp(bWood, getCyl(1, 10), ivory, 0.62, 0.88, 0.50, 0.54, 0.07, 0.54)
    stamp(bMetal, getCyl(1, 8), darkIron, 0.62, 0.46, 0.50, 0.055, 0.84, 0.055)
    stamp(bTrim, getCyl(1.22, 10), 0xd2643c, -1.48, 0.36, 0.78, 0.36, 0.66, 0.36, 0, 0, 0, { ao: 0.18 })
    stamp(bFoliage, leafA, 0x4ca63e, -1.48, 0.94, 0.78, 0.46, 0.42, 0.46, 0, 0, 0, { ao: 0.18 })
    stamp(bFruit, sphereMed, lemonCol, -1.24, 1.05, 0.90, 0.09, 0.11, 0.09)
  }

  // --- 4. Unique Deduplicated Hero Landmarks (Sheer Angular Cliff-Top Lighthouse + Dressed Terrace + Keeper's Cottages!) ---
  function buildHeroLighthouse(wx: number, wz: number) {
    const gy = sampleTerrainHeight(wx, wz)
    const terraceTopY = gy + 0.40

    // Dense 18-column overlapping angular stratified limestone cliff ring plunging cleanly to SEA_LEVEL - 3.6m,
    // plus grounded waterline talus rock buttresses — 100% seals inner core & eliminates waterline green mounds!
    const rockTones = [0xd4be9c, 0xc4ad8c, 0xdec8a6, 0xb8a080]
    const cliffBot = SEA_LEVEL - 3.6
    for (let k = 0; k < 18; k++) {
      const a = (k / 18) * tau
      const dist = 10.1 + (k % 3) * 1.05 + 1.37*sin(k*1.17)
      const rx = wx + cos(a) * dist
      const rz = wz + sin(a) * dist
      const topTarget = terraceTopY - 0.35 - (k % 2) * 0.55 + (rand() - 0.5) * 0.45
      const colH = topTarget - cliffBot
      setFrame(rx, cliffBot + colH * 0.5, rz, a + rand() * 1.24)
      stamp(
        bRock,
        k % 2 === 0 ? rockA : rockB,
        rockTones[k % rockTones.length],
        0,
        0,
        0,
        4.6 + rand() * 1.2,
        colH * 0.55,
        4.2 + rand() * 1.2,
        (rand() - 0.5) * 0.08,
        (rand() - 0.5) * 0.08,
        0,
        { ao: 0.28, splash: 0.28, uvWorld: true },
      )
      // Lower waterline talus rock buttress collar grounding headland cleanly into the sea
      if (k % 2 === 0) {
        const bx = wx + cos(a + 0.14) * (dist + 2.4)
        const bz = wz + sin(a + 0.14) * (dist + 2.4)
        const bh = 4.4 + rand() * 1.8
        setFrame(bx, cliffBot + bh * 0.45, bz, a * 1.3)
        stamp(bRock, rockB, rockTones[(k + 1) % rockTones.length], 0, 0, 0, 3.4 + rand() * 1.0, bh * 0.52, 3.1 + rand() * 0.9, 0, 0, 0, {
          ao: 0.32,
          splash: 0.30,
          uvWorld: true,
        })
      }
    }

    // Wind-pruned scrub breaks the parapet silhouette at the rock line.
    const scrub = makeRand(1073)
    for (let k = 0; k < 186; k++) {
      const a = k * 2.4
      const r = 10.72 + scrub() * 2.1
      setFrame(wx + r * cos(a), terraceTopY + 0.059, wz + r * sin(a), a)
      stamp(bNeedles, spray, k % 2 ? 0x879559 : 0xb9aa68, 0, 0, 0, 3, 1.65 + scrub() * 2.47, 1, 0.1, -0.54, k * 0.681)
    }
    // A battered wall, inset cap and rough toe carry the keeper's terrace
    // continuously down to the submerged bedrock.
    setFrame(wx - 2.2, terraceTopY, wz + 1.8, 0.42)
    const height = terraceTopY - cliffBot
    stamp(bStone, getCyl(0.825, 40), 0xc8ad8d, 0, -height * 0.5, 0, 13.62, height, 13.62, 0, 0, 0, { ao: 0.46, uvWorld: true })
    stamp(bStone, getCyl(0.994, 40), warmStone, 0, 0.118, 0, 11.22, 0.28, 11.22, 0, 0, 0, { ao: 0.14, uvWorld: true })
    for (let k = 0; k < 26; k++) {
      const a = (k * tau) / 26
      const reach = 12.14 + scrub() * 1.62 + 0.64 * sin(k * 1.464)
      const h = height - 0.41 - scrub() * 2.63 - 0.63 * sin(k * 4.385)
      stamp(
        bRock,
        k % 2 ? rockA : rockB,
        rockTones[k % 4],
        reach * cos(a),
        h * 0.5 - height,
        reach * sin(a),
        2.56 + 0.73 * sin(2.45 * k),
        h * 0.55,
        2.38 + 0.52 * cos(1.52 * k),
        -0.12 + 0.18 * sin(k * 2.13),
        0.14 * cos(k * 0.85),
        -a + 0.28 * sin(k),
        { ao: 0.38 },
      )
      for (let j = 0; j < 6; j++) {
        const q = a + j * 0.038
        stamp(
          bNeedles,
          spray,
          j % 2 ? 0x91a05e : 0x8d884c,
          11.19 * cos(q),
          0.37 + scrub() * 0.31,
          11.19 * sin(q),
          2.68,
          1.78,
          0.85,
          0.16,
          -0.64,
          q + j,
          { ao: 0.31 },
        )
      }
    }

    // Iconic deeply-grounded jagged rocky sea-stack outcrops at the foot of the lighthouse headland!
    const headlandStacks: readonly [number, number, number, number, number][] = [
      [wx - 18.0, wz + 10.5, 4.2, 3.8, 3.6],
      [wx - 14.0, wz + 13.2, 2.7, 2.2, 2.5],
      [wx + 17.5, wz + 5.0, 4.5, 4.2, 3.8],
      [wx + 21.2, wz + 2.4, 2.8, 2.2, 2.6],
      [wx + 7.0, wz + 17.5, 3.2, 2.6, 2.7],
      [wx - 11.5, wz - 15.0, 4.2, 3.6, 3.4],
    ]
    for (const [sx, sz, w, h, d] of headlandStacks) {
      addSeaRock(sx, sz, w, h, d, 0xcfb996)
    }

    // Monumental Red-and-White Horizontal-Banded Coastal Lighthouse seated flush atop the dressed stone terrace!
    setFrame(wx, terraceTopY + 0.15, wz, 0.42)
    origin.scale(new T.Vector3(.695, .651, .695))
    stamp(bStone, getCyl(0.96, 14), warmStone, 0, 0.85, 0, 3.65, 2.0, 3.65, 0, 0, 0, { ao: 0.20, uvWorld: true })
    stamp(bStone, getCyl(1.0, 14), ivory, 0, 1.92, 0, 3.85, 0.28, 3.85, 0, 0, 0, { ao: 0.10 })

    const lhRed = 0xc8372b
    for (let j = 0; j < 5; j++) {
      const y = 2.04 + j * 2.28
      const rBot = 2.72 - j * 0.20
      const rTop = rBot - 0.20
      stamp(bStucco, getCyl(rTop / rBot, 24), j % 2 === 1 ? lhRed : ivory, 0, y + 1.14, 0, rBot, 2.30, rBot, 0, 0, 0, {
        ao: 0.14,
        uvWorld: true,
      })
      if (j % 2 === 0) {
        addWindow(0, y + 1.20, rBot - 0.16, 0.68, 1.06, darkIron, 0, false)
        addWindow(rBot - 0.16, y + 1.20, 0, 0.68, 1.06, darkIron, 0, false)
      }
    }
    stamp(bStone, getCyl(1.08, 24), darkIron, 0, 13.50, 0, 2.18, 0.42, 2.18, 0, 0, 0, { ao: 0.16 })
    stamp(bMetal, getCyl(1, 20), lhRed, 0, 13.92, 0, 1.62, 0.50, 1.62)
    stamp(bBeacon, getCyl(1, 16), 0xfff6d8, 0, 14.96, 0, 1.18, 1.66, 1.18)
    stamp(bGlass, getCyl(1, 18), 0xffe4a8, 0, 14.96, 0, 1.36, 1.70, 1.36)
    for (let j = 0; j < 14; j++) {
      const a = (j / 14) * tau
      stamp(bMetal, getCyl(1, 6), darkIron, 2.12 * sin(a), 14.16, 2.12 * cos(a), 0.05, 0.96, 0.05)
      if (j % 2 === 0) {
        stamp(bMetal, getCyl(1, 6), brass, 1.38 * sin(a), 14.96, 1.38 * cos(a), 0.068, 1.76, 0.068)
      }
    }
    stamp(bMetal, torus, darkIron, 0, 14.64, 0, 2.12, 2.12, 2.12, 0, PI / 2, 0)
    stamp(bMetal, getCyl(1, 20), darkIron, 0, 15.88, 0, 1.78, 0.22, 1.78)
    stamp(bMetal, getCyl(0.18, 24), lhRed, 0, 16.74, 0, 1.98, 1.56, 1.98, 0, 0, 0, { ao: 0.10 })
    stamp(bMetal, getCyl(0.7, 8), darkIron, 0, 17.94, 0, 0.072, 1.28, 0.072)
    stamp(bMetal, sphereMed, brass, 0, 18.61, 0, 0.19, 0.19, 0.19)

    // White Lime-Washed Stone Keeper's Cottage & Auxiliary Outbuilding cleanly seated atop the level dressed stone terrace!
    const addKeeperCottage = (ox: number, oz: number, cyaw: number, cw: number, ch: number, cd: number) => {
      const cx = wx + ox
      const cz = wz + oz
      setFrame(cx, terraceTopY + 0.18, cz, cyaw)
      stamp(bStone, cube, warmStone, 0, 0.25, 0, cw + 0.45, 0.85, cd + 0.45, 0, 0, 0, { ao: 0.18, uvWorld: true })
      stamp(bStucco, cube, 0xf2e9d8, 0, ch * 0.5 + 0.45, 0, cw, ch, cd, 0, 0, 0, { ao: 0.12, uvWorld: true })
      const eave = ch + 0.46
      const pitch = 0.46
      const slopeL = (cd * 0.5 + 0.55) / cos(pitch)
      const ridge = eave + (cd * 0.5 + 0.1) * Math.tan(pitch)
      for (const s of D) {
        stamp(bRoof, cube, 0xc44c2b, 0, eave + (ridge - eave) * 0.48, s * (cd * 0.26 + 0.12), cw + 0.72, 0.24, slopeL, 0, s * pitch, 0, {
          ao: 0.12,
          uvWorld: true,
          uvScale: 1.4,
        })
        stamp(bStucco, gablePrism, 0xf2e9d8, s * (cw * 0.5 - 0.10), eave - 0.03, 0, 0.20, ridge - eave + 0.06, cd - 0.06, 0, 0, 0, {
          ao: 0.10,
          uvWorld: true,
        })
      }
      stamp(bStucco, cube, ivory, cw * 0.25, ridge + 0.45, -cd * 0.12, 0.62, 1.45, 0.62, 0, 0, 0, { ao: 0.12 })
      stamp(bRoof, cube, 0xc44c2b, cw * 0.25, ridge + 1.20, -cd * 0.12, 0.78, 0.18, 0.78)
      addWindow(-cw * 0.22, ch * 0.52 + 0.45, cd * 0.5, 0.78, 1.08, darkIron, 0.05, false, 0.24, 1)
      addWindow(cw * 0.22, ch * 0.52 + 0.45, cd * 0.5, 0.78, 1.08, darkIron, -0.05, false, 0.24, 1)
    }
    addKeeperCottage(-5.4, 3.8, 0.55, 5.2, 3.4, 4.0)
    addKeeperCottage(-8.28, 5.87, 0.8, 3.6, 2.5, 3.0)

    // Headland gnarled Umbrella Pines & Mediterranean olive scrub cleanly positioned on terrace edge
    addUmbrellaPine(wx - 7.8, wz - 3.6, 0.92, terraceTopY - 0.1, 0.4)
    addUmbrellaPine(wx + 6.4, wz - 4.2, 0.88, terraceTopY - 0.1, 2.2)
    for (const s of D) {
      addCoastalShrub(wx + s * 5.2, wz + 6.2, 1.15, undefined)
    }
  }

  // Distinct Coastal Stone Belvedere Gazebo & Umbrella Pine Headland (replaces duplicate 2nd lighthouse at (206, -50)!)
  function buildCoastalBelvedere(wx: number, wz: number) {
    const gy = sampleTerrainHeight(wx, wz)
    setFrame(wx, gy - 0.2, wz, -0.6)
    stamp(bStone, getCyl(0.96, 12), warmStone, 0, 0.1, 0, 5.2, 3.0, 5.2, 0, 0, 0, { ao: 0.20, uvWorld: true })
    stamp(bStone, getCyl(1.0, 12), ivory, 0, 1.68, 0, 5.5, 0.26, 5.5, 0, 0, 0, { ao: 0.08 })
    // 6 arched limestone pavilion columns supporting a terracotta dome
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * tau
      stamp(bStone, getCyl(0.88, 10), ivory, cos(a) * 3.8, 3.85, sin(a) * 3.8, 0.34, 4.1, 0.34, 0, 0, 0, { ao: 0.12 })
    }
    stamp(bStone, getCyl(1.0, 12), warmStone, 0, 6.0, 0, 4.4, 0.38, 4.4)
    stamp(bRoof, getCyl(0.12, 16), 0xdf5832, 0, 7.6, 0, 4.7, 2.9, 4.7, 0, 0, 0, { ao: 0.12, uvWorld: true })
    stamp(bMetal, sphereMed, brass, 0, 9.2, 0, 0.32, 0.32, 0.32)
    addUmbrellaPine(wx - 5.6, wz + 2.8, 1.15)
    addCypress(wx + 5.8, wz - 2.2, 1.25)
    addSeaRock(wx + 6.8, wz + 4.4, 2.6, 1.4, 2.3)
  }

  // Distinct Rocky Cove Cypress Islet & Coastal Stone Arch (replaces duplicate offshore windmills!)
  function buildScenicCoveIslet(s: number, lat: number, withStoneArch: boolean) {
    const pt = pos(s, lat, 0)
    const gy = sampleTerrainHeight(pt.x, pt.z)
    setFrame(pt.x, gy - 0.15, pt.z, heading(s) + 0.5)
    if (withStoneArch) {
      // Iconic weathered coastal limestone sea-arch & stone mooring post
      stamp(bRock, rockA, 0xd4c6aa, -2.6, 1.9, 0, 1.85, 2.4, 2.1, 0, 0, 0.2, { ao: 0.22, uvWorld: true })
      stamp(bRock, rockB, 0xcebf9f, 2.6, 1.9, 0, 1.85, 2.4, 2.1, 0, 0, -0.2, { ao: 0.22, uvWorld: true })
      stamp(bRock, rockA, 0xdcd0b6, 0, 4.2, 0, 3.8, 1.15, 1.75, 0, 0, 0, { ao: 0.18, uvWorld: true })
      addUmbrellaPine(pt.x + 1.8, pt.z - 2.4, 1.05)
      addCoastalShrub(pt.x - 2.4, pt.z + 2.2, 1.2, 0xe84274)
    } else {
      // Charming old Mediterranean stone watchtower ruin & cypress grove
      stamp(bStone, getCyl(0.92, 12), warmStone, 0, 2.2, 0, 2.6, 5.2, 2.6, 0, 0, 0, { ao: 0.20, uvWorld: true })
      stamp(bStone, getCyl(1.0, 12), ivory, 0, 4.9, 0, 2.85, 0.35, 2.85)
      for (let k = 0; k < 6; k++) {
        const a = (k / 6) * tau
        stamp(bStone, cube, warmStone, cos(a) * 2.4, 5.45, sin(a) * 2.4, 0.85, 0.85, 0.55, 0, 0, -a)
      }
      addCypress(pt.x - 3.8, pt.z + 1.5, 1.25)
      addCypress(pt.x + 3.4, pt.z - 2.1, 1.05)
      addCoastalShrub(pt.x + 2.8, pt.z + 2.6, 1.15, 0xf6cc28)
    }
    addSeaRock(pt.x - 5.2, pt.z - 3.4, 2.4, 1.2, 2.1)
    addSeaRock(pt.x + 5.0, pt.z + 3.2, 2.1, 1.1, 1.9)
  }

  // Distinct Sunlit Lemon-Grove Pergola & Limestone Fountain Courtyard (replaces inland duplicate windmill!)
  function buildFountainCourtyard(s: number, lat: number) {
    const pt = pos(s, lat, 0)
    const gy = sampleTerrainHeight(pt.x, pt.z)
    setFrame(pt.x, gy - 0.15, pt.z, heading(s) - PI / 2)
    stamp(bStone, getCyl(1.0, 12), warmStone, 0, 0.05, 0, 5.4, 0.9, 5.4, 0, 0, 0, { ao: 0.16, uvWorld: true })
    stamp(bStone, getCyl(1.0, 14), ivory, 0, 0.88, 0, 2.2, 0.76, 2.2, 0, 0, 0, { ao: 0.14 })
    stamp(bGlass, getCyl(1.0, 14), 0x26b4d4, 0, 1.18, 0, 1.92, 0.18, 1.92)
    stamp(bStone, getCyl(0.55, 12), ivory, 0, 1.85, 0, 0.52, 1.5, 0.52)
    stamp(bStone, getCyl(1.2, 12), ivory, 0, 2.55, 0, 0.82, 0.24, 0.82)
    addCitrusTree(pt.x - 4.4, pt.z + 3.2, 1.08, true)
    addCitrusTree(pt.x + 4.2, pt.z - 3.0, 1.04, false)
  }

  const mills: T.Group[] = []
  // Hero windmill positioned on an open sunlit grassy knoll with generous clearance from ALL villas & track walls!
  const heroMillPos = pos(64, 23.0, 0)
  function buildHeroWindmill(s: number, lat: number) {
    const pt = pos(s, lat, 0)
    const gy = sampleTerrainHeight(pt.x, pt.z)
    const yaw = heading(s) - 0.42
    setFrame(pt.x, gy - 0.25, pt.z, yaw)

    stamp(bStone, getCyl(0.92, 20), warmStone, 0, 0.85, 0, 4.15, 2.4, 4.15, 0, 0, 0, { ao: 0.22, uvWorld: true })
    stamp(bStucco, getCyl(0.60, 20), ivory, 0, 5.65, 0, 3.74, 8.6, 3.74, 0, 0, 0, { ao: 0.12, uvWorld: true })
    stamp(bWood, getCyl(1.0, 20), darkWood, 0, 8.85, 0, 2.74, 0.34, 2.74)
    stamp(bRoof, getCyl(0.10, 20), cobalt, 0, 11.45, 0, 2.98, 3.18, 2.98, 0, 0, 0, { ao: 0.10, uvWorld: true })
    stamp(bMetal, sphereMed, brass, 0, 13.08, 0, 0.26, 0.26, 0.26)
    stamp(bStone, cube, warmStone, 0, 2.15, 3.55, 1.48, 2.32, 0.34, 0, 0, 0, { ao: 0.16 })
    stamp(bWood, cube, darkWood, 0, 2.12, 3.65, 1.12, 2.12, 0.14)
    addWindow(0, 5.55, 2.86, 0.92, 1.32, aegean, 0.1, false)

    const rotor = new T.Group()
    const hubWorld = new T.Vector3(0, 9.48, 3.04).applyMatrix4(origin)
    rotor.position.copy(hubWorld)
    rotor.quaternion.setFromRotationMatrix(origin)
    const rWood = createBucket()
    const rCloth = createBucket()
    const rMetal = createBucket()
    setFrame(0, 0, 0, 0)
    for (let j = 0; j < 4; j++) {
      const a = (j * PI) / 2
      stamp(rWood, cube, darkWood, 3.05 * sin(a), 3.05 * cos(a), 0, 0.24, 6.1, 0.20, -a, 0, 0, { ao: 0.10 })
      stamp(rCloth, cube, 0xf8f0dc, 4.30 * sin(a), 4.30 * cos(a), 0.08, 1.18, 4.25, 0.07, -a, 0, 0, { ao: 0.08 })
      for (let k = 2.4; k <= 6.2; k += 0.95) {
        stamp(rWood, cube, k > 5.8 ? vermilion : timber, k * sin(a), k * cos(a), 0.13, 1.24, k > 5.8 ? 0.32 : 0.075, 0.09, -a)
      }
    }
    stamp(rMetal, sphereMed, vermilion, 0, 0, 0, 0.68, 0.68, 0.68)
    stamp(rMetal, sphereMed, brass, 0, 0, 0.50, 0.34, 0.34, 0.34)
    const mW = buildBucket(rWood, woodMat, rotor, true, true)
    const mC = buildBucket(rCloth, trimMat, rotor, true, true)
    const mM = buildBucket(rMetal, metalMat, rotor, true, true)
    if (mW) disposables.push(mW.geometry)
    if (mC) disposables.push(mC.geometry)
    if (mM) disposables.push(mM.geometry)
    mills.push(rotor)
    worldGroup.add(rotor)
  }

  // Cohesive Italian Romanesque Hilltop Piazza, Chapel, Campanile & Terraced Citrus Orchards!
  function buildHilltopVillage() {
    const cx = 76
    const cz = -18
    const cy = sampleTerrainHeight(cx, cz)
    setFrame(cx, cy - 0.45, cz, 0.35)

    // Grounded circular limestone piazza deck with open south-southwest stepped entrance connecting straight to hillside footpath!
    stamp(bStone, getCyl(0.95, 16), warmStone, 0, -0.75, 0, 12.2, 4.2, 12.2, 0, 0, 0, { ao: 0.22, uvWorld: true })
    stamp(bStone, getCyl(1.0, 16), ivory, 0, 1.42, 0, 12.6, 0.32, 12.6, 0, 0, 0, { ao: 0.08 })
    // Compute exact entrance direction aligned with main hillside footpath Polyline 1 (62, -12) -> (76, -18)
    // Exact inverse Three.js Y-rotation (ry = 0.35): lx = dx*cos(ry) - dz*sin(ry), lz = dx*sin(ry) + dz*cos(ry)
    const pDx = 62 - cx
    const pDz = -12 - cz
    const entryLx = pDx * cos(0.35) - pDz * sin(0.35)
    const entryLz = pDx * sin(0.35) + pDz * cos(0.35)
    const entryAng = Math.atan2(entryLz, entryLx)
    // Decorative stone balustrade piers around piazza edge (omitted across the wide stepped entrance!)
    for (let k = 0; k < 14; k++) {
      const a = (k / 14) * tau
      const diff = abs(((a - entryAng + PI * 3) % tau) - PI)
      if (diff < 0.38) continue
      stamp(bStone, cube, ivory, cos(a) * 11.7, 1.85, sin(a) * 11.7, 0.62, 0.62, 0.62, 0, 0, -a)
    }
    // Carved grand limestone stairway cutting cleanly into the piazza wall & descending onto the hillside footpath!
    const stairDirX = cos(entryAng)
    const stairDirZ = sin(entryAng)
    const stairYaw = Math.atan2(stairDirX, stairDirZ)
    for (const side of D) {
      const aGate = entryAng + side * 0.24
      stamp(bStone, cube, ivory, cos(aGate) * 12.0, 2.08, sin(aGate) * 12.0, 0.92, 1.32, 0.92, 0, 0, -aGate)
    }
    for (let st = 0; st < 8; st++) {
      const rad = 11.4 + st * 0.66
      const stepY = 1.44 - st * 0.24
      stamp(bStone, cube, 0xf3ead8, stairDirX * rad, stepY - 0.18, stairDirZ * rad, 4.2, 0.42, 0.76, 0, 0, stairYaw, {
        ao: 0.12,
        uvWorld: true,
      })
    }
    for (const side of D) {
      const perpX = -stairDirZ * side * 2.25
      const perpZ = stairDirX * side * 2.25
      stamp(
        bStone,
        cube,
        warmStone,
        stairDirX * 13.7 + perpX,
        0.58,
        stairDirZ * 13.7 + perpZ,
        0.46,
        1.65,
        5.1,
        0,
        0,
        stairYaw,
        { ao: 0.16, uvWorld: true },
      )
    }

    // Refined warm-ochre Italian hilltop sanctuary with clean hipped terracotta roof, arched portal & rose window!
    stamp(bStucco, cube, 0xf7e6c4, -3.4, 4.4, 0.4, 7.0, 5.8, 9.2, 0, 0, 0, { ao: 0.14, uvWorld: true })
    for (const sx of D) {
      for (const sz of D) {
        stamp(bStone, cube, ivory, -3.4 + sx * 3.48, 4.4, 0.4 + sz * 4.58, 0.48, 5.9, 0.48)
      }
    }
    stamp(bStone, cube, ivory, -3.4, 7.38, 0.4, 7.6, 0.30, 9.8)
    // Solid hipped/pyramidal Mediterranean terracotta chapel roof (clean silhouette from ALL overview angles!)
    stamp(bRoof, cone8, 0xd85230, -3.4, 9.15, 0.4, 5.65, 3.35, 7.25, 0, 0, PI / 8, {
      ao: 0.12,
      uvWorld: true,
      uvScale: 1.4,
    })
    // Front (+Z) arched wooden sanctuary entrance & stained-glass rose window facing downhill village
    stamp(bStone, cube, warmStone, -3.4, 2.95, 5.04, 2.25, 3.0, 0.24)
    stamp(bWood, cube, darkWood, -3.4, 2.90, 5.15, 1.68, 2.75, 0.14)
    stamp(bStone, getCyl(1, 16), ivory, -3.4, 5.65, 5.06, 0.96, 0.16, 0.96, 0, PI / 2, 0)
    stamp(bGlass, getCyl(1, 16), 0x1e5c8a, -3.4, 5.65, 5.12, 0.78, 0.12, 0.78, 0, PI / 2, 0)
    stamp(bMetal, torus, brass, -3.4, 5.65, 5.18, 0.78, 0.78, 0.78)
    // Side (-X) arched Romanesque clerestory windows so the overview angle looks richly detailed!
    for (const sz of [-2.2, 0.4, 3.0]) {
      stamp(bStone, cube, ivory, -6.94, 4.85, sz, 0.14, 1.85, 1.15)
      stamp(bGlass, cube, 0x1e5c8a, -7.00, 4.85, sz, 0.08, 1.55, 0.86)
    }

    // Iconic Riviera Campanile (Bell Tower) standing proudly beside the chapel
    stamp(bStone, cube, warmStone, 3.4, 4.3, -1.5, 4.6, 6.0, 4.6, 0, 0, 0, { ao: 0.18, uvWorld: true })
    stamp(bStucco, cube, 0xf6d48e, 3.4, 11.4, -1.5, 4.25, 9.0, 4.25, 0, 0, 0, { ao: 0.12, uvWorld: true })
    stamp(bStone, cube, ivory, 3.4, 15.95, -1.5, 4.75, 0.40, 4.75)
    for (const sx of D) {
      for (const sz of D) {
        stamp(bStone, cube, ivory, 3.4 + sx * 1.58, 17.7, -1.5 + sz * 1.58, 0.82, 3.3, 0.82, 0, 0, 0, { ao: 0.12 })
      }
    }
    stamp(bMetal, getCyl(0.45, 12), brass, 3.4, 17.5, -1.5, 0.82, 1.28, 0.82)
    stamp(bRoof, cone8, 0xd85230, 3.4, 21.1, -1.5, 3.25, 4.0, 3.25, 0, 0, PI / 8, { ao: 0.12, uvWorld: true })
    stamp(bMetal, getCyl(0.6, 6), darkIron, 3.4, 23.8, -1.5, 0.08, 1.8, 0.08)
    stamp(bMetal, sphereMed, brass, 3.4, 23.3, -1.5, 0.28, 0.28, 0.28)

    // Stepped pale-limestone stair slabs along the winding hillside paths connecting villas to the hilltop!
    for (const poly of HILL_PATHS) {
      for (let i = 0; i < poly.length - 1; i++) {
        const [ax, az] = poly[i]
        const [bx, bz] = poly[i + 1]
        const segLen = Math.hypot(bx - ax, bz - az)
        const yaw = Math.atan2(bx - ax, bz - az)
        const steps = Math.max(2, Math.floor(segLen / 3.4))
        for (let k = 0; k < steps; k++) {
          const t = (k + 0.5) / steps
          const sx = ax + (bx - ax) * t
          const sz = az + (bz - az) * t
          if (Math.hypot(sx - cx, sz - cz) < 12.2) continue
          const sy = sampleTerrainHeight(sx, sz)
          setFrame(sx, sy, sz, yaw)
          stamp(bStone, cube, 0xeee4ce, 0, -0.02, 0, 2.35, 0.24, 1.45, 0, 0, 0, { ao: 0.12, uvWorld: true })
        }
      }
    }

    // Well-spaced hillside Mediterranean villas on gentle terraces (deep plinths, clear of rocky cliff & >=19m from hero windmill!)
    const hillVillas: readonly [number, number, number, number, number][] = [
      [54, -28, -1.2, 0, 1.02],
      [58, -4, -0.65, 2, 1.02],
      [96, -12, 1.5, 1, 1.02],
      [74, 10, 0.2, 3, 1.0],
      [132, -24, 2.4, 5, 1.02],
      [120, -12, 1.1, 2, 1.0],
      [50, 26, -0.4, 4, 1.02],
      [34, 14, -1.35, 1, 0.98],
      [88, 16, 1.2, 2, 1.0],
      [104, -22, 1.9, 4, 1.0],
    ]
    for (const [vx, vz, vyaw, vvar, vsc] of hillVillas) {
      if (Math.hypot(vx - heroMillPos.x, vz - heroMillPos.z) < 19.5) continue
      buildVilla(vx, vz, vyaw, vvar, vsc, { hillsideTerrace: true })
    }

    // Neat curved terraced citrus orchard rows supported by grounded low dwarf limestone terrace walls!
    const orchardArcs: readonly [number, number, number, number, number][] = [
      [44, 2, 12, -0.5, 5],
      [52, 14, 13, -0.35, 5],
      [86, 0, 14, 0.4, 5],
      [84, 22, 11, 0.25, 4],
      [106, -32, 11, 0.65, 4],
      [66, -34, 11, -0.2, 4],
    ]
    for (const [ox, oz, span, ang, count] of orchardArcs) {
      const placedTrees: Array<[number, number]> = []
      for (let k = 0; k < count; k++) {
        const f = (k / Math.max(1, count - 1) - 0.5) * span
        const tx = ox + cos(ang) * f
        const tz = oz + sin(ang) * f
        const rel = sampleTrackRelation(tx, tz)
        if (!rel.inside || rel.dist < 14.5) continue
        if (Math.hypot(tx - cx, tz - cz) < 14.2 || distanceToHillPath(tx, tz) < 2.8) continue
        if (Math.hypot(tx - heroMillPos.x, tz - heroMillPos.z) < 12.5) continue
        let blocked = false
        for (const [vx, vz] of hillVillas) {
          if (Math.hypot(tx - vx, tz - vz) < 7.2) {
            blocked = true
            break
          }
        }
        if (!blocked) {
          addCitrusTree(tx, tz, 0.98 + rand() * 0.26, k % 2 === 1)
          placedTrees.push([tx, tz])
        }
      }
      // Grounded low dwarf limestone retaining border directly supporting the orchard terrace (zero orphaned walls!)
      if (placedTrees.length >= 2) {
        for (let k = 0; k < placedTrees.length - 1; k++) {
          const [ax, az] = placedTrees[k]
          const [bx, bz] = placedTrees[k + 1]
          const mx = (ax + bx) * 0.5
          const mz = (az + bz) * 0.5
          const segLen = Math.hypot(bx - ax, bz - az)
          const wy = sampleTerrainHeight(mx, mz)
          const wallYaw = Math.atan2(bx - ax, bz - az)
          setFrame(mx, wy, mz, wallYaw)
          stamp(bStone, cube, warmStone, 1.35, -0.25, 0, 0.52, 1.25, segLen + 0.35, 0, 0, 0, { ao: 0.18, uvWorld: true })
          stamp(bStone, cube, ivory, 1.35, 0.40, 0, 0.62, 0.12, segLen + 0.40, 0, 0, 0, { ao: 0.08 })
        }
      }
    }

    // Lush hillside cypress alleys, olive/citrus groves & umbrella pines (respecting footpath & villa clearance!)
    for (let i = 0; i < 115; i++) {
      const gx = 16 + rand() * 150
      const gz = -60 + rand() * 116
      const rel = sampleTrackRelation(gx, gz)
      if (!rel.inside || rel.dist < 16.0) continue
      if (Math.hypot(gx - cx, gz - cz) < 13.8) continue
      if (distanceToHillPath(gx, gz) < 2.8) continue
      if (Math.hypot(gx - heroMillPos.x, gz - heroMillPos.z) < 11.5) continue
      let blocked = false
      for (const [vx, vz] of hillVillas) {
        if (Math.hypot(gx - vx, gz - vz) < 7.0) {
          blocked = true
          break
        }
      }
      if (blocked) continue
      const r = rand()
      if (r < 0.46) addCitrusTree(gx, gz, 0.92 + rand() * 0.44, rand() > 0.62)
      else if (r < 0.78) addCypress(gx, gz, 1.0 + rand() * 0.55)
      else addUmbrellaPine(gx, gz, 0.92 + rand() * 0.42)
    }

    // Low olive and myrtle clumps on the inland slopes, leaving the
    // footpath, doorways and church square open. Keep a separate seed to
    // preserve the placement of roadside details and props.
    const grove = makeRand(73647)
    const sage = [0x939963, 0x787c3c, 0x909957, 0xbba258, 0x717a46]
    for (let i = 0; i < 1270; i++) {
      const x = 18 + grove() * 144,
        z = -52 + grove() * 96
      const rel = sampleTrackRelation(x, z)
      if (!rel.inside || rel.dist < 21 || distanceToHillPath(x, z) < 3.2) continue
      if (Math.hypot(x - cx, z - cz) < 13.6 || Math.hypot(x - heroMillPos.x, z - heroMillPos.z) < 10) continue
      if (hillVillas.some(([vx, vz]) => Math.hypot(x - vx, z - vz) < 6.26)) continue
      const h = sampleTerrainHeight(x, z)
      const r = 1.1 + grove() * 1.8
      setFrame(x, h - 0.29, z, grove() * tau)
      for (let j = 0; j < 10; j++) {
        const a = j * 2.4,
          size = r * (0.86 + 0.48 * grove())
        stamp(
          bNeedles,
          spray,
          sage[(i + j) % 5],
          cos(a) * r * 0.38,
          r * (0.28 + grove() * 0.19),
          sin(a) * r * 0.38,
          size,
          size * 0.88,
          1,
          0.63 * sin(a),
          -0.23 - grove(),
          a,
          { ao: 0.43 },
        )
      }
    }

    // Bougainvillea/rosemary hillside shrubs & smooth rounded coastal rocks
    for (let i = 0; i < 58; i++) {
      const gx = 16 + rand() * 150
      const gz = -60 + rand() * 116
      const rel = sampleTrackRelation(gx, gz)
      if (!rel.inside || rel.dist < 13.0) continue
      if (distanceToHillPath(gx, gz) < 2.4) continue
      if (rand() < 0.72) {
        addCoastalShrub(gx, gz, 0.88 + rand() * 0.65, rand() > 0.52 ? (rand() > 0.5 ? 0xe63e78 : 0xf8d228) : undefined)
      } else {
        addSeaRock(gx, gz, 1.4 + rand() * 1.4, 0.75 + rand() * 0.75, 1.3 + rand() * 1.4, 0xd8cab2)
      }
    }

    // Smoothly sculpted stratified limestone coastal sea-stacks resting on cove shoals!
    const seaStacks: readonly [number, number, number][] = [
      [-22, 10, 1.22],
      [-28, -36, 1.12],
      [32, -74, 1.38],
      [168, -88, 1.45],
      [194, -10, 1.28],
      [136, 36, 1.42],
    ]
    for (const [rx, rz, sc] of seaStacks) {
      addSeaRock(rx, rz, 2.9 * sc, 2.0 * sc, 2.5 * sc, 0xd8cab0)
      addSeaRock(rx + 1.9 * sc, rz - 1.1 * sc, 2.0 * sc, 1.3 * sc, 1.8 * sc, 0xcabca0)
      addSeaRock(rx - 1.6 * sc, rz + 1.3 * sc, 1.7 * sc, 1.0 * sc, 1.6 * sc, 0xe0d3b8)
      addCoastalShrub(rx + 0.2 * sc, rz - 0.1 * sc, 0.82 * sc, undefined)
    }
  }

  // Sunlit Mediterranean timber harbor wharf & jetty anchored flush to the foot of the limestone gateway stairs!
  // Extends strictly outward/forward from the twin-pillar opening so ZERO pier ever sits behind the closed seawall.
  function buildHarborPier() {
    const deckY = -0.44 // Top surface -0.33 meets bottom limestone step (-0.33) seamlessly!
    // 1. Step-foot landing strip tucked directly beneath the 3 limestone steps across the full opening width
    const sStep = PIER_CENTER_S
    const pStep = pos(sStep, -9.45, 0)
    const stepSpan = PIER_OPEN_MAX - PIER_OPEN_MIN - 0.4
    setFrame(pStep.x, deckY, pStep.z, heading(sStep))
    stamp(bWood, cube, timber, 0, 0, 0, 1.45, 0.22, stepSpan, 0, 0, 0, { ao: 0.16, uvWorld: true })
    for (const sz of [-0.42, 0, 0.42]) {
      stamp(bWood, getCyl(0.92, 8), darkWood, -0.48, -2.05, sz * stepSpan, 0.16, 4.3, 0.16, 0, 0, 0, { ao: 0.26 })
    }

    // 2. Main broad harbor quay extending smoothly forward-seaward strictly inside the open gateway vista
    const sQuayStart = PIER_OPEN_MIN + 4.4
    const sQuayEnd = PIER_OPEN_MAX + 5.8
    const sQuayMid = (sQuayStart + sQuayEnd) * 0.5
    const quayLen = sQuayEnd - sQuayStart
    const pQuay = pos(sQuayMid, -10.85, 0)
    setFrame(pQuay.x, deckY, pQuay.z, heading(sQuayMid))
    stamp(bWood, cube, timber, 0, 0, 0, 3.6, 0.22, quayLen, 0, 0, 0, { ao: 0.16, uvWorld: true })
    // Subtle dark-timber curb stringers & sturdy seabed pilings along the quay edge
    stamp(bWood, cube, darkWood, -1.72, 0.12, 0, 0.18, 0.12, quayLen, 0, 0, 0, { ao: 0.14 })
    for (let k = -2; k <= 2; k++) {
      const pz = (k / 2) * (quayLen * 0.44)
      for (const sx of [-1.52, 1.35]) {
        stamp(bWood, getCyl(0.92, 8), darkWood, sx, -2.15, pz, 0.17, 4.55, 0.17, 0, 0, 0, { ao: 0.26 })
      }
    }
    // Mooring bollards & colorful harbor citrus crates resting right on the sunny timber quay outside the steps!
    stamp(bWood, getCyl(1, 8), darkWood, -1.45, 0.34, -quayLen * 0.38, 0.18, 0.58, 0.18)
    stamp(bWood, getCyl(1, 8), darkWood, -1.45, 0.34, 0.4, 0.18, 0.58, 0.18)
    stamp(bWood, getCyl(1, 8), darkWood, -1.45, 0.34, quayLen * 0.36, 0.18, 0.58, 0.18)
    addCrate(-0.55, 0.11, -1.25, 0.26, orangeCol, 0.90)
    addCrate(-0.42, 0.11, -0.15, -0.22, lemonCol, 0.86)
    addCrate(-0.62, 0.50, -1.18, -0.14, lemonCol, 0.78)

    // 3. Seaward fishing jetty finger extending cleanly into the turquoise bay from the forward half of the quay
    const sFinger = PIER_OPEN_MAX + 4.4
    const pFinger = pos(sFinger, -15.3, 0)
    setFrame(pFinger.x, deckY, pFinger.z, heading(sFinger) - PI / 2)
    stamp(bWood, cube, timber, 0, 0, 0, 3.4, 0.22, 6.2, 0, 0, 0, { ao: 0.16, uvWorld: true })
    for (const kz of [-2.4, 0.0, 2.4]) {
      for (const sx of D) {
        stamp(bWood, getCyl(0.92, 8), darkWood, sx * 1.44, -2.15, kz, 0.17, 4.55, 0.17, 0, 0, 0, { ao: 0.26 })
      }
    }
    stamp(bWood, getCyl(1, 8), darkWood, 1.24, 0.34, 2.6, 0.17, 0.56, 0.17)
    stamp(bWood, getCyl(1, 8), darkWood, -1.24, 0.34, 2.6, 0.17, 0.56, 0.17)
    addCrate(-0.65, 0.11, 1.35, 0.34, orangeCol, 0.88)
  }

  interface BoatAnim {
    group: T.Group
    baseY: number
    phase: number
  }
  const boats: BoatAnim[] = []
  const sailMain = createSailGeo(2.05, 4.15, 0.34, 1)
  const sailJib = createSailGeo(1.48, 3.15, 0.22, -1)
  disposables.push(sailMain, sailJib)

  function buildBoat(wx: number, wz: number, scale: number, yaw: number, hullCol: number) {
    const grp = new T.Group()
    grp.position.set(wx, SEA_LEVEL + 0.08, wz)
    grp.rotation.y = yaw
    const bH = createBucket()
    const bW = createBucket()
    const bS = createBucket()
    setFrame(0, 0, 0, 0)
    stamp(bH, sphereMed, hullCol, 0, 0.34 * scale, 0, 2.45 * scale, 0.62 * scale, 1.02 * scale, 0, 0, 0, { ao: 0.18 })
    stamp(bW, cube, ivory, 0, 0.68 * scale, 0, 4.15 * scale, 0.32 * scale, 1.52 * scale, 0, 0, 0, { ao: 0.12 })
    stamp(bW, cube, timber, 0, 0.86 * scale, 0, 3.7 * scale, 0.08 * scale, 1.24 * scale)
    stamp(bH, cube, ivory, -0.35 * scale, 1.06 * scale, 0, 1.45 * scale, 0.42 * scale, 0.94 * scale, 0, 0, 0, { ao: 0.10 })
    stamp(bW, getCyl(0.65, 8), darkWood, 0, 2.95 * scale, 0, 0.068 * scale, 5.1 * scale, 0.068 * scale)
    stamp(bW, getCyl(0.85, 6), darkWood, 1.05 * scale, 1.18 * scale, 0, 0.045 * scale, 2.2 * scale, 0.045 * scale, PI / 2)
    stamp(bS, sailMain, 0xfdf8ee, 0, 0, 0, scale, scale, scale, 0, 0, 0, { ao: 0.06 })
    stamp(bS, sailJib, 0xf7f0e2, 0, 0, 0, scale, scale, scale, 0, 0, 0, { ao: 0.06 })

    const mH = buildBucket(bH, trimMat, grp, true, true)
    const mW = buildBucket(bW, woodMat, grp, true, true)
    const mS = buildBucket(bS, clothMat, grp, true, false)
    if (mH) disposables.push(mH.geometry)
    if (mW) disposables.push(mW.geometry)
    if (mS) disposables.push(mS.geometry)
    worldGroup.add(grp)
    boats.push({ group: grp, baseY: SEA_LEVEL + 0.08, phase: rand() * tau })
  }

  // --- Place Unique Deduplicated Landmarks & Coastal Village ---
  buildHeroLighthouse(ISLETS[0].x, ISLETS[0].z)
  buildCoastalBelvedere(206, -50)

  buildHeroWindmill(64, 23.0)
  buildFountainCourtyard(length * 0.64, 15.5)
  buildScenicCoveIslet(122, -22, true)
  buildScenicCoveIslet(296, -22, false)

  buildHilltopVillage()
  buildHarborPier()

  // Crisp delicate white sailboats positioned strictly in wide open ocean bays well past guardrail projection bands
  // (clear open sea margin visibly separates every hull waterline from every steel guardrail bar!)
  const boatColors = [vermilion, cobalt, aegean, 0x3b4d63]
  // Harbor left bay (cleanly framed in open water on left of 01-start, safely behind left cliff in 05-hero-reference)
  buildBoat(-52, -10, 0.72, 0.62, boatColors[0])
  buildBoat(-68, -24, 0.56, 0.34, boatColors[1])
  // Distant open-horizon sailboats well seaward (D >= 190m -> crisp open sea below hulls in 05-hero-reference, 02-vista & 04-overview!)
  buildBoat(14, -225, 0.58, 0.58, boatColors[2])
  buildBoat(42, -245, 0.52, 0.42, boatColors[3])
  buildBoat(-22, -215, 0.56, 0.28, boatColors[1])
  buildBoat(268, -142, 0.62, 0.85, boatColors[0])
  buildBoat(252, 82, 0.60, 0.45, boatColors[2])
  buildBoat(-92, -142, .89, .7, boatColors[2])
  buildBoat(-114, -116, .68, .19, boatColors[0])
  buildBoat(-96, 88, 0.64, 1.12, boatColors[3])

  const standPositions: readonly [number, number][] = [
    [14.8, 11.65],
    [142, 11.45],
    [length * 0.55, 11.45],
    [length - 33, 11.35],
  ]
  for (const [ss, sx] of standPositions) {
    addMarketStand(ss, sx)
  }

  // Place streetfront villas FIRST so cliff/rock builder strictly enforces villa-proximity clearance (ZERO rock clipping into right pink villa!)
  const placedStreetVillas: Array<{ x: number; z: number }> = []
  const segCount = Math.floor(length / 10.5)
  for (let j = 0; j < segCount; j++) {
    const s = j * 10.5
    const inCliffZone = (s >= 34 && s <= 124) || (s >= 174 && s <= 238)
    const nearStand = standPositions.some(([ss]) => abs(s - ss) < 15.2)
    const nearHeroMill = Math.hypot(pos(s, 15.5).x - heroMillPos.x, pos(s, 15.5).z - heroMillPos.z) < 20.0

    if (!inCliffZone && !nearHeroMill && (j < 3 || s > length - 16 || j % 7 === 0 || j % 7 === 1 || j % 7 === 4)) {
      const sVilla = j === 1 ? s - 2.4 : j === 2 ? s + 1.8 : s
      const setback = (nearStand ? 19.6 : 15.8) + (rand() - 0.5) * 1.5
      const pt = pos(sVilla, setback, 0)
      const yawJitter = (rand() - 0.5) * 0.12
      const tooClose = placedStreetVillas.some((v) => Math.hypot(pt.x - v.x, pt.z - v.z) < 9.4)
      if (!tooClose) {
        buildVilla(pt.x, pt.z, heading(sVilla) - PI / 2 + 0.16 + yawJitter, j, 0.94 + rand() * 0.14, {
          suppressAwning: nearStand,
        })
        placedStreetVillas.push({ x: pt.x, z: pt.z })
      }
    }

    if (!inCliffZone && !nearStand && !nearHeroMill) {
      const tLat = 11.1 + (rand() - 0.5) * 1.3
      const tp = pos(s + 2.2, tLat, 0)
      if (j % 6 === 3) {
        addCafeCorner(s + 2.4, 10.95, j % 2 === 0 ? vermilion : aegean)
      } else if (j % 4 === 0) {
        addCypress(tp.x, tp.z, 0.95 + rand() * 0.38)
      } else if (j % 5 === 0) {
        addUmbrellaPine(tp.x, tp.z, 0.88 + rand() * 0.28)
      } else {
        addCitrusTree(tp.x, tp.z, 0.84 + rand() * 0.34, j % 3 === 0)
      }
    }

    // Crisp Mediterranean shrubs strictly tucked behind the rustic dry-stone wall (lat >= 9.55 -> ZERO wall clipping!)
    if (!inCliffZone && !nearStand) {
      for (let u = 0; u < 3; u++) {
        const sp = pos(s + u * 3.2 + rand() * 0.8, 9.55 + rand() * 0.45, 0)
        const blossom = u === 1 ? (j % 2 === 0 ? 0xe83f78 : 0xfad228) : undefined
        addCoastalShrub(sp.x, sp.z, 0.56 + rand() * 0.24, blossom)
      }
    }

    // Grounded angular coastal rocks below the seaward cliff drop-off (clear of harbor wharf & jetty!)
    if (j % 2 === 0 && (s < 1.0 || s > PIER_OPEN_MAX + 12.0)) {
      const rp = pos(s + rand() * 4, -11.8 - rand() * 4.2, 0)
      addSeaRock(rp.x, rp.z, 1.7 + rand() * 1.4, 1.1 + rand() * 0.85, 1.6 + rand() * 1.4, 0xcfb996)
    }
  }

  // --- Dramatic Angular Stratified Coastal Limestone Cliffs (with strict 11m villa-proximity exclusion guard!) ---
  function buildCoastalCliffWalls() {
    const isNearVilla = (x: number, z: number) =>
      placedStreetVillas.some((v) => Math.hypot(x - v.x, z - v.z) < 11.2)
    const cliffTones = [0xd4be9c, 0xc2ab89, 0xdcc7a4, 0xb69e7e]
    const cliffRanges: readonly [number, number][] = [
      [36, 122],
      [178, 236],
    ]
    for (const [sStart, sEnd] of cliffRanges) {
      for (let s = sStart; s <= sEnd; s += 5.4) {
        // Recess the high course behind the roadside slabs. Carry each foot
        // below the track datum even when the hillside rises under the crest.
        const nearHeroCam = s >= 83 && s <= 117
        const latBase1 = nearHeroCam ? 14.92 : 12.8
        const p1 = pos(s, latBase1 + (rand() - 0.5) * 1.0, 0)
        if (!isNearVilla(p1.x, p1.z)) {
          const y1 = p1.y - 0.48
          setFrame(p1.x, y1, p1.z, heading(s) + (rand() - 0.5) * 0.65)
          const h1 = (nearHeroCam ? 3.2 + rand() * 1.8 : 3.8 + rand() * 2.6) + Math.max(0, sampleTerrainHeight(p1.x, p1.z) - y1 - 1.2)
          const w1 = nearHeroCam ? 2.2 + rand() * 0.8 : 2.7 + rand() * 1.1
          const d1 = nearHeroCam ? 2.8 + rand() * 0.9 : 3.6 + rand() * 1.4
          stamp(
            bRock,
            rand() > 0.5 ? rockA : rockB,
            cliffTones[Math.floor(s) % cliffTones.length],
            0,
            h1 * 0.46,
            0,
            w1,
            h1 * 0.56,
            d1,
            (rand() - 0.5) * 0.14,
            (rand() - 0.5) * 0.14,
            0,
            {
              ao: 0.3,
              splash: 0.24,
              uvWorld: true,
            },
          )
          stamp(
            bRock,
            rand() > 0.5 ? rockB : rockA,
            cliffTones[(Math.floor(s) + 1) % cliffTones.length],
            -1.0 + rand() * 0.7,
            h1 * 0.24,
            1.35 + (rand() - 0.5) * 0.8,
            w1 * 0.66,
            h1 * 0.36,
            d1 * 0.58,
            (rand() - 0.5) * 0.18,
            (rand() - 0.5) * 0.16,
            rand() * 1.5,
            {
              ao: 0.34,
              splash: 0.26,
              uvWorld: true,
            },
          )
          // Lower talus scree boulders blending the right cliff foot organically into the coastal hillside slope (fixes 03-corner cliff seam!)
          const pFoot = pos(s + 1.2, latBase1 - 2.3 + (rand() - 0.5) * 0.7, 0)
          if (!isNearVilla(pFoot.x, pFoot.z)) {
            const yFoot = pFoot.y - 0.26
            setFrame(pFoot.x, yFoot, pFoot.z, rand() * tau)
            const fh = 1.15 + rand() * 0.95 + Math.max(0, sampleTerrainHeight(pFoot.x, pFoot.z) - yFoot)
            stamp(
              bRock,
              rockA,
              cliffTones[(Math.floor(s) + 3) % cliffTones.length],
              0,
              fh * 0.36,
              0,
              1.4 + rand() * 0.7,
              fh * 0.52,
              1.3 + rand() * 0.7,
              0,
              0,
              0,
              {
                ao: 0.36,
                splash: 0.28,
                uvWorld: true,
              },
            )
          }
        }

        const p2 = pos(s + 2.2, 17.2 + (rand() - 0.5) * 1.8, 0)
        if (!isNearVilla(p2.x, p2.z)) {
          const y2 = p2.y - 1.24
          setFrame(p2.x, y2, p2.z, heading(s) + rand() * 1.4)
          const h2 = 6.0 + rand() * 4.0 + Math.max(2.84, sampleTerrainHeight(p2.x, p2.z) - y2 - 1.4)
          stamp(
            bRock,
            rand() > 0.5 ? rockB : rockA,
            cliffTones[(Math.floor(s) + 2) % cliffTones.length],
            0,
            h2 * 0.46,
            0,
            3.9 + rand() * 1.5,
            h2 * 0.56,
            4.4 + rand() * 1.6,
            (rand() - 0.5) * 0.14,
            (rand() - 0.5) * 0.12,
            0,
            {
              ao: 0.3,
              splash: 0.22,
              uvWorld: true,
            },
          )
        }

        // Near 0-10m scale cues: multi-blade olive/golden wild coastal grass fans & scree pebbles along wall crevices!
        for (let gt = 0; gt < 3; gt++) {
          const sTuft = s + gt * 1.8 + rand() * 0.7
          const pCrevice = pos(sTuft, 7.05, 0.02)
          setFrame(pCrevice.x, pCrevice.y, pCrevice.z, heading(sTuft) + (rand() - 0.5) * 1.4)
          const gScale = 0.29 + rand() * 0.17
          stamp(bFoliage, grassTuft, gt % 2 === 0 ? 0x3b4f26 : 0x6a6434, 0.02, 0.0, 0, gScale, gScale * (0.85 + rand() * 0.45), gScale, 0, 0, rand() * tau, { ao: 0.34 })
          const pCapGrass = pos(sTuft + 0.5, 8.14, 0.76)
          setFrame(pCapGrass.x, pCapGrass.y, pCapGrass.z, rand() * tau)
          const cgScale = 0.31 + rand() * 0.19
          stamp(bFoliage, grassTuft, gt === 1 ? 0x726936 : 0x344a22, 0, 0, 0, cgScale, cgScale * (0.9 + rand() * 0.4), cgScale, 0, 0, 0, {
            ao: 0.3,
          })
          if (gt < 2) {
            const pScree = pos(sTuft + 0.7, 8.5 + rand() * 0.8, 0)
            if (!isNearVilla(pScree.x, pScree.z)) {
              const yScree = Math.max(pScree.y + 0.16, sampleTerrainHeight(pScree.x, pScree.z))
              setFrame(pScree.x, yScree, pScree.z, rand() * tau)
              const pr = 0.24 + rand() * 0.32
              stamp(bRock, rockA, cliffTones[(Math.floor(sTuft) + gt) % cliffTones.length], 0, pr * 0.36, 0, pr * 1.3, pr * 0.72, pr, 0, 0, 0, { ao: 0.36, uvWorld: true })
            }
          }
        }

        const pEdge = pos(s + 1.4, 9.05 + rand() * 0.65, 0)
        addCoastalShrub(pEdge.x, pEdge.z, 0.66 + rand() * 0.4, undefined)
        const pEdge2 = pos(s + 3.8, 9.55 + rand() * 0.75, 0)
        addCoastalShrub(pEdge2.x, pEdge2.z, 0.78 + rand() * 0.44, undefined)
        const pLedge = pos(s + 2.6, 13.4 + rand() * 1.4, 0)
        addCoastalShrub(pLedge.x, pLedge.z, 0.96 + rand() * 0.5, undefined)

        if (Math.round(s) % 16 === 0) {
          const pp = pos(s + 1.5, 14.5 + rand() * 1.8, 0)
          const py = Math.max(pp.y + 2.4, sampleTerrainHeight(pp.x, pp.z))
          addUmbrellaPine(pp.x, pp.z, 0.86 + rand() * 0.44, py, heading(s) + PI / 2 + (rand() - 0.5) * 0.55)
        }
      }
    }

    // Hero overhanging gnarled Umbrella Pines leaning cleanly into the upper-left corner of 05-hero-reference.png!
    // Positioned at s=95.6..91.8 so backlit pine canopy boughs frame the upper-left gracefully without looming too close!
    const heroPineFrame = pos(95.8, 11.6, 0)
    addUmbrellaPine(heroPineFrame.x, heroPineFrame.z, 0.96, heroPineFrame.y - 0.15, heading(95.8) + PI, 1.65)
    const heroPine0 = pos(91.4, 11.2, 0)
    addUmbrellaPine(heroPine0.x, heroPine0.z, 0.98, heroPine0.y + 0.15, heading(91.4) + PI + 0.18, 1.45)
    const heroPine0b = pos(103.5, 11.4, 0)
    addUmbrellaPine(heroPine0b.x, heroPine0b.z, 1.05, Math.max(heroPine0b.y + 0.3, sampleTerrainHeight(heroPine0b.x, heroPine0b.z) - 0.8), heading(103.5) + PI - 0.15, 1.45)
    const heroPine1 = pos(86.5, 12.2, 0)
    addUmbrellaPine(heroPine1.x, heroPine1.z, 1.10, Math.max(heroPine1.y + 1.4, sampleTerrainHeight(heroPine1.x, heroPine1.z)), heading(86.5) + PI * 0.82)
    const heroPine2 = pos(76.5, 13.8, 0)
    addUmbrellaPine(heroPine2.x, heroPine2.z, 1.08, Math.max(heroPine2.y + 2.0, sampleTerrainHeight(heroPine2.x, heroPine2.z)), heading(76.5) + PI * 0.72)
    // Lush sunlit Mediterranean olive shrubs & coastal shrubs clinging to the foreground-left cliff wall & Turn 1 foot!
    for (const [ss, lat, sc] of [
      [104.2, 9.2, 0.98],
      [106.4, 9.8, 1.15],
      [108.5, 10.6, 1.24],
      [110.2, 11.4, 1.18],
      [101.4, 9.4, 0.92],
      [42.0, 10.2, 1.12],
      [48.5, 10.6, 1.25],
      [54.5, 10.4, 1.18],
      [61.0, 10.8, 1.20],
    ] as const) {
      const lp = pos(ss, lat, 0)
      addCoastalShrub(lp.x, lp.z, sc, undefined)
    }

    // Fractures running down the roadside cut with broom growing on the shoulders.
    for (let i = 0; i < 32; i++) {
      const s = 69 + i*1.318
      const base = pos(s, 10.82 + 0.29 * sin(i * 0.95))
      const ht = 3.55 + .9*sin(i*.67) + .34*cos(i*3.8)
      setFrame(base.x, base.y+ht*.38, base.z, heading(s)+.32*sin(i))
      stamp(bRock, i%3 ? rockA : rockB, i%2 ? 0xc8af99 : 0xbca79a, 0,0,0,
        1.78,ht*.75,1.53,-.18+.11*sin(i),-.155,.29*cos(4*i),{ao:.46})
      for (let j = 0; j < 9; j++) {
        stamp(bNeedles,spray,j%2 ? 0xb9ac7d : 0x82834f,-1.04+.66*sin(j),ht*.51+sin(j*7)*.34,
          cos(j*2),1.23,.96,.63,sin(j),-.75,j,{ao:.34})
      }
    }
    for (const [s,x] of [[84,10.8],[76,12.7],[72,11.3]]) {
      const ledge = pos(s,x,3.15)
      addUmbrellaPine(ledge.x,ledge.z,.732,ledge.y,heading(s)+1.61,1.14)
    }
    // Secondary dramatic rocky coastal cliff spur & overhanging Umbrella Pine framing the subtle far-right coastal edge!
    const rightCliffPt = new T.Vector3(49,0,-111)
    for (let k = 0; k < 5; k++) {
      const rx = rightCliffPt.x + (k - 2) * 4.4
      const rz = rightCliffPt.z + (k % 2) * 3.2 - 4.0
      const h = 8.4 + (k === 2 ? 3.2 : (k % 2) * 1.6)
      setFrame(rx, SEA_LEVEL - 3.4 + h * 0.5, rz, k * 0.7)
      stamp(bRock, k % 2 === 0 ? rockA : rockB, cliffTones[k % cliffTones.length], 0, 0, 0, 4.2, h * 0.72, 3.8, 0, 0, 0, {
        ao: 0.28,
        splash: 0.28,
        uvWorld: true,
      })
    }
    addUmbrellaPine(rightCliffPt.x - 6.2, rightCliffPt.z - 1.7, 1.12, 2.64, 2.3, 1.19)
    addUmbrellaPine(rightCliffPt.x + .5, rightCliffPt.z - 3.5, 1.45, 4.41, 1.1, 1.35)

  }
  buildCoastalCliffWalls()

  // Talus overlaps the base of the cut. Split slabs share the dip of
  // the main cliff, with different fracture widths and weathered edges.
  const rubble = makeRand(174)
  for (let k=0; k<68; k++) {
    const s = 81 + k*.485
    const bank = pos(s,8.72+rubble()*.69)
    const ht = .98 + 1.28*rubble()
    setFrame(bank.x,bank.y+.46*ht,bank.z,heading(s)+.22*rubble())
    stamp(bRock,k%3 ? rockA : rockB,k%2 ? 0xb09a8d : 0xccaf99,0,0,0,.74,ht*.72,.89,
      -.28-.13*rubble(),.21*rubble(),.37*rubble(),{ao:.42})
    for (let i=0; i<5; i++) {
      stamp(bNeedles,spray,i%2 ? 0x778d4b : 0xabac6f,-.1+rubble()*.48,ht*.48+.43*rubble(),
        rubble()-.5,1.32,.89,1,rubble()-.5,-.56,i*2.4,{ao:.27})
    }
  }
  // Terraces follow the village cut. Each stratum starts below the
  // lower shoulder and meets the underside of the next stepped bench.
  const ledgeRand = makeRand(8621)
  for (let s = 124; s < 169; s += 1.83) {
    for (let level = 0; level < 3; level++) {
      const lat = 15.6 + level * 3.68 + ledgeRand() * 0.68
      const p = pos(s, lat)
      if (placedStreetVillas.some((v) => Math.hypot(v.x - p.x, v.z - p.z) < 4.95)) continue
      const lower = pos(s, lat - 2.91)
      const bottom = sampleTerrainHeight(lower.x, lower.z) - 1.29
      const top = Math.max(bottom + 2, sampleTerrainHeight(p.x, p.z) + 1.21 + ledgeRand())
      setFrame(p.x, (bottom + top) * 0.5, p.z, heading(s) + 0.23 * ledgeRand())
      stamp(
        bRock,
        level % 2 ? rockA : rockB,
        level % 2 ? 0xc6a98c : 0xb99a7a,
        0,
        0,
        0,
        2.1,
        (top - bottom) * 0.59,
        1.94,
        -0.21,
        -0.13,
        ledgeRand() * 0.32,
        { ao: 0.41 },
      )
      for (let j = 0; j < 10; j++) {
        const a = j * 2.4
        stamp(
          bNeedles,
          spray,
          j % 2 ? 0x77935c : 0x87914d,
          cos(a),
          (top - bottom) * 0.468 + ledgeRand() * 0.5,
          sin(a),
          2.37,
          1.76,
          0.82,
          0.15,
          -0.78,
          a,
          { ao: 0.4 },
        )
      }
    }
  }

  // Root low scrub in the shoulder instead of leaving a bare terrain strip
  // below the village. Keep the existing roadside clearances for stalls.
  const vergeRand = makeRand(4651)
  for (let j = 0; j < 54; j++) {
    const s = 127 + j * 0.75
    const bank = pos(s, 12.67 + vergeRand() * 1.33)
    const y = Math.max(bank.y, sampleTerrainHeight(bank.x, bank.z))
    setFrame(bank.x, y - 0.45, bank.z, heading(s))
    stamp(bRock, j % 2 ? rockA : rockB, 0xcfb995, 0, 0, 0, 1.254, 1.21, 1.64, 0.17, 0.18, vergeRand(), { ao: 0.26 })
    for (let k = 0; k < 6; k++) {
      stamp(bNeedles, spray, k % 2 ? 0x879f61 : 0x687847, -0.65, 0.42 + vergeRand(), vergeRand() - 0.4, 1.8, 1.65, 1, 0.34, -0.64, k * 2.4, {
        ao: 0.36,
      })
    }
  }
  for (let v = 0; v < 1280; v++) {
    const s = vergeRand() * length
    if (standPositions.some(([ss]) => abs(ss - s) < 4.9)) continue
    const point = pos(s, 8.47 + vergeRand() * 3.16)
    const y = sampleTerrainHeight(point.x, point.z)
    setFrame(point.x, y - 0.17, point.z, vergeRand() * tau)
    const sz = 0.56 + vergeRand() * 1.49
    const tint = [0xb7b061, 0x828351, 0x566337, 0xa59d53][v % 4]
    stamp(bNeedles, spray, tint, 0, 0.24 * sz, 0, sz, sz * 0.96, 1, 0.17, -0.28, v * 1.34)
    stamp(bNeedles, spray, tint, 0, 0.24 * sz, 0, sz, sz * 0.92, 1, -0.17, -0.56, v * 1.34 + 1.54)
    if (v % 4 === 0) stamp(bFoliage, grassTuft, tint, 0, 0.05, 0, sz * 0.46, sz * 0.42, sz * 0.47)
  }

  // --- 5. Festival Bunting (Placed strictly in village zones, keeping golden coastal cliff & lighthouse vistas pure!) ---
  const buntingSpots = [148, length * 0.50, length * 0.78, length - 24]
  const pennantColors = [0xf8c220, aegean, vermilion, ivory, cobalt]
  for (const s of buntingSpots) {
    placeOnTrack(s, 0, 0, 0, false)
    for (const side of D) {
      stamp(bStone, getCyl(0.85, 8), warmStone, side * 7.64, 0.32, 0, 0.22, 0.75, 0.22, 0, 0, 0, { ao: 0.16 })
      stamp(bTrim, getCyl(0.82, 8), ivory, side * 7.64, 4.35, 0, 0.078, 8.4, 0.078, 0, 0, 0, { ao: 0.10 })
      stamp(bMetal, sphereMed, brass, side * 7.64, 8.62, 0, 0.19, 0.19, 0.19)
    }
    for (let j = -10; j <= 10; j++) {
      const x = j * 0.72
      const sag = 6.95 + x * x * 0.026
      const slope = x * 0.052
      stamp(bWood, cube, darkWood, x, sag, 0, 0.78, 0.042, 0.042, slope)
      const pCol = pennantColors[(j + 10) % pennantColors.length]
      stamp(
        bCloth,
        getCyl(52, 4),
        pCol,
        x,
        sag - 0.36,
        0.02,
        0.0062,
        0.72,
        0.0062,
        slope,
        0.08 * sin(j * 1.4),
        0,
        { ao: 0.06 },
      )
    }
  }

  // --- 6. Elevated Start / Finish Archway Gantry (Clears Top HUD Cue & Frames Cliff Lighthouse Cleanly!) ---
  placeOnTrack(gate, 0, 0, 0, false)
  for (const side of D) {
    stamp(gStone, cube, warmStone, side * 7.42, 0.50, 0, 1.38, 1.6, 1.44, 0, 0, 0, { ao: 0.18, uvWorld: true })
    stamp(gTrim, cube, aegean, side * 7.42, 5.55, 0, 0.86, 9.2, 0.92, 0, 0, 0, { ao: 0.12 })
    for (let j = 0; j < 4; j++) {
      stamp(gTrim, cube, j % 2 === 0 ? vermilion : ivory, side * 7.42, 1.55 + j * 1.05, 0, 0.92, 0.96, 0.98, 0, 0, 0, {
        ao: 0.10,
      })
    }
    for (const sx of D) {
      for (const sz of D) {
        stamp(gMetal, getCyl(1, 6), darkIron, side * 7.42 + sx * 0.49, 5.55, sz * 0.51, 0.046, 9.6, 0.046)
      }
    }
    stamp(gFruit, sphereHi, orangeCol, side * 7.42, 10.95, 0, 0.74, 0.68, 0.68, 0, 0, 0, { ao: 0.08 })
    stamp(gFoliage, leafA, 0x3b5e30, side * 7.42 + side * 0.35, 11.62, 0.06, 0.45, 0.15, 0.23, side * 0.44)
    stamp(gFoliage, leafB, 0x4f7236, side * 7.42 - side * 0.24, 11.58, 0.10, 0.31, 0.12, 0.19, -side * 0.35)
  }
  // Raised sleek overhead banner beam (y = 9.90, bottom clearance = 9.10 -> clears HUD cue & lighthouse in 01-start!)
  stamp(gTrim, cube, aegean, 0, 9.90, 0, 15.7, 1.52, 0.92, 0, 0, 0, { ao: 0.10 })
  stamp(gMetal, cube, brass, 0, 9.11, 0, 15.95, 0.18, 1.04, 0, 0, 0, { ao: 0.06 })
  stamp(gMetal, cube, brass, 0, 10.69, 0, 15.95, 0.18, 1.04, 0, 0, 0, { ao: 0.06 })
  for (let pod = -2; pod <= 2; pod++) {
    stamp(gMetal, cube, darkIron, pod * 1.15, 9.11, 0.48, 0.38, 0.16, 0.14)
    stamp(gFruit, sphereMed, pod === 0 ? 0x42e056 : 0xf4bc24, pod * 1.15, 9.11, 0.56, 0.085, 0.085, 0.04)
  }

  const bannerTex = canvasTex(1024, 128, () => {})
  function setBanner(text: string) {
    const g = (bannerTex.image as HTMLCanvasElement).getContext('2d')!
    g.clearRect(0, 0, 1024, 128)
    g.fillStyle = '#0c4f59'
    g.fillRect(0, 0, 1024, 128)
    g.fillStyle = '#12828c'
    g.fillRect(8, 8, 1008, 112)
    g.fillStyle = 'rgba(12,28,48,0.42)'
    g.textAlign = 'center'
    g.font = 'italic 1000 94px sans-serif'
    g.fillText(text, 515, 99, 570)
    g.fillStyle = '#fff9eb'
    g.fillText(text, 512, 95, 570)
    for (const t of [12, 820]) {
      for (let j = 0; j < 6; j++) {
        for (let k = 0; k < 4; k++) {
          g.fillStyle = (j + k) % 2 ? '#faf5e6' : '#182b47'
          g.fillRect(t + j * 32, k * 32, 32, 32)
        }
      }
    }
    bannerTex.needsUpdate = true
  }
  setBanner(title)
  const bannerGeo = new T.PlaneGeometry(14.0, 1.38)
  const bannerMat = new T.MeshStandardMaterial({
    map: bannerTex,
    roughness: 0.58,
    metalness: 0.04,
  })
  const logoFront = new T.Mesh(bannerGeo, bannerMat)
  logoFront.position.copy(pos(gate, 0, 9.90))
  logoFront.rotation.y = heading(gate)
  logoFront.position.addScaledVector(new T.Vector3(0, 0, 1).applyQuaternion(logoFront.quaternion), 0.49)
  gateSet.add(logoFront)
  const logoBack = new T.Mesh(bannerGeo, bannerMat)
  logoBack.position.copy(pos(gate, 0, 9.90))
  logoBack.rotation.y = heading(gate) + PI
  logoBack.position.addScaledVector(new T.Vector3(0, 0, 1).applyQuaternion(logoBack.quaternion), 0.49)
  gateSet.add(logoBack)
  disposables.push(bannerTex, bannerGeo, bannerMat)

  // Flush all static world buckets into single batched draw calls!
  const builtMeshes: Array<T.Mesh | null> = [
    buildBucket(bStucco, stuccoMat, worldGroup, true, true),
    buildBucket(bRoof, roofMat, worldGroup, true, true),
    buildBucket(bStone, stoneMat, worldGroup, true, true),
    buildBucket(bRock, rockMat, worldGroup, true, true),
    buildBucket(bWood, woodMat, worldGroup, true, true),
    buildBucket(bNeedles, pineMat, worldGroup, true, true),
    buildBucket(bFoliage, foliageMat, worldGroup, true, true),
    buildBucket(bTrim, trimMat, worldGroup, true, true),
    buildBucket(bFruit, fruitMat, worldGroup, true, true),
    buildBucket(bMetal, metalMat, worldGroup, true, true),
    buildBucket(bGlass, glassMat, worldGroup, false, true),
    buildBucket(bBeacon, beaconMat, worldGroup, false, false),
    buildBucket(bCloth, clothMat, worldGroup, true, false),
    buildBucket(gStone, stoneMat, gateSet, true, true),
    buildBucket(gTrim, trimMat, gateSet, true, true),
    buildBucket(gMetal, metalMat, gateSet, true, true),
    buildBucket(gFruit, fruitMat, gateSet, true, true),
    buildBucket(gFoliage, foliageMat, gateSet, true, true),
  ]
  for (const m of builtMeshes) {
    if (m) disposables.push(m.geometry)
  }

  // --- 7. Subtle Drifting Sunlit Citrus Blossom Petals (kept airy over inland groves — ZERO seawall stray specks!) ---
  const petalCount = 64
  const petalGeo = new T.PlaneGeometry(0.11, 0.065)
  const petalMat = new T.MeshBasicMaterial({
    color: 0xfff8e2,
    side: T.DoubleSide,
    transparent: true,
    opacity: 0.68,
    depthWrite: false,
  })
  const petals = new T.InstancedMesh(petalGeo, petalMat, petalCount)
  const petalSeeds: Array<{ s: number; lat: number; y: number; speed: number; phase: number }> = []
  const petalCols = [new T.Color(0xfff6dc), new T.Color(0xffe4a8), new T.Color(0xf8bed0), new T.Color(0xe2f5be)]
  for (let k = 0; k < petalCount; k++) {
    petals.setColorAt(k, petalCols[k % petalCols.length])
    petalSeeds.push({
      s: rand() * length,
      lat: 4.0 + rand() * 11.0, // stays over inland trees/gardens, never overlapping seaward seawall!
      y: 3.0 + rand() * 4.5,
      speed: 0.4 + rand() * 0.7,
      phase: rand() * tau,
    })
  }
  if (petals.instanceColor) petals.instanceColor.needsUpdate = true
  petals.frustumCulled = false
  worldGroup.add(petals)
  disposables.push(petalGeo, petalMat)

  cube.dispose()
  sphereMed.dispose()
  sphereHi.dispose()
  torus.dispose()
  leafA.dispose()
  leafB.dispose()
  grassTuft.dispose()
  rockA.dispose()
  rockB.dispose()
  gablePrism.dispose()
  cone8.dispose()
  cone12.dispose()
  for (const g of cylCache.values()) g.dispose()

  const petalDummy = new T.Object3D()

  return {
    update(time: number, front: boolean, reduced: boolean) {
      gateSet.visible = !front
      breezeUniform.value = time
      breezeAmpUniform.value = reduced ? 0 : 1
      for (const m of mills) {
        m.rotation.z = reduced ? 0.48 : time * 0.74 + 0.48
      }
      if (!reduced) {
        for (const b of boats) {
          b.group.position.y = b.baseY + sin(time * 1.35 + b.phase) * 0.08
          b.group.rotation.z = sin(time * 1.15 + b.phase) * 0.032
          b.group.rotation.x = cos(time * 0.95 + b.phase * 1.3) * 0.022
        }
      }
      petals.visible = !reduced
      if (!reduced) {
        for (let k = 0; k < petalCount; k++) {
          const ps = petalSeeds[k]
          const sCur = (ps.s + time * ps.speed * 1.4) % length
          const latCur = ps.lat + sin(time * 0.8 + ps.phase) * 1.4
          const yCur = ps.y + cos(time * 1.2 + ps.phase) * 0.55
          const wp = pos(sCur, latCur, yCur)
          petalDummy.position.copy(wp)
          petalDummy.rotation.set(time * 1.6 + ps.phase, time * 1.2 + ps.phase, sin(time * 2.1 + ps.phase))
          petalDummy.updateMatrix()
          petals.setMatrixAt(k, petalDummy.matrix)
        }
        petals.instanceMatrix.needsUpdate = true
      }
    },
    setBanner,
    dispose() {
      for (const d of disposables) d.dispose()
      scene.remove(worldGroup, gateSet)
    },
  }
}
