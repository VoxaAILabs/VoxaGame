import * as T from 'three'
import { pos, heading, length, gate } from './race'
import { SEA_LEVEL, sampleTerrainHeight, sampleTrackRelation } from './terrain'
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

// Smooth organic deformed sphere for lush non-lollipop foliage clusters (64 verts: smooth, fast cold-boot!).
function createSmoothFoliageClusterGeo(wobble: number, seedInit: number): T.BufferGeometry {
  const g = new T.SphereGeometry(1, 9, 7)
  const p = g.getAttribute('position')
  for (let k = 0; k < p.count; k++) {
    const x = p.getX(k)
    const y = p.getY(k)
    const z = p.getZ(k)
    const w =
      1 +
      wobble *
        (sin(x * 3.6 + seedInit) * cos(z * 3.4 - seedInit * 0.7) * 0.65 +
          sin(y * 4.2 + x * 2.1 + seedInit * 1.3) * 0.35)
    p.setXYZ(k, x * w, y * w, z * w)
  }
  g.computeVertexNormals()
  return g
}

// Jagged faceted rock cluster geometry for natural coastal boulders & cliff outcrops.
function createOrganicClusterGeo(detail: number, wobble: number, seedInit: number): T.BufferGeometry {
  const g = new T.IcosahedronGeometry(1, detail)
  const p = g.getAttribute('position')
  for (let k = 0; k < p.count; k++) {
    const x = p.getX(k)
    const y = p.getY(k)
    const z = p.getZ(k)
    const w =
      1 +
      wobble *
        (sin(x * 3.9 + seedInit) * cos(z * 3.5 - seedInit * 0.7) * 0.65 +
          sin(y * 4.7 + x * 2.1 + seedInit * 1.3) * 0.35)
    p.setXYZ(k, x * w, y * w, z * w)
  }
  g.computeVertexNormals()
  return g
}

