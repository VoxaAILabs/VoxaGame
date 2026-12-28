import * as T from 'three'
import { trails } from './trails'
import { sculpt, finishes } from './sculpt'
import { canvasTexture, coast, meshData } from './coast'
import { pos, heading, bend, clamp, Race } from './race'

const { PI, sin, cos, min, abs } = Math
const up = new T.Vector3(0, 1, 0)

function createKartMaterial(side: T.Side, isFurPart: boolean): T.MeshPhysicalMaterial {
  const mat = new T.MeshPhysicalMaterial({
    vertexColors: true,
    roughness: 1.0,
    metalness: 1.0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.09,
    envMapIntensity: isFurPart ? 0.22 : 0.56,
    side,
  })
  // Drive per-vertex roughness, metalness & clearcoat from `aMatParams` while preserving juicy candy-lacquer
  // citrus orange, bright yellow hood, and warm chestnut fur under Khronos Neutral tone mapping!
  mat.customProgramCacheKey = () => `citrus-kart-pbr-v3-${side}-${isFurPart ? 1 : 0}`
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec3 aMatParams;
        varying vec3 vMatParams;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vMatParams = aMatParams;`,
      )
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vMatParams;`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        // Subtle chroma lift on saturated bodywork paint & warm fur so karts pop vividly in 11AM sunlight!
        float lumaC = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));
        float isNeutral = smoothstep(0.68, 0.94, min(diffuseColor.r, min(diffuseColor.g, diffuseColor.b)));
        float satBoost = (1.0 - isNeutral) * mix(0.10, 0.18, smoothstep(0.4, 0.85, vMatParams.z));
        diffuseColor.rgb = max(vec3(0.0), mix(vec3(lumaC), diffuseColor.rgb, 1.0 + satBoost));`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        roughnessFactor = clamp(vMatParams.x, 0.06, 0.96);`,
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
        metalnessFactor = clamp(vMatParams.y, 0.0, 0.96);`,
      )
      .replace(
        '#include <lights_physical_fragment>',
        `#include <lights_physical_fragment>
        material.clearcoat = clamp(vMatParams.z, 0.0, 1.0);`,
      )
      .replace(
        '#include <opaque_fragment>',
        `float edge = pow(1.0 - clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0), ${isFurPart ? '3.0' : '4.2'});
        outgoingLight += edge * mix(vec3(0.04, 0.08, 0.14), vec3(0.28, 0.22, 0.12), max(0.0, normal.y)) * ${isFurPart ? '0.45' : '0.32'};
        #include <opaque_fragment>`,
      )
  }
  return mat
}

