import { MAX_MODEL3D_FILE_BYTES } from "@pressmake/protocol";
import { AdaptiveGlbViewer, GlbViewerBudgetError } from "../glb-viewer.js";
import { formatBytes } from "../state.js";
import type { WorkspaceFileEntry, WorkspaceMediaAssetPreview } from "../types.js";
import {
  buildEquip3dModelPrompt,
  extractMediaTaskProgressPct,
  formatStudio3dDisplayName,
  type PersistedMediaTask,
} from "../workshop-helpers.js";
import { getActiveWorkbenchLocale, tr, tt } from "../i18n/runtime-locale.js";
import {
  buildStudio3dShelfDisambiguators,
  formatPlain3dTaskLabel,
  isLargeGlbPreviewFile,
  isRawSourceModelPath,
  resolveStudio3dOriginLabel,
} from "./studio3d-models.js";
import type { Local3dShelfEntry } from "./local-3d.js";
import {
  mediaCacheKey,
  type AssetsWorkshopContext,
  type AssetsWorkshopLocalState,
  type Studio3dActiveModel,
} from "./types.js";

export const STUDIO3D_MEDIA_CACHE_MAX_BYTES = 24 * 1024 * 1024;
export const STUDIO3D_MEDIA_CACHE_MAX_ENTRIES = 12;

function revokeBlobUrlIfNeeded(url: string | null | undefined): void {
  if (
    typeof url === "string" &&
    url.startsWith("blob:") &&
    typeof URL !== "undefined" &&
    typeof URL.revokeObjectURL === "function"
  ) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore already-revoked object URLs.
    }
  }
}

export function estimateMediaPreviewBytes(payload: WorkspaceMediaAssetPreview): number {
  const stringBytes = typeof payload.dataUrl === "string" ? payload.dataUrl.length * 2 : 0;
  const rawBytes = typeof payload.bytes === "number" && Number.isFinite(payload.bytes) && payload.bytes > 0
    ? payload.bytes
    : 0;
  return 512 + Math.max(stringBytes, rawBytes);
}

