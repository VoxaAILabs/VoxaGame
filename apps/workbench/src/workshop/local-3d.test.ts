import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AdoptLocal3dRequest,
  AdoptLocal3dResult,
  Local3dCapabilities,
  Local3dCandidate,
  Local3dFailureDetail,
  Local3dOriginalResult,
  Local3dParams,
  Local3dProgress,
  Local3dSlotPreviewResult,
  Local3dStats,
  MediaCapabilitiesStatus,
  PrepareLocal3dSlotPreviewRequest,
  ReadLocal3dOriginalRequest,
  ResolveModelSourceRequest,
  ResolveModelSourceResult,
  StartLocal3dRequest,
  UndoLocal3dSlotReplaceRequest,
  UndoLocal3dSlotReplaceResult,
} from "@pressmake/protocol";
import { setActiveWorkbenchLocale } from "../i18n/runtime-locale.js";
import {
  buildLocal3dAdoptRequest,
  buildLocal3dStartRequest,
  collectChangedLocal3dParams,
  computeLocal3dSliderPct,
  createLocal3dBlobUrlManager,
  createLocal3dWorkshopController,
  extractLocal3dErrorCode,
  formatLocal3dError,
  formatLocal3dLocalityNote,
  formatLocal3dParamLabel,
  formatLocal3dPreviewHeadSubtitle,
  formatLocal3dReasonCode,
  formatLocal3dStage,
  formatLocal3dStatsSummary,
  formatLocal3dUnadoptableReason,
  getLocal3dEngineCopy,
  isSavedLocal3dAssetPath,
  readStudio3dEnginePreference,
  resolveStudio3dEngineRoute,
  shouldAcceptLocal3dProgress,
  writeStudio3dEnginePreference,
  type Local3dWorkshopHooks,
} from "./local-3d.js";
import type { AssetsWorkshopContext, AssetsWorkshopLocalState, Studio3dActiveModel } from "./types.js";
import { createStudio3dPopoverController } from "./workshop-popovers.js";

const CJK_RE = /[\u4e00-\u9fff]/;

// Minimal valid glTF 2.0 binary header + empty JSON chunk (base64) for Blob/decode tests
const SAMPLE_GLB_BASE64 = (() => {
  const json = Buffer.from(JSON.stringify({ asset: { version: "2.0" } }), "utf8");
  const pad = (4 - (json.length % 4)) % 4;
  const paddedJson = Buffer.concat([json, Buffer.alloc(pad, 0x20)]);
  const totalLen = 12 + 8 + paddedJson.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLen, 8);
  const chunkHead = Buffer.alloc(8);
  chunkHead.writeUInt32LE(paddedJson.length, 0);
  chunkHead.writeUInt32LE(0x4e4f534a, 4);
  return Buffer.concat([header, chunkHead, paddedJson]).toString("base64");
})();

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
  readonly styleProps = new Map<string, string>();
  readonly style: Record<string, unknown> = {
    setProperty: (name: string, val: string) => { this.styleProps.set(name, val); },
    getPropertyValue: (name: string) => this.styleProps.get(name) ?? "",
  };
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  parentElement: FakeElement | null = null;
  textContent = "";
  value = "";
  placeholder = "";
  checked = false;
  disabled = false;
  hidden = false;
  title = "";
  type = "";
  min = "";
  max = "";
  step = "";
  onclick: (() => void) | null = null;

  constructor(tagName: string, id = "") {
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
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
  addEventListener(type: string, cb: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }
  click(): void {
    if (this.disabled) return;
    this.onclick?.();
    for (const cb of this.listeners.get("click") ?? []) {
      cb({ target: this, stopPropagation() {}, preventDefault() {} });
    }
  }
  dispatchEvent(ev: { type: string; [key: string]: unknown }): void {
    for (const cb of this.listeners.get(ev.type) ?? []) cb(ev);
  }
  focus(): void {}
  scrollIntoView(): void {}
  querySelectorAll<T = FakeElement>(selector: string): T[] {
    const out: FakeElement[] = [];
    const match = (el: FakeElement): boolean => {
      if (selector.startsWith(".")) return el.className.split(/\s+/).includes(selector.slice(1));
      const attrMatch = /^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/.exec(selector);
      if (attrMatch) {
        const [, attr, val] = attrMatch;
        if (attr === "data-ai3d-category") return el.dataset.ai3dCategory === val;
        if (attr === "data-rel-path") return el.dataset.relPath === val;
        if (attr === "data-engine-option") return el.dataset.engineOption === val;
        return el.getAttribute(attr!) === val;
      }
      return false;
    };
    const walk = (node: FakeElement) => {
      for (const c of node.children) {
        if (match(c)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out as unknown as T[];
  }
  querySelector<T = FakeElement>(selector: string): T | null {
    return this.querySelectorAll<T>(selector)[0] ?? null;
  }
}

function makeStats(overrides?: Partial<Local3dStats>): Local3dStats {
  return {
    sha256: "a".repeat(64),
    intake: {
      profile: "static",
      status: "eligible-for-scene-review",
      sceneReviewRequired: true,
      issues: [],
      actual: { triangles: 4200, bytes: 128_000, maxTextureDim: 1024, animationCount: 0, skinnedMeshCount: 0 },
      budget: { maxTriangles: 50_000, maxBytes: 12_000_000, maxTextureDim: 2048 },
    } as unknown as Local3dStats["intake"],
    mesh: {
      zeroAreaFaces: 0,
      invalidNormals: 0,
      mirroredPrimitives: 0,
      inconsistentEdges: 0,
      inwardClosedComponents: 0,
      openComponents: 0,
    },
    size: [1.2, 1.8, 1.0],
    grounded: true,
    materials: 3,
    playableClips: 0,
    nodeNames: ["Root", "Body"],
    nodes: [{ name: "Body", translation: [0, 0, 0], scale: [1, 1, 1] }],
    ...overrides,
  };
}

function makeCloudCaps(
  model3dAvailable: boolean,
  provider?: { providerId: string; providerName: string; protocol: string },
): MediaCapabilitiesStatus {
  const providerId = provider?.providerId ?? "voxa3d";
  const providerName = provider?.providerName ?? "Voxa3D";
  const protocol = provider?.protocol ?? "voxa-3d-mcp";
  return {
    imageAvailable: false,
    speechAvailable: false,
    sfxAvailable: false,
    musicAvailable: false,
    model3dAvailable,
    providers: [
      { id: providerId, hasSecret: model3dAvailable, connected: model3dAvailable } as never,
    ],
    availableModels: {
      image: [],
      video: [],
      speech: [],
      sfx: [],
      music: [],
      model3d: model3dAvailable
        ? [{ capability: "model3d", providerId, providerName, modelId: "textured", displayName: "PBR", protocol }]
        : [],
    },
    resolvedDefaults: {
      image: null,
      video: null,
      speech: null,
      sfx: null,
      music: null,
      model3d: model3dAvailable
        ? { capability: "model3d", providerId, providerName, modelId: "textured", displayName: "PBR", protocol }
        : null,
    },
  } as unknown as MediaCapabilitiesStatus;
}

const origDocument = globalThis.document;
const origWindow = globalThis.window;
const origCreateObjectURL = URL.createObjectURL;
const origRevokeObjectURL = URL.revokeObjectURL;

afterEach(() => {
  setActiveWorkbenchLocale("zh-CN");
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
  URL.createObjectURL = origCreateObjectURL;
  URL.revokeObjectURL = origRevokeObjectURL;
});

function createControllerHarness(options?: {
  localCaps?: Local3dCapabilities;
  cloudAvailable?: boolean;
  cloudProvider?: { providerId: string; providerName: string; protocol: string };
  localSupported?: boolean;
  resolveModelSource?: (req: ResolveModelSourceRequest) => Promise<ResolveModelSourceResult>;
  startLocal3d?: (req: StartLocal3dRequest) => Promise<{ jobId: string; candidateId: string; queued: boolean }>;
  readLocal3d?: (req: { projectId: string; sessionId: string; candidateId: string; includeGlb?: boolean }) => Promise<Local3dCandidate>;
  readLocal3dOriginal?: (req: ReadLocal3dOriginalRequest) => Promise<Local3dOriginalResult>;
  prepareLocal3dSlotPreview?: (req: PrepareLocal3dSlotPreviewRequest) => Promise<Local3dSlotPreviewResult>;
  cancelLocal3d?: (req: { projectId: string; sessionId: string; jobId: string }) => Promise<void>;
  discardLocal3d?: (req: { projectId: string; sessionId: string; candidateId: string }) => Promise<void>;
  adoptLocal3d?: (req: AdoptLocal3dRequest) => Promise<AdoptLocal3dResult>;
  undoLocal3dSlotReplace?: (req: UndoLocal3dSlotReplaceRequest) => Promise<UndoLocal3dSlotReplaceResult>;
  captureStageReferenceFrame?: () => string | null;
}) {
  const byId = new Map<string, FakeElement>();
  const reg = (tag: string, id: string, cls = "") => {
    const el = new FakeElement(tag, id);
    el.className = cls;
    byId.set(id, el);
    return el;
  };

  const capBadge = reg("button", "ai-3d-cap-badge", "studio3d-engine-trigger");
  const capBadgeIcon = reg("span", "ai-3d-engine-icon", "studio3d-engine-icon");
  const capBadgeText = reg("span", "ai-3d-cap-badge-text", "studio3d-engine-text");
  const capBadgeChevron = reg("span", "ai-3d-engine-chevron", "studio3d-engine-chevron");
  capBadge.append(capBadgeIcon, capBadgeText, capBadgeChevron);

  reg("div", "studio3d-engine-options");

  const progressBar = reg("div", "studio3d-local3d-progress");
  reg("div", "studio3d-local3d-error").classList.add("hidden");
  progressBar.classList.add("hidden");
  reg("span", "studio3d-local3d-stage");
  reg("span", "studio3d-local3d-queue-pill").classList.add("hidden");
  reg("button", "btn-local3d-cancel");

  reg("div", "studio3d-local3d-undo-bar").classList.add("hidden");
  reg("span", "studio3d-local3d-undo-text");
  reg("button", "btn-local3d-undo-replace");
  reg("button", "btn-local3d-undo-dismiss");

  const previewBar = reg("div", "studio3d-local3d-preview");
  previewBar.classList.add("hidden");
  reg("span", "studio3d-local3d-badge");
  reg("span", "studio3d-local3d-stats");
  reg("button", "btn-local3d-discard");
  reg("button", "btn-local3d-compare").classList.add("hidden");
  reg("button", "btn-local3d-compare-prev").classList.add("hidden");
  reg("button", "btn-local3d-params").classList.add("hidden");
  reg("button", "btn-local3d-refine");
  reg("button", "btn-local3d-menu-save-new").classList.add("hidden");
  reg("button", "btn-local3d-preview-more");
  const adoptBtn = reg("button", "btn-local3d-adopt");
  adoptBtn.disabled = true;
  const noticeRow = reg("div", "studio3d-local3d-preview-notice");
  noticeRow.classList.add("hidden");
  reg("span", "studio3d-local3d-preview-notice-text");
  reg("button", "btn-local3d-save-as-new").classList.add("hidden");

  reg("div", "studio3d-local3d-params-list");
  reg("button", "btn-local3d-params-reset");
  reg("button", "btn-local3d-params-apply");

  reg("div", "studio3d-local3d-edit-bar").classList.add("hidden");
  reg("span", "studio3d-local3d-edit-text");
  reg("button", "btn-local3d-edit-params").classList.add("hidden");
  reg("button", "btn-local3d-edit-exit");
  reg("div", "studio3d-local3d-dock-note").classList.add("hidden");
  reg("span", "studio3d-local3d-dock-note-icon").classList.add("hidden");
  reg("span", "studio3d-local3d-dock-note-text");
  reg("button", "btn-local3d-dock-note-action").classList.add("hidden");

  reg("div", "studio3d-referential-guard").classList.add("hidden");
  reg("span", "studio3d-ref-guard-text");
  reg("button", "btn-studio3d-ref-guard-refine").classList.add("hidden");
  reg("button", "btn-studio3d-ref-guard-visual-remake").classList.add("hidden");
  reg("button", "btn-studio3d-ref-guard-new");
  reg("button", "btn-studio3d-ref-guard-chat");
  reg("button", "btn-studio3d-ref-guard-cancel");

  const intentHint = reg("div", "studio3d-intent-hint");
  intentHint.classList.add("hidden");
  reg("span", "studio3d-intent-hint-text");
  reg("button", "btn-studio3d-intent-change");
  const intentPopover = reg("div", "studio3d-intent-popover");
  intentPopover.classList.add("hidden");
  const makeMenuBtn = (id: string) => {
    const btn = reg("button", id, "studio3d-menu-item");
    const chk = new FakeElement("span");
    chk.className = "studio3d-menu-check";
    const lbl = new FakeElement("span");
    lbl.className = "studio3d-menu-label";
    btn.append(chk, lbl);
    return btn;
  };
  makeMenuBtn("btn-studio3d-intent-prop");
  makeMenuBtn("btn-studio3d-intent-character");
  makeMenuBtn("btn-studio3d-intent-vehicle");
  reg("div", "studio3d-intent-reset-sep").classList.add("hidden");
  makeMenuBtn("btn-studio3d-intent-auto").classList.add("hidden");

  reg("button", "btn-ai-3d-ref-toggle");
  reg("button", "btn-ai-3d-ref-project");
  reg("button", "btn-ai-3d-ref-local");
  reg("div", "studio3d-shelf-list");
  reg("div", "studio3d-telemetry");
  reg("span", "studio3d-origin");

  const promptInput = reg("textarea", "ai-3d-prompt-input");
  const genBtn = reg("button", "btn-ai-3d-generate");

  const storageMap = new Map<string, string>();
  globalThis.document = {
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
  } as unknown as Document;
  globalThis.window = {
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v); },
      removeItem: (k: string) => { storageMap.delete(k); },
    },
  } as unknown as Window & typeof globalThis;

  let nextBlobId = 0;
  const createdBlobUrls: string[] = [];
  const revokedBlobUrls: string[] = [];
  URL.createObjectURL = vi.fn(() => {
    const url = `blob:mock-local3d-${++nextBlobId}`;
    createdBlobUrls.push(url);
    return url;
  });
  URL.revokeObjectURL = vi.fn((url: string) => {
    revokedBlobUrls.push(url);
  });

  const progressListeners = new Set<(ev: Local3dProgress) => void>();
  const callOrder: string[] = [];

  const defaultCaps: Local3dCapabilities = options?.localCaps ?? {
    eligible: true,
    reasonCode: "ready",
    blenderVersion: "4.3.2",
    sandboxMode: "sandbox-exec",
    canConvertBlend: true,
    activeModelLabel: "Claude Sonnet 4.5",
    modelDataLocality: "remote",
    supportsInlineImages: true,
  };

  const getLocal3dCapabilities = vi.fn(async () => defaultCaps);
  const startLocal3d = vi.fn(async (req: StartLocal3dRequest) => {
    callOrder.push("startLocal3d");
    if (options?.startLocal3d) return options.startLocal3d(req);
    return {
      jobId: "11111111-1111-4111-8111-111111111111",
      candidateId: "22222222-2222-4222-8222-222222222222",
      queued: false,
    };
  });
  const readLocal3d = vi.fn(async (req: { projectId: string; sessionId: string; candidateId: string; includeGlb?: boolean }) => {
    callOrder.push(`readLocal3d:${req.includeGlb ? "glb" : "meta"}`);
    if (options?.readLocal3d) return options.readLocal3d(req);
    return {
      projectId: req.projectId,
      sessionId: req.sessionId,
      jobId: "11111111-1111-4111-8111-111111111111",
      candidateId: req.candidateId,
      sequence: 1,
      stage: "probing" as const,
      category: "prop" as const,
      expectedRevision: 3,
      expectedCasVersion: 7,
      modelCalls: 0,
      adoptable: false,
      activeModelLabel: "Claude Sonnet 4.5",
      modelDataLocality: "remote" as const,
      supportsInlineImages: true,
    };
  });
  const cancelLocal3d = vi.fn(async (req: { projectId: string; sessionId: string; jobId: string }) => {
    callOrder.push("cancelLocal3d");
    if (options?.cancelLocal3d) return options.cancelLocal3d(req);
  });
  const discardLocal3d = vi.fn(async (req: { projectId: string; sessionId: string; candidateId: string }) => {
    callOrder.push("discardLocal3d");
    if (options?.discardLocal3d) return options.discardLocal3d(req);
  });
  const adoptLocal3d = vi.fn(async (req: AdoptLocal3dRequest) => {
    callOrder.push("adoptLocal3d");
    if (options?.adoptLocal3d) return options.adoptLocal3d(req);
    return {
      committed: true,
      revision: 4,
      workspaceSyncPending: false,
      assetRelPath: "assets/models/local-22222222222242228222222222222222-v1.glb",
      sha256: "a".repeat(64),
    };
  });
  const resolveModelSource = options?.resolveModelSource ? vi.fn(options.resolveModelSource) : undefined;
  const readLocal3dOriginal = options?.readLocal3dOriginal ? vi.fn(options.readLocal3dOriginal) : undefined;
  const prepareLocal3dSlotPreview = options?.prepareLocal3dSlotPreview ? vi.fn(options.prepareLocal3dSlotPreview) : undefined;
  const undoLocal3dSlotReplace = options?.undoLocal3dSlotReplace ? vi.fn(options.undoLocal3dSlotReplace) : undefined;
  const onLocal3dProgress = vi.fn((listener: (ev: Local3dProgress) => void) => {
    callOrder.push("onLocal3dProgress");
    progressListeners.add(listener);
    return () => {
      progressListeners.delete(listener);
    };
  });

  const snap = {
    project: { projectId: "proj_local3d", name: "Craft", engineId: "three-3d" },
    projectSessionId: "sess_local3d_1",
    pointers: { previewRev: 3, casVersion: 7 },
    assetsManifest: { slots: [] },
  };
  const projectState = {
    snapshot: snap,
    projectSwitching: false,
    workspaceSyncPending: false,
  };
  const localState = {
    studio3dSelectedKey: null as string | null,
    studio3dActiveModel: null as Studio3dActiveModel | null,
    ai3dBusy: false,
  } as unknown as AssetsWorkshopLocalState;

  let selectedCategory: "prop" | "character" | "vehicle" = "prop";
  let selectedRefImage: ReturnType<Local3dWorkshopHooks["getSelectedReferenceImage"]> = null;
  let activeSlotContext: { slotId: string; label: string } | null = null;
  const loadedModels: Studio3dActiveModel[] = [];
  const showToast = vi.fn();
  const refreshSnapshot = vi.fn(async () => projectState.snapshot);
  const mountPreviewRevision = vi.fn(async () => null);
  const refreshWorkspaceMediaSection = vi.fn(async () => {});
  const resetWorkspaceMedia = vi.fn();
  const clearInlineStudio3dViewport = vi.fn(() => {
    localState.studio3dActiveModel = null;
  });

  const insertInstructionIntoComposer = vi.fn();
  const captureStageReferenceFrame = vi.fn(options?.captureStageReferenceFrame ?? (() => "data:image/png;base64,iVBORw0KGgo="));
  const setViewportOrigin = vi.fn((label: string) => {
    const el = byId.get("studio3d-origin");
    if (el) el.textContent = label;
  });
  const hooks: Local3dWorkshopHooks = {
    getCloudCapabilities: () => makeCloudCaps(options?.cloudAvailable ?? false, options?.cloudProvider),
    getSelectedCategory: () => selectedCategory,
    setSelectedCategory: (c) => { selectedCategory = c; },
    getSelectedReferenceImage: () => selectedRefImage,
    setSelectedReferenceImage: (ref) => { selectedRefImage = ref; },
    clearSelectedReferenceImage: () => { selectedRefImage = null; },
    getActiveSlotContext: () => activeSlotContext,
    clearActiveSlotContext: () => { activeSlotContext = null; },
    loadModelIntoInlineViewport: vi.fn((model: Studio3dActiveModel) => {
      localState.studio3dSelectedKey = model.key;
      localState.studio3dActiveModel = model;
      loadedModels.push(model);
    }),
    setViewportOrigin,
    captureStageReferenceFrame,
    clearInlineStudio3dViewport,
    renderStudio3dShelf: vi.fn(),
    syncStudio3dViewportControls: vi.fn(),
    closeStudio3dPopovers: vi.fn(),
    toggleStudio3dPopover: vi.fn(() => true),
    isStudio3dPopoverOpen: vi.fn(() => false),
    refreshWorkspaceMediaSection,
    resetWorkspaceMedia,
    renderAssetsPanel: vi.fn(),
    syncAi3dPromptLimit: vi.fn(),
    insertInstructionIntoComposer,
  };

  const desktop = options?.localSupported === false
    ? {}
    : {
        getLocal3dCapabilities,
        ...(resolveModelSource ? { resolveModelSource } : {}),
        startLocal3d,
        readLocal3d,
        ...(readLocal3dOriginal ? { readLocal3dOriginal } : {}),
        ...(prepareLocal3dSlotPreview ? { prepareLocal3dSlotPreview } : {}),
        cancelLocal3d,
        discardLocal3d,
        adoptLocal3d,
        ...(undoLocal3dSlotReplace ? { undoLocal3dSlotReplace } : {}),
        onLocal3dProgress,
        openExternalUrl: vi.fn(async () => ({ ok: true as const })),
      };

  const context = {
    dom: {
      ai3dCapBadge: capBadge,
      ai3dPromptInput: promptInput,
      btnAi3dGenerate: genBtn,
    },
    desktop,
    stage: { getAbState: () => null },
    shell: {
      showToast,
      isAnyWriteRunning: () => false,
      isSyncPendingSnapshot: () => false,
    },
    state: { project: projectState },
    projects: { refreshSnapshot },
    preview: { mountPreviewRevision },
    revisions: { renderVersionPopover: vi.fn() },
    settings: { openAiSettingsModal: vi.fn() },
  } as unknown as AssetsWorkshopContext;

  const controller = createLocal3dWorkshopController(context, localState, hooks);

  return {
    controller,
    byId,
    hooks,
    localState,
    projectState,
    promptInput,
    genBtn,
    adoptBtn,
    callOrder,
    createdBlobUrls,
    revokedBlobUrls,
    loadedModels,
    showToast,
    refreshSnapshot,
    mountPreviewRevision,
    refreshWorkspaceMediaSection,
    getLocal3dCapabilities,
    resolveModelSource,
    startLocal3d,
    readLocal3d,
    readLocal3dOriginal,
    prepareLocal3dSlotPreview,
    cancelLocal3d,
    discardLocal3d,
    adoptLocal3d,
    undoLocal3dSlotReplace,
    onLocal3dProgress,
    insertInstructionIntoComposer,
    captureStageReferenceFrame,
    setViewportOrigin,
    emitProgress: (ev: Local3dProgress) => {
      for (const listener of progressListeners) listener(ev);
    },
    setSelectedCategory: (cat: "prop" | "character" | "vehicle") => { selectedCategory = cat; },
    setSelectedRefImage: (ref: typeof selectedRefImage) => { selectedRefImage = ref; },
    setActiveSlotContext: (slot: typeof activeSlotContext) => { activeSlotContext = slot; },
  };
}

