import * as T from 'three'

export interface PbrTextureSet {
  map: T.DataTexture
  normalMap: T.DataTexture
  roughnessMap: T.DataTexture
}

export interface CitrusTextures {
  asphalt: PbrTextureSet
  curb: PbrTextureSet
  masonry: PbrTextureSet
  stucco: PbrTextureSet
  terracotta: PbrTextureSet
  terrain: PbrTextureSet
  wood: PbrTextureSet
  foliage: PbrTextureSet
  dispose(): void
}

// Fast deterministic integer hash for seamless periodic value noise.
function hash2(x: number, y: number, seed: number): number {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)
  n = (n ^ (n >>> 13)) | 0
  n = Math.imul(n, 1274126177)
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295
}

function tileNoise(u: number, v: number, periodX: number, periodY: number, seed: number): number {
  const fx = u * periodX
  const fy = v * periodY
  const x0 = Math.floor(fx)
  const y0 = Math.floor(fy)
  const tx = fx - x0
  const ty = fy - y0
  const sx = tx * tx * (3 - 2 * tx)
  const sy = ty * ty * (3 - 2 * ty)
  const ix0 = ((x0 % periodX) + periodX) % periodX
  const iy0 = ((y0 % periodY) + periodY) % periodY
  const ix1 = (ix0 + 1) % periodX
  const iy1 = (iy0 + 1) % periodY
  const a = hash2(ix0, iy0, seed)
  const b = hash2(ix1, iy0, seed)
  const c = hash2(ix0, iy1, seed)
  const d = hash2(ix1, iy1, seed)
  return (a + (b - a) * sx) * (1 - sy) + (c + (d - c) * sx) * sy
}

function fbmTile(u: number, v: number, baseX: number, baseY: number, octaves: number, seed: number): number {
  let sum = 0
  let amp = 0.5
  let norm = 0
  let px = baseX
  let py = baseY
  for (let o = 0; o < octaves; o++) {
    sum += amp * tileNoise(u, v, px, py, seed + o * 97)
    norm += amp
    amp *= 0.5
    px *= 2
    py *= 2
  }
  return sum / norm
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function clampByte(v: number): number {
  const n = Math.round(v * 255)
  return n < 0 ? 0 : n > 255 ? 255 : n
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0))
  return t * t * (3 - 2 * t)
}

function makeDataTexture(
  data: Uint8Array,
  width: number,
  height: number,
  srgb: boolean,
  anisotropy: number,
): T.DataTexture {
  const tex = new T.DataTexture(data, width, height, T.RGBAFormat)
  tex.wrapS = T.RepeatWrapping
  tex.wrapT = T.RepeatWrapping
  tex.colorSpace = srgb ? T.SRGBColorSpace : T.NoColorSpace
  tex.generateMipmaps = true
  tex.minFilter = T.LinearMipmapLinearFilter
  tex.magFilter = T.LinearFilter
  tex.anisotropy = anisotropy
  tex.needsUpdate = true
  return tex
}

function heightToNormal(height: Float32Array, w: number, h: number, strength: number): Uint8Array {
  const out = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    const ym = (y - 1 + h) % h
    const yp = (y + 1) % h
    for (let x = 0; x < w; x++) {
      const xm = (x - 1 + w) % w
      const xp = (x + 1) % w
      const dx = (height[y * w + xp] - height[y * w + xm]) * strength
      const dy = (height[yp * w + x] - height[ym * w + x]) * strength
      const invLen = 1 / Math.hypot(dx, dy, 1)
      const nx = -dx * invLen
      const ny = -dy * invLen
      const nz = invLen
      const i = (y * w + x) * 4
      out[i] = clampByte(nx * 0.5 + 0.5)
      out[i + 1] = clampByte(ny * 0.5 + 0.5)
      out[i + 2] = clampByte(nz * 0.5 + 0.5)
      out[i + 3] = 255
    }
  }
  return out
}

