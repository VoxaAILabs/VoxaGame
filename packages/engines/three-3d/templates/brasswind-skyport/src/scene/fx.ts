import * as THREE from "three";
import { PI, TAU } from "./builder.ts";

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
  kind?: "chimney" | "waterfallMist";
  anchorX?: number;
  anchorY?: number;
  anchorZ?: number;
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
  g.clearRect(0, 0, 128, 128);
  // Sculpted hand-painted Franco-Belgian cumulus cotton-ball lobes:
  // soft warm-taupe underside shadow + crisp creamy-white sunlit top domes (ZERO giant foggy smear!)
  const underLobes: ReadonlyArray<readonly [number, number, number]> = [
    [64, 72, 34],
    [44, 70, 26],
    [84, 70, 25],
  ];
  for (const [cx, cy, rad] of underLobes) {
    const grad = g.createRadialGradient(cx, cy - rad * 0.1, rad * 0.15, cx, cy, rad);
    grad.addColorStop(0.0, "rgba(222,208,202,0.88)");
    grad.addColorStop(0.68, "rgba(216,198,194,0.72)");
    grad.addColorStop(1.0, "rgba(210,192,190,0.0)");
    g.fillStyle = grad;
    g.beginPath();
    g.arc(cx, cy, rad, 0, TAU);
    g.fill();
  }
  const topLobes: ReadonlyArray<readonly [number, number, number]> = [
    [64, 58, 33],
    [45, 58, 25],
    [83, 60, 24],
    [60, 44, 24],
    [76, 48, 20],
  ];
  for (const [cx, cy, rad] of topLobes) {
    const grad = g.createRadialGradient(cx - rad * 0.18, cy - rad * 0.25, rad * 0.08, cx, cy, rad);
    grad.addColorStop(0.0, "rgba(255,253,247,0.96)");
    grad.addColorStop(0.62, "rgba(255,246,232,0.86)");
    grad.addColorStop(0.88, "rgba(246,232,218,0.42)");
    grad.addColorStop(1.0, "rgba(240,224,210,0.0)");
    g.fillStyle = grad;
    g.beginPath();
    g.arc(cx, cy, rad, 0, TAU);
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
 * waterfalls, steam puffs, contrails, or god-rays!), yet depth-tested softly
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

  // Fireworks: 220 vivid high-altitude starburst sparks + rising comet fountain + 3 expanding shockwave rings
  private readonly maxSparks = 220;
  private readonly sparks: FireworkParticle[] = [];
  private readonly sparkPosBuf: Float32Array;
  private readonly sparkColBuf: Float32Array;
  private readonly sparkSizeBuf: Float32Array;
  private readonly sparkAlphaBuf: Float32Array;
  private readonly sparkGeom: THREE.BufferGeometry;
  private readonly fwRingMeshes: THREE.Mesh[] = [];
  private fwRingAge = 99;
  private readonly fwOrigin = new THREE.Vector3();

  // Brass wall-scrape, steam-boost exhaust, flower petals, canal splashes & citizen cheer bubbles!
  private readonly maxFxSparks = 160;
  private readonly fxSparks: FireworkParticle[] = [];
  private fxSparkCursor = 0;
  private readonly fxSparkPosBuf: Float32Array;
  private readonly fxSparkColBuf: Float32Array;
  private readonly fxSparkSizeBuf: Float32Array;
  private readonly fxSparkAlphaBuf: Float32Array;
  private readonly fxSparkGeom: THREE.BufferGeometry;

  // Watercolor chimney steam, waterfall mist + dynamic train smokestack puffs (slots 240..339!)
  private readonly puffEmitters: ChimneyEmitterDef[] = [];
  private readonly puffs: SteamPuff[] = [];
  private readonly maxDynPuffs = 100;
  private readonly dynPuffs: Array<{ x: number; y: number; z: number; vx: number; vy: number; vz: number; size: number; age: number; life: number }> = [];
  private dynPuffCursor = 0;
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

    // 1. Fireworks Soft-Glow Pinpoint Sparks & Starbursts (ZERO black outlines!)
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
      blending: THREE.NormalBlending,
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
  gl_PointSize = clamp((aSize * screenSize.y) / max(1.8, vLinearZ), 3.0, 46.0);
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
  // Crisp pinpoint Studio-Ghibli firework spark: circular velvet halo + razor-thin 4-point starlight glint!
  vec2 p = gl_PointCoord - 0.5;
  float r = length(p) * 2.0;
  if (r > 1.0) discard;
  float core = exp(-r * r * 14.0);
  float halo = exp(-r * r * 4.2) * 0.72;
  float starCross = (exp(-abs(p.x) * 34.0) * exp(-abs(p.y) * 5.2) + exp(-abs(p.y) * 34.0) * exp(-abs(p.x) * 5.2)) * smoothstep(1.0, 0.2, r);
  float shape = clamp(core * 1.1 + halo + starCross * 0.85, 0.0, 1.0);
  float a = clamp(shape * vAlpha * depthMask, 0.0, 0.96);
  if (a <= 0.008) discard;
  vec3 col = mix(vColor, vec3(1.0, 0.98, 0.90), smoothstep(0.32, 0.92, core + starCross * 0.35));
  outColor = vec4(col, a);
}
`,
    });
    const sparkPoints = new THREE.Points(this.sparkGeom, sparkMat);
    sparkPoints.frustumCulled = false;
    this.scene.add(sparkPoints);

    // 2a. Dedicated Brass Scrape & Boost Exhaust Spark Pool (shares soft glow shader!)
    this.fxSparkPosBuf = new Float32Array(this.maxFxSparks * 3);
    this.fxSparkColBuf = new Float32Array(this.maxFxSparks * 3);
    this.fxSparkSizeBuf = new Float32Array(this.maxFxSparks);
    this.fxSparkAlphaBuf = new Float32Array(this.maxFxSparks);
    for (let i = 0; i < this.maxFxSparks; i++) {
      this.fxSparks.push({ x: 0, y: -999, z: 0, vx: 0, vy: 0, vz: 0, r: 1, g: 0.78, b: 0.3, size: 1, age: 99, life: 0.5 });
    }
    this.fxSparkGeom = new THREE.BufferGeometry();
    this.fxSparkGeom.setAttribute("position", new THREE.BufferAttribute(this.fxSparkPosBuf, 3));
    this.fxSparkGeom.setAttribute("aColor", new THREE.BufferAttribute(this.fxSparkColBuf, 3));
    this.fxSparkGeom.setAttribute("aSize", new THREE.BufferAttribute(this.fxSparkSizeBuf, 1));
    this.fxSparkGeom.setAttribute("aAlpha", new THREE.BufferAttribute(this.fxSparkAlphaBuf, 1));
    const fxSparkPoints = new THREE.Points(this.fxSparkGeom, sparkMat);
    fxSparkPoints.frustumCulled = false;
    this.scene.add(fxSparkPoints);

    // 2b. Delicate Additive Expanding Golden Shockwave Halo Rings (outline-free!)
    const ringMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
      blending: THREE.NormalBlending,
      uniforms: { ...this.sharedUniforms, uOpacity: { value: 0 }, uTint: { value: new THREE.Color(0xffb428) } },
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
  float ring = exp(-pow((r - 0.86) * 14.5, 2.0));
  float alpha = clamp(ring * uOpacity * d * 0.72, 0.0, 0.78);
  if (alpha <= 0.004) discard;
  vec3 col = mix(uTint, vec3(1.0, 0.97, 0.86), smoothstep(0.55, 0.95, ring));
  outColor = vec4(col, alpha);
}
`,
    });
    const ringPlane = new THREE.PlaneGeometry(2, 2);
    for (let i = 0; i < 3; i++) {
      const mat = ringMat.clone();
      mat.uniforms.uTint = { value: new THREE.Color(i === 0 ? 0xffdf78 : i === 1 ? 0xff7642 : 0x56f5b8) };
      const mesh = new THREE.Mesh(ringPlane, mat);
      mesh.rotation.x = -PI * 0.5;
      mesh.visible = false;
      this.scene.add(mesh);
      this.fwRingMeshes.push(mesh);
    }

    // 3. Watercolor Chimney Steam, Waterfall Mist + Live Train Smokestack Puffs (outline-free!)
    const maxPuffs = 240 + this.maxDynPuffs;
    for (let i = 0; i < this.maxDynPuffs; i++) {
      this.dynPuffs.push({ x: 0, y: -999, z: 0, vx: 0, vy: 0, vz: 0, size: 1, age: 99, life: 2.0 });
    }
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
  gl_PointSize = clamp((aSize * screenSize.y) / max(2.2, vLinearZ), 4.0, 112.0);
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
      const dist = 42 + vr() * 175;
      veilPos[i * 3] = Math.cos(a) * dist;
      veilPos[i * 3 + 1] = -34 + vr() * 6;
      veilPos[i * 3 + 2] = Math.sin(a) * dist;
      veilSize[i] = 34 + vr() * 38;
      veilAlpha[i] = 0.14 + vr() * 0.08;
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
      // Gentle low plunge-basin mist cushion anchored strictly at the bottom of the waterfall
      // (NEVER rises 40m into the bike plaza or drifts sideways across the city!)
      const dx = Math.sin(wf.yaw) * wf.width * 0.28;
      const dz = Math.cos(wf.yaw) * wf.width * 0.28;
      this.addChimneyEmitters([
        {
          x: wf.x + dx,
          y: wf.y - wf.height * 0.45,
          z: wf.z + dz,
          scale: Math.min(2.4, wf.width * 0.36),
          driftX: dx * 0.12,
          driftZ: dz * 0.12,
          kind: "waterfallMist",
        },
      ]);
    }
  }

  public addChimneyEmitters(emitters: readonly ChimneyEmitterDef[]): void {
    const startIdx = this.puffEmitters.length;
    for (const em of emitters) {
      this.puffEmitters.push(em);
    }
    for (let eIdx = startIdx; eIdx < this.puffEmitters.length; eIdx++) {
      const em = this.puffEmitters[eIdx]!;
      const perEmitter = em.kind === "waterfallMist" ? 5 : 6;
      for (let k = 0; k < perEmitter; k++) {
        if (this.puffs.length >= 240) break;
        this.puffs.push({
          emitterIdx: eIdx,
          phase: k / perEmitter + ((eIdx * 0.17) % 1),
          speed: em.kind === "waterfallMist" ? 0.22 + (k % 3) * 0.03 : 0.20 + ((eIdx + k) % 3) * 0.025,
          wobble: eIdx * 1.9 + k * 2.3,
          baseScale: em.scale,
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

  public spawnScrapeSparks(x: number, y: number, z: number, nx: number, ny: number, nz: number, strength = 1.0): void {
    const count = Math.round(14 * Math.max(0.4, Math.min(1.5, strength)));
    for (let i = 0; i < count; i++) {
      const sp = this.fxSparks[this.fxSparkCursor % this.maxFxSparks]!;
      this.fxSparkCursor++;
      const a = (i / count) * TAU + (this.fxSparkCursor % 7) * 0.4;
      const spread = 3.5 + (i % 4) * 2.2;
      sp.x = x + nx * 0.2;
      sp.y = y + ny * 0.2;
      sp.z = z + nz * 0.2;
      sp.vx = nx * (4.5 + (i % 3) * 2.0) + Math.cos(a) * spread;
      sp.vy = ny * 3.5 + 2.5 + (i % 5) * 1.1;
      sp.vz = nz * (4.5 + (i % 3) * 2.0) + Math.sin(a) * spread;
      sp.r = 1.0;
      sp.g = i % 2 === 0 ? 0.78 : 0.52;
      sp.b = i % 3 === 0 ? 0.46 : 0.16;
      sp.size = 1.2 + (i % 3) * 0.38;
      sp.age = 0;
      sp.life = 0.42 + (i % 4) * 0.12;
    }
  }

  public emitBoostSpark(x: number, y: number, z: number, bx: number, by: number, bz: number): void {
    const sp = this.fxSparks[this.fxSparkCursor % this.maxFxSparks]!;
    this.fxSparkCursor++;
    const jitter = ((this.fxSparkCursor * 37) % 100) / 100 - 0.5;
    const jitter2 = ((this.fxSparkCursor * 73) % 100) / 100 - 0.5;
    sp.x = x;
    sp.y = y;
    sp.z = z;
    sp.vx = bx * 9.5 + jitter * 2.4;
    sp.vy = by * 9.5 + jitter2 * 2.0 + 0.6;
    sp.vz = bz * 9.5 + jitter2 * 2.4;
    sp.r = 1.0;
    sp.g = 0.76 + jitter * 0.2;
    sp.b = 0.26;
    sp.size = 1.35;
    sp.age = 0;
    sp.life = 0.34;
  }

  public emitTrainSteam(x: number, y: number, z: number, vx: number, vy: number, vz: number, baseSize = 1.15): void {
    const p = this.dynPuffs[this.dynPuffCursor % this.maxDynPuffs]!;
    this.dynPuffCursor++;
    const j = ((this.dynPuffCursor * 41) % 100) / 100 - 0.5;
    const j2 = ((this.dynPuffCursor * 67) % 100) / 100 - 0.5;
    p.x = x + j * 0.12;
    p.y = y;
    p.z = z + j2 * 0.12;
    p.vx = vx + j * 0.32;
    p.vy = vy + Math.abs(j2) * 0.32;
    p.vz = vz + j2 * 0.32;
    p.size = baseSize * (0.88 + Math.abs(j) * 0.24);
    p.age = 0;
    p.life = 1.42 + Math.abs(j) * 0.42;
  }

  public emitStreetBurst(x: number, y: number, z: number, kind: "petals" | "splash" | "cheer" | "steamRing"): void {
    if (kind === "steamRing") {
      // Crisp sunlit golden-ivory sparkle halo on vehicle switch (ZERO lingering smoke bombs!)
      for (let i = 0; i < 14; i++) {
        const sp = this.fxSparks[this.fxSparkCursor % this.maxFxSparks]!;
        this.fxSparkCursor++;
        const a = (i / 14) * TAU;
        sp.x = x + Math.cos(a) * 1.3;
        sp.y = y + 0.9;
        sp.z = z + Math.sin(a) * 1.3;
        sp.vx = Math.cos(a) * 4.2;
        sp.vy = 2.6 + (i % 3) * 0.6;
        sp.vz = Math.sin(a) * 4.2;
        sp.r = 1.0;
        sp.g = i % 2 === 0 ? 0.88 : 0.72;
        sp.b = i % 2 === 0 ? 0.42 : 0.24;
        sp.size = 1.45;
        sp.age = 0;
        sp.life = 0.52;
      }
      return;
    }
    const count = kind === "cheer" ? 10 : 7;
    for (let i = 0; i < count; i++) {
      const sp = this.fxSparks[this.fxSparkCursor % this.maxFxSparks]!;
      this.fxSparkCursor++;
      const a = (i / count) * TAU + (this.fxSparkCursor % 7) * 0.45;
      sp.x = x + Math.cos(a) * 0.35;
      sp.y = y + (kind === "cheer" ? 0.15 : 0.05);
      sp.z = z + Math.sin(a) * 0.35;
      if (kind === "petals") {
        sp.vx = Math.cos(a) * (2.2 + (i % 3) * 0.8);
        sp.vy = 2.8 + (i % 4) * 0.7;
        sp.vz = Math.sin(a) * (2.2 + (i % 3) * 0.8);
        const petalCols: ReadonlyArray<readonly [number, number, number]> = [
          [0.98, 0.34, 0.44],
          [1.0, 0.82, 0.24],
          [0.98, 0.56, 0.64],
          [1.0, 0.95, 0.82],
        ];
        const c = petalCols[i % petalCols.length]!;
        sp.r = c[0];
        sp.g = c[1];
        sp.b = c[2];
        sp.size = 1.45;
        sp.life = 0.85;
      } else if (kind === "splash") {
        sp.vx = Math.cos(a) * (2.5 + (i % 3) * 0.9);
        sp.vy = 3.6 + (i % 3) * 0.9;
        sp.vz = Math.sin(a) * (2.5 + (i % 3) * 0.9);
        sp.r = i % 2 === 0 ? 0.42 : 0.84;
        sp.g = i % 2 === 0 ? 0.88 : 0.96;
        sp.b = 0.98;
        sp.size = 1.35;
        sp.life = 0.62;
      } else {
        // Cheer musical note & golden star bubbles rising above waving citizens!
        sp.vx = Math.cos(a) * (1.1 + (i % 3) * 0.4);
        sp.vy = 4.2 + (i % 4) * 0.85;
        sp.vz = Math.sin(a) * (1.1 + (i % 3) * 0.4);
        sp.r = i % 2 === 0 ? 1.0 : 0.16;
        sp.g = i % 2 === 0 ? 0.82 : 0.92;
        sp.b = i % 2 === 0 ? 0.22 : 0.62;
        sp.size = 2.0;
        sp.life = 1.15;
      }
      sp.age = 0;
    }
  }

  public triggerFireworks(x: number, y: number, z: number, isBullseye = false): void {
    this.fwOrigin.set(x, y + 6.5, z);
    this.fwRingAge = 0;
    const palette: ReadonlyArray<readonly [number, number, number]> = isBullseye
      ? [
          [1.0, 0.72, 0.12], // Rich sunlit marigold gold
          [0.08, 0.84, 0.52], // Vivid bullseye emerald
          [0.98, 0.24, 0.14], // Deep festive vermilion
          [0.96, 0.18, 0.46], // Jewel ruby rose
        ]
      : [
          [1.0, 0.70, 0.14],
          [0.98, 0.28, 0.14],
          [0.14, 0.78, 0.74],
          [0.98, 0.52, 0.16],
        ];
    for (let i = 0; i < this.maxSparks; i++) {
      const sp = this.sparks[i]!;
      if (i < 100) {
        // Tier 0: Grand lower-sky starburst crown centered at pier.y + 9.5m (impossible to miss!)
        const phi = Math.acos(1 - (2 * (i + 0.5)) / 100);
        const theta = PI * (1 + Math.sqrt(5)) * i;
        const speed = (12.5 + (i % 5) * 2.4) * (isBullseye ? 1.18 : 1.0);
        sp.x = x + Math.cos(theta) * 0.6;
        sp.y = y + 9.5;
        sp.z = z + Math.sin(theta) * 0.6;
        sp.vx = Math.sin(phi) * Math.cos(theta) * speed;
        sp.vy = Math.cos(phi) * speed * 0.82 + 6.5;
        sp.vz = Math.sin(phi) * Math.sin(theta) * speed;
        sp.size = (2.15 + (i % 3) * 0.42) * (isBullseye ? 1.15 : 1.0);
        sp.age = 0;
        sp.life = 2.4 + (i % 4) * 0.28;
      } else if (i < 188) {
        // Tier 1: High-altitude crowning sky bouquet soaring at pier.y + 15.5..18m!
        const j = i - 100;
        const phi = Math.acos(1 - (2 * (j + 0.5)) / 88);
        const theta = PI * (1 + Math.sqrt(5)) * (j + 13);
        const speed = (16.5 + (j % 5) * 2.6) * (isBullseye ? 1.18 : 1.0);
        sp.x = x + Math.cos(theta) * 0.8;
        sp.y = y + 15.2;
        sp.z = z + Math.sin(theta) * 0.8;
        sp.vx = Math.sin(phi) * Math.cos(theta) * speed;
        sp.vy = Math.cos(phi) * speed * 0.85 + 8.5;
        sp.vz = Math.sin(phi) * Math.sin(theta) * speed;
        sp.size = (1.95 + (j % 3) * 0.38) * (isBullseye ? 1.15 : 1.0);
        sp.age = -0.1;
        sp.life = 2.55 + (j % 4) * 0.28;
      } else {
        // Tier 2: Vertical golden fountain trail connecting pier bullseye straight up to burst crowns!
        const j = i - 188;
        const a = (j / 32) * TAU;
        sp.x = x + Math.cos(a) * (1.2 + (j % 4) * 0.6);
        sp.y = y + 2.2 + (j % 8) * 1.4;
        sp.z = z + Math.sin(a) * (1.2 + (j % 4) * 0.6);
        sp.vx = Math.cos(a) * (2.6 + (j % 3) * 1.4);
        sp.vy = 14.0 + (j % 5) * 2.8;
        sp.vz = Math.sin(a) * (2.6 + (j % 3) * 1.4);
        sp.size = 1.75 + (j % 3) * 0.32;
        sp.age = 0;
        sp.life = 1.9 + (j % 3) * 0.25;
      }
      const col = palette[i % palette.length]!;
      sp.r = col[0];
      sp.g = col[1];
      sp.b = col[2];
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
        this.sparkSizeBuf[i] = sp.size * (1.22 - u * 0.62);
        const popIn = Math.min(1, sp.age / 0.06);
        this.sparkAlphaBuf[i] = popIn * Math.pow(Math.max(0, 1 - u), 0.7) * twinkle;
      } else {
        this.sparkPosBuf[i * 3 + 1] = -999;
        this.sparkAlphaBuf[i] = 0;
      }
    }
    (this.sparkGeom.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.sparkGeom.attributes.aColor as THREE.BufferAttribute).needsUpdate = true;
    (this.sparkGeom.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
    (this.sparkGeom.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;

    // Update brass wall-scrape & steam-boost exhaust sparks
    for (let i = 0; i < this.maxFxSparks; i++) {
      const sp = this.fxSparks[i]!;
      sp.age += dt;
      if (sp.age >= 0 && sp.age < sp.life) {
        const drag = Math.exp(-2.8 * dt);
        sp.vx *= drag;
        sp.vz *= drag;
        sp.vy = sp.vy * drag - 10.5 * dt;
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;
        sp.z += sp.vz * dt;
        const u = sp.age / sp.life;
        this.fxSparkPosBuf[i * 3] = sp.x;
        this.fxSparkPosBuf[i * 3 + 1] = sp.y;
        this.fxSparkPosBuf[i * 3 + 2] = sp.z;
        this.fxSparkColBuf[i * 3] = sp.r;
        this.fxSparkColBuf[i * 3 + 1] = sp.g;
        this.fxSparkColBuf[i * 3 + 2] = sp.b;
        this.fxSparkSizeBuf[i] = sp.size * (1.0 - u * 0.6);
        this.fxSparkAlphaBuf[i] = (1.0 - u) * 0.92;
      } else {
        this.fxSparkPosBuf[i * 3 + 1] = -999;
        this.fxSparkAlphaBuf[i] = 0;
      }
    }
    (this.fxSparkGeom.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.fxSparkGeom.attributes.aColor as THREE.BufferAttribute).needsUpdate = true;
    (this.fxSparkGeom.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
    (this.fxSparkGeom.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;

    // Update expanding radiant high-altitude firework shockwave rings
    if (this.fwRingAge < 2.6) {
      this.fwRingAge += dt;
      this.fwRingMeshes.forEach((m, idx) => {
        const localAge = this.fwRingAge - idx * 0.2;
        if (localAge > 0 && localAge < 2.0) {
          const u = localAge / 2.0;
          m.visible = true;
          m.position.set(this.fwOrigin.x, this.fwOrigin.y + u * (13 + idx * 3.8), this.fwOrigin.z);
          m.scale.setScalar(3.2 + u * (20 + idx * 5));
          ((m.material as THREE.ShaderMaterial).uniforms.uOpacity as THREE.IUniform<number>).value = (1 - u) * 0.88;
        } else {
          m.visible = false;
        }
      });
    } else {
      for (const m of this.fwRingMeshes) m.visible = false;
    }

    // Update tightly anchored, short-rising chimney curls & subtle low waterfall plunge-basin mist
    // (ZERO 40m-high stray puffs, ZERO 15m horizontal wind scatter across plazas or arches!)
    for (let i = 0; i < this.puffs.length; i++) {
      const pf = this.puffs[i]!;
      const em = this.puffEmitters[pf.emitterIdx]!;
      const u = (pf.phase + worldTime * pf.speed) % 1;
      if (em.kind === "waterfallMist") {
        const swayX = Math.sin(worldTime * 0.9 + pf.wobble + u * 2.4) * (0.22 + u * 0.45);
        const swayZ = Math.cos(worldTime * 0.8 + pf.wobble - u * 2.0) * (0.22 + u * 0.45);
        this.puffPosBuf[i * 3] = em.x + em.driftX * u * 1.2 + swayX;
        this.puffPosBuf[i * 3 + 1] = em.y + u * 2.1;
        this.puffPosBuf[i * 3 + 2] = em.z + em.driftZ * u * 1.2 + swayZ;
        this.puffSizeBuf[i] = em.scale * (0.65 + u * 0.65);
        this.puffAlphaBuf[i] = Math.sin(u * PI) * (1 - u * 0.4) * 0.34;
      } else {
        const swayX = Math.sin(worldTime * 0.9 + pf.wobble + u * 2.6) * (0.08 + u * 0.22);
        const swayZ = Math.cos(worldTime * 0.82 + pf.wobble - u * 2.2) * (0.08 + u * 0.20);
        this.puffPosBuf[i * 3] = em.x + em.driftX * u * 2.1 + swayX;
        this.puffPosBuf[i * 3 + 1] = em.y + u * (4.0 + em.scale * 0.75);
        this.puffPosBuf[i * 3 + 2] = em.z + em.driftZ * u * 2.1 + swayZ;
        this.puffSizeBuf[i] = em.scale * (0.48 + u * 0.72);
        this.puffAlphaBuf[i] = Math.sin(u * PI) * Math.pow(1 - u, 0.55) * 0.48;
      }
    }
    for (let i = this.puffs.length; i < 240; i++) {
      this.puffAlphaBuf[i] = 0;
    }
    // Update live compact short-lived cotton-cloud puffs rising cleanly straight off the train smokestack!
    for (let i = 0; i < this.maxDynPuffs; i++) {
      const p = this.dynPuffs[i]!;
      const slot = 240 + i;
      p.age += dt;
      if (p.age < p.life) {
        const drag = Math.exp(-1.75 * dt);
        p.vx *= drag;
        p.vz *= drag;
        p.vy *= Math.exp(-1.15 * dt);
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.z += p.vz * dt;
        const u = p.age / p.life;
        this.puffPosBuf[slot * 3] = p.x;
        this.puffPosBuf[slot * 3 + 1] = p.y;
        this.puffPosBuf[slot * 3 + 2] = p.z;
        this.puffSizeBuf[slot] = p.size * (0.58 + u * 0.82);
        this.puffAlphaBuf[slot] = Math.sin(Math.min(1, u * 1.1) * PI) * Math.pow(1 - u, 0.48) * 0.72;
      } else {
        this.puffPosBuf[slot * 3 + 1] = -999;
        this.puffAlphaBuf[slot] = 0;
      }
    }
    (this.puffGeom.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.puffGeom.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
    (this.puffGeom.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;
  }
}
