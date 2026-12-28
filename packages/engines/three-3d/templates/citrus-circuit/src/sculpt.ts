// High-craft parametric kart & character sculpts. All stations are local to their animation pivot.
const { sin, cos, PI, abs, pow, sign, hypot, sqrt } = Math
const tau = 2 * PI
const spow = (x: number, p: number) => sign(x) * pow(abs(x), p)
const rgb = (c: number) => [16, 8, 0].map((k) => pow(((c >> k) & 255) / 255, 2.2))

// Keep exact paint swatches expected by tuning UI and unit tests (`citrus-circuit.test.ts`).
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

// Deep metallic candy-lacquer clearcoat preserves vivid tangerine/emerald chroma while catching golden Fresnel sheen!
const MAT_LACQUER: MatProfile = [0.16, 0.14, 1.0]
const MAT_TRIM: MatProfile = [0.42, 0.14, 0.25]
const MAT_RUBBER: MatProfile = [0.86, 0.02, 0.0]
const MAT_METAL: MatProfile = [0.28, 0.86, 0.22]
const MAT_CHROME: MatProfile = [0.09, 0.96, 0.65]
const MAT_BRONZE: MatProfile = [0.22, 0.88, 0.36]
const MAT_STEEL: MatProfile = [0.26, 0.90, 0.28]
const MAT_GLASS: MatProfile = [0.06, 0.08, 1.0]
const MAT_FUR: MatProfile = [0.90, 0.0, 0.0]
const MAT_LEATHER: MatProfile = [0.54, 0.04, 0.16]
const MAT_CLOTH: MatProfile = [0.84, 0.0, 0.0]

