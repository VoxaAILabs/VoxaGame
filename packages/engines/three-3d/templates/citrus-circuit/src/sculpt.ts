// Parametric toy parts. All stations are local to their animation pivot.
const { sin, cos, PI, abs, pow, sign } = Math
const tau = 2 * PI
const spow = (x: number, p: number) => sign(x) * pow(abs(x), p)
const rgb = (c: number) => [16, 8, 0].map((k) => pow(((c >> k) & 255) / 255, 2.2))

// Keep exact paint swatches expected by tuning UI and unit tests.
export const finishes = [
  [0xff8205, 0xffbd12],
  [0x0755cc, 0x1aabff],
  [0xc81047, 0xff365c],
  [0x7641d1, 0xbb8aff],
].map((pair) => pair.map(rgb))

type PaintStrip = { start: number; count: number; tone: number; shade: number }
// Per-vertex PBR params: [roughness, metalness, clearcoat] packed into `m` (3 floats per vertex).
type MatProfile = readonly [number, number, number]

export type Part = {
  name: string
  pivot: number[]
  p: number[]
  n: number[]
  c: number[]
  m: number[]
  i: number[]
  strips: PaintStrip[]
}

// Low metalness (0.06) + crisp clearcoat (0.85) preserves juicy saturated paint chroma with sharp specular streaks!
const MAT_LACQUER: MatProfile = [0.20, 0.06, 0.85]
const MAT_TRIM: MatProfile = [0.38, 0.06, 0.35]
const MAT_RUBBER: MatProfile = [0.86, 0.02, 0.0]
const MAT_METAL: MatProfile = [0.22, 0.86, 0.25]
const MAT_GLASS: MatProfile = [0.06, 0.06, 1.0]
const MAT_FUR: MatProfile = [0.92, 0.0, 0.0]
const MAT_LEATHER: MatProfile = [0.56, 0.03, 0.12]
const MAT_CLOTH: MatProfile = [0.84, 0.0, 0.0]

