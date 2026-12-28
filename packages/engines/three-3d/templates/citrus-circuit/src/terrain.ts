import * as T from 'three'
import { pos, length } from './race'
import { HORIZON_COLOR, HORIZON_SUN_COLOR, SUN_DIRECTION } from './atmosphere'
import type { CitrusTextures } from './textures'

export const SEA_LEVEL = -2.65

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

// Coastal islets & headlands:
// ISLETS[0] is the HERO sheer rocky coastal cliff headland crowned by the red-and-white lighthouse & keeper's cottages!
const coveIslet1 = pos(122, -22, 0)
const coveIslet2 = pos(296, -22, 0)
export const ISLETS = [
  // Compact terrain core strictly nested inside the 18-column angular limestone lighthouse headland (zero green waterline mound or exposed grey core!)
  { x: -39, z: -78, r: 9.8, topY: 5.4, sheer: true },
  { x: 206, z: -50, r: 11.4, topY: 1.8, sheer: false },
  { x: coveIslet1.x, z: coveIslet1.z, r: 10.4, topY: 0.8, sheer: false },
  { x: coveIslet2.x, z: coveIslet2.z, r: 10.4, topY: 0.8, sheer: false },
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
    const edgeBlend = smoothstep(7.05, 10.2, rel.dist)
    // Dramatic steep coastal cliff shoulder rising right behind the rustic dry-stone retaining wall along
    // the northern/eastern cliff amphitheater bends (s in [28..128])!
    const cliffZone = smoothstep(26, 40, rel.s) * (1 - smoothstep(118, 134, rel.s))
    const cliffShoulder = cliffZone * smoothstep(8.1, 16.5, rel.dist) * (6.2 + (nDetail - 0.5) * 1.9)

    const terraceRise = smoothstep(11.5, 30.0, rel.dist) * 4.4
    const dPeak1 = Math.hypot((x - 76) / 36, (z + 18) / 29)
    const dPeak2 = Math.hypot((x - 130) / 31, (z + 30) / 26)
    const dPeak3 = Math.hypot((x - 56) / 28, (z - 22) / 26)
    const peak1 = Math.exp(-dPeak1 * dPeak1 * 1.45) * 16.5
    const peak2 = Math.exp(-dPeak2 * dPeak2 * 1.55) * 12.8
    const peak3 = Math.exp(-dPeak3 * dPeak3 * 1.65) * 9.2
    const hillMask = smoothstep(12.5, 27.0, rel.dist)
    const rawHill = (peak1 + peak2 + peak3 + terraceRise + (nMacro - 0.45) * 5.0) * hillMask
    const terraceSteps = Math.floor(rawHill / 3.4) * 3.4 + smoothstep(0.18, 0.85, (rawHill % 3.4) / 3.4) * 3.4
    const sculptedHill = rawHill * 0.68 + terraceSteps * 0.32
    const crownFlat = Math.exp(-Math.pow(Math.hypot(x - 76, z + 18) / 13.0, 2))
    const crownTarget = 17.5
    const baseVillageY = rel.roadY - 0.08 + (nDetail - 0.5) * 0.22
    const inlandY = baseVillageY + Math.max(sculptedHill, cliffShoulder) + (nDetail - 0.5) * 0.65 * Math.max(hillMask, cliffZone)
    height = roadRecess * (1 - edgeBlend) + (inlandY * (1 - crownFlat * 0.72) + crownTarget * (crownFlat * 0.72)) * edgeBlend
  } else {
    const seawallDrop = smoothstep(7.05, 11.2, rel.dist)
    const coveDrop = smoothstep(10.0, 23.5, rel.dist)
    const rockyShelf = (nMacro - 0.48) * 1.6 + (nDetail - 0.5) * 0.65
    height = rel.roadY - 0.16 - seawallDrop * (2.65 - rockyShelf * 0.55) - coveDrop * 5.2
    // A high road can otherwise project its elevation out to sea all the
    // way to the atlas edge. Blend to the seabed before adding the reefs.
    const offshore = smoothstep(13.5, 26.5, rel.dist)
    height += offshore * (SEA_LEVEL - 5.4 + rockyShelf - height)
  }

  for (const islet of ISLETS) {
    const d = Math.hypot(x - islet.x, z - islet.z)
    if (d < islet.r * 2.2) {
      const rockShape = islet.r * (0.88 + 0.22 * noise2(x * 0.15 + islet.x, z * 0.15 + islet.z))
      if (islet.sheer) {
        const plateau = 1 - smoothstep(rockShape * 0.58, rockShape * 1.15, d)
        const cliffFoot = 1 - smoothstep(rockShape * 1.05, rockShape * 1.68, d)
        const cragNoise = (nDetail - 0.5) * 0.85 * (1 - plateau * 0.85)
        const isletY = -7.2 + (islet.topY + 7.2) * Math.pow(plateau, 0.52) + cliffFoot * 1.2 + cragNoise
        if (isletY > height) height = isletY
      } else {
        const t = 1 - smoothstep(rockShape * 0.48, rockShape * 1.65, d)
        const isletY = -7.0 + (islet.topY + 7.0 + (nDetail - 0.5) * 0.5) * Math.pow(t, 0.78)
        if (isletY > height) height = isletY
      }
    }
  }

  // Submerged shallow coral/rock shoals strictly BELOW SEA_LEVEL (-2.65m) so zero smooth green mounds poke above water!
  const reefs: readonly [number, number, number, number][] = [
    [-28, -70, 5.4, -3.05],
    [8, -75, 5.4, -3.00],
    [-4, -62, 4.4, -3.15],
    [-22, 10, 4.6, -3.35],
    [-28, -36, 4.4, -3.45],
    [32, -74, 5.2, -3.10],
    [168, -88, 5.2, -3.25],
    [194, -10, 4.6, -3.35],
    [136, 36, 5.4, -3.25],
  ]
  for (const [rx, rz, rr, rh] of reefs) {
    const d = Math.hypot(x - rx, z - rz)
    if (d < rr * 2.0) {
      const t = 1 - smoothstep(rr * 0.25, rr * 1.65, d)
      const reefY = -6.8 + (rh + 6.8) * t
      if (reefY > height) height = reefY
    }
  }

  return height
}

