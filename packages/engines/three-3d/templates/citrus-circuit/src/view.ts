import * as T from 'three'
import { trails } from './trails'
import { sculpt, finishes } from './sculpt'
import { canvasTexture, coast, meshData } from './coast'
import { SUN_DIRECTION } from './atmosphere'
import { installCitrusPostFx } from './postfx'
import { pos, heading, bend, clamp, Race } from './race'

const { PI, sin, cos, min, abs } = Math
const up = new T.Vector3(0, 1, 0)

function createKartMaterial(side: T.Side, isFurPart: boolean): T.MeshPhysicalMaterial {
  const mat = new T.MeshPhysicalMaterial({
    vertexColors: true,
    roughness: 1.0,
    metalness: 1.0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.05,
    envMapIntensity: isFurPart ? 0.28 : 0.74,
    side,
  })
  mat.customProgramCacheKey = () => `citrus-kart-golden-nanolize-v5-${side}-${isFurPart ? 1 : 0}`
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uSunDir = { value: SUN_DIRECTION.clone() }
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec3 aMatParams;
        varying vec3 vMatParams;
        varying vec3 vLocalPos;
        varying vec3 vWorldNorm;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vMatParams = aMatParams;
        vLocalPos = position;
        vWorldNorm = normalize(mat3(modelMatrix) * objectNormal);`,
      )
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec3 uSunDir;
        varying vec3 vMatParams;
        varying vec3 vLocalPos;
        varying vec3 vWorldNorm;
        float furHash(vec3 p) {
          p = fract(p * vec3(443.897, 441.423, 437.195));
          p += dot(p, p.yzx + 19.19);
          return fract((p.x + p.y) * p.z);
        }
        float furNoise(vec3 p) {
          vec3 i = floor(p);
          vec3 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          float n000 = furHash(i);
          float n100 = furHash(i + vec3(1.0, 0.0, 0.0));
          float n010 = furHash(i + vec3(0.0, 1.0, 0.0));
          float n110 = furHash(i + vec3(1.0, 1.0, 0.0));
          float n001 = furHash(i + vec3(0.0, 0.0, 1.0));
          float n101 = furHash(i + vec3(1.0, 0.0, 1.0));
          float n011 = furHash(i + vec3(0.0, 1.0, 1.0));
          float n111 = furHash(i + vec3(1.0, 1.0, 1.0));
          return mix(
            mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
            mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y),
            f.z
          );
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        // Preserve deep fiery metallic candy-orange lacquer with automotive metallic flake & tactile fur-strand breakup!
        float lumaC = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));
        float isNeutral = smoothstep(0.68, 0.94, min(diffuseColor.r, min(diffuseColor.g, diffuseColor.b)));
        float satBoost = (1.0 - isNeutral) * mix(0.10, 0.24, smoothstep(0.4, 0.9, vMatParams.z));
        diffuseColor.rgb = max(vec3(0.0), mix(vec3(lumaC), diffuseColor.rgb, 1.0 + satBoost));
        // Layer 1+2 metallic candy-lacquer flake, deep rich burnt-orange copper saturation & subtle lower-skirt wear!
        float isLacquer = smoothstep(0.75, 0.98, vMatParams.z) * (1.0 - step(0.5, vMatParams.y));
        float flake = furNoise(vLocalPos * 96.0);
        if (isLacquer * (1.0 - isNeutral) > 0.5) {
          diffuseColor.rgb = pow(max(diffuseColor.rgb, vec3(0.001)), vec3(1.22)) * (0.94 + (flake - 0.5) * 0.14);
        }
        // Subtle lower-chassis road grit scuffing below y = 0.34m
        float lowerWear = (1.0 - smoothstep(0.24, 0.42, vLocalPos.y)) * (1.0 - step(0.85, vMatParams.x));
        diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.84 + vec3(0.03, 0.025, 0.02), lowerWear * 0.35);
        // Tactile directional fur-strand tonal breakup on all fur surfaces (zero smooth plastic spheres!)
        float isFurVert = step(0.87, vMatParams.x) * (1.0 - step(0.01, vMatParams.y)) * (1.0 - step(0.01, vMatParams.z));
        if (isFurVert > 0.5) {
          vec3 strandCoord = vec3(vLocalPos.x * 52.0, vLocalPos.y * 20.0, vLocalPos.z * 52.0);
          float strand1 = furNoise(strandCoord);
          float strand2 = furNoise(strandCoord * 2.5 + vec3(7.1, 3.3, 11.7));
          float strand = strand1 * 0.60 + strand2 * 0.40;
          diffuseColor.rgb *= mix(0.76, 1.20, strand);
        }`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        // Real screen-space derivative (dFdx/dFdy) directional fur-strand micro-bump & leather pebble grain!
        float bumpFurMask = step(0.87, vMatParams.x) * (1.0 - step(0.01, vMatParams.y)) * (1.0 - step(0.01, vMatParams.z));
        if (bumpFurMask > 0.5) {
          vec3 sc = vec3(vLocalPos.x * 58.0, vLocalPos.y * 22.0, vLocalPos.z * 58.0);
          float hFur = furNoise(sc) * 0.65 + furNoise(sc * 2.3 + vec3(4.1, 9.2, 2.7)) * 0.35;
          vec3 dPosX = dFdx(vViewPosition);
          vec3 dPosY = dFdy(vViewPosition);
          float dHx = dFdx(hFur);
          float dHy = dFdy(hFur);
          vec3 surfGrad = normalize(cross(dPosY, normal) * dHx + cross(normal, dPosX) * dHy + vec3(1e-6));
          normal = normalize(normal - surfGrad * 0.34);
        }`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        roughnessFactor = clamp(vMatParams.x, 0.06, 0.96);
        float furRoughMask = step(0.87, vMatParams.x) * (1.0 - step(0.01, vMatParams.y));
        float roughVar = furNoise(vec3(vLocalPos.x * 48.0, vLocalPos.y * 22.0, vLocalPos.z * 48.0)) - 0.5;
        if (furRoughMask > 0.5) {
          roughnessFactor = clamp(roughnessFactor + roughVar * 0.20, 0.72, 0.98);
        } else {
          // Real 3-layer roughness variation across metallic paint, brushed steel, rubber & leather!
          float lowerGrit = (1.0 - smoothstep(0.24, 0.42, vLocalPos.y)) * 0.14;
          roughnessFactor = clamp(roughnessFactor + roughVar * 0.14 + lowerGrit, 0.06, 0.96);
        }`,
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
        `vec3 viewDir = normalize(vViewPosition);
        vec3 wN = normalize(vWorldNorm);
        vec3 sunW = normalize(uSunDir);
        float ndv = clamp(dot(normal, viewDir), 0.0, 1.0);
        float sunSide = clamp(dot(wN, sunW) * 0.5 + 0.5, 0.0, 1.0);
        float furMask = step(0.87, vMatParams.x) * (1.0 - step(0.01, vMatParams.y)) * (1.0 - step(0.01, vMatParams.z));
        if (furMask > 0.5 || ${isFurPart ? 'true' : 'false'}) {
          // Pixar tactile anisotropic fur sheen + crisp golden-hour backlight rim (rich dark contrast, zero chalky wash!)
          float furFresnel = pow(1.0 - ndv, 2.55);
          float strandSheen = 0.72 + 0.52 * furNoise(vec3(vLocalPos.x * 48.0, vLocalPos.y * 22.0, vLocalPos.z * 48.0));
          float upBoost = 0.52 + 0.48 * clamp(wN.y * 0.5 + 0.5, 0.0, 1.0);
          vec3 warmRim = vec3(1.12, 0.66, 0.24) * (0.28 + 0.78 * sunSide) * upBoost;
          vec3 coolRim = vec3(0.18, 0.36, 0.58) * (1.0 - sunSide) * 0.26;
          outgoingLight += (warmRim + coolRim) * furFresnel * strandSheen * 0.40;
          outgoingLight += diffuseColor.rgb * vec3(0.24, 0.13, 0.06) * (0.25 + 0.75 * sunSide) * 0.14;
        } else {
          // Crisp golden-hour Fresnel rim along metallic lacquer fenders, chrome bezels & bronze rims
          float edge = pow(1.0 - ndv, 4.0);
          vec3 rimCol = mix(vec3(0.12, 0.24, 0.40), vec3(0.96, 0.62, 0.26), sunSide);
          outgoingLight += edge * rimCol * (0.18 + 0.20 * vMatParams.z);
        }
        #include <opaque_fragment>`,
      )
  }
  return mat
}