describe("Local Blender 3D Workshop (PR 2 Frontend)", () => {
  it("guards referential prompt on non-editable GLB before creating a new vehicle, then keeps a failed job's reason", async () => {
    const h = createControllerHarness();
    h.controller.bindEvents();
    await Promise.resolve();
    h.controller.handleWorkspaceModelSelected("assets/models/shiro_gt.glb", {
      title: "Shiro GT",
      userInitiated: true,
    });
    h.setSelectedCategory("vehicle");
    h.promptInput.value = "把这个汽车优化的精致一些，像个3A游戏的载具";

    // First submit is intercepted by the referential guard (never silently creates or wipes draft!)
    await h.controller.handleGenerateSubmit();
    expect(h.startLocal3d).not.toHaveBeenCalled();
    expect(h.byId.get("studio3d-referential-guard")!.classList.contains("hidden")).toBe(false);
    expect(h.byId.get("studio3d-ref-guard-text")!.textContent).toContain("Shiro GT");
    expect(h.byId.get("btn-studio3d-ref-guard-refine")!.classList.contains("hidden")).toBe(true);
    expect(h.promptInput.value).toBe("把这个汽车优化的精致一些，像个3A游戏的载具");

    // User confirms "Generate as New Model" -> proceeds immediately without parentAssetRelPath
    h.byId.get("btn-studio3d-ref-guard-new")!.click();
    expect(h.byId.get("studio3d-referential-guard")!.classList.contains("hidden")).toBe(true);
    expect(h.byId.get("studio3d-local3d-progress")!.classList.contains("hidden")).toBe(false);
    expect(h.controller.getShelfEntry()?.variant).toBe("pending");
    expect(h.controller.isBusy()).toBe(true);
    expect(h.genBtn.textContent).toContain("提交");
    await new Promise((r) => setTimeout(r, 0));
    expect(h.startLocal3d.mock.calls[0]![0]).toMatchObject({ category: "vehicle", prompt: h.promptInput.value });
    expect(h.startLocal3d.mock.calls[0]![0]).not.toHaveProperty("parentAssetRelPath");
    const { jobId, candidateId } = await h.startLocal3d.mock.results[0]!.value;
    h.emitProgress({ projectId: "proj_local3d", sessionId: "sess_local3d_1", jobId, candidateId,
      sequence: 3, stage: "failed", errorCode: "MODEL_TIMEOUT" });
    const error = h.byId.get("studio3d-local3d-error")!;
    expect(error.classList.contains("hidden")).toBe(false);
    expect(error.textContent).toMatch(/对话模型.*超时/);
    expect(h.controller.getShelfEntry()).toBeNull();
    expect(h.controller.isBusy()).toBe(false);
  });

  it("preserves the draft on preflight and IPC errors, and ignores a stale start after switching projects", async () => {
    const h = createControllerHarness();
    h.controller.bindEvents();
    await Promise.resolve();
    const notice = h.byId.get("studio3d-local3d-error")!;
    await h.controller.handleGenerateSubmit();
    expect(notice.textContent).toContain("输入");
    expect(h.startLocal3d).not.toHaveBeenCalled();
    h.promptInput.value = "vehicle";
    h.startLocal3d.mockRejectedValueOnce(new Error("Error invoking remote method 'pressmake:startLocal3d': Error: INVALID_LOCAL_3D_REQUEST"));
    await h.controller.handleGenerateSubmit();
    expect(notice.textContent).toContain("请求无效");
    expect(h.controller.getShelfEntry()).toBeNull();
    expect(h.controller.isBusy()).toBe(false);
    expect(h.promptInput.value).toBe("vehicle");
    const start = h.controller.handleGenerateSubmit();
    const duplicate = h.controller.handleGenerateSubmit();
    expect(h.startLocal3d).toHaveBeenCalledTimes(2);
    h.projectState.snapshot.projectSessionId = "new";
    h.controller.resetForProjectSwitch();
    await Promise.all([start, duplicate]);
    expect(h.controller.getShelfEntry()).toBeNull();
    expect(notice.classList.contains("hidden")).toBe(true);
    h.controller.dispose();
  });

  it("keeps polling past 900 seconds until the user cancels", async () => {
    vi.useFakeTimers();
    const h = createControllerHarness();
    try {
      h.controller.bindEvents();
      await Promise.resolve();
      h.promptInput.value = "vehicle";
      await h.controller.handleGenerateSubmit();
      const first = await h.readLocal3d.mock.results[0]!.value;
      h.emitProgress({ ...first, sequence: 2, stage: "authoring_script" });
      await vi.advanceTimersByTimeAsync(910_000);
      expect(h.controller.hasActiveJobs()).toBe(true);
      expect(h.readLocal3d.mock.calls.length).toBeGreaterThan(90);
      expect(h.cancelLocal3d).not.toHaveBeenCalled();
      h.byId.get("btn-local3d-cancel")!.click();
      expect(h.cancelLocal3d).toHaveBeenCalledWith({ projectId: first.projectId, sessionId: first.sessionId, jobId: first.jobId });
      h.emitProgress({ ...first, sequence: 3, stage: "cancelled" });
      expect(h.controller.hasActiveJobs()).toBe(false);
    } finally {
      h.controller.dispose();
      vi.useRealTimers();
    }
  });

  it("recovers missed terminal progress from metadata, ignoring a different candidate and stopping the clock", async () => {
    vi.useFakeTimers();
    const h = createControllerHarness();
    try {
      h.controller.bindEvents();
      await Promise.resolve();
      h.promptInput.value = "vehicle";
      await h.controller.handleGenerateSubmit();
      const first = await h.readLocal3d.mock.results[0]!.value;
      const failed = { ...first, sequence: 3, stage: "failed" as const, errorCode: "NO_CHAT_MODEL" };
      h.emitProgress({ ...failed, candidateId: "other" });
      expect(h.controller.hasActiveJobs()).toBe(true);
      h.readLocal3d.mockResolvedValueOnce(failed);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.controller.hasActiveJobs()).toBe(false);
      expect(h.byId.get("studio3d-local3d-error")!.textContent).toContain("配置可用的对话模型");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.readLocal3d).toHaveBeenCalledTimes(2);
    } finally {
      h.controller.dispose();
      vi.useRealTimers();
    }
  });

  it("translates all 8 capability reasonCodes and locked copy cleanly in zh-CN and en-US (0 CJK in en-US)", () => {
    const reasons: Local3dCapabilities["reasonCode"][] = [
      "ready",
      "probing",
      "no_blender",
      "no_gltf_exporter",
      "sandbox_unsupported",
      "sandbox_unverified",
      "no_chat_model",
      "policy_blocked",
    ];
    const stages: Local3dProgress["stage"][] = [
      "probing",
      "queued",
      "authoring_script",
      "running_blender",
      "baking_pbr",
      "optimizing_lods",
      "repairing",
      "inspecting_mesh",
      "preview_ready",
      "failed",
      "cancelled",
    ];
    const errorCodes = [
      "IMAGE_UNSUPPORTED",
      "POLICY_BLOCKED",
      "POLICY_CHANGED",
      "SESSION_CHANGED",
      "CANDIDATE_EXPIRED",
      "CANDIDATE_BUSY",
      "CANDIDATE_HASH_MISMATCH",
      "PATCH_BASE_CONFLICT",
      "PREVIEW_NOT_ADOPTABLE",
      "LOCAL_3D_BUSY",
      "PROJECT_BUSY",
      "LOCAL_3D_CAS_CONFLICT",
      "SCRIPT_SECURITY_REJECTED",
      "BLENDER_TIMEOUT",
      "UNKNOWN_CUSTOM_RAW_CODE",
    ];

    setActiveWorkbenchLocale("zh-CN");
    const zhCopy = getLocal3dEngineCopy();
    expect(zhCopy.localSubtitle).toBe("使用本机 Blender 与当前对话模型生成");
    expect(zhCopy.cloudSubtitle).toBe("云端 3D 生成");
    expect(zhCopy.cloudUpsell).toBe("3D 服务设置…");
    expect(zhCopy.characterStaticNote).toContain("静态");
    expect(zhCopy.characterStaticNote).toContain("未绑骨");
    expect(zhCopy.localSubtitle).not.toMatch(/额度|免费/);
    const remoteNoteZh = formatLocal3dLocalityNote({ activeModelLabel: "Claude", modelDataLocality: "remote" });
    expect(remoteNoteZh).not.toMatch(/离线|免费/);

    for (const code of errorCodes) {
      const msg = formatLocal3dError(code);
      expect(msg.length).toBeGreaterThan(4);
      expect(msg).not.toContain(code);
    }
    expect(extractLocal3dErrorCode(new Error("Error invoking remote method 'pressmake:adoptLocal3d': Error: PROJECT_BUSY"))).toBe("PROJECT_BUSY");
    expect(extractLocal3dErrorCode(new Error("Error invoking remote method 'pressmake:adoptLocal3d': Error: LOCAL_3D_CAS_CONFLICT"))).toBe("LOCAL_3D_CAS_CONFLICT");

    setActiveWorkbenchLocale("en-US");
    const enCopy = getLocal3dEngineCopy();
    expect(enCopy.localSubtitle).toBe("Built locally in Blender with your active chat model");
    expect(enCopy.cloudSubtitle).toBe("Cloud 3D generation");
    expect(enCopy.cloudUpsell).toBe("3D Service Settings…");
    expect(enCopy.characterStaticNote).toBe("Generates a static pose (not rigged)");

    const enSamples = [
      enCopy.localTitle,
      enCopy.localSubtitle,
      enCopy.cloudSubtitle,
      enCopy.cloudUpsell,
      enCopy.characterStaticNote,
      enCopy.imageUnsupportedNote,
      ...reasons.map((r) => formatLocal3dReasonCode(r)),
      ...stages.map((s) => formatLocal3dStage(s)),
      ...errorCodes.map((e) => formatLocal3dError(e)),
      formatLocal3dLocalityNote({ activeModelLabel: "GPT", modelDataLocality: "remote" }),
      formatLocal3dLocalityNote({ activeModelLabel: "Ollama", modelDataLocality: "local" }),
      formatLocal3dLocalityNote({ activeModelLabel: "Custom", modelDataLocality: "unknown" }),
      formatLocal3dStatsSummary(makeStats(), makeStats({ materials: 2 })),
      formatLocal3dUnadoptableReason({ category: "character", adoptable: false, stats: makeStats({ pose: "other" }) }),
      formatLocal3dParamLabel("blade_width"),
      formatLocal3dPreviewHeadSubtitle("prop", false),
      formatLocal3dPreviewHeadSubtitle("character", false),
      formatLocal3dPreviewHeadSubtitle("vehicle", false),
      formatLocal3dPreviewHeadSubtitle("prop", true),
    ];
    for (const s of enSamples) {
      expect(s.length).toBeGreaterThan(0);
      expect(CJK_RE.test(s), `CJK leaked in en-US: ${s}`).toBe(false);
    }
  });

  it("keeps setup out of the probing state and exposes only one setup action after a failed probe", async () => {
    setActiveWorkbenchLocale("en-US");
    const h = createControllerHarness();
    const ready = await h.getLocal3dCapabilities();
    h.getLocal3dCapabilities.mockResolvedValueOnce({ ...ready, eligible: false, reasonCode: "no_blender" });
    const check = h.controller.refreshCapabilities();
    expect(h.controller.dockAction()).toBe("checking");
    expect(h.genBtn.disabled).toBe(true);
    await check;
    expect(h.genBtn.textContent).toBe("Set up 3D…");
    expect(h.genBtn.disabled).toBe(false);
    expect(h.byId.get("ai-3d-cap-badge-text")!.textContent).toBe("3D engine");
    expect(h.byId.get("studio3d-local3d-dock-note-text")!.textContent).toBe("You can also import an existing 3D model");
    expect(h.byId.get("btn-local3d-dock-note-action")!.classList.contains("hidden")).toBe(true);
    h.controller.showBlockedSubmit();
    expect(h.byId.get("studio3d-local3d-dock-note-text")!.textContent).toContain("Set up 3D before generating");
    await h.controller.refreshCapabilities();
    expect(h.genBtn.textContent).toBe("Generate 3D");
    expect(h.startLocal3d).not.toHaveBeenCalled();
  });

  it("requires an explicit choice before routing a cloud draft to a replacement provider or Blender", async () => {
    const options = { cloudAvailable: true };
    const h = createControllerHarness(options);
    await h.controller.refreshCapabilities();
    h.promptInput.value = "A paper plane";
    h.controller.handlePromptInputEdited();
    h.hooks.getCloudCapabilities = () => makeCloudCaps(true, {
      providerId: "other", providerName: "Other", protocol: "custom-3d",
    });
    h.controller.render();
    expect(h.controller.dockAction()).toBe("choose");
    h.hooks.getCloudCapabilities = () => makeCloudCaps(false);
    h.controller.render();
    expect(h.controller.dockAction()).toBe("choose");
    const menu = h.byId.get("studio3d-engine-options")!;
    const local = menu.children.find(el => el.dataset.engineOption === "local")!;
    expect(local.getAttribute("aria-checked")).toBe("false");
    local.click();
    expect(h.controller.dockAction()).toBe("generate");
    expect(h.controller.getActiveEngine()).toBe("local");
    expect(h.promptInput.value).toBe("A paper plane");
    expect(h.startLocal3d).not.toHaveBeenCalled();
    h.controller.dispose();
  });

  it("routes default 3D engine intelligently and honors manual switch memory", () => {
    const readyLocal: Local3dCapabilities = {
      eligible: true,
      reasonCode: "ready",
      blenderVersion: "4.3.2",
      canConvertBlend: true,
      activeModelLabel: "Claude",
      modelDataLocality: "remote",
      supportsInlineImages: true,
    };
    const probingLocal: Local3dCapabilities = { ...readyLocal, eligible: false, reasonCode: "probing" };
    const noBlender: Local3dCapabilities = { ...readyLocal, eligible: false, reasonCode: "no_blender" };

    // Non-desktop Web fallback: degrades to cloud gracefully without throwing
    expect(
      resolveStudio3dEngineRoute({
        manualPreference: "local",
        cloudAvailable: false,
        localSupported: false,
        localCaps: null,
        localProbing: false,
      }),
    ).toMatchObject({ activeEngine: "cloud", bothUnavailable: true, showUnconfiguredGuide: true });

    // First entry: cloud connected -> default cloud
    expect(
      resolveStudio3dEngineRoute({
        manualPreference: null,
        cloudAvailable: true,
        localSupported: true,
        localCaps: readyLocal,
        localProbing: false,
      }),
    ).toMatchObject({ activeEngine: "cloud", showUnconfiguredGuide: false, showCloudUpsellInPopover: false });

    // First entry: cloud disconnected + local ready -> auto seamless local with zero upsell clutter
    expect(
      resolveStudio3dEngineRoute({
        manualPreference: null,
        cloudAvailable: false,
        localSupported: true,
        localCaps: readyLocal,
        localProbing: false,
      }),
    ).toMatchObject({ activeEngine: "local", showCloudUpsellInPopover: false, showUnconfiguredGuide: false });

    // First entry: cloud disconnected + probing -> gentle probing state, no error flash
    expect(
      resolveStudio3dEngineRoute({
        manualPreference: null,
        cloudAvailable: false,
        localSupported: true,
        localCaps: probingLocal,
        localProbing: true,
      }),
    ).toMatchObject({ activeEngine: "local", isProbing: true, showUnconfiguredGuide: false });

    // Manual preference "local" remembered when usable even if cloud is also connected
    expect(
      resolveStudio3dEngineRoute({
        manualPreference: "local",
        cloudAvailable: true,
        localSupported: true,
        localCaps: readyLocal,
        localProbing: false,
      }).activeEngine,
    ).toBe("local");

    // Manual preference "local" falls back to cloud if local becomes unavailable while cloud is connected
    expect(
      resolveStudio3dEngineRoute({
        manualPreference: "local",
        cloudAvailable: true,
        localSupported: true,
        localCaps: noBlender,
        localProbing: false,
      }).activeEngine,
    ).toBe("cloud");

    // Both unavailable -> dual guidance shown
    expect(
      resolveStudio3dEngineRoute({
        manualPreference: null,
        cloudAvailable: false,
        localSupported: true,
        localCaps: noBlender,
        localProbing: false,
      }),
    ).toMatchObject({ bothUnavailable: true, showUnconfiguredGuide: true });

    // Preference storage round-trip
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
    };
    expect(readStudio3dEnginePreference(storage)).toBeNull();
    writeStudio3dEnginePreference(storage, "local");
    expect(readStudio3dEnginePreference(storage)).toBe("local");
  });

  it("enforces strict mutual exclusion for edits, paramOverrides (never carrying referenceImage), and supportsInlineImages guard", () => {
    expect(isSavedLocal3dAssetPath("assets/models/local-0123456789abcdef0123456789abcdef-v1.glb")).toBe(true);
    expect(isSavedLocal3dAssetPath("./assets/models/local-0123456789abcdef0123456789abcdef-v1.glb")).toBe(true);
    expect(isSavedLocal3dAssetPath("assets/models/prop-crate.glb")).toBe(false);

    // Rejects simultaneous editInstruction + paramOverrides
    const both = buildLocal3dStartRequest({
      projectId: "p1",
      sessionId: "s1",
      idempotencyKey: "k1",
      category: "prop",
      prompt: "",
      editTarget: { kind: "candidate", candidateId: "22222222-2222-4222-8222-222222222222", category: "prop", title: "Sword" },
      editInstruction: "make wider",
      paramOverrides: { width: 1.5 },
      supportsInlineImages: true,
    });
    expect(both.ok).toBe(false);

    // Param overrides NEVER attach referenceImage even if caller passes one
    const paramReq = buildLocal3dStartRequest({
      projectId: "p1",
      sessionId: "s1",
      idempotencyKey: "k2",
      category: "prop",
      prompt: "",
      editTarget: { kind: "candidate", candidateId: "22222222-2222-4222-8222-222222222222", category: "prop", title: "Sword" },
      paramOverrides: { blade_width: 1.4, accent_hex: "#ffaa00", glowing: true },
      referenceImage: { source: "workspace", label: "ref.png", workspaceRelPath: "assets/ref.png", previewUrl: "" },
      supportsInlineImages: true,
    });
    expect(paramReq.ok).toBe(true);
    if (paramReq.ok) {
      expect(paramReq.request.prompt).toBe("");
      expect(paramReq.request.parentCandidateId).toBe("22222222-2222-4222-8222-222222222222");
      expect("parentAssetRelPath" in paramReq.request).toBe(false);
      expect("editInstruction" in paramReq.request).toBe(false);
      expect("referenceImage" in paramReq.request).toBe(false);
      expect(paramReq.request.paramOverrides).toEqual({ blade_width: 1.4, accent_hex: "#ffaa00", glowing: true });
    }

    // Saved local-*-v1.glb asset uses parentAssetRelPath (never parentCandidateId)
    const savedEdit = buildLocal3dStartRequest({
      projectId: "p1",
      sessionId: "s1",
      idempotencyKey: "k3",
      category: "prop",
      prompt: "",
      editTarget: {
        kind: "saved-asset",
        assetRelPath: "assets/models/local-0123456789abcdef0123456789abcdef-v1.glb",
        title: "Lantern",
      },
      editInstruction: "add brass rings",
      supportsInlineImages: true,
    });
    expect(savedEdit.ok).toBe(true);
    if (savedEdit.ok) {
      expect(savedEdit.request.prompt).toBe("");
      expect(savedEdit.request.parentAssetRelPath).toBe("assets/models/local-0123456789abcdef0123456789abcdef-v1.glb");
      expect("parentCandidateId" in savedEdit.request).toBe(false);
      expect(savedEdit.request.editInstruction).toBe("add brass rings");
      expect("paramOverrides" in savedEdit.request).toBe(false);
    }

    // Frontend supportsInlineImages === false guard blocks referenceImage before IPC
    const blockedImg = buildLocal3dStartRequest({
      projectId: "p1",
      sessionId: "s1",
      idempotencyKey: "k4",
      category: "prop",
      prompt: "crystal lantern",
      referenceImage: { source: "local", label: "sketch.png", sourceFilePath: "/tmp/sketch.png", previewUrl: "" },
      supportsInlineImages: false,
    });
    expect(blockedImg.ok).toBe(false);
    if (!blockedImg.ok) expect(blockedImg.reasonCode).toBe("IMAGE_UNSUPPORTED");

    // Local sourceFilePath vs workspaceRelPath reference encoding
    const localRefReq = buildLocal3dStartRequest({
      projectId: "p1",
      sessionId: "s1",
      idempotencyKey: "k5",
      category: "vehicle",
      prompt: "hover kart",
      referenceImage: { source: "local", label: "kart.png", sourceFilePath: "/Users/me/kart.png", previewUrl: "" },
      supportsInlineImages: true,
    });
    expect(localRefReq.ok).toBe(true);
    if (localRefReq.ok) expect(localRefReq.request.referenceImage).toEqual({ sourceFilePath: "/Users/me/kart.png" });

    // Param diff clamping & validation
    const baseParams: Local3dParams = {
      height: { type: "number", value: 1.5, min: 0.5, max: 3.0 },
      tint: { type: "color", value: "#336699" },
      glow: { type: "boolean", value: false },
    };
    expect(collectChangedLocal3dParams(baseParams, { height: 1.5, tint: "#336699", glow: false })).toBeNull();
    expect(collectChangedLocal3dParams(baseParams, { height: 99, tint: "#FF8800", glow: true })).toEqual({
      height: 3.0,
      tint: "#ff8800",
      glow: true,
    });
  });

  it("subscribes onLocal3dProgress before startLocal3d, filters sequence monotonically, backfills via readLocal3d, and gates Save until viewport loads + adoptable", async () => {
    const candidateId = "22222222-2222-4222-8222-222222222222";
    const jobId = "11111111-1111-4111-8111-111111111111";
    const params: Local3dParams = {
      height: { type: "number", value: 1.8, min: 0.5, max: 4.0 },
      tint: { type: "color", value: "#38bdf8" },
      emissive: { type: "boolean", value: true },
    };
    const h = createControllerHarness({
      readLocal3d: async (req) => ({
        projectId: req.projectId,
        sessionId: req.sessionId,
        jobId,
        candidateId: req.candidateId,
        sequence: req.includeGlb ? 5 : 2,
        stage: req.includeGlb ? "preview_ready" : "authoring_script",
        category: "prop",
        expectedRevision: 3,
        expectedCasVersion: 7,
        modelCalls: 1,
        adoptable: true,
        params,
        stats: makeStats(),
        activeModelLabel: "Claude Sonnet 4.5",
        modelDataLocality: "remote",
        supportsInlineImages: true,
        ...(req.includeGlb ? { glbBase64: SAMPLE_GLB_BASE64 } : {}),
      }),
    });

    h.controller.bindEvents();
    await Promise.resolve();
    h.promptInput.value = "水晶灯笼";
    await h.controller.handleGenerateSubmit();
    await new Promise((r) => setTimeout(r, 0));

    // Must subscribe BEFORE startLocal3d, then immediately backfill via readLocal3d
    expect(h.callOrder[0]).toBe("onLocal3dProgress");
    expect(h.callOrder[1]).toBe("startLocal3d");
    expect(h.callOrder[2]).toBe("readLocal3d:meta");

    // Monotonic sequence filter: reject wrong session/project/job and stale sequence <= 2
    expect(
      shouldAcceptLocal3dProgress(
        { projectId: "proj_local3d", sessionId: "sess_local3d_1", jobId, candidateId, lastSequence: 2 },
        { projectId: "proj_local3d", sessionId: "sess_local3d_1", jobId, candidateId, sequence: 2, stage: "probing" },
      ),
    ).toBe(false);
    expect(
      shouldAcceptLocal3dProgress(
        { projectId: "proj_local3d", sessionId: "sess_local3d_1", jobId, candidateId, lastSequence: 2 },
        { projectId: "other_proj", sessionId: "sess_local3d_1", jobId, candidateId, sequence: 3, stage: "running_blender" },
      ),
    ).toBe(false);

    // Emit stale sequence 1 (ignored) and fresh sequence 3 (accepted)
    h.emitProgress({ projectId: "proj_local3d", sessionId: "sess_local3d_1", jobId, candidateId, sequence: 1, stage: "probing" });
    expect(h.byId.get("studio3d-local3d-stage")?.textContent).toContain("编写模型脚本");
    h.emitProgress({ projectId: "proj_local3d", sessionId: "sess_local3d_1", jobId, candidateId, sequence: 3, stage: "running_blender" });
    expect(h.byId.get("studio3d-local3d-stage")?.textContent).toContain("Blender 构建模型中");

    // Emit preview_ready -> fetches GLB -> creates Blob URL -> loads into viewport
    h.emitProgress({ projectId: "proj_local3d", sessionId: "sess_local3d_1", jobId, candidateId, sequence: 5, stage: "preview_ready" });
    await new Promise((r) => setTimeout(r, 0));

    expect(h.createdBlobUrls).toHaveLength(1);
    expect(h.loadedModels).toHaveLength(1);
    expect(h.loadedModels[0]?.isUnsavedLocalPreview).toBe(true);
    expect(h.loadedModels[0]?.glbBytes).toBeInstanceOf(Uint8Array);
    // CRITICAL GATE: Save button MUST stay DISABLED before viewport confirms onSceneLoaded!
    expect(h.adoptBtn.disabled).toBe(true);

    // Viewport finishes rendering -> Save button becomes ENABLED!
    h.controller.handleSceneLoaded(h.loadedModels[0]!);
    expect(h.adoptBtn.disabled).toBe(false);
    expect(h.byId.get("btn-local3d-params")?.classList.contains("hidden")).toBe(false);
  });

  it("keeps Save disabled when candidate.adoptable === false and explains why while allowing Refine and Discard", async () => {
    const candidateId = "33333333-3333-4333-8333-333333333333";
    const jobId = "44444444-4444-4444-8444-444444444444";
    const h = createControllerHarness({
      startLocal3d: async () => ({ jobId, candidateId, queued: false }),
      readLocal3d: async (req) => ({
        projectId: req.projectId,
        sessionId: req.sessionId,
        jobId,
        candidateId: req.candidateId,
        sequence: 4,
        stage: "preview_ready",
        category: "character",
        expectedRevision: 3,
        expectedCasVersion: 7,
        modelCalls: 1,
        adoptable: false,
        stats: makeStats({ pose: "other" }),
        activeModelLabel: "Claude Sonnet 4.5",
        modelDataLocality: "remote",
        supportsInlineImages: true,
        ...(req.includeGlb ? { glbBase64: SAMPLE_GLB_BASE64 } : {}),
      }),
    });

    h.controller.bindEvents();
    await Promise.resolve();
    h.setSelectedCategory("character");
    h.promptInput.value = "剑客角色";
    await h.controller.handleGenerateSubmit();
    await new Promise((r) => setTimeout(r, 0));

    h.controller.handleSceneLoaded(h.loadedModels[0]!);
    // Still disabled because adoptable === false!
    expect(h.adoptBtn.disabled).toBe(true);
    expect(h.byId.get("studio3d-local3d-preview-notice-text")?.textContent).toContain("角色姿态");
    expect(h.byId.get("btn-local3d-refine")?.disabled).toBe(false);
    expect(h.byId.get("btn-local3d-discard")?.disabled).toBe(false);
  });

  it("handles PROJECT_BUSY (preserves preview), LOCAL_3D_CAS_CONFLICT (explicit Save as New Model), and workspaceSyncPending cleanly", async () => {
    const candidateId = "55555555-5555-4555-8555-555555555555";
    const jobId = "66666666-6666-4666-8666-666666666666";
    const adoptRequests: AdoptLocal3dRequest[] = [];
    let attempt = 0;

    const h = createControllerHarness({
      startLocal3d: async () => ({ jobId, candidateId, queued: false }),
      readLocal3d: async (req) => ({
        projectId: req.projectId,
        sessionId: req.sessionId,
        jobId,
        candidateId: req.candidateId,
        sequence: 4,
        stage: "preview_ready",
        category: "prop",
        expectedRevision: 3,
        expectedCasVersion: 7,
        modelCalls: 1,
        adoptable: true,
        stats: makeStats(),
        activeModelLabel: "Claude Sonnet 4.5",
        modelDataLocality: "remote",
        supportsInlineImages: true,
        ...(req.includeGlb ? { glbBase64: SAMPLE_GLB_BASE64 } : {}),
      }),
      adoptLocal3d: async (req) => {
        adoptRequests.push(req);
        attempt++;
        if (attempt === 1) throw new Error("Error invoking remote method 'pressmake:adoptLocal3d': Error: PROJECT_BUSY");
        if (attempt === 2) {
          h.projectState.snapshot.pointers.previewRev = 5;
          h.projectState.snapshot.pointers.casVersion = 11;
          throw new Error("LOCAL_3D_CAS_CONFLICT");
        }
        return {
          committed: true,
          revision: 6,
          workspaceSyncPending: true,
          assetRelPath: "assets/models/local-55555555555545558555555555555555-v1.glb",
          sha256: "a".repeat(64),
        };
      },
    });

    h.controller.bindEvents();
    await Promise.resolve();
    h.promptInput.value = "青铜盾牌";
    await h.controller.handleGenerateSubmit();
    await new Promise((r) => setTimeout(r, 0));
    h.controller.handleSceneLoaded(h.loadedModels[0]!);
    expect(h.adoptBtn.disabled).toBe(false);

    // 1. PROJECT_BUSY preserves preview and shows mild retry prompt
    await h.controller.handleAdoptPreview(false);
    expect(h.controller.hasUnsavedPreview()).toBe(true);
    expect(h.revokedBlobUrls).toHaveLength(0);
    expect(h.byId.get("studio3d-local3d-preview-notice-text")?.textContent).toContain("已保留当前预览");

    // 2. LOCAL_3D_CAS_CONFLICT preserves preview, refreshes snapshot, surfaces Save as New Model
    await h.controller.handleAdoptPreview(false);
    expect(h.controller.hasUnsavedPreview()).toBe(true);
    expect(h.refreshSnapshot).toHaveBeenCalledTimes(1);
    const saveAsNewBtn = h.byId.get("btn-local3d-save-as-new")!;
    expect(saveAsNewBtn.classList.contains("hidden")).toBe(false);

    // 3. Explicit user click on Save as New Model sends latest baseline + saveAsNew: true + fresh writeToken
    await h.controller.handleAdoptPreview(true);
    expect(adoptRequests).toHaveLength(3);
    expect(adoptRequests[0]?.saveAsNew).toBeUndefined();
    expect(adoptRequests[2]).toMatchObject({
      expectedRevision: 5,
      expectedCasVersion: 11,
      saveAsNew: true,
    });
    expect(adoptRequests[2]?.writeToken).not.toBe(adoptRequests[1]?.writeToken);

    // 4. workspaceSyncPending === true prevents duplicate submission and shows waiting status
    expect(h.projectState.workspaceSyncPending).toBe(true);
    expect(h.adoptBtn.disabled).toBe(true);
    expect(h.byId.get("studio3d-local3d-badge")?.textContent).toContain("等待同步");
  });

  it("cancels active job BEFORE discarding preview and revokes all Blob URLs on discard and project switch", async () => {
    const candidate1 = "77777777-7777-4777-8777-777777777777";
    const job1 = "88888888-8888-4888-8888-888888888888";
    const job2 = "99999999-9999-4999-8999-999999999999";
    let startCount = 0;

    const h = createControllerHarness({
      startLocal3d: async () => {
        startCount++;
        return startCount === 1
          ? { jobId: job1, candidateId: candidate1, queued: false }
          : { jobId: job2, candidateId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", queued: false };
      },
      readLocal3d: async (req) => {
        if (req.candidateId === candidate1) {
          return {
            projectId: req.projectId,
            sessionId: req.sessionId,
            jobId: job1,
            candidateId: candidate1,
            sequence: 4,
            stage: "preview_ready",
            category: "prop",
            expectedRevision: 3,
            expectedCasVersion: 7,
            modelCalls: 1,
            adoptable: true,
            stats: makeStats(),
            activeModelLabel: "Claude Sonnet 4.5",
            modelDataLocality: "remote",
            supportsInlineImages: true,
            ...(req.includeGlb ? { glbBase64: SAMPLE_GLB_BASE64 } : {}),
          };
        }
        return {
          projectId: req.projectId,
          sessionId: req.sessionId,
          jobId: job2,
          candidateId: req.candidateId,
          sequence: 1,
          stage: "running_blender",
          category: "prop",
          expectedRevision: 3,
          expectedCasVersion: 7,
          modelCalls: 1,
          adoptable: false,
          activeModelLabel: "Claude Sonnet 4.5",
          modelDataLocality: "remote",
          supportsInlineImages: true,
        };
      },
    });

    h.controller.bindEvents();
    await Promise.resolve();
    h.promptInput.value = "木头宝箱";
    await h.controller.handleGenerateSubmit();
    await new Promise((r) => setTimeout(r, 0));
    h.controller.handleSceneLoaded(h.loadedModels[0]!);
    expect(h.createdBlobUrls).toHaveLength(1);

    // Start a refinement job while preview1 is still mounted
    h.controller.enterPreviewRefineMode();
    h.promptInput.value = "加上金属包边";
    await h.controller.handleGenerateSubmit();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.controller.hasActiveJobs()).toBe(true);

    // Click Discard -> MUST cancel active job2 FIRST, THEN discard candidate1, THEN revoke Blob URL!
    h.callOrder.length = 0;
    await h.controller.handleDiscardPreview();
    expect(h.callOrder).toEqual(["cancelLocal3d", "discardLocal3d"]);
    expect(h.revokedBlobUrls).toEqual([h.createdBlobUrls[0]]);
    expect(h.controller.hasUnsavedPreview()).toBe(false);

    // Blob manager standalone check
    const mgr = createLocal3dBlobUrlManager();
    const { blobUrl } = mgr.createFromBase64(SAMPLE_GLB_BASE64);
    expect(mgr.activeCount()).toBe(1);
    mgr.revoke(blobUrl);
    expect(mgr.activeCount()).toBe(0);
  });

  it("blocks reference image in UI when supportsInlineImages === false and supports saved local-*-v1.glb refinement", async () => {
    const h = createControllerHarness({
      localCaps: {
        eligible: true,
        reasonCode: "ready",
        blenderVersion: "4.3.2",
        canConvertBlend: true,
        activeModelLabel: "Text-Only Model",
        modelDataLocality: "local",
        supportsInlineImages: false,
      },
    });
    h.controller.bindEvents();
    await new Promise((r) => setTimeout(r, 0));

    expect(h.byId.get("btn-ai-3d-ref-toggle")?.disabled).toBe(true);
    expect(h.controller.isReferenceImageBlocked().blocked).toBe(true);

    // Attempting submit with an already-attached reference image is blocked BEFORE IPC
    h.setSelectedRefImage({ source: "workspace", label: "ref.png", workspaceRelPath: "assets/ref.png", previewUrl: "" });
    h.promptInput.value = "机械灯塔";
    await h.controller.handleGenerateSubmit();
    expect(h.startLocal3d).not.toHaveBeenCalled();

    // Clear ref image and trigger refinement on a saved local-*-v1.glb project asset
    h.setSelectedRefImage(null);
    const savedPath = "assets/models/local-abcdef0123456789abcdef0123456789-v1.glb";
    h.controller.startSavedAssetRefine(savedPath, "机械灯塔");
    expect(h.controller.isEditing()).toBe(true);
    h.promptInput.value = "塔顶加上旋转灯罩";
    await h.controller.handleGenerateSubmit();

    expect(h.startLocal3d).toHaveBeenCalledTimes(1);
    const req = h.startLocal3d.mock.calls[0]?.[0];
    expect(req).toMatchObject({
      prompt: "",
      parentAssetRelPath: savedPath,
      editInstruction: "塔顶加上旋转灯罩",
    });
    expect("parentCandidateId" in (req ?? {})).toBe(false);
    expect("paramOverrides" in (req ?? {})).toBe(false);
  });

  it("builds adopt request with expected baseline by default and latest baseline + saveAsNew on conflict retry", () => {
    const base = buildLocal3dAdoptRequest({
      projectId: "p1",
      sessionId: "s1",
      candidate: {
        candidateId: "22222222-2222-4222-8222-222222222222",
        category: "prop",
        expectedRevision: 2,
        expectedCasVersion: 4,
      },
      writeToken: "tok1",
    });
    expect(base).toEqual({
      projectId: "p1",
      sessionId: "s1",
      candidateId: "22222222-2222-4222-8222-222222222222",
      category: "prop",
      expectedRevision: 2,
      expectedCasVersion: 4,
      writeToken: "tok1",
    });

    const retry = buildLocal3dAdoptRequest({
      projectId: "p1",
      sessionId: "s1",
      candidate: {
        candidateId: "22222222-2222-4222-8222-222222222222",
        category: "prop",
        expectedRevision: 2,
        expectedCasVersion: 4,
      },
      writeToken: "tok2",
      latestBaseline: { revision: 5, casVersion: 9 },
      saveAsNew: true,
    });
    expect(retry).toEqual({
      projectId: "p1",
      sessionId: "s1",
      candidateId: "22222222-2222-4222-8222-222222222222",
      category: "prop",
      expectedRevision: 5,
      expectedCasVersion: 9,
      writeToken: "tok2",
      saveAsNew: true,
    });
  });

  it("handles queued: true concurrency, LOCAL_3D_BUSY, compare-previous toggle, zero-model param rebuild without referenceImage, normal adopt auto-select, and non-desktop fallback", async () => {
    // 1. Non-desktop / Web mode never throws
    const webHarness = createControllerHarness({ localSupported: false, cloudAvailable: false });
    expect(() => webHarness.controller.bindEvents()).not.toThrow();
    expect(webHarness.controller.isSupported()).toBe(false);
    expect(webHarness.controller.getActiveEngine()).toBe("cloud");

    // 2. Compare-previous + zero-model param rebuild (stripping referenceImage) + normal adopt auto-select
    const parentCandidateId = "12121212-1212-4121-8121-121212121212";
    const childCandidateId = "34343434-3434-4343-8343-343434343434";
    const job1 = "56565656-5656-4565-8565-565656565656";
    const job2 = "78787878-7878-4787-8787-787878787878";
    const savedRelPath = "assets/models/local-34343434343443438343343434343434-v1.glb";
    let startCalls = 0;

    const h = createControllerHarness({
      startLocal3d: async () => {
        startCalls++;
        if (startCalls === 1) return { jobId: job1, candidateId: childCandidateId, queued: false };
        return { jobId: job2, candidateId: "90909090-9090-4909-8909-909090909090", queued: true };
      },
      readLocal3d: async (req) => ({
        projectId: req.projectId,
        sessionId: req.sessionId,
        jobId: req.candidateId === childCandidateId ? job1 : job2,
        candidateId: req.candidateId,
        sequence: 6,
        stage: "preview_ready",
        category: "prop",
        expectedRevision: 3,
        expectedCasVersion: 7,
        modelCalls: 1,
        adoptable: true,
        ...(req.candidateId === childCandidateId ? {
          parentCandidateId,
          params: {
            scale_x: { type: "number" as const, value: 1.0, min: 0.5, max: 2.5 },
            paint: { type: "color" as const, value: "#2288ee" },
            bevel: { type: "boolean" as const, value: false },
          },
          before: makeStats({ materials: 2 }),
        } : {}),
        stats: makeStats({ materials: 4 }),
        activeModelLabel: "Claude Sonnet 4.5",
        modelDataLocality: "remote",
        supportsInlineImages: true,
        ...(req.includeGlb ? { glbBase64: SAMPLE_GLB_BASE64 } : {}),
      }),
      adoptLocal3d: async () => ({
        committed: true,
        revision: 4,
        workspaceSyncPending: false,
        assetRelPath: savedRelPath,
        sha256: "a".repeat(64),
      }),
    });

    h.controller.bindEvents();
    await Promise.resolve();
    h.promptInput.value = "晶石灯柱";
    await h.controller.handleGenerateSubmit();
    await new Promise((r) => setTimeout(r, 0));
    h.controller.handleSceneLoaded(h.loadedModels[0]!);

    // Compare button visible because parentCandidateId exists
    const compareBtn = h.byId.get("btn-local3d-compare")!;
    expect(compareBtn.classList.contains("hidden")).toBe(false);
    await h.controller.handleToggleComparePrevious();
    expect(h.loadedModels.at(-1)?.local3dCandidateId).toBe(parentCandidateId);
    // Toggle back to latest
    await h.controller.handleToggleComparePrevious();
    expect(h.loadedModels.at(-1)?.local3dCandidateId).toBe(childCandidateId);
    h.controller.handleSceneLoaded(h.loadedModels.at(-1)!);

    // Attach a reference image, tweak a parameter via the rendered input, and apply paramOverrides
    h.setSelectedRefImage({ source: "workspace", label: "ref.png", workspaceRelPath: "assets/ref.png", previewUrl: "" });
    const paramsList = h.byId.get("studio3d-local3d-params-list")!;
    const rangeInput = paramsList.querySelector(".studio3d-param-range")!;
    rangeInput.value = "1.75";
    rangeInput.dispatchEvent({ type: "input" });
    await h.controller.handleApplyParamOverrides();

    expect(h.startLocal3d).toHaveBeenCalledTimes(2);
    const paramReq = h.startLocal3d.mock.calls[1]?.[0];
    expect(paramReq).toMatchObject({
      prompt: "",
      parentCandidateId: childCandidateId,
      paramOverrides: { scale_x: 1.75 },
    });
    expect("editInstruction" in (paramReq ?? {})).toBe(false);
    expect("referenceImage" in (paramReq ?? {})).toBe(false);

    // Normal adoption revokes Blob URLs, refreshes workspace media, and selects savedRelPath
    await new Promise((r) => setTimeout(r, 0));
    h.controller.handleSceneLoaded(h.loadedModels.at(-1)!);
    await h.controller.handleAdoptPreview(false);
    expect(h.localState.studio3dSelectedKey).toBe(`file:${savedRelPath}`);
    expect(h.showToast).toHaveBeenCalledWith(expect.stringContaining("已保存为新模型"), 3400);
    expect(h.refreshWorkspaceMediaSection).toHaveBeenCalledTimes(1);
    expect(h.revokedBlobUrls.length).toBeGreaterThanOrEqual(2);
  });

  it("binds slider --slider-pct accurately on init & drag, keeps single-source preview stats, and syncs Refine button active state", async () => {
    expect(computeLocal3dSliderPct(1.98, 1.2, 3.0)).toBe("43.3%");
    expect(computeLocal3dSliderPct(0.08, 0.04, 0.18)).toBe("28.6%");
    expect(computeLocal3dSliderPct(0, 1, 2)).toBe("0.0%");
    expect(computeLocal3dSliderPct(5, 1, 2)).toBe("100.0%");

    const candidateId = "abababab-abab-4aba-8aba-abababababab";
    const jobId = "cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdcd";
    const h = createControllerHarness({
      startLocal3d: async () => ({ jobId, candidateId, queued: false }),
      readLocal3d: async (req) => ({
        projectId: req.projectId,
        sessionId: req.sessionId,
        jobId,
        candidateId: req.candidateId,
        sequence: 4,
        stage: "preview_ready",
        category: "prop",
        expectedRevision: 3,
        expectedCasVersion: 7,
        modelCalls: 1,
        adoptable: true,
        params: {
          lantern_height: { type: "number", value: 1.98, min: 1.2, max: 3.0 },
          frame_thickness: { type: "number", value: 0.08, min: 0.04, max: 0.18 },
        },
        stats: makeStats({ materials: 2 }),
        before: makeStats({ materials: 2 }),
        activeModelLabel: "Claude Sonnet 4.5",
        modelDataLocality: "remote",
        supportsInlineImages: true,
        ...(req.includeGlb ? { glbBase64: SAMPLE_GLB_BASE64 } : {}),
      }),
    });

    h.controller.bindEvents();
    await Promise.resolve();
    h.promptInput.value = "晶石灯笼";
    await h.controller.handleGenerateSubmit();
    await new Promise((r) => setTimeout(r, 0));

    // Single-source preview metadata: viewport head shows plain provenance, NOT duplicate stats/size;
    // preview bar exclusively owns authoritative candidate stats & size.
    expect(h.loadedModels[0]?.originLabel).toBe("由 Blender 生成");
    expect(h.loadedModels[0]?.metaFallback).toBe("由 Blender 生成");
    expect(h.byId.get("studio3d-local3d-stats")?.textContent).toContain("4,200 面");
    expect(h.byId.get("studio3d-local3d-stats")?.textContent).toContain("2 材质");

    // Slider --slider-pct initialized to exact percentages and updates dynamically on input
    const paramsList = h.byId.get("studio3d-local3d-params-list")!;
    const ranges = paramsList.querySelectorAll(".studio3d-param-range");
    expect(ranges).toHaveLength(2);
    expect(ranges[0]?.styleProps.get("--slider-pct")).toBe("43.3%");
    expect(ranges[1]?.styleProps.get("--slider-pct")).toBe("28.6%");

    ranges[0]!.value = "2.10";
    ranges[0]!.dispatchEvent({ type: "input" });
    expect(ranges[0]?.styleProps.get("--slider-pct")).toBe("50.0%");

    // Ready preview auto-enters candidate refine mode; exiting restores Create mode and re-entering syncs active state
    const refineBtn = h.byId.get("btn-local3d-refine")!;
    expect(refineBtn.classList.contains("is-active")).toBe(true);
    expect(refineBtn.getAttribute("aria-pressed")).toBe("true");
    h.controller.exitEditMode();
    expect(refineBtn.classList.contains("is-active")).toBe(false);
    expect(refineBtn.getAttribute("aria-pressed")).toBe("false");
    h.controller.enterPreviewRefineMode();
    expect(refineBtn.classList.contains("is-active")).toBe(true);
    expect(refineBtn.getAttribute("aria-pressed")).toBe("true");
  });

  it("V3: renders a 3-line native engine menu with zero colored dots, real cloud provider name, and isolates create preference from edit mode", async () => {
    const h = createControllerHarness({
      cloudAvailable: true,
      cloudProvider: { providerId: "cloudmesh", providerName: "CloudMesh (API)", protocol: "custom-3d" },
    });
    h.controller.bindEvents();
    await Promise.resolve();

    // 1) Engine trigger shows real third-party cloud provider name (never mislabeled Voxa3D), zero status dots
    expect(h.byId.get("ai-3d-cap-badge-text")!.textContent).toBe("CloudMesh");
    expect(h.byId.get("ai-3d-cap-badge")!.classList.contains("saved")).toBe(false);
    expect(h.byId.get("ai-3d-cap-badge")!.dataset.engineState).toBe("ready");

    // 2) Native 3-line menu: Cloud radio, Local radio, separator, Settings item (ZERO fault items when ready!)
    const deepText = (el: FakeElement): string =>
      `${el.textContent}${el.children.map((c) => deepText(c)).join("")}`;
    const menu = h.byId.get("studio3d-engine-options")!;
    const radioItems = menu.children.filter((c) => c.getAttribute("role") === "menuitemradio");
    const menuItems = menu.children.filter((c) => c.getAttribute("role") === "menuitem");
    const seps = menu.children.filter((c) => c.getAttribute("role") === "separator");
    expect(radioItems).toHaveLength(2);
    expect(seps).toHaveLength(1);
    expect(menuItems).toHaveLength(1);
    expect(deepText(radioItems[0]!)).toContain("✓");
    expect(deepText(radioItems[0]!)).toContain("CloudMesh");
    expect(radioItems[0]!.getAttribute("aria-checked")).toBe("true");
    expect(deepText(radioItems[1]!)).toContain("Blender");
    expect(radioItems[1]!.getAttribute("aria-checked")).toBe("false");
    expect(deepText(menuItems[0]!)).toBe("3D 服务设置…");

    // 3) Auto-select (userInitiated: false) on an editable local model NEVER enters edit mode
    const savedLocalPath = "assets/models/local-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-v1.glb";
    h.controller.handleWorkspaceModelSelected(savedLocalPath, { title: "木质宝箱", userInitiated: false });
    expect(h.controller.isEditing()).toBe(false);
    expect(h.controller.getActiveEngine()).toBe("cloud");
    // Permanent 3-way category seg is removed in Wave 2; plain prop create stays silent!
    expect(h.byId.get("studio3d-intent-hint")!.classList.contains("hidden")).toBe(true);

    // 4) User explicitly clicks editable local model with empty draft -> enters Refine mode,
    //    locks static "本机建模" (no chevron), hides auto-intent hint, and preserves preferredCreateEngine ("cloud")!
    h.controller.handleWorkspaceModelSelected(savedLocalPath, { title: "木质宝箱", userInitiated: true });
    expect(h.controller.isEditing()).toBe(true);
    expect(h.controller.getActiveEngine()).toBe("local");
    expect(h.byId.get("ai-3d-cap-badge")!.classList.contains("is-static")).toBe(true);
    expect(h.byId.get("ai-3d-cap-badge-text")!.textContent).toBe("本机建模");
    expect(h.byId.get("ai-3d-engine-chevron")!.classList.contains("hidden")).toBe(true);
    expect(h.byId.get("studio3d-intent-hint")!.classList.contains("hidden")).toBe(true);
    expect(h.byId.get("studio3d-local3d-edit-bar")!.classList.contains("hidden")).toBe(false);
    expect(h.byId.get("studio3d-local3d-edit-text")!.textContent).toBe("优化 木质宝箱");

    // 5) Switching to another workspace model while draft is non-empty protects draft & avoids silent rebinding
    h.promptInput.value = "加厚铜边并增加发光符文";
    h.controller.handlePromptInputEdited();
    h.controller.handleWorkspaceModelSelected("assets/models/shiro_gt.glb", { title: "Shiro GT", userInitiated: true });
    expect(h.controller.isEditing()).toBe(true);
    expect(h.promptInput.value).toBe("加厚铜边并增加发光符文");

    // 6) Exiting edit mode immediately restores user's preferredCreateEngine ("cloud")!
    h.controller.exitEditMode();
    expect(h.controller.isEditing()).toBe(false);
    expect(h.controller.getActiveEngine()).toBe("cloud");
    expect(h.byId.get("ai-3d-cap-badge")!.classList.contains("is-static")).toBe(false);
    expect(h.byId.get("ai-3d-cap-badge-text")!.textContent).toBe("CloudMesh");
    expect(h.byId.get("ai-3d-engine-chevron")!.classList.contains("hidden")).toBe(false);

    // 7) Referential guard "Send to Chat" hands model path & prompt cleanly to composer
    h.promptInput.value = "把这辆车优化得更有金属质感";
    h.controller.handlePromptInputEdited();
    expect(h.controller.checkReferentialGuardBeforeSubmit()).toBe("blocked");
    h.byId.get("btn-studio3d-ref-guard-chat")!.click();
    expect(h.insertInstructionIntoComposer).toHaveBeenCalledTimes(1);
    expect(h.insertInstructionIntoComposer.mock.calls[0]![0]).toContain("assets/models/shiro_gt.glb");
    expect(h.insertInstructionIntoComposer.mock.calls[0]![0]).toContain("把这辆车优化得更有金属质感");
  });

  it("V3: supports WAI-ARIA menu keyboard navigation (ArrowDown/Up/Home/End/Escape) and restores focus to trigger", () => {
    const docListeners = new Map<string, Array<(ev: unknown) => void>>();
    const trigger = new FakeElement("button", "ai-3d-cap-badge");
    const menu = new FakeElement("div", "studio3d-engine-popover");
    menu.classList.add("hidden");
    const itemA = new FakeElement("button");
    itemA.setAttribute("role", "menuitemradio");
    const itemB = new FakeElement("button");
    itemB.setAttribute("role", "menuitemradio");
    const itemC = new FakeElement("button");
    itemC.setAttribute("role", "menuitem");
    menu.append(itemA, itemB, itemC);

    let activeEl: FakeElement | null = trigger;
    const focusLog: FakeElement[] = [];
    for (const el of [trigger, itemA, itemB, itemC]) {
      el.focus = () => {
        activeEl = el;
        focusLog.push(el);
      };
    }
    menu.querySelectorAll = <T = FakeElement>() => [itemA, itemB, itemC] as unknown as T[];

    const byId = new Map<string, FakeElement>([
      ["ai-3d-cap-badge", trigger],
      ["studio3d-engine-popover", menu],
    ]);
    globalThis.document = {
      get activeElement() {
        return activeEl;
      },
      getElementById: (id: string) => byId.get(id) ?? null,
      addEventListener: (type: string, cb: (ev: unknown) => void) => {
        const list = docListeners.get(type) ?? [];
        list.push(cb);
        docListeners.set(type, list);
      },
      removeEventListener: () => {},
    } as unknown as Document;

    const popovers = createStudio3dPopoverController([
      {
        popoverId: "studio3d-engine-popover",
        triggerId: "ai-3d-cap-badge",
        isMenu: true,
      },
    ]);
    popovers.bind();

    popovers.open("studio3d-engine-popover", { focusItem: "first" });
    expect(popovers.isOpen("studio3d-engine-popover")).toBe(true);
    expect(activeEl).toBe(itemA);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    let clickedItemB = false;
    itemB.click = () => {
      clickedItemB = true;
    };

    const emitMenuKey = (key: string) => {
      const preventDefault = vi.fn();
      const stopPropagation = vi.fn();
      menu.dispatchEvent({ type: "keydown", key, preventDefault, stopPropagation });
      return preventDefault;
    };

    emitMenuKey("ArrowDown");
    expect(activeEl).toBe(itemB);
    emitMenuKey("Enter");
    expect(clickedItemB).toBe(true);
    emitMenuKey("End");
    expect(activeEl).toBe(itemC);
    emitMenuKey("ArrowDown");
    expect(activeEl).toBe(itemA);
    emitMenuKey("ArrowUp");
    expect(activeEl).toBe(itemC);
    emitMenuKey("Home");
    expect(activeEl).toBe(itemA);

    // Escape closes menu and restores focus to trigger button
    emitMenuKey("Escape");
    expect(popovers.isOpen("studio3d-engine-popover")).toBe(false);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(activeEl).toBe(trigger);
    expect(focusLog.at(-1)).toBe(trigger);
  });

  it("Item 304: formats all structured failureDetails and missing error codes accurately in zh-CN & en-US (0 CJK in en-US)", () => {
    const cases: Array<{
      code: string;
      detail?: Local3dFailureDetail;
      zhMatch: RegExp;
      enMatch: RegExp;
    }> = [
      {
        code: "SANDBOX_REJECTED",
        detail: { diagnosticId: "l3d_a1b2c3d4", stage: "blender_exec", reasonCode: "SANDBOX_VIOLATION", ruleId: "ast_forbidden_attr_link" },
        zhMatch: /集合挂接方式不受支持.*l3d_a1b2c3d4/,
        enMatch: /unsupported collection link call.*ref l3d_a1b2c3d4/i,
      },
      {
        code: "SCRIPT_SECURITY_REJECTED",
        detail: { diagnosticId: "l3d_11223344", stage: "static_check", reasonCode: "SCRIPT_SECURITY_REJECTED", ruleId: "ast_forbidden_import" },
        zhMatch: /受限模块导入.*l3d_11223344/,
        enMatch: /restricted module import.*ref l3d_11223344/i,
      },
      {
        code: "SANDBOX_REJECTED",
        detail: {
          diagnosticId: "l3d_e2b648a8",
          stage: "blender_exec",
          reasonCode: "SANDBOX_VIOLATION",
          ruleId: "ast_forbidden_import",
          blockedModule: "bpy_extras.io_utils",
        },
        zhMatch: /禁止导入受限模块 bpy_extras\.io_utils.*l3d_e2b648a8/,
        enMatch: /restricted module import: bpy_extras\.io_utils.*ref l3d_e2b648a8/i,
      },
      {
        code: "SCRIPT_SECURITY_REJECTED",
        detail: {
          diagnosticId: "l3d_12345678",
          stage: "static_check",
          reasonCode: "SCRIPT_SECURITY_REJECTED",
          ruleId: "workshop_forbidden_import",
          blockedModule: "nonexistent_math_helper",
        },
        zhMatch: /脚本导入了未开放模块 nonexistent_math_helper.*l3d_12345678/,
        enMatch: /unavailable module \(nonexistent_math_helper\).*ref l3d_12345678/i,
      },
      {
        code: "BLENDER_FAILED",
        detail: {
          diagnosticId: "l3d_22334455",
          stage: "blender_exec",
          reasonCode: "BLENDER_EXIT_NONZERO",
          exceptionType: "ModuleNotFoundError",
          blockedModule: "scipy",
          lineNumber: 12,
        },
        zhMatch: /脚本导入了未开放模块 scipy.*l3d_22334455/,
        enMatch: /unavailable module \(scipy\).*ref l3d_22334455/i,
      },
      {
        code: "BLENDER_SCRIPT_REPAIR_EXHAUSTED",
        detail: {
          diagnosticId: "l3d_44556677",
          stage: "blender_exec",
          reasonCode: "BLENDER_EXIT_NONZERO",
          ruleId: "deprecated_use_auto_smooth",
          exceptionType: "AttributeError",
          lineNumber: 4,
          exitCode: 1,
        },
        zhMatch: /第 4 行属性与当前版本不兼容.*l3d_44556677/,
        enMatch: /line 4 used an incompatible attribute.*ref l3d_44556677/i,
      },
      {
        code: "BLENDER_FAILED",
        detail: {
          diagnosticId: "l3d_99aabbcc",
          stage: "blender_exec",
          reasonCode: "BLENDER_EXIT_NONZERO",
          ruleId: "operator_context_error",
          exceptionType: "RuntimeError",
          lineNumber: 7,
        },
        zhMatch: /第 7 行.*操作上下文异常.*l3d_99aabbcc/,
        enMatch: /line 7.*invalid operator context.*ref l3d_99aabbcc/i,
      },
      {
        code: "MISSING_UV",
        detail: { diagnosticId: "l3d_00112233", stage: "pbr_bake", reasonCode: "MISSING_UV", ruleId: "missing_uv" },
        zhMatch: /缺少 UV 坐标.*贴图烘焙.*l3d_00112233/,
        enMatch: /missing UV coordinates.*texture baking.*ref l3d_00112233/i,
      },
      {
        code: "MISSING_PRESERVED_NODE",
        detail: { diagnosticId: "l3d_deadbeef", stage: "lod_optimize", reasonCode: "MISSING_PRESERVED_NODE", ruleId: "missing_preserved_node" },
        zhMatch: /丢失了必需部件节点.*l3d_deadbeef/,
        enMatch: /Required part nodes were lost.*ref l3d_deadbeef/i,
      },
      {
        code: "MAX_OUTPUT_BYTES_EXCEEDED",
        detail: { diagnosticId: "l3d_cafebabe", stage: "lod_optimize", reasonCode: "MAX_OUTPUT_BYTES_EXCEEDED", ruleId: "output_bytes_exceeded" },
        zhMatch: /超过 64 MiB 上限.*l3d_cafebabe/,
        enMatch: /exceeded the 64 MiB limit.*ref l3d_cafebabe/i,
      },
      {
        code: "INVALID_EDIT",
        detail: { diagnosticId: "l3d_f00dbabe", stage: "model_generation", reasonCode: "INVALID_EDIT", editField: "old" },
        zhMatch: /补丁字段 old 无效.*l3d_f00dbabe/,
        enMatch: /Invalid model patch field old.*ref l3d_f00dbabe/i,
      },
      {
        code: "INVALID_JSON",
        detail: { diagnosticId: "l3d_f00dbabe", stage: "model_generation", reasonCode: "INVALID_JSON" },
        zhMatch: /AI 输出格式异常.*l3d_f00dbabe/,
        enMatch: /AI output format was invalid.*ref l3d_f00dbabe/i,
      },
      {
        code: "MODEL_TIMEOUT",
        detail: { diagnosticId: "l3d_01020304", stage: "model_generation", reasonCode: "MODEL_TIMEOUT" },
        zhMatch: /对话模型生成脚本超时.*l3d_01020304/,
        enMatch: /chat model timed out writing the script.*ref l3d_01020304/i,
      },
      {
        code: "BLENDER_TIMEOUT",
        detail: { diagnosticId: "l3d_05060708", stage: "blender_exec", reasonCode: "BLENDER_TIMEOUT" },
        zhMatch: /本地 Blender 执行构建超时.*l3d_05060708/,
        enMatch: /Local Blender execution timed out.*ref l3d_05060708/i,
      },
      {
        code: "LOCAL_3D_FAILED",
        detail: { diagnosticId: "l3d_1234abcd", stage: "blender_exec", reasonCode: "LOCAL_3D_FAILED" },
        zhMatch: /本地 Blender 建模在执行阶段中断（诊断号 l3d_1234abcd）/,
        enMatch: /Local Blender modeling stopped during execution \(ref l3d_1234abcd\)/,
      },
      {
        code: "SANDBOX_REJECTED",
        zhMatch: /本地安全策略拦截/,
        enMatch: /blocked by local security policy/i,
      },
      {
        code: "BLENDER_FAILED",
        zhMatch: /Blender 本地构建执行失败/,
        enMatch: /Local Blender execution failed/i,
      },
      {
        code: "LOCAL_3D_FAILED",
        zhMatch: /本地 Blender 建模未完成/,
        enMatch: /Local Blender build could not complete/i,
      },
    ];

    for (const tc of cases) {
      setActiveWorkbenchLocale("zh-CN");
      const zh = formatLocal3dError(tc.code, tc.detail);
      expect(zh, `${tc.code} zh`).toMatch(tc.zhMatch);
      expect(zh).not.toContain(tc.code);

      setActiveWorkbenchLocale("en-US");
      const en = formatLocal3dError(tc.code, tc.detail);
      expect(en, `${tc.code} en`).toMatch(tc.enMatch);
      expect(en).not.toContain(tc.code);
      expect(CJK_RE.test(en), `CJK leaked in en-US for ${tc.code}: ${en}`).toBe(false);
    }
    setActiveWorkbenchLocale("zh-CN");
  });

  it.each([
    ["stream_disconnected", "响应流中断", "stream disconnected"],
    ["process_exited", "退出码 134, SIGABRT", "exit code 134, SIGABRT"],
    ["response_limit", "1 MiB（1048577 字节）", "1 MiB (1048577 bytes)"],
    ["empty_response", "空响应", "empty response"],
    ["secret_redaction_blocked", "已保存的密钥", "stored secret"],
    ["forbidden_tool_item", "禁用的工具", "tool or permission"],
    ["route_pin_changed", "配置发生变化", "configuration changed"],
    ["auth_or_rate_limit", "限流", "rate limit"],
    ["invalid_isolated_request", "隔离建模请求无效", "Invalid isolated modeling request"],
    ["model_timeout", "超时 (900 s)", "timed out during script generation (900 s)"],
    ["provider_error", "模型服务未完成请求", "model provider could not complete"],
  ] as const)("explains %s in both locales and preserves the reference", (modelSubreason, zh, en) => {
    const detail: Local3dFailureDetail = { stage: "model_generation", reasonCode: "LOCAL_3D_MODEL_FAILED",
      diagnosticId: "l3d_9876fedc", modelSubreason, exitCode: 134, signalName: "SIGABRT",
      outputBytes: 1048577, httpStatus: 429, timeoutMs: 900000 };
    try {
      for (const [locale, expected] of [["zh-CN", zh], ["en-US", en]] as const) {
        setActiveWorkbenchLocale(locale);
        const text = formatLocal3dError(detail.reasonCode, detail);
        expect(text).toContain(expected);
        expect(text).toContain(detail.diagnosticId);
        if (locale === "en-US") expect(CJK_RE.test(text)).toBe(false);
        if (modelSubreason === "auth_or_rate_limit") {
          expect(text).toContain("HTTP 429");
          expect(formatLocal3dError(detail.reasonCode, { ...detail, httpStatus: 401 }))
            .toContain(locale === "zh-CN" ? "拒绝授权" : "authorization failed");
        }
      }
    } finally { setActiveWorkbenchLocale("zh-CN"); }
  });

  it("Item 304: renders identical precise error messages on live onLocal3dProgress failure and readLocal3d backfill", async () => {
    vi.useFakeTimers();
    const detail: Local3dFailureDetail = {
      diagnosticId: "l3d_9876fedc",
      stage: "blender_exec",
      reasonCode: "BLENDER_EXIT_NONZERO",
      ruleId: "deprecated_use_auto_smooth",
      exceptionType: "AttributeError",
      lineNumber: 4,
      exitCode: 1,
    };

    // Path A: live progress event
    const live = createControllerHarness();
    try {
      live.controller.bindEvents();
      await Promise.resolve();
      live.promptInput.value = "retro cyber sports car";
      await live.controller.handleGenerateSubmit();
      const { jobId, candidateId } = await live.startLocal3d.mock.results[0]!.value;
      live.emitProgress({
        projectId: "proj_local3d",
        sessionId: "sess_local3d_1",
        jobId,
        candidateId,
        sequence: 3,
        stage: "failed",
        errorCode: "BLENDER_SCRIPT_REPAIR_EXHAUSTED",
        failureDetail: detail,
      });
      const liveText = live.byId.get("studio3d-local3d-error")!.textContent;
      expect(liveText).toContain("第 4 行属性与当前版本不兼容");
      expect(liveText).toContain("l3d_9876fedc");

      // A failure can reach the renderer before the start RPC returns its job id.
      const early = createControllerHarness();
      try {
        early.controller.bindEvents();
        await Promise.resolve();
        early.startLocal3d.mockImplementationOnce(async () => {
          early.emitProgress({ projectId: "proj_local3d", sessionId: "sess_local3d_1", jobId, candidateId,
            sequence: 3, stage: "failed", errorCode: "BLENDER_SCRIPT_REPAIR_EXHAUSTED", failureDetail: detail });
          return { jobId, candidateId, queued: false };
        });
        early.promptInput.value = "retro cyber sports car";
        await early.controller.handleGenerateSubmit();
        expect(early.byId.get("studio3d-local3d-error")!.textContent).toBe(liveText);
      } finally {
        early.controller.dispose();
      }

      // Path B: missed progress recovered via readLocal3d backfill
      const reload = createControllerHarness();
      try {
        reload.controller.bindEvents();
        await Promise.resolve();
        reload.promptInput.value = "retro cyber sports car";
        await reload.controller.handleGenerateSubmit();
        const first = await reload.readLocal3d.mock.results[0]!.value;
        reload.readLocal3d.mockResolvedValueOnce({
          ...first,
          sequence: 3,
          stage: "failed" as const,
          errorCode: "BLENDER_SCRIPT_REPAIR_EXHAUSTED",
          failureDetail: detail,
        });
        await vi.advanceTimersByTimeAsync(10_000);
        const reloadText = reload.byId.get("studio3d-local3d-error")!.textContent;
        expect(reloadText).toBe(liveText);
      } finally {
        reload.controller.dispose();
      }
    } finally {
      live.controller.dispose();
      vi.useRealTimers();
    }
  });
});

