import { expect, it, vi } from "vitest";
import { createWorkbenchState } from "../state.js";
import { createAgentsPanelController, type AgentsPanelCallbacks } from "./quota-and-agents-panel.js";
import type { SettingsLocalState, SettingsModalContext } from "./types.js";

it("keeps Antigravity gradient IDs scoped to each agent overview", () => {
  const makeElement = () => ({
    dataset: {} as Record<string, string>,
    innerHTML: "",
    addEventListener() {},
    append() {},
    appendChild() {},
    replaceChildren() {},
    setAttribute() {},
  });
  const created: ReturnType<typeof makeElement>[] = [];
  const list = makeElement();
  vi.stubGlobal("document", {
    getElementById: (id: string) => id === "agent-overview-list" ? list : null,
    createElement: () => {
      const node = makeElement();
      created.push(node);
      return node;
    },
  });
  try {
    const createPanel = () => createAgentsPanelController(
      { state: createWorkbenchState() } as SettingsModalContext,
      { configuredProviders: [], byokPresets: [] } as unknown as SettingsLocalState,
      {
        isAiReady: () => false,
        markInteraction: vi.fn(),
        openAgentDetail: vi.fn(),
        setAiModalTab: vi.fn(),
        persistAgentSettingsNow: vi.fn(),
        triggerImmediateAgentAutosave: vi.fn(),
        showMissingKey: vi.fn(),
        renderByokPresetFields: vi.fn(),
        updateSettingsNavBadges: vi.fn(),
        renderProvidersIfOpen: vi.fn(),
      },
    );
    const renderGradient = (panel: ReturnType<typeof createPanel>) => {
      created.length = 0;
      panel.renderAgentOverviewList();
      return created.find((node) => node.dataset.brand === "antigravity")?.innerHTML;
    };
    const first = createPanel();
    const second = createPanel();

    expect(renderGradient(first)).toContain('id="pm-ag-grad-a-1"');
    expect(renderGradient(first)).toContain('id="pm-ag-grad-a-2"');
    expect(renderGradient(second)).toContain('id="pm-ag-grad-a-1"');
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([
  { ready: false, saved: false, preferred: "pi-byok" },
  { ready: false, saved: true, preferred: "pi-byok" },
  { ready: true, saved: false, preferred: "codex-cli" },
])("prioritizes one setup route with local ready=$ready and saved key=$saved", ({ ready, saved, preferred }) => {
  const nodes: Array<{ dataset: Record<string, string> }> = [];
  function makeElement() {
    const node = {
      dataset: {} as Record<string, string>,
      addEventListener: vi.fn(), append: vi.fn(), appendChild: vi.fn(), replaceChildren: vi.fn(), setAttribute: vi.fn(),
    };
    nodes.push(node);
    return node;
  }
  const list = makeElement();
  const button = { disabled: false, hidden: false };
  vi.stubGlobal("document", {
    getElementById: (id: string) => id === "agent-overview-list" ? list : id === "btn-agent-set-default" ? button : null,
    createElement: makeElement,
  });
  try {
    const dom = { selByokPreset: { value: "openai" }, inpByokSecret: { value: "" } };
    const local = {
      configuredProviders: saved ? ["openai"] : [],
      byokPresets: [{ id: "openai", providerId: "openai" }],
      agentEngineTab: "pi-byok",
      codexStatus: { found: ready, compatible: ready, signedIn: ready, models: [] },
    };
    const panel = createAgentsPanelController(
      { state: createWorkbenchState(), dom } as unknown as SettingsModalContext,
      local as unknown as SettingsLocalState,
      { isAiReady: () => false } as AgentsPanelCallbacks,
    );
    panel.renderAgentOverviewList();
    expect(nodes.filter(n => n.dataset.preferred).map(n => n.dataset.overviewEngine)).toEqual([preferred]);
    expect(nodes.filter(n => n.dataset.overviewEngine)).toHaveLength(4);
    expect(nodes.some(n => n.dataset.overviewAction === "global-instructions")).toBe(true);
    panel.syncAgentDetailHeader();
    expect(button.disabled).toBe(!saved);
    expect(button.hidden).toBe(!saved);
    dom.inpByokSecret.value = "pending";
    panel.syncAgentDetailHeader();
    expect(button.hidden).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});
