import * as T from 'three'
import { pos, length } from './race'
import { FOG_COLOR, SUN_DIRECTION } from './atmosphere'
import type { CitrusTextures } from './textures'

export const SEA_LEVEL = -1.45

// Track centerline samples for continuous island landmass, coastline, and prop grounding.
interface TrackSample {
  x: number
  y: number
  z: number
  nx: number // unit vector pointing inland (+x lateral in race.ts)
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

// Coastal islet landmarks (lighthouses & seaside windmill promontories).
const millIslet1 = pos(122, -22, 0)
const millIslet2 = pos(296, -22, 0)
export const ISLETS = [
  { x: -2, z: -68, r: 10.5, topY: 0.45 },
  { x: 206, z: -50, r: 11.0, topY: 0.45 },
  { x: millIslet1.x, z: millIslet1.z, r: 10.8, topY: 0.15 },
  { x: millIslet2.x, z: millIslet2.z, r: 10.8, topY: 0.15 },
] as const

// Fast deterministic continuous 2D value noise for sculpting hills, coves, and cliffs.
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

// Point-in-polygon test against the closed track centerline loop.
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

// Continuous sculpted island elevation function used by terrain mesh, seabed map, and all prop grounding.
export function sampleTerrainHeight(x: number, z: number): number {
  return sampleTerrainHeightFromRel(x, z, sampleTrackRelation(x, z))
}

function sampleTerrainHeightFromRel(x: number, z: number, rel: TrackRelation): number {
  const nMacro = fbm2(x * 0.022 + 3.1, z * 0.022 - 1.7)
  const nDetail = fbm2(x * 0.085 - 4.2, z * 0.085 + 6.5)

  // 1. Road corridor: tucked cleanly just below the asphalt/curb deck so zero z-fighting or terrain poke-through.
  const roadRecess = rel.roadY - 0.14
  if (rel.dist <= 7.05) return roadRecess

  // 2. Sculpted inland island landmass (completely solid interior — eliminates the Before water holes!).
  let height: number
  if (rel.inside) {
    // Smooth village terrace hugging the inland roadside (7.05..21m), then terraced Riviera hills rising toward the heart.
    const edgeBlend = smoothstep(7.05, 10.5, rel.dist)
    const terraceRise = smoothstep(11.5, 30.0, rel.dist) * 4.4
    // Main central hilltop ridge around (82, -16) and eastern headland shoulder around (134, -28)
    const dPeak1 = Math.hypot((x - 76) / 36, (z + 18) / 29)
    const dPeak2 = Math.hypot((x - 130) / 31, (z + 30) / 26)
    const dPeak3 = Math.hypot((x - 56) / 28, (z - 22) / 26)
    const peak1 = Math.exp(-dPeak1 * dPeak1 * 1.45) * 16.5
    const peak2 = Math.exp(-dPeak2 * dPeak2 * 1.55) * 12.8
    const peak3 = Math.exp(-dPeak3 * dPeak3 * 1.65) * 9.5
    const hillMask = smoothstep(13.5, 29.0, rel.dist)
    // Gentle Mediterranean stepped agricultural/villa terrace contours
    const rawHill = (peak1 + peak2 + peak3 + terraceRise + (nMacro - 0.45) * 5.2) * hillMask
    const terraceSteps = Math.floor(rawHill / 3.4) * 3.4 + smoothstep(0.18, 0.85, (rawHill % 3.4) / 3.4) * 3.4
    const sculptedHill = rawHill * 0.68 + terraceSteps * 0.32
    // Subtle plateau flattening at the main crown (76, -18) for the hilltop bell-tower sanctuary
    const crownFlat = Math.exp(-Math.pow(Math.hypot(x - 76, z + 18) / 11.5, 2))
    const crownTarget = 17.8
    const baseVillageY = rel.roadY - 0.08 + (nDetail - 0.5) * 0.24
    const inlandY = baseVillageY + sculptedHill + (nDetail - 0.5) * 0.65 * hillMask
    height = roadRecess * (1 - edgeBlend) + (inlandY * (1 - crownFlat * 0.65) + crownTarget * (crownFlat * 0.65)) * edgeBlend
  } else {
    // 3. Seaward coastline: limestone seawall skirt -> rocky ledges / sandy coves -> smooth seabed shelf.
    const seawallDrop = smoothstep(7.05, 11.8, rel.dist)
    const coveDrop = smoothstep(10.5, 26.0, rel.dist)
    // Natural rocky headland outcrops vs small sandy coves modulated by noise
    const rockyShelf = (nMacro - 0.48) * 1.85 + (nDetail - 0.5) * 0.75
    const coastalY = rel.roadY - 0.16 - seawallDrop * (1.75 - rockyShelf * 0.55) - coveDrop * 4.4
    height = coastalY
  }

  // 4. Sculpt coastal rocky islets under lighthouses & seaside windmills.
  for (const islet of ISLETS) {
    const d = Math.hypot(x - islet.x, z - islet.z)
    if (d < islet.r * 2.15) {
      const rockShape = islet.r * (0.90 + 0.22 * noise2(x * 0.16 + islet.x, z * 0.16 + islet.z))
      const t = 1 - smoothstep(rockShape * 0.48, rockShape * 1.65, d)
      const isletY = -5.5 + (islet.topY + 5.5 + (nDetail - 0.5) * 0.55) * Math.pow(t, 0.82)
      if (isletY > height) height = isletY
    }
  }

  // 5. Coastal reef shelves dressed with jagged limestone boulders in scenery.ts (keep submarine shelves natural)
  const reefs: readonly [number, number, number, number][] = [
    [-22, 10, 4.4, 0.55],
    [-26, -34, 4.0, 0.35],
    [32, -74, 4.8, 0.75],
    [168, -88, 5.2, 0.85],
    [194, -10, 4.6, 0.65],
    [136, 36, 5.4, 0.75],
  ]
  for (const [rx, rz, rr, rh] of reefs) {
    const d = Math.hypot(x - rx, z - rz)
    if (d < rr * 2.0) {
      const t = 1 - smoothstep(rr * 0.25, rr * 1.65, d)
      const reefY = -5.2 + (rh + 5.2 + (nDetail - 0.5) * 0.8) * t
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
  const segX = 144
  const segZ = 112
  const cols = segX + 1
  const rows = segZ + 1
  const vCount = cols * rows
  const positions = new Float32Array(vCount * 3)
  const heights = new Float32Array(vCount)
  const relDist = new Float32Array(vCount)
  const relInside = new Uint8Array(vCount)
  const colors = new Float32Array(vCount * 3)
  const uvs = new Float32Array(vCount * 2)

  // First pass: evaluate terrain elevation once per vertex (fast!)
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

  // Second pass: multi-biome vertex coloration from computed smooth normals
  const col = new T.Color()
  const cGrassWarm = new T.Color(0x6e9c3c)
  const cGrassDeep = new T.Color(0x467936)
  const cDryEarth = new T.Color(0xb89660)
  const cSand = new T.Color(0xdcc292)
  const cWetSand = new T.Color(0x9a8868)
  const cLimestone = new T.Color(0xc2b296)
  const cCliffShade = new T.Color(0x887966)
  const rockTone = new T.Color()

  for (let iz = 0; iz < rows; iz++) {
    const z = minZ + (iz / segZ) * (maxZ - minZ)
    for (let ix = 0; ix < cols; ix++) {
      const x = minX + (ix / segX) * (maxX - minX)
      const k = iz * cols + ix
      const y = heights[k]
      const ny = normAttr.getY(k)
      const patch = fbm2(x * 0.045 + 11.2, z * 0.045 - 8.4)
      const dryMask = fbm2(x * 0.09 - 3.7, z * 0.09 + 14.1)

      col.copy(cGrassDeep).lerp(cGrassWarm, clamp01(patch * 1.15 - 0.08))
      const vergeDust = relInside[k] ? 1 - smoothstep(7.0, 11.2, relDist[k]) : 0
      col.lerp(cDryEarth, clamp01(vergeDust * 0.58 + smoothstep(0.62, 0.85, dryMask) * 0.36))

      const shoreMask = 1 - smoothstep(SEA_LEVEL + 0.15, SEA_LEVEL + 1.55, y)
      const wetMask = 1 - smoothstep(SEA_LEVEL - 0.35, SEA_LEVEL + 0.55, y)
      col.lerp(cSand, shoreMask * 0.88)
      col.lerp(cWetSand, wetMask * 0.55)

      const rockSlope = 1 - smoothstep(0.66, 0.89, ny)
      const strata = 0.5 + 0.5 * Math.sin(y * 2.8 + patch * 4.5)
      rockTone.copy(cCliffShade).lerp(cLimestone, 0.45 + strata * 0.55)
      col.lerp(rockTone, clamp01(rockSlope * 1.18))

      if (relDist[k] < 8.4) {
        const underDark = 1 - smoothstep(6.8, 8.4, relDist[k])
        col.multiplyScalar(1 - underDark * 0.22)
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
    normalScale: new T.Vector2(1.15, 1.15),
    roughnessMap: textures.terrain.roughnessMap,
    roughness: 0.94,
    metalness: 0.0,
    vertexColors: true,
  })
  // World-space multi-frequency terrain & cliff strata breakup (kills tiling at overview scale!).
  terrainMat.customProgramCacheKey = () => 'citrus-terrain-strata-v1'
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
        float m1 = tNoise(vTerrWorldPos.xz * 0.031);
        float m2 = tNoise(vTerrWorldPos.xz * 0.115 + vec2(9.2, 4.7));
        float m3 = tNoise(vTerrWorldPos.xz * 0.37 - vec2(3.1, 12.4));
        float cliff = 1.0 - smoothstep(0.65, 0.88, vTerrWorldNorm.y);
        float strata = sin(vTerrWorldPos.y * 3.8 + m1 * 5.2 + m2 * 1.8) * 0.5 + 0.5;
        float grassVar = 0.84 + m1 * 0.24 + (m2 - 0.5) * 0.16 + (m3 - 0.5) * 0.10;
        vec3 warmOlive = mix(vec3(0.92, 0.99, 0.89), vec3(1.10, 0.98, 0.84), m1);
        vec3 rockBand = mix(vec3(0.76, 0.72, 0.67), vec3(1.12, 1.06, 0.95), strata);
        diffuseColor.rgb *= mix(warmOlive * grassVar, rockBand * (0.9 + m2 * 0.22), cliff);
        // Wet darkening right along the wave splash zone
        float splash = 1.0 - smoothstep(${(SEA_LEVEL - 0.15).toFixed(2)}, ${(SEA_LEVEL + 0.65).toFixed(2)}, vTerrWorldPos.y);
        diffuseColor.rgb *= mix(1.0, 0.64, splash * 0.78);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        float wetR = 1.0 - smoothstep(${(SEA_LEVEL - 0.1).toFixed(2)}, ${(SEA_LEVEL + 0.55).toFixed(2)}, vTerrWorldPos.y);
        roughnessFactor = mix(roughnessFactor, 0.26, wetR * 0.78);`,
      )
  }

  const terrainMesh = new T.Mesh(terrainGeo, terrainMat)
  terrainMesh.receiveShadow = true
  terrainMesh.castShadow = true
  scene.add(terrainMesh)
  disposables.push(terrainGeo, terrainMat)

  // --- 2. Bake 145x113 Seabed Elevation Texture directly from heightfield (zero redundant queries!) ---
  const heightData = new Uint8Array(cols * rows * 4)
  for (let k = 0; k < cols * rows; k++) {
    const enc = clamp01((heights[k] - SEA_LEVEL) / 10 + 0.5)
    const b = Math.round(enc * 255)
    heightData[k * 4] = b
    heightData[k * 4 + 1] = b
    heightData[k * 4 + 2] = b
    heightData[k * 4 + 3] = 255
  }
  const mapMinX = minX
  const mapMaxX = maxX
  const mapMinZ = minZ
  const mapMaxZ = maxZ
  const shoreMap = new T.DataTexture(heightData, cols, rows, T.RGBAFormat)
  shoreMap.minFilter = T.LinearFilter
  shoreMap.magFilter = T.LinearFilter
  shoreMap.wrapS = T.ClampToEdgeWrapping
  shoreMap.wrapT = T.ClampToEdgeWrapping
  shoreMap.needsUpdate = true
  disposables.push(shoreMap)

  // --- 3. Animated Mediterranean Ocean Shader (Zero Tiling, Fresnel, Sun Glitter, Shoreline Foam) ---
  const seaGeo = new T.CircleGeometry(960, 96)
  seaGeo.rotateX(-Math.PI / 2)
  const seaMat = new T.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uSunDir: { value: SUN_DIRECTION.clone() },
      uFogColor: { value: FOG_COLOR.clone() },
      uShoreMap: { value: shoreMap },
      uMapBounds: { value: new T.Vector4(mapMinX, mapMinZ, mapMaxX - mapMinX, mapMaxZ - mapMinZ) },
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
      uniform vec3 uFogColor;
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
      // Four non-commensurate wave directions & scales eliminate visible periodic tiling.
      float waveHeight(vec2 p, float t){
        float h = 0.0;
        h += sin(dot(p, vec2(0.29, 0.14)) + t * 1.15) * 0.34;
        h += sin(dot(p, vec2(-0.18, 0.36)) + t * 1.48) * 0.25;
        h += sin(dot(p, vec2(0.61, -0.47)) + t * 2.05) * 0.14;
        h += (wNoise(p * 0.22 + vec2(t * 0.28, -t * 0.19)) - 0.5) * 0.45;
        h += (wNoise(p * 0.78 + vec2(-t * 0.46, t * 0.35)) - 0.5) * 0.24;
        h += (wNoise(p * 2.15 + vec2(t * 0.85, t * 0.62)) - 0.5) * 0.11;
        return h;
      }

      void main() {
        vec2 p = vWorldPos.xz;
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 L = normalize(uSunDir);
        float dist = length(cameraPosition - vWorldPos);

        // Sample baked shoreline/seabed elevation with smooth edge feathering (ZERO rectangular map seam!)
        vec2 suv = (p - uMapBounds.xy) / uMapBounds.zw;
        float edgeMask =
          smoothstep(0.0, 0.09, suv.x) *
          smoothstep(0.0, 0.09, 1.0 - suv.x) *
          smoothstep(0.0, 0.09, suv.y) *
          smoothstep(0.0, 0.09, 1.0 - suv.y);
        float shoreEnc = mix(0.02, texture2D(uShoreMap, clamp(suv, 0.0, 1.0)).r, edgeMask);
        float elevDiff = (shoreEnc - 0.5) * 10.0; // 0 at waterline, negative in deeper water
        float depth = max(0.0, -elevDiff);

        // Compute multi-scale wave normal with gentle distance attenuation to prevent far aliasing
        float eps = mix(0.18, 1.1, clamp(dist / 240.0, 0.0, 1.0));
        float hC = waveHeight(p, uTime);
        float hX = waveHeight(p + vec2(eps, 0.0), uTime);
        float hZ = waveHeight(p + vec2(0.0, eps), uTime);
        float chop = mix(0.18, 0.06, clamp(dist / 260.0, 0.0, 1.0));
        vec3 N = normalize(vec3((hC - hX) / eps * chop, 1.0, (hC - hZ) / eps * chop));

        // Mediterranean water absorption palette: crystal turquoise shallows -> rich cerulean -> deep azure
        vec3 cShallow = vec3(0.14, 0.69, 0.73);
        vec3 cMid = vec3(0.06, 0.44, 0.68);
        vec3 cDeep = vec3(0.03, 0.22, 0.46);
        float shallowMask = exp(-depth * 0.55);
        float midMask = exp(-depth * 0.14);
        vec3 waterBody = mix(cDeep, cMid, midMask);
        waterBody = mix(waterBody, cShallow, shallowMask * 0.92);

        // Subtle sunlit subsurface scattering glow through wave crests
        float sss = pow(max(0.0, dot(V, -L + N * 0.45)), 3.0) * 0.35 + max(0.0, hC) * 0.08;
        waterBody += vec3(0.04, 0.24, 0.26) * (sss * (0.45 + shallowMask * 0.55));

        // Sky reflection via Schlick Fresnel
        float fresnel = 0.03 + 0.97 * pow(1.0 - max(0.0, dot(N, V)), 4.2);
        vec3 R = reflect(-V, N);
        vec3 skyRef = mix(vec3(0.68, 0.86, 0.97), vec3(0.17, 0.48, 0.85), clamp(R.y * 1.4, 0.0, 1.0));
        vec3 col = mix(waterBody, skyRef, clamp(fresnel * 0.78, 0.0, 0.85));

        // Crisp golden Mediterranean sun glitter across capillary ripples
        vec3 H = normalize(L + V);
        float specTight = pow(max(0.0, dot(N, H)), 180.0) * 1.35;
        float specBroad = pow(max(0.0, dot(N, H)), 24.0) * 0.20;
        col += vec3(1.0, 0.94, 0.78) * (specTight + specBroad);

        // Crisp animated lapping white coastal foam hugging the island, cliffs, coves, and islets
        float foamN1 = wNoise(p * 0.72 + vec2(uTime * 0.48, -uTime * 0.34));
        float foamN2 = wNoise(p * 2.25 + vec2(-uTime * 0.65, uTime * 0.52));
        float foamMix = foamN1 * 0.65 + foamN2 * 0.35;
        float waveLap = sin(depth * 6.2 - uTime * 2.6 + foamN1 * 4.2);
        float shoreBand = (1.0 - smoothstep(0.02, 0.52, depth)) * smoothstep(0.24, 0.66, foamMix + 0.16);
        float surfLine = (1.0 - smoothstep(0.18, 1.42, depth)) * smoothstep(0.62, 0.94, waveLap) * foamMix * 0.72;
        float chopFoam = smoothstep(0.76, 0.94, hC * 0.5 + 0.5) * smoothstep(0.60, 0.84, foamMix) * 0.14 * (1.0 - smoothstep(40.0, 190.0, dist));
        float foam = clamp(shoreBand + surfLine + chopFoam, 0.0, 0.90);
        vec3 foamColor = vec3(0.93, 0.96, 0.98);
        col = mix(col, foamColor, foam);

        // Seamless exponential + horizon atmospheric fog so the ocean never shows a polygonal edge
        float fogAmt = 1.0 - exp(-pow(dist * 0.0029, 1.35));
        float horizonFade = smoothstep(260.0, 820.0, dist);
        col = mix(col, uFogColor, clamp(max(fogAmt, horizonFade), 0.0, 1.0));
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  })
  const seaMesh = new T.Mesh(seaGeo, seaMat)
  seaMesh.position.set(85, SEA_LEVEL, -5)
  seaMesh.receiveShadow = false
  scene.add(seaMesh)
  disposables.push(seaGeo, seaMat)

  // --- 4. Sculpted Distant Mediterranean Coastal Headlands & Layered Mountain Range ---
  const ringSegs = 144
  const radialRings = 10
  const hp: number[] = []
  const hn: number[] = []
  const hc: number[] = []
  const hi: number[] = []
  const centerX = 85
  const centerZ = -5
  const innerR = 235
  const outerR = 485

  const cMountBase = new T.Color(0x457d6c)
  const cMountRock = new T.Color(0x9a9586)
  const cMountSun = new T.Color(0xcab698)

  for (let r = 0; r <= radialRings; r++) {
    const rt = r / radialRings
    const rad = innerR + rt * (outerR - innerR)
    // Two distinct ridged mountain tiers (near rocky headland + higher misty background peaks)
    const ridge1 = Math.exp(-Math.pow((rt - 0.30) / 0.18, 2)) * 0.72
    const ridge2 = Math.exp(-Math.pow((rt - 0.66) / 0.22, 2)) * 1.15
    const ridgeProfile = Math.max(ridge1, ridge2)
    for (let i = 0; i <= ringSegs; i++) {
      const a = (i / ringSegs) * Math.PI * 2
      // Open sunlit sea bay to the southwest while framing north/east/south with jagged Riviera headlands
      const bayOpening = 1 - 0.86 * Math.exp(-Math.pow(((a - 4.35 + Math.PI * 3) % (Math.PI * 2)) - Math.PI, 2) / 0.36)
      const x = centerX + Math.sin(a) * rad
      const z = centerZ + Math.cos(a) * rad
      const m1 = fbm2(Math.sin(a) * 4.2 + 4.1, Math.cos(a) * 4.2 - 2.3)
      const m2 = fbm2(x * 0.014 + 2.7, z * 0.014 + 8.1)
      // Ridged noise for crisp Alpine-Mediterranean peaks instead of rounded mounds
      const peakCrag = 1 - Math.abs(m2 * 2 - 1)
      const rawH = -5.5 + (20 + m1 * 38 + peakCrag * 32) * ridgeProfile * bayOpening
      const y = rt === 0 || rt === 1 ? -7.0 : rawH
      hp.push(x, y, z)
      hn.push(0, 1, 0)
      const hFac = clamp01((y + 2) / 62)
      const sunFace = clamp01(Math.sin(a) * -0.45 + Math.cos(a) * 0.55 + 0.5)
      const mc = cMountBase.clone().lerp(cMountRock, smoothstep(0.22, 0.68, hFac)).lerp(cMountSun, sunFace * 0.42 * hFac)
      hc.push(mc.r, mc.g, mc.b)
    }
  }
  const stride = ringSegs + 1
  for (let r = 0; r < radialRings; r++) {
    for (let i = 0; i < ringSegs; i++) {
      const a = r * stride + i
      const b = a + 1
      const c = a + stride
      const d = c + 1
      hi.push(a, c, b, b, c, d)
    }
  }
  const headGeo = new T.BufferGeometry()
  headGeo.setAttribute('position', new T.Float32BufferAttribute(hp, 3))
  headGeo.setAttribute('normal', new T.Float32BufferAttribute(hn, 3))
  headGeo.setAttribute('color', new T.Float32BufferAttribute(hc, 3))
  headGeo.setIndex(hi)
  headGeo.computeVertexNormals()
  const headMat = new T.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.94,
    metalness: 0.0,
  })
  const headMesh = new T.Mesh(headGeo, headMat)
  scene.add(headMesh)
  disposables.push(headGeo, headMat)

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
