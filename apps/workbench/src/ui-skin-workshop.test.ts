import { afterEach, describe, expect, it, vi } from "vitest";
import { createUiSkinWorkshopController } from "./ui-skin-workshop.js";
import type {
  StudioProjectSnapshot,
  WorkbenchProduceUiSkinRequest,
  WorkbenchUiSkinBundleDescriptor,
  WorkbenchUiSkinProduceResult,
} from "./types.js";
import type { AssetsWorkshopContext } from "./workshop/types.js";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

class FakeElement {
  readonly tagName: string;
  readonly children: FakeElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly listeners = new Map<string, Array<() => void>>();
  className = "";
  id = "";
  textContent = "";
  innerHTML = "";
  value = "";
  type = "";
  placeholder = "";
  src = "";
  alt = "";
  disabled = false;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  append(...nodes: FakeElement[]): void {
    this.children.push(...nodes);
  }
  appendChild<T extends FakeElement>(child: T): T {
    this.children.push(child);
    return child;
  }
  setAttribute(k: string, v: string): void {
    this.attributes.set(k, v);
  }
  addEventListener(event: string, cb: () => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(cb);
    this.listeners.set(event, list);
  }
  click(): void {
    for (const cb of this.listeners.get("click") ?? []) cb();
  }
  triggerInput(nextValue: string): void {
    this.value = nextValue;
    for (const cb of this.listeners.get("input") ?? []) cb();
  }
  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      if (predicate(node)) out.push(node);
      for (const child of node.children) visit(child);
    };
    visit(this);
    return out;
  }
}

const originalDocument = globalThis.document;

afterEach(() => {
  (globalThis as { document?: unknown }).document = originalDocument;
});

function installFakeDocument(): void {
  (globalThis as { document?: unknown }).document = {
    createElement: (tag: string) => new FakeElement(tag),
  };
}