export function sculpt(id = 0) {
  const hero = id === 0
  const parts: Part[] = []
  const dirs = [-1, 1]
  let part: Part
  let curMat: MatProfile = MAT_TRIM

  function node(name: string, ...pivot: number[]) {
    part = { name, pivot, p: [], n: [], c: [], m: [], i: [], strips: [] }
    parts.push(part)
  }

  let bodywork = hero

  function shell(
    color: number | ((u: number, v: number) => number),
    nu: number,
    nv: number,
    point: (u: number, v: number) => number[],
    matProfile?: MatProfile,
  ) {
    if (!hero) {
      nu = Math.max(6, Math.floor(nu * 0.57))
      nv = Math.max(4, Math.floor(nv * 0.58))
    }
    const { p, n, c, m, i } = part
    const base = p.length / 3
    const flat = typeof color === 'number' ? rgb(color) : null
    const tone = color === paint ? 0 : color === light ? 1 : -1
    const prof = matProfile ?? (bodywork && tone >= 0 ? MAT_LACQUER : curMat)
    for (let j = 0; j <= nv; j++) {
      for (let h = 0; h < nu; h++) {
        const u = (tau * h) / nu
        const v = j / nv
        const e = 0.0002
        const a = point(u, v)
        const s = point(u + e, v)
        const t = point(u - e, v)
        const l = point(u, Math.min(1, v + e))
        const b = point(u, Math.max(0, v - e))
        const [x, y, z] = s.map((k, r) => k - t[r])
        const [X, Y, Z] = l.map((k, r) => k - b[r])
        const N = [y * Z - z * Y, z * X - x * Z, x * Y - y * X]
        const len = Math.hypot(...N) || 1
        const shade = 0.78 + 0.22 * Math.min(1, v * 1.9)
        if (bodywork && tone >= 0 && h === 0) {
          part.strips.push({ start: p.length / 3, count: nu, tone, shade })
        }
        p.push(...a)
        n.push(...N.map((k) => k / len))
        c.push(...(flat || rgb(typeof color === 'number' ? color : color(u, v))).map((k) => k * shade))
        m.push(prof[0], prof[1], prof[2])
        if (j) {
          const A = base + (j - 1) * nu + h
          const B = base + (j - 1) * nu + ((h + 1) % nu)
          i.push(A, B, A + nu, B, B + nu, A + nu)
        }
      }
    }
  }

  // u=0 faces +z, v=0 bottom. Rotate x then y then z.
  function oval(
    col: number,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    rz = 0,
    rx = 0,
    ry = 0,
    b = 1,
    res = 16,
    taper = 0,
    matProfile?: MatProfile,
  ) {
    shell(
      col,
      res,
      Math.ceil(res * 0.58),
      (u, v) => {
        const a = (v - 0.5) * (PI - 0.00001)
        const k = spow(cos(a), b) * (1 - taper * sin(a))
        const X = w * k * spow(sin(u), b)
        const Y = h * spow(sin(a), b)
        const Z = d * k * spow(cos(u), b)
        const y1 = Y * cos(rx) - Z * sin(rx)
        const z1 = Y * sin(rx) + Z * cos(rx)
        const x1 = X * cos(ry) + z1 * sin(ry)
        return [x + x1 * cos(rz) - y1 * sin(rz), y + x1 * sin(rz) + y1 * cos(rz), z + z1 * cos(ry) - X * sin(ry)]
      },
      matProfile,
    )
  }

  function rim(
    col: number,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    r: number,
    rx = 0,
    ry = 0,
    axis = false,
    seg = 28,
    matProfile?: MatProfile,
  ) {
    shell(
      col,
      seg,
      10,
      (u, v) => {
        const A = (w + r * cos(v * tau)) * cos(u)
        const B = (h + r * cos(v * tau)) * sin(u)
        const C = r * sin(v * tau)
        const X = axis ? C : A
        const Z = axis ? -A : C
        const Y = B * cos(rx) - Z * sin(rx)
        const D = B * sin(rx) + Z * cos(rx)
        return [x + X * cos(ry) + D * sin(ry), y + Y, z + D * cos(ry) - X * sin(ry)]
      },
      matProfile,
    )
  }

  const paint = [0xff8205, 0x00aeee, 0xfa406b, 0x73ca21][id]
  const light = [0xffbd12, 0x46edff, 0xff91b5, 0xd0ef21][id]
  const dark = 0x26243a
  const coal = 0x19192c
  const metal = 0xa4b2cc
  const gold = 0xffb81c
  const white = 0xfffaf0
  const red = 0xf2282c
  // Rich warm sunlit fur tones (warm chestnut brown for hero raccoon — eliminates washed-out taupe!)
  const fur = [0x8c563c, 0xfbf4e8, 0xf67a24, 0xefa234][id]
  const mask = 0x3b242c
  const cream = 0xffe4b2

  node('chassis', 0, 0, 0)
  curMat = MAT_TRIM
  // Underbody pan & bumper rails (matte carbon-slate rubber/trim)
  oval(dark, 0, 0.31, 0, 1, 0.18, 1.22, 0, 0, 0, 0.42, 16, 0, MAT_RUBBER)
  oval(paint, 0, 0.52, 0.03, 0.86, 0.25, 1.1, 0, 0, 0, 0.52, 16, 0, MAT_LACQUER)
  oval(dark, 0, 0.65, 0.13, 0.61, 0.25, 0.66, 0, 0, 0, 1, 16, 0, MAT_LEATHER)
  oval(0x603033, 0, 0.9, 0.5, 0.53, 0.45, 0.18, 0, -0.18, 0, 0.72, 16, 0, MAT_LEATHER)
  for (const s of dirs) {
    oval(paint, 0.85 * s, 0.48, 0, 0.39, 0.26, 0.55, 0, 0.1, 0, 0.45, 16, 0, MAT_LACQUER)
    oval(light, 0.87 * s, 0.65, 0, 0.34, 0.13, 0.49, 0, 0.1, 0, 0.52, 16, 0, MAT_LACQUER)
    oval(white, 1.228 * s, 0.49, 0, 0.012, 0.052, 0.39, 0, 0.1, 0, 0.42, 16, 0, MAT_LACQUER)
    oval(dark, s * 0.76, 0.35, -1, 0.16, 0.13, 0.33, 0, 0, 0, 0.65, 16, 0, MAT_METAL)
  }
  oval(coal, 0, 0.32, -1.18, 0.98, 0.16, 0.32, 0, 0, 0, 0.53, 24, 0, MAT_RUBBER)
  oval(paint, 0, 0.44, -1.19, 0.96, 0.149, 0.32, 0, 0, 0, 0.55, 24, 0, MAT_LACQUER)
  oval(light, 0, 0.54, -1.16, 0.91, 0.077, 0.29, 0, 0, 0, 0.57, 24, 0, MAT_LACQUER)
  oval(paint, 0, 0.683, -0.945, 0.649, 0.329, 0.614, 0, -0.33, 0, 0.74, 36, 0, MAT_LACQUER)
  for (const s of dirs) {
    oval(white, 0.27 * s, 0.688, -0.94, 0.051, 0.342, 0.577, 0, -0.33, 0, 0.56, 24, 0, MAT_LACQUER)
    oval(dark, 0.697 * s, 0.603, -1.22, 0.16, 0.132, 0.128, 0, 0, 0, 1, 16, 0, MAT_METAL)
    oval(0xfff59a, 0.71 * s, 0.62, -1.265, 0.128, 0.106, 0.109, 0, 0, 0, 1, 16, 0, MAT_GLASS)
    oval(0xfffef4, 0.713 * s, 0.63, -1.3, 0.1, 0.085, 0.091, 0, 0, 0, 1, 16, 0, MAT_GLASS)
  }

  // Round racing medallion & raised numeral
  function badge(z: number, y: number, a: number, r: number) {
    const front = z < 0 ? -1 : 1
    const disc = (c: number, f: number, d: number, mp: MatProfile) =>
      oval(c, 0, y - d * sin(a) * front, z + d * cos(a) * front, r * f, r * f, 0.03, 0, a, 0, 1, 28, 0, mp)
    disc(dark, 1, 0, MAT_METAL)
    disc(white, 0.9, 0.013, MAT_LACQUER)
    function line(X: number, Y: number, w: number, h: number) {
      const Z = 0.045 * front
      oval(
        dark,
        X * r * front,
        y + r * Y * cos(a) - Z * sin(a),
        z + r * Y * sin(a) + Z * cos(a),
        w * r,
        h * r,
        0.012,
        0,
        a,
        0,
        0.34,
        14,
        0,
        MAT_TRIM,
      )
    }
    if (hero) {
      line(0, 0.39, 0.43, 0.13)
      shell(
        dark,
        14,
        10,
        (u, v) => {
          const b = (v - 0.5) * (PI - 0.00001)
          const H = spow(sin(b), 0.42)
          const K = spow(cos(b), 0.42)
          const Y = r * (-0.08 + 0.47 * H)
          const Z = front * (0.046 + 0.014 * K * spow(cos(u), 0.5))
          return [
            front * r * (0.03 + H * 0.211 + 0.146 * K * spow(sin(u), 0.5)),
            y + Y * cos(a) - Z * sin(a),
            z + Y * sin(a) + Z * cos(a),
          ]
        },
        MAT_TRIM,
      )
    } else if (id === 1) {
      line(0, 0, 0.151, 0.56)
    } else if (id === 2) {
      for (const h of [-1, 0, 1]) line(0, h * 0.46, 0.38, 0.13)
      line(0.27, 0.24, 0.12, 0.23)
      line(-0.27, -0.23, 0.12, 0.23)
    } else {
      // Crisp unmistakably right-opening-left '3' (shortened inner middle bar eliminates 'E'/'Ɛ' ambiguity!)
      line(-0.02, 0.46, 0.35, 0.125)
      line(0.09, 0.0, 0.24, 0.115)
      line(-0.02, -0.46, 0.35, 0.125)
      line(0.28, 0.23, 0.125, 0.24)
      line(0.28, -0.23, 0.125, 0.24)
    }
  }

  badge(-1.486, 0.797, 0.724, 0.217)
  oval(coal, 0, 0.385, 1.12, 1, 0.165, 0.24, 0, 0, 0, 0.46, 16, 0, MAT_RUBBER)
  oval(paint, 0, 0.54, 1.08, 0.97, 0.177, 0.246, 0, 0, 0, 0.46, 16, 0, MAT_LACQUER)
  oval(paint, 0, 0.78, 0.918, 0.685, 0.32, 0.322, 0, 0, 0, 0.61, 16, 0, MAT_LACQUER)
  oval(light, 0, 0.952, 0.908, 0.69, 0.171, 0.31, 0, 0, 0, 0.59, 16, 0, MAT_LACQUER)
  for (const s of dirs) {
    oval(white, s * 0.3, 0.797, 0.929, 0.047, 0.331, 0.328, 0, 0, 0, 0.47, 16, 0, MAT_LACQUER)
    oval(dark, s * 0.73, 0.59, 1.252, 0.216, 0.124, 0.072, 0, 0, 0, 0.6, 16, 0, MAT_METAL)
    oval(red, s * 0.73, 0.603, 1.287, 0.183, 0.09, 0.067, 0, 0, 0, 0.6, 16, 0, MAT_GLASS)
    oval(0xff9e73, s * 0.73, 0.645, 1.338, 0.139, 0.02, 0.014, 0, 0, 0, 1, 12, 0, MAT_GLASS)
    // Brushed metallic twin exhaust mufflers & chrome rings
    oval(metal, s * 0.526, 0.432, 1.334, 0.168, 0.168, 0.235, 0, -0.11, 0, 0.8, 16, 0, MAT_METAL)
    rim(metal, s * 0.526, 0.465, 1.511, 0.147, 0.147, 0.049, -0.11, 0, false, 24, MAT_METAL)
    oval(coal, s * 0.526, 0.465, 1.527, 0.14, 0.14, 0.021, 0, -0.11, 0, 1, 14, 0, MAT_RUBBER)
  }
  badge(1.26, 0.8, 0.19, 0.258)

  bodywork = false
  // Steering column, wheel, and driver torso
  oval(dark, 0, 0.962, -0.614, 0.067, 0.316, 0.073, 0, 0.58, 0, 1, 14, 0, MAT_METAL)
  rim(coal, 0, 1.105, -0.55, 0.373, 0.297, 0.058, -0.55, 0, false, 24, MAT_LEATHER)
  oval(dark, 0, 1.105, -0.55, 0.355, 0.062, 0.056, 0, 0, 0, 1, 14, 0, MAT_METAL)
  oval(paint, 0, 1.105, -0.55, 0.118, 0.117, 0.08, 0, 0, 0, 1, 14, 0, MAT_LACQUER)

  curMat = MAT_CLOTH
  oval([0xffa310, 0x285cff, 0xfb3092, 0x2eba67][id], 0, 1.074, 0.066, 0.484, 0.56, 0.38)
  for (const s of dirs) {
    oval(light, 0.427 * s, 1.135, -0.12, 0.174, 0.162, 0.368, 0, 0.099, -s * 0.16)
    oval(white, 0.38 * s, 1.17, -0.383, 0.163, 0.159, 0.083, 0, 0.16, -s * 0.15)
    oval(mask, 0.36 * s, 1.17, -0.564, 0.143, 0.159, 0.179, 0, 0, 0, 1, 14, 0, MAT_LEATHER)
    oval(0x624244, 0.282 * s, 1.218, -0.502, 0.084, 0.087, 0.106, 0, 0, 0, 1, 12, 0, MAT_LEATHER)
  }
  const silk = [red, 0xffea43, 0x4b37b1, 0x13c5e1][id]
  oval(0x981e2e, 0, 1.406, 0.062, 0.542, 0.201, 0.474)
  oval(silk, 0, 1.438, 0.052, 0.609, 0.179, 0.573, 0.065)
  oval(silk, 0.367, 1.445, 0.389, 0.164, 0.151, 0.165)

  node('bandanna', 0.367, 1.445, 0.389)
  curMat = MAT_CLOTH
  for (const j of [0, 1]) {
    const len = j ? 1.12 : 1.59
    shell(
      (_u, v) => (v > 0.78 && v < 0.84 ? white : silk),
      12,
      24,
      (u, v) => {
        const a = 0.13 + v * (j ? 0.28 : 0.48)
        return [
          a * v - 0.043 * sin(u),
          (j ? -0.075 : 0.074) * v + 0.066 * sin(8 * v) + 0.137 * cos(u) * (0.65 + 0.35 * v),
          len * v + 0.061 * v * Math.cos(u * 2),
        ]
      },
      MAT_CLOTH,
    )
  }

  if (hero) {
    node('tail', -0.242, 1, 0.466)
    curMat = MAT_FUR
    shell(
      (_u, v) => (Math.floor(v * 6.8) % 2 === 0 ? 0x573c43 : 0xd6a078),
      20,
      42,
      (u, v) => {
        const r = (0.18 + v * 0.12) * Math.sqrt(1 - pow(v * 0.99999, 6))
        return [
          -1.05 * v + 0.27 * v * v - r * sin(u),
          0.1 * v + 0.51 * v * v + r * cos(u),
          0.99 * v - 0.25 * v * v - r * sin(u) * 0.6 - r * cos(u) * 0.93 * v,
        ]
      },
      MAT_FUR,
    )
  }
  if (id === 1) oval(white, 0, 1.142, 0.756, 0.284, 0.257, 0.251, 0, 0, 0, 1, 14, 0, MAT_FUR)

  node('head', 0, 1.516, 0.04)
  curMat = MAT_FUR
  oval(fur, 0, 0.584, 0, 0.87, 0.709, 0.716, 0, 0, 0, 0.91, 44, 0.097)
  for (const s of dirs) {
    const ear = id === 1 ? 0.62 : id === 2 ? 0.448 : 0.352
    const x = s * (id === 1 ? 0.416 : 0.61)
    const a = s * (id === 1 ? -0.155 : -0.491)
    oval(id === 2 ? mask : id ? fur : mask, x, 1.065, 0, 0.242, ear, 0.168, a, 0, 0, 0.78, 24, 0.26)
    oval(id === 2 ? fur : cream, x, 1.064, -0.057, 0.215, ear * 0.923, 0.143, a, 0, 0, 0.78, 24, 0.26)
    oval(0xf38f7d, x, 1.061, -0.102, 0.15, ear * 0.69, 0.109, a, 0, 0, 0.78, 20, 0.24)
    oval(cream, 0.458 * s, 0.355, -0.327, 0.4, 0.227, 0.336, 0.16 * s, 0, -s * 0.39, 0.94, 24)
    if (hero) {
      oval(cream, 0.751 * s, 0.333, -0.183, 0.193, 0.097, 0.21, s * 0.32, 0, 0, 0.85)
      oval(cream, 0.412 * s, 0.674, -0.461, 0.35, 0.18, 0.225, -s * 0.36, 0, -s * 0.46, 0.84, 24)
      oval(mask, 0.407 * s, 0.493, -0.494, 0.407, 0.253, 0.232, -s * 0.29, 0, -s * 0.46, 0.8, 32)
    }
    const ex = s * 0.317
    // Glossy expressive eyes
    oval(0x231722, ex, 0.495, -0.716, 0.124, 0.157, 0.065, 0, 0, -s * 0.26, 1, 24, 0, MAT_GLASS)
    oval(0x77402b, ex, 0.438, -0.73, 0.099, 0.083, 0.036, 0, 0, 0, 1, 14, 0, MAT_GLASS)
    oval(0x1e1320, ex, 0.523, -0.744, 0.094, 0.119, 0.057, 0, 0, 0, 1, 14, 0, MAT_GLASS)
    oval(0xffffff, ex - 0.037, 0.574, -0.797, 0.04, 0.043, 0.014, 0, 0, 0, 1, 10, 0, MAT_GLASS)
    oval(0xffefcd, ex + 0.038, 0.465, -0.791, 0.018, 0.019, 0.012, 0, 0, 0, 1, 10, 0, MAT_GLASS)
    oval(0xff9277, 0.564 * s, 0.307, -0.652, 0.092, 0.044, 0.028, 0.064 * s, 0, -s * 0.436)
  }
  if (id === 3) oval(0xc57233, 0.38, 0.55, 0.54, 0.304, 0.274, 0.122)
  oval(cream, 0, 0.321, -0.609, 0.432, 0.262, 0.17, 0, 0, 0, 1, 28)
  oval(0x592635, 0, 0.245, -0.769, 0.119, 0.098, 0.02)
  oval(0xfd6d70, 0, 0.205, -0.782, 0.078, 0.049, 0.014)
  for (const s of dirs) oval(0xffefd1, 0.111 * s, 0.324, -0.721, 0.179, 0.112, 0.104)
  oval(0x352430, 0, 0.403, -0.818, 0.108, 0.074, 0.067, 0, 0, 0, 0.86, 24, -0.29, MAT_TRIM)
  oval(0x977771, -0.027, 0.437, -0.875, 0.032, 0.013, 0.009, 0, 0, 0, 1, 10, 0, MAT_TRIM)

  if (hero) {
    // Leather aviator strap, brass buckles, and crystal-clear tinted goggle lenses
    oval(0x552d26, 0, 0.847, 0.036, 0.875, 0.132, 0.68, 0, 0.08, 0, 0.43, 48, 0, MAT_LEATHER)
    oval(0x8f5034, 0, 0.847, 0.036, 0.881, 0.091, 0.687, 0, 0.08, 0, 0.39, 48, 0, MAT_LEATHER)
    oval(gold, 0, 0.906, 0.718, 0.167, 0.125, 0.037, 0, 0, 0, 0.36, 16, 0, MAT_METAL)
    oval(0x61342b, 0, 0.906, 0.743, 0.117, 0.076, 0.029, 0, 0, 0, 0.28, 14, 0, MAT_LEATHER)
    oval(gold, 0, 0.906, 0.768, 0.021, 0.108, 0.016, 0, 0, 0, 1, 12, 0, MAT_METAL)
    oval(gold, 0, 1.02, -0.72, 0.17, 0.063, 0.046, 0, 0, 0, 1, 14, 0, MAT_METAL)
    for (const s of dirs) {
      const x = s * 0.343
      const a = 0.448
      const b = -s * 0.295
      oval(gold, s * 0.725, 0.854, -0.417, 0.106, 0.143, 0.108, 0, 0, 0, 1, 14, 0, MAT_METAL)
      oval(white, s * 0.782, 0.857, -0.49, 0.041, 0.04, 0.04, 0, 0, 0, 1, 12, 0, MAT_METAL)
      rim(0x4e2b2c, x, 0.974, -0.603, 0.298, 0.255, 0.087, a, b, false, 28, MAT_LEATHER)
      rim(gold, x, 1.006, -0.649, 0.281, 0.238, 0.067, a, b, false, 28, MAT_METAL)
      oval(0x123150, x, 1.018, -0.664, 0.282, 0.244, 0.109, 0, a, b, 1, 32, 0, MAT_GLASS)
      oval(0x008fc6, x, 1.029, -0.68, 0.247, 0.216, 0.114, 0, a, b, 1, 28, 0, MAT_GLASS)
      oval(0x47e7ff, x + s * 0.045, 1.158, -0.737, 0.181, 0.074, 0.039, 0.11, 0, b, 1, 16, 0, MAT_GLASS)
      oval(0xfffdf5, x - 0.046 + s * 0.044, 1.171, -0.776, 0.064, 0.029, 0.026, 0.45, 0, b, 1, 12, 0, MAT_GLASS)
    }
  }

  bodywork = hero
  for (const s of dirs) {
    for (const f of dirs) {
      const R = f < 0 ? 0.348 : 0.421
      node('wheel_' + (f < 0 ? 'f' : 'r') + (s < 0 ? 'l' : 'r'), s * 0.972, R, f * 0.844)
      curMat = MAT_RUBBER
      // Vulcanized matte rubber tire carcass with subtle tread-shoulder variation
      shell(
        (u, v) => {
          const shoulder = Math.abs(v - 0.5)
          const groove = shoulder < 0.28 && Math.sin(u * 22) > 0.55
          return groove ? 0x1b1a28 : 0x2a2838
        },
        40,
        20,
        (u, v) => {
          const a = (v - 0.5) * (PI - 0.0001)
          const r = R * spow(cos(a), 0.4)
          return [0.248 * spow(sin(a), 0.4), -r * sin(u), r * cos(u)]
        },
        MAT_RUBBER,
      )
      if (hero) {
        for (const k of [-1, 0, 1]) rim(0x161629, k * 0.098, 0, 0, R - 0.007, R - 0.007, 0.011, 0, 0, true, 40, MAT_RUBBER)
      }
      rim(0x161c2d, s * 0.223, 0, 0, R * 0.67, R * 0.67, 0.045, 0, 0, true, 28, MAT_METAL)
      rim(light, s * 0.26, 0, 0, R * 0.59, R * 0.59, 0.031, 0, 0, true, 28, MAT_LACQUER)
      oval(dark, s * 0.242, 0, 0, 0.031, R * 0.547, R * 0.547, 0, 0, 0, 1, 16, 0, MAT_METAL)
      for (let k = 0; k < 5; k++) {
        const u = (k * tau) / 5
        oval(paint, s * 0.274, cos(u) * R * 0.273, sin(u) * R * 0.273, 0.029, R * 0.293, 0.04, 0, u, 0, 0.68, 10, 0, MAT_LACQUER)
      }
      oval(metal, s * 0.297, 0, 0, 0.046, 0.096, 0.096, 0, 0, 0, 1, 16, 0, MAT_METAL)
      oval(dark, s * 0.341, 0, 0, 0.014, 0.051, 0.051, 0, 0, 0, 1, 12, 0, MAT_METAL)
    }
  }
  return parts
}
