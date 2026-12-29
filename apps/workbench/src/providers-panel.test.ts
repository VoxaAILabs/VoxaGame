import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_AI_SETTINGS,
  buildFallbackMediaCapabilities,
  formatUnreadableSecretBadgeLabel,
  formatUnreadableSecretHint,
  formatUnreadableSecretShortStatus,
} from "./ai-config.js";
import { setActiveWorkbenchLocale } from "./i18n/runtime-locale.js";
import { createProvidersPanel } from "./providers-panel.js";

const CJK_RE = /[\u4e00-\u9fff]/;

class FakeClassList {
  private readonly set = new Set<string>();
  add(...tokens: string[]) {
    for (const t of tokens) if (t) this.set.add(t);
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t);
  }
  toggle(token: string, force?: boolean): boolean {
    const next = force !== undefined ? force : !this.set.has(token);
    if (next) this.set.add(token);
    else this.set.delete(token);
    return next;
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
  toString(): string {
    return [...this.set].join(" ");
  }
}

class FakeElement {
  readonly tagName: string;
  id = "";
  type = "";
  value = "";
  placeholder = "";
  title = "";
  autocomplete = "";
  disabled = false;
  checked = false;
  open = false;
  tabIndex = 0;
  dataset: Record<string, string> = {};
  readonly classList = new FakeClassList();
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  private _textContent = "";
  private _innerHTML = "";

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(val: string) {
    for (const token of this.classList.toString().split(/\s+/)) {
      if (token) this.classList.remove(token);
    }
    for (const token of val.split(/\s+/)) {
      if (token) this.classList.add(token);
    }
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return [this._textContent, ...this.children.map((c) => c.textContent)].join("");
  }
  set textContent(val: string) {
    this._textContent = val;
    this.children.length = 0;
  }

  get innerHTML(): string {
    return this._innerHTML;
  }
  set innerHTML(val: string) {
    this._innerHTML = val;
    if (val === "") {
      this._textContent = "";
      this.children.length = 0;
    }
  }

  get childElementCount(): number {
    return this.children.length;
  }

  get options(): FakeElement[] {
    return this.children.filter((c) => c.tagName === "OPTION");
  }

  append(...nodes: FakeElement[]): void {
    for (const n of nodes) this.appendChild(n);
  }

  appendChild(node: FakeElement): FakeElement {
    node.parentElement = this;
    this.children.push(node);
    return node;
  }

