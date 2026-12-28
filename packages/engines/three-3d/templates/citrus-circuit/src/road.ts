import * as T from 'three'
import { pos, heading, bend, length, gate } from './race'
import { applyWorldBreakup, type CitrusTextures } from './textures'

const { PI, abs, min, max, sin } = Math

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

interface MeshAccumulator {
  p: number[]
  n: number[]
  c: number[]
  uv: number[]
  i: number[]
}

function newAcc(): MeshAccumulator {
  return { p: [], n: [], c: [], uv: [], i: [] }
}

function buildAccMesh(
  acc: MeshAccumulator,
  mat: T.Material,
  parent: T.Object3D,
  castShadow = true,
  receiveShadow = true,
): T.Mesh {
  const g = new T.BufferGeometry()
  g.setAttribute('position', new T.Float32BufferAttribute(acc.p, 3))
  g.setAttribute('normal', new T.Float32BufferAttribute(acc.n, 3))
  g.setAttribute('color', new T.Float32BufferAttribute(acc.c, 3))
  g.setAttribute('uv', new T.Float32BufferAttribute(acc.uv, 2))
  g.setIndex(acc.i)
  const m = new T.Mesh(g, mat)
  m.castShadow = castShadow
  m.receiveShadow = receiveShadow
  parent.add(m)
  return m
}

function stampGeo(
  acc: MeshAccumulator,
  src: T.BufferGeometry,
  origin: T.Matrix4,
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
  groundAo = 0.22,
  uvScale = 1,
) {
  const M = new T.Matrix4()
    .makeRotationFromEuler(new T.Euler(rx, ry, rz, 'YXZ'))
    .scale(new T.Vector3(sx, sy, sz))
    .setPosition(x, y, z)
    .premultiply(origin)
  const N = new T.Matrix3().getNormalMatrix(M)
  const v = new T.Vector3()
  const nv = new T.Vector3()
  const col = new T.Color(colHex)
  const start = acc.p.length / 3
  const P = src.getAttribute('position')
  const norm = src.getAttribute('normal')
  const U = src.getAttribute('uv')
  for (let j = 0; j < P.count; j++) {
    v.fromBufferAttribute(P, j)
    const localY = v.y
    v.applyMatrix4(M)
    acc.p.push(v.x, v.y, v.z)
    nv.fromBufferAttribute(norm, j).applyNormalMatrix(N).normalize()
    acc.n.push(nv.x, nv.y, nv.z)
    // Realistic bottom contact darkening / ground-splash grime + top sunlift
    const ao = (1 - groundAo) + groundAo * clamp01(localY + 0.55)
    acc.c.push(col.r * ao, col.g * ao, col.b * ao)
    if (U) {
      acc.uv.push(U.getX(j) * uvScale, U.getY(j) * uvScale)
    } else {
      acc.uv.push(v.x * 0.25 * uvScale, v.z * 0.25 * uvScale)
    }
  }
  if (src.index) {
    for (let j = 0; j < src.index.count; j++) acc.i.push(start + src.index.getX(j))
  } else {
    for (let j = 0; j < P.count; j++) acc.i.push(start + j)
  }
}

// Compute the 3D cross-section frame at track arc-length s (right vector, up normal, center point).
function trackFrame(s: number) {
  const c = pos(s, 0, 0)
  const rPt = pos(s, 1, 0)
  const fwd = pos(s + 1, 0, 0).sub(pos(s - 1, 0, 0)).normalize()
  const right = rPt.clone().sub(c).normalize()
  const up = new T.Vector3().crossVectors(fwd, right).normalize()
  if (up.y < 0) up.negate()
  return { c, right, up, fwd }
}

