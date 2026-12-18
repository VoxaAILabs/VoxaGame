import * as THREE from "three";
import {
  createArmorTextureSet,
  createBrakeRotorTexture,
  createCoolingMeshTexture,
  createTireTreadTexture,
  LIVERIES,
  type LiveryPalette,
} from "../textures.ts";
import type { LiveryId, VehiclePoseSnapshot, WheelSpec } from "../types.ts";

interface ArticulatedWheelVisual {
  readonly spec: WheelSpec;
  readonly knuckleGroup: THREE.Group;
  readonly spinGroup: THREE.Group;
  readonly caliperMesh: THREE.Mesh;
  readonly rimMesh: THREE.Mesh;
  // Forged Triangular Double-Wishbone A-arms (2 struts + gusset plate each!)
  readonly upperArmA: THREE.Mesh;
  readonly upperArmB: THREE.Mesh;
  readonly upperArmGusset: THREE.Mesh;
  readonly lowerArmA: THREE.Mesh;
  readonly lowerArmB: THREE.Mesh;
  readonly lowerArmGusset: THREE.Mesh;
  // Articulated CV Half-Shaft / Driveshaft from central differential to wheel hub!
  readonly driveShaft: THREE.Mesh;
  readonly cvBootInner: THREE.Mesh;
  readonly cvBootOuter: THREE.Mesh;
  readonly tieRod: THREE.Mesh;
  // Telescoping Damper + Coilover + Piggyback
  readonly shockUpper: THREE.Mesh;
  readonly shockChromeRod: THREE.Mesh;
  readonly coilMesh: THREE.Mesh;
  readonly coilPosAttr: THREE.BufferAttribute;
  // Dual live-bending braided hydraulic hoses (Black brake line + Red bypass line!)
  readonly brakeHoseMesh: THREE.Mesh;
  readonly brakeHosePosAttr: THREE.BufferAttribute;
  readonly bypassHoseMesh: THREE.Mesh;
  readonly bypassHosePosAttr: THREE.BufferAttribute;
  // Local mount anchors on chassis (in chassisGroup local frame — STRICTLY OUTSIDE BODY PANELS!)
  readonly chassisUpperFront: THREE.Vector3;
  readonly chassisUpperRear: THREE.Vector3;
  readonly chassisLowerFront: THREE.Vector3;
  readonly chassisLowerRear: THREE.Vector3;
  readonly chassisDiffOut: THREE.Vector3;
  readonly chassisShockTop: THREE.Vector3;
  readonly chassisBrakeHoseAnchor: THREE.Vector3;
  readonly chassisBypassHoseStart: THREE.Vector3;
  readonly chassisTieAnchor: THREE.Vector3;
  // Local mount anchors on wheel knuckle (in knuckleGroup local frame)
  readonly knuckleUpperBall: THREE.Vector3;
  readonly knuckleLowerBall: THREE.Vector3;
  readonly knuckleHubCenter: THREE.Vector3;
  readonly knuckleShockBottom: THREE.Vector3;
  readonly knuckleBrakeHoseAnchor: THREE.Vector3;
  readonly knuckleBypassHoseEnd: THREE.Vector3;
  readonly knuckleTieBall: THREE.Vector3;
}

const COIL_SPINE_STEPS = 48;
const COIL_RADIAL_SIDES = 6;
const HOSE_SPINE_STEPS = 16;
const HOSE_RADIAL_SIDES = 6;

const UP_VEC = new THREE.Vector3(0, 1, 0);
const TMP_A = new THREE.Vector3();
const TMP_B = new THREE.Vector3();
const TMP_C = new THREE.Vector3();
const TMP_D = new THREE.Vector3();
const TMP_MID = new THREE.Vector3();
const TMP_DIR = new THREE.Vector3();
const TMP_TANGENT = new THREE.Vector3();
const TMP_NORM = new THREE.Vector3();
const TMP_BINORM = new THREE.Vector3();
const TMP_QUAT = new THREE.Quaternion();