it("rejects unsafe slot IDs before IPC but keeps dotted IDs intact", () => {
  const base = { category: "vehicle" as const, projectId: "p", sessionId: "s", idempotencyKey: "k",
    supportsInlineImages: false, prompt: "wheels" };
  expect(buildLocal3dStartRequest({ ...base, slotContext: { slotId: "car.body" } }))
    .toMatchObject({ ok: true, request: { slotContext: { slotId: "car.body" } } });
  expect(buildLocal3dStartRequest({ ...base, slotContext: { slotId: "car..body" } }))
    .toMatchObject({ ok: false, reasonCode: "INVALID_LOCAL_3D_REQUEST" });
});

it("requires a separate explicit static-copy action for an unmet slot and keeps English guidance localized", async () => {
  const candidateId = "33333333-3333-4333-8333-333333333333";
  const jobId = "44444444-4444-4444-8444-444444444444";
  const adopted: AdoptLocal3dRequest[] = [];
  const h = createControllerHarness({
    startLocal3d: async () => ({ jobId, candidateId, queued: false }),
    readLocal3d: async req => ({
      projectId: req.projectId, sessionId: req.sessionId, jobId, candidateId: req.candidateId, sequence: 4,
      stage: "preview_ready", category: "character", expectedRevision: 3, expectedCasVersion: 7, modelCalls: 1,
      adoptable: false, staticAdoptable: true, stats: makeStats({ pose: "other" }),
      modelDataLocality: "local", supportsInlineImages: true,
      ...(req.includeGlb ? { glbBase64: SAMPLE_GLB_BASE64 } : {}),
    }),
    adoptLocal3d: async req => { adopted.push(req); return { committed: true, workspaceSyncPending: true }; },
  });
  setActiveWorkbenchLocale("en-US");
  try {
    h.controller.bindEvents();
    await Promise.resolve();
    h.setActiveSlotContext({ slotId: "hero.body", label: "Hero" });
    h.setSelectedCategory("character");
    h.promptInput.value = "Explorer";
    await h.controller.handleGenerateSubmit();
    await new Promise(r => setTimeout(r, 0));
    const action = h.byId.get("btn-local3d-save-as-new")!;
    expect(action.disabled).toBe(true);
    h.controller.handleSceneLoaded(h.loadedModels[0]!);
    expect(h.adoptBtn.disabled).toBe(true);
    expect(action.disabled).toBe(false);
    expect(action.textContent).toBe("Save Static Copy");
    expect(h.byId.get("studio3d-local3d-preview-notice-text")?.textContent).toMatch(/leaves the slot unchanged/);
    await h.controller.handleAdoptPreview(false);
    expect(adopted).toHaveLength(0);
    await h.controller.handleAdoptPreview(true);
    expect(adopted).toMatchObject([{ saveAsStatic: true, saveAsNew: true }]);
  } finally { setActiveWorkbenchLocale("zh-CN"); }
});