// Create crisp non-mirrored curved racing number decal plates (`#7` on orange lacquer, white roundel `3` on emerald!)
function createRacingDecals(id: number): {
  noseMesh: T.Mesh
  rearMesh: T.Mesh
  disposables: Array<{ dispose(): void }>
} {
  const isHero = id === 0
  const label = isHero ? '#7' : String(id)
  const tex = canvasTexture(256, 256, (c) => {
    c.clearRect(0, 0, 256, 256)
    if (isHero) {
      // Bold slanted white `#7` painted directly onto gleaming orange hood (matching reference.jpg!)
      c.save()
      c.translate(128, 134)
      c.transform(1, 0, -0.18, 1, 0, 0)
      c.font = 'italic 900 154px "Arial Black", "Impact", sans-serif'
      c.textAlign = 'center'
      c.textBaseline = 'middle'
      c.fillStyle = 'rgba(85, 32, 4, 0.28)'
      c.fillText(label, 4, 6)
      c.fillStyle = '#fffcf5'
      c.fillText(label, 0, 0)
      c.restore()
    } else {
      // Crisp white circular racing roundel with bold charcoal numeral (`3` for emerald Shiba kart!)
      c.beginPath()
      c.arc(128, 128, 108, 0, PI * 2)
      c.fillStyle = '#faf6ec'
      c.fill()
      c.lineWidth = 10
      c.strokeStyle = '#18242e'
      c.stroke()
      c.font = '900 144px "Arial Black", sans-serif'
      c.textAlign = 'center'
      c.textBaseline = 'middle'
      c.fillStyle = '#16202a'
      c.fillText(label, 128, 134)
    }
  })

  const mat = new T.MeshPhysicalMaterial({
    map: tex,
    transparent: true,
    alphaTest: 0.04,
    depthWrite: false,
    roughness: 0.16,
    metalness: 0.06,
    clearcoat: 1.0,
    clearcoatRoughness: 0.06,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  })

  // Exact hood-conforming curved nose decal patch computed directly from sculpt.ts's nose loft formula!
  // Guarantees upright, non-mirrored `#7` / `3` / `1` / `2` hugging the exact metallic hood (+0.015m offset, ZERO clipping!).
  const segX = 12
  const segY = 10
  const decalW = isHero ? 0.56 : 0.42
  const zFront = isHero ? -1.24 : -1.20
  const zBack = isHero ? -0.60 : -0.74
  const np: number[] = []
  const nuv: number[] = []
  const nIdx: number[] = []
  for (let iv = 0; iv <= segY; iv++) {
    const vTex = iv / segY // 0 = front/bottom, 1 = back/top toward cockpit
    const z = zFront + vTex * (zBack - zFront)
    const vLoft = (0.58 - z) / 2.10
    const snoutPinch = Math.pow(Math.max(0, (vLoft - 0.36) / 0.64), 1.32)
    const halfW = 0.58 - snoutPinch * 0.24
    const noseSlope = Math.max(0, (vLoft - 0.44) / 0.56)
    const topH = 0.74 - Math.pow(noseSlope, 1.15) * 0.44
    const botY = 0.24 + Math.pow(vLoft, 2.4) * 0.05
    const midY = botY + topH * 0.42
    const radY = topH * 0.58
    for (let iu = 0; iu <= segX; iu++) {
      const uTex = iu / segX // 0 = viewer's left (+X), 1 = viewer's right (-X) when facing front of kart
      const x = (0.5 - uTex) * decalW
      const ratio = clamp(Math.abs(x) / Math.max(0.08, halfW), 0, 0.90)
      const sinU = Math.pow(ratio, 1 / 0.72)
      const cosU = Math.sqrt(Math.max(0.01, 1 - sinU * sinU))
      const ySurf = midY + Math.pow(cosU, 0.76) * radY + 0.015
      np.push(x, ySurf, z)
      nuv.push(uTex, vTex)
    }
  }
  const stride = segX + 1
  for (let iv = 0; iv < segY; iv++) {
    for (let iu = 0; iu < segX; iu++) {
      const a = iv * stride + iu
      const b = a + 1
      const c = a + stride
      const d = c + 1
      nIdx.push(a, b, c, b, d, c)
    }
  }
  const noseGeo = new T.BufferGeometry()
  noseGeo.setAttribute('position', new T.Float32BufferAttribute(np, 3))
  noseGeo.setAttribute('uv', new T.Float32BufferAttribute(nuv, 2))
  noseGeo.setIndex(nIdx)
  noseGeo.computeVertexNormals()
  const noseMesh = new T.Mesh(noseGeo, mat)

  // Curved upright non-mirrored rear engine deck decal (+0.016m clear of rear cowl!)
  const rearGeo = new T.PlaneGeometry(isHero ? 0.44 : 0.36, isHero ? 0.44 : 0.36, 8, 4)
  const rp = rearGeo.getAttribute('position')
  for (let k = 0; k < rp.count; k++) {
    const x = rp.getX(k)
    rp.setZ(k, -x * x * 0.32)
  }
  rearGeo.computeVertexNormals()
  const rearMesh = new T.Mesh(rearGeo, mat)
  rearMesh.rotation.set(-0.34, 0, 0, 'YXZ')
  rearMesh.position.set(0, 0.635, 1.385)

  return { noseMesh, rearMesh, disposables: [tex, mat, noseGeo, rearGeo] }
}