function buildPbrSet(
  w: number,
  h: number,
  normalStrength: number,
  anisotropy: number,
  sample: (u: number, v: number, x: number, y: number) => [number, number, number, number, number],
): PbrTextureSet {
  const albedo = new Uint8Array(w * h * 4)
  const rough = new Uint8Array(w * h * 4)
  const height = new Float32Array(w * h)
  for (let y = 0; y < h; y++) {
    const v = y / h
    for (let x = 0; x < w; x++) {
      const u = x / w
      const [r, g, b, rg, ht] = sample(u, v, x, y)
      const i = (y * w + x) * 4
      // Enforce realistic albedo floor/ceiling (no pure black < 0.02 or pure white > 0.88).
      albedo[i] = clampByte(clamp01(r) * 0.86 + 0.025)
      albedo[i + 1] = clampByte(clamp01(g) * 0.86 + 0.025)
      albedo[i + 2] = clampByte(clamp01(b) * 0.86 + 0.025)
      albedo[i + 3] = 255
      const rv = clampByte(clamp01(rg))
      rough[i] = rv
      rough[i + 1] = rv
      rough[i + 2] = rv
      rough[i + 3] = 255
      height[y * w + x] = ht
    }
  }
  const normal = heightToNormal(height, w, h, normalStrength)
  return {
    map: makeDataTexture(albedo, w, h, true, anisotropy),
    normalMap: makeDataTexture(normal, w, h, false, anisotropy),
    roughnessMap: makeDataTexture(rough, w, h, false, anisotropy),
  }
}

