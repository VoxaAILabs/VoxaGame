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
import { getActiveWorkbenchLocale, tr } from "../i18n/runtime-locale.js";
import {
  formatPlain3dTaskLabel,
  isLargeGlbPreviewFile,
  isRawSourceModelPath,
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
  onWorkspaceGlbSelected?(file: WorkspaceFileEntry): void;
  getLocal3dShelfEntry?(): Local3dShelfEntry | null;
  hasUnsavedLocal3dPreview?(): boolean;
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
    inlineGlbViewer = new AdaptiveGlbViewer(inlineCanvas, {
      onRendererChange: () => {
        syncInlineGlbCanvasClass();
      },
      onSceneLoaded: (scene) => {
        syncInlineGlbCanvasClass();
        const active = localState.studio3dActiveModel;
        const telemetryEl = document.getElementById("studio3d-telemetry");
        const emptyEl = document.getElementById("studio3d-viewport-empty");
        emptyEl?.classList.add("hidden");
        hideLargeFileGuard();
        if (active?.isUnsavedLocalPreview) {
          // Single source of truth: preview bar exclusively owns authoritative candidate stats & size.
          setViewportSizePill(undefined);
          if (telemetryEl && active.metaFallback) {
            telemetryEl.textContent = active.metaFallback;
          }
        } else {
          setViewportSizePill(active?.bytes);
          const texPart = scene.textureCount > 0 ? tr("带贴图", "Textured") : tr(`${scene.materialCount} 材质`, `${scene.materialCount} mats`);
          const animPart = scene.animations.length > 0 ? tr(` · ${scene.animations.length} 动画`, ` · ${scene.animations.length} anims`) : "";
          const statsLine = tr(
            `${scene.totalTriangles.toLocaleString("zh-CN")} 面 · ${texPart}${animPart}`,
            `${scene.totalTriangles.toLocaleString(getActiveWorkbenchLocale())} tris · ${texPart}${animPart}`,
          );
          if (telemetryEl) {
            telemetryEl.textContent = statsLine;
          }
        }
        if (active) callbacks.onModelSceneLoaded?.(active);
        syncStudio3dViewportControls();
      },
      onError: (err) => {
        const active = localState.studio3dActiveModel;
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
        if (emptySub) emptySub.textContent = err.message;
        emptyEl?.classList.remove("hidden");
        inlineCanvas.classList.add("hidden");
        inlineGlbViewer?.getWebGlCanvas()?.classList.add("hidden");
        if (active) callbacks.onModelSceneError?.(active, err);
        syncStudio3dViewportControls();
      },
    });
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

  function setViewportSizePill(bytes?: number): void {
    const pill = document.getElementById("studio3d-size-pill");
    if (!pill) return;
    if (bytes !== undefined && Number.isFinite(bytes) && bytes > 0) {
      pill.textContent = formatBytes(bytes);
      pill.classList.remove("hidden");
    } else {
      pill.textContent = "";
      pill.classList.add("hidden");
    }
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
    const btnSpin = document.getElementById("btn-studio3d-spin") as HTMLButtonElement | null;
    const btnFullscreen = document.getElementById("btn-studio3d-fullscreen") as HTMLButtonElement | null;
    const btnEquip = document.getElementById("btn-studio3d-equip") as HTMLButtonElement | null;
    const btnReplace = document.getElementById("btn-studio3d-replace-local") as HTMLButtonElement | null;
    const snap = projectState.snapshot;
    const isWire = Boolean(inlineGlbViewer?.getWireframe());
    const isSpinning = Boolean(inlineGlbViewer?.getAutoSpin());
    const isRawActive = Boolean(active?.relPath && isRawSourceModelPath(active.relPath));
    const isUnsavedLocal = Boolean(active?.isUnsavedLocalPreview);

    viewportHead?.classList.toggle("hidden", !hasHeadTarget);
    // Keep ONE pure-white primary CTA per screen: when top-right Use-in-Game or unsaved preview Save CTA is active, soften dock submit CTA.
    const equipActive = hasModel && Boolean(snap) && !isRawActive && !isUnsavedLocal;
    const localSaveActive = Boolean(callbacks.hasUnsavedLocal3dPreview?.() && isUnsavedLocal);
    dom.btnAi3dGenerate.classList.toggle("is-secondary-cta", equipActive || localSaveActive);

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
    if (btnSpin) {
      btnSpin.disabled = !hasModel;
      btnSpin.classList.toggle("active", hasModel && isSpinning);
      btnSpin.setAttribute("aria-pressed", String(hasModel && isSpinning));
    }
    if (btnFullscreen) btnFullscreen.disabled = !hasModel;
    if (btnEquip) {
      btnEquip.classList.toggle("hidden", isUnsavedLocal);
      btnEquip.disabled = !hasModel || !snap || isRawActive || isUnsavedLocal;
      btnEquip.textContent = tr("用到游戏里", "Use in Game");
      btnEquip.title = isRawActive
        ? tr("未压缩源文件不直接进游戏，请选择优化后的游戏模型", "Uncompressed source files cannot go directly into the game. Select an optimized game model.")
        : active?.slotId
          ? tr(`将「${active.title}」用到游戏里`, `Use "${active.title}" in the game`)
          : tr("将此 3D 模型带入对话并用到游戏里", "Send this 3D model to chat to use in the game");
    }
    if (btnReplace) {
      const canShowReplace = Boolean(active?.slotId && !isRawActive && !isUnsavedLocal && desktop.pickLocalAssetFile);
      btnReplace.classList.toggle("hidden", !canShowReplace);
      btnReplace.disabled =
        !canShowReplace ||
        !snap ||
        snap.pointers.previewRev === null ||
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
    setViewportSizePill(undefined);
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
    if (emptySubEl) emptySubEl.textContent = emptySub ?? tr("在下方描述想生成的 3D 模型，或从左侧导入本地模型即可拖拽旋转查看", "Describe a 3D model below, or import a local model from the left to orbit and inspect");
    emptyEl?.classList.remove("hidden");
    syncStudio3dViewportControls();
  }

  function renderInlineModel(model: Studio3dActiveModel, loadSeq: number): void {
    if (!inlineGlbViewer) initInlineViewer();
    const viewer = inlineGlbViewer;
    if (!viewer) return;
    document.getElementById("studio3d-inline-canvas")?.classList.remove("hidden");
    const loadPromise = model.glbBytes
      ? viewer.loadGlbBytes(model.glbBytes)
      : viewer.loadGlbDataUrl(model.glbDataUrl);
    void loadPromise.then(() => {
      if (viewer !== inlineGlbViewer || loadSeq !== localState.studio3dLoadSeq) return;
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
    if (prevModel?.glbDataUrl !== model.glbDataUrl) {
      revokeUnusedModelUrl(prevModel?.glbDataUrl, Boolean(prevModel?.isUnsavedLocalPreview));
    }
    hideLargeFileGuard();
    setViewportSizePill(model.isUnsavedLocalPreview ? undefined : model.bytes);
    const titleEl = document.getElementById("studio3d-viewport-title");
    const telemetryEl = document.getElementById("studio3d-telemetry");
    const emptyEl = document.getElementById("studio3d-viewport-empty");
    if (titleEl) titleEl.textContent = model.title;
    if (!forceLargePreview && model.bytes !== undefined && isLargeGlbPreviewFile(model.bytes)) {
      loadGuardedPreview = () => loadModelIntoInlineViewport(model, true);
      showLargeFileGuard(model.bytes, model.title, Boolean(model.relPath && isRawSourceModelPath(model.relPath)));
      renderStudio3dShelf();
      syncStudio3dViewportControls();
      return;
    }
    localState.studio3dActiveModel = model;
    if (telemetryEl) telemetryEl.textContent = model.metaFallback ?? tr("正在加载 3D 预览…", "Loading 3D preview…");
    emptyEl?.classList.add("hidden");
    renderStudio3dShelf();
    syncStudio3dViewportControls();
    renderInlineModel(model, loadSeq);
  }

  async function selectWorkspaceGlbFile(
    file: WorkspaceFileEntry,
    options?: { forceLargePreview?: boolean },
  ): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) return;
    const prevModel = localState.studio3dActiveModel;
    localState.studio3dActiveModel = null;
    inlineGlbViewer?.clear();
    revokeUnusedModelUrl(prevModel?.glbDataUrl, Boolean(prevModel?.isUnsavedLocalPreview));
    const key = `file:${file.path}`;
    localState.studio3dSelectedKey = key;
    callbacks.onWorkspaceGlbSelected?.(file);

    const slotLabelByPath = new Map(
      (snap.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
    );
    const matchingModels = (snap.assetsManifest?.slots ?? []).filter(
      (s) => s.kind === "model3d" && s.adoptedPath.replace(/^\.?\//, "") === file.path.replace(/^\.?\//, ""),
    );
    const slotId = matchingModels.length === 1 ? matchingModels[0]!.slotId : undefined;
    const friendlyLabel = slotLabelByPath.get(file.path.replace(/^\.?\//, ""));
    const displayTitle = formatStudio3dDisplayName(file.path, friendlyLabel);

    const titleEl = document.getElementById("studio3d-viewport-title");
    const telemetryEl = document.getElementById("studio3d-telemetry");
    const emptyEl = document.getElementById("studio3d-viewport-empty");
    const emptyTitleEl = document.getElementById("studio3d-empty-title");
    const emptySubEl = document.getElementById("studio3d-empty-sub");
    if (titleEl) {
      titleEl.textContent = displayTitle;
      titleEl.title = file.path;
    }
    setViewportSizePill(file.bytes);

    if (!options?.forceLargePreview && isLargeGlbPreviewFile(file.bytes)) {
      localState.studio3dLoadSeq++;
      localState.studio3dLargeGuardFile = file;
      if (telemetryEl) {
        telemetryEl.textContent = isRawSourceModelPath(file.path)
          ? tr("未压缩源文件 · 已跳过自动预览", "Uncompressed source file · Auto-preview skipped")
          : tr("模型体积超过 20 MB · 已跳过自动预览", "Model exceeds 20 MB · Auto-preview skipped");
      }
      loadGuardedPreview = () => {
        if (shell.isCurrentWorkspaceRevision(snap)) return selectWorkspaceGlbFile(file, { forceLargePreview: true });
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
        setViewportSizePill(payload.bytes ?? file.bytes);
        const statsParts = [
          payload.glb ? tr(`${payload.glb.triangleCount.toLocaleString("zh-CN")} 面`, `${payload.glb.triangleCount.toLocaleString(getActiveWorkbenchLocale())} tris`) : null,
          payload.glb ? tr(`${payload.glb.materialCount} 材质`, `${payload.glb.materialCount} mats`) : null,
        ].filter(Boolean);
        if (telemetryEl) {
          telemetryEl.textContent = statsParts.length > 0
            ? tr(`${statsParts.join(" · ")} · 文件超过预览上限`, `${statsParts.join(" · ")} · Exceeds preview limit`)
            : tr("文件超过浏览器内实时预览上限", "File exceeds in-browser live preview limit");
        }
        if (emptyTitleEl) emptyTitleEl.textContent = tr(`${displayTitle}（体积超出实时预览上限）`, `${displayTitle} (Exceeds live preview limit)`);
        if (emptySubEl) {
          emptySubEl.textContent = statsParts.length > 0
            ? tr(`${formatBytes(file.bytes)} · ${statsParts.join(" · ")}，请使用优化后的游戏模型进行交互预览`, `${formatBytes(file.bytes)} · ${statsParts.join(" · ")}. Use an optimized game model for interactive preview.`)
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
      ].filter(Boolean);
      loadModelIntoInlineViewport({
        key,
        title: displayTitle,
        relPath: file.path,
        ...(slotId ? { slotId } : {}),
        glbDataUrl: payload.dataUrl,
        bytes: payload.bytes,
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

  function createStudio3dThumbIcon(variant: "mesh" | "pending" | "ready"): HTMLSpanElement {
    const box = document.createElement("span");
    box.className = `studio3d-shelf-thumb${variant === "pending" ? " is-pending" : variant === "ready" ? " is-ready" : ""}`;
    box.setAttribute("aria-hidden", "true");
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", "22");
    svg.setAttribute("height", "22");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    if (variant === "pending") {
      const outer = document.createElementNS(ns, "circle");
      outer.setAttribute("cx", "12");
      outer.setAttribute("cy", "12");
      outer.setAttribute("r", "8.5");
      outer.setAttribute("stroke", "currentColor");
      outer.setAttribute("stroke-opacity", "0.22");
      outer.setAttribute("stroke-width", "1.8");
      const arc = document.createElementNS(ns, "path");
      arc.setAttribute("d", "M12 3.5a8.5 8.5 0 0 1 7.8 5.2");
      arc.setAttribute("stroke", "currentColor");
      arc.setAttribute("stroke-width", "1.8");
      arc.setAttribute("stroke-linecap", "round");
      const cube = document.createElementNS(ns, "path");
      cube.setAttribute("d", "M12 7.8l4 2.2v4.4l-4 2.2-4-2.2V10l4-2.2z");
      cube.setAttribute("stroke", "currentColor");
      cube.setAttribute("stroke-opacity", "0.72");
      cube.setAttribute("stroke-width", "1.3");
      cube.setAttribute("stroke-linejoin", "round");
      svg.append(outer, arc, cube);
    } else {
      const top = document.createElementNS(ns, "path");
      top.setAttribute("d", "M12 3.4L19.4 7.6 12 11.8 4.6 7.6 12 3.4z");
      top.setAttribute("fill", variant === "ready" ? "rgba(52,211,153,0.22)" : "currentColor");
      if (variant !== "ready") top.setAttribute("fill-opacity", "0.14");
      const left = document.createElementNS(ns, "path");
      left.setAttribute("d", "M4.6 7.6L12 11.8v8.6l-7.4-4.2V7.6z");
      left.setAttribute("fill", variant === "ready" ? "rgba(52,211,153,0.12)" : "currentColor");
      if (variant !== "ready") left.setAttribute("fill-opacity", "0.07");
      const right = document.createElementNS(ns, "path");
      right.setAttribute("d", "M19.4 7.6L12 11.8v8.6l7.4-4.2V7.6z");
      right.setAttribute("fill", "currentColor");
      right.setAttribute("fill-opacity", "0.03");
      const stroke = document.createElementNS(ns, "path");
      stroke.setAttribute("d", "M12 3.4L19.4 7.6v8.6L12 20.4l-7.4-4.2V7.6L12 3.4zM12 11.8v8.6M12 11.8L4.6 7.6M12 11.8l7.4-4.2");
      stroke.setAttribute("stroke", variant === "ready" ? "#34d399" : "currentColor");
      if (variant !== "ready") stroke.setAttribute("stroke-opacity", "0.86");
      stroke.setAttribute("stroke-width", "1.35");
      stroke.setAttribute("stroke-linejoin", "round");
      svg.append(top, left, right, stroke);
    }
    box.appendChild(svg);
    return box;
  }

  function createStudio3dShelfCard(params: {
    title: string;
    subtitle: string;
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

    const thumb = createStudio3dThumbIcon(params.variant);
    const metaWrap = document.createElement("div");
    metaWrap.className = "studio3d-shelf-meta";
    metaWrap.style.minWidth = "0";
    metaWrap.style.flex = "1";
    metaWrap.style.display = "flex";
    metaWrap.style.flexDirection = "column";
    metaWrap.style.gap = "3px";

    const name = document.createElement("span");
    name.className = "studio3d-shelf-name";
    name.style.overflow = "hidden";
    name.style.textOverflow = "ellipsis";
    name.style.whiteSpace = "nowrap";
    name.textContent = params.title;

    const sub = document.createElement("span");
    sub.className = "studio3d-shelf-sub agent-muted";
    sub.style.overflow = "hidden";
    sub.style.textOverflow = "ellipsis";
    sub.style.whiteSpace = "nowrap";
    sub.style.fontSize = "11.5px";
    sub.textContent = params.subtitle;

    metaWrap.append(name, sub);
    if (params.variant === "pending") {
      const track = document.createElement("div");
      track.className = "studio3d-shelf-progress";
      const hasRealPct = params.progressPct !== null && params.progressPct !== undefined;
      const fill = document.createElement("div");
      fill.className = `studio3d-shelf-progress-fill${hasRealPct ? "" : " is-indeterminate"}`;
      if (hasRealPct) {
        fill.style.width = `${Math.max(4, Math.min(100, params.progressPct!))}%`;
      }
      track.appendChild(fill);
      metaWrap.appendChild(track);
    }
    btn.append(thumb, metaWrap);
    btn.addEventListener("click", params.onClick);
    return btn;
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
    const activeTasks = tasks.filter(
      (t) => t.kind === "model3d" && (t.status === "pending" || t.status === "ready"),
    );
    const local3dEntry = callbacks.getLocal3dShelfEntry?.() ?? null;
    const totalCount =
      glbFiles.length +
      activeTasks.length +
      (localState.ai3dLastPreview ? 1 : 0) +
      (local3dEntry ? 1 : 0);
    if (countEl) countEl.textContent = totalCount > 0 ? String(totalCount) : "";
    newBtn?.classList.toggle("active", localState.studio3dSelectedKey === "__new__");

    const slotLabelByPath = new Map(
      (snap?.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
    );

    if (local3dEntry) {
      list.appendChild(
        createStudio3dShelfCard({
          title: local3dEntry.title,
          subtitle: local3dEntry.subtitle,
          tooltip: local3dEntry.tooltip,
          active: local3dEntry.active,
          variant: local3dEntry.variant,
          onClick: local3dEntry.onClick,
        }),
      );
    }

    if (localState.ai3dLastPreview) {
      const preview = localState.ai3dLastPreview;
      const displayName = preview.prompt.slice(0, 18) || tr("新 3D 模型", "New 3D Model");
      list.appendChild(
        createStudio3dShelfCard({
          title: displayName,
          subtitle: tr(`新生成 · ${formatBytes(preview.bytes)}`, `Generated · ${formatBytes(preview.bytes)}`),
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
              metaFallback: preview.meta,
            });
          },
        }),
      );
    }

    for (const file of glbFiles) {
      const key = `file:${file.path}`;
      const friendlyLabel = slotLabelByPath.get(file.path.replace(/^\.?\//, ""));
      const displayName = formatStudio3dDisplayName(file.path, friendlyLabel);
      list.appendChild(
        createStudio3dShelfCard({
          title: displayName,
          subtitle: formatBytes(file.bytes),
          tooltip: file.path,
          active: localState.studio3dSelectedKey === key,
          variant: "mesh",
          relPath: file.path,
          onClick: () => {
            void selectWorkspaceGlbFile(file);
          },
        }),
      );
    }

    for (const task of activeTasks.slice(0, 3)) {
      const pct = extractMediaTaskProgressPct(task.detail, task.progressPct);
      const isReady = task.status === "ready";
      const cleanTitle = formatPlain3dTaskLabel(task.label) || tr("新 3D 模型", "New 3D Model");
      const subtitle = isReady
        ? tr("已生成好 · 点击放入项目", "Ready · Click to add to project")
        : pct !== null
          ? tr(`生成中 ${pct}%`, `Generating ${pct}%`)
          : tr("正在生成…", "Generating…");
      list.appendChild(
        createStudio3dShelfCard({
          title: cleanTitle,
          subtitle,
          tooltip: cleanTitle,
          active: false,
          variant: isReady ? "ready" : "pending",
          progressPct: pct,
          onClick: () => {
            if (localState.ai3dBusy) return;
            if (dom.ai3dOperationId) dom.ai3dOperationId.value = task.operationId;
            void callbacks.handleAi3d(true, task.label);
          },
        }),
      );
    }

    if (totalCount === 0) {
      const empty = document.createElement("div");
      empty.className = "agent-muted studio3d-shelf-empty";
      empty.textContent = !snap
        ? tr("打开项目后查看 3D 模型", "Open a project to view 3D models")
        : rawGlbFiles.length > 0
          ? tr("仅有高模源文件，可展开下方备份查看", "Only high-poly source files found; expand backups below")
          : tr("暂无 3D 模型", "No 3D models yet");
      list.appendChild(empty);
    }

    if (rawGlbFiles.length > 0) {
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
      backupDetails.appendChild(summary);

      const note = document.createElement("div");
      note.className = "studio3d-raw-backup-note";
      note.textContent = tr("未压缩源文件，不直接进游戏", "Uncompressed source files — not used directly in game");
      backupDetails.appendChild(note);

      const backupList = document.createElement("div");
      backupList.className = "studio3d-raw-backup-list";
      for (const file of rawGlbFiles) {
        const key = `file:${file.path}`;
        const displayName = formatStudio3dDisplayName(file.path);
        const card = createStudio3dShelfCard({
          title: displayName,
          subtitle: tr(`${formatBytes(file.bytes)} · 源文件`, `${formatBytes(file.bytes)} · Source`),
          tooltip: tr(`${file.path}（未压缩源文件）`, `${file.path} (uncompressed source)`),
          active: localState.studio3dSelectedKey === key,
          variant: "mesh",
          relPath: file.path,
          onClick: () => {
            void selectWorkspaceGlbFile(file);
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
    if (!active) return;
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

  return {
    clearInlineStudio3dViewport,
    forceLoadLargeGuardFile,
    handleEquipSelected3dModel,
    loadModelIntoInlineViewport,
    renderStudio3dShelf,
    resetInlineView,
    selectWorkspaceGlbFile,
    setInlineViewerPaused,
    setInlineWireframe,
    syncStudio3dViewportControls,
    toggleInlineAutoSpin,
  };
}