function parts(scene: T.Scene, id: number, shadow: T.Texture) {
  const root = new T.Group()
  const rig = new T.Group()
  scene.add(root)
  root.add(rig)
  const nodes: Record<string, T.Mesh> = {}
  const painters: ((finish: number[][]) => void)[] = []
  const disposables: Array<{ dispose(): void }> = []

  const matSolid = createKartMaterial(T.FrontSide, false)
  const matFur = createKartMaterial(T.FrontSide, true)
  const matCloth = createKartMaterial(T.DoubleSide, true)
  disposables.push(matSolid, matFur, matCloth)

  for (const b of sculpt(id)) {
    const g = meshData(b.p, b.n, b.c, b.i, b.m)
    disposables.push(g)
    if (b.strips.length) {
      const colors = g.getAttribute('color')
      const strips = b.strips
      painters.push((finish) => {
        for (const { start, count, tone, shade } of strips) {
          const [r, gCh, bl] = finish[tone]
          for (let i = start; i < start + count; i++) colors.setXYZ(i, r * shade, gCh * shade, bl * shade)
        }
        colors.needsUpdate = true
      })
    }
    const mat = b.name === 'bandanna' ? matCloth : b.name === 'head' || b.name === 'tail' ? matFur : matSolid
    const m = new T.Mesh(g, mat)
    m.position.set(b.pivot[0], b.pivot[1], b.pivot[2])
    m.name = b.name === 'head' ? ['raccoon', 'rabbit', 'fox', 'bear'][id] + ' driver head' : b.name
    nodes[b.name] = m
    rig.add(m)
    m.castShadow = true
    m.receiveShadow = true
  }

  const cloth = nodes.bandanna.geometry.getAttribute('position') as T.BufferAttribute
  const rest = cloth.array.slice()

  // Grounded contact AO skirt (tight 4-wheel contact ovals + chassis underbelly shadow)
  const underGeo = new T.PlaneGeometry(3.4, 3.85)
  const underMat = new T.MeshBasicMaterial({
    map: shadow,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  })
  const under = new T.Mesh(underGeo, underMat)
  under.rotation.x = -PI / 2
  under.position.y = 0.026
  root.add(under)
  disposables.push(underGeo, underMat)

  const wheel = Object.keys(nodes).filter((k) => k.startsWith('wheel'))
  return {
    root,
    rig,
    nodes,
    repaint(index: number) {
      for (const apply of painters) apply(finishes[index])
    },
    animate(
      t: number,
      v: number,
      spin: number,
      yaw: number,
      steer: number,
      front: boolean,
      jet: number,
      reduced: boolean,
    ) {
      const flutter = reduced ? 0 : 1
      // Keep tires firmly planted on tarmac while letting upper chassis/head respond subtly to road speed.
      rig.position.y = 0.008 + 0.008 * sin(t * 23) * min(1, v * 0.1) * flutter
      nodes.head.rotation.set(
        -0.044 + 0.042 * sin(t * 3.9) * flutter,
        front ? 0.413 + 0.061 * sin(t * 2.3) * flutter : yaw * 0.29,
        -0.11 * sin(t * 2.32) * Number(front) * flutter + yaw * 0.24,
      )
      if (nodes.tail) nodes.tail.rotation.set(0.16 * sin(t * 6) * flutter, -0.14 + 0.21 * cos(t * 4) * flutter, 0.06)
      nodes.bandanna.rotation.y = front ? -1.04 : 0.24 + yaw * 0.47
      nodes.bandanna.position.x = front ? -0.339 : 0.367
      nodes.bandanna.rotation.x = front ? -0.27 : -0.06 - jet * 0.13
      nodes.bandanna.scale.z = front ? 0.86 : 1
      for (let k = 0; k < cloth.count; k++) {
        const z = rest[k * 3 + 2]
        cloth.setY(k, rest[k * 3 + 1] + flutter * z * (0.097 - 0.05 * jet) * sin(z * 5 - t * (9 + v * 0.46)))
        cloth.setZ(k, z * (1 + jet * 0.41))
      }
      cloth.needsUpdate = true
      for (const k of wheel) {
        const frontWheel = k.startsWith('wheel_f')
        nodes[k].rotation.set(-spin / (frontWheel ? 0.348 : 0.421), frontWheel ? (front ? 0.15 : -steer * 0.31 - yaw * 0.54) : 0, 0, 'YXZ')
      }
    },
    dispose() {
      for (const d of disposables) d.dispose()
      scene.remove(root)
    },
  }
}

interface CarPoseSnapshot {
  s: number
  x: number
  v: number
  yaw: number
  steer: number
  spin: number
}

interface RaceStepSnapshot {
  cars: CarPoseSnapshot[]
  clock: number
  boost: number
  hit: number
}

