import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkbenchI18n } from "./i18n.js";
import { createWorkbenchState } from "./state.js";
import { createTurnController } from "./turns.js";
import { isFastTemplateBaselineSkeleton } from "./projects-workspace.js";
import { createAssetsWorkshop } from "./assets-workshop.js";
import { createSlotAdoptionController } from "./slot-adoption/slot-adoption-popover.js";
import { canMutateSlotAdoption } from "./slot-adoption/slot-adoption-model.js";
import { deriveVersionPillState } from "./version-history/index.js";
import type { StudioProjectSnapshot } from "./types.js";

function makeTemplateSnapshot(opts: {
  previewRev: number | null;
  casVersion?: number;
  skeletonId?: string;
  engineId?: string;
  projectSessionId?: string;
}): StudioProjectSnapshot {
  const rev = opts.previewRev;
  return {
    projectSessionId: opts.projectSessionId ?? "sess-tpl-1",
    project: {
      projectId: "proj-tpl-1",
      name: "Brasswind Skyport",
      engineId: opts.engineId ?? "three-3d",
      skeletonId: opts.skeletonId ?? "brasswind-skyport",
      createdAt: "2026-12-22T00:00:00.000Z",
    },
    workspaceDir: "/tmp/brasswind-skyport",
    pointers: {
      previewRev: rev,
      casVersion: opts.casVersion ?? (rev === null ? 0 : 1),
      workerEpoch: 1,
      updatedAt: "2026-12-22T00:00:00.000Z",
    },
    syncState: {
      projectId: "proj-tpl-1",
      previewRev: rev,
      casVersion: opts.casVersion ?? (rev === null ? 0 : 1),
      syncedCasVersion: opts.casVersion ?? (rev === null ? 0 : 1),
      pendingSyncSourceRev: null,
      activeAttemptId: null,
      activeOwnerPid: null,
      workerEpoch: 1,
      baselineSourceRev: "a".repeat(64),
      baselineSessionSnapshot: null,
    },
    bootstrapState: rev === null ? "uninitialized" : "ready",
    busyByOtherProcess: false,
    needsRepair: false,
    activeTurn: null,
    revisions:
      rev === null
        ? []
        : [
            {
              revision: rev,
              projectId: "proj-tpl-1",
              parentRevision: null,
              commandId: "studio-template-v1-init",
              sourceRev: "a".repeat(64),
              artifactDigestHex: "b".repeat(64),
              artifactDigestLabel: "digest-v1",
              evidenceId: "tpl-baseline-1",
              piActiveLeafId: null,
              summary: "Initial template baseline",
              needsFullShipCheck: true,
              createdAt: "2026-12-22T00:00:00.000Z",
            },
          ],
    config: null,
    constraints: null,
    assetsManifest: null,
    preview: null,
  } as unknown as StudioProjectSnapshot;
}

