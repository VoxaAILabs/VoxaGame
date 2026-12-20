import * as THREE from "three";

export interface AlloySpec {
  readonly color: THREE.Color;
  readonly roughness: number;
  readonly metalness: number;
}

function alloy(hex: number, roughness = 0.28, metalness = 0.94): AlloySpec {
  return { color: new THREE.Color(hex), roughness, metalness };
}

/**
 * Leica 100mm APO-Macro restrained Swiss haute-horlogerie metallic palette.
 * Deliberately desaturated, photographic light-to-dark metal progression:
 * brushed German silver, machined titanium steel, deep charcoal gunmetal,
 * muted antique brass/oiled bronze, midnight flame-blued steel, and honed Belgian slate.
 */
export const ALLOYS = {
  // Bright neutral & warm brushed metals
  mirrorSteel: alloy(0xF2F4F6, 0.13, 0.95),
  brightSilver: alloy(0xE8E5DF, 0.21, 0.93),
  germanSilver: alloy(0xD2CCB9, 0.31, 0.78),
  champagneSilver: alloy(0xDDD6C5, 0.26, 0.80),
  frostedNickel: alloy(0xE4DFD4, 0.32, 0.68),
  titaniumSteel: alloy(0xB7BCC2, 0.24, 0.94),
  satinSteel: alloy(0xC6C3BC, 0.26, 0.93),
  machinedSteel: alloy(0x9BA0A6, 0.25, 0.94),
  coolSteel: alloy(0x7B848E, 0.25, 0.94),

  // Deep structural dark steels
  gunmetal: alloy(0x525760, 0.29, 0.93),
  charcoalSteel: alloy(0x363A42, 0.28, 0.93),
  darkIron: alloy(0x282D35, 0.24, 0.92),
  oxideBlack: alloy(0x1B1E24, 0.25, 0.84),
  combTroughBlack: alloy(0x0E1014, 0.52, 0.28),

  // Restrained warm alloys (antique brass, oiled bronze, copper hairsprings)
  antiqueBrass: alloy(0xBA9B68, 0.29, 0.93),
  champagneBronze: alloy(0xA9906C, 0.31, 0.92),
  agedBronze: alloy(0x8C5A38, 0.33, 0.92),
  burnishedCopper: alloy(0xB86F42, 0.26, 0.94),
  darkUmber: alloy(0x503A2B, 0.35, 0.90),

  // Signature horological flame-blued steel (screws, balance, hands, clutch accents)
  bluedSteel: alloy(0x1B365D, 0.20, 0.94),
  bluedSteelBright: alloy(0x264B80, 0.18, 0.95),

  // Subtle dark enameled internal structural ring accents
  deepSlateGreen: alloy(0x193125, 0.26, 0.48),

  // Minimal museum exhibition plinth materials
  matteSlate: alloy(0x23262C, 0.56, 0.18),
  anodizedAlum: alloy(0x2E333B, 0.40, 0.74),
  ivoryScale: alloy(0xDDD7CA, 0.34, 0.45),
} as const;

export type AlloyKey = keyof typeof ALLOYS;

