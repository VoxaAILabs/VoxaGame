import * as THREE from "three";
import type { ApexStrings } from "../locale.ts";
import {
  createCanvasTentTexture,
  createCanyonRockTexture,
  createServicePadTexture,
  createTimberTexture,
  drawGantryBanner,
} from "../textures.ts";
import { noise2D, type ProvingGroundCircuit } from "./circuit.ts";

interface GantryBannerEntry {
  readonly cpNumber: number; // 0 = service arch, 1..8 = checkpoints (8 = start/finish)
  readonly canvas: HTMLCanvasElement;
  readonly texture: THREE.CanvasTexture;
}

export interface WorldSceneryHandles {
  readonly root: THREE.Group;
  readonly seesawPivot: THREE.Group;
  readonly sunDirection: THREE.Vector3;
  update(timeSec: number, seesawAngle: number, cameraPos: THREE.Vector3): void;
  updateLocale(strings: ApexStrings): void;
  setActiveCheckpoint(cpIndex: number): void;
}

function seededRand(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * Procedural Golden-Hour Sky Dome with glowing sun disc, Mie scatter halo,
 * and animated layered volumetric cumulus cloud bands.
 */
function createGoldenHourSkyDome(sunDir: THREE.Vector3): { mesh: THREE.Mesh; uniforms: { uTime: { value: number } } } {
  const uniforms = {
    uSunDir: { value: sunDir.clone().normalize() },
    uTime: { value: 0 },
  };
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms,
    vertexShader: /* glsl */ `
      varying vec3 vWorldDir;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldDir = normalize(position);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uSunDir;
      uniform float uTime;
      varying vec3 vWorldDir;

      float hash21(vec2 p) {
        p = fract(p * vec2(234.34, 435.345));
        p += dot(p, p + 34.23);
        return fract(p.x * p.y);
      }

      float vnoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        float a = hash21(i);
        float b = hash21(i + vec2(1.0, 0.0));
        float c = hash21(i + vec2(0.0, 1.0));
        float d = hash21(i + vec2(1.0, 1.0));
        return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
      }

      float fbm(vec2 p) {
        float s = 0.0;
        float a = 0.52;
        for (int i = 0; i < 4; i++) {
          s += a * vnoise(p);
          p = p * 2.04 + vec2(13.7, -7.4);
          a *= 0.5;
        }
        return s;
      }

      void main() {
        vec3 dir = normalize(vWorldDir);
        float h = clamp(dir.y, -0.15, 1.0);
        float sunCos = max(dot(dir, uSunDir), 0.0);

        vec3 zenithCol = vec3(0.11, 0.28, 0.52);
        vec3 midSkyCol = vec3(0.36, 0.56, 0.74);
        vec3 horizonCol = vec3(0.95, 0.69, 0.42);
        vec3 groundMist = vec3(0.76, 0.49, 0.30);

        vec3 sky = mix(horizonCol, midSkyCol, smoothstep(0.0, 0.28, max(h, 0.0)));
        sky = mix(sky, zenithCol, smoothstep(0.22, 0.78, max(h, 0.0)));
        sky = mix(groundMist, sky, smoothstep(-0.08, 0.04, h));

        float mie = pow(sunCos, 6.0) * 0.42 + pow(sunCos, 42.0) * 0.65;
        float sunDisc = smoothstep(0.9986, 0.9995, sunCos);
        sky += vec3(1.0, 0.78, 0.44) * mie;
        sky += vec3(1.0, 0.96, 0.85) * sunDisc * 2.4;

        if (dir.y > 0.03) {
          vec2 cloudUv = dir.xz / (dir.y + 0.22) * 1.45 + vec2(uTime * 0.008, uTime * 0.004);
          float c1 = fbm(cloudUv * 1.2);
          float c2 = fbm(cloudUv * 2.8 - vec2(uTime * 0.012, 0.0));
          float density = smoothstep(0.46, 0.78, c1 * 0.74 + c2 * 0.26) * smoothstep(0.03, 0.2, dir.y) * (1.0 - smoothstep(0.68, 0.96, dir.y));
          float silverLining = pow(sunCos, 3.0) * 0.75 + 0.25;
          vec3 cloudShadow = mix(vec3(0.56, 0.46, 0.48), vec3(0.86, 0.58, 0.40), silverLining * 0.6);
          vec3 cloudLit = mix(vec3(0.99, 0.88, 0.72), vec3(1.0, 0.94, 0.78), silverLining);
          vec3 cloudCol = mix(cloudShadow, cloudLit, smoothstep(0.35, 0.78, c2 + silverLining * 0.22));
          sky = mix(sky, cloudCol, density * 0.76);
        }

        gl_FragColor = vec4(sky, 1.0);
      }
    `,
  });

  const mesh = new THREE.Mesh(new THREE.SphereGeometry(520, 32, 20), mat);
  mesh.frustumCulled = false;
  return { mesh, uniforms };
}

/**
 * High-frequency gravel/cracked-clay sculpted stratified canyon terrain mesh (ZERO smooth blurry mud!).
 */
