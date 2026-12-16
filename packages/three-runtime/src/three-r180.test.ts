import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as THREE from "three";
import * as webgpu from "three/webgpu";
import * as tsl from "three/tsl";
import { ssr } from "three/addons/tsl/display/SSRNode.js";
import * as modules from "./webgpu-modules.js";
import { createWebGpuPostProcessing, createWebGpuReflectorNode } from "./render-webgpu.js";
import { createCelLightingController, createStylizedCelMaterial } from "./cel-material.js";
import { createWindowFacadeMaterial } from "./facade-material.js";
import { createOrganicFoliageMaterial, createPainterlyTerrainShaderMaterial } from "./procedural-foliage.js";
import { createSculptedPbrMaterial, createSculptedRimMaterial } from "./procedural-sculpt.js";
import { applyCharacterRimReadability } from "./render-pipeline.js";
import { applyContrastPreservingStylizedRim } from "./hero-presentation-utils.js";
import { createCraftMaterial } from "./craft/procedural-materials.js";
import { ContactBus } from "./contact-bus.js";
import { createContactVfxSystem } from "./vfx-audio.js";
import { createCombatImpactVfxPool } from "./combat-juice.js";

const templates = "../../engines/three-3d/templates/";
const website = "../../../website/game/nightline/assets/main.js";

// Check the actual replacement targets, including private hooks in the games.
// A chunk may still exist in ShaderChunk after disappearing from a material.
const sources = {
  "cel-material": ["toon"],
  "path-surface": ["toon", "standard", "physical"],
  "procedural-foliage": ["lambert"],
  "procedural-sculpt": ["phong", "standard"],
  "facade-material": ["physical", "standard"],
  "hero-presentation-utils": ["standard", "physical"],
  "render-pipeline": ["standard", "physical"],
  "craft/procedural-materials": ["standard"],
  "combat-juice": ["basic"],
  "vfx-audio": ["basic"],
  [templates + "reedlight-post/src/game/scenery"]: ["standard"],
  [templates + "reedlight-post/src/game/capy"]: ["physical"],
  [templates + "unbound-nightline/src/city"]: ["physical", "standard"],
  [templates + "runespire-vale/src/render/textures"]: ["phong", "lambert", "basic"],
  [templates + "runespire-vale/src/render/procedural-rig"]: ["phong"],
  [templates + "runespire-vale/src/render/arena-world"]: ["lambert"],
  [website]: ["physical", "standard"],
} as const;