function makeFakeElement(tag = "div") {
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  return {
    tagName: tag.toUpperCase(),
    id: "",
    type: "",
    value: "",
    textContent: "",
    innerHTML: "",
    placeholder: "",
    title: "",
    disabled: false,
    hidden: false,
    style: {} as Record<string, string>,
    dataset: {} as Record<string, string>,
    children: [] as unknown[],
    classList: {
      add: (...names: string[]) => names.forEach((n) => classes.add(n)),
      remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
      toggle: (name: string, force?: boolean) => {
        const next = force !== undefined ? force : !classes.has(name);
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
      contains: (name: string) => classes.has(name),
    },
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    removeAttribute: (k: string) => attrs.delete(k),
    setSelectionRange: () => {},
    addEventListener: (ev: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
    removeEventListener: () => {},
    dispatchEvent: () => true,
    replaceChildren: () => {},
    append: (...nodes: unknown[]) => {
      for (const n of nodes) listeners.size >= 0 && n;
    },
    appendChild: (node: unknown) => node,
    insertBefore: (node: unknown) => node,
    remove: () => {},
    contains: () => false,
    focus: () => {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 30, width: 100, height: 30 }),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

function createTurnHarness(opts: {
  initialSnap: StudioProjectSnapshot;
  ensureV1Impl?: (req: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
  submitAgentTurnImpl?: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
  submitPlanTurnImpl?: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
}) {
  const state = createWorkbenchState();
  state.project.snapshot = opts.initialSnap;
  const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
  const showToast = vi.fn();
  const addNote = vi.fn();
  const renderStream = vi.fn();
  const updateStatusChrome = vi.fn();

  let currentSnap = opts.initialSnap;
  const ensureV1Bootstrapped = vi.fn(async (req: Record<string, unknown>) => {
    if (opts.ensureV1Impl) return opts.ensureV1Impl(req);
    currentSnap = makeTemplateSnapshot({
      previewRev: 1,
      casVersion: 1,
      skeletonId: currentSnap.project.skeletonId,
      engineId: currentSnap.project.engineId,
      projectSessionId: currentSnap.projectSessionId,
    });
    state.project.snapshot = currentSnap;
    return {
      attemptId: "att-v1",
      committed: true,
      revision: currentSnap.revisions[0],
      needsFullShipCheck: true,
      keptRevision: 1,
    };
  });
  const submitAgentTurn = vi.fn(async (req: Record<string, unknown>) => {
    if (opts.submitAgentTurnImpl) return opts.submitAgentTurnImpl(req);
    const nextRev = (currentSnap.pointers.previewRev ?? 0) + 1;
    currentSnap = makeTemplateSnapshot({
      previewRev: nextRev,
      casVersion: currentSnap.pointers.casVersion + 1,
      skeletonId: currentSnap.project.skeletonId,
      engineId: currentSnap.project.engineId,
      projectSessionId: currentSnap.projectSessionId,
    });
    state.project.snapshot = currentSnap;
    return {
      attemptId: "att-ai",
      committed: true,
      revision: currentSnap.revisions[0],
      keptRevision: nextRev,
    };
  });
  const submitPlanTurn = vi.fn(async (req: Record<string, unknown>) => {
    if (opts.submitPlanTurnImpl) return opts.submitPlanTurnImpl(req);
    return { ok: true, finalText: "Plan ready." };
  });

  const dom = {
    composerInput: makeFakeElement("textarea"),
    composerAttachments: makeFakeElement(),
    composerAttachmentsRow: makeFakeElement(),
    composerQueueBar: makeFakeElement(),
    composerQueueCount: makeFakeElement(),
    composerQueueList: makeFakeElement(),
    composerModeLabel: makeFakeElement(),
    composerModeBtn: makeFakeElement(),
    composerModePopover: makeFakeElement(),
    composerEffortBadge: makeFakeElement(),
    composerEnhanceBtn: makeFakeElement(),
    composerEnhanceUndoBtn: makeFakeElement(),
    btnSend: makeFakeElement(),
    btnCancelTurn: makeFakeElement(),
    composerAttachBtn: makeFakeElement(),
    composerSelectionChip: makeFakeElement(),
    composerSelectionLabel: makeFakeElement(),
    ctxGaugeFill: makeFakeElement(),
    ctxGaugeText: makeFakeElement(),
  };

  const refreshSnapshot = vi.fn(async () => state.project.snapshot);

  const turns = createTurnController({
    dom: dom as never,
    desktop: {
      ensureV1Bootstrapped,
      submitAgentTurn,
      submitPlanTurn,
    } as never,
    stage: {
      getAbState: () => null,
      getCurrentPreview: () =>
        currentSnap.pointers.previewRev !== null
          ? {
              projectSessionId: currentSnap.projectSessionId,
              revision: currentSnap.pointers.previewRev,
              isPrebuiltSample: false,
              artifactDigestHex: "b".repeat(64),
            }
          : {
              projectSessionId: currentSnap.projectSessionId,
              revision: null,
              isPrebuiltSample: true,
              artifactDigestHex: "b".repeat(64),
            },
      getMountGeneration: () => 1,
    } as never,
    state,
    shell: {
      showToast,
      updateStatusChrome,
      setActiveTab: vi.fn(),
      isAnyWriteRunning: () => state.turn.isBootstrapping || state.turn.isMutatingTurn,
      isSyncPendingSnapshot: (s) =>
        Boolean(s && (s.syncState.pendingSyncSourceRev || s.syncState.syncedCasVersion < s.pointers.casVersion)),
      isCurrentWorkspaceRevision: (s) =>
        state.project.snapshot?.projectSessionId === s.projectSessionId &&
        state.project.snapshot.pointers.previewRev === s.pointers.previewRev &&
        state.project.snapshot.pointers.casVersion === s.pointers.casVersion,
      copyTextWithToast: vi.fn(),
      writeClipboardText: vi.fn(),
    },
    settings: {
      t: i18n.t,
      getLocale: () => i18n.getLocale(),
      isAiReady: () => true,
      openAiSettingsModal: vi.fn(),
    } as never,
    projects: {
      refreshSnapshot,
      openProjectByPath: vi.fn(),
      refreshManagedProjects: vi.fn(),
      refreshStorageUsage: vi.fn(),
    } as never,
    preview: {
      hasUsableStageBox: () => false,
      captureStageFreezeUrl: vi.fn(async () => null),
      mountPreviewRevision: vi.fn(async () => null),
      clearSelectionUi: vi.fn(),
      isAnnotatorOpen: () => false,
      isStageRecording: () => false,
      isPickModeActive: () => false,
    } as never,
    tuning: {
      renderTuningPanel: vi.fn(),
      syncDraftFromSnapshot: vi.fn(),
      getDirtyPatch: () => ({}),
    } as never,
    assets: {
      renderAssetsPanel: vi.fn(),
      invalidateImageCandidates: vi.fn(),
      refreshWorkspaceMediaSection: vi.fn(),
    } as never,
    revisions: {
      renderVersionPopover: vi.fn(),
      refreshCodeExplorer: vi.fn(),
      refreshDiffPanel: vi.fn(),
    } as never,
    skills: {
      closeSkillMentionPopover: vi.fn(),
      resolvePromptSkillMentions: (p: string) => p,
    } as never,
    stream: {
      addNote,
      renderStream,
      renderLiveStream: vi.fn(),
      expandLiveTimeline: vi.fn(),
      getCurrentAiErrorContext: () => ({ providerId: "openai", modelId: "gpt-4o" }),
      markResumed: () => false,
    } as never,
  });

  return {
    state,
    dom,
    turns,
    showToast,
    addNote,
    ensureV1Bootstrapped,
    submitAgentTurn,
    submitPlanTurn,
    refreshSnapshot,
  };
}

describe("Desktop official template instant v1 & zero send-blocking UX", () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;

  beforeEach(() => {
    (globalThis as unknown as { window: unknown }).window = {
      setInterval: (...args: Parameters<typeof setInterval>) => setInterval(...args),
      clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
      setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
      addEventListener: () => {},
      removeEventListener: () => {},
      innerWidth: 1280,
      innerHeight: 800,
    };
    (globalThis as unknown as { document: unknown }).document = {
      createElement: (tag: string) => makeFakeElement(tag),
      createElementNS: (_ns: string, tag: string) => makeFakeElement(tag),
      addEventListener: () => {},
      removeEventListener: () => {},
      getElementById: () => null,
      activeElement: null,
    };
  });

  afterEach(() => {
    if (prevWindow === undefined) {
      delete (globalThis as unknown as { window?: unknown }).window;
    } else {
      (globalThis as unknown as { window: unknown }).window = prevWindow;
    }
    if (prevDocument === undefined) {
      delete (globalThis as unknown as { document?: unknown }).document;
    } else {
      (globalThis as unknown as { document: unknown }).document = prevDocument;
    }
  });

  it("identifies eligible official web templates for template_fast and excludes blank, godot-4, and local pilots", () => {
    expect(isFastTemplateBaselineSkeleton("three-3d", "brasswind-skyport")).toBe(true);
    expect(isFastTemplateBaselineSkeleton("phaser-2d", "pixel-dash")).toBe(true);
    expect(isFastTemplateBaselineSkeleton("three-3d", "blank")).toBe(false);
    expect(isFastTemplateBaselineSkeleton("phaser-2d", "blank")).toBe(false);
    expect(isFastTemplateBaselineSkeleton("godot-4", "lantern-hopper")).toBe(false);
    expect(isFastTemplateBaselineSkeleton("three-3d", "clockwork-harbor-post")).toBe(false);
  });

  it("auto-ensures v1 on Point & Edit prompt send from a legacy previewRev === null template sample", async () => {
    const h = createTurnHarness({
      initialSnap: makeTemplateSnapshot({ previewRev: null, casVersion: 0 }),
    });

    const attached = h.turns.attachPointEditSample({
      croppedPngDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0WQAAAAASUVORK5CYII=",
      sample: {
        projectSessionId: "sess-tpl-1",
        revision: null,
        artifactDigestHex: "b".repeat(64),
        isPrebuiltSample: true,
        mountGeneration: 1,
        kind: "point",
        normX: 0.5,
        normY: 0.5,
        viewportWidth: 1280,
        viewportHeight: 720,
      },
    } as never);
    expect(attached.ok).toBe(true);

    h.dom.composerInput.value = "Make this airship glow gold";
    await h.turns.handleComposerSubmit();

    expect(h.ensureV1Bootstrapped).toHaveBeenCalledTimes(1);
    expect(h.submitAgentTurn).toHaveBeenCalledTimes(1);
    expect(h.submitAgentTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRevision: 1,
        expectedCasVersion: 1,
        userAttachments: expect.arrayContaining([
          expect.objectContaining({ mediaType: "image/png" }),
        ]),
      }),
    );
  });

  it("slot adoption controller auto-ensures v1 on legacy previewRev === null templates before importing local assets", async () => {
    const legacySnap = makeTemplateSnapshot({ previewRev: null, casVersion: 0 });
    const sealedSnap = makeTemplateSnapshot({ previewRev: 1, casVersion: 1 });
    (legacySnap as unknown as Record<string, unknown>).assetsManifest = {
      schemaVersion: 1,
      slots: [
        {
          slotId: "cover-art",
          label: "Cover Art",
          kind: "image",
          adoptedPath: "assets/cover.png",
          adoptedHash: "c".repeat(64),
        },
      ],
    };
    (sealedSnap as unknown as Record<string, unknown>).assetsManifest = legacySnap.assetsManifest;

    const state = createWorkbenchState();
    state.project.snapshot = legacySnap;
    const ensureTemplateV1ForAction = vi.fn(async () => {
      state.project.snapshot = sealedSnap;
      return { ok: true as const, snapshot: sealedSnap };
    });
    const pickLocalImage = vi.fn(async () => ({ canceled: true }));
    const i18n = createWorkbenchI18n({ initialLocale: "en-US", storage: null });
    const fakeEl = () => makeFakeElement() as unknown as HTMLElement;

    const controller = createSlotAdoptionController({
      appWindow: fakeEl(),
      stageFrameBox: fakeEl(),
      selectionChip: fakeEl(),
      btnSelAsset: fakeEl(),
      composerSelectionChip: fakeEl(),
      btnClearComposerSelection: fakeEl(),
      composerAttachmentsRow: fakeEl(),
      chatScroll: fakeEl(),
      desktop: {
        pickLocalImage,
        ensureV1Bootstrapped: vi.fn(),
      } as never,
      stage: {
        getAbState: () => null,
        getCurrentPreview: () => null,
      } as never,
      state,
      t: i18n.t,
      isAnyWriteRunning: () => false,
      isSyncPendingSnapshot: () => false,
      showToast: vi.fn(),
      updateStatusChrome: vi.fn(),
      refreshSnapshot: vi.fn(async () => state.project.snapshot),
      ensureTemplateV1ForAction,
      mountPreviewRevision: vi.fn(async () => null),
      onOpenAssetsWorkshop: vi.fn(),
      onAfterMutationSync: vi.fn(),
    });

    expect(
      canMutateSlotAdoption({
        snapshot: legacySnap,
        projectSwitching: false,
        isAnyWriteRunning: false,
        isAbCompareActive: false,
        isSyncPending: false,
        canAutoEnsureV1: true,
      }),
    ).toEqual({ ok: true });
    controller.dispose();
  });

  it("assets workshop auto-ensures v1 on a legacy previewRev === null template before adopting an inline generated image", async () => {
    const legacySnap = makeTemplateSnapshot({ previewRev: null, casVersion: 0 });
    const sealedSnap = makeTemplateSnapshot({ previewRev: 1, casVersion: 1 });
    const state = createWorkbenchState();
    state.project.snapshot = legacySnap;
    const ensureTemplateV1ForAction = vi.fn(async () => {
      state.project.snapshot = sealedSnap;
      return { ok: true as const, snapshot: sealedSnap };
    });
    const adoptInlineGeneratedImage = vi.fn(async () => ({
      attemptId: "att-adopt",
      committed: true,
      revision: { revision: 2 },
      keptRevision: 2,
    }));
    const fakeEl = () => makeFakeElement() as unknown as HTMLElement;
    const dom = new Proxy({} as Record<string, unknown>, {
      get: (target, prop: string) => {
        if (!(prop in target)) target[prop] = fakeEl();
        return target[prop];
      },
    });
    const workshop = createAssetsWorkshop({
      dom: dom as never,
      desktop: {
        ensureV1Bootstrapped: vi.fn(),
        adoptInlineGeneratedImage,
      } as never,
      stage: {
        getAbState: () => null,
        getCurrentPreview: () => null,
      } as never,
      state,
      shell: {
        showToast: vi.fn(),
        updateStatusChrome: vi.fn(),
        setActiveTab: vi.fn(),
        isAnyWriteRunning: () => state.turn.isBootstrapping || state.turn.isMutatingTurn,
        isSyncPendingSnapshot: () => false,
        isCurrentWorkspaceRevision: () => true,
        copyTextWithToast: vi.fn(),
        writeClipboardText: vi.fn(),
      },
      settings: {
        t: createWorkbenchI18n({ initialLocale: "en-US", storage: null }).t,
        getLocale: () => "en-US",
        isAiReady: () => true,
        getEffectiveMediaCapabilities: () => ({ imageAvailable: true, audioAvailable: false, model3dAvailable: false, speechAvailable: false }),
      } as never,
      projects: {
        ensureTemplateV1ForAction,
        refreshSnapshot: vi.fn(async () => state.project.snapshot),
      } as never,
      preview: {
        mountPreviewRevision: vi.fn(async () => null),
      } as never,
      tuning: {
        syncDraftFromSnapshot: vi.fn(),
      } as never,
      revisions: {
        renderVersionPopover: vi.fn(),
      } as never,
      stream: {
        renderStream: vi.fn(),
      } as never,
      turns: {
        drainPromptQueueIfIdle: vi.fn(),
        beginTurnTimeline: vi.fn(),
      } as never,
      uiMode: {
        isDeveloperMode: () => false,
        subscribe: () => () => {},
      } as never,
    });

    await workshop.handleAdoptInlineGeneratedImage("cover-art", {
      id: "gen-cover-1",
      filename: "cover.png",
      mediaType: "image/png",
      dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0WQAAAAASUVORK5CYII=",
      prompt: "Exciting cover art",
      source: "codex-inline",
    });

    expect(ensureTemplateV1ForAction).toHaveBeenCalledTimes(1);
    expect(adoptInlineGeneratedImage).toHaveBeenCalledTimes(1);
    expect(adoptInlineGeneratedImage).toHaveBeenCalledWith(
      expect.objectContaining({
        slotId: "cover-art",
        expectedRevision: 1,
        expectedCasVersion: 1,
      }),
    );
  });

  it("sends immediately on a fresh v1 official template without any v1-preparing toast", async () => {
    const h = createTurnHarness({
      initialSnap: makeTemplateSnapshot({ previewRev: 1, casVersion: 1 }),
    });

    await h.turns.runAiAgentTurn("帮我生成一个吸引人的封面。");

    expect(h.ensureV1Bootstrapped).not.toHaveBeenCalled();
    expect(h.submitAgentTurn).toHaveBeenCalledTimes(1);
    expect(h.submitAgentTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "帮我生成一个吸引人的封面。",
        expectedRevision: 1,
        expectedCasVersion: 1,
      }),
    );
    for (const [msg] of h.showToast.mock.calls) {
      expect(String(msg)).not.toMatch(/等待初始版本 v1|Wait for initial version v1/i);
    }
  });

  it("transparently ensures v1 inline and sends in the same click on a legacy previewRev === null template", async () => {
    const h = createTurnHarness({
      initialSnap: makeTemplateSnapshot({ previewRev: null, casVersion: 0 }),
    });

    await h.turns.runAiAgentTurn("帮我生成一个吸引人的封面。");

    expect(h.ensureV1Bootstrapped).toHaveBeenCalledTimes(1);
    expect(h.ensureV1Bootstrapped).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-tpl-1",
        projectSessionId: "sess-tpl-1",
        mode: "template_fast",
      }),
    );
    expect(h.submitAgentTurn).toHaveBeenCalledTimes(1);
    expect(h.submitAgentTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "帮我生成一个吸引人的封面。",
        expectedRevision: 1,
        expectedCasVersion: 1,
      }),
    );
    for (const [msg] of h.showToast.mock.calls) {
      expect(String(msg)).not.toMatch(/等待初始版本 v1|Wait for initial version v1/i);
    }
  });

  it("transparently ensures v1 inline before submitPlanTurn on a legacy previewRev === null template", async () => {
    const h = createTurnHarness({
      initialSnap: makeTemplateSnapshot({ previewRev: null, casVersion: 0 }),
    });

    const ok = await h.turns.runAiPlanTurn("Plan a new cover art direction.");
    expect(ok).toBe(true);
    expect(h.ensureV1Bootstrapped).toHaveBeenCalledTimes(1);
    expect(h.submitPlanTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRevision: 1,
        expectedCasVersion: 1,
      }),
    );
  });

  it("renders an actionable inline error and retry card if inline v1 preparation fails", async () => {
    const h = createTurnHarness({
      initialSnap: makeTemplateSnapshot({ previewRev: null, casVersion: 0 }),
      ensureV1Impl: async () => ({
        attemptId: "att-v1-fail",
        committed: false,
        errorMessage: "Disk full during build",
        keptRevision: null,
      }),
    });

    await h.turns.runAiAgentTurn("帮我生成一个吸引人的封面。");

    expect(h.submitAgentTurn).not.toHaveBeenCalled();
    expect(h.addNote).toHaveBeenCalledWith(
      "agent",
      expect.stringMatching(/未能准备初始版本 v1|Could not prepare initial version v1/),
      expect.objectContaining({
        subtext: expect.stringContaining("Disk full during build"),
        actionLabel: expect.any(String),
        onAction: expect.any(Function),
      }),
    );
    for (const [msg] of h.showToast.mock.calls) {
      expect(String(msg)).not.toMatch(/等待初始版本 v1|Wait for initial version v1/i);
    }
  });

  it("allows slot adoption on legacy previewRev === null non-blank templates when auto-ensure is supported and keeps blank projects blocked", () => {
    const legacyTemplate = makeTemplateSnapshot({ previewRev: null, skeletonId: "brasswind-skyport" });
    const blankProject = makeTemplateSnapshot({ previewRev: null, skeletonId: "blank" });

    expect(
      canMutateSlotAdoption({
        snapshot: legacyTemplate,
        projectSwitching: false,
        isAnyWriteRunning: false,
        isAbCompareActive: false,
        isSyncPending: false,
        canAutoEnsureV1: true,
      }),
    ).toEqual({ ok: true });

    expect(
      canMutateSlotAdoption({
        snapshot: blankProject,
        projectSwitching: false,
        isAnyWriteRunning: false,
        isAbCompareActive: false,
        isSyncPending: false,
        canAutoEnsureV1: true,
      }),
    ).toEqual({ ok: false, reason: "unavailable" });
  });

  it("shows calm neutral v1/Template pill when clean and amber Unsaved pill only when dirty", () => {
    const en = createWorkbenchI18n({ initialLocale: "en-US", storage: null });
    const zh = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });

    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: 1,
        latestRev: 1,
        hasDirty: false,
        isBlankPreV1: false,
        revisionCount: 1,
        syncPending: false,
        needsRepair: false,
        locale: "en-US",
        t: en.t,
      }),
    ).toMatchObject({ label: "v1", tone: "clean", showDot: false });

    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: 1,
        latestRev: 1,
        hasDirty: true,
        isBlankPreV1: false,
        revisionCount: 1,
        syncPending: false,
        needsRepair: false,
        locale: "en-US",
        t: en.t,
      }),
    ).toMatchObject({ label: "v1 · Unsaved", tone: "unsaved", showDot: true, dotClass: "status-dot amber" });

    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: null,
        hasDirty: false,
        isBlankPreV1: false,
        revisionCount: 0,
        syncPending: false,
        needsRepair: false,
        locale: "zh-CN",
        t: zh.t,
      }),
    ).toMatchObject({ label: "模板原版", tone: "clean", showDot: false });

    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: null,
        hasDirty: true,
        isBlankPreV1: false,
        revisionCount: 0,
        syncPending: false,
        needsRepair: false,
        locale: "zh-CN",
        t: zh.t,
      }),
    ).toMatchObject({ label: "模板 · 未保存", tone: "unsaved", showDot: true, dotClass: "status-dot amber" });
  });
});
