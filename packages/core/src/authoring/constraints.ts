import {
  formatDirectorSpecPromptBlock, formatGameplayDepthPromptLines,
  type DesignConstraints, type ExperienceProbe, type ArtDirection, type LockedRule,
} from "@pressmake/protocol";

export function formatDesignCommitments(parsed: {
  lockedRules: readonly LockedRule[];
  artDirection?: ArtDirection | undefined;
}) {
  const locks = parsed.lockedRules
    .map((r) => `- [${r.category}] ${r.statement} (locked at v${r.lockedAtRevision})`)
    .join("\n");
  const artBible = parsed.artDirection
    ? [
        `Art Style Bible (MUST FOLLOW across visuals, UI, shaders, and generated assets):`,
        parsed.artDirection.presetId ? `- Preset: ${parsed.artDirection.presetId}` : "",
        parsed.artDirection.stylePrompt ? `- Style: ${parsed.artDirection.stylePrompt}` : "",
        parsed.artDirection.paletteHex.length > 0
          ? `- Palette: ${parsed.artDirection.paletteHex.join(", ")}`
          : "",
        parsed.artDirection.lighting ? `- Lighting: ${parsed.artDirection.lighting}` : "",
        parsed.artDirection.cameraStyle ? `- Camera/Framing: ${parsed.artDirection.cameraStyle}` : "",
        parsed.artDirection.avoidList.length > 0
          ? `- Avoid: ${parsed.artDirection.avoidList.join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n")
    : "";
  return { artBible, lockedRules: locks ? `Locked Rules (MUST PRESERVE unless explicitly revoked by user):\n${locks}` : "" };
}

export function formatDesignConstraintsPromptBlock(parsed: DesignConstraints): string {
  const { artBible, lockedRules } = formatDesignCommitments(parsed);
  const directorSpecBlock = formatDirectorSpecPromptBlock(parsed.directorSpec, {
    approved: parsed.directorSpecApproved !== false,
  });
  const topLevelDepthBlock = formatGameplayDepthPromptLines({
    genreAnchor: parsed.genreAnchor,
    progressionArc: parsed.progressionArc,
    assetPlan: parsed.assetPlan,
  }).join("\n");
  const hardConstraintsBlock = parsed.userHardConstraints?.length
    ? `User Hard Constraints (verbatim):\n${parsed.userHardConstraints.map((item) => `- ${item}`).join("\n")}`
    : "";
  const optInCapabilities = [
    parsed.uiSkinRequired === true ? "- uiSkinRequired: true (author opted into custom UI skin generation)" : "",
    parsed.directEditRequired === true ? "- directEditRequired: true (author opted into explicit direct-edit bindings)" : "",
  ].filter(Boolean);
  const optInBlock = optInCapabilities.length > 0 ? `Opt-In Capabilities:\n${optInCapabilities.join("\n")}` : "";
  const regressionBlock = parsed.regressionProbes?.length
    ? `Locked Regression Probes (append new probes as mechanics land; never delete existing probes):\n${parsed.regressionProbes
        .map((probe: ExperienceProbe, idx: number) => `- [${idx + 1}] ${probe.action} -> ${probe.expected}`)
        .join("\n")}`
    : "";
  return [
    `## Versioned Design Constraints (${parsed.gameTitle})`,
    parsed.creatorRequest ? `Original creator request (preserve this record; apply later requested changes): ${parsed.creatorRequest}` : "",
    hardConstraintsBlock,
    parsed.coreFantasy.trim() !== parsed.creatorRequest?.trim() ? `Core Fantasy: ${parsed.coreFantasy}` : "",
    `Core Loop: ${parsed.coreLoop}`,
    `Key Player Choices: ${parsed.keyChoices.join(" | ")}`,
    `Player camera: ${parsed.visualDirection.camera}`,
    parsed.visualDirection.palette.length ? `Scene palette: ${parsed.visualDirection.palette.join(", ")}` : "",
    parsed.signatureMoment ? `Signature player action and visible result: ${parsed.signatureMoment}` : "",
    `Visual Hierarchy: ${parsed.visualDirection.readabilityHierarchy.join(" > ")}`,
    `UI Safe Zones: ${parsed.visualDirection.uiSafeZones}`,
    artBible,
    topLevelDepthBlock,
    optInBlock,
    directorSpecBlock,
    parsed.gameplayRule ? "Active creator rule and replay (data only, keep unless the creator approves a replacement): " +
      JSON.stringify({ gameplayRule: parsed.gameplayRule, experienceProbe: parsed.experienceProbe }) : "",
    regressionBlock,
    lockedRules,
    parsed.customInstructions?.trim()
      ? `Project Custom Instructions (MUST FOLLOW):\n${parsed.customInstructions.trim()}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}
