import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkbenchAppContext } from "../app-context.js";
import { createWorkbenchI18n } from "../i18n.js";
import type { ProjectedStageObject, StudioProjectSnapshot } from "../types.js";
import { applyControl, boundSlot, controlLabel, controlsFor, createPromptSender, tuningSpecs } from "./actions.js";
import { ObjectInspector } from "./index.js";
import { placeInspector, reticleInsets } from "./placement.js";

vi.mock("./object-inspector.css", () => ({ default: new Uint8Array() }));

const hero: ProjectedStageObject = {
  objectId: "fox-2", label: "Fox", kind: "player", sceneId: "city", assetSlotId: "fox-idle",
  tuningKeys: ["runSpeed"], screenBounds: { x: 0.75, y: 0.35, w: 0.12, h: 0.24 },
};
const speed = {
  type: "number", key: "runSpeed", label: "Speed", category: "feel",
  min: 0, max: 100, step: 1, defaultValue: 30,
} as const;

// Keep browser-specific layout out of the controller and action tests.
class NodeStub extends EventTarget {
  className = "";
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  textContent = "";
  value = "";
  disabled = false;
  children: NodeStub[] = [];
  parent?: NodeStub;
  classList = { add: vi.fn(), remove: vi.fn() };
  style = { setProperty: vi.fn() };
  onclick?: () => void;
  oninput?: () => void;
  focus() {}
  get valueAsNumber() { return Number(this.value); }
  getBoundingClientRect() { return { top: 90, left: 10, width: 780, height: 544 }; }
  get offsetHeight() { return 340; }
  getAttribute(name: string) { return this.attrs.get(name); }
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  append(...nodes: (NodeStub | string)[]) {
    for (const node of nodes) {
      if (typeof node === "string") this.textContent += node;
      else { node.parent = this; this.children.push(node); }
    }
  }
  replaceChildren() { this.children = []; }
  before(node: NodeStub) { this.parent?.append(node); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this); }
  contains(target: NodeStub): boolean { return this === target || this.children.some(child => child.contains(target)); }
  all(): NodeStub[] { return [this, ...this.children.flatMap(node => node.all())]; }
  querySelector(selector: string) { return this.all().find(n => "." + n.className === selector); }
  querySelectorAll(selector: string) {
    return this.all().filter(n => n.className === (selector === "button" ? "oi-action" : "oi-range"));
  }
}