function snapshotRace(r: Race): RaceStepSnapshot {
  return {
    cars: r.cars.map((c) => ({ s: c.s, x: c.x, v: c.v, yaw: c.yaw, steer: c.steer, spin: c.spin })),
    clock: r.clock,
    boost: r.boost,
    hit: r.hit,
  }
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

export function stage(ctx: any, r: Race, banner: string) {
  const scene: T.Scene = ctx.scene
  const camera: T.PerspectiveCamera = ctx.camera
  const renderer: T.WebGLRenderer = ctx.renderer

  const { updateCoast, setBanner, dispose: disposeCoast } = coast(scene, renderer, banner)

  // Sculpted ground-contact AO shadow: soft underbelly oval + crisp wheel contact footprints.
  const shadow = canvasTexture(128, 128, (g) => {
    g.clearRect(0, 0, 128, 128)
    const body = g.createRadialGradient(64, 64, 14, 64, 64, 56)
    body.addColorStop(0, 'rgba(14,16,28,0.72)')
    body.addColorStop(0.58, 'rgba(18,22,36,0.42)')
    body.addColorStop(1, 'rgba(24,28,44,0)')
    g.fillStyle = body
    g.fillRect(0, 0, 128, 128)
    // Four tight tire contact footprints for unmistakable tire-to-asphalt grounding
    for (const wx of [29, 99]) {
      for (const wz of [36, 92]) {
        const wGrad = g.createRadialGradient(wx, wz, 2, wx, wz, 18)
        wGrad.addColorStop(0, 'rgba(10,12,22,0.78)')
        wGrad.addColorStop(0.6, 'rgba(14,16,28,0.32)')
        wGrad.addColorStop(1, 'rgba(18,22,36,0)')
        g.fillStyle = wGrad
        g.fillRect(wx - 20, wz - 20, 40, 40)
      }
    }
  })

  const karts = [0, 1, 2, 3].map((id) => parts(scene, id, shadow))
  const hero = karts[0]
  const trackMarks = trails(scene, hero.root, r)
  ctx.setFocalObject(hero.rig)

  const exhaust = new T.Group()
  hero.root.add(exhaust)
  const jets = new T.Group()
  exhaust.add(jets)
  const nozzle: T.Group[] = []
  const jetDisposables: Array<{ dispose(): void }> = []
  for (const sgn of [-1, 1]) {
    const mouth = new T.Group()
    mouth.position.set(sgn * 0.526, 0.465, 1.515)
    nozzle.push(mouth)
    jets.add(mouth)
    for (let j = 0; j < 3; j++) {
      const g = new T.LatheGeometry(
        [
          new T.Vector2(0.073, 0),
          new T.Vector2(0.173, 0.08),
          new T.Vector2(0.18, 0.19),
          new T.Vector2(0.142, 0.35),
          new T.Vector2(0.07, 0.66),
          new T.Vector2(0, 1),
        ],
        12,
      )
      const m = new T.MeshBasicMaterial({ color: [0xff5508, 0xffc612, 0xfff8c4][j] })
      jetDisposables.push(g, m)
      const fire = new T.Mesh(g, m)
      fire.scale.set(1.56 - j * 0.37, 1 - j * 0.203, 1.5 - j * 0.31)
      fire.position.y = 0.073 * j
      fire.rotation.x = PI / 2 - 0.14 - j * 0.06
      mouth.add(fire)
    }
  }

  const updateSparks = createSparks(exhaust)
  let frontTime = 0
  const confetti = new T.Group()
  scene.add(confetti)
  const confMats = [0xe84d3d, 0xf2c618, 0x22c8ad, 0xf4eee0, 0x2e8ef0].map(
    (color) => new T.MeshBasicMaterial({ color, side: T.DoubleSide }),
  )
  const paper = new T.PlaneGeometry(0.086, 0.163)
  for (let j = 0; j < 76; j++) confetti.add(new T.Mesh(paper, confMats[j % confMats.length]))

  let jetReach = 0
  let kartPaint = 0
  let prevStep: RaceStepSnapshot = snapshotRace(r)

  function captureStep() {
    prevStep = snapshotRace(r)
  }

  function resetStep() {
    prevStep = snapshotRace(r)
  }

  function setPaint(value: number) {
    const index = clamp(Math.round(value || 0), 0, finishes.length - 1)
    if (index === kartPaint) return
    hero.repaint(index)
    kartPaint = index
  }

  const aim = new T.Vector3()
  const rightVec = new T.Vector3()

  function paint(menu: boolean, dt: number, tuning: any, alpha = 1) {
    setPaint(tuning.kartPaint)
    const a = clamp(alpha, 0, 1)
    const portrait = clamp((1.17 - camera.aspect) / 0.7, 0, 1)
    const done = r.final
    const reduced = tuning.reducedMotion || matchMedia('(prefers-reduced-motion: reduce)').matches
    const front = menu || done
    if (front) frontTime += dt
    else frontTime = 0

    // Interpolate all dynamic race state smoothly between prevStep and current fixed step (zero 120Hz jitter!).
    const clockInterp = front ? frontTime : lerp(prevStep.clock, r.clock, a)
    const boostInterp = front ? 0 : lerp(prevStep.boost, r.boost, a)
    const hitInterp = front ? 0 : lerp(prevStep.hit, r.hit, a)
    const power = boostInterp > 0 ? min(1, boostInterp * 4) : 0

    const pPrev = prevStep.cars[0]
    const pCurr = r.player
    const pS = front ? pCurr.s : lerp(pPrev.s, pCurr.s, a)
    const pX = front ? pCurr.x : lerp(pPrev.x, pCurr.x, a)
    const pYaw = front ? pCurr.yaw : lerp(pPrev.yaw, pCurr.yaw, a)

    const lift = done || menu ? 0 : Math.atan2(pos(pS + 2).y - pos(pS - 2).y, 4)

    for (let idx = 0; idx < r.cars.length; idx++) {
      const car = r.cars[idx]
      const prevCar = prevStep.cars[idx] ?? car
      const cS = front ? car.s : lerp(prevCar.s, car.s, a)
      const cX = front ? car.x : lerp(prevCar.x, car.x, a)
      const cV = front ? 0 : lerp(prevCar.v, car.v, a)
      const cYaw = front ? 0 : lerp(prevCar.yaw, car.yaw, a)
      const cSteer = front ? 0 : lerp(prevCar.steer, car.steer, a)
      const cSpin = front ? 0 : lerp(prevCar.spin, car.spin, a)

      const model = karts[car.i]
      const root = model.root
      root.visible = (!front && !car.time && cS >= pS - 5) || !car.i
      if (!root.visible) continue
      if (front) {
        root.position.set(1.56 * (1 - portrait) - 0.056 * portrait, 0, 0)
        root.rotation.set(0, PI - 0.69, 0)
        model.rig.rotation.z = 0
      } else {
        root.position.copy(pos(cS, cX))
        root.rotation.set(Math.atan2(pos(cS + 2).y - pos(cS - 2).y, 4), heading(cS) + cYaw, 0, 'YXZ')
        model.rig.rotation.z = reduced ? 0 : -cYaw * 0.048
      }
      model.animate(clockInterp, cV, cSpin, cYaw, cSteer, front, power, reduced)
    }

    const focus = hero.root.position
    camera.near = 0.14
    camera.far = 2600
    if (front) {
      const size = 4.71 + 4.16 * portrait
      camera.fov = (2 * Math.atan(size / 13) * 180) / PI
      camera.position.set(-1.02 * portrait, 1.825, 6.5)
      aim.set(0, 1.46 + 0.15 * portrait, 0)
    } else {
      const kick = reduced ? 0 : power * r.boostPower
      const dist = 8.51 + portrait * 1.48
      camera.fov = 54 + portrait * 12 + kick * 6
      const chase = heading(pS + 2, 5)
      rightVec.set(1, 0, 0).applyAxisAngle(up, chase)
      camera.position.set(0, 4.36 + portrait * 0.66 - lift * dist, dist).applyAxisAngle(up, chase).add(focus)
      camera.position.addScaledVector(rightVec, clamp(-pX * 0.17 - pYaw * 0.54, -1, 1))
      aim
        .set(0, 1.34 + portrait * 0.23 + lift * 6, -6.4)
        .applyAxisAngle(up, chase)
        .add(focus)
        .addScaledVector(rightVec, clamp(bend(pS + 4) * 13 - pX * 0.31, -1.49, 1.49))
      if (!reduced && hitInterp > 0.3) camera.position.y += 0.09 * sin(clockInterp * 59)
    }
    camera.updateProjectionMatrix()
    camera.lookAt(aim)

    updateCoast(clockInterp, camera.position, focus, front, reduced)

    jets.visible = !front && power > 0
    jetReach = power * Number(tuning.jetLength) * (1 + 0.27 * r.boostPower)
    nozzle.forEach((m, j) => {
      m.rotation.y = (j ? 1 : -1) * 0.094
      m.scale.set(1, 1, jetReach * (1 + (reduced ? 0 : 0.084 * sin(clockInterp * 41 + j * 4))))
    })

    updateSparks(r, clockInterp, front, power, reduced)
    trackMarks(clockInterp, power, reduced, front)

    confetti.visible = done && !reduced
    if (done) {
      confetti.children.forEach((m, j) => {
        m.position.set(4.4 * sin(977 * j), 5.65 - ((j * 0.613 + clockInterp * 0.88) % 6.28), cos(j * 2) * 2.8)
        m.rotation.set(clockInterp * 2 + j, j + clockInterp, j + clockInterp * 1.5)
      })
    }
  }

  return {
    paint,
    captureStep,
    resetStep,
    setPaint,
    setBanner,
    hero: hero.nodes.chassis,
    get jetReach() {
      return jetReach
    },
    get kartPaint() {
      return kartPaint
    },
    dispose() {
      disposeCoast()
      trackMarks.dispose()
      updateSparks.dispose()
      for (const k of karts) k.dispose()
      shadow.dispose()
      paper.dispose()
      for (const m of confMats) m.dispose()
      for (const d of jetDisposables) d.dispose()
      scene.remove(confetti)
    },
  }
}

// Stream both rear wheels' sparks as a single vertex-colored particle mesh.
// Keep the local space of the exhaust so the plume follows the chassis.
function createSparks(exhaust: T.Group) {
  const count = 64
  const shard = new T.OctahedronGeometry(1)
  const vertices = shard.getAttribute('position')
  const geometry = new T.BufferGeometry()
  const attribute = () =>
    new T.BufferAttribute(new Float32Array(count * vertices.count * 3), 3).setUsage(T.DynamicDrawUsage)
  const positions = attribute()
  const colors = attribute()
  geometry.setAttribute('position', positions)
  geometry.setAttribute('color', colors)
  const mat = new T.MeshBasicMaterial({ vertexColors: true })
  const mesh = new T.Mesh(geometry, mat)
  mesh.frustumCulled = false
  exhaust.add(mesh)
  const glow = [0xff7818, 0xffdc24, 0xfff8cf, 0x48ecff].map((color) => new T.Color(color))
  const pose = new T.Object3D()
  const point = new T.Vector3()
  const update = (r: Race, t: number, front: boolean, power: number, reduced: boolean) => {
    mesh.visible = !front && !!(r.drifting || r.boost || r.hit)
    if (!mesh.visible) return
    for (let j = 0; j < count; j++) {
      const f = (j * 0.387 + t * (r.boost ? 2.8 : 2.23)) % 1
      const s = j % 2 ? 1 : -1
      const mag = r.boost ? 1 : 0.44 + 0.56 * r.charge
      const glowStar = j % 8 < 2 && r.full
      pose.position.set(
        s * ((r.boost ? 0.58 : 1.01) + f * (0.35 + 0.93 * abs(sin(j)))),
        (r.boost ? 0.48 : 0.16) + sin(f * PI) * (0.11 + 0.66 * abs(sin(j * 1.7))),
        0.98 + f * (r.boost ? 3.36 : 2.31),
      )
      const w = (1 - f) * mag * (reduced ? 0.53 : 1)
      pose.scale.set(0.058 * w, 0.062 * w, (glowStar ? 0.52 : 0.36) * w)
      pose.rotation.set(0.59 * cos(f * PI), s * 0.46, 0)
      pose.updateMatrix()
      const color = glow[r.charge < 0.35 && !power && !r.hit ? 3 : j % 3]
      for (let k = 0; k < vertices.count; k++) {
        const index = j * vertices.count + k
        point.fromBufferAttribute(vertices, k).applyMatrix4(pose.matrix)
        positions.setXYZ(index, point.x, point.y, point.z)
        colors.setXYZ(index, color.r, color.g, color.b)
      }
    }
    positions.needsUpdate = true
    colors.needsUpdate = true
  }
  return Object.assign(update, {
    dispose() {
      shard.dispose()
      geometry.dispose()
      mat.dispose()
    },
  })
}
