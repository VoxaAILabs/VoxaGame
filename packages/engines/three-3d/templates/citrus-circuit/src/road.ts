import * as T from 'three'
import { pos, heading, bend, length, gate } from './race'
import { SUN_DIRECTION } from './atmosphere'
import { applyWorldBreakup, type CitrusTextures } from './textures'

const { PI, abs, max, sin } = Math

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
  groundAo = 0.14,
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

function trackFrame(s: number) {
  const c = pos(s, 0, 0)
  const rPt = pos(s, 1, 0)
  const fwd = pos(s + 1, 0, 0).sub(pos(s - 1, 0, 0)).normalize()
  const right = rPt.clone().sub(c).normalize()
  const up = new T.Vector3().crossVectors(fwd, right).normalize()
  if (up.y < 0) up.negate()
  return { c, right, up, fwd }
}

function buildTrackExtrusion(
  acc: MeshAccumulator,
  steps: number,
  profile: readonly { x: number; y: number; u: number; shade: number }[],
  vRepeatPerMeter: number,
  colorAtStep: (step: number, s: number, profIdx: number) => T.Color,
  skipStep?: (step: number, s: number) => boolean,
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
    const s0 = k * segLen
    if (skipStep && skipStep(k, s0)) continue
    const f0 = frames[k]
    const f1 = frames[k + 1]
    const v0 = s0 * vRepeatPerMeter
    const v1 = (s0 + segLen) * vRepeatPerMeter
    for (let m = 0; m < ring - 1; m++) {
      const pA = profile[m]
      const pB = profile[m + 1]
      const colA = colorAtStep(k, s0, m)
      const colB = colorAtStep(k, s0, m + 1)
      const base = acc.p.length / 3

      const q0 = f0.c.clone().addScaledVector(f0.right, pA.x).addScaledVector(f0.up, pA.y)
      const q1 = f0.c.clone().addScaledVector(f0.right, pB.x).addScaledVector(f0.up, pB.y)
      const q2 = f1.c.clone().addScaledVector(f1.right, pA.x).addScaledVector(f1.up, pA.y)
      const q3 = f1.c.clone().addScaledVector(f1.right, pB.x).addScaledVector(f1.up, pB.y)

      vA.copy(q0); vB.copy(q1); vC.copy(q2)
      edge1.subVectors(vB, vA)
      edge2.subVectors(vC, vA)
      fNorm.crossVectors(edge1, edge2).normalize()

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
      acc.i.push(base, base + 1, base + 2, base + 2, base + 1, base + 3)
    }
  }
}

// Exact wall-step-aligned harbor jetty stair opening on the seaward seawall (zero partial-block gap or floating rail!)
const WALL_STEPS = Math.ceil(length / 2.4)
const WALL_SEG_LEN = length / WALL_STEPS
const PIER_STEP_START = 1 // s ~ 2.4m
const PIER_STEP_END = 4   // s ~ 9.6m
export const PIER_OPEN_MIN = PIER_STEP_START * WALL_SEG_LEN
export const PIER_OPEN_MAX = PIER_STEP_END * WALL_SEG_LEN
export const PIER_CENTER_S = ((PIER_STEP_START + PIER_STEP_END) * 0.5) * WALL_SEG_LEN

// Seaward coastal barrier style selector:
// Curved weathered stone overlook walls at the harbor promenade (s < 20 or s > length - 14) and scenic headland overlooks
// (s in [40..54] and [205..222]), seamlessly transitioning into galvanized steel W-beam highway guardrails along cliff bends!
function isSeawardStoneParapet(s: number): boolean {
  const m = ((s % length) + length) % length
  return m < 20 || m > length - 14 || (m >= 68 && m <= 84) || (m >= 205 && m <= 222)
}

