import { expect, it, vi } from "vitest";
import { createStudioAndGodotPanelController } from "./studio-and-godot-panel.js";

it("exposes project extension management without installed plugins and ignores a stale button", async () => {
  type Args = Parameters<typeof createStudioAndGodotPanelController>;
  let click!: () => Promise<void>;
  const button = {
    textContent: "", disabled: false,
    addEventListener: (type: string, handler: () => Promise<void>) => { if (type === "click") click = handler; },
  };
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.stubGlobal("document", { createElement: () => button });
  try {
    const project = { snapshot: { project: { projectId: "one", engineId: "three-3d" }, projectSessionId: "session" } };
    const manageProjectExtension = vi.fn(async () => ({ action: "imported", revision: 2, targetPath: "assets/import.png" }));
    const refreshSnapshot = vi.fn();
    const replaceChildren = vi.fn();
    const controller = createStudioAndGodotPanelController({
      state: { project, settings: {} }, projects: { refreshSnapshot }, shell: { showToast: vi.fn() },
      desktop: { manageProjectExtension, listInstalledPlugins: async () => ({ plugins: [], issues: [] }) },
      dom: {
        aiSettingsModal: { classList: { contains: () => true } }, btnRefreshPlugins: { className: "outline-btn" },
        pluginsCountBadge: { classList: { toggle: vi.fn() } }, pluginsInstalledList: { replaceChildren },
      },
    } as unknown as Args[0], { aiModalTab: "studio" } as Args[1], { studioText: vi.fn() } as unknown as Args[2]);
    await controller.refreshInstalledPluginsUi();
    expect(replaceChildren).toHaveBeenCalledWith(button);
    expect(button.textContent).toMatch(/离线模块|offline modules/);
    await click();
    expect(manageProjectExtension).toHaveBeenCalledWith({ projectId: "one", projectSessionId: "session" });
    expect(refreshSnapshot).toHaveBeenCalledWith("session");
    project.snapshot.projectSessionId = "other";
    await click();
    expect(manageProjectExtension).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
