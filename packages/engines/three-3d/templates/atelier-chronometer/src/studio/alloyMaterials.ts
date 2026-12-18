import * as THREE from "three";

export interface AlloyFinish {
  readonly color: THREE.Color;
  readonly roughness: number;
  readonly metalness: number;
}

function finish(hex: number, roughness = 0.22, metalness = 0.95): AlloyFinish {
  return { color: new THREE.Color(hex), roughness, metalness };
}

/**
 * Curated Swiss Haute-Horlogerie finish palette tuned for knife-edge softbox speculars:
 * - Polished bevels & steels sit at 0.08-0.15 roughness to slice razor reflections
 * - Structural gunmetal & ruthenium plates sit deeper (#1E232C / #141820) for rich contrast
 * - Aged bronze & antique brass carry warm artisanal patina variation
 */
export const ALLOYS = {
  champagneBrass: finish(0xD8B468, 0.165, 0.96),
  satinGold: finish(0xE8C77B, 0.135, 0.97),
  polishedGold: finish(0xF6DC9A, 0.088, 0.99),
  agedBronze: finish(0x8D6B3C, 0.255, 0.91),
  antiqueBrass: finish(0xAC874A, 0.225, 0.93),
  roseCopper: finish(0xC5764E, 0.155, 0.96),
  burnishedCopper: finish(0x8F4E30, 0.25, 0.92),
  watchSteel: finish(0xD2D7E0, 0.145, 0.97),
  mirrorSteel: finish(0xF0F4FA, 0.082, 0.99),
  brushedSilver: finish(0xDCD8CE, 0.19, 0.91),
  rhodiumBrushed: finish(0x5E6470, 0.285, 0.95),
  warmPewter: finish(0x7E8186, 0.24, 0.90),
  anthracite: finish(0x212731, 0.235, 0.89),
  gunmetal: finish(0x323946, 0.21, 0.92),
  midnightIron: finish(0x141820, 0.28, 0.86),
  bottleGreenEnamel: finish(0x133526, 0.11, 0.22),
  emeraldLacquer: finish(0x1B4934, 0.13, 0.28),
  ivoryEnamel: finish(0xE6DEC9, 0.24, 0.18),
  flameBluedSteel: finish(0x1C50A6, 0.115, 0.97),
  deepCobaltSteel: finish(0x12346D, 0.155, 0.95),
  darkWalnutTrim: finish(0x362014, 0.36, 0.12),
  honedSlateTrim: finish(0x22252C, 0.34, 0.24),
  brassChaton: finish(0xECCB7B, 0.095, 0.98),
} as const;

export interface MaterialLibrary {
  readonly alloyMaterial: THREE.MeshStandardMaterial;
  readonly guillocheMaterial: THREE.MeshStandardMaterial;
  readonly walnutMaterial: THREE.MeshStandardMaterial;
  readonly slateMaterial: THREE.MeshStandardMaterial;
  readonly rubyMaterial: THREE.MeshPhysicalMaterial;
  readonly sapphireMaterial: THREE.MeshPhysicalMaterial;
  readonly amberJewelMaterial: THREE.MeshPhysicalMaterial;
  readonly crystalRingMaterial: THREE.ShaderMaterial;
  readonly shadowCatcherMaterial: THREE.ShaderMaterial;
  readonly grainTexture: THREE.DataTexture;
  setNoirMix(mix: number): void;
  dispose(): void;
}

/**
 * Generates a 512x512 RGBA procedural horology surface texture:
 * - R: crisp fine machined grain
 * - G: anisotropic satinage brushing streaks
 * - B: 420 directional watchmaker lathe micro-scratches (bright glint + dark score)
 */