export function buildTrackAndRoadside(scene: T.Scene, textures: CitrusTextures): { dispose(): void } {
  const disposables: Array<{ dispose(): void }> = []
  const rand = makeRand(4721)
  const group = new T.Group()
  scene.add(group)

  // --- 1. Hero Golden-Hour Coastal Mountain Asphalt with Pronounced Sweeping Corner Rubber Skid Arcs ---
  const roadSteps = Math.ceil(length / 2.0)
  const roadSegLen = length / roadSteps
  const xs = [-6.22, -5.25, -3.20, -1.45, 0, 1.45, 3.20, 5.25, 6.22]
  const us = [0.0, 0.08, 0.24, 0.38, 0.5, 0.62, 0.76, 0.92, 1.0]
  const rp: number[] = []
  const rn: number[] = []
  const rc: number[] = []
  const ruv: number[] = []
  const rSkid: number[] = [] // [curveLoad, laneU, trackV] for sweeping multi-strand corner rubber drift arcs!
  const ri: number[] = []
  const colsPerRow = xs.length

  for (let k = 0; k <= roadSteps; k++) {
    const s = (k % roadSteps) * roadSegLen
    const f = trackFrame(s)
    const kNow = bend(s)
    const kAhead = bend(s + 9)
    const kBehind = bend(s - 6)
    const curveLoad = clamp01(max(abs(kNow), abs(kAhead) * 0.85, abs(kBehind) * 0.75) * 30)
    const apexSign = Math.sign(abs(kNow) >= abs(kAhead) ? kNow : kAhead)
    const vCoord = (k * roadSegLen) / 7.5

    for (let j = 0; j < colsPerRow; j++) {
      const x = xs[j]
      const camber = (1 - Math.pow(x / 6.22, 2)) * 0.008
      const pt = f.c.clone().addScaledVector(f.right, x).addScaledVector(f.up, camber)
      rp.push(pt.x, pt.y, pt.z)
      rn.push(f.up.x, f.up.y, f.up.z)
      ruv.push(us[j], vCoord)
      rSkid.push(curveLoad, us[j], vCoord)

      // Darker rubbered racing line around corner apexes + subtle warm sandstone edge dust
      const isApexSide = apexSign !== 0 && Math.sign(x) === apexSign && abs(x) > 1.2 && abs(x) < 5.5
      const rubberDark = curveLoad * (isApexSide ? 0.18 : 0.08)
      const edgeDust = abs(x) > 5.25 ? 0.05 : 0
      const baseTone = 0.96 - rubberDark + 0.016 * sin(s * 0.15 + x * 0.25)
      rc.push(
        clamp01(baseTone + edgeDust * 0.55),
        clamp01(baseTone + edgeDust * 0.40),
        clamp01(baseTone - edgeDust * 0.15),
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
  roadGeo.setAttribute('aRoadMeta', new T.Float32BufferAttribute(rSkid, 3))
  roadGeo.setIndex(ri)

  const roadMat = new T.MeshStandardMaterial({
    map: textures.asphalt.map,
    normalMap: textures.asphalt.normalMap,
    normalScale: new T.Vector2(0.28, 0.28),
    roughnessMap: textures.asphalt.roughnessMap,
    roughness: 0.90,
    metalness: 0.0,
    envMapIntensity: 0.42,
    vertexColors: true,
  })
  roadMat.customProgramCacheKey = () => 'citrus-asphalt-golden-nanolize-v5'
  roadMat.onBeforeCompile = (shader) => {
    shader.uniforms.uSunDir = { value: SUN_DIRECTION.clone() }
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec3 aRoadMeta;
        varying vec3 vRoadWorldPos;
        varying vec3 vRoadMeta;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 rwp = modelMatrix * vec4(transformed, 1.0);
        vRoadWorldPos = rwp.xyz;
        vRoadMeta = aRoadMeta;`,
      )
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec3 uSunDir;
        varying vec3 vRoadWorldPos;
        varying vec3 vRoadMeta;
        float rHash(vec2 p){
          p = fract(p * vec2(123.34, 456.21));
          p += dot(p, p + 45.32);
          return fract(p.x * p.y);
        }
        float rNoise(vec2 p){
          vec2 i = floor(p);
          vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(rHash(i), rHash(i + vec2(1.0, 0.0)), f.x),
            mix(rHash(i + vec2(0.0, 1.0)), rHash(i + vec2(1.0, 1.0)), f.x),
            f.y
          );
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        // Rich dark mountain asphalt with refined fine mineral aggregate grit (anti-aliased, zero coarse speckles!)
        float m1 = rNoise(vRoadWorldPos.xz * 0.055);
        float m2 = rNoise(vRoadWorldPos.xz * 0.24 + vec2(5.2, 8.7));
        float agg1 = rNoise(vRoadWorldPos.xz * 7.5 + vec2(3.1, 1.7));
        float agg2 = rNoise(vRoadWorldPos.xz * 18.0 - vec2(7.4, 2.9));
        float distFade = 1.0 - smoothstep(10.0, 46.0, length(cameraPosition - vRoadWorldPos));
        float gritMix = mix(0.5, agg1 * 0.62 + agg2 * 0.38, distFade);
        diffuseColor.rgb *= vec3(0.76, 0.77, 0.82) * (0.86 + m1 * 0.14 + (m2 - 0.5) * 0.08 + (gritMix - 0.5) * 0.12);

        // Pronounced sweeping multi-lane dark rubber drift & braking skid arcs sweeping cleanly through bends!
        float curveLoad = clamp(vRoadMeta.x, 0.0, 1.0);
        float uL = vRoadMeta.y;
        float vT = vRoadMeta.z;
        float driftShift = sin(vT * 0.42) * 0.036;
        float s1 = exp(-pow((uL - (0.19 + driftShift)) / 0.019, 2.0));
        float s2 = exp(-pow((uL - (0.29 + driftShift)) / 0.017, 2.0));
        float s3 = exp(-pow((uL - (0.43 - driftShift * 0.6)) / 0.022, 2.0));
        float s4 = exp(-pow((uL - (0.57 + driftShift * 0.5)) / 0.020, 2.0));
        float s5 = exp(-pow((uL - (0.70 - driftShift)) / 0.021, 2.0));
        float s6 = exp(-pow((uL - (0.81 - driftShift)) / 0.018, 2.0));
        float skNoise = 0.55 + 0.45 * rNoise(vec2(uL * 54.0, vT * 1.9));
        float skidArcs = clamp((s1 + s2 + s3 * 0.88 + s4 * 0.88 + s5 + s6) * skNoise, 0.0, 1.0);
        float skidAmt = skidArcs * mix(0.28, 0.76, smoothstep(0.06, 0.68, curveLoad));
        diffuseColor.rgb *= (1.0 - skidAmt * 0.68);`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        // Refined distance-faded fine asphalt aggregate micro-bump (sleek Forza tarmac, zero coarse aliasing!)
        float rDistFade = 1.0 - smoothstep(8.0, 36.0, length(cameraPosition - vRoadWorldPos));
        if (rDistFade > 0.01) {
          float hAgg = rNoise(vRoadWorldPos.xz * 9.5) * 0.65 + rNoise(vRoadWorldPos.xz * 21.0 + vec2(8.1, 4.3)) * 0.35;
          vec3 rDx = dFdx(vViewPosition);
          vec3 rDy = dFdy(vViewPosition);
          vec3 rGrad = normalize(cross(rDy, normal) * dFdx(hAgg) + cross(normal, rDx) * dFdy(hAgg) + vec3(1e-6));
          normal = normalize(normal - rGrad * (0.072 * rDistFade));
        }`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        // Dry granular mountain asphalt (0.76..0.96) with fine aggregate roughness breakup — ZERO buttery glare!
        float cRoughVar = (rNoise(vRoadWorldPos.xz * 0.09) - 0.5) * 0.14 + (rNoise(vRoadWorldPos.xz * 18.0) - 0.5) * 0.12;
        roughnessFactor = clamp(roughnessFactor + cRoughVar, 0.76, 0.96);`,
      )
      .replace(
        '#include <opaque_fragment>',
        `// Crisp granular golden-hour grazing sparkle across textured asphalt (keeps dark charcoal tarmac & skid marks readable!)
        vec3 vDir = normalize(cameraPosition - vRoadWorldPos);
        vec3 sDir = normalize(uSunDir);
        vec3 hVec = normalize(vDir + sDir);
        float sparkle = pow(rNoise(vRoadWorldPos.xz * 26.0), 2.2);
        float graze = pow(1.0 - max(0.0, vDir.y), 3.0);
        float roadGlint = pow(max(0.0, hVec.y), 24.0) * graze * (0.45 + 1.15 * sparkle);
        float sunForward = pow(max(0.0, dot(normalize(vec3(-vDir.x, 0.0, -vDir.z)), normalize(vec3(sDir.x, 0.0, sDir.z)))), 2.2);
        outgoingLight += vec3(1.0, 0.74, 0.38) * min(roadGlint, 0.32) * (0.04 + 0.10 * sunForward);
        outgoingLight = min(outgoingLight, vec3(0.76, 0.66, 0.56));
        #include <opaque_fragment>`,
      )
  }

  const roadMesh = new T.Mesh(roadGeo, roadMat)
  roadMesh.receiveShadow = true
  group.add(roadMesh)
  disposables.push(roadGeo, roadMat)

  // --- 2. Crisp Weathered Road Edge Lines, Starting Grid & Checkered Finish Line ---
  const paintAcc = newAcc()
  const paintSteps = Math.ceil(length / 1.45)
  const paintSegLen = length / paintSteps

  function addFlatStrip(x0: number, x1: number, y: number, colHex: number, dashed = false) {
    const col = new T.Color(colHex)
    for (let k = 0; k < paintSteps; k++) {
      if (dashed && k % 7 > 2) continue
      const s0 = k * paintSegLen
      const s1 = (k + 1) * paintSegLen
      if (dashed && abs(((s0 - gate + length * 1.5) % length) - length * 0.5) < 2.2) continue
      const f0 = trackFrame(s0)
      const f1 = trackFrame(s1)
      const base = paintAcc.p.length / 3
      const wear = 0.88 + 0.09 * sin(s0 * 0.41 + x0)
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
    // Crisp continuous white coastal highway outer edge lines
    addFlatStrip(s > 0 ? 5.76 : -5.94, s > 0 ? 5.94 : -5.76, 0.014, 0xeee8da, false)
  }
  // Subtle coastal road center dashed line
  addFlatStrip(-0.075, 0.075, 0.013, 0xe8e0ce, true)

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
    stampGeo(paintAcc, unitBox, gridMat, 0xeee6d6, 0, 0, -1.65, 2.25, 0.008, 0.16, 0, 0, 0, 0.03)
    for (const side of [-1, 1]) {
      stampGeo(paintAcc, unitBox, gridMat, 0xeee6d6, side * 1.12, 0, -0.95, 0.14, 0.008, 1.48, 0, 0, 0, 0.03)
    }
  }
  const gateP = pos(gate, 0, 0.016)
  gridMat.makeRotationY(heading(gate)).setPosition(gateP.x, gateP.y, gateP.z)
  for (let j = -8; j < 8; j++) {
    for (let k = 0; k < 3; k++) {
      const isLight = (j + k) % 2 === 0
      const wearCol = isLight ? 0xf0eadb : 0x1e2432
      stampGeo(paintAcc, unitBox, gridMat, wearCol, 0.74 * (j + 0.5), 0, 0.74 * (k - 1), 0.74, 0.012, 0.74, 0, 0, 0, 0.03)
    }
  }

  const paintMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.stucco.map,
      normalMap: textures.asphalt.normalMap,
      normalScale: new T.Vector2(0.28, 0.28),
      roughnessMap: textures.stucco.roughnessMap,
      roughness: 0.78,
      metalness: 0.0,
      vertexColors: true,
    }),
    { scale: 0.14, colorStrength: 0.06, roughStrength: 0.08 },
  )
  const paintMesh = buildAccMesh(paintAcc, paintMat, group, false, true)
  disposables.push(paintMesh.geometry, paintMat)

  // --- 3. Low Beveled Weathered Mediterranean Red & Warm-Cream Concrete Apex Curbs ---
  const curbAcc = newAcc()
  const curbSteps = Math.ceil(length / 1.85)
  const cRed = new T.Color(0xc23529)
  const cIvory = new T.Color(0xebe1cc)
  const tmpCol = new T.Color()

  buildTrackExtrusion(
    curbAcc,
    curbSteps,
    [
      { x: -7.08, y: -0.22, u: 1.0, shade: 0.80 },
      { x: -6.94, y: 0.092, u: 0.78, shade: 0.95 },
      { x: -6.28, y: 0.092, u: 0.22, shade: 1.0 },
      { x: -6.04, y: 0.0, u: 0.0, shade: 0.88 },
    ],
    0.45,
    (step, s) => {
      tmpCol.copy(step % 2 === 0 ? cRed : cIvory)
      const scuff = clamp01(max(0, -bend(s) * 22)) * 0.12
      tmpCol.multiplyScalar(0.96 + 0.04 * sin(step * 1.9) - scuff)
      return tmpCol
    },
  )
  buildTrackExtrusion(
    curbAcc,
    curbSteps,
    [
      { x: 6.04, y: 0.0, u: 0.0, shade: 0.88 },
      { x: 6.28, y: 0.092, u: 0.22, shade: 1.0 },
      { x: 6.94, y: 0.092, u: 0.78, shade: 0.95 },
      { x: 7.08, y: -0.22, u: 1.0, shade: 0.80 },
    ],
    0.45,
    (step, s) => {
      tmpCol.copy(step % 2 === 0 ? cRed : cIvory)
      const scuff = clamp01(max(0, bend(s) * 22)) * 0.12
      tmpCol.multiplyScalar(0.96 + 0.04 * sin(step * 2.3) - scuff)
      return tmpCol
    },
  )
  const curbMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.curb.map,
      normalMap: textures.curb.normalMap,
      normalScale: new T.Vector2(0.92, 0.92),
      roughnessMap: textures.curb.roughnessMap,
      roughness: 0.76,
      metalness: 0.0,
      vertexColors: true,
    }),
    { scale: 0.09, colorStrength: 0.06, roughStrength: 0.08 },
  )
  const curbMesh = buildAccMesh(curbAcc, curbMat, group, true, true)
  disposables.push(curbMesh.geometry, curbMat)

  // --- 4. HERO Thick Rustic Multi-Course Dry-Stone Retaining Walls (Inland + Seaward Overlooks!) ---
  const dryStoneAcc = newAcc()
  const stoneCapAcc = newAcc()
  const wallSteps = WALL_STEPS
  const cDry = new T.Color(0xe6d6bc)
  const cCap = new T.Color(0xdfd0b6)

  // Lower continuous seaward stone cliff embankment (sinks -3.15m into rocky coast — never floating!)
  buildTrackExtrusion(
    dryStoneAcc,
    wallSteps,
    [
      { x: -8.50, y: -3.15, u: 0.0, shade: 0.68 },
      { x: -7.98, y: 0.06, u: 0.92, shade: 0.92 },
      { x: -7.06, y: 0.06, u: 1.24, shade: 0.96 },
      { x: -7.10, y: -0.26, u: 1.38, shade: 0.80 },
    ],
    0.26,
    (step) => tmpCol.copy(cDry).multiplyScalar(0.94 + 0.07 * sin(step * 1.13)),
  )

  // Seaward curved weathered stone overlook parapet (strictly on harbor promenade & coastal overlook bends,
  // smoothly handing off to galvanized W-beam highway guardrails on cliff bends, and cleanly omitting pier opening!)
  buildTrackExtrusion(
    dryStoneAcc,
    wallSteps,
    [
      { x: -8.02, y: 0.02, u: 0.0, shade: 0.84 },
      { x: -7.96, y: 0.64, u: 0.56, shade: 0.96 },
      { x: -7.12, y: 0.64, u: 1.05, shade: 0.98 },
      { x: -7.08, y: 0.02, u: 1.52, shade: 0.82 },
    ],
    0.34,
    (step) => tmpCol.copy(cDry).multiplyScalar(0.93 + 0.08 * sin(step * 1.41)),
    (step, s0) => (step >= PIER_STEP_START && step < PIER_STEP_END) || !isSeawardStoneParapet(s0 + WALL_SEG_LEN * 0.5),
  )

  // INNER TRACKSIDE (+x): Thick rustic multi-course dry-stone masonry retaining wall
  // with strong bottom 15-35cm ground-contact darkening (`shade: 0.48 -> 0.84 -> 0.98`) so wall anchors firmly into curb!
  buildTrackExtrusion(
    dryStoneAcc,
    wallSteps,
    [
      { x: 7.06, y: -0.58, u: 0.0, shade: 0.44 },
      { x: 7.08, y: 0.08, u: 0.18, shade: 0.56 },
      { x: 7.10, y: 0.30, u: 0.46, shade: 0.86 },
      { x: 7.12, y: 0.72, u: 0.96, shade: 0.98 },
      { x: 7.98, y: 0.72, u: 1.56, shade: 0.98 },
      { x: 8.06, y: -0.68, u: 2.42, shade: 0.48 },
    ],
    0.26,
    (step) => tmpCol.copy(cDry).multiplyScalar(0.92 + 0.08 * sin(step * 1.67 + 1.4)),
  )

  // Staggered 3D protruding weathered fieldstone blocks along the rustic dry-stone wall face (breaks straight CAD lines!)
  const origin = new T.Matrix4()
  const blockTones = [0xd8c4a2, 0xcab28e, 0xe0ceb0, 0xbea686, 0xd2bd9c]
  for (let s = 2.0; s < length; s += 2.35) {
    const ptB = pos(s, 7.10, 0)
    origin.makeRotationY(heading(s)).setPosition(ptB.x, ptB.y, ptB.z)
    const courseY = 0.22 + (Math.floor(s * 1.7) % 3) * 0.21
    const stoneL = 0.52 + rand() * 0.46
    const stoneH = 0.16 + rand() * 0.06
    const protrude = 0.035 + rand() * 0.035
    stampGeo(
      dryStoneAcc,
      unitBox,
      origin,
      blockTones[Math.floor(s) % blockTones.length],
      -protrude,
      courseY,
      0,
      0.16,
      stoneH,
      stoneL,
      (rand() - 0.5) * 0.04,
      (rand() - 0.5) * 0.04,
      (rand() - 0.5) * 0.05,
      0.24,
      0.32,
    )
  }

  // Hand-laid segmented weathered flat limestone capstone slabs crowning the rustic dry-stone walls!
  const capStepLen = 1.65
  const capCount = Math.floor(length / capStepLen)
  const capTones = [0xe4d5ba, 0xd9c7a8, 0xeadcc2, 0xcfbe9f, 0xdfd0b4]

  for (let k = 0; k < capCount; k++) {
    const sMid = (k + 0.5) * capStepLen
    // Inland dry-stone retaining wall capstones
    const ptR = pos(sMid, 7.55, 0)
    origin.makeRotationY(heading(sMid)).setPosition(ptR.x, ptR.y, ptR.z)
    const capH = 0.14 + (rand() - 0.5) * 0.032
    const capW = 0.98 + (rand() - 0.5) * 0.07
    const capL = capStepLen - 0.055
    const tiltZ = (rand() - 0.5) * 0.03
    const tiltX = (rand() - 0.5) * 0.025
    stampGeo(
      stoneCapAcc,
      unitBox,
      origin,
      capTones[k % capTones.length],
      (rand() - 0.5) * 0.03,
      0.72 + capH * 0.45,
      0,
      capW,
      capH,
      capL,
      tiltZ,
      tiltX,
      (rand() - 0.5) * 0.03,
      0.16,
      0.48,
    )

    // Seaward stone overlook wall capstones (only where seaward stone parapet exists, clear of pier opening!)
    if (isSeawardStoneParapet(sMid) && (sMid < PIER_OPEN_MIN - 0.3 || sMid > PIER_OPEN_MAX + 0.3)) {
      const ptL = pos(sMid, -7.54, 0)
      origin.makeRotationY(heading(sMid)).setPosition(ptL.x, ptL.y, ptL.z)
      const sCapH = 0.135 + (rand() - 0.5) * 0.024
      stampGeo(
        stoneCapAcc,
        unitBox,
        origin,
        capTones[(k + 2) % capTones.length],
        0,
        0.64 + sCapH * 0.45,
        0,
        1.00,
        sCapH,
        capStepLen - 0.05,
        (rand() - 0.5) * 0.02,
        (rand() - 0.5) * 0.02,
        0,
        0.15,
        0.48,
      )
    }
  }

  // Carved stone gateway pillars flanking the EXACT pier opening + descending limestone stairway onto the timber jetty!
  for (const edgeS of [PIER_OPEN_MIN, PIER_OPEN_MAX]) {
    const gp = pos(edgeS, -7.56, 0)
    origin.makeRotationY(heading(edgeS)).setPosition(gp.x, gp.y, gp.z)
    stampGeo(dryStoneAcc, unitBox, origin, 0xe8dac2, 0, 0.58, 0, 0.80, 1.34, 0.80, 0, 0, 0, 0.16, 0.45)
    stampGeo(stoneCapAcc, unitBox, origin, 0xf2e7d2, 0, 1.30, 0, 0.94, 0.15, 0.94, 0, 0, 0, 0.08, 0.45)
  }
  const midPier = pos(PIER_CENTER_S, -7.56, 0)
  origin.makeRotationY(heading(PIER_CENTER_S)).setPosition(midPier.x, midPier.y, midPier.z)
  const openW = PIER_OPEN_MAX - PIER_OPEN_MIN - 0.82
  for (let st = 0; st < 3; st++) {
    const stepX = -0.34 - st * 0.48
    const stepY = 0.00 - st * 0.165
    stampGeo(stoneCapAcc, unitBox, origin, 0xe8dac2, stepX, stepY - 0.16, 0, 0.54, 0.34, openW, 0, 0, 0, 0.14, 0.4)
  }
  for (const sideZ of [-1, 1]) {
    stampGeo(dryStoneAcc, unitBox, origin, 0xe2d2b8, -0.82, -0.18, sideZ * (openW * 0.5 + 0.08), 1.56, 0.42, 0.22, 0, 0, 0, 0.16, 0.4)
  }

  const dryStoneMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.dryStone.map,
      normalMap: textures.dryStone.normalMap,
      normalScale: new T.Vector2(1.35, 1.35),
      roughnessMap: textures.dryStone.roughnessMap,
      roughness: 0.90,
      metalness: 0.0,
      vertexColors: true,
    }),
    { scale: 0.06, colorStrength: 0.08, roughStrength: 0.08, sunHighlightWarmth: 0.04 },
  )
  const stoneCapMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.masonry.map,
      normalMap: textures.masonry.normalMap,
      normalScale: new T.Vector2(0.95, 0.95),
      roughnessMap: textures.masonry.roughnessMap,
      roughness: 0.88,
      metalness: 0.0,
      vertexColors: true,
    }),
    { scale: 0.08, colorStrength: 0.07, roughStrength: 0.08, sunHighlightWarmth: 0.04 },
  )
  const dryStoneMesh = buildAccMesh(dryStoneAcc, dryStoneMat, group, true, true)
  const stoneCapMesh = buildAccMesh(stoneCapAcc, stoneCapMat, group, true, true)
  disposables.push(dryStoneMesh.geometry, stoneCapMesh.geometry, dryStoneMat, stoneCapMat)

  // --- 5. Galvanized Steel W-Beam Coastal Highway Guardrails, I-Beam Posts, Corner Chevrons & Tire Barriers ---
  const guardrailAcc = newAcc()
  const metalAcc = newAcc()
  const signAcc = newAcc()
  const tireAcc = newAcc()

  const cyl10 = new T.CylinderGeometry(1, 1, 1, 10)
  const tireTorus = new T.TorusGeometry(0.36, 0.155, 8, 16)
  tireTorus.rotateX(PI / 2)

  // Corrugated 3D galvanized steel W-beam highway guardrail ribbon along sweeping sea-cliff bends!
  // Profile shapes genuine double-rib W-beam cross-section facing the tarmac!
  const cGalv = new T.Color(0xc8d0da)
  buildTrackExtrusion(
    guardrailAcc,
    wallSteps,
    [
      { x: -7.24, y: 0.44, u: 0.0, shade: 0.78 },
      { x: -7.15, y: 0.50, u: 0.18, shade: 1.0 },
      { x: -7.15, y: 0.56, u: 0.34, shade: 1.0 },
      { x: -7.23, y: 0.61, u: 0.50, shade: 0.68 },
      { x: -7.15, y: 0.66, u: 0.66, shade: 1.0 },
      { x: -7.15, y: 0.72, u: 0.82, shade: 1.0 },
      { x: -7.24, y: 0.78, u: 1.0, shade: 0.86 },
      { x: -7.28, y: 0.74, u: 1.08, shade: 0.72 },
      { x: -7.28, y: 0.48, u: 1.18, shade: 0.68 },
    ],
    0.25,
    (step) => tmpCol.copy(cGalv).multiplyScalar(0.95 + 0.05 * sin(step * 1.3)),
    (step, s0) => (step >= PIER_STEP_START && step < PIER_STEP_END) || isSeawardStoneParapet(s0 + WALL_SEG_LEN * 0.5),
  )

  // Galvanized steel I-beam guardrail posts + offset blockouts + subtle amber reflectors every 2.4m along W-beam sections!
  for (let k = 0; k < wallSteps; k++) {
    const sMid = (k + 0.5) * WALL_SEG_LEN
    if ((k >= PIER_STEP_START && k < PIER_STEP_END) || isSeawardStoneParapet(sMid)) continue
    const pPost = pos(sMid, -7.42, 0)
    origin.makeRotationY(heading(sMid)).setPosition(pPost.x, pPost.y, pPost.z)
    // Steel I-beam vertical post anchored into grounded concrete footing collar with base contact darkening!
    stampGeo(dryStoneAcc, unitBox, origin, 0x9c9282, 0, -0.04, 0, 0.28, 0.24, 0.24, 0, 0, 0, 0.34, 0.3)
    stampGeo(metalAcc, unitBox, origin, 0x76808c, 0, 0.36, 0, 0.11, 0.92, 0.06, 0, 0, 0, 0.28)
    stampGeo(metalAcc, unitBox, origin, 0x8994a2, 0, 0.36, -0.05, 0.04, 0.92, 0.14, 0, 0, 0, 0.28)
    // Spacer blockout connecting post to W-beam back
    stampGeo(metalAcc, unitBox, origin, 0x6f7986, 0.10, 0.61, 0, 0.12, 0.24, 0.09, 0, 0, 0, 0.12)
    // Crisp roadside delineator reflector tab every 3rd post
    if (k % 3 === 0) {
      stampGeo(signAcc, unitBox, origin, 0xffc842, 0.18, 0.61, 0, 0.04, 0.09, 0.14, 0, 0, 0, 0.04)
    }
  }

  // Harbor promenade stone-mounted vintage coastal iron guardrail (strictly on the harbor stone terrace clear of pier gate!)
  function addPromenadeIronRail(sStart: number, sEnd: number) {
    const span = sEnd - sStart
    if (span <= 0.3) return
    const count = Math.max(1, Math.round(span / 3.8))
    const step = span / count
    for (let k = 0; k < count; k++) {
      const sMid = sStart + (k + 0.5) * step
      const pL = pos(sMid, -7.54, 0)
      origin.makeRotationY(heading(sMid)).setPosition(pL.x, pL.y, pL.z)
      stampGeo(metalAcc, unitBox, origin, 0x455364, 0, 0.96, 0, 0.08, 0.06, step + 0.12, 0, 0, 0, 0.10)
      if (k > 0) {
        const sJoint = sStart + k * step
        const pJ = pos(sJoint, -7.54, 0)
        origin.makeRotationY(heading(sJoint)).setPosition(pJ.x, pJ.y, pJ.z)
        stampGeo(metalAcc, cyl10, origin, 0x3b4858, 0, 0.82, 0, 0.042, 0.30, 0.042, 0, 0, 0, 0.10)
      }
    }
  }
  addPromenadeIronRail(0, PIER_OPEN_MIN)
  addPromenadeIronRail(PIER_OPEN_MAX, 19.8)

  // Corner chevron signboards & stacked racing tire barriers on outside of sharp turns
  const railSeg = 4.8
  for (let s = 0; s < length; s += railSeg) {
    const stepIdx = Math.round(s / railSeg)

    for (const side of [-1, 1]) {
      if (bend(s) * side < -0.025 && stepIdx % 2 === 0) {
        // Keep the iconic reference vista curve clean of visual cluttering signboards on the sea-edge overlook
        if (side === -1 && s > 44 && s < 116) continue
        const sp = pos(s, side * 7.72, 0)
        origin.makeRotationY(heading(s)).setPosition(sp.x, sp.y, sp.z)
        const yawSign = -side * 0.42
        stampGeo(metalAcc, cyl10, origin, 0x3a4654, 0, 1.38, -0.34, 0.055, 2.0, 0.055, 0, 0, 0, 0.16)
        stampGeo(metalAcc, cyl10, origin, 0x3a4654, 0, 1.38, 0.34, 0.055, 2.0, 0.055, 0, 0, 0, 0.16)
        const boardOrigin = origin
          .clone()
          .multiply(new T.Matrix4().makeTranslation(0, 1.92, 0))
          .multiply(new T.Matrix4().makeRotationY(yawSign))
        stampGeo(metalAcc, unitBox, boardOrigin, 0x263140, 0, 0, 0, 1.82, 1.04, 0.14, 0, 0, 0, 0.10)
        stampGeo(signAcc, unitBox, boardOrigin, 0xc9342a, 0, 0, 0.055, 1.68, 0.90, 0.07, 0, 0, 0, 0.04)
        for (const t of [-1, 1]) {
          for (const k of [-1, 1]) {
            stampGeo(
              signAcc,
              unitBox,
              boardOrigin,
              0xf6efe0,
              k * 0.38,
              t * 0.18,
              0.105,
              0.56,
              0.185,
              0.055,
              t * side * 0.68,
              0,
              0,
              0.03,
            )
          }
        }
      }
    }

    const bVal = bend(s)
    if (abs(bVal) > 0.030 && stepIdx % 2 === 1 && bVal < 0) {
      const tp = pos(s, 8.22, 0.14)
      origin.makeRotationY(heading(s)).setPosition(tp.x, tp.y, tp.z)
      for (let k = -1; k <= 1; k++) {
        const stackH = 2 + (rand() > 0.55 ? 1 : 0)
        const jitterX = (rand() - 0.5) * 0.12
        const jitterZ = k * 0.78 + (rand() - 0.5) * 0.07
        const tireCol = (stepIdx + k) % 2 === 0 ? 0xc2342a : 0xebe2ce
        for (let lv = 0; lv < stackH; lv++) {
          stampGeo(
            tireAcc,
            tireTorus,
            origin,
            lv === 0 ? 0x22252f : tireCol,
            jitterX + (rand() - 0.5) * 0.04,
            0.15 + lv * 0.28,
            jitterZ,
            0.94 + rand() * 0.09,
            0.96,
            0.94 + rand() * 0.09,
            (rand() - 0.5) * 0.06,
            (rand() - 0.5) * 0.05,
            rand() * PI,
            0.18,
          )
        }
      }
    }
  }

  unitBox.dispose()
  cyl10.dispose()
  tireTorus.dispose()

  const guardrailMat = new T.MeshStandardMaterial({
    roughness: 0.34,
    metalness: 0.80,
    envMapIntensity: 1.15,
    vertexColors: true,
  })
  const metalMat = new T.MeshStandardMaterial({
    roughness: 0.42,
    metalness: 0.74,
    envMapIntensity: 0.95,
    vertexColors: true,
  })
  const signMat = applyWorldBreakup(
    new T.MeshStandardMaterial({
      map: textures.stucco.map,
      normalMap: textures.stucco.normalMap,
      normalScale: new T.Vector2(0.35, 0.35),
      roughnessMap: textures.stucco.roughnessMap,
      roughness: 0.65,
      metalness: 0.05,
      vertexColors: true,
    }),
    { scale: 0.16, colorStrength: 0.04, roughStrength: 0.06 },
  )
  const tireMat = new T.MeshStandardMaterial({
    normalMap: textures.curb.normalMap,
    normalScale: new T.Vector2(0.5, 0.5),
    roughness: 0.86,
    metalness: 0.02,
    vertexColors: true,
  })

  const guardrailMesh = buildAccMesh(guardrailAcc, guardrailMat, group, true, true)
  const metalMesh = buildAccMesh(metalAcc, metalMat, group, true, true)
  const signMesh = buildAccMesh(signAcc, signMat, group, true, true)
  const tireMesh = buildAccMesh(tireAcc, tireMat, group, true, true)
  disposables.push(
    guardrailMesh.geometry,
    metalMesh.geometry,
    signMesh.geometry,
    tireMesh.geometry,
    guardrailMat,
    metalMat,
    signMat,
    tireMat,
  )

  return {
    dispose() {
      for (const d of disposables) d.dispose()
      scene.remove(group)
    },
  }
}