// Extrude a closed loop 3D profile along the track spline with clean face normals and UVs.
function buildTrackExtrusion(
  acc: MeshAccumulator,
  steps: number,
  profile: readonly { x: number; y: number; u: number; shade: number }[],
  vRepeatPerMeter: number,
  colorAtStep: (step: number, s: number, profIdx: number) => T.Color,
  flipWinding = false,
) {
  const segLen = length / steps
  const ring = profile.length
  const frames = Array.from({ length: steps + 1 }, (_, k) => trackFrame((k % steps) * segLen))
  const vA = new T.Vector3()
  const vB = new T.Vector3()
  const vC = new T.Vector3()
  const edge1 = new T.Vector3()
  const edge2 = new T.Vector3()
  const fNorm = new T.Vector3()

  for (let k = 0; k < steps; k++) {
    const f0 = frames[k]
    const f1 = frames[k + 1]
    const s0 = k * segLen
    const v0 = s0 * vRepeatPerMeter
    const v1 = (s0 + segLen) * vRepeatPerMeter
    for (let m = 0; m < ring - 1; m++) {
      const pA = profile[m]
      const pB = profile[m + 1]
      const colA = colorAtStep(k, s0, m)
      const colB = colorAtStep(k, s0, m + 1)
      const base = acc.p.length / 3

      // Four corners of this quad along segment [k, k+1], profile [m, m+1]
      const q0 = f0.c.clone().addScaledVector(f0.right, pA.x).addScaledVector(f0.up, pA.y)
      const q1 = f0.c.clone().addScaledVector(f0.right, pB.x).addScaledVector(f0.up, pB.y)
      const q2 = f1.c.clone().addScaledVector(f1.right, pA.x).addScaledVector(f1.up, pA.y)
      const q3 = f1.c.clone().addScaledVector(f1.right, pB.x).addScaledVector(f1.up, pB.y)

      vA.copy(q0); vB.copy(q1); vC.copy(q2)
      edge1.subVectors(vB, vA)
      edge2.subVectors(vC, vA)
      fNorm.crossVectors(edge1, edge2).normalize()
      if (flipWinding) fNorm.negate()

      const pts = [q0, q1, q2, q3]
      const uvs = [
        [pA.u, v0],
        [pB.u, v0],
        [pA.u, v1],
        [pB.u, v1],
      ]
      const cols = [colA, colB, colA, colB]
      const shades = [pA.shade, pB.shade, pA.shade, pB.shade]

      for (let t = 0; t < 4; t++) {
        acc.p.push(pts[t].x, pts[t].y, pts[t].z)
        acc.n.push(fNorm.x, fNorm.y, fNorm.z)
        acc.uv.push(uvs[t][0], uvs[t][1])
        acc.c.push(cols[t].r * shades[t], cols[t].g * shades[t], cols[t].b * shades[t])
      }
      if (flipWinding) {
        acc.i.push(base, base + 2, base + 1, base + 2, base + 3, base + 1)
      } else {
        acc.i.push(base, base + 1, base + 2, base + 2, base + 1, base + 3)
      }
    }
  }
}