// Curved billowing triangular sail geometry with subtle realistic camber & thickness.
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
): SceneryHandle {
  const disposables: Array<{ dispose(): void }> = []
  const rand = makeRand(2323)
  const worldGroup = new T.Group()
  const gateSet = new T.Group()
  scene.add(worldGroup, gateSet)

  // --- Shared PBR Material Buckets ---
  const stuccoMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.stucco.map,
      normalMap: textures.stucco.normalMap,
      normalScale: new T.Vector2(1.05, 1.05),
      roughnessMap: textures.stucco.roughnessMap,
      roughness: 0.92,
      metalness: 0.0,
      vertexColors: true,
    }),
    { scale: 0.08, colorStrength: 0.10, roughStrength: 0.14 },
  )

  const roofMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.terracotta.map,
      normalMap: textures.terracotta.normalMap,
      normalScale: new T.Vector2(1.45, 1.45),
      roughnessMap: textures.terracotta.roughnessMap,
      roughness: 0.88,
      metalness: 0.02,
      vertexColors: true,
    }),
    { scale: 0.11, colorStrength: 0.10, roughStrength: 0.14 },
  )

  const stoneMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.masonry.map,
      normalMap: textures.masonry.normalMap,
      normalScale: new T.Vector2(1.3, 1.3),
      roughnessMap: textures.masonry.roughnessMap,
      roughness: 0.94,
      metalness: 0.02,
      vertexColors: true,
    }),
    { scale: 0.07, colorStrength: 0.11, roughStrength: 0.14 },
  )

  // Dedicated natural stratified cliff-rock material for boulders & sea-stacks (NO masonry brick lines!).
  const rockMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.terrain.map,
      normalMap: textures.terrain.normalMap,
      normalScale: new T.Vector2(1.65, 1.65),
      roughnessMap: textures.terrain.roughnessMap,
      roughness: 0.95,
      metalness: 0.0,
      vertexColors: true,
    }),
    { scale: 0.09, colorStrength: 0.14, roughStrength: 0.12 },
  )

  const woodMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.wood.map,
      normalMap: textures.wood.normalMap,
      normalScale: new T.Vector2(1.0, 1.0),
      roughnessMap: textures.wood.roughnessMap,
      roughness: 0.84,
      metalness: 0.02,
      vertexColors: true,
    }),
    { scale: 0.16, colorStrength: 0.09, roughStrength: 0.12 },
  )

  const breezeUniform = { value: 0 }
  const breezeAmpUniform = { value: 1 }

  const foliageMat = new T.MeshStandardMaterial({
    map: textures.foliage.map,
    normalMap: textures.foliage.normalMap,
    normalScale: new T.Vector2(0.85, 0.85),
    roughnessMap: textures.foliage.roughnessMap,
    roughness: 0.90,
    metalness: 0.0,
    envMapIntensity: 0.42,
    vertexColors: true,
  })
  // Subtle organic coastal breeze sway & warm backlit subsurface leaf glow.
  foliageMat.customProgramCacheKey = () => 'citrus-foliage-breeze-v1'
  foliageMat.onBeforeCompile = (shader) => {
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
        float swayPhase = position.x * 0.42 + position.z * 0.37 + position.y * 0.25;
        float swayHeight = smoothstep(0.6, 4.5, position.y);
        float sway = sin(uBreezeTime * 1.9 + swayPhase) * 0.075 * swayHeight * uBreezeAmp;
        transformed.x += sway;
        transformed.z += cos(uBreezeTime * 1.45 + swayPhase * 1.2) * 0.055 * swayHeight * uBreezeAmp;`,
      )
  }

  const trimMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.stucco.map,
      normalMap: textures.stucco.normalMap,
      normalScale: new T.Vector2(0.45, 0.45),
      roughnessMap: textures.stucco.roughnessMap,
      roughness: 0.56,
      metalness: 0.04,
      vertexColors: true,
    }),
    { scale: 0.2, colorStrength: 0.07, roughStrength: 0.10 },
  )

  const fruitMat = new T.MeshPhysicalMaterial({
    normalMap: textures.stucco.normalMap,
    normalScale: new T.Vector2(0.42, 0.42),
    roughness: 0.34,
    metalness: 0.0,
    clearcoat: 0.45,
    clearcoatRoughness: 0.28,
    vertexColors: true,
  })

  const metalMat = new T.MeshStandardMaterial({
    roughness: 0.34,
    metalness: 0.78,
    vertexColors: true,
  })

  const glassMat = new T.MeshPhysicalMaterial({
    roughness: 0.10,
    metalness: 0.18,
    clearcoat: 1.0,
    clearcoatRoughness: 0.08,
    envMapIntensity: 1.55,
    vertexColors: true,
  })

  const beaconMat = new T.MeshStandardMaterial({
    color: 0xffefc0,
    emissive: 0xffca48,
    emissiveIntensity: 1.45,
    roughness: 0.25,
    metalness: 0.1,
  })

  const clothMat = new T.MeshStandardMaterial({
    roughness: 0.86,
    metalness: 0.0,
    side: T.DoubleSide,
    vertexColors: true,
  })
  clothMat.customProgramCacheKey = () => 'citrus-cloth-flutter-v1'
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

  // Reusable primitive geometries (smooth 64-vert foliage spheres keep cold boot fast with zero plastic facets!)
  const cube = new T.BoxGeometry(1, 1, 1)
  const sphereMed = new T.SphereGeometry(1, 14, 10)
  const sphereHi = new T.SphereGeometry(1, 20, 14)
  const torus = new T.TorusGeometry(1, 0.04, 8, 24)
  const leafA = createSmoothFoliageClusterGeo(0.16, 1.3)
  const leafB = createSmoothFoliageClusterGeo(0.18, 4.7)
  const rockGeo = createOrganicClusterGeo(1, 0.28, 8.9)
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

  // Buckets for static world geometry
  const bStucco = createBucket()
  const bRoof = createBucket()
  const bStone = createBucket()
  const bRock = createBucket()
  const bWood = createBucket()
  const bFoliage = createBucket()
  const bTrim = createBucket()
  const bFruit = createBucket()
  const bMetal = createBucket()
  const bGlass = createBucket()
  const bBeacon = createBucket()
  const bCloth = createBucket()

  // Separate buckets for start/finish gateSet (hidden in menu showcase)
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
    tmpN.getNormalMatrix(tmpM)
    tmpCol.setHex(colHex)
    const start = bucket.p.length / 3
    const P = g.getAttribute('position')
    const norm = g.getAttribute('normal')
    const U = g.getAttribute('uv')
    const aoAmt = opts.ao ?? 0.22
    const splashAmt = opts.splash ?? 0
    const uvS = opts.uvScale ?? 1
    for (let j = 0; j < P.count; j++) {
      tmpV.fromBufferAttribute(P, j)
      const localY = tmpV.y // typically -0.5..+0.5 for box/cyl, -1..+1 for sphere
      tmpV.applyMatrix4(tmpM)
      bucket.p.push(tmpV.x, tmpV.y, tmpV.z)
      tmpNV.fromBufferAttribute(norm, j).applyNormalMatrix(tmpN).normalize()
      bucket.n.push(tmpNV.x, tmpNV.y, tmpNV.z)
      // Vertical cavity/ground-contact darkening + subtle ground-splash grime along lower wall base
      const hFrac = clamp01(localY + 0.5)
      let shade = (1 - aoAmt) + aoAmt * hFrac
      if (splashAmt > 0 && hFrac < 0.22) {
        const gFac = 1 - hFrac / 0.22
        shade *= 1 - gFac * splashAmt
      }
      bucket.c.push(tmpCol.r * shade, tmpCol.g * shade, tmpCol.b * shade)
      if (opts.uvWorld) {
        // World-space box-projected UVs so stretched walls/roofs maintain crisp constant texel density!
        if (abs(tmpNV.y) > 0.65) {
          bucket.uv.push(tmpV.x * 0.24 * uvS, tmpV.z * 0.24 * uvS)
        } else if (abs(tmpNV.x) > abs(tmpNV.z)) {
          bucket.uv.push(tmpV.z * 0.24 * uvS, tmpV.y * 0.24 * uvS)
        } else {
          bucket.uv.push(tmpV.x * 0.24 * uvS, tmpV.y * 0.24 * uvS)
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

  // Palette constants — warm, sunlit, calibrated Mediterranean hues (zero pure white >0.88 or neon plastic)
  const cream = 0xe8dfd0
  const warmStone = 0xd6c8b0
  const vermilion = 0xc93a2b
  const aegean = 0x18747c
  const slateBlue = 0x2a5684
  const darkIron = 0x263142
  const brass = 0xdca02e
  const timber = 0x8f5634
  const darkWood = 0x623922
  const orangeCol = 0xeb7814
  const lemonCol = 0xe8c426

  // --- Helper: Recessed Shuttered Mediterranean Window with Stone Sill & Glass Pane ---
  function addWindow(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    shutterCol: number,
    shutterAjar = 0.08,
    hasBalcony = false,
  ) {
    // Stone frame surround (front at z + 0.08), dark reflective glass pane (front at z + 0.12), cream mullions (front at z + 0.15)
    stamp(bStone, cube, warmStone, x, y, z + 0.03, w + 0.24, h + 0.26, 0.10, 0, 0, 0, { ao: 0.18 })
    stamp(bGlass, cube, 0x1d3f58, x, y, z + 0.09, w * 0.88, h * 0.88, 0.06, 0, 0, 0, { ao: 0.08 })
    // Painted cream wooden window mullions (vertical + horizontal cross proud of glass)
    stamp(bWood, cube, cream, x, y, z + 0.135, 0.06, h * 0.88, 0.04, 0, 0, 0, { ao: 0.06 })
    stamp(bWood, cube, cream, x, y + h * 0.08, z + 0.135, w * 0.88, 0.06, 0.04, 0, 0, 0, { ao: 0.06 })
    // Projecting chamfered limestone windowsill
    stamp(bStone, cube, cream, x, y - h * 0.54, z + 0.16, w + 0.34, 0.13, 0.32, 0, 0, 0, { ao: 0.16 })
    // Louvered wooden shutters angled slightly ajar for lived-in asymmetry!
    for (const s of D) {
      const openAngle = s * (0.12 + shutterAjar)
      stamp(
        bWood,
        cube,
        shutterCol,
        x + s * (w * 0.5 + 0.24),
        y,
        z + 0.14,
        0.38,
        h + 0.04,
        0.09,
        0,
        0,
        openAngle,
        { ao: 0.18 },
      )
    }
    if (hasBalcony) {
      // Stone balcony slab + wrought-iron railing + terracotta flower box
      stamp(bStone, cube, warmStone, x, y - h * 0.62, z + 0.42, w + 0.82, 0.16, 0.78, 0, 0, 0, { ao: 0.2 })
      stamp(bMetal, cube, darkIron, x, y - h * 0.12, z + 0.76, w + 0.74, 0.06, 0.06, 0, 0, 0, { ao: 0.08 })
      for (let b = -3; b <= 3; b++) {
        stamp(bMetal, cube, darkIron, x + b * ((w + 0.66) / 6), y - h * 0.36, z + 0.76, 0.04, 0.54, 0.04)
      }
      for (const s of D) {
        stamp(bMetal, cube, darkIron, x + s * (w * 0.5 + 0.34), y - h * 0.12, z + 0.42, 0.06, 0.06, 0.70)
      }
      // Terracotta window box with trailing green foliage & magenta bougainvillea blossoms
      stamp(bTrim, cube, 0xb85838, x, y - h * 0.50, z + 0.54, w * 0.78, 0.20, 0.22, 0, 0, 0, { ao: 0.2 })
      for (let k = -1; k <= 1; k++) {
        stamp(bFoliage, leafA, 0x3b863c, x + k * 0.32, y - h * 0.37, z + 0.58, 0.22, 0.18, 0.22)
        if ((k + 1) % 2 === 0) {
          stamp(bTrim, leafB, 0xd43b68, x + k * 0.26, y - h * 0.31, z + 0.64, 0.13, 0.12, 0.13)
        }
      }
    }
  }

  // --- 1. Six Distinct Mediterranean Villa & Townhouse Archetypes ---
  const stuccoPalette = [0xe8c78a, 0xeadfce, 0xe2a082, 0xb2cfc1, 0xe0b78f, 0xdca596]
  const roofPalette = [0xc45432, 0xb4442a, 0xca6c3a, 0x267e7c, 0xa8462c]
  const shutterPalette = [0x1c6f78, 0x35684e, 0x2f5378, 0x7d4c32, 0x4b7462]

  function buildVilla(
    wx: number,
    wz: number,
    yaw: number,
    variant: number,
    scale = 1.0,
    overrideH?: number,
  ) {
    const groundY = sampleTerrainHeight(wx, wz)
    setFrame(wx, groundY, wz, yaw)

    const arch = variant % 6
    const w = (arch === 1 ? 5.4 : arch === 2 ? 7.8 : arch === 5 ? 6.0 : 6.7) * scale
    const d = (arch === 1 ? 5.2 : arch === 2 ? 6.4 : 5.8) * scale
    const h = (overrideH ?? (arch === 1 ? 8.8 : arch === 5 ? 4.4 : 5.4 + rand() * 3.0)) * scale
    const wallCol = stuccoPalette[variant % stuccoPalette.length]
    const roofCol = roofPalette[(variant + (arch === 3 ? 3 : 0)) % roofPalette.length]
    const shutCol = shutterPalette[(variant + arch) % shutterPalette.length]

    // Grounded limestone foundation plinth sinking -2.6m into hillside slope (ZERO floating corners!)
    const plinthH = 3.55
    stamp(bStone, cube, warmStone, 0, -plinthH * 0.5 + 0.85, 0, w + 0.32, plinthH, d + 0.32, 0, 0, 0, {
      ao: 0.28,
      splash: 0.3,
      uvWorld: true,
    })
    // Main textured lime-stucco volume with base splash grime & eaves shadow
    stamp(bStucco, cube, wallCol, 0, h * 0.5 + 0.45, 0, w, h, d, 0, 0, 0, {
      ao: 0.20,
      splash: 0.26,
      uvWorld: true,
    })
    // Decorative stone corner quoins on boutique palazzo (arch 4) & tower-house (arch 1)
    if (arch === 1 || arch === 4) {
      for (const sx of D) {
        for (const sz of D) {
          for (let q = 0; q < Math.floor(h / 0.9); q++) {
            const odd = q % 2 === 0
            stamp(
              bStone,
              cube,
              cream,
              sx * (w * 0.5 + 0.02),
              1.1 + q * 0.88,
              sz * (d * 0.5 + 0.02),
              odd ? 0.42 : 0.28,
              0.42,
              odd ? 0.28 : 0.42,
              0,
              0,
              0,
              { ao: 0.14 },
            )
          }
        }
      }
    }

    // Cornice molding & projecting wooden rafter tails under eaves
    const eaveY = h + 0.42
    stamp(bStone, cube, cream, 0, eaveY - 0.14, 0, w + 0.46, 0.26, d + 0.46, 0, 0, 0, { ao: 0.18 })
    const rafters = Math.max(4, Math.round(w / 1.15))
    for (let r = 0; r < rafters; r++) {
      const rx = ((r / (rafters - 1)) - 0.5) * (w + 0.1)
      stamp(bWood, cube, darkWood, rx, eaveY - 0.26, d * 0.5 + 0.28, 0.14, 0.16, 0.55)
      stamp(bWood, cube, darkWood, rx, eaveY - 0.26, -d * 0.5 - 0.28, 0.14, 0.16, 0.55)
    }

    // Pitched Mediterranean barrel-tile roof with ridge beam & terracotta chimney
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
        { ao: 0.16, uvWorld: true, uvScale: 1.5 },
      )
    }
    // Gable end-wall stucco triangles (using pitched box infill so gables stay solid!)
    for (const s of D) {
      const gableH = ridgeY - eaveY
      stamp(
        bStucco,
        cone8,
        wallCol,
        s * (w * 0.48),
        eaveY + gableH * 0.44,
        0,
        0.24,
        gableH * 0.92,
        d * 0.5,
        0,
        0,
        PI / 4,
        { ao: 0.14 },
      )
    }
    // Terracotta half-round ridge cap along peak
    stamp(bRoof, getCyl(1, 10), roofCol, 0, ridgeY + 0.12, 0, 0.22, w + 0.96, 0.22, PI / 2, 0, 0, { ao: 0.1 })

    // Stucco & clay-pot chimney with asymmetric offset
    const chimX = (arch % 2 === 0 ? 1 : -1) * w * 0.26
    stamp(bStucco, cube, cream, chimX, ridgeY + 0.55, -d * 0.12, 0.78, 1.85, 0.78, 0, 0, 0, { ao: 0.2, uvWorld: true })
    stamp(bRoof, cube, roofCol, chimX, ridgeY + 1.54, -d * 0.12, 0.98, 0.24, 0.98, 0, 0, 0, { ao: 0.1 })
    stamp(bTrim, getCyl(0.75, 10), 0xb85838, chimX, ridgeY + 1.78, -d * 0.12, 0.16, 0.34, 0.16)

    // Front facade windows, arched timber doorway, wrought-iron balconies & striped awnings
    const frontZ = d * 0.5
    const winW = 1.05 * scale
    const winH = 1.48 * scale
    const ajar = (rand() - 0.5) * 0.16

    // Ground floor arched timber door (cleanly stepped proud of stone frame so ZERO z-fighting!)
    stamp(bStone, cube, warmStone, 0, 1.55, frontZ + 0.04, 1.46, 2.50, 0.16, 0, 0, 0, { ao: 0.24 })
    stamp(bWood, cube, arch % 2 === 0 ? darkWood : timber, 0, 1.52, frontZ + 0.12, 1.12, 2.26, 0.10, 0, 0, 0, { ao: 0.22 })
    // Small brass door handle & stone threshold step
    stamp(bMetal, sphereMed, brass, 0.36, 1.48, frontZ + 0.20, 0.06, 0.06, 0.06)
    stamp(bStone, cube, cream, 0, 0.36, frontZ + 0.28, 1.75, 0.22, 0.55, 0, 0, 0, { ao: 0.22 })

    for (const s of D) {
      if (w >= 5.2) {
        addWindow(s * w * 0.30, 1.85, frontZ, winW, winH * 0.92, shutCol, ajar, false)
      }
      if (h >= 7.2) {
        // Dedicated 2nd-story windows on tall 3-story tower-houses (eliminates blank mid-wall gap!)
        addWindow(s * w * 0.27, 4.65, frontZ, winW * 0.94, winH * 0.92, shutCol, ajar * 0.7, false)
      }
      if (h >= 4.2) {
        addWindow(
          s * w * 0.28,
          h - 1.25,
          frontZ,
          winW,
          winH,
          shutCol,
          -ajar,
          arch === 1 || arch === 2 || arch === 4,
        )
      }
    }
    if (h >= 6.8) {
      // Upper central arched Juliet window
      addWindow(0, h - 1.25, frontZ, winW * 1.05, winH * 0.95, shutCol, ajar * 0.5, true)
    }
    // Wrought-iron entrance lantern sconce beside front doorway
    stamp(bMetal, cube, darkIron, 0.92, 2.38, frontZ + 0.18, 0.10, 0.10, 0.26)
    stamp(bBeacon, sphereMed, 0xffe49c, 0.92, 2.28, frontZ + 0.28, 0.09, 0.13, 0.09)

    // Striped 3D scalloped coastal shop awning with iron side brackets on select archetypes
    if (arch === 0 || arch === 2 || arch === 4) {
      const awnY = 3.12
      const stripeCount = Math.max(7, Math.round(w / 0.56))
      const stripeW = (w + 0.12) / stripeCount
      const awnCol = arch === 4 ? aegean : vermilion
      for (let k = 0; k < stripeCount; k++) {
        const sx = -w * 0.5 + (k + 0.5) * stripeW
        const col = k % 2 === 0 ? awnCol : cream
        stamp(bTrim, cube, col, sx, awnY, frontZ + 0.62, stripeW + 0.01, 0.11, 1.38, 0, 0.38, 0, { ao: 0.14 })
        stamp(bTrim, cube, col, sx, awnY - 0.36, frontZ + 1.24, stripeW + 0.01, 0.28, 0.09, 0, 0, 0, { ao: 0.14 })
        stamp(bTrim, getCyl(1, 8), col, sx, awnY - 0.50, frontZ + 1.24, stripeW * 0.48, 0.09, stripeW * 0.48, 0, PI / 2, 0)
      }
      for (const s of D) {
        stamp(bMetal, cube, darkIron, s * (w * 0.46), awnY - 0.42, frontZ + 0.58, 0.06, 0.06, 1.22, 0, -0.45, 0)
      }
    }

    // Side vine pergola on villa archetype C (arch === 2)
    if (arch === 2) {
      const px = w * 0.5 + 1.35
      for (const sz of D) {
        stamp(bWood, cube, darkWood, px + 1.1, 1.65, sz * (d * 0.36), 0.18, 3.3, 0.18, 0, 0, 0, { ao: 0.22 })
      }
      for (let k = -2; k <= 2; k++) {
        stamp(bWood, cube, timber, px, 3.22, k * 0.95, 2.75, 0.12, 0.12)
      }
      for (let k = -2; k <= 2; k++) {
        stamp(bFoliage, leafA, 0x3b8539, px + (rand() - 0.5) * 0.9, 3.44, k * 0.85, 0.72, 0.34, 0.68)
      }
    }

    // Side facade windows with stone frame + dark reflective glass + cream mullion
    for (const side of D) {
      const sideX = side * (w * 0.5)
      stamp(bStone, cube, warmStone, sideX + side * 0.03, h * 0.56, 0, 0.10, 1.44, 1.20, 0, 0, 0, { ao: 0.16 })
      stamp(bGlass, cube, 0x1d3f58, sideX + side * 0.085, h * 0.56, 0, 0.06, 1.16, 0.92)
      stamp(bWood, cube, cream, sideX + side * 0.125, h * 0.56, 0, 0.04, 1.16, 0.06)
    }
  }

  // --- 2. Organic Non-Lollipop Foliage Kit ---
  // Multi-branch crooked citrus tree with 8+ asymmetrical leaf clusters & nestled fruit.
  function addCitrusTree(wx: number, wz: number, scale: number, isLemon = false) {
    const gy = sampleTerrainHeight(wx, wz)
    const leanX = (rand() - 0.5) * 0.14
    const leanZ = (rand() - 0.5) * 0.14
    setFrame(wx, gy - 0.22, wz, rand() * tau)

    // Root mound & gnarled branching trunk sinking firmly into earth
    stamp(bWood, getCyl(0.72, 8), darkWood, 0, 0.75 * scale, 0, 0.28 * scale, 1.65 * scale, 0.28 * scale, leanX, leanZ, 0, {
      ao: 0.34,
    })
    // Main upper trunk & 3 diverging limbs
    const crownBase = 1.55 * scale
    for (let b = 0; b < 3; b++) {
      const a = b * (tau / 3) + rand() * 0.55
      const tilt = 0.28 + rand() * 0.22
      const bx = cos(a) * 0.42 * scale
      const bz = sin(a) * 0.42 * scale
      stamp(
        bWood,
        getCyl(0.55, 7),
        timber,
        bx,
        crownBase + 0.58 * scale,
        bz,
        0.15 * scale,
        1.35 * scale,
        0.15 * scale,
        -cos(a) * tilt,
        sin(a) * tilt,
        0,
        { ao: 0.24 },
      )
    }

    // 8 overlapping asymmetrical organic leaf clusters (deep core -> sunlit tips)
    const leafTones = [0x2a6e34, 0x398738, 0x4da03a, 0x62b03c, 0x307a42]
    const clusterOffsets: readonly [number, number, number, number, number][] = [
      [0, 3.45, 0, 1.32, 1.05],
      [0.95, 2.85, 0.45, 1.14, 0.92],
      [-0.92, 2.92, 0.52, 1.08, 0.90],
      [0.25, 2.95, -0.96, 1.12, 0.88],
      [-0.65, 3.65, -0.45, 0.96, 0.82],
      [0.74, 3.55, -0.36, 0.92, 0.78],
      [-0.22, 2.65, 0.95, 0.94, 0.78],
      [0.12, 4.15, 0.14, 0.86, 0.72],
    ]
    const fCol = isLemon ? lemonCol : orangeCol
    for (let k = 0; k < clusterOffsets.length; k++) {
      const [ox, oy, oz, rx, ry] = clusterOffsets[k]
      const jitter = 0.85 + rand() * 0.30
      const px = (ox + (rand() - 0.5) * 0.25) * scale
      const py = (oy + (rand() - 0.5) * 0.18) * scale
      const pz = (oz + (rand() - 0.5) * 0.25) * scale
      const rX = rx * jitter * scale
      const rY = ry * jitter * scale
      const tone = leafTones[(k + Math.floor(rand() * 2)) % leafTones.length]
      stamp(bFoliage, k % 2 === 0 ? leafA : leafB, tone, px, py, pz, rX, rY, rX * (0.9 + rand() * 0.2), rand(), rand(), rand(), {
        ao: 0.32,
      })
      // Nestled glossy oranges/lemons peeking out from outer clusters (never floating in mid-air!)
      if (k > 0 && k < 7) {
        for (let f = 0; f < 2; f++) {
          const fa = rand() * tau
          const fx = px + cos(fa) * rX * 0.78
          const fy = py + (rand() - 0.35) * rY * 0.65
          const fz = pz + sin(fa) * rX * 0.78
          const fr = (0.16 + rand() * 0.06) * scale
          stamp(bFruit, sphereMed, fCol, fx, fy, fz, fr, fr * (isLemon ? 1.24 : 0.94), fr, 0, 0, 0, { ao: 0.12 })
        }
      }
    }
  }

  // Tall Mediterranean Italian Cypress (multi-tier irregular tapered dark conifer).
  function addCypress(wx: number, wz: number, scale: number) {
    const gy = sampleTerrainHeight(wx, wz)
    setFrame(wx, gy - 0.25, wz, rand() * tau)
    stamp(bWood, getCyl(0.65, 7), darkWood, 0, 0.8 * scale, 0, 0.20 * scale, 1.7 * scale, 0.20 * scale, 0, 0, 0, { ao: 0.3 })
    const tiers = 6
    const tones = [0x1f523a, 0x266242, 0x2d6e47, 0x357b4c]
    for (let t = 0; t < tiers; t++) {
      const f = t / (tiers - 1)
      const y = (1.6 + t * 0.96) * scale
      const r = (0.98 * (1 - f * 0.62) + (rand() - 0.5) * 0.12) * scale
      const h = (1.65 - f * 0.32) * scale
      stamp(
        bFoliage,
        t % 2 === 0 ? leafA : leafB,
        tones[t % tones.length],
        (rand() - 0.5) * 0.12 * scale,
        y,
        (rand() - 0.5) * 0.12 * scale,
        r,
        h,
        r * (0.92 + rand() * 0.16),
        (rand() - 0.5) * 0.12,
        (rand() - 0.5) * 0.12,
        rand() * PI,
        { ao: 0.30 },
      )
    }
    stamp(bFoliage, cone8, 0x2e6f46, 0, (1.6 + tiers * 0.92) * scale, 0, 0.34 * scale, 1.45 * scale, 0.34 * scale, 0, 0, 0, {
      ao: 0.22,
    })
  }

  // Broad Mediterranean Umbrella Pine (Pinus pinea) framing hills & cliff edges.
  function addUmbrellaPine(wx: number, wz: number, scale: number) {
    const gy = sampleTerrainHeight(wx, wz)
    setFrame(wx, gy - 0.3, wz, rand() * tau)
    const lean = (rand() - 0.5) * 0.18
    stamp(bWood, getCyl(0.75, 8), 0x7a4830, 0, 2.2 * scale, 0, 0.30 * scale, 4.6 * scale, 0.30 * scale, lean, 0, 0, {
      ao: 0.32,
    })
    // Diverging upper limbs supporting broad flat-topped Mediterranean pine canopy plates
    for (let k = 0; k < 4; k++) {
      const a = k * (PI / 2) + rand() * 0.5
      stamp(
        bWood,
        getCyl(0.6, 6),
        0x72412b,
        cos(a) * 0.72 * scale,
        4.6 * scale,
        sin(a) * 0.72 * scale,
        0.14 * scale,
        1.75 * scale,
        0.14 * scale,
        -cos(a) * 0.55,
        sin(a) * 0.55,
        0,
      )
      stamp(
        bFoliage,
        k % 2 === 0 ? leafA : leafB,
        k % 2 === 0 ? 0x2f6b3c : 0x3e7d41,
        cos(a) * 1.45 * scale,
        5.55 * scale + (rand() - 0.5) * 0.3 * scale,
        sin(a) * 1.45 * scale,
        1.75 * scale,
        0.78 * scale,
        1.55 * scale,
        0,
        0,
        rand() * PI,
        { ao: 0.32 },
      )
    }
    stamp(bFoliage, leafA, 0x4b8c42, 0, 6.1 * scale, 0, 2.25 * scale, 0.88 * scale, 2.05 * scale, 0, 0, rand(), {
      ao: 0.28,
    })
  }

  // Organic multi-lobe coastal bougainvillea / rosemary shrub cluster (ZERO uniform spheres!).
  function addCoastalShrub(wx: number, wz: number, scale: number, blossomCol?: number) {
    const gy = sampleTerrainHeight(wx, wz)
    setFrame(wx, gy - 0.12, wz, rand() * tau)
    const count = 3 + Math.floor(rand() * 3)
    const greens = [0x397c38, 0x4d9239, 0x2f6c3d, 0x5c9d3c]
    for (let k = 0; k < count; k++) {
      const a = (k / count) * tau + rand() * 0.6
      const rad = k === 0 ? 0 : (0.38 + rand() * 0.35) * scale
      const sx = (0.58 + rand() * 0.34) * scale
      const sy = (0.42 + rand() * 0.26) * scale
      stamp(
        bFoliage,
        k % 2 === 0 ? leafA : leafB,
        greens[k % greens.length],
        cos(a) * rad,
        sy * 0.62,
        sin(a) * rad,
        sx,
        sy,
        sx * (0.85 + rand() * 0.3),
        (rand() - 0.5) * 0.3,
        (rand() - 0.5) * 0.3,
        rand() * PI,
        { ao: 0.32 },
      )
    }
    if (blossomCol !== undefined) {
      for (let f = 0; f < 5; f++) {
        const a = rand() * tau
        const rad = (0.2 + rand() * 0.58) * scale
        stamp(
          bTrim,
          leafB,
          blossomCol,
          cos(a) * rad,
          (0.38 + rand() * 0.38) * scale,
          sin(a) * rad,
          0.14 * scale,
          0.11 * scale,
          0.14 * scale,
          rand(),
          rand(),
          rand(),
          { ao: 0.12 },
        )
      }
    }
  }

  // Grounded natural coastal limestone boulders & sea-stacks (natural rock material, NO brick lines!).
  function addBoulder(wx: number, wz: number, sx: number, sy: number, sz: number, colHex = 0xb5a68c) {
    const gy = sampleTerrainHeight(wx, wz)
    setFrame(wx, gy - sy * 0.34, wz, rand() * tau)
    stamp(bRock, rockGeo, colHex, 0, sy * 0.42, 0, sx, sy, sz, (rand() - 0.5) * 0.3, (rand() - 0.5) * 0.3, 0, {
      ao: 0.36,
      uvWorld: true,
    })
  }

  // --- 3. Near-Range Artisan Citrus Market Stands & Lived-In Props (Intentional Disorder!) ---
  function addCrate(x: number, y: number, z: number, ry: number, fruitColor: number, scale = 1.0) {
    const s = scale
    // Slatted wooden crate body
    stamp(bWood, cube, timber, x, y + 0.24 * s, z, 0.78 * s, 0.48 * s, 0.56 * s, 0, 0, ry, { ao: 0.24 })
    stamp(bWood, cube, darkWood, x, y + 0.44 * s, z, 0.70 * s, 0.10 * s, 0.48 * s, 0, 0, ry, { ao: 0.16 })
    // Mounded irregular fruit inside crate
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
    // Grounded stone threshold & weathered timber counter
    stamp(bStone, cube, warmStone, 0, -0.35, 0, 6.2, 0.85, 3.0, 0, 0, 0, { ao: 0.28, uvWorld: true })
    stamp(bWood, cube, timber, 0, 0.70, 0, 5.75, 1.32, 2.48, 0, 0, 0, { ao: 0.26, splash: 0.25, uvWorld: true })
    stamp(bWood, cube, 0xd8a04e, 0, 1.38, 0, 5.98, 0.18, 2.74, 0, 0, 0, { ao: 0.14 })
    // Three carved front timber panel frames
    for (let u = -1; u <= 1; u++) {
      stamp(bWood, cube, 0xd49650, u * 1.78, 0.78, 1.27, 1.56, 0.88, 0.10, 0, 0, 0, { ao: 0.18 })
    }
    // Four sturdy corner posts + angled roof trusses
    for (const sx of D) {
      for (const sz of D) {
        stamp(bWood, cube, darkWood, sx * 2.66, 2.02, sz * 1.08, 0.18, 4.05, 0.18, 0, 0, 0, { ao: 0.22 })
      }
    }
    // Striped scalloped 3D canvas canopy with slight weathering
    for (let j = -5; j <= 5; j++) {
      const col = j % 2 === 0 ? 0xe46822 : cream
      stamp(bTrim, cube, col, j * 0.56, 3.96, 0, 0.57, 0.16, 3.68, 0, 0.17, 0, { ao: 0.14 })
      stamp(bTrim, cube, col, j * 0.56, 3.50, 1.78, 0.57, 0.44, 0.12, 0, 0, 0, { ao: 0.14 })
      stamp(bTrim, getCyl(1, 8), col, j * 0.56, 3.28, 1.78, 0.28, 0.12, 0.28, 0, PI / 2, 0)
    }
    // Tilted slatted citrus display trays with organically varied oranges & lemons (not robotic grid!)
    for (let tray = -2; tray <= 2; tray++) {
      const tx = tray * 1.08
      const fCol = tray % 2 === 0 ? orangeCol : lemonCol
      stamp(bWood, cube, darkWood, tx, 1.55, 0.2, 0.96, 0.14, 1.55, 0, 0.18, 0, { ao: 0.16 })
      for (let k = 0; k < 7; k++) {
        const fx = tx + ((k % 3) - 1) * 0.27 + (rand() - 0.5) * 0.08
        const fz = -0.35 + Math.floor(k / 3) * 0.38 + (rand() - 0.5) * 0.10
        const fy = 1.74 - fz * 0.18 + (k === 4 ? 0.12 : rand() * 0.05)
        const fr = 0.15 + rand() * 0.045
        stamp(bFruit, sphereMed, fCol, fx, fy, fz, fr, fr * 0.94, fr)
      }
    }
    // Sculpted iconic giant citrus sign atop the market canopy with layered leaves
    stamp(bFruit, sphereHi, orangeCol, 0, 4.54, 0, 0.92, 0.84, 0.82, 0, 0, 0, { ao: 0.14 })
    stamp(bWood, getCyl(0.6, 6), darkWood, 0, 5.42, 0, 0.07, 0.26, 0.07)
    stamp(bFoliage, leafA, 0x3b963d, 0.48, 5.38, 0.05, 0.56, 0.16, 0.28, 0.45, 0, 0.2)
    stamp(bFoliage, leafB, 0x4ea840, -0.36, 5.30, 0.12, 0.42, 0.13, 0.22, -0.38, 0, -0.3)

    // Lived-in irregular wooden crates & terracotta amphora tucked cleanly on the market plinth (ZERO floating!)
    addCrate(-2.45, 0.0, 1.62, 0.24, orangeCol, 0.96)
    addCrate(-2.32, 0.45, 1.56, -0.18, lemonCol, 0.88)
    addCrate(2.42, 0.0, 1.64, -0.28, orangeCol, 0.98)
    // Terracotta amphora jar planted solidly beside the left stall post
    stamp(bTrim, getCyl(0.55, 10), 0xb85a38, -3.12, 0.44, 0.88, 0.34, 0.90, 0.34, 0, 0, 0, { ao: 0.24 })
    stamp(bTrim, getCyl(1.15, 10), 0xc26340, -3.12, 0.92, 0.88, 0.20, 0.22, 0.20)
  }

  // Coastal café terrace umbrella + bistro table + stone planter props along roadside gaps!
  function addCafeCorner(s: number, lat: number, stripeCol: number) {
    placeOnTrack(s, lat, 0, rand() * tau, true)
    // Stone umbrella weight + timber pole + ribbed octagonal striped fabric canopy
    stamp(bStone, getCyl(0.85, 8), warmStone, 0, 0.14, 0, 0.44, 0.32, 0.44, 0, 0, 0, { ao: 0.26 })
    stamp(bWood, getCyl(1, 8), darkWood, 0, 1.48, 0, 0.065, 2.85, 0.065)
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * tau
      const col = k % 2 === 0 ? stripeCol : cream
      stamp(
        bTrim,
        cone8,
        col,
        cos(a) * 0.62,
        2.78,
        sin(a) * 0.62,
        0.72,
        0.38,
        0.72,
        -cos(a) * 0.22,
        sin(a) * 0.22,
        a,
        { ao: 0.14 },
      )
    }
    stamp(bWood, sphereMed, brass, 0, 3.06, 0, 0.09, 0.12, 0.09)
    // Bistro table & 2 chairs
    stamp(bWood, getCyl(1, 10), cream, 0.55, 0.84, 0.45, 0.54, 0.07, 0.54)
    stamp(bMetal, getCyl(1, 8), darkIron, 0.55, 0.42, 0.45, 0.06, 0.84, 0.06)
    // Terracotta planter with small lemon bush nearby
    stamp(bTrim, getCyl(1.22, 10), 0xb85838, -1.35, 0.34, 0.72, 0.38, 0.68, 0.38, 0, 0, 0, { ao: 0.26 })
    stamp(bFoliage, leafA, 0x3b863c, -1.35, 0.94, 0.72, 0.54, 0.48, 0.54, 0, 0, 0, { ao: 0.26 })
    stamp(bFruit, sphereMed, lemonCol, -1.10, 1.05, 0.85, 0.09, 0.11, 0.09)
  }

  // --- 4. Coastal Landmarks: Lighthouses, Windmills, Harbor Pier, Sailboats & Hilltop Campanile ---
  function buildLighthouse(wx: number, wz: number) {
    const gy = sampleTerrainHeight(wx, wz)
    setFrame(wx, gy - 0.15, wz, 0.38)
    // Octagonal dressed limestone coastal bastion foundation sinking firmly into the rocky islet
    stamp(bStone, getCyl(0.96, 12), warmStone, 0, 0.2, 0, 3.85, 3.2, 3.85, 0, 0, 0, { ao: 0.30, uvWorld: true })
    stamp(bStone, getCyl(1.0, 12), cream, 0, 1.85, 0, 4.02, 0.28, 4.02, 0, 0, 0, { ao: 0.12 })

    // 5 weathered plastered red & warm-cream tapered tower courses
    for (let j = 0; j < 5; j++) {
      const y = 1.98 + j * 2.52
      const rBot = 3.04 - j * 0.24
      const rTop = rBot - 0.24
      stamp(bStucco, getCyl(rTop / rBot, 24), j % 2 === 1 ? vermilion : cream, 0, y + 1.26, 0, rBot, 2.54, rBot, 0, 0, 0, {
        ao: 0.16,
        splash: j === 0 ? 0.26 : 0,
        uvWorld: true,
      })
      if (j % 2 === 0) {
        addWindow(0, y + 1.38, rBot - 0.18, 0.76, 1.24, darkIron, 0, false)
      }
    }
    // Corbelled stone gallery deck & iron balustrade
    stamp(bStone, getCyl(1.08, 24), darkIron, 0, 14.62, 0, 2.38, 0.44, 2.38, 0, 0, 0, { ao: 0.2 })
    stamp(bMetal, getCyl(1, 20), vermilion, 0, 15.05, 0, 1.76, 0.56, 1.76)
    // Glowing Fresnel lantern room surrounded by reflective glass & brass mullions
    stamp(bBeacon, getCyl(1, 16), 0xffefba, 0, 16.22, 0, 1.28, 1.82, 1.28)
    stamp(bGlass, getCyl(1, 18), 0xaee6ff, 0, 16.22, 0, 1.48, 1.86, 1.48)
    for (let j = 0; j < 14; j++) {
      const a = (j / 14) * tau
      stamp(bMetal, getCyl(1, 6), darkIron, 2.32 * sin(a), 15.32, 2.32 * cos(a), 0.052, 1.02, 0.052)
      if (j % 2 === 0) {
        stamp(bMetal, getCyl(1, 6), brass, 1.50 * sin(a), 16.22, 1.50 * cos(a), 0.072, 1.94, 0.072)
      }
    }
    stamp(bMetal, torus, darkIron, 0, 15.80, 0, 2.32, 2.32, 2.32, 0, PI / 2, 0)
    // Ribbed vermilion cupola dome, brass finial & fluttering pennant
    stamp(bMetal, getCyl(1, 20), darkIron, 0, 17.22, 0, 1.92, 0.22, 1.92)
    stamp(bMetal, getCyl(0.22, 24), vermilion, 0, 18.14, 0, 2.16, 1.68, 2.16, 0, 0, 0, { ao: 0.14 })
    stamp(bMetal, getCyl(0.7, 8), darkIron, 0, 19.45, 0, 0.075, 1.4, 0.075)
    stamp(bMetal, sphereMed, brass, 0, 20.18, 0, 0.21, 0.21, 0.21)
    stamp(bCloth, cube, vermilion, 0.96, 19.55, 0, 1.88, 0.64, 0.05, 0, 0, 0, { ao: 0.08 })

    // Grounded coastal rocks & wind-swept shrubs around the lighthouse islet
    for (const s of D) {
      addCoastalShrub(wx + s * 4.4, wz + 1.8, 1.45, 0xd84664)
      addBoulder(wx + s * 6.4, wz + 3.2, 2.4, 1.35, 2.1, 0xb4a48b)
    }
    addBoulder(wx - 4.8, wz - 5.2, 2.9, 1.6, 2.5, 0xa89982)
  }

  const mills: T.Group[] = []
  function buildWindmill(s: number, lat: number) {
    const pt = pos(s, lat, 0)
    const gy = sampleTerrainHeight(pt.x, pt.z)
    const yaw = heading(s) - 0.42
    setFrame(pt.x, gy - 0.25, pt.z, yaw)

    // Dressed stone plinth base + battered Mediterranean whitewashed stucco tower
    stamp(bStone, getCyl(0.92, 20), warmStone, 0, 0.85, 0, 4.15, 2.4, 4.15, 0, 0, 0, { ao: 0.30, uvWorld: true })
    stamp(bStucco, getCyl(0.60, 20), cream, 0, 5.65, 0, 3.74, 8.6, 3.74, 0, 0, 0, {
      ao: 0.18,
      splash: 0.22,
      uvWorld: true,
    })
    stamp(bWood, getCyl(1.0, 20), darkWood, 0, 8.85, 0, 2.74, 0.34, 2.74)
    // Shingled slate-blue conical cap
    stamp(bRoof, getCyl(0.10, 20), slateBlue, 0, 11.45, 0, 2.98, 3.18, 2.98, 0, 0, 0, { ao: 0.14, uvWorld: true })
    stamp(bMetal, sphereMed, brass, 0, 13.08, 0, 0.26, 0.26, 0.26)
    // Arched timber doorway & upper shuttered window
    stamp(bStone, cube, warmStone, 0, 2.15, 3.55, 1.48, 2.32, 0.34, 0, 0, 0, { ao: 0.22 })
    stamp(bWood, cube, darkWood, 0, 2.12, 3.62, 1.12, 2.12, 0.16)
    addWindow(0, 5.55, 2.86, 0.92, 1.32, aegean, 0.1, false)

    // Detailed spinning wooden lattice sails + linen canvas panels in separate rotor group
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
      stamp(rWood, cube, darkWood, 3.05 * sin(a), 3.05 * cos(a), 0, 0.24, 6.1, 0.20, -a, 0, 0, { ao: 0.14 })
      stamp(rCloth, cube, 0xeadbc0, 4.30 * sin(a), 4.30 * cos(a), 0.08, 1.18, 4.25, 0.07, -a, 0, 0, { ao: 0.12 })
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

  // Hero Hilltop Mediterranean Campanile (Bell Tower) & Clustered Hillside Sanctuary crowning the island!
  function buildHilltopVillage() {
    const cx = 76
    const cz = -18
    const cy = sampleTerrainHeight(cx, cz)
    setFrame(cx, cy - 0.5, cz, 0.35)
    // Stepped stone terrace plaza around the bell tower
    stamp(bStone, getCyl(0.95, 8), warmStone, 0, -0.6, 0, 12.5, 4.2, 12.5, 0, 0, 0, { ao: 0.26, uvWorld: true })
    stamp(bStone, getCyl(1.0, 8), cream, 0, 1.55, 0, 12.9, 0.35, 12.9, 0, 0, 0, { ao: 0.12 })
    // Main terracotta chapel nave beside the tower
    stamp(bStucco, cube, 0xe8d9be, -4.8, 4.6, 0.6, 7.6, 6.2, 10.4, 0, 0, 0, { ao: 0.2, splash: 0.22, uvWorld: true })
    for (const s of D) {
      stamp(bRoof, cube, 0xbc4a2e, -4.8 + s * 2.1, 8.6, 0.6, 4.8, 0.34, 11.2, 0, 0, -s * 0.44, {
        ao: 0.14,
        uvWorld: true,
        uvScale: 1.4,
      })
    }
    // Tall Riviera Bell Tower (Campanile) rising proudly as the island silhouette anchor!
    stamp(bStone, cube, warmStone, 3.6, 4.2, -1.8, 4.8, 5.8, 4.8, 0, 0, 0, { ao: 0.24, uvWorld: true })
    stamp(bStucco, cube, 0xe5c184, 3.6, 11.2, -1.8, 4.35, 9.2, 4.35, 0, 0, 0, { ao: 0.18, uvWorld: true })
    stamp(bStone, cube, cream, 3.6, 15.85, -1.8, 4.85, 0.42, 4.85)
    // Open belfry arches (4 corner stone pillars + bronze bell suspended inside!)
    for (const sx of D) {
      for (const sz of D) {
        stamp(bStone, cube, cream, 3.6 + sx * 1.65, 17.65, -1.8 + sz * 1.65, 0.85, 3.4, 0.85, 0, 0, 0, { ao: 0.16 })
      }
    }
    stamp(bMetal, getCyl(0.45, 12), brass, 3.6, 17.45, -1.8, 0.82, 1.28, 0.82)
    // Terracotta pyramidal campanile spire + wrought-iron weathervane
    stamp(bRoof, cone8, 0xb8462c, 3.6, 21.1, -1.8, 3.35, 4.1, 3.35, 0, 0, PI / 8, { ao: 0.16, uvWorld: true })
    stamp(bMetal, getCyl(0.6, 6), darkIron, 3.6, 23.8, -1.8, 0.08, 1.8, 0.08)
    stamp(bMetal, sphereMed, brass, 3.6, 23.3, -1.8, 0.28, 0.28, 0.28)

    // Clustered hillside villas, agricultural stone terrace walls & lush Mediterranean orchards!
    const hillVillas: readonly [number, number, number, number, number][] = [
      [56, -24, -1.2, 0, 1.04],
      [62, -6, -0.7, 2, 1.02],
      [88, -32, 2.2, 4, 1.05],
      [96, -12, 1.5, 1, 1.02],
      [72, 6, 0.2, 3, 1.0],
      [118, -36, 2.7, 0, 1.06],
      [132, -26, 2.4, 5, 1.04],
      [122, -16, 1.1, 2, 1.0],
      [54, 24, -0.4, 4, 1.02],
      [40, 14, -1.35, 1, 0.98],
      [46, -4, -1.0, 3, 0.96],
      [34, 0, -1.45, 5, 0.95],
      [68, 28, 0.45, 0, 1.02],
      [88, 12, 1.2, 2, 1.0],
      [104, -22, 1.9, 4, 1.02],
    ]
    for (const [vx, vz, vyaw, vvar, vsc] of hillVillas) {
      buildVilla(vx, vz, vyaw, vvar, vsc)
    }

    // Stepped Mediterranean stone agricultural terrace walls wrapping the central hillside!
    for (let ring = 0; ring < 3; ring++) {
      const rRad = 18 + ring * 13
      const wallSegs = 14 + ring * 4
      for (let k = 0; k < wallSegs; k++) {
        const a = (k / wallSegs) * tau + ring * 0.28
        const wx = cx + cos(a) * rRad * 1.18
        const wz = cz + sin(a) * rRad * 0.92
        const rel = sampleTrackRelation(wx, wz)
        if (!rel.inside || rel.dist < 14.5) continue
        if (rand() < 0.28) continue // natural terrace gaps for stone footpaths
        const wy = sampleTerrainHeight(wx, wz)
        setFrame(wx, wy, wz, -a)
        stamp(bStone, cube, warmStone, 0, -0.35, 0, 1.1, 2.4, 6.2, 0, 0, 0, { ao: 0.28, uvWorld: true })
        stamp(bStone, cube, cream, 0, 0.90, 0, 1.24, 0.18, 6.3, 0, 0, 0, { ao: 0.10 })
      }
    }

    // Dense Riviera citrus groves, Italian cypress alleys & Mediterranean umbrella pines carpeting the island slopes!
    for (let i = 0; i < 125; i++) {
      const gx = 16 + rand() * 150
      const gz = -60 + rand() * 116
      const rel = sampleTrackRelation(gx, gz)
      if (!rel.inside || rel.dist < 16.0) continue
      if (Math.hypot(gx - cx, gz - cz) < 13.5) continue
      let blocked = false
      for (const [vx, vz] of hillVillas) {
        if (Math.hypot(gx - vx, gz - vz) < 7.2) {
          blocked = true
          break
        }
      }
      if (blocked) continue
      const r = rand()
      if (r < 0.48) addCitrusTree(gx, gz, 0.94 + rand() * 0.52, rand() > 0.62)
      else if (r < 0.78) addCypress(gx, gz, 1.0 + rand() * 0.62)
      else addUmbrellaPine(gx, gz, 0.92 + rand() * 0.50)
    }
    // Scattered hillside boulders & colorful bougainvillea/rosemary shrubs
    for (let i = 0; i < 72; i++) {
      const gx = 16 + rand() * 150
      const gz = -60 + rand() * 116
      const rel = sampleTrackRelation(gx, gz)
      if (!rel.inside || rel.dist < 12.5) continue
      if (rand() < 0.65) {
        addCoastalShrub(gx, gz, 0.95 + rand() * 0.85, rand() > 0.55 ? (rand() > 0.5 ? 0xd43e68 : 0xf2c636) : undefined)
      } else {
        addBoulder(gx, gz, 1.4 + rand() * 2.0, 0.8 + rand() * 1.05, 1.3 + rand() * 1.8)
      }
    }

    // Rugged jagged limestone sea-stack rock formations atop the coastal reef shelves!
    const seaStacks: readonly [number, number, number][] = [
      [-22, 10, 1.3],
      [-26, -34, 1.15],
      [32, -74, 1.45],
      [168, -88, 1.6],
      [194, -10, 1.35],
      [136, 36, 1.5],
    ]
    for (const [rx, rz, sc] of seaStacks) {
      addBoulder(rx, rz, 2.8 * sc, 2.2 * sc, 2.4 * sc, 0xb2a289)
      addBoulder(rx + 1.8 * sc, rz - 1.1 * sc, 1.9 * sc, 1.4 * sc, 1.8 * sc, 0x9e8f79)
      addBoulder(rx - 1.5 * sc, rz + 1.3 * sc, 1.6 * sc, 1.1 * sc, 1.5 * sc, 0xc0b095)
      addCoastalShrub(rx + 0.3 * sc, rz - 0.2 * sc, 0.95 * sc, undefined)
    }
  }

  // Timber coastal fishing jetty & cove rocks near the start straight (visible on left of 01-start & 00-menu!)
  function buildHarborPier() {
    const p = pos(9, -12.6, 0)
    setFrame(p.x, SEA_LEVEL + 0.55, p.z, heading(9) - PI / 2 + 0.14)
    // Weathered timber jetty planks + submerged pilings + mooring bollards + stacked crates
    stamp(bWood, cube, timber, 0, 0, 0, 2.45, 0.22, 8.8, 0, 0, 0, { ao: 0.20, uvWorld: true })
    for (let k = -3; k <= 3; k += 2) {
      for (const sx of D) {
        stamp(bWood, getCyl(0.92, 8), darkWood, sx * 1.05, -0.85, k * 1.22, 0.16, 2.45, 0.16, 0, 0, 0, { ao: 0.34 })
      }
    }
    // Wooden mooring bollard & wooden crates on the jetty
    stamp(bWood, getCyl(1, 8), darkWood, 0.82, 0.34, 3.6, 0.16, 0.52, 0.16)
    addCrate(-0.55, 0.11, 2.4, 0.42, orangeCol, 0.85)
    addCrate(-0.42, 0.11, 1.45, -0.22, lemonCol, 0.80)
  }

  // Animated Mediterranean sailboats gently bobbing on the bay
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
    // Sculpted hull + painted sheer line + teak deck + white cabin coaming + wooden mast & boom
    stamp(bH, sphereMed, hullCol, 0, 0.34 * scale, 0, 2.45 * scale, 0.62 * scale, 1.02 * scale, 0, 0, 0, { ao: 0.25 })
    stamp(bW, cube, cream, 0, 0.68 * scale, 0, 4.15 * scale, 0.32 * scale, 1.52 * scale, 0, 0, 0, { ao: 0.16 })
    stamp(bW, cube, timber, 0, 0.86 * scale, 0, 3.7 * scale, 0.08 * scale, 1.24 * scale)
    stamp(bH, cube, cream, -0.35 * scale, 1.06 * scale, 0, 1.45 * scale, 0.42 * scale, 0.94 * scale, 0, 0, 0, { ao: 0.14 })
    stamp(bW, getCyl(0.65, 8), darkWood, 0, 2.95 * scale, 0, 0.068 * scale, 5.1 * scale, 0.068 * scale)
    stamp(bW, getCyl(0.85, 6), darkWood, 1.05 * scale, 1.18 * scale, 0, 0.045 * scale, 2.2 * scale, 0.045 * scale, PI / 2)
    // Billowing curved mainsail & warm gold-accented jib
    stamp(bS, sailMain, 0xf2eadc, 0, 0, 0, scale, scale, scale, 0, 0, 0, { ao: 0.12 })
    stamp(bS, sailJib, hullCol === vermilion ? 0xeab442 : 0xeb843c, 0, 0, 0, scale, scale, scale, 0, 0, 0, { ao: 0.12 })

    const mH = buildBucket(bH, trimMat, grp, true, true)
    const mW = buildBucket(bW, woodMat, grp, true, true)
    const mS = buildBucket(bS, clothMat, grp, true, false)
    if (mH) disposables.push(mH.geometry)
    if (mW) disposables.push(mW.geometry)
    if (mS) disposables.push(mS.geometry)
    worldGroup.add(grp)
    boats.push({ group: grp, baseY: SEA_LEVEL + 0.08, phase: rand() * tau })
  }

  // --- Place All Coastal Landmarks, Village Clusters, Groves & Trackside Storytelling ---
  buildLighthouse(-2, -68)
  buildLighthouse(206, -50)

  buildWindmill(58, 18.5)
  buildWindmill(length * 0.64, 15.5)
  buildWindmill(122, -22)
  buildWindmill(296, -22)

  buildHilltopVillage()
  buildHarborPier()

  // Sailboats dotting the Mediterranean bay
  const boatColors = [vermilion, slateBlue, aegean, 0xd47428]
  buildBoat(-24, -18, 1.24, 0.62, boatColors[0])
  buildBoat(-18, -55, 1.75, 0.34, boatColors[1])
  buildBoat(14, -82, 1.38, 0.58, boatColors[2])
  for (let j = 0; j < 9; j++) {
    const m = pos((j * length) / 9 + 14, -34 - rand() * 14, 0)
    if (Math.hypot(m.x + 2, m.z + 68) < 18 || Math.hypot(m.x - 206, m.z + 50) < 18) continue
    buildBoat(m.x, m.z, 0.88 + rand() * 0.65, j * 0.95 + rand() * 0.4, boatColors[j % boatColors.length])
  }

  // Artisan Citrus Market Stands along iconic roadside spots
  const standPositions: readonly [number, number][] = [
    [14, 10.65],
    [81, 10.85],
    [length * 0.55, 10.55],
    [length - 33, 10.45],
  ]
  for (const [ss, sx] of standPositions) {
    addMarketStand(ss, sx)
  }

  // Coastal Village Row, Groves, Café Corners & Irregular Roadside Shrubs along the entire loop
  const segCount = Math.floor(length / 10.5)
  for (let j = 0; j < segCount; j++) {
    const s = j * 10.5
    const nearStand = standPositions.some(([ss]) => abs(s - ss) < 6.5)

    // Multi-variant Mediterranean villas staggered along the inland terrace with subtle setback/yaw jitter
    if (j < 4 || s > length - 16 || j % 7 === 0 || j % 7 === 1 || j % 7 === 4) {
      const setback = 15.4 + (rand() - 0.5) * 2.2
      const pt = pos(s, setback, 0)
      const yawJitter = (rand() - 0.5) * 0.14
      buildVilla(pt.x, pt.z, heading(s) - PI / 2 + 0.18 + yawJitter, j, 0.94 + rand() * 0.16)
    }

    // Layered citrus trees, cypresses & café corners between market stands
    if (!nearStand) {
      const tLat = 10.4 + (rand() - 0.5) * 1.6
      const tp = pos(s + 2.2, tLat, 0)
      if (j % 5 === 2) {
        addCafeCorner(s + 2.4, 10.2, j % 2 === 0 ? vermilion : aegean)
      } else if (j % 4 === 0) {
        addCypress(tp.x, tp.z, 0.95 + rand() * 0.42)
      } else {
        addCitrusTree(tp.x, tp.z, 0.84 + rand() * 0.36, j % 3 === 0)
      }
    }

    // Lush irregular roadside Mediterranean shrubs & bougainvillea hedges behind the garden wall
    for (let u = 0; u < 4; u++) {
      const sp = pos(s + u * 2.5 + rand() * 0.9, 8.6 + (rand() - 0.5) * 0.65, 0)
      const blossom = u % 2 === 1 ? (j % 2 === 0 ? 0xd83b66 : 0xf0c832) : undefined
      addCoastalShrub(sp.x, sp.z, 0.78 + rand() * 0.52, blossom)
    }

    // Seaward rocky cliff outcrops & coastal boulders dotting the coves below the seawall
    if (j % 2 === 0) {
      const rp = pos(s + rand() * 4, -10.8 - rand() * 4.5, 0)
      addBoulder(rp.x, rp.z, 1.5 + rand() * 1.8, 0.9 + rand() * 0.95, 1.4 + rand() * 1.6, 0xb8a88e)
    }
  }

  // --- 5. Catenary Festival Bunting (Natural 3-4% Parabolic Sag + Grounded Iron Poles + Fluttering Pennants) ---
  const buntingSpots = [8, 93, 167, length * 0.51, length * 0.79, length - 21]
  const pennantColors = [0xe4a828, aegean, vermilion, cream, slateBlue]
  for (const s of buntingSpots) {
    placeOnTrack(s, 0, 0, 0, false)
    for (const side of D) {
      // Grounded stone footing collar + wrought-iron pole + brass finial
      stamp(bStone, getCyl(0.85, 8), warmStone, side * 7.62, 0.32, 0, 0.24, 0.75, 0.24, 0, 0, 0, { ao: 0.26 })
      stamp(bMetal, getCyl(0.82, 8), darkIron, side * 7.62, 4.15, 0, 0.085, 8.1, 0.085, 0, 0, 0, { ao: 0.16 })
      stamp(bMetal, sphereMed, brass, side * 7.62, 8.26, 0, 0.21, 0.21, 0.21)
    }
    // Two gracefully sagging catenary rope lines with fluttering 3D cloth pennants
    for (let j = -10; j <= 10; j++) {
      const x = j * 0.72
      const sag = 6.52 + x * x * 0.0265
      const slope = x * 0.053
      stamp(bWood, cube, darkWood, x, sag, 0, 0.78, 0.045, 0.045, slope)
      const pCol = pennantColors[(j + 10) % pennantColors.length]
      // Crisp 3D tapered triangle pennant with subtle alternating wind twist
      stamp(
        bCloth,
        getCyl(52, 4),
        pCol,
        x,
        sag - 0.38,
        0.02,
        0.0065,
        0.74,
        0.0065,
        slope,
        0.08 * sin(j * 1.4),
        0,
        { ao: 0.10 },
      )
    }
  }

  // --- 6. Upgraded Start / Finish Archway Gantry (Hero Landmark Craft + Bilingual Banner) ---
  placeOnTrack(gate, 0, 0, 0, false)
  for (const side of D) {
    // Dressed stone plinth footing sinking cleanly into ground
    stamp(gStone, cube, warmStone, side * 7.42, 0.45, 0, 1.42, 1.5, 1.48, 0, 0, 0, { ao: 0.26, uvWorld: true })
    // Painted Aegean-teal structural column with beveled red/cream racing bands
    stamp(gTrim, cube, aegean, side * 7.42, 3.65, 0, 0.98, 5.4, 1.04, 0, 0, 0, { ao: 0.18 })
    for (let j = 0; j < 4; j++) {
      stamp(gTrim, cube, j % 2 === 0 ? vermilion : cream, side * 7.42, 1.45 + j * 0.96, 0, 1.04, 0.90, 1.10, 0, 0, 0, {
        ao: 0.14,
      })
    }
    // Steel vertical corner truss struts & diagonal cross-bracing
    for (const sx of D) {
      for (const sz of D) {
        stamp(gMetal, getCyl(1, 6), darkIron, side * 7.42 + sx * 0.56, 3.6, sz * 0.58, 0.055, 6.2, 0.055)
      }
    }
    // Sculpted glossy citrus emblem crowning both archway towers with veined leaves
    stamp(gFruit, sphereHi, orangeCol, side * 7.42, 7.32, 0, 0.78, 0.72, 0.72, 0, 0, 0, { ao: 0.12 })
    stamp(gFoliage, leafA, 0x3b963d, side * 7.42 + side * 0.36, 8.02, 0.06, 0.48, 0.16, 0.25, side * 0.44)
    stamp(gFoliage, leafB, 0x4eab42, side * 7.42 - side * 0.26, 7.98, 0.10, 0.34, 0.13, 0.20, -side * 0.35)
  }
  // Overhead steel-and-teal archway beam with warm brass cornice trim & top racing lights
  stamp(gTrim, cube, aegean, 0, 6.18, 0, 15.8, 2.04, 1.06, 0, 0, 0, { ao: 0.16 })
  stamp(gMetal, cube, brass, 0, 5.14, 0, 16.05, 0.22, 1.18, 0, 0, 0, { ao: 0.10 })
  stamp(gMetal, cube, brass, 0, 7.22, 0, 16.05, 0.22, 1.18, 0, 0, 0, { ao: 0.10 })
  // Five race-start gantry signal pods mounted neatly under the arch
  for (let pod = -2; pod <= 2; pod++) {
    stamp(gMetal, cube, darkIron, pod * 1.15, 4.90, 0.28, 0.48, 0.28, 0.34)
    stamp(gFruit, sphereMed, pod === 0 ? 0x4ad85a : 0xe4aa28, pod * 1.15, 4.88, 0.44, 0.11, 0.11, 0.06)
  }

  // Bilingual Start/Finish Banner texture (preserves exact `setBanner(title)` API!)
  const bannerTex = canvasTex(1024, 128, () => {})
  function setBanner(text: string) {
    const g = (bannerTex.image as HTMLCanvasElement).getContext('2d')!
    g.clearRect(0, 0, 1024, 128)
    // Subtle dark header drop shadow for razor-sharp readability in bright sunlight
    g.fillStyle = '#0e3e46'
    g.fillRect(0, 0, 1024, 128)
    g.fillStyle = '#156a72'
    g.fillRect(8, 8, 1008, 112)
    g.fillStyle = 'rgba(14,28,48,0.45)'
    g.textAlign = 'center'
    g.font = 'italic 1000 94px sans-serif'
    g.fillText(text, 515, 99, 570)
    g.fillStyle = '#f6eedc'
    g.fillText(text, 512, 95, 570)
    for (const t of [12, 820]) {
      for (let j = 0; j < 6; j++) {
        for (let k = 0; k < 4; k++) {
          g.fillStyle = (j + k) % 2 ? '#efe6d4' : '#182b47'
          g.fillRect(t + j * 32, k * 32, 32, 32)
        }
      }
    }
    bannerTex.needsUpdate = true
  }
  setBanner(title)
  const bannerGeo = new T.PlaneGeometry(14.1, 1.72)
  const bannerMat = new T.MeshStandardMaterial({
    map: bannerTex,
    roughness: 0.62,
    metalness: 0.05,
  })
  const logoFront = new T.Mesh(bannerGeo, bannerMat)
  logoFront.position.copy(pos(gate, 0, 6.18))
  logoFront.rotation.y = heading(gate)
  logoFront.position.addScaledVector(new T.Vector3(0, 0, 1).applyQuaternion(logoFront.quaternion), 0.56)
  gateSet.add(logoFront)
  const logoBack = new T.Mesh(bannerGeo, bannerMat)
  logoBack.position.copy(pos(gate, 0, 6.18))
  logoBack.rotation.y = heading(gate) + PI
  logoBack.position.addScaledVector(new T.Vector3(0, 0, 1).applyQuaternion(logoBack.quaternion), 0.56)
  gateSet.add(logoBack)
  disposables.push(bannerTex, bannerGeo, bannerMat)

  // Flush all static world buckets into single batched draw calls!
  const builtMeshes: Array<T.Mesh | null> = [
    buildBucket(bStucco, stuccoMat, worldGroup, true, true),
    buildBucket(bRoof, roofMat, worldGroup, true, true),
    buildBucket(bStone, stoneMat, worldGroup, true, true),
    buildBucket(bRock, rockMat, worldGroup, true, true),
    buildBucket(bWood, woodMat, worldGroup, true, true),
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

  // --- 7. Subtle Drifting Sunlit Citrus Blossom Petals & Coastal Motes ---
  const petalCount = 84
  const petalGeo = new T.PlaneGeometry(0.11, 0.065)
  const petalMat = new T.MeshBasicMaterial({
    color: 0xfff5d8,
    side: T.DoubleSide,
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
  })
  const petals = new T.InstancedMesh(petalGeo, petalMat, petalCount)
  const petalSeeds: Array<{ s: number; lat: number; y: number; speed: number; phase: number; color: T.Color }> = []
  const petalCols = [new T.Color(0xfff4d6), new T.Color(0xffdfa0), new T.Color(0xf6b8c4), new T.Color(0xdcf0b8)]
  for (let k = 0; k < petalCount; k++) {
    const col = petalCols[k % petalCols.length]
    petals.setColorAt(k, col)
    petalSeeds.push({
      s: rand() * length,
      lat: (rand() - 0.35) * 14,
      y: 1.4 + rand() * 5.2,
      speed: 0.4 + rand() * 0.75,
      phase: rand() * tau,
      color: col,
    })
  }
  if (petals.instanceColor) petals.instanceColor.needsUpdate = true
  petals.frustumCulled = false
  worldGroup.add(petals)
  disposables.push(petalGeo, petalMat)

  // Clean up temporary prototype geometries
  cube.dispose()
  sphereMed.dispose()
  sphereHi.dispose()
  torus.dispose()
  leafA.dispose()
  leafB.dispose()
  rockGeo.dispose()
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
          const latCur = ps.lat + sin(time * 0.8 + ps.phase) * 1.8
          const yCur = ps.y + cos(time * 1.2 + ps.phase) * 0.65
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