function createDynamicTubeGeometry(spineSteps: number, radialSides: number): THREE.BufferGeometry {
  const rings = spineSteps + 1;
  const ringVerts = radialSides + 1;
  const vertCount = rings * ringVerts;
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const indices: number[] = [];

  for (let i = 0; i < spineSteps; i++) {
    for (let j = 0; j < radialSides; j++) {
      const a = i * ringVerts + j;
      const b = (i + 1) * ringVerts + j;
      const c = (i + 1) * ringVerts + (j + 1);
      const d = i * ringVerts + (j + 1);
      indices.push(a, b, d, b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geo.setIndex(indices);
  return geo;
}

function updateHelicalSpringTube(
  posAttr: THREE.BufferAttribute,
  normAttr: THREE.BufferAttribute,
  pStart: THREE.Vector3,
  pEnd: THREE.Vector3,
  coilRadius: number,
  wireRadius: number,
  turns: number,
): void {
  TMP_DIR.subVectors(pEnd, pStart);
  const totalLen = Math.max(0.28, TMP_DIR.length());
  TMP_DIR.divideScalar(totalLen);

  const ref = Math.abs(TMP_DIR.y) < 0.92 ? UP_VEC : new THREE.Vector3(1, 0, 0);
  TMP_NORM.crossVectors(ref, TMP_DIR).normalize();
  TMP_BINORM.crossVectors(TMP_DIR, TMP_NORM).normalize();

  const posArr = posAttr.array as Float32Array;
  const normArr = normAttr.array as Float32Array;
  const ringVerts = COIL_RADIAL_SIDES + 1;
  const maxTheta = Math.PI * 2 * turns;

  const activeStart = totalLen * 0.1;
  const activeLen = totalLen * 0.8;

  for (let i = 0; i <= COIL_SPINE_STEPS; i++) {
    const t = i / COIL_SPINE_STEPS;
    const theta = t * maxTheta;
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);

    const axial = activeStart + t * activeLen;
    const cx = pStart.x + TMP_DIR.x * axial + (TMP_NORM.x * cosT + TMP_BINORM.x * sinT) * coilRadius;
    const cy = pStart.y + TMP_DIR.y * axial + (TMP_NORM.y * cosT + TMP_BINORM.y * sinT) * coilRadius;
    const cz = pStart.z + TMP_DIR.z * axial + (TMP_NORM.z * cosT + TMP_BINORM.z * sinT) * coilRadius;

    const rx = TMP_NORM.x * cosT + TMP_BINORM.x * sinT;
    const ry = TMP_NORM.y * cosT + TMP_BINORM.y * sinT;
    const rz = TMP_NORM.z * cosT + TMP_BINORM.z * sinT;

    const bx = TMP_DIR.x;
    const by = TMP_DIR.y;
    const bz = TMP_DIR.z;

    for (let j = 0; j <= COIL_RADIAL_SIDES; j++) {
      const phi = (j / COIL_RADIAL_SIDES) * Math.PI * 2;
      const cP = Math.cos(phi);
      const sP = Math.sin(phi);
      const nx = rx * cP + bx * sP;
      const ny = ry * cP + by * sP;
      const nz = rz * cP + bz * sP;

      const idx = (i * ringVerts + j) * 3;
      posArr[idx] = cx + nx * wireRadius;
      posArr[idx + 1] = cy + ny * wireRadius;
      posArr[idx + 2] = cz + nz * wireRadius;
      normArr[idx] = nx;
      normArr[idx + 1] = ny;
      normArr[idx + 2] = nz;
    }
  }
  posAttr.needsUpdate = true;
  normAttr.needsUpdate = true;
}

function updateHydraulicHoseTube(
  posAttr: THREE.BufferAttribute,
  normAttr: THREE.BufferAttribute,
  pStart: THREE.Vector3,
  pEnd: THREE.Vector3,
  sideSign: number,
  radius: number,
  zBow: number,
  extraOut: number,
): void {
  const posArr = posAttr.array as Float32Array;
  const normArr = normAttr.array as Float32Array;
  const ringVerts = HOSE_RADIAL_SIDES + 1;
  const dist = pStart.distanceTo(pEnd);
  const sagAmount = Math.max(0.16, 0.56 - dist * 0.18);
  const bowOut = sideSign * (extraOut + sagAmount * 0.36);

  for (let i = 0; i <= HOSE_SPINE_STEPS; i++) {
    const t = i / HOSE_SPINE_STEPS;
    const arc = Math.sin(Math.PI * t);
    const cx = pStart.x + (pEnd.x - pStart.x) * t + bowOut * arc;
    const cy = pStart.y + (pEnd.y - pStart.y) * t - sagAmount * arc;
    const cz = pStart.z + (pEnd.z - pStart.z) * t + zBow * arc;

    const dArc = Math.PI * Math.cos(Math.PI * t);
    TMP_TANGENT.set(
      (pEnd.x - pStart.x) + bowOut * dArc,
      (pEnd.y - pStart.y) - sagAmount * dArc,
      (pEnd.z - pStart.z) + zBow * dArc,
    ).normalize();

    const ref = Math.abs(TMP_TANGENT.y) < 0.9 ? UP_VEC : new THREE.Vector3(1, 0, 0);
    TMP_NORM.crossVectors(ref, TMP_TANGENT).normalize();
    TMP_BINORM.crossVectors(TMP_TANGENT, TMP_NORM).normalize();

    for (let j = 0; j <= HOSE_RADIAL_SIDES; j++) {
      const phi = (j / HOSE_RADIAL_SIDES) * Math.PI * 2;
      const cP = Math.cos(phi);
      const sP = Math.sin(phi);
      const nx = TMP_NORM.x * cP + TMP_BINORM.x * sP;
      const ny = TMP_NORM.y * cP + TMP_BINORM.y * sP;
      const nz = TMP_NORM.z * cP + TMP_BINORM.z * sP;

      const idx = (i * ringVerts + j) * 3;
      posArr[idx] = cx + nx * radius;
      posArr[idx + 1] = cy + ny * radius;
      posArr[idx + 2] = cz + nz * radius;
      normArr[idx] = nx;
      normArr[idx + 1] = ny;
      normArr[idx + 2] = nz;
    }
  }
  posAttr.needsUpdate = true;
  normAttr.needsUpdate = true;
}

function alignStrut(mesh: THREE.Mesh, a: THREE.Vector3, b: THREE.Vector3): void {
  TMP_DIR.subVectors(b, a);
  const len = Math.max(0.05, TMP_DIR.length());
  mesh.position.copy(a).addScaledVector(TMP_DIR, 0.5);
  TMP_DIR.divideScalar(len);
  TMP_QUAT.setFromUnitVectors(UP_VEC, TMP_DIR);
  mesh.quaternion.copy(TMP_QUAT);
  mesh.scale.set(1, len, 1);
}

/**
 * Builds a deeply recessed heavy-duty Deep-Dish Beadlock wheel with Lathe-profiled curved rubber sidewalls,
 * 22 physical 3D herringbone mud-terrain rubber lugs, 12 gleaming chrome beadlock bolts,
 * 6 recessed beveled alloy spokes, bolted planetary hub, and cross-drilled ventilated inner brake rotor!
 */
function createDetailedWheelMesh(
  spec: WheelSpec,
  tireMat: THREE.MeshStandardMaterial,
  lugMat: THREE.MeshStandardMaterial,
  rimMat: THREE.MeshStandardMaterial,
  darkSteelMat: THREE.MeshStandardMaterial,
  rotorMat: THREE.MeshStandardMaterial,
  chromeMat: THREE.MeshStandardMaterial,
): { spinGroup: THREE.Group; rimMesh: THREE.Mesh } {
  const spinGroup = new THREE.Group();
  const R = spec.radius;
  const W = spec.width;

  // 1. Hollow open-ended vulcanized mud-terrain tread barrel
  const carcassGeo = new THREE.CylinderGeometry(R * 0.925, R * 0.925, W * 0.78, 30, 1, true);
  carcassGeo.rotateZ(Math.PI / 2);
  const carcass = new THREE.Mesh(carcassGeo, tireMat);
  carcass.castShadow = true;
  carcass.receiveShadow = true;
  spinGroup.add(carcass);

  // 2. Sculpted curved rubber sidewalls (outer + inner bulging profiles leaving a deep open wheel dish!)
  const sidewallGeo = new THREE.TorusGeometry(R * 0.75, R * 0.185, 12, 30);
  sidewallGeo.rotateY(Math.PI / 2);
  for (const sgn of [-1, 1]) {
    const sw = new THREE.Mesh(sidewallGeo, tireMat);
    sw.position.x = sgn * (W * 0.34);
    sw.scale.set(0.75, 1, 1);
    sw.castShadow = true;
    spinGroup.add(sw);
  }

  // 3. 22 heavy 3D directional herringbone knobby lugs (chunky aggressive off-road profile!)
  const lugCount = 22;
  const lugGeo = new THREE.BoxGeometry(W * 0.45, 0.075, 0.138);
  const shoulderBitGeo = new THREE.BoxGeometry(0.085, 0.068, 0.11);
  for (let i = 0; i < lugCount; i++) {
    const theta = (i / lugCount) * Math.PI * 2;
    const sgn = i % 2 === 0 ? 1 : -1;
    const lug = new THREE.Mesh(lugGeo, lugMat);
    const rad = R * 0.955;
    lug.position.set(sgn * W * 0.21, Math.cos(theta) * rad, Math.sin(theta) * rad);
    lug.rotation.set(theta, sgn * 0.3, 0);
    lug.castShadow = true;
    spinGroup.add(lug);

    // Sidewall bite-lugs wrapping over tire shoulder!
    const bite = new THREE.Mesh(shoulderBitGeo, lugMat);
    bite.position.set(spec.side * (W * 0.44), Math.cos(theta) * (R * 0.87), Math.sin(theta) * (R * 0.87));
    bite.rotation.x = theta;
    spinGroup.add(bite);
  }

  // 4. TRUE 3D CONCAVE DEEP-DISH PLANETARY BEADLOCK WHEEL (ZERO flat 2D gear discs!)
  const sgn = spec.side;
  // Lathe profile for authentic stepped deep-dish wheel barrel curving inward to recessed hub seat!
  const lathePts = [
    new THREE.Vector2(R * 0.585, -W * 0.36),
    new THREE.Vector2(R * 0.56, -W * 0.16),
    new THREE.Vector2(R * 0.505, -W * 0.08),
    new THREE.Vector2(R * 0.485, W * 0.14),
    new THREE.Vector2(R * 0.555, W * 0.24),
    new THREE.Vector2(R * 0.585, W * 0.34),
  ];
  const dishBarrelGeo = new THREE.LatheGeometry(lathePts, 28);
  // Orient lathe Y axis along +X (sgn > 0) or -X (sgn < 0)
  dishBarrelGeo.rotateZ(sgn > 0 ? -Math.PI / 2 : Math.PI / 2);
  const rimMesh = new THREE.Mesh(dishBarrelGeo, darkSteelMat);
  rimMesh.material.side = THREE.DoubleSide;
  spinGroup.add(rimMesh);

  // Inner machined metallic rim step accent lining the deep dish wall
  const dishLipGeo = new THREE.CylinderGeometry(R * 0.55, R * 0.515, W * 0.18, 26, 1, true);
  dishLipGeo.rotateZ(Math.PI / 2);
  const dishLip = new THREE.Mesh(dishLipGeo, rimMat);
  dishLip.position.x = sgn * (W * 0.25);
  spinGroup.add(dishLip);

  // Deep recessed dark brake-cavity backplate (sits far inward so 3D spokes cast real depth!)
  const dishBackGeo = new THREE.CylinderGeometry(R * 0.49, R * 0.49, 0.05, 22);
  dishBackGeo.rotateZ(Math.PI / 2);
  const dishBack = new THREE.Mesh(dishBackGeo, darkSteelMat);
  dishBack.position.x = -sgn * (W * 0.16);
  spinGroup.add(dishBack);

  // Heavy 2-Piece Machined Beadlock Clamp Ring + 16 Gleaming Chrome Perimeter Hex Bolts!
  const outerFaceX = sgn * (W * 0.365);
  const beadRingGeo = new THREE.TorusGeometry(R * 0.552, 0.052, 12, 28);
  beadRingGeo.rotateY(Math.PI / 2);
  const beadRing = new THREE.Mesh(beadRingGeo, rimMat);
  beadRing.position.x = outerFaceX;
  spinGroup.add(beadRing);

  const innerLockRingGeo = new THREE.TorusGeometry(R * 0.495, 0.024, 8, 26);
  innerLockRingGeo.rotateY(Math.PI / 2);
  const innerLockRing = new THREE.Mesh(innerLockRingGeo, darkSteelMat);
  innerLockRing.position.x = outerFaceX - sgn * 0.012;
  spinGroup.add(innerLockRing);

  const boltGeo = new THREE.CylinderGeometry(0.021, 0.021, 0.058, 6);
  boltGeo.rotateZ(Math.PI / 2);
  for (let b = 0; b < 16; b++) {
    const a = (b / 16) * Math.PI * 2;
    const bolt = new THREE.Mesh(boltGeo, chromeMat);
    bolt.position.set(outerFaceX + sgn * 0.036, Math.cos(a) * R * 0.552, Math.sin(a) * R * 0.552);
    spinGroup.add(bolt);
  }

  // 6 Sculpted 3D Concave Forged Spokes angling inward from outer rim flange deep into central hub!
  const spokeOuterR = R * 0.49;
  const spokeInnerR = R * 0.19;
  const spokeOuterX = sgn * (W * 0.19);
  const spokeInnerX = sgn * (W * 0.01);
  const spokeLen = Math.hypot(spokeOuterR - spokeInnerR, spokeOuterX - spokeInnerX);
  const spokeTilt = Math.atan2(spokeOuterX - spokeInnerX, spokeOuterR - spokeInnerR);
  const singleSpokeGeo = new THREE.BoxGeometry(0.088, spokeLen, 0.115);
  const ribSpokeGeo = new THREE.BoxGeometry(0.04, spokeLen * 0.88, 0.045);

  for (let s = 0; s < 6; s++) {
    const ang = (s / 6) * Math.PI * 2;
    const spokeHolder = new THREE.Group();
    spokeHolder.rotation.x = ang;
    const spoke = new THREE.Mesh(singleSpokeGeo, rimMat);
    spoke.position.set((spokeOuterX + spokeInnerX) * 0.5, (spokeOuterR + spokeInnerR) * 0.5, 0);
    spoke.rotation.z = -spokeTilt;
    spoke.castShadow = true;
    spokeHolder.add(spoke);

    // Contrasting dark machined relief rib along outer face of each spoke!
    const rib = new THREE.Mesh(ribSpokeGeo, darkSteelMat);
    rib.position.set((spokeOuterX + spokeInnerX) * 0.5 + sgn * 0.04, (spokeOuterR + spokeInnerR) * 0.5, 0);
    rib.rotation.z = -spokeTilt;
    spokeHolder.add(rib);
    spinGroup.add(spokeHolder);
  }

  // Deeply Recessed Multi-Tier Planetary Reduction Gear Hub + 8 Chrome Lug Studs + Machined Cap!
  const hubBaseGeo = new THREE.CylinderGeometry(R * 0.255, R * 0.275, 0.14, 18);
  hubBaseGeo.rotateZ(Math.PI / 2);
  const hubBase = new THREE.Mesh(hubBaseGeo, darkSteelMat);
  hubBase.position.x = sgn * (W * 0.01);
  spinGroup.add(hubBase);

  const hubDrumGeo = new THREE.CylinderGeometry(R * 0.175, R * 0.215, 0.2, 16);
  hubDrumGeo.rotateZ(Math.PI / 2);
  const hubDrum = new THREE.Mesh(hubDrumGeo, rimMat);
  hubDrum.position.x = sgn * (W * 0.09);
  spinGroup.add(hubDrum);

  const hubCapGeo = new THREE.CylinderGeometry(R * 0.11, R * 0.13, 0.09, 12);
  hubCapGeo.rotateZ(Math.PI / 2);
  const hubCap = new THREE.Mesh(hubCapGeo, chromeMat);
  hubCap.position.x = sgn * (W * 0.19);
  spinGroup.add(hubCap);

  const hubNutGeo = new THREE.CylinderGeometry(R * 0.055, R * 0.055, 0.05, 6);
  hubNutGeo.rotateZ(Math.PI / 2);
  const hubNut = new THREE.Mesh(hubNutGeo, darkSteelMat);
  hubNut.position.x = sgn * (W * 0.235);
  spinGroup.add(hubNut);

  for (let b = 0; b < 8; b++) {
    const a = (b / 8) * Math.PI * 2;
    const lugNut = new THREE.Mesh(boltGeo, chromeMat);
    lugNut.position.set(sgn * (W * 0.115), Math.cos(a) * R * 0.225, Math.sin(a) * R * 0.225);
    spinGroup.add(lugNut);
  }

  // Cross-drilled & slotted metallic performance brake disc on inner wheel face!
  const rotorGeo = new THREE.CylinderGeometry(R * 0.47, R * 0.47, 0.055, 24);
  rotorGeo.rotateZ(Math.PI / 2);
  const rotor = new THREE.Mesh(rotorGeo, rotorMat);
  rotor.position.x = -spec.side * (W * 0.3);
  spinGroup.add(rotor);

  return { spinGroup, rimMesh };
}

/**
 * Creates a multi-layer animated GLSL plasma-flame ShaderMaterial (hot cyan-white core +
 * flickering jagged amber-orange outer plasma plume — ZERO stiff solid N64 cones!).
 */
function createPlasmaFlameMaterial(isCore: boolean): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uIntensity: { value: 1 },
      uIsCore: { value: isCore ? 1 : 0 },
    },
    vertexShader: /* glsl */ `
      uniform float uTime;
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec3 p = position;
        float tip = uv.y;
        float flutter = sin(uTime * 54.0 + uv.y * 14.0 + position.x * 12.0) * 0.045 * tip;
        p.x += flutter;
        p.z += cos(uTime * 47.0 + uv.y * 11.0) * 0.04 * tip;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uIntensity;
      uniform float uIsCore;
      varying vec2 vUv;

      float hash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
      }
      float vnoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
          mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }

      void main() {
        // vUv.y = 0 at exhaust mouth, 1 at trailing plasma tip
        float radial = abs(vUv.x - 0.5) * 2.0;
        float along = vUv.y;
        float n1 = vnoise(vec2(vUv.x * 6.0, along * 5.0 - uTime * 22.0));
        float n2 = vnoise(vec2(vUv.x * 13.0 + 3.1, along * 11.0 - uTime * 34.0));
        float turb = n1 * 0.65 + n2 * 0.35;

        float widthMask = 1.0 - smoothstep(0.05, mix(0.88, 0.14, along) + (turb - 0.5) * 0.32, radial);
        float lenMask = smoothstep(0.0, 0.08, along) * (1.0 - smoothstep(0.32, 1.0, along + (turb - 0.5) * 0.28));
        float alpha = widthMask * lenMask * uIntensity;
        if (alpha < 0.02) discard;

        vec3 coreCol = mix(vec3(0.75, 0.96, 1.0), vec3(0.22, 0.68, 1.0), smoothstep(0.05, 0.72, along));
        vec3 outerCol = mix(vec3(1.0, 0.92, 0.55), vec3(1.0, 0.36, 0.05), smoothstep(0.08, 0.85, along));
        vec3 col = mix(outerCol, coreCol, uIsCore);
        gl_FragColor = vec4(col * (1.2 + turb * 0.5), alpha * (uIsCore > 0.5 ? 0.95 : 0.82));
      }
    `,
  });
}

