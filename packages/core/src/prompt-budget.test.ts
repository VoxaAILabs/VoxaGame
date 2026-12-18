import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { EXPERIENCE_PROBE_RULE, type ProjectMeta } from "@pressmake/protocol";
import {
  CREATOR_REPORTING_PROMPT_BLOCK,
  auditSystemPromptBudget,
  buildCreatorReportingPromptBlock,
  buildSystemPrompt,
  buildRepairPrompt,
  comparePromptBudgetBreakdowns,
  computePromptBudgetBreakdown,
  estimatePromptTokensFromBytes,
  measureUtf8Bytes,
  resolvePromptToolSurface,
} from "./prompt-budget.js";
import * as coreIndex from "./index.js";
import { listAvailableSkills, resolveInvokedSkills } from "./skills.js";

function makeProject(overrides: Partial<ProjectMeta> = {}): ProjectMeta {
  return {
    projectId: "proj-budget-1",
    name: "Sunlit Drift 3D",
    engineId: "three-3d",
    skeletonId: "blank",
    archetypeId: "custom-3d-runtime",
    servingProfile: "standard-static",
    createdAt: "2026-12-08T00:00:00.000Z",
    ...overrides,
  };
}

const savedToolSurfaceEnv = process.env.PRESSMAKE_TOOL_SURFACE;

afterEach(() => {
  if (savedToolSurfaceEnv === undefined) {
    delete process.env.PRESSMAKE_TOOL_SURFACE;
  } else {
    process.env.PRESSMAKE_TOOL_SURFACE = savedToolSurfaceEnv;
  }
});

