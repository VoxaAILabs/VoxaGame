import { formatCreatorMediaLimits, readCreatorMediaLimits, type AiRepairFeedback, type ProjectMeta, type TurnCommand } from "@pressmake/protocol";

export type PromptToolSurface = "unified" | "legacy";
export type PromptTurnKind = "create" | "edit" | "repair";

export interface BuildSystemPromptOptions {
  toolSurface?: PromptToolSurface;
  turnKind?: PromptTurnKind;
  /** Injects the fixed Creator natural-language reporting constraint into Layer 1 (stable prefix). */
  creatorReporting?: boolean;
  creatorRequests?: readonly string[];
}

export const CREATOR_REPORTING_PROMPT_BLOCK =
  "Creator reply: write 3-5 sentences in the user's language on what is playable now, how to play, and any known limit. Omit file:// links, paths, source filenames, function names, and internal gate fields.";

export function buildCreatorReportingPromptBlock(): string {
  return CREATOR_REPORTING_PROMPT_BLOCK;
}

export function resolvePromptToolSurface(explicit?: PromptToolSurface): PromptToolSurface {
  if (explicit === "unified" || explicit === "legacy") return explicit;
  const envVal =
    typeof process !== "undefined" ? process.env?.PRESSMAKE_TOOL_SURFACE?.trim().toLowerCase() : undefined;
  if (envVal === "legacy") return "legacy";
  return "unified";
}

export function promptToolRef(
  surface: PromptToolSurface,
  legacyName: string,
  unifiedName: string,
  action?: string,
): string {
  if (surface === "legacy") return legacyName;
  return action ? `${unifiedName} (action: "${action}")` : unifiedName;
}

function isSkillGuidanceBlock(block: string): boolean {
  const trimmed = block.trimStart();
  return (
    trimmed.startsWith("## Project Craft Skills") ||
    trimmed.startsWith("<pressmake-gameplay-archetype") ||
    trimmed.startsWith("<pressmake-look-spec") ||
    trimmed.includes("\n## Project Craft Skills")
  );
}