function createMicroScratchGrainMap(): THREE.DataTexture {
  const size = 512;
  const data = new Uint8Array(size * size * 4);
  let seed = 41923;
  const rand = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  for (let y = 0; y < size; y++) {
    // Coherent horizontal satin brushing streak bias per scanline
    const rowStreak = (rand() - 0.5) * 62;
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      data[idx] = Math.floor(rand() * 255);
      data[idx + 1] = Math.max(0, Math.min(255, Math.floor(128 + rowStreak + (rand() - 0.5) * 145)));
      data[idx + 2] = 128;
      data[idx + 3] = 255;
    }
  }

  // 420 fine directional watchmaker lathe & brushing micro-scratches
  for (let s = 0; s < 420; s++) {
    const sx = rand() * size;
    const sy = rand() * size;
    const len = 24 + rand() * 175;
    const slope = (rand() - 0.5) * 0.36;
    const bright = rand() > 0.46;
    const shade = bright ? 248 : 14;
    for (let d = 0; d < len; d++) {
      const px = Math.floor(sx + d) % size;
      const py = (Math.floor(sy + slope * d) + size * 4) % size;
      data[(py * size + px) * 4 + 2] = shade;
    }
  }

  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

function createGuillocheTextures(): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } {
  const size = 1024;
  const half = size / 2;

  const colCanvas = document.createElement("canvas");
  colCanvas.width = size;
  colCanvas.height = size;
  const ctx = colCanvas.getContext("2d")!;

  const bumpCanvas = document.createElement("canvas");
  bumpCanvas.width = size;
  bumpCanvas.height = size;
  const bctx = bumpCanvas.getContext("2d")!;

  // Rich champagne-silver guilloche annular field + deep Grand Feu bottle-green chapter ring
  const baseGrad = ctx.createRadialGradient(half, half, 40, half, half, half);
  baseGrad.addColorStop(0.0, "#151921");
  baseGrad.addColorStop(0.32, "#1C212A");
  baseGrad.addColorStop(0.36, "#D3C29D");
  baseGrad.addColorStop(0.76, "#B9A782");
  baseGrad.addColorStop(0.835, "#113022");
  baseGrad.addColorStop(1.0, "#0C2318");
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, size, size);

  bctx.fillStyle = "#808080";
  bctx.fillRect(0, 0, size, size);

  // High-relief engine-turned sunburst Clous-de-Paris / barleycorn guilloche waves
  const ringCount = 34;
  for (let rIdx = 0; rIdx < ringCount; rIdx++) {
    const r = 182 + rIdx * 6.8;
    const waveCount = 84;
    const phaseShift = (rIdx % 2) * (Math.PI / waveCount);

    ctx.beginPath();
    bctx.beginPath();
    for (let i = 0; i <= waveCount * 4; i++) {
      const a = (i / (waveCount * 4)) * Math.PI * 2;
      const ripple = Math.sin(a * waveCount + phaseShift) * 2.6;
      const px = half + Math.cos(a) * (r + ripple);
      const py = half + Math.sin(a) * (r + ripple);
      if (i === 0) {
        ctx.moveTo(px, py);
        bctx.moveTo(px, py);
      } else {
        ctx.lineTo(px, py);
        bctx.lineTo(px, py);
      }
    }
    ctx.strokeStyle = rIdx % 2 === 0 ? "rgba(44, 34, 18, 0.34)" : "rgba(255, 248, 228, 0.34)";
    ctx.lineWidth = 1.45;
    ctx.stroke();

    bctx.strokeStyle = rIdx % 2 === 0 ? "rgba(25, 25, 25, 0.72)" : "rgba(235, 235, 235, 0.72)";
    bctx.lineWidth = 2.0;
    bctx.stroke();
  }

  // Fine radial sunburst engine-turned flutes
  for (let i = 0; i < 180; i++) {
    const a = (i / 180) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(half + Math.cos(a) * 182, half + Math.sin(a) * 182);
    ctx.lineTo(half + Math.cos(a) * 414, half + Math.sin(a) * 414);
    ctx.strokeStyle = i % 2 === 0 ? "rgba(255, 247, 224, 0.14)" : "rgba(32, 24, 14, 0.16)";
    ctx.lineWidth = 1.0;
    ctx.stroke();

    bctx.beginPath();
    bctx.moveTo(half + Math.cos(a) * 182, half + Math.sin(a) * 182);
    bctx.lineTo(half + Math.cos(a) * 414, half + Math.sin(a) * 414);
    bctx.strokeStyle = i % 2 === 0 ? "rgba(215, 215, 215, 0.25)" : "rgba(45, 45, 45, 0.25)";
    bctx.lineWidth = 1.0;
    bctx.stroke();
  }

  // Concentric engraved gold chapter fillets
  for (const [rad, lw, stroke] of [
    [182, 3.2, "#E7C578"],
    [414, 3.4, "#E7C578"],
    [428, 1.6, "rgba(232,198,122,0.72)"],
    [494, 2.4, "rgba(232,198,122,0.82)"],
  ] as const) {
    ctx.beginPath();
    ctx.arc(half, half, rad, 0, Math.PI * 2);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lw;
    ctx.stroke();
  }

  // 60 precision railway minute ticks on Grand Feu bottle-green enamel
  for (let m = 0; m < 60; m++) {
    const a = (m / 60) * Math.PI * 2 - Math.PI / 2;
    const isMajor = m % 5 === 0;
    const r0 = isMajor ? 429 : 434;
    const r1 = isMajor ? 448 : 444;
    ctx.beginPath();
    ctx.moveTo(half + Math.cos(a) * r0, half + Math.sin(a) * r0);
    ctx.lineTo(half + Math.cos(a) * r1, half + Math.sin(a) * r1);
    ctx.strokeStyle = isMajor ? "#F7DE9E" : "rgba(236, 212, 156, 0.68)";
    ctx.lineWidth = isMajor ? 2.8 : 1.35;
    ctx.stroke();
  }

  // Classic Swiss Roman numerals (100% locale-neutral horology — XII dead-center at 12 o'clock!)
  const numerals = ["XII", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI"];
  ctx.font = "700 31px Georgia, 'Times New Roman', serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#FCE4A6";
  for (let h = 0; h < 12; h++) {
    const a = (h / 12) * Math.PI * 2 - Math.PI / 2;
    const tx = half + Math.cos(a) * 468;
    const ty = half + Math.sin(a) * 468;
    ctx.save();
    ctx.translate(tx, ty);
    ctx.rotate(a + Math.PI / 2);
    ctx.fillText(numerals[h]!, 0, 0);
    ctx.restore();
  }

  const map = new THREE.CanvasTexture(colCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;

  const bumpMap = new THREE.CanvasTexture(bumpCanvas);
  bumpMap.anisotropy = 8;
  return { map, bumpMap };
}

function createWalnutTextures(): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } {
  const w = 1024;
  const h = 512;
  const colCanvas = document.createElement("canvas");
  colCanvas.width = w;
  colCanvas.height = h;
  const ctx = colCanvas.getContext("2d")!;

  const bumpCanvas = document.createElement("canvas");
  bumpCanvas.width = w;
  bumpCanvas.height = h;
  const bctx = bumpCanvas.getContext("2d")!;

  ctx.fillStyle = "#351F13";
  ctx.fillRect(0, 0, w, h);
  bctx.fillStyle = "#808080";
  bctx.fillRect(0, 0, w, h);

  for (let y = 0; y < h; y++) {
    const wave =
      Math.sin(y * 0.044) * 0.5 +
      Math.sin(y * 0.135 + Math.cos(y * 0.016) * 4.0) * 0.35 +
      Math.sin(y * 0.31) * 0.15;
    const shade = Math.floor(34 + wave * 17);
    const r = Math.min(255, Math.max(16, shade + 24));
    const g = Math.min(255, Math.max(10, Math.floor(shade * 0.60) + 7));
    const b = Math.min(255, Math.max(6, Math.floor(shade * 0.36) + 3));
    ctx.fillStyle = `rgb(${r},${g},${b})`;
    ctx.fillRect(0, y, w, 1);

    const bv = Math.floor(128 + wave * 32);
    bctx.fillStyle = `rgb(${bv},${bv},${bv})`;
    bctx.fillRect(0, y, w, 1);
  }

  let s = 7731;
  const rnd = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let i = 0; i < 520; i++) {
    const px = rnd() * w;
    const py = rnd() * h;
    const len = 45 + rnd() * 230;
    const dark = rnd() > 0.26;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.quadraticCurveTo(px + len * 0.5, py + (rnd() - 0.5) * 12, px + len, py + (rnd() - 0.5) * 6);
    ctx.strokeStyle = dark ? "rgba(14, 7, 3, 0.48)" : "rgba(128, 82, 46, 0.24)";
    ctx.lineWidth = 0.8 + rnd() * 1.9;
    ctx.stroke();

    bctx.beginPath();
    bctx.moveTo(px, py);
    bctx.quadraticCurveTo(px + len * 0.5, py + (rnd() - 0.5) * 10, px + len, py);
    bctx.strokeStyle = dark ? "rgba(35,35,35,0.45)" : "rgba(190,190,190,0.24)";
    bctx.lineWidth = 1.0;
    bctx.stroke();
  }

  const map = new THREE.CanvasTexture(colCanvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;

  const bumpMap = new THREE.CanvasTexture(bumpCanvas);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.anisotropy = 8;
  return { map, bumpMap };
}

