import * as THREE from "three";
import { ALLOYS, type MaterialLibrary } from "../studio/alloyMaterials.ts";
import { AlloyBatchBuilder } from "./geometryBuilders.ts";

const TWO_PI = Math.PI * 2;
const PETAL_COUNT = 8;

export const VAULT_CENTER = { x: 0, y: 132, z: 54 } as const;

export interface VaultIrisRig {
  readonly root: THREE.Group;
  update(bloom: number, charge: number, windPhase: number, elapsed: number): void;
  dispose(): void;
}

/**
 * Builds the Hero 3D Mechanical Chronometer Iris Vault mounted at the crown center (0, +132).
 * - 8 interlocking chamfered champagne-brass & rose-copper Iris Petals physically pivot outward
 *   in a precision Leica-lens spiral aperture bloom as `bloom` advances 0 -> 1!
 * - Reveals an inner twin-axis spinning Celestial Tourbillon Star cradling a glowing ruby jewel
 *   plus rising golden dust motes during climax celebration!
 */
export function createVaultIris(materials: MaterialLibrary): VaultIrisRig {
  const root = new THREE.Group();
  root.position.set(VAULT_CENTER.x, VAULT_CENTER.y, VAULT_CENTER.z);
  const disposables: Array<{ dispose(): void }> = [];

  // =========================================================================
  // 1. STORY 4 ELEVATED TURRET BEZEL, BOTTLE-GREEN ENAMEL & 16 BLUED MICRO-SCREWS
  // =========================================================================
  const housingB = new AlloyBatchBuilder();
  // Deep architectural turret cylinder anchoring cleanly back to Story 1 (-48 .. +12)!
  housingB.addChamferedRing(ALLOYS.midnightIron, 0, 0, -44, 62, 12, 54, 1.6, 96);
  housingB.addChamferedRing(ALLOYS.anthracite, 0, 0, -14, 69, 16, 30, 1.9, 96);
  housingB.addChamferedRing(ALLOYS.champagneBrass, 0, 0, 2, 67, 11, 18, 1.6, 96);
  housingB.addChamferedRing(ALLOYS.bottleGreenEnamel, 0, 0, 9.5, 62, 7.5, 6, 0.7, 96);
  housingB.addChamferedRing(ALLOYS.polishedGold, 0, 0, 12.5, 55, 2.4, 3.2, 0.45, 96);
  housingB.addDisc(ALLOYS.midnightIron, 0, 0, -24, 56, 6, 0.8, 0, 64);

  // 16 uniform flame-blued turret bezel micro-screws
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * TWO_PI + Math.PI / 16;
    housingB.addSlottedScrew(ALLOYS.flameBluedSteel, Math.cos(a) * 59.2, Math.sin(a) * 59.2, 13.0, 2.1, i * 23);
  }
  const housingMesh = housingB.compile(materials.alloyMaterial);
  root.add(housingMesh);
  disposables.push(housingMesh.geometry);

  // Ultra-clear convex Optical Fresnel Sapphire Dome arching cleanly over the Iris Vault!
  // Zero diffuse haze straight-on — crystal sharp view of petals & ruby Tourbillon Star,
  // with crisp physical grazing rim & dual studio softbox catchlights!
  const domeGeo = new THREE.SphereGeometry(54, 64, 24, 0, TWO_PI, 0, Math.PI * 0.34);
  domeGeo.rotateX(Math.PI * 0.5);
  const domeMesh = new THREE.Mesh(domeGeo, materials.crystalRingMaterial);
  domeMesh.position.z = -18;
  root.add(domeMesh);
  disposables.push(domeGeo);

  // Dynamic liquid-gold resonance charge ring around the turret lip
  const chargeRingGeo = new THREE.RingGeometry(53.2, 56.6, 96);
  const chargeRingMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uCharge: { value: 0 },
      uTime: { value: 0 },
    },
    vertexShader: `varying vec2 vPos;
void main() {
  vPos = position.xy;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`,
    fragmentShader: `varying vec2 vPos;
uniform float uCharge;
uniform float uTime;
void main() {
  float ang = atan(vPos.x, vPos.y);
  float norm = fract(ang / 6.2831853 + 1.0);
  float filled = step(norm, uCharge);
  float glowEdge = exp(-abs(norm - uCharge) * 28.0) * step(0.01, uCharge);
  float shimmer = 0.85 + 0.15 * sin(uTime * 5.0 + norm * 24.0);
  vec3 gold = vec3(1.55, 1.12, 0.42) * shimmer;
  vec3 idle = vec3(0.28, 0.24, 0.18);
  vec3 col = mix(idle, gold, filled) + vec3(1.8, 1.35, 0.65) * glowEdge;
  float alpha = mix(0.22, 0.96, filled) + glowEdge * 0.5;
  gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
}`,
  });
  const chargeRing = new THREE.Mesh(chargeRingGeo, chargeRingMat);
  chargeRing.position.z = 11.4;
  root.add(chargeRing);
  disposables.push(chargeRingGeo, chargeRingMat);

  // =========================================================================
  // 2. 8 INTERLOCKING 3D CHAMFERED BRASS & ROSE-COPPER IRIS PETALS
  // =========================================================================
  const petalPivots: THREE.Group[] = [];
  const petalShape = new THREE.Shape();
  // Curved scimitar aperture blade pivoting from outer pin at (0,0) inward toward center (-46, 0)
  petalShape.moveTo(0, -6.5);
  petalShape.quadraticCurveTo(-22, -23, -49, -4.5);
  petalShape.quadraticCurveTo(-53, 1.5, -45, 7.5);
  petalShape.quadraticCurveTo(-24, 15, 2, 7.2);
  petalShape.quadraticCurveTo(9, 0.5, 0, -6.5);
  petalShape.closePath();

  const hole = new THREE.Path();
  hole.absarc(-24, -1.5, 4.2, 0, TWO_PI, true);
  petalShape.holes.push(hole);

  for (let i = 0; i < PETAL_COUNT; i++) {
    const a = (i / PETAL_COUNT) * TWO_PI;
    const pivotR = 48.5;
    const pivot = new THREE.Group();
    pivot.position.set(Math.cos(a) * pivotR, Math.sin(a) * pivotR, 2.2 + (i % 2) * 1.45);
    pivot.rotation.z = a;

    const pB = new AlloyBatchBuilder();
    const fin = i % 2 === 0 ? ALLOYS.champagneBrass : ALLOYS.roseCopper;
    pB.addExtrudedShape(fin, petalShape, 0, 0, 0, 2.6, 0.45, 0, 24);
    pB.addSlottedScrew(ALLOYS.flameBluedSteel, 0, 0, 1.7, 2.6, i * 45);
    pB.addDisc(ALLOYS.polishedGold, -24, -1.5, 1.4, 5.2, 1.4, 0.3, 0, 20);
    const pMesh = pB.compile(materials.alloyMaterial);
    pivot.add(pMesh);
    disposables.push(pMesh.geometry);

    root.add(pivot);
    petalPivots.push(pivot);
  }

  // =========================================================================
  // 3. INNER CELESTIAL TOURBILLON STAR CORE (Revealed when Iris Blooms!)
  // =========================================================================
  const starGroup = new THREE.Group();
  starGroup.position.z = -10;
  root.add(starGroup);

  const outerCage = new THREE.Group();
  const ocB = new AlloyBatchBuilder();
  ocB.addChamferedRing(ALLOYS.satinGold, 0, 0, 0, 34, 4.2, 5.5, 0.7, 64);
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * TWO_PI;
    ocB.addRod(
      ALLOYS.polishedGold,
      [Math.cos(a) * 13, Math.sin(a) * 13, 0],
      [Math.cos(a) * 32, Math.sin(a) * 32, 0],
      1.8,
      0.9,
      14,
    );
  }
  const ocMesh = ocB.compile(materials.alloyMaterial);
  outerCage.add(ocMesh);
  disposables.push(ocMesh.geometry);
  starGroup.add(outerCage);

  const innerCage = new THREE.Group();
  const icB = new AlloyBatchBuilder();
  icB.addChamferedRing(ALLOYS.flameBluedSteel, 0, 0, 2, 21, 3.0, 4.5, 0.55, 48);
  icB.addChamferedRing(ALLOYS.roseCopper, 0, 0, -2, 15, 2.4, 3.6, 0.45, 48);
  const icMesh = icB.compile(materials.alloyMaterial);
  innerCage.add(icMesh);
  disposables.push(icMesh.geometry);
  starGroup.add(innerCage);

  // Faceted Burmese pigeon-blood Ruby Star Jewel at heart of Tourbillon (deep faceted fire, zero pink-white washout!)
  const coreJewelGeo = new THREE.IcosahedronGeometry(11.5, 0);
  const coreJewelMat = materials.rubyMaterial.clone();
  coreJewelMat.color.setHex(0x880824);
  coreJewelMat.emissive.setHex(0x6B051B);
  coreJewelMat.emissiveIntensity = 0.25;
  coreJewelMat.flatShading = true;
  coreJewelMat.roughness = 0.03;
  coreJewelMat.clearcoat = 1.0;
  coreJewelMat.clearcoatRoughness = 0.015;
  coreJewelMat.needsUpdate = true;
  const coreJewel = new THREE.Mesh(coreJewelGeo, coreJewelMat);
  coreJewel.position.z = 1;
  starGroup.add(coreJewel);
  disposables.push(coreJewelGeo, coreJewelMat);

  // Subtle golden starburst halo inside vault well
  const glowDiscGeo = new THREE.CircleGeometry(46, 48);
  const glowDiscMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uBloom: { value: 0 },
      uTime: { value: 0 },
    },
    vertexShader: `varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`,
    fragmentShader: `varying vec2 vUv;
uniform float uBloom;
uniform float uTime;
void main() {
  vec2 p = (vUv - 0.5) * 2.0;
  float r = length(p);
  float ang = atan(p.y, p.x);
  float rays = 0.72 + 0.28 * cos(ang * 12.0 - uTime * 2.6);
  float radial = exp(-r * r * 3.4) * rays;
  vec3 col = mix(vec3(1.5, 0.45, 0.52), vec3(1.85, 1.38, 0.56), smoothstep(0.0, 0.8, r));
  gl_FragColor = vec4(col * uBloom * radial, clamp(radial * uBloom * 0.92, 0.0, 1.0));
}`,
  });
  const glowDisc = new THREE.Mesh(glowDiscGeo, glowDiscMat);
  glowDisc.position.z = -15;
  root.add(glowDisc);
  disposables.push(glowDiscGeo, glowDiscMat);

  // =========================================================================
  // 4. SHIMMERING GOLDEN DUST MOTES RISING FROM OPENED VAULT
  // =========================================================================
  const moteCount = 36;
  const moteGeo = new THREE.BufferGeometry();
  const motePos = new Float32Array(moteCount * 3);
  const moteSeeds = new Float32Array(moteCount * 3);
  let s = 31337;
  const rnd = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let i = 0; i < moteCount; i++) {
    moteSeeds[i * 3] = rnd() * TWO_PI;
    moteSeeds[i * 3 + 1] = 10 + rnd() * 54;
    moteSeeds[i * 3 + 2] = 0.45 + rnd() * 0.85;
  }
  moteGeo.setAttribute("position", new THREE.BufferAttribute(motePos, 3));
  // Soft circular Leica-bokeh golden glow sprite (never harsh square pixels!)
  const moteCanvas = document.createElement("canvas");
  moteCanvas.width = 64;
  moteCanvas.height = 64;
  const mctx = moteCanvas.getContext("2d")!;
  const mg = mctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  mg.addColorStop(0.0, "rgba(255, 248, 214, 1.0)");
  mg.addColorStop(0.32, "rgba(255, 214, 118, 0.85)");
  mg.addColorStop(0.68, "rgba(240, 168, 56, 0.25)");
  mg.addColorStop(1.0, "rgba(240, 168, 56, 0.0)");
  mctx.fillStyle = mg;
  mctx.fillRect(0, 0, 64, 64);
  const moteTex = new THREE.CanvasTexture(moteCanvas);
  const moteMat = new THREE.PointsMaterial({
    color: 0xFFE6A3,
    map: moteTex,
    size: 13.5,
    sizeAttenuation: false,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const motes = new THREE.Points(moteGeo, moteMat);
  root.add(motes);
  disposables.push(moteGeo, moteTex, moteMat);

  return {
    root,
    update(bloom, charge, windPhase, elapsed) {
      chargeRingMat.uniforms.uCharge!.value = charge;
      chargeRingMat.uniforms.uTime!.value = elapsed;
      glowDiscMat.uniforms.uBloom!.value = bloom;
      glowDiscMat.uniforms.uTime!.value = elapsed;

      // Smooth S-curve spiral aperture unfolding (closed = -0.10 rad -> open = -1.16 rad!)
      const eased = bloom * bloom * (3 - 2 * bloom);
      const petalSwing = -0.06 - eased * 1.12;
      for (let i = 0; i < PETAL_COUNT; i++) {
        const baseA = (i / PETAL_COUNT) * TWO_PI;
        petalPivots[i]!.rotation.z = baseA + petalSwing;
        // Slight axial lift as petals bloom outward
        petalPivots[i]!.position.z = 2.2 + (i % 2) * 1.45 + eased * 3.8;
      }

      // Tourbillon Star Core rises slightly forward and spins majestically when unveiled
      starGroup.position.z = -12 + eased * 18;
      outerCage.rotation.z = windPhase * 0.85 + elapsed * 0.45 * eased;
      innerCage.rotation.z = -windPhase * 1.45 - elapsed * 0.9 * eased;
      innerCage.rotation.x = Math.sin(elapsed * 1.8) * 0.35 * eased;
      coreJewel.rotation.y = elapsed * (0.9 + eased * 2.2);
      coreJewel.rotation.x = elapsed * 0.6;
      // Restrained deep pigeon-blood internal glow so facets stay rich crimson, never neon pink-white!
      coreJewelMat.emissiveIntensity = 0.18 + charge * 0.24 + eased * 0.42;

      // Update shimmering golden dust motes
      moteMat.opacity = eased * 0.88;
      if (eased > 0.02) {
        const arr = moteGeo.attributes.position!.array as Float32Array;
        for (let i = 0; i < moteCount; i++) {
          const ang0 = moteSeeds[i * 3]!;
          const rad = moteSeeds[i * 3 + 1]!;
          const spd = moteSeeds[i * 3 + 2]!;
          const cycle = (elapsed * 0.38 * spd + i / moteCount) % 1;
          const a = ang0 + elapsed * 0.45 * spd;
          arr[i * 3] = Math.cos(a) * rad * (0.55 + cycle * 0.75);
          arr[i * 3 + 1] = Math.sin(a) * rad * 0.65 + cycle * 82 - 12;
          arr[i * 3 + 2] = 14 + cycle * 38;
        }
        moteGeo.attributes.position!.needsUpdate = true;
      }
    },
    dispose() {
      for (const d of disposables) d.dispose();
    },
  };
}
