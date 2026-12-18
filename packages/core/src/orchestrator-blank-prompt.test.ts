import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DesignConstraintsSchema,
  buildSlotImagePrompt,
  formatLookSpecPromptBlock,
  getLookSpecForPreset,
  getRecommendedArtKitMaterializeIds,
  resolveLookSpecForPrompt,
  type ProjectMeta,
} from "@pressmake/protocol";
import { buildSystemPrompt, formatDesignConstraintsPromptBlock } from "./orchestrator.js";
import { listAvailableSkills, resolveInvokedSkills } from "./skills.js";

function makeProject(overrides: Partial<ProjectMeta>): ProjectMeta {
  return {
    projectId: "proj-test-1",
    name: "Test Project",
    engineId: "three-3d",
    skeletonId: "blank",
    archetypeId: "custom-3d-runtime",
    servingProfile: "standard-static",
    createdAt: "2026-12-02T12:00:00.000Z",
    ...overrides,
  };
}

describe("Fresh Three.js blank turn prompt guidance & LookSpec wiring", () => {
  it("keeps a project's requested 3D art medium and lighting on a non-visual edit", () => {
    const result = resolveInvokedSkills("Adjust the interaction cooldown", [], makeProject({
      lookPreset: "standard-pbr",
      sceneAuditPolicy: { artMedium: "paper", lighting: "nocturnal", setting: "land" },
    }), { turnKind: "edit" });
    expect(result.block).toContain('preset="standard-pbr" optional="true"');
    expect(result.block).toContain("Art medium: paper");
    expect(result.block).toContain("Lighting: nocturnal");
    expect(result.block).not.toMatch(/ibl=|layered cut edges|materialize_art_kit/);

    const daylightEdit = resolveInvokedSkills("Add a small origami prop and moonlight icon on the HUD", [], makeProject({
      lookPreset: "standard-pbr",
      worldTheme: "daylight-general",
      sceneAuditPolicy: { lighting: "daylight", setting: "land" },
    }), { turnKind: "edit" });
    expect(daylightEdit.block).toContain('preset="standard-pbr" optional="true"');
    expect(daylightEdit.block).toContain("Lighting: daylight");
    expect(daylightEdit.block).not.toMatch(/Art medium:|ibl=|materialize_art_kit/);
  });

  it("keeps Blank author-managed and observable on both tool surfaces", () => {
    const project = makeProject({ name: "Prism Garden" });
    const constraints = "## Versioned Design Constraints (Prism Garden)";
    const prompt = buildSystemPrompt(project, constraints, [], { toolSurface: "unified" });
    const legacyPrompt = buildSystemPrompt(project, constraints, [], { toolSurface: "legacy" });

    for (const text of [prompt, legacyPrompt]) {
      expect(text).toContain(constraints);
      expect(text).toContain("Develop an original game around the creator's idea.");
      expect(text).toContain("three/webgpu and three/tsl");
      expect(text).toContain("mountOriginalThreeGame with selfManagedWorld: true");
      expect(text).toContain("Bind the actual gameplay canvas, scene and camera");
      expect(text).toContain("Preserve any agreed design-constraints.json.experienceProbe");
      expect(text).toContain("real desktop and touch inputs");
      expect(text).toContain("clean repeated restarts");
      expect(text).toContain("Omit viewports for full verification");
      expect(text).toContain("actual mesh and articulation");
      expect(text).not.toMatch(/createOriginalThreeGame|setFocalObject|createWorldPresentation|createFollowCamera3C/);
      expect(text).not.toMatch(/materialize_art_kit|hdri\/|models\/coastal_kit|Write design-constraints\.json\.experienceProbe/);
      expect(text).not.toMatch(/SHADOWLESS_SUNLIT_WORLD|UNLIT_WORLD_MATERIALS|PRIMITIVE_DRESSING_SPAM/);
    }

    expect(prompt).toContain('pressmake_asset (action: "generate_3d_model")');
    expect(prompt).toContain('pressmake_asset (action: "process_3d_actor")');
    expect(prompt).toContain('pressmake_verify (action: "playtest_candidate")');
    expect(legacyPrompt).toContain("pressmake_generate_3d_model");
    expect(legacyPrompt).toContain("pressmake_process_3d_actor");
    expect(legacyPrompt).toContain("pressmake_playtest_candidate");
  });

  it.each([
    ["phaser-2d", "custom-2d-runtime", "Pocket Pixel Bakery"],
    ["godot-4", "godot-puzzle-3d", "Vault Clockwork 3D puzzle room"],
  ])("assembles %s blank prompts with injected skills and no Three.js recipe", async (engineId, archetypeId, name) => {
    const project = makeProject({ engineId, archetypeId, name });
    const skills = await listAvailableSkills({
      engineId,
      engineSkillsDir: fileURLToPath(new URL(`../../engines/${engineId}/skills/`, import.meta.url)),
      studioSkillsDir: fileURLToPath(new URL("../../agent/skills/", import.meta.url)),
    });
    const engineSkill = engineId === "godot-4" ? "godot-4-creator" : "phaser-2d";
    const invoked = resolveInvokedSkills(`${name} $visual-juice-vfx $${engineSkill}`, skills, project);
    const prompt = buildSystemPrompt(project, `## Versioned Design Constraints (${name})`, [invoked.block]);
    expect(prompt).toContain("Develop an original game around the creator's idea.");
    expect(prompt).toContain("design-constraints.json.experienceProbe");
    expect(prompt).toContain("### $visual-juice-vfx");
    expect(prompt).toContain(`### $${engineSkill}`);
    expect(prompt).toContain("Inspect the action frame");
    expect(prompt).not.toMatch(/@pressmake\/three-runtime|three\.js|createWorldPresentation|createHeroPresentation|createSignatureEffects|createFollowCamera3C|createLayeredAudioEngine|createHumanoidPoseController|createAtmosphericSkyRig|createSurfaceTrailSystem/i);
    if (engineId === "godot-4") {
      expect(prompt).toContain("__PRESSMAKE_GODOT__");
      expect(prompt).toContain('preset="godot-forward-plus"');
      expect(prompt).toContain("### $3d-asset-pipeline");
    } else {
      expect(prompt).not.toContain("3D asset production:");
      expect(prompt).toContain("2D asset production:");
      expect(prompt).toContain('pressmake_asset (action: "process_image")');
      expect(prompt).toContain("normalize_frames");
      expect(prompt).toContain("make_tileable");
      expect(prompt).toContain("derive_pbr");
      expect(prompt).toContain("AudioDirector");
      expect(prompt).toContain("Juice2D");
      expect(prompt).toContain("createStageDirectEditBridge");
    }
  });

  it("injects 2D image workflow onto 2D Godot templates without leaking Three.js or browser SDK symbols", () => {
    const prompt = buildSystemPrompt(
      makeProject({ engineId: "godot-4", skeletonId: "lantern-hopper", archetypeId: "godot-action-2d", name: "Lantern Hopper" }),
      "## Constraints",
    );
    expect(prompt).toContain("2D asset production:");
    expect(prompt).toContain("normalize_frames");
    expect(prompt).toContain("make_tileable");
    expect(prompt).toContain("derive_pbr");
    expect(prompt).not.toMatch(/@pressmake\/three-runtime|@pressmake\/game-sdk|AudioDirector|Juice2D|createStageDirectEditBridge/);
  });

  it("preserves template Three.js runtime guidance on non-blank Three.js skeletons without blankGuidance", () => {
    const templatePrompt = buildSystemPrompt(
      makeProject({
        engineId: "three-3d",
        skeletonId: "sand-kite-rescue",
        archetypeId: "sand-kite-rescue",
      }),
      "## Constraints",
    );
    expect(templatePrompt).toContain("Preserve the template's rendering, input and live editing");
    expect(templatePrompt).toContain("optional presentation helpers");
    expect(templatePrompt).toContain("@pressmake/three-runtime");
    expect(templatePrompt).not.toMatch(/selfManagedWorld|createWorldPresentation|SlopeGlideController|MANDATORY/);
    expect(templatePrompt).not.toContain("Develop an original game around the creator's idea.");
  });

  it("formats <pressmake-look-spec> with Phase 4 runtime modules and verified offline art-kit manifest IDs", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const manifestPath = path.resolve(here, "../assets/art-kit/manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      entries: Array<{ id: string }>;
    };
    const validIds = new Set(manifest.entries.map((entry) => entry.id));

    const coastalSpec = resolveLookSpecForPrompt("3D Mediterranean sunset coastal drift rally", "three-3d");
    const coastalBlock = formatLookSpecPromptBlock(coastalSpec);
    expect(coastalBlock).toContain("@pressmake/three-runtime/world-presentation");
    expect(coastalBlock).toContain("@pressmake/three-runtime/terrain-surface");
    expect(coastalBlock).toContain("@pressmake/three-runtime/path-surface");
    expect(coastalBlock).toContain("@pressmake/three-runtime/facade-material");
    expect(coastalBlock).toContain("@pressmake/three-runtime/hero-presentation");
    expect(coastalBlock).toContain('pressmake_asset (action: "materialize_art_kit")');
    expect(coastalBlock).not.toContain("pressmake_materialize_art_kit");
    expect(coastalBlock).toContain("hdri/golden-coast");
    expect(coastalBlock).toContain("pbr/asphalt/diff");
    expect(coastalBlock).toContain("pbr/limestone/diff");
    expect(coastalBlock).toContain("models/coastal_kit");

    const neonSpec = resolveLookSpecForPrompt("Midnight rainy neon street drift racer", "three-3d");
    const neonBlock = formatLookSpecPromptBlock(neonSpec);
    expect(neonBlock).toContain("@pressmake/three-runtime/world-presentation");
    expect(neonBlock).toContain("@pressmake/three-runtime/facade-material");
    expect(neonBlock).toContain("hdri/night-city");
    expect(neonBlock).toContain("pbr/asphalt/diff");
    expect(neonBlock).toContain("pbr/dark_metal/diff");
    expect(neonBlock).toContain("models/city_kit");

    const godotSpec = getLookSpecForPreset("godot-forward-plus");
    const godotBlock = formatLookSpecPromptBlock(godotSpec);
    expect(godotBlock).not.toContain("@pressmake/three-runtime/");
    expect(godotBlock).toContain('pressmake_asset (action: "materialize_art_kit")');
    expect(godotBlock).not.toContain("pressmake_materialize_art_kit");

    const kartSpec = resolveLookSpecForPrompt("我想要一个类似跑跑卡丁车一样的游戏", "three-3d");
    const kartBlock = formatLookSpecPromptBlock(kartSpec);
    expect(kartBlock).toContain("@pressmake/three-runtime/kart-drift-physics");
    expect(kartBlock).toContain("hdri/alpine-day");
    expect(kartBlock).not.toContain("models/coastal_kit");

    // Every emitted art-kit ID across ALL presets & themes must exist in manifest.json!
    for (const spec of [
      coastalSpec,
      kartSpec,
      resolveLookSpecForPrompt("3D alpine snow ridge downhill", "three-3d"),
      resolveLookSpecForPrompt("3D clay pottery on a wheel", "three-3d"),
      neonSpec,
      getLookSpecForPreset("standard-pbr"),
      resolveLookSpecForPrompt("3D cinematic realism service bay of concrete and weathered steel", "three-3d"),
      godotSpec,
      getLookSpecForPreset("godot-forward-plus", { iblPreset: "night-city" }),
    ]) {
      const ids = getRecommendedArtKitMaterializeIds(spec);
      expect(ids.length).toBeGreaterThanOrEqual(1);
      for (const id of ids) {
        expect(validIds.has(id), `Expected manifest.json to contain art-kit ID ${id}`).toBe(true);
      }
    }
  });
});

