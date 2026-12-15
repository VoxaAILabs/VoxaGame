import { resolveEffectiveImageModel } from "./ai-config.js";
import { makeTurnToken } from "./state.js";
import type {
  StudioProjectSnapshot,
  WorkbenchProduceUiSkinRequest,
  WorkbenchUiSkinBundleDescriptor,
  WorkbenchUiSkinProduceResult,
} from "./types.js";
import { formatSlotImageErrorZh, type AssetsWorkshopContext } from "./workshop/types.js";
import { tr } from "./i18n/runtime-locale.js";

export interface UiSkinWorkshopHooks {
  renderAssetsPanel(): void;
  refreshWorkspaceMediaSection(): Promise<void>;
  resetWorkspaceMedia(): void;
}

interface UiSkinPreviewState {
  readonly candidateId: string;
  readonly casVersion: number;
  readonly revision: number;
  readonly emblemPreviewDataUrl: string;
  readonly framePreviewDataUrl: string;
  readonly descriptor: WorkbenchUiSkinBundleDescriptor;
}

interface UiSkinAdoptedState {
  readonly candidateId: string;
  readonly adoptedVia: "creator-session" | "workspace-turn";
  readonly revision: number;
  readonly rollbackTargetRevision?: number;
  readonly descriptor: WorkbenchUiSkinBundleDescriptor;
}

interface UiSkinWorkshopState {
  projectSessionId: string | null;
  panelOpen: boolean;
  themePrompt: string;
  busyAction: "preview" | "adopt" | "discard" | "rollback" | null;
  error: string | null;
  preview: UiSkinPreviewState | null;
  adopted: UiSkinAdoptedState | null;
}

/**
 * Quiet, optional Game UI Skin bottom utility row for the Images tab.
 * Reuses the global default image generation engine (zero duplicate model selector)
 * and keeps all copy in plain, human Apple Craft language.
 */