describe("Three r180 shader injection", () => {
  it.each(Object.entries(sources))("%s matches real ShaderChunk and ShaderLib anchors", (file, materials) => {
    const source = readFileSync(new URL(file === website ? file : file + ".ts", import.meta.url), "utf8");
    const anchors = [...source.matchAll(/\.replace\(\s*["'](#include <(\w+)>)["']/g)];
    expect(anchors.length).toBeGreaterThan(0);
    for (const match of anchors) {
      const [, include, name] = match;
      expect(THREE.ShaderChunk[name as keyof typeof THREE.ShaderChunk], include).toBeTruthy();
      const before = source.slice(0, match.index);
      const stage = before.lastIndexOf("vertexShader") > before.lastIndexOf("fragmentShader")
        ? "vertexShader" : "fragmentShader";
      for (const material of materials) {
        if (file === "procedural-sculpt") {
          const pbr = before.includes("export function createSculptedPbrMaterial");
          if (material !== (pbr ? "standard" : "phong")) continue;
        }
        expect(THREE.ShaderLib[material][stage].split(include!).length, material + "." + stage + " " + include).toBe(2);
      }
    }
  });

  it("ships the same core in the independently built Nightline embed", () => {
    const bundle = readFileSync(new URL(website, import.meta.url), "utf8");
    const revisions = [...bundle.matchAll(/window\.__THREE__\s*=\s*["'`](\d+)["'`]/g)];
    expect(revisions.map(match => match[1])).toEqual([THREE.REVISION]);
  });

  it("executes the material hooks on unmodified library sources, including chained rim and fade effects", () => {
    function check(material: THREE.Material, type: keyof typeof THREE.ShaderLib, ...markers: string[]) {
      const { vertexShader, fragmentShader } = THREE.ShaderLib[type];
      const shader = { uniforms: {}, vertexShader, fragmentShader } as THREE.WebGLProgramParametersWithUniforms;
      material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
      for (const marker of markers) expect(shader.vertexShader + shader.fragmentShader, type + ": " + marker).toContain(marker);
      return shader;
    }
    const cel = createStylizedCelMaterial({ color: 0xffffff });
    const shader = check(cel, "toon", "vCelUv = uv", "RE_Direct_Toon", "vec3 carP", "float fogAmt");
    // The road hook runs after the toon hook and replaces two generated lines.
    expect(shader.fragmentShader).toContain("uniform float uSpecStrength;");
    expect(shader.fragmentShader).toContain("vec3 specContrib = uSpecColor * specBand * uSpecStrength;");
    cel.dispose();
    const hero = applyCharacterRimReadability(new THREE.MeshStandardMaterial());
    applyContrastPreservingStylizedRim(hero, createCelLightingController());
    check(hero, "standard", "vHeroWorldNormal = normalize", "uHeroRimColor * rimBand", "uPmRimColor * pmRim");
    hero.dispose();
    const craft = createCraftMaterial({ recipe: "sunlit-craft-ceramic" });
    check(craft.material, "standard", "uCraftRimColor * cBand");
    craft.dispose();
    for (const quality of ["near", "distant"] as const) {
      const facade = createWindowFacadeMaterial({ quality });
      check(facade, quality === "near" ? "physical" : "standard", "vArchWorldPos =", "mullionMask", "roughnessFactor = mix", "float roomRnd");
      facade.dispose();
    }
    const leaves = createOrganicFoliageMaterial();
    check(leaves.material, "lambert", "float windT", "vOccluderHeroDelta =", "float occDist", "diffuseColor.rgb *= min");
    leaves.dispose();
    const terrain = createPainterlyTerrainShaderMaterial();
    check(terrain, "lambert", "vTerrainPlace = position", "vec3 tMarble");
    terrain.dispose();
    const rim = createSculptedRimMaterial();
    check(rim, "phong", "vSculptFinish =", "material.specularShininess =", "float scEdge", "float scPeak");
    rim.dispose();
    const pbr = createSculptedPbrMaterial();
    check(pbr, "standard", "vSculptFinish =", "roughnessFactor = mix", "metalnessFactor = mix", "float scEdge", "float scPeak");
    pbr.dispose();
    const scene = new THREE.Scene();
    const contacts = createContactVfxSystem(scene, new ContactBus());
    const impacts = createCombatImpactVfxPool(scene);
    expect(scene.children).toHaveLength(3);
    for (const mesh of scene.children) {
      const alpha = (mesh as THREE.Mesh).geometry.hasAttribute("particleAlpha") ? "vAlpha" : "vPmInstAlpha";
      check((mesh as THREE.Mesh<THREE.BufferGeometry, THREE.Material>).material, "basic", alpha + " =", "diffuseColor.a *= " + alpha);
    }
    contacts.dispose();
    impacts.dispose();
  });
});

describe("Three r180 WebGPU and TSL", () => {
  it("exposes only the selected bindings from one shared core", () => {
    expect(THREE.REVISION).toBe("180");
    expect(webgpu.Scene).toBe(THREE.Scene);
    const gpuNames = ["WebGPURenderer", "MeshStandardNodeMaterial", "MeshPhysicalNodeMaterial", "PostProcessing"] as const;
    const tslNames = ["pass", "reflector", "mrt", "output", "normalView", "positionViewDirection", "metalness", "roughness",
      "uv", "texture", "uniform", "float", "clamp", "dot", "pow", "sub", "add", "mul", "mix"] as const;
    expect(Object.keys(modules).sort()).toEqual([...gpuNames, ...tslNames].sort());
    for (const key of gpuNames) expect(modules[key]).toBe(webgpu[key]);
    for (const key of tslNames) expect(modules[key]).toBe(tsl[key]);
  });

  it("builds real reflector, MRT, SSR and bloom nodes without a GPU device", async () => {
    const mirror = await createWebGpuReflectorNode({ resolutionScale: 0.4 });
    expect(mirror.active).toBe(true);
    expect(mirror.node).toMatchObject({ reflector: { resolutionScale: 0.4, generateMipmaps: true } });
    mirror.dispose();

    const camera = new THREE.PerspectiveCamera();
    const renderer = new modules.WebGPURenderer({ canvas: {} as HTMLCanvasElement });
    let reflection: ReturnType<typeof ssr> | undefined;
    const post = await createWebGpuPostProcessing(renderer, new THREE.Scene(), camera, {
      enableSsr: true,
      loadSsr: async () => ({ ssr: (...args) => reflection = ssr(...args as Parameters<typeof ssr>) }),
    });
    expect(post.active).toBe(true);
    expect(post.ssrEnabled).toBe(true);
    expect(reflection?.camera).toBe(camera);
    expect(reflection?.roughnessNode).toBeNull();
    expect(post.bloomEnabled).toBe(true);
    const strength = post.bloomStrength;
    post.setReducedMotion(true);
    expect(post.bloomStrength).toBeCloseTo(strength * 0.55, 4);
    post.dispose();
    expect(post.active).toBe(false);
  });
});