function createSlateTexture(): THREE.CanvasTexture {
  const size = 512;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#20242B";
  ctx.fillRect(0, 0, size, size);

  let s = 9187;
  const rnd = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let i = 0; i < 720; i++) {
    const x = rnd() * size;
    const y = rnd() * size;
    const rx = 10 + rnd() * 64;
    const ry = 4 + rnd() * 24;
    const light = rnd() > 0.5;
    ctx.fillStyle = light ? "rgba(86, 94, 108, 0.085)" : "rgba(8, 10, 14, 0.12)";
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, (rnd() - 0.5) * 0.4, 0, Math.PI * 2);
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/**
 * Injects strong shadow-masked indirect IBL darkening so shadows inside horological
 * crevices stay deep, sculpted, and photographic instead of glowing from envMap.
 */
function attachShadowMaskedIbl(
  material: THREE.MeshStandardMaterial,
  diffuseFloor = 0.20,
  specFloor = 0.28,
): void {
  const prev = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    prev(shader, renderer);
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <shadowmap_pars_fragment>",
        `#include <shadowmap_pars_fragment>
#include <shadowmask_pars_fragment>`,
      )
      .replace(
        "#include <lights_fragment_end>",
        `#include <lights_fragment_end>
float pmShade = getShadowMask();
reflectedLight.indirectDiffuse *= mix(${diffuseFloor.toFixed(2)}, 1.0, pmShade);
reflectedLight.indirectSpecular *= mix(${specFloor.toFixed(2)}, 1.0, pmShade);`,
      );
  };
}

