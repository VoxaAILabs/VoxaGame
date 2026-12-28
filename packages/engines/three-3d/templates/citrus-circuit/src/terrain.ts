import * as T from 'three'
import { pos, length } from './race'
import { HORIZON_COLOR, SUN_DIRECTION } from './atmosphere'
import type { CitrusTextures } from './textures'

export const SEA_LEVEL = -1.45

interface TrackSample {
  x: number
  y: number
  z: number
  nx: number
  nz: number
  s: number
}

const SAMPLE_COUNT = 128
const trackSamples: TrackSample[] = []
for (let i = 0; i < SAMPLE_COUNT; i++) {
  const s = (i / SAMPLE_COUNT) * length
  const p = pos(s, 0, 0)
  const pR = pos(s, 1, 0)
  const dx = pR.x - p.x
  const dz = pR.z - p.z
  const len = Math.hypot(dx, dz) || 1
  trackSamples.push({ x: p.x, y: p.y, z: p.z, nx: dx / len, nz: dz / len, s })
}

// Coastal islets (1 hero lighthouse islet, 1 watchtower cove headland, 2 scenic cypress/arch rock islets).
const coveIslet1 = pos(122, -22, 0)
const coveIslet2 = pos(296, -22, 0)
export const ISLETS = [
  { x: -2, z: -68, r: 10.6, topY: 0.55 },
  { x: 206, z: -50, r: 10.8, topY: 0.55 },
  { x: coveIslet1.x, z: coveIslet1.z, r: 10.2, topY: 0.45 },
  { x: coveIslet2.x, z: coveIslet2.z, r: 10.2, topY: 0.45 },
] as const

// Winding hillside cobblestone path polylines connecting village terraces up to the hilltop piazza (76, -18).
export const HILL_PATHS: readonly (readonly [number, number])[][] = [
  [
    [16, 4],
    [32, 0],
    [48, -6],
    [62, -12],
    [76, -18],
  ],
  [
    [44, 34],
    [54, 18],
    [64, 4],
    [72, -8],
    [76, -18],
  ],
  [
    [128, -22],
    [110, -24],
    [94, -22],
    [76, -18],
  ],
  [
    [74, -44],
    [75, -32],
    [76, -18],
  ],
]

function distToSegment(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const vx = bx - ax
  const vz = bz - az
  const len2 = vx * vx + vz * vz || 1
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / len2))
  return Math.hypot(px - (ax + vx * t), pz - (az + vz * t))
}

export function distanceToHillPath(x: number, z: number): number {
  let best = Infinity
  for (const poly of HILL_PATHS) {
    for (let i = 0; i < poly.length - 1; i++) {
      const d = distToSegment(x, z, poly[i][0], poly[i][1], poly[i + 1][0], poly[i + 1][1])
      if (d < best) best = d
    }
  }
  return best
}

function hash2(ix: number, iz: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + 1013904223
  n = (n ^ (n >>> 13)) | 0
  n = Math.imul(n, 1274126177)
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295
}

function noise2(x: number, z: number): number {
  const ix = Math.floor(x)
  const iz = Math.floor(z)
  const tx = x - ix
  const tz = z - iz
  const sx = tx * tx * (3 - 2 * tx)
  const sz = tz * tz * (3 - 2 * tz)
  const a = hash2(ix, iz)
  const b = hash2(ix + 1, iz)
  const c = hash2(ix, iz + 1)
  const d = hash2(ix + 1, iz + 1)
  return (a + (b - a) * sx) * (1 - sz) + (c + (d - c) * sx) * sz
}

function fbm2(x: number, z: number): number {
  return (
    noise2(x, z) * 0.54 +
    noise2(x * 2.13 + 17.3, z * 2.13 - 9.1) * 0.30 +
    noise2(x * 4.31 - 5.7, z * 4.31 + 21.4) * 0.16
  )
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0))
  return t * t * (3 - 2 * t)
}

export interface TrackRelation {
  dist: number
  lateral: number
  roadY: number
  s: number
  inside: boolean
}