function buildStableContractLayer(project: ProjectMeta, includeCreatorReporting = false): string {
  return [
    `You are Press Make's game creation agent working on "${project.name}" (engine: ${project.engineId}).`,
    "Use ONLY the provided workspace tools; edit in small coherent steps (<=1 substantial or <=2 small files per step; wait for write results) and finish in the same turn.",
    "Preserve fixed-timestep simulation determinism, stable scene/object IDs, src/config.json tuning schema, deterministic restart/state-reset, and window.__PRESSMAKE__.",
    "Preserve customInstructions, artDirection, lockedRules, locked regressionProbes, and creatorRequest in design-constraints.json (keep empty lockedRules empty; put implementation choices in coreLoop/keyChoices/comments). Never weaken external tests.",
    "Follow explicit creator requirements and approved plan scope, including any limits on media generation.",
    project.sceneAuditPolicy
      ? `Live scene audit required on both viewports (${project.sceneAuditPolicy.lighting} ${project.sceneAuditPolicy.setting}): register gameplay renderer/scene/camera and keep the playable subject readable.`
      : "",
    includeCreatorReporting ? CREATOR_REPORTING_PROMPT_BLOCK : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function hasInlineSkill(blocks: readonly string[], slug: string): boolean {
  const prefix = `### $${slug} (`;
  return blocks.some((block) =>
    block.split("\n").some((line) => line.startsWith(prefix) && !line.includes("· indexed)")),
  );
}

function buildModelAssetWorkflow(
  surface: PromptToolSurface,
  turnKind: PromptTurnKind,
  hasInline3dAssetSkill = false,
): string {
  const libSearch = promptToolRef(surface, "pressmake_library_search", "pressmake_asset", "library_search");
  const gen3d = promptToolRef(surface, "pressmake_generate_3d_model", "pressmake_asset", "generate_3d_model");
  const resumeMedia = promptToolRef(surface, "pressmake_resume_media_operation", "pressmake_asset", "resume_media");
  const processActor = promptToolRef(surface, "pressmake_process_3d_actor", "pressmake_asset", "process_3d_actor");
  const playtestCand = promptToolRef(surface, "pressmake_playtest_candidate", "pressmake_verify", "playtest_candidate");
  if (turnKind !== "create") {
    return `3D asset edits (only when adding/replacing 3D meshes): check ${libSearch} (model3d) or queue ${gen3d} (waitSeconds=0) -> ${resumeMedia} -> ${processActor} (no spin-loop); record SHA-256 under assets/models/ in src/assets.manifest.json and verify in ${playtestCand}.`;
  }
  if (hasInline3dAssetSkill) {
    return `3D asset production (follow $3d-asset-pipeline): ${libSearch} (model3d) first -> ${gen3d} (waitSeconds=0, never spin-loop) -> ${resumeMedia} -> ${processActor} -> src/assets.manifest.json (assets/models/) -> verify in ${playtestCand}.`;
  }
  return [
    "3D asset production:",
    `- Run ${libSearch} (kind model3d) first and reuse fitting models; otherwise call ${gen3d} (waitSeconds=0 queues durably in background while you code; NEVER spin-loop ${resumeMedia}) and collect via ${resumeMedia} before binding (recoverable on download error; retry same operationId on capacity rejection).`,
    `- Record SHA-256/provenance in src/assets.manifest.json under assets/models/, fit pivot/scale/orientation, and verify placement in ${playtestCand}.`,
  ].join("\n");
}

function buildImageAssetWorkflow(
  surface: PromptToolSurface,
  turnKind: PromptTurnKind,
  media: ReturnType<typeof readCreatorMediaLimits>,
): string {
  const libSearch = promptToolRef(surface, "pressmake_library_search", "pressmake_asset", "library_search");
  const genImage = promptToolRef(surface, "pressmake_generate_image", "pressmake_asset", "generate_image");
  const resumeMedia = promptToolRef(surface, "pressmake_resume_media_operation", "pressmake_asset", "resume_media");
  const genSfx = promptToolRef(surface, "pressmake_generate_sfx", "pressmake_audio", "sfx");
  const genMusic = promptToolRef(surface, "pressmake_generate_music", "pressmake_audio", "music");
  const genAudio = promptToolRef(surface, "pressmake_generate_audio", "pressmake_audio", "procedural");
  const imgProcess = promptToolRef(surface, "pressmake_image_process", "pressmake_asset", "process_image");
  const checkPixel = promptToolRef(surface, "pressmake_check_pixel_art", "pressmake_asset", "check_pixel_art");
  const playtestCand = promptToolRef(surface, "pressmake_playtest_candidate", "pressmake_verify", "playtest_candidate");
  if (media.blocked.length) {
    const allowed = [
      ...(!media.blocked.includes("image") ? [genImage] : []),
      ...(!media.blocked.includes("sfx") ? [genSfx] : []),
      ...(!media.blocked.includes("music") ? [genMusic] : []),
    ];
    return [
      media.proceduralArtOnly
        ? `Create artwork in code; use ${genAudio} for procedural audio where useful.`
        : `Reuse eligible assets via ${libSearch}; use ${genAudio} for procedural audio where useful.`,
      ...(allowed.length ? [`Use ${allowed.join(" / ")} only for missing media in the allowed categories.`] : []),
      `Store shipped media under assets/, register SHA-256/provenance in src/assets.manifest.json, and verify in ${playtestCand} on desktop and 9:16 mobile.`,
    ].join("\n");
  }
  if (turnKind !== "create") {
    return [
      "2D asset edits (only when adding or replacing sprites, tiles, backgrounds, or audio):",
      `- Reuse via \`${libSearch}\` or generate via \`${genImage}\` / \`${genSfx}\` / \`${genMusic}\` (\`${genAudio}\` fallback), collecting pending jobs via \`${resumeMedia}\`.`,
      `- Clean generated PNGs with \`${imgProcess}\` (\`bg_remove\`, \`trim\`, \`normalize_frames\`, \`make_tileable\`, \`derive_pbr\`), register SHA-256 in \`src/assets.manifest.json\` under \`assets/\`, and verify in \`${playtestCand}\`.`,
    ].join("\n");
  }
  return [
    "2D asset production:",
    `- Run \`${libSearch}\` (\`sprite\` / \`spritesheet\` / \`background\`) first; generate missing art via \`${genImage}\` (carry \`artDirection\`, \`waitSeconds: 0\` to batch while coding) and audio via \`${genSfx}\` / \`${genMusic}\` (or \`${genAudio}\`), collecting pending jobs via \`${resumeMedia}\`.`,
    `- Process generated PNGs with \`${imgProcess}\`: \`bg_remove\` (\`despill: true\`, \`removeInteriorHoles: true\`) + \`trim\`; \`fix_pixel_art\` + \`${checkPixel}\` for pixel art; \`normalize_frames\` for sheets; \`make_tileable\` for repeating tiles; \`derive_pbr\` for Phaser \`Light2D\`.`,
    `- Store shipped media under \`assets/\`, register SHA-256/provenance in \`src/assets.manifest.json\`, and verify in \`${playtestCand}\` on desktop and 9:16 mobile.`,
  ].join("\n");
}

const TWO_D_CRAFT_CREATE_GUIDANCE = [
  "High-Craft 2D Runtime & Feel Pipeline (Phaser 2D):",
  "- Layering & Silhouettes: separate sky/far parallax (`scrollFactor` 0.1-0.3), mid dressing (0.4-0.7), playfield, readable actors, VFX, and HUD with explicit `setDepth` constants; anchor grounded characters at `(0.5, 1)`.",
  "- Shared Mix & Tactile Feel (`@pressmake/game-sdk`): route audio through `AudioDirector` (`createAudioDirector`, `music` -18 / `sfx` -10 / `ui` -12 / `voice` -6 dBFS, `unlock()`, `duckMusic(...)`, `playSynthCue(...)`, `getAudioMetrics()`) and wire `Juice2D` (`createJuice2D` / `FEEL_PRESETS`, `HitStopController`, `CameraShake2D` respecting `reducedMotion`, `SquashStretchSpring`, `HitFlashTimer`, `createParticleBurst`) from single-source events.",
  "- Layout, Direct Edit & Tuning: keep HUD inside safe-area insets with zero overflow at `390x844` and `1280x720`, touch buttons >=44x44px with `data-pm-action`, `createStageDirectEditBridge` for picking/live config, and valid `src/config.json` ranges/steps (`feel|difficulty|presentation|accessibility`).",
].join("\n");

const TWO_D_CRAFT_EDIT_GUIDANCE =
  "Phaser 2D edit invariants: preserve explicit `setDepth` layering, `(0.5, 1)` grounded anchors, `AudioDirector`/`Juice2D` single-source wiring, safe-area HUD (`>=44x44px` `data-pm-action`), `createStageDirectEditBridge`, and `src/config.json` range/step validity.";

function buildThreeRuntimeGuidance(surface: PromptToolSurface, turnKind: PromptTurnKind): string {
  const processActor = promptToolRef(surface, "pressmake_process_3d_actor", "pressmake_asset", "process_3d_actor");
  const playtestCand = promptToolRef(surface, "pressmake_playtest_candidate", "pressmake_verify", "playtest_candidate");
  if (turnKind !== "create") {
    return `Three.js 3D template edit invariants: keep \`@pressmake/three-runtime\` shell, lighting, \`ContactBus\` event wiring, rigged GLB contracts (\`${processActor}\` for new models), meaningful \`src/config.json\` sliders, and verify in \`${playtestCand}\`.`;
  }
  return [
    "High-Craft 3D Runtime & Studio Production Pipeline (MANDATORY for Three.js 3D):",
    "- Compose runtime kits from `@pressmake/three-runtime`: `createThreeGameShell`, `createActorAnimationGraph`, `createWorldPresentation`, `createTerrainSurface`, `createPathSurface`, `createKitbashDressing`, `createWindowFacadeMaterial`, `createHeroPresentation`, `createSignatureEffects`, `ContactBus`, `ProceduralHeightfield`, `SlopeGlideController`, `createTieredRenderer`, `createAtmosphericSkyRig`, `createSurfaceTrailSystem`, `createStylizedArticulatedRig`, `createHumanoidPoseController` (`enforceFootLock`), `createFollowCamera3C`, `createThirdPersonOrbitCamera`, `createTopDownCamera`, `createContactVfxSystem`, `createLayeredAudioEngine`, `FrameTimeTracker`.",
    `- Production flow: (1) Lock genre-native \`coreLoop\`, \`genreAnchor\`, \`progressionArc\`, \`assetPlan\`, and \`signatureMoment\` in \`design-constraints.json\` (never force a stock timer/racing loop on other genres), (2) Calibrate lighting/sky/palette & audio, (3) Process imported/generated \`.glb\` via \`${processActor}\` and drive clips with \`createActorAnimationGraph\`, (4) Couple \`ContactBus\` to animation, trails, VFX, camera, and audio with meaningful \`src/config.json\` sliders, (5) Run \`${playtestCand}\` and fix the top 1-3 visual/feel flaws.`,
  ].join("\n");
}

function buildThreeBlankWorldCraftGuidance(
  surface: PromptToolSurface,
  turnKind: PromptTurnKind,
  dedupeWithInlineSkillAndLookSpec: boolean,
  allowModelGeneration: boolean,
): string {
  const matArtKit = promptToolRef(surface, "pressmake_materialize_art_kit", "pressmake_asset", "materialize_art_kit");
  const gen3d = promptToolRef(surface, "pressmake_generate_3d_model", "pressmake_asset", "generate_3d_model");
  const processActor = promptToolRef(surface, "pressmake_process_3d_actor", "pressmake_asset", "process_3d_actor");
  if (turnKind !== "create") {
    return "Three.js 3D edit invariants: keep `createOriginalThreeGame` / `src/look-spec.json` / `shell.setFocalObject(...)` wired; follow `<pressmake-look-spec>` (no `SHADOWLESS_SUNLIT_WORLD`, `UNLIT_WORLD_MATERIALS`, `PRIMITIVE_DRESSING_SPAM`, `OFF_BRIEF_THEME_KIT`, or flat cel over PBR heroes).";
  }
  if (dedupeWithInlineSkillAndLookSpec) {
    return [
      "Three.js 3D World-Craft Guardrails (compose inside `createOriginalThreeGame` using `$three-3d-creator` and `<pressmake-look-spec>`; call `shell.setFocalObject(...)`):",
      `- Offline Art Kit: call \`${matArtKit}\` once with ONLY the exact IDs in \`<pressmake-look-spec>\` (never force off-brief \`coastal_kit\`, \`golden-coast\`, or \`pbr/asphalt/diff\`).`,
      `- Anti-Slop Bans: no \`SHADOWLESS_SUNLIT_WORLD\`, \`UNLIT_WORLD_MATERIALS\` (\`MeshBasicMaterial\` on world), \`PRIMITIVE_DRESSING_SPAM\`, \`OFF_BRIEF_THEME_KIT\`, \`HERO_OR_FLEET_COHESION\`, or flat cel over Voxa3D PBR heroes.`,
    ].join("\n");
  }
  return [
    "Three.js 3D World-Craft Kit (compose in `src/main.ts` `createOriginalThreeGame` / `createThreeGameShell` / `createStageDirectEditBridge`; honor `<pressmake-look-spec>` & `src/look-spec.json`; call `shell.setFocalObject(...)`):",
    "- Primitives (`@pressmake/three-runtime`): `createWorldPresentation`, `createCelSky`, `createTerrainSurface`, `createPathSurface`, `createKitbashDressing`, `createWindowFacadeMaterial`, `createActorAnimationGraph`, `createHumanoidPoseController`, `createHeroPresentation`, `createSignatureEffects`; cameras: `createFollowCamera3C`, `createThirdPersonOrbitCamera`, `createTopDownCamera`.",
    `- Offline Art Kit: call \`${matArtKit}\` once with ONLY the exact IDs in \`<pressmake-look-spec>\` (never force \`models/coastal_kit\`, \`hdri/golden-coast\`, or \`pbr/asphalt/diff\` off-brief; reserve \`models/coastal_kit\` for coastal and \`hdri/night-city\` + \`models/city_kit\` for wet-night \`unbound-neon\`).`,
    allowModelGeneration
      ? `- Focal actors: ${gen3d} -> ${processActor} (preserve PBR materials; inspect actual mesh and articulation before binding).`
      : "- Focal actors: use permitted meshes or procedural geometry and inspect the materials and articulation before binding.",
    "- Visual kits: `pixel-diorama-3d` -> `createPixelDioramaPipeline` + `createCutawayController`; water -> `createMirrorWaterSurface`; comic cel -> `createStylizedCelMaterial({ halftoneShadows: true })` + `createComicOnomatopoeiaSystem`.",
    "- Anti-Slop Bans: no `SHADOWLESS_SUNLIT_WORLD`, `UNLIT_WORLD_MATERIALS` (`MeshBasicMaterial` on world), `PRIMITIVE_DRESSING_SPAM` (repeated `IcosahedronGeometry`/`SphereGeometry`/`ConeGeometry`/`BoxGeometry`), `OFF_BRIEF_THEME_KIT`, `HERO_OR_FLEET_COHESION`, or flat cel over Voxa3D PBR heroes.",
  ].join("\n");
}

function buildBlankGuidance(
  project: ProjectMeta,
  playtestCandTool: string,
  turnKind: PromptTurnKind,
): string {
  const isBlank = project.skeletonId === "blank";
  const isThree3d = project.engineId === "three-3d";
  if (turnKind !== "create") {
    return [
      "Edit-mode invariants (edit existing playable project in place; do not rewrite working systems):",
      `- Preserve the native entry point, ${isBlank && isThree3d ? "`createOriginalThreeGame`, `src/look-spec.json`, " : ""}existing Start/Restart controls, \`window.__PRESSMAKE__\`, \`src/config.json\` (\`playtestMode\`), and \`assets/\` paths.`,
      project.engineId === "godot-4"
        ? "- Keep `JavaScriptBridge.get_interface('__PRESSMAKE_GODOT__')` snapshot/command wiring authoritative."
        : "",
      `- Preserve approved plan scope and locked \`design-constraints.json\` (\`lockedRules\`, \`regressionProbes\`, \`directorSpec.verificationChecklist\`); append a probe when adding mechanics and verify via ${playtestCandTool} on both viewports.`,
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (!isBlank) return "";
  return [
    "Develop an original game around the creator's idea. Lock genre-native verbs, `genreAnchor`, `progressionArc`, and `assetPlan` in design-constraints.json (never force a stock 30s timer/racing loop on other genres); use visualDirection for art choices.",
    "First-2-seconds opening shot & live world menu: frame desktop and 9:16 mobile for the genre, floating a crisp title over a live moving attract-mode scene while keeping post-Start play strictly player-controlled with zero auto-driving. Prioritize camera-facing silhouettes/motion (e.g. third-person hero back, shoulders, tail).",
    "Contract-first & single-table coupling: lock coordinates/state/events up front and drive physics, VFX, audio, and UI from one shared table. Ship one polished, replayable slice first (start, core decision with feedback, result, replay). Explicit creator requirements and approved plans govern scope. Preserve every requested mode, number, unit and exclusion. Treat unapproved director suggestions as adjustable defaults and omit optional follow-ups.",
    "Use framing, contrast and unobstructed touch targets to reveal the next action. For steering, tune each axis and release response and keep route cues in view. For choices, distinguish selection, cancellation and confirmation. For timed actions, sync input windows to cues. Tie visible and permitted audio feedback to actual state changes.",
    "Make the first action discoverable on desktop and portrait, explain blocked actions without consuming progress, and match hints to active input. Use `createCheckpointRetryNotice` (`@pressmake/game-sdk`) for browser checkpoint retries; use `createGameUndoHistory` only when puzzle Undo is requested.",
    project.archetypeId
      ? isThree3d
        ? "Playtest mode: `generic-interactive` (scene `main`; respect `src/config.json.playtestMode`). Populate `?seed=`/`?scene=`, `#btn-start`, `#btn-hud-restart`, `window.__PRESSMAKE__` (phase, flat metrics, recentEvents, objects, optional `runSelfTests`), `touchActions`, and `assetSlotId` (from `src/assets.manifest.json`)."
        : "Playtest mode: `generic-interactive` (scene `main`; respect `src/config.json.playtestMode`). Read `?seed=0&scene=main`, start in menu, provide `#btn-start` and `#btn-hud-restart`/`#btn-restart`, render on canvas, and expose `window.__PRESSMAKE__.getSnapshot()` (`{schemaVersion:1,phase,sceneId,tick,seed,metrics,recentEvents,objects}`) plus optional `runSelfTests()`."
      : "",
    project.engineId === "godot-4"
      ? "Godot export supplies the web hook and start/restart buttons. In GDScript use `JavaScriptBridge.get_interface('__PRESSMAKE_GODOT__')`, `getInitialSeedStr()`, `consumePendingCommand()`, and `publishSnapshot(JSON.stringify(snapshot))` per physics tick."
      : "",
    "Write design-constraints.json.experienceProbe for the core interaction and Assert its player-visible consequence; append verified probes to `regressionProbes` (`{action,expected,desktop,mobile,metric?,settleMs?:0..1500}`, 1..6 typed steps of `tap`/`drag`/`key`/`chord`/`multiTap`/`wait`, normalized coords or `{target}`, `holdMs<=1500`, `until` `<=5000ms`/`<=12000ms`). Record failure modes in design-constraints.json.directorSpec.verificationChecklist.",
    `Call ${playtestCandTool} with both viewports after the core action works, fix the most damaging visible defect, and re-verify. Use real desktop and touch inputs to check each required mode, applicable recovery, a reachable ending that triggers once and clean repeated restarts. Keep the native entry point and place shipped media under assets/.`,
  ]
    .filter(Boolean)
    .join("\n");
}

interface AssembledSystemPromptLayers {
  readonly layer1: string;
  readonly layer2Static: string;
  readonly layer2Skills: string;
  readonly layer3Dynamic: string;
  readonly systemPrompt: string;
}

function assembleSystemPromptLayers(
  project: ProjectMeta,
  constraintsBlock: string,
  extraSystemPromptBlocks: readonly string[] = [],
  options?: BuildSystemPromptOptions,
): AssembledSystemPromptLayers {
  const toolSurface = resolvePromptToolSurface(options?.toolSurface);
  const turnKind: PromptTurnKind = options?.turnKind ?? "create";
  const playtestCandTool = promptToolRef(
    toolSurface,
    "pressmake_playtest_candidate",
    "pressmake_verify",
    "playtest_candidate",
  );
  const is3d = project.engineId === "three-3d" || project.engineId === "godot-4";
  const isThree3d = project.engineId === "three-3d";
  const isPhaser2d = project.engineId === "phaser-2d";
  const is2dAssetCapable =
    isPhaser2d ||
    (project.engineId === "godot-4" &&
      !project.archetypeId?.includes("3d") &&
      project.skeletonId !== "puzzle-room-3d" &&
      project.skeletonId !== "forward-plus-3d" &&
      project.lookPreset !== "godot-forward-plus");
  const creatorRequests = options?.creatorRequests ?? [];
  const media = readCreatorMediaLimits(creatorRequests.join("\n"));

  const skillBlocks: string[] = [];
  const dynamicExtraBlocks: string[] = [];
  let includeCreatorReporting = Boolean(options?.creatorReporting);
  for (const rawBlock of extraSystemPromptBlocks) {
    const trimmed = rawBlock.trim();
    if (!trimmed) continue;
    if (trimmed === CREATOR_REPORTING_PROMPT_BLOCK) {
      includeCreatorReporting = true;
      continue;
    }
    if (isSkillGuidanceBlock(trimmed)) {
      skillBlocks.push(trimmed);
    } else {
      dynamicExtraBlocks.push(trimmed);
    }
  }

  // Layer 1: Stable safety / quality / contract prefix
  const layer1 = buildStableContractLayer(project, includeCreatorReporting);

  // Layer 2: Engine + turn-scoped guidance + scoped skill guidance
  const hasLookSpec = skillBlocks.some((block) => block.includes("<pressmake-look-spec"));
  const hasInlineThreeCreator = hasInlineSkill(skillBlocks, "three-3d-creator");
  const hasInline3dAssetSkill = hasInlineSkill(skillBlocks, "3d-asset-pipeline");
  const layer2StaticParts = [
    buildBlankGuidance(project, playtestCandTool, turnKind),
    isThree3d
      ? project.skeletonId === "blank"
        ? buildThreeBlankWorldCraftGuidance(toolSurface, turnKind, hasInlineThreeCreator && hasLookSpec, !media.blocked.includes("model3d"))
        : buildThreeRuntimeGuidance(toolSurface, turnKind)
      : isPhaser2d
        ? turnKind === "create"
          ? TWO_D_CRAFT_CREATE_GUIDANCE
          : TWO_D_CRAFT_EDIT_GUIDANCE
        : "",
    is3d && !media.blocked.includes("model3d") ? buildModelAssetWorkflow(toolSurface, turnKind, hasInline3dAssetSkill) : "",
    is2dAssetCapable ? buildImageAssetWorkflow(toolSurface, turnKind, media) : "",
  ].filter(Boolean);
  const layer2Static = layer2StaticParts.join("\n\n");
  const layer2Skills = skillBlocks.join("\n\n");
  const layer2 = [...layer2StaticParts, ...skillBlocks].filter(Boolean).join("\n\n");

  // Layer 3: Per-turn dynamic context (design constraints, pending media, dynamic hints)
  const layer3Dynamic = [formatCreatorMediaLimits(creatorRequests), constraintsBlock.trim(), ...dynamicExtraBlocks]
    .filter(Boolean)
    .join("\n\n");

  const systemPrompt = [layer1, layer2, layer3Dynamic].filter(Boolean).join("\n\n");
  return {
    layer1,
    layer2Static,
    layer2Skills,
    layer3Dynamic,
    systemPrompt,
  };
}

/**
 * Assembles the system prompt in 3 KV-cache-friendly layers:
 * 1. Stable safety, quality, determinism, and lock contract prefix
 * 2. Engine, turn-kind-scoped workflow, and invoked skill guidance
 * 3. Per-turn dynamic context (design constraints, pending media, dynamic hints)
 */
export function buildSystemPrompt(
  project: ProjectMeta,
  constraintsBlock: string,
  extraSystemPromptBlocks: readonly string[] = [],
  options?: BuildSystemPromptOptions,
): string {
  return assembleSystemPromptLayers(project, constraintsBlock, extraSystemPromptBlocks, options).systemPrompt;
}

export function buildUserPrompt(command: Extract<TurnCommand, { kind: "create" | "edit" }>): string {
  const parts: string[] = [command.prompt];
  if (command.kind === "edit" && command.selectedObject) {
    parts.push(
      `\n[Selected Object]\nsceneId=${command.selectedObject.sceneId} objectId=${command.selectedObject.objectId} kind=${command.selectedObject.kind} label="${command.selectedObject.label}"`,
    );
  }
  if (command.kind === "edit" && command.annotations?.length) {
    const notes = command.annotations
      .map(
        (a) =>
          `- #${a.id} (${a.bounds.x.toFixed(2)},${a.bounds.y.toFixed(2)} ${a.bounds.w.toFixed(2)}x${a.bounds.h.toFixed(2)}): ${a.note}`,
      )
      .join("\n");
    parts.push(`\n[Canvas Annotations]\n${notes}`);
  }
  return parts.join("\n");
}

export function buildRepairPrompt(
  command: Extract<TurnCommand, { kind: "create" | "edit" }>,
  feedback: AiRepairFeedback,
): string {
  const detailsBlock = feedback.details.slice(0, 12).map((d) => `- ${d}`).join("\n");
  return [
    `Automatic self-repair attempt #${feedback.round} for your previous change ("${command.prompt}").`,
    `Stage failed: ${feedback.stage}`,
    `Summary: ${feedback.summary}`,
    detailsBlock ? `Diagnostics:\n${detailsBlock}` : "",
    "Inspect the workspace files, fix the root cause without weakening safety or breaking restart/determinism, and keep locked rules in design-constraints.json intact.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildResumeInterruptedPrompt(
  command: Extract<TurnCommand, { kind: "create" | "edit" }>,
  resumeFromCandidateSourceRev: string,
): string {
  return [
    buildUserPrompt(command),
    `[Resumed Interrupted Progress From Candidate Snapshot ${resumeFromCandidateSourceRev.slice(0, 12)}]`,
    "The workspace is pre-populated with files already written before the previous run was stopped or interrupted. Inspect existing files first, preserve valid work already on disk, and continue finishing the requested changes without rewriting completed files from scratch.",
  ].join("\n\n");
}

export function buildResumeRepairPrompt(
  command: Extract<TurnCommand, { kind: "create" | "edit" }>,
  feedback: AiRepairFeedback,
  resumeFromCandidateSourceRev?: string,
): string {
  const detailsBlock = feedback.details.slice(0, 12).map((d) => `- ${d}`).join("\n");
  return [
    buildUserPrompt(command),
    resumeFromCandidateSourceRev
      ? `[Targeted Resume From Failed Candidate Snapshot ${resumeFromCandidateSourceRev.slice(0, 12)}]`
      : "[Targeted Repair From Previous Failure Diagnosis]",
    "The workspace is pre-populated with the exact files from the previous failed candidate (no unverified draft was committed). Repair directly on top of these files instead of rewriting from scratch.",
    `Stage failed: ${feedback.stage}`,
    `Summary: ${feedback.summary}`,
    detailsBlock ? `Diagnostics:\n${detailsBlock}` : "",
    "Preserve fixed-timestep determinism, restart/state-reset behavior, and keep locked rules in design-constraints.json intact.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

const UTF8_ENCODER = new TextEncoder();

export function measureUtf8Bytes(text: string): number {
  if (!text) return 0;
  return UTF8_ENCODER.encode(text).byteLength;
}

/**
 * Reproducible token estimate from UTF-8 byte length (ceil(bytes / 4)).
 * Provides a deterministic cross-run metric independent of provider tokenizer drift.
 */
export function estimatePromptTokensFromBytes(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.ceil(bytes / 4);
}

function normalizePromptTextParts(input?: string | readonly string[]): string[] {
  if (!input) return [];
  if (typeof input === "string") return input.length > 0 ? [input] : [];
  return input.filter((part) => part.length > 0);
}

function sumUtf8Bytes(parts: readonly string[]): number {
  let total = 0;
  for (const part of parts) {
    total += measureUtf8Bytes(part);
  }
  return total;
}

function extractParagraphBlocks(parts: readonly string[], minBytes: number): string[] {
  const blocks: string[] = [];
  for (const part of parts) {
    for (const raw of part.split(/\r?\n\s*\r?\n/)) {
      const normalized = raw.trim();
      if (normalized && measureUtf8Bytes(normalized) >= minBytes) {
        blocks.push(normalized);
      }
    }
  }
  return blocks;
}

function detectRepeatedContextBytes(
  currentParts: readonly string[],
  previousTurnBlocks: readonly string[] | undefined,
  minRepeatBlockBytes: number,
): number {
  const minBytes = Math.max(1, Math.floor(minRepeatBlockBytes));
  const seen = new Set<string>(extractParagraphBlocks(previousTurnBlocks ?? [], minBytes));
  let repeatedBytes = 0;
  for (const block of extractParagraphBlocks(currentParts, minBytes)) {
    if (seen.has(block)) {
      repeatedBytes += measureUtf8Bytes(block);
    } else {
      seen.add(block);
    }
  }
  return repeatedBytes;
}

function roundRatio(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Number((numerator / denominator).toFixed(6));
}

export interface PromptBudgetBreakdownInput {
  /** Fixed platform/engine/safety/workflow instructions injected regardless of user prompt. */
  staticPlatformInstructions?: string | readonly string[];
  /** Per-stage dynamic docs: invoked skills, look-spec, design constraints, stage evidence, repair diagnostics. */
  stageDynamicDocs?: string | readonly string[];
  /** Original user prompt (plus edit selection/annotations if present). */
  userPrompt?: string | readonly string[];
  /** Serialized tool schemas / tool definitions sent alongside the prompt. */
  toolSchemas?: string | readonly string[];
  /** Explicit repeated context payload re-sent in this turn (counted in both repeatedContextBytes and totalMeasuredBytes). */
  repeatedContext?: string | readonly string[];
  /** Optional prior-turn prompt segments used to auto-detect verbatim repeated blocks without double-counting totalMeasuredBytes. */
  previousTurnBlocks?: readonly string[];
  /** Minimum UTF-8 byte length for a paragraph block to count as repeated context (default 48). */
  minRepeatBlockBytes?: number;
}

export interface PromptBudgetTokenEstimates {
  staticPlatformInstructionsTokens: number;
  stageDynamicDocsTokens: number;
  userPromptTokens: number;
  toolSchemasTokens: number;
  repeatedContextTokens: number;
  totalTokens: number;
}

export interface PromptBudgetBreakdown {
  schemaVersion: 1;
  staticPlatformInstructionsBytes: number;
  stageDynamicDocsBytes: number;
  userPromptBytes: number;
  toolSchemasBytes: number;
  repeatedContextBytes: number;
  totalMeasuredBytes: number;
  /** Fraction in [0, 1] of staticPlatformInstructionsBytes / totalMeasuredBytes. */
  staticShareRatio: number;
  /** Fraction in [0, 1] of (staticPlatformInstructionsBytes + toolSchemasBytes) / totalMeasuredBytes. */
  platformOverheadRatio: number;
  estimatedTokens: PromptBudgetTokenEstimates;
}

/**
 * Pure, reproducible UTF-8 byte & token budget classifier separating:
 * - static platform instructions
 * - stage dynamic docs
 * - verbatim user prompt
 * - tool schemas
 * - repeated context (explicit + verbatim paragraph repeats across turns or within turn)
 */
export function computePromptBudgetBreakdown(
  input: PromptBudgetBreakdownInput,
): PromptBudgetBreakdown {
  const staticParts = normalizePromptTextParts(input.staticPlatformInstructions);
  const dynamicParts = normalizePromptTextParts(input.stageDynamicDocs);
  const userParts = normalizePromptTextParts(input.userPrompt);
  const toolParts = normalizePromptTextParts(input.toolSchemas);
  const explicitRepeatedParts = normalizePromptTextParts(input.repeatedContext);

  const staticPlatformInstructionsBytes = sumUtf8Bytes(staticParts);
  const stageDynamicDocsBytes = sumUtf8Bytes(dynamicParts);
  const userPromptBytes = sumUtf8Bytes(userParts);
  const toolSchemasBytes = sumUtf8Bytes(toolParts);
  const explicitRepeatedBytes = sumUtf8Bytes(explicitRepeatedParts);

  const detectedRepeatedBytes = detectRepeatedContextBytes(
    [...staticParts, ...dynamicParts, ...userParts],
    input.previousTurnBlocks,
    input.minRepeatBlockBytes ?? 48,
  );
  const repeatedContextBytes = explicitRepeatedBytes + detectedRepeatedBytes;

  const totalMeasuredBytes =
    staticPlatformInstructionsBytes +
    stageDynamicDocsBytes +
    userPromptBytes +
    toolSchemasBytes +
    explicitRepeatedBytes;

  const staticShareRatio = roundRatio(staticPlatformInstructionsBytes, totalMeasuredBytes);
  const platformOverheadRatio = roundRatio(
    staticPlatformInstructionsBytes + toolSchemasBytes,
    totalMeasuredBytes,
  );

  return {
    schemaVersion: 1,
    staticPlatformInstructionsBytes,
    stageDynamicDocsBytes,
    userPromptBytes,
    toolSchemasBytes,
    repeatedContextBytes,
    totalMeasuredBytes,
    staticShareRatio,
    platformOverheadRatio,
    estimatedTokens: {
      staticPlatformInstructionsTokens: estimatePromptTokensFromBytes(staticPlatformInstructionsBytes),
      stageDynamicDocsTokens: estimatePromptTokensFromBytes(stageDynamicDocsBytes),
      userPromptTokens: estimatePromptTokensFromBytes(userPromptBytes),
      toolSchemasTokens: estimatePromptTokensFromBytes(toolSchemasBytes),
      repeatedContextTokens: estimatePromptTokensFromBytes(repeatedContextBytes),
      totalTokens: estimatePromptTokensFromBytes(totalMeasuredBytes),
    },
  };
}

export interface AuditSystemPromptBudgetParams {
  project: ProjectMeta;
  constraintsBlock: string;
  extraSystemPromptBlocks?: readonly string[];
  options?: BuildSystemPromptOptions;
  userPrompt?: string | readonly string[];
  toolSchemas?: string | readonly string[];
  repeatedContext?: string | readonly string[];
  previousTurnBlocks?: readonly string[];
  minRepeatBlockBytes?: number;
}

export interface SystemPromptBudgetAudit {
  systemPrompt: string;
  layers: {
    layer1: string;
    layer2Static: string;
    layer2Skills: string;
    layer3Dynamic: string;
  };
  breakdown: PromptBudgetBreakdown;
}

/**
 * Builds the exact system prompt and returns its reproducible `PromptBudgetBreakdown`
 * by cleanly separating static platform instructions (Layer 1 + Layer 2 static workflow)
 * from stage-scoped dynamic docs (invoked skills + Layer 3 constraints/hints).
 */
export function auditSystemPromptBudget(
  params: AuditSystemPromptBudgetParams,
): SystemPromptBudgetAudit {
  const assembled = assembleSystemPromptLayers(
    params.project,
    params.constraintsBlock,
    params.extraSystemPromptBlocks ?? [],
    params.options,
  );
  const breakdown = computePromptBudgetBreakdown({
    staticPlatformInstructions: [assembled.layer1, assembled.layer2Static].filter(Boolean),
    stageDynamicDocs: [assembled.layer2Skills, assembled.layer3Dynamic].filter(Boolean),
    ...(params.userPrompt !== undefined ? { userPrompt: params.userPrompt } : {}),
    ...(params.toolSchemas !== undefined ? { toolSchemas: params.toolSchemas } : {}),
    ...(params.repeatedContext !== undefined ? { repeatedContext: params.repeatedContext } : {}),
    ...(params.previousTurnBlocks !== undefined ? { previousTurnBlocks: params.previousTurnBlocks } : {}),
    ...(params.minRepeatBlockBytes !== undefined ? { minRepeatBlockBytes: params.minRepeatBlockBytes } : {}),
  });

  return {
    systemPrompt: assembled.systemPrompt,
    layers: {
      layer1: assembled.layer1,
      layer2Static: assembled.layer2Static,
      layer2Skills: assembled.layer2Skills,
      layer3Dynamic: assembled.layer3Dynamic,
    },
    breakdown,
  };
}

export interface PromptBudgetComparison {
  baselineStaticBytes: number;
  candidateStaticBytes: number;
  staticBytesDelta: number;
  /** Positive ratio indicating reduction in staticPlatformInstructionsBytes (e.g. 0.55 = 55% smaller). */
  staticBytesReductionRatio: number;
  baselinePlatformOverheadBytes: number;
  candidatePlatformOverheadBytes: number;
  platformOverheadReductionRatio: number;
  baselineTotalBytes: number;
  candidateTotalBytes: number;
  totalBytesDelta: number;
  staticShareRatioDelta: number;
  /** True when candidate cuts staticPlatformInstructionsBytes by >= 50% vs baseline. */
  meetsFiftyPercentStaticReductionTarget: boolean;
}

/**
 * Compares a baseline vs candidate `PromptBudgetBreakdown` to deterministically quantify
 * static platform instruction tax reductions (e.g. Wave 1C >= 50% reduction gate).
 */
export function comparePromptBudgetBreakdowns(
  baseline: PromptBudgetBreakdown,
  candidate: PromptBudgetBreakdown,
): PromptBudgetComparison {
  const staticBytesDelta = candidate.staticPlatformInstructionsBytes - baseline.staticPlatformInstructionsBytes;
  const staticBytesReductionRatio = roundRatio(
    baseline.staticPlatformInstructionsBytes - candidate.staticPlatformInstructionsBytes,
    baseline.staticPlatformInstructionsBytes,
  );
  const baselinePlatformOverheadBytes =
    baseline.staticPlatformInstructionsBytes + baseline.toolSchemasBytes;
  const candidatePlatformOverheadBytes =
    candidate.staticPlatformInstructionsBytes + candidate.toolSchemasBytes;
  const platformOverheadReductionRatio = roundRatio(
    baselinePlatformOverheadBytes - candidatePlatformOverheadBytes,
    baselinePlatformOverheadBytes,
  );
  const totalBytesDelta = candidate.totalMeasuredBytes - baseline.totalMeasuredBytes;
  const staticShareRatioDelta = Number((candidate.staticShareRatio - baseline.staticShareRatio).toFixed(6));

  return {
    baselineStaticBytes: baseline.staticPlatformInstructionsBytes,
    candidateStaticBytes: candidate.staticPlatformInstructionsBytes,
    staticBytesDelta,
    staticBytesReductionRatio,
    baselinePlatformOverheadBytes,
    candidatePlatformOverheadBytes,
    platformOverheadReductionRatio,
    baselineTotalBytes: baseline.totalMeasuredBytes,
    candidateTotalBytes: candidate.totalMeasuredBytes,
    totalBytesDelta,
    staticShareRatioDelta,
    meetsFiftyPercentStaticReductionTarget:
      baseline.staticPlatformInstructionsBytes > 0 && staticBytesReductionRatio >= 0.5,
  };
}