export function sculpt(id = 0) {
  const hero = id === 0
  const shiba = id === 3
  const parts: Part[] = []
  const dirs = [-1, 1] as const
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
    skipLod = false,
  ) {
    if (!hero && !skipLod) {
      nu = Math.max(8, Math.floor(nu * (shiba ? 0.78 : 0.64)))
      nv = Math.max(5, Math.floor(nv * (shiba ? 0.78 : 0.64)))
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
        const e = 0.00025
        const a = point(u, v)
        const s = point(u + e, v)
        const t = point(u - e, v)
        const l = point(u, Math.min(1, v + e))
        const b = point(u, Math.max(0, v - e))
        const [x, y, z] = s.map((k, r) => k - t[r])
        const [X, Y, Z] = l.map((k, r) => k - b[r])
        const N = [y * Z - z * Y, z * X - x * Z, x * Y - y * X]
        const len = hypot(...N) || 1
        const shade = 0.80 + 0.20 * Math.min(1, v * 1.85)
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

  // Build an exact mechanical tubular strut connecting 3D points `a` and `b` with radius `r0 -> r1`.
  function tube(
    col: number,
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    r0: number,
    r1 = r0,
    seg = 12,
    matProfile: MatProfile = MAT_METAL,
  ) {
    const dx = b[0] - a[0]
    const dy = b[1] - a[1]
    const dz = b[2] - a[2]
    const len = hypot(dx, dy, dz) || 1e-4
    const tx = dx / len
    const ty = dy / len
    const tz = dz / len
    // Orthonormal basis (nx, ny, nz) and (bx, by, bz) perpendicular to axis t
    const refX = abs(ty) > 0.9 ? 1 : 0
    const refY = abs(ty) > 0.9 ? 0 : 1
    let ux = ty * 0 - tz * refY
    let uy = tz * refX - tx * 0
    let uz = tx * refY - ty * refX
    const uLen = hypot(ux, uy, uz) || 1
    ux /= uLen
    uy /= uLen
    uz /= uLen
    const vx = ty * uz - tz * uy
    const vy = tz * ux - tx * uz
    const vz = tx * uy - ty * ux

    shell(
      col,
      seg,
      4,
      (u, v) => {
        const rad = r0 + (r1 - r0) * v
        const cu = cos(u)
        const su = sin(u)
        return [
          a[0] + dx * v + rad * (ux * cu + vx * su),
          a[1] + dy * v + rad * (uy * cu + vy * su),
          a[2] + dz * v + rad * (uz * cu + vz * su),
        ]
      },
      matProfile,
      true,
    )
  }

  // True 3D helical wound coilover suspension spring between 3D points `a` and `b`!
  function coilSpring(
    col: number,
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    coilR: number,
    wireR: number,
    turns: number,
    matProfile: MatProfile = MAT_STEEL,
  ) {
    const dx = b[0] - a[0]
    const dy = b[1] - a[1]
    const dz = b[2] - a[2]
    const len = hypot(dx, dy, dz) || 1e-4
    const tx = dx / len
    const ty = dy / len
    const tz = dz / len
    const refX = abs(ty) > 0.9 ? 1 : 0
    const refY = abs(ty) > 0.9 ? 0 : 1
    let ux = -tz * refY
    let uy = tz * refX
    let uz = tx * refY - ty * refX
    const uLen = hypot(ux, uy, uz) || 1
    ux /= uLen
    uy /= uLen
    uz /= uLen
    const vx = ty * uz - tz * uy
    const vy = tz * ux - tx * uz
    const vz = tx * uy - ty * ux

    const nv = turns * (hero ? 6 : 4)
    shell(
      col,
      hero ? 6 : 5,
      nv,
      (u, v) => {
        const theta = v * turns * tau
        const ct = cos(theta)
        const st = sin(theta)
        // Radial outward direction from spring axis
        const rx = ux * ct + vx * st
        const ry = uy * ct + vy * st
        const rz = uz * ct + vz * st
        // Wire cross-section offset along radial + axis directions
        const cu = cos(u) * wireR
        const su = sin(u) * wireR
        return [
          a[0] + dx * v + rx * (coilR + cu) + tx * su,
          a[1] + dy * v + ry * (coilR + cu) + ty * su,
          a[2] + dz * v + rz * (coilR + cu) + tz * su,
        ]
      },
      matProfile,
      true,
    )
  }

  // Smooth tubular path connecting a sequence of 3D stations (for bent bumper bars & upswept exhaust headers!)
  function polyTube(
    col: number,
    pts: readonly (readonly [number, number, number])[],
    radii: readonly number[],
    seg = 14,
    matProfile: MatProfile = MAT_LACQUER,
  ) {
    const segs = pts.length - 1
    const nv = segs * 4
    // Precompute smoothed tangents at each station
    const tangents = pts.map((_, idx) => {
      const prev = pts[Math.max(0, idx - 1)]
      const next = pts[Math.min(segs, idx + 1)]
      const tx = next[0] - prev[0]
      const ty = next[1] - prev[1]
      const tz = next[2] - prev[2]
      const l = hypot(tx, ty, tz) || 1
      return [tx / l, ty / l, tz / l] as const
    })

    shell(
      col,
      seg,
      nv,
      (u, v) => {
        const f = v * segs
        const k = Math.min(segs - 1, Math.floor(f))
        const t = f - k
        const p0 = pts[k]
        const p1 = pts[k + 1]
        const cx = p0[0] + (p1[0] - p0[0]) * t
        const cy = p0[1] + (p1[1] - p0[1]) * t
        const cz = p0[2] + (p1[2] - p0[2]) * t
        const rad = radii[k] + (radii[k + 1] - radii[k]) * t

        const t0 = tangents[k]
        const t1 = tangents[k + 1]
        let tx = t0[0] + (t1[0] - t0[0]) * t
        let ty = t0[1] + (t1[1] - t0[1]) * t
        let tz = t0[2] + (t1[2] - t0[2]) * t
        const tl = hypot(tx, ty, tz) || 1
        tx /= tl
        ty /= tl
        tz /= tl

        const refX = abs(ty) > 0.9 ? 1 : 0
        const refY = abs(ty) > 0.9 ? 0 : 1
        let ux = -tz * refY
        let uy = tz * refX
        let uz = tx * refY - ty * refX
        const ul = hypot(ux, uy, uz) || 1
        ux /= ul
        uy /= ul
        uz /= ul
        const vx = ty * uz - tz * uy
        const vy = tz * ux - tx * uz
        const vz = tx * uy - ty * ux

        const cu = cos(u)
        const su = sin(u)
        return [
          cx + rad * (ux * cu + vx * su),
          cy + rad * (uy * cu + vy * su),
          cz + rad * (uz * cu + vz * su),
        ]
      },
      matProfile,
      true,
    )
  }

  // Kart paint palette: #0 Hero Tangerine Orange (matches finishes[0]!), #1 Cerulean Blue, #2 Crimson-Coral, #3 Metallic Emerald Green!
  const paint = [0xff8205, 0x0b7be0, 0xdf2e52, 0x1d8e46][id]
  const light = [0xffbd12, 0x45c4ff, 0xff7b94, 0x3dc468][id]
  const gunmetal = 0x2e313d
  const darkMetal = 0x1e2029
  const coal = 0x16171f
  const chrome = 0xdbe2ec
  const steel = 0xa8b1be
  const bronze = 0xe2a23e
  const bronzeDeep = 0x86561e
  const rimMetal = hero ? bronze : shiba ? 0xb4bcc8 : 0xd4a448
  const rimDeep = hero ? bronzeDeep : shiba ? 0x555c68 : 0x765824
  const white = 0xfaf6ec
  const red = 0xd62420
  const leatherDark = 0x2a1d1c
  const leatherStrap = 0x47281e

  // Expressive Pixar driver fur palettes (albedo strictly <= 0.85 so golden sun never clips to chalky white!):
  const fur = [0x5e4232, 0xded5c8, 0xd45e26, 0xc4722a][id]
  const furMid = [0x7e5e48, 0xd6cab8, 0xe27d38, 0xd6893c][id]
  const mask = [0x1b1213, 0xcac0b2, 0x38221e, 0x301e16][id]
  const cream = [0xdfd0b6, 0xe8e0d4, 0xe6d2b4, 0xe6d8be][id]

  // ============================================================================
  // 1. CHASSIS, TAPERED FORMULA NOSE, TUBULAR BUMPER, GRILLE, HEADLIGHTS,
  //    EXPOSED DOUBLE-WISHBONE SUSPENSION & COILOVERS, UPSWEPT BRUSHED EXHAUSTS
  // ============================================================================
  node('chassis', 0, 0, 0)
  curMat = MAT_TRIM

  // Low flat carbon-slate floorpan & center frame rails (tucked strictly inside tapered nose!)
  oval(coal, 0, 0.25, 0.08, 0.44, 0.072, 1.10, 0, 0, 0, 0.40, 16, 0, MAT_TRIM)
  oval(gunmetal, 0, 0.34, 0.10, 0.38, 0.12, 1.00, 0, 0, 0, 0.46, 16, 0, MAT_METAL)

  // Sculpted aerodynamic Formula-kart tapered nose & cockpit cowl (clean rounded front snout, ZERO vertical pinch slit!)
  // Loft runs from rear bulkhead (v=0, z=+0.58) smoothly forward to rounded Formula snout (v=1, z=-1.49)
  bodywork = hero
  shell(
    paint,
    hero ? 40 : 24,
    hero ? 24 : 14,
    (u, v) => {
      const z = 0.58 - v * 2.07
      const snoutPinch = pow(Math.max(0, (v - 0.34) / 0.66), 1.24)
      const tipRound = sqrt(Math.max(0.06, 1 - pow(Math.max(0, (v - 0.85) / 0.15), 2.2) * 0.86))
      const rearRound = sqrt(Math.max(0.0004, 1 - pow(Math.max(0, (0.08 - v) / 0.08), 2.0)))
      const halfW = (0.58 - snoutPinch * 0.25) * tipRound * rearRound
      // Sleek forward-sloping Formula hood crown (y ~ 0.90 at dash -> 0.46 at rounded snout front)
      const noseSlope = Math.max(0, (v - 0.42) / 0.58)
      const topH = (0.74 - pow(noseSlope, 1.12) * 0.40) * (0.48 + 0.52 * tipRound) * (0.5 + 0.5 * rearRound)
      const botY = 0.24 + pow(v, 2.4) * 0.04
      const midY = botY + topH * 0.42
      const radY = topH * 0.58
      const cx = spow(sin(u), 0.72) * halfW
      const cy = midY + spow(cos(u), 0.76) * radY
      const cockpitMask =
        v > 0.10 && v < 0.45 && cos(u) > 0.2
          ? sin(((v - 0.10) / 0.35) * PI) * pow((cos(u) - 0.2) / 0.8, 1.2)
          : 0
      return [cx, cy - cockpitMask * 0.24, z]
    },
    MAT_LACQUER,
    true,
  )

  // Sculpted wraparound rear cowling / engine deck behind driver seat
  oval(paint, 0, 0.54, 0.88, 0.64, 0.28, 0.50, 0, -0.06, 0, 0.58, 22, 0, MAT_LACQUER)
  oval(paint, 0, 0.72, 0.78, 0.56, 0.20, 0.34, 0, 0.14, 0, 0.64, 18, 0, MAT_LACQUER)

  // Sleek low sculpted metallic side pods between front & rear wheels (keeping front wheel wells completely open!)
  for (const s of dirs) {
    oval(paint, s * 0.72, 0.41, 0.08, 0.24, 0.18, 0.56, 0, 0.04, s * 0.06, 0.50, 20, 0, MAT_LACQUER)
    oval(paint, s * 0.74, 0.50, 0.12, 0.20, 0.09, 0.44, 0, 0.04, s * 0.06, 0.56, 16, 0, MAT_LACQUER)
    // Recessed dark carbon side intake scoop
    oval(coal, s * 0.74, 0.41, -0.42, 0.15, 0.11, 0.08, 0, 0, s * 0.08, 0.46, 12, 0, MAT_TRIM)
    // Dark lower rub-rail sill along bottom edge of side pod
    oval(darkMetal, s * 0.76, 0.26, 0.06, 0.18, 0.055, 0.54, 0, 0, 0, 0.42, 12, 0, MAT_METAL)
  }

  // Beefy painted curved tubular front U-bumper bar visibly bolted to solid nose flank brackets (recolors with kartPaint!)
  const bumperPts: readonly (readonly [number, number, number])[] = [
    [-0.31, 0.28, -1.22],
    [-0.41, 0.29, -1.42],
    [-0.41, 0.32, -1.58],
    [-0.29, 0.365, -1.69],
    [-0.12, 0.375, -1.71],
    [0.12, 0.375, -1.71],
    [0.29, 0.365, -1.69],
    [0.41, 0.32, -1.58],
    [0.41, 0.29, -1.42],
    [0.31, 0.28, -1.22],
  ]
  polyTube(paint, bumperPts, [0.050, 0.053, 0.055, 0.056, 0.057, 0.057, 0.056, 0.055, 0.053, 0.050], 16, MAT_LACQUER)
  // Painted integrated rounded-trapezoid nose intake cowl lip smoothly capping front snout!
  oval(paint, 0, 0.375, -1.478, 0.255, 0.118, 0.072, 0, -0.14, 0, 0.44, 22, 0, MAT_LACQUER)
  for (const s of dirs) {
    // Solid bolted orange + chrome chassis side-flange mounting brackets locking U-bumper to nose flanks!
    oval(paint, s * 0.32, 0.285, -1.22, 0.088, 0.078, 0.095, 0, 0, 0, 0.52, 12, 0, MAT_LACQUER)
    oval(chrome, s * 0.38, 0.295, -1.22, 0.026, 0.026, 0.026, 0, 0, 0, 0.7, 8, 0, MAT_CHROME)
    tube(steel, [s * 0.24, 0.36, -1.67], [s * 0.21, 0.35, -1.40], 0.026, 0.026, 8, MAT_STEEL)
  }

  bodywork = false
  // Crisp recessed dark trapezoidal honeycomb/slatted front air-intake opening framed proudly inside the orange intake lip!
  oval(darkMetal, 0, 0.372, -1.515, 0.218, 0.088, 0.042, 0, -0.14, 0, 0.42, 20, 0, MAT_METAL)
  oval(coal, 0, 0.372, -1.538, 0.194, 0.072, 0.022, 0, -0.14, 0, 0.42, 18, 0, MAT_RUBBER)
  for (const gy of [-0.036, -0.012, 0.012, 0.036]) {
    tube(gunmetal, [-0.172, 0.372 + gy, -1.554], [0.172, 0.372 + gy, -1.554], 0.008, 0.008, 6, MAT_METAL)
  }
  for (const gx of [-0.135, -0.090, -0.045, 0.0, 0.045, 0.090, 0.135]) {
    tube(gunmetal, [gx, 0.320, -1.554], [gx, 0.424, -1.554], 0.007, 0.007, 6, MAT_METAL)
  }

  // Dark leather cockpit interior, wraparound bucket seat backrest & brushed-anodized windscreen base bezel
  oval(leatherDark, 0, 0.56, 0.16, 0.48, 0.22, 0.54, 0, 0, 0, 0.72, 16, 0, MAT_LEATHER)
  oval(leatherDark, 0, 0.86, 0.50, 0.48, 0.42, 0.16, 0, -0.22, 0, 0.68, 18, 0, MAT_LEATHER)
  // Rolled leather cockpit bolster trim rim
  rim(0x3a2522, 0, 0.84, 0.42, 0.46, 0.26, 0.055, 0.32, 0, false, 22, MAT_LEATHER)
  // Sleek curved base gasket strip anchoring the curved smoked-glass mini aero windscreen ahead of steering wheel
  oval(darkMetal, 0, 0.825, -0.62, 0.35, 0.030, 0.072, 0, -0.36, 0, 0.62, 18, 0, MAT_METAL)

  // Twin Circular Vintage Chrome Headlights flanking the nose (glowing emissive bulb domes added in view.ts!)
  for (const s of dirs) {
    // Mounting stalk bracket
    tube(gunmetal, [s * 0.34, 0.58, -1.06], [s * 0.54, 0.62, -1.10], 0.028, 0.026, 10, MAT_METAL)
    // Polished chrome bullet bucket housing
    oval(chrome, s * 0.56, 0.635, -1.09, 0.138, 0.138, 0.145, 0, 0, s * 0.06, 0.88, 22, 0, MAT_CHROME)
    // Stepped polished chrome front bezel ring
    rim(chrome, s * 0.565, 0.635, -1.195, 0.128, 0.128, 0.026, 0, s * 0.06, false, 24, MAT_CHROME)
    // Recessed dark reflector ring behind lens
    oval(0x363a44, s * 0.565, 0.635, -1.18, 0.112, 0.112, 0.025, 0, 0, s * 0.06, 1, 16, 0, MAT_CHROME)
  }

  // ============================================================================
  // EXPOSED FRONT DOUBLE-WISHBONE SUSPENSION, KNUCKLES & WOUND COILOVER SHOCKS
  // (Flush anchored inside chassis & wheel upright — zero air gap!)
  // ============================================================================
  for (const s of dirs) {
    // Chassis mounting clevis brackets seated solidly into tapered nose bulkhead
    oval(darkMetal, s * 0.33, 0.29, -0.92, 0.068, 0.065, 0.26, 0, 0, 0, 0.5, 10, 0, MAT_METAL)
    oval(darkMetal, s * 0.35, 0.50, -0.92, 0.068, 0.060, 0.22, 0, 0, 0, 0.5, 10, 0, MAT_METAL)
    // Lower double-wishbone A-arm (rear + front legs anchored flush into chassis & lower ball joint)
    tube(gunmetal, [s * 0.28, 0.28, -0.74], [s * 0.84, 0.27, -0.92], 0.027, 0.024, 10, MAT_METAL)
    tube(gunmetal, [s * 0.26, 0.28, -1.10], [s * 0.84, 0.27, -0.92], 0.027, 0.024, 10, MAT_METAL)
    // Upper double-wishbone A-arm (rear + front legs anchored flush into chassis & upper ball joint)
    tube(steel, [s * 0.30, 0.50, -0.78], [s * 0.83, 0.48, -0.92], 0.023, 0.021, 10, MAT_STEEL)
    tube(steel, [s * 0.28, 0.50, -1.06], [s * 0.83, 0.48, -0.92], 0.023, 0.021, 10, MAT_STEEL)
    // Steering tie rod
    tube(chrome, [s * 0.28, 0.38, -0.82], [s * 0.84, 0.37, -0.84], 0.016, 0.016, 8, MAT_CHROME)
    // Forged steel steering knuckle / upright + axle stub + ventilated brake rotor + mechanical ball-joint hex bolts!
    tube(darkMetal, [s * 0.84, 0.255, -0.92], [s * 0.83, 0.495, -0.92], 0.048, 0.044, 10, MAT_METAL)
    oval(chrome, s * 0.83, 0.508, -0.92, 0.030, 0.022, 0.030, 0, 0, 0, 0.5, 8, 0, MAT_CHROME)
    oval(chrome, s * 0.84, 0.242, -0.92, 0.030, 0.022, 0.030, 0, 0, 0, 0.5, 8, 0, MAT_CHROME)
    oval(bronze, s * 0.41, 0.585, -0.92, 0.036, 0.030, 0.040, 0, 0, 0, 0.55, 8, 0, MAT_BRONZE)
    tube(steel, [s * 0.80, 0.375, -0.92], [s * 1.01, 0.375, -0.92], 0.048, 0.048, 10, MAT_STEEL)
    oval(0x4b515e, s * 0.85, 0.375, -0.92, 0.024, 0.165, 0.165, 0, 0, 0, 0.8, 16, 0, MAT_STEEL)

    // Angled Coilover Spring-Damper Unit locked flush into upper shock tower & lower A-arm clevis!
    const shockTop: readonly [number, number, number] = [s * 0.41, 0.575, -0.92]
    const shockBot: readonly [number, number, number] = [s * 0.72, 0.275, -0.92]
    const springStart: readonly [number, number, number] = [s * 0.47, 0.52, -0.92]
    const springEnd: readonly [number, number, number] = [s * 0.68, 0.315, -0.92]
    // Machined lower clevis lug clamping coilover directly onto lower wishbone arm
    oval(darkMetal, shockBot[0], shockBot[1], shockBot[2], 0.042, 0.034, 0.044, 0, 0, 0, 0.5, 8, 0, MAT_METAL)
    // Central polished chrome damper shaft + upper shock canister body
    tube(chrome, shockTop, shockBot, 0.018, 0.018, 8, MAT_CHROME)
    tube(gunmetal, shockTop, [s * 0.54, 0.455, -0.92], 0.034, 0.032, 10, MAT_METAL)
    // Anodized spring perch collars
    oval(bronze, springStart[0], springStart[1], springStart[2], 0.054, 0.024, 0.054, s * -0.78, 0, 0, 0.6, 12, 0, MAT_BRONZE)
    oval(bronze, springEnd[0], springEnd[1], springEnd[2], 0.054, 0.024, 0.054, s * -0.78, 0, 0, 0.6, 12, 0, MAT_BRONZE)
    // Actual 3D helical wound coil spring!
    coilSpring(hero ? 0xe06a1c : chrome, springStart, springEnd, 0.048, 0.013, 6, hero ? MAT_METAL : MAT_CHROME)

    // Rear axle tube, upper/lower trailing suspension arms & rear coilover visible behind rear side pod
    tube(darkMetal, [s * 0.46, 0.445, 0.88], [s * 1.00, 0.445, 0.88], 0.054, 0.054, 10, MAT_METAL)
    tube(gunmetal, [s * 0.48, 0.30, 0.46], [s * 0.86, 0.34, 0.88], 0.028, 0.026, 8, MAT_METAL)
    tube(steel, [s * 0.48, 0.54, 0.62], [s * 0.86, 0.54, 0.88], 0.022, 0.020, 8, MAT_STEEL)
    coilSpring(hero ? 0xe06a1c : steel, [s * 0.62, 0.62, 0.82], [s * 0.82, 0.36, 0.88], 0.040, 0.011, 5, MAT_METAL)
    // Compact red racing taillight pods tucked under rear deck
    oval(darkMetal, s * 0.48, 0.56, 1.34, 0.14, 0.075, 0.06, 0, 0, 0, 0.55, 12, 0, MAT_METAL)
    oval(red, s * 0.48, 0.56, 1.375, 0.115, 0.055, 0.035, 0, 0, 0, 0.55, 12, 0, MAT_GLASS)
  }

  // Rear diffuser skid plate under rear cowl
  oval(coal, 0, 0.30, 1.24, 0.56, 0.09, 0.16, 0, 0, 0, 0.42, 14, 0, MAT_TRIM)

  // ============================================================================
  // UPSWEPT BRUSHED-STEEL EXHAUST PIPES WITH RIVETED HEAT-SHIELD MUFFLER COLLARS
  // ============================================================================
  for (const s of dirs) {
    // Curved tubular steel exhaust header rising dramatically up and back behind rear flank!
    const pipePts: readonly (readonly [number, number, number])[] = [
      [s * 0.48, 0.42, 0.70],
      [s * 0.62, 0.50, 0.88],
      [s * 0.69, 0.64, 1.06],
      [s * 0.74, 0.79, 1.25],
      [s * 0.79, 0.94, 1.45],
    ]
    polyTube(steel, pipePts, [0.064, 0.068, 0.072, 0.074, 0.072], 14, MAT_STEEL)
    // Brushed stainless cylindrical muffler canister around upper upswept pipe (with warm straw-bronze heat patina!)
    tube(0xbec4ce, [s * 0.68, 0.62, 1.04], [s * 0.73, 0.75, 1.21], 0.104, 0.106, 16, MAT_STEEL)
    tube(0xb69c82, [s * 0.73, 0.75, 1.21], [s * 0.76, 0.84, 1.33], 0.106, 0.108, 16, MAT_STEEL)
    // Twin dark riveted heat-shield clamping bands + actual 3D steel rivets around the muffler barrel!
    tube(gunmetal, [s * 0.70, 0.67, 1.11], [s * 0.715, 0.705, 1.155], 0.114, 0.114, 16, MAT_METAL)
    tube(gunmetal, [s * 0.735, 0.77, 1.24], [s * 0.75, 0.805, 1.285], 0.116, 0.116, 16, MAT_METAL)
    if (hero) {
      for (const band of [
        [s * 0.708, 0.688, 1.132],
        [s * 0.742, 0.788, 1.262],
      ] as const) {
        for (let rv = 0; rv < 6; rv++) {
          const a = (rv / 6) * tau
          oval(
            chrome,
            band[0] + cos(a) * 0.118,
            band[1] + sin(a) * 0.085,
            band[2] - sin(a) * 0.075,
            0.015,
            0.015,
            0.015,
            0,
            0,
            0,
            0.7,
            6,
            0,
            MAT_CHROME,
          )
        }
      }
    }
    // Heat-blued chamfered stainless exhaust tailpipe tip & dark soot-lined inner bore
    tube(0x8894b0, [s * 0.77, 0.88, 1.38], [s * 0.80, 0.96, 1.48], 0.076, 0.088, 16, MAT_CHROME)
    oval(coal, s * 0.802, 0.962, 1.482, 0.068, 0.068, 0.025, s * -0.14, -0.62, 0, 1, 14, 0, MAT_RUBBER)
  }

  // ============================================================================
  // REALISTIC 3-SPOKE RACING STEERING WHEEL & FURRED DRIVER TORSO/ARMS/PAWS
  // ============================================================================
  // Steering column shaft
  tube(darkMetal, [0, 0.72, -0.68], [0, 1.06, -0.44], 0.042, 0.038, 12, MAT_METAL)
  // Chunky matte-leather steering wheel rim
  rim(0x1f1e26, 0, 1.08, -0.42, 0.34, 0.32, 0.046, -0.52, 0, false, 28, MAT_LEATHER)
  // 3 metallic racing spokes (left, right, bottom) + center metallic boss
  tube(gunmetal, [-0.30, 1.08, -0.42], [0.30, 1.08, -0.42], 0.026, 0.026, 8, MAT_METAL)
  tube(gunmetal, [0, 1.08, -0.42], [0, 0.82, -0.55], 0.028, 0.024, 8, MAT_METAL)
  oval(steel, 0, 1.08, -0.41, 0.095, 0.095, 0.045, 0, -0.52, 0, 0.85, 14, 0, MAT_STEEL)
  oval(coal, 0, 1.08, -0.39, 0.055, 0.055, 0.032, 0, -0.52, 0, 1, 12, 0, MAT_TRIM)

  // Furred driver torso, shoulders, arms & gripping paws (matches Pixar fur continuity from reference.jpg!)
  curMat = MAT_FUR
  if (hero || shiba) {
    // Full fluffy furred body & warm chest patch (no toy plastic shirt!)
    oval(fur, 0, 1.02, 0.08, 0.44, 0.50, 0.36, 0, 0.06, 0, 0.92, 22, 0.06, MAT_FUR)
    oval(cream, 0, 1.00, -0.14, 0.30, 0.36, 0.16, 0, 0.08, 0, 0.94, 18, 0, MAT_FUR)
    // Subtle fur shoulder/leg haunches seated naturally in cockpit
    for (const s of dirs) {
      oval(fur, s * 0.34, 0.82, -0.02, 0.18, 0.22, 0.30, 0, 0.14, s * 0.12, 0.9, 14, 0, MAT_FUR)
      // Furred upper arm reaching forward to grip steering wheel
      tube(fur, [s * 0.38, 1.18, 0.02], [s * 0.33, 1.14, -0.34], 0.145, 0.105, 14, MAT_FUR)
      // Soft lighter cuff / fur forearm blend + gripping paw wrapped around wheel rim
      oval(hero ? mask : cream, s * 0.33, 1.12, -0.41, 0.105, 0.105, 0.12, 0, 0, 0, 0.9, 14, 0, MAT_FUR)
      oval(hero ? 0x3a2b28 : furMid, s * 0.27, 1.14, -0.44, 0.06, 0.075, 0.08, 0, 0, 0, 0.9, 10, 0, MAT_FUR)
    }
  } else {
    // Rivals #1 & #2 wear sporty racing jackets with furred paws gripping the wheel
    oval(id === 1 ? 0x1b6ed6 : 0xd6364e, 0, 1.02, 0.08, 0.44, 0.50, 0.36, 0, 0.06, 0, 0.92, 18, 0.06, MAT_CLOTH)
    for (const s of dirs) {
      tube(light, [s * 0.38, 1.18, 0.02], [s * 0.33, 1.14, -0.34], 0.135, 0.10, 12, MAT_CLOTH)
      oval(fur, s * 0.33, 1.12, -0.41, 0.105, 0.105, 0.12, 0, 0, 0, 0.9, 12, 0, MAT_FUR)
    }
  }

  // Wrapped layered red fabric scarf collar snug around neck (hero = signature crimson red!)
  const silk = [red, 0xf6ce30, 0x3d38b5, 0xd83226][id]
  const silkDark = [0x921818, 0xc99c18, 0x26207e, 0x961e16][id]
  if (hero) {
    // Rich folded two-tier red scarf wrap around neck
    oval(silkDark, 0, 1.36, 0.05, 0.48, 0.16, 0.43, 0.04, 0.06, 0, 0.78, 22, 0, MAT_CLOTH)
    oval(silk, 0, 1.41, 0.02, 0.52, 0.15, 0.46, -0.05, 0.08, 0, 0.76, 24, 0, MAT_CLOTH)
    // Draped front scarf fold resting over chest
    oval(silk, -0.08, 1.29, -0.24, 0.24, 0.14, 0.15, 0.22, 0.22, 0, 0.82, 16, 0, MAT_CLOTH)
    oval(silkDark, -0.34, 1.40, 0.28, 0.15, 0.14, 0.16, 0, 0, 0, 0.85, 14, 0, MAT_CLOTH)
  } else if (!shiba) {
    oval(silkDark, 0, 1.37, 0.06, 0.47, 0.15, 0.42, 0, 0, 0, 0.8, 16, 0, MAT_CLOTH)
    oval(silk, 0, 1.41, 0.04, 0.51, 0.14, 0.45, 0.05, 0, 0, 0.8, 16, 0, MAT_CLOTH)
  }

  // ============================================================================
  // 2. DYNAMIC FLOWING SPLIT RED FABRIC SCARF (`bandanna` node animated in view.ts)
  // ============================================================================
  node('bandanna', -0.30, 1.43, 0.22)
  curMat = MAT_CLOTH
  if (hero) {
    // Sculpted, thick waving split double-tail crimson cloth scarf clearly diverging into two wind-whipped ribbons!
    for (const j of [0, 1]) {
      const len = j ? 1.12 : 1.54
      const width = j ? 0.105 : 0.132
      shell(
        (_u, v) => (v > 0.84 ? silkDark : v < 0.14 ? silkDark : j === 1 && v > 0.50 ? 0xb81a18 : silk),
        14,
        28,
        (u, v) => {
          const flutterBroad = 0.66 + 0.48 * sin(v * PI * 0.72)
          const tipTaper = 1 - pow(Math.max(0, (v - 0.72) / 0.28), 1.45) * 0.72
          const ribbonW = width * flutterBroad * tipTaper
          const thick = 0.024 * (1 - v * 0.32)
          const sideX = -(0.16 + v * (j ? 0.66 : 1.04)) + 0.09 * sin(v * 6.8 + j * 2.2) * v
          const elevY = (j ? 0.14 : 0.56) * pow(v, 0.84) + 0.115 * sin(v * 8.0 + j * 2.1) * v
          const curl = 0.032 * sin(u * 2 + v * 5.2) * v
          return [
            sideX + thick * sin(u) + curl,
            elevY + ribbonW * cos(u),
            len * v + 0.028 * sin(u * 2) * v,
          ]
        },
        MAT_CLOTH,
        true,
      )
    }
  } else if (!shiba) {
    // Sleek compact tucked racing scarf tails on rivals #1 & #2 (no awkward stiff sideways banners!)
    shell(
      (_u, v) => (v < 0.18 ? silkDark : silk),
      10,
      16,
      (u, v) => {
        const ribbonW = 0.13 * (0.8 + 0.3 * sin(v * PI))
        return [-0.08 - 0.16 * v + 0.016 * sin(u), 0.04 * v + ribbonW * cos(u), 0.82 * v]
      },
      MAT_CLOTH,
      true,
    )
  } else {
    oval(cream, 0, -0.35, 0.08, 0.02, 0.02, 0.02, 0, 0, 0, 1, 6, 0, MAT_FUR)
  }

  // ============================================================================
  // 3. LUSH RINGED RACCOON TAIL / CURLY SHIBA TAIL (cleanly below waving red scarf!)
  // ============================================================================
  if (hero) {
    node('tail', -0.34, 0.84, 0.54)
    curMat = MAT_FUR
    // Plush relaxed ringed raccoon tail streaming backward cleanly below the crimson scarf (smooth plush normals!)
    shell(
      (_u, v) => {
        const ring = Math.floor(v * 7.2) % 2 === 0
        return ring ? 0x352520 : 0xd7b690
      },
      28,
      46,
      (u, v) => {
        const bulge = 0.155 + 0.135 * sin(pow(v, 0.72) * PI * 0.92)
        const fluff = 1 + 0.018 * sin(u * 8 + v * 16)
        const r = bulge * fluff * sqrt(Math.max(0.0004, 1 - pow(v * 0.999, 7)))
        const cx = -0.60 * v + 0.08 * v * v
        const cy = 0.12 * v + 0.24 * sin(v * PI * 0.88)
        const cz = 0.94 * v - 0.08 * v * v
        return [cx - r * sin(u), cy + r * cos(u) * 0.96, cz - r * sin(u) * 0.30 - r * cos(u) * 0.18 * v]
      },
      MAT_FUR,
      true,
    )
  } else if (shiba) {
    // Classic curled fluffy golden-cream Shiba Inu tail!
    node('tail', -0.18, 0.94, 0.46)
    curMat = MAT_FUR
    shell(
      (_u, v) => (v > 0.65 ? cream : fur),
      16,
      28,
      (u, v) => {
        const ang = v * PI * 1.15
        const r = (0.14 + 0.05 * sin(v * PI)) * sqrt(Math.max(0.001, 1 - pow(v * 0.99, 6)))
        const cx = -0.22 * v
        const cy = 0.34 * sin(ang) + 0.16 * v
        const cz = 0.34 * (1 - cos(ang)) + 0.18 * v
        return [cx + r * cos(u), cy + r * sin(u), cz + r * sin(u) * 0.3]
      },
      MAT_FUR,
      true,
    )
  } else if (id === 1) {
    node('tail', 0, 1.02, 0.64)
    oval(white, 0, 0.06, 0.10, 0.24, 0.22, 0.22, 0, 0, 0, 1, 14, 0, MAT_FUR)
  } else if (id === 2) {
    node('tail', -0.24, 0.96, 0.46)
    shell(
      (_u, v) => (v > 0.68 ? cream : fur),
      16,
      26,
      (u, v) => {
        const r = (0.15 + 0.10 * sin(v * PI * 0.88)) * sqrt(Math.max(0.001, 1 - pow(v * 0.99, 6)))
        return [-0.65 * v - r * sin(u), 0.18 * v + 0.44 * v * v + r * cos(u), 0.78 * v - r * sin(u) * 0.4]
      },
      MAT_FUR,
      true,
    )
  }

  // ============================================================================
  // 4. EXPRESSIVE SCULPTED PIXAR DRIVER HEADS
  //    (#0 Hero Raccoon with Oversized Eye-Mounted Chrome Aviator Goggles,
  //     #3 Joyful Shiba Inu, #1 Rabbit, #2 Fox)
  // ============================================================================
  node('head', 0, 1.48, 0.02)
  curMat = MAT_FUR

  if (hero) {
    // Organic fluffy raccoon cranium (slightly wider through fluffy cheek-jowls, tapered crown)
    shell(
      (u, v) => {
        const frontFace = cos(u) < -0.15
        const topHead = v > 0.56
        const stripe = frontFace && topHead && abs(sin(u)) < 0.24
        if (stripe) return 0x4b352c
        return v > 0.72 ? furMid : fur
      },
      44,
      28,
      (u, v) => {
        const a = (v - 0.5) * (PI - 0.0001)
        const k = spow(cos(a), 0.92)
        // Broaden slightly across lower-mid cheeks for authentic fluffy raccoon silhouette
        const cheekFlare = 1 + 0.16 * Math.exp(-pow((v - 0.42) / 0.18, 2)) * pow(abs(sin(u)), 1.4)
        const furRuff = 1 + 0.018 * sin(u * 14 + v * 10) * (1 - abs(sin(a)))
        const X = 0.76 * k * spow(sin(u), 0.92) * cheekFlare * furRuff
        const Y = 0.56 + 0.64 * spow(sin(a), 0.92)
        const Z = 0.67 * k * spow(cos(u), 0.92) * furRuff
        return [X, Y, Z]
      },
      MAT_FUR,
      true,
    )

    // Layered fluffy cheek-tuft puffs fanning out on both sides (Pixar silhouette breakup!)
    for (const s of dirs) {
      oval(cream, s * 0.58, 0.38, -0.22, 0.36, 0.22, 0.28, s * 0.20, 0, -s * 0.36, 0.92, 22, 0.14, MAT_FUR)
      oval(furMid, s * 0.78, 0.42, -0.06, 0.22, 0.13, 0.18, s * 0.32, 0, -s * 0.15, 0.88, 16, 0.25, MAT_FUR)
      oval(cream, s * 0.74, 0.30, -0.14, 0.21, 0.11, 0.18, s * 0.42, 0, -s * 0.22, 0.88, 16, 0.22, MAT_FUR)
      // Forehead warm cream brow ridge above bandit mask
      oval(cream, s * 0.34, 0.74, -0.44, 0.30, 0.15, 0.18, -s * 0.28, 0, -s * 0.42, 0.86, 20, 0, MAT_FUR)
      // Signature raccoon dark-umber bandit mask framing each eye
      oval(mask, s * 0.35, 0.54, -0.47, 0.37, 0.23, 0.22, -s * 0.22, 0, -s * 0.42, 0.84, 28, 0, MAT_FUR)

      // Perky triangular raccoon ears: dark outer rim, fluffy cream edge, warm dusky-rose inner ear!
      const earX = s * 0.53
      const earTilt = -s * 0.44
      oval(mask, earX, 1.04, 0.02, 0.23, 0.34, 0.15, earTilt, 0.08, 0, 0.76, 22, 0.34, MAT_FUR)
      oval(cream, earX, 1.03, -0.035, 0.20, 0.30, 0.125, earTilt, 0.08, 0, 0.76, 20, 0.34, MAT_FUR)
      oval(0xd88b7c, earX, 1.01, -0.075, 0.13, 0.21, 0.085, earTilt, 0.08, 0, 0.78, 16, 0.30, MAT_FUR)

      // Expressive Pixar raccoon eyes (crisp soft-ivory sclera, warm amber-chestnut iris, glossy pupil & upper lash brow)
      const ex = s * 0.28
      oval(0x191216, ex, 0.625, -0.668, 0.132, 0.068, 0.072, -s * 0.12, 0, -s * 0.22, 0.9, 16, 0, MAT_TRIM)
      oval(0xf0ebe0, ex, 0.555, -0.662, 0.126, 0.132, 0.068, 0, 0, -s * 0.22, 1, 20, 0, MAT_GLASS)
      oval(0x94521e, ex, 0.545, -0.704, 0.090, 0.098, 0.048, 0, 0, -s * 0.20, 1, 18, 0, MAT_GLASS)
      oval(0x130e14, ex, 0.555, -0.728, 0.056, 0.064, 0.036, 0, 0, -s * 0.20, 1, 16, 0, MAT_GLASS)
      oval(0xffffff, ex - 0.030, 0.595, -0.758, 0.030, 0.032, 0.015, 0, 0, 0, 1, 10, 0, MAT_GLASS)
      oval(0xffe8ba, ex + 0.028, 0.515, -0.752, 0.016, 0.016, 0.012, 0, 0, 0, 1, 8, 0, MAT_GLASS)
    }

    // Protruding fluffy cream snout, wet black button nose & clear confident Pixar racing smile!
    oval(cream, 0, 0.32, -0.60, 0.34, 0.23, 0.24, 0, 0.08, 0, 0.94, 28, 0.12, MAT_FUR)
    for (const s of dirs) {
      oval(0xf4e8d2, s * 0.12, 0.34, -0.74, 0.145, 0.095, 0.10, 0, 0, 0, 0.94, 16, 0, MAT_FUR)
    }
    // Lower chin & clearly sculpted upbeat curved smile protruding cleanly in front of muzzle
    oval(0xe4d2b6, 0, 0.21, -0.71, 0.17, 0.088, 0.115, 0, 0, 0, 0.92, 16, 0, MAT_FUR)
    polyTube(
      0x261618,
      [
        [-0.145, 0.290, -0.802],
        [-0.065, 0.244, -0.848],
        [0.045, 0.248, -0.852],
        [0.155, 0.308, -0.796],
      ],
      [0.015, 0.018, 0.018, 0.015],
      10,
      MAT_TRIM,
    )
    // Glossy dark button nose with crisp highlight
    oval(0x1b1518, 0, 0.405, -0.845, 0.108, 0.078, 0.072, 0, 0, 0, 0.85, 22, -0.24, MAT_GLASS)
    oval(0x8c7b78, -0.028, 0.435, -0.902, 0.028, 0.014, 0.01, 0, 0, 0, 1, 10, 0, MAT_GLASS)

    // OVERSIZED VINTAGE CHROME-BEZEL AVIATOR GOGGLES WORN OVER THE EYES!
    // Dark stitched leather wraparound strap around head + rear brass buckle
    oval(leatherStrap, 0, 0.60, 0.04, 0.785, 0.125, 0.67, 0, 0.04, 0, 0.42, 40, 0, MAT_LEATHER)
    oval(0x6e402a, 0, 0.60, 0.04, 0.792, 0.085, 0.678, 0, 0.04, 0, 0.38, 40, 0, MAT_LEATHER)
    oval(bronze, 0, 0.60, 0.71, 0.15, 0.115, 0.036, 0, 0, 0, 0.36, 14, 0, MAT_BRONZE)
    oval(leatherStrap, 0, 0.60, 0.735, 0.10, 0.068, 0.028, 0, 0, 0, 0.28, 12, 0, MAT_LEATHER)
    // Metallic hinged nose bridge between the two goggle lenses
    oval(chrome, 0, 0.62, -0.78, 0.11, 0.048, 0.044, 0, 0, 0, 0.7, 14, 0, MAT_CHROME)
    for (const s of dirs) {
      const gx = s * 0.295
      const gy = 0.585
      const gz = -0.725
      const yawG = -s * 0.25
      // Side chrome strap hinge & twin metallic leather rivets
      oval(steel, s * 0.66, 0.59, -0.44, 0.085, 0.12, 0.095, 0, 0, 0, 0.7, 12, 0, MAT_STEEL)
      oval(chrome, s * 0.735, 0.615, -0.44, 0.024, 0.024, 0.024, 0, 0, 0, 0.8, 8, 0, MAT_CHROME)
      oval(chrome, s * 0.735, 0.565, -0.44, 0.024, 0.024, 0.024, 0, 0, 0, 0.8, 8, 0, MAT_CHROME)
      // Dark leather goggle cushion pad behind vintage brushed-gunmetal/chrome aviator frame
      rim(leatherDark, gx, gy, gz + 0.045, 0.242, 0.200, 0.060, 0.04, yawG, false, 28, MAT_LEATHER)
      // Satin brushed steel-gunmetal outer aviator bezel + crisp metallic chrome inner ring (matches reference.jpg!)
      rim(0x4a5260, gx, gy, gz - 0.012, 0.236, 0.195, 0.042, 0.04, yawG, false, 28, MAT_STEEL)
      rim(0xc8d2de, gx, gy, gz - 0.032, 0.214, 0.174, 0.018, 0.04, yawG, false, 24, MAT_CHROME)
    }
  } else if (shiba) {
    // ==========================================================================
    // JOYFUL UNIFIED SHIBA INU DRIVER (#3 IN EMERALD GREEN KART!)
    // Continuous sculpted head with flush Shiba cream cheeks & brow markings (zero floating blocks!)
    // ==========================================================================
    shell(
      (u, v) => {
        const frontFace = cos(u) < -0.05
        const sinAbs = abs(sin(u))
        // Classic Shiba cream urajiro mask smoothly covering lower cheeks, jaw & flush brow spots!
        const lowerMask = frontFace && (v < 0.44 + 0.10 * sinAbs * sinAbs)
        const browSpot = frontFace && v > 0.62 && v < 0.72 && sinAbs > 0.20 && sinAbs < 0.44
        if (lowerMask || browSpot) return cream
        return v > 0.70 ? furMid : fur
      },
      38,
      26,
      (u, v) => {
        const a = (v - 0.5) * (PI - 0.0001)
        const k = spow(cos(a), 0.92)
        // Broaden naturally through plush Shiba cheeks (integrated seamlessly into head silhouette!)
        const cheekFlare = 1 + 0.17 * Math.exp(-pow((v - 0.39) / 0.17, 2)) * pow(abs(sin(u)), 1.35)
        const X = 0.72 * k * spow(sin(u), 0.92) * cheekFlare
        const Y = 0.55 + 0.61 * spow(sin(a), 0.92)
        const Z = 0.64 * k * spow(cos(u), 0.92)
        return [X, Y, Z]
      },
      MAT_FUR,
      true,
    )
    for (const s of dirs) {
      // Softly blended cheek fur tuft
      oval(cream, s * 0.52, 0.36, -0.22, 0.28, 0.18, 0.24, s * 0.16, 0, -s * 0.34, 0.94, 18, 0.12, MAT_FUR)
      // Perky pointed triangular Shiba ears!
      const earX = s * 0.45
      const earTilt = -s * 0.32
      oval(fur, earX, 1.05, -0.02, 0.21, 0.35, 0.14, earTilt, 0.12, 0, 0.74, 20, 0.40, MAT_FUR)
      oval(cream, earX, 1.03, -0.06, 0.16, 0.28, 0.10, earTilt, 0.12, 0, 0.74, 18, 0.40, MAT_FUR)
      oval(0xe49c8c, earX, 1.00, -0.088, 0.10, 0.18, 0.065, earTilt, 0.12, 0, 0.76, 14, 0.36, MAT_FUR)
      // Bright cheerful dark Pixar eyes with crisp catchlights!
      const ex = s * 0.25
      oval(0x1b1318, ex, 0.55, -0.60, 0.095, 0.108, 0.055, 0, 0, -s * 0.22, 1, 18, 0, MAT_GLASS)
      oval(0xffffff, ex - 0.025, 0.59, -0.65, 0.030, 0.032, 0.014, 0, 0, 0, 1, 10, 0, MAT_GLASS)
      oval(0xffe8c2, ex + 0.022, 0.51, -0.646, 0.015, 0.015, 0.012, 0, 0, 0, 1, 8, 0, MAT_GLASS)
    }
    // Tapered happy cream Shiba snout, dark wet button nose & joyful curved open smile with pink tongue!
    oval(cream, 0, 0.34, -0.58, 0.31, 0.21, 0.24, 0, 0.06, 0, 0.94, 22, 0.16, MAT_FUR)
    oval(0x1c1518, 0, 0.435, -0.80, 0.092, 0.066, 0.064, 0, 0, 0, 0.86, 18, -0.22, MAT_GLASS)
    polyTube(
      0x2b161b,
      [
        [-0.14, 0.31, -0.735],
        [-0.06, 0.255, -0.785],
        [0.06, 0.255, -0.785],
        [0.14, 0.31, -0.735],
      ],
      [0.014, 0.016, 0.016, 0.014],
      8,
      MAT_TRIM,
    )
    oval(0x3a1820, 0, 0.24, -0.755, 0.12, 0.088, 0.048, 0, 0, 0, 0.86, 16, 0, MAT_TRIM)
    oval(0xf47078, 0, 0.205, -0.778, 0.082, 0.056, 0.040, 0, 0.18, 0, 0.9, 14, 0, MAT_TRIM)
    for (const s of dirs) {
      oval(0xfff5e2, s * 0.11, 0.34, -0.715, 0.135, 0.090, 0.085, 0, 0, 0, 0.94, 14, 0, MAT_FUR)
    }
  } else {
    // Rivals #1 (Rabbit) & #2 (Fox) with upgraded tactile rim-lit fur & Pixar proportions
    oval(fur, 0, 0.56, 0, 0.74, 0.63, 0.65, 0, 0, 0, 0.92, 32, 0.10, MAT_FUR)
    for (const s of dirs) {
      const earH = id === 1 ? 0.56 : 0.40
      const earX = s * (id === 1 ? 0.36 : 0.50)
      const earA = -s * (id === 1 ? 0.14 : 0.42)
      oval(id === 2 ? mask : fur, earX, 1.04, 0, 0.21, earH, 0.14, earA, 0, 0, 0.78, 20, 0.28, MAT_FUR)
      oval(id === 2 ? fur : cream, earX, 1.03, -0.048, 0.17, earH * 0.88, 0.11, earA, 0, 0, 0.78, 18, 0.28, MAT_FUR)
      oval(0xea8b7d, earX, 1.01, -0.085, 0.12, earH * 0.64, 0.08, earA, 0, 0, 0.78, 14, 0.24, MAT_FUR)
      oval(cream, s * 0.42, 0.34, -0.28, 0.34, 0.20, 0.28, s * 0.14, 0, -s * 0.35, 0.94, 18, 0, MAT_FUR)
      const ex = s * 0.27
      oval(0x1f151e, ex, 0.54, -0.63, 0.105, 0.128, 0.055, 0, 0, -s * 0.24, 1, 18, 0, MAT_GLASS)
      oval(0xffffff, ex - 0.028, 0.58, -0.68, 0.032, 0.034, 0.014, 0, 0, 0, 1, 10, 0, MAT_GLASS)
    }
    oval(cream, 0, 0.32, -0.58, 0.36, 0.22, 0.20, 0, 0, 0, 0.95, 22, 0.1, MAT_FUR)
    oval(0x281a22, 0, 0.40, -0.76, 0.095, 0.068, 0.062, 0, 0, 0, 0.86, 18, -0.24, MAT_GLASS)
  }

  // ============================================================================
  // 5. WIDE SCULPTED TREADED RACING TIRES & DEEP-DISH METALLIC BRONZE RIMS
  // ============================================================================
  bodywork = false
  for (const s of dirs) {
    for (const f of dirs) {
      const isFront = f < 0
      const R = isFront ? 0.375 : 0.445
      const halfW = isFront ? 0.265 : 0.315
      node('wheel_' + (isFront ? 'f' : 'r') + (s < 0 ? 'l' : 'r'), s * (isFront ? 1.05 : 1.08), R, isFront ? -0.92 : 0.88)
      curMat = MAT_RUBBER

      // TRUE HOLLOW TOROIDAL RACING TIRE: sleek crisp circumferential semi-slick rain grooves (zero chunky stripes!)
      // and open circular wheel cavity (r >= R*0.64) unveiling our recessed 5-spoke metallic bronze rims!
      shell(
        (u, v) => {
          const dCenter = abs(v - 0.5)
          const mainGroove = abs(dCenter - 0.115) < 0.020 || abs(dCenter - 0.225) < 0.017
          const fineSipe =
            dCenter > 0.14 &&
            dCenter < 0.29 &&
            sin(u * 38 + sign(v - 0.5) * dCenter * 24) > 0.84
          const dustyShoulder = dCenter > 0.27 && dCenter < 0.37
          const sidewall = dCenter >= 0.37
          return mainGroove ? 0x121318 : fineSipe ? 0x1b1d24 : dustyShoulder ? 0x3b383a : sidewall ? 0x24262e : 0x2f313b
        },
        hero ? 56 : 32,
        hero ? 28 : 18,
        (u, v) => {
          const t = (v - 0.5) * 2
          const at = abs(t)
          const dCenter = abs(v - 0.5)
          const grooveDepth = abs(dCenter - 0.115) < 0.018 || abs(dCenter - 0.225) < 0.015 ? 0.013 : 0
          const wallDrop = pow(at, 2.35)
          const r = (R - grooveDepth) * (1 - 0.36 * wallDrop)
          const beadTuck = at > 0.86 ? ((at - 0.86) / 0.14) * 0.036 : 0
          const x = sign(t) * (halfW * pow(at, 0.42) - beadTuck)
          return [x, -r * sin(u), r * cos(u)]
        },
        MAT_RUBBER,
        true,
      )

      // Concave 5-spoke deep-dish metallic bronze-gold racing rim (dark recessed barrel + gleaming raised bronze spokes!)
      rim(0x181a22, s * (halfW - 0.018), 0, 0, R * 0.70, R * 0.70, 0.034, 0, 0, true, 28, MAT_METAL)
      // Outer gleaming stepped metallic bronze rim lip
      rim(rimMetal, s * (halfW + 0.010), 0, 0, R * 0.65, R * 0.65, 0.038, 0, 0, true, 30, MAT_BRONZE)
      // Stepped mid dish bronze ring
      rim(rimDeep, s * (halfW - 0.048), 0, 0, R * 0.57, R * 0.57, 0.042, 0, 0, true, 26, MAT_BRONZE)
      // Deep dark recessed brake cavity behind spokes (creates crisp high-contrast 5-spoke silhouette!)
      oval(0x1a1b22, s * (halfW - 0.118), 0, 0, 0.026, R * 0.56, R * 0.56, 0, 0, 0, 0.85, 20, 0, MAT_METAL)
      // 5 bold sculpted concave metallic bronze spokes radiating from recessed center hub to outer lip + lug bolts!
      const spokeCol = hero ? 0xeab04e : rimMetal
      for (let k = 0; k < 5; k++) {
        const ang = (k * tau) / 5
        const ca = cos(ang)
        const sa = sin(ang)
        tube(
          spokeCol,
          [s * (halfW - 0.086), ca * R * 0.14, sa * R * 0.14],
          [s * (halfW - 0.026), ca * R * 0.59, sa * R * 0.59],
          isFront ? 0.030 : 0.036,
          isFront ? 0.024 : 0.030,
          8,
          MAT_BRONZE,
        )
        // Bright polished chrome lug bolt seated on center hub flange
        oval(
          chrome,
          s * (halfW - 0.056),
          ca * R * 0.21,
          sa * R * 0.21,
          0.025,
          0.025,
          0.025,
          0,
          0,
          0,
          0.7,
          8,
          0,
          MAT_CHROME,
        )
      }
      // Bronze center hub boss + chrome center cap & dark center lock nut
      oval(rimMetal, s * (halfW - 0.078), 0, 0, 0.044, R * 0.27, R * 0.27, 0, 0, 0, 0.85, 16, 0, MAT_BRONZE)
      oval(steel, s * (halfW - 0.052), 0, 0, 0.034, 0.072, 0.072, 0, 0, 0, 0.9, 14, 0, MAT_STEEL)
      oval(darkMetal, s * (halfW - 0.022), 0, 0, 0.016, 0.042, 0.042, 0, 0, 0, 0.85, 12, 0, MAT_METAL)

      // Inner wheel backing barrel (so front wheels look solid & mechanical from inside suspension view!)
      oval(darkMetal, -s * (halfW - 0.05), 0, 0, 0.032, R * 0.58, R * 0.58, 0, 0, 0, 0.9, 16, 0, MAT_METAL)
    }
  }
  return parts
}