function createProceduralGrainTexture(): THREE.DataTexture {
  let seed = 419;
  const rand = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const size = 512;
  const buf = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const p = i * 4;
    buf[p] = Math.floor(rand() * 255);
    buf[p + 1] = Math.floor(rand() * 255);
    buf[p + 2] = 128;
    buf[p + 3] = 255;
  }

  // 190 fine directional watchmaker machining/brushing micro-scratches in B channel
  for (let s = 0; s < 190; s++) {
    const x0 = rand() * size;
    const y0 = rand() * size;
    const len = 24 + rand() * 140;
    const slope = (rand() - 0.5) * 0.46;
    const val = rand() > 0.5 ? 238 : 26;
    for (let d = 0; d < len; d++) {
      const xi = ((Math.floor(x0 + d) % size) + size) % size;
      const yi = ((Math.floor(y0 + slope * d) % size) + size) % size;
      buf[(yi * size + xi) * 4 + 2] = val;
    }
  }

  const tex = new THREE.DataTexture(buf, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

function patchMachinedMetalShader(
  mat: THREE.MeshStandardMaterial,
  grainMap: THREE.DataTexture,
  useVertexAlloy: boolean,
): void {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.grainMap = { value: grainMap };
    shader.vertexShader =
      (useVertexAlloy ? "attribute vec2 alloy;\nvarying vec2 vAlloy;\n" : "") +
      "varying vec3 vNatural;\n" +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        vNatural = position;
        ${useVertexAlloy ? "vAlloy = alloy;" : ""}`,
      );

    shader.fragmentShader =
      "uniform sampler2D grainMap;\n" +
      (useVertexAlloy ? "varying vec2 vAlloy;\n" : "") +
      "varying vec3 vNatural;\n" +
      shader.fragmentShader
        .replace(
          "#include <shadowmap_pars_fragment>",
          `#include <shadowmap_pars_fragment>
          #include <shadowmask_pars_fragment>`,
        )
        .replace(
          "#include <lights_fragment_end>",
          `#include <lights_fragment_end>
          float shade = getShadowMask();
          reflectedLight.indirectDiffuse *= mix(0.30, 1.0, shade);
          reflectedLight.indirectSpecular *= mix(0.42, 1.0, shade);`,
        )
        .replace(
          "#include <roughnessmap_fragment>",
          `vec2 coord = vNatural.xy + vec2(0.43, -0.71) * vNatural.z;
          vec3 gr = texture2D(grainMap, coord * 0.0033).rgb - 0.5;
          float brush = texture2D(grainMap, coord * vec2(0.00048, 0.0062)).r - 0.5;
          float patina = texture2D(grainMap, coord * 0.00022).r - 0.5;
          diffuseColor.rgb *= 1.0 + 0.062 * gr.r + 0.066 * brush + 0.055 * patina + 0.21 * gr.b;
          float baseRough = ${useVertexAlloy ? "vAlloy.x" : "roughness"};
          float roughnessFactor = clamp(baseRough * 0.87 + gr.g * 0.06 + brush * 0.056 + 0.13 * gr.b + 0.046 * patina, 0.11, 0.62);`,
        )
        .replace(
          "#include <metalnessmap_fragment>",
          useVertexAlloy
            ? "float metalnessFactor = vAlloy.y;"
            : "#include <metalnessmap_fragment>",
        );
  };
  mat.customProgramCacheKey = () =>
    useVertexAlloy ? "atelier-batched-alloy-v2" : "atelier-instance-steel-v2";
}

export interface StudioMaterialLibrary {
  readonly batchedMetal: THREE.MeshStandardMaterial;
  readonly combTineMetal: THREE.MeshStandardMaterial;
  readonly chainCopperMetal: THREE.MeshStandardMaterial;
  readonly chainSteelMetal: THREE.MeshStandardMaterial;
  readonly rubyCorundum: THREE.MeshPhysicalMaterial;
  readonly interactiveBrass: THREE.MeshStandardMaterial;
  readonly interactiveBlued: THREE.MeshStandardMaterial;
  readonly floorShadowMat: THREE.ShadowMaterial;
  readonly obsidianReflectMat: THREE.MeshStandardMaterial;
  setClimaxGlow(level: number): void;
  setObsidianMix(mix: number): void;
  dispose(): void;
}