export function createCitrusTextures(maxAnisotropy: number): CitrusTextures {
  const aniso = Math.max(1, Math.min(8, maxAnisotropy || 4))

  // 1. Coastal racing asphalt: fine-grained dry sun-baked granite tarmac, subtle worn rubber tracks,
  //    micro-cracks & warm sandy curb dust (dry realistic roughness 0.64-0.90, subtle crisp aggregate normal).
  const asphalt = buildPbrSet(512, 512, 0.95, aniso, (u, v, x, y) => {
    const macro = tileNoise(u, v, 3, 6, 11) * 0.65 + tileNoise(u, v, 7, 14, 19) * 0.35
    const med = tileNoise(u, v, 18, 36, 29) * 0.6 + tileNoise(u, v, 38, 76, 41) * 0.4
    const grit = tileNoise(u, v, 96, 192, 53)
    const sparkle = hash2(x, y, 71)
    const fine2 = hash2(x >> 1, y >> 1, 79)
    // Subtle worn wheel-track lanes around u=0.27 and u=0.73
    const laneL = Math.exp(-Math.pow((u - 0.27) / 0.12, 2))
    const laneR = Math.exp(-Math.pow((u - 0.73) / 0.12, 2))
    const wear = clamp01(laneL + laneR)
    // Dusty warm-coastal sand drift accumulating right along both curb shoulders
    const edgeDist = Math.min(u, 1 - u)
    const shoulderDust = (1 - smoothstep(0.01, 0.115, edgeDist)) * (0.5 + 0.5 * med)
    // Hairline tar-sealed seam near center
    const crackWave = 0.5 + 0.014 * Math.sin(v * Math.PI * 4) + (macro - 0.5) * 0.025
    const crack = Math.exp(-Math.pow((u - crackWave) / 0.0034, 2)) * smoothstep(0.45, 0.70, tileNoise(u, v, 4, 8, 91))
    // Crisp dry Mediterranean granite-slate tarmac (fine mineral salt-and-pepper grain)
    let base = 0.355 + (macro - 0.5) * 0.045 + (med - 0.5) * 0.035 + (grit - 0.5) * 0.065 + (fine2 - 0.5) * 0.045
    if (sparkle > 0.84) base += 0.065
    else if (sparkle < 0.16) base -= 0.055
    base -= wear * 0.036
    base -= crack * 0.12
    const r = base * 1.00 + shoulderDust * 0.24
    const g = base * 0.99 + shoulderDust * 0.20
    const b = base * 1.02 + shoulderDust * 0.11
    // Authentic dry sun-baked asphalt roughness: 0.64 in rubber-polished lanes, 0.78-0.88 raw aggregate, 0.92 dusty shoulder
    let roughness = 0.82 - wear * 0.16 + (grit - 0.5) * 0.12 + shoulderDust * 0.12 - crack * 0.18
    if (sparkle > 0.91) roughness -= 0.10
    const height = grit * 0.52 + fine2 * 0.26 + med * 0.14 + macro * 0.08 - crack * 0.35 + (sparkle > 0.86 ? 0.16 : 0)
    return [r, g, b, clamp01(roughness), height]
  })

  // 2. Weathered concrete racing curb: block joints, aggregate pores, rubber scuffs & grit.
  const curb = buildPbrSet(256, 256, 2.5, aniso, (u, v) => {
    const macro = fbmTile(u, v, 4, 4, 3, 107)
    const pores = fbmTile(u, v, 24, 24, 3, 131)
    const micro = hash2(Math.floor(u * 256), Math.floor(v * 256), 149)
    // Expansion joint every quarter tile along v
    const blockV = (v * 4) % 1
    const joint = 1 - smoothstep(0.0, 0.045, Math.min(blockV, 1 - blockV))
    // Tire rub marks along the inner traffic face (u < 0.45)
    const scuff = (1 - smoothstep(0.08, 0.55, u)) * smoothstep(0.55, 0.82, fbmTile(u, v, 6, 12, 2, 163))
    // Subtle chipped paint near bevel edge (u near 0.18)
    const chip = Math.exp(-Math.pow((u - 0.18) / 0.06, 2)) * smoothstep(0.62, 0.78, pores)
    let tone = 0.91 + (macro - 0.5) * 0.09 + (pores - 0.5) * 0.08 + (micro - 0.5) * 0.05
    tone -= joint * 0.28 + scuff * 0.22 + chip * 0.12
    const r = tone * 1.0
    const g = tone * 0.985
    const b = tone * 0.96
    const roughness = 0.68 + (pores - 0.5) * 0.18 + joint * 0.22 - scuff * 0.14
    const height = 0.6 + pores * 0.3 + macro * 0.1 - joint * 0.55 - chip * 0.22
    return [r, g, b, clamp01(roughness), height]
  })

  // 3. Mediterranean dressed limestone ashlar masonry (seawalls, foundations, terraces, piers).
  const masonry = buildPbrSet(256, 256, 3.4, aniso, (u, v) => {
    const rows = 8
    const cols = 4
    const fy = v * rows
    const row = Math.floor(fy)
    const rowFrac = fy - row
    const stagger = (row % 2) * 0.5 + (hash2(row, 1, 211) - 0.5) * 0.12
    const fx = ((u * cols + stagger) % cols + cols) % cols
    const col = Math.floor(fx)
    const colFrac = fx - col
    const stoneId = hash2(col, row, 223)
    const stoneTint = hash2(col + 17, row + 31, 229)
    const stoneGrain = fbmTile(u, v, 24, 24, 3, 241)
    const macroWear = fbmTile(u, v, 4, 4, 3, 251)
    const jitter = (stoneGrain - 0.5) * 0.025
    const mortarV = 1 - smoothstep(0.028, 0.072, Math.min(rowFrac, 1 - rowFrac) + jitter)
    const mortarH = 1 - smoothstep(0.018, 0.052, Math.min(colFrac, 1 - colFrac) + jitter)
    const mortar = Math.max(mortarV, mortarH)
    // Warm Riviera sandstone/limestone per-block color variation (cream, travertine, warm ochre, pale grey)
    let r = 0.77 + (stoneId - 0.5) * 0.14 + (stoneTint - 0.5) * 0.07 + (macroWear - 0.5) * 0.08 + (stoneGrain - 0.5) * 0.06
    let g = 0.71 + (stoneId - 0.5) * 0.12 + (stoneTint - 0.5) * 0.04 + (macroWear - 0.5) * 0.07 + (stoneGrain - 0.5) * 0.055
    let b = 0.60 + (stoneId - 0.5) * 0.11 - (stoneTint - 0.5) * 0.05 + (macroWear - 0.5) * 0.06 + (stoneGrain - 0.5) * 0.05
    // Recessed darker sandy mortar
    r = r * (1 - mortar) + 0.45 * mortar
    g = g * (1 - mortar) + 0.42 * mortar
    b = b * (1 - mortar) + 0.37 * mortar
    const roughness = 0.70 + (stoneGrain - 0.5) * 0.22 + (stoneId - 0.5) * 0.12 + mortar * 0.2
    const bevel = smoothstep(0.04, 0.14, Math.min(rowFrac, 1 - rowFrac)) * smoothstep(0.03, 0.11, Math.min(colFrac, 1 - colFrac))
    const height = (0.35 + bevel * 0.45 + stoneId * 0.12 + stoneGrain * 0.18) * (1 - mortar * 0.75)
    return [r, g, b, clamp01(roughness), height]
  })

  // 4. Sun-baked Mediterranean lime plaster / stucco (villas, windmills, lighthouse).
  //    Neutral warm base so vertex colors tint each house naturally without washing out detail!
  const stucco = buildPbrSet(256, 256, 2.1, aniso, (u, v) => {
    const macro = fbmTile(u, v, 3, 3, 3, 307)
    const trowel = fbmTile(u, v, 10, 12, 3, 313)
    const sand = fbmTile(u, v, 48, 48, 2, 331)
    const streak = fbmTile(u, v, 12, 3, 2, 347) // subtle vertical rainwater patina streaks
    const fine = hash2(Math.floor(u * 256), Math.floor(v * 256), 353)
    const base = 0.90 + (macro - 0.5) * 0.11 + (trowel - 0.5) * 0.07 + (sand - 0.5) * 0.065 + (fine - 0.5) * 0.035 - (streak - 0.5) * 0.045
    const warm = (macro - 0.5) * 0.035
    const r = base + warm
    const g = base + warm * 0.45
    const b = base - warm * 0.7
    const roughness = 0.76 + (trowel - 0.5) * 0.18 + (sand - 0.5) * 0.12 - (macro - 0.5) * 0.1
    const height = trowel * 0.5 + sand * 0.35 + macro * 0.15
    return [r, g, b, clamp01(roughness), height]
  })

  // 5. Mediterranean barrel terracotta roof tiles (strong curved flute relief + per-tile kiln variation).
  const terracotta = buildPbrSet(256, 256, 4.2, aniso, (u, v) => {
    const cols = 16
    const rows = 10
    const fx = u * cols
    const fy = v * rows
    const col = Math.floor(fx)
    const row = Math.floor(fy)
    const cx = fx - col
    const cy = fy - row
    // Curved Spanish barrel profile along u, stepped overlapping lip along v
    const arch = Math.sin(cx * Math.PI)
    const valley = 1 - smoothstep(0.05, 0.18, Math.min(cx, 1 - cx))
    const lipShadow = 1 - smoothstep(0.0, 0.14, cy)
    const tileRand = hash2(col, row, 401)
    const tileWarm = hash2(col + 23, row + 11, 419)
    const dust = fbmTile(u, v, 16, 16, 3, 431)
    const moss = smoothstep(0.66, 0.84, fbmTile(u, v, 6, 6, 3, 443)) * valley
    // Neutral-warm terracotta luminance modulated by vertex roof color (supports rust, ochre, teal-glazed variants)
    let shade = 0.80 + arch * 0.18 - valley * 0.26 - lipShadow * 0.24 + (tileRand - 0.5) * 0.16 + (dust - 0.5) * 0.09
    let r = shade * (1.02 + (tileWarm - 0.5) * 0.08) - moss * 0.14
    let g = shade * (0.98 + (tileWarm - 0.5) * 0.05) + moss * 0.05
    let b = shade * (0.94 - (tileWarm - 0.5) * 0.06) - moss * 0.12
    const roughness = 0.72 + (dust - 0.5) * 0.20 + valley * 0.16 - arch * 0.08
    const height = arch * 0.62 + cy * 0.25 + dust * 0.13 - valley * 0.3
    return [r, g, b, clamp01(roughness), height]
  })

  // 6. Multi-scale Mediterranean terrain detail (organic turf/earth/limestone grit for world-blended ground).
  const terrain = buildPbrSet(256, 256, 2.6, aniso, (u, v) => {
    const macro = fbmTile(u, v, 4, 4, 3, 503)
    const tuft = fbmTile(u, v, 20, 20, 3, 521)
    const pebble = fbmTile(u, v, 56, 56, 2, 541)
    const fine = hash2(Math.floor(u * 256), Math.floor(v * 256), 557)
    const vBase = 0.86 + (macro - 0.5) * 0.16 + (tuft - 0.5) * 0.14 + (pebble - 0.5) * 0.10 + (fine - 0.5) * 0.05
    const warmShift = (macro - 0.5) * 0.08
    const r = vBase + warmShift
    const g = vBase + (tuft - 0.5) * 0.06
    const b = vBase - warmShift * 0.9
    const roughness = 0.82 + (tuft - 0.5) * 0.16 + (pebble - 0.5) * 0.10 - (macro - 0.5) * 0.06
    const height = macro * 0.35 + tuft * 0.40 + pebble * 0.25
    return [r, g, b, clamp01(roughness), height]
  })

  // 7. Weathered coastal timber planks (market stands, crates, railings, boat decks, windmill frames).
  const wood = buildPbrSet(256, 256, 2.4, aniso, (u, v) => {
    const planks = 6
    const fy = v * planks
    const row = Math.floor(fy)
    const rowFrac = fy - row
    const plankShift = hash2(row, 5, 601)
    const seam = 1 - smoothstep(0.0, 0.055, Math.min(rowFrac, 1 - rowFrac))
    const grain = fbmTile(u, v, 4, 36, 3, 613)
    const rings = Math.sin((v * 28 + grain * 4.5 + plankShift * 6) * Math.PI) * 0.5 + 0.5
    const wear = fbmTile(u, v, 8, 8, 2, 631)
    let tone = 0.84 + (plankShift - 0.5) * 0.15 + (rings - 0.5) * 0.11 + (grain - 0.5) * 0.08 + (wear - 0.5) * 0.06 - seam * 0.35
    const r = tone * 1.03
    const g = tone * 0.98
    const b = tone * 0.91
    const roughness = 0.72 + (grain - 0.5) * 0.20 + seam * 0.22 - (rings - 0.5) * 0.08
    const height = (0.55 + rings * 0.22 + grain * 0.23) * (1 - seam * 0.65)
    return [r, g, b, clamp01(roughness), height]
  })

  // 8. Layered citrus & cypress leaf-cluster texture (organic overlapping leaf dapple, soft matte-waxy finish).
  const foliage = buildPbrSet(256, 256, 2.2, aniso, (u, v, x, y) => {
    const macro = fbmTile(u, v, 5, 5, 2, 701)
    const leaves = fbmTile(u, v, 22, 22, 3, 719)
    const vein = tileNoise(u, v, 48, 48, 733)
    const fine = hash2(x, y, 751)
    // Rich dappled overlapping leaf depth without shiny plastic facets
    const dapple = smoothstep(0.24, 0.78, leaves)
    const base = 0.68 + dapple * 0.34 + (macro - 0.5) * 0.16 + (vein - 0.5) * 0.10 + (fine - 0.5) * 0.06
    const r = base * (0.95 + dapple * 0.08)
    const g = base * (1.04 + (macro - 0.5) * 0.06)
    const b = base * (0.84 - dapple * 0.05)
    // Soft matte-satin Mediterranean leaves (~0.74-0.94 roughness range — eliminates glossy plastic look!)
    const roughness = 0.88 - dapple * 0.14 + (vein - 0.5) * 0.08
    const height = dapple * 0.55 + macro * 0.25 + vein * 0.20
    return [r, g, b, clamp01(roughness), height]
  })

  const sets = [asphalt, curb, masonry, stucco, terracotta, terrain, wood, foliage]
  return {
    asphalt,
    curb,
    masonry,
    stucco,
    terracotta,
    terrain,
    wood,
    foliage,
    dispose() {
      for (const s of sets) {
        s.map.dispose()
        s.normalMap.dispose()
        s.roughnessMap.dispose()
      }
    },
  }
}