/**
 * Ultra-clear optical Fresnel Sapphire Dome shader:
 * - Zero foggy diffuse haze straight-on (underlying jewels, iris & blued hands stay 100% sharp!)
 * - Crisp physical grazing-angle Fresnel rim + dual Leica studio softbox specular glints!
 */
function createOpticalSapphireDomeMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.FrontSide,
    uniforms: {},
    vertexShader: `varying vec3 vWorldNormal;
varying vec3 vViewDir;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  vViewDir = normalize(cameraPosition - wp.xyz);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`,
    fragmentShader: `varying vec3 vWorldNormal;
varying vec3 vViewDir;
void main() {
  vec3 N = normalize(vWorldNormal);
  vec3 V = normalize(vViewDir);
  float ndotv = clamp(abs(dot(N, V)), 0.0, 1.0);
  // Crystal clear in center, razor crisp grazing rim reflection
  float fresnel = pow(1.0 - ndotv, 4.2);

  // Two razor-sharp studio softbox catchlights across the curved sapphire dome
  vec3 L1 = normalize(vec3(-0.48, 0.66, 0.58));
  vec3 L2 = normalize(vec3(0.56, 0.34, 0.75));
  vec3 H1 = normalize(L1 + V);
  vec3 H2 = normalize(L2 + V);
  float spec1 = pow(max(dot(N, H1), 0.0), 190.0) * 1.15;
  float spec2 = pow(max(dot(N, H2), 0.0), 260.0) * 0.72;

  vec3 rimTint = vec3(0.76, 0.88, 1.0) * fresnel * 0.42;
  vec3 specCol = vec3(1.0, 0.98, 0.94) * spec1 + vec3(0.88, 0.95, 1.0) * spec2;
  vec3 finalCol = rimTint + specCol;
  float alpha = clamp(fresnel * 0.38 + spec1 * 0.92 + spec2 * 0.82, 0.0, 0.88);
  gl_FragColor = vec4(finalCol, alpha);
}`,
  });
}

