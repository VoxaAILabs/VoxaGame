import { AiSettingsSchema, DEFAULT_ACP_AGENT_SETTINGS, DEFAULT_CLAUDE_CODE_SETTINGS } from "@pressmake/protocol";
import { expect, it, vi } from "vitest";
import { createAgentsPanelController } from "./quota-and-agents-panel.js";
import { createAgentAutosaveController, mergeCapturedAgentSettings } from "./agent-persistence.js";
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

it("keeps an implicit model and explicit effort when another project control is saved during discovery", () => {
  type Panel = Parameters<typeof createAgentsPanelController>;
  const control = () => ({
    options: [] as { value: string }[], value: "",
    addEventListener() {}, appendChild(option: { value: string }) { this.options.push(option); },
    replaceChildren(...options: { value: string }[]) { this.options = options; },
    querySelectorAll: () => [],
  });
  const dom = { selCodexModel: control(), selCodexEffort: control(), codexMcpList: control(),
    codexCapabilitiesBadge: {}, codexStatusTitle: {}, codexStatusDetail: {}, chkCodexEnabled: { checked: true } };
  const aiSettings = AiSettingsSchema.parse({ activeEngine: "codex-cli", codex: { enabled: true, reasoningEffort: "xhigh" } });
  const context = { dom, state: { settings: { aiSettings } } } as unknown as Panel[0];
  const local = { byokPresets: [], byokProfileDrafts: {}, customLlmModelsById: new Map(), aiModalProjectId: "first",
    codexStatus: null } as unknown as Panel[1];
  const callbacks = { updateSettingsNavBadges() {}, snapshotCurrentByokProfileDraft() {} };
  vi.stubGlobal("document", {
    createElement: () => ({}), getElementById: () => null, querySelector: () => ({ checked: true }),
  });
  try {
    const panel = createAgentsPanelController(context, local, callbacks as unknown as Panel[2]);
    panel.renderCodexStatusBox({ modelId: "", allowedMcpServers: [] });
    expect(dom.selCodexModel.options.map(o => o.value)).toEqual([""]);
    expect(dom.selCodexEffort.options.map(o => o.value)).toContain("xhigh");
    const autosave = createAgentAutosaveController(context, local,
      callbacks as unknown as Parameters<typeof createAgentAutosaveController>[2]);
    const snapshot = autosave.captureAgentFormSnapshot();
    expect(snapshot).toMatchObject({ codexRepairAssistance: true, codexEffort: "xhigh" });
    expect(snapshot.codexModelId).toBeUndefined();
  } finally { vi.unstubAllGlobals(); }
});