function createSculptedTerrainMesh(
  circuit: ProvingGroundCircuit,
  rockBump: THREE.CanvasTexture,
): THREE.Mesh {
  const segs = 232;
  const extent = 212;
  const geo = new THREE.PlaneGeometry(extent * 2, extent * 2, segs, segs);
  geo.rotateX(-Math.PI / 2);

  const pos = geo.attributes.position as THREE.BufferAttribute;
  const count = pos.count;
  const colors = new Float32Array(count * 3);

  for (let i = 0; i < count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const sample = circuit.sampleBaseGroundHeight(x, z);
    pos.setY(i, sample.height);
    colors[i * 3] = sample.trailMask;
    colors[i * 3 + 1] = sample.riverMask;
    colors[i * 3 + 2] = Math.max(0, Math.min(1, (sample.height - 2) / 26));
  }
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();

  const mat = new THREE.MeshStandardMaterial({
    roughness: 0.92,
    metalness: 0.03,
    vertexColors: true,
    bumpMap: rockBump,
    bumpScale: 0.46,
  });

  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
        varying vec3 vTerrainWorldPos;
        varying vec3 vTerrainWorldNormal;`,
      )
      .replace(
        "#include <worldpos_vertex>",
        `#include <worldpos_vertex>
        vTerrainWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vTerrainWorldNormal = normalize(mat3(modelMatrix) * objectNormal);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
        varying vec3 vTerrainWorldPos;
        varying vec3 vTerrainWorldNormal;
        float tHash(vec2 p) {
          p = fract(p * vec2(127.1, 311.7));
          p += dot(p, p + 34.5);
          return fract(p.x * p.y);
        }
        float tNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(tHash(i), tHash(i + vec2(1.0, 0.0)), f.x),
            mix(tHash(i + vec2(0.0, 1.0)), tHash(i + vec2(1.0, 1.0)), f.x),
            f.y
          );
        }`,
      )
      .replace(
        "#include <color_fragment>",
        `
        float trailMask = vColor.r;
        float riverMask = vColor.g;
        float elevNorm = vColor.b;
        vec3 wp = vTerrainWorldPos;
        vec3 wn = normalize(vTerrainWorldNormal);
        float slope = clamp(1.0 - wn.y, 0.0, 1.0);

        // Crisp multi-frequency crushed-gravel & sun-baked cracked-clay micro-detail!
        float gMicro = tNoise(wp.xz * 7.2);
        float gPebble = tNoise(wp.xz * 2.9);
        float gFine = tNoise(wp.xz * 0.95);
        float gMid = tNoise(wp.xz * 0.22);
        float gMacro = tNoise(wp.xz * 0.055);
        float grit = (gMicro * 0.4 + gPebble * 0.35 + gFine * 0.25 - 0.5);
        // Subtle sun-baked clay crack lines
        float crack = smoothstep(0.46, 0.5, abs(gPebble - 0.5)) * 0.14;

        // Rich Utah/Moab stratified terracotta sandstone cliffs
        float strataWave = sin(wp.y * 1.85 + gMid * 2.4 + gMacro * 3.6) * 0.5 + 0.5;
        float strataThin = sin(wp.y * 5.2 - gFine * 1.4) * 0.5 + 0.5;
        vec3 cliffTerracotta = vec3(0.32, 0.102, 0.038);
        vec3 cliffOchre = vec3(0.49, 0.205, 0.075);
        vec3 cliffIronstone = vec3(0.115, 0.048, 0.025);
        vec3 cliffColor = mix(cliffTerracotta, cliffOchre, smoothstep(0.18, 0.84, strataWave));
        cliffColor = mix(cliffColor, cliffIronstone, smoothstep(0.7, 0.95, strataThin) * 0.48);
        cliffColor *= 0.84 + grit * 0.36;

        // Sunlit alpine granite & dry sage-olive ground on upper northern ridges
        vec3 alpineGranite = mix(vec3(0.20, 0.175, 0.15), vec3(0.31, 0.26, 0.21), gMid) * (0.86 + grit * 0.32);
        vec3 sageGround = vec3(0.11, 0.14, 0.055) * (0.86 + gPebble * 0.32);
        vec3 highBiome = mix(cliffColor, alpineGranite, smoothstep(0.34, 0.78, elevNorm) * smoothstep(15.0, 105.0, wp.z));
        float scrubPatch = smoothstep(0.32, 0.68, gMacro) * (1.0 - smoothstep(0.16, 0.38, slope)) * (1.0 - trailMask);
        vec3 wildGround = mix(highBiome, sageGround, scrubPatch * 0.55);

        // Warm canyon earth floor outside cliffs
        vec3 basinEarth = mix(vec3(0.35, 0.16, 0.068), vec3(0.23, 0.10, 0.044), gMid * 0.62 + gFine * 0.38);
        basinEarth *= 0.86 + grit * 0.34 - crack;
        vec3 terrainCol = mix(basinEarth, wildGround, smoothstep(0.1, 0.36, slope) * 0.85 + elevNorm * 0.32);

        // Compacted Dakar trail with dark central wheel-worn track band + lighter loose gravel shoulders!
        vec3 trailCenter = mix(vec3(0.15, 0.072, 0.035), vec3(0.21, 0.105, 0.05), gPebble);
        trailCenter *= 0.84 + grit * 0.42 - crack * 0.8;
        vec3 alpineTrail = mix(vec3(0.17, 0.145, 0.118), vec3(0.26, 0.22, 0.18), gPebble) * (0.85 + grit * 0.36);
        vec3 activeTrail = mix(trailCenter, alpineTrail, smoothstep(7.8, 10.6, wp.y));

        // Loose sandy-gravel berm shoulders flanking the compacted center lane
        float shoulderEdge = smoothstep(0.12, 0.42, trailMask) * (1.0 - smoothstep(0.58, 0.88, trailMask));
        vec3 shoulderGravel = vec3(0.38, 0.21, 0.10) * (0.84 + gMicro * 0.36);
        activeTrail = mix(activeTrail, shoulderGravel, shoulderEdge * 0.52);
        terrainCol = mix(terrainCol, activeTrail, smoothstep(0.12, 0.72, trailMask));

        // Wet glistening multicolored river cobbles inside Turquoise River Ford!
        float wetZone = smoothstep(0.08, 0.68, riverMask) * (1.0 - smoothstep(0.8, 1.65, wp.y));
        float cobblePattern = smoothstep(0.28, 0.74, tNoise(wp.xz * 3.8));
        vec3 wetCobble = mix(vec3(0.05, 0.078, 0.074), vec3(0.16, 0.13, 0.095), cobblePattern);
        terrainCol = mix(terrainCol, wetCobble, wetZone * 0.92);

        diffuseColor.rgb = terrainCol;
        `,
      )
      .replace(
        "#include <roughnessmap_fragment>",
        `#include <roughnessmap_fragment>
        float microRough = tNoise(vTerrainWorldPos.xz * 4.2) * 0.18;
        float wetRough = smoothstep(0.08, 0.68, vColor.g) * (1.0 - smoothstep(0.8, 1.65, vTerrainWorldPos.y));
        roughnessFactor = mix(clamp(0.82 + microRough, 0.68, 0.98), 0.18, wetRough);
        `,
      );
  };

  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.castShadow = true;
  return mesh;
}

/**
 * Distant sculpted flat-topped stratified red-rock mesas & alpine granite ridges ringing the canyon basin.
 */
function createDistantMesaAmphitheater(root: THREE.Group): void {
  const rng = seededRand(7721);
  const mesaMat = new THREE.MeshStandardMaterial({
    color: 0xa45430,
    roughness: 0.9,
    metalness: 0.04,
  });
  mesaMat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vMesaWp;")
      .replace("#include <worldpos_vertex>", "#include <worldpos_vertex>\nvMesaWp = (modelMatrix * vec4(transformed, 1.0)).xyz;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vMesaWp;")
      .replace(
        "#include <color_fragment>",
        `
        float band = sin(vMesaWp.y * 0.42 + sin(vMesaWp.x * 0.04) * 1.4) * 0.5 + 0.5;
        float band2 = sin(vMesaWp.y * 1.15) * 0.5 + 0.5;
        vec3 baseC = mix(vec3(0.26, 0.09, 0.04), vec3(0.44, 0.18, 0.075), band);
        baseC = mix(baseC, vec3(0.13, 0.05, 0.028), smoothstep(0.68, 0.94, band2) * 0.42);
        float alpine = smoothstep(30.0, 210.0, vMesaWp.z) * smoothstep(24.0, 62.0, vMesaWp.y);
        diffuseColor.rgb = mix(baseC, vec3(0.26, 0.23, 0.20), alpine * 0.72);
        `,
      );
  };

  const mesaCount = 26;
  for (let i = 0; i < mesaCount; i++) {
    const ang = (i / mesaCount) * Math.PI * 2 + (rng() - 0.5) * 0.14;
    const dist = 232 + rng() * 68;
    const x = Math.cos(ang) * dist;
    const z = Math.sin(ang) * dist;
    const baseR = 26 + rng() * 34;
    const topR = baseR * (0.48 + rng() * 0.34);
    const height = 34 + rng() * 44 + (z > 40 ? 18 : 0);

    const geo = new THREE.CylinderGeometry(topR, baseR, height, 14, 5);
    const pos = geo.attributes.position as THREE.BufferAttribute;
    for (let k = 0; k < pos.count; k++) {
      const vx = pos.getX(k);
      const vy = pos.getY(k);
      const vz = pos.getZ(k);
      const a = Math.atan2(vz, vx);
      const n = 1 + 0.18 * Math.sin(a * 3 + i) + 0.11 * Math.cos(a * 5 - i * 1.7) + 0.06 * Math.sin(vy * 0.25);
      const terrace = Math.sin((vy + height * 0.5) * 0.22) * 0.06;
      pos.setX(k, vx * (n + terrace));
      pos.setZ(k, vz * (n + terrace));
    }
    geo.computeVertexNormals();

    const mesa = new THREE.Mesh(geo, mesaMat);
    mesa.position.set(x, height * 0.42 - 4, z);
    mesa.rotation.y = rng() * Math.PI * 2;
    mesa.receiveShadow = true;
    root.add(mesa);
  }
}

/**
 * Crystal-clear depth-graded turquoise canyon river water surface (reveals wet riverbed cobbles
 * near shallow banks, rich emerald-turquoise in center, fine flowing ripples & light shore foam!).
 */
function createTurquoiseRiverSurface(
  circuit: ProvingGroundCircuit,
  sunDir: THREE.Vector3,
): { mesh: THREE.Mesh; uniforms: { uTime: { value: number } } } {
  const rf = circuit.riverFord;
  const uniforms = {
    uTime: { value: 0 },
    uSunDir: { value: sunDir.clone().normalize() },
  };
  const geo = new THREE.PlaneGeometry(rf.radiusX * 2.15, rf.radiusZ * 2.15, 64, 42);
  geo.rotateX(-Math.PI / 2);

  // Bake true water depth per vertex so shoreline fades cleanly with ZERO milky fog edge!
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const depths = new Float32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    const wx = rf.centerX + pos.getX(i);
    const wz = rf.centerZ + pos.getZ(i);
    const bedY = circuit.sampleBaseGroundHeight(wx, wz).height;
    depths[i] = Math.max(0, rf.waterY - bedY);
  }
  geo.setAttribute("aDepth", new THREE.BufferAttribute(depths, 1));

  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms,
    vertexShader: /* glsl */ `
      attribute float aDepth;
      uniform float uTime;
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying float vDepth;
      void main() {
        vUv = uv;
        vDepth = aDepth;
        vec3 p = position;
        float w = (sin(p.x * 0.55 + uTime * 2.2) * 0.024 + cos(p.z * 0.62 - uTime * 1.7) * 0.02) * smoothstep(0.0, 0.25, aDepth);
        p.y += w;
        vec4 wp = modelMatrix * vec4(p, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uSunDir;
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying float vDepth;

      float wHash(vec2 p) {
        p = fract(p * vec2(127.1, 311.7));
        p += dot(p, p + 34.5);
        return fract(p.x * p.y);
      }
      float wNoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(wHash(i), wHash(i + vec2(1.0, 0.0)), f.x),
          mix(wHash(i + vec2(0.0, 1.0)), wHash(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }
      float waterRipple(vec2 p, float t) {
        float n1 = wNoise(p * 0.65 + vec2(t * 0.62, -t * 0.28));
        float n2 = wNoise(p * 1.45 + vec2(-t * 0.45, t * 0.72));
        float n3 = wNoise(p * 2.9 + vec2(t * 0.9, t * 0.3));
        return n1 * 0.5 + n2 * 0.34 + n3 * 0.16;
      }

      void main() {
        if (vDepth < 0.015) discard;
        vec2 p = vWorldPos.xz;
        float r0 = waterRipple(p, uTime);
        float rx = waterRipple(p + vec2(0.24, 0.0), uTime);
        float rz = waterRipple(p + vec2(0.0, 0.24), uTime);
        vec3 n = normalize(vec3((r0 - rx) * 1.65, 1.0, (r0 - rz) * 1.65));

        vec3 viewDir = normalize(cameraPosition - vWorldPos);
        float fresnel = pow(1.0 - max(dot(viewDir, n), 0.0), 3.2);
        vec3 halfVec = normalize(uSunDir + viewDir);
        float spec = pow(max(dot(n, halfVec), 0.0), 92.0);

        float depthT = smoothstep(0.02, 0.62, vDepth);
        vec3 shallowClear = vec3(0.14, 0.52, 0.48);
        vec3 deepEmerald = vec3(0.03, 0.31, 0.35);
        vec3 skyReflect = vec3(0.94, 0.74, 0.48);

        vec3 col = mix(shallowClear, deepEmerald, depthT);
        col = mix(col, skyReflect, fresnel * 0.52);
        col += vec3(1.0, 0.93, 0.76) * spec * 2.1;

        // Subtle crisp whitewater ripple glints & thin shoreline froth (NEVER a milky wall!)
        float riffle = smoothstep(0.7, 0.88, waterRipple(p * vec2(0.85, 2.2), uTime * 1.4));
        float shoreLine = (1.0 - smoothstep(0.02, 0.14, vDepth)) * smoothstep(0.42, 0.72, r0);
        col = mix(col, vec3(0.92, 0.98, 0.98), clamp(riffle * 0.28 + shoreLine * 0.42, 0.0, 0.55));

        float alpha = smoothstep(0.015, 0.12, vDepth) * mix(0.32, 0.72, depthT + fresnel * 0.25);
        gl_FragColor = vec4(col, alpha);
      }
    `,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(rf.centerX, rf.waterY, rf.centerZ);
  return { mesh, uniforms };
}

/**
 * Generates an organic weathered polyhedral red-sandstone boulder geometry (ZERO rectangular chocolate bars!).
 */
function createWeatheredSandstoneGeometry(
  rx: number,
  ry: number,
  rz: number,
  seed: number,
  flatTop = false,
): THREE.BufferGeometry {
  const geo = new THREE.IcosahedronGeometry(1.0, 2);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let k = 0; k < pos.count; k++) {
    let vx = pos.getX(k);
    let vy = pos.getY(k);
    let vz = pos.getZ(k);
    const n1 = noise2D(vx * 1.9 + seed * 3.7, vz * 1.9 - seed * 2.3);
    const n2 = noise2D(vy * 2.8 + seed, (vx + vz) * 2.1);
    const crag = 0.84 + n1 * 0.2 + n2 * 0.12;
    vx *= rx * crag;
    vz *= rz * crag;
    // Slight natural weathered flattish ledge top so tires crawl cleanly over rock-step boulders!
    if (flatTop && vy > 0.35) {
      vy = 0.35 + (vy - 0.35) * 0.45;
    }
    vy *= ry * (0.9 + n2 * 0.12);
    pos.setXYZ(k, vx, vy, vz);
  }
  geo.computeVertexNormals();
  return geo;
}

/**
 * Builds all 5 signature physical articulated obstacles + Diegetic Service Arch!
 */
function buildPhysicalObstacles(
  root: THREE.Group,
  circuit: ProvingGroundCircuit,
  timberMat: THREE.MeshStandardMaterial,
  steelMat: THREE.MeshStandardMaterial,
  rockMat: THREE.MeshStandardMaterial,
  sandstoneLightMat: THREE.MeshStandardMaterial,
  banners: GantryBannerEntry[],
): THREE.Group {
  const rng = seededRand(8842);

  // 1. Natural Weathered Red-Sandstone Rock-Step Boulder Staircase (ZERO chocolate-bar boxes!)
  for (let i = 0; i < circuit.rockSteps.length; i++) {
    const r = circuit.rockSteps[i]!;
    const baseH = circuit.sampleBaseGroundHeight(r.x, r.z).height;
    const matChoice = i % 2 === 0 ? rockMat : sandstoneLightMat;

    // Main weathered sandstone monolith matching exact physics step height & bevel footprint
    const mainGeo = createWeatheredSandstoneGeometry(
      r.halfX * 1.28,
      r.height * 1.15 + 0.45,
      r.halfZ * 1.28,
      i + 1.5,
      true,
    );
    const monolith = new THREE.Mesh(mainGeo, matChoice);
    monolith.position.set(r.x, baseH + r.height * 0.32 - 0.12, r.z);
    monolith.rotation.set((rng() - 0.5) * 0.08, r.yaw + (rng() - 0.5) * 0.4, (rng() - 0.5) * 0.08);
    monolith.castShadow = true;
    monolith.receiveShadow = true;
    root.add(monolith);

    // Clustered weathered talus & scree shoulder stones blending rock step naturally into the red canyon dirt!
    for (let s = 0; s < 3; s++) {
      const ang = (s / 3) * Math.PI * 2 + i * 1.3;
      const ox = Math.cos(ang) * r.halfX * 0.85;
      const oz = Math.sin(ang) * r.halfZ * 0.85;
      const subGeo = createWeatheredSandstoneGeometry(
        0.75 + rng() * 0.65,
        0.42 + rng() * 0.35,
        0.7 + rng() * 0.6,
        i * 7 + s,
        false,
      );
      const sub = new THREE.Mesh(subGeo, s === 0 ? sandstoneLightMat : rockMat);
      const sh = circuit.sampleBaseGroundHeight(r.x + ox, r.z + oz).height;
      sub.position.set(r.x + ox, sh + r.height * 0.15 - 0.14, r.z + oz);
      sub.rotation.set(0, rng() * Math.PI * 2, 0);
      sub.castShadow = true;
      sub.receiveShadow = true;
      root.add(sub);
    }
  }

  // 2. Corduroy Log Ravine Crossing (14 weathered timber logs + steel anchor stakes!)
  const logBaseGeo = new THREE.CylinderGeometry(1, 1, 1, 14);
  logBaseGeo.rotateZ(Math.PI / 2);
  const stakeGeo = new THREE.CylinderGeometry(0.11, 0.12, 1.1, 8);
  for (const log of circuit.corduroyLogs) {
    const baseH = circuit.sampleBaseGroundHeight(log.x, log.z).height;
    const logMesh = new THREE.Mesh(logBaseGeo, timberMat);
    logMesh.scale.set(log.length, log.radius, log.radius);
    logMesh.position.set(log.x, baseH + log.yOffset, log.z);
    logMesh.rotation.y = log.yaw;
    logMesh.castShadow = true;
    logMesh.receiveShadow = true;
    root.add(logMesh);

    const c = Math.cos(log.yaw);
    const s = Math.sin(log.yaw);
    for (const side of [-1, 1]) {
      const stake = new THREE.Mesh(stakeGeo, steelMat);
      stake.position.set(log.x + c * side * (log.length * 0.48), baseH + 0.25, log.z - s * side * (log.length * 0.48));
      stake.castShadow = true;
      root.add(stake);
    }
  }

  // 3. Dynamic Tilting Seesaw Plank Bridge
  const sw = circuit.seesaw;
  const seesawBaseGroup = new THREE.Group();
  seesawBaseGroup.position.set(sw.pivotX, sw.pivotY, sw.pivotZ);
  seesawBaseGroup.rotation.y = sw.yaw;
  root.add(seesawBaseGroup);

  const pierMat = new THREE.MeshStandardMaterial({ color: 0x6f685f, roughness: 0.92, metalness: 0.06 });
  const pier = new THREE.Mesh(new THREE.BoxGeometry(sw.halfWidth * 1.9, 5.4, 2.2), pierMat);
  pier.position.set(0, -3.15, 0);
  pier.castShadow = true;
  pier.receiveShadow = true;
  seesawBaseGroup.add(pier);

  const axleDrum = new THREE.Mesh(new THREE.CylinderGeometry(0.46, 0.46, sw.halfWidth * 2.15, 16), steelMat);
  axleDrum.rotation.z = Math.PI / 2;
  axleDrum.position.set(0, -0.35, 0);
  axleDrum.castShadow = true;
  seesawBaseGroup.add(axleDrum);

  for (const endSign of [-1, 1]) {
    const abut = new THREE.Mesh(new THREE.BoxGeometry(sw.halfWidth * 2.2, 4.6, 2.6), pierMat);
    abut.position.set(0, -2.55, endSign * (sw.halfLen + 1.2));
    abut.receiveShadow = true;
    seesawBaseGroup.add(abut);
  }

  const seesawPivot = new THREE.Group();
  seesawBaseGroup.add(seesawPivot);

  for (const gx of [-sw.halfWidth * 0.68, sw.halfWidth * 0.68]) {
    const girder = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.62, sw.halfLen * 2), steelMat);
    girder.position.set(gx, -0.34, 0);
    girder.castShadow = true;
    seesawPivot.add(girder);
  }

  const plankCount = 28;
  const plankLen = (sw.halfLen * 2) / plankCount;
  const plankGeo = new THREE.BoxGeometry(sw.halfWidth * 1.98, sw.deckThickness, plankLen * 0.88);
  for (let p = 0; p < plankCount; p++) {
    const zPos = -sw.halfLen + (p + 0.5) * plankLen;
    const plank = new THREE.Mesh(plankGeo, timberMat);
    plank.position.set(0, 0, zPos);
    plank.castShadow = true;
    plank.receiveShadow = true;
    seesawPivot.add(plank);
  }

  const curbMat = new THREE.MeshStandardMaterial({ color: 0xd99226, roughness: 0.58, metalness: 0.35 });
  for (const sx of [-sw.halfWidth + 0.2, sw.halfWidth - 0.2]) {
    const curb = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.34, sw.halfLen * 1.96), curbMat);
    curb.position.set(sx, 0.28, 0);
    curb.castShadow = true;
    seesawPivot.add(curb);
  }

  // 4. Red-Rock Mega Jump Canyon Ramp
  const mj = circuit.megaJump;
  const jumpGroup = new THREE.Group();
  jumpGroup.position.set(mj.x, 0, mj.z);
  jumpGroup.rotation.y = mj.yaw;
  root.add(jumpGroup);

  const rampSteps = 14;
  const halfL = mj.length * 0.5;
  const segLen = mj.length / rampSteps;
  for (let i = 0; i < rampSteps; i++) {
    const u0 = i / rampSteps;
    const u1 = (i + 1) / rampSteps;
    const uMid = (u0 + u1) * 0.5;
    const p0 = u0 * u0 * (0.42 + 0.58 * u0);
    const p1 = u1 * u1 * (0.42 + 0.58 * u1);
    const pMid = uMid * uMid * (0.42 + 0.58 * uMid);
    const y0 = mj.baseHeight + (mj.lipHeight - mj.baseHeight) * p0;
    const y1 = mj.baseHeight + (mj.lipHeight - mj.baseHeight) * p1;
    const yMid = mj.baseHeight + (mj.lipHeight - mj.baseHeight) * pMid;
    const slopeAng = Math.atan2(y1 - y0, segLen);
    const zMid = -halfL + uMid * mj.length;

    const deck = new THREE.Mesh(new THREE.BoxGeometry(mj.halfWidth * 1.92, 0.34, segLen * 1.08), timberMat);
    deck.position.set(0, yMid - 0.17, zMid);
    deck.rotation.x = -slopeAng;
    deck.castShadow = true;
    deck.receiveShadow = true;
    jumpGroup.add(deck);

    const supportH = Math.max(0.5, yMid - (mj.baseHeight - 2.2));
    const bank = new THREE.Mesh(new THREE.BoxGeometry(mj.halfWidth * 2.15, supportH, segLen * 1.04), sandstoneLightMat);
    bank.position.set(0, yMid - 0.25 - supportH * 0.5, zMid);
    bank.castShadow = true;
    bank.receiveShadow = true;
    jumpGroup.add(bank);
  }

  const lipBeam = new THREE.Mesh(new THREE.BoxGeometry(mj.halfWidth * 2.02, 0.28, 0.45), curbMat);
  lipBeam.position.set(0, mj.lipHeight - 0.14, halfL - 0.15);
  jumpGroup.add(lipBeam);
  for (const sx of [-mj.halfWidth - 0.4, mj.halfWidth + 0.4]) {
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.14, 4.4, 8), steelMat);
    pole.position.set(sx, mj.lipHeight + 1.8, halfL - 0.3);
    pole.castShadow = true;
    jumpGroup.add(pole);
  }

  // 5. Diegetic Steel-Truss Service Arch
  const sp = circuit.servicePad;
  const svcGroup = new THREE.Group();
  svcGroup.position.set(sp.x, sp.baseY, sp.z);
  svcGroup.rotation.y = sp.yaw;
  root.add(svcGroup);

  const padTex = createServicePadTexture();
  const padMesh = new THREE.Mesh(
    new THREE.BoxGeometry(sp.halfWidth * 2, 0.18, sp.halfLength * 2),
    new THREE.MeshStandardMaterial({ map: padTex, roughness: 0.84, metalness: 0.08 }),
  );
  padMesh.position.y = 0.01;
  padMesh.receiveShadow = true;
  svcGroup.add(padMesh);

  buildSteelTrussGantry(svcGroup, sp.halfWidth * 2 + 1.4, 7.2, steelMat, "#f0a932", 0, banners);
  const floodMat = new THREE.MeshStandardMaterial({
    color: 0xffe4a8,
    emissive: 0xffa62b,
    emissiveIntensity: 2.2,
    roughness: 0.2,
  });
  for (const lx of [-3.6, -1.2, 1.2, 3.6]) {
    const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.2, 0.42), floodMat);
    lamp.position.set(lx, 6.72, 0);
    svcGroup.add(lamp);
  }
  const warmLight = new THREE.PointLight(0xffb44c, 18, 22, 1.6);
  warmLight.position.set(0, 6.2, 0);
  svcGroup.add(warmLight);

  return seesawPivot;
}

function buildSteelTrussGantry(
  parent: THREE.Group,
  spanWidth: number,
  height: number,
  steelMat: THREE.MeshStandardMaterial,
  accentHex: string,
  cpNumber: number,
  banners: GantryBannerEntry[],
  pennantsOut?: THREE.Mesh[],
): void {
  const halfSpan = spanWidth * 0.5;
  const postGeo = new THREE.BoxGeometry(0.22, height, 0.22);
  const braceGeo = new THREE.BoxGeometry(0.11, 1.55, 0.11);

  for (const side of [-1, 1]) {
    const tx = side * halfSpan;
    for (const dx of [-0.45, 0.45]) {
      for (const dz of [-0.45, 0.45]) {
        const leg = new THREE.Mesh(postGeo, steelMat);
        leg.position.set(tx + dx, height * 0.5, dz);
        leg.castShadow = true;
        parent.add(leg);
      }
    }
    const plinth = new THREE.Mesh(
      new THREE.BoxGeometry(1.5, 2.2, 1.5),
      new THREE.MeshStandardMaterial({ color: 0x676058, roughness: 0.92 }),
    );
    plinth.position.set(tx, -0.25, 0);
    plinth.receiveShadow = true;
    parent.add(plinth);

    for (let lv = 0; lv < 4; lv++) {
      const y = 1.2 + lv * 1.45;
      const brace = new THREE.Mesh(braceGeo, steelMat);
      brace.position.set(tx, y, 0.45);
      brace.rotation.z = lv % 2 === 0 ? 0.58 : -0.58;
      parent.add(brace);
    }
  }

  for (const by of [height - 0.15, height + 0.95]) {
    for (const bz of [-0.42, 0.42]) {
      const chord = new THREE.Mesh(new THREE.BoxGeometry(spanWidth + 1.2, 0.2, 0.2), steelMat);
      chord.position.set(0, by, bz);
      chord.castShadow = true;
      parent.add(chord);
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 192;
  drawGantryBanner(canvas, cpNumber === 0 ? "SERVICE ARCH" : `CP 0${cpNumber}`, "APEX SUSPENSION", accentHex);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  banners.push({ cpNumber, canvas, texture });

  const signW = Math.min(spanWidth - 1.4, 15.5);
  const signGeo = new THREE.PlaneGeometry(signW, 2.05);
  const signMat = new THREE.MeshStandardMaterial({ map: texture, roughness: 0.62, metalness: 0.12 });
  const signFront = new THREE.Mesh(signGeo, signMat);
  signFront.position.set(0, height + 0.38, -0.48);
  signFront.rotation.y = Math.PI;
  parent.add(signFront);

  const signBack = new THREE.Mesh(signGeo, signMat);
  signBack.position.set(0, height + 0.38, 0.48);
  parent.add(signBack);

  if (pennantsOut) {
    const pennantMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(accentHex),
      roughness: 0.72,
      side: THREE.DoubleSide,
    });
    const penGeo = new THREE.PlaneGeometry(0.95, 1.35, 3, 2);
    penGeo.translate(0.48, 0, 0);
    for (let i = -2; i <= 2; i++) {
      if (i === 0) continue;
      const pen = new THREE.Mesh(penGeo, pennantMat);
      pen.position.set(i * (spanWidth * 0.2), height + 1.58, 0);
      pen.rotation.y = Math.PI * 0.5;
      parent.add(pen);
      pennantsOut.push(pen);
    }
  }
}

/**
 * Builds an irregular multi-frond notched Ponderosa pine needle bough whorl (ZERO smooth Roblox cones!).
 */
function createStarFrondPineBough(outerRad: number, height: number, yCenter: number, fronds: number, seed: number): THREE.BufferGeometry {
  const geo = new THREE.ConeGeometry(outerRad, height, fronds * 2, 3);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let k = 0; k < pos.count; k++) {
    const vx = pos.getX(k);
    const vy = pos.getY(k);
    const vz = pos.getZ(k);
    const r = Math.hypot(vx, vz);
    if (r > 0.05) {
      const ang = Math.atan2(vz, vx);
      // Deep star-like branch frond notches & natural upward/drooping needle tip variation!
      const notch = 0.54 + 0.46 * Math.abs(Math.cos(ang * fronds * 0.5 + seed));
      const asym = 0.86 + 0.26 * Math.sin(ang * 2.0 + seed * 3.1);
      const scaleR = notch * asym;
      const droop = (1 - notch) * 0.32 - (vy < 0 ? 0.24 * notch : 0);
      pos.setXYZ(k, vx * scaleR, vy + droop, vz * scaleR);
    }
  }
  geo.computeVertexNormals();
  geo.translate(0, yCenter, 0);
  return geo;
}

/**
 * Builds realistic multi-branch desert sagebrush cluster geometry (splayed woody twigs + organic dry tufts,
 * ZERO smooth mint-green pyramids!).
 */
function createDesertSagebrushGeometry(): { twigs: THREE.BufferGeometry; foliage: THREE.BufferGeometry } {
  // Merge 6 splayed gnarled shrub branches & irregular foliage clusters manually
  const twigPositions: number[] = [];
  const twigNormals: number[] = [];
  const folPositions: number[] = [];
  const folNormals: number[] = [];

  const appendGeo = (src: THREE.BufferGeometry, mat4: THREE.Matrix4, posOut: number[], normOut: number[]) => {
    const nonIdx = src.index ? src.toNonIndexed() : src;
    const p = nonIdx.attributes.position as THREE.BufferAttribute;
    const n = nonIdx.attributes.normal as THREE.BufferAttribute;
    const v = new THREE.Vector3();
    const nm = new THREE.Matrix3().getNormalMatrix(mat4);
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i).applyMatrix4(mat4);
      posOut.push(v.x, v.y, v.z);
      v.fromBufferAttribute(n, i).applyMatrix3(nm).normalize();
      normOut.push(v.x, v.y, v.z);
    }
  };

  const baseTwig = new THREE.CylinderGeometry(0.025, 0.055, 0.72, 5);
  baseTwig.translate(0, 0.36, 0);
  const baseTuft = new THREE.IcosahedronGeometry(0.32, 1);
  // Roughen tuft silhouette
  const tp = baseTuft.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < tp.count; i++) {
    const x = tp.getX(i), y = tp.getY(i), z = tp.getZ(i);
    const n = 0.75 + 0.42 * noise2D(x * 5 + 2, z * 5 - 1);
    tp.setXYZ(i, x * n * 1.25, y * n * 0.78, z * n * 1.2);
  }
  baseTuft.computeVertexNormals();

  const obj = new THREE.Object3D();
  for (let b = 0; b < 6; b++) {
    const ang = (b / 6) * Math.PI * 2 + (b % 2) * 0.25;
    const tilt = 0.42 + (b % 3) * 0.16;
    obj.position.set(Math.cos(ang) * 0.12, -0.08, Math.sin(ang) * 0.12);
    obj.rotation.set(Math.sin(ang) * tilt, ang, -Math.cos(ang) * tilt);
    obj.scale.set(1, 0.8 + (b % 3) * 0.22, 1);
    obj.updateMatrix();
    appendGeo(baseTwig, obj.matrix, twigPositions, twigNormals);

    obj.position.set(Math.cos(ang) * (0.36 + (b % 2) * 0.18), 0.44 + (b % 3) * 0.12, Math.sin(ang) * (0.36 + (b % 2) * 0.18));
    obj.rotation.set(b * 0.7, ang, b * 0.4);
    obj.scale.setScalar(0.85 + (b % 3) * 0.24);
    obj.updateMatrix();
    appendGeo(baseTuft, obj.matrix, folPositions, folNormals);
  }

  const twigs = new THREE.BufferGeometry();
  twigs.setAttribute("position", new THREE.Float32BufferAttribute(twigPositions, 3));
  twigs.setAttribute("normal", new THREE.Float32BufferAttribute(twigNormals, 3));

  const foliage = new THREE.BufferGeometry();
  foliage.setAttribute("position", new THREE.Float32BufferAttribute(folPositions, 3));
  foliage.setAttribute("normal", new THREE.Float32BufferAttribute(folNormals, 3));

  return { twigs, foliage };
}

/**
 * Populates instanced weathered boulders, realistic multi-tier star-frond Ponderosa pines,
 * multi-branch desert sagebrush clusters, turn barriers, and authentic Dakar Bivouac Camp!
 */
function buildInstancedPropsAndCamp(
  root: THREE.Group,
  circuit: ProvingGroundCircuit,
  rockMat: THREE.MeshStandardMaterial,
  steelMat: THREE.MeshStandardMaterial,
  timberMat: THREE.MeshStandardMaterial,
): { foliageUniforms: { uTime: { value: number } } } {
  const rng = seededRand(50512);
  const dummy = new THREE.Object3D();

  const sampleSlope = (x: number, z: number): number => {
    const h0 = circuit.sampleBaseGroundHeight(x, z).height;
    const hx = circuit.sampleBaseGroundHeight(x + 1.8, z).height - h0;
    const hz = circuit.sampleBaseGroundHeight(x, z + 1.8).height - h0;
    return Math.hypot(hx, hz) / 1.8;
  };

  // 1. 340 Sculpted Weathered Sandstone & Granite Boulders
  const boulderGeo = createWeatheredSandstoneGeometry(1.15, 0.78, 1.05, 11.4, false);
  const boulderMatrices: THREE.Matrix4[] = [];
  const boulderColors: THREE.Color[] = [];
  const paletteRocks = [
    new THREE.Color(0xc27b50),
    new THREE.Color(0xa6623d),
    new THREE.Color(0x9a7356),
    new THREE.Color(0x887868),
  ];

  for (let i = 0; i < 820 && boulderMatrices.length < 340; i++) {
    const x = (rng() - 0.5) * 330;
    const z = (rng() - 0.5) * 330;
    if (Math.hypot(x, z) > 184) continue;
    const ground = circuit.sampleBaseGroundHeight(x, z);
    if (ground.trailMask > 0.34 || ground.riverMask > 0.52) continue;
    const slope = sampleSlope(x, z);
    if (slope > 0.48) continue;
    const scale = 0.85 + Math.pow(rng(), 1.85) * 3.8;
    dummy.position.set(x, ground.height - scale * (0.2 + slope * 0.45), z);
    dummy.rotation.set((rng() - 0.5) * 0.4, rng() * Math.PI * 2, (rng() - 0.5) * 0.4);
    dummy.scale.set(scale * (0.85 + rng() * 0.45), scale * (0.65 + rng() * 0.42), scale * (0.85 + rng() * 0.45));
    dummy.updateMatrix();
    boulderMatrices.push(dummy.matrix.clone());
    boulderColors.push(paletteRocks[Math.floor(rng() * paletteRocks.length)]!);
  }

  const boulderInst = new THREE.InstancedMesh(boulderGeo, rockMat, boulderMatrices.length);
  boulderInst.castShadow = true;
  boulderInst.receiveShadow = true;
  boulderMatrices.forEach((m, idx) => {
    boulderInst.setMatrixAt(idx, m);
    boulderInst.setColorAt(idx, boulderColors[idx]!);
  });
  boulderInst.instanceMatrix.needsUpdate = true;
  if (boulderInst.instanceColor) boulderInst.instanceColor.needsUpdate = true;
  root.add(boulderInst);

  // 2. 165 Realistic 5-Tier Star-Frond Ponderosa Pines (deeply notched silhouettes, multi-hue foliage!)
  const foliageUniforms = { uTime: { value: 0 } };
  const pineLeafMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.88,
    metalness: 0.02,
  });
  pineLeafMat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = foliageUniforms.uTime;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nuniform float uTime;")
      .replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        float sway = max(0.0, position.y) * 0.036;
        vec4 instW = instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
        transformed.x += sin(uTime * 1.85 + instW.x * 0.14 + instW.z * 0.11) * sway;
        transformed.z += cos(uTime * 1.45 + instW.z * 0.16) * sway * 0.7;`,
      );
  };
  const trunkMat = new THREE.MeshStandardMaterial({
    map: timberMat.map,
    bumpMap: timberMat.bumpMap,
    bumpScale: 0.06,
    color: 0x6b4b34,
    roughness: 0.95,
  });

  const pineMatrices: THREE.Matrix4[] = [];
  const pineColors: THREE.Color[] = [];
  // Natural ponderosa pine palette: deep emerald-pine, sunlit olive-pine, weathered warm-sage, dry autumn-tinted pine
  const pineShades = [
    new THREE.Color(0x2f4d2d),
    new THREE.Color(0x3f5e34),
    new THREE.Color(0x284329),
    new THREE.Color(0x526434),
    new THREE.Color(0x636735),
  ];

  for (let i = 0; i < 820 && pineMatrices.length < 165; i++) {
    const x = (rng() - 0.5) * 335;
    const z = (rng() - 0.5) * 335;
    if (Math.hypot(x, z) > 180) continue;
    const ground = circuit.sampleBaseGroundHeight(x, z);
    if (ground.trailMask > 0.18 || ground.riverMask > 0.35 || ground.height < 2.2) continue;
    if (sampleSlope(x, z) > 0.35) continue;
    const alpineWeight = z > -30 ? 0.88 : 0.44;
    if (rng() > alpineWeight) continue;

    const s = 0.9 + rng() * 1.25;
    dummy.position.set(x, ground.height - 0.35, z);
    dummy.rotation.set((rng() - 0.5) * 0.06, rng() * Math.PI * 2, (rng() - 0.5) * 0.06);
    dummy.scale.set(s, s * (0.94 + rng() * 0.34), s);
    dummy.updateMatrix();
    pineMatrices.push(dummy.matrix.clone());
    pineColors.push(pineShades[Math.floor(rng() * pineShades.length)]!);
  }

  const trunkGeo = new THREE.CylinderGeometry(0.14, 0.35, 5.2, 8);
  trunkGeo.translate(0, 1.3, 0);

  // 5 staggered deeply-notched star-frond bough tiers so EVERY pine reads like a real mountain evergreen!
  const tiers = [
    createStarFrondPineBough(2.35, 2.6, 3.0, 7, 0.4),
    createStarFrondPineBough(1.98, 2.4, 4.35, 7, 1.7),
    createStarFrondPineBough(1.58, 2.2, 5.55, 6, 3.1),
    createStarFrondPineBough(1.16, 1.95, 6.65, 6, 4.5),
    createStarFrondPineBough(0.68, 1.65, 7.6, 5, 5.9),
  ];

  const trunkInst = new THREE.InstancedMesh(trunkGeo, trunkMat, pineMatrices.length);
  trunkInst.castShadow = true;
  pineMatrices.forEach((m, idx) => trunkInst.setMatrixAt(idx, m));
  trunkInst.instanceMatrix.needsUpdate = true;
  root.add(trunkInst);

  for (const tGeo of tiers) {
    const inst = new THREE.InstancedMesh(tGeo, pineLeafMat, pineMatrices.length);
    inst.castShadow = true;
    inst.receiveShadow = true;
    pineMatrices.forEach((m, idx) => {
      inst.setMatrixAt(idx, m);
      inst.setColorAt(idx, pineColors[idx]!);
    });
    inst.instanceMatrix.needsUpdate = true;
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
    root.add(inst);
  }

  // 3. Multi-Branch Organic Desert Sagebrush Shrubs (ZERO mint-green pyramids!)
  const sage = createDesertSagebrushGeometry();
  const sageTwigMat = new THREE.MeshStandardMaterial({ color: 0x5c4530, roughness: 0.95 });
  const sageFolMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.94 });
  const sageShades = [new THREE.Color(0x636641), new THREE.Color(0x757046), new THREE.Color(0x525a39), new THREE.Color(0x7e6d47)];
  const sageMats: THREE.Matrix4[] = [];
  const sageCols: THREE.Color[] = [];

  for (let i = 0; i < 520 && sageMats.length < 135; i++) {
    const x = (rng() - 0.5) * 310;
    const z = (rng() - 0.5) * 310;
    const g = circuit.sampleBaseGroundHeight(x, z);
    if (g.trailMask > 0.34 || g.riverMask > 0.4 || g.height > 12.5 || sampleSlope(x, z) > 0.34) continue;
    const sc = 0.72 + rng() * 0.95;
    dummy.position.set(x, g.height - 0.1, z);
    dummy.rotation.set(0, rng() * Math.PI * 2, 0);
    dummy.scale.set(sc * (0.9 + rng() * 0.3), sc * (0.8 + rng() * 0.25), sc * (0.9 + rng() * 0.3));
    dummy.updateMatrix();
    sageMats.push(dummy.matrix.clone());
    sageCols.push(sageShades[Math.floor(rng() * sageShades.length)]!);
  }

  const sageTwigInst = new THREE.InstancedMesh(sage.twigs, sageTwigMat, sageMats.length);
  const sageFolInst = new THREE.InstancedMesh(sage.foliage, sageFolMat, sageMats.length);
  sageFolInst.castShadow = true;
  sageFolInst.receiveShadow = true;
  sageMats.forEach((m, idx) => {
    sageTwigInst.setMatrixAt(idx, m);
    sageFolInst.setMatrixAt(idx, m);
    sageFolInst.setColorAt(idx, sageCols[idx]!);
  });
  sageTwigInst.instanceMatrix.needsUpdate = true;
  sageFolInst.instanceMatrix.needsUpdate = true;
  if (sageFolInst.instanceColor) sageFolInst.instanceColor.needsUpdate = true;
  root.add(sageTwigInst, sageFolInst);

  // 4. Natural Turn Guides: Stacked Tire Barriers + Concrete Jersey Blocks + Trail Cairns
  const barrierTireGeo = new THREE.TorusGeometry(0.42, 0.19, 8, 14);
  barrierTireGeo.rotateX(Math.PI / 2);
  const barrierTireMat = new THREE.MeshStandardMaterial({ color: 0x24262a, roughness: 0.9 });
  const jerseyGeo = new THREE.BoxGeometry(0.68, 0.85, 2.35);
  const jerseyMat = new THREE.MeshStandardMaterial({ color: 0xaba193, roughness: 0.88 });
  const cairnGeo = new THREE.CylinderGeometry(0.11, 0.14, 1.35, 8);
  const cairnMat = new THREE.MeshStandardMaterial({ color: 0x7b5c3e, roughness: 0.9 });
  const reflectorGeo = new THREE.BoxGeometry(0.18, 0.24, 0.18);
  const reflectorMat = new THREE.MeshStandardMaterial({ color: 0xe68b2e, emissive: 0xd96b14, emissiveIntensity: 0.55 });

  const tireBarriers: THREE.Matrix4[] = [];
  const jerseys: THREE.Matrix4[] = [];
  const cairns: THREE.Matrix4[] = [];
  const reflectors: THREE.Matrix4[] = [];

  for (let i = 0; i < circuit.samples.length; i += 6) {
    const sp = circuit.samples[i]!;
    const prev = circuit.samples[(i - 4 + circuit.samples.length) % circuit.samples.length]!;
    const next = circuit.samples[(i + 4) % circuit.samples.length]!;
    const cross = (sp.tx - prev.tx) * (next.tz - sp.tz) - (sp.tz - prev.tz) * (next.tx - sp.tx);
    const turnStrength = Math.abs(cross);

    if (Math.hypot(sp.x - circuit.seesaw.pivotX, sp.z - circuit.seesaw.pivotZ) < 18) continue;
    if (Math.hypot((sp.x - circuit.riverFord.centerX) / 36, (sp.z - circuit.riverFord.centerZ) / 24) < 0.95) continue;

    if (turnStrength > 0.008) {
      const outerSide = cross > 0 ? -1 : 1;
      const offset = sp.halfWidth + 1.35;
      const bx = sp.x + sp.rx * outerSide * offset;
      const bz = sp.z + sp.rz * outerSide * offset;
      const by = circuit.sampleBaseGroundHeight(bx, bz).height;
      if (sampleSlope(bx, bz) > 0.36) continue;
      if (i % 12 === 0) {
        dummy.position.set(bx, by + 0.18, bz);
        dummy.rotation.set(0, sp.yaw, 0);
        dummy.scale.set(1, 1.25, 1);
        dummy.updateMatrix();
        jerseys.push(dummy.matrix.clone());
      } else {
        for (let stack = 0; stack < 2; stack++) {
          dummy.position.set(bx, by + 0.1 + stack * 0.34, bz);
          dummy.rotation.set(0, 0, 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          tireBarriers.push(dummy.matrix.clone());
        }
      }
    } else if (i % 18 === 0) {
      for (const side of [-1, 1]) {
        const px = sp.x + sp.rx * side * (sp.halfWidth + 1.15);
        const pz = sp.z + sp.rz * side * (sp.halfWidth + 1.15);
        const py = circuit.sampleBaseGroundHeight(px, pz).height;
        dummy.position.set(px, py + 0.6, pz);
        dummy.rotation.set(0, sp.yaw, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        cairns.push(dummy.matrix.clone());

        dummy.position.set(px, py + 1.15, pz);
        dummy.updateMatrix();
        reflectors.push(dummy.matrix.clone());
      }
    }
  }

  const addInst = (geo: THREE.BufferGeometry, mat: THREE.Material, mats: THREE.Matrix4[], shadow = true) => {
    if (mats.length === 0) return;
    const inst = new THREE.InstancedMesh(geo, mat, mats.length);
    inst.castShadow = shadow;
    inst.receiveShadow = true;
    mats.forEach((m, idx) => inst.setMatrixAt(idx, m));
    inst.instanceMatrix.needsUpdate = true;
    root.add(inst);
  };
  addInst(barrierTireGeo, barrierTireMat, tireBarriers);
  addInst(jerseyGeo, jerseyMat, jerseys);
  addInst(cairnGeo, cairnMat, cairns);
  addInst(reflectorGeo, reflectorMat, reflectors, false);

  // 5. Authentic Dakar Expedition Bivouac Camp seated on flattened level terrace (-133, -84, y=5.12m)!
  const campX = -133;
  const campZ = -84;
  const campYaw = 0.14;
  const cosC = Math.cos(campYaw);
  const sinC = Math.sin(campYaw);
  const campWorldGround = (lx: number, lz: number): { wx: number; wz: number; gy: number } => {
    const wx = campX + lx * cosC + lz * sinC;
    const wz = campZ - lx * sinC + lz * cosC;
    return { wx, wz, gy: circuit.sampleBaseGroundHeight(wx, wz).height };
  };

  const canopyTex = createCanvasTentTexture();
  const canopyMat = new THREE.MeshStandardMaterial({
    map: canopyTex,
    roughness: 0.92,
    metalness: 0.02,
    side: THREE.DoubleSide,
  });

  // Compute roof elevation from highest corner so awning clears hillside & every stanchion buries -0.55m underground!
  const cornerLocal: Array<[number, number]> = [
    [-2.9, -2.2],
    [2.9, -2.2],
    [-2.9, 2.2],
    [2.9, 2.2],
  ];
  const cornerPts = cornerLocal.map(([lx, lz]) => campWorldGround(lx, lz));
  const roofY = Math.max(...cornerPts.map((p) => p.gy)) + 2.95;

  for (const pt of cornerPts) {
    const baseBottom = pt.gy - 0.55;
    const poleH = Math.max(2.2, roofY - baseBottom);
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.095, poleH, 8), steelMat);
    pole.position.set(pt.wx, baseBottom + poleH * 0.5, pt.wz);
    pole.castShadow = true;
    root.add(pole);
  }

  // Canopy roof & flush valance mounted as one rigid roof assembly at roofY!
  const canopyRoofGroup = new THREE.Group();
  canopyRoofGroup.position.set(campX, roofY, campZ);
  canopyRoofGroup.rotation.y = campYaw;
  root.add(canopyRoofGroup);

  const awning = new THREE.Mesh(new THREE.BoxGeometry(6.4, 0.14, 5.0), canopyMat);
  awning.rotation.x = 0.08;
  awning.castShadow = true;
  awning.receiveShadow = true;
  canopyRoofGroup.add(awning);

  const valance = new THREE.Mesh(new THREE.BoxGeometry(6.4, 0.42, 0.08), canopyMat);
  valance.position.set(0, -0.36, -2.44);
  canopyRoofGroup.add(valance);

  // Stacked timber supply crates — each placed on its OWN exact world (wx, wz) terrain elevation!
  const crateSpecs: Array<[number, number, number, number]> = [
    [-1.4, -0.8, 0.96, 0],
    [-0.3, -0.9, 0.84, 0],
    [-1.2, -0.82, 0.72, 0.92], // stacked directly on top of crate 0!
    [1.6, 0.9, 0.88, 0],
  ];
  for (const [lx, lz, cs, stackY] of crateSpecs) {
    const g = campWorldGround(lx, lz);
    const crate = new THREE.Mesh(new THREE.BoxGeometry(cs, cs, cs), timberMat);
    crate.position.set(g.wx, g.gy + stackY + cs * 0.5 - 0.06, g.wz);
    crate.rotation.y = campYaw + (lx + lz) * 0.4;
    crate.castShadow = true;
    crate.receiveShadow = true;
    root.add(crate);
  }

  // Steel radio telemetry mast buried -0.6m into its exact ground point + fluttering Dakar rally flag!
  const mastG = campWorldGround(-4.1, 2.2);
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.13, 11.2, 8), steelMat);
  mast.position.set(mastG.wx, mastG.gy - 0.6 + 5.6, mastG.wz);
  mast.castShadow = true;
  root.add(mast);
  const campFlag = new THREE.Mesh(
    new THREE.PlaneGeometry(1.75, 0.85),
    new THREE.MeshStandardMaterial({ color: 0xd94524, roughness: 0.78, side: THREE.DoubleSide }),
  );
  campFlag.position.set(mastG.wx + 0.86, mastG.gy + 9.8, mastG.wz);
  root.add(campFlag);

  // Industrial fuel drums — EACH drum individually seated on its exact (wx, wz) terrain height (-0.05m embed)!
  const drumGeo = new THREE.CylinderGeometry(0.36, 0.36, 0.98, 12);
  const drumRed = new THREE.MeshStandardMaterial({ color: 0xc23e22, roughness: 0.55, metalness: 0.35 });
  const drumDark = new THREE.MeshStandardMaterial({ color: 0x353c44, roughness: 0.6, metalness: 0.4 });
  const drumSpecs: Array<[number, number, boolean]> = [
    [3.5, -1.6, true],
    [4.35, -1.45, true],
    [3.95, -2.35, false],
    [3.65, 1.45, false],
  ];
  for (const [lx, lz, isRed] of drumSpecs) {
    const g = campWorldGround(lx, lz);
    const drum = new THREE.Mesh(drumGeo, isRed ? drumRed : drumDark);
    drum.position.set(g.wx, g.gy + 0.44, g.wz);
    drum.castShadow = true;
    drum.receiveShadow = true;
    root.add(drum);
  }

  return { foliageUniforms };
}

