import * as T from 'three'
import { Race } from './race'
import { canvasTexture } from './coast'

export function makeSmokeTexture() {
  return canvasTexture(128, 128, (c) => {
    c.clearRect(0, 0, 128, 128)
    // Seeded value noise gives every rotating puff a folded translucent
    // boundary. The radial falloff is zero before the card's edges.
    const pixels = c.createImageData(128, 128)
    function hash(x: number, y: number) {
      const h = Math.sin(x * 117.3 + y * 319.8) * 15113.925
      return h - Math.floor(h)
    }
    function layer(u: number, v: number) {
      const i = Math.floor(u),
        j = Math.floor(v)
      const x = u - i,
        y = v - j
      return (
        (hash(i, j) * (1 - x) + hash(i + 1, j) * x) * (1 - y) +
        (hash(i, j + 1) * (1 - x) + hash(i + 1, j + 1) * x) * y
      )
    }
    for (let y = 0; y < 128; y++)
      for (let x = 0; x < 128; x++) {
        const radius = Math.hypot(x - 64, y - 64) / 62
        const wave =
          layer(x / 24, y / 24) * 0.52 +
          layer(x / 11, y / 11) * 0.28 +
          layer(x / 5, y / 5) * 0.14 +
          layer(x / 2, y / 2) * 0.06
        const d = Math.max(0, Math.min(1, (1 - radius) * 1.42 + wave * 1.58 - 1.11))
        const a = 4 * (y * 128 + x)
        pixels.data[a] = 234 + wave * 21
        pixels.data[a + 1] = 210 + wave * 34
        pixels.data[a + 2] = 196 + wave * 38
        pixels.data[a + 3] = d * d * (3 - 2 * d) * wave * 186
      }
    c.putImageData(pixels, 0, 0)
  })
}

