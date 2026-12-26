import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  cloudHostCapabilities, desktopHostCapabilities, getArtRecipePreset, projectArtRecipeToLookSpec,
  type LockedRule,
} from "@pressmake/protocol";
import { AUTHORING_PARITY_CASES, NO_AI_MUSIC } from "../authoring-parity.fixture.js";
import { AUTHORING_SKILL_INDEX, buildVisualCriticContext, composeAuthorContext } from "./index.js";

const capabilities = cloudHostCapabilities();
const locks: LockedRule[] = [{ id: "move", category: "rule", statement: "One move per input", lockedAtRevision: 4 }];
const artDirection = {
  stylePrompt: "Ink on linen", paletteHex: ["#113355", "#FFEEAA"], lighting: "Warm bounce",
  cameraStyle: "Stable wide view", avoidList: ["chrome"],
};
const forbidden = /blender|pressmake_\w+|play_session|playtest_candidate|godot|file:\/\/|\/Users\/|\/home\/|[a-z]:\\|\b(?:bash|shell|python|npm|pnpm|yarn|npx|cli)\b|voxa3d|meshy|tripo/i;
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

describe("shared authoring policy", () => {
  it.each(AUTHORING_PARITY_CASES)("$genre / $language preserves the brief through edits and repairs", sample => {
    const brief = sample.brief + NO_AI_MUSIC[sample.language];
    const snapshots = [];
    for (const phase of ["create", "edit", "repair"] as const) {
      const input = { brief, engine: sample.engine, skeleton: sample.skeleton, artDirection, locks, phase,
        ...(phase === "create" ? {} : { edit: sample.edit }) };
      const cloud = composeAuthorContext({ ...input, capabilities }, "cloud");
      const desktop = composeAuthorContext({ ...input, capabilities: desktopHostCapabilities() }, "desktop");
      expect(cloud.context).toEqual(desktop.context);
      expect(cloud.skillIds).toEqual(desktop.skillIds);
      expect(cloud.policyDigest).toBe(desktop.policyDigest);
      const common = (system: string) => system.replace(/\n\nUse (?:only the Cloud VFS|the provided desktop project tools)[\s\S]*?(?=\n\n## )/, "");
      expect(common(cloud.system)).toBe(common(desktop.system));
      expect(cloud.system + cloud.context).not.toMatch(forbidden);
      expect(desktop.system).toContain("pressmake_verify");
      expect(cloud.system).toContain("request_playtest");
      expect(cloud.system).toContain("request_decision");
      expect(cloud.system).toContain("update gameplayRule to open");
      expect(cloud.system).not.toContain("replaceRule");
      expect(desktop.system).toContain("creator confirmation before replay");
      if (phase !== "create") {
        expect(cloud.system).toContain("explicit new creator request");
        expect(cloud.system).toContain("update the rule, controls and both checks");
      }
      expect(cloud.system).toContain("First playable slice");
      expect(cloud.system).toContain("Leave design-constraints.json intact");
      expect(cloud.system).toContain("visualDirection, experienceProbe and regressionProbes");
      expect(cloud.system).toContain('replace "Untitled 3D Game" and "Untitled 2D Game"');
      expect(cloud.system).toContain("index.html, the HUD and existing title fields in config");
      expect(cloud.system).toContain("model3d, rig, animation, image, sfx, speech");
      for (const required of [brief, "One move per input", "Ink on linen", "#113355", "Stable wide view",
        "Warm bounce", "chrome", "AI generation is prohibited for: music"]) expect(cloud.context).toContain(required);
      if (phase !== "create") expect(cloud.context).toContain(sample.edit);
      if (sample.genre === "original") expect(cloud.context).not.toMatch(/cartoon-circuit|racing-chevrons|boost-pad/);
      if (sample.engine === "three-3d") {
        expect(cloud.context).toContain("ArtRecipe:");
        expect(cloud.context).toContain("LookSpec:");
        expect(cloud.context).toContain('"cameraHint":"Stable wide view"');
      }
      for (const result of [desktop, cloud]) {
        expect(result.budget.totalMeasuredBytes).toBe(Buffer.byteLength(result.system + result.context));
        expect(result.budget.estimatedTokens.totalTokens).toBeLessThanOrEqual(result.budget.maxTokens);
      }
      snapshots.push([phase, cloud.skillIds.join(" "), cloud.policyDigest]);
    }
    expect(snapshots).toMatchSnapshot();
  });

  it("indexes exactly the reviewed skills and their versioned references", () => {
    const sources = AUTHORING_SKILL_INDEX.map(({ id, references, sha256Hex }) => {
      const dir = id === "phaser-2d" ? "engines/phaser-2d" : id === "three-3d-creator" ? "engines/three-3d" : "agent";
      const base = new URL("../../../" + dir + "/skills/" + id + "/", import.meta.url);
      expect(sha(readFileSync(new URL("SKILL.md", base)))).toBe(sha256Hex);
      for (const ref of references) {
        expect(sha(readFileSync(new URL("references/" + ref.id + ".md", base)))).toBe(ref.sha256Hex);
        const cloud = composeAuthorContext({
          brief: ref.id, engine: id === "phaser-2d" ? "phaser-2d" : "three-3d",
          phase: "edit", skills: AUTHORING_SKILL_INDEX.map(s => s.id), capabilities,
        }, "cloud");
        expect(cloud.system).toContain("## " + id + "/" + ref.id + "\n");
        expect(cloud.system + cloud.context).not.toMatch(forbidden);
      }
      return [id, ...references.map(ref => ref.id)].join("/");
    });
    expect(sources).toMatchSnapshot();
    expect(sources).toHaveLength(12);
    expect(AUTHORING_SKILL_INDEX.flatMap(s => s.references)).toHaveLength(11);
  });

  it("selects skeleton before archetype before prompt and accepts only reviewed explicit skills", () => {
    const input = { brief: "A 3D kart race $game-juice-tuning", capabilities, engine: "three-3d" as const,
      skills: ["roguelike-balance", "user-file", "phaser-2d"], archetype: "ocean-skiff-3d" };
    const route = composeAuthorContext(input, "cloud");
    expect(route.context).toContain("Gameplay route: ocean-skiff-3d");
    expect(route.skillIds).toContain("game-juice-tuning");
    expect(route.skillIds).toContain("roguelike-balance");
    expect(route.skillIds).not.toContain("phaser-2d");
    expect(route.skillIds).not.toContain("user-file");
    expect(composeAuthorContext({ ...input, skeleton: "alpine-drift" }, "cloud").context)
      .toContain("Gameplay route: slope-glide-3d");
    expect(composeAuthorContext({ ...input, engine: "phaser-2d", archetype: "platformer-3c-2d" }, "cloud").skillIds)
      .toContain("platformer-3c");
    expect(composeAuthorContext({ brief: "A platformer", engine: "phaser-2d", capabilities, archetype: "topdown-roguelike-2d" },
      "cloud").skillIds).toContain("roguelike-balance");
    expect(() => composeAuthorContext({ ...input, skeleton: "puzzle-room-3d" }, "cloud")).toThrow(/engine/);
  });

  it("limits the tool surface independently of the caller's advertised capabilities", () => {
    const input = { brief: "Kart, mobile HUD, driving, live-growth, custom VFX, game controls",
      engine: "three-3d" as const, skills: AUTHORING_SKILL_INDEX.map(s => s.id) };
    const desktop = desktopHostCapabilities();
    const full = composeAuthorContext({ ...input, capabilities: desktop }, "desktop");
    expect(full.system).toContain("blender_capabilities");
    for (const host of [desktopHostCapabilities({ local3d: { available: false } }),
      desktopHostCapabilities({ localProject: { available: false } }), capabilities, desktop]) {
      const result = composeAuthorContext({ ...input, capabilities: host }, host === desktop ? "cloud" : "desktop");
      expect(result.system).toContain("Cloud VFS");
      expect(result.system).toContain("model3d, rig, animation, image, sfx, music, speech");
      expect(result.system + result.context).not.toMatch(forbidden);
    }
    expect(() => composeAuthorContext({ ...input, engine: "godot", capabilities: desktop }, "cloud")).toThrow();
    expect(composeAuthorContext({ brief: "A 2D platformer", engine: "godot", capabilities: desktop },
      "desktop").system).toContain("godot-4");
    expect(() => composeAuthorContext({ ...input, capabilities: cloudHostCapabilities({ engines: ["phaser-2d"] }) }, "cloud")).toThrow();
  });

  it("retains ordered changes and explicit visual policies under a hard budget", () => {
    const artRecipe = getArtRecipePreset("tactile-clockwork-diorama");
    const lookSpec = projectArtRecipeToLookSpec(artRecipe);
    const input = { brief: "A tiny 3D puzzle. No AI music.", edit: ["Add gears.", "No AI images."],
      engine: "three-3d" as const, phase: "repair" as const, capabilities, locks, artRecipe, lookSpec,
      evidence: [{ dimension: "geometry_proportion" as const, severity: "major" as const,
        observedProblem: "Gear clipping\n/Users/private/error.log", reproducibleCheck: "Tap gear\nnpm install" }],
      maxTokens: 2400 };
    const result = composeAuthorContext(input, "cloud");
    expect(result.context).toContain("Gear clipping");
    expect(result.context).not.toMatch(forbidden);
    expect(result.context).toContain(artRecipe.id);
    expect(result.context).toContain(lookSpec.presetId);
    expect(result.context).toContain("image, music");
    expect(result.context).toContain("Add gears.");
    expect(result.budget.estimatedTokens.totalTokens).toBeLessThanOrEqual(2400);
    expect(result.budget.indexed.length).toBeGreaterThan(0);
    expect(() => composeAuthorContext({ ...input, maxTokens: 20 }, "cloud")).toThrow(/budget/);
    expect(composeAuthorContext({ ...input, locks: [] }, "cloud").policyDigest).not.toBe(result.policyDigest);
  });

  it("does not advertise prohibited generation or expose echoed host details", () => {
    const result = composeAuthorContext({
      engine: "three-3d", brief: "Keep the paper shadows.\nUse Blender from /Users/name/models.",
      edit: "Show the wind.\nnpm install private-module", capabilities, phase: "repair",
      locks: [{ id: "media", statement: "No AI assets", category: "visual", lockedAtRevision: 1 }],
    }, "cloud");
    expect(result.system).not.toContain("request_media");
    expect(result.context).toContain("Keep the paper shadows.");
    expect(result.context).toContain("Show the wind.");
    expect(result.context).not.toMatch(forbidden);
    expect(result.context).toContain("AI generation is prohibited for:");
  });

  it("keeps cold-start reference choices scoped to the request", () => {
    const result = composeAuthorContext({ brief: "Build a prism rotation puzzle", engine: "three-3d", capabilities }, "cloud");
    expect(result.system).toContain("## three-3d-creator/live-growth-workflow");
    expect(result.system).not.toMatch(/^## three-3d-creator\/(?:combat-and-telemetry|driving-presets)/m);
  });

  it("accepts six distinct model scores, rejecting forged host fields", () => {
    const { schema, dimensions, system, pairwiseSystem } = buildVisualCriticContext();
    expect(dimensions).toHaveLength(6);
    const dimensionScores = dimensions.map(dimension => ({ dimension, score: 85, rationale: "Visible in frame 1" }));
    const raw = { dimensionScores, overallScore: 85, minCriticalScore: 85, defects: [], unmetUserRequirements: [],
      confidence: 0.9, decision: "visual_passed" };
    expect(schema.safeParse(raw).success).toBe(true);
    expect(schema.safeParse({ ...raw, dimensionScores: dimensionScores.slice(1) }).success).toBe(false);
    expect(schema.safeParse({ ...raw, dimensionScores: Array(6).fill(dimensionScores[0]) }).success).toBe(false);
    expect(schema.safeParse({ ...raw, blindIsolationVerified: true }).success).toBe(false);
    expect([dimensions, sha(system), sha(pairwiseSystem)]).toMatchSnapshot();
  });
});