export function createStudioMaterialLibrary(): StudioMaterialLibrary {
  const grainMap = createProceduralGrainTexture();

  // Primary batched assembly material (reads per-vertex color + alloy(roughness, metalness))
  const batchedMetal = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    metalness: 1.0,
    roughness: 1.0,
  });
  patchMachinedMetalShader(batchedMetal, grainMap, true);

  // Polished tapered steel musical comb tines (razor-honed Swiss spring steel + subtle warm pluck pulse)
  const combTineMetal = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    metalness: 0.95,
    roughness: 0.145,
  });
  patchMachinedMetalShader(combTineMetal, grainMap, false);

  // Instanced closed-loop roller chain materials
  const chainCopperMetal = new THREE.MeshStandardMaterial({
    color: 0xB87A4A,
    metalness: 0.93,
    roughness: 0.25,
  });
  patchMachinedMetalShader(chainCopperMetal, grainMap, false);

  const chainSteelMetal = new THREE.MeshStandardMaterial({
    color: 0x8F959C,
    metalness: 0.94,
    roughness: 0.24,
  });
  patchMachinedMetalShader(chainSteelMetal, grainMap, false);

  // Faceted deep pigeon-blood corundum ruby jewel bearings (high-IOR clearcoat pinpoint specular + deep internal fire, zero neon!)
  const rubyCorundum = new THREE.MeshPhysicalMaterial({
    color: 0x78071B,
    roughness: 0.042,
    metalness: 0.04,
    clearcoat: 1.0,
    clearcoatRoughness: 0.022,
    reflectivity: 1.0,
    ior: 1.77,
    specularIntensity: 1.0,
    specularColor: new THREE.Color(0xFFE2E8),
    sheen: 0.36,
    sheenRoughness: 0.16,
    sheenColor: new THREE.Color(0xBC1030),
    envMapIntensity: 2.25,
    emissive: new THREE.Color(0x420410),
    emissiveIntensity: 0.04,
  });

  // Dedicated interactive clutch/pin materials for crisp hover feedback
  const interactiveBrass = new THREE.MeshStandardMaterial({
    color: 0xC6A66D,
    metalness: 0.93,
    roughness: 0.23,
    emissive: new THREE.Color(0x000000),
    emissiveIntensity: 0,
  });
  patchMachinedMetalShader(interactiveBrass, grainMap, false);

  const interactiveBlued = new THREE.MeshStandardMaterial({
    color: 0x204274,
    metalness: 0.95,
    roughness: 0.17,
    emissive: new THREE.Color(0x000000),
    emissiveIntensity: 0,
  });
  patchMachinedMetalShader(interactiveBlued, grainMap, false);

  // Subtle gallery studio contact shadow receiver beneath the exhibition plinth
  const floorShadowMat = new THREE.ShadowMaterial({
    color: 0x16181C,
    opacity: 0.16,
  });

  // Soft radial-feathered alpha map for seamless Obsidian gallery floor sheen (RGB carries alphaMap luminance!)
  const radSize = 256;
  const radBuf = new Uint8Array(radSize * radSize * 4);
  for (let y = 0; y < radSize; y++) {
    for (let x = 0; x < radSize; x++) {
      const nx = (x / (radSize - 1)) * 2 - 1;
      const ny = (y / (radSize - 1)) * 2 - 1;
      const d = Math.hypot(nx, ny);
      // Smooth cubic feather reaching exact 0 well inside radius (d >= 0.78) -> zero hard edges from any angle!
      const u = Math.max(0, Math.min(1, 1 - d / 0.78));
      const a = u * u * (3 - 2 * u) * u;
      const byte = Math.round(a * 255);
      const p = (y * radSize + x) * 4;
      radBuf[p] = byte;
      radBuf[p + 1] = byte;
      radBuf[p + 2] = byte;
      radBuf[p + 3] = 255;
    }
  }
  const radialAlphaMap = new THREE.DataTexture(radBuf, radSize, radSize, THREE.RGBAFormat);
  radialAlphaMap.minFilter = THREE.LinearFilter;
  radialAlphaMap.magFilter = THREE.LinearFilter;
  radialAlphaMap.needsUpdate = true;

  // Subtle obsidian dark-mirror tabletop plane visible in Obsidian Dark Gallery mode
  const obsidianReflectMat = new THREE.MeshStandardMaterial({
    color: 0x11141B,
    metalness: 0.58,
    roughness: 0.28,
    alphaMap: radialAlphaMap,
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
  });

  return {
    batchedMetal,
    combTineMetal,
    chainCopperMetal,
    chainSteelMetal,
    rubyCorundum,
    interactiveBrass,
    interactiveBlued,
    floorShadowMat,
    obsidianReflectMat,
    setClimaxGlow(level: number) {
      const clamped = Math.max(0, Math.min(1, level));
      // Restrained golden-ruby inner lustre during harmonic resonance climax
      rubyCorundum.emissive.setRGB(
        0.26 + clamped * 0.44,
        0.02 + clamped * 0.14,
        0.06 + clamped * 0.04,
      );
      rubyCorundum.emissiveIntensity = 0.04 + clamped * 0.28;
    },
    setObsidianMix(mix: number) {
      const m = Math.max(0, Math.min(1, mix));
      floorShadowMat.opacity = 0.16 * (1 - m * 0.45);
      obsidianReflectMat.opacity = m * 0.46;
    },
    dispose() {
      grainMap.dispose();
      radialAlphaMap.dispose();
      batchedMetal.dispose();
      combTineMetal.dispose();
      chainCopperMetal.dispose();
      chainSteelMetal.dispose();
      rubyCorundum.dispose();
      interactiveBrass.dispose();
      interactiveBlued.dispose();
      floorShadowMat.dispose();
      obsidianReflectMat.dispose();
    },
  };
}
