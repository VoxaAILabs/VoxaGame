import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CANONICAL_ARTICULATED_VEHICLE_CLAUSE,
  CANONICAL_HUMANOID_TPOSE_CLAUSE,
  MAX_REFERENCE_IMAGE_RAW_BYTES,
  MAX_VOXA_PROMPT_CHARS,
} from "@pressmake/protocol";
import { tt } from "../i18n/runtime-locale.js";
import { createAssetsWorkshop } from "../assets-workshop.js";
import {
  AI3D_PROMPT_PRESET_CHIPS,
  DEFAULT_AI3D_CATEGORY,
  DEFAULT_AI3D_PRESET_IDS,
  DEFAULT_AI3D_TARGET_POLYCOUNT,
  HERO_AI3D_TARGET_POLYCOUNT,
  MAX_AI3D_REFERENCE_IMAGE_BYTES,
  autoGrowAi3dTextarea,
  buildAi3dGeneratePayload,
  composeAi3dPrompt,
  createMediaTasksAndAiGenController,
  formatModel3dPendingTaskTitle,
  resolveAi3dCategorySpec,
} from "./media-tasks-and-ai-gen.js";
import { mediaOperationStatus, type AssetsWorkshopContext, type AssetsWorkshopLocalState } from "./types.js";
import { mediaTaskQueueStorageKey, readMediaTaskQueue } from "../workshop-helpers.js";

const VALID_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