describe("prompt-budget — KV-cache layering, turnKind scoping & unified tool surface default", () => {
  it("renders a single 814-byte verbatim brief while preserving a distinct fantasy and later instructions", () => {
    const brief = "Build a stylized experience.\n".padEnd(813, "a") + "!";
    const constraints = (fantasy: string) => [
      "## Versioned Design Constraints (Original)",
      "Original creator request (preserve this record; apply later requested changes): " + brief,
      "Core Fantasy: " + fantasy, "Core Loop: Explore", "Project Custom Instructions (MUST FOLLOW):\nKeep all labels.",
    ].join("\n");
    const options = { turnKind: "create" as const, creatorRequests: [brief, brief] };
    const system = buildSystemPrompt(makeProject(), constraints(brief), [], options);
    const payload = system + "\n[Original Creator Prompt (Verbatim)]\n" + brief;
    expect(Buffer.byteLength(brief)).toBe(814);
    expect(payload.split(brief)).toHaveLength(2);
    expect(system).toContain("Keep all labels.");
    expect(buildSystemPrompt(makeProject(), constraints("Glide"), [], options)).toContain("Core Fantasy: Glide");
  });

  it("omits image generation guidance when the original request only bans generated images", () => {
    const project = makeProject({ engineId: "phaser-2d", archetypeId: "custom-2d-runtime" });
    const options = { toolSurface: "unified" as const, creatorRequests: ["不要生图，合法图库可用。"] };
    const prompt = buildSystemPrompt(project, "", [], options);
    expect(prompt).toContain("AI generation is prohibited for: image");
    expect(prompt).not.toContain("generate_image");
    expect(prompt).toContain("library_search");
    expect(prompt).not.toContain('action: "music"');
    expect(buildSystemPrompt(project, "", [], { ...options, toolSurface: "legacy" })).toContain("pressmake_library_search");
    expect(buildSystemPrompt(project, "", [], { ...options, toolSurface: "legacy", creatorRequests: ["允许用 AI 生图。"] }))
      .toContain("generate_image");
    expect(buildSystemPrompt(makeProject(), "", [], { ...options, creatorRequests: ["不用 AI 素材。"] }))
      .not.toContain("generate_3d_model");
  });
  it("emits the host verification instruction once without changing creator constraints", () => {
    const rule = EXPERIENCE_PROBE_RULE.text;
    const prompt = buildSystemPrompt(makeProject(), "Keep the requested controls.", [rule, rule]);
    expect(prompt.split(rule)).toHaveLength(2);
    expect(prompt).toContain("Keep the requested controls.");
  });
  it("defaults resolvePromptToolSurface() to unified while preserving explicit and env legacy overrides", () => {
    delete process.env.PRESSMAKE_TOOL_SURFACE;
    expect(resolvePromptToolSurface()).toBe("unified");
    expect(resolvePromptToolSurface("unified")).toBe("unified");
    expect(resolvePromptToolSurface("legacy")).toBe("legacy");

    process.env.PRESSMAKE_TOOL_SURFACE = "legacy";
    expect(resolvePromptToolSurface()).toBe("legacy");
    expect(resolvePromptToolSurface("unified")).toBe("unified");

    process.env.PRESSMAKE_TOOL_SURFACE = "unified";
    expect(resolvePromptToolSurface()).toBe("unified");
    expect(resolvePromptToolSurface("legacy")).toBe("legacy");
  });

  it("orders assembled system prompt into 3 KV-cache-friendly layers with byte-identical Layer 1 prefix across turns", () => {
    const project = makeProject({
      sceneAuditPolicy: { lighting: "daylight", setting: "land" },
    });
    const skillBlock = "## Project Craft Skills\n### $three-3d-creator (three-3d-creator · engine)\nKeep 60 Hz sim.";
    const constraints = "## Versioned Design Constraints (Sunlit Drift 3D)\nCore Loop: Drift and boost.";
    const dynamicHint = "Pending media receipt: op-123";

    const createPrompt = buildSystemPrompt(project, constraints, [skillBlock, dynamicHint], { turnKind: "create" });
    const editPrompt = buildSystemPrompt(project, constraints, [skillBlock, dynamicHint], { turnKind: "edit" });
    const repairPrompt = buildSystemPrompt(project, constraints, [skillBlock, dynamicHint], { turnKind: "repair" });

    // Layer 1 (stable safety/contract prefix) comes first and is byte-identical across create/edit/repair.
    const layer1End = createPrompt.indexOf("\n\n");
    expect(layer1End).toBeGreaterThan(200);
    const layer1Prefix = createPrompt.slice(0, layer1End);
    expect(editPrompt.startsWith(layer1Prefix)).toBe(true);
    expect(repairPrompt.startsWith(layer1Prefix)).toBe(true);
    expect(layer1Prefix).toContain("seeded reset");
    expect(layer1Prefix).toContain("sandboxing, version isolation, builds and real play verification");
    expect(layer1Prefix).toContain("Preserve customInstructions, artDirection, lockedRules");

    // Layer 2 (engine + skill guidance) appears BEFORE Layer 3 (dynamic constraints + dynamic extra hints).
    for (const assembled of [createPrompt, editPrompt, repairPrompt]) {
      const idxLayer1 = assembled.indexOf("Use ONLY the provided workspace tools");
      const idxSkills = assembled.indexOf("## Project Craft Skills");
      const idxConstraints = assembled.indexOf("## Versioned Design Constraints");
      const idxDynamic = assembled.indexOf("Pending media receipt: op-123");
      expect(idxLayer1).toBeGreaterThanOrEqual(0);
      expect(idxSkills).toBeGreaterThan(idxLayer1);
      expect(idxConstraints).toBeGreaterThan(idxSkills);
      expect(idxDynamic).toBeGreaterThan(idxConstraints);
    }
  });

  it("emits crisp edit-mode invariants on edit/repair turns instead of repeating initial creation scaffolding", () => {
    const project = makeProject();
    const createPrompt = buildSystemPrompt(project, "## Constraints", [], { turnKind: "create" });
    const editPrompt = buildSystemPrompt(project, "## Constraints", [], { turnKind: "edit" });
    const repairPrompt = buildSystemPrompt(project, "## Constraints", [], { turnKind: "repair" });

    expect(createPrompt).toContain("Develop an original game around the creator's idea.");
    expect(createPrompt).toContain("You own the scene tree");
    expect(createPrompt).toContain("selfManagedWorld: true");
    for (const prompt of [createPrompt, editPrompt, repairPrompt]) {
      expect(prompt).not.toMatch(/createOriginalThreeGame|setFocalObject|materialize_art_kit|<=1 substantial|single-table|Write design-constraints.json.experienceProbe|First-2-seconds/);
    }
    expect(createPrompt).toContain("Preserve every requested mode, number, unit and exclusion");
    expect(createPrompt).toContain("director suggestions as adjustable defaults");
    expect(createPrompt).toContain("real desktop and touch inputs");
    expect(createPrompt).toContain("clean repeated restarts");

    for (const followUp of [editPrompt, repairPrompt]) {
      expect(followUp).toContain("Edit-mode invariants");
      expect(followUp).toContain("lockedRules");
      expect(followUp).toContain("regressionProbes");
      expect(followUp).toContain('pressmake_verify (action: "playtest_candidate")');
      expect(followUp).not.toContain("Develop an original game around the creator's idea.");
      expect(followUp).not.toContain("First-2-seconds opening shot & live world menu");
      expect(followUp).not.toContain("director suggestions as adjustable defaults");
      expect(followUp.length).toBeLessThan(createPrompt.length * 0.55);
    }
  });

  it.each([
    ["three-3d", "skyward-drift", "Three.js 3D template edit invariants"],
    ["phaser-2d", "sunlit-cove", "Phaser 2D edit invariants"],
    ["godot-4", "puzzle-room-3d", "JavaScriptBridge.get_interface('__PRESSMAKE_GODOT__')"],
  ])("keeps %s template follow-ups in place and bound to their runtime contracts", (engineId, skeletonId, invariant) => {
    const project = makeProject({ engineId, skeletonId });
    for (const turnKind of ["edit", "repair"] as const) {
      const prompt = buildSystemPrompt(project, "Stored rules", [], { turnKind, toolSurface: "unified" });
      expect(prompt).toContain(invariant);
      expect(prompt).toContain("Preserve approved plan scope");
      expect(prompt).toContain("lockedRules");
      expect(prompt).toContain("directorSpec.verificationChecklist");
      expect(prompt).toContain('pressmake_verify (action: "playtest_candidate")');
      expect(prompt).not.toContain("Develop an original game");
    }
  });

  it("meets quantitative Wave-1 Lane-B prompt budget reductions across 3D create, 3D edit, and 2D template edit with zero silent truncation", async () => {
    const studioSkillsDir = fileURLToPath(new URL("../../agent/skills/", import.meta.url));
    const threeSkills = await listAvailableSkills({
      studioSkillsDir,
      engineSkillsDir: fileURLToPath(new URL("../../engines/three-3d/skills/", import.meta.url)),
      engineId: "three-3d",
    });
    const phaserSkills = await listAvailableSkills({
      studioSkillsDir,
      engineSkillsDir: fileURLToPath(new URL("../../engines/phaser-2d/skills/", import.meta.url)),
      engineId: "phaser-2d",
    });

    const threeBlank = makeProject();
    const original = "做水墨风 2D 拼图，只用程序绘制，不用 AI 素材。";
    const phaserBlank = makeProject({ engineId: "phaser-2d", archetypeId: "custom-2d-runtime" });
    const ink = resolveInvokedSkills(original, phaserSkills, phaserBlank);
    expect(ink.block).not.toMatch(/generate_image|generate_ui_skin|generate_3d_model/);
    expect(ink.block).not.toContain("IN_GAME_SAAS_CARD_SLOP");
    expect(ink.block).toContain("monochrome");
    expect(ink.block).toContain("createAudioDirector");
    const restricted3d = resolveInvokedSkills("Tune the camera", threeSkills, threeBlank, {
      projectCreatorRequest: "做 3D 滚球，不用 AI 素材。",
    });
    expect(restricted3d.block).not.toMatch(/generate_image|generate_ui_skin|generate_3d_model/);
    expect(restricted3d.block).toContain("pressmake_process_3d_actor");
    const threeCreateInvoked = resolveInvokedSkills(
      "Build a 3D stylized cartoon kart racing game with sunlit coastal curves, turbo boost pads, drift sparks, and rivals",
      threeSkills,
      threeBlank,
      { turnKind: "create" },
    );
    const threeCreateSys = buildSystemPrompt(
      threeBlank,
      "## Versioned Design Constraints (Sunlit Drift 3D)",
      [threeCreateInvoked.block],
      { turnKind: "create" },
    );
    expect(threeCreateInvoked.promptMeta.truncated).toBe(false);
    expect(threeCreateSys).toContain("sandboxed-script");
    expect(threeCreateSys).toContain("three/tsl");
    expect(threeCreateSys).not.toMatch(/hero-sports-car-lod0|IN_GAME_SAAS_CARD_SLOP|<=60s|120 Hz|materialize_art_kit/);
    expect(measureUtf8Bytes(threeCreateSys)).toBeLessThan(18_000);
    expect(threeCreateInvoked.promptMeta.attachedReferences.every((r) => !r.truncated)).toBe(true);
    // >= 35% reduction vs 61,599 BEFORE baseline (<= 40,039 chars)
    expect(threeCreateSys.length).toBeLessThanOrEqual(40_039);

    const threeEditInvoked = resolveInvokedSkills(
      "Fix the puzzle tile rotation bug where clicking the corner prism increments score twice",
      threeSkills,
      threeBlank,
      { turnKind: "edit" },
    );
    const threeEditSys = buildSystemPrompt(
      threeBlank,
      "## Versioned Design Constraints (Sunlit Drift 3D)",
      [threeEditInvoked.block],
      { turnKind: "edit" },
    );
    expect(threeEditInvoked.promptMeta.truncated).toBe(false);
    // >= 55% reduction vs 56,193 BEFORE baseline (<= 25,286 chars)
    expect(threeEditSys.length).toBeLessThanOrEqual(25_286);

    const phaserTemplate = makeProject({
      projectId: "proj-budget-2d",
      name: "Sunlit Cove",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      archetypeId: "arcade-boat-2d",
    });
    const phaserEditInvoked = resolveInvokedSkills(
      "Fix the buoy scoring bug where hitting a checkpoint twice increments combo twice",
      phaserSkills,
      phaserTemplate,
      { turnKind: "edit" },
    );
    const phaserEditSys = buildSystemPrompt(
      phaserTemplate,
      "## Versioned Design Constraints (Sunlit Cove)",
      [phaserEditInvoked.block],
      { turnKind: "edit" },
    );
    expect(phaserEditInvoked.promptMeta.truncated).toBe(false);
    // >= 35% reduction vs 29,043 BEFORE baseline (<= 18,877 chars)
    expect(phaserEditSys.length).toBeLessThanOrEqual(18_877);

    // Creator reporting constraint injected into Layer 1 (stable prefix) still meets ALL budgets!
    const threeCreateCreatorSys = buildSystemPrompt(
      threeBlank,
      "## Versioned Design Constraints (Sunlit Drift 3D)",
      [threeCreateInvoked.block, CREATOR_REPORTING_PROMPT_BLOCK],
      { turnKind: "create" },
    );
    const threeEditCreatorSys = buildSystemPrompt(
      threeBlank,
      "## Versioned Design Constraints (Sunlit Drift 3D)",
      [threeEditInvoked.block, CREATOR_REPORTING_PROMPT_BLOCK],
      { turnKind: "edit" },
    );
    const phaserEditCreatorSys = buildSystemPrompt(
      phaserTemplate,
      "## Versioned Design Constraints (Sunlit Cove)",
      [phaserEditInvoked.block, CREATOR_REPORTING_PROMPT_BLOCK],
      { turnKind: "edit" },
    );
    expect(threeCreateCreatorSys.length).toBeLessThanOrEqual(40_039);
    expect(threeEditCreatorSys.length).toBeLessThanOrEqual(25_286);
    expect(phaserEditCreatorSys.length).toBeLessThanOrEqual(18_877);
  });

  it("injects the short fixed Creator reporting constraint into Layer 1 ONLY when opted in, keeping Developer/CLI output untouched and KV-cache prefix byte-identical", () => {
    const snippet = buildCreatorReportingPromptBlock();
    expect(snippet).toBe(CREATOR_REPORTING_PROMPT_BLOCK);
    expect(snippet.length).toBeLessThanOrEqual(240);
    expect(snippet).toContain("3-5");
    expect(snippet).toContain("file://");
    expect(snippet).toContain("paths");
    expect(snippet).toContain("source filenames");
    expect(snippet).toContain("function names");
    expect(snippet).toContain("internal gate");

    const project = makeProject({ sceneAuditPolicy: { lighting: "daylight", setting: "land" } });
    const skillBlock = "## Project Craft Skills\n### $three-3d-creator (three-3d-creator · engine)\nKeep 60 Hz sim.";
    const constraints = "## Versioned Design Constraints (Sunlit Drift 3D)\nCore Loop: Drift and boost.";
    const dynamicHint = "Pending media receipt: op-999";

    // Default Developer/CLI call does NOT inject the Creator reporting snippet
    const devPrompt = buildSystemPrompt(project, constraints, [skillBlock, dynamicHint], { turnKind: "create" });
    expect(devPrompt).not.toContain(CREATOR_REPORTING_PROMPT_BLOCK);

    // Creator flow via extraSystemPromptBlocks OR creatorReporting option promotes snippet into Layer 1 once
    const creatorCreateViaBlock = buildSystemPrompt(
      project,
      constraints,
      [skillBlock, dynamicHint, CREATOR_REPORTING_PROMPT_BLOCK],
      { turnKind: "create" },
    );
    const creatorCreateViaOpt = buildSystemPrompt(project, constraints, [skillBlock, dynamicHint], {
      turnKind: "create",
      creatorReporting: true,
    });
    const creatorEditViaBlock = buildSystemPrompt(
      project,
      constraints,
      [skillBlock, dynamicHint, CREATOR_REPORTING_PROMPT_BLOCK],
      { turnKind: "edit" },
    );
    const creatorRepairViaBlock = buildSystemPrompt(
      project,
      constraints,
      [skillBlock, dynamicHint, CREATOR_REPORTING_PROMPT_BLOCK],
      { turnKind: "repair" },
    );

    expect(creatorCreateViaBlock).toBe(creatorCreateViaOpt);
    // Appears strictly once, inside Layer 1 (before Layer 2 skills and Layer 3 dynamic constraints)
    expect(creatorCreateViaBlock.split(CREATOR_REPORTING_PROMPT_BLOCK)).toHaveLength(2);
    const layer1End = creatorCreateViaBlock.indexOf("\n\n");
    const layer1Prefix = creatorCreateViaBlock.slice(0, layer1End);
    const developerLayer1 = devPrompt.slice(0, devPrompt.indexOf("\n\n"));
    expect(layer1Prefix).toBe(`${developerLayer1}\n${CREATOR_REPORTING_PROMPT_BLOCK}`);
    expect(layer1Prefix).toContain(CREATOR_REPORTING_PROMPT_BLOCK);
    expect(creatorEditViaBlock.startsWith(layer1Prefix)).toBe(true);
    expect(creatorRepairViaBlock.startsWith(layer1Prefix)).toBe(true);
    expect(creatorCreateViaBlock.indexOf(CREATOR_REPORTING_PROMPT_BLOCK)).toBeLessThan(
      creatorCreateViaBlock.indexOf("## Project Craft Skills"),
    );
    expect(creatorCreateViaBlock.indexOf("## Project Craft Skills")).toBeLessThan(
      creatorCreateViaBlock.indexOf("## Versioned Design Constraints"),
    );
    expect(creatorCreateViaBlock.indexOf("## Versioned Design Constraints")).toBeLessThan(
      creatorCreateViaBlock.indexOf(dynamicHint),
    );
    // Edit follow-up stays well under 0.55x create budget
    const createBare = buildSystemPrompt(project, "## Constraints", [CREATOR_REPORTING_PROMPT_BLOCK], {
      turnKind: "create",
    });
    const editBare = buildSystemPrompt(project, "## Constraints", [CREATOR_REPORTING_PROMPT_BLOCK], {
      turnKind: "edit",
    });
    expect(editBare.length).toBeLessThan(createBare.length * 0.55);
  });

  it("computes reproducible UTF-8 byte & token PromptBudgetBreakdown, detects repeated context, and quantifies >=50% static tax reduction", () => {
    // Re-exported from @pressmake/core entry point for Wave 1C studio-host consumption
    expect(coreIndex.computePromptBudgetBreakdown).toBe(computePromptBudgetBreakdown);
    expect(coreIndex.auditSystemPromptBudget).toBe(auditSystemPromptBudget);
    expect(coreIndex.comparePromptBudgetBreakdowns).toBe(comparePromptBudgetBreakdowns);

    const staticText = "Static platform rules with 中文说明.".repeat(40);
    const dynamicText = "Stage dynamic docs and look-spec context for turn 1.";
    const userText = "做一个写实赛博雨夜赛车游戏，保留 120Hz 物理和真实路面反射。";
    const toolText = JSON.stringify({ name: "pressmake_verify", actions: ["playtest_candidate"] });
    const repeatedParagraph =
      "Repeated prior-turn instruction block exceeding forty-eight bytes for deterministic repeat auditing.";

    const baseline = computePromptBudgetBreakdown({
      staticPlatformInstructions: [staticText, repeatedParagraph],
      stageDynamicDocs: [dynamicText, repeatedParagraph],
      userPrompt: userText,
      toolSchemas: toolText,
      previousTurnBlocks: [repeatedParagraph],
    });

    const expectedStaticBytes = measureUtf8Bytes(staticText) + measureUtf8Bytes(repeatedParagraph);
    const expectedDynamicBytes = measureUtf8Bytes(dynamicText) + measureUtf8Bytes(repeatedParagraph);
    const expectedUserBytes = measureUtf8Bytes(userText);
    const expectedToolBytes = measureUtf8Bytes(toolText);
    const expectedTotalBytes =
      expectedStaticBytes + expectedDynamicBytes + expectedUserBytes + expectedToolBytes;

    expect(baseline.schemaVersion).toBe(1);
    expect(baseline.staticPlatformInstructionsBytes).toBe(expectedStaticBytes);
    expect(baseline.stageDynamicDocsBytes).toBe(expectedDynamicBytes);
    expect(baseline.userPromptBytes).toBe(expectedUserBytes);
    expect(baseline.toolSchemasBytes).toBe(expectedToolBytes);
    // Repeated paragraph appears twice in current segments and once in previousTurnBlocks -> both occurrences counted!
    expect(baseline.repeatedContextBytes).toBe(measureUtf8Bytes(repeatedParagraph) * 2);
    expect(baseline.totalMeasuredBytes).toBe(expectedTotalBytes);
    expect(baseline.staticShareRatio).toBeCloseTo(expectedStaticBytes / expectedTotalBytes, 5);
    expect(baseline.estimatedTokens.staticPlatformInstructionsTokens).toBe(
      estimatePromptTokensFromBytes(expectedStaticBytes),
    );
    expect(baseline.estimatedTokens.totalTokens).toBe(estimatePromptTokensFromBytes(expectedTotalBytes));

    // Candidate cuts static platform instructions by > 50%
    const slimStatic = "Minimal stage-safe contract.";
    const candidate = computePromptBudgetBreakdown({
      staticPlatformInstructions: slimStatic,
      stageDynamicDocs: dynamicText,
      userPrompt: userText,
      toolSchemas: toolText,
    });
    const comparison = comparePromptBudgetBreakdowns(baseline, candidate);
    expect(comparison.staticBytesReductionRatio).toBeGreaterThanOrEqual(0.5);
    expect(comparison.meetsFiftyPercentStaticReductionTarget).toBe(true);
    expect(comparison.staticBytesDelta).toBeLessThan(0);

    // 40% reduction does NOT meet the >=50% target
    const partialCandidate = computePromptBudgetBreakdown({
      staticPlatformInstructions: "a".repeat(Math.ceil(expectedStaticBytes * 0.6)),
      stageDynamicDocs: dynamicText,
      userPrompt: userText,
      toolSchemas: toolText,
    });
    expect(comparePromptBudgetBreakdowns(baseline, partialCandidate).meetsFiftyPercentStaticReductionTarget).toBe(false);

    // auditSystemPromptBudget matches buildSystemPrompt byte-for-byte and isolates Layer 1+2 static vs dynamic docs
    const project = makeProject({ sceneAuditPolicy: { lighting: "daylight", setting: "land" } });
    const skillBlock = "## Project Craft Skills\n### $three-3d-creator (three-3d-creator · engine)\nKeep 60 Hz sim.";
    const constraints = "## Versioned Design Constraints (Sunlit Drift 3D)\nCore Loop: Drift.";
    const directPrompt = buildSystemPrompt(project, constraints, [skillBlock], { turnKind: "create" });
    const audited = auditSystemPromptBudget({
      project,
      constraintsBlock: constraints,
      extraSystemPromptBlocks: [skillBlock],
      options: { turnKind: "create" },
      userPrompt: userText,
      toolSchemas: toolText,
    });
    expect(audited.systemPrompt).toBe(directPrompt);
    expect(audited.breakdown.staticPlatformInstructionsBytes).toBe(
      measureUtf8Bytes(audited.layers.layer1) + measureUtf8Bytes(audited.layers.layer2Static),
    );
    expect(audited.breakdown.stageDynamicDocsBytes).toBe(
      measureUtf8Bytes(audited.layers.layer2Skills) + measureUtf8Bytes(audited.layers.layer3Dynamic),
    );
    expect(audited.breakdown.userPromptBytes).toBe(expectedUserBytes);
    expect(audited.breakdown.toolSchemasBytes).toBe(expectedToolBytes);
  });

  it("quantifies >=50% Wave 1C UTF-8 byte reduction across slimmed creation skills via PromptBudgetBreakdown", async () => {
    // Exact pre-Wave-1C baseline UTF-8 byte sizes from HEAD 706bc144:
    // - three-3d-creator/SKILL.md: 7,504 B
    // - game-studio/SKILL.md: 3,950 B
    // - 3d-asset-pipeline/SKILL.md: 8,525 B
    const PRE_WAVE1C_THREE_CREATOR_BYTES = 7_504;
    const PRE_WAVE1C_GAME_STUDIO_BYTES = 3_950;
    const PRE_WAVE1C_ASSET_PIPELINE_BYTES = 8_525;

    const [threeCreatorMd, gameStudioMd, assetPipelineMd] = await Promise.all([
      readFile(fileURLToPath(new URL("../../engines/three-3d/skills/three-3d-creator/SKILL.md", import.meta.url)), "utf8"),
      readFile(fileURLToPath(new URL("../../agent/skills/game-studio/SKILL.md", import.meta.url)), "utf8"),
      readFile(fileURLToPath(new URL("../../agent/skills/3d-asset-pipeline/SKILL.md", import.meta.url)), "utf8"),
    ]);

    const userPrompt = "Build a photorealistic rainy cyberpunk open-world racer with real wet reflections and 120Hz physics.";

    // 1. Combined 3 creation skills (three-3d-creator + game-studio + 3d-asset-pipeline)
    const baselineAllThree = computePromptBudgetBreakdown({
      staticPlatformInstructions: [
        "x".repeat(PRE_WAVE1C_THREE_CREATOR_BYTES),
        "x".repeat(PRE_WAVE1C_GAME_STUDIO_BYTES),
        "x".repeat(PRE_WAVE1C_ASSET_PIPELINE_BYTES),
      ],
      userPrompt,
    });
    const candidateAllThree = computePromptBudgetBreakdown({
      staticPlatformInstructions: [threeCreatorMd, gameStudioMd, assetPipelineMd],
      userPrompt,
    });
    const comparisonAllThree = comparePromptBudgetBreakdowns(baselineAllThree, candidateAllThree);
    expect(comparisonAllThree.meetsFiftyPercentStaticReductionTarget).toBe(true);
    expect(comparisonAllThree.staticBytesReductionRatio).toBeGreaterThanOrEqual(0.5);

    // 2. Core creation pair (three-3d-creator + game-studio) also meets >=50% reduction independently
    const baselineCorePair = computePromptBudgetBreakdown({
      staticPlatformInstructions: [
        "x".repeat(PRE_WAVE1C_THREE_CREATOR_BYTES),
        "x".repeat(PRE_WAVE1C_GAME_STUDIO_BYTES),
      ],
      userPrompt,
    });
    const candidateCorePair = computePromptBudgetBreakdown({
      staticPlatformInstructions: [threeCreatorMd, gameStudioMd],
      userPrompt,
    });
    const comparisonCorePair = comparePromptBudgetBreakdowns(baselineCorePair, candidateCorePair);
    expect(comparisonCorePair.meetsFiftyPercentStaticReductionTarget).toBe(true);
    expect(comparisonCorePair.staticBytesReductionRatio).toBeGreaterThanOrEqual(0.5);

    // 3. No anti-box lectures, no round-1 UI skin / directEditBridge boilerplate tax in slimmed creation skills
    expect(threeCreatorMd).not.toMatch(/createStageDirectEditBridge|generate_ui_skin|BoxGeometry/i);
    expect(gameStudioMd).not.toMatch(/generate_ui_skin|RuntimeReplayBookmark/i);
  });
});

it("retains the selected object and canvas annotations in self-repair requests", () => {
  const prompt = buildRepairPrompt({
    commandId: "act", projectId: "game", kind: "edit", workerEpoch: 1, expectedCasVersion: 1, expectedRevision: 1,
    createdAt: "2026-12-01T00:00:00Z", expiresAt: "2026-12-01T00:30:00Z",
    prompt: "只改这里的颜色", selectedObject: { sceneId: "main", objectId: "ring", kind: "shape", label: "内环" },
    annotations: [{ id: "a", note: "不要动外圈", bounds: { x: 0, y: 0, w: 0.25, h: 0.25 } }],
  }, { round: 1, stage: "build", summary: "Syntax", details: ["Missing comma"] });
  for (const part of ["只改这里的颜色", "objectId=ring", "内环", "不要动外圈", "Missing comma"]) {
    expect(prompt).toContain(part);
  }
});
