import * as T from 'three'
import { Race } from './race'
import { canvasTexture } from './coast'

// Seamless dark rubber tire skid ribbons, billowing golden-hour sunlit coastal tire smoke,
// HDR additive full-charge starbursts, and soft exhaust bloom halos!
export function trails(scene: T.Scene, root: T.Group, r: Race) {
  // Match upgraded wide rear wheel stance (x = ±1.08, z = 0.88)
  const wheels = [-1, 1].map((side) => new T.Vector3(side * 1.08, 0.030, 0.88))
  const prevPos = wheels.map((p) => p.clone())
  const maxSegs = 82

  // Rich dual-groove rubber drift mark texture (clean feathered edges, dark vulcanized rubber streaks)
  const markTex = canvasTexture(64, 64, (c) => {
    c.clearRect(0, 0, 64, 64)
    const grad = c.createLinearGradient(0, 0, 64, 0)
    grad.addColorStop(0.0, 'rgba(14,14,20,0)')
    grad.addColorStop(0.14, 'rgba(14,14,20,0.78)')
    grad.addColorStop(0.32, 'rgba(14,14,20,0.34)')
    grad.addColorStop(0.50, 'rgba(14,14,20,0.82)')
    grad.addColorStop(0.68, 'rgba(14,14,20,0.34)')
    grad.addColorStop(0.86, 'rgba(14,14,20,0.78)')
    grad.addColorStop(1.0, 'rgba(14,14,20,0)')
    c.fillStyle = grad
    c.fillRect(0, 0, 64, 64)
    c.fillStyle = 'rgba(255,255,255,0.06)'
    for (let y = 0; y < 64; y += 8) {
      c.fillRect(6, y, 52, 2)
    }
  })
  markTex.wrapS = T.ClampToEdgeWrapping
  markTex.wrapT = T.RepeatWrapping

  const ribbonMat = new T.MeshBasicMaterial({
    map: markTex,
    transparent: true,
    opacity: 0.56,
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

  // Multi-lobe organic billowing coastal tire smoke puff with generous pure-zero outer border!
  const smokeTex = canvasTexture(128, 128, (c) => {
    c.clearRect(0, 0, 128, 128)
    const lobes: readonly [number, number, number, number][] = [
      [64, 64, 34, 0.56],
      [50, 56, 26, 0.44],
      [78, 58, 25, 0.42],
      [62, 48, 24, 0.40],
      [56, 74, 24, 0.36],
      [74, 72, 22, 0.34],
    ]
    for (const [lx, ly, lr, alpha] of lobes) {
      const g = c.createRadialGradient(lx, ly, 2, lx, ly, lr)
      // Golden-hour warm sunlit cream-apricot core fading into soft warm-mist edge
      g.addColorStop(0.0, `rgba(255,238,210,${alpha})`)
      g.addColorStop(0.48, `rgba(244,218,186,${alpha * 0.48})`)
      g.addColorStop(0.84, `rgba(222,200,180,${alpha * 0.08})`)
      g.addColorStop(1.0, 'rgba(220,198,178,0)')
      c.fillStyle = g
      c.fillRect(0, 0, 128, 128)
    }
  })

  // Billowing camera-facing tire smoke sprites trailing behind both rear tires during drift & boost!
  const smokeCount = 32
  const smokeMat = new T.SpriteMaterial({
    map: smokeTex,
    transparent: true,
    opacity: 0.48,
    depthWrite: false,
    color: new T.Color(0xffe7c6),
  })
  const smokeGroup = new T.Group()
  root.add(smokeGroup)
  const smokeSprites: T.Sprite[] = []
  for (let k = 0; k < smokeCount; k++) {
    const sp = new T.Sprite(smokeMat)
    sp.renderOrder = 3
    smokeGroup.add(sp)
    smokeSprites.push(sp)
  }

  // Crisp additive full-charge starburst with generous pure-zero alpha border (ZERO rectangular clipping!)
  const flares = canvasTexture(128, 128, (c) => {
    c.clearRect(0, 0, 128, 128)
    const g = c.createRadialGradient(64, 64, 0, 64, 64, 40)
    g.addColorStop(0.0, 'rgba(255,255,238,1.0)')
    g.addColorStop(0.24, 'rgba(255,216,82,0.88)')
    g.addColorStop(0.56, 'rgba(255,140,22,0.36)')
    g.addColorStop(0.86, 'rgba(255,96,10,0.05)')
    g.addColorStop(1.0, 'rgba(255,80,0,0)')
    c.fillStyle = g
    c.fillRect(0, 0, 128, 128)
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
        toneMapped: false,
      }),
    )
    star.position.set(side * 1.24, 0.42, 1.18)
    star.renderOrder = 6
    root.add(star)
    return star
  })

  // HDR incandescent exhaust bloom halo aligned directly to our upswept brushed-steel tailpipes!
  const haze = canvasTexture(128, 128, (c) => {
    c.clearRect(0, 0, 128, 128)
    const g = c.createRadialGradient(64, 64, 0, 64, 64, 42)
    g.addColorStop(0.0, 'rgba(255,250,214,0.96)')
    g.addColorStop(0.32, 'rgba(255,168,36,0.62)')
    g.addColorStop(0.72, 'rgba(255,88,12,0.14)')
    g.addColorStop(1.0, 'rgba(255,64,0,0)')
    c.fillStyle = g
    c.fillRect(0, 0, 128, 128)
  })
  const glows = [-1, 1].map((s) => {
    const m = new T.Sprite(
      new T.SpriteMaterial({
        map: haze,
        color: new T.Color(1.45, 1.08, 0.72),
        transparent: true,
        depthWrite: false,
        blending: T.AdditiveBlending,
        opacity: 0.85,
        toneMapped: false,
      }),
    )
    m.position.set(0.84 * s, 1.12, 1.66)
    m.renderOrder = 5
    root.add(m)
    return m
  })

  let lastClock = -1
  let wasDrifting = false
  const worldPt = new T.Vector3()

  function update(time: number, jet: number, reduced: boolean, front: boolean, forceHeroEffects = false) {
    if (lastClock > r.clock || r.clock === 0) {
      wasDrifting = false
      for (const rib of ribbons) rib.reset()
    }
    const showFx = forceHeroEffects || !front
    const activeDrift = forceHeroEffects || !!r.drifting
    const activeJet = forceHeroEffects ? Math.max(jet, 1.15) : jet

    for (const [j, q] of wheels.entries()) {
      worldPt.copy(q).applyQuaternion(root.quaternion).add(root.position)
      const prev = prevPos[j]
      const d = worldPt.distanceTo(prev)
      if (!front && !forceHeroEffects && wasDrifting && r.drifting && d > 0.14 && d < 2.4) {
        ribbons[j].append(worldPt, prev, 0.17)
        prev.copy(worldPt)
      } else if (!r.drifting || !wasDrifting || d >= 2.4) {
        ribbons[j].hasPrevEdge = false
        prev.copy(worldPt)
      }
      stars[j].visible = !front && !forceHeroEffects && r.full
      stars[j].scale.setScalar(reduced ? 0.72 : 0.92 + 0.16 * Math.sin(time * 19 + j * 3.14))
      glows[j].visible = showFx && activeJet > 0.04
      glows[j].scale.setScalar(1.38 * Math.min(1.8, activeJet))
    }

    const showSmoke = showFx && !reduced && (activeDrift || activeJet > 0.25 || (r.wide && r.player.v > 8))
    smokeGroup.visible = showSmoke
    if (showSmoke) {
      for (let k = 0; k < smokeCount; k++) {
        const sp = smokeSprites[k]
        const f = (k / smokeCount + time * 1.45) % 1
        const side = k % 2 === 0 ? -1 : 1
        const driftPush = forceHeroEffects ? -0.45 : (r.drifting || 0) * -0.32
        const swirlX = Math.sin(k * 2.3 + time * 3.0) * 0.22
        const riseY = 0.20 + f * 0.92 + Math.sin(f * Math.PI) * 0.24
        const backZ = 0.92 + f * 3.35
        sp.position.set(
          side * (1.06 + f * 0.56) + swirlX + driftPush * f,
          riseY,
          backZ,
        )
        const envelope = Math.sin(f * Math.PI)
        const sc = envelope * (0.68 + f * 1.48) * (activeDrift ? 1.15 : 0.78)
        sp.scale.setScalar(Math.max(0.02, sc))
        sp.material.rotation = k * 0.9 + f * 1.4
      }
      smokeMat.opacity = forceHeroEffects ? 0.52 : activeDrift ? 0.46 : 0.30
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
      smokeTex.dispose()
      smokeMat.dispose()
      flares.dispose()
      haze.dispose()
    },
  })
}
