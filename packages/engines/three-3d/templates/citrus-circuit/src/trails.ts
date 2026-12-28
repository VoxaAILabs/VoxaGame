import * as T from 'three'
import { Race } from './race'
import { canvasTexture } from './coast'

// Project seamless dual rear tire skid ribbons, sunlit drift dust & crisp additive starbursts (zero box clipping!).
export function trails(scene: T.Scene, root: T.Group, r: Race) {
  const wheels = [-1, 1].map((side) => new T.Vector3(side * 0.97, 0.032, 0.84))
  const prevPos = wheels.map((p) => p.clone())
  const maxSegs = 68

  // Refined tapered tread-grain tire mark texture (subtle feathered rubber ribbons, not flat grey bars!)
  const markTex = canvasTexture(64, 64, (c) => {
    c.clearRect(0, 0, 64, 64)
    const grad = c.createLinearGradient(0, 0, 64, 0)
    grad.addColorStop(0.0, 'rgba(20,22,34,0)')
    grad.addColorStop(0.16, 'rgba(20,22,34,0.62)')
    grad.addColorStop(0.32, 'rgba(20,22,34,0.22)')
    grad.addColorStop(0.50, 'rgba(20,22,34,0.66)')
    grad.addColorStop(0.68, 'rgba(20,22,34,0.22)')
    grad.addColorStop(0.84, 'rgba(20,22,34,0.62)')
    grad.addColorStop(1.0, 'rgba(20,22,34,0)')
    c.fillStyle = grad
    c.fillRect(0, 0, 64, 64)
    // Subtle cross-tread micro-texture along v
    c.fillStyle = 'rgba(255,255,255,0.08)'
    for (let y = 0; y < 64; y += 8) {
      c.fillRect(6, y, 52, 2)
    }
  })
  markTex.wrapS = T.ClampToEdgeWrapping
  markTex.wrapT = T.RepeatWrapping

  const ribbonMat = new T.MeshBasicMaterial({
    map: markTex,
    transparent: true,
    opacity: 0.38,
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

  // Sunlit coastal tire dust puffs with wide zero-alpha margin (no hard quad corners!)
  const dustTex = canvasTexture(64, 64, (c) => {
    c.clearRect(0, 0, 64, 64)
    const g = c.createRadialGradient(32, 32, 2, 32, 32, 24)
    g.addColorStop(0, 'rgba(252,244,228,0.68)')
    g.addColorStop(0.45, 'rgba(242,230,206,0.28)')
    g.addColorStop(0.85, 'rgba(232,218,194,0.04)')
    g.addColorStop(1, 'rgba(232,218,194,0)')
    c.fillStyle = g
    c.fillRect(0, 0, 64, 64)
  })
  const dustCount = 24
  const dustGeo = new T.PlaneGeometry(0.52, 0.52)
  const dustMat = new T.MeshBasicMaterial({
    map: dustTex,
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
    side: T.DoubleSide,
  })
  const dustMesh = new T.InstancedMesh(dustGeo, dustMat, dustCount)
  dustMesh.frustumCulled = false
  root.add(dustMesh)
  const dustDummy = new T.Object3D()

  // Crisp additive full-charge starburst with generous 24px pure-zero alpha border (ZERO rectangular clipping!)
  const flares = canvasTexture(128, 128, (c) => {
    c.clearRect(0, 0, 128, 128)
    // Outer warm golden halo strictly inside r=40 (24px pure-zero margin to 64px canvas border!)
    const g = c.createRadialGradient(64, 64, 0, 64, 64, 40)
    g.addColorStop(0.0, 'rgba(255,255,235,1.0)')
    g.addColorStop(0.24, 'rgba(255,222,82,0.85)')
    g.addColorStop(0.55, 'rgba(255,148,24,0.34)')
    g.addColorStop(0.85, 'rgba(255,110,10,0.05)')
    g.addColorStop(1.0, 'rgba(255,90,0,0)')
    c.fillStyle = g
    c.fillRect(0, 0, 128, 128)
    // Sharp luminous 8-point starburst core strictly inside r=38
    c.fillStyle = 'rgba(255,255,248,0.98)'
    c.beginPath()
    for (let k = 0; k < 8; k++) {
      const a = (Math.PI * k) / 4
      const rad = k % 2 ? 7 : 38
      const px = 64 + rad * Math.cos(a)
      const py = 64 + rad * Math.sin(a)
      if (k === 0) c.moveTo(px, py)
      else c.lineTo(px, py)
    }
    c.closePath()
    c.fill()
  })
  const stars = [-1, 1].map((side) => {
    const star = new T.Sprite(
      new T.SpriteMaterial({
        map: flares,
        transparent: true,
        blending: T.AdditiveBlending,
        depthWrite: false,
        depthTest: false,
      }),
    )
    // Lifted slightly above tarmac & depthTest:false so it NEVER slices a straight cutoff line across the asphalt!
    star.position.set(side * 1.18, 0.42, 1.16)
    star.renderOrder = 6
    root.add(star)
    return star
  })

  // Exhaust boost glow with generous 18px zero-alpha border
  const haze = canvasTexture(64, 64, (c) => {
    c.clearRect(0, 0, 64, 64)
    const g = c.createRadialGradient(32, 32, 0, 32, 32, 22)
    g.addColorStop(0.0, 'rgba(255,248,200,0.95)')
    g.addColorStop(0.36, 'rgba(255,164,28,0.58)')
    g.addColorStop(0.78, 'rgba(255,96,12,0.10)')
    g.addColorStop(1.0, 'rgba(255,80,0,0)')
    c.fillStyle = g
    c.fillRect(0, 0, 64, 64)
  })
  const glows = [-1, 1].map((s) => {
    const m = new T.Sprite(
      new T.SpriteMaterial({
        map: haze,
        transparent: true,
        depthWrite: false,
        blending: T.AdditiveBlending,
        opacity: 0.78,
      }),
    )
    m.position.set(0.526 * s, 0.51, 1.93)
    m.renderOrder = 5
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
        ribbons[j].append(worldPt, prev, 0.13)
        prev.copy(worldPt)
      } else if (!r.drifting || !wasDrifting || d >= 2.4) {
        ribbons[j].hasPrevEdge = false
        prev.copy(worldPt)
      }
      stars[j].visible = !front && r.full
      stars[j].scale.setScalar((reduced ? 0.72 : 0.92 + 0.16 * Math.sin(time * 19 + j * 3.14)))
      glows[j].visible = !front && jet > 0
      glows[j].scale.setScalar(1.32 * jet)
    }

    const showDust = !front && !reduced && (!!r.drifting || (r.wide && r.player.v > 8))
    dustMesh.visible = showDust
    if (showDust) {
      for (let k = 0; k < dustCount; k++) {
        const f = (k / dustCount + time * 1.95) % 1
        const side = k % 2 === 0 ? -1 : 1
        const spread = 0.25 + f * 0.62
        dustDummy.position.set(
          side * (0.96 + Math.sin(k * 2.1) * 0.18 + f * 0.35),
          0.18 + f * 0.44 + Math.sin(f * Math.PI) * 0.12,
          0.95 + f * 2.45,
        )
        const sc = Math.sin(f * Math.PI) * (0.42 + f * 0.78) * (r.drifting ? 1.0 : 0.68) * spread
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