export class ExpeditionRigVisual {
  readonly root: THREE.Group;
  readonly chassisGroup: THREE.Group;
  readonly wheels: ArticulatedWheelVisual[] = [];
  private readonly armorPanelMat: THREE.MeshStandardMaterial;
  private readonly armorDecalMat: THREE.MeshStandardMaterial;
  private readonly coilMat: THREE.MeshStandardMaterial;
  private readonly rimMat: THREE.MeshStandardMaterial;
  private readonly caliperMat: THREE.MeshStandardMaterial;
  private readonly reservoirMat: THREE.MeshStandardMaterial;
  private readonly brakeLightMat: THREE.MeshStandardMaterial;
  private readonly flameGroup: THREE.Group;
  private readonly flameCoreMat: THREE.ShaderMaterial;
  private readonly flameOuterMat: THREE.ShaderMaterial;
  private readonly turboPointLight: THREE.PointLight;
  private readonly coolingFans: THREE.Mesh[] = [];
  private readonly antennaPivot: THREE.Group;
  private readonly liveryCache = new Map<
    LiveryId,
    { panel: ReturnType<typeof createArmorTextureSet>; decal: ReturnType<typeof createArmorTextureSet> }
  >();
  private currentLivery: LiveryId;
  private flameClock = 0;

  constructor(wheelSpecs: readonly WheelSpec[], initialLivery: LiveryId = "chalk", isRival = false) {
    this.root = new THREE.Group();
    this.chassisGroup = new THREE.Group();
    this.root.add(this.chassisGroup);
    this.currentLivery = initialLivery;

    const palette = LIVERIES[initialLivery];
    const texPair = this.getArmorTextures(initialLivery);
    const tireTex = createTireTreadTexture();
    const rotorTex = createBrakeRotorTexture();
    const meshTex = createCoolingMeshTexture();

    this.armorPanelMat = new THREE.MeshStandardMaterial({
      map: texPair.panel.map,
      roughnessMap: texPair.panel.roughnessMap,
      bumpMap: texPair.panel.bumpMap,
      bumpScale: 0.018,
      roughness: 0.5,
      metalness: 0.28,
    });

    this.armorDecalMat = new THREE.MeshStandardMaterial({
      map: texPair.decal.map,
      roughnessMap: texPair.decal.roughnessMap,
      bumpMap: texPair.decal.bumpMap,
      bumpScale: 0.018,
      roughness: 0.5,
      metalness: 0.28,
    });

    const gunmetalMat = new THREE.MeshStandardMaterial({
      color: 0x262c34,
      roughness: 0.38,
      metalness: 0.82,
    });
    const frameDarkMat = new THREE.MeshStandardMaterial({
      color: 0x161a1f,
      roughness: 0.5,
      metalness: 0.7,
    });
    const chromeMat = new THREE.MeshStandardMaterial({
      color: 0xf4f8fc,
      roughness: 0.07,
      metalness: 0.97,
    });
    const rotorMat = new THREE.MeshStandardMaterial({
      map: rotorTex,
      color: 0xc2cad4,
      roughness: 0.24,
      metalness: 0.9,
    });
    const coolingMeshMat = new THREE.MeshStandardMaterial({
      map: meshTex,
      roughness: 0.65,
      metalness: 0.55,
    });
    this.coilMat = new THREE.MeshStandardMaterial({
      color: palette.coilHex,
      roughness: 0.2,
      metalness: 0.32,
      emissive: new THREE.Color(palette.coilHex),
      emissiveIntensity: 0.12,
    });
    this.rimMat = new THREE.MeshStandardMaterial({
      color: palette.rimHex,
      roughness: 0.24,
      metalness: 0.84,
    });
    this.caliperMat = new THREE.MeshStandardMaterial({
      color: palette.caliperHex,
      roughness: 0.24,
      metalness: 0.62,
    });
    this.reservoirMat = new THREE.MeshStandardMaterial({
      color: palette.reservoirHex,
      roughness: 0.22,
      metalness: 0.74,
    });
    const brakeHoseMat = new THREE.MeshStandardMaterial({
      color: 0x14171c,
      roughness: 0.58,
      metalness: 0.32,
    });
    const bypassHoseMat = new THREE.MeshStandardMaterial({
      color: 0xd92c1e,
      roughness: 0.42,
      metalness: 0.38,
    });
    const tireMat = new THREE.MeshStandardMaterial({
      map: tireTex.map,
      bumpMap: tireTex.bumpMap,
      bumpScale: 0.055,
      roughness: 0.86,
      metalness: 0.06,
    });
    const lugMat = new THREE.MeshStandardMaterial({
      color: 0x202328,
      roughness: 0.9,
      metalness: 0.05,
    });
    const glassMat = new THREE.MeshStandardMaterial({
      color: 0x143347,
      roughness: 0.06,
      metalness: 0.88,
      envMapIntensity: 1.65,
    });
    const headlightMat = new THREE.MeshStandardMaterial({
      color: 0xfff8e2,
      emissive: new THREE.Color(0xffe1a4),
      emissiveIntensity: isRival ? 1.2 : 2.4,
      roughness: 0.12,
    });
    this.brakeLightMat = new THREE.MeshStandardMaterial({
      color: 0x721212,
      emissive: new THREE.Color(0xff1e14),
      emissiveIntensity: 0.55,
      roughness: 0.2,
    });
    const amberLensMat = new THREE.MeshStandardMaterial({
      color: 0xffb824,
      emissive: new THREE.Color(0xff9410),
      emissiveIntensity: 1.4,
      roughness: 0.2,
    });

    // =========================================================================
    // 1. OPEN-FRAME TUBULAR LADDER CHASSIS, CAST-ALUMINUM POWERTRAIN & EXTERNAL SHOCK TOWERS!
    // (ZERO solid dead-black belly box — daylight & bright machined mechanical skeleton shine through!)
    // =========================================================================
    const castAlloyMat = new THREE.MeshStandardMaterial({
      color: 0x8f99a6,
      roughness: 0.34,
      metalness: 0.82,
    });
    const chassisSteelMat = new THREE.MeshStandardMaterial({
      color: 0x3b434e,
      roughness: 0.42,
      metalness: 0.78,
    });

    // Twin heavy C-channel longitudinal ladder frame rails (left & right with OPEN center bay!)
    for (const sx of [-0.48, 0.48]) {
      const lowerRail = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.22, 5.9), chassisSteelMat);
      lowerRail.position.set(sx, -0.18, -0.04);
      lowerRail.castShadow = true;
      this.chassisGroup.add(lowerRail);