// World-space macro weathering breakup injected into MeshStandardMaterial so tiled PBR surfaces
// never show obvious periodic repetition at mid or overview distances (nanolize/real.md).
export function applyWorldBreakup(
  mat: T.MeshStandardMaterial,
  opts: {
    scale?: number
    colorStrength?: number
    roughStrength?: number
    uvWorldScale?: number
    sunHighlightWarmth?: number
  } = {},
): T.MeshStandardMaterial {
  const scale = opts.scale ?? 0.045
  const colorStrength = opts.colorStrength ?? 0.11
  const roughStrength = opts.roughStrength ?? 0.14
  const sunWarm = opts.sunHighlightWarmth ?? 0.05
  mat.customProgramCacheKey = () => `citrus-world-breakup-${scale}-${colorStrength}-${roughStrength}-${sunWarm}`
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vCitrusWorldPos;
        varying vec3 vCitrusWorldNorm;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 cwPos = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          cwPos = instanceMatrix * cwPos;
        #endif
        cwPos = modelMatrix * cwPos;
        vCitrusWorldPos = cwPos.xyz;
        vec3 cwNorm = objectNormal;
        #ifdef USE_INSTANCING
          cwNorm = mat3(instanceMatrix) * cwNorm;
        #endif
        vCitrusWorldNorm = normalize(mat3(modelMatrix) * cwNorm);`,
      )
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vCitrusWorldPos;
        varying vec3 vCitrusWorldNorm;
        float citrusHash(vec2 p){
          p = fract(p * vec2(123.34, 456.21));
          p += dot(p, p + 45.32);
          return fract(p.x * p.y);
        }
        float citrusNoise(vec2 p){
          vec2 i = floor(p);
          vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          float a = citrusHash(i);
          float b = citrusHash(i + vec2(1.0, 0.0));
          float c = citrusHash(i + vec2(0.0, 1.0));
          float d = citrusHash(i + vec2(1.0, 1.0));
          return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        vec2 cwp = vCitrusWorldPos.xz * ${scale.toFixed(4)} + vec2(vCitrusWorldPos.y * 0.06, -vCitrusWorldPos.y * 0.04);
        float cMacro1 = citrusNoise(cwp);
        float cMacro2 = citrusNoise(cwp * 2.71 + vec2(13.7, 7.3));
        float cMacro = cMacro1 * 0.65 + cMacro2 * 0.35;
        float cTone = 1.0 + (cMacro - 0.5) * ${(colorStrength * 2).toFixed(4)};
        vec3 cTint = mix(vec3(0.96, 0.97, 1.03), vec3(1.04, 1.01, 0.94), cMacro2);
        diffuseColor.rgb *= cTone * mix(vec3(1.0), cTint, ${sunWarm.toFixed(3)} * 6.0);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        float cRoughVar = (cMacro1 - 0.5) * ${(roughStrength * 2).toFixed(4)};
        roughnessFactor = clamp(roughnessFactor + cRoughVar, 0.14, 0.98);`,
      )
  }
  return mat
}