export interface TerrainHandle {
  markReef(x: number, z: number, radius: number): void
  update(time: number, camPos: T.Vector3): void
  dispose(): void
}

export function buildIslandAndSea(scene: T.Scene, textures: CitrusTextures): TerrainHandle {
  const disposables: Array<{ dispose(): void }> = []

  // --- 1. Continuous Island & Coastal Cliff Heightfield Mesh ---
  const minX = -86
  const maxX = 240
  const minZ = -118
  const maxZ = 108
  const segX = 228
  const segZ = 177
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

  // Authentic sun-baked Golden-Hour Mediterranean coastal hillside palette (olive/sage/ochre — ZERO neon green!)
  const col = new T.Color()
  const cGrassSun = new T.Color(0x839041)
  const cGrassWarm = new T.Color(0xc09a4c)
  const cGrassLush = new T.Color(0x364d24)
  const cPathStone = new T.Color(0xe2d4b8)
  const cOrchardSoil = new T.Color(0xbd9562)
  const cSand = new T.Color(0xe6c894)
  const cWetSand = new T.Color(0x9a8460)
  const cLimestone = new T.Color(0xd2bc9a)
  const cCliffShade = new T.Color(0x887664)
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

      col.copy(cGrassLush).lerp(cGrassSun, clamp01(patch * 1.12))
      col.lerp(cGrassWarm, smoothstep(0.52, 0.84, warmSlope) * 0.61)

      if (relInside[k]) {
        const vergePath = 1 - smoothstep(7.2, 10.6, relDist[k])
        col.lerp(cOrchardSoil, clamp01(vergePath * 0.36 + smoothstep(0.62, 0.86, warmSlope) * 0.24))
        const pathDist = distanceToHillPath(x, z)
        const pathMask = 1 - smoothstep(1.35, 3.0, pathDist)
        col.lerp(cPathStone, pathMask * 0.86)
        const piazzaMask = 1 - smoothstep(10.5, 13.8, Math.hypot(x - 76, z + 18))
        col.lerp(cPathStone, piazzaMask * 0.9)
      }

      const shoreMask = 1 - smoothstep(SEA_LEVEL + 0.15, SEA_LEVEL + 1.5, y)
      const wetMask = 1 - smoothstep(SEA_LEVEL - 0.3, SEA_LEVEL + 0.45, y)
      col.lerp(cSand, shoreMask * 0.88)
      col.lerp(cWetSand, wetMask * 0.5)

      // Stratified warm sandstone/limestone rock exposed aggressively on coastal cliffs & steep slopes
      const rockSlope = 1 - smoothstep(0.58, 0.86, ny)
      const strata = 0.5 + 0.5 * Math.sin(y * 3.1 + patch * 4.2)
      rockTone.copy(cCliffShade).lerp(cLimestone, 0.44 + strata * 0.56)
      col.lerp(rockTone, clamp01(rockSlope * 1.25))

      if (relDist[k] < 8.4) {
        const underDark = 1 - smoothstep(6.8, 8.4, relDist[k])
        col.multiplyScalar(1 - underDark * 0.18)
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
    normalScale: new T.Vector2(1.05, 1.05),
    roughnessMap: textures.terrain.roughnessMap,
    roughness: 0.92,
    metalness: 0.0,
    vertexColors: true,
  })
  terrainMat.customProgramCacheKey = () => 'citrus-terrain-karst-v4'
  terrainMat.onBeforeCompile = (shader) => {
    shader.uniforms.uKarst = { value: textures.karst }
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
        uniform sampler2D uKarst;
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
        vec3 slopeN = normalize(vTerrWorldNorm);
        float cliff = 1.0 - smoothstep(.48,.853,slopeN.y);
        vec3 weights = pow(abs(slopeN),vec3(4.));
        weights /= dot(weights,vec3(1.))+.00001;
        vec3 rockUV = vTerrWorldPos * .114;
        vec3 bedding = texture2D(uKarst,rockUV.zy).rgb*weights.x +
                       texture2D(uKarst,rockUV.xz).rgb*weights.y +
                       texture2D(uKarst,rockUV.xy).rgb*weights.z;
        diffuseColor.rgb = mix(diffuseColor.rgb, bedding*vec3(.591,.506,.358),cliff);

        float strata = sin(vTerrWorldPos.y * 3.8 + m1 * 4.8 + m2 * 1.6) * 0.5 + 0.5;
        float grassVar = .81 + m1*.25 + (m2-.5)*.39 + (m3-.5)*.18;
        vec3 sunMeadow = mix(vec3(0.84, 0.96, 0.84), vec3(1.12, 1.02, 0.80), m1);
        vec3 rockBand = mix(vec3(0.72, 0.66, 0.64), vec3(1.12, 1.02, 0.88), strata);
        diffuseColor.rgb *= mix(sunMeadow * grassVar, rockBand * (0.92 + m2 * 0.16), cliff);
        float splash = 1.0 - smoothstep(${(SEA_LEVEL - 0.1).toFixed(2)}, ${(SEA_LEVEL + 0.65).toFixed(2)}, vTerrWorldPos.y);
        diffuseColor.rgb *= mix(1.0, 0.66, splash * 0.72);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        float wetR = 1.0 - smoothstep(${(SEA_LEVEL - 0.1).toFixed(2)}, ${(SEA_LEVEL + 0.55).toFixed(2)}, vTerrWorldPos.y);
        roughnessFactor = mix(roughnessFactor, 0.26, wetR * 0.74);`,
      )
  }

  const terrainMesh = new T.Mesh(terrainGeo, terrainMat)
  terrainMesh.receiveShadow = true
  terrainMesh.castShadow = true
  scene.add(terrainMesh)
  disposables.push(terrainGeo, terrainMat)

  // --- 2. Bake Seabed Elevation Texture for Cove Shallows & Surf Foam ---
  const heightData = new Uint8Array(cols * rows * 4)
  for (let k = 0; k < cols * rows; k++) {
    const enc = clamp01((heights[k] - SEA_LEVEL) / 10 + 0.5)
    const b = Math.round(enc * 255)
    heightData[k * 4] = b
    // The shelf extends beyond the narrow band of terrain above -5 m.
    heightData[k * 4 + 1] = Math.round(255 * (1 - smoothstep(12, 49, relDist[k])))
    heightData[k * 4 + 2] = 0
    heightData[k * 4 + 3] = 255
  }
  const shoreMap = new T.DataTexture(heightData, cols, rows, T.RGBAFormat)
  shoreMap.minFilter = T.LinearFilter
  shoreMap.magFilter = T.LinearFilter
  shoreMap.wrapS = T.ClampToEdgeWrapping
  shoreMap.wrapT = T.ClampToEdgeWrapping
  shoreMap.needsUpdate = true
  disposables.push(shoreMap)

  // Scenery registers waterline rocks before the first draw. Encode
  // distance to their feet in the blue channel of the shared shore atlas.
  function markReef(x: number, z: number, radius: number) {
    const dx = (maxX - minX) / segX,
      dz = (maxZ - minZ) / segZ
    const reach = radius + 6.5
    const startX = Math.max(0, Math.floor((x - reach - minX) / dx))
    const startZ = Math.max(0, Math.floor((z - reach - minZ) / dz))
    const endX = Math.min(segX, Math.ceil((x + reach - minX) / dx))
    const endZ = Math.min(segZ, Math.ceil((z + reach - minZ) / dz))
    for (let i = startZ; i <= endZ; i++)
      for (let j = startX; j <= endX; j++) {
        const d = Math.hypot(minX + j * dx - x, minZ + i * dz - z) - radius
        const b = (i * cols + j) * 4 + 2
        heightData[b] = Math.max(heightData[b], Math.round(255 * clamp01((6.5 - d) / 9)))
      }
  }

  // --- 3. Infinite-Horizon Golden-Hour Mediterranean Ocean (Emerald Shallows -> Deep Teal + Golden Sun Glitter!) ---
  const seaGeo = new T.CircleGeometry(2200, 96)
  seaGeo.rotateX(-Math.PI / 2)
  const seaMat = new T.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uSunDir: { value: SUN_DIRECTION.clone() },
      uHorizonCool: { value: HORIZON_COLOR.clone() },
      uHorizonWarm: { value: HORIZON_SUN_COLOR.clone() },
      uShoreMap: { value: shoreMap },
      uMapBounds: { value: new T.Vector4(minX, minZ, maxX - minX, maxZ - minZ) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uSunDir;
      uniform vec3 uHorizonCool;
      uniform vec3 uHorizonWarm;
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
      float waveHeight(vec2 p, float t){
        float h = 0.0;
        h += sin(dot(p, vec2(0.28, 0.22)) + t * 1.25) * 0.28;
        h += sin(dot(p, vec2(-0.24, 0.31)) + t * 1.52) * 0.24;
        h += sin(dot(p, vec2(0.46, -0.42)) + t * 1.95) * 0.14;
        h += (wNoise(p * 0.26 + vec2(t * 0.30, -t * 0.22)) - 0.5) * 0.42;
        h += (wNoise(p * 0.78 + vec2(-t * 0.48, t * 0.38)) - 0.5) * 0.28;
        h += (wNoise(p * 2.15 + vec2(t * 0.72, t * 0.58)) - 0.5) * 0.16;
        return h;
      }

      void main() {
        vec2 p = vWorldPos.xz;
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 L = normalize(uSunDir);
        float dist = length(cameraPosition - vWorldPos);

        // Exact 1:1 azimuthal horizon match with sky dome (ZERO horizon seam in overview OR chase!)
        vec2 rayHz = normalize((vWorldPos.xz - cameraPosition.xz) + vec2(1e-5));
        vec2 sunHz = normalize(L.xz + vec2(1e-5));
        float azDot = clamp(dot(rayHz, sunHz) * 0.5 + 0.5, 0.0, 1.0);
        float sunAz = pow(azDot, 2.6);
        float elevCam = smoothstep(24.0, 72.0, cameraPosition.y);
        vec3 horizonCol = mix(uHorizonCool, uHorizonWarm, sunAz);
        horizonCol += vec3(1.0, 0.76, 0.42) * pow(max(0.0, dot(vec3(rayHz.x, 0.0, rayHz.y), L)), 5.0) * 0.32;

        // Smooth edge-feathered seabed lookup
        vec2 suv = (p - uMapBounds.xy) / uMapBounds.zw;
        float edgeMask =
          smoothstep(0.0, 0.09, suv.x) *
          smoothstep(0.0, 0.09, 1.0 - suv.x) *
          smoothstep(0.0, 0.09, suv.y) *
          smoothstep(0.0, 0.09, 1.0 - suv.y);
        vec2 atlas = vec2(textureSize(uShoreMap,0));
        vec2 sampleUv = (clamp(suv,0.,1.)*(atlas-1.)+.5)/atlas;
        vec3 coast = mix(vec3(.02,0.,0.),texture2D(uShoreMap,sampleUv).rgb,edgeMask);
        float depth = max(0.,(.5-coast.r)*10.);
        float reefDist = 6.5 - 9.*coast.b;

        float eps = mix(0.16, 1.25, clamp(dist / 260.0, 0.0, 1.0));
        float hC = waveHeight(p, uTime);
        float hX = waveHeight(p + vec2(eps, 0.0), uTime);
        float hZ = waveHeight(p + vec2(0.0, eps), uTime);
        float chop = mix(0.24, 0.08, clamp(dist / 280.0, 0.0, 1.0));
        vec3 N = normalize(vec3((hC - hX) / eps * chop, 1.0, (hC - hZ) / eps * chop));

        // Shelf and shoals have independent controls. A low frequency
        // field breaks up the contour before the fine wave normals arrive.
        float tide = wNoise(p*.038+vec2(3.5,1.2))*.62+wNoise(p*.092)*.38;
        float shallows = max(exp(-depth*.96),1.-smoothstep(.24,5.4,reefDist+(tide-.5)*4.2));
        float shelf = clamp(coast.g*(.56+.56*tide)+.43*shallows,0.,1.);
        vec3 deep = vec3(.008,.052,.191)*(.72+.62*tide);
        vec3 mid = vec3(.012,.25,.382)*(.66+.72*tide);
        vec3 waterBody = mix(deep,mid,shelf);
        float shallowMask = shallows;
        waterBody = mix(waterBody,vec3(.051,.391,.366),shallowMask*.68);
        waterBody += vec3(.004,.114,.106)*(1.-elevCam);

        // Warm golden-hour shallow translucency + rich sunlit wave crest scatter
        float caustic = wNoise(p * 1.1 + vec2(uTime * 0.5, -uTime * 0.4));
        waterBody += vec3(0.06, 0.14, 0.12) * (shallowMask * (0.35 + caustic * 0.65) * 0.36);
        float sss = pow(max(0.0, dot(V, -L + N * 0.45)), 2.8) * 0.30 + max(0.0, hC) * 0.06;
        waterBody += vec3(0.04, 0.18, 0.20) * sss;

        // Golden-hour sky reflection via Fresnel (rich deep sapphire-teal ocean with warm golden-apricot sunset sheen — zero milky wash!)
        float fresnel = 0.05 + 0.95 * pow(1.0 - max(0.0, dot(N, V)), 3.6);
        vec3 R = reflect(-V, N);
        vec3 zenithRef = mix(vec3(0.14, 0.34, 0.56), vec3(0.28, 0.34, 0.44), elevCam * 0.55);
        vec3 skyRef = mix(horizonCol, zenithRef, clamp(R.y * 1.45, 0.0, 1.0));
        vec3 col = mix(waterBody, skyRef, clamp(fresnel * .272 + elevCam*.019, 0.0, 0.84));

        // Broad shimmering low-sun golden-amber glitter path + organic noise-broken sunset shimmer across western sea in overview!
        vec3 H = normalize(L + V);
        float sp1 = wNoise(p * 1.65 + vec2(uTime * 1.1, -uTime * 0.8));
        float sp2 = wNoise(p * 3.90 + vec2(-uTime * 1.35, uTime * 1.05));
        vec3 Nglint = normalize(N + vec3((sp1 - 0.5) * 0.40, 0.0, (sp2 - 0.5) * 0.40));
        float specTight = pow(max(0.0, dot(Nglint, H)), 72.0) * 1.75;
        float specDiamond = pow(max(0.0, dot(Nglint, H)), 280.0) * 2.85 * smoothstep(0.42, 0.76, sp2);
        float specPath = pow(max(0.0, dot(N, H)), 12.0) * 0.52;
        float overviewNoise = wNoise(p * 0.045 + vec2(3.1, -2.2)) * 0.55 + wNoise(p * 0.14 + vec2(-1.7, 4.3)) * 0.45;
        // The overview looks west along the reflected solar azimuth.
        // A narrow hot core scatters into successively broader broken bands.
        float axial = max(0.,dot(rayHz,sunHz));
        float glints = smoothstep(.68,.87,sp1*.62+sp2*.38);
        float broad = pow(axial,10.)*(.038+.145*overviewNoise);
        float path = pow(axial,88.)*(.071+.536*overviewNoise*overviewNoise+1.22*glints);
        float ribbon = pow(axial,226.)*(.14+2.24*glints);
        col += vec3(1.18,.82,.40)*(specTight+specPath*.45) + vec3(1.60,1.28,.80)*specDiamond;
        col += vec3(1.,.621,.241)*elevCam*(broad+path+ribbon)*smoothstep(45.,169.,dist);

        // Organic broken wispy shoreline surf foam (breaks up uniform rings so zero artificial cyan island outline!)
        float fn1 = wNoise(p * 0.48 + vec2(uTime * 0.32, -uTime * 0.24));
        float fn2 = wNoise(p * 1.85 + vec2(-uTime * 0.54, uTime * 0.48));
        float patchBreak = smoothstep(0.26, 0.72, wNoise(p * 0.16 + vec2(4.1, 7.3)));
        float lace = fn1 * 0.55 + fn2 * 0.45;
        float dWarp = depth + (lace - 0.5) * 0.55;
        float innerFoam = (1.0 - smoothstep(0.02, 0.36, dWarp)) * smoothstep(0.32, 0.62, lace) * (0.45 + 0.55 * patchBreak);
        float ripplePhase = fract(dWarp * 0.65 - uTime * 0.30);
        float rippleRing = smoothstep(0.08, 0.16, ripplePhase) * (1.0 - smoothstep(0.20, 0.30, ripplePhase));
        float outerFoam = rippleRing * (1.0 - smoothstep(0.25, 1.35, depth)) * smoothstep(0.42, 0.70, lace) * patchBreak * 0.68;
        float surfDist = min(depth*1.84,reefDist)+(lace-.5)*1.12;
        float surge = sin(surfDist*3.21+uTime*1.53+fn1*3.2);
        float reefFoam = (1.-smoothstep(.2,3.88,surfDist))*smoothstep(.28,.64,lace)*
                          (.32+.68*patchBreak)*(.35+.65*smoothstep(-.4,.61,surge));
        float foam = clamp(innerFoam + outerFoam + reefFoam, 0., .89);
        vec3 foamCol = mix(vec3(0.88, 0.91, 0.94), vec3(1.0, 0.90, 0.76), clamp(sunAz * 0.65 + 0.15, 0.0, 1.0));
        col = mix(col, foamCol, foam);

        // Exact seamless horizon dissolve into golden-to-cerulean sky dome
        float horizDist = length(vWorldPos.xz - cameraPosition.xz);
        float distFade = smoothstep(366.0, 974.0, horizDist);
        float angleFade = 1.0 - smoothstep(0.015, 0.16, abs(V.y));
        float horizonBlend = clamp(max(distFade * distFade, angleFade * smoothstep(236.0, 686.0, horizDist)), 0.0, 1.0);
        col = mix(col, horizonCol, horizonBlend * mix(.62,1.,max(elevCam,smoothstep(614.,936.,horizDist))));
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  })
  const seaMesh = new T.Mesh(seaGeo, seaMat)
  seaMesh.position.set(85, SEA_LEVEL, -5)
  seaMesh.receiveShadow = false
  scene.add(seaMesh)
  disposables.push(seaGeo, seaMat)

  // --- 4. Layered Golden-Hour Amalfi Coastal Mountain Headlands (Warm Mie Sun Haze Silhouettes!) ---
  const distantIslands: readonly { x: number; z: number; rx: number; rz: number; h: number; rot: number }[] = [
    // Receding dramatic coastal cape framed cleanly behind the left coastal headland (wide open sea behind #7!)
    { x: -225, z: -48, rx: 125, rz: 58, h: 30, rot: 0.34 },
    { x: -408, z: -163, rx: 174, rz: 102, h: 37, rot: 0.26 },
    { x: 245, z: -610, rx: 250, rz: 105, h: 58, rot: -0.22 },
    { x: 640, z: -300, rx: 230, rz: 100, h: 58, rot: -0.92 },
    { x: 560, z: 390, rx: 215, rz: 92, h: 50, rot: 0.62 },
  ]
  const islandMat = new T.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uSunDir: { value: SUN_DIRECTION.clone() },
      uHorizonCool: { value: HORIZON_COLOR.clone() },
      uHorizonWarm: { value: HORIZON_SUN_COLOR.clone() },
      uSeaLevel: { value: SEA_LEVEL },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      varying vec3 vWorldNorm;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vWorldNorm = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uSunDir;
      uniform vec3 uHorizonCool;
      uniform vec3 uHorizonWarm;
      uniform float uSeaLevel;
      varying vec3 vWorldPos;
      varying vec3 vWorldNorm;
      void main() {
        vec3 N = normalize(vWorldNorm);
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 L = normalize(uSunDir);
        float ndl = dot(N, L) * 0.5 + 0.5;
        float aboveSea = vWorldPos.y - uSeaLevel;
        float elev = clamp(aboveSea / 54.0, 0.0, 1.0);

        vec2 rayHz = normalize((vWorldPos.xz - cameraPosition.xz) + vec2(1e-5));
        vec2 sunHz = normalize(L.xz + vec2(1e-5));
        float azDot = clamp(dot(rayHz, sunHz) * 0.5 + 0.5, 0.0, 1.0);
        float sunAz = pow(azDot, 2.6);
        float elevCam = smoothstep(24.0, 72.0, cameraPosition.y);
        vec3 horizonCol = mix(uHorizonCool, uHorizonWarm, sunAz);

        // Warm golden-hour backlit distant mountain ridges & warm rose-amber sunset foothills (matched seamlessly to horizon!)
        vec3 shadowMountain = mix(vec3(0.36, 0.38, 0.46), vec3(0.436, 0.32, 0.291), clamp(sunAz * 0.65 + elevCam * 0.35, 0.0, 1.0));
        vec3 litMountain = mix(vec3(0.70, 0.58, 0.48), vec3(0.71, 0.56, 0.454), clamp(sunAz * 0.78 + elevCam * 0.35, 0.0, 1.0));
        vec3 litCol = mix(shadowMountain, litMountain, clamp(ndl * 0.72 + elev * 0.28, 0.0, 1.0));

        // Atmospheric golden Mie haze blending mountains gracefully into horizon mist
        float horizDist = length(vWorldPos.xz - cameraPosition.xz);
        float haze = clamp(smoothstep(130.0, 673.0, horizDist) * 0.582 + sunAz * 0.091, 0.12, 0.90);
        float heightTint = smoothstep(1.,28.,aboveSea);
        litCol *= (.69 + .28*heightTint);
        vec3 col = mix(litCol, horizonCol, haze);
        float baseAlpha = smoothstep(.16,3.8+elevCam*16.,aboveSea)*(1.-.74*elevCam);
        gl_FragColor = vec4(col, baseAlpha);
      }
    `,
  })
  disposables.push(islandMat)

  for (const isl of distantIslands) {
    const segU = 96
    const segV = 34
    const ip: number[] = []
    const ii: number[] = []
    for (let iv = 0; iv <= segV; iv++) {
      const vt = iv / segV
      const radScale = 1 - vt
      for (let iu = 0; iu <= segU; iu++) {
        const a = (iu / segU) * Math.PI * 2
        const coastWarp = 0.8 + 0.3 * fbm2(Math.cos(a) * 2.2 + isl.x * 0.01, Math.sin(a) * 2.2 + isl.z * 0.01)
        const lx = Math.cos(a) * isl.rx * radScale * coastWarp
        const lz = Math.sin(a) * isl.rz * radScale * coastWarp
        const wx = isl.x + lx * Math.cos(isl.rot) - lz * Math.sin(isl.rot)
        const wz = isl.z + lx * Math.sin(isl.rot) + lz * Math.cos(isl.rot)
        const n = fbm2(wx * 0.011 + 3.1, wz * 0.011 - 2.4)
        // Asymmetric multi-peak Amalfi coastal mountain ridge silhouette (replaces single smooth cone!)
        const ridged = 1.0 - Math.abs(fbm2(wx * 0.018 - 5.2, wz * 0.018 + 4.8) * 2.0 - 1.0)
        const twinCrest =
          0.66 +
          0.17 * Math.cos(lx * 0.026 - 0.7) +
          0.124 * Math.sin(lx * 0.058 + 1.4) +
          0.127 * Math.cos(lz * 0.049 + lx * 0.04)
        const ridge = Math.pow(Math.sin(vt * Math.PI * 0.5), 0.89)
        const y =
          iv === 0
            ? SEA_LEVEL - 9.5
            : SEA_LEVEL - 1.2 + isl.h * ridge * (0.38 + ridged * 0.37 + n * 0.24) * twinCrest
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
    markReef,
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