export function getBoundedMediaPreviewCache(
  cache: Map<string, WorkspaceMediaAssetPreview>,
  key: string,
): WorkspaceMediaAssetPreview | undefined {
  const hit = cache.get(key);
  if (hit === undefined) return undefined;
  // Refresh LRU recency so actively inspected assets stay warm while old ones evict.
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

export function putBoundedMediaPreviewCache(
  cache: Map<string, WorkspaceMediaAssetPreview>,
  key: string,
  payload: WorkspaceMediaAssetPreview,
  limits?: { readonly maxBytes?: number; readonly maxEntries?: number },
): { readonly stored: boolean; readonly evictedKeys: readonly string[]; readonly totalBytes: number } {
  const maxBytes = limits?.maxBytes ?? STUDIO3D_MEDIA_CACHE_MAX_BYTES;
  const maxEntries = limits?.maxEntries ?? STUDIO3D_MEDIA_CACHE_MAX_ENTRIES;
  const entryBytes = estimateMediaPreviewBytes(payload);
  const evictedKeys: string[] = [];
  const release = (url: string | undefined): void => {
    if (url === payload.dataUrl) return;
    if ([...cache.values()].some((entry) => entry.dataUrl === url)) return;
    revokeBlobUrlIfNeeded(url);
  };

  const prev = cache.get(key);
  if (prev) {
    cache.delete(key);
    release(prev.dataUrl);
  }

  let totalBytes = 0;
  for (const item of cache.values()) {
    totalBytes += estimateMediaPreviewBytes(item);
  }

  if (entryBytes > maxBytes || maxEntries <= 0) {
    return { stored: false, evictedKeys, totalBytes };
  }

  cache.set(key, payload);
  totalBytes += entryBytes;

  for (const [oldestKey, oldestVal] of cache) {
    if (totalBytes <= maxBytes && cache.size <= maxEntries) break;
    if (oldestKey === key) break;
    cache.delete(oldestKey);
    totalBytes -= estimateMediaPreviewBytes(oldestVal);
    release(oldestVal.dataUrl);
    evictedKeys.push(oldestKey);
  }

  return { stored: true, evictedKeys, totalBytes };
}

export function clearBoundedMediaPreviewCache(cache: Map<string, WorkspaceMediaAssetPreview>): void {
  for (const url of new Set([...cache.values()].map((item) => item.dataUrl))) revokeBlobUrlIfNeeded(url);
  cache.clear();
}

export interface Studio3dStageCallbacks {
  insertInstructionIntoComposer(instruction: string, dedupeToken?: string | null): void;
  readProjectMediaTasks(projectId: string): PersistedMediaTask[];
  handleAi3d(resume: boolean, taskLabelOverride?: string): Promise<void>;
  onModelSceneLoaded?(model: Studio3dActiveModel): void;
  onModelSceneError?(model: Studio3dActiveModel, error: Error): void;
  onWorkspaceGlbSelected?(file: WorkspaceFileEntry, meta: { readonly title: string; readonly userInitiated: boolean }): void;
  onCloudPreviewSelected?(title: string, operationId: string): void;
  getLocal3dShelfEntry?(): Local3dShelfEntry | null;
  getLocal3dShelfEntries?(): Local3dShelfEntry[];
  hasUnsavedLocal3dPreview?(): boolean;
  adoptVoxaCandidate?(slotId: string, token: string): Promise<void>;
}

export function createStudio3dStageController(
  context: AssetsWorkshopContext,
  localState: AssetsWorkshopLocalState,
  callbacks: Studio3dStageCallbacks,
) {
  const previewCache = new Map<string, WorkspaceMediaAssetPreview>();
  const { dom, desktop, stage, shell, state } = context;
  const { project: projectState } = state;

  let inlineGlbViewer: AdaptiveGlbViewer | null = null;
  let inlineGlbResizeObserver: ResizeObserver | null = null;
  let loadGuardedPreview: (() => void | Promise<void>) | null = null;
  let inlineAutoSpin = false;
  let inlineWireframe = false;
  let viewportOrigin = "";
  let animatedLoadSeq: number | null = null;
  const animationButton = document.getElementById("btn-studio3d-animation") as HTMLButtonElement | null;

  function getAnimationViewer(): AdaptiveGlbViewer | null {
    if (!localState.studio3dActiveModel || animatedLoadSeq !== localState.studio3dLoadSeq) return null;
    return inlineGlbViewer?.getActiveRenderer() === "webgl" ? inlineGlbViewer : null;
  }

  function syncInlineAnimationButton(): void {
    if (!animationButton) return;
    const viewer = getAnimationViewer();
    const paused = viewer !== null && !viewer.isAnimationPlaying();
    const key = paused ? "studio3d.resumeAnimation" : "studio3d.pauseAnimation";
    animationButton.classList.toggle("hidden", !viewer);
    animationButton.disabled = !viewer;
    animationButton.setAttribute("aria-pressed", String(paused));
    animationButton.dataset.i18nTitle = key;
    animationButton.dataset.i18nAriaLabel = key;
    animationButton.title = tt(key);
    animationButton.setAttribute("aria-label", animationButton.title);
    animationButton.querySelector("[data-pause]")?.classList.toggle("hidden", paused);
    animationButton.querySelector("[data-play]")?.classList.toggle("hidden", !paused);
  }

  animationButton?.addEventListener("click", () => {
    const viewer = getAnimationViewer();
    if (!viewer) return;
    viewer.setAnimationPlaying(!viewer.isAnimationPlaying());
    syncInlineAnimationButton();
  });

  function syncInlineGlbCanvasClass(): void {
    const webglCanvas = inlineGlbViewer?.getWebGlCanvas();
    if (webglCanvas) {
      webglCanvas.classList.add("studio3d-inline-canvas");
    }
  }

  function initInlineViewer(): void {
    if (inlineGlbViewer) return;
    const inlineCanvas = document.getElementById("studio3d-inline-canvas") as HTMLCanvasElement | null;
    if (!inlineCanvas) return;
    const viewer = new AdaptiveGlbViewer(inlineCanvas, {
      onRendererChange: () => {
        if (viewer !== inlineGlbViewer) return;
        syncInlineGlbCanvasClass();
        syncInlineAnimationButton();
      },
      onSceneLoaded: (scene) => {
        const active = localState.studio3dActiveModel;
        if (viewer !== inlineGlbViewer || !active) return;
        syncInlineGlbCanvasClass();
        const telemetryEl = document.getElementById("studio3d-telemetry");
        const originEl = document.getElementById("studio3d-origin");
        const emptyEl = document.getElementById("studio3d-viewport-empty");
        emptyEl?.classList.add("hidden");
        hideLargeFileGuard();
        if (active.isUnsavedLocalPreview) {
          if (originEl && active.originLabel) {
            originEl.textContent = active.originLabel;
          }
          if (telemetryEl && active.metaFallback) {
            telemetryEl.textContent = active.metaFallback;
          }
        } else {
          const texPart = scene.textureCount > 0 ? tr("带贴图", "Textured") : tr(`${scene.materialCount} 材质`, `${scene.materialCount} mats`);
          const animPart = scene.animations.length > 0 ? tr(` · ${scene.animations.length} 动画`, ` · ${scene.animations.length} anims`) : "";
          const sizePart = active.bytes && Number.isFinite(active.bytes) && active.bytes > 0 ? ` · ${formatBytes(active.bytes)}` : "";
          const statsLine = tr(
            `${scene.totalTriangles.toLocaleString("zh-CN")} 面 · ${texPart}${animPart}${sizePart}`,
            `${scene.totalTriangles.toLocaleString(getActiveWorkbenchLocale())} tris · ${texPart}${animPart}${sizePart}`,
          );
          if (telemetryEl) {
            telemetryEl.textContent = statsLine;
          }
          if (originEl && active.originLabel) {
            originEl.textContent = active.originLabel;
          }
        }
        callbacks.onModelSceneLoaded?.(active);
        syncStudio3dViewportControls();
      },
      onError: (err) => {
        const active = localState.studio3dActiveModel;
        if (viewer !== inlineGlbViewer || !active) return;
        animatedLoadSeq = null;
        const telemetryEl = document.getElementById("studio3d-telemetry");
        const emptyEl = document.getElementById("studio3d-viewport-empty");
        const emptyTitle = document.getElementById("studio3d-empty-title");
        const emptySub = document.getElementById("studio3d-empty-sub");
        hideLargeFileGuard();
        const reason = err instanceof GlbViewerBudgetError
          ? tr("模型超出预览上限", "Model exceeds preview limit")
          : tr("暂时无法显示 3D 预览", "Unable to render 3D preview");
        if (telemetryEl) telemetryEl.textContent = reason;
        if (emptyTitle) emptyTitle.textContent = reason;
        emptyEl?.classList.add("has-model-message");
        if (emptySub) emptySub.textContent = err.message;
        emptyEl?.classList.remove("hidden");
        inlineCanvas.classList.add("hidden");
        inlineGlbViewer?.getWebGlCanvas()?.classList.add("hidden");
        callbacks.onModelSceneError?.(active, err);
        syncStudio3dViewportControls();
      },
    });
    inlineGlbViewer = viewer;
    inlineGlbViewer.setAutoSpin(inlineAutoSpin);
    inlineGlbViewer.setWireframe(inlineWireframe);
    const wrap = document.getElementById("studio3d-viewport-canvas-wrap");
    if (wrap && typeof ResizeObserver !== "undefined") {
      inlineGlbResizeObserver = new ResizeObserver(() => {
        inlineGlbViewer?.resize();
      });
      inlineGlbResizeObserver.observe(wrap);
    }
  }

  function setViewportOrigin(origin?: string): void {
    viewportOrigin = origin?.trim() || "";
    const originEl = document.getElementById("studio3d-origin");
    if (!originEl) return;
    originEl.textContent = viewportOrigin;
  }

  function showLargeFileGuard(bytes: number, displayTitle: string, isRaw: boolean): void {
    const guardEl = document.getElementById("studio3d-large-guard");
    const badgeEl = document.getElementById("studio3d-large-guard-badge");
    const titleEl = document.getElementById("studio3d-large-guard-title");
    const descEl = document.getElementById("studio3d-large-guard-desc");
    const emptyEl = document.getElementById("studio3d-viewport-empty");
    const inlineCanvas = document.getElementById("studio3d-inline-canvas");
    const loadButton = document.querySelector<HTMLButtonElement>("#btn-studio3d-force-load-large");
    const overLimit = bytes > MAX_MODEL3D_FILE_BYTES;
    if (overLimit) loadGuardedPreview = null;

    inlineCanvas?.classList.add("hidden");
    inlineGlbViewer?.getWebGlCanvas()?.classList.add("hidden");
    emptyEl?.classList.add("hidden");

    if (badgeEl) {
      badgeEl.textContent = `${formatBytes(bytes)} · ${isRaw ? tr("原始高模文件较大", "Large high-poly source file") : tr("模型文件较大", "Large model file")}`;
    }
    if (titleEl) titleEl.textContent = displayTitle;
    if (descEl) {
      descEl.textContent = overLimit
        ? tr("该模型超过 100 MB 的预览上限。可以先简化模型，再重新打开。", "This model exceeds the 100 MB preview limit. Simplify it before reopening.")
        : tr("该模型超过 20 MB，已跳过自动预览。需要时可手动加载。", "This model exceeds 20 MB, so auto-preview was skipped. Load manually when needed.");
    }
    loadButton?.classList.toggle("hidden", overLimit);
    guardEl?.classList.remove("hidden");
  }

  function hideLargeFileGuard(): void {
    loadGuardedPreview = null;
    document.getElementById("studio3d-large-guard")?.classList.add("hidden");
  }

  function resetInlineView(): void {
    inlineGlbViewer?.resetView();
  }

  function setInlineViewerPaused(paused: boolean): void {
    if (paused) {
      inlineGlbResizeObserver?.disconnect();
      inlineGlbResizeObserver = null;
      inlineGlbViewer?.dispose();
      inlineGlbViewer = null;
      animatedLoadSeq = null;
      syncInlineAnimationButton();
      document.getElementById("studio3d-inline-canvas")?.classList.add("hidden");
    } else if (!inlineGlbViewer) {
      initInlineViewer();
      const active = localState.studio3dActiveModel;
      if (active) renderInlineModel(active, localState.studio3dLoadSeq);
    }
  }

  function setInlineWireframe(wireframe: boolean): void {
    if (!inlineGlbViewer) return;
    inlineWireframe = wireframe;
    inlineGlbViewer.setWireframe(wireframe);
    syncStudio3dViewportControls();
  }

  function toggleInlineAutoSpin(): void {
    if (!inlineGlbViewer) return;
    inlineAutoSpin = !inlineGlbViewer.getAutoSpin();
    inlineGlbViewer.setAutoSpin(inlineAutoSpin);
    syncStudio3dViewportControls();
  }

  function syncStudio3dViewportControls(): void {
    const active = localState.studio3dActiveModel;
    const hasModel = Boolean(active && active.glbDataUrl);
    const hasHeadTarget = hasModel || Boolean(localState.studio3dLargeGuardFile);
    const viewportHead = document.getElementById("studio3d-viewport-head");
    const btnSolid = document.getElementById("btn-studio3d-solid") as HTMLButtonElement | null;
    const btnWire = document.getElementById("btn-studio3d-wire") as HTMLButtonElement | null;
    const btnReset = document.getElementById("btn-studio3d-reset") as HTMLButtonElement | null;
    const btnMore = document.getElementById("btn-studio3d-more") as HTMLButtonElement | null;
    const btnSpin = document.getElementById("btn-studio3d-spin") as HTMLButtonElement | null;
    const btnFullscreen = document.getElementById("btn-studio3d-fullscreen") as HTMLButtonElement | null;
    const btnEquip = document.getElementById("btn-studio3d-equip") as HTMLButtonElement | null;
    const btnReplace = document.getElementById("btn-studio3d-replace-local") as HTMLButtonElement | null;
    const infoPathEl = document.getElementById("studio3d-info-path");
    const snap = projectState.snapshot;
    const isWire = Boolean(inlineGlbViewer?.getWireframe());
    const isSpinning = Boolean(inlineGlbViewer?.getAutoSpin());
    const isRawActive = Boolean(active?.relPath && isRawSourceModelPath(active.relPath));
    const isUnsavedLocal = Boolean(active?.isUnsavedLocalPreview || active?.key === "mem:voxa");

    viewportHead?.classList.toggle("hidden", !hasHeadTarget);
    // Keep strictly ONE primary CTA per screen: soften dock submit ONLY when unsaved preview's Save CTA is visible.
    const localSaveActive = Boolean(callbacks.hasUnsavedLocal3dPreview?.() && isUnsavedLocal);
    dom.btnAi3dGenerate.classList.toggle("is-secondary-cta", localSaveActive);

    if (infoPathEl) {
      const displayPath = active?.relPath ?? localState.studio3dLargeGuardFile?.path ?? "";
      infoPathEl.textContent = displayPath;
      infoPathEl.classList.toggle("hidden", !displayPath);
    }

    if (btnSolid) {
      btnSolid.disabled = !hasModel;
      btnSolid.classList.toggle("active", hasModel && !isWire);
      btnSolid.setAttribute("aria-pressed", String(hasModel && !isWire));
    }
    if (btnWire) {
      btnWire.disabled = !hasModel;
      btnWire.classList.toggle("active", hasModel && isWire);
      btnWire.setAttribute("aria-pressed", String(hasModel && isWire));
    }
    if (btnReset) btnReset.disabled = !hasModel;
    syncInlineAnimationButton();
    if (btnMore) btnMore.disabled = !hasHeadTarget;
    if (btnSpin) {
      btnSpin.disabled = !hasModel;
      btnSpin.classList.toggle("active", hasModel && isSpinning);
      btnSpin.setAttribute("aria-pressed", String(hasModel && isSpinning));
      btnSpin.setAttribute("aria-checked", String(hasModel && isSpinning));
      const chk = btnSpin.querySelector<HTMLElement>(".studio3d-menu-check");
      if (chk) chk.textContent = hasModel && isSpinning ? "✓" : "";
    }
    if (btnFullscreen) btnFullscreen.disabled = !hasModel;
    if (btnEquip) {
      btnEquip.classList.toggle("hidden", isUnsavedLocal);
      btnEquip.disabled = !hasModel || !snap || isRawActive || isUnsavedLocal;
      btnEquip.textContent = tr("带入对话", "Send to Chat");
      btnEquip.title = isRawActive
        ? tr("未压缩源文件不直接进游戏，请选择优化后的游戏模型", "Uncompressed source files cannot go directly into the game. Select an optimized game model.")
        : active?.slotId
          ? tr(`将「${active.title}」带入对话`, `Send "${active.title}" to chat`)
          : tr("将此 3D 模型带入对话", "Send this 3D model to chat");
    }
    if (btnReplace) {
      const canShowReplace = Boolean(active?.slotId && !isRawActive && !isUnsavedLocal && desktop.pickLocalAssetFile);
      btnReplace.classList.toggle("hidden", !canShowReplace);
      btnReplace.textContent = tr("从文件替换…", "Replace from File…");
      btnReplace.disabled =
        !canShowReplace ||
        !snap ||
        (snap.pointers.previewRev === null &&
          (snap.project.skeletonId === "blank" || typeof desktop.ensureV1Bootstrapped !== "function")) ||
        snap.needsRepair ||
        shell.isAnyWriteRunning() ||
        Boolean(stage.getAbState()?.active) ||
        shell.isSyncPendingSnapshot(snap);
    }
  }

  function clearInlineStudio3dViewport(emptyTitle?: string, emptySub?: string): void {
    localState.studio3dLoadSeq++;
    const prevModel = localState.studio3dActiveModel;
    localState.studio3dActiveModel = null;
    localState.studio3dLargeGuardFile = null;
    inlineGlbViewer?.clear();
    revokeUnusedModelUrl(prevModel?.glbDataUrl, Boolean(prevModel?.isUnsavedLocalPreview));
    clearBoundedMediaPreviewCache(previewCache);
    hideLargeFileGuard();
    setViewportOrigin("");
    const inlineCanvas = document.getElementById("studio3d-inline-canvas");
    inlineCanvas?.classList.add("hidden");
    inlineGlbViewer?.getWebGlCanvas()?.classList.add("hidden");
    const titleEl = document.getElementById("studio3d-viewport-title");
    const telemetryEl = document.getElementById("studio3d-telemetry");
    const emptyEl = document.getElementById("studio3d-viewport-empty");
    const emptyTitleEl = document.getElementById("studio3d-empty-title");
    const emptySubEl = document.getElementById("studio3d-empty-sub");
    if (titleEl) titleEl.textContent = tr("3D 模型预览", "3D Model Preview");
    if (telemetryEl) telemetryEl.textContent = tr("点选左侧模型即可拖拽旋转查看", "Select a model on the left to orbit and inspect");
    if (emptyTitleEl) emptyTitleEl.textContent = emptyTitle ?? tr("3D 模型预览", "3D Model Preview");
    emptyEl?.classList.toggle("has-model-message", Boolean(emptyTitle || emptySub));
    if (emptySubEl) emptySubEl.textContent = emptySub ?? tr("在下方描述想生成的 3D 模型，或从左侧导入本地模型即可拖拽旋转查看", "Describe a 3D model below, or import a local model from the left to orbit and inspect");
    emptyEl?.classList.remove("hidden");
    syncStudio3dViewportControls();
  }

  function renderInlineModel(model: Studio3dActiveModel, loadSeq: number): void {
    if (!inlineGlbViewer) initInlineViewer();
    const viewer = inlineGlbViewer;
    if (!viewer) return;
    if (!viewer.isAnimationPlaying()) viewer.setAnimationPlaying(true);
    document.getElementById("studio3d-inline-canvas")?.classList.remove("hidden");
    const loadPromise = model.glbBytes
      ? viewer.loadGlbBytes(model.glbBytes)
      : viewer.loadGlbDataUrl(model.glbDataUrl);
    void loadPromise.then((scene) => {
      if (viewer !== inlineGlbViewer || loadSeq !== localState.studio3dLoadSeq || model !== localState.studio3dActiveModel) return;
      // Only the per-load result identifies which request supplied these clips.
      animatedLoadSeq = scene?.renderer === "webgl" && scene.animations.length > 0 ? loadSeq : null;
      syncInlineAnimationButton();
      syncInlineGlbCanvasClass();
      viewer.resize();
    });
  }

  function revokeUnusedModelUrl(url: string | undefined, isLocalOwned = false): void {
    if (isLocalOwned || !url?.startsWith("blob:") || localState.studio3dActiveModel?.glbDataUrl === url) return;
    if (![...previewCache.values()].some((payload) => payload.dataUrl === url)) revokeBlobUrlIfNeeded(url);
  }

  function loadModelIntoInlineViewport(model: Studio3dActiveModel, forceLargePreview = false): void {
    const loadSeq = ++localState.studio3dLoadSeq;
    const prevModel = localState.studio3dActiveModel;
    inlineGlbViewer?.clear();
    localState.studio3dSelectedKey = model.key;
    localState.studio3dActiveModel = null;
    localState.studio3dLargeGuardFile = null;
    if (model.key === "mem:ai3d" && model.operationId) {
      callbacks.onCloudPreviewSelected?.(model.title, model.operationId);
    }
    if (prevModel?.glbDataUrl !== model.glbDataUrl) {
      revokeUnusedModelUrl(prevModel?.glbDataUrl, Boolean(prevModel?.isUnsavedLocalPreview));
    }
    hideLargeFileGuard();
    const resolvedOrigin = model.originLabel ?? resolveStudio3dOriginLabel({
      relPath: model.relPath,
      isUnsavedLocalPreview: model.isUnsavedLocalPreview,
      cloudProviderLabel: model.key === "mem:ai3d" ? localState.ai3dLastPreview?.providerLabel : undefined,
      manifestSlots: projectState.snapshot?.assetsManifest?.slots,
    });
    const modelWithOrigin: Studio3dActiveModel = { ...model, originLabel: resolvedOrigin };
    setViewportOrigin(resolvedOrigin);
    const titleEl = document.getElementById("studio3d-viewport-title");
    const telemetryEl = document.getElementById("studio3d-telemetry");
    const emptyEl = document.getElementById("studio3d-viewport-empty");
    if (titleEl) titleEl.textContent = modelWithOrigin.title;
    emptyEl?.classList.add("has-model-message");
    if (!forceLargePreview && modelWithOrigin.bytes !== undefined && isLargeGlbPreviewFile(modelWithOrigin.bytes)) {
      loadGuardedPreview = () => loadModelIntoInlineViewport(modelWithOrigin, true);
      showLargeFileGuard(modelWithOrigin.bytes, modelWithOrigin.title, Boolean(modelWithOrigin.relPath && isRawSourceModelPath(modelWithOrigin.relPath)));
      renderStudio3dShelf();
      syncStudio3dViewportControls();
      return;
    }
    localState.studio3dActiveModel = modelWithOrigin;
    if (telemetryEl) telemetryEl.textContent = modelWithOrigin.metaFallback ?? tr("正在加载 3D 预览…", "Loading 3D preview…");
    emptyEl?.classList.add("hidden");
    renderStudio3dShelf();
    syncStudio3dViewportControls();
    renderInlineModel(modelWithOrigin, loadSeq);
  }

  async function selectWorkspaceGlbFile(
    file: WorkspaceFileEntry,
    options?: { forceLargePreview?: boolean; userInitiated?: boolean },
  ): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) return;
    const prevModel = localState.studio3dActiveModel;
    localState.studio3dActiveModel = null;
    inlineGlbViewer?.clear();
    revokeUnusedModelUrl(prevModel?.glbDataUrl, Boolean(prevModel?.isUnsavedLocalPreview));
    const key = `file:${file.path}`;
    localState.studio3dSelectedKey = key;

    const slotLabelByPath = new Map(
      (snap.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
    );
    const matchingModels = (snap.assetsManifest?.slots ?? []).filter(
      (s) => s.kind === "model3d" && s.adoptedPath.replace(/^\.?\//, "") === file.path.replace(/^\.?\//, ""),
    );
    const slotId = matchingModels.length === 1 ? matchingModels[0]!.slotId : undefined;
    const friendlyLabel = slotLabelByPath.get(file.path.replace(/^\.?\//, ""));
    const displayTitle = formatStudio3dDisplayName(file.path, friendlyLabel);
    const originLabel = resolveStudio3dOriginLabel({
      relPath: file.path,
      manifestSlots: snap.assetsManifest?.slots,
    });
    callbacks.onWorkspaceGlbSelected?.(file, {
      title: displayTitle,
      userInitiated: Boolean(options?.userInitiated),
    });

    const titleEl = document.getElementById("studio3d-viewport-title");
    const telemetryEl = document.getElementById("studio3d-telemetry");
    const emptyEl = document.getElementById("studio3d-viewport-empty");
    const emptyTitleEl = document.getElementById("studio3d-empty-title");
    const emptySubEl = document.getElementById("studio3d-empty-sub");
    if (titleEl) {
      titleEl.textContent = displayTitle;
      titleEl.title = file.path;
    }
    setViewportOrigin(originLabel);
    emptyEl?.classList.add("has-model-message");

    if (!options?.forceLargePreview && isLargeGlbPreviewFile(file.bytes)) {
      localState.studio3dLoadSeq++;
      localState.studio3dLargeGuardFile = file;
      if (telemetryEl) {
        telemetryEl.textContent = isRawSourceModelPath(file.path)
          ? tr(`${formatBytes(file.bytes)} · 未压缩源文件`, `${formatBytes(file.bytes)} · Uncompressed source`)
          : tr(`${formatBytes(file.bytes)} · 超过 20 MB`, `${formatBytes(file.bytes)} · Exceeds 20 MB`);
      }
      loadGuardedPreview = () => {
        if (shell.isCurrentWorkspaceRevision(snap)) {
          return selectWorkspaceGlbFile(file, { forceLargePreview: true, userInitiated: false });
        }
      };
      showLargeFileGuard(file.bytes, displayTitle, isRawSourceModelPath(file.path));
      renderStudio3dShelf();
      syncStudio3dViewportControls();
      return;
    }

    localState.studio3dLargeGuardFile = null;
    hideLargeFileGuard();
    renderStudio3dShelf();
    syncStudio3dViewportControls();
    if (telemetryEl) telemetryEl.textContent = tr("正在加载 3D 预览…", "Loading 3D preview…");

    const loadSeq = ++localState.studio3dLoadSeq;
    const cacheKey = mediaCacheKey(snap, file.path);
    const cached = getBoundedMediaPreviewCache(previewCache, cacheKey);
    const applyPayload = (payload: WorkspaceMediaAssetPreview) => {
      if (loadSeq !== localState.studio3dLoadSeq || !shell.isCurrentWorkspaceRevision(snap)) return;
      if (!payload.dataUrl) {
        if (titleEl) {
          titleEl.textContent = displayTitle;
          titleEl.title = file.path;
        }
        const statsParts = [
          payload.glb ? tr(`${payload.glb.triangleCount.toLocaleString("zh-CN")} 面`, `${payload.glb.triangleCount.toLocaleString(getActiveWorkbenchLocale())} tris`) : null,
          payload.glb ? tr(`${payload.glb.materialCount} 材质`, `${payload.glb.materialCount} mats`) : null,
          formatBytes(payload.bytes ?? file.bytes),
        ].filter(Boolean);
        if (telemetryEl) {
          telemetryEl.textContent = statsParts.length > 0
            ? tr(`${statsParts.join(" · ")} · 文件超过预览上限`, `${statsParts.join(" · ")} · Exceeds preview limit`)
            : tr("文件超过浏览器内实时预览上限", "File exceeds in-browser live preview limit");
        }
        if (emptyTitleEl) emptyTitleEl.textContent = tr(`${displayTitle}（体积超出实时预览上限）`, `${displayTitle} (Exceeds live preview limit)`);
        if (emptySubEl) {
          emptySubEl.textContent = statsParts.length > 0
            ? tr(`${statsParts.join(" · ")}，请使用优化后的游戏模型进行交互预览`, `${statsParts.join(" · ")}. Use an optimized game model for interactive preview.`)
            : tr(`${formatBytes(file.bytes)} · 请使用优化后的游戏模型进行交互预览`, `${formatBytes(file.bytes)} · Use an optimized game model for interactive preview.`);
        }
        emptyEl?.classList.remove("hidden");
        document.getElementById("studio3d-inline-canvas")?.classList.add("hidden");
        inlineGlbViewer?.getWebGlCanvas()?.classList.add("hidden");
        inlineGlbViewer?.clear();
        const previousUrl = localState.studio3dActiveModel?.glbDataUrl;
        localState.studio3dActiveModel = null;
        revokeUnusedModelUrl(previousUrl);
        syncStudio3dViewportControls();
        return;
      }
      const fallbackParts = [
        payload.glb ? tr(`${payload.glb.triangleCount.toLocaleString("zh-CN")} 面`, `${payload.glb.triangleCount.toLocaleString(getActiveWorkbenchLocale())} tris`) : null,
        payload.glb ? tr(`${payload.glb.materialCount} 材质`, `${payload.glb.materialCount} mats`) : null,
        formatBytes(payload.bytes ?? file.bytes),
      ].filter(Boolean);
      loadModelIntoInlineViewport({
        key,
        title: displayTitle,
        relPath: file.path,
        ...(slotId ? { slotId } : {}),
        glbDataUrl: payload.dataUrl,
        bytes: payload.bytes,
        // The authoritative source may have resolved before the larger GLB read.
        originLabel: viewportOrigin,
        metaFallback: fallbackParts.join(" · "),
      }, options?.forceLargePreview);
    };

    if (cached && (cached.dataUrl || !options?.forceLargePreview)) {
      applyPayload(cached);
      return;
    }

    if (emptyTitleEl) emptyTitleEl.textContent = tr(`正在加载 ${displayTitle}…`, `Loading ${displayTitle}…`);
    if (emptySubEl) emptySubEl.textContent = formatBytes(file.bytes);
    emptyEl?.classList.remove("hidden");

    try {
      const payload = await desktop.readWorkspaceMediaAsset({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        relPath: file.path,
        ...(options?.forceLargePreview ? { allowLargeGlb: true } : {}),
      });
      if (loadSeq !== localState.studio3dLoadSeq || !shell.isCurrentWorkspaceRevision(snap)) {
        revokeUnusedModelUrl(payload.dataUrl);
        return;
      }
      if (!isLargeGlbPreviewFile(payload.bytes) || !payload.dataUrl) {
        putBoundedMediaPreviewCache(previewCache, cacheKey, payload);
      }
      applyPayload(payload);
    } catch (err) {
      if (loadSeq !== localState.studio3dLoadSeq || !shell.isCurrentWorkspaceRevision(snap)) return;
      clearInlineStudio3dViewport(tr("加载 3D 模型失败", "Failed to load 3D model"), err instanceof Error ? err.message : String(err));
    }
  }

  async function forceLoadLargeGuardFile(): Promise<void> {
    await loadGuardedPreview?.();
  }

  function createStudio3dRowIcon(variant: "mesh" | "pending" | "ready"): HTMLSpanElement {
    const box = document.createElement("span");
    box.className = `studio3d-shelf-icon${variant === "pending" ? " is-pending" : ""}`;
    box.setAttribute("aria-hidden", "true");
    if (variant === "pending") {
      const spin = document.createElement("span");
      spin.className = "studio3d-inline-spinner";
      box.appendChild(spin);
      return box;
    }
    const ns = "http://www.w3.org/2000/svg";
    if (typeof document.createElementNS !== "function") return box;
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", "15");
    svg.setAttribute("height", "15");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.3");
    svg.setAttribute("stroke-linejoin", "round");
    const p1 = document.createElementNS(ns, "path");
    p1.setAttribute("d", "M8 1.8 13.5 5v6L8 14.2 2.5 11V5L8 1.8Z");
    const p2 = document.createElementNS(ns, "path");
    p2.setAttribute("d", "M8 8.2V14M8 8.2 13.4 5M8 8.2 2.6 5");
    svg.append(p1, p2);
    box.appendChild(svg);
    return box;
  }

  function createShelfSectionLabel(text: string): HTMLDivElement {
    const el = document.createElement("div");
    el.className = "studio3d-shelf-section-label";
    el.textContent = text;
    return el;
  }

  function createStudio3dShelfRow(params: {
    title: string;
    note?: string | undefined;
    tooltip: string;
    active: boolean;
    variant: "mesh" | "pending" | "ready";
    relPath?: string;
    progressPct?: number | null;
    onClick: () => void;
  }): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `studio3d-shelf-item${params.active ? " active" : ""}${params.variant === "pending" ? " is-generating" : ""}`;
    btn.title = params.tooltip;
    if (params.relPath) btn.dataset.relPath = params.relPath;

    const icon = createStudio3dRowIcon(params.variant);
    const name = document.createElement("span");
    name.className = "studio3d-shelf-name";
    name.textContent = params.title;
    btn.append(icon, name);

    if (params.note) {
      const note = document.createElement("span");
      note.className = "studio3d-shelf-note";
      note.textContent = params.note;
      btn.appendChild(note);
    }

    if (params.variant === "pending" && params.progressPct !== undefined) {
      const track = document.createElement("div");
      track.className = "studio3d-shelf-progress";
      const hasRealPct = params.progressPct !== null;
      const fill = document.createElement("div");
      fill.className = `studio3d-shelf-progress-fill${hasRealPct ? "" : " is-indeterminate"}`;
      if (hasRealPct) {
        fill.style.width = `${Math.max(4, Math.min(100, params.progressPct!))}%`;
      }
      track.appendChild(fill);
      btn.appendChild(track);
    }

    btn.addEventListener("click", params.onClick);
    return btn;
  }

  let derivingSession: string | undefined;
  let candidate: { id: string; session: string; token: string; model: Studio3dActiveModel } | undefined;

  async function showOriginals(list: HTMLElement, session: { projectId: string; projectSessionId: string }) {
    const request = desktop.privateVoxaMaster;
    if (!request) return;
    const current = () => projectState.snapshot?.projectSessionId === session.projectSessionId && !projectState.projectSwitching;
    const note = (text: string) => {
      const el = document.createElement("div");
      el.className = "studio3d-raw-backup-note";
      el.textContent = text;
      list.appendChild(el);
    };
    const button = (text: string, click: () => Promise<void>) => {
      const el = document.createElement("button");
      el.type = "button";
      el.className = "outline-btn studio3d-task-btn";
      el.textContent = text;
      el.addEventListener("click", () => {
        if (!current() || !list.isConnected || el.disabled) return;
        el.disabled = true;
        void click().catch(() => {
          if (current()) shell.showToast(tt("studio3d.master.actionFailed"));
        }).finally(() => { el.disabled = false; });
      });
      list.appendChild(el);
      return el;
    };
    const response = await request({ ...session, action: "list" }).catch(() => ({ status: "failed" as const }));
    if (!current() || !list.isConnected) return;
    if (response.status !== "listed" || !response.entries.length) {
      note(response.status === "failed" ? tt("studio3d.master.failed") : tt("studio3d.master.unavailable"));
      return;
    }
    note(tt("studio3d.master.privateNote"));
    for (const entry of response.entries) {
      note("Voxa3D · " + new Date(entry.createdAt).toLocaleString(getActiveWorkbenchLocale()));
      if (entry.status !== "saved") {
        note(entry.status === "quota" ? tt("studio3d.master.quota")
          : entry.status === "unverified" ? tt("studio3d.master.unverified") : tt("studio3d.master.writeFailed"));
      } else {
        const tier = document.createElement("select");
        tier.setAttribute("aria-label", tt("studio3d.master.quality"));
        tier.add(new Option(tt("studio3d.master.standard"), "standard"));
        tier.add(new Option(tt("studio3d.master.hero"), "hero"));
        list.appendChild(tier);
        const make = button(tt("studio3d.master.derive"), async () => {
          if (derivingSession === session.projectSessionId) return;
          derivingSession = session.projectSessionId;
          make.textContent = tt("studio3d.master.working");
          const quality = tier.value === "hero" ? "hero" : "standard";
          try {
            const result = await request({ ...session, action: "derive", id: entry.id, tier: quality });
            if (!current()) return;
            if (result.status !== "candidate") {
              shell.showToast(result.status === "corrupt" ? tt("studio3d.master.corrupt")
                : result.status === "over-budget" ? tt("studio3d.master.overBudget")
                : result.status === "unavailable" ? tt("studio3d.master.unavailable") : tt("studio3d.master.actionFailed"));
              return;
            }
            const title = tt("studio3d.master.preview", { quality: tt(`studio3d.master.${quality}`) });
            const model = {
              key: "mem:voxa", title, bytes: result.bytes, metaFallback: formatBytes(result.bytes),
              glbDataUrl: "data:model/gltf-binary;base64," + result.glbBase64, originLabel: title,
            };
            candidate = { id: entry.id, session: session.projectSessionId, token: result.token, model };
            loadModelIntoInlineViewport(model);
            shell.showToast(tt("studio3d.master.ready"));
          } finally {
            if (derivingSession === session.projectSessionId) derivingSession = undefined;
            make.textContent = tt("studio3d.master.derive");
          }
        });
        const preview = candidate;
        if (preview?.id === entry.id && preview.session === session.projectSessionId) {
          button(preview.model.title, async () => loadModelIntoInlineViewport(preview.model));
          const save = document.createElement("a");
          save.className = "quiet-btn";
          save.download = "game-model.glb";
          save.href = preview.model.glbDataUrl;
          save.textContent = tt("studio3d.master.download");
          list.appendChild(save);
          const slots = projectState.snapshot?.assetsManifest?.slots.filter(slot => slot.kind === "model3d") ?? [];
          if (slots.length && callbacks.adoptVoxaCandidate) {
            const target = document.createElement("select");
            target.setAttribute("aria-label", tt("studio3d.master.slot"));
            target.add(new Option(tt("studio3d.master.slot"), ""));
            for (const slot of slots) target.add(new Option(slot.label, slot.slotId));
            list.appendChild(target);
            const use = button(tt("studio3d.master.adopt"), async () => {
              if (target.value && candidate === preview) await callbacks.adoptVoxaCandidate?.(target.value, preview.token);
            });
            use.disabled = true;
            target.addEventListener("change", () => { use.disabled = !target.value; });
          }
        }
      }
      const remove = button(tt("studio3d.master.remove"), async () => {
        if (!window.confirm(tt("studio3d.master.confirm"))) return;
        const result = await request({ ...session, action: "delete", id: entry.id });
        if (!current()) return;
        if (result.status !== "deleted") return shell.showToast(tt("studio3d.master.actionFailed"));
        if (candidate?.id === entry.id) {
          candidate = undefined;
          if (localState.studio3dActiveModel?.key === "mem:voxa") clearInlineStudio3dViewport();
        }
        shell.showToast(tt("studio3d.master.deleted"));
        renderStudio3dShelf();
      });
      remove.className = "quiet-btn";
    }
  }

  function renderStudio3dShelf(): void {
    const list = document.getElementById("studio3d-shelf-list");
    const countEl = document.getElementById("studio3d-shelf-count");
    const newBtn = document.getElementById("btn-studio3d-new");
    if (!list) return;
    list.replaceChildren();
    const snap = projectState.snapshot;
    const glbFiles = localState.workspaceGlbFiles;
    const rawGlbFiles = localState.workspaceRawGlbFiles;
    const tasks = snap ? callbacks.readProjectMediaTasks(snap.project.projectId) : [];
    const seenTaskIds = new Set<string>();
    const activeTasks = tasks.filter((t) => {
      if (t.kind !== "model3d" || (t.status !== "pending" && t.status !== "ready")) return false;
      if (seenTaskIds.has(t.operationId)) return false;
      seenTaskIds.add(t.operationId);
      return true;
    });
    const pendingCloudTasks = activeTasks.filter((t) => t.status === "pending").slice(0, 3);
    const readyCloudTasks = activeTasks.filter((t) => t.status === "ready").slice(0, 3);

    const localEntries = callbacks.getLocal3dShelfEntries
      ? callbacks.getLocal3dShelfEntries()
      : (() => {
          const single = callbacks.getLocal3dShelfEntry?.();
          return single ? [single] : [];
        })();
    const inProgressLocal = localEntries.filter((e) => e.group === "in-progress");
    const unsavedLocal = localEntries.filter((e) => e.group === "unsaved");

    // Project model count strictly counts project models (excluding in-progress & unsaved items).
    if (countEl) countEl.textContent = glbFiles.length > 0 ? String(glbFiles.length) : "";
    newBtn?.classList.toggle("active", localState.studio3dSelectedKey === "__new__");

    const slotLabelByPath = new Map(
      (snap?.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
    );

    const hasInProgress = inProgressLocal.length > 0 || pendingCloudTasks.length > 0;
    const hasUnsaved = unsavedLocal.length > 0 || Boolean(localState.ai3dLastPreview) || readyCloudTasks.length > 0;

    // Group 1: In Progress
    if (hasInProgress) {
      list.appendChild(createShelfSectionLabel(tr("进行中", "In Progress")));
      for (const entry of inProgressLocal) {
        list.appendChild(
          createStudio3dShelfRow({
            title: entry.title,
            note: entry.subtitle,
            tooltip: entry.tooltip,
            active: entry.active,
            variant: "pending",
            onClick: entry.onClick,
          }),
        );
      }
      for (const task of pendingCloudTasks) {
        const pct = extractMediaTaskProgressPct(task.detail, task.progressPct);
        const cleanTitle = formatPlain3dTaskLabel(task.label) || tr("新 3D 模型", "New 3D Model");
        list.appendChild(
          createStudio3dShelfRow({
            title: cleanTitle,
            note: pct !== null ? `${pct}%` : tr("生成中", "Building"),
            tooltip: cleanTitle,
            active: false,
            variant: "pending",
            progressPct: pct,
            onClick: () => {
              if (localState.ai3dBusy) return;
              if (dom.ai3dOperationId) dom.ai3dOperationId.value = task.operationId;
              void callbacks.handleAi3d(true, task.label);
            },
          }),
        );
      }
    }

    // Group 2: Unsaved Previews & Ready Results
    if (hasUnsaved) {
      list.appendChild(createShelfSectionLabel(tr("未保存", "Unsaved")));
      for (const entry of unsavedLocal) {
        list.appendChild(
          createStudio3dShelfRow({
            title: entry.title,
            tooltip: entry.tooltip,
            active: entry.active,
            variant: "mesh",
            onClick: entry.onClick,
          }),
        );
      }
      if (localState.ai3dLastPreview) {
        const preview = localState.ai3dLastPreview;
        const displayName = preview.prompt.slice(0, 18) || tr("新 3D 模型", "New 3D Model");
        list.appendChild(
          createStudio3dShelfRow({
            title: displayName,
            tooltip: `${preview.title} (${formatBytes(preview.bytes)})`,
            active: localState.studio3dSelectedKey === "mem:ai3d",
            variant: "mesh",
            onClick: () => {
              loadModelIntoInlineViewport({
                key: "mem:ai3d",
                title: displayName,
                glbDataUrl: preview.glbDataUrl,
                bytes: preview.bytes,
                promptHint: preview.prompt,
                operationId: preview.operationId,
                originLabel: resolveStudio3dOriginLabel({ cloudProviderLabel: preview.providerLabel }),
                metaFallback: preview.meta,
              });
            },
          }),
        );
      }
      for (const task of readyCloudTasks) {
        const cleanTitle = formatPlain3dTaskLabel(task.label) || tr("新 3D 模型", "New 3D Model");
        list.appendChild(
          createStudio3dShelfRow({
            title: cleanTitle,
            note: tr("查看结果", "View Result"),
            tooltip: cleanTitle,
            active: false,
            variant: "ready",
            onClick: () => {
              if (localState.ai3dBusy) return;
              if (dom.ai3dOperationId) dom.ai3dOperationId.value = task.operationId;
              void callbacks.handleAi3d(true, task.label);
            },
          }),
        );
      }
    }

    // Group 3: Project Models (clean single-line rows; disambiguator ONLY on duplicate names)
    if ((hasInProgress || hasUnsaved) && glbFiles.length > 0) {
      list.appendChild(createShelfSectionLabel(tr("项目模型", "Project Models")));
    }
    const projectEntries = glbFiles.map((file) => {
      const friendlyLabel = slotLabelByPath.get(file.path.replace(/^\.?\//, ""));
      return {
        file,
        displayName: formatStudio3dDisplayName(file.path, friendlyLabel),
      };
    });
    const disambiguators = buildStudio3dShelfDisambiguators(
      projectEntries.map((e) => ({ path: e.file.path, displayName: e.displayName })),
    );
    for (const { file, displayName } of projectEntries) {
      const key = `file:${file.path}`;
      list.appendChild(
        createStudio3dShelfRow({
          title: displayName,
          note: disambiguators.get(file.path),
          tooltip: `${file.path} · ${formatBytes(file.bytes)}`,
          active: localState.studio3dSelectedKey === key,
          variant: "mesh",
          relPath: file.path,
          onClick: () => {
            void selectWorkspaceGlbFile(file, { userInitiated: true });
          },
        }),
      );
    }

    if (glbFiles.length === 0 && !hasInProgress && !hasUnsaved) {
      const empty = document.createElement("div");
      empty.className = "agent-muted studio3d-shelf-empty";
      empty.textContent = !snap
        ? tr("打开项目后查看 3D 模型", "Open a project to view 3D models")
        : rawGlbFiles.length > 0
          ? tr("仅有高模源文件，可展开下方备份查看", "Only high-poly source files found; expand backups below")
          : tr("暂无 3D 模型", "No 3D models yet");
      list.appendChild(empty);
    }

    if (candidate?.session !== snap?.projectSessionId) candidate = undefined;
    if (rawGlbFiles.length > 0 || (snap && desktop.privateVoxaMaster)) {
      const backupDetails = document.createElement("details");
      backupDetails.id = "studio3d-raw-backup-details";
      backupDetails.className = "studio3d-raw-backup-details";
      backupDetails.open = localState.studio3dRawBackupsExpanded;
      backupDetails.addEventListener("toggle", () => {
        if (backupDetails.isConnected) localState.studio3dRawBackupsExpanded = backupDetails.open;
      });

      const summary = document.createElement("summary");
      summary.className = "studio3d-raw-backup-summary";
      summary.textContent = tr(`高模源文件备份 (${rawGlbFiles.length})`, `High-Poly Source Backups (${rawGlbFiles.length})`);
      if (snap && desktop.privateVoxaMaster) {
        summary.textContent = tt("studio3d.master.originals");
        const originals = document.createElement("div");
        originals.className = "studio3d-raw-backup-list";
        const load = () => {
          if (backupDetails.open) void showOriginals(originals, {
            projectId: snap.project.projectId, projectSessionId: snap.projectSessionId,
          });
        };
        if (backupDetails.open) load();
        else backupDetails.addEventListener("toggle", load, { once: true });
        backupDetails.append(summary, originals);
      } else {
        backupDetails.appendChild(summary);
      }

      const note = document.createElement("div");
      note.className = "studio3d-raw-backup-note";
      note.textContent = tr("未压缩源文件，不直接进游戏", "Uncompressed source files — not used directly in game");
      if (rawGlbFiles.length) backupDetails.appendChild(note);

      const backupList = document.createElement("div");
      backupList.className = "studio3d-raw-backup-list";
      for (const file of rawGlbFiles) {
        const key = `file:${file.path}`;
        const displayName = formatStudio3dDisplayName(file.path);
        const card = createStudio3dShelfRow({
          title: displayName,
          note: formatBytes(file.bytes),
          tooltip: tr(`${file.path}（未压缩源文件）`, `${file.path} (uncompressed source)`),
          active: localState.studio3dSelectedKey === key,
          variant: "mesh",
          relPath: file.path,
          onClick: () => {
            void selectWorkspaceGlbFile(file, { userInitiated: true });
          },
        });
        card.classList.add("is-raw-backup");
        backupList.appendChild(card);
      }
      backupDetails.appendChild(backupList);
      list.appendChild(backupDetails);
    }
  }

  function populateComposerWith3dModel(params: {
    relPath?: string;
    label?: string;
    promptHint?: string;
    operationId?: string;
  }): void {
    const instruction = buildEquip3dModelPrompt(params);
    callbacks.insertInstructionIntoComposer(instruction, params.relPath);
    const targetName = params.relPath?.split("/").pop() ?? params.label ?? tr("3D 模型", "3D Model");
    shell.showToast(
      tr(`已将「${targetName}」添加到对话栏，点击发送即可接入游戏`, `Added "${targetName}" to chat input — click Send to wire into the game`),
      3200,
    );
  }

  async function handleEquipSelected3dModel(): Promise<void> {
    const active = localState.studio3dActiveModel;
    if (!active || active.key === "mem:voxa") return;
    if (active.relPath) {
      populateComposerWith3dModel({ relPath: active.relPath, label: active.title });
      return;
    }
    populateComposerWith3dModel({
      ...(active.promptHint ? { promptHint: active.promptHint } : {}),
      ...(active.operationId ? { operationId: active.operationId } : {}),
      label: active.title,
    });
  }

  function captureCleanReferenceFrame(viewedKey: string): string | null {
    const active = localState.studio3dActiveModel;
    if (!inlineGlbViewer || !active) return null;
    const key = active.relPath ? `file:${active.relPath}` : `cloud:${active.operationId}`;
    if (key !== viewedKey) return null;
    return inlineGlbViewer.captureCleanReferenceFrame();
  }

  return {
    captureCleanReferenceFrame,
    clearInlineStudio3dViewport,
    forceLoadLargeGuardFile,
    handleEquipSelected3dModel,
    loadModelIntoInlineViewport,
    renderStudio3dShelf,
    resetInlineView,
    selectWorkspaceGlbFile,
    setInlineViewerPaused,
    setInlineWireframe,
    setViewportOrigin,
    syncStudio3dViewportControls,
    toggleInlineAutoSpin,
  };
}