// Create 3-layer HDR incandescent exhaust jet flames aligned straight along the upswept brushed-steel tailpipes!
function createUpsweptExhaustFlames(parent: T.Group, scaleMult = 1.0) {
  const group = new T.Group()
  parent.add(group)
  const nozzles: T.Group[] = []
  const disposables: Array<{ dispose(): void }> = []

  // Dynamic jagged multi-tongue roaring flame geometry (organic fire burst, NOT a smooth candle cone!)
  const flameProfile = [
    new T.Vector2(0.056, 0.0),
    new T.Vector2(0.118, 0.10),
    new T.Vector2(0.142, 0.26),
    new T.Vector2(0.110, 0.44),
    new T.Vector2(0.068, 0.66),
    new T.Vector2(0.024, 0.86),
    new T.Vector2(0.0, 1.0),
  ]
  const flameGeo = new T.LatheGeometry(flameProfile, 14)
  const fp = flameGeo.getAttribute('position')
  for (let k = 0; k < fp.count; k++) {
    const x = fp.getX(k)
    const y = fp.getY(k)
    const z = fp.getZ(k)
    const a = Math.atan2(z, x)
    const tongue = 1 + 0.28 * sin(a * 5 + y * 9) * clamp(y * 1.6, 0, 1)
    fp.setXYZ(k, x * tongue, y, z * tongue)
  }
  flameGeo.computeVertexNormals()
  disposables.push(flameGeo)

  // HDR colors > 1.5 trigger crisp selective UnrealBloomPass for explosive movie-grade jet tongues!
  const layers = [
    { color: new T.Color(2.5, 0.62, 0.08), sx: 1.48, sy: 0.82, sz: 1.48, opacity: 0.56, additive: true },
    { color: new T.Color(3.1, 1.38, 0.18), sx: 1.06, sy: 0.68, sz: 1.06, opacity: 0.90, additive: true },
    { color: new T.Color(3.8, 3.4, 2.3), sx: 0.60, sy: 0.46, sz: 0.60, opacity: 1.0, additive: false },
  ]
  const mats = layers.map(
    (l) =>
      new T.MeshBasicMaterial({
        color: l.color,
        transparent: l.opacity < 1.0,
        opacity: l.opacity,
        blending: l.additive ? T.AdditiveBlending : T.NormalBlending,
        depthWrite: !l.additive,
        toneMapped: false,
      }),
  )
  disposables.push(...mats)

  // Exact upswept exhaust direction vector matching sculpt.ts tailpipe tip:
  // from [s*0.74, 0.79, 1.25] -> [s*0.80, 0.96, 1.48] => delta = [s*0.06, +0.17, +0.23]
  const upAxis = new T.Vector3(0, 1, 0)
  for (const sgn of [-1, 1]) {
    const dir = new T.Vector3(sgn * 0.06, 0.17, 0.23).normalize()
    const mouth = new T.Group()
    mouth.position.set(sgn * 0.802, 0.962, 1.482)
    mouth.quaternion.setFromUnitVectors(upAxis, dir)
    group.add(mouth)
    nozzles.push(mouth)

    layers.forEach((l, j) => {
      const fire = new T.Mesh(flameGeo, mats[j])
      fire.scale.set(l.sx * scaleMult, l.sy * scaleMult, l.sz * scaleMult)
      fire.position.y = -0.02 + j * 0.02
      mouth.add(fire)
    })
  }

  return {
    group,
    nozzles,
    update(visible: boolean, reach: number, time: number, reduced: boolean) {
      group.visible = visible && reach > 0.02
      if (!group.visible) return
      nozzles.forEach((m, j) => {
        const flicker = reduced ? 1 : 1 + 0.12 * sin(time * 47 + j * 3.7) + 0.06 * cos(time * 79 + j)
        const radPulse = reduced ? 1 : 0.94 + 0.10 * sin(time * 38 + j * 2.1)
        m.scale.set(radPulse, Math.max(0.18, reach * flicker), radPulse)
      })
    },
    dispose() {
      for (const d of disposables) d.dispose()
      parent.remove(group)
    },
  }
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
    m.name = b.name === 'head' ? ['raccoon', 'rabbit', 'fox', 'shiba'][id] + ' driver head' : b.name
    nodes[b.name] = m
    rig.add(m)
    m.castShadow = true
    m.receiveShadow = true
  }

  // Attach crisp non-mirrored racing decals (`#7` / `3` / `1` / `2`) onto chassis
  const decals = createRacingDecals(id)
  rig.add(decals.noseMesh, decals.rearMesh)
  disposables.push(...decals.disposables)

  // Attach glowing twin vintage chrome-bezel headlight lenses with fluted optical Fresnel glass ribs & warm filament core!
  const bulbTex = canvasTexture(128, 128, (c) => {
    c.clearRect(0, 0, 128, 128)
    const g = c.createRadialGradient(64, 64, 4, 64, 64, 62)
    g.addColorStop(0.0, '#fffef2')
    g.addColorStop(0.28, '#ffe9a8')
    g.addColorStop(0.62, '#d89c42')
    g.addColorStop(0.88, '#6e4c24')
    g.addColorStop(1.0, '#3a2d20')
    c.fillStyle = g
    c.fillRect(0, 0, 128, 128)
    // Vintage vertical glass lens fluting & concentric Fresnel reflector rings
    c.strokeStyle = 'rgba(255, 245, 210, 0.28)'
    c.lineWidth = 2
    for (let x = 14; x <= 114; x += 10) {
      c.beginPath()
      c.moveTo(x, 6)
      c.lineTo(x, 122)
      c.stroke()
    }
    c.strokeStyle = 'rgba(72, 46, 18, 0.30)'
    for (const r of [24, 40, 54]) {
      c.beginPath()
      c.arc(64, 64, r, 0, PI * 2)
      c.stroke()
    }
  })
  const bulbGeo = new T.SphereGeometry(0.118, 18, 12, 0, PI * 2, 0, PI * 0.58)
  const bulbMat = new T.MeshStandardMaterial({
    map: bulbTex,
    emissiveMap: bulbTex,
    color: 0xfff5d8,
    emissive: 0xffd270,
    emissiveIntensity: 1.95,
    roughness: 0.12,
    metalness: 0.08,
    toneMapped: false,
  })
  disposables.push(bulbTex, bulbGeo, bulbMat)
  for (const s of [-1, 1]) {
    const lens = new T.Mesh(bulbGeo, bulbMat)
    lens.position.set(s * 0.565, 0.635, -1.192)
    lens.rotation.set(-PI / 2, 0, s * 0.06)
    lens.scale.set(1.0, 0.55, 1.0)
    rig.add(lens)
  }

  // Hero Raccoon oversized vintage aviator goggle translucent convex sky-reflective blue glass lenses!
  if (id === 0 && nodes.head) {
    const lensGeo = new T.SphereGeometry(0.215, 22, 16, 0, PI * 2, 0, PI * 0.52)
    const lensMat = new T.MeshPhysicalMaterial({
      color: 0x103c70,
      transparent: true,
      opacity: 0.56,
      roughness: 0.04,
      metalness: 0.18,
      clearcoat: 1.0,
      clearcoatRoughness: 0.02,
      envMapIntensity: 2.1,
      depthWrite: false,
    })
    const specGeo = new T.SphereGeometry(0.055, 12, 8)
    const specMat = new T.MeshBasicMaterial({
      color: new T.Color(1.15, 1.24, 1.32),
      transparent: true,
      opacity: 0.52,
      blending: T.AdditiveBlending,
      depthWrite: false,
    })
    disposables.push(lensGeo, lensMat, specGeo, specMat)
    for (const s of [-1, 1]) {
      const gx = s * 0.295
      const gy = 0.585
      const gz = -0.735
      const yawG = -s * 0.25
      const gLens = new T.Mesh(lensGeo, lensMat)
      gLens.position.set(gx, gy, gz)
      gLens.rotation.set(-PI / 2 + 0.04, yawG, 0, 'YXZ')
      gLens.scale.set(1.06, 0.44, 0.88)
      nodes.head.add(gLens)

      // Subtle crisp curved sky-reflection highlight arc on upper-left of each convex goggle lens
      const glint = new T.Mesh(specGeo, specMat)
      glint.position.set(gx - 0.055, gy + 0.065, gz - 0.088)
      glint.scale.set(1.4, 0.52, 0.35)
      glint.rotation.set(0.25, yawG, 0.38)
      nodes.head.add(glint)
    }
  }

  // Upswept exhaust flames for every kart (hero roars on boost & glows on fast drift; rivals glow during race!)
  const flames = createUpsweptExhaustFlames(rig, id === 0 ? 1.0 : 0.82)

  // Rival warm sunlit rear dust plume (gives #3 Shiba Inu authentic racing dust trail just like reference.jpg!)
  let rivalDust: T.Group | null = null
  const rivalDustSprites: T.Sprite[] = []
  if (id !== 0) {
    const rDustTex = canvasTexture(64, 64, (c) => {
      c.clearRect(0, 0, 64, 64)
      const g = c.createRadialGradient(32, 32, 2, 32, 32, 24)
      g.addColorStop(0.0, 'rgba(255,235,205,0.52)')
      g.addColorStop(0.55, 'rgba(240,214,182,0.22)')
      g.addColorStop(1.0, 'rgba(228,200,172,0)')
      c.fillStyle = g
      c.fillRect(0, 0, 64, 64)
    })
    const rDustMat = new T.SpriteMaterial({
      map: rDustTex,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    })
    disposables.push(rDustTex, rDustMat)
    rivalDust = new T.Group()
    root.add(rivalDust)
    for (let k = 0; k < 10; k++) {
      const sp = new T.Sprite(rDustMat)
      rivalDust.add(sp)
      rivalDustSprites.push(sp)
    }
  }

  const cloth = nodes.bandanna.geometry.getAttribute('position') as T.BufferAttribute
  const rest = cloth.array.slice()

  // Grounded contact AO skirt (tight 4-wheel contact ovals matching wide stance + chassis underbelly shadow)
  const underGeo = new T.PlaneGeometry(3.55, 4.05)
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
  under.position.y = 0.024
  root.add(under)
  disposables.push(underGeo, underMat)

  const wheel = Object.keys(nodes).filter((k) => k.startsWith('wheel'))
  return {
    root,
    rig,
    nodes,
    flames,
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
      forceHeroPose = false,
    ) {
      const flutter = reduced ? 0 : 1
      rig.position.y = 0.006 + 0.007 * sin(t * 23) * min(1, v * 0.1) * flutter
      nodes.head.rotation.set(
        -0.03 + 0.032 * sin(t * 3.9) * flutter,
        forceHeroPose ? 0.18 : front ? 0.34 + 0.055 * sin(t * 2.1) * flutter : yaw * 0.29,
        forceHeroPose ? -0.06 : -0.08 * sin(t * 2.2) * Number(front) * flutter + yaw * 0.22,
      )
      if (nodes.tail) {
        nodes.tail.rotation.set(
          0.14 * sin(t * 6) * flutter,
          -0.08 + 0.16 * cos(t * 4) * flutter,
          0.06,
        )
      }
      // Dynamic split red cloth scarf streaming cleanly up-and-back against the cerulean sky!
      nodes.bandanna.rotation.y = forceHeroPose ? -0.18 : front ? 0.52 : -0.14 + yaw * 0.36
      nodes.bandanna.position.set(-0.34, 1.43, 0.26)
      nodes.bandanna.rotation.x = forceHeroPose ? 0.22 : front ? 0.08 : -0.04 - jet * 0.12
      nodes.bandanna.scale.set(1, 1, forceHeroPose ? 1.15 : front ? 0.96 : 1.0)
      for (let k = 0; k < cloth.count; k++) {
        const z = rest[k * 3 + 2]
        const waveSpeed = forceHeroPose ? 18 : 9 + v * 0.46
        cloth.setY(
          k,
          rest[k * 3 + 1] + flutter * z * (0.115 - 0.035 * jet) * sin(z * 5.2 - t * waveSpeed),
        )
        cloth.setX(
          k,
          rest[k * 3] + flutter * z * 0.045 * cos(z * 4.4 - t * (waveSpeed * 0.85)),
        )
        cloth.setZ(k, z * (1 + jet * 0.32))
      }
      cloth.needsUpdate = true
      for (const k of wheel) {
        const frontWheel = k.startsWith('wheel_f')
        const steerAngle = forceHeroPose
          ? 0.44
          : front
            ? 0.22
            : -steer * 0.34 - yaw * 0.52
        nodes[k].rotation.set(
          -spin / (frontWheel ? 0.375 : 0.445),
          frontWheel ? steerAngle : 0,
          0,
          'YXZ',
        )
      }
      if (rivalDust) {
        const showDust = (!front && v > 8 && !reduced) || forceHeroPose
        rivalDust.visible = showDust
        if (showDust) {
          for (let k = 0; k < rivalDustSprites.length; k++) {
            const f = (k / rivalDustSprites.length + t * 1.6) % 1
            const side = k % 2 === 0 ? -1 : 1
            const sp = rivalDustSprites[k]
            sp.position.set(side * (1.02 + f * 0.42), 0.22 + f * 0.65, 1.05 + f * 2.8)
            const sc = Math.sin(f * PI) * (0.55 + f * 1.15)
            sp.scale.setScalar(Math.max(0.02, sc))
          }
        }
      }
    },
    dispose() {
      flames.dispose()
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
  const postFx = installCitrusPostFx(renderer, scene, camera)

  // Sculpted ground-contact AO shadow: soft underbelly oval + crisp wide-stance 4-wheel contact footprints
  const shadow = canvasTexture(128, 128, (g) => {
    g.clearRect(0, 0, 128, 128)
    const body = g.createRadialGradient(64, 64, 14, 64, 64, 54)
    body.addColorStop(0, 'rgba(12,14,26,0.78)')
    body.addColorStop(0.55, 'rgba(16,20,34,0.44)')
    body.addColorStop(1, 'rgba(20,24,40,0)')
    g.fillStyle = body
    g.fillRect(0, 0, 128, 128)
    for (const wx of [24, 104]) {
      for (const wz of [34, 94]) {
        const wGrad = g.createRadialGradient(wx, wz, 3, wx, wz, 20)
        wGrad.addColorStop(0, 'rgba(8,10,18,0.86)')
        wGrad.addColorStop(0.58, 'rgba(12,14,24,0.38)')
        wGrad.addColorStop(1, 'rgba(16,20,34,0)')
        g.fillStyle = wGrad
        g.fillRect(wx - 22, wz - 22, 44, 44)
      }
    }
  })

  const karts = [0, 1, 2, 3].map((id) => parts(scene, id, shadow))
  const hero = karts[0]
  const trackMarks = trails(scene, hero.root, r)
  ctx.setFocalObject(hero.rig)

  const exhaust = new T.Group()
  hero.root.add(exhaust)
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
  let stagedMode: 'none' | 'reference' | 'overview' = 'none'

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

  function applyOverviewStage() {
    camera.fov = 52
    camera.near = 0.5
    camera.far = 2600
    camera.position.set(-46, 86, 88)
    camera.updateProjectionMatrix()
    camera.lookAt(78, 4, -22)
    updateCoast(1.2, camera.position, hero.root.position, false, false)
    postFx.update(0, false)
    renderer.render(scene, camera)
  }

  function applyReferenceStage() {
    // Bull's-eye reference.jpg composition on the sweeping coastal cliff curve (camS = 110.2) looking WNW:
    // - Upper-left third: sheer rocky cliff-top Lighthouse & keeper's cottages + low golden sun to its left!
    // - Center background: turquoise-to-teal Mediterranean bay, sea stacks & white sailboats!
    // - Left foreground: red-white apex curb, horizontal rustic dry-stone wall, stratified limestone cliff & overhanging Umbrella Pine!
    // - Center-left midground: Rival #3 (emerald Shiba Inu) rounding the bend in front of the stone overlook & W-beam guardrail!
    // - Right foreground: Hero #7 (fiery metallic orange raccoon) drifting toward camera against clean cerulean sky with flowing red scarf, roaring upswept exhaust flame, incandescent rear sparks & warm tire smoke!
    const heroS = 103.8
    const heroX = -1.62
    const shibaS = 84.5
    const shibaX = 1.65
    const refTime = 1.42

    for (let idx = 0; idx < karts.length; idx++) {
      const model = karts[idx]
      if (idx === 0) {
        model.root.visible = true
        model.root.position.copy(pos(heroS, heroX))
        const slope = Math.atan2(pos(heroS + 2).y - pos(heroS - 2).y, 4)
        // Expressive front-3/4 drift slip angle showcasing `#7` orange nose, exposed coilovers, bronze rims, upswept steel exhaust & flame!
        model.root.rotation.set(slope, heading(heroS) - 0.58, 0, 'YXZ')
        model.rig.rotation.z = 0.052
        model.animate(refTime, 28, 34, -0.35, 0.6, false, 1.0, false, true)
        model.flames.update(true, 1.32, refTime, false)
      } else if (idx === 3) {
        model.root.visible = true
        model.root.position.copy(pos(shibaS, shibaX))
        const slope = Math.atan2(pos(shibaS + 2).y - pos(shibaS - 2).y, 4)
        model.root.rotation.set(slope, heading(shibaS) - 0.22, 0, 'YXZ')
        model.rig.rotation.z = 0.038
        model.animate(refTime, 25, 29, -0.22, 0.35, false, 0.72, false, true)
        model.flames.update(true, 0.88, refTime + 0.4, false)
      } else {
        model.root.visible = false
      }
    }

    // Low dramatic front-3/4 cinematic camera ahead of #7 looking WNW back along the sweeping coastal bend!
    // Elevated slightly to +1.76m so the turquoise Mediterranean bay & sea stacks open cleanly under the lighthouse cliff!
    const camAnchor = pos(110.0, 0.44, 1.76)
    const lookAnchor = pos(94.4, -0.22, 1.06)
    camera.fov = 44
    camera.near = 0.14
    camera.far = 2600
    camera.position.copy(camAnchor)
    camera.updateProjectionMatrix()
    camera.lookAt(lookAnchor)

    updateCoast(refTime, camera.position, hero.root.position, false, false)
    updateSparks(r, refTime, false, 1.0, false, true)
    trackMarks(refTime, 1.15, false, false, true)
    postFx.update(0.45, false)
    confetti.visible = false
    renderer.render(scene, camera)
  }

  function paint(menu: boolean, dt: number, tuning: any, alpha = 1) {
    setPaint(tuning.kartPaint)
    if (stagedMode === 'reference') {
      applyReferenceStage()
      return
    }
    if (stagedMode === 'overview') {
      applyOverviewStage()
      return
    }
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
        // Hero showcase stance framing #7 on right foreground against golden-hour lighthouse cliff & bay!
        root.position.set(1.52 * (1 - portrait) - 0.05 * portrait, 0, 0.35 * (1 - portrait))
        root.rotation.set(0, PI - 0.66, 0)
        model.rig.rotation.z = 0
      } else {
        root.position.copy(pos(cS, cX))
        root.rotation.set(Math.atan2(pos(cS + 2).y - pos(cS - 2).y, 4), heading(cS) + cYaw, 0, 'YXZ')
        model.rig.rotation.z = reduced ? 0 : -cYaw * 0.052
      }
      model.animate(clockInterp, cV, cSpin, cYaw, cSteer, front, power, reduced)

      // Drive upswept incandescent exhaust flames: hero flares on boost/drift/fast pace; rivals flicker during race!
      if (car.i === 0) {
        const cruiseFlicker = !front && cV > 16 && (r.drifting || cV > 20) ? 0.34 : 0
        jetReach = power > 0 ? power * Number(tuning.jetLength) * (1 + 0.27 * r.boostPower) : cruiseFlicker
        model.flames.update(!front && jetReach > 0.05, jetReach, clockInterp, reduced)
      } else {
        const rivalFlame = !front && cV > 14 ? 0.42 + 0.16 * sin(clockInterp * 6 + car.i * 2.1) : 0
        model.flames.update(!front && rivalFlame > 0.1, rivalFlame, clockInterp + car.i, reduced)
      }
    }

    const focus = hero.root.position
    camera.near = 0.14
    camera.far = 2600
    if (front) {
      const size = 4.78 + 4.18 * portrait
      camera.fov = (2 * Math.atan(size / 13) * 180) / PI
      camera.position.set(0.68 * (1 - portrait) - 0.95 * portrait, 1.62, 6.52)
      aim.set(-0.26 * (1 - portrait), 1.56 + 0.14 * portrait, -0.35 * (1 - portrait))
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
    updateSparks(r, clockInterp, front, power, reduced, false)
    trackMarks(clockInterp, Math.max(power, jetReach * 0.45), reduced, front, false)
    postFx.update(power * r.boostPower, reduced)

    confetti.visible = done && !reduced
    if (done) {
      confetti.children.forEach((m, j) => {
        m.position.set(4.4 * sin(977 * j), 5.65 - ((j * 0.613 + clockInterp * 0.88) % 6.28), cos(j * 2) * 2.8)
        m.rotation.set(clockInterp * 2 + j, j + clockInterp, j + clockInterp * 1.5)
      })
    }
  }

  // Expose lightweight debug & verification bridge for reference-angle staging & 120Hz/uneven-dt jitter checks.
  const win = globalThis as unknown as {
    __CITRUS_DEBUG__?: {
      stageReferenceShot(): void
      stageOverviewShot(): void
      clearReferenceShot(): void
      measureInterpolation(cam: T.Camera): {
        hz120: { frozenFrames: number; maxCamDistDeltaMm: number; samples: number }
        unevenDt: { frozenFrames: number; maxCamDistDeltaMm: number; samples: number }
      }
      postFxActive: boolean
    }
  }

  const measureSequence = (dts: number[], cam: T.Camera) => {
    const saved = {
      clock: r.clock,
      s: r.player.s,
      x: r.player.x,
      v: r.player.v,
      yaw: r.player.yaw,
      steer: r.player.steer,
      spin: r.player.spin,
    }
    // Warm up kart to full cruising speed on straightaway
    r.reset(42)
    for (let k = 0; k < 45; k++) {
      captureStep()
      r.step(1 / 60, { left: false, right: false, brake: false, drift: false })
    }
    let accum = 0
    const fixedDt = 1 / 60
    let frozenFrames = 0
    let maxCamDistDeltaMm = 0
    const prevHeroPos = new T.Vector3()
    let prevCamDist = -1
    const tuningStub = { reducedMotion: false, jetLength: 1.4, kartPaint }
    for (let i = 0; i < dts.length; i++) {
      accum += dts[i]
      while (accum >= fixedDt) {
        captureStep()
        r.step(fixedDt, { left: false, right: false, brake: false, drift: false })
        accum -= fixedDt
      }
      const alpha = accum / fixedDt
      paint(false, dts[i], tuningStub, alpha)
      const camDist = cam.position.distanceTo(hero.root.position)
      if (i > 0) {
        if (hero.root.position.distanceTo(prevHeroPos) < 1e-5) frozenFrames++
        const deltaMm = Math.abs(camDist - prevCamDist) * 1000
        if (deltaMm > maxCamDistDeltaMm) maxCamDistDeltaMm = deltaMm
      }
      prevHeroPos.copy(hero.root.position)
      prevCamDist = camDist
    }
    // Restore clean playable state
    r.reset(42)
    r.clock = saved.clock
    r.player.s = saved.s
    r.player.x = saved.x
    r.player.v = saved.v
    r.player.yaw = saved.yaw
    r.player.steer = saved.steer
    r.player.spin = saved.spin
    resetStep()
    return {
      frozenFrames,
      maxCamDistDeltaMm: +maxCamDistDeltaMm.toFixed(3),
      samples: dts.length,
    }
  }

  win.__CITRUS_DEBUG__ = {
    stageReferenceShot() {
      stagedMode = 'reference'
      applyReferenceStage()
    },
    stageOverviewShot() {
      stagedMode = 'overview'
      applyOverviewStage()
    },
    clearReferenceShot() {
      stagedMode = 'none'
    },
    measureInterpolation(cam: T.Camera) {
      const seq120 = Array.from({ length: 60 }, () => 1 / 120)
      const seqUneven = Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? 0.011 : 0.0137))
      return {
        hz120: measureSequence(seq120, cam),
        unevenDt: measureSequence(seqUneven, cam),
      }
    },
    get postFxActive() {
      return postFx.active
    },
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
      delete win.__CITRUS_DEBUG__
      postFx.dispose()
      disposeCoast()
      trackMarks.dispose()
      updateSparks.dispose()
      for (const k of karts) k.dispose()
      shadow.dispose()
      paper.dispose()
      for (const m of confMats) m.dispose()
      scene.remove(confetti)
    },
  }
}