export function buildTrackAndRoadside(scene: T.Scene, textures: CitrusTextures): { dispose(): void } {
  const disposables: Array<{ dispose(): void }> = []
  const rand = makeRand(4721)
  const group = new T.Group()
  scene.add(group)

  // --- 1. Multi-Strip PBR Asphalt Deck with Baked Corner Braking Rubber & Verge Dust ---
  const roadSteps = Math.ceil(length / 2.2)
  const roadSegLen = length / roadSteps
  const xs = [-6.22, -5.25, -2.85, 0, 2.85, 5.25, 6.22]
  const us = [0.0, 0.08, 0.27, 0.5, 0.73, 0.92, 1.0]
  const rp: number[] = []
  const rn: number[] = []
  const rc: number[] = []
  const ruv: number[] = []
  const ri: number[] = []
  const colsPerRow = xs.length

  for (let k = 0; k <= roadSteps; k++) {
    const s = (k % roadSteps) * roadSegLen
    const f = trackFrame(s)
    // Measure upcoming & current corner severity to lay authentic rubber braking & apex darkening.
    const kNow = bend(s)
    const kAhead = bend(s + 9)
    const curveLoad = clamp01(max(abs(kNow), abs(kAhead) * 0.85) * 28)
    const apexSign = Math.sign(abs(kNow) >= abs(kAhead) ? kNow : kAhead)
    const vCoord = (k * roadSegLen) / 14.5

    for (let j = 0; j < colsPerRow; j++) {
      const x = xs[j]
      // Subtle road camber (center 0.006m higher than outer gutter) without affecting kart physics
      const camber = (1 - Math.pow(x / 6.22, 2)) * 0.008
      const pt = f.c.clone().addScaledVector(f.right, x).addScaledVector(f.up, camber)
      rp.push(pt.x, pt.y, pt.z)
      rn.push(f.up.x, f.up.y, f.up.z)
      ruv.push(us[j], vCoord)

      // Racing groove & braking zone rubber darkening + warm dusty shoulder near curbs
      const isApexSide = apexSign !== 0 && Math.sign(x) === apexSign && abs(x) > 1.8 && abs(x) < 5.6
      const rubberDark = curveLoad * (isApexSide ? 0.16 : 0.07)
      const edgeDust = abs(x) > 5.2 ? 0.09 : 0
      const baseTone = 0.96 - rubberDark + 0.03 * sin(s * 0.17 + x * 0.3)
      rc.push(
        clamp01(baseTone + edgeDust * 0.65),
        clamp01(baseTone + edgeDust * 0.45),
        clamp01(baseTone - edgeDust * 0.25),
      )
    }
  }
  for (let k = 0; k < roadSteps; k++) {
    for (let j = 0; j < colsPerRow - 1; j++) {
      const a = k * colsPerRow + j
      const b = a + 1
      const c = a + colsPerRow
      const d = c + 1
      ri.push(a, b, c, c, b, d)
    }
  }
  const roadGeo = new T.BufferGeometry()
  roadGeo.setAttribute('position', new T.Float32BufferAttribute(rp, 3))
  roadGeo.setAttribute('normal', new T.Float32BufferAttribute(rn, 3))
  roadGeo.setAttribute('color', new T.Float32BufferAttribute(rc, 3))
  roadGeo.setAttribute('uv', new T.Float32BufferAttribute(ruv, 2))
  roadGeo.setIndex(ri)
  const roadMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.asphalt.map,
      normalMap: textures.asphalt.normalMap,
      normalScale: new T.Vector2(0.55, 0.55),
      roughnessMap: textures.asphalt.roughnessMap,
      roughness: 0.94,
      metalness: 0.0,
      vertexColors: true,
    }),
    { scale: 0.042, colorStrength: 0.09, roughStrength: 0.10, sunHighlightWarmth: 0.03 },
  )
  const roadMesh = new T.Mesh(roadGeo, roadMat)
  roadMesh.receiveShadow = true
  group.add(roadMesh)
  disposables.push(roadGeo, roadMat)

  // --- 2. Weathered Road Paint Markings (Edge Lines, Dashed Lanes, Checkered Finish, Starting Grid) ---
  const paintAcc = newAcc()
  const paintSteps = Math.ceil(length / 1.45)
  const paintSegLen = length / paintSteps

  function addFlatStrip(x0: number, x1: number, y: number, colHex: number, dashed = false) {
    const col = new T.Color(colHex)
    for (let k = 0; k < paintSteps; k++) {
      if (dashed && k % 7 > 2) continue
      const s0 = k * paintSegLen
      const s1 = (k + 1) * paintSegLen
      // Leave clean break right across the checkered start/finish line
      if (dashed && abs(((s0 - gate + length * 1.5) % length) - length * 0.5) < 2.2) continue
      const f0 = trackFrame(s0)
      const f1 = trackFrame(s1)
      const base = paintAcc.p.length / 3
      // Subtle weathered fade variation along the strip
      const wear = 0.84 + 0.14 * sin(s0 * 0.43 + x0)
      const pts = [
        f0.c.clone().addScaledVector(f0.right, x0).addScaledVector(f0.up, y),
        f0.c.clone().addScaledVector(f0.right, x1).addScaledVector(f0.up, y),
        f1.c.clone().addScaledVector(f1.right, x0).addScaledVector(f1.up, y),
        f1.c.clone().addScaledVector(f1.right, x1).addScaledVector(f1.up, y),
      ]
      for (let t = 0; t < 4; t++) {
        paintAcc.p.push(pts[t].x, pts[t].y, pts[t].z)
        paintAcc.n.push(f0.up.x, f0.up.y, f0.up.z)
        paintAcc.c.push(col.r * wear, col.g * wear, col.b * wear)
        paintAcc.uv.push(t % 2, (k + (t >= 2 ? 1 : 0)) * 0.35)
      }
      paintAcc.i.push(base, base + 1, base + 2, base + 2, base + 1, base + 3)
    }
  }
  for (const s of [-1, 1]) {
    addFlatStrip(s > 0 ? 5.76 : -5.94, s > 0 ? 5.94 : -5.76, 0.014, 0xded8c8, false)
    addFlatStrip(s > 0 ? 2.54 : -2.68, s > 0 ? 2.68 : -2.54, 0.014, 0xe8dec0, true)
  }

  // Painted starting grid brackets for the 4 racers (s = 0, 7, 11, 8; x = 0, -3.44, 0, +3.44)
  const gridSlots: readonly [number, number][] = [
    [0, 0],
    [7, -3.44],
    [11, 0],
    [8, 3.44],
  ]
  const unitBox = new T.BoxGeometry(1, 1, 1)
  const gridMat = new T.Matrix4()
  for (const [gs, gx] of gridSlots) {
    const p = pos(gs, gx, 0.015)
    gridMat.makeRotationY(heading(gs)).setPosition(p.x, p.y, p.z)
    // Front chalk stop bar + two side lane guide brackets
    stampGeo(paintAcc, unitBox, gridMat, 0xe5ddc8, 0, 0, -1.65, 2.25, 0.008, 0.16, 0, 0, 0, 0.05)
    for (const side of [-1, 1]) {
      stampGeo(paintAcc, unitBox, gridMat, 0xe5ddc8, side * 1.12, 0, -0.95, 0.14, 0.008, 1.48, 0, 0, 0, 0.05)
    }
  }
  // Weathered checkered start/finish line at s = gate (crisp warm-chalk & slate tiles embedded flush on road)
  const gateP = pos(gate, 0, 0.016)
  gridMat.makeRotationY(heading(gate)).setPosition(gateP.x, gateP.y, gateP.z)
  for (let j = -8; j < 8; j++) {
    for (let k = 0; k < 3; k++) {
      const isLight = (j + k) % 2 === 0
      const wearCol = isLight ? 0xece5d4 : 0x222a3a
      stampGeo(paintAcc, unitBox, gridMat, wearCol, 0.74 * (j + 0.5), 0, 0.74 * (k - 1), 0.74, 0.012, 0.74, 0, 0, 0, 0.04)
    }
  }

  // Use bright micro-textured plaster/chalk map for road paint so lane stripes, grid boxes & finish checkers stay crisp!
  const paintMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.stucco.map,
      normalMap: textures.asphalt.normalMap,
      normalScale: new T.Vector2(0.32, 0.32),
      roughnessMap: textures.stucco.roughnessMap,
      roughness: 0.88,
      metalness: 0.0,
      vertexColors: true,
    }),
    { scale: 0.14, colorStrength: 0.08, roughStrength: 0.08 },
  )
  const paintMesh = buildAccMesh(paintAcc, paintMat, group, false, true)
  disposables.push(paintMesh.geometry, paintMat)

  // --- 3. True 3D Beveled Concrete Racing Curbs (Both Sides) ---
  const curbAcc = newAcc()
  const curbSteps = Math.ceil(length / 1.85)
  const cRed = new T.Color(0xc83a2d)
  const cCream = new T.Color(0xe0d6c2)
  const tmpCol = new T.Color()

  // Left curb (seaward x < 0): outer -> top -> bevel -> gutter
  buildTrackExtrusion(
    curbAcc,
    curbSteps,
    [
      { x: -7.06, y: -0.22, u: 1.0, shade: 0.72 },
      { x: -6.92, y: 0.115, u: 0.78, shade: 0.94 },
      { x: -6.30, y: 0.115, u: 0.25, shade: 1.0 },
      { x: -6.06, y: 0.0, u: 0.0, shade: 0.84 },
    ],
    0.45,
    (step, s) => {
      const isRed = step % 2 === 0
      tmpCol.copy(isRed ? cRed : cCream)
      const scuff = clamp01(max(0, -bend(s) * 24)) * 0.18
      tmpCol.multiplyScalar(0.95 + 0.07 * sin(step * 1.9) - scuff)
      return tmpCol
    },
    false,
  )
  // Right curb (inland x > 0): gutter -> bevel -> top -> outer buried skirt
  buildTrackExtrusion(
    curbAcc,
    curbSteps,
    [
      { x: 6.06, y: 0.0, u: 0.0, shade: 0.84 },
      { x: 6.30, y: 0.115, u: 0.25, shade: 1.0 },
      { x: 6.92, y: 0.115, u: 0.78, shade: 0.94 },
      { x: 7.06, y: -0.22, u: 1.0, shade: 0.72 },
    ],
    0.45,
    (step, s) => {
      const isRed = step % 2 === 0
      tmpCol.copy(isRed ? cRed : cCream)
      const scuff = clamp01(max(0, bend(s) * 24)) * 0.18
      tmpCol.multiplyScalar(0.95 + 0.07 * sin(step * 2.3) - scuff)
      return tmpCol
    },
    false,
  )
  const curbMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.curb.map,
      normalMap: textures.curb.normalMap,
      normalScale: new T.Vector2(1.2, 1.2),
      roughnessMap: textures.curb.roughnessMap,
      roughness: 0.84,
      metalness: 0.02,
      vertexColors: true,
    }),
    { scale: 0.09, colorStrength: 0.08, roughStrength: 0.12 },
  )
  const curbMesh = buildAccMesh(curbAcc, curbMat, group, true, true)
  disposables.push(curbMesh.geometry, curbMat)

  // --- 4. Seaward Dressed Limestone Seawall Parapet & Inland Garden Retaining Wall ---
  const stoneAcc = newAcc()
  const wallSteps = Math.ceil(length / 2.6)
  const cStone = new T.Color(0xd8cbb4)

  // Seaward limestone seawall (deeply grounded -2.6m down into cliff so ZERO floating walls!)
  buildTrackExtrusion(
    stoneAcc,
    wallSteps,
    [
      { x: -8.35, y: -2.85, u: 0.0, shade: 0.52 },
      { x: -7.95, y: 0.48, u: 0.95, shade: 0.86 },
      { x: -8.04, y: 0.54, u: 1.04, shade: 0.96 },
      { x: -8.02, y: 0.66, u: 1.15, shade: 1.0 },
      { x: -7.08, y: 0.66, u: 1.48, shade: 1.0 },
      { x: -7.06, y: 0.54, u: 1.56, shade: 0.92 },
      { x: -7.12, y: 0.48, u: 1.62, shade: 0.82 },
      { x: -7.12, y: -0.25, u: 1.85, shade: 0.64 },
    ],
    0.26,
    (step) => {
      const v = 0.93 + 0.11 * sin(step * 1.37)
      return tmpCol.copy(cStone).multiplyScalar(v)
    },
    false,
  )

  // Inland low limestone garden retaining wall hugging the right curb
  buildTrackExtrusion(
    stoneAcc,
    wallSteps,
    [
      { x: 7.05, y: -0.35, u: 0.0, shade: 0.65 },
      { x: 7.08, y: 0.38, u: 0.45, shade: 0.88 },
      { x: 7.03, y: 0.47, u: 0.54, shade: 1.0 },
      { x: 7.64, y: 0.47, u: 0.84, shade: 0.98 },
      { x: 7.60, y: 0.36, u: 0.92, shade: 0.86 },
      { x: 7.68, y: -0.45, u: 1.25, shade: 0.62 },
    ],
    0.28,
    (step) => {
      const v = 0.94 + 0.10 * sin(step * 1.71 + 2.0)
      return tmpCol.copy(cStone).multiplyScalar(v)
    },
    false,
  )

  // Stone coping piers & roadside bollard bases along the wall
  const pierGeo = new T.BoxGeometry(1, 1, 1)
  const capGeo = new T.CylinderGeometry(0.92, 1.0, 1, 10)
  const origin = new T.Matrix4()
  const postInterval = 4.4
  for (let s = 0; s < length; s += postInterval) {
    // Seaward stone balustrade piers every ~8.8m
    if (Math.round(s / postInterval) % 2 === 0) {
      const pt = pos(s, -7.56, 0)
      origin.makeRotationY(heading(s)).setPosition(pt.x, pt.y, pt.z)
      const jitterH = 0.96 + rand() * 0.08
      stampGeo(stoneAcc, pierGeo, origin, 0xd8cab2, 0, 0.72 * jitterH, 0, 0.56, 0.52 * jitterH, 0.56, 0, 0, 0, 0.18, 0.5)
      stampGeo(stoneAcc, pierGeo, origin, 0xe4d9c4, 0, 1.01 * jitterH, 0, 0.64, 0.11, 0.64, 0, 0, 0, 0.08, 0.5)
    }
    // Inland stone garden plinths every ~8.8m
    if (Math.round(s / postInterval) % 2 === 1) {
      const ptR = pos(s, 7.36, 0)
      origin.makeRotationY(heading(s)).setPosition(ptR.x, ptR.y, ptR.z)
      stampGeo(stoneAcc, pierGeo, origin, 0xd6c7ae, 0, 0.48, 0, 0.48, 0.46, 0.48, 0, 0, 0, 0.2, 0.45)
      stampGeo(stoneAcc, capGeo, origin, 0xe2d6bf, 0, 0.75, 0, 0.25, 0.11, 0.25, 0, 0, 0, 0.08, 0.4)
    }
  }

  const masonryMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.masonry.map,
      normalMap: textures.masonry.normalMap,
      normalScale: new T.Vector2(1.35, 1.35),
      roughnessMap: textures.masonry.roughnessMap,
      roughness: 0.92,
      metalness: 0.02,
      vertexColors: true,
    }),
    { scale: 0.065, colorStrength: 0.11, roughStrength: 0.14 },
  )
  const stoneMesh = buildAccMesh(stoneAcc, masonryMat, group, true, true)
  disposables.push(stoneMesh.geometry, masonryMat)

  // --- 5. Coastal Painted Timber/Iron Guardrails, Corner Chevron Signs, Drainage Grates & Tire Barriers ---
  const railAcc = newAcc()
  const metalAcc = newAcc()
  const tireAcc = newAcc()

  const cyl10 = new T.CylinderGeometry(1, 1, 1, 10)
  const tireTorus = new T.TorusGeometry(0.36, 0.155, 8, 16)
  tireTorus.rotateX(PI / 2)

  for (let s = 0; s < length; s += postInterval) {
    const stepIdx = Math.round(s / postInterval)
    // Seaward safety railing mounted atop the limestone seawall
    const pL = pos(s, -7.42, 0)
    origin.makeRotationY(heading(s)).setPosition(pL.x, pL.y, pL.z)
    const railSpan = postInterval + 0.18
    // Double coastal painted timber/metal rail (cream-white upper, Aegean teal lower trim)
    stampGeo(railAcc, unitBox, origin, 0xe4dccb, 0, 0.96, 0, 0.14, 0.11, railSpan, 0, 0, 0, 0.12)
    stampGeo(railAcc, unitBox, origin, 0xd8d0be, 0, 0.74, 0, 0.11, 0.08, railSpan, 0, 0, 0, 0.16)
    if (stepIdx % 2 === 1) {
      // Intermediate Aegean-teal steel stanchion between stone piers
      stampGeo(metalAcc, cyl10, origin, 0x186d78, 0, 0.80, 0, 0.075, 0.42, 0.075, 0, 0, 0, 0.16)
      stampGeo(metalAcc, cyl10, origin, 0xd4a44a, 0, 1.03, 0, 0.09, 0.06, 0.09, 0, 0, 0, 0.06)
    }

    // Inland painted timber rail atop garden wall
    const pR = pos(s, 7.36, 0)
    origin.makeRotationY(heading(s)).setPosition(pR.x, pR.y, pR.z)
    stampGeo(railAcc, unitBox, origin, 0xe1d7c4, 0, 0.66, 0, 0.13, 0.10, railSpan, 0, 0, 0, 0.14)
    if (stepIdx % 2 === 0) {
      stampGeo(railAcc, cyl10, origin, 0xcab898, 0, 0.56, 0, 0.095, 0.34, 0.095, 0, 0, 0, 0.22)
      stampGeo(metalAcc, cyl10, origin, 0xdba038, 0, 0.75, 0, 0.105, 0.07, 0.105, 0, 0, 0, 0.08)
    }

    // High-readability 3D beveled corner chevron signboards on outside of corners (bend * side < -0.025)
    for (const side of [-1, 1]) {
      if (bend(s) * side < -0.025 && stepIdx % 2 === 0) {
        const sp = pos(s, side * 7.62, 0)
        origin.makeRotationY(heading(s)).setPosition(sp.x, sp.y, sp.z)
        const yawSign = -side * 0.42
        // Grounded dark galvanized steel twin posts
        stampGeo(metalAcc, cyl10, origin, 0x2e394a, 0, 1.38, -0.34, 0.065, 2.0, 0.065, 0, 0, 0, 0.22)
        stampGeo(metalAcc, cyl10, origin, 0x2e394a, 0, 1.38, 0.34, 0.065, 2.0, 0.065, 0, 0, 0, 0.22)
        // Local frame rotated cleanly with the signboard so face & chevron bars stay flush on both left/right turns
        const boardOrigin = origin
          .clone()
          .multiply(new T.Matrix4().makeTranslation(0, 1.92, 0))
          .multiply(new T.Matrix4().makeRotationY(yawSign))
        // Framed beveled dark steel housing behind the chevron board
        stampGeo(metalAcc, unitBox, boardOrigin, 0x243044, 0, 0, 0, 1.86, 1.08, 0.14, 0, 0, 0, 0.12)
        // Weathered vermilion reflective signboard face
        stampGeo(railAcc, unitBox, boardOrigin, 0xd43b2c, 0, 0, 0.055, 1.72, 0.94, 0.07, 0, 0, 0, 0.06)
        // Crisp warm-white raised 3D chevron arrow bars
        for (const t of [-1, 1]) {
          for (const k of [-1, 1]) {
            stampGeo(
              railAcc,
              unitBox,
              boardOrigin,
              0xf0eadb,
              k * 0.38,
              t * 0.18,
              0.105,
              0.56,
              0.185,
              0.055,
              t * side * 0.68,
              0,
              0,
              0.04,
            )
          }
        }
      }
    }

    // Stacked weathered racing tire barriers along the outside of sharp corners (intentional irregularity!)
    const bVal = bend(s)
    if (abs(bVal) > 0.029 && stepIdx % 2 === 1) {
      const outSide = bVal > 0 ? -1 : 1
      const lat = outSide > 0 ? 7.98 : -7.12
      // Only place tire stacks on inland shoulder (where wide verge exists) so seawall stays crisp
      if (outSide > 0) {
        const tp = pos(s, lat, 0.14)
        origin.makeRotationY(heading(s)).setPosition(tp.x, tp.y, tp.z)
        for (let k = -1; k <= 1; k++) {
          const stackH = 2 + (rand() > 0.55 ? 1 : 0)
          const jitterX = (rand() - 0.5) * 0.14
          const jitterZ = k * 0.78 + (rand() - 0.5) * 0.08
          const isRed = (stepIdx + k) % 2 === 0
          const tireCol = isRed ? 0xc2382c : 0xdcd3c0
          for (let lv = 0; lv < stackH; lv++) {
            const lean = (rand() - 0.5) * 0.08
            stampGeo(
              tireAcc,
              tireTorus,
              origin,
              lv === 0 ? 0x2b2d36 : tireCol,
              jitterX + (rand() - 0.5) * 0.05,
              0.15 + lv * 0.28,
              jitterZ,
              0.94 + rand() * 0.10,
              0.96,
              0.94 + rand() * 0.10,
              lean,
              (rand() - 0.5) * 0.06,
              rand() * PI,
              0.25,
            )
          }
        }
      }
    }

    // Cast-iron storm drainage grates set flush along the inner curb gutter every ~22m
    if (stepIdx % 5 === 2) {
      for (const side of [-1, 1]) {
        const gp = pos(s, side * 5.98, 0.014)
        origin.makeRotationY(heading(s)).setPosition(gp.x, gp.y, gp.z)
        stampGeo(metalAcc, unitBox, origin, 0x262d38, 0, 0, 0, 0.42, 0.015, 0.72, 0, 0, 0, 0.15)
        for (let bar = -2; bar <= 2; bar++) {
          stampGeo(metalAcc, unitBox, origin, 0x454e5e, 0, 0.008, bar * 0.12, 0.36, 0.01, 0.045, 0, 0, 0, 0.06)
        }
      }
    }
  }

  unitBox.dispose()
  pierGeo.dispose()
  capGeo.dispose()
  cyl10.dispose()
  tireTorus.dispose()

  const railMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.wood.map,
      normalMap: textures.wood.normalMap,
      normalScale: new T.Vector2(0.85, 0.85),
      roughnessMap: textures.wood.roughnessMap,
      roughness: 0.78,
      metalness: 0.04,
      vertexColors: true,
    }),
    { scale: 0.14, colorStrength: 0.09, roughStrength: 0.12 },
  )
  const metalMat = new T.MeshStandardMaterial({
    roughness: 0.36,
    metalness: 0.68,
    vertexColors: true,
  })
  const tireMat = new T.MeshStandardMaterial({
    normalMap: textures.curb.normalMap,
    normalScale: new T.Vector2(0.7, 0.7),
    roughness: 0.88,
    metalness: 0.02,
    vertexColors: true,
  })

  const railMesh = buildAccMesh(railAcc, railMat, group, true, true)
  const metalMesh = buildAccMesh(metalAcc, metalMat, group, true, true)
  const tireMesh = buildAccMesh(tireAcc, tireMat, group, true, true)
  disposables.push(railMesh.geometry, metalMesh.geometry, tireMesh.geometry, railMat, metalMat, tireMat)

  return {
    dispose() {
      for (const d of disposables) d.dispose()
      scene.remove(group)
    },
  }
}
