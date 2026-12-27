import { OFFICIAL_WEB_TEMPLATES } from "@pressmake/protocol";
import { officialCoverHashes } from "@pressmake/cloud-contract";
import { starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";

export interface OfficialStudioTemplate {
  readonly templateId: string;
  readonly templateVersion: string;
  readonly title: string;
  readonly engine: "phaser-2d" | "three-3d";
  readonly description: string;
  readonly gradient: string;
  readonly starterPrompt: string;
}

export const OFFICIAL_STUDIO_TEMPLATES: readonly OfficialStudioTemplate[] = OFFICIAL_WEB_TEMPLATES;

export function resolveFallbackRemixProvenance(releaseId: string) {
  const matched = starterManifests.find((item) => item.releaseId === releaseId);
  if (!matched) return null;
  const tpl = OFFICIAL_STUDIO_TEMPLATES.find((item) => item.templateId === matched.projectId);
  const title = tpl?.title ?? matched.projectId ?? matched.releaseId;
  return {
    releaseId: matched.releaseId,
    title,
    attribution: matched.remix.attribution ?? "Voxa Official",
    engine: matched.engine,
    expectedManifestDigest: matched.artifactDigest,
    allowed: matched.remix.allowed,
    editableSnapshot: matched.remix.editableSnapshot,
    contextualPromptStarter:
      tpl?.starterPrompt ??
      `Keep ${title}'s core ${matched.experience.coreAction.toLowerCase()} loop and add a new scoring twist.`,
  };
}

export const templateCovers: Readonly<Record<string, string>> = officialCoverHashes;

export { localizedTemplate } from "./template-labels.js";
