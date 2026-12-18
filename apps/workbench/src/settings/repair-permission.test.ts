import { AiSettingsSchema, DEFAULT_ACP_AGENT_SETTINGS, DEFAULT_CLAUDE_CODE_SETTINGS } from "@pressmake/protocol";
import { expect, it } from "vitest";
import { mergeCapturedAgentSettings } from "./agent-persistence.js";
import type { CapturedAgentFormSnapshot } from "./types.js";

it("saves and revokes billable diagnosis only for the edited project", () => {
  const base = AiSettingsSchema.parse({ activeEngine: "codex-cli", codex: { enabled: true } });
  const form: CapturedAgentFormSnapshot = {
    presetId: base.byok.presetId, providerId: base.byok.providerId, chosenModelId: base.byok.modelId,
    isCustom: false, byokProfileDrafts: {}, projectId: "first", codexNetwork: "disabled", codexAllowedMcp: [],
    codexEnabled: true, codexImage: false, codexWebSearch: "disabled", codexEffort: "xhigh",
    claudeEnabled: false, claudePermissionMode: DEFAULT_CLAUDE_CODE_SETTINGS.permissionMode,
    agEnabled: false, agPermissionMode: DEFAULT_ACP_AGENT_SETTINGS.permissionMode, agSandbox: true, customInstructions: "",
  };
  const saved = (input: typeof base, changes: Partial<CapturedAgentFormSnapshot>) =>
    AiSettingsSchema.parse(mergeCapturedAgentSettings(input, { ...form, ...changes }));
  expect(saved(base, {}).codex.projectPermissions.first?.repairAssistance).toBeUndefined();
  const granted = saved(base, { codexRepairAssistance: true });
  const other = saved(granted, { projectId: "other" });
  expect(other.codex.projectPermissions.first?.repairAssistance).toBe("allow-billable-read-only");
  expect(other.codex.projectPermissions.other?.repairAssistance).toBeUndefined();
  const revoked = saved(other, { codexRepairAssistance: false });
  expect(revoked.codex.projectPermissions.first?.repairAssistance).toBeUndefined();
  expect(revoked.codex.reasoningEffort).toBe("xhigh");
});