export function createMaterialLibrary(): MaterialLibrary {
  const grainTexture = createMicroScratchGrainMap();
  const guilloche = createGuillocheTextures();
  const walnut = createWalnutTextures();
  const slateTex = createSlateTexture();

  const noirUniform = { value: 0.0 };

  // Master batched Swiss alloy shader:
  // - Enhanced directional lathe brushing + 420 hairline micro-scratches + warm bronze patina
  // - Deep shadow-masked indirect IBL darkening for sculptural Leica crevice blackening
  const alloyMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    metalness: 1,
    roughness: 1,
  });

  alloyMaterial.onBeforeCompile = (shader) => {
    shader.uniforms.grainMap = { value: grainTexture };
    shader.uniforms.uNoirMix = noirUniform;

    shader.vertexShader =
      `attribute vec2 alloy;
varying vec2 vAlloy;
varying vec3 vNatural;
` +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
vNatural = position;
vAlloy = alloy;`,
      );

    shader.fragmentShader =
      `uniform sampler2D grainMap;
uniform float uNoirMix;
varying vec2 vAlloy;
varying vec3 vNatural;
` +
      shader.fragmentShader
        .replace(
          "#include <shadowmap_pars_fragment>",
          `#include <shadowmap_pars_fragment>
#include <shadowmask_pars_fragment>`,
        )
        .replace(
          "#include <lights_fragment_end>",
          `#include <lights_fragment_end>
float pmShade = getShadowMask();
float diffFloor = mix(0.18, 0.12, uNoirMix);
float specFloor = mix(0.24, 0.18, uNoirMix);
reflectedLight.indirectDiffuse *= mix(diffFloor, 1.0, pmShade);
reflectedLight.indirectSpecular *= mix(specFloor, 1.0, pmShade);`,
        )
        .replace(
          "#include <roughnessmap_fragment>",
          `vec2 pmCoord = vNatural.xy + vec2(0.47, -0.69) * vNatural.z;
vec3 pmGrain = texture2D(grainMap, pmCoord * 0.0046).rgb - 0.5;
// Strong anisotropic directional lathe satinage + radial watchmaking sheen
float pmBrush = texture2D(grainMap, pmCoord * vec2(0.00052, 0.0095)).g - 0.5;
float pmCrossBrush = texture2D(grainMap, pmCoord * vec2(0.0078, 0.00062)).g - 0.5;
float pmPatina = texture2D(grainMap, pmCoord * 0.00032).r - 0.5;
float pmScratch = pmGrain.b;
// Rich artisanal micro-patina & directional lathe grain modulation
diffuseColor.rgb *= 1.0 + 0.088 * pmGrain.r + 0.115 * pmBrush + 0.042 * pmCrossBrush + 0.085 * pmPatina + 0.34 * pmScratch;
// Subtle warm bronze aging tint in darker patina bands
diffuseColor.rgb *= mix(vec3(0.96, 0.94, 0.90), vec3(1.03, 1.02, 1.00), pmPatina + 0.5);
float roughnessFactor = clamp(vAlloy.x * 0.84 + pmGrain.g * 0.075 + pmBrush * 0.085 + 0.165 * pmScratch + 0.068 * pmPatina, 0.075, 0.68);`,
        )
        .replace("#include <metalnessmap_fragment>", "float metalnessFactor = vAlloy.y;");
  };

  const guillocheMaterial = new THREE.MeshStandardMaterial({
    map: guilloche.map,
    bumpMap: guilloche.bumpMap,
    bumpScale: 1.9,
    metalness: 0.76,
    roughness: 0.22,
  });
  attachShadowMaskedIbl(guillocheMaterial, 0.20, 0.28);

  const walnutMaterial = new THREE.MeshStandardMaterial({
    map: walnut.map,
    bumpMap: walnut.bumpMap,
    bumpScale: 1.3,
    metalness: 0.08,
    roughness: 0.28,
  });
  attachShadowMaskedIbl(walnutMaterial, 0.20, 0.28);

  const slateMaterial = new THREE.MeshStandardMaterial({
    map: slateTex,
    bumpMap: slateTex,
    bumpScale: 0.85,
    metalness: 0.18,
    roughness: 0.34,
  });
  attachShadowMaskedIbl(slateMaterial, 0.20, 0.28);

  // Rich Burmese pigeon-blood synthetic corundum ruby (deep crimson, never overexposed pink-white!)
  const rubyMaterial = new THREE.MeshPhysicalMaterial({
    color: 0x9C0C2C,
    emissive: 0x5E0418,
    emissiveIntensity: 0.28,
    roughness: 0.04,
    metalness: 0.04,
    clearcoat: 1.0,
    clearcoatRoughness: 0.02,
    ior: 1.77,
    reflectivity: 1.0,
  });

  const sapphireMaterial = new THREE.MeshPhysicalMaterial({
    color: 0x1A68EC,
    emissive: 0x0C3BA2,
    emissiveIntensity: 0.48,
    roughness: 0.045,
    metalness: 0.05,
    clearcoat: 1.0,
    clearcoatRoughness: 0.02,
    ior: 1.77,
    reflectivity: 1.0,
  });

  const amberJewelMaterial = new THREE.MeshPhysicalMaterial({
    color: 0xF2A62C,
    emissive: 0xC46E0D,
    emissiveIntensity: 0.52,
    roughness: 0.05,
    metalness: 0.08,
    clearcoat: 1.0,
    clearcoatRoughness: 0.025,
    ior: 1.66,
  });

  const crystalRingMaterial = createOpticalSapphireDomeMaterial();

  // Dual-mood Exhibition Tabletop Surface directly beneath the 4 turned brass plinth feet:
  // - Gallery Stone mode: seamless deep grounded contact shadow
  // - Obsidian Noir mode: real polished black obsidian exhibition tabletop with tight 4-foot contact AO
  //   & subtle warm brass/walnut surface sheen reflection (NEVER floating in void!)
  const shadowCatcherMaterial = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uNoirMix: noirUniform,
    },
    vertexShader: `varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`,
    fragmentShader: `varying vec2 vUv;
uniform float uNoirMix;

float footShadow(vec2 uv, vec2 center) {
  vec2 d = (uv - center) * vec2(14.0, 12.0);
  return exp(-dot(d, d) * 2.2);
}

void main() {
  vec2 p = (vUv - 0.5) * 2.0;

  // Tight grounded contact shadow directly beneath the 4 turned brass plinth feet
  float f1 = footShadow(vUv, vec2(0.24, 0.31));
  float f2 = footShadow(vUv, vec2(0.76, 0.31));
  float f3 = footShadow(vUv, vec2(0.24, 0.69));
  float f4 = footShadow(vUv, vec2(0.76, 0.69));
  float feetAO = clamp(f1 + f2 + f3 + f4, 0.0, 1.0);

  vec2 rect = max(abs(p) - vec2(0.51, 0.35), 0.0);
  float dRect = length(rect);
  float coreShadow = exp(-dRect * 7.8);
  float widePenumbra = exp(-dot(p * vec2(1.02, 1.28), p * vec2(1.02, 1.28)) * 2.3);
  float dirShadow = exp(-dot((p - vec2(-0.11, -0.08)) * vec2(1.12, 1.42), (p - vec2(-0.11, -0.08)) * vec2(1.12, 1.42)) * 2.8);
  float shadowMask = clamp(coreShadow * 0.68 + feetAO * 0.55 + widePenumbra * 0.24 + dirShadow * 0.24, 0.0, 0.92);

  // Gallery mode (uNoirMix = 0): clean transparent shadow catcher over warm stone floor
  float edgeFade = 1.0 - smoothstep(0.68, 1.0, length(p));
  vec3 galleryCol = vec3(0.035, 0.032, 0.028);
  float galleryAlpha = shadowMask * edgeFade * 0.90;

  // Obsidian Noir mode (uNoirMix = 1): real polished black obsidian exhibition table deck!
  // Features subtle overhead cool-slate specular reflection pool, warm brass plinth bounce & pitch-black contact AO!
  float tableRad = 1.0 - smoothstep(0.22, 0.98, length(p * vec2(0.95, 1.15)));
  float sheenPool = exp(-dot((p - vec2(0.0, -0.05)) * vec2(0.92, 1.35), (p - vec2(0.0, -0.05)) * vec2(0.92, 1.35)) * 1.45);
  float frontReflect = exp(-dot((p - vec2(0.0, 0.42)) * vec2(1.25, 3.2), (p - vec2(0.0, 0.42)) * vec2(1.25, 3.2)) * 2.4);
  // Subtle polished obsidian horizon band & walnut/gold soft reflection glow on the glossy dark tabletop
  vec3 obsidianSurface = vec3(0.032, 0.040, 0.058) + vec3(0.075, 0.088, 0.115) * sheenPool;
  obsidianSurface += vec3(0.11, 0.075, 0.038) * frontReflect * (1.0 - coreShadow * 0.72);
  // Darken cleanly where the plinth & 4 brass feet press solidly onto the black obsidian tabletop
  obsidianSurface *= mix(1.0, 0.04, clamp(coreShadow * 0.85 + feetAO * 0.92, 0.0, 0.96));
  // Subtle crisp tabletop front beveled specular edge line
  float edgeHighlight = exp(-pow((p.y - 0.76) * 26.0, 2.0)) * (1.0 - smoothstep(0.55, 0.96, abs(p.x)));
  obsidianSurface += vec3(0.14, 0.16, 0.21) * edgeHighlight;
  float noirAlpha = clamp(tableRad * 0.94 + shadowMask * 0.45, 0.0, 0.96) * (1.0 - smoothstep(0.84, 1.0, length(p)));

  vec3 finalCol = mix(galleryCol, obsidianSurface, uNoirMix);
  float finalAlpha = mix(galleryAlpha, noirAlpha, uNoirMix);
  gl_FragColor = vec4(finalCol, finalAlpha);
}`,
  });

  return {
    alloyMaterial,
    guillocheMaterial,
    walnutMaterial,
    slateMaterial,
    rubyMaterial,
    sapphireMaterial,
    amberJewelMaterial,
    crystalRingMaterial,
    shadowCatcherMaterial,
    grainTexture,
    setNoirMix(mix: number) {
      noirUniform.value = THREE.MathUtils.clamp(mix, 0, 1);
    },
    dispose() {
      grainTexture.dispose();
      guilloche.map.dispose();
      guilloche.bumpMap.dispose();
      walnut.map.dispose();
      walnut.bumpMap.dispose();
      slateTex.dispose();
      alloyMaterial.dispose();
      guillocheMaterial.dispose();
      walnutMaterial.dispose();
      slateMaterial.dispose();
      rubyMaterial.dispose();
      sapphireMaterial.dispose();
      amberJewelMaterial.dispose();
      crystalRingMaterial.dispose();
      shadowCatcherMaterial.dispose();
    },
  };
}