// Seamless dark rubber tire skid ribbons, billowing golden-hour sunlit coastal tire smoke,
// HDR additive full-charge starbursts, and soft exhaust bloom halos!
export function trails(scene: T.Scene, root: T.Group, r: Race, smokeTex: T.Texture) {
  // Match upgraded wide rear wheel stance (x = ±1.08, z = 0.88)
  const wheels = [-1, 1].map((side) => new T.Vector3(side * 1.08, 0.03, 0.88))
  const prevPos = wheels.map((p) => p.clone())
  const maxSegs = 82

  // Rich dual-groove rubber drift mark texture (clean feathered edges, dark vulcanized rubber streaks)
  const markTex = canvasTexture(64, 64, (c) => {
    c.clearRect(0, 0, 64, 64)
    const grad = c.createLinearGradient(0, 0, 64, 0)
    grad.addColorStop(0.0, 'rgba(14,14,20,0)')
    grad.addColorStop(0.14, 'rgba(14,14,20,0.78)')
    grad.addColorStop(0.32, 'rgba(14,14,20,0.34)')
    grad.addColorStop(0.5, 'rgba(14,14,20,0.82)')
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

  // Billowing camera-facing tire smoke sprites with per-puff smooth opacity fading (broad overlapping wispy plumes!)
  const smokeCount = 28
  const smokeGroup = new T.Group()
  root.add(smokeGroup)
  const smokeSprites: T.Sprite[] = []
  const smokeMats: T.SpriteMaterial[] = []
  const smokeHeights: T.IUniform<number>[] = []
  for (let k = 0; k < smokeCount; k++) {
    const sm = new T.SpriteMaterial({
      map: smokeTex,
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
      color: new T.Color(0xe5e3ed),
    })
    // Fade near the contact plane so the road cannot draw a sharp chord
    // through a rotating puff. The centre is relative to the wheel rig.
    const height = { value: 0 }
    smokeHeights.push(height)
    sm.onBeforeCompile = (shader) => {
      shader.uniforms.puffHeight = height
      shader.vertexShader =
        'uniform float puffHeight; varying float roadGap;\n' +
        shader.vertexShader.replace(
          '#include <fog_vertex>',
          '#include <fog_vertex>\nroadGap = puffHeight + rotatedPosition.y;',
        )
      shader.fragmentShader =
        'varying float roadGap;\n' +
        shader.fragmentShader.replace(
          '#include <map_fragment>',
          '#include <map_fragment>\ndiffuseColor.a *= smoothstep(.025, .274, roadGap);',
        )
    }
    smokeMats.push(sm)
    const sp = new T.Sprite(sm)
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
        depthTest: true,
        toneMapped: false,
      }),
    )
    star.position.set(side * 1.24, 0.42, 1.18)
    star.renderOrder = 6
    root.add(star)
    return star
  })

  // HDR incandescent exhaust bloom halo decaying smoothly to pure zero well inside quad bounds (ZERO hard quad clip!)
  const haze = canvasTexture(128, 128, (c) => {
    c.clearRect(0, 0, 128, 128)
    const g = c.createRadialGradient(64, 64, 0, 64, 64, 48)
    g.addColorStop(0.0, 'rgba(255,250,214,0.88)')
    g.addColorStop(0.24, 'rgba(255,180,52,0.50)')
    g.addColorStop(0.54, 'rgba(255,108,18,0.16)')
    g.addColorStop(0.8, 'rgba(255,76,8,0.03)')
    g.addColorStop(1.0, 'rgba(255,64,0,0)')
    c.fillStyle = g
    c.fillRect(0, 0, 128, 128)
  })
  const glows = [-1, 1].map((s) => {
    const m = new T.Sprite(
      new T.SpriteMaterial({
        map: haze,
        color: new T.Color(1.32, 0.98, 0.64),
        transparent: true,
        depthWrite: false,
        depthTest: true,
        blending: T.AdditiveBlending,
        opacity: 0.56,
        toneMapped: false,
      }),
    )
    // Positioned cleanly aft of tailpipe mouth with depth testing to eliminate hard depth-intersection cuts!
    m.position.set(0.86 * s, 1.12, 1.92)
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
      glows[j].scale.setScalar(0.88 * Math.min(1.42, activeJet))
    }

    const showSmoke = showFx && !reduced && (activeDrift || activeJet > 0.25 || (r.wide && r.player.v > 8))
    smokeGroup.visible = showSmoke
    if (showSmoke) {
      const maxOp = forceHeroEffects ? 0.69 : activeDrift ? 0.45 : 0.2
      for (let k = 0; k < smokeCount; k++) {
        const sp = smokeSprites[k]
        const sm = smokeMats[k]
        const f = (k / smokeCount + time * 1.18) % 1
        // In hero drift pose, weight billowing sunlit coastal smoke toward the loaded rear-outside wheel (matches reference.jpg!)
        const side = forceHeroEffects ? (k % 3 === 0 ? 1 : -1) : k % 2 === 0 ? -1 : 1
        const driftPush = forceHeroEffects ? -0.21 : (r.drifting || 0) * -0.32
        const swirlX = Math.sin(k * 2.3 + time * 2.6) * 0.37
        const riseY = 0.15 + f * 0.57 + Math.sin(f * Math.PI + k * 0.22) * 0.144
        smokeHeights[k].value = riseY
        const backZ = 0.74 + f * 1.93
        sp.position.set(side * (1.29 + f * 0.39) + swirlX + driftPush * f, riseY, backZ)
        const envelope = Math.pow(Math.sin(f * Math.PI), 0.67)
        const sc = (0.68 + f * 1.51) * (activeDrift ? 1.18 : 0.88)
        sp.scale.setScalar(sc)
        sm.opacity = envelope * (1 - f * 0.32) * maxOp
        sm.rotation = k * 1.17 + f * 1.35
      }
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
      for (const sm of smokeMats) sm.dispose()
      flares.dispose()
      haze.dispose()
    },
  })
}
