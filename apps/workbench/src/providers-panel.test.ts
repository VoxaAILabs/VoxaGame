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

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, val);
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

    return { dom, connections, desktop, panel, showToast };
  }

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
});
