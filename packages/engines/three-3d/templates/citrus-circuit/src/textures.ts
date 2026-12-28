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
      const i = (y * w + x) * 4
      out[i] = clampByte(-dx * invLen * 0.5 + 0.5)
      out[i + 1] = clampByte(-dy * invLen * 0.5 + 0.5)
      out[i + 2] = clampByte(invLen * 0.5 + 0.5)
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
      // Clean stylized-realistic PBR albedo bounds (luminous highlights without harsh 1.0 clipping or muddy shadows)
      albedo[i] = clampByte(clamp01(r) * 0.90 + 0.03)
      albedo[i + 1] = clampByte(clamp01(g) * 0.90 + 0.03)
      albedo[i + 2] = clampByte(clamp01(b) * 0.90 + 0.03)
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

  // 1. Stylized-realistic sunlit coastal racing tarmac: cohesive slate-charcoal base, tactile fine mineral aggregate
  //    (refined sweet spot: rich micro-texture with zero noisy salt-and-pepper static!), worn racing grooves & subtle curb dust.
  const asphalt = buildPbrSet(512, 512, 0.72, aniso, (u, v, x, y) => {
    const macro = tileNoise(u, v, 3, 6, 11) * 0.65 + tileNoise(u, v, 6, 12, 19) * 0.35
    const med = tileNoise(u, v, 16, 32, 29) * 0.65 + tileNoise(u, v, 32, 64, 41) * 0.35
    const grit = tileNoise(u, v, 96, 192, 53)
    const micro = hash2(x, y, 71)
    const laneL = Math.exp(-Math.pow((u - 0.27) / 0.125, 2))
    const laneR = Math.exp(-Math.pow((u - 0.73) / 0.125, 2))
    const wear = clamp01(laneL + laneR)
    const edgeDist = Math.min(u, 1 - u)
    const shoulderDust = (1 - smoothstep(0.01, 0.085, edgeDist)) * (0.45 + 0.55 * med)
    // Tactile slate-blue coastal tarmac: clean contrast for bright karts while showing genuine fine aggregate grain
    let base = 0.295 + (macro - 0.5) * 0.040 + (med - 0.5) * 0.032 + (grit - 0.5) * 0.044 + (micro - 0.5) * 0.030
    base -= wear * 0.032
    const r = base * 0.96 + shoulderDust * 0.16
    const g = base * 0.98 + shoulderDust * 0.14
    const b = base * 1.07 + shoulderDust * 0.08
    const roughness = 0.78 - wear * 0.16 + (grit - 0.5) * 0.10 + shoulderDust * 0.10
    const height = grit * 0.52 + micro * 0.22 + med * 0.18 + macro * 0.08
    return [r, g, b, clamp01(roughness), height]
  })

  // 2. Clean sunlit racing curbstone: crisp block joints & gentle restrained wear (no muddy dark grime!).
  const curb = buildPbrSet(256, 256, 1.4, aniso, (u, v, x, y) => {
    const macro = tileNoise(u, v, 4, 4, 107)
    const grain = tileNoise(u, v, 24, 24, 131)
    const micro = hash2(x, y, 149)
    const blockV = (v * 4) % 1
    const joint = 1 - smoothstep(0.0, 0.038, Math.min(blockV, 1 - blockV))
    const scuff = (1 - smoothstep(0.06, 0.42, u)) * smoothstep(0.62, 0.88, tileNoise(u, v, 6, 12, 163))
    let tone = 0.96 + (macro - 0.5) * 0.04 + (grain - 0.5) * 0.04 + (micro - 0.5) * 0.02
    tone -= joint * 0.12 + scuff * 0.09
    const r = tone
    const g = tone * 0.992
    const b = tone * 0.975
    const roughness = 0.64 + (grain - 0.5) * 0.10 + joint * 0.14 - scuff * 0.10
    const height = 0.65 + grain * 0.22 + macro * 0.13 - joint * 0.38
    return [r, g, b, clamp01(roughness), height]
  })

  // 3. Sunlit Mediterranean cream-limestone ashlar masonry (larger courses, warm soft sandy mortar — ZERO harsh black grout!).
  const masonry = buildPbrSet(256, 256, 1.85, aniso, (u, v) => {
    const rows = 5
    const cols = 3
    const fy = v * rows
    const row = Math.floor(fy)
    const rowFrac = fy - row
    const stagger = (row % 2) * 0.5 + (hash2(row, 1, 211) - 0.5) * 0.10
    const fx = ((u * cols + stagger) % cols + cols) % cols
    const col = Math.floor(fx)
    const colFrac = fx - col
    const stoneId = hash2(col, row, 223)
    const stoneWarm = hash2(col + 17, row + 31, 229)
    const grain = fbmTile(u, v, 16, 16, 2, 241)
    const macro = tileNoise(u, v, 3, 3, 251)
    const jitter = (grain - 0.5) * 0.015
    const mortarV = 1 - smoothstep(0.022, 0.056, Math.min(rowFrac, 1 - rowFrac) + jitter)
    const mortarH = 1 - smoothstep(0.016, 0.044, Math.min(colFrac, 1 - colFrac) + jitter)
    const mortar = Math.max(mortarV, mortarH)
    // Bright sunlit Amalfi cream-travertine stones with gentle warm ochre/ivory shifts
    let r = 0.91 + (stoneId - 0.5) * 0.07 + (stoneWarm - 0.5) * 0.04 + (macro - 0.5) * 0.04 + (grain - 0.5) * 0.03
    let g = 0.87 + (stoneId - 0.5) * 0.06 + (stoneWarm - 0.5) * 0.02 + (macro - 0.5) * 0.035 + (grain - 0.5) * 0.028
    let b = 0.78 + (stoneId - 0.5) * 0.05 - (stoneWarm - 0.5) * 0.03 + (macro - 0.5) * 0.03 + (grain - 0.5) * 0.025
    // Soft sunlit sandy-cream mortar (subtle shadow relief, never dark black grid lines!)
    r = r * (1 - mortar * 0.65) + 0.72 * (mortar * 0.65)
    g = g * (1 - mortar * 0.65) + 0.67 * (mortar * 0.65)
    b = b * (1 - mortar * 0.65) + 0.59 * (mortar * 0.65)
    const roughness = 0.74 + (grain - 0.5) * 0.14 + (stoneId - 0.5) * 0.08 + mortar * 0.14
    const bevel =
      smoothstep(0.03, 0.12, Math.min(rowFrac, 1 - rowFrac)) * smoothstep(0.025, 0.09, Math.min(colFrac, 1 - colFrac))
    const height = (0.45 + bevel * 0.40 + stoneId * 0.07 + grain * 0.08) * (1 - mortar * 0.48)
    return [r, g, b, clamp01(roughness), height]
  })

  // 4. Clean sunlit Mediterranean lime plaster / stucco (tactile warm plaster grain, ZERO moldy grey blotches!).
  const stucco = buildPbrSet(256, 256, 1.45, aniso, (u, v, x, y) => {
    const macro = tileNoise(u, v, 3, 3, 307)
    const trowel = fbmTile(u, v, 8, 10, 2, 313)
    const sand = tileNoise(u, v, 40, 40, 331)
    const fine = hash2(x, y, 353)
    const base = 0.95 + (macro - 0.5) * 0.060 + (trowel - 0.5) * 0.052 + (sand - 0.5) * 0.042 + (fine - 0.5) * 0.024
    const warm = (macro - 0.5) * 0.026
    const r = base + warm
    const g = base + warm * 0.5
    const b = base - warm * 0.45
    const roughness = 0.78 + (trowel - 0.5) * 0.14 + (sand - 0.5) * 0.10
    const height = trowel * 0.52 + sand * 0.33 + macro * 0.15
    return [r, g, b, clamp01(roughness), height]
  })

  // 5. Mediterranean barrel terracotta roof tiles (rich kiln warmth + crisp curved flute relief).
  const terracotta = buildPbrSet(256, 256, 3.2, aniso, (u, v) => {
    const cols = 14
    const rows = 9
    const fx = u * cols
    const fy = v * rows
    const col = Math.floor(fx)
    const row = Math.floor(fy)
    const cx = fx - col
    const cy = fy - row
    const arch = Math.sin(cx * Math.PI)
    const valley = 1 - smoothstep(0.05, 0.18, Math.min(cx, 1 - cx))
    const lipShadow = 1 - smoothstep(0.0, 0.13, cy)
    const tileRand = hash2(col, row, 401)
    const tileWarm = hash2(col + 23, row + 11, 419)
    const dust = tileNoise(u, v, 14, 14, 431)
    const shade = 0.86 + arch * 0.16 - valley * 0.20 - lipShadow * 0.18 + (tileRand - 0.5) * 0.12 + (dust - 0.5) * 0.05
    const r = shade * (1.03 + (tileWarm - 0.5) * 0.06)
    const g = shade * (0.98 + (tileWarm - 0.5) * 0.04)
    const b = shade * (0.94 - (tileWarm - 0.5) * 0.05)
    const roughness = 0.70 + (dust - 0.5) * 0.14 + valley * 0.12 - arch * 0.08
    const height = arch * 0.62 + cy * 0.25 + dust * 0.13 - valley * 0.26
    return [r, g, b, clamp01(roughness), height]
  })

  // 6. Sunlit Mediterranean meadow/limestone ground detail (vibrant painterly grass tuft texture, zero muddy noise).
  const terrain = buildPbrSet(256, 256, 1.45, aniso, (u, v, x, y) => {
    const macro = tileNoise(u, v, 4, 4, 503)
    const tuft = fbmTile(u, v, 18, 18, 2, 521)
    const blade = tileNoise(u, v, 48, 48, 541)
    const fine = hash2(x, y, 557)
    const vBase = 0.92 + (macro - 0.5) * 0.09 + (tuft - 0.5) * 0.10 + (blade - 0.5) * 0.06 + (fine - 0.5) * 0.025
    const warm = (macro - 0.5) * 0.05
    const r = vBase + warm
    const g = vBase + (tuft - 0.5) * 0.05
    const b = vBase - warm * 0.65
    const roughness = 0.84 + (tuft - 0.5) * 0.12 + (blade - 0.5) * 0.06
    const height = macro * 0.30 + tuft * 0.45 + blade * 0.25
    return [r, g, b, clamp01(roughness), height]
  })

  // 7. Sun-warmed coastal timber planks (market stands, crates, jetty, windmill sails).
  const wood = buildPbrSet(256, 256, 1.8, aniso, (u, v) => {
    const planks = 6
    const fy = v * planks
    const row = Math.floor(fy)
    const rowFrac = fy - row
    const plankShift = hash2(row, 5, 601)
    const seam = 1 - smoothstep(0.0, 0.048, Math.min(rowFrac, 1 - rowFrac))
    const grain = fbmTile(u, v, 4, 32, 2, 613)
    const rings = Math.sin((v * 26 + grain * 4.0 + plankShift * 6) * Math.PI) * 0.5 + 0.5
    const tone = 0.90 + (plankShift - 0.5) * 0.10 + (rings - 0.5) * 0.08 + (grain - 0.5) * 0.06 - seam * 0.22
    const r = tone * 1.03
    const g = tone * 0.98
    const b = tone * 0.90
    const roughness = 0.72 + (grain - 0.5) * 0.14 + seam * 0.16 - (rings - 0.5) * 0.06
    const height = (0.58 + rings * 0.22 + grain * 0.20) * (1 - seam * 0.55)
    return [r, g, b, clamp01(roughness), height]
  })

  // 8. Crisp painterly Mediterranean leaf-tuft texture (warm sunlit foliage highlights + cool emerald leaf cavities).
  const foliage = buildPbrSet(256, 256, 2.1, aniso, (u, v, x, y) => {
    const macro = tileNoise(u, v, 5, 5, 701)
    const leaves = fbmTile(u, v, 18, 18, 3, 719)
    const cluster = tileNoise(u, v, 36, 36, 733)
    const fine = hash2(x, y, 751)
    const leafLit = smoothstep(0.28, 0.76, leaves)
    const base = 0.74 + leafLit * 0.30 + (macro - 0.5) * 0.10 + (cluster - 0.5) * 0.08 + (fine - 0.5) * 0.03
    const r = base * (0.94 + leafLit * 0.11)
    const g = base * (1.04 + (macro - 0.5) * 0.05)
    const b = base * (0.84 - leafLit * 0.06)
    const roughness = 0.86 - leafLit * 0.14 + (cluster - 0.5) * 0.06
    const height = leafLit * 0.58 + cluster * 0.24 + macro * 0.18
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

// Gentle world-space tonal & roughness breakup to defeat repetition without adding muddy grime.
export function applyWorldBreakup(
  mat: T.MeshStandardMaterial,
  opts: {
    scale?: number
    colorStrength?: number
    roughStrength?: number
    sunHighlightWarmth?: number
  } = {},
): T.MeshStandardMaterial {
  const scale = opts.scale ?? 0.045
  const colorStrength = opts.colorStrength ?? 0.06
  const roughStrength = opts.roughStrength ?? 0.08
  const sunWarm = opts.sunHighlightWarmth ?? 0.03
  mat.customProgramCacheKey = () => `citrus-world-breakup-v2-${scale}-${colorStrength}-${roughStrength}-${sunWarm}`
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vCitrusWorldPos;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 cwPos = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          cwPos = instanceMatrix * cwPos;
        #endif
        cwPos = modelMatrix * cwPos;
        vCitrusWorldPos = cwPos.xyz;`,
      )
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vCitrusWorldPos;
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
        vec2 cwp = vCitrusWorldPos.xz * ${scale.toFixed(4)} + vec2(vCitrusWorldPos.y * 0.04, -vCitrusWorldPos.y * 0.03);
        float cMacro1 = citrusNoise(cwp);
        float cMacro2 = citrusNoise(cwp * 2.53 + vec2(13.7, 7.3));
        float cMacro = cMacro1 * 0.65 + cMacro2 * 0.35;
        float cTone = 1.0 + (cMacro - 0.5) * ${(colorStrength * 2).toFixed(4)};
        vec3 cTint = mix(vec3(0.97, 0.99, 1.03), vec3(1.03, 1.01, 0.96), cMacro2);
        diffuseColor.rgb *= cTone * mix(vec3(1.0), cTint, ${(sunWarm * 5).toFixed(3)});`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        float cRoughVar = (citrusNoise(vCitrusWorldPos.xz * ${scale.toFixed(4)}) - 0.5) * ${(roughStrength * 2).toFixed(4)};
        roughnessFactor = clamp(roughnessFactor + cRoughVar, 0.22, 0.96);`,
      )
  }
  return mat
}