function isInsideLoop(x: number, z: number): boolean {
  let inside = false
  for (let i = 0, j = SAMPLE_COUNT - 1; i < SAMPLE_COUNT; j = i++) {
    const a = trackSamples[i]
    const b = trackSamples[j]
    const intersects = (a.z > z) !== (b.z > z) && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z + 1e-9) + a.x
    if (intersects) inside = !inside
  }
  return inside
}

export function sampleTrackRelation(x: number, z: number): TrackRelation {
  let bestD2 = Infinity
  let bestIdx = 0
  for (let i = 0; i < SAMPLE_COUNT; i++) {
    const t = trackSamples[i]
    const dx = x - t.x
    const dz = z - t.z
    const d2 = dx * dx + dz * dz
    if (d2 < bestD2) {
      bestD2 = d2
      bestIdx = i
    }
  }
  const t = trackSamples[bestIdx]
  const dist = Math.sqrt(bestD2)
  const lateral = (x - t.x) * t.nx + (z - t.z) * t.nz
  const inside = isInsideLoop(x, z)
  return { dist, lateral, roadY: t.y, s: t.s, inside }
}

export function sampleTerrainHeight(x: number, z: number): number {
  return sampleTerrainHeightFromRel(x, z, sampleTrackRelation(x, z))
}

function sampleTerrainHeightFromRel(x: number, z: number, rel: TrackRelation): number {
  const nMacro = fbm2(x * 0.022 + 3.1, z * 0.022 - 1.7)
  const nDetail = fbm2(x * 0.085 - 4.2, z * 0.085 + 6.5)

  const roadRecess = rel.roadY - 0.14
  if (rel.dist <= 7.05) return roadRecess

  let height: number
  if (rel.inside) {
    const edgeBlend = smoothstep(7.05, 10.5, rel.dist)
    const terraceRise = smoothstep(11.5, 30.0, rel.dist) * 4.2
    const dPeak1 = Math.hypot((x - 76) / 36, (z + 18) / 29)
    const dPeak2 = Math.hypot((x - 130) / 31, (z + 30) / 26)
    const dPeak3 = Math.hypot((x - 56) / 28, (z - 22) / 26)
    const peak1 = Math.exp(-dPeak1 * dPeak1 * 1.45) * 16.0
    const peak2 = Math.exp(-dPeak2 * dPeak2 * 1.55) * 12.2
    const peak3 = Math.exp(-dPeak3 * dPeak3 * 1.65) * 9.0
    const hillMask = smoothstep(13.5, 29.0, rel.dist)
    const rawHill = (peak1 + peak2 + peak3 + terraceRise + (nMacro - 0.45) * 4.8) * hillMask
    const terraceSteps = Math.floor(rawHill / 3.4) * 3.4 + smoothstep(0.18, 0.85, (rawHill % 3.4) / 3.4) * 3.4
    const sculptedHill = rawHill * 0.68 + terraceSteps * 0.32
    const crownFlat = Math.exp(-Math.pow(Math.hypot(x - 76, z + 18) / 13.0, 2))
    const crownTarget = 17.5
    const baseVillageY = rel.roadY - 0.08 + (nDetail - 0.5) * 0.22
    const inlandY = baseVillageY + sculptedHill + (nDetail - 0.5) * 0.58 * hillMask
    height = roadRecess * (1 - edgeBlend) + (inlandY * (1 - crownFlat * 0.72) + crownTarget * (crownFlat * 0.72)) * edgeBlend
  } else {
    const seawallDrop = smoothstep(7.05, 11.8, rel.dist)
    const coveDrop = smoothstep(10.5, 26.0, rel.dist)
    const rockyShelf = (nMacro - 0.48) * 1.7 + (nDetail - 0.5) * 0.65
    height = rel.roadY - 0.16 - seawallDrop * (1.75 - rockyShelf * 0.55) - coveDrop * 4.4
  }

  for (const islet of ISLETS) {
    const d = Math.hypot(x - islet.x, z - islet.z)
    if (d < islet.r * 2.15) {
      const rockShape = islet.r * (0.90 + 0.20 * noise2(x * 0.16 + islet.x, z * 0.16 + islet.z))
      const t = 1 - smoothstep(rockShape * 0.48, rockShape * 1.65, d)
      const isletY = -5.5 + (islet.topY + 5.5 + (nDetail - 0.5) * 0.45) * Math.pow(t, 0.82)
      if (isletY > height) height = isletY
    }
  }

  // Subtle submerged reef shoals under our smooth sculpted coastal sea-stack rocks
  const reefs: readonly [number, number, number, number][] = [
    [-22, 10, 4.6, -0.45],
    [-28, -36, 4.4, -0.55],
    [32, -74, 4.8, -0.35],
    [168, -88, 5.2, -0.35],
    [194, -10, 4.6, -0.45],
    [136, 36, 5.4, -0.35],
  ]
  for (const [rx, rz, rr, rh] of reefs) {
    const d = Math.hypot(x - rx, z - rz)
    if (d < rr * 2.0) {
      const t = 1 - smoothstep(rr * 0.25, rr * 1.65, d)
      const reefY = -5.2 + (rh + 5.2) * t
      if (reefY > height) height = reefY
    }
  }

  return height
}