// Movie-grade streaking incandescent orange-gold sparks spraying off both sliding rear tires!
function createSparks(exhaust: T.Group) {
  const count = 96
  // Razor-sharp diamond streak needle geometry (eliminates chunky boxy shards!)
  const shard = new T.OctahedronGeometry(1, 0)
  const vertices = shard.getAttribute('position')
  const geometry = new T.BufferGeometry()
  const attribute = () =>
    new T.BufferAttribute(new Float32Array(count * vertices.count * 3), 3).setUsage(T.DynamicDrawUsage)
  const positions = attribute()
  const colors = attribute()
  geometry.setAttribute('position', positions)
  geometry.setAttribute('color', colors)
  const mat = new T.MeshBasicMaterial({
    vertexColors: true,
    toneMapped: false,
    blending: T.AdditiveBlending,
    transparent: true,
    opacity: 0.94,
    depthWrite: false,
  })
  const mesh = new T.Mesh(geometry, mat)
  mesh.frustumCulled = false
  mesh.renderOrder = 5
  exhaust.add(mesh)
  // HDR incandescent spark palette (> 1.4 triggers crisp selective UnrealBloomPass streaks!)
  const glow = [
    new T.Color(2.9, 1.15, 0.16), // incandescent orange-gold
    new T.Color(3.2, 2.25, 0.42), // bright molten gold
    new T.Color(3.6, 3.35, 2.15), // white-hot spark core
    new T.Color(0.85, 2.35, 3.0), // cyan mini-charge accent
  ]
  const pose = new T.Object3D()
  const point = new T.Vector3()
  const update = (r: Race, t: number, front: boolean, power: number, reduced: boolean, forceShow = false) => {
    mesh.visible = forceShow || (!front && !!(r.drifting || r.boost || r.hit))
    if (!mesh.visible) return
    const boostMode = forceShow || !!r.boost
    for (let j = 0; j < count; j++) {
      const speed = boostMode ? 2.85 : 2.35
      const f = (j * 0.371 + t * speed) % 1
      const s = j % 2 ? 1 : -1
      const mag = boostMode ? 1.0 : 0.48 + 0.52 * r.charge
      const fanOut = (0.28 + 1.05 * abs(sin(j * 1.9))) * f
      const arcLift = sin(f * PI) * (0.14 + 0.72 * abs(sin(j * 2.7)))
      // Anchor right at wide rear tire contact patches (x = ±1.06, z = 0.88) spraying dynamically backward & outward!
      pose.position.set(
        s * (1.02 + fanOut * (s < 0 ? 1.15 : 0.85)),
        0.07 + arcLift + f * 0.22,
        0.90 + f * (boostMode ? 3.55 : 2.55),
      )
      const fade = (1 - f) * mag * (reduced ? 0.55 : 1.0)
      const streakLen = (j % 5 === 0 ? 0.68 : 0.42) * fade
      pose.scale.set(0.022 * fade, 0.022 * fade, streakLen)
      pose.rotation.set(-0.22 + 0.48 * cos(f * PI), s * (0.22 + 0.28 * abs(sin(j))), 0)
      pose.updateMatrix()
      const color = glow[!forceShow && r.charge < 0.35 && !power && !r.hit ? 3 : j % 3]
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
