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

it("disables an unverified diagnostic thread, tracks model changes and never disables revocation", () => {
  type Panel = Parameters<typeof createAgentsPanelController>;
  const model = { value: "", addEventListener() {} };
  const context = { dom: { selCodexModel: model }, state: { settings: {} } } as unknown as Panel[0];
  const local = { aiModalProjectId: "project", codexStatus: {
    compatible: true, signedIn: true, models: [{ id: "default-choice", isDefault: true }],
  } } as unknown as Panel[1];
  const box = { checked: false, disabled: false };
  const label = { textContent: "" };
  vi.stubGlobal("document", { getElementById: (id: string) => id === "chk-codex-repair-assist" ? box : label });
  try {
    const panel = createAgentsPanelController(context, local, {} as Panel[2]);
    panel.renderRepairPermission();
    expect(box.disabled).toBe(true);
    expect(label.textContent).toMatch(/仅用本地诊断|Local checks only/);
    local.codexStatus!.isolatedRepairModel = "default-choice";
    panel.renderRepairPermission();
    expect(box.disabled).toBe(false);
    model.value = "changed";
    panel.renderRepairPermission();
    expect(box.disabled).toBe(true);
    box.checked = true;
    panel.renderRepairPermission();
    expect(box.disabled).toBe(false);
  } finally { vi.unstubAllGlobals(); }
});