export interface TerrainHandle {
  update(time: number, camPos: T.Vector3): void
  dispose(): void
}

export function buildIslandAndSea(scene: T.Scene, textures: CitrusTextures): TerrainHandle {
  const disposables: Array<{ dispose(): void }> = []

  // --- 1. Continuous Island Heightfield Mesh ---
  const minX = -52
  const maxX = 240
  const minZ = -114
  const maxZ = 108
  const segX = 148
  const segZ = 114
  const cols = segX + 1
  const rows = segZ + 1
  const vCount = cols * rows
  const positions = new Float32Array(vCount * 3)
  const heights = new Float32Array(vCount)
  const relDist = new Float32Array(vCount)
  const relInside = new Uint8Array(vCount)
  const colors = new Float32Array(vCount * 3)
  const uvs = new Float32Array(vCount * 2)

  for (let iz = 0; iz < rows; iz++) {
    const z = minZ + (iz / segZ) * (maxZ - minZ)
    for (let ix = 0; ix < cols; ix++) {
      const x = minX + (ix / segX) * (maxX - minX)
      const k = iz * cols + ix
      const rel = sampleTrackRelation(x, z)
      const y = sampleTerrainHeightFromRel(x, z, rel)
      heights[k] = y
      relDist[k] = rel.dist
      relInside[k] = rel.inside ? 1 : 0
      positions[k * 3] = x
      positions[k * 3 + 1] = y
      positions[k * 3 + 2] = z
      uvs[k * 2] = x * 0.14
      uvs[k * 2 + 1] = z * 0.14
    }
  }

  const indices: number[] = []
  for (let iz = 0; iz < segZ; iz++) {
    for (let ix = 0; ix < segX; ix++) {
      const a = iz * cols + ix
      const b = a + 1
      const c = a + cols
      const d = c + 1
      indices.push(a, c, b, b, c, d)
    }
  }

  const terrainGeo = new T.BufferGeometry()
  terrainGeo.setAttribute('position', new T.BufferAttribute(positions, 3))
  terrainGeo.setAttribute('uv', new T.BufferAttribute(uvs, 2))
  terrainGeo.setIndex(indices)
  terrainGeo.computeVertexNormals()
  const normAttr = terrainGeo.getAttribute('normal')

  // Sun-warmed Mediterranean hillside palette: rich olive-emerald, warm sun-baked golden meadow, ochre terrace paths & beaches
  const col = new T.Color()
  const cGrassSun = new T.Color(0x78b03c)    // sunlit Mediterranean herb-meadow
  const cGrassWarm = new T.Color(0xa6ad4e)   // warm sun-baked olive/thyme dry slope variation
  const cGrassLush = new T.Color(0x3a823e)   // deep lush cypress-shade meadow
  const cPathStone = new T.Color(0xeae0c8)   // pale sunlit limestone village footpaths
  const cOrchardSoil = new T.Color(0xcfa972)
  const cSand = new T.Color(0xf0d6a0)
  const cWetSand = new T.Color(0xb8a27a)
  const cLimestone = new T.Color(0xdcd0b8)
  const cCliffShade = new T.Color(0xa69882)
  const rockTone = new T.Color()

  for (let iz = 0; iz < rows; iz++) {
    const z = minZ + (iz / segZ) * (maxZ - minZ)
    for (let ix = 0; ix < cols; ix++) {
      const x = minX + (ix / segX) * (maxX - minX)
      const k = iz * cols + ix
      const y = heights[k]
      const ny = normAttr.getY(k)
      const patch = fbm2(x * 0.042 + 11.2, z * 0.042 - 8.4)
      const warmSlope = fbm2(x * 0.075 - 3.7, z * 0.075 + 14.1)

      // Richer 3-tone Mediterranean hillside turf (sun-warmed olive/ochre patches break up uniform bright green!)
      col.copy(cGrassLush).lerp(cGrassSun, clamp01(patch * 1.12))
      col.lerp(cGrassWarm, smoothstep(0.40, 0.76, warmSlope) * 0.56)

      if (relInside[k]) {
        const vergePath = 1 - smoothstep(7.2, 10.6, relDist[k])
        col.lerp(cOrchardSoil, clamp01(vergePath * 0.34 + smoothstep(0.64, 0.86, warmSlope) * 0.24))
        const pathDist = distanceToHillPath(x, z)
        const pathMask = 1 - smoothstep(1.35, 3.0, pathDist)
        col.lerp(cPathStone, pathMask * 0.86)
        const piazzaMask = 1 - smoothstep(10.5, 13.8, Math.hypot(x - 76, z + 18))
        col.lerp(cPathStone, piazzaMask * 0.90)
      }

      // Golden sandy beach coves & wet shoreline edge
      const shoreMask = 1 - smoothstep(SEA_LEVEL + 0.15, SEA_LEVEL + 1.50, y)
      const wetMask = 1 - smoothstep(SEA_LEVEL - 0.30, SEA_LEVEL + 0.45, y)
      col.lerp(cSand, shoreMask * 0.90)
      col.lerp(cWetSand, wetMask * 0.45)

      // Stratified warm cream coastal limestone rock on steep cliff slopes
      const rockSlope = 1 - smoothstep(0.66, 0.88, ny)
      const strata = 0.5 + 0.5 * Math.sin(y * 2.6 + patch * 4.0)
      rockTone.copy(cCliffShade).lerp(cLimestone, 0.48 + strata * 0.52)
      col.lerp(rockTone, clamp01(rockSlope * 1.12))

      if (relDist[k] < 8.2) {
        const underDark = 1 - smoothstep(6.8, 8.2, relDist[k])
        col.multiplyScalar(1 - underDark * 0.16)
      }
      colors[k * 3] = col.r
      colors[k * 3 + 1] = col.g
      colors[k * 3 + 2] = col.b
    }
  }
  terrainGeo.setAttribute('color', new T.BufferAttribute(colors, 3))

  const terrainMat = new T.MeshStandardMaterial({
    map: textures.terrain.map,
    normalMap: textures.terrain.normalMap,
    normalScale: new T.Vector2(0.85, 0.85),
    roughnessMap: textures.terrain.roughnessMap,
    roughness: 0.92,
    metalness: 0.0,
    vertexColors: true,
  })
  terrainMat.customProgramCacheKey = () => 'citrus-terrain-amalfi-v2'
  terrainMat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vTerrWorldPos;
        varying vec3 vTerrWorldNorm;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 twp = modelMatrix * vec4(transformed, 1.0);
        vTerrWorldPos = twp.xyz;
        vTerrWorldNorm = normalize(mat3(modelMatrix) * objectNormal);`,
      )
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vTerrWorldPos;
        varying vec3 vTerrWorldNorm;
        float tHash(vec2 p){
          p = fract(p * vec2(127.1, 311.7));
          p += dot(p, p + 34.5);
          return fract(p.x * p.y);
        }
        float tNoise(vec2 p){
          vec2 i = floor(p);
          vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(tHash(i), tHash(i + vec2(1.0, 0.0)), f.x),
            mix(tHash(i + vec2(0.0, 1.0)), tHash(i + vec2(1.0, 1.0)), f.x),
            f.y
          );
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        float m1 = tNoise(vTerrWorldPos.xz * 0.036);
        float m2 = tNoise(vTerrWorldPos.xz * 0.14 + vec2(9.2, 4.7));
        float m3 = tNoise(vTerrWorldPos.xz * 0.45 - vec2(3.1, 12.4));
        float cliff = 1.0 - smoothstep(0.66, 0.88, vTerrWorldNorm.y);
        float strata = sin(vTerrWorldPos.y * 3.4 + m1 * 4.5 + m2 * 1.4) * 0.5 + 0.5;
        float grassVar = 0.88 + m1 * 0.18 + (m2 - 0.5) * 0.14 + (m3 - 0.5) * 0.08;
        vec3 sunMeadow = mix(vec3(0.90, 1.01, 0.88), vec3(1.10, 1.03, 0.84), m1);
        vec3 rockBand = mix(vec3(0.84, 0.80, 0.74), vec3(1.10, 1.06, 0.97), strata);
        diffuseColor.rgb *= mix(sunMeadow * grassVar, rockBand * (0.94 + m2 * 0.14), cliff);
        float splash = 1.0 - smoothstep(${(SEA_LEVEL - 0.10).toFixed(2)}, ${(SEA_LEVEL + 0.55).toFixed(2)}, vTerrWorldPos.y);
        diffuseColor.rgb *= mix(1.0, 0.74, splash * 0.65);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        float wetR = 1.0 - smoothstep(${(SEA_LEVEL - 0.1).toFixed(2)}, ${(SEA_LEVEL + 0.48).toFixed(2)}, vTerrWorldPos.y);
        roughnessFactor = mix(roughnessFactor, 0.30, wetR * 0.70);`,
      )
  }

  const terrainMesh = new T.Mesh(terrainGeo, terrainMat)
  terrainMesh.receiveShadow = true
  terrainMesh.castShadow = true
  scene.add(terrainMesh)
  disposables.push(terrainGeo, terrainMat)

  // --- 2. Bake 149x115 Seabed Elevation Texture ---
  const heightData = new Uint8Array(cols * rows * 4)
  for (let k = 0; k < cols * rows; k++) {
    const enc = clamp01((heights[k] - SEA_LEVEL) / 10 + 0.5)
    const b = Math.round(enc * 255)
    heightData[k * 4] = b
    heightData[k * 4 + 1] = b
    heightData[k * 4 + 2] = b
    heightData[k * 4 + 3] = 255
  }
  const shoreMap = new T.DataTexture(heightData, cols, rows, T.RGBAFormat)
  shoreMap.minFilter = T.LinearFilter
  shoreMap.magFilter = T.LinearFilter
  shoreMap.wrapS = T.ClampToEdgeWrapping
  shoreMap.wrapT = T.ClampToEdgeWrapping
  shoreMap.needsUpdate = true
  disposables.push(shoreMap)

  // --- 3. Infinite-Horizon Radiant Amalfi Mediterranean Ocean (2200m Disk, Crisp Foam & Sparkle) ---
  const seaGeo = new T.CircleGeometry(2200, 96)
  seaGeo.rotateX(-Math.PI / 2)
  const seaMat = new T.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uSunDir: { value: SUN_DIRECTION.clone() },
      uHorizon: { value: HORIZON_COLOR.clone() },
      uShoreMap: { value: shoreMap },
      uMapBounds: { value: new T.Vector4(minX, minZ, maxX - minX, maxZ - minZ) },
    },
    vertexShader: `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform vec3 uSunDir;
      uniform vec3 uHorizon;
      uniform sampler2D uShoreMap;
      uniform vec4 uMapBounds;
      varying vec3 vWorldPos;

      float wHash(vec2 p){
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }
      float wNoise(vec2 p){
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(wHash(i), wHash(i + vec2(1.0, 0.0)), f.x),
          mix(wHash(i + vec2(0.0, 1.0)), wHash(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }
      // Balanced isotropic multi-directional wave height (eliminates horizontal blurry streaks & periodic tiling!)
      float waveHeight(vec2 p, float t){
        float h = 0.0;
        h += sin(dot(p, vec2(0.28, 0.22)) + t * 1.25) * 0.28;
        h += sin(dot(p, vec2(-0.24, 0.31)) + t * 1.52) * 0.24;
        h += sin(dot(p, vec2(0.46, -0.42)) + t * 1.95) * 0.14;
        h += (wNoise(p * 0.26 + vec2(t * 0.30, -t * 0.22)) - 0.5) * 0.42;
        h += (wNoise(p * 0.76 + vec2(-t * 0.48, t * 0.38)) - 0.5) * 0.26;
        h += (wNoise(p * 1.95 + vec2(t * 0.72, t * 0.58)) - 0.5) * 0.14;
        return h;
      }

      void main() {
        vec2 p = vWorldPos.xz;
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 L = normalize(uSunDir);
        float dist = length(cameraPosition - vWorldPos);

        // Smooth edge-feathered seabed lookup (zero rectangular seam!)
        vec2 suv = (p - uMapBounds.xy) / uMapBounds.zw;
        float edgeMask =
          smoothstep(0.0, 0.09, suv.x) *
          smoothstep(0.0, 0.09, 1.0 - suv.x) *
          smoothstep(0.0, 0.09, suv.y) *
          smoothstep(0.0, 0.09, 1.0 - suv.y);
        float shoreEnc = mix(0.02, texture2D(uShoreMap, clamp(suv, 0.0, 1.0)).r, edgeMask);
        float elevDiff = (shoreEnc - 0.5) * 10.0;
        float depth = max(0.0, -elevDiff);

        // Crisp isotropic wave normal with distance anti-aliasing
        float eps = mix(0.16, 1.25, clamp(dist / 260.0, 0.0, 1.0));
        float hC = waveHeight(p, uTime);
        float hX = waveHeight(p + vec2(eps, 0.0), uTime);
        float hZ = waveHeight(p + vec2(0.0, eps), uTime);
        float chop = mix(0.22, 0.07, clamp(dist / 280.0, 0.0, 1.0));
        vec3 N = normalize(vec3((hC - hX) / eps * chop, 1.0, (hC - hZ) / eps * chop));

        // Radiant sunlit Amalfi Mediterranean palette: translucent turquoise shallows -> vibrant cerulean -> rich sapphire
        vec3 cShallow = vec3(0.08, 0.80, 0.80);
        vec3 cMid = vec3(0.03, 0.55, 0.86);
        vec3 cDeep = vec3(0.03, 0.34, 0.72);
        float shallowMask = exp(-depth * 0.62);
        float midMask = exp(-depth * 0.16);
        vec3 waterBody = mix(cDeep, cMid, midMask);
        waterBody = mix(waterBody, cShallow, shallowMask * 0.94);

        // Luminous shallow caustic/sand warmth & sunlit crest glow
        float caustic = wNoise(p * 1.1 + vec2(uTime * 0.5, -uTime * 0.4));
        waterBody += vec3(0.05, 0.22, 0.18) * (shallowMask * (0.35 + caustic * 0.65) * 0.45);
        float sss = pow(max(0.0, dot(V, -L + N * 0.45)), 3.0) * 0.32 + max(0.0, hC) * 0.07;
        waterBody += vec3(0.03, 0.26, 0.30) * sss;

        // Crisp sky reflection via Fresnel
        float fresnel = 0.03 + 0.97 * pow(1.0 - max(0.0, dot(N, V)), 4.4);
        vec3 R = reflect(-V, N);
        vec3 skyRef = mix(vec3(0.58, 0.84, 0.98), vec3(0.10, 0.44, 0.88), clamp(R.y * 1.35, 0.0, 1.0));
        vec3 col = mix(waterBody, skyRef, clamp(fresnel * 0.68, 0.0, 0.80));

        // Crisp dancing 11AM Mediterranean sunlight glints & jewel-like ocean sparkle!
        vec3 H = normalize(L + V);
        float sp1 = wNoise(p * 1.65 + vec2(uTime * 1.15, -uTime * 0.85));
        float sp2 = wNoise(p * 3.85 + vec2(-uTime * 1.45, uTime * 1.10));
        vec3 Nglint = normalize(N + vec3((sp1 - 0.5) * 0.32, 0.0, (sp2 - 0.5) * 0.32));
        float specTight = pow(max(0.0, dot(Nglint, H)), 140.0) * 2.15;
        float specDiamond = pow(max(0.0, dot(Nglint, H)), 380.0) * 2.85 * smoothstep(0.42, 0.78, sp2);
        float specSheen = pow(max(0.0, dot(N, H)), 28.0) * 0.24;
        // Subtle sunlit sparkle flickers across sunlit wavelets in near-mid bay & overview sea
        float sunlitFacets = pow(max(0.0, sp1 * sp2), 2.8) * 0.78 * (1.0 - smoothstep(45.0, 380.0, dist));
        float waveSpark = pow(max(0.0, sp1 * (1.0 - abs(sp2 - 0.65))), 3.4) * 0.42 * (1.0 - smoothstep(60.0, 340.0, dist));
        col += vec3(1.0, 0.98, 0.88) * (specTight + specDiamond + specSheen + sunlitFacets + waveSpark);

        // Stylized crisp double-ring lacy shoreline surf foam
        float fn1 = wNoise(p * 0.85 + vec2(uTime * 0.42, -uTime * 0.30));
        float fn2 = wNoise(p * 2.60 + vec2(-uTime * 0.62, uTime * 0.54));
        float lace = fn1 * 0.58 + fn2 * 0.42;
        float dWarp = depth + (lace - 0.5) * 0.36;
        float innerFoam = (1.0 - smoothstep(0.02, 0.34, dWarp)) * smoothstep(0.32, 0.52, lace + 0.14);
        float ripplePhase = fract(dWarp * 0.72 - uTime * 0.34);
        float rippleRing = smoothstep(0.06, 0.14, ripplePhase) * (1.0 - smoothstep(0.18, 0.28, ripplePhase));
        float outerFoam = rippleRing * (1.0 - smoothstep(0.28, 1.45, depth)) * smoothstep(0.36, 0.58, lace) * 0.82;
        float foam = clamp(innerFoam + outerFoam, 0.0, 0.92);
        col = mix(col, vec3(0.95, 0.98, 1.0), foam);

        // Seamless radial + grazing-angle horizon blend directly into exact sky HORIZON_COLOR (ZERO ocean-sky cut edge!)
        float horizDist = length(vWorldPos.xz - cameraPosition.xz);
        float distFade = smoothstep(180.0, 880.0, horizDist);
        float angleFade = 1.0 - smoothstep(0.015, 0.16, abs(V.y));
        float horizonBlend = clamp(max(distFade * distFade, angleFade * smoothstep(110.0, 320.0, horizDist)), 0.0, 1.0);
        col = mix(col, uHorizon, horizonBlend);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  })
  const seaMesh = new T.Mesh(seaGeo, seaMat)
  seaMesh.position.set(85, SEA_LEVEL, -5)
  seaMesh.receiveShadow = false
  scene.add(seaMesh)
  disposables.push(seaGeo, seaMat)

  // --- 4. Distant Mediterranean Coastal Headlands (Exact Sea-Matched Horizon Blend: ZERO Pale-Cyan Ovals!) ---
  // Far-horizon rolling coastal mountain islands using the exact same radial + grazing-angle horizon blend as seaMat.
  const distantIslands: readonly { x: number; z: number; rx: number; rz: number; h: number; rot: number }[] = [
    { x: -290, z: -530, rx: 225, rz: 96, h: 64, rot: 0.30 },
    { x: 185, z: -610, rx: 260, rz: 108, h: 72, rot: -0.22 },
    { x: 650, z: -310, rx: 230, rz: 100, h: 58, rot: -0.92 },
    { x: 560, z: 390, rx: 215, rz: 92, h: 50, rot: 0.62 },
  ]
  const islandMat = new T.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uSunDir: { value: SUN_DIRECTION.clone() },
      uHorizon: { value: HORIZON_COLOR.clone() },
      uSeaLevel: { value: SEA_LEVEL },
    },
    vertexShader: `
      varying vec3 vWorldPos;
      varying vec3 vWorldNorm;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vWorldNorm = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform vec3 uSunDir;
      uniform vec3 uHorizon;
      uniform float uSeaLevel;
      varying vec3 vWorldPos;
      varying vec3 vWorldNorm;
      void main() {
        vec3 N = normalize(vWorldNorm);
        vec3 V = normalize(cameraPosition - vWorldPos);
        float ndl = dot(N, normalize(uSunDir)) * 0.5 + 0.5;
        float aboveSea = vWorldPos.y - uSeaLevel;
        float elev = clamp(aboveSea / 62.0, 0.0, 1.0);
        // Natural sunlit Mediterranean headland slopes (coastal olive-blue foothills -> warm pale limestone ridge)
        vec3 baseCol = mix(vec3(0.24, 0.50, 0.64), vec3(0.56, 0.72, 0.78), elev);
        vec3 litCol = mix(baseCol * 0.84, baseCol * vec3(1.08, 1.05, 0.96), ndl);
        // Match EXACT seaMat radial + grazing-angle horizon blend so islands never glow brighter than surrounding water!
        float horizDist = length(vWorldPos.xz - cameraPosition.xz);
        float distFade = smoothstep(180.0, 880.0, horizDist);
        float angleFade = 1.0 - smoothstep(0.015, 0.16, abs(V.y));
        float horizonBlend = clamp(max(distFade * distFade, angleFade * smoothstep(110.0, 320.0, horizDist)), 0.0, 1.0);
        float haze = clamp(horizonBlend * 0.84 + smoothstep(260.0, 760.0, horizDist) * 0.16, 0.0, 0.94);
        vec3 col = mix(litCol, uHorizon, haze);
        // Smooth waterline alpha dissolve into distant sea mist so ZERO bottom-edge line ever appears!
        float baseAlpha = smoothstep(0.4, 15.0, aboveSea);
        gl_FragColor = vec4(col, baseAlpha);
      }
    `,
  })
  disposables.push(islandMat)

  for (const isl of distantIslands) {
    const segU = 44
    const segV = 18
    const ip: number[] = []
    const ii: number[] = []
    for (let iv = 0; iv <= segV; iv++) {
      const vt = iv / segV // 0 = perimeter seabed, 1 = summit ridge
      const radScale = 1 - vt
      for (let iu = 0; iu <= segU; iu++) {
        const a = (iu / segU) * Math.PI * 2
        const coastWarp = 0.82 + 0.28 * fbm2(Math.cos(a) * 2.2 + isl.x * 0.01, Math.sin(a) * 2.2 + isl.z * 0.01)
        const lx = Math.cos(a) * isl.rx * radScale * coastWarp
        const lz = Math.sin(a) * isl.rz * radScale * coastWarp
        const wx = isl.x + lx * Math.cos(isl.rot) - lz * Math.sin(isl.rot)
        const wz = isl.z + lx * Math.sin(isl.rot) + lz * Math.cos(isl.rot)
        const n = fbm2(wx * 0.0085 + 3.1, wz * 0.0085 - 2.4)
        const peak2 = 0.5 + 0.5 * Math.sin(lx * 0.022 + isl.rot * 3.0)
        const ridge = Math.pow(Math.sin(vt * Math.PI * 0.5), 1.45)
        const y = iv === 0 ? SEA_LEVEL - 8.5 : SEA_LEVEL - 1.2 + isl.h * ridge * (0.56 + n * 0.44 + peak2 * 0.22)
        ip.push(wx, y, wz)
      }
    }
    const st = segU + 1
    for (let iv = 0; iv < segV; iv++) {
      for (let iu = 0; iu < segU; iu++) {
        const a = iv * st + iu
        const b = a + 1
        const c = a + st
        const d = c + 1
        ii.push(a, c, b, b, c, d)
      }
    }
    const geo = new T.BufferGeometry()
    geo.setAttribute('position', new T.Float32BufferAttribute(ip, 3))
    geo.setIndex(ii)
    geo.computeVertexNormals()
    const m = new T.Mesh(geo, islandMat)
    scene.add(m)
    disposables.push(geo)
  }

  return {
    update(time: number, camPos: T.Vector3) {
      seaMat.uniforms.uTime.value = time
      seaMesh.position.x = camPos.x
      seaMesh.position.z = camPos.z
    },
    dispose() {
      for (const d of disposables) d.dispose()
    },
  }
}
