import * as T from 'three'
import { createProgressiveResourceSlot, type ManagedLifecycleResources } from '@pressmake/game-sdk/voxa-play'

export interface PbrTextureSet {
  map: T.DataTexture
  normalMap: T.DataTexture
  roughnessMap: T.DataTexture
}

export interface CitrusTextures {
  asphalt: PbrTextureSet
  curb: PbrTextureSet
  masonry: PbrTextureSet
  dryStone: PbrTextureSet
  karst: T.Texture
  needles: T.Texture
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
      albedo[i] = clampByte(clamp01(r) * 0.92 + 0.02)
      albedo[i + 1] = clampByte(clamp01(g) * 0.92 + 0.02)
      albedo[i + 2] = clampByte(clamp01(b) * 0.92 + 0.02)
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

export async function fetchDetail(name: string, signal: AbortSignal) {
  const response = await fetch('./assets/high-detail/' + name, { signal })
  if (!response.ok) throw new Error(name + ': ' + response.status)
  return response
}

export async function loadTexture(name: string, signal: AbortSignal, flipY = false) {
  const blob = await (await fetchDetail(name, signal)).blob()
  signal.throwIfAborted()
  // WebGL ignores UNPACK_FLIP_Y_WEBGL for ImageBitmaps. Orient at decode time.
  const bitmap = await createImageBitmap(blob, {
    imageOrientation: flipY ? 'flipY' : 'from-image',
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
  })
  if (signal.aborted) {
    bitmap.close()
    signal.throwIfAborted()
  }
  const texture = new T.Texture(bitmap)
  texture.flipY = false
  texture.needsUpdate = true
  texture.addEventListener('dispose', () => bitmap.close())
  return texture
}

export interface CoastMaps {
  karst: T.Texture
  needles: T.Texture
}

// A tile of warm limestone and an alpha-cut pine fan keep the original
// triplanar lighting and foliage silhouettes even on a fully offline grid.
export function fallbackMaps(): CoastMaps {
  const size = 128
  const pixels = new Uint8Array(size * size * 4)
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const v = y / size + 0.04 * tileNoise(x / size, y / size, 4, 5, 3)
    const shade = 145 + 72 * tileNoise(x / size, v, 12, 38, 7) + 36 * hash2(x, y, 9)
    pixels.set([shade, shade * 0.91, shade * 0.81, 255], (y * size + x) * 4)
  }
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d')!
  for (let i = -5; i <= 5; i++) {
    ctx.save()
    ctx.translate(64, 118)
    ctx.rotate(i * 0.18)
    ctx.fillStyle = i % 2 ? '#a4b647' : '#829942'
    ctx.fillRect(-1, -96, 2, 96)
    for (let j = 0; j < 18; j++) {
      ctx.beginPath()
      const side = j % 2 ? 1 : -1
      ctx.ellipse(side * 4, -25 - 4 * j, 2, 13, side * 0.52, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.restore()
  }
  const needles = new T.CanvasTexture(canvas)
  needles.colorSpace = T.SRGBColorSpace
  return { karst: makeDataTexture(pixels, size, size, true, 4), needles }
}

export function bindCoastMaps(scene: T.Scene, maps: CoastMaps, resources: ManagedLifecycleResources) {
  const rock = new T.Uniform(maps.karst)
  const bindings = { karst: new Set<T.MeshStandardMaterial>(), needles: new Set<T.MeshStandardMaterial>() }
  const seen = new Set<T.Material>()
  // Install before the first render. All compiled variants, including those
  // built after a context restore, share one replaceable uniform.
  scene.traverse(node => {
    if (!(node instanceof T.Mesh)) return
    const mat = node.material
    if (!(mat instanceof T.MeshStandardMaterial) || seen.has(mat)) return
    seen.add(mat)
    if (mat.map === maps.needles) bindings.needles.add(mat)
    if (mat.map === maps.karst) bindings.karst.add(mat) // Roadside walls also share the limestone tile.
    const key = mat.customProgramCacheKey()
    if (!key.startsWith('citrus-terrain-karst-') && !key.startsWith('citrus-coastal-limestone-')) return
    const compile = mat.onBeforeCompile
    mat.onBeforeCompile = (shader, renderer) => {
      compile.call(mat, shader, renderer)
      if (shader.uniforms.uKarst) shader.uniforms.uKarst = rock
      if (shader.uniforms.uRockMap) shader.uniforms.uRockMap = rock
    }
  })

  function surface(key: keyof CoastMaps, file: string) {
    let fallback: T.Texture | null = maps[key]
    const releaseFallback = resources.addCleanup(() => {
      fallback?.dispose()
      fallback = null
    })
    const slot = createProgressiveResourceSlot<T.Texture>(resources, {
      swap(texture, previous) {
        if (key === 'karst') rock.value = texture
        for (const mat of bindings[key]) mat.map = texture
        maps[key] = texture
        if (!previous) releaseFallback()
      },
      release: texture => texture.dispose(),
    })
    return {
      setPaused: slot.setPaused,
      load: () => slot.request(async signal => {
        const texture = await loadTexture(file, signal, true)
        texture.colorSpace = T.SRGBColorSpace
        if (key === 'karst') {
          texture.wrapS = texture.wrapT = T.RepeatWrapping
          texture.anisotropy = 4
        }
        return texture
      }),
    }
  }
  return [surface('karst', 'karst.webp'), surface('needles', 'pinea.webp')]
}

export function createCitrusTextures(baked: CoastMaps, maxAnisotropy: number): CitrusTextures {
  const aniso = Math.max(1, Math.min(8, maxAnisotropy || 4))

  // 1. Hero Golden-Hour Coastal Mountain Asphalt (256x256 warm neutral charcoal-slate base ~0.34 sRGB
  //    with isotropic fine aggregate normal — ZERO corduroy/washboard ridges and ZERO denim-blue cast!)
  const asphalt = buildPbrSet(256, 256, 1.05, aniso, (u, v, x, y) => {
    const macro = tileNoise(u, v, 4, 4, 11) * 0.65 + tileNoise(u, v, 8, 8, 19) * 0.35
    const fineGrit = tileNoise(u, v, 56, 56, 53)
    const pebble = tileNoise(u, v, 112, 112, 67)
    const micro = hash2(x, y, 71)
    const micro2 = hash2(x + 137, y + 89, 97)
    // Warm neutral coastal mountain charcoal tarmac (legible in chase views & rich dark mountain grit in hero shots!)
    const base = 0.342 + (macro - 0.5) * 0.036 + (fineGrit - 0.5) * 0.068 + (pebble - 0.5) * 0.064 + (micro - 0.5) * 0.078
    const r = base * 1.015
    const g = base * 0.995
    const b = base * 0.970
    const roughness = 0.85 + (fineGrit - 0.5) * 0.12 + (micro2 - 0.5) * 0.10
    const height = micro * 0.50 + pebble * 0.32 + fineGrit * 0.18
    return [r, g, b, clamp01(roughness), height]
  })

  // 2. Weathered Mediterranean Racing Concrete Curbstone (block seams + corner rubber scuffs!)
  const curb = buildPbrSet(256, 256, 1.85, aniso, (u, v, x, y) => {
    const macro = tileNoise(u, v, 4, 4, 107)
    const grain = tileNoise(u, v, 24, 24, 131)
    const micro = hash2(x, y, 149)
    const blockV = (v * 4) % 1
    const joint = 1 - smoothstep(0.0, 0.042, Math.min(blockV, 1 - blockV))
    const scuff = (1 - smoothstep(0.04, 0.54, u)) * smoothstep(0.48, 0.84, tileNoise(u, v, 8, 16, 163))
    let tone = 0.93 + (macro - 0.5) * 0.06 + (grain - 0.5) * 0.05 + (micro - 0.5) * 0.025
    tone -= joint * 0.22 + scuff * 0.24
    const r = tone
    const g = tone * 0.985
    const b = tone * 0.955
    const roughness = 0.68 + (grain - 0.5) * 0.12 + joint * 0.16 - scuff * 0.14
    const height = 0.68 + grain * 0.20 + macro * 0.12 - joint * 0.48
    return [r, g, b, clamp01(roughness), height]
  })

  // 3. Warm Mediterranean Cut Limestone Ashlar Masonry (harbor overlooks, villa foundations, arches)
  const masonry = buildPbrSet(256, 256, 2.35, aniso, (u, v) => {
    const rows = 5
    const cols = 3
    const fy = v * rows
    const row = Math.floor(fy)
    const rowFrac = fy - row
    const stagger = (row % 2) * 0.5 + (hash2(row, 1, 211) - 0.5) * 0.14
    const fx = ((u * cols + stagger) % cols + cols) % cols
    const col = Math.floor(fx)
    const colFrac = fx - col
    const stoneId = hash2(col, row, 223)
    const stoneWarm = hash2(col + 17, row + 31, 229)
    const grain = fbmTile(u, v, 16, 16, 2, 241)
    const macro = tileNoise(u, v, 3, 3, 251)
    const jitter = (grain - 0.5) * 0.022
    const mortarV = 1 - smoothstep(0.024, 0.062, Math.min(rowFrac, 1 - rowFrac) + jitter)
    const mortarH = 1 - smoothstep(0.018, 0.052, Math.min(colFrac, 1 - colFrac) + jitter)
    const mortar = Math.max(mortarV, mortarH)
    let r = 0.84 + (stoneId - 0.5) * 0.11 + (stoneWarm - 0.5) * 0.06 + (macro - 0.5) * 0.05 + (grain - 0.5) * 0.04
    let g = 0.76 + (stoneId - 0.5) * 0.10 + (stoneWarm - 0.5) * 0.03 + (macro - 0.5) * 0.045 + (grain - 0.5) * 0.035
    let b = 0.64 + (stoneId - 0.5) * 0.08 - (stoneWarm - 0.5) * 0.04 + (macro - 0.5) * 0.04 + (grain - 0.5) * 0.03
    // Deep recessed shadowed coastal mortar crevices
    r = r * (1 - mortar * 0.72) + 0.34 * (mortar * 0.72)
    g = g * (1 - mortar * 0.72) + 0.30 * (mortar * 0.72)
    b = b * (1 - mortar * 0.72) + 0.25 * (mortar * 0.72)
    const roughness = 0.78 + (grain - 0.5) * 0.14 + (stoneId - 0.5) * 0.08 + mortar * 0.14
    const bevel =
      smoothstep(0.03, 0.14, Math.min(rowFrac, 1 - rowFrac)) * smoothstep(0.025, 0.11, Math.min(colFrac, 1 - colFrac))
    const height = (0.42 + bevel * 0.44 + stoneId * 0.08 + grain * 0.08) * (1 - mortar * 0.62)
    return [r, g, b, clamp01(roughness), height]
  })

  // 4. HERO Rustic Multi-Course Dry-Stone Retaining Wall Masonry (256x256 fast boot + organic irregular weathered stones,
  //    natural dusty-umber mortar joints & varied course heights — zero rigid brick grid!)
  const dryStone = buildPbrSet(256, 256, 3.25, aniso, (u, v) => {
    // Track wall extrusion maps u = vertical height (0..0.95), v = horizontal length along road!
    const rows = 4
    const rowWave = (tileNoise(u, v, 3, 7, 811) - 0.5) * 0.095 + (tileNoise(u, v, 6, 14, 817) - 0.5) * 0.042
    const fu = ((u + rowWave) * rows + rows) % rows
    const row = Math.floor(fu)
    const rowFrac = fu - row
    const cols = row === 0 ? 4 : row === 1 ? 5 : row === 2 ? 3 : 5
    const stagger = (row % 2) * 0.44 + hash2(row, 7, 823) * 0.52
    const vWarp = (tileNoise(u, v, 5, 5, 821) - 0.5) * 0.08
    const fv = (((v + vWarp) * cols + stagger) % cols + cols) % cols
    const col = Math.floor(fv)
    const colFrac = fv - col

    const id1 = hash2(col, row, 829)
    const id2 = hash2(col + 19, row + 41, 839)
    const id3 = hash2(col + 53, row + 13, 853)
    const chip = tileNoise(u, v, 16, 16, 863) * 0.58 + tileNoise(u, v, 36, 36, 877) * 0.42
    const micro = tileNoise(u, v, 64, 64, 883)
    const edgeWarp = (chip - 0.5) * 0.085

    const distRow = Math.min(rowFrac, 1 - rowFrac) + edgeWarp
    const distCol = Math.min(colFrac, 1 - colFrac) + edgeWarp * 0.85
    // Organic irregular weathered stone joints (rounded worn corners + sandy-umber mortar, never stark black grid lines!)
    const cornerRound = Math.min(distRow, distCol) + Math.sqrt(distRow * distRow + distCol * distCol) * 0.22
    const crevice = 1 - smoothstep(0.028, 0.115, cornerRound)

    // Authentic Mediterranean weathered sandstone/ochre/rose-tan/warm-grey fieldstones
    let r = 0.68 + (id1 - 0.5) * 0.24 + (id2 - 0.5) * 0.14 + (chip - 0.5) * 0.12 + (micro - 0.5) * 0.05
    let g = 0.56 + (id1 - 0.5) * 0.18 + (id2 - 0.5) * 0.07 + (chip - 0.5) * 0.10 + (micro - 0.5) * 0.04
    let b = 0.44 + (id1 - 0.5) * 0.14 - (id2 - 0.5) * 0.05 + (id3 - 0.5) * 0.10 + (chip - 0.5) * 0.08 + (micro - 0.5) * 0.04
    if (id3 > 0.68) {
      r *= 0.85
      g *= 0.88
      b *= 0.94
    }
    if (id2 < 0.26) {
      r *= 1.10
      g *= 0.93
      b *= 0.82
    }

    // Warm dusty-umber recessed dry-stone shadow crevices (authentic weathered stone masonry!)
    r = r * (1 - crevice * 0.72) + 0.22 * (crevice * 0.72)
    g = g * (1 - crevice * 0.72) + 0.18 * (crevice * 0.72)
    b = b * (1 - crevice * 0.72) + 0.15 * (crevice * 0.72)

    const bevel = smoothstep(0.04, 0.24, distRow) * smoothstep(0.03, 0.18, distCol)
    const height = clamp01((0.32 + bevel * 0.48 + id1 * 0.14 + chip * 0.16 + micro * 0.08) * (1 - crevice * 0.72))
    const roughness = 0.82 + (chip - 0.5) * 0.16 + crevice * 0.14
    return [r, g, b, clamp01(roughness), height]
  })

  // 6. Warm Sunlit Mediterranean Lime Plaster / Stucco
  const stucco = buildPbrSet(256, 256, 1.5, aniso, (u, v, x, y) => {
    const macro = tileNoise(u, v, 3, 3, 307)
    const trowel = fbmTile(u, v, 8, 10, 2, 313)
    const sand = tileNoise(u, v, 40, 40, 331)
    const fine = hash2(x, y, 353)
    const base = 0.94 + (macro - 0.5) * 0.065 + (trowel - 0.5) * 0.055 + (sand - 0.5) * 0.045 + (fine - 0.5) * 0.025
    const warm = (macro - 0.5) * 0.03
    const r = base + warm
    const g = base + warm * 0.5
    const b = base - warm * 0.5
    const roughness = 0.80 + (trowel - 0.5) * 0.14 + (sand - 0.5) * 0.10
    const height = trowel * 0.52 + sand * 0.33 + macro * 0.15
    return [r, g, b, clamp01(roughness), height]
  })

  // 6. Mediterranean Barrel Terracotta Roof Tiles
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
    const shade = 0.84 + arch * 0.16 - valley * 0.22 - lipShadow * 0.18 + (tileRand - 0.5) * 0.12 + (dust - 0.5) * 0.05
    const r = shade * (1.03 + (tileWarm - 0.5) * 0.06)
    const g = shade * (0.97 + (tileWarm - 0.5) * 0.04)
    const b = shade * (0.92 - (tileWarm - 0.5) * 0.05)
    const roughness = 0.72 + (dust - 0.5) * 0.14 + valley * 0.12 - arch * 0.08
    const height = arch * 0.62 + cy * 0.25 + dust * 0.13 - valley * 0.26
    return [r, g, b, clamp01(roughness), height]
  })

