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
const MAT_RUBBER: MatProfile = [0.58, 0.02, 0.0]
const MAT_METAL: MatProfile = [0.28, 0.86, 0.22]
const MAT_CHROME: MatProfile = [0.09, 0.96, 0.65]
const MAT_BRONZE: MatProfile = [0.22, 0.88, 0.36]
const MAT_STEEL: MatProfile = [0.26, 0.90, 0.28]
const MAT_GLASS: MatProfile = [0.06, 0.08, 1.0]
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
  const bronze = 0xbf7f4e
  const bronzeDeep = 0x86561e
  const rimMetal = hero ? bronze : shiba ? 0xb4bcc8 : 0xd4a448
  const rimDeep = hero ? bronzeDeep : shiba ? 0x555c68 : 0x765824
  const red = 0xd62420

  // ============================================================================
  // The paintable front shell, grille and sidepods come from paddock.glb.
  // The frame, suspension, exhausts and rotating wheels stay procedural.
  // ============================================================================
  node('chassis', 0, 0, 0)
  curMat = MAT_TRIM

  // Low flat carbon-slate floorpan & center frame rails (tucked strictly inside tapered nose!)
  oval(coal, 0, 0.25, 0.08, 0.44, 0.072, 1.10, 0, 0, 0, 0.40, 16, 0, MAT_TRIM)
  oval(gunmetal, 0, 0.34, 0.10, 0.38, 0.12, 1.00, 0, 0, 0, 0.46, 16, 0, MAT_METAL)

  // Sculpted wraparound rear cowling / engine deck behind driver seat
  oval(paint, 0, 0.54, 0.88, 0.64, 0.28, 0.50, 0, -0.06, 0, 0.58, 22, 0, MAT_LACQUER)
  oval(paint, 0, 0.72, 0.78, 0.56, 0.20, 0.34, 0, 0.14, 0, 0.64, 18, 0, MAT_LACQUER)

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
  // Steering column meets the helm pivot in the imported model.
  // ============================================================================
  // Steering column shaft
  tube(darkMetal, [0, 0.72, -0.68], [0, 1.06, -0.44], 0.042, 0.038, 12, MAT_METAL)
  const silk = [red, 0xf6ce30, 0x3d38b5, 0x226e47][id]
  const silkDark = [0x921818, 0xc99c18, 0x26207e, 0x164430][id]
  // ============================================================================
  // 2. DYNAMIC FLOWING SPLIT RED FABRIC SCARF (`bandanna` node animated in view.ts)
  // ============================================================================
  if (!shiba) node('bandanna', -0.30, 1.43, 0.22)
  curMat = MAT_CLOTH
  if (hero) {
    // Sculpted, thick waving split double-tail crimson cloth scarf clearly diverging into two wind-whipped ribbons!
    for (const j of [0, 1]) {
      const len = j ? .976 : 1.398
      const width = j ? 0.072 : 0.103
      shell(
        (_u, v) => (v > 0.84 ? silkDark : v < 0.14 ? silkDark : j === 1 && v > 0.50 ? 0xb81a18 : silk),
        40,
        45,
        (u, v) => {
          const flutterBroad = 0.66 + 0.48 * sin(v * PI * 0.72)
          const tipTaper = 1 - pow(Math.max(0, (v - 0.72) / 0.28), 1.45) * 0.44
          const ribbonW = width * flutterBroad * tipTaper
          const thick = 0.017 * (1 - v * 0.32)
          const sideX = -(0.09 + v * (j ? 0.64 : 0.91)) + 0.09 * sin(v * 6.8 + j * 2.2) * v
          const elevY = (j ? .855 : .704) * pow(v, .84) + .116*sin(v*9.2 + j*2.1)*v
          const fray = pow(v, 14) * (.032 * sin(cos(u)*29) + .014 * sin(cos(u)*42))
          const curl = 0.025 * sin(cos(u) * 5.2 + v * 6.4) + 0.012 * sin(cos(u) * 9 + v * 10) * v
          return [
            sideX + thick * sin(u) + curl,
            elevY + ribbonW * cos(u) + .039*sin(v*15.5+j*2),
            len * v + .035 * cos(u) * v + .019 * sin(4*cos(u))*v*v + fray,
          ]
        },
        MAT_CLOTH,
        true,
      )
    }
  } else if (!shiba) {
    // Shiba wears only the close-fitting fabric collar from the GLB.
    shell(
      (_u, v) => (v < 0.18 ? silkDark : silk),
      10,
      16,
      (u, v) => {
        const ribbonW = 0.13 * (0.8 + 0.3 * sin(v * PI))
        return [-0.08 - 0.16 * v + 0.016 * sin(u), 0.04 * v + ribbonW * cos(u) + .039*sin(v*15.5), 0.82 * v]
      },
      MAT_CLOTH,
      true,
    )
  }

  // 5. WIDE SCULPTED TREADED RACING TIRES & DEEP-DISH METALLIC BRONZE RIMS
  // ============================================================================
  bodywork = false
  for (const s of dirs) {
    for (const f of dirs) {
      const isFront = f < 0
      const R = isFront ? 0.375 : 0.445
      const halfW = isFront ? 0.239 : 0.283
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
          return mainGroove ? 0x121318 : fineSipe ? 0x323034 : dustyShoulder ? 0x3b383a : sidewall ? 0x24262e : 0x434241
        },
        hero ? 96 : 40,
        hero ? 88 : 28,
        (u, v) => {
          const t = (v - 0.5) * 2
          const at = abs(t)
          const dCenter = abs(v - 0.5)
          const grooveDepth = abs(dCenter - 0.115) < .009 || abs(dCenter - .225) < .009 || dCenter < .006 ? .008 : 0
          const wallDrop = pow(at, 4.16)
          const r = (R - grooveDepth) * (1 - 0.36 * wallDrop)
          const beadTuck = at > 0.86 ? ((at - 0.86) / 0.14) * 0.036 : 0
          const x = sign(t) * (halfW * pow(at, 0.705) - beadTuck)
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
      const spokeCol = hero ? 0xcf8651 : rimMetal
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