describe("Scene palette provenance", () => {
  const template = async (engine: string, name: string) => DesignConstraintsSchema.parse(JSON.parse(
    await readFile(new URL(`../../engines/${engine}/templates/${name}/design-constraints.json`, import.meta.url), "utf8"),
  ));

  it.each(["three-3d", "phaser-2d"])("keeps a fresh %s unstyled through creation, images and recovery", async engine => {
    const initial = await template(engine, "blank");
    expect(initial.visualDirection.palette).toEqual([]);
    for (const brief of ["暖白底和橙红色", "深色主题，使用 #0D1117、#E6EDF3", "松开后旋转"]) {
      const doc = DesignConstraintsSchema.parse({ ...initial, coreFantasy: brief, creatorRequest: brief });
      expect(formatDesignConstraintsPromptBlock(doc)).toContain(brief);
      expect(formatDesignConstraintsPromptBlock(doc)).not.toContain("Scene palette:");
      const image = buildSlotImagePrompt({ basePrompt: brief, constraints: doc });
      expect(image).toContain(brief);
      expect(image).not.toMatch(/Game color palette:|undefined/);
      expect(JSON.parse(JSON.stringify(doc.visualDirection)).palette).toEqual([]);
    }
    for (const palette of [["red"], ["", "blue"], null, undefined]) {
      expect(DesignConstraintsSchema.safeParse({
        ...initial, visualDirection: { ...initial.visualDirection, palette },
      }).success).toBe(false);
    }
    const chosen = ["#0D1117", "#E6EDF3"];
    const approved = DesignConstraintsSchema.parse({
      ...initial, directorSpecApproved: true, visualDirection: { ...initial.visualDirection, palette: chosen },
    });
    expect(formatDesignConstraintsPromptBlock(approved)).toContain("Scene palette: " + chosen.join(", "));
    expect(buildSlotImagePrompt({ basePrompt: "Title", constraints: approved })).toContain(chosen.join(", "));
  });

  it.each([["phaser-2d", "gate-rush"], ["three-3d", "alpine-drift"]])("keeps the selected %s template colors", async (engine, name) => {
    const doc = await template(engine, name);
    expect(doc.visualDirection.palette.length).toBeGreaterThanOrEqual(2);
    expect(formatDesignConstraintsPromptBlock(doc)).toContain("Scene palette: " + doc.visualDirection.palette.join(", "));
  });
});