function makeSnapshot(revision = 1, casVersion = 1): StudioProjectSnapshot {
  return {
    projectSessionId: "sess-skin-1",
    project: {
      projectId: "proj-skin-1",
      name: "Ridge Duel",
      engineId: "three-3d",
      skeletonId: "blank",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    workspaceDir: "/tmp/ridge-duel",
    pointers: {
      previewRev: revision,
      casVersion,
      workerEpoch: 1,
    },
    syncState: { previewRev: revision, workspaceRev: revision, status: "clean" },
    bootstrapState: "ready",
    busyByOtherProcess: false,
    needsRepair: false,
    activeTurn: null,
    revisions: [],
    config: null,
    constraints: null,
    assetsManifest: { schemaVersion: 1, slots: [] },
    preview: null,
    costSummary: { totalCostUsd: 0, byCategory: {} },
  } as unknown as StudioProjectSnapshot;
}

function makeBundleDescriptor(frameRenderMode: "nine-slice" | "ornament-only"): WorkbenchUiSkinBundleDescriptor {
  return {
    schemaVersion: 1,
    kind: "pressmake.ui-skin.bundle",
    bundleId: "uiskin-cand-1",
    createdAt: new Date().toISOString(),
    descriptorPath: "assets/ui/ui-skin.descriptor.json",
    emblemSlotId: "ui-skin-emblem",
    frameSlotId: "ui-skin-frame",
    emblem: {
      schemaVersion: 1,
      role: "emblem",
      path: "assets/ui/skin-emblem.png",
      sha256: "a".repeat(64),
      width: 48,
      height: 48,
      dpr: 2,
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      contentPadding: { top: 0, right: 0, bottom: 0, left: 0 },
      edgeMode: "stretch",
      confidence: "ornament-only",
      alphaMode: "native-alpha",
    },
    frame: {
      schemaVersion: 1,
      role: "frame",
      path: "assets/ui/skin-frame.png",
      sha256: "b".repeat(64),
      width: 64,
      height: 64,
      dpr: 2,
      insets: { top: 12, right: 12, bottom: 12, left: 12 },
      contentPadding: { top: 10, right: 10, bottom: 10, left: 10 },
      edgeMode: "stretch",
      confidence: frameRenderMode === "nine-slice" ? "validated" : "ornament-only",
      alphaMode: "chroma-keyed",
    },
    frameRenderMode,
    fallbackContract: {
      preserveOfflineBaseFrame: frameRenderMode === "ornament-only",
      ornamentPlacement: frameRenderMode === "ornament-only" ? "header-crest" : "none",
      minTouchHitboxPx: 44,
      preserveLiveTextContrast: true,
      preserveFocusRings: true,
      reasons: frameRenderMode === "ornament-only" ? ["CENTER_ORNAMENT_DETECTED"] : [],
    },
    bundleSha256: "c".repeat(64),
  };
}

describe("ui-skin-workshop — Quiet Optional Game UI Skin Row Lifecycle", () => {
  it("renders collapsed row without duplicate model dropdown, uses global default image model, and drives preview -> accent notice -> adopt -> undo", async () => {
    installFakeDocument();

    let currentSnap = makeSnapshot(1, 1);
    let pendingPreview: Promise<WorkbenchUiSkinProduceResult> | undefined;
    const produceCalls: WorkbenchProduceUiSkinRequest[] = [];
    const produceUiSkin = vi.fn(async (req: WorkbenchProduceUiSkinRequest): Promise<WorkbenchUiSkinProduceResult> => {
      produceCalls.push(req);
      if (req.action === "preview") {
        if (pendingPreview) return pendingPreview;
        return {
          attemptId: "uiskin-cand-1",
          committed: false,
          keptRevision: 1,
          candidateId: "uiskin-cand-1",
          idempotencyKey: "k1",
          emblemPreviewDataUrl: TINY_PNG_DATA_URL,
          framePreviewDataUrl: TINY_PNG_DATA_URL,
          emblemAlphaMode: "native-alpha",
          frameAlphaMode: "chroma-keyed",
          descriptor: makeBundleDescriptor("ornament-only"),
        };
      }
      if (req.action === "adopt") {
        currentSnap = makeSnapshot(2, 2);
        return {
          attemptId: "adopt-1",
          committed: true,
          keptRevision: 2,
          adopted: true,
          adoptedVia: "workspace-turn",
          candidateId: "uiskin-cand-1",
          rollbackTargetRevision: 1,
          descriptor: makeBundleDescriptor("ornament-only"),
        };
      }
      if (req.action === "rollback") {
        currentSnap = makeSnapshot(1, 3);
        return {
          attemptId: "rb-1",
          committed: true,
          keptRevision: 1,
          rolledBack: true,
          restoredRevision: 1,
          restoredVia: "revision-rollback",
        };
      }
      return { attemptId: "disc-1", committed: false, keptRevision: 1, discarded: true };
    });

    const refreshSnapshot = vi.fn(async () => currentSnap);
    const refreshWorkspaceMediaSection = vi.fn(async () => {});
    const resetWorkspaceMedia = vi.fn();
    const showToast = vi.fn();

    let section = new FakeElement("section");

    const context = {
      desktop: { produceUiSkin },
      shell: {
        isSyncPendingSnapshot: () => false,
        isAnyWriteRunning: () => false,
        showToast,
      },
      stage: {
        getAbState: () => null,
      },
      settings: {
        getEffectiveMediaCapabilities: () => ({
          imageAvailable: true,
          availableModels: {
            image: [
              {
                providerId: "openai",
                providerName: "OpenAI",
                modelId: "gpt-image-2.6",
                displayName: "gpt-image-2.6",
                capability: "image",
                protocol: "openai-images",
              },
            ],
          },
          resolvedDefaults: {
            image: {
              providerId: "openai",
              providerName: "OpenAI",
              modelId: "gpt-image-2.6",
              displayName: "gpt-image-2.6",
              capability: "image",
              protocol: "openai-images",
            },
          },
          providers: [],
        }),
        isAiReady: () => true,
        openAiSettingsModal: vi.fn(),
      },
      projects: { refreshSnapshot },
      turns: { setComposerMode: vi.fn(), runAiAgentTurn: vi.fn() },
      stream: { addNote: vi.fn() },
    } as unknown as AssetsWorkshopContext;

    const render = () => {
      section = new FakeElement("section");
      ctrl.renderSkinRow(section as unknown as HTMLElement, currentSnap, false);
    };

    const ctrl = createUiSkinWorkshopController(context, {
      renderAssetsPanel: render,
      refreshWorkspaceMediaSection,
      resetWorkspaceMedia,
    });

    // 1. Collapsed by default, plain human copy, zero engineering jargon
    render();
    expect(section.findAll((el) => el.dataset.uiSkinDrawer === "true")).toHaveLength(0);
    const toggleBtn = section.findAll((el) => el.dataset.uiSkinToggleBtn === "true")[0];
    expect(toggleBtn).toBeDefined();
    const rowText = section.findAll(() => true).map((el) => el.textContent).join(" ");
    expect(rowText).toContain("游戏界面皮肤");
    expect(rowText).toContain("展开");
    expect(rowText).not.toMatch(/2 资产|9-Slice|ornament-only|九宫格|离线底框|热区/i);

    // 2. Click toggle -> drawer opens with 1-line prompt + Generate Preview button, ZERO duplicate <select>
    toggleBtn!.click();
    expect(section.findAll((el) => el.tagName === "SELECT")).toHaveLength(0);
    const promptInput = section.findAll((el) => el.dataset.uiSkinPrompt === "true")[0];
    expect(promptInput).toBeDefined();
    promptInput!.triggerInput("青铜水墨风");

    const genBtn = section.findAll((el) => el.dataset.uiSkinGenerateBtn === "true")[0];
    expect(genBtn).toBeDefined();
    expect(genBtn!.textContent).toBe("生成皮肤预览");
    genBtn!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(produceCalls[0]).toMatchObject({
      action: "preview",
      themePrompt: "青铜水墨风",
      providerId: "openai",
      modelId: "gpt-image-2.6",
    });

    // 3. Preview card renders with plain human notice (zero engineering jargon)
    const previewCard = section.findAll((el) => el.dataset.uiSkinPreviewCard === "true")[0];
    expect(previewCard).toBeDefined();
    expect(previewCard!.dataset.frameRenderMode).toBe("ornament-only");
    const ornamentNotice = section.findAll((el) => el.dataset.uiSkinOrnamentNotice === "true")[0];
    expect(ornamentNotice?.textContent).toContain("标题装饰");
    expect(ornamentNotice?.textContent).not.toMatch(/9-Slice|ornament-only|离线底框|热区/i);

    // 4. Click adopt -> transitions to adopted banner with undo button
    const adoptBtn = section.findAll((el) => el.dataset.uiSkinAdoptBtn === "true")[0];
    expect(adoptBtn).toBeDefined();
    adoptBtn!.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(produceCalls[1]).toMatchObject({
      action: "adopt",
      previewCandidateId: "uiskin-cand-1",
    });
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);

    const adoptedBanner = section.findAll((el) => el.dataset.uiSkinAdoptedBanner === "true")[0];
    expect(adoptedBanner).toBeDefined();
    const rollbackBtn = section.findAll((el) => el.dataset.uiSkinRollbackBtn === "true")[0];
    expect(rollbackBtn).toBeDefined();

    // 5. Click undo -> restores v1 cleanly
    rollbackBtn!.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(produceCalls[2]).toMatchObject({
      action: "rollback",
      candidateId: "uiskin-cand-1",
      targetRevision: 1,
    });
    expect(section.findAll((el) => el.dataset.uiSkinAdoptedBanner === "true")).toHaveLength(0);

    // 6. Session boundary discards stale in-flight preview results
    let finishOld!: (value: WorkbenchUiSkinProduceResult) => void;
    pendingPreview = new Promise((resolve) => { finishOld = resolve; });
    section.findAll((el) => el.dataset.uiSkinGenerateBtn === "true")[0]!.click();
    currentSnap = { ...makeSnapshot(1, 1), projectSessionId: "sess-skin-2" };
    render();
    section.findAll((el) => el.dataset.uiSkinToggleBtn === "true")[0]!.click();
    let finishNew!: (value: WorkbenchUiSkinProduceResult) => void;
    pendingPreview = new Promise((resolve) => { finishNew = resolve; });
    section.findAll((el) => el.dataset.uiSkinGenerateBtn === "true")[0]!.click();
    const previewResult = {
      attemptId: "late", committed: false, keptRevision: 1, candidateId: "late",
      emblemPreviewDataUrl: TINY_PNG_DATA_URL, framePreviewDataUrl: TINY_PNG_DATA_URL,
      descriptor: makeBundleDescriptor("nine-slice"),
    };
    finishOld(previewResult);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(section.findAll((el) => el.dataset.uiSkinPreviewCard === "true")).toHaveLength(0);
    expect(section.findAll((el) => el.dataset.uiSkinGenerateBtn === "true")[0]!.disabled).toBe(true);
    finishNew({ ...previewResult, candidateId: "current" });
    await vi.waitFor(() => expect(section.findAll((el) => el.dataset.uiSkinPreviewCard === "true")).toHaveLength(1));
  });
});