export function createUiSkinWorkshopController(
  context: AssetsWorkshopContext,
  hooks: UiSkinWorkshopHooks,
) {
  const { desktop, shell, state } = context;
  const stateLocal: UiSkinWorkshopState = {
    projectSessionId: null,
    panelOpen: false,
    themePrompt: "",
    busyAction: null,
    error: null,
    preview: null,
    adopted: null,
  };

  function syncSessionBoundary(snap: StudioProjectSnapshot | null): void {
    const nextSessionId = snap?.projectSessionId ?? null;
    if (stateLocal.projectSessionId !== nextSessionId) {
      stateLocal.projectSessionId = nextSessionId;
      stateLocal.preview = null;
      stateLocal.adopted = null;
      stateLocal.error = null;
      stateLocal.busyAction = null;
      stateLocal.panelOpen = false;
    }
  }

  function isSkinActionDisabled(snap: StudioProjectSnapshot | null, actionsDisabled: boolean): boolean {
    if (!snap || snap.needsRepair || snap.busyByOtherProcess || shell.isSyncPendingSnapshot(snap)) return true;
    if (Boolean(context.stage.getAbState()?.active) || shell.isAnyWriteRunning()) return true;
    if (stateLocal.busyAction !== null) return true;
    return actionsDisabled && snap.pointers.previewRev !== null;
  }

  function isCurrent(snap: StudioProjectSnapshot): boolean {
    return (
      stateLocal.projectSessionId === snap.projectSessionId &&
      (!state || state.project.snapshot?.projectSessionId === snap.projectSessionId)
    );
  }

  function previewMatches(snap: StudioProjectSnapshot, preview: UiSkinPreviewState): boolean {
    return preview.casVersion === snap.pointers.casVersion && preview.revision === (snap.pointers.previewRev ?? 0);
  }

  async function runPreview(snap: StudioProjectSnapshot): Promise<void> {
    if (!isCurrent(snap) || stateLocal.busyAction) return;
    const caps = context.settings.getEffectiveMediaCapabilities();
    if (!caps.imageAvailable) {
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "image" });
      return;
    }
    const themePrompt =
      stateLocal.themePrompt.trim() ||
      tr(`${snap.project.name} 游戏界面主题皮肤`, `${snap.project.name} game UI theme skin`);
    // Reuse the global default image model directly (no duplicate model dropdown).
    const chosenModel = resolveEffectiveImageModel(caps, "");
    const providerId = chosenModel?.providerId;
    const modelId = chosenModel?.modelId;

    if (typeof desktop.produceUiSkin !== "function") {
      stateLocal.error = tr("当前版本暂不支持游戏界面皮肤预览", "Game UI skin preview is unavailable in this version");
      hooks.renderAssetsPanel();
      return;
    }

    stateLocal.busyAction = "preview";
    stateLocal.error = null;
    hooks.renderAssetsPanel();
    try {
      const req: WorkbenchProduceUiSkinRequest = {
        action: "preview",
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        themePrompt,
        ...(providerId ? { providerId } : {}),
        ...(modelId ? { modelId } : {}),
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken: makeTurnToken("ui-skin"),
      };
      const res: WorkbenchUiSkinProduceResult = await desktop.produceUiSkin(req);
      if (!isCurrent(snap)) return;
      if (!res.candidateId || !res.descriptor || !res.emblemPreviewDataUrl || !res.framePreviewDataUrl) {
        throw new Error(res.errorMessage ?? tr("皮肤预览返回不完整，请重试", "Incomplete skin preview response"));
      }
      const previous = stateLocal.preview;
      stateLocal.preview = {
        candidateId: res.candidateId,
        casVersion: snap.pointers.casVersion,
        revision: snap.pointers.previewRev ?? 0,
        emblemPreviewDataUrl: res.emblemPreviewDataUrl,
        framePreviewDataUrl: res.framePreviewDataUrl,
        descriptor: res.descriptor,
      };
      if (previous && previous.candidateId !== res.candidateId) {
        await desktop
          .produceUiSkin({
            action: "discard",
            projectId: snap.project.projectId,
            projectSessionId: snap.projectSessionId,
            previewCandidateId: previous.candidateId,
          })
          .catch(() => {});
        if (!isCurrent(snap)) return;
      }
      shell.showToast(
        tr(
          "皮肤预览已生成，满意后可点击「应用到项目」",
          "Skin preview ready — click Apply to Project when you're happy with it",
        ),
      );
    } catch (err) {
      if (isCurrent(snap)) stateLocal.error = formatSlotImageErrorZh(err instanceof Error ? err.message : String(err));
    } finally {
      finishAction(snap);
    }
  }

  async function runAdopt(snap: StudioProjectSnapshot): Promise<void> {
    const preview = stateLocal.preview;
    if (
      !isCurrent(snap) ||
      stateLocal.busyAction ||
      !preview ||
      !previewMatches(snap, preview) ||
      typeof desktop.produceUiSkin !== "function"
    ) {
      return;
    }
    stateLocal.busyAction = "adopt";
    stateLocal.error = null;
    hooks.renderAssetsPanel();
    try {
      const res = await desktop.produceUiSkin({
        action: "adopt",
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        previewCandidateId: preview.candidateId,
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken: makeTurnToken("ui-skin"),
      });
      if (!isCurrent(snap)) return;
      if (!res.adopted && !res.committed) {
        throw new Error(res.errorMessage ?? tr("应用游戏界面皮肤失败", "Failed to apply game UI skin"));
      }
      stateLocal.adopted = {
        candidateId: res.candidateId ?? preview.candidateId,
        adoptedVia: res.adoptedVia ?? "workspace-turn",
        revision: res.revision?.revision ?? res.keptRevision ?? (snap.pointers.previewRev ?? 0),
        ...(res.rollbackTargetRevision !== undefined ? { rollbackTargetRevision: res.rollbackTargetRevision } : {}),
        descriptor: res.descriptor ?? preview.descriptor,
      };
      stateLocal.preview = null;
      hooks.resetWorkspaceMedia();
      await context.projects.refreshSnapshot(snap.projectSessionId);
      if (!isCurrent(snap)) return;
      void hooks.refreshWorkspaceMediaSection();
      shell.showToast(tr("已应用游戏界面皮肤", "Applied game UI skin"));
    } catch (err) {
      if (isCurrent(snap)) stateLocal.error = formatSlotImageErrorZh(err instanceof Error ? err.message : String(err));
    } finally {
      finishAction(snap);
    }
  }

  async function runDiscard(snap: StudioProjectSnapshot): Promise<void> {
    const preview = stateLocal.preview;
    if (!isCurrent(snap) || stateLocal.busyAction || !preview || typeof desktop.produceUiSkin !== "function") return;
    stateLocal.busyAction = "discard";
    hooks.renderAssetsPanel();
    try {
      const result = await desktop.produceUiSkin({
        action: "discard",
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        previewCandidateId: preview.candidateId,
      });
      if (!isCurrent(snap)) return;
      if (!result.discarded) {
        throw new Error(result.errorMessage ?? tr("取消皮肤预览失败", "Failed to discard skin preview"));
      }
      stateLocal.preview = null;
      stateLocal.error = null;
    } catch (err) {
      if (isCurrent(snap)) stateLocal.error = formatSlotImageErrorZh(err instanceof Error ? err.message : String(err));
    } finally {
      finishAction(snap);
    }
  }

  async function runRollback(snap: StudioProjectSnapshot): Promise<void> {
    const adopted = stateLocal.adopted;
    if (
      !isCurrent(snap) ||
      stateLocal.busyAction ||
      !adopted ||
      adopted.revision !== (snap.pointers.previewRev ?? 0) ||
      typeof desktop.produceUiSkin !== "function"
    ) {
      return;
    }
    stateLocal.busyAction = "rollback";
    stateLocal.error = null;
    hooks.renderAssetsPanel();
    try {
      const res = await desktop.produceUiSkin({
        action: "rollback",
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        candidateId: adopted.candidateId,
        ...(adopted.rollbackTargetRevision ? { targetRevision: adopted.rollbackTargetRevision } : {}),
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken: makeTurnToken("ui-skin"),
      });
      if (!isCurrent(snap)) return;
      if (!res.rolledBack) {
        throw new Error(res.errorMessage ?? tr("撤销界面皮肤失败", "Failed to undo UI skin"));
      }
      stateLocal.adopted = null;
      hooks.resetWorkspaceMedia();
      await context.projects.refreshSnapshot(snap.projectSessionId);
      if (!isCurrent(snap)) return;
      void hooks.refreshWorkspaceMediaSection();
      shell.showToast(tr("已恢复之前的游戏界面", "Restored previous game UI"));
    } catch (err) {
      if (isCurrent(snap)) stateLocal.error = formatSlotImageErrorZh(err instanceof Error ? err.message : String(err));
    } finally {
      finishAction(snap);
    }
  }

  function finishAction(snap: StudioProjectSnapshot): void {
    if (!isCurrent(snap)) return;
    stateLocal.busyAction = null;
    hooks.renderAssetsPanel();
  }

  function buildDrawer(snap: StudioProjectSnapshot, disabled: boolean): HTMLElement {
    const drawer = document.createElement("div");
    drawer.className = "vg-drawer ui-skin-drawer";
    drawer.dataset.uiSkinDrawer = "true";

    const caps = context.settings.getEffectiveMediaCapabilities();

    const formRow = document.createElement("div");
    formRow.className = "vg-inline-form";

    const promptInput = document.createElement("input");
    promptInput.type = "text";
    promptInput.className = "vg-input";
    promptInput.id = "ui-skin-prompt-input";
    promptInput.dataset.uiSkinPrompt = "true";
    promptInput.value = stateLocal.themePrompt;
    promptInput.disabled = disabled;
    promptInput.setAttribute("aria-label", tr("描述想要的界面质感", "Describe the game UI material feel"));
    promptInput.placeholder = tr(
      "描述想要的界面质感（例如：古铜浮雕与宣纸暗纹、磨砂金属赛车仪表…）",
      "Describe the material feel (e.g. aged bronze & parchment, brushed carbon…)",
    );
    promptInput.addEventListener("input", () => {
      stateLocal.themePrompt = promptInput.value;
      if (stateLocal.error) stateLocal.error = null;
    });

    const generateBtn = document.createElement("button");
    generateBtn.type = "button";
    generateBtn.className = "vg-btn-subtle vg-btn-tall";
    generateBtn.dataset.uiSkinGenerateBtn = "true";
    generateBtn.disabled = disabled;
    generateBtn.textContent =
      stateLocal.busyAction === "preview"
        ? tr("正在生成预览…", "Generating preview…")
        : !caps.imageAvailable
          ? tr("连接生图模型", "Connect Image Model")
          : stateLocal.preview
            ? tr("重新生成预览", "Regenerate Preview")
            : tr("生成皮肤预览", "Generate Preview");
    generateBtn.addEventListener("click", () => {
      void runPreview(snap);
    });

    formRow.append(promptInput, generateBtn);
    drawer.appendChild(formRow);

    // Active preview card (only valid while CAS version matches)
    const activePreview =
      stateLocal.preview && previewMatches(snap, stateLocal.preview) ? stateLocal.preview : null;

    if (activePreview) {
      const desc = activePreview.descriptor;
      const previewCard = document.createElement("div");
      previewCard.className = "ui-skin-preview-card";
      previewCard.dataset.uiSkinPreviewCard = "true";
      previewCard.dataset.frameRenderMode = desc.frameRenderMode;

      const pairGrid = document.createElement("div");
      pairGrid.className = "ui-skin-pair-grid";

      const makeTile = (label: string, src: string, dimText: string, badgeText: string, badgeTone: "ok" | "warn") => {
        const tile = document.createElement("div");
        tile.className = "ui-skin-tile";
        const img = document.createElement("img");
        img.className = "ui-skin-thumb";
        img.src = src;
        img.alt = label;
        const caption = document.createElement("div");
        caption.className = "ui-skin-tile-title";
        caption.textContent = label;
        const badge = document.createElement("span");
        badge.className = `ui-skin-badge ui-skin-badge-${badgeTone}`;
        badge.textContent = badgeText;
        const meta = document.createElement("div");
        meta.className = "ui-skin-tile-dim";
        meta.textContent = dimText;
        tile.append(img, caption, badge, meta);
        return tile;
      };

      const emblemTile = makeTile(
        tr("界面徽章", "UI Emblem"),
        activePreview.emblemPreviewDataUrl,
        `${desc.emblem.width} × ${desc.emblem.height}`,
        tr("预览就绪", "Ready"),
        "ok",
      );

      const isStretchable = desc.frameRenderMode === "nine-slice";
      const frameTile = makeTile(
        tr("弹窗边框", "Panel Frame"),
        activePreview.framePreviewDataUrl,
        `${desc.frame.width} × ${desc.frame.height}`,
        isStretchable ? tr("适配多种尺寸", "Scales cleanly") : tr("装饰点缀模式", "Header accent"),
        isStretchable ? "ok" : "warn",
      );

      pairGrid.append(emblemTile, frameTile);
      previewCard.appendChild(pairGrid);

      if (!isStretchable) {
        const accentNote = document.createElement("div");
        accentNote.className = "ui-skin-fallback-note";
        accentNote.dataset.uiSkinOrnamentNotice = "true";
        accentNote.textContent = tr(
          "这套边框细节较丰富，应用后将作为标题装饰展示，同时保持按钮和文字清晰易点。",
          "This frame has intricate detail, so it will appear as a header accent while keeping buttons and text crisp and easy to read.",
        );
        previewCard.appendChild(accentNote);
      }

      const actionsBar = document.createElement("div");
      actionsBar.className = "ui-skin-actions";

      const adoptBtn = document.createElement("button");
      adoptBtn.type = "button";
      adoptBtn.className = "vg-btn-subtle";
      adoptBtn.dataset.uiSkinAdoptBtn = "true";
      adoptBtn.disabled = disabled || activePreview.revision === 0;
      adoptBtn.textContent =
        activePreview.revision === 0
          ? tr("请先保存一个可玩版本", "Save a playable version first")
          : stateLocal.busyAction === "adopt"
            ? tr("正在应用…", "Applying…")
            : tr("应用到项目", "Apply to Project");
      adoptBtn.addEventListener("click", () => {
        void runAdopt(snap);
      });

      const discardBtn = document.createElement("button");
      discardBtn.type = "button";
      discardBtn.className = "vg-btn-text";
      discardBtn.dataset.uiSkinDiscardBtn = "true";
      discardBtn.disabled = disabled;
      discardBtn.textContent =
        stateLocal.busyAction === "discard" ? tr("正在取消…", "Discarding…") : tr("放弃预览", "Discard");
      discardBtn.addEventListener("click", () => {
        void runDiscard(snap);
      });

      actionsBar.append(adoptBtn, discardBtn);
      previewCard.appendChild(actionsBar);
      drawer.appendChild(previewCard);
    }

    if (stateLocal.adopted && stateLocal.adopted.revision === (snap.pointers.previewRev ?? 0)) {
      const adoptedBanner = document.createElement("div");
      adoptedBanner.className = "ui-skin-adopted-banner";
      adoptedBanner.dataset.uiSkinAdoptedBanner = "true";
      const info = document.createElement("div");
      info.className = "ui-skin-adopted-text";
      info.textContent = tr("已将这套界面皮肤应用到当前游戏", "Game UI skin applied to this project");
      adoptedBanner.appendChild(info);

      if (
        stateLocal.adopted.adoptedVia === "creator-session" ||
        (stateLocal.adopted.rollbackTargetRevision ?? 0) > 0
      ) {
        const rbBtn = document.createElement("button");
        rbBtn.type = "button";
        rbBtn.className = "vg-btn-text";
        rbBtn.dataset.uiSkinRollbackBtn = "true";
        rbBtn.disabled = disabled;
        rbBtn.textContent =
          stateLocal.busyAction === "rollback" ? tr("正在撤销…", "Undoing…") : tr("撤销皮肤", "Undo Skin");
        rbBtn.addEventListener("click", () => {
          void runRollback(snap);
        });
        adoptedBanner.appendChild(rbBtn);
      }
      drawer.appendChild(adoptedBanner);
    }

    if (stateLocal.error) {
      const errEl = document.createElement("div");
      errEl.className = "ui-skin-error";
      errEl.setAttribute("role", "alert");
      errEl.textContent = stateLocal.error;
      drawer.appendChild(errEl);
    }

    return drawer;
  }

  /**
   * Renders Bottom Row 2 ("游戏界面皮肤 / Game UI Skin") inside the quiet utility stack.
   * Collapsed by default; expands smoothly on click or while a preview/adopted notice is active.
   */
  function renderSkinRow(
    container: HTMLElement,
    snap: StudioProjectSnapshot | null,
    actionsDisabled: boolean,
  ): void {
    syncSessionBoundary(snap);
    container.innerHTML = "";
    container.classList?.toggle("hidden", !snap);
    if (!snap) return;

    const disabled = isSkinActionDisabled(snap, actionsDisabled);
    const isOpen = stateLocal.panelOpen || Boolean(stateLocal.preview) || Boolean(stateLocal.adopted);

    const bar = document.createElement("div");
    bar.className = "vg-row-bar";
    bar.dataset.uiSkinSection = "true";

    const left = document.createElement("div");
    left.className = "vg-row-left";
    const title = document.createElement("span");
    title.className = "vg-row-title";
    title.textContent = tr("游戏界面皮肤", "Game UI Skin");
    const desc = document.createElement("span");
    desc.className = "vg-row-desc";
    desc.textContent = tr(
      "为游戏内按钮、徽章和弹窗定制统一材质（选配）",
      "Customize buttons, badges, and panels to match your game world (optional)",
    );
    left.append(title, desc);

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "vg-row-toggle";
    toggleBtn.id = "btn-toggle-ui-skin";
    toggleBtn.dataset.uiSkinToggleBtn = "true";
    toggleBtn.setAttribute("aria-expanded", String(isOpen));
    toggleBtn.disabled = disabled;

    const labelSpan = document.createElement("span");
    labelSpan.textContent = isOpen ? tr("收起", "Hide") : tr("展开", "Show");
    toggleBtn.appendChild(labelSpan);

    const chevHtml = `<svg class="vg-chevron${isOpen ? " open" : ""}" width="10" height="10" viewBox="3.5 5 9 6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 6.5L8 10l3.5-3.5"/></svg>`;
    if (typeof toggleBtn.insertAdjacentHTML === "function") {
      toggleBtn.insertAdjacentHTML("beforeend", chevHtml);
    }

    toggleBtn.addEventListener("click", () => {
      stateLocal.panelOpen = !stateLocal.panelOpen;
      hooks.renderAssetsPanel();
    });

    bar.append(left, toggleBtn);
    container.appendChild(bar);

    if (isOpen) {
      container.appendChild(buildDrawer(snap, disabled));
    }
  }

  return {
    renderSkinRow,
  };
}