class FakeClassList {
  private readonly set = new Set<string>();
  add(...tokens: string[]): void {
    for (const t of tokens) if (t) this.set.add(t);
  }
  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
  }
  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.set.has(token)) {
        this.set.delete(token);
        return false;
      }
      this.set.add(token);
      return true;
    }
    if (force) this.set.add(token);
    else this.set.delete(token);
    return force;
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class FakeElement {
  readonly tagName: string;
  id = "";
  className = "";
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  parentElement: FakeElement | null = null;
  textContent = "";
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  title = "";
  src = "";
  alt = "";
  type = "";
  scrollHeight = 52;
  options: Array<{ value: string }> = [{ value: "" }];
  isConnected = true;

  constructor(tagName: string, id = "") {
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "id") this.id = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "src") this.src = "";
  }

  appendChild<T extends FakeElement>(child: T): T {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  append(...nodes: FakeElement[]): void {
    for (const n of nodes) this.appendChild(n);
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const c of this.children) c.parentElement = null;
    this.children.length = 0;
    this.append(...nodes);
  }

  insertAdjacentHTML(): void {}

  addEventListener(type: string, cb: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  click(): void {
    for (const cb of this.listeners.get("click") ?? []) cb({ target: this });
  }

  dispatchEvent(ev: { type: string; [key: string]: unknown }): void {
    for (const cb of this.listeners.get(ev.type) ?? []) cb(ev);
  }

  focus(): void {}

  querySelectorAll<T = FakeElement>(selector: string): T[] {
    const out: FakeElement[] = [];
    const match = (el: FakeElement): boolean => {
      if (selector === "[data-ai3d-category]") return typeof el.dataset.ai3dCategory === "string";
      if (selector === "[data-assets-cat]") return typeof el.dataset.assetsCat === "string";
      if (selector.startsWith(".")) return el.className.split(/\s+/).includes(selector.slice(1));
      return false;
    };
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (match(child)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out as unknown as T[];
  }

  querySelector<T = FakeElement>(selector: string): T | null {
    return this.querySelectorAll<T>(selector)[0] ?? null;
  }
}

const origDocument = globalThis.document;
const origWindow = globalThis.window;

afterEach(() => {
  if (origDocument === undefined) {
    // @ts-expect-error restore node global
    delete globalThis.document;
  } else {
    globalThis.document = origDocument;
  }
  if (origWindow === undefined) {
    // @ts-expect-error restore node global
    delete globalThis.window;
  } else {
    globalThis.window = origWindow;
  }
});

describe("P0-3, P1-6 & P2-10: Workshop 3D Reference Image, Auto-Grow Textarea, Preset Chips & Friendly Status", () => {
  it("P2-10: composes preset chips cleanly without mutating user text and omits unchecked presets", () => {
    expect(AI3D_PROMPT_PRESET_CHIPS.map((c) => c.label)).toEqual(["不要底座", "自然站姿", "游戏流畅面数"]);
    expect(DEFAULT_AI3D_PRESET_IDS).toEqual(["no-base", "game-poly"]);

    const basePrompt = "银蓝铠甲的东方剑客，手持星辰大剑";
    const withDefaults = composeAi3dPrompt(basePrompt, DEFAULT_AI3D_PRESET_IDS);
    expect(withDefaults).toContain(basePrompt);
    expect(withDefaults).toContain("no base");
    expect(withDefaults).toContain("game-ready");
    expect(withDefaults).not.toContain("T-pose");

    const withAll = composeAi3dPrompt(basePrompt, ["no-base", "natural-pose", "game-poly"]);
    expect(withAll).toContain("no base");
    expect(withAll).toContain("T-pose");
    expect(withAll).toContain("game-ready");

    const withNone = composeAi3dPrompt(basePrompt, []);
    expect(withNone).toBe(basePrompt);

    // Budget-aware composition fits only clauses within maxChars and never blocks or mutates a 600-char prompt.
    const nearLimit = "x".repeat(550);
    const partialFit = composeAi3dPrompt(nearLimit, DEFAULT_AI3D_PRESET_IDS, 600);
    expect(partialFit.length).toBeLessThanOrEqual(600);
    expect(partialFit).toContain("no base");
    expect(partialFit).not.toContain("game-ready");

    const exact600 = `${"x".repeat(599)}Z`;
    expect(composeAi3dPrompt(exact600, DEFAULT_AI3D_PRESET_IDS, 600)).toBe(exact600);
  });

  it("P0-3 & P2-10: buildAi3dGeneratePayload switches to image-to-3d when referenceImage is selected and text-to-3d when cleared", () => {
    const withWorkspaceRef = buildAi3dGeneratePayload({
      projectId: "proj-1",
      projectSessionId: "11111111-1111-4111-8111-111111111111",
      idempotencyKey: "op-ref-ws",
      rawPrompt: "星刃剑豪",
      activePresets: ["no-base", "game-poly"],
      referenceImage: {
        source: "workspace",
        label: "剑豪概念图",
        workspaceRelPath: "assets/hero-concept.png",
        previewUrl: VALID_PNG_DATA_URL,
      },
      assetProfile: "static",
      targetPolycount: 10000,
      pbr: true,
    });
    expect(withWorkspaceRef.mode).toBe("image-to-3d");
    expect(withWorkspaceRef.referenceImage).toEqual({ workspaceRelPath: "assets/hero-concept.png" });
    expect(withWorkspaceRef.prompt).toContain("星刃剑豪");
    expect(withWorkspaceRef.prompt).toContain("no base");
    expect(withWorkspaceRef.targetPolycount).toBe(10000);

    const withLocalRef = buildAi3dGeneratePayload({
      projectId: "proj-1",
      projectSessionId: "11111111-1111-4111-8111-111111111111",
      idempotencyKey: "op-ref-local",
      rawPrompt: "",
      activePresets: ["no-base"],
      referenceImage: {
        source: "local",
        label: "valkyrie.png",
        dataUrl: VALID_PNG_DATA_URL,
        previewUrl: VALID_PNG_DATA_URL,
      },
      assetProfile: "static",
      pbr: true,
    });
    expect(withLocalRef.mode).toBe("image-to-3d");
    expect(withLocalRef.referenceImage).toEqual({ dataUrl: VALID_PNG_DATA_URL });
    expect(withLocalRef.prompt).toContain("根据参考图生成 3D 模型");
    expect(withLocalRef.prompt).not.toContain("valkyrie.png");

    const textOnly = buildAi3dGeneratePayload({
      projectId: "proj-1",
      projectSessionId: "11111111-1111-4111-8111-111111111111",
      idempotencyKey: "op-text",
      rawPrompt: "木质宝箱",
      activePresets: [],
      referenceImage: null,
      assetProfile: "static",
      pbr: true,
    });
    expect(textOnly.mode).toBe("text-to-3d");
    expect("referenceImage" in textOnly).toBe(false);
    expect(textOnly.prompt).toBe("木质宝箱");
    expect(DEFAULT_AI3D_TARGET_POLYCOUNT).toBe(50_000);
    expect(HERO_AI3D_TARGET_POLYCOUNT).toBe(100_000);
    expect(textOnly.targetPolycount).toBe(50_000);
    expect(textOnly.assetTier).toBe("standard");

    const heroPayload = buildAi3dGeneratePayload({
      projectId: "proj-1",
      projectSessionId: "11111111-1111-4111-8111-111111111111",
      idempotencyKey: "op-hero",
      rawPrompt: "极光赛车",
      activePresets: [],
      referenceImage: null,
      assetProfile: "static",
      assetTier: "hero",
      pbr: true,
    });
    expect(heroPayload.targetPolycount).toBe(100_000);
    expect(heroPayload.assetTier).toBe("hero");
    expect(heroPayload.texture).toBe(true);
    expect(heroPayload.pbr).toBe(true);

    // Item 282: Automatic 3-way category preset mapping (Prop / Character / Vehicle)
    expect(DEFAULT_AI3D_CATEGORY).toBe("prop");
    expect(resolveAi3dCategorySpec("prop")).toMatchObject({
      assetProfile: "static",
      assetTier: "standard",
      targetPolycount: 50_000,
      presets: ["no-base", "game-poly"],
    });
    expect(resolveAi3dCategorySpec("prop").posePreset).toBeUndefined();

    expect(resolveAi3dCategorySpec("character")).toMatchObject({
      assetProfile: "animated-humanoid",
      assetTier: "hero",
      targetPolycount: 100_000,
      presets: ["no-base", "natural-pose", "game-poly"],
      posePreset: "t-pose",
    });

    expect(resolveAi3dCategorySpec("vehicle")).toMatchObject({
      assetProfile: "articulated-vehicle",
      assetTier: "hero",
      targetPolycount: 100_000,
      presets: ["no-base", "game-poly"],
    });
    expect(resolveAi3dCategorySpec("vehicle").posePreset).toBeUndefined();

    const charPayload = buildAi3dGeneratePayload({
      projectId: "proj-1",
      projectSessionId: "11111111-1111-4111-8111-111111111111",
      idempotencyKey: "op-char",
      rawPrompt: "绯红战姬",
      category: "character",
      referenceImage: null,
    });
    expect(charPayload).toMatchObject({
      mode: "text-to-3d",
      assetProfile: "animated-humanoid",
      assetTier: "hero",
      targetPolycount: 100_000,
      posePreset: "t-pose",
      texture: true,
      pbr: true,
    });
    expect(charPayload.prompt).toContain("no base");
    expect(charPayload.prompt).toContain("T-pose");
    expect(charPayload.prompt).toContain("game-ready");

    const vehiclePayload = buildAi3dGeneratePayload({
      projectId: "proj-1",
      projectSessionId: "11111111-1111-4111-8111-111111111111",
      idempotencyKey: "op-veh",
      rawPrompt: "未来悬浮跑车",
      category: "vehicle",
      referenceImage: null,
    });
    expect(vehiclePayload).toMatchObject({
      mode: "text-to-3d",
      assetProfile: "articulated-vehicle",
      assetTier: "hero",
      targetPolycount: 100_000,
      texture: true,
      pbr: true,
    });
    expect("posePreset" in vehiclePayload).toBe(false);
    expect(vehiclePayload.prompt).toContain("no base");
    expect(vehiclePayload.prompt).toContain("game-ready");
    expect(vehiclePayload.prompt).not.toContain("T-pose");
  });

  it("Item 282: controller wires Prop/Character/Vehicle segmented presets, always forces textured+PBR, supports reference image, and auto-grows textarea", async () => {
    const byId = new Map<string, FakeElement>();
    const reg = (tag: string, id: string) => {
      const el = new FakeElement(tag, id);
      byId.set(id, el);
      return el;
    };

    const promptTextarea = reg("textarea", "ai-3d-prompt-input");
    promptTextarea.scrollHeight = 84;
    const categorySeg = reg("div", "ai-3d-category-seg");
    const propBtn = new FakeElement("button");
    propBtn.dataset.ai3dCategory = "prop";
    const charBtn = new FakeElement("button");
    charBtn.dataset.ai3dCategory = "character";
    const vehicleBtn = new FakeElement("button");
    vehicleBtn.dataset.ai3dCategory = "vehicle";
    categorySeg.append(propBtn, charBtn, vehicleBtn);
    const refEmpty = reg("div", "ai-3d-ref-empty");
    const refSelected = reg("div", "ai-3d-ref-selected");
    refSelected.classList.add("hidden");
    const refThumb = reg("img", "ai-3d-ref-thumb");
    const refName = reg("span", "ai-3d-ref-name");
    const refModeTag = reg("span", "ai-3d-ref-mode-tag");
    const refPicker = reg("div", "ai-3d-ref-picker");
    refPicker.classList.add("hidden");
    reg("div", "ai-3d-ref-picker-grid");
    reg("button", "btn-ai-3d-ref-project");
    reg("button", "btn-ai-3d-ref-local");
    reg("button", "btn-ai-3d-ref-clear");
    reg("button", "btn-ai-3d-ref-picker-close");
    reg("input", "ai-3d-ref-file-input");
    reg("div", "ai-3d-slot-context");
    reg("span", "ai-3d-slot-context-text");
    reg("button", "btn-ai-3d-slot-context-clear");
    reg("div", "studio3d-task-strip");
    reg("div", "ai-audio-task-strip");

    const storageMap = new Map<string, string>();
    const fakeDocument = {
      getElementById: (id: string) => byId.get(id) ?? null,
      createElement: (tag: string) => new FakeElement(tag),
      querySelector: () => null,
    };
    const fakeWindow = {
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storageMap.set(k, v);
        },
        removeItem: (k: string) => {
          storageMap.delete(k);
        },
      },
      addEventListener: () => {},
    };
    globalThis.document = fakeDocument as unknown as Document;
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;

    const generateModel3dAsset = vi.fn(async () => ({
      outcome: "pending" as const,
      provider: "voxa3d",
      model: "textured",
      jobId: "job-ui-1",
      phase: "queued" as const,
      stageMessage: "排队等待空位，请稍候",
    }));

    const promptLimit = new FakeElement("span");
    const statusHint = new FakeElement("span");
    const opInput = new FakeElement("input");
    const genBtn = new FakeElement("button");
    const resumeBtn = new FakeElement("button");

    const context = {
      dom: {
        ai3dPromptInput: promptTextarea,
        ai3dCategorySeg: categorySeg,
        ai3dPromptLimit: promptLimit,
        ai3dStatusHint: statusHint,
        ai3dOperationId: opInput,
        btnAi3dGenerate: genBtn,
        btnAi3dResume: resumeBtn,
        aiAudioOperationId: new FakeElement("input"),
        aiAudioStatusHint: new FakeElement("span"),
        aiAudioKindSelect: new FakeElement("select"),
        aiAudioDurationInput: new FakeElement("input"),
        aiAudioLoopCheck: new FakeElement("input"),
        aiAudioPromptInput: new FakeElement("input"),
        btnAiAudioGenerate: new FakeElement("button"),
        btnAiAudioResume: new FakeElement("button"),
        aiAudioPreviewBox: new FakeElement("div"),
        aiAudioPreviewAudio: new FakeElement("audio"),
        aiAudioPreviewMeta: new FakeElement("div"),
        assetSlotGrid: new FakeElement("div"),
        assetsCatPills: new FakeElement("div"),
      },
      desktop: { generateModel3dAsset },
      shell: { showToast: vi.fn(), isAnyWriteRunning: () => false, updateStatusChrome: () => {}, isSyncPendingSnapshot: () => false },
      state: {
        project: {
          snapshot: {
            project: { projectId: "proj-ui", name: "MOBA" },
            projectSessionId: "44444444-4444-4444-8444-444444444444",
            pointers: { previewRev: 1, casVersion: 1 },
            assetsManifest: { slots: [] },
          },
          projectSwitching: false,
        },
        turn: { isMutatingTurn: false, activeTurnToken: null, activeTurnPhase: null },
      },
      settings: {
        getEffectiveMediaCapabilities: () => ({
          model3dAvailable: true,
          availableModels: {
            model3d: [
              { providerId: "voxa3d", modelId: "mesh", protocol: "voxa-3d-mcp", displayName: "Untextured" },
              { providerId: "voxa3d", modelId: "textured", protocol: "voxa-3d-mcp", displayName: "PBR" },
            ],
          },
          // Even if an older config defaulted to untextured "mesh", the workshop MUST always submit "textured" + PBR!
          resolvedDefaults: {
            model3d: { providerId: "voxa3d", modelId: "mesh", protocol: "voxa-3d-mcp", displayName: "Untextured" },
          },
        }),
        openAiSettingsModal: vi.fn(),
      },
    } as unknown as AssetsWorkshopContext;

    const localState = {
      ai3dBusy: false,
      aiAudioBusy: false,
      ai3dCategory: "prop" as const,
      ai3dLastPreview: null,
      aiAudioLastPreview: null,
      collectedMediaOperations: new Set<string>(),
      mediaNotices: new Map(),
      workspaceImages: [],
      mediaPreviewCache: new Map(),
      assetsCategory: "model3d",
      requestSeq: { audio: 0, model3d: 0, blender: 0 },
    } as unknown as AssetsWorkshopLocalState;

    let localEngine = false;
    const ctrl = createMediaTasksAndAiGenController(context, localState, {
      isLocal3dEngineActive: () => localEngine,
      loadModelIntoInlineViewport: vi.fn(),
      loadAudioIntoWaveformStage: vi.fn(),
      renderStudio3dShelf: vi.fn(),
      renderAudioStudioShelf: vi.fn(),
      resetWorkspaceMedia: vi.fn(),
      renderAssetsPanel: vi.fn(),
      refreshWorkspaceMediaSection: vi.fn(async () => {}),
    });

    // 1) Auto-grow clamps height between 44 and 108px
    autoGrowAi3dTextarea(promptTextarea as unknown as HTMLTextAreaElement);
    expect(promptTextarea.style.height).toBe("84px");
    promptTextarea.scrollHeight = 240;
    autoGrowAi3dTextarea(promptTextarea as unknown as HTMLTextAreaElement);
    expect(promptTextarea.style.height).toBe("108px");

    // 2) Reference image in Auto mode: image-to-3d stays static/50k standard, forced textured + PBR
    promptTextarea.value = "绯红战姬双刃角色";
    ctrl.setSelectedReferenceImage({
      source: "workspace",
      label: "绯红战姬立绘",
      workspaceRelPath: "assets/valkyrie-concept.png",
      previewUrl: VALID_PNG_DATA_URL,
    });
    expect(refSelected.classList.contains("hidden")).toBe(false);
    expect(refEmpty.classList.contains("hidden")).toBe(true);
    expect(refName.textContent).toBe("绯红战姬立绘");
    expect(refThumb.src).toBe(VALID_PNG_DATA_URL);
    expect(refModeTag.textContent).toBe("用参考图生成 3D");
    expect(genBtn.textContent).toBe("仅按图片生成");
    expect(promptTextarea.disabled).toBe(true);
    expect(promptLimit.textContent).toBe("仅按参考图生成（文字草稿已保留）");
    expect(ctrl.getResolvedIntent().assetProfile).toBe("static");
    localEngine = true;
    expect(ctrl.getResolvedIntent().assetProfile).toBe("animated-humanoid");
    ctrl.setIntentOverride("articulated_wheels");
    localEngine = false;
    expect(ctrl.getResolvedIntent().assetProfile).toBe("articulated-vehicle");
    ctrl.resetIntentOverride();
    expect(ctrl.getResolvedIntent().assetProfile).toBe("static");

    await ctrl.handleAi3d(false);
    expect(generateModel3dAsset).toHaveBeenCalledTimes(1);
    const firstCall = (generateModel3dAsset.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(firstCall.mode).toBe("image-to-3d");
    expect(firstCall.referenceImage).toEqual({ workspaceRelPath: "assets/valkyrie-concept.png" });
    expect(firstCall.prompt).toBe("根据参考图生成 3D 模型");
    expect(firstCall.providerId).toBe("voxa3d");
    expect(firstCall.modelId).toBe("textured");
    expect(firstCall.texture).toBe(true);
    expect(firstCall.pbr).toBe(true);
    expect(firstCall.assetProfile).toBe("static");
    expect(firstCall.targetPolycount).toBe(50_000);
    expect(firstCall.assetTier).toBe("standard");
    expect("posePreset" in firstCall).toBe(false);
    // Visible textarea MUST remain clean (unpolluted by preset English clauses!)
    expect(promptTextarea.value).toBe("绯红战姬双刃角色");
    expect(statusHint.textContent).toContain("排队等待空位");

    // 3) Clear ref image -> resolve3dAssetIntent auto-infers Character (animated-humanoid, 100k hero, T-pose, no-base, game-ready)
    ctrl.clearSelectedReferenceImage();
    expect(genBtn.textContent).toBe("生成 3D");
    expect(promptTextarea.disabled).toBe(false);
    const autoCharIntent = ctrl.getResolvedIntent();
    expect(autoCharIntent.mappedCategory).toBe("character");
    expect(autoCharIntent.structure).toBe("humanoid-tpose");
    expect(ctrl.getTargetPolycount()).toBe(100_000);

    await ctrl.handleAi3d(false);
    expect(generateModel3dAsset).toHaveBeenCalledTimes(2);
    const secondCall = (generateModel3dAsset.mock.calls[1] as unknown as [Record<string, unknown>])[0];
    expect(secondCall.mode).toBe("text-to-3d");
    expect(secondCall.referenceImage).toBeUndefined();
    expect(secondCall.providerId).toBe("voxa3d");
    expect(secondCall.modelId).toBe("textured");
    expect(secondCall.texture).toBe(true);
    expect(secondCall.pbr).toBe(true);
    expect(secondCall.assetProfile).toBe("animated-humanoid");
    expect(secondCall.posePreset).toBe("t-pose");
    expect(secondCall.targetPolycount).toBe(100_000);
    expect(secondCall.assetTier).toBe("hero");
    expect(secondCall.prompt).toContain("T-pose");
    expect(secondCall.prompt).toContain("no base");
    expect(secondCall.prompt).toContain("game-ready");
    expect(promptTextarea.value).toBe("绯红战姬双刃角色");

    // 4) Manual override to Vehicle (or auto vehicle prompt) -> articulated-vehicle, 100k hero, no T-pose, textured + PBR
    ctrl.setIntentOverride("articulated_wheels");
    expect(ctrl.getSelectedCategory()).toBe("vehicle");
    expect(ctrl.getTargetPolycount()).toBe(100_000);

    await ctrl.handleAi3d(false);
    expect(generateModel3dAsset).toHaveBeenCalledTimes(3);
    const thirdCall = (generateModel3dAsset.mock.calls[2] as unknown as [Record<string, unknown>])[0];
    expect(thirdCall.assetProfile).toBe("articulated-vehicle");
    expect(thirdCall.targetPolycount).toBe(100_000);
    expect(thirdCall.assetTier).toBe("hero");
    expect("posePreset" in thirdCall).toBe(false);
    expect(thirdCall.prompt).toContain("no base");
    expect(thirdCall.prompt).toContain("game-ready");
    expect(thirdCall.prompt).not.toContain("T-pose");
    expect(thirdCall.modelId).toBe("textured");
    expect(thirdCall.texture).toBe(true);
    expect(thirdCall.pbr).toBe(true);

    // 5) Resetting to Auto / Prop restores 50k standard; 2000-char Voxa prompt works cleanly while 2001 chars stays blocked.
    expect(MAX_VOXA_PROMPT_CHARS).toBe(2000);
    expect(MAX_AI3D_REFERENCE_IMAGE_BYTES).toBe(MAX_REFERENCE_IMAGE_RAW_BYTES);
    ctrl.resetIntentOverride();
    promptTextarea.value = "一个木头宝箱";
    expect(ctrl.getResolvedIntent().mappedCategory).toBe("prop");
    expect(ctrl.getTargetPolycount()).toBe(50_000);

    promptTextarea.value = "x".repeat(2001);
    expect(ctrl.syncAi3dPromptLimit()).toBe(true);
    expect(promptLimit.textContent).toContain("2001/2000");
    expect(promptTextarea.getAttribute("aria-invalid")).toBe("true");
    expect(genBtn.disabled).toBe(true);

    // Character & Vehicle honestly show user-available budget after canonical pose/vehicle clauses,
    // and a detailed 1200-char prompt (previously broken by the 8000->600 cliff) stays enabled across categories!
    const expectedCharBudget = MAX_VOXA_PROMPT_CHARS - CANONICAL_HUMANOID_TPOSE_CLAUSE.length - 1;
    const expectedVehicleBudget = MAX_VOXA_PROMPT_CHARS - CANONICAL_ARTICULATED_VEHICLE_CLAUSE.length - 1;
    promptTextarea.value = "a".repeat(1200);
    ctrl.setIntentOverride("humanoid_tpose");
    expect(ctrl.syncAi3dPromptLimit()).toBe(false);
    expect(genBtn.disabled).toBe(false);
    promptTextarea.value = "a".repeat(expectedCharBudget + 1);
    expect(ctrl.syncAi3dPromptLimit()).toBe(true);
    expect(promptLimit.textContent).toContain(`${expectedCharBudget + 1}/${expectedCharBudget}`);

    promptTextarea.value = "v".repeat(expectedVehicleBudget + 1);
    ctrl.setIntentOverride("articulated_wheels");
    expect(ctrl.syncAi3dPromptLimit()).toBe(true);
    expect(promptLimit.textContent).toContain(`${expectedVehicleBudget + 1}/${expectedVehicleBudget}`);

    ctrl.resetIntentOverride();
    const exact2000 = `${"x".repeat(1999)}Z`;
    promptTextarea.value = exact2000;
    expect(ctrl.syncAi3dPromptLimit()).toBe(false);
    expect(promptTextarea.getAttribute("aria-invalid")).toBeNull();
    expect(genBtn.disabled).toBe(false);
    await ctrl.handleAi3d(false);
    expect(generateModel3dAsset).toHaveBeenCalledTimes(4);
    const fourthCall = (generateModel3dAsset.mock.calls[3] as unknown as [Record<string, unknown>])[0];
    expect(fourthCall.prompt).toBe(exact2000);
    expect(fourthCall.assetProfile).toBe("static");
    expect(fourthCall.targetPolycount).toBe(50_000);
  });

  it("P1-6 & UX guardrails: formats stage-aware 3D status, friendly 429 queue messages, ultra-minimal 3D dock HTML, and zero innerHTML", async () => {
    expect(mediaOperationStatus({ outcome: "pending", phase: "queued" })).toContain("排队等待空位");
    expect(mediaOperationStatus({ outcome: "pending", phase: "generating", progressPct: 48 })).toContain("正在建模与贴图（48%）");
    expect(mediaOperationStatus({ outcome: "pending", phase: "exporting", progressPct: 92 })).toContain("正在导出模型（92%）");
    const queueErr = mediaOperationStatus({
      outcome: "failed",
      errorMessage: "Voxa3D MCP text_to_3d rate-limited (429): no_more_concurrent_tasks: limit reached",
    });
    expect(queueErr).toContain("本次任务已结束");
    expect(queueErr).not.toMatch(/429|no_more_concurrent_tasks/i);

    expect(formatModel3dPendingTaskTitle("3D 模型", "星刃剑豪", "排队等待空位，请稍候", null)).toBe("排队等待空位「星刃剑豪」…");
    expect(formatModel3dPendingTaskTitle("3D 模型", "星刃剑豪", "正在建模与贴图", 45)).toBe("正在建模与贴图「星刃剑豪」… (45%)");
    expect(formatModel3dPendingTaskTitle("3D 模型", "星刃剑豪", "正在导出模型", 95)).toBe("正在导出模型「星刃剑豪」… (95%)");

    const stagePaneHtml = await readFile(new URL("../partials/stage-pane.html", import.meta.url), "utf8");
    expect(stagePaneHtml).toContain('id="ai-3d-prompt-input"');
    expect(stagePaneHtml).toContain("<textarea");
    expect(stagePaneHtml).not.toContain('<input id="ai-3d-prompt-input"');
    expect(stagePaneHtml).toContain('id="studio3d-ref-popover"');
    expect(stagePaneHtml).toContain('id="studio3d-import-popover"');
    expect(stagePaneHtml).toContain('id="studio3d-task-id-popover" data-dev-only="true"');
    expect(stagePaneHtml).toContain('id="btn-studio3d-task-id-toggle"');
    // Wave 2 PR 2: permanent 3-way segmented control removed; replaced by conditional monochrome auto-intent hint + 3-item override menu
    expect(stagePaneHtml).not.toContain('id="ai-3d-category-seg"');
    expect(stagePaneHtml).toContain('id="studio3d-intent-hint"');
    expect(stagePaneHtml).toContain('id="studio3d-intent-popover"');
    expect(stagePaneHtml).toContain('id="studio3d-local3d-undo-bar"');
    expect(stagePaneHtml).toContain('id="btn-studio3d-ref-guard-visual-remake"');
    expect(stagePaneHtml).toContain('id="btn-local3d-menu-save-new"');
    expect(stagePaneHtml).toContain('id="btn-local3d-compare-prev"');
    expect(stagePaneHtml).toContain('id="ai-3d-cap-badge"');
    expect(stagePaneHtml).toContain('id="studio3d-origin"');
    expect(stagePaneHtml).toContain('id="studio3d-referential-guard"');
    expect(stagePaneHtml).toContain('id="btn-studio3d-more"');
    expect(stagePaneHtml).toContain('id="studio3d-more-popover"');
    expect(stagePaneHtml).not.toContain('id="studio3d-voxa-powered"');
    expect(stagePaneHtml).not.toContain('id="studio3d-voxa-guide"');
    expect(stagePaneHtml).not.toContain('id="studio3d-engine-upsell"');
    expect(stagePaneHtml).not.toContain('id="studio3d-size-pill"');
    expect(stagePaneHtml).not.toContain("Powered by Voxa3D");
    expect(stagePaneHtml).toContain('id="assets-ai-3d-section"');
    expect(stagePaneHtml).not.toContain('id="studio3d-mode-tabs"');
    expect(stagePaneHtml).not.toContain('id="assets-3d-section"');
    expect(stagePaneHtml).not.toContain('id="prop3d-preset-chips"');
    expect(stagePaneHtml).not.toContain('id="prop3d-output-path-input"');
    expect(stagePaneHtml).not.toContain("免费低模");
    expect(stagePaneHtml).not.toContain("Free Low-Poly");
    expect(stagePaneHtml).not.toContain('id="studio3d-params-popover"');
    expect(stagePaneHtml).not.toContain('id="btn-studio3d-params-toggle"');
    expect(stagePaneHtml).not.toContain('id="ai-3d-model-select"');
    expect(stagePaneHtml).not.toContain('id="ai-3d-pbr-check"');
    expect(stagePaneHtml).not.toContain('id="ai-3d-profile-select"');
    expect(stagePaneHtml).not.toContain('id="ai-3d-poly-select"');
    expect(stagePaneHtml).not.toContain('id="btn-ai-3d-tier-toggle"');
    expect(stagePaneHtml).not.toContain('id="ai-3d-preset-chips"');
    expect(stagePaneHtml).not.toContain("纯白模");
    expect(stagePaneHtml).not.toContain("不要底座");
    expect(stagePaneHtml).not.toContain("真实光泽");

    // Strictly ONE 3D creation prompt input inside #studio3d-omni-dock
    const omniDockMatch = stagePaneHtml.match(/id="studio3d-omni-dock"[\s\S]*?<!-- Focused Studio 3:/);
    expect(omniDockMatch).not.toBeNull();
    const dockMarkup = omniDockMatch![0];
    expect(dockMarkup.match(/<textarea\b/g)).toHaveLength(1);
    expect(dockMarkup.match(/<input\b/g)).toBeNull();

    const tsSource = await readFile(new URL("./media-tasks-and-ai-gen.ts", import.meta.url), "utf8");
    expect(tsSource).not.toMatch(/\.innerHTML\s*=/);
    expect(tsSource).not.toContain("studio3d-mode-tabs");
    expect(tsSource).not.toContain("免费低模");
    expect(tsSource).not.toContain("Free Low-Poly");

    const css = await readFile(new URL("./workshop-3d.css", import.meta.url), "utf8");
    expect(css).toContain('[data-theme="light"]');
    expect(css).not.toContain("#assets-3d-section");
    expect(css).not.toContain(".studio3d-mode-tabs");
    expect(css).not.toMatch(/#a855f7|#9333ea|#c026d3|#8b5cf6/i);
  });

  it("Item 286: single 3D input submits identically on Enter and button click, ignores Shift+Enter/IME, and guides cleanly when disconnected", async () => {
    const byId = new Map<string, FakeElement>();
    const reg = (tag: string, id: string) => {
      const el = new FakeElement(tag, id);
      byId.set(id, el);
      return el;
    };

    const promptTextarea = reg("textarea", "ai-3d-prompt-input");
    const genBtn = reg("button", "btn-ai-3d-generate");
    const categorySeg = reg("div", "ai-3d-category-seg");
    const propBtn = new FakeElement("button");
    propBtn.dataset.ai3dCategory = "prop";
    const charBtn = new FakeElement("button");
    charBtn.dataset.ai3dCategory = "character";
    const vehicleBtn = new FakeElement("button");
    vehicleBtn.dataset.ai3dCategory = "vehicle";
    categorySeg.append(propBtn, charBtn, vehicleBtn);
    reg("div", "ai-3d-ref-empty");
    reg("div", "ai-3d-ref-selected").classList.add("hidden");
    reg("img", "ai-3d-ref-thumb");
    reg("span", "ai-3d-ref-name");
    reg("span", "ai-3d-ref-mode-tag");
    reg("div", "ai-3d-ref-picker").classList.add("hidden");
    reg("div", "ai-3d-ref-picker-grid");
    reg("div", "ai-3d-slot-context");
    reg("span", "ai-3d-slot-context-text");
    reg("div", "studio3d-task-strip");
    reg("div", "ai-audio-task-strip");
    reg("div", "studio3d-shell");
    const capBadge = reg("button", "ai-3d-cap-badge");
    const capBadgeText = reg("span", "ai-3d-cap-badge-text");
    capBadge.appendChild(capBadgeText);
    const dockNote = reg("div", "studio3d-local3d-dock-note");
    dockNote.classList.add("hidden");
    const dockNoteText = reg("span", "studio3d-local3d-dock-note-text");
    const dockNoteAction = reg("button", "btn-local3d-dock-note-action");
    dockNote.append(dockNoteText, dockNoteAction);

    const storageMap = new Map<string, string>();
    globalThis.document = {
      documentElement: { dataset: {} },
      getElementById: (id: string) => byId.get(id) ?? null,
      createElement: (tag: string) => new FakeElement(tag),
      createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
      querySelector: () => null,
      addEventListener: () => {},
    } as unknown as Document;
    globalThis.window = {
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => { storageMap.set(k, v); },
        removeItem: (k: string) => { storageMap.delete(k); },
      },
      addEventListener: () => {},
      requestAnimationFrame: () => 0,
    } as unknown as Window & typeof globalThis;

    const namedDom: Record<string, FakeElement> = {
      ai3dPromptInput: promptTextarea,
      btnAi3dGenerate: genBtn,
      ai3dCategorySeg: categorySeg,
      ai3dPromptLimit: new FakeElement("span"),
      ai3dCapBadge: capBadge,
      assetsAi3dSection: new FakeElement("div", "assets-ai-3d-section"),
    };
    const fallbackDom = new Map<string, FakeElement>();
    const domProxy = new Proxy(namedDom, {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        let el = fallbackDom.get(prop);
        if (!el) {
          el = new FakeElement("div", prop);
          fallbackDom.set(prop, el);
        }
        return el;
      },
    });

    const generateModel3dAsset = vi.fn(async () => ({
      outcome: "pending" as const,
      provider: "voxa3d",
      model: "textured",
      jobId: "job-enter-click",
      phase: "queued" as const,
    }));
    const showToast = vi.fn();
    const openAiSettingsModal = vi.fn();
    let model3dAvailable = true;

    const workshop = createAssetsWorkshop({
      dom: domProxy,
      desktop: { generateModel3dAsset },
      stage: { getAbState: () => null },
      shell: {
        showToast,
        isAnyWriteRunning: () => false,
        updateStatusChrome: () => {},
        isSyncPendingSnapshot: () => false,
        isCurrentWorkspaceRevision: () => true,
        setActiveTab: () => {},
      },
      state: {
        shell: { activeTab: "assets" },
        project: {
          snapshot: {
            project: { projectId: "proj-single-3d", name: "Arena", engineId: "three-3d" },
            projectSessionId: "66666666-6666-4666-8666-666666666666",
            pointers: { previewRev: 1, casVersion: 1 },
            assetsManifest: { slots: [] },
          },
          projectSwitching: false,
        },
        turn: { isMutatingTurn: false, activeTurnToken: null, activeTurnPhase: null },
        stage: {},
        settings: { aiSettings: { mediaDefaults: {} } },
      },
      settings: {
        getEffectiveMediaCapabilities: () => ({
          imageAvailable: false,
          speechAvailable: false,
          sfxAvailable: false,
          musicAvailable: false,
          model3dAvailable,
          providers: model3dAvailable
            ? [{ id: "voxa3d", hasSecret: true, connected: true }]
            : [{ id: "voxa3d", hasSecret: false, connected: false }],
          availableModels: {
            image: [],
            video: [],
            speech: [],
            sfx: [],
            music: [],
            model3d: model3dAvailable
              ? [{ providerId: "voxa3d", providerName: "Voxa3D", modelId: "textured", protocol: "voxa-3d-mcp", displayName: "PBR" }]
              : [],
          },
          resolvedDefaults: {
            image: null,
            video: null,
            speech: null,
            sfx: null,
            music: null,
            model3d: model3dAvailable
              ? { providerId: "voxa3d", providerName: "Voxa3D", modelId: "textured", protocol: "voxa-3d-mcp", displayName: "PBR" }
              : null,
          },
        }),
        openAiSettingsModal,
      },
      projects: { refreshSnapshot: vi.fn() },
      preview: { mountPreviewRevision: vi.fn() },
      revisions: { renderVersionPopover: vi.fn() },
      stream: { renderStream: vi.fn(), addNote: vi.fn() },
      tuning: { syncDraftFromSnapshot: vi.fn(), getDirtyPatch: vi.fn() },
      turns: { drainPromptQueueIfIdle: vi.fn(), beginTurnTimeline: vi.fn() },
    } as unknown as AssetsWorkshopContext);

    workshop.bindEvents();
    workshop.renderMediaCapabilitiesUi();
    // Ready state is silent: dock note stays hidden, engine trigger shows concise provider name with zero colored status classes
    expect(dockNote.classList.contains("hidden")).toBe(true);
    expect(capBadgeText.textContent).toBe("Voxa3D");
    expect(capBadge.classList.contains("saved")).toBe(false);

    // Shift+Enter and IME composition must NOT submit
    promptTextarea.value = "青铜徽章";
    const shiftPrevent = vi.fn();
    promptTextarea.dispatchEvent({ type: "keydown", key: "Enter", shiftKey: true, isComposing: false, preventDefault: shiftPrevent });
    promptTextarea.dispatchEvent({ type: "keydown", key: "Enter", shiftKey: false, isComposing: true, preventDefault: shiftPrevent });
    expect(shiftPrevent).not.toHaveBeenCalled();
    expect(generateModel3dAsset).not.toHaveBeenCalled();

    // Enter submits with identical payload to clicking Generate 3D
    const enterPrevent = vi.fn();
    promptTextarea.dispatchEvent({ type: "keydown", key: "Enter", shiftKey: false, isComposing: false, preventDefault: enterPrevent });
    await new Promise((r) => setTimeout(r, 0));
    expect(enterPrevent).toHaveBeenCalledTimes(1);
    expect(generateModel3dAsset).toHaveBeenCalledTimes(1);

    genBtn.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(generateModel3dAsset).toHaveBeenCalledTimes(2);

    const enterReq = { ...((generateModel3dAsset.mock.calls[0] as unknown as [Record<string, unknown>])[0]) };
    const clickReq = { ...((generateModel3dAsset.mock.calls[1] as unknown as [Record<string, unknown>])[0]) };
    delete enterReq.idempotencyKey;
    delete clickReq.idempotencyKey;
    expect(enterReq).toEqual(clickReq);

    const draft = promptTextarea.value;
    const toastCount = showToast.mock.calls.length;
    // Losing capabilities after the last render must not repurpose Generate as a settings link.
    model3dAvailable = false;
    genBtn.click();
    expect(openAiSettingsModal).not.toHaveBeenCalled();
    expect(generateModel3dAsset).toHaveBeenCalledTimes(2);
    expect(genBtn.textContent).toBe(tt("studio3d.setup"));
    expect(dockNote.classList.contains("hidden")).toBe(false);
    expect(dockNoteText.textContent).toBe(tt("studio3d.unavailable"));
    expect(dockNoteAction.classList.contains("hidden")).toBe(true);
    promptTextarea.dispatchEvent({ type: "keydown", key: "Enter", preventDefault: enterPrevent });
    expect(openAiSettingsModal).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledTimes(toastCount);
    genBtn.click();
    expect(openAiSettingsModal).toHaveBeenCalledTimes(1);
    expect(openAiSettingsModal).toHaveBeenCalledWith("providers", undefined, { providerFilter: "model3d" });

    model3dAvailable = true;
    workshop.renderMediaCapabilitiesUi();
    expect(genBtn.textContent).toBe(tt("studio3d.generateBtn"));
    expect(promptTextarea.value).toBe(draft);
    expect(generateModel3dAsset).toHaveBeenCalledTimes(2);

    genBtn.dispatchEvent({ type: "pointerdown" });
    model3dAvailable = false;
    workshop.renderMediaCapabilitiesUi();
    genBtn.dispatchEvent({ type: "click", detail: 1 });
    expect(openAiSettingsModal).toHaveBeenCalledTimes(1);
    expect(generateModel3dAsset).toHaveBeenCalledTimes(2);
  });

  it("Round 3 Lane C: workshop resumes by original kind/operationId without leaking current UI panel assetProfile, never triggers generate POSTs, and preserves original task metadata", async () => {
    const byId = new Map<string, FakeElement>();
    const reg = (tag: string, id: string) => {
      const el = new FakeElement(tag, id);
      byId.set(id, el);
      return el;
    };
    const promptTextarea = reg("textarea", "ai-3d-prompt-input");
    const strip3d = reg("div", "studio3d-task-strip");
    const stripAudio = reg("div", "ai-audio-task-strip");
    const categorySeg = reg("div", "ai-3d-category-seg");
    const propCatBtn = new FakeElement("button");
    propCatBtn.dataset.ai3dCategory = "prop";
    const charCatBtn = new FakeElement("button");
    charCatBtn.dataset.ai3dCategory = "character";
    const vehicleCatBtn = new FakeElement("button");
    vehicleCatBtn.dataset.ai3dCategory = "vehicle";
    categorySeg.append(propCatBtn, charCatBtn, vehicleCatBtn);
    reg("div", "ai-3d-ref-empty");
    const refSelected = reg("div", "ai-3d-ref-selected");
    refSelected.classList.add("hidden");
    reg("img", "ai-3d-ref-thumb");
    reg("span", "ai-3d-ref-name");
    reg("span", "ai-3d-ref-mode-tag");
    reg("div", "ai-3d-ref-picker").classList.add("hidden");
    reg("div", "ai-3d-ref-picker-grid");
    reg("button", "btn-ai-3d-ref-project");
    reg("button", "btn-ai-3d-ref-local");
    reg("button", "btn-ai-3d-ref-clear");
    reg("button", "btn-ai-3d-ref-picker-close");
    reg("input", "ai-3d-ref-file-input");
    reg("div", "ai-3d-slot-context");
    reg("span", "ai-3d-slot-context-text");
    reg("button", "btn-ai-3d-slot-context-clear");

    const storageMap = new Map<string, string>();
    globalThis.document = {
      getElementById: (id: string) => byId.get(id) ?? null,
      createElement: (tag: string) => new FakeElement(tag),
      querySelector: () => null,
    } as unknown as Document;
    globalThis.window = {
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => { storageMap.set(k, v); },
        removeItem: (k: string) => { storageMap.delete(k); },
      },
      addEventListener: () => {},
    } as unknown as Window & typeof globalThis;

    const generateModel3dAsset = vi.fn();
    const generateSfxAsset = vi.fn();
    const generateMusicAsset = vi.fn();
    const resumeMediaOperation = vi.fn(async (req: Record<string, unknown>) => {
      if (req.kind === "model3d") {
        return {
          kind: "model3d" as const,
          operationId: String(req.operationId),
          collectionOptions: { assetProfile: "static" as const },
          result: {
            outcome: "completed" as const,
            provider: "tripo",
            model: "v3.0-20250812",
            jobId: "job-real-3d-99",
            bytes: 1024,
            glbBase64: "Z2xURg==",
            readiness: {
              profile: "static" as const,
              status: "game-ready" as const,
              issues: [],
              actual: { triangles: 400, bytes: 1024 },
            },
          },
        };
      }
      return {
        kind: req.kind as "sfx" | "music",
        operationId: String(req.operationId),
        result: {
          outcome: "completed" as const,
          provider: "elevenlabs",
          model: "eleven_text_to_sound_v3",
          jobId: "job-real-sfx-7",
          mediaType: "audio/wav" as const,
          bytesBase64: "UklGRg==",
          durationSec: 1.5,
        },
      };
    });

    const op3dInput = new FakeElement("input");
    const opAudioInput = new FakeElement("input");
    const audioKindSelect = new FakeElement("select");
    audioKindSelect.value = "sfx";
    const audioPromptInput = new FakeElement("input");
    const statusHint3d = new FakeElement("span");
    const loadModelIntoInlineViewport = vi.fn();
    const loadAudioIntoWaveformStage = vi.fn();

    const projectId = "proj-resume-wb";
    const projectSessionId = "55555555-5555-4555-8555-555555555555";
    const context = {
      dom: {
        ai3dPromptInput: promptTextarea,
        ai3dCategorySeg: categorySeg,
        ai3dPromptLimit: new FakeElement("span"),
        ai3dStatusHint: statusHint3d,
        ai3dOperationId: op3dInput,
        btnAi3dGenerate: new FakeElement("button"),
        btnAi3dResume: new FakeElement("button"),
        aiAudioOperationId: opAudioInput,
        aiAudioStatusHint: new FakeElement("span"),
        aiAudioKindSelect: audioKindSelect,
        aiAudioDurationInput: new FakeElement("input"),
        aiAudioLoopCheck: new FakeElement("input"),
        aiAudioPromptInput: audioPromptInput,
        btnAiAudioGenerate: new FakeElement("button"),
        btnAiAudioResume: new FakeElement("button"),
        aiAudioPreviewBox: new FakeElement("div"),
        aiAudioPreviewAudio: Object.assign(new FakeElement("audio"), { pause: () => {}, load: () => {} }),
        aiAudioPreviewMeta: new FakeElement("div"),
        assetSlotGrid: new FakeElement("div"),
        assetsCatPills: new FakeElement("div"),
      },
      desktop: { generateModel3dAsset, generateSfxAsset, generateMusicAsset, resumeMediaOperation },
      shell: { showToast: vi.fn(), isAnyWriteRunning: () => false, updateStatusChrome: () => {}, isSyncPendingSnapshot: () => false },
      state: {
        project: {
          snapshot: {
            project: { projectId, name: "Resume Bench" },
            projectSessionId,
            pointers: { previewRev: 2, casVersion: 4 },
            assetsManifest: { slots: [] },
          },
          projectSwitching: false,
        },
        turn: { isMutatingTurn: false, activeTurnToken: null, activeTurnPhase: null },
      },
      settings: {
        getEffectiveMediaCapabilities: () => ({
          model3dAvailable: false, // Even offline / no credentials configured, resume MUST work!
          availableModels: { model3d: [] },
          resolvedDefaults: {},
          providers: [],
        }),
        openAiSettingsModal: vi.fn(),
      },
    } as unknown as AssetsWorkshopContext;

    const localState = {
      ai3dBusy: false,
      aiAudioBusy: false,
      ai3dCategory: "prop" as const,
      ai3dLastPreview: null,
      aiAudioLastPreview: null,
      collectedMediaOperations: new Set<string>(),
      mediaNotices: new Map(),
      workspaceImages: [],
      mediaPreviewCache: new Map(),
      assetsCategory: "model3d",
      requestSeq: { audio: 0, model3d: 0, blender: 0 },
    } as unknown as AssetsWorkshopLocalState;

    // Seed persisted pending tasks (simulating reload after restart)
    const seededAt = Date.now() - 60_000;
    storageMap.set(
      mediaTaskQueueStorageKey(projectId),
      JSON.stringify([
        {
          operationId: "op-3d-original",
          kind: "model3d",
          label: "古老木宝箱",
          status: "pending",
          assetProfile: "animated-humanoid",
          createdAt: seededAt,
          updatedAt: seededAt,
        },
        {
          operationId: "op-sfx-original",
          kind: "sfx",
          label: "重剑挥砍",
          status: "pending",
          providerLabel: "ElevenLabs",
          createdAt: seededAt,
          updatedAt: seededAt,
        },
      ]),
    );

    const ctrl = createMediaTasksAndAiGenController(context, localState, {
      loadModelIntoInlineViewport,
      loadAudioIntoWaveformStage,
      renderStudio3dShelf: vi.fn(),
      renderAudioStudioShelf: vi.fn(),
      resetWorkspaceMedia: vi.fn(),
      renderAssetsPanel: vi.fn(),
      refreshWorkspaceMediaSection: vi.fn(async () => {}),
    });

    // User edits UI controls to COMPLETELY DIFFERENT values before resuming!
    charCatBtn.click();
    expect(ctrl.getSelectedCategory()).toBe("character");
    promptTextarea.value = "另一个完全不相关的新提示词";
    op3dInput.value = "op-3d-original";
    audioKindSelect.value = "music"; // Changed away from original "sfx"!
    audioPromptInput.value = "无关的新背景音乐提示词";

    // 1. Resume 3D task: MUST NOT pass current UI panel assetProfile, MUST NOT call generateModel3dAsset!
    await ctrl.handleAi3d(true);
    expect(generateModel3dAsset).not.toHaveBeenCalled();
    expect(resumeMediaOperation).toHaveBeenCalledTimes(1);
    const resume3dReq = (resumeMediaOperation.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(resume3dReq).toEqual({
      projectId,
      projectSessionId,
      kind: "model3d",
      operationId: "op-3d-original",
      waitSeconds: 0,
    });
    expect("assetProfile" in resume3dReq).toBe(false);
    // Current UI category selection was NOT clobbered, original label was preserved, and preview loaded without auto-adopting!
    expect(ctrl.getSelectedCategory()).toBe("character");
    expect(localState.ai3dLastPreview?.title).toBe("古老木宝箱");
    expect(localState.ai3dLastPreview?.operationId).toBe("op-3d-original");
    expect(loadModelIntoInlineViewport).toHaveBeenCalledTimes(1);
    expect(readMediaTaskQueue(window.localStorage, projectId)).toContainEqual(expect.objectContaining({
      operationId: "op-3d-original",
      assetProfile: "static",
      status: "ready",
    }));

    // 2. Clicking audio task strip row resumes original kind="sfx" & operationId="op-sfx-original" even though dropdown was "music"!
    ctrl.renderMediaTaskStrips();
    const audioBtn = stripAudio.querySelectorAll<FakeElement>(".studio3d-task-btn")[0]!;
    expect(audioBtn).toBeDefined();
    audioBtn.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(generateSfxAsset).not.toHaveBeenCalled();
    expect(generateMusicAsset).not.toHaveBeenCalled();
    expect(resumeMediaOperation).toHaveBeenCalledTimes(2);
    expect((resumeMediaOperation.mock.calls[1] as unknown as [Record<string, unknown>])[0]).toEqual({
      projectId,
      projectSessionId,
      kind: "sfx",
      operationId: "op-sfx-original",
      waitSeconds: 0,
    });
    expect(localState.aiAudioLastPreview?.title).toBe("重剑挥砍");
    expect(loadAudioIntoWaveformStage).toHaveBeenCalledTimes(1);

    // 3. Resuming an unknown operationId fails cleanly without creating a phantom task in localStorage
    resumeMediaOperation.mockRejectedValueOnce(new Error("No media operation with this ID was found in the current project"));
    op3dInput.value = "op-unknown-999";
    await ctrl.handleAi3d(true);
    const savedTasks = readMediaTaskQueue(window.localStorage, projectId);
    expect(savedTasks.some((t) => t.operationId === "op-unknown-999")).toBe(false);
    resumeMediaOperation.mockRejectedValueOnce(new Error("Temporary failure reading the receipt"));
    op3dInput.value = "op-3d-original";
    await ctrl.handleAi3d(true);
    expect(readMediaTaskQueue(window.localStorage, projectId)).toEqual(savedTasks);
    expect(loadModelIntoInlineViewport).toHaveBeenCalledTimes(1);
    expect(strip3d).toBeDefined();
  });
});