  // 7. Stratified Coastal Cliff & Sun-Baked Mediterranean Ground Detail
  const terrain = buildPbrSet(256, 256, 1.85, aniso, (u, v, x, y) => {
    const macro = tileNoise(u, v, 4, 4, 503)
    const tuft = fbmTile(u, v, 18, 18, 2, 521)
    const blade = tileNoise(u, v, 48, 48, 541)
    const fine = hash2(x, y, 557)
    const vBase = 0.90 + (macro - 0.5) * 0.10 + (tuft - 0.5) * 0.12 + (blade - 0.5) * 0.07 + (fine - 0.5) * 0.028
    const warm = (macro - 0.5) * 0.055
    const r = vBase + warm
    const g = vBase + (tuft - 0.5) * 0.05
    const b = vBase - warm * 0.65
    const roughness = 0.86 + (tuft - 0.5) * 0.12 + (blade - 0.5) * 0.06
    const height = macro * 0.30 + tuft * 0.45 + blade * 0.25
    return [r, g, b, clamp01(roughness), height]
  })

  // 8. Furrowed Coastal Timber & Pine Bark
  const wood = buildPbrSet(256, 256, 2.25, aniso, (u, v) => {
    const planks = 6
    const fy = v * planks
    const row = Math.floor(fy)
    const rowFrac = fy - row
    const plankShift = hash2(row, 5, 601)
    const seam = 1 - smoothstep(0.0, 0.048, Math.min(rowFrac, 1 - rowFrac))
    const grain = fbmTile(u, v, 4, 32, 2, 613)
    const rings = Math.sin((v * 26 + grain * 4.0 + plankShift * 6) * Math.PI) * 0.5 + 0.5
    const tone = 0.88 + (plankShift - 0.5) * 0.10 + (rings - 0.5) * 0.10 + (grain - 0.5) * 0.07 - seam * 0.24
    const r = tone * 1.04
    const g = tone * 0.97
    const b = tone * 0.88
    const roughness = 0.78 + (grain - 0.5) * 0.14 + seam * 0.14
    const height = (0.56 + rings * 0.24 + grain * 0.20) * (1 - seam * 0.55)
    return [r, g, b, clamp01(roughness), height]
  })

