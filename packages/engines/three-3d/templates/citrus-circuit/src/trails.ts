import * as T from 'three'
import { Race } from './race'
import { canvasTexture } from './coast'

// Project seamless dual rear tire skid ribbons & coastal drift dust puffs onto the road.
export function trails(scene: T.Scene, root: T.Group, r: Race) {
  const wheels = [-1, 1].map((side) => new T.Vector3(side * 0.97, 0.032, 0.84))
  const prevPos = wheels.map((p) => p.clone())
  const maxSegs = 68

  // Soft tread-striped tire mark texture (eliminates hard rectangular ladder seams!)
  const markTex = canvasTexture(64, 32, (c) => {
    c.clearRect(0, 0, 64, 32)
    // Three parallel rubber tread ribs with soft lateral feathering
    const grad = c.createLinearGradient(0, 0, 64, 0)
    grad.addColorStop(0.0, 'rgba(26,22,34,0)')
    grad.addColorStop(0.14, 'rgba(26,22,34,0.68)')
    grad.addColorStop(0.32, 'rgba(26,22,34,0.34)')
    grad.addColorStop(0.5, 'rgba(26,22,34,0.72)')
    grad.addColorStop(0.68, 'rgba(26,22,34,0.34)')
    grad.addColorStop(0.86, 'rgba(26,22,34,0.68)')
    grad.addColorStop(1.0, 'rgba(26,22,34,0)')
    c.fillStyle = grad
    c.fillRect(0, 0, 64, 32)
  })
  markTex.wrapS = T.ClampToEdgeWrapping
  markTex.wrapT = T.RepeatWrapping

  // Two independent ring-buffered non-overlapping quad ribbons (left & right rear tires)
  const ribbonMat = new T.MeshBasicMaterial({
    map: markTex,
    transparent: true,
    opacity: 0.46,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    side: T.DoubleSide,
  })

  function createTireRibbon() {
    const posArr = new Float32Array(maxSegs * 4 * 3)
    const uvArr = new Float32Array(maxSegs * 4 * 2)
    const idxArr: number[] = []
    for (let k = 0; k < maxSegs; k++) {
      const b = k * 4
      idxArr.push(b, b + 1, b + 2, b + 2, b + 1, b + 3)
      uvArr[b * 2] = 0
      uvArr[b * 2 + 1] = 0
      uvArr[(b + 1) * 2] = 1
      uvArr[(b + 1) * 2 + 1] = 0
      uvArr[(b + 2) * 2] = 0
      uvArr[(b + 2) * 2 + 1] = 1
      uvArr[(b + 3) * 2] = 1
      uvArr[(b + 3) * 2 + 1] = 1
    }
    const geo = new T.BufferGeometry()
    const posAttr = new T.BufferAttribute(posArr, 3).setUsage(T.DynamicDrawUsage)
    geo.setAttribute('position', posAttr)
    geo.setAttribute('uv', new T.BufferAttribute(uvArr, 2))
    geo.setIndex(idxArr)
    geo.setDrawRange(0, 0)
    const mesh = new T.Mesh(geo, ribbonMat)
    mesh.frustumCulled = false
    scene.add(mesh)
    return {
      mesh,
      geo,
      posAttr,
      cursor: 0,
      count: 0,
      hasPrevEdge: false,
      prevL: new T.Vector3(),
      prevR: new T.Vector3(),
      reset() {
        this.cursor = 0
        this.count = 0
        this.hasPrevEdge = false
        this.geo.setDrawRange(0, 0)
      },
      append(a: T.Vector3, b: T.Vector3, halfW: number) {
        const dx = a.x - b.x
        const dz = a.z - b.z
        const len = Math.hypot(dx, dz) || 1
        // Perpendicular lateral vector on ground plane
        const rx = (-dz / len) * halfW
        const rz = (dx / len) * halfW
        const l0x = this.hasPrevEdge ? this.prevL.x : b.x - rx
        const l0y = this.hasPrevEdge ? this.prevL.y : b.y
        const l0z = this.hasPrevEdge ? this.prevL.z : b.z - rz
        const r0x = this.hasPrevEdge ? this.prevR.x : b.x + rx
        const r0y = this.hasPrevEdge ? this.prevR.y : b.y
        const r0z = this.hasPrevEdge ? this.prevR.z : b.z + rz
        const l1x = a.x - rx
        const l1y = a.y
        const l1z = a.z - rz
        const r1x = a.x + rx
        const r1y = a.y
        const r1z = a.z + rz
        const base = (this.cursor % maxSegs) * 4
        this.posAttr.setXYZ(base, l0x, l0y, l0z)
        this.posAttr.setXYZ(base + 1, r0x, r0y, r0z)
        this.posAttr.setXYZ(base + 2, l1x, l1y, l1z)
        this.posAttr.setXYZ(base + 3, r1x, r1y, r1z)
        this.prevL.set(l1x, l1y, l1z)
        this.prevR.set(r1x, r1y, r1z)
        this.hasPrevEdge = true
        this.cursor++
        this.count = Math.min(maxSegs, this.count + 1)
        this.geo.setDrawRange(0, this.count * 6)
        this.posAttr.needsUpdate = true
      },
    }
  }

  const ribbons = [createTireRibbon(), createTireRibbon()]

  // Sunlit coastal tire dust puffs kicking up softly behind rear wheels during drift/off-line driving
  const dustTex = canvasTexture(64, 64, (c) => {
    const g = c.createRadialGradient(32, 32, 4, 32, 32, 32)
    g.addColorStop(0, 'rgba(244,234,214,0.75)')
    g.addColorStop(0.5, 'rgba(232,218,194,0.34)')
    g.addColorStop(1, 'rgba(220,204,180,0)')
    c.fillStyle = g
    c.fillRect(0, 0, 64, 64)
  })
  const dustCount = 26
  const dustGeo = new T.PlaneGeometry(0.55, 0.55)
  const dustMat = new T.MeshBasicMaterial({
    map: dustTex,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    side: T.DoubleSide,
  })
  const dustMesh = new T.InstancedMesh(dustGeo, dustMat, dustCount)
  dustMesh.frustumCulled = false
  root.add(dustMesh)
  const dustDummy = new T.Object3D()

  // Full-charge rear wheel star flares & exhaust boost glow halos
  const flares = canvasTexture(128, 128, (c) => {
    const g = c.createRadialGradient(64, 64, 0, 64, 64, 64)
    g.addColorStop(0, '#ffffe4')
    g.addColorStop(0.3, '#ffcc40ab')
    g.addColorStop(1, '#ff7a1500')
    c.fillStyle = g
    c.fillRect(0, 0, 128, 128)
    c.fillStyle = 'white'
    c.beginPath()
    for (let k = 0; k < 8; k++) {
      const a = (Math.PI * k) / 4
      const rad = k % 2 ? 12 : 56
      c.lineTo(64 + rad * Math.cos(a), 64 + rad * Math.sin(a))
    }
    c.fill()
  })
  const stars = [-1, 1].map((side) => {
    const star = new T.Sprite(new T.SpriteMaterial({ map: flares, depthWrite: false }))
    star.position.set(side * 1.22, 0.31, 1.18)
    root.add(star)
    return star
  })
  const haze = canvasTexture(64, 64, (c) => {
    const g = c.createRadialGradient(32, 32, 0, 32, 32, 32)
    g.addColorStop(0, '#fff1bc')
    g.addColorStop(0.32, '#ff9a0d9e')
    g.addColorStop(1, '#ff570000')
    c.fillStyle = g
    c.fillRect(0, 0, 64, 64)
  })
  const glows = [-1, 1].map((s) => {
    const m = new T.Sprite(
      new T.SpriteMaterial({ map: haze, depthWrite: false, blending: T.AdditiveBlending, opacity: 0.72 }),
    )
    m.position.set(0.526 * s, 0.51, 1.93)
    root.add(m)
    return m
  })

  let lastClock = -1
  let wasDrifting = false
  const worldPt = new T.Vector3()

  function update(time: number, jet: number, reduced: boolean, front: boolean) {
    if (lastClock > r.clock || r.clock === 0) {
      wasDrifting = false
      for (const rib of ribbons) rib.reset()
    }
    for (const [j, q] of wheels.entries()) {
      worldPt.copy(q).applyQuaternion(root.quaternion).add(root.position)
      const prev = prevPos[j]
      const d = worldPt.distanceTo(prev)
      if (!front && wasDrifting && r.drifting && d > 0.14 && d < 2.4) {
        ribbons[j].append(worldPt, prev, 0.135)
        prev.copy(worldPt)
      } else if (!r.drifting || !wasDrifting || d >= 2.4) {
        ribbons[j].hasPrevEdge = false
        prev.copy(worldPt)
      }
      stars[j].visible = !front && r.full
      stars[j].scale.setScalar(reduced ? 0.72 : 1 + 0.18 * Math.sin(time * 19 + j * 3.14))
      glows[j].visible = !front && jet > 0
      glows[j].scale.setScalar(1.28 * jet)
    }

    // Soft tire dust plumes during drift or off-line shoulder driving
    const showDust = !front && !reduced && (!!r.drifting || (r.wide && r.player.v > 8))
    dustMesh.visible = showDust
    if (showDust) {
      for (let k = 0; k < dustCount; k++) {
        const f = (k / dustCount + time * 1.95) % 1
        const side = k % 2 === 0 ? -1 : 1
        const spread = 0.25 + f * 0.65
        dustDummy.position.set(
          side * (0.96 + Math.sin(k * 2.1) * 0.18 + f * 0.35),
          0.14 + f * 0.46 + Math.sin(f * Math.PI) * 0.12,
          0.95 + f * 2.45,
        )
        const sc = Math.sin(f * Math.PI) * (0.45 + f * 0.85) * (r.drifting ? 1.0 : 0.7) * spread
        dustDummy.scale.setScalar(Math.max(0.01, sc))
        dustDummy.rotation.set(-0.2, time * 0.6 + k, k * 1.3 + f * 2.2)
        dustDummy.updateMatrix()
        dustMesh.setMatrixAt(k, dustDummy.matrix)
      }
      dustMesh.instanceMatrix.needsUpdate = true
    }

    for (const rib of ribbons) rib.mesh.visible = !front && !r.final && r.clock > 0
    lastClock = r.clock
    wasDrifting = !!r.drifting
  }

  return Object.assign(update, {
    dispose() {
      for (const rib of ribbons) {
        scene.remove(rib.mesh)
        rib.geo.dispose()
      }
      markTex.dispose()
      ribbonMat.dispose()
      dustTex.dispose()
      dustGeo.dispose()
      dustMat.dispose()
      flares.dispose()
      haze.dispose()
    },
  })
}