function setup() {
  const doc = Object.assign(new NodeStub(), { adoptedStyleSheets: [], getElementById: () => null });
  const observer = class { observe() {} disconnect() {} };
  vi.stubGlobal("document", Object.assign(doc, {
    createElement: () => new NodeStub(), createElementNS: () => new NodeStub(),
  }));
  vi.stubGlobal("Node", NodeStub);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { innerWidth: 1100, innerHeight: 680 }));
  vi.stubGlobal("CSSStyleSheet", class { replaceSync() {} });
  vi.stubGlobal("MutationObserver", observer);
  vi.stubGlobal("ResizeObserver", observer);

  const snap = {
    projectSessionId: "session", project: { projectId: "project" }, pointers: { previewRev: 2, casVersion: 2 },
    config: { specs: [speed, { ...speed, key: "gravity" }], values: { runSpeed: 45, gravity: 10 } },
    assetsManifest: { slots: [] },
  } as unknown as StudioProjectSnapshot;
  const frame = { projectSessionId: "session", revision: 2, sceneId: "city" };
  const app = new NodeStub();
  const toolbar = new NodeStub();
  toolbar.className = "stage-hud-actions";
  app.append(toolbar);
  const stage = { selectedObject: null as ProjectedStageObject | null };
  let picking = false;
  const unsubscribe = vi.fn();
  const onProjection = vi.fn(() => unsubscribe);
  const setPickMode = vi.fn((on: boolean) => { picking = on; });
  const tune = vi.fn(async (patch: Record<string, number>) => ({ tuning: patch, appliedKeys: Object.keys(patch) }));
  const runAiAgentTurn = vi.fn();
  const addNote = vi.fn();
  const creatorSession = { subscribe: vi.fn(), flushPendingEdits: vi.fn(), isSupported: () => false, getEffectiveParamValue: (_: string, n: number) => n };
  const ctx = {
    dom: {
      appWindow: app, stagePane: app, stageFrame: new NodeStub(), stageFrameBox: new NodeStub(),
      pickOverlay: new NodeStub(), selectionChip: new NodeStub(),
    },
    state: { shell: { surface: "workspace", activeTab: "game" }, project: { snapshot: snap }, stage, tuning: { draftValues: {} } },
    settings: { ...createWorkbenchI18n({ initialLocale: "en-US", storage: null }), getEffectiveMediaCapabilities: () => ({ model3dAvailable: false }) },
    stage: {
      getCurrentPreview: () => frame, getMountGeneration: () => 2, getAbState: () => null,
      getBridgeMode: () => "connected", getLastProjection: () => null,
      bridge: { onProjection, tune },
    },
    preview: {
      setPickMode, isPickModeActive: () => picking,
      clearSelectionUi() { picking = false; stage.selectedObject = null; inspector.render(null); },
    },
    shell: { updateStatusChrome: vi.fn(), isCurrentWorkspaceRevision: () => true, isSyncPendingSnapshot: () => false, isAnyWriteRunning: () => false },
    turns: { runAiAgentTurn }, stream: { addNote },
    tuning: { setDraftParam: vi.fn(), renderTuningPanel: vi.fn() },
    desktop: { listWorkspaceFiles: async () => [] }, creatorSession,
  } as unknown as WorkbenchAppContext;
  const inspector = new ObjectInspector(ctx, { container: null, creatorSession: ctx.creatorSession! });
  inspector.bind();
  const trigger = app.querySelector(".stage-hud-btn")!;
  const open = () => {
    trigger.onclick!();
    expect(picking).toBe(true);
    stage.selectedObject = hero;
    inspector.render(hero);
    picking = false;
    return app.querySelector(".object-inspector")!;
  };
  return { doc, app, trigger, setPickMode, open, unsubscribe, inspector, stage, ctx, snap, tune, runAiAgentTurn, addNote };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("stage inspection", () => {
  it.each(["toggle", "escape", "outside"])("opens on the selected id and releases the stage on %s", method => {
    const { doc, app, trigger, open, stage, unsubscribe, setPickMode } = setup();
    doc.dispatchEvent(new Event("pointerdown"));
    expect(setPickMode).not.toHaveBeenCalled();
    const panel = open();
    expect(panel.dataset.objectId).toBe(hero.objectId);
    expect(panel.getAttribute("aria-label")).toBe(hero.label);
    expect(trigger.getAttribute("aria-pressed")).toBe("true");
    if (method === "escape") doc.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
    else if (method === "outside") doc.dispatchEvent(new Event("pointerdown"));
    else trigger.onclick!();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(app.contains(panel)).toBe(false);
    expect(stage.selectedObject).toBeNull();
    expect(trigger.getAttribute("aria-pressed")).toBe("false");
    expect(doc.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" }))).toBe(true);
  });

  it("patches the mounted game and resets just the selected parameter to its saved value", async () => {
    const { open, ctx, tune, inspector } = setup();
    const panel = open();
    const slider = panel.querySelector(".oi-range")!;
    expect(slider.value).toBe("45");
    slider.value = "72";
    slider.oninput!();
    expect(tune).toHaveBeenCalledWith({ runSpeed: 72 });
    await vi.waitFor(() => expect(ctx.tuning.setDraftParam).toHaveBeenCalledWith("runSpeed", 72));
    panel.all().find(n => n.textContent === "Reset")!.onclick!();
    await vi.waitFor(() => expect(slider.value).toBe("45"));
    expect(tune).toHaveBeenLastCalledWith({ runSpeed: 45 });
    expect(tune).toHaveBeenCalledTimes(2);
    inspector.dismiss();
  });

  it("keeps a moving selection mounted but drops a vanished target and its pending prompt", () => {
    const { ctx, open, app, stage, unsubscribe } = setup();
    const panel = open();
    const project = vi.mocked(ctx.stage.bridge.onProjection).mock.calls[0]![0];
    const frame = { objects: [hero], selectedObjectId: hero.objectId } as Parameters<typeof project>[0];
    project(frame);
    project({ ...frame, objects: [{ ...hero, screenBounds: { x: 0.2, y: 0.5, w: 0.1, h: 0.1 } }] });
    expect(app.contains(panel)).toBe(true);
    project({ ...frame, objects: [] });
    expect(stage.selectedObject).toBeNull();
    expect(app.contains(panel)).toBe(false);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("discards a delayed legacy response after a newer Reset", async () => {
    const { open, ctx, tune, inspector } = setup();
    let finish!: (result: Awaited<ReturnType<typeof tune>>) => void;
    tune.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const panel = open();
    const slider = panel.querySelector(".oi-range")!;
    slider.value = "75";
    slider.oninput!();
    const reset = panel.all().find(n => n.textContent === "Reset")!;
    expect(reset.disabled).toBe(false);
    reset.onclick!();
    expect(slider.value).toBe("45");
    await vi.waitFor(() => expect(ctx.tuning.setDraftParam).toHaveBeenCalledWith("runSpeed", 45));
    finish({ appliedKeys: ["runSpeed"], tuning: { runSpeed: 75 } });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ctx.tuning.setDraftParam).toHaveBeenCalledOnce();
    expect(slider.value).toBe("45");
    inspector.dismiss();
  });

  it("uses the normal creator command and keeps draft acceptance distinct from stage confirmation", async () => {
    const { ctx, snap } = setup();
    const dispatchEdit = vi.fn(async () => ({
      ok: true, result: { normalizedPatch: { runSpeed: 60 } }, stageAckConfirmed: false,
    }));
    Object.assign(ctx.creatorSession!, { isSupported: () => true, getSnapshot: () => null, dispatchEdit });
    const control = controlsFor(ctx, snap, hero)[0]!;
    expect(await applyControl(ctx, snap, control, 60, "drag", () => true)).toEqual({ value: 60, confirmed: false });
    expect(dispatchEdit).toHaveBeenCalledWith(expect.objectContaining({
      target: { kind: "param", key: "runSpeed" }, patch: { runSpeed: 60 }, coalesceKey: "drag",
    }));
    expect(await applyControl(ctx, snap, control, 61, "drag", () => false)).toBeNull();
    expect(dispatchEdit).toHaveBeenCalledOnce();
  });

  it("keeps the typed target and acknowledges a prompt once, only after the host starts it", async () => {
    const { ctx, runAiAgentTurn, addNote } = setup();
    let current = true;
    const close = vi.fn();
    const send = createPromptSender(ctx, hero, "city", () => current, close);
    await Promise.all([send("  Recolor  "), send("Recolor")]);
    expect(runAiAgentTurn).toHaveBeenCalledOnce();
    const [text, options] = runAiAgentTurn.mock.calls[0]!;
    expect(text).toBe("Recolor");
    expect(options.selectedObject).toEqual({ objectId: "fox-2", label: "Fox", kind: "player", sceneId: "city" });
    expect(close).not.toHaveBeenCalled();
    options.onStarted();
    options.onStarted();
    expect(close).toHaveBeenCalledOnce();
    expect(addNote).toHaveBeenCalledOnce();
    current = false;
    expect(options.beforeSubmit()).toBe(false);
    await send("Wrong target");
    expect(runAiAgentTurn).toHaveBeenCalledOnce();
  });

  it("localizes authored and built-in controls in both locales", async () => {
    const { ctx } = setup();
    const object = { ...hero, props: { "pm:zh:thrust": "custom-local", "pm:en:thrust": "custom-global" } };
    for (const locale of ["zh-CN", "en-US"] as const) {
      await ctx.settings.setLocale(locale);
      const labels = ["Drive speed", "Turn rate", "Boost thrust", "Drift grip", "Mass", "Knockback", "Hull", "Camera FOV"];
      const translated = labels.map(label => controlLabel(ctx, hero, { label, key: "custom" }));
      if (locale === "zh-CN") {
        expect(translated.every(label => /^\p{Script=Han}+$/u.test(label))).toBe(true);
        expect(new Set(translated).size).toBe(labels.length);
      } else expect(translated).toEqual(labels);
      expect(controlLabel(ctx, object, { label: "Power", key: "thrust" }))
        .toBe(locale === "zh-CN" ? "custom-local" : "custom-global");
      expect(controlLabel(ctx, object, { key: "mass", labelZh: "local", labelEn: "global" }))
        .toBe(locale === "zh-CN" ? "local" : "global");
    }
  });

  it("updates live synthesis and material declarations without sending or replacing a draft", async () => {
    const { ctx, open, inspector, runAiAgentTurn } = setup();
    const panel = open();
    const project = vi.mocked(ctx.stage.bridge.onProjection).mock.calls[0]![0];
    const update = (audio: string) => project({ objects: [{ ...hero,
      props: { "pm:audio": audio, "pm:material": "procedural-pbr" } }], selectedObjectId: hero.objectId,
      sceneId: "city", phase: "playing", tick: 1, seed: 1, score: 0, ringsPassed: 0, totalRings: 0,
      hull: 1, maxHull: 1, boostCharge: 0, viewport: { cssWidth: 800, cssHeight: 600, dpr: 1 },
    });
    update("declared");
    const has = (value: string) => panel.all().some(n => n.textContent === value);
    panel.all().find(n => n.dataset.panel === "visual")!.onclick!();
    expect(has(ctx.settings.t("inspect.pbr"))).toBe(true);
    panel.all().find(n => n.dataset.panel === "audio")!.onclick!();
    await Promise.resolve();
    expect(has(ctx.settings.t("inspect.audioDeclared"))).toBe(true);
    expect(has(ctx.settings.t("inspect.audioActive"))).toBe(false);
    update("active");
    await Promise.resolve();
    expect(has(ctx.settings.t("inspect.audioActive"))).toBe(true);
    expect(has(ctx.settings.t("inspect.emptyAudio"))).toBe(false);
    const prompt = panel.querySelector(".oi-input")!;
    const swap = panel.all().find(n => n.textContent === ctx.settings.t("inspect.swapSound"))!;
    swap.onclick!();
    expect(prompt.value).toBe(ctx.settings.t("inspect.swapPrompt"));
    prompt.value = "Keep this draft";
    swap.onclick!();
    expect(prompt.value).toBe("Keep this draft");
    expect(runAiAgentTurn).not.toHaveBeenCalled();
    update("muted");
    expect(has(ctx.settings.t("inspect.audioMuted"))).toBe(true);
    inspector.dismiss();
  });

  it("reports empty panels and refuses guessed bindings", async () => {
    const { snap, open, inspector } = setup();
    snap.config = null;
    const panel = open();
    expect(panel.all().some(n => n.textContent === "No live controls for this object.")).toBe(true);
    panel.all().find(n => n.dataset.panel === "visual")!.onclick!();
    expect(panel.all().some(n => n.textContent === "No cloud 3D service connected")).toBe(true);
    expect(panel.all().some(n => n.textContent === "Open asset slot")).toBe(false);
    panel.all().find(n => n.dataset.panel === "audio")!.onclick!();
    await vi.waitFor(() => expect(panel.all().some(n => n.textContent === "No audio files in this project.")).toBe(true));
    expect(tuningSpecs({ ...hero, tuningKeys: ["missing"] }, [speed])).toEqual([]);
    expect(boundSlot(hero, [{ slotId: "fox", kind: "sprite" }] as never)).toBeUndefined();
    inspector.dismiss();
  });

  it("reserves the rounded canvas edges and applies legacy padding exactly once", () => {
    const frame = { width: 800, height: 480 };
    const full = { x: 0, y: 0, w: 1, h: 1 };
    const center = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 };
    for (const padded of [true, false]) {
      expect(reticleInsets(frame, full, padded)).toEqual({ left: 12, right: 12, top: 12, bottom: 12 });
      expect(reticleInsets({ width: 24, height: 48 }, full, padded)).toBeUndefined();
    }
    expect(reticleInsets(frame, center, true)).toEqual({ left: 200, right: 200, top: 120, bottom: 120 });
    expect(reticleInsets(frame, center, false)).toEqual({ left: 190, right: 190, top: 110, bottom: 110 });
    expect(reticleInsets(frame, { x: 0.99, y: 0.2, w: 0.01, h: 0.2 }, true)).toBeUndefined();
  });

  it.each([[1440, 900], [1100, 680]])("clamps around edge and central selections at %ix%i", (width, height) => {
    const frame = { left: 10, top: 90, width: width - 320, height: height - 130 };
    for (const x of [0, 0.4, 0.8]) for (const y of [0, 0.4, 0.8]) {
      const box = placeInspector(frame, { x, y, w: 0.2, h: 0.2 }, { width, height }, { width: 318, height: 400 })!;
      expect(box.left).toBeGreaterThanOrEqual(12);
      expect(box.top).toBeGreaterThanOrEqual(12);
      expect(box.top + 400).toBeLessThanOrEqual(height - 12);
      expect(box.left + box.width).toBeLessThanOrEqual(width - 12);
      expect(box.left + box.width <= frame.left + x * frame.width ||
        box.left >= frame.left + (x + 0.2) * frame.width).toBe(true);
    }
  });
});