  insertBefore(node: FakeElement, ref: FakeElement | null): FakeElement {
    node.parentElement = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, node);
    else this.children.push(node);
    return node;
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, val);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }

  async click(): Promise<void> {
    const fns = this.listeners.get("click") ?? [];
    for (const fn of fns) {
      await fn({ stopPropagation() {}, preventDefault() {}, target: this, currentTarget: this });
    }
  }

  async change(): Promise<void> {
    const fns = this.listeners.get("change") ?? [];
    for (const fn of fns) {
      await fn({ stopPropagation() {}, preventDefault() {}, target: this, currentTarget: this });
    }
  }

  focus(): void {}

  closest(): FakeElement | null {
    return null;
  }

  insertAdjacentElement(_pos: string, el: FakeElement): FakeElement {
    return el;
  }

  private matchesSimple(selector: string): boolean {
    if (selector.startsWith("[data-")) {
      const m = /^\[data-([a-z0-9-]+)(?:="([^"]*)")?\]$/.exec(selector);
      if (!m) return false;
      const camel = m[1]!.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      if (!(camel in this.dataset)) return false;
      return m[2] === undefined || this.dataset[camel] === m[2];
    }
    if (selector.startsWith(".")) {
      return this.classList.contains(selector.slice(1));
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (child.matchesSimple(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function installFakeDocument() {
  const byId = new Map<string, FakeElement>();
  const fakeDocument = {
    createElement: (tag: string) => new FakeElement(tag),
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelector: () => null,
  };
  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    cb();
    return 0;
  });
  return { byId, fakeDocument };
}

describe("providers-panel unreadable secret UX and bilingual completeness", () => {
  beforeEach(() => {
    installFakeDocument();
  });

  afterEach(() => {
    setActiveWorkbenchLocale("zh-CN");
    vi.unstubAllGlobals();
  });

  function createHarness(initial: { configured: string[]; unreadable: string[] }) {
    const dom = {
      providerDefaultsRows: new FakeElement("div"),
      providerCapFilters: new FakeElement("div"),
      inpProviderSearch: new FakeElement("input"),
      providerAddCard: new FakeElement("div"),
      customProvCaps: new FakeElement("div"),
      customProvLlmFields: new FakeElement("div"),
      customProvImageFields: new FakeElement("div"),
      customProvSpeechFields: new FakeElement("div"),
      selCustomProvSpeechProto: new FakeElement("select"),
      inpCustomProvBaseUrl: new FakeElement("input"),
      customProvKeyHint: new FakeElement("p"),
      providersConnectedCount: new FakeElement("span"),
      providersConnectedList: new FakeElement("div"),
      providersAvailableCount: new FakeElement("span"),
      providersAvailableList: new FakeElement("div"),
      providersConnectedSection: new FakeElement("section"),
      providersAvailableSection: new FakeElement("section"),
      providersEmptyState: new FakeElement("div"),
      selByokPreset: Object.assign(new FakeElement("select"), { value: "openai" }),
    };

    const connections = {
      byokPresets: [],
      codexStatus: null,
      claudeStatus: null,
      antigravityStatus: null,
      configuredProviders: [...initial.configured],
      unreadableSecretProviders: [...initial.unreadable],
      customLlmModelsById: new Map(),
    };

    const desktop = {
      setProviderSecret: vi.fn(async ({ providerId }: { providerId: string; secret: string }) => {
        if (!connections.configuredProviders.includes(providerId)) {
          connections.configuredProviders.push(providerId);
        }
        connections.unreadableSecretProviders = connections.unreadableSecretProviders.filter(
          (id) => id !== providerId,
        );
        return {
          configuredProviders: [...connections.configuredProviders],
          unreadableSecretProviders: [...connections.unreadableSecretProviders],
        };
      }),
      deleteProviderSecret: vi.fn(async ({ providerId }: { providerId: string }) => {
        connections.configuredProviders = connections.configuredProviders.filter((id) => id !== providerId);
        connections.unreadableSecretProviders = connections.unreadableSecretProviders.filter(
          (id) => id !== providerId,
        );
        return {
          configuredProviders: [...connections.configuredProviders],
          unreadableSecretProviders: [...connections.unreadableSecretProviders],
        };
      }),
      saveAiSettings: vi.fn(async (next) => next),
      openExternalUrl: vi.fn(async () => ({ ok: true as const })),
      testByokConnection: vi.fn(async ({ providerId }: { providerId?: string }) => ({
        ok: true,
        latencyMs: 84,
        providerId: providerId ?? "elevenlabs",
        modelId: "eleven_flash_v2_5",
        replyPreview: "ElevenLabs (6 models)",
      })),
    };

    const state = {
      settings: {
        aiSettings: structuredClone(DEFAULT_AI_SETTINGS),
        mediaCaps: null,
      },
    };

    const showToast = vi.fn();
    const panel = createProvidersPanel(
      {
        assets: { renderAssetsPanel: vi.fn() },
        desktop,
        dom,
        shell: { showToast },
        state,
      } as never,
      connections,
      {
        getActiveConversationModelSummary: () => "AI",
        getEffectiveMediaCapabilities: () =>
          buildFallbackMediaCapabilities(
            state.settings.aiSettings,
            connections.configuredProviders,
            null,
            null,
            null,
            connections.unreadableSecretProviders,
          ),
        openAgentTab: vi.fn(),
        probeAntigravitySettings: vi.fn(async () => {}),
        probeClaudeCodeSettings: vi.fn(async () => {}),
        probeCodexSettings: vi.fn(async () => {}),
        refreshMediaCapabilities: vi.fn(async () => {}),
        renderByokPresetFields: vi.fn(),
        updateAiFooterChrome: vi.fn(),
        updateSettingsNavBadges: vi.fn(),
      },
    );

    return { dom, connections, desktop, panel, showToast, state };
  }

  it("separates offline props from the unavailable cloud default and restores real cloud choices", async () => {
    setActiveWorkbenchLocale("en-US");
    const { dom, panel, connections, desktop } = createHarness({ configured: [], unreadable: [] });
    panel.setSelection("model3d");
    panel.render();
    const select = () => dom.providerDefaultsRows.querySelector('[data-default-capability="model3d"]')!;
    expect(select().disabled).toBe(true);
    expect(select().options.map(o => o.textContent)).toEqual(["No cloud 3D provider connected"]);
    expect(dom.providerDefaultsRows.querySelector(".provider-3d-offline-note")!.textContent).toContain("offline");
    expect(dom.providersAvailableList.children.map(el => el.dataset.providerId)).not.toContain("pressmake-procedural-3d");
    expect(dom.providersAvailableCount.textContent).toBe(String(dom.providersAvailableList.children.length));
    await select().change();
    expect(desktop.saveAiSettings).not.toHaveBeenCalled();

    connections.configuredProviders.push("voxa3d");
    panel.render();
    expect(select().disabled).toBe(false);
    expect(select().options.some(o => o.textContent.includes("Voxa3D"))).toBe(true);
    expect(select().textContent).not.toContain("Procedural");
  });

  it("renders a subtle monochrome re-enter hint (never falsely Connected) in en-US with 0 CJK leaks and recovers on save", async () => {
    setActiveWorkbenchLocale("en-US");
    const { dom, desktop, panel } = createHarness({ configured: ["google"], unreadable: ["openai"] });
    panel.setSelection("all", "openai");
    panel.render();

    // Google is connected; OpenAI must be in Available (NOT Connected) because its saved ciphertext is unreadable!
    const connectedIds = dom.providersConnectedList.children.map((el) => el.dataset.providerId);
    const availableIds = dom.providersAvailableList.children.map((el) => el.dataset.providerId);
    expect(connectedIds).toContain("google");
    expect(connectedIds).not.toContain("openai");
    expect(availableIds).toContain("openai");

    const openaiCard = dom.providersAvailableList.children.find((el) => el.dataset.providerId === "openai")!;
    expect(openaiCard).toBeDefined();

    // Subtle monochrome muted badge (NO is-warn / is-error / colored fill)
    const unreadableBadge = openaiCard.querySelector('[data-secret-unreadable="true"]')!;
    expect(unreadableBadge).toBeDefined();
    expect(unreadableBadge.className).toBe("provider-status-pill is-muted");
    expect(unreadableBadge.textContent).toBe(formatUnreadableSecretBadgeLabel());

    // Expanded drawer shows neutral secret-badge (NOT .saved) and monochrome helper hint
    const secretBadge = openaiCard.querySelector(".secret-badge")!;
    expect(secretBadge.classList.contains("saved")).toBe(false);
    expect(secretBadge.textContent).toBe(formatUnreadableSecretShortStatus());

    const hintEl = openaiCard.querySelector('[data-secret-unreadable-hint="true"]')!;
    expect(hintEl).toBeDefined();
    expect(hintEl.className).toBe("provider-secret-reenter-hint");
    expect(hintEl.textContent).toBe(formatUnreadableSecretHint());

    // Zero CJK leaks anywhere in the rendered OpenAI card under en-US!
    expect(CJK_RE.test(openaiCard.textContent)).toBe(false);
    const keyInput = openaiCard.querySelector(".secret-row")!.querySelector("input")!;
    expect(CJK_RE.test(keyInput.placeholder)).toBe(false);

    // Re-entering and saving the API key moves OpenAI to Connected and clears the unreadable hint.
    keyInput.value = "sk-recovered-openai-key";
    const saveKeyBtn = openaiCard.querySelector(".secret-row")!.querySelector(".primary-btn")!;
    await saveKeyBtn.click();

    expect(desktop.setProviderSecret).toHaveBeenCalledWith({
      providerId: "openai",
      secret: "sk-recovered-openai-key",
    });
    expect(dom.providersConnectedList.children.map((el) => el.dataset.providerId)).toContain("openai");
    const recoveredCard = dom.providersConnectedList.children.find((el) => el.dataset.providerId === "openai")!;
    expect(recoveredCard.querySelector('[data-secret-unreadable="true"]')).toBeNull();
    expect(recoveredCard.querySelector('[data-secret-unreadable-hint="true"]')).toBeNull();
  });

  it("renders Chinese re-enter copy in zh-CN and allows clearing the stale unreadable entry", async () => {
    setActiveWorkbenchLocale("zh-CN");
    const { dom, desktop, panel } = createHarness({ configured: [], unreadable: ["voxa3d"] });
    panel.setSelection("all", "voxa3d");
    panel.render();

    const voxaCard = dom.providersAvailableList.children.find((el) => el.dataset.providerId === "voxa3d")!;
    expect(voxaCard.querySelector('[data-secret-unreadable="true"]')?.textContent).toBe("需重新保存 Key");
    expect(voxaCard.querySelector('[data-secret-unreadable-hint="true"]')?.textContent).toContain("系统钥匙串");

    const clearBtn = voxaCard.querySelector(".secret-row")!.querySelector(".outline-btn")!;
    expect(clearBtn.textContent).toBe("清除 Key");
    await clearBtn.click();

    expect(desktop.deleteProviderSecret).toHaveBeenCalledWith({ providerId: "voxa3d" });
    const clearedCard = dom.providersAvailableList.children.find((el) => el.dataset.providerId === "voxa3d")!;
    expect(clearedCard.querySelector('[data-secret-unreadable="true"]')).toBeNull();
    expect(clearedCard.querySelector('[data-secret-unreadable-hint="true"]')).toBeNull();
  });

  it("renders ElevenLabs default drawer cleanly with auto summary, readable voice dropdown, Test Connection, and collapsed Advanced in en-US and zh-CN", async () => {
    setActiveWorkbenchLocale("en-US");
    const { dom, desktop, panel } = createHarness({ configured: ["elevenlabs"], unreadable: [] });
    panel.setSelection("all", "elevenlabs");
    panel.render();

    const card = dom.providersConnectedList.children.find((el) => el.dataset.providerId === "elevenlabs")!;
    expect(card).toBeDefined();
    expect(CJK_RE.test(card.textContent)).toBe(false);

    // Clean Saved badge (never awkward "Key Saved (Untested)")
    const secretBadge = card.querySelector(".secret-badge")!;
    expect(secretBadge.textContent).toBe("Saved");
    expect(card.textContent).not.toContain("Key Saved (Untested)");

    // One-line auto summary
    const autoSummary = card.querySelector('[data-provider-auto-summary="true"]')!;
    expect(autoSummary.textContent).toBe("Models are selected automatically for Voice, SFX & Music.");

    // Friendly Default Voice dropdown with Auto default and human-readable labels (zero raw hash)
    const voiceSelect = card.querySelector('[data-provider-voice-select="true"]')!;
    expect(voiceSelect.value).toBe("");
    const optionTexts = voiceSelect.options.map((o) => o.textContent);
    expect(optionTexts[0]).toBe("Auto (Recommended)");
    expect(optionTexts.some((t) => t.includes("George"))).toBe(true);
    expect(optionTexts.some((t) => t.includes("Sarah"))).toBe(true);
    expect(optionTexts.some((t) => t.includes("Rachel"))).toBe(true);
    expect(optionTexts.some((t) => t.includes("JBFqnCBsd6RMkjVDRZzb"))).toBe(false);
    expect(card.textContent).not.toContain("JBFqnCBsd6RMkjVDRZzb");
    expect(card.textContent).not.toContain("eleven_flash_v2_5");
    expect(card.textContent).not.toContain("eleven_text_to_sound_v3");
    expect(card.textContent).not.toContain("music_v2_5");

    // Advanced disclosure is collapsed by default with no active override tag
    const advToggle = card.querySelector('[data-provider-advanced="true"]')!;
    const advBody = card.querySelector('[data-provider-advanced-body="true"]')!;
    expect(advToggle.getAttribute("aria-expanded")).toBe("false");
    expect(advBody.classList.contains("hidden")).toBe(true);
    expect(advToggle.querySelector('[data-provider-advanced-active="true"]')).toBeNull();

    // Selecting a curated voice saves immediately without opening Advanced
    voiceSelect.value = "EXAVITQu4vr4xnSDxMaL";
    await voiceSelect.change();
    expect(desktop.saveAiSettings).toHaveBeenCalledTimes(1);
    const savedSettings = desktop.saveAiSettings.mock.calls[0]![0];
    expect(savedSettings.providers.elevenlabs.defaultSpeechVoice).toBe("EXAVITQu4vr4xnSDxMaL");

    // Test Connection works for ElevenLabs
    const refreshedCard = dom.providersConnectedList.children.find((el) => el.dataset.providerId === "elevenlabs")!;
    const testBtn = refreshedCard.querySelector('[data-provider-test-btn="true"]')!;
    expect(testBtn.textContent).toBe("Test Connection");
    await testBtn.click();
    expect(desktop.testByokConnection).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "elevenlabs" }),
    );
    const testedCard = dom.providersConnectedList.children.find((el) => el.dataset.providerId === "elevenlabs")!;
    expect(testedCard.querySelector(".secret-badge")!.textContent).toBe("Connected");

    // Chinese locale check
    setActiveWorkbenchLocale("zh-CN");
    panel.render();
    const zhCard = dom.providersConnectedList.children.find((el) => el.dataset.providerId === "elevenlabs")!;
    expect(zhCard.querySelector('[data-provider-auto-summary="true"]')!.textContent).toContain("已自动配置配音、音效与背景音乐");
    expect(zhCard.querySelector('[data-provider-voice-select="true"]')!.options[0]!.textContent).toBe("自动选择（推荐）");
  });

  it("renders Voxa3D default drawer without voice row and preserves backward-compatible custom overrides inside Advanced", async () => {
    setActiveWorkbenchLocale("en-US");
    const { dom, panel, state } = createHarness({ configured: ["voxa3d", "elevenlabs"], unreadable: [] });
    state.settings.aiSettings.providers = {
      elevenlabs: {
        enabled: true,
        baseUrl: "https://proxy.example.com/v1",
        sfxModels: ["eleven_text_to_sound_v3"],
        defaultSpeechVoice: "cloned_voice_xyz_999",
      },
    };

    panel.setSelection("all", "voxa3d");
    panel.render();
    const voxaCard = dom.providersConnectedList.children.find((el) => el.dataset.providerId === "voxa3d")!;
    expect(voxaCard.querySelector('[data-provider-auto-summary="true"]')!.textContent).toBe(
      "3D generation modes are configured automatically.",
    );
    expect(voxaCard.querySelector('[data-provider-voice-row="true"]')).toBeNull();
    expect(voxaCard.querySelector('[data-provider-test-btn="true"]')).not.toBeNull();
    expect(voxaCard.querySelector('[data-provider-advanced="true"]')!.getAttribute("aria-expanded")).toBe("false");
    expect(voxaCard.querySelector('[data-provider-advanced-body="true"]')!.classList.contains("hidden")).toBe(true);
    expect(CJK_RE.test(voxaCard.textContent)).toBe(false);

    // ElevenLabs with saved custom overrides shows subtle indicator on Advanced summary and hides raw voice hash from default dropdown
    panel.setSelection("all", "elevenlabs");
    panel.render();
    const elevenCard = dom.providersConnectedList.children.find((el) => el.dataset.providerId === "elevenlabs")!;
    expect(elevenCard.querySelector('[data-provider-advanced-active="true"]')?.textContent).toContain("Custom overrides active");
    const voiceSelect = elevenCard.querySelector('[data-provider-voice-select="true"]')!;
    expect(voiceSelect.value).toBe("__custom__");
    expect(voiceSelect.options.some((o) => o.textContent.includes("cloned_voice_xyz_999"))).toBe(false);
    const customVoiceInput = elevenCard.querySelector('[data-advanced-field="customVoiceId"]')!;
    expect(customVoiceInput.value).toBe("cloned_voice_xyz_999");
    const baseUrlInput = elevenCard.querySelector('[data-advanced-field="baseUrl"]')!;
    expect(baseUrlInput.value).toBe("https://proxy.example.com/v1");
  });

  it("shows clean Saved status (never Key Saved Untested) when saving a key on media-only non-testable providers", async () => {
    setActiveWorkbenchLocale("en-US");
    const { dom, panel } = createHarness({ configured: [], unreadable: [] });
    panel.setSelection("all", "tripo");
    panel.render();

    const tripoCard = dom.providersAvailableList.children.find((el) => el.dataset.providerId === "tripo")!;
    const keyInput = tripoCard.querySelector(".secret-row")!.querySelector("input")!;
    keyInput.value = "tripo-secret-123";
    await tripoCard.querySelector(".secret-row")!.querySelector(".primary-btn")!.click();

    const savedCard = dom.providersConnectedList.children.find((el) => el.dataset.providerId === "tripo")!;
    expect(savedCard.querySelector(".secret-badge")!.textContent).toBe("Saved");
    expect(savedCard.querySelector('[data-provider-test-btn="true"]')).toBeNull();
    expect(savedCard.textContent).not.toContain("Untested");
  });

  it("renders a quiet bilingual voxa3d.ai API key link inside Voxa3D drawer and opens it via desktop.openExternalUrl", async () => {
    setActiveWorkbenchLocale("en-US");
    const { dom, desktop, panel } = createHarness({ configured: [], unreadable: [] });
    panel.setSelection("all", "voxa3d");
    panel.render();

    const voxaCard = dom.providersAvailableList.children.find((el) => el.dataset.providerId === "voxa3d")!;
    const enLink = voxaCard.querySelector('[data-voxa3d-get-key="true"]')!;
    expect(enLink).not.toBeNull();
    expect(enLink.textContent).toBe("Get API key at voxa3d.ai ↗");
    expect(CJK_RE.test(voxaCard.textContent)).toBe(false);

    await enLink.click();
    expect(desktop.openExternalUrl).toHaveBeenCalledWith({
      url: "https://voxa3d.ai/?utm_source=voxagame&utm_medium=desktop_app",
    });

    setActiveWorkbenchLocale("zh-CN");
    panel.render();
    const zhCard = dom.providersAvailableList.children.find((el) => el.dataset.providerId === "voxa3d")!;
    const zhLink = zhCard.querySelector('[data-voxa3d-get-key="true"]')!;
    expect(zhLink.textContent).toBe("前往 voxa3d.ai 获取 Key ↗");

    // Non-Voxa3D providers must not display the Voxa3D key link
    panel.setSelection("all", "elevenlabs");
    panel.render();
    const elevenCard = dom.providersAvailableList.children.find((el) => el.dataset.providerId === "elevenlabs")!;
    expect(elevenCard.querySelector('[data-voxa3d-get-key="true"]')).toBeNull();
  });
});