      // Upper subframe tie rail just below armor floor (leaves wide open mechanical truss space!)
      const upperRail = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.11, 5.45), chassisSteelMat);
      upperRail.position.set(sx * 1.12, 0.68, -0.08);
      this.chassisGroup.add(upperRail);
    }

    // Open tubular truss struts connecting lower ladder frame rails up to upper body subframe!
    const trussTubeGeo = new THREE.CylinderGeometry(0.044, 0.044, 0.94, 8);
    for (const sx of [-0.5, 0.5]) {
      for (const tz of [1.45, 0.65, -0.95, -1.65]) {
        const strut = new THREE.Mesh(trussTubeGeo, chassisSteelMat);
        strut.position.set(sx, 0.24, tz);
        strut.rotation.x = tz > 0 ? 0.32 : -0.32;
        strut.castShadow = true;
        this.chassisGroup.add(strut);
      }
    }

    // Bright Cast-Aluminum V8 Engine Sump, Ribbed Transmission & Central Transfer Case!
    const engineBlock = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.52, 1.35), castAlloyMat);
    engineBlock.position.set(0, 0.18, 1.35);
    engineBlock.castShadow = true;
    this.chassisGroup.add(engineBlock);

    const transCase = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.28, 1.45, 12), castAlloyMat);
    transCase.rotation.x = Math.PI / 2;
    transCase.position.set(0, 0.08, 0.12);
    transCase.castShadow = true;
    this.chassisGroup.add(transCase);

    const transferBox = new THREE.Mesh(new THREE.BoxGeometry(0.54, 0.42, 0.72), castAlloyMat);
    transferBox.position.set(0, -0.02, -0.78);
    transferBox.castShadow = true;
    this.chassisGroup.add(transferBox);

    // Central Longitudinal Chrome Driveshaft connecting Front, Middle & Rear Differential Pumpkins!
    const mainPropShaft = new THREE.Mesh(new THREE.CylinderGeometry(0.068, 0.068, 4.55, 10), chromeMat);
    mainPropShaft.rotation.x = Math.PI / 2;
    mainPropShaft.position.set(0, -0.22, -0.04);
    this.chassisGroup.add(mainPropShaft);

    // Twin Stainless Underbody Exhaust Header Pipes sweeping cleanly from V8 block to rear!
    for (const sx of [-0.34, 0.34]) {
      const pipe = new THREE.Mesh(new THREE.CylinderGeometry(0.048, 0.048, 3.85, 8), chromeMat);
      pipe.rotation.x = Math.PI / 2;
      pipe.position.set(sx, 0.02, -0.68);
      this.chassisGroup.add(pipe);
    }

    // 3 Heavy Cast-Iron/Alloy Axle Differential Pumpkins + Tubular Frame Cross-Members!
    for (const axZ of [2.18, -0.14, -2.26]) {
      const diffHousing = new THREE.Mesh(new THREE.SphereGeometry(0.32, 12, 10), castAlloyMat);
      diffHousing.scale.set(1.22, 0.85, 0.96);
      diffHousing.position.set(0, -0.24, axZ);
      diffHousing.castShadow = true;
      this.chassisGroup.add(diffHousing);

      const diffCover = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.1, 10), gunmetalMat);
      diffCover.rotation.x = Math.PI / 2;
      diffCover.position.set(0, -0.24, axZ - 0.28);
      this.chassisGroup.add(diffCover);

      const crossTube = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.065, 1.18, 10), chassisSteelMat);
      crossTube.rotation.z = Math.PI / 2;
      crossTube.position.set(0, -0.06, axZ);
      this.chassisGroup.add(crossTube);
    }

    // Front brushed-aluminum bash skid plate + rear underbody axle skid guard!
    const frontSkid = new THREE.Mesh(new THREE.BoxGeometry(1.08, 0.09, 1.02), chromeMat);
    frontSkid.position.set(0, -0.14, 2.74);
    frontSkid.rotation.x = -0.52;
    this.chassisGroup.add(frontSkid);

    const rearSkid = new THREE.Mesh(new THREE.BoxGeometry(1.16, 0.08, 0.78), chromeMat);
    rearSkid.position.set(0, -0.14, -2.72);
    rearSkid.rotation.x = 0.48;
    this.chassisGroup.add(rearSkid);

    // EXTERNAL FORGED SHOCK TOWERS + PIGGYBACK RESERVOIRS (100% OUTSIDE BODY HULL — ZERO CLIPPING!)
    const piggyGeo = new THREE.CylinderGeometry(0.068, 0.068, 0.44, 14);
    const endCapGeo = new THREE.CylinderGeometry(0.074, 0.074, 0.055, 14);
    const bracketGeo = new THREE.BoxGeometry(0.34, 0.1, 0.32);

    for (const sp of wheelSpecs) {
      const sgn = sp.side;
      const towerBase = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.74, 0.32), chassisSteelMat);
      towerBase.position.set(sgn * 0.68, 0.28, sp.localZ);
      towerBase.rotation.z = -sgn * 0.24;
      towerBase.castShadow = true;
      this.chassisGroup.add(towerBase);

      const topEar = new THREE.Mesh(bracketGeo, chassisSteelMat);
      topEar.position.set(sgn * 0.8, 0.64, sp.localZ);
      topEar.castShadow = true;
      this.chassisGroup.add(topEar);

      const towerCap = new THREE.Mesh(new THREE.CylinderGeometry(0.135, 0.155, 0.08, 12), chromeMat);
      towerCap.position.set(sgn * 0.86, 0.7, sp.localZ);
      this.chassisGroup.add(towerCap);

      const piggy = new THREE.Mesh(piggyGeo, this.reservoirMat);
      piggy.position.set(sgn * 0.9, 0.46, sp.localZ - 0.24);
      piggy.rotation.z = -sgn * 0.16;
      piggy.castShadow = true;
      const capT = new THREE.Mesh(endCapGeo, chromeMat);
      capT.position.y = 0.22;
      const capB = new THREE.Mesh(endCapGeo, chromeMat);
      capB.position.y = -0.22;
      const clampBand = new THREE.Mesh(new THREE.CylinderGeometry(0.078, 0.078, 0.08, 12), gunmetalMat);
      piggy.add(capT, capB, clampBand);
      this.chassisGroup.add(piggy);
    }

    // =========================================================================
    // 2. SCULPTED BEVELED DAKAR ARMOR BODY (OPEN MECHANICAL UNDERBODY BELOW y=0.76!)
    // =========================================================================
    // Thin armored floor skid pan directly beneath upper hull (y=0.71) — NO giant dead-black wall!
    const floorPan = new THREE.Mesh(new THREE.BoxGeometry(1.16, 0.1, 5.25), chassisSteelMat);
    floorPan.position.set(0, 0.71, -0.06);
    floorPan.castShadow = true;
    this.chassisGroup.add(floorPan);

    // Sculpted high-clearance upper armored beltline hull (sits ABOVE shock towers at y=0.76..1.28!)
    const hullProfile = new THREE.Shape();
    hullProfile.moveTo(-2.78, 0.76);
    hullProfile.lineTo(2.42, 0.76);
    hullProfile.lineTo(2.74, 0.96); // chamfered armored nose prow
    hullProfile.lineTo(2.58, 1.2); // sloped hood edge
    hullProfile.lineTo(1.22, 1.32); // hood cowl base
    hullProfile.lineTo(-2.68, 1.32);
    hullProfile.lineTo(-2.82, 1.08); // chamfered rear departure angle
    hullProfile.closePath();

    const hullExtrude = new THREE.ExtrudeGeometry(hullProfile, {
      depth: 1.34,
      bevelEnabled: true,
      bevelThickness: 0.07,
      bevelSize: 0.06,
      bevelSegments: 2,
    });
    // Extrude is in XY extruded along Z -> rotate so profile X becomes +Z (length) and extrude Z becomes X (width)!
    hullExtrude.translate(0, 0, -0.67);
    hullExtrude.rotateY(-Math.PI / 2);
    hullExtrude.computeVertexNormals();
    // Normalize ExtrudeGeometry UVs cleanly into 0..1 across hull length/height so Dakar livery stripes & rivets shine!
    const normalizeHullUvs = (geo: THREE.BufferGeometry, minZ: number, maxZ: number, minY: number, maxY: number) => {
      const p = geo.attributes.position as THREE.BufferAttribute;
      const u = geo.attributes.uv as THREE.BufferAttribute;
      for (let i = 0; i < p.count; i++) {
        const uz = (p.getZ(i) - minZ) / Math.max(0.01, maxZ - minZ);
        const uy = (p.getY(i) - minY) / Math.max(0.01, maxY - minY);
        u.setXY(i, uz, uy);
      }
      u.needsUpdate = true;
    };
    normalizeHullUvs(hullExtrude, -2.85, 2.75, 0.72, 1.35);
    const upperHull = new THREE.Mesh(hullExtrude, this.armorPanelMat);
    upperHull.castShadow = true;
    upperHull.receiveShadow = true;
    this.chassisGroup.add(upperHull);

    // Dedicated crisp AX-08 armored side plates mounted cleanly on the upper flanks (reads ONCE per side!)
    const decalPlateGeo = new THREE.BoxGeometry(0.05, 0.44, 1.85);
    for (const sx of [-0.74, 0.74]) {
      const sidePlate = new THREE.Mesh(decalPlateGeo, this.armorDecalMat);
      sidePlate.position.set(sx, 1.06, -1.58);
      sidePlate.castShadow = true;
      this.chassisGroup.add(sidePlate);
    }

    // Recessed matte-black hood intake louver & heat-extractor slats
    const hoodScoop = new THREE.Mesh(new THREE.BoxGeometry(0.74, 0.14, 0.92), gunmetalMat);
    hoodScoop.position.set(0, 1.3, 1.72);
    hoodScoop.rotation.x = 0.09;
    this.chassisGroup.add(hoodScoop);

    // High-cut chamfered fender flares framing each wheel arch cleanly (ZERO contact with shocks!)
    const flareGeo = new THREE.BoxGeometry(0.22, 0.08, 1.18);
    for (const sp of wheelSpecs) {
      const flare = new THREE.Mesh(flareGeo, frameDarkMat);
      flare.position.set(sp.side * 0.84, 0.92, sp.localZ);
      flare.rotation.z = -sp.side * 0.18;
      this.chassisGroup.add(flare);
    }

    // Sloped Armored Cockpit Cab (ExtrudeGeometry with angled windshield & chamfered roofline!)
    const cabShape = new THREE.Shape();
    cabShape.moveTo(-0.72, 1.28);
    cabShape.lineTo(1.24, 1.28);
    cabShape.lineTo(0.82, 2.02); // raked armored windshield slope!
    cabShape.lineTo(-0.62, 2.02);
    cabShape.closePath();

    const cabGeo = new THREE.ExtrudeGeometry(cabShape, {
      depth: 1.42,
      bevelEnabled: true,
      bevelThickness: 0.06,
      bevelSize: 0.05,
      bevelSegments: 2,
    });
    cabGeo.translate(0, 0, -0.71);
    cabGeo.rotateY(-Math.PI / 2);
    cabGeo.computeVertexNormals();
    normalizeHullUvs(cabGeo, -0.75, 1.25, 1.25, 2.05);
    const cabMesh = new THREE.Mesh(cabGeo, this.armorPanelMat);
    cabMesh.castShadow = true;
    cabMesh.receiveShadow = true;
    this.chassisGroup.add(cabMesh);

    // Recessed armored windshield glass + aluminum frame + twin windshield wipers!
    const windshield = new THREE.Mesh(new THREE.BoxGeometry(1.28, 0.62, 0.08), glassMat);
    windshield.position.set(0, 1.66, 1.07);
    windshield.rotation.x = -0.5;
    this.chassisGroup.add(windshield);

    for (const wx of [-0.28, 0.24]) {
      const wiper = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.025, 0.03), frameDarkMat);
      wiper.position.set(wx, 1.44, 1.22);
      wiper.rotation.set(-0.5, 0, 0.22);
      this.chassisGroup.add(wiper);
    }

    // Side cockpit windows + wing mirrors
    const sideWin = new THREE.Mesh(new THREE.BoxGeometry(1.56, 0.42, 1.08), glassMat);
    sideWin.position.set(0, 1.67, 0.22);
    this.chassisGroup.add(sideWin);

    for (const sx of [-0.9, 0.9]) {
      const mirrorArm = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.04, 0.04), gunmetalMat);
      mirrorArm.position.set(sx * 0.94, 1.56, 0.88);
      const mirrorHead = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.24, 0.14), frameDarkMat);
      mirrorHead.position.set(sx * 1.04, 1.56, 0.86);
      this.chassisGroup.add(mirrorArm, mirrorHead);
    }

    // Warm glowing interior tactical instrument cluster
    const dashGlow = new THREE.Mesh(
      new THREE.BoxGeometry(0.98, 0.1, 0.12),
      new THREE.MeshBasicMaterial({ color: 0xffb24a }),
    );
    dashGlow.position.set(0, 1.42, 0.94);
    this.chassisGroup.add(dashGlow);

    // Flush-Mounted Side Expedition Snorkel (right A-pillar) + External Exoskeleton Roll-Cage + Side Toolboxes!
    const snorkelTube = new THREE.Mesh(new THREE.CylinderGeometry(0.062, 0.068, 0.96, 10), frameDarkMat);
    snorkelTube.position.set(-0.78, 1.68, 1.04);
    snorkelTube.rotation.x = -0.32;
    const snorkelHead = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.16, 0.22), frameDarkMat);
    snorkelHead.position.set(-0.78, 2.12, 0.92);
    this.chassisGroup.add(snorkelTube, snorkelHead);

    // Side armored equipment lockers & orange recovery traction boards flush on rear bed flanks!
    const boardMat = new THREE.MeshStandardMaterial({ color: 0xea5b1c, roughness: 0.62, metalness: 0.1 });
    for (const sx of [-0.76, 0.76]) {
      const locker = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.42, 0.86), gunmetalMat);
      locker.position.set(sx, 1.48, -1.04);
      locker.castShadow = true;
      this.chassisGroup.add(locker);

      const board = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.26, 1.18), boardMat);
      board.position.set(sx * 1.04, 1.76, -1.48);
      this.chassisGroup.add(board);
    }

    // External tubular roll-cage exoskeleton framing cab & rear bed!
    const tubeGeo = new THREE.CylinderGeometry(0.042, 0.042, 1, 8);
    for (const sx of [-0.78, 0.78]) {
      const topRail = new THREE.Mesh(tubeGeo, gunmetalMat);
      topRail.rotation.x = Math.PI / 2;
      topRail.scale.set(1, 3.65, 1);
      topRail.position.set(sx, 2.04, -0.96);
      this.chassisGroup.add(topRail);

      const aPillar = new THREE.Mesh(tubeGeo, gunmetalMat);
      aPillar.scale.set(1, 0.92, 1);
      aPillar.rotation.x = -0.48;
      aPillar.position.set(sx * 0.98, 1.64, 1.06);
      this.chassisGroup.add(aPillar);

      const rearPillar = new THREE.Mesh(tubeGeo, gunmetalMat);
      rearPillar.scale.set(1, 0.86, 1);
      rearPillar.rotation.x = 0.22;
      rearPillar.position.set(sx * 0.98, 1.62, -2.66);
      this.chassisGroup.add(rearPillar);
    }
    const rearTopCross = new THREE.Mesh(tubeGeo, gunmetalMat);
    rearTopCross.rotation.z = Math.PI / 2;
    rearTopCross.scale.set(1, 1.62, 1);
    rearTopCross.position.set(0, 2.04, -2.72);
    this.chassisGroup.add(rearTopCross);

    // =========================================================================
    // 3. HERO FRONT FASCIA & DETAILED REAR ENGINE / COOLING DECK (80% CHASE VIEW!)
    // =========================================================================
    // Front recessed slatted radiator grille, bullbar, winch fairlead, red tow hooks & LED lamps
    const frontGrille = new THREE.Mesh(new THREE.BoxGeometry(1.12, 0.36, 0.1), frameDarkMat);
    frontGrille.position.set(0, 0.96, 2.74);
    this.chassisGroup.add(frontGrille);
    for (let sl = 0; sl < 4; sl++) {
      const slat = new THREE.Mesh(new THREE.BoxGeometry(1.04, 0.028, 0.13), chromeMat);
      slat.position.set(0, 0.85 + sl * 0.075, 2.75);
      this.chassisGroup.add(slat);
    }

    const bullbar = new THREE.Mesh(new THREE.BoxGeometry(1.76, 0.24, 0.24), gunmetalMat);
    bullbar.position.set(0, 0.54, 2.94);
    bullbar.castShadow = true;
    this.chassisGroup.add(bullbar);
    for (const sx of [-0.66, 0.66]) {
      const post = new THREE.Mesh(tubeGeo, gunmetalMat);
      post.position.set(sx, 0.82, 2.88);
      post.scale.set(1, 0.58, 1);
      this.chassisGroup.add(post);

      const hook = new THREE.Mesh(new THREE.TorusGeometry(0.082, 0.026, 8, 12), this.caliperMat);
      hook.position.set(sx * 0.72, 0.42, 3.04);
      hook.rotation.y = Math.PI / 2;
      this.chassisGroup.add(hook);
    }
    const bullTop = new THREE.Mesh(tubeGeo, gunmetalMat);
    bullTop.rotation.z = Math.PI / 2;
    bullTop.scale.set(1, 1.4, 1);
    bullTop.position.set(0, 1.08, 2.88);
    this.chassisGroup.add(bullTop);

    for (const sx of [-0.52, 0.52]) {
      const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.14, 0.1), headlightMat);
      lamp.position.set(sx, 0.98, 2.74);
      this.chassisGroup.add(lamp);
    }
    for (const sx of [-0.28, 0.28]) {
      const fog = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.1, 12), amberLensMat);
      fog.rotation.x = Math.PI / 2;
      fog.position.set(sx, 1.12, 2.92);
      this.chassisGroup.add(fog);
    }

    // Roof Expedition Rack + Individual LED Optic Lightbar + Angled Spare Tire Cradle!
    const rackDeck = new THREE.Mesh(new THREE.BoxGeometry(1.42, 0.08, 2.55), frameDarkMat);
    rackDeck.position.set(0, 2.08, -0.58);
    this.chassisGroup.add(rackDeck);

    const ledBar = new THREE.Mesh(new THREE.BoxGeometry(1.24, 0.11, 0.14), frameDarkMat);
    ledBar.position.set(0, 2.13, 0.8);
    this.chassisGroup.add(ledBar);
    for (let d = -3; d <= 3; d++) {
      const diode = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.065, 0.06), headlightMat);
      diode.position.set(d * 0.165, 2.13, 0.86);
      this.chassisGroup.add(diode);
    }

    // Mounted spare tire cradled in rear tubular cage!
    const spareTire = new THREE.Mesh(new THREE.TorusGeometry(0.45, 0.18, 10, 20), tireMat);
    spareTire.position.set(0, 1.88, -1.68);
    spareTire.rotation.x = 1.18;
    spareTire.castShadow = true;
    const spareRim = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 0.16, 14), this.rimMat);
    spareRim.rotation.x = Math.PI / 2;
    spareTire.add(spareRim);
    this.chassisGroup.add(spareTire);

    // *** HERO REAR MODULE (WHAT PLAYERS STARE AT 80% OF THE TIME!) ***
    // Recessed dark radiator shroud bay with perforated cooling mesh & twin spinning cooling fans!
    const rearBayFrame = new THREE.Mesh(new THREE.BoxGeometry(1.48, 0.92, 0.24), frameDarkMat);
    rearBayFrame.position.set(0, 1.48, -2.66);
    rearBayFrame.castShadow = true;
    this.chassisGroup.add(rearBayFrame);

    const rearMeshScreen = new THREE.Mesh(new THREE.BoxGeometry(1.26, 0.68, 0.06), coolingMeshMat);
    rearMeshScreen.position.set(0, 1.52, -2.76);
    this.chassisGroup.add(rearMeshScreen);

    // Twin visible spinning aluminum radiator cooling fans + silver intercooler cross-pipes!
    const fanBladeGeo = new THREE.BoxGeometry(0.42, 0.07, 0.03);
    for (const fx of [-0.34, 0.34]) {
      const shroudRing = new THREE.Mesh(new THREE.TorusGeometry(0.24, 0.028, 8, 18), gunmetalMat);
      shroudRing.position.set(fx, 1.52, -2.79);
      this.chassisGroup.add(shroudRing);

      const fanHub = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.065, 0.06, 10), chromeMat);
      fanHub.rotation.x = Math.PI / 2;
      fanHub.position.set(fx, 1.52, -2.78);
      for (let b = 0; b < 3; b++) {
        const blade = new THREE.Mesh(fanBladeGeo, gunmetalMat);
        blade.rotation.z = (b * Math.PI) / 3;
        fanHub.add(blade);
      }
      this.chassisGroup.add(fanHub);
      this.coolingFans.push(fanHub);
    }

    // Polished silver aluminum intercooler pipes curving out of rear bay!
    for (const px of [-0.66, 0.66]) {
      const pipe = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.78, 10), chromeMat);
      pipe.position.set(px, 1.38, -2.7);
      pipe.rotation.z = px > 0 ? 0.14 : -0.14;
      this.chassisGroup.add(pipe);
    }

    // Recessed Multi-Chamber LED Tail/Brake Light Pods (Red brake + Amber marker + White reverse!)
    for (const sx of [-0.56, 0.56]) {
      const podHousing = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.22, 0.14), frameDarkMat);
      podHousing.position.set(sx, 0.96, -2.82);
      this.chassisGroup.add(podHousing);

      const redBar = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.12, 0.06), this.brakeLightMat);
      redBar.position.set(sx + (sx > 0 ? 0.06 : -0.06), 0.98, -2.88);
      this.chassisGroup.add(redBar);

      const amberBar = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.12, 0.06), amberLensMat);
      amberBar.position.set(sx + (sx > 0 ? -0.15 : 0.15), 0.98, -2.88);
      this.chassisGroup.add(amberBar);
    }

    // Heavy Tubular Rear Steel Bumper + Integrated Corner Bumper Wings (ZERO floating black mudflaps!)
    const rearBumper = new THREE.Mesh(new THREE.BoxGeometry(1.74, 0.24, 0.26), gunmetalMat);
    rearBumper.position.set(0, 0.54, -2.88);
    rearBumper.castShadow = true;
    this.chassisGroup.add(rearBumper);

    for (const sx of [-0.52, 0.52]) {
      const rearHook = new THREE.Mesh(new THREE.TorusGeometry(0.085, 0.028, 8, 12), this.caliperMat);
      rearHook.position.set(sx, 0.44, -3.02);
      rearHook.rotation.y = Math.PI / 2;
      this.chassisGroup.add(rearHook);
    }
    // Compact bolted rear bumper corner-wings hugging the chassis tail cleanly (NO isolated floating rectangles!)
    for (const sgn of [-1, 1]) {
      const wing = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.22, 0.24), gunmetalMat);
      wing.position.set(sgn * 0.96, 0.58, -2.82);
      wing.rotation.y = -sgn * 0.32;
      wing.castShadow = true;
      this.chassisGroup.add(wing);

      const spat = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.26, 0.06), frameDarkMat);
      spat.position.set(sgn * 0.92, 0.38, -2.86);
      spat.rotation.x = 0.14;
      this.chassisGroup.add(spat);
    }

    // Physical Spring-Damped Swaying Roof Whip Antenna + Safety Pennant!
    this.antennaPivot = new THREE.Group();
    this.antennaPivot.position.set(0.66, 2.06, -2.62);
    const whipMast = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.026, 2.05, 6), frameDarkMat);
    whipMast.position.y = 1.02;
    this.antennaPivot.add(whipMast);
    const whipFlag = new THREE.Mesh(
      new THREE.ConeGeometry(0.13, 0.36, 4),
      new THREE.MeshStandardMaterial({ color: 0xff4c24, emissive: 0xaa2200, emissiveIntensity: 0.3, roughness: 0.5 }),
    );
    whipFlag.rotation.x = -Math.PI / 2;
    whipFlag.position.set(0, 1.94, -0.17);
    this.antennaPivot.add(whipFlag);
    this.chassisGroup.add(this.antennaPivot);

    // =========================================================================
    // 4. TRUE HOLLOW DEEP-MOUTH TWIN EXHAUST STACKS + MULTI-LAYER PLASMA FLAMES!
    // =========================================================================
    this.flameGroup = new THREE.Group();
    this.flameCoreMat = createPlasmaFlameMaterial(true);
    this.flameOuterMat = createPlasmaFlameMaterial(false);

    const flameOuterPlane = new THREE.PlaneGeometry(0.56, 2.15, 2, 10);
    flameOuterPlane.translate(0, 1.075, 0);
    const flameCorePlane = new THREE.PlaneGeometry(0.28, 1.32, 2, 8);
    flameCorePlane.translate(0, 0.66, 0);

    const blackBoreMat = new THREE.MeshBasicMaterial({ color: 0x08090c });

    for (const sx of [-0.46, 0.46]) {
      // Hollow open-ended stainless exhaust pipe leaning aggressively rearward + dark interior bore!
      const tilt = -0.64;
      const stack = new THREE.Mesh(new THREE.CylinderGeometry(0.095, 0.11, 1.05, 14, 1, true), chromeMat);
      stack.position.set(sx, 1.54, -2.88);
      stack.rotation.x = tilt;
      this.chassisGroup.add(stack);

      const tipY = 1.54 + Math.cos(tilt) * 0.525;
      const tipZ = -2.88 + Math.sin(tilt) * 0.525;

      const lipRing = new THREE.Mesh(new THREE.TorusGeometry(0.095, 0.018, 8, 16), chromeMat);
      lipRing.position.set(sx, tipY, tipZ);
      lipRing.rotation.x = Math.PI / 2 + tilt;
      this.chassisGroup.add(lipRing);

      const boreDisc = new THREE.Mesh(new THREE.CircleGeometry(0.088, 14), blackBoreMat);
      boreDisc.position.set(sx, tipY - Math.cos(tilt) * 0.03, tipZ - Math.sin(tilt) * 0.03);
      boreDisc.rotation.x = -Math.PI / 2 + tilt;
      this.chassisGroup.add(boreDisc);

      // Crossed multi-layer volumetric plasma flame fins shooting rearward straight out the hollow bore!
      const nozzlePivot = new THREE.Group();
      nozzlePivot.position.set(sx, tipY, tipZ);
      nozzlePivot.rotation.x = tilt;
      for (const rotY of [0, Math.PI / 3, (Math.PI * 2) / 3]) {
        const outFin = new THREE.Mesh(flameOuterPlane, this.flameOuterMat);
        outFin.rotation.y = rotY;
        nozzlePivot.add(outFin);

        const coreFin = new THREE.Mesh(flameCorePlane, this.flameCoreMat);
        coreFin.rotation.y = rotY + 0.3;
        nozzlePivot.add(coreFin);
      }
      this.flameGroup.add(nozzlePivot);
    }

    // Dynamic warm orange-amber turbo point light illuminating rear cooling bay & ground under boost!
    this.turboPointLight = new THREE.PointLight(0xff7e24, 0, 14, 1.6);
    this.turboPointLight.position.set(0, 2.1, -3.6);
    this.chassisGroup.add(this.turboPointLight);

    this.flameGroup.visible = false;
    this.chassisGroup.add(this.flameGroup);

    // =========================================================================
    // 5. EXPOSED LONG-TRAVEL MULTI-LINK SUSPENSION FOR ALL 6 WHEELS!
    // =========================================================================
    const armGeo = new THREE.CylinderGeometry(0.062, 0.062, 1.0, 8);
    const lowerArmGeo = new THREE.CylinderGeometry(0.078, 0.078, 1.0, 8);
    const gussetGeo = new THREE.BoxGeometry(0.18, 1.0, 0.048);
    const shaftGeo = new THREE.CylinderGeometry(0.056, 0.056, 1.0, 10);
    const cvBootGeo = new THREE.CylinderGeometry(0.095, 0.072, 0.22, 10);
    const tieGeo = new THREE.CylinderGeometry(0.04, 0.04, 1.0, 8);
    const shockBodyGeo = new THREE.CylinderGeometry(0.078, 0.078, 1.0, 12);
    const shockRodGeo = new THREE.CylinderGeometry(0.048, 0.048, 1.0, 12);

    for (const sp of wheelSpecs) {
      const sgn = sp.side;

      const knuckleGroup = new THREE.Group();
      this.root.add(knuckleGroup);

      // Heavy forged steering knuckle upright + heim joint collars
      const upright = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.54, 0.36), gunmetalMat);
      upright.position.set(-sgn * 0.24, 0, 0);
      upright.castShadow = true;
      knuckleGroup.add(upright);

      // Multi-piston red anodized brake caliper gripping cross-drilled rotor!
      const caliperMesh = new THREE.Mesh(new THREE.BoxGeometry(0.17, 0.34, 0.28), this.caliperMat);
      caliperMesh.position.set(-sgn * (sp.width * 0.3), 0.16, 0.19);
      knuckleGroup.add(caliperMesh);

      // Deep-dish beadlock wheel + 22 physical herringbone lugs + slotted brake disc!
      const { spinGroup, rimMesh } = createDetailedWheelMesh(
        sp,
        tireMat,
        lugMat,
        this.rimMat,
        frameDarkMat,
        rotorMat,
        chromeMat,
      );
      knuckleGroup.add(spinGroup);

      // Heavy Forged Triangular Double-Wishbone A-Arms + Central Gusset Plates!
      const upperArmA = new THREE.Mesh(armGeo, gunmetalMat);
      const upperArmB = new THREE.Mesh(armGeo, gunmetalMat);
      const upperArmGusset = new THREE.Mesh(gussetGeo, gunmetalMat);
      const lowerArmA = new THREE.Mesh(lowerArmGeo, gunmetalMat);
      const lowerArmB = new THREE.Mesh(lowerArmGeo, gunmetalMat);
      const lowerArmGusset = new THREE.Mesh(gussetGeo, frameDarkMat);
      // Articulated CV Half-Shaft + Ribbed Rubber CV Boots!
      const driveShaft = new THREE.Mesh(shaftGeo, chromeMat);
      const cvBootInner = new THREE.Mesh(cvBootGeo, frameDarkMat);
      const cvBootOuter = new THREE.Mesh(cvBootGeo, frameDarkMat);
      const tieRod = new THREE.Mesh(tieGeo, chromeMat);

      upperArmA.castShadow = upperArmB.castShadow = lowerArmA.castShadow = lowerArmB.castShadow = true;
      driveShaft.castShadow = true;
      this.root.add(
        upperArmA,
        upperArmB,
        upperArmGusset,
        lowerArmA,
        lowerArmB,
        lowerArmGusset,
        driveShaft,
        cvBootInner,
        cvBootOuter,
        tieRod,
      );

      // Telescoping Damper Body + Mirror-Chrome Piston Rod
      const shockUpper = new THREE.Mesh(shockBodyGeo, frameDarkMat);
      const shockChromeRod = new THREE.Mesh(shockRodGeo, chromeMat);
      shockUpper.castShadow = true;
      this.root.add(shockUpper, shockChromeRod);

      // True 3D Electric-Yellow Helical Coilover Spring
      const coilGeo = createDynamicTubeGeometry(COIL_SPINE_STEPS, COIL_RADIAL_SIDES);
      const coilMesh = new THREE.Mesh(coilGeo, this.coilMat);
      coilMesh.castShadow = true;
      coilMesh.frustumCulled = false;
      this.root.add(coilMesh);

      // Dual Live-Bending Braided Hydraulic Hoses (Black brake hose + Red high-pressure bypass hose!)
      const brakeHoseGeo = createDynamicTubeGeometry(HOSE_SPINE_STEPS, HOSE_RADIAL_SIDES);
      const brakeHoseMesh = new THREE.Mesh(brakeHoseGeo, brakeHoseMat);
      brakeHoseMesh.castShadow = true;
      brakeHoseMesh.frustumCulled = false;
      this.root.add(brakeHoseMesh);

      const bypassHoseGeo = createDynamicTubeGeometry(HOSE_SPINE_STEPS, HOSE_RADIAL_SIDES);
      const bypassHoseMesh = new THREE.Mesh(bypassHoseGeo, bypassHoseMat);
      bypassHoseMesh.castShadow = true;
      bypassHoseMesh.frustumCulled = false;
      this.root.add(bypassHoseMesh);

      this.wheels.push({
        spec: sp,
        knuckleGroup,
        spinGroup,
        caliperMesh,
        rimMesh,
        upperArmA,
        upperArmB,
        upperArmGusset,
        lowerArmA,
        lowerArmB,
        lowerArmGusset,
        driveShaft,
        cvBootInner,
        cvBootOuter,
        tieRod,
        shockUpper,
        shockChromeRod,
        coilMesh,
        coilPosAttr: coilGeo.getAttribute("position") as THREE.BufferAttribute,
        brakeHoseMesh,
        brakeHosePosAttr: brakeHoseGeo.getAttribute("position") as THREE.BufferAttribute,
        bypassHoseMesh,
        bypassHosePosAttr: bypassHoseGeo.getAttribute("position") as THREE.BufferAttribute,
        // Anchors positioned strictly on external ladder frame & shock towers — ZERO body clipping!
        chassisUpperFront: new THREE.Vector3(sgn * 0.56, 0.14, sp.localZ + 0.36),
        chassisUpperRear: new THREE.Vector3(sgn * 0.56, 0.14, sp.localZ - 0.36),
        chassisLowerFront: new THREE.Vector3(sgn * 0.46, -0.26, sp.localZ + 0.42),
        chassisLowerRear: new THREE.Vector3(sgn * 0.46, -0.26, sp.localZ - 0.42),
        chassisDiffOut: new THREE.Vector3(sgn * 0.28, -0.24, sp.localZ),
        chassisShockTop: new THREE.Vector3(sgn * 0.86, 0.66, sp.localZ),
        chassisBrakeHoseAnchor: new THREE.Vector3(sgn * 0.72, 0.32, sp.localZ + 0.26),
        chassisBypassHoseStart: new THREE.Vector3(sgn * 0.9, 0.28, sp.localZ - 0.24),
        chassisTieAnchor: new THREE.Vector3(sgn * 0.46, -0.06, sp.localZ + 0.24),
        knuckleUpperBall: new THREE.Vector3(-sgn * 0.26, 0.24, 0),
        knuckleLowerBall: new THREE.Vector3(-sgn * 0.26, -0.22, 0),
        knuckleHubCenter: new THREE.Vector3(-sgn * 0.24, 0, 0),
        knuckleShockBottom: new THREE.Vector3(-sgn * 0.34, -0.14, 0),
        knuckleBrakeHoseAnchor: new THREE.Vector3(-sgn * 0.3, 0.16, 0.2),
        knuckleBypassHoseEnd: new THREE.Vector3(-sgn * 0.32, -0.12, -0.12),
        knuckleTieBall: new THREE.Vector3(-sgn * 0.26, -0.04, 0.24),
      });
    }
  }

  private getArmorTextures(livery: LiveryId) {
    let cached = this.liveryCache.get(livery);
    if (!cached) {
      const palette = LIVERIES[livery];
      cached = {
        panel: createArmorTextureSet(palette, false),
        decal: createArmorTextureSet(palette, true),
      };
      this.liveryCache.set(livery, cached);
    }
    return cached;
  }

  setLivery(livery: LiveryId): void {
    if (this.currentLivery === livery) return;
    this.currentLivery = livery;
    const palette: LiveryPalette = LIVERIES[livery];
    const tex = this.getArmorTextures(livery);
    this.armorPanelMat.map = tex.panel.map;
    this.armorPanelMat.roughnessMap = tex.panel.roughnessMap;
    this.armorPanelMat.bumpMap = tex.panel.bumpMap;
    this.armorPanelMat.needsUpdate = true;
    this.armorDecalMat.map = tex.decal.map;
    this.armorDecalMat.roughnessMap = tex.decal.roughnessMap;
    this.armorDecalMat.bumpMap = tex.decal.bumpMap;
    this.armorDecalMat.needsUpdate = true;

    this.coilMat.color.setHex(palette.coilHex);
    this.coilMat.emissive.setHex(palette.coilHex);
    this.rimMat.color.setHex(palette.rimHex);
    this.caliperMat.color.setHex(palette.caliperHex);
    this.reservoirMat.color.setHex(palette.reservoirHex);
  }

  updateFromPose(
    pose: VehiclePoseSnapshot,
    opts: { turboActive: boolean; braking: boolean; dt: number; engineIdlePulse?: number },
  ): void {
    this.root.position.set(pose.x, pose.y, pose.z);
    this.root.rotation.set(0, pose.yaw, 0);

    const idleVib = opts.engineIdlePulse ? Math.sin(opts.engineIdlePulse * 38) * 0.008 : 0;
    this.chassisGroup.position.set(0, idleVib, 0);
    this.chassisGroup.rotation.set(-pose.pitch, 0, pose.roll, "YXZ");
    this.chassisGroup.updateMatrix();

    this.antennaPivot.rotation.set(pose.antennaPitch, 0, pose.antennaRoll);
    this.brakeLightMat.emissiveIntensity = opts.braking ? 3.5 : 0.55;

    // Spin twin rear engine cooling fans continuously!
    for (let f = 0; f < this.coolingFans.length; f++) {
      this.coolingFans[f]!.rotation.z += opts.dt * (opts.turboActive ? 22 : 9.5) * (f === 0 ? 1 : -1);
    }

    // Update animated multi-layer GLSL plasma turbo flames + dynamic rear orange glow light!
    this.flameClock += opts.dt;
    this.flameCoreMat.uniforms.uTime!.value = this.flameClock;
    this.flameOuterMat.uniforms.uTime!.value = this.flameClock;
    if (opts.turboActive) {
      this.flameGroup.visible = true;
      const pulse = 0.86 + Math.sin(this.flameClock * 64) * 0.14;
      this.flameCoreMat.uniforms.uIntensity!.value = pulse;
      this.flameOuterMat.uniforms.uIntensity!.value = pulse;
      this.flameGroup.scale.set(1, 0.88 + pulse * 0.32, 1);
      this.turboPointLight.intensity = 16 * pulse;
    } else {
      this.flameGroup.visible = false;
      this.turboPointLight.intensity = 0;
    }

    for (let i = 0; i < this.wheels.length; i++) {
      const w = this.wheels[i]!;
      const sp = w.spec;
      const relHubY = pose.wheelHubY[i]! - pose.y;
      const steer = pose.wheelSteer[i]!;
      const spin = pose.wheelSpin[i]!;
      const camber = pose.wheelCamber[i]!;

      w.knuckleGroup.position.set(sp.localX, relHubY, sp.localZ);
      w.knuckleGroup.rotation.set(0, steer, camber, "YXZ");
      w.knuckleGroup.updateMatrix();

      w.spinGroup.rotation.x = spin;

      // 1. Upper & Lower Forged Triangular Double-Wishbone A-Arms + Gussets!
      const kUpper = TMP_A.copy(w.knuckleUpperBall).applyMatrix4(w.knuckleGroup.matrix);
      const cUpF = TMP_C.copy(w.chassisUpperFront).applyMatrix4(this.chassisGroup.matrix);
      const cUpR = TMP_D.copy(w.chassisUpperRear).applyMatrix4(this.chassisGroup.matrix);
      alignStrut(w.upperArmA, cUpF, kUpper);
      alignStrut(w.upperArmB, cUpR, kUpper);
      TMP_MID.addVectors(cUpF, cUpR).multiplyScalar(0.5);
      alignStrut(w.upperArmGusset, TMP_MID, kUpper);

      const kLower = TMP_B.copy(w.knuckleLowerBall).applyMatrix4(w.knuckleGroup.matrix);
      const cLoF = TMP_C.copy(w.chassisLowerFront).applyMatrix4(this.chassisGroup.matrix);
      const cLoR = TMP_D.copy(w.chassisLowerRear).applyMatrix4(this.chassisGroup.matrix);
      alignStrut(w.lowerArmA, cLoF, kLower);
      alignStrut(w.lowerArmB, cLoR, kLower);
      TMP_MID.addVectors(cLoF, cLoR).multiplyScalar(0.5);
      alignStrut(w.lowerArmGusset, TMP_MID, kLower);

      // 2. Articulated CV Half-Shaft / Driveshaft + Inner/Outer Rubber CV Boots!
      const cDiff = TMP_A.copy(w.chassisDiffOut).applyMatrix4(this.chassisGroup.matrix);
      const kHub = TMP_B.copy(w.knuckleHubCenter).applyMatrix4(w.knuckleGroup.matrix);
      alignStrut(w.driveShaft, cDiff, kHub);
      TMP_C.lerpVectors(cDiff, kHub, 0.14);
      TMP_D.lerpVectors(cDiff, kHub, 0.3);
      alignStrut(w.cvBootInner, TMP_C, TMP_D);
      TMP_C.lerpVectors(cDiff, kHub, 0.72);
      TMP_D.lerpVectors(cDiff, kHub, 0.88);
      alignStrut(w.cvBootOuter, TMP_C, TMP_D);

      // 3. Steering Tie-Rod
      const cTie = TMP_C.copy(w.chassisTieAnchor).applyMatrix4(this.chassisGroup.matrix);
      const kTie = TMP_D.copy(w.knuckleTieBall).applyMatrix4(w.knuckleGroup.matrix);
      alignStrut(w.tieRod, cTie, kTie);

      // 4. External Coilover Spring + Telescoping Chrome Damper Shaft (100% ZERO CLIPPING!)
      const cShock = TMP_A.copy(w.chassisShockTop).applyMatrix4(this.chassisGroup.matrix);
      const kShock = TMP_B.copy(w.knuckleShockBottom).applyMatrix4(w.knuckleGroup.matrix);
      TMP_C.lerpVectors(cShock, kShock, 0.56);
      alignStrut(w.shockUpper, cShock, TMP_C);
      TMP_D.lerpVectors(cShock, kShock, 0.28);
      alignStrut(w.shockChromeRod, TMP_D, kShock);

      const coilNormAttr = w.coilMesh.geometry.getAttribute("normal") as THREE.BufferAttribute;
      updateHelicalSpringTube(w.coilPosAttr, coilNormAttr, cShock, kShock, 0.15, 0.039, 7.5);

      // 5. Dual Live-Bending Braided Hydraulic Hoses (Black brake line + Red bypass reservoir hose!)
      const cBrake = TMP_C.copy(w.chassisBrakeHoseAnchor).applyMatrix4(this.chassisGroup.matrix);
      const kBrake = TMP_D.copy(w.knuckleBrakeHoseAnchor).applyMatrix4(w.knuckleGroup.matrix);
      const brakeNormAttr = w.brakeHoseMesh.geometry.getAttribute("normal") as THREE.BufferAttribute;
      updateHydraulicHoseTube(w.brakeHosePosAttr, brakeNormAttr, cBrake, kBrake, sp.side, 0.032, 0.2, 0.22);

      const cBypass = TMP_C.copy(w.chassisBypassHoseStart).applyMatrix4(this.chassisGroup.matrix);
      const kBypass = TMP_D.copy(w.knuckleBypassHoseEnd).applyMatrix4(w.knuckleGroup.matrix);
      const bypassNormAttr = w.bypassHoseMesh.geometry.getAttribute("normal") as THREE.BufferAttribute;
      updateHydraulicHoseTube(w.bypassHosePosAttr, bypassNormAttr, cBypass, kBypass, sp.side, 0.026, -0.22, 0.26);
    }
  }
}
