import { afterEach, describe, expect, it, vi } from "vitest";
import { setActiveWorkbenchLocale } from "../i18n/runtime-locale.js";
import { createWorkbenchState } from "../state.js";
import { byokProviderName, createByokFormController } from "./byok-form.js";
import type { SettingsLocalState, SettingsModalContext } from "./types.js";

function fixture() {
  const secret = { value: "", focus: vi.fn(), setAttribute: vi.fn() };
  const feedback = { textContent: "", setAttribute: vi.fn() };
  const button = { textContent: "", classList: { toggle: vi.fn() } };
  const dom = {
    inpByokSecret: secret,
    byokTestStatus: feedback,
    selByokPreset: { value: "openai" },
    byokKeyBadge: { textContent: "" },
    btnByokSaveFetch: button,
    inpByokModel: { value: "unlisted" },
    byokSelectedModelName: { textContent: "" },
    byokSelectedModelId: { textContent: "" },
  };
  const desktop = { setProviderSecret: vi.fn() };
  const localState = {
    configuredProviders: [] as string[],
    byokPresets: [{ id: "openai", providerId: "openai", suggestedModels: ["listed"] }],
    byokModelsByPreset: new Map(),
  };
  const form = createByokFormController(
    { state: createWorkbenchState(), dom, desktop } as unknown as SettingsModalContext,
    localState as unknown as SettingsLocalState,
    {
      isAiReady: () => false,
      triggerImmediateAgentAutosave: vi.fn(),
      renderModelSwitcherList: vi.fn(),
      updateAiFooterChrome: vi.fn(),
      syncAgentDetailHeader: vi.fn(),
      updateSettingsFooterButton: vi.fn(),
      updateSettingsNavBadges: vi.fn(),
      refreshMediaCapabilities: vi.fn(),
    },
  );
  return { form, localState, dom, secret, feedback, button, desktop };
}

describe("API key setup", () => {
  afterEach(() => setActiveWorkbenchLocale("zh-CN"));

  it.each(["zh-CN", "en-US"] as const)("localizes the custom label without changing its identity in %s", locale => {
    setActiveWorkbenchLocale(locale);
    const preset = { id: "custom-openai", displayName: "raw provider label" } as const;
    const label = byokProviderName(preset);
    expect(label).toContain("OpenAI");
    expect(/\p{Script=Han}/u.test(label)).toBe(locale === "zh-CN");
    expect(preset.id).toBe("custom-openai");
  });

  it("keeps Save visible and focuses invalid input without touching credential storage", async () => {
    setActiveWorkbenchLocale("en-US");
    const { form, secret, feedback, button, desktop } = fixture();
    form.syncKeyActions();
    expect(button.classList.toggle).toHaveBeenCalledWith("hidden", false);
    expect(button.textContent).toBe("Save key");
    secret.value = "  ";
    expect(form.validateKey(true)).toBe(false);
    expect(feedback.setAttribute).toHaveBeenCalledWith("role", "alert");
    expect(secret.setAttribute).toHaveBeenCalledWith("aria-invalid", "true");
    expect(secret.focus).toHaveBeenCalled();
    expect(await form.persistPendingByokSecretIfPresent("openai")).toBe(false);
    expect(desktop.setProviderSecret).not.toHaveBeenCalled();
    secret.value = "two words";
    expect(form.validateKey()).toBe(false);
    expect(feedback.textContent).not.toContain(secret.value);
  });

  it("separates saved credentials from replacements and never claims an untested connection", () => {
    setActiveWorkbenchLocale("en-US");
    const { form, secret, localState, dom, button } = fixture();
    localState.configuredProviders.push("openai");
    expect(form.validateKey()).toBe(true);
    form.syncKeyActions();
    expect(dom.byokKeyBadge.textContent).toBe("Key saved securely");
    expect(button.classList.toggle).toHaveBeenCalledWith("hidden", true);
    secret.value = "fixture";
    form.syncKeyActions();
    expect(dom.byokKeyBadge.textContent).toBe("Key pending");
    expect(button.classList.toggle).toHaveBeenLastCalledWith("hidden", false);
  });

  it("does not clear the next provider's input if saving a key finishes late", async () => {
    const { desktop, secret, form, dom, localState } = fixture();
    secret.value = "first-fixture";
    desktop.setProviderSecret.mockResolvedValue({ configuredProviders: ["openai"] });
    const result = form.persistPendingByokSecretIfPresent("openai");
    dom.selByokPreset.value = "google";
    secret.value = "next-fixture";
    expect(await result).toBe(true);
    expect(desktop.setProviderSecret).toHaveBeenCalledWith({ providerId: "openai", secret: "first-fixture" });
    expect(localState.configuredProviders).toEqual(["openai"]);
    expect(secret.value).toBe("next-fixture");
  });

  it("shows a distinct model ID only when a friendly display name exists", () => {
    const { dom, form, localState } = fixture();
    for (const model of ["listed", "unlisted"]) {
      dom.inpByokModel.value = model;
      form.syncByokSelectedSummary("openai");
      expect(dom.byokSelectedModelName.textContent).toBe(model);
      expect(dom.byokSelectedModelId.textContent).toBe("");
    }
    localState.byokModelsByPreset.set("openai", { models: [{ id: "unlisted", name: "Friendly" }] });
    form.syncByokSelectedSummary("openai");
    expect(dom.byokSelectedModelName.textContent).toBe("Friendly");
    expect(dom.byokSelectedModelId.textContent).toBe("unlisted");
  });
});
