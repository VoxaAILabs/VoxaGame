import * as THREE from "three";
import { PI, TAU } from "./builder.ts";
import type { PierDef, ThermalDef } from "../types.ts";

export interface VolumetricShaftDef {
  x: number;
  y: number;
  z: number;
  width: number;
  length: number;
  yaw: number;
}

export interface ChimneyEmitterDef {
  x: number;
  y: number;
  z: number;
  scale: number;
  driftX: number;
  driftZ: number;
}

export interface WaterfallDef {
  x: number;
  y: number;
  z: number;
  width: number;
  height: number;
  yaw: number;
}

function createSoftGlowTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const g = c.getContext("2d")!;
  const grad = g.createRadialGradient(64, 64, 2, 64, 64, 62);
  grad.addColorStop(0.0, "rgba(255,255,255,1.0)");
  grad.addColorStop(0.22, "rgba(255,244,210,0.88)");
  grad.addColorStop(0.55, "rgba(255,204,116,0.34)");
  grad.addColorStop(1.0, "rgba(255,160,64,0.0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

function createWatercolorPuffTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const g = c.getContext("2d")!;
  let s = 9182;
  const r = () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  g.clearRect(0, 0, 128, 128);
  // Soft layered gouache cloud lobes (no harsh edges!)
  const lobes: ReadonlyArray<readonly [number, number, number, number]> = [
    [64, 64, 44, 0.52],
    [46, 60, 32, 0.42],
    [82, 62, 30, 0.42],
    [62, 46, 30, 0.45],
    [66, 78, 28, 0.34],
  ];
  for (const [cx, cy, rad, alpha] of lobes) {
    const grad = g.createRadialGradient(cx, cy - rad * 0.15, rad * 0.1, cx, cy, rad);
    grad.addColorStop(0, `rgba(255,250,238,${alpha})`);
    grad.addColorStop(0.6, `rgba(252,232,208,${alpha * 0.65})`);
    grad.addColorStop(1, "rgba(240,210,192,0)");
    g.fillStyle = grad;
    g.beginPath();
    g.arc(cx, cy, rad, 0, TAU);
    g.fill();
  }
  for (let i = 0; i < 16; i++) {
    const x = 32 + r() * 64;
    const y = 32 + r() * 64;
    const rad = 8 + r() * 14;
    const grad = g.createRadialGradient(x, y, 1, x, y, rad);
    grad.addColorStop(0, "rgba(255,252,244,0.16)");
    grad.addColorStop(1, "rgba(255,244,225,0)");
    g.fillStyle = grad;
    g.beginPath();
    g.arc(x, y, rad, 0, TAU);
    g.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

function createWaterfallCurtainTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 512;
  const g = c.getContext("2d")!;
  let s = 4471;
  const r = () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  g.clearRect(0, 0, 256, 512);
  // Soft translucent turquoise water veil base
  const base = g.createLinearGradient(0, 0, 256, 0);
  base.addColorStop(0, "rgba(110,204,206,0.0)");
  base.addColorStop(0.18, "rgba(104,198,202,0.52)");
  base.addColorStop(0.5, "rgba(154,232,228,0.68)");
  base.addColorStop(0.82, "rgba(104,198,202,0.52)");
  base.addColorStop(1, "rgba(110,204,206,0.0)");
  g.fillStyle = base;
  g.fillRect(0, 0, 256, 512);

  // Delicate vertical falling foam ribbons & sunlit water threads
  for (let i = 0; i < 64; i++) {
    const x = 18 + r() * 220;
    const y = r() * 512;
    const w = 1.5 + r() * 5.5;
    const h = 38 + r() * 140;
    const a = 0.25 + r() * 0.55;
    const grad = g.createLinearGradient(x, y, x, y + h);
    grad.addColorStop(0, "rgba(255,253,245,0)");
    grad.addColorStop(0.35, `rgba(255,253,245,${a})`);
    grad.addColorStop(0.7, `rgba(232,250,248,${a * 0.7})`);
    grad.addColorStop(1, "rgba(255,253,245,0)");
    g.fillStyle = grad;
    g.fillRect(x, y, w, h);
    if (y + h > 512) {
      g.fillRect(x, y - 512, w, h);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.needsUpdate = true;
  return tex;
}

const SOFT_DEPTH_GLSL = /* glsl */ `
uniform sampler2D sceneDepth;
uniform vec2 screenSize;
uniform vec2 camPlanes;

float sampleSceneLinearDepth(vec2 fragCoord) {
  vec2 uv = clamp(fragCoord / max(screenSize, vec2(1.0)), vec2(0.001), vec2(0.999));
  float z = texture(sceneDepth, uv).r;
  return camPlanes.x * camPlanes.y / (camPlanes.y - z * (camPlanes.y - camPlanes.x));
}

float softDepthFade(vec2 fragCoord, float fragLinearZ, float softRange) {
  float sceneZ = sampleSceneLinearDepth(fragCoord);
  if (sceneZ < fragLinearZ - 0.15) return 0.0;
  return smoothstep(0.0, softRange, sceneZ - fragLinearZ);
}
`;

function buildWorldHelixRibbon(radius: number, height: number, turns: number, ribbonWidth: number): THREE.BufferGeometry {
  const segs = 64;
  const positions = new Float32Array((segs + 1) * 2 * 3);
  const uvs = new Float32Array((segs + 1) * 2 * 2);
  const indices: number[] = [];
  for (let i = 0; i <= segs; i++) {
    const u = i / segs;
    const angle = u * TAU * turns;
    const r = radius * (0.66 + 0.34 * Math.sin(u * PI));
    const cx = Math.cos(angle) * r;
    const cy = u * height;
    const cz = Math.sin(angle) * r;
    const halfW = ribbonWidth * 0.5 * (0.6 + 0.55 * Math.sin(u * PI));
    const nx = Math.cos(angle) * halfW * 0.45;
    const nz = Math.sin(angle) * halfW * 0.45;
    const p0 = i * 6;
    positions[p0] = cx - nx;
    positions[p0 + 1] = cy - halfW;
    positions[p0 + 2] = cz - nz;
    positions[p0 + 3] = cx + nx;
    positions[p0 + 4] = cy + halfW;
    positions[p0 + 5] = cz + nz;
    uvs[i * 4] = u;
    uvs[i * 4 + 1] = 0;
    uvs[i * 4 + 2] = u;
    uvs[i * 4 + 3] = 1;
    if (i < segs) {
      const a = i * 2;
      indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  g.setIndex(indices);
  return g;
}

function createWaterfallCurveGeom(): THREE.BufferGeometry {
  const g = new THREE.PlaneGeometry(1, 1, 8, 22);
  const pos = g.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const fall = 0.5 - y; // 0 top -> 1 bottom
    const z = Math.sin(Math.min(1, fall * 1.15) * PI * 0.5) * 0.36 + fall * fall * 0.16;
    const spread = 1 + fall * 0.42;
    pos.setXYZ(i, x * spread, y, z);
  }
  g.computeVertexNormals();
  return g;
}

interface FireworkParticle {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  r: number;
  g: number;
  b: number;
  size: number;
  age: number;
  life: number;
}

interface SteamPuff {
  emitterIdx: number;
  phase: number;
  speed: number;
  wobble: number;
  baseScale: number;
}

interface RibbonSample {
  x: number;
  y: number;
  z: number;
  rx: number;
  ry: number;
  rz: number;
}

/**
 * Outline-Free Post-Composite Soft-Particle & Volumetric FX System.
 * Rendered AFTER `postScene` (so ZERO black ink outlines can EVER stamp onto fireworks,
 * waterfalls, steam puffs, thermals, contrails, or god-rays!), yet depth-tested softly
 * against `screenTarget.depthTexture` so everything occludes naturally behind landmarks!
 */
export class SkyportFxOverlay {
  public readonly scene = new THREE.Scene();

  private readonly sharedUniforms: {
    sceneDepth: THREE.IUniform<THREE.Texture>;
    screenSize: THREE.IUniform<THREE.Vector2>;
    camPlanes: THREE.IUniform<THREE.Vector2>;
    timer: THREE.IUniform<number>;
    sunMood: THREE.IUniform<number>;
  };

  private readonly shafts: THREE.Mesh[] = [];
  private readonly thermalGroups: THREE.Group[] = [];
  private readonly beaconBeam: THREE.Mesh;

  // Fireworks: 120 pinpoint warm-gold/vermilion/aqua soft-glow starburst sparks + 24 curved meteor trails
  private readonly maxSparks = 128;
  private readonly sparks: FireworkParticle[] = [];
  private readonly sparkPosBuf: Float32Array;
  private readonly sparkColBuf: Float32Array;
  private readonly sparkSizeBuf: Float32Array;
  private readonly sparkAlphaBuf: Float32Array;
  private readonly sparkGeom: THREE.BufferGeometry;
  private readonly fwRingMeshes: THREE.Mesh[] = [];
  private fwRingAge = 99;
  private readonly fwOrigin = new THREE.Vector3();

  // Watercolor chimney steam & waterfall plunge mist puffs (billboarded soft gouache puffs)
  private readonly puffEmitters: ChimneyEmitterDef[] = [];
  private readonly puffs: SteamPuff[] = [];
  private readonly puffPosBuf: Float32Array;
  private readonly puffSizeBuf: Float32Array;
  private readonly puffAlphaBuf: Float32Array;
  private readonly puffGeom: THREE.BufferGeometry;

  // Silky wingtip slipstream contrails (2 smooth tapered ribbons)
  private readonly trailLen = 28;
  private readonly leftTrail: RibbonSample[] = [];
  private readonly rightTrail: RibbonSample[] = [];
  private readonly leftRibbon: THREE.Mesh;
  private readonly rightRibbon: THREE.Mesh;
  private readonly contrailMat: THREE.ShaderMaterial;

  // Soft cloud-sea mist veil sprites drifting lazily over the lower clouds
  private readonly mistVeilPoints: THREE.Points;

  constructor(
    sceneDepth: THREE.Texture,
    screenSize: THREE.IUniform<THREE.Vector2>,
    camPlanes: THREE.IUniform<THREE.Vector2>,
    timerUniform: THREE.IUniform<number>,
    sunMoodUniform: THREE.IUniform<number>,
  ) {
    this.sharedUniforms = {
      sceneDepth: { value: sceneDepth },
      screenSize,
      camPlanes,
      timer: timerUniform,
      sunMood: sunMoodUniform,
    };

    const softGlowTex = createSoftGlowTexture();
    const puffTex = createWatercolorPuffTexture();
    const waterfallTex = createWaterfallCurtainTexture();

    // 1. Active Delivery Pier Beacon Column (translucent shimmering warm light beam)
    const beaconMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      uniforms: { ...this.sharedUniforms },
      vertexShader: /* glsl */ `
out vec2 vUv;
out vec3 vNormal;
out vec3 vViewDir;
out float vLinearZ;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec4 vp = viewMatrix * wp;
  vLinearZ = -vp.z;
  vNormal = normalize(mat3(modelMatrix) * normal);
  vViewDir = normalize(cameraPosition - wp.xyz);
  gl_Position = projectionMatrix * vp;
}
`,
      fragmentShader:
        SOFT_DEPTH_GLSL +
        /* glsl */ `
uniform float sunMood;
uniform float timer;
in vec2 vUv;
in vec3 vNormal;
in vec3 vViewDir;
in float vLinearZ;
out vec4 outColor;
void main() {
  float fade = softDepthFade(gl_FragCoord.xy, vLinearZ, 2.2);
  if (fade <= 0.001) discard;
  float fresnel = pow(abs(dot(normalize(vNormal), normalize(vViewDir))), 0.9);
  float heightFade = smoothstep(0.0, 0.08, vUv.y) * pow(1.0 - vUv.y, 1.55);
  float rings = 0.72 + 0.28 * sin(vUv.y * 26.0 - timer * 3.8);
  float alpha = fade * fresnel * heightFade * rings * mix(0.22, 0.34, sunMood);
  vec3 col = mix(vec3(1.0, 0.84, 0.44), vec3(1.0, 0.58, 0.24), 0.3 + sunMood * 0.35);
  outColor = vec4(col * alpha, alpha);
}
`,
    });
    const colGeom = new THREE.CylinderGeometry(0.95, 2.3, 46, 16, 1, true);
    colGeom.translate(0, 23, 0);
    this.beaconBeam = new THREE.Mesh(colGeom, beaconMat);
    this.scene.add(this.beaconBeam);

    // 2. Fireworks Soft-Glow Pinpoint Sparks & Starbursts (ZERO black outlines!)
    this.sparkPosBuf = new Float32Array(this.maxSparks * 3);
    this.sparkColBuf = new Float32Array(this.maxSparks * 3);
    this.sparkSizeBuf = new Float32Array(this.maxSparks);
    this.sparkAlphaBuf = new Float32Array(this.maxSparks);
    for (let i = 0; i < this.maxSparks; i++) {
      this.sparks.push({ x: 0, y: -999, z: 0, vx: 0, vy: 0, vz: 0, r: 1, g: 0.85, b: 0.4, size: 1, age: 99, life: 1 });
    }
    this.sparkGeom = new THREE.BufferGeometry();
    this.sparkGeom.setAttribute("position", new THREE.BufferAttribute(this.sparkPosBuf, 3));
    this.sparkGeom.setAttribute("aColor", new THREE.BufferAttribute(this.sparkColBuf, 3));
    this.sparkGeom.setAttribute("aSize", new THREE.BufferAttribute(this.sparkSizeBuf, 1));
    this.sparkGeom.setAttribute("aAlpha", new THREE.BufferAttribute(this.sparkAlphaBuf, 1));

    const sparkMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending,
      uniforms: { ...this.sharedUniforms, spriteMap: { value: softGlowTex } },
      vertexShader: /* glsl */ `
in vec3 aColor;
in float aSize;
in float aAlpha;
out vec3 vColor;
out float vAlpha;
out float vLinearZ;
uniform vec2 screenSize;
void main() {
  vColor = aColor;
  vAlpha = aAlpha;
  vec4 vp = viewMatrix * vec4(position, 1.0);
  vLinearZ = -vp.z;
  gl_Position = projectionMatrix * vp;
  gl_PointSize = clamp((aSize * screenSize.y) / max(1.5, vLinearZ), 3.0, 128.0);
}
`,
      fragmentShader:
        SOFT_DEPTH_GLSL +
        /* glsl */ `
uniform sampler2D spriteMap;
in vec3 vColor;
in float vAlpha;
in float vLinearZ;
out vec4 outColor;
void main() {
  if (vAlpha <= 0.002) discard;
  float depthMask = softDepthFade(gl_FragCoord.xy, vLinearZ, 1.4);
  if (depthMask <= 0.002) discard;
  vec4 tex = texture(spriteMap, gl_PointCoord);
  // Crisp bright star core + velvety warm optical halo (zero hard polygon edges!)
  vec2 p = gl_PointCoord - 0.5;
  float starCross = exp(-abs(p.x) * 26.0) * exp(-abs(p.y) * 5.0) + exp(-abs(p.y) * 26.0) * exp(-abs(p.x) * 5.0);
  float glow = tex.a + starCross * 0.45 * tex.a;
  float a = clamp(glow * vAlpha * depthMask, 0.0, 1.0);
  if (a <= 0.004) discard;
  vec3 col = mix(vColor, vec3(1.0, 0.98, 0.90), smoothstep(0.45, 0.98, tex.a));
  outColor = vec4(col * a * 1.95, a);
}
`,
    });
    const sparkPoints = new THREE.Points(this.sparkGeom, sparkMat);
    sparkPoints.frustumCulled = false;
    this.scene.add(sparkPoints);

    // 2b. Delicate Additive Expanding Golden Shockwave Halo Rings (outline-free!)
    const ringMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      uniforms: { ...this.sharedUniforms, uOpacity: { value: 0 }, uTint: { value: new THREE.Color(0xffd272) } },
      vertexShader: /* glsl */ `
out vec2 vUv;
out float vLinearZ;
void main() {
  vUv = uv;
  vec4 vp = viewMatrix * modelMatrix * vec4(position, 1.0);
  vLinearZ = -vp.z;
  gl_Position = projectionMatrix * vp;
}
`,
      fragmentShader:
        SOFT_DEPTH_GLSL +
        /* glsl */ `
uniform float uOpacity;
uniform vec3 uTint;
in vec2 vUv;
in float vLinearZ;
out vec4 outColor;
void main() {
  if (uOpacity <= 0.004) discard;
  float d = softDepthFade(gl_FragCoord.xy, vLinearZ, 1.8);
  float r = length(vUv - 0.5) * 2.0;
  float ring = exp(-pow((r - 0.82) * 9.5, 2.0));
  float alpha = ring * uOpacity * d;
  if (alpha <= 0.004) discard;
  outColor = vec4(uTint * alpha * 1.3, alpha);
}
`,
    });
    const ringPlane = new THREE.PlaneGeometry(2, 2);
    for (let i = 0; i < 2; i++) {
      const mat = ringMat.clone();
      mat.uniforms.uTint = { value: new THREE.Color(i === 0 ? 0xffd878 : 0xff7e48) };
      const mesh = new THREE.Mesh(ringPlane, mat);
      mesh.rotation.x = -PI * 0.5;
      mesh.visible = false;
      this.scene.add(mesh);
      this.fwRingMeshes.push(mesh);
    }

    // 3. Watercolor Chimney Steam & Waterfall Mist Puffs (soft alpha gouache puffs, ZERO outlines!)
    const maxPuffs = 96;
    this.puffPosBuf = new Float32Array(maxPuffs * 3);
    this.puffSizeBuf = new Float32Array(maxPuffs);
    this.puffAlphaBuf = new Float32Array(maxPuffs);
    this.puffGeom = new THREE.BufferGeometry();
    this.puffGeom.setAttribute("position", new THREE.BufferAttribute(this.puffPosBuf, 3));
    this.puffGeom.setAttribute("aSize", new THREE.BufferAttribute(this.puffSizeBuf, 1));
    this.puffGeom.setAttribute("aAlpha", new THREE.BufferAttribute(this.puffAlphaBuf, 1));

    const puffMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.NormalBlending,
      uniforms: { ...this.sharedUniforms, spriteMap: { value: puffTex } },
      vertexShader: /* glsl */ `
in float aSize;
in float aAlpha;
out float vAlpha;
out float vLinearZ;
uniform vec2 screenSize;
void main() {
  vAlpha = aAlpha;
  vec4 vp = viewMatrix * vec4(position, 1.0);
  vLinearZ = -vp.z;
  gl_Position = projectionMatrix * vp;
  gl_PointSize = clamp((aSize * screenSize.y) / max(2.0, vLinearZ), 4.0, 220.0);
}
`,
      fragmentShader:
        SOFT_DEPTH_GLSL +
        /* glsl */ `
uniform sampler2D spriteMap;
uniform float sunMood;
in float vAlpha;
in float vLinearZ;
out vec4 outColor;
void main() {
  if (vAlpha <= 0.004) discard;
  float depthMask = softDepthFade(gl_FragCoord.xy, vLinearZ, 2.8);
  if (depthMask <= 0.004) discard;
  vec4 tex = texture(spriteMap, gl_PointCoord);
  vec3 tint = mix(vec3(1.0, 0.96, 0.89), vec3(1.0, 0.74, 0.56), sunMood);
  float a = tex.a * vAlpha * depthMask;
  if (a <= 0.004) discard;
  outColor = vec4(tex.rgb * tint, a);
}
`,
    });
    const puffPoints = new THREE.Points(this.puffGeom, puffMat);
    puffPoints.frustumCulled = false;
    this.scene.add(puffPoints);

    // 4. Soft Translucent Cirrus/Mist Veils over the Cumulus Cloud Sea (melts hard cloud tops!)
    const veilCount = 44;
    const veilPos = new Float32Array(veilCount * 3);
    const veilSize = new Float32Array(veilCount);
    const veilAlpha = new Float32Array(veilCount);
    let vs = 31337;
    const vr = () => {
      vs = (Math.imul(1664525, vs) + 1013904223) >>> 0;
      return vs / 4294967296;
    };
    for (let i = 0; i < veilCount; i++) {
      const a = (i / veilCount) * TAU + vr() * 0.25;
      const dist = 35 + vr() * 175;
      veilPos[i * 3] = Math.cos(a) * dist;
      veilPos[i * 3 + 1] = -26 + vr() * 14;
      veilPos[i * 3 + 2] = Math.sin(a) * dist;
      veilSize[i] = 36 + vr() * 44;
      veilAlpha[i] = 0.24 + vr() * 0.16;
    }
    const veilGeom = new THREE.BufferGeometry();
    veilGeom.setAttribute("position", new THREE.BufferAttribute(veilPos, 3));
    veilGeom.setAttribute("aSize", new THREE.BufferAttribute(veilSize, 1));
    veilGeom.setAttribute("aAlpha", new THREE.BufferAttribute(veilAlpha, 1));
    this.mistVeilPoints = new THREE.Points(veilGeom, puffMat);
    this.mistVeilPoints.frustumCulled = false;
    this.scene.add(this.mistVeilPoints);

    // 5. Silky Flowing Wingtip Slipstream Contrail Ribbons (vibrant golden-ivory velocity streaks!)
    this.contrailMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
      blending: THREE.NormalBlending,
      uniforms: { ...this.sharedUniforms, boostMix: { value: 0 } },
      vertexShader: /* glsl */ `
out vec2 vUv;
out float vLinearZ;
void main() {
  vUv = uv;
  vec4 vp = viewMatrix * modelMatrix * vec4(position, 1.0);
  vLinearZ = -vp.z;
  gl_Position = projectionMatrix * vp;
}
`,
      fragmentShader:
        SOFT_DEPTH_GLSL +
        /* glsl */ `
uniform float boostMix;
uniform float timer;
in vec2 vUv;
in float vLinearZ;
out vec4 outColor;
void main() {
  float depthMask = softDepthFade(gl_FragCoord.xy, vLinearZ, 0.8);
  if (depthMask <= 0.004) discard;
  float crossSoft = sin(vUv.y * 3.14159265);
  float core = pow(crossSoft, 0.7);
  float tailFade = smoothstep(0.0, 0.05, vUv.x) * pow(1.0 - vUv.x, 1.35);
  float shimmer = 0.86 + 0.14 * sin(vUv.x * 28.0 - timer * 16.0);
  float alpha = core * tailFade * shimmer * depthMask * mix(0.62, 0.88, boostMix);
  vec3 col = mix(vec3(1.0, 0.97, 0.88), vec3(1.0, 0.82, 0.36), mix(0.28, 0.82, boostMix) * (1.0 - vUv.x * 0.4));
  outColor = vec4(col, alpha);
}
`,
    });

    const makeRibbon = (): THREE.Mesh => {
      const positions = new Float32Array(this.trailLen * 2 * 3);
      const uvs = new Float32Array(this.trailLen * 2 * 2);
      const indices: number[] = [];
      for (let i = 0; i < this.trailLen; i++) {
        const u = i / Math.max(1, this.trailLen - 1);
        uvs[i * 4] = u;
        uvs[i * 4 + 1] = 0;
        uvs[i * 4 + 2] = u;
        uvs[i * 4 + 3] = 1;
        if (i < this.trailLen - 1) {
          const a = i * 2;
          indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
        }
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      g.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
      g.setIndex(indices);
      const m = new THREE.Mesh(g, this.contrailMat);
      m.frustumCulled = false;
      return m;
    };

    for (let i = 0; i < this.trailLen; i++) {
      const empty: RibbonSample = { x: 0, y: -300, z: 0, rx: 1, ry: 0, rz: 0 };
      this.leftTrail.push({ ...empty });
      this.rightTrail.push({ ...empty });
    }
    this.leftRibbon = makeRibbon();
    this.rightRibbon = makeRibbon();
    this.scene.add(this.leftRibbon, this.rightRibbon);

    // Keep waterfallTex ready via helper method
    this.waterfallTex = waterfallTex;
  }

  private readonly waterfallTex: THREE.CanvasTexture;

  public addWaterfalls(waterfalls: readonly WaterfallDef[]): void {
    const wfMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
      blending: THREE.NormalBlending,
      uniforms: { ...this.sharedUniforms, waterMap: { value: this.waterfallTex } },
      vertexShader: /* glsl */ `
out vec2 vUv;
out float vLinearZ;
void main() {
  vUv = uv;
  vec4 vp = viewMatrix * modelMatrix * vec4(position, 1.0);
  vLinearZ = -vp.z;
  gl_Position = projectionMatrix * vp;
}
`,
      fragmentShader:
        SOFT_DEPTH_GLSL +
        /* glsl */ `
uniform sampler2D waterMap;
uniform float timer;
uniform float sunMood;
in vec2 vUv;
in float vLinearZ;
out vec4 outColor;
void main() {
  float d = softDepthFade(gl_FragCoord.xy, vLinearZ, 1.8);
  if (d <= 0.004) discard;
  vec2 uv1 = vec2(vUv.x, vUv.y * 2.2 + timer * 0.95);
  vec2 uv2 = vec2(vUv.x * 1.15 - 0.07, vUv.y * 1.6 + timer * 0.62);
  vec4 s1 = texture(waterMap, uv1);
  vec4 s2 = texture(waterMap, uv2);
  float edgeMask = sin(vUv.x * 3.14159265);
  float topLip = smoothstep(0.0, 0.09, 1.0 - vUv.y);
  float bottomFade = smoothstep(0.0, 0.24, vUv.y);
  float foamCrest = smoothstep(0.86, 1.0, vUv.y) * 0.55;
  vec3 waterCol = mix(vec3(0.45, 0.84, 0.85), vec3(1.0, 0.98, 0.92), clamp(s1.a * 0.65 + s2.a * 0.45 + foamCrest, 0.0, 1.0));
  waterCol *= mix(vec3(0.98, 1.0, 1.0), vec3(1.0, 0.78, 0.62), sunMood);
  float alpha = (s1.a * 0.65 + s2.a * 0.42 + foamCrest * 0.5) * edgeMask * topLip * bottomFade * d * 0.82;
  if (alpha <= 0.004) discard;
  outColor = vec4(waterCol, alpha);
}
`,
    });

    const wfGeom = createWaterfallCurveGeom();
    for (const wf of waterfalls) {
      for (const layer of [0, 1]) {
        const mesh = new THREE.Mesh(wfGeom, wfMat);
        mesh.position.set(wf.x, wf.y, wf.z);
        mesh.rotation.y = wf.yaw;
        mesh.scale.set(wf.width * (1 + layer * 0.14), wf.height, wf.width * (0.92 + layer * 0.18));
        this.scene.add(mesh);
      }
      // Add soft rising waterfall plunge mist emitters at the base!
      const dx = Math.sin(wf.yaw) * wf.width * 0.55;
      const dz = Math.cos(wf.yaw) * wf.width * 0.55;
      this.addChimneyEmitters([
        { x: wf.x + dx, y: wf.y - wf.height * 0.46, z: wf.z + dz, scale: wf.width * 1.4, driftX: dx * 0.4, driftZ: dz * 0.4 },
      ]);
    }
  }

  public addChimneyEmitters(emitters: readonly ChimneyEmitterDef[]): void {
    const startIdx = this.puffEmitters.length;
    for (const em of emitters) {
      this.puffEmitters.push(em);
    }
    const perEmitter = 5;
    for (let eIdx = startIdx; eIdx < this.puffEmitters.length; eIdx++) {
      for (let k = 0; k < perEmitter; k++) {
        if (this.puffs.length >= 96) break;
        this.puffs.push({
          emitterIdx: eIdx,
          phase: k / perEmitter + (eIdx * 0.17) % 1,
          speed: 0.15 + ((eIdx + k) % 3) * 0.03,
          wobble: eIdx * 1.9 + k * 2.3,
          baseScale: this.puffEmitters[eIdx]!.scale,
        });
      }
    }
  }

  public addVolumetricShafts(placements: readonly VolumetricShaftDef[], sunDir: THREE.Vector3): void {
    const shaftMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      uniforms: { ...this.sharedUniforms },
      vertexShader: /* glsl */ `
out vec2 vUv;
out vec3 vNormal;
out vec3 vViewDir;
out float vLinearZ;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec4 vp = viewMatrix * wp;
  vLinearZ = -vp.z;
  vNormal = normalize(mat3(modelMatrix) * normal);
  vViewDir = normalize(cameraPosition - wp.xyz);
  gl_Position = projectionMatrix * vp;
}
`,
      fragmentShader:
        SOFT_DEPTH_GLSL +
        /* glsl */ `
uniform float sunMood;
uniform float timer;
in vec2 vUv;
in vec3 vNormal;
in vec3 vViewDir;
in float vLinearZ;
out vec4 outColor;
void main() {
  float d = softDepthFade(gl_FragCoord.xy, vLinearZ, 4.5);
  if (d <= 0.002) discard;
  float edgeSoft = sin(vUv.x * 3.14159265);
  float lenFade = smoothstep(0.0, 0.25, vUv.y) * (1.0 - smoothstep(0.58, 1.0, vUv.y));
  float facing = pow(abs(dot(normalize(vNormal), normalize(vViewDir))), 0.45);
  float rays = 0.65 + 0.35 * sin(vUv.x * 16.0 + sin(timer * 0.4) * 0.6);
  float dust = 0.8 + 0.2 * sin(vUv.y * 20.0 - timer * 0.8 + vUv.x * 9.0);
  float alpha = d * edgeSoft * edgeSoft * lenFade * facing * rays * dust * mix(0.15, 0.24, sunMood);
  vec3 col = mix(vec3(1.0, 0.90, 0.62), vec3(1.0, 0.66, 0.30), sunMood);
  outColor = vec4(col * alpha, alpha);
}
`,
    });

    const plane = new THREE.PlaneGeometry(1, 1);
    for (const p of placements) {
      for (const twist of [0, PI * 0.44]) {
        const mesh = new THREE.Mesh(plane, shaftMat);
        mesh.position.set(p.x, p.y, p.z);
        mesh.scale.set(p.width, p.length, 1);
        mesh.userData = { baseYaw: p.yaw + twist };
        this.scene.add(mesh);
        this.shafts.push(mesh);
      }
    }
    this.orientShaftsToSun(sunDir);
  }

  public orientShaftsToSun(sunDir: THREE.Vector3): void {
    const up = new THREE.Vector3(0, 1, 0);
    const alignQuat = new THREE.Quaternion().setFromUnitVectors(up, sunDir);
    const twistQuat = new THREE.Quaternion();
    for (const mesh of this.shafts) {
      const yaw = (mesh.userData.baseYaw as number) || 0;
      twistQuat.setFromAxisAngle(up, yaw);
      mesh.quaternion.copy(alignQuat).multiply(twistQuat);
    }
  }

  public addThermals(thermals: readonly ThermalDef[]): void {
    const thermalMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      uniforms: { ...this.sharedUniforms },
      vertexShader: /* glsl */ `
out vec2 vUv;
out float vLinearZ;
void main() {
  vUv = uv;
  vec4 vp = viewMatrix * modelMatrix * vec4(position, 1.0);
  vLinearZ = -vp.z;
  gl_Position = projectionMatrix * vp;
}
`,
      fragmentShader:
        SOFT_DEPTH_GLSL +
        /* glsl */ `
uniform float sunMood;
uniform float timer;
in vec2 vUv;
in float vLinearZ;
out vec4 outColor;
void main() {
  float d = softDepthFade(gl_FragCoord.xy, vLinearZ, 2.0);
  if (d <= 0.002) discard;
  float crossFade = sin(vUv.y * 3.14159265);
  float endFade = smoothstep(0.0, 0.16, vUv.x) * (1.0 - smoothstep(0.80, 1.0, vUv.x));
  float wisps = smoothstep(0.24, 0.92, 0.55 + 0.45 * sin(vUv.x * 22.0 - timer * 4.6));
  float alpha = d * crossFade * crossFade * endFade * (0.12 + 0.22 * wisps);
  vec3 col = mix(vec3(1.0, 0.91, 0.62), vec3(1.0, 0.72, 0.36), sunMood);
  outColor = vec4(col * alpha, alpha);
}
`,
    });

    for (const th of thermals) {
      const grp = new THREE.Group();
      grp.position.set(th.x, th.yMin, th.z);
      const height = th.yMax - th.yMin;
      for (let k = 0; k < 3; k++) {
        const geom = buildWorldHelixRibbon(th.radius * (0.5 + k * 0.16), height, 2.2 + k * 0.25, 0.52 - k * 0.07);
        const mesh = new THREE.Mesh(geom, thermalMat);
        mesh.rotation.y = (k * TAU) / 3;
        grp.add(mesh);
      }
      this.scene.add(grp);
      this.thermalGroups.push(grp);
    }
  }

  public setBeaconPier(pier: PierDef, highlight: number): void {
    this.beaconBeam.position.set(pier.x, pier.y + 0.4, pier.z);
    const s = 1 + highlight * 0.24;
    this.beaconBeam.scale.set(s, 1, s);
  }

  public triggerFireworks(x: number, y: number, z: number): void {
    this.fwOrigin.set(x, y + 3.5, z);
    this.fwRingAge = 0;
    const palette: ReadonlyArray<readonly [number, number, number]> = [
      [1.0, 0.84, 0.34], // Warm gold
      [1.0, 0.42, 0.24], // Vermilion coral
      [1.0, 0.96, 0.78], // Ivory starlight
      [0.44, 0.92, 0.88], // Luminous turquoise accent
    ];
    for (let i = 0; i < this.maxSparks; i++) {
      const sp = this.sparks[i]!;
      const tier = i < 72 ? 0 : 1;
      const phi = Math.acos(1 - (2 * ((i % 72) + 0.5)) / 72);
      const theta = PI * (1 + Math.sqrt(5)) * i;
      const speed = (tier === 0 ? 11 : 17.5) + (i % 5) * 2.1;
      sp.x = x + (Math.cos(theta) * 0.5);
      sp.y = y + 4.5 + tier * 2.5;
      sp.z = z + (Math.sin(theta) * 0.5);
      sp.vx = Math.sin(phi) * Math.cos(theta) * speed;
      sp.vy = Math.cos(phi) * speed * 0.82 + (tier === 0 ? 7.5 : 11.5);
      sp.vz = Math.sin(phi) * Math.sin(theta) * speed;
      const col = palette[i % palette.length]!;
      sp.r = col[0];
      sp.g = col[1];
      sp.b = col[2];
      sp.size = tier === 0 ? 3.2 + (i % 3) * 0.7 : 2.3 + (i % 2) * 0.55;
      sp.age = tier === 0 ? 0 : -0.14;
      sp.life = 1.95 + (i % 4) * 0.24;
    }
  }

  public clearFireworks(): void {
    this.fwRingAge = 99;
    for (const sp of this.sparks) sp.age = 99;
    for (const m of this.fwRingMeshes) m.visible = false;
  }

  public resetContrails(): void {
    for (let i = 0; i < this.trailLen; i++) {
      this.leftTrail[i] = { x: 0, y: -300, z: 0, rx: 1, ry: 0, rz: 0 };
      this.rightTrail[i] = { x: 0, y: -300, z: 0, rx: 1, ry: 0, rz: 0 };
    }
    this.syncContrailRibbon(this.leftRibbon, this.leftTrail, 0);
    this.syncContrailRibbon(this.rightRibbon, this.rightTrail, 0);
  }

  public seedShowcaseContrails(
    skiffPos: THREE.Vector3,
    skiffQuat: THREE.Quaternion,
    boostMix = 0.65,
  ): void {
    const leftLocal = new THREE.Vector3(-2.22, 0.3, 0.35);
    const rightLocal = new THREE.Vector3(2.22, 0.3, 0.35);
    const rightVec = new THREE.Vector3(1, 0, 0).applyQuaternion(skiffQuat).normalize();
    const backVec = new THREE.Vector3(0, 0, 1).applyQuaternion(skiffQuat).normalize();
    const lw = leftLocal.clone().applyQuaternion(skiffQuat).add(skiffPos);
    const rw = rightLocal.clone().applyQuaternion(skiffQuat).add(skiffPos);

    for (let i = 0; i < this.trailLen; i++) {
      const u = i / Math.max(1, this.trailLen - 1);
      const dist = u * 16.5;
      const curveSway = Math.sin(u * PI * 1.4) * 0.85;
      const drop = Math.sin(u * PI * 0.8) * 0.45;
      this.leftTrail[i] = {
        x: lw.x + backVec.x * dist + rightVec.x * curveSway,
        y: lw.y + backVec.y * dist - drop,
        z: lw.z + backVec.z * dist + rightVec.z * curveSway,
        rx: rightVec.x,
        ry: rightVec.y,
        rz: rightVec.z,
      };
      this.rightTrail[i] = {
        x: rw.x + backVec.x * dist + rightVec.x * curveSway,
        y: rw.y + backVec.y * dist - drop,
        z: rw.z + backVec.z * dist + rightVec.z * curveSway,
        rx: rightVec.x,
        ry: rightVec.y,
        rz: rightVec.z,
      };
    }
    this.contrailMat.uniforms.boostMix!.value = boostMix;
    const width = 0.42 + boostMix * 0.32;
    this.syncContrailRibbon(this.leftRibbon, this.leftTrail, width);
    this.syncContrailRibbon(this.rightRibbon, this.rightTrail, width);
  }

  public updateContrails(
    dt: number,
    active: boolean,
    leftWingPos: THREE.Vector3,
    rightWingPos: THREE.Vector3,
    wingRightVec: THREE.Vector3,
    boostMix: number,
  ): void {
    if (!active) {
      this.syncContrailRibbon(this.leftRibbon, this.leftTrail, 0);
      this.syncContrailRibbon(this.rightRibbon, this.rightTrail, 0);
      return;
    }
    this.contrailSampleTimer += dt;
    if (this.contrailSampleTimer >= 0.022) {
      this.contrailSampleTimer = 0;
      for (let i = this.trailLen - 1; i > 0; i--) {
        Object.assign(this.leftTrail[i]!, this.leftTrail[i - 1]!);
        Object.assign(this.rightTrail[i]!, this.rightTrail[i - 1]!);
      }
      this.leftTrail[0] = {
        x: leftWingPos.x,
        y: leftWingPos.y,
        z: leftWingPos.z,
        rx: wingRightVec.x,
        ry: wingRightVec.y,
        rz: wingRightVec.z,
      };
      this.rightTrail[0] = {
        x: rightWingPos.x,
        y: rightWingPos.y,
        z: rightWingPos.z,
        rx: wingRightVec.x,
        ry: wingRightVec.y,
        rz: wingRightVec.z,
      };
    } else {
      this.leftTrail[0]!.x = leftWingPos.x;
      this.leftTrail[0]!.y = leftWingPos.y;
      this.leftTrail[0]!.z = leftWingPos.z;
      this.rightTrail[0]!.x = rightWingPos.x;
      this.rightTrail[0]!.y = rightWingPos.y;
      this.rightTrail[0]!.z = rightWingPos.z;
    }
    this.contrailMat.uniforms.boostMix!.value = boostMix;
    const width = 0.28 + boostMix * 0.24;
    this.syncContrailRibbon(this.leftRibbon, this.leftTrail, width);
    this.syncContrailRibbon(this.rightRibbon, this.rightTrail, width);
  }

  private contrailSampleTimer = 0;

  private syncContrailRibbon(mesh: THREE.Mesh, trail: readonly RibbonSample[], width: number): void {
    const pos = mesh.geometry.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < this.trailLen; i++) {
      const p = trail[i]!;
      const u = i / Math.max(1, this.trailLen - 1);
      const halfW = (1 - u * 0.85) * width * (p.y < -200 ? 0 : 1);
      const v0 = i * 2;
      pos.setXYZ(v0, p.x - p.rx * halfW, p.y - p.ry * halfW, p.z - p.rz * halfW);
      pos.setXYZ(v0 + 1, p.x + p.rx * halfW, p.y + p.ry * halfW, p.z + p.rz * halfW);
    }
    pos.needsUpdate = true;
  }

  public update(dt: number, worldTime: number): void {
    // Rotate gossamer thermal spirals smoothly
    for (let i = 0; i < this.thermalGroups.length; i++) {
      this.thermalGroups[i]!.rotation.y = worldTime * (1.2 + (i % 2) * 0.22) + i * 1.1;
    }

    // Update fireworks pinpoint radial sparks
    for (let i = 0; i < this.maxSparks; i++) {
      const sp = this.sparks[i]!;
      sp.age += dt;
      if (sp.age >= 0 && sp.age < sp.life) {
        const drag = Math.exp(-1.55 * dt);
        sp.vx *= drag;
        sp.vz *= drag;
        sp.vy = sp.vy * drag - 8.2 * dt;
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;
        sp.z += sp.vz * dt;
        const u = sp.age / sp.life;
        const twinkle = 0.78 + 0.22 * Math.sin(worldTime * 22 + i * 3.7);
        this.sparkPosBuf[i * 3] = sp.x;
        this.sparkPosBuf[i * 3 + 1] = sp.y;
        this.sparkPosBuf[i * 3 + 2] = sp.z;
        this.sparkColBuf[i * 3] = sp.r;
        this.sparkColBuf[i * 3 + 1] = sp.g;
        this.sparkColBuf[i * 3 + 2] = sp.b;
        this.sparkSizeBuf[i] = sp.size * (1.15 - u * 0.65);
        this.sparkAlphaBuf[i] = Math.sin(Math.min(1, u * 1.1) * PI) * twinkle;
      } else {
        this.sparkPosBuf[i * 3 + 1] = -999;
        this.sparkAlphaBuf[i] = 0;
      }
    }
    (this.sparkGeom.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.sparkGeom.attributes.aColor as THREE.BufferAttribute).needsUpdate = true;
    (this.sparkGeom.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
    (this.sparkGeom.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;

    // Update expanding delicate firework rings
    if (this.fwRingAge < 2.2) {
      this.fwRingAge += dt;
      this.fwRingMeshes.forEach((m, idx) => {
        const localAge = this.fwRingAge - idx * 0.22;
        if (localAge > 0 && localAge < 1.65) {
          const u = localAge / 1.65;
          m.visible = true;
          m.position.set(this.fwOrigin.x, this.fwOrigin.y + u * (10 + idx * 3), this.fwOrigin.z);
          m.scale.setScalar(2.4 + u * (15 + idx * 4));
          ((m.material as THREE.ShaderMaterial).uniforms.uOpacity as THREE.IUniform<number>).value = (1 - u) * 0.72;
        } else {
          m.visible = false;
        }
      });
    } else {
      for (const m of this.fwRingMeshes) m.visible = false;
    }

    // Update rising watercolor chimney steam & waterfall plunge mist puffs
    for (let i = 0; i < this.puffs.length; i++) {
      const pf = this.puffs[i]!;
      const em = this.puffEmitters[pf.emitterIdx]!;
      const u = (pf.phase + worldTime * pf.speed) % 1;
      const swayX = Math.sin(worldTime * 0.9 + pf.wobble + u * 3.6) * (0.4 + u * 1.8);
      const swayZ = Math.cos(worldTime * 0.8 + pf.wobble - u * 3.1) * (0.4 + u * 1.4);
      this.puffPosBuf[i * 3] = em.x + em.driftX * u * 7.5 + swayX;
      this.puffPosBuf[i * 3 + 1] = em.y + u * (4.5 + em.scale * 2.1);
      this.puffPosBuf[i * 3 + 2] = em.z + em.driftZ * u * 7.5 + swayZ;
      this.puffSizeBuf[i] = em.scale * (0.55 + u * 2.2);
      this.puffAlphaBuf[i] = Math.sin(u * PI) * (1 - u * 0.45) * 0.48;
    }
    for (let i = this.puffs.length; i < 96; i++) {
      this.puffAlphaBuf[i] = 0;
    }
    (this.puffGeom.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.puffGeom.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
    (this.puffGeom.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;
  }
}