  // 9. Painterly Golden-Hour Mediterranean Foliage & Pine Needles
  const foliage = buildPbrSet(256, 256, 2.35, aniso, (u, v, x, y) => {
    const macro = tileNoise(u, v, 5, 5, 701)
    const leaves = fbmTile(u, v, 18, 18, 3, 719)
    const cluster = tileNoise(u, v, 36, 36, 733)
    const fine = hash2(x, y, 751)
    const leafLit = smoothstep(0.28, 0.76, leaves)
    const base = 0.72 + leafLit * 0.32 + (macro - 0.5) * 0.11 + (cluster - 0.5) * 0.09 + (fine - 0.5) * 0.03
    const r = base * (0.96 + leafLit * 0.12)
    const g = base * (1.03 + (macro - 0.5) * 0.05)
    const b = base * (0.82 - leafLit * 0.06)
    const roughness = 0.86 - leafLit * 0.14 + (cluster - 0.5) * 0.06
    const height = leafLit * 0.58 + cluster * 0.24 + macro * 0.18
    return [r, g, b, clamp01(roughness), height]
  })

  const sets = [asphalt, curb, masonry, dryStone, stucco, terracotta, terrain, wood, foliage]
  return {
    asphalt,
    curb,
    masonry,
    dryStone,
    get karst() { return baked.karst },
    get needles() { return baked.needles },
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
  mat.customProgramCacheKey = () => `citrus-world-breakup-v3-${scale}-${colorStrength}-${roughStrength}-${sunWarm}`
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
        vec3 cTint = mix(vec3(0.96, 0.98, 1.04), vec3(1.04, 1.01, 0.95), cMacro2);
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