export function buildProvingGroundScenery(
  circuit: ProvingGroundCircuit,
  initialStrings: ApexStrings,
): WorldSceneryHandles {
  const root = new THREE.Group();
  const sunDirection = new THREE.Vector3(-0.76, 0.34, 0.55).normalize();

  // 1. Sunlit Golden-Hour Sky Dome
  const sky = createGoldenHourSkyDome(sunDirection);
  root.add(sky.mesh);

  // High-frequency gravel/cracked-clay textures for terrain & sunlit Moab boulders!
  const terrainRockTex = createCanyonRockTexture(false);
  const boulderRockTex = createCanyonRockTexture(true);

  // 2. High-Detail Sculpted Canyon-to-Alpine Terrain
  const terrainMesh = createSculptedTerrainMesh(circuit, terrainRockTex.bumpMap);
  root.add(terrainMesh);

  // 3. Distant Sculpted Stratified Red-Rock Mesas & Alpine Ridges
  createDistantMesaAmphitheater(root);

  // 4. Depth-Graded Crystal Turquoise River Ford
  const river = createTurquoiseRiverSurface(circuit, sunDirection);
  root.add(river.mesh);

  const timberTex = createTimberTexture();
  const timberMat = new THREE.MeshStandardMaterial({
    map: timberTex.map,
    bumpMap: timberTex.bumpMap,
    bumpScale: 0.04,
    roughness: 0.85,
    metalness: 0.06,
  });
  const steelMat = new THREE.MeshStandardMaterial({
    color: 0x30363e,
    roughness: 0.5,
    metalness: 0.74,
  });
  const rockMat = new THREE.MeshStandardMaterial({
    map: boulderRockTex.map,
    bumpMap: boulderRockTex.bumpMap,
    bumpScale: 0.1,
    color: 0xd09068,
    roughness: 0.88,
    metalness: 0.04,
  });
  const sandstoneLightMat = new THREE.MeshStandardMaterial({
    map: boulderRockTex.map,
    bumpMap: boulderRockTex.bumpMap,
    bumpScale: 0.09,
    color: 0xdfa476,
    roughness: 0.86,
    metalness: 0.03,
  });

  // 5. All 5 Signature Physical Obstacles + Service Arch
  const banners: GantryBannerEntry[] = [];
  const seesawPivot = buildPhysicalObstacles(root, circuit, timberMat, steelMat, rockMat, sandstoneLightMat, banners);

  // 6. 8 Weathered Steel-Truss Rally Checkpoint Gantries
  const pennants: THREE.Mesh[] = [];
  const cpBeacons: THREE.Mesh[] = [];
  for (let i = 0; i < circuit.checkpoints.length; i++) {
    const cp = circuit.checkpoints[i]!;
    const cpGroup = new THREE.Group();
    const gy = circuit.sampleBaseGroundHeight(cp.x, cp.z).height;
    cpGroup.position.set(cp.x, gy - 0.15, cp.z);
    cpGroup.rotation.y = cp.yaw;
    root.add(cpGroup);

    const cpNum = i + 1;
    const accent = cpNum === 8 ? "#ffd000" : "#e86428";
    buildSteelTrussGantry(cpGroup, cp.halfWidth * 1.65, 7.6, steelMat, accent, cpNum, banners, pennants);

    const lamp = new THREE.Mesh(
      new THREE.BoxGeometry(6.8, 0.24, 0.34),
      new THREE.MeshStandardMaterial({
        color: 0xffd152,
        emissive: 0xffa61a,
        emissiveIntensity: i === 0 ? 2.6 : 0.35,
      }),
    );
    lamp.position.set(0, 7.12, 0);
    cpGroup.add(lamp);
    cpBeacons.push(lamp);
  }

  // 7. Instanced Boulders, 5-Tier Star-Frond Pines, Multi-Branch Sagebrush & Dakar Bivouac Camp!
  const { foliageUniforms } = buildInstancedPropsAndCamp(root, circuit, rockMat, steelMat, timberMat);

  const updateLocale = (strings: ApexStrings): void => {
    for (const b of banners) {
      if (b.cpNumber === 0) {
        drawGantryBanner(b.canvas, strings.serviceGantryText, strings.serviceGantrySub, "#f0a932");
      } else if (b.cpNumber === 8) {
        drawGantryBanner(b.canvas, strings.startGantryTitle, strings.startGantrySub, "#ffd000");
      } else {
        const cpDef = circuit.checkpoints[b.cpNumber - 1];
        const secName = cpDef ? (strings.sectorNames[cpDef.sectorKey] ?? strings.gantryLabel(b.cpNumber)) : strings.gantryLabel(b.cpNumber);
        drawGantryBanner(b.canvas, strings.gantryLabel(b.cpNumber), secName, "#e86428");
      }
      b.texture.needsUpdate = true;
    }
  };
  updateLocale(initialStrings);

  return {
    root,
    seesawPivot,
    sunDirection,
    update(timeSec: number, seesawAngle: number, cameraPos: THREE.Vector3) {
      sky.uniforms.uTime.value = timeSec;
      sky.mesh.position.copy(cameraPos);
      river.uniforms.uTime.value = timeSec;
      foliageUniforms.uTime.value = timeSec;

      seesawPivot.rotation.x = seesawAngle;

      for (let i = 0; i < pennants.length; i++) {
        const p = pennants[i]!;
        p.rotation.y = Math.PI * 0.5 + Math.sin(timeSec * 5.2 + i * 1.1) * 0.24;
        p.rotation.z = Math.cos(timeSec * 4.3 + i * 0.7) * 0.1;
      }
    },
    updateLocale,
    setActiveCheckpoint(cpIndex: number) {
      for (let i = 0; i < cpBeacons.length; i++) {
        const mat = cpBeacons[i]!.material as THREE.MeshStandardMaterial;
        mat.emissiveIntensity = i === cpIndex ? 3.0 : 0.28;
      }
    },
  };
}