describe("3D Workshop V3 Wave 2 (PR 2 auto-intent + PR 3 provenance/compare/remake + PR 4 slot replace & undo)", () => {
  it("PR 2: hides intent hint for plain props, infers vehicle/character constraints with debounce + pre-submit sync, supports monochrome 3-item override + auto reset, and keeps en-US 0 CJK", async () => {
    vi.useFakeTimers();
    const h = createControllerHarness();
    try {
      h.controller.bindEvents();
      await Promise.resolve();

      // Plain prop -> no distracting hint
      h.promptInput.value = "一只木头宝箱，带铜质搭扣";
      h.controller.handlePromptInputEdited();
      await vi.advanceTimersByTimeAsync(120);
      expect(h.byId.get("studio3d-intent-hint")!.classList.contains("hidden")).toBe(true);

      // Vehicle prompt -> conditional monochrome hint row appears
      h.promptInput.value = "一辆赛博朋克风格的双门跑车，银白色烤漆";
      h.controller.handlePromptInputEdited();
      await vi.advanceTimersByTimeAsync(120);
      expect(h.byId.get("studio3d-intent-hint")!.classList.contains("hidden")).toBe(false);
      expect(h.byId.get("studio3d-intent-hint-text")!.textContent).toBe("按载具生成（独立车轮）");
      expect(h.byId.get("btn-studio3d-intent-vehicle")!.getAttribute("aria-checked")).toBe("true");
      expect(h.byId.get("btn-studio3d-intent-auto")!.classList.contains("hidden")).toBe(true);

      // Clicking "道具" manual override marks ✓, reveals "恢复自动识别", and sends category="prop"
      h.byId.get("btn-studio3d-intent-prop")!.click();
      expect(h.byId.get("studio3d-intent-hint")!.classList.contains("hidden")).toBe(false);
      expect(h.byId.get("studio3d-intent-hint-text")!.textContent).toContain("道具");
      expect(h.byId.get("btn-studio3d-intent-prop")!.getAttribute("aria-checked")).toBe("true");
      expect(h.byId.get("btn-studio3d-intent-auto")!.classList.contains("hidden")).toBe(false);

      await h.controller.handleGenerateSubmit();
      expect(h.startLocal3d).toHaveBeenCalledWith(expect.objectContaining({ category: "prop" }));

      // Reset to auto -> immediately re-infers vehicle on submit even without waiting for debounce!
      h.byId.get("btn-studio3d-intent-auto")!.click();
      expect(h.byId.get("btn-studio3d-intent-auto")!.classList.contains("hidden")).toBe(true);
      h.promptInput.value = "一名身穿银甲的RPG骑士主角";
      await h.controller.handleGenerateSubmit();
      expect(h.startLocal3d).toHaveBeenLastCalledWith(expect.objectContaining({ category: "character" }));
      expect(h.byId.get("studio3d-intent-hint-text")!.textContent).toBe("按角色生成（T-Pose）");

      // en-US 0 CJK check across hint & override menu
      setActiveWorkbenchLocale("en-US");
      h.controller.render();
      const enHint = h.byId.get("studio3d-intent-hint-text")!.textContent;
      expect(enHint).toBe("Generating as Character (T-Pose)");
      expect(CJK_RE.test(enHint)).toBe(false);
      expect(CJK_RE.test(h.byId.get("btn-studio3d-intent-change")!.textContent)).toBe(false);
    } finally {
      h.controller.dispose();
      vi.useRealTimers();
    }
  });

  it("keeps a late source response from switching New 3D or a cloud preview back to an old edit target", async () => {
    const path = "assets/models/local-11111111111141118111111111111111-v1.glb";
    const h = createControllerHarness({
      resolveModelSource: async () => ({
        relPath: path, sourceRev: "a".repeat(64), origin: "blender", editKind: "script_refine",
        sourceRef: "sr_0123456789abcdefABCDEF_-012345", slotIds: [], canReplaceSlot: false,
        reasonCode: "verified_workshop_recipe",
      }),
    });
    h.controller.handleWorkspaceModelSelected(path, { userInitiated: true });
    h.controller.handleNew3dClicked();
    await new Promise(r => setTimeout(r, 0));
    expect(h.controller.isEditing()).toBe(false);
    expect(h.controller.getViewedAsset()).toMatchObject({ editable: true, userSelected: false });
    h.controller.handleWorkspaceModelSelected(path, { userInitiated: true });
    h.controller.handleCloudPreviewSelected("Fresh", "op-1");
    await new Promise(r => setTimeout(r, 0));
    expect(h.controller.getViewedAsset()).toMatchObject({ kind: "cloud-preview", operationId: "op-1" });
    expect(h.controller.isEditing()).toBe(false);
    h.promptInput.value = "把这个模型优化得更精致一些";
    expect(h.controller.checkReferentialGuardBeforeSubmit()).toBe("blocked");
    expect(h.controller.getPendingReferentialGuard()).toMatchObject({ viewedKey: "cloud:op-1", targetTitle: "Fresh" });
    expect(h.captureStageReferenceFrame).not.toHaveBeenCalled();
    h.promptInput.value = "";
    h.resolveModelSource!.mockRejectedValueOnce(new Error("unavailable"));
    h.controller.handleWorkspaceModelSelected(path, { userInitiated: true });
    await new Promise(r => setTimeout(r, 0));
    expect(h.controller.getViewedAsset()).toMatchObject({ editable: false });
    expect(h.controller.isEditing()).toBe(false);
    h.controller.dispose();
  });

  it("PR 3: guards resolveModelSource races, enters source-ref refine with parentSourceRef & params_only, compares original vs previous, and captures clean frame ONLY on explicit visual remake click", async () => {
    let resolveFirst!: (val: ResolveModelSourceResult) => void;
    const firstPromise = new Promise<ResolveModelSourceResult>((r) => { resolveFirst = r; });
    const cand1Id = "11111111-1111-4111-8111-111111111111";
    const cand2Id = "22222222-2222-4222-8222-222222222222";
    const sourceRef = "sr_0123456789abcdefABCDEF_-012345";
    const h = createControllerHarness({
      resolveModelSource: async (req) => {
        if (req.relPath === "assets/models/slow_old.glb") return firstPromise;
        if (req.relPath === "assets/models/shiro_gt.glb") {
          return {
            relPath: req.relPath,
            glbSha256: "a".repeat(64),
            sourceRev: "b".repeat(64),
            origin: "blender",
            editKind: "script_refine",
            category: "vehicle",
            sourceRef,
            slotIds: ["shiro_gt"],
            canReplaceSlot: true,
            reasonCode: "verified_blender_provenance",
          };
        }
        if (req.relPath === "assets/models/huge_library.glb") {
          return {
            relPath: req.relPath,
            glbSha256: "c".repeat(64),
            sourceRev: "b".repeat(64),
            origin: "blender",
            editKind: "params_only",
            category: "vehicle",
            sourceRef: "sr_abcdef0123456789ABCDEF_-012345",
            params: { wheel_scale: { type: "number", min: 0.5, max: 2, value: 1 } },
            slotIds: [],
            canReplaceSlot: false,
            editLimitBytes: 1024 * 1024,
            reasonCode: "script_too_large_for_text_edit",
          };
        }
        return {
          relPath: req.relPath,
          glbSha256: "d".repeat(64),
          sourceRev: "b".repeat(64),
          origin: "voxa3d",
          providerName: "Voxa3D",
          editKind: "visual_remake_only",
          slotIds: [],
          canReplaceSlot: false,
          reasonCode: "cloud_generated",
        };
      },
      startLocal3d: async () => ({ jobId: "99999999-9999-4999-8999-999999999999", candidateId: cand2Id, queued: false }),
      readLocal3d: async (req) => ({
        projectId: req.projectId,
        sessionId: req.sessionId,
        jobId: "99999999-9999-4999-8999-999999999999",
        candidateId: req.candidateId,
        ...(req.candidateId === cand2Id ? { parentCandidateId: cand1Id } : {}),
        sequence: 4,
        stage: "preview_ready",
        category: "vehicle",
        expectedRevision: 3,
        expectedCasVersion: 7,
        modelCalls: 1,
        adoptable: true,
        stats: makeStats(),
        before: makeStats(),
        rootTarget: {
          assetRelPath: "assets/models/shiro_gt.glb",
          glbSha256: "a".repeat(64),
          sourceRev: "b".repeat(64),
          category: "vehicle",
          slotIds: ["shiro_gt"],
          canReplaceSlot: true,
          editKind: "script_refine",
        },
        modelDataLocality: "local",
        supportsInlineImages: true,
        ...(req.includeGlb ? { glbBase64: SAMPLE_GLB_BASE64 } : {}),
      }),
      readLocal3dOriginal: async (req) => ({
        projectId: req.projectId,
        sessionId: req.sessionId,
        candidateId: req.candidateId,
        rootAssetRelPath: "assets/models/shiro_gt.glb",
        rootGlbSha256: "a".repeat(64),
        rootSourceRev: "b".repeat(64),
        category: "vehicle",
        slotIds: ["shiro_gt"],
        canReplaceSlot: true,
        stats: makeStats(),
        glbBase64: SAMPLE_GLB_BASE64,
      }),
    });

    h.controller.bindEvents();
    await Promise.resolve();

    // 1) Race guard: select slow_old then shiro_gt; late resolution of slow_old MUST NOT clobber shiro_gt!
    h.controller.handleWorkspaceModelSelected("assets/models/slow_old.glb", { title: "Old", userInitiated: true });
    h.controller.handleWorkspaceModelSelected("assets/models/shiro_gt.glb", { title: "Shiro GT", userInitiated: true });
    await Promise.resolve();
    await Promise.resolve();
    resolveFirst({
      relPath: "assets/models/slow_old.glb",
      glbSha256: "e".repeat(64),
      sourceRev: "b".repeat(64),
      origin: "voxa3d",
      providerName: "Voxa3D",
      editKind: "visual_remake_only",
      slotIds: [],
      canReplaceSlot: false,
      reasonCode: "cloud_generated",
    });
    await Promise.resolve();

    expect(h.byId.get("studio3d-origin")!.textContent).toBe("由 Blender 生成");
    expect(h.controller.isEditing()).toBe(true);
    expect(h.byId.get("studio3d-local3d-edit-text")!.textContent).toBe("优化 Shiro GT");

    // 2) Submitting refine sends parentSourceRef (NEVER parentAssetRelPath!)
    h.promptInput.value = "换成碳纤维尾翼";
    await h.controller.handleGenerateSubmit();
    expect(h.startLocal3d).toHaveBeenCalledWith(expect.objectContaining({
      parentSourceRef: sourceRef,
      editInstruction: "换成碳纤维尾翼",
    }));
    expect(h.startLocal3d.mock.calls[0]![0]).not.toHaveProperty("parentAssetRelPath");

    // 3) Multi-round preview: Compare Original calls readLocal3dOriginal; overflow menu offers Compare Previous!
    h.emitProgress({
      projectId: "proj_local3d", sessionId: "sess_local3d_1",
      jobId: "99999999-9999-4999-8999-999999999999", candidateId: cand2Id,
      sequence: 4, stage: "preview_ready",
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.byId.get("btn-local3d-compare")!.classList.contains("hidden")).toBe(false);
    expect(h.byId.get("btn-local3d-compare")!.textContent).toBe("对比原版");
    expect(h.byId.get("btn-local3d-compare-prev")!.classList.contains("hidden")).toBe(false);

    h.byId.get("btn-local3d-compare")!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.readLocal3dOriginal).toHaveBeenCalledTimes(1);
    expect(h.byId.get("studio3d-local3d-badge")!.textContent).toBe("正在对比原版");
    expect(h.byId.get("btn-local3d-compare")!.textContent).toBe("返回当前版");
    // Exit original compare -> back to latest
    h.byId.get("btn-local3d-compare")!.click();
    expect(h.byId.get("studio3d-local3d-badge")!.textContent).toBe("未保存");
    // Compare previous from overflow menu -> back to latest
    h.byId.get("btn-local3d-compare-prev")!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.byId.get("studio3d-local3d-badge")!.textContent).toBe("正在对比上一版");
    h.byId.get("btn-local3d-compare")!.click();
    expect(h.byId.get("studio3d-local3d-badge")!.textContent).toBe("未保存");

    // 4) legacy params_only model: shows Adjust Params button, disables text submit, shows honest note
    h.localState.studio3dSelectedKey = "file:assets/models/huge_library.glb";
    h.localState.studio3dActiveModel = null;
    h.controller.handleWorkspaceModelSelected("assets/models/huge_library.glb", { title: "Huge Car", userInitiated: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.controller.isParamsOnlyRefine()).toBe(true);
    expect(h.byId.get("btn-local3d-edit-params")!.classList.contains("hidden")).toBe(false);
    expect(h.byId.get("studio3d-local3d-dock-note-text")!.textContent).toContain("超过文本编辑上限");
    expect(h.genBtn.disabled).toBe(true);

    // 5) Non-editable Voxa3D model referential guard: captures clean frame ONLY on explicit click of "按外观参考新建"!
    h.controller.exitEditMode();
    h.controller.handleWorkspaceModelSelected("assets/models/voxa_car.glb", { title: "Voxa Car", userInitiated: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.byId.get("studio3d-origin")!.textContent).toBe("由 Voxa3D 生成");
    h.promptInput.value = "把这辆车优化得更有赛车感";
    expect(h.controller.checkReferentialGuardBeforeSubmit()).toBe("blocked");
    expect(h.captureStageReferenceFrame).not.toHaveBeenCalled();
    expect(h.byId.get("btn-studio3d-ref-guard-visual-remake")!.classList.contains("hidden")).toBe(false);

    h.byId.get("btn-studio3d-ref-guard-visual-remake")!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.captureStageReferenceFrame).toHaveBeenCalledTimes(1);
    expect(h.captureStageReferenceFrame).toHaveBeenCalledWith("file:assets/models/voxa_car.glb");
    expect(h.startLocal3d).toHaveBeenLastCalledWith(expect.objectContaining({
      referenceImage: { dataUrl: "data:image/png;base64,iVBORw0KGgo=" },
    }));
  });

  it.each([false, true])("PR 4: shows only the monochrome bar on replace and reports undo accurately (sync pending %s)", async (syncPending) => {
    const candId = "55555555-5555-4555-8555-555555555555";
    const jobId = "66666666-6666-4666-8666-666666666666";
    const previewToken = "sp_0123456789abcdefABCDEF_-012345";
    const undoToken = "su_0123456789abcdefABCDEF_-012345";
    const h = createControllerHarness({
      startLocal3d: async () => ({ jobId, candidateId: candId, queued: false }),
      readLocal3d: async (req) => ({
        projectId: req.projectId, sessionId: req.sessionId, jobId, candidateId: req.candidateId,
        sequence: 5, stage: "preview_ready", category: "vehicle",
        expectedRevision: 3, expectedCasVersion: 7, modelCalls: 1, adoptable: true,
        stats: makeStats(),
        before: makeStats(),
        rootTarget: {
          assetRelPath: "assets/models/shiro_gt.glb",
          glbSha256: "a".repeat(64),
          sourceRev: "b".repeat(64),
          category: "vehicle",
          slotIds: ["shiro_gt"],
          canReplaceSlot: true,
          editKind: "script_refine",
        },
        modelDataLocality: "local", supportsInlineImages: true,
        ...(req.includeGlb ? { glbBase64: SAMPLE_GLB_BASE64 } : {}),
      }),
      prepareLocal3dSlotPreview: async (req) => ({
        projectId: req.projectId, sessionId: req.sessionId, candidateId: req.candidateId,
        slotId: req.slotId, targetRelPath: "assets/models/shiro_gt.glb",
        rootGlbSha256: "a".repeat(64),
        candidateGlbSha256: "f".repeat(64),
        sourceRev: "b".repeat(64),
        status: "compatible", compatible: true, issues: [],
        metrics: {
          beforeSize: [1.8, 1.2, 3.6], afterSize: [1.84, 1.22, 3.65],
          scaleRatio: [1.02, 1.02, 1.01], beforeGrounded: true, afterGrounded: true,
          beforeTriangles: 1600, afterTriangles: 1850, wheelNodesBefore: 4, wheelNodesAfter: 4,
          orientationChecked: true,
        },
        previewToken,
        expiresAtIso: "2099-01-01T00:00:00.000Z",
      }),
      adoptLocal3d: async (req) => ({
        committed: true, revision: 4, workspaceSyncPending: false,
        assetRelPath: "assets/models/shiro_gt.glb",
        adoptedRelPath: "assets/models/shiro_gt.glb",
        sha256: "f".repeat(64),
        disposition: req.disposition ?? "save_new",
        ...(req.slotId ? { replacedSlotId: req.slotId } : {}),
        ...(req.disposition === "replace_slot" ? { undoToken } : {}),
      }),
      undoLocal3dSlotReplace: async () => ({
        committed: true, revision: 5, workspaceSyncPending: syncPending,
        restoredSlotId: "shiro_gt", restoredRelPath: "assets/models/shiro_gt.glb",
        restoredSha256: "a".repeat(64),
      }),
    });

    h.controller.bindEvents();
    await Promise.resolve();
    h.promptInput.value = "GT race car";
    await h.controller.handleGenerateSubmit();
    h.emitProgress({ projectId: "proj_local3d", sessionId: "sess_local3d_1", jobId, candidateId: candId, sequence: 5, stage: "preview_ready" });
    await new Promise((r) => setTimeout(r, 0));
    h.controller.handleSceneLoaded(h.loadedModels[0]!);

    expect(h.prepareLocal3dSlotPreview).toHaveBeenCalledTimes(1);
    expect(h.adoptBtn.disabled).toBe(false);
    expect(h.adoptBtn.textContent).toBe("替换当前模型");
    expect(h.byId.get("btn-local3d-menu-save-new")!.classList.contains("hidden")).toBe(false);
    expect(h.byId.get("studio3d-local3d-stats")!.textContent).toContain("4 车轮");

    // Verify en-US preview & undo bar have 0 CJK
    setActiveWorkbenchLocale("en-US");
    h.controller.render();
    expect(h.adoptBtn.textContent).toBe("Replace Current Model");
    expect(CJK_RE.test(h.adoptBtn.textContent)).toBe(false);
    expect(CJK_RE.test(h.byId.get("studio3d-local3d-stats")!.textContent)).toBe(false);

    // Click primary CTA -> sends disposition: "replace_slot" with previewToken -> shows monochrome Undo bar
    h.refreshSnapshot.mockImplementation(async () => {
      h.projectState.snapshot.pointers.previewRev++;
      h.projectState.snapshot.pointers.casVersion++;
      return h.projectState.snapshot;
    });
    h.adoptBtn.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.adoptLocal3d).toHaveBeenCalledWith(expect.objectContaining({
      disposition: "replace_slot",
      slotId: "shiro_gt",
      previewToken,
    }));
    const undoBar = h.byId.get("studio3d-local3d-undo-bar")!;
    const undoBtn = h.byId.get("btn-local3d-undo-replace")!;
    expect(undoBar.classList.contains("hidden")).toBe(false);
    expect(undoBtn.textContent).toBe("Undo Replace");
    expect(h.showToast).not.toHaveBeenCalled();
    expect(h.mountPreviewRevision).toHaveBeenCalledWith({ projectSessionId: "sess_local3d_1", revision: 4 });
    expect(CJK_RE.test(h.byId.get("studio3d-local3d-undo-text")!.textContent)).toBe(false);

    // Click Undo Replace -> invokes undoLocal3dSlotReplace -> clears undo bar & refreshes shelf
    undoBtn.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.undoLocal3dSlotReplace).toHaveBeenCalledWith(expect.objectContaining({ undoToken }));
    expect(undoBar.classList.contains("hidden")).toBe(true);
    expect(h.projectState.workspaceSyncPending).toBe(syncPending);
    expect(h.mountPreviewRevision).toHaveBeenCalledTimes(syncPending ? 1 : 2);
    if (!syncPending) expect(h.mountPreviewRevision).toHaveBeenLastCalledWith({ projectSessionId: "sess_local3d_1", revision: 5 });
    expect(h.showToast).toHaveBeenCalledWith(
      expect.stringContaining(syncPending ? "Workspace sync pending" : "Undid replacement"), expect.any(Number),
    );
    expect(h.refreshWorkspaceMediaSection).toHaveBeenCalledTimes(syncPending ? 1 : 2);
  });
});
