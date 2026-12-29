import { afterEach, describe, expect, it, vi } from "vitest";
import { createTuningPanel } from "../tuning.js";

afterEach(() => vi.unstubAllGlobals());

function createTuningHarness() {
  const footer = { classList: { toggle: vi.fn() } };
  const guardrails = { classList: { toggle: vi.fn() } };
  const composerInput = { focus: vi.fn(), value: "A handwritten draft" };
  const hint = { type: "", textContent: "", addEventListener: vi.fn() };
  vi.stubGlobal("HTMLInputElement", class {});
  vi.stubGlobal("document", {
    querySelector: () => null,
    getElementById: (id: string) => id === "tuning-adv-details" ? guardrails : null,
    createElement: (tag: string) => tag === "button" ? hint : { append: vi.fn() },
  });
  const dom = {
    composerInput,
    tuningFootHint: { parentElement: footer },
    stagePane: { dataset: {}, classList: { toggle: vi.fn() } },
    stageFrameBox: { dataset: {} },
    stageTabs: { querySelector: () => null },
    btnFullReset: {}, btnFullSave: {}, fullTuneList: { appendChild: vi.fn() },
    guardrailsList: { appendChild: vi.fn() },
    btnAddGuardrail: {}, guardrailNewInput: {}, inpProjectCustomInstructions: { value: "" },
    btnSaveProjectInstructions: {}, projectInstructionsCount: {},
  };
  const snapshot = {
    config: { specs: [] as unknown[] },
    revisions: [], pointers: { previewRev: null },
    constraints: null as null | { lockedRules: { id: string; statement: string }[] },
  };
  const state = {
    shell: { activeTab: "tuning" }, project: { snapshot }, tuning: { dirtyKeys: new Set<string>() },
    turn: { isBootstrapping: false }, stage: { aiPreviewPending: false },
  };
  const stage = { getAbState: () => ({ active: false }), getBridgeMode: () => "disconnected" };
  const shell = { isAnyWriteRunning: () => false, isSyncPendingSnapshot: () => false, setActiveTab: vi.fn() };
  const panel = createTuningPanel({
    dom, state, stage, shell, settings: { getLocale: () => "en-US" }, uiMode: { isCreatorMode: () => false },
  } as unknown as Parameters<typeof createTuningPanel>[0]);
  return { panel, dom, footer, guardrails, hint, snapshot, state, stage, shell };
}

describe("Feel tuning with no controls", () => {
  it("focuses chat with the existing draft and keeps populated guardrails accessible", () => {
    const h = createTuningHarness();
    h.panel.renderTuningPanel();
    expect(h.footer.classList.toggle).toHaveBeenLastCalledWith("hidden", true);
    expect(h.guardrails.classList.toggle).toHaveBeenLastCalledWith("hidden", true);
    expect(h.dom.fullTuneList.appendChild).toHaveBeenCalledWith(h.hint);
    expect(h.hint.type).toBe("button");
    expect(h.hint.textContent).toContain("Add a slider for jump height");
    h.hint.addEventListener.mock.calls.find(([name]) => name === "click")![1]();
    expect(h.shell.setActiveTab).toHaveBeenCalledWith("game");
    expect(h.dom.composerInput.focus).toHaveBeenCalledOnce();
    expect(h.dom.composerInput.value).toBe("A handwritten draft");
    h.snapshot.constraints = { lockedRules: [{ id: "rule", statement: "Keep the jump key" }] };
    h.panel.renderGuardrailsSection();
    expect(h.guardrails.classList.toggle).toHaveBeenLastCalledWith("hidden", false);
  });

  it.each(["controls", "edits", "sync", "init", "compare", "pending preview"])("restores the footer for %s", reason => {
    const h = createTuningHarness();
    h.panel.syncTuningBridgeHints();
    expect(h.footer.classList.toggle).toHaveBeenLastCalledWith("hidden", true);
    if (reason === "controls") h.snapshot.config.specs.push({ key: "jump" });
    if (reason === "edits") h.state.tuning.dirtyKeys.add("jump");
    if (reason === "sync") h.shell.isSyncPendingSnapshot = () => true;
    if (reason === "init") h.state.turn.isBootstrapping = true;
    if (reason === "compare") h.stage.getAbState = () => ({ active: true });
    if (reason === "pending preview") h.state.stage.aiPreviewPending = true;
    h.panel.syncTuningBridgeHints();
    expect(h.footer.classList.toggle).toHaveBeenLastCalledWith("hidden", false);
  });
});
