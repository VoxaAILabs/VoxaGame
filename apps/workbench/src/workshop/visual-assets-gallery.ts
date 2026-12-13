import type { MediaCapabilitiesStatus } from "@pressmake/protocol";
import { encodeMediaModelRef } from "../ai-config.js";
import { tr } from "../i18n/runtime-locale.js";
import { formatBytes } from "../state.js";
import type {
  StudioProjectSnapshot,
  WorkspaceFileEntry,
  WorkspaceMediaAssetPreview,
} from "../types.js";
import {
  isVisualSlotKind,
  mediaCacheKey,
  type AssetsWorkshopContext,
  type AssetsWorkshopLocalState,
  type SlotImageDraft,
} from "./types.js";

const CHEVRON_DOWN_SVG =
  '<svg class="vg-engine-chevron" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4.5 6.5L8 10l3.5-3.5"/></svg>';

const EMPTY_EMBLEM_SVG =
  '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.6"/><circle cx="8.5" cy="9.5" r="1.4"/><path d="M3.5 17.5l5-5 3.6 3.6 3.4-3.8 5 5.2"/></svg>';

const SPARKLE_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2l1.4 3.8L13.2 7.2 9.4 8.6 8 12.4 6.6 8.6 2.8 7.2l3.8-1.4L8 2z"/></svg>';

const TOOLS_SLIDERS_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/><circle cx="5.5" cy="4.5" r="1.4" fill="currentColor"/><circle cx="10.5" cy="8" r="1.4" fill="currentColor"/><circle cx="6.5" cy="11.5" r="1.4" fill="currentColor"/></svg>';

/**
 * Formats a compact, non-clipping provider short name for the top-right ghost trigger
 * (e.g. "Codex CLI" -> "Codex", "Google Gemini" -> "Gemini").
 */
export function formatCompactImageProviderLabel(providerName: string, displayName?: string): string {
  const raw = (providerName || displayName || "").trim();
  if (!raw) return tr("生图", "Image");
  if (/^codex\b/i.test(raw)) return "Codex";
  if (/google\s+gemini/i.test(raw)) return "Gemini";
  if (/^openai\b/i.test(raw)) return "OpenAI";
  return raw.replace(/\s+(?:CLI|API|Studio)$/i, "").trim() || raw;
}

/**
 * Renders the compact borderless ghost trigger inside #assets-img-cap-badge
 * (e.g. "生图 Codex ⌄" / "Image Codex ⌄") with full provider/model tooltip.
 */
export function renderImageEngineTrigger(
  badgeEl: HTMLButtonElement,
  caps: MediaCapabilitiesStatus,
): void {
  const resolvedImg = caps.resolvedDefaults.image;
  const labelSpan = document.createElement("span");
  labelSpan.className = "vg-engine-label";
  labelSpan.textContent = tr("生图", "Image");

  const nameSpan = document.createElement("span");
  nameSpan.className = "vg-engine-name";

  if (caps.imageAvailable && resolvedImg) {
    nameSpan.textContent = formatCompactImageProviderLabel(resolvedImg.providerName, resolvedImg.displayName);
    badgeEl.title = tr(
      `切换默认生图模型（当前：${resolvedImg.providerName} · ${resolvedImg.displayName}）`,
      `Switch default image model (Current: ${resolvedImg.providerName} · ${resolvedImg.displayName})`,
    );
    badgeEl.classList.add("saved");
    badgeEl.classList.remove("warn");
  } else {
    nameSpan.textContent = tr("未连接", "Connect");
    nameSpan.classList.add("is-unconfigured");
    badgeEl.title = tr("连接或配置默认生图模型", "Connect or configure default image model");
    badgeEl.classList.remove("saved");
    badgeEl.classList.add("warn");
  }

  badgeEl.replaceChildren(labelSpan, nameSpan);
  badgeEl.insertAdjacentHTML("beforeend", CHEVRON_DOWN_SVG);
}

export interface VisualAssetsGalleryHooks {
  renderAssetsPanel(): void;
  openAssetLightbox(title: string, meta: string, dataUrl: string): void;
  buildSpriteWorkshopDrawer(
    relPath: string,
    actionsDisabled: boolean,
    defaultW?: number,
    defaultH?: number,
  ): HTMLDivElement;
  handleImportAsset(slotId: string, kind?: "image" | "model3d"): Promise<void>;
  handleGenerateAssetForSlot(slotId: string, draft: SlotImageDraft, action: "preview" | "adopt"): Promise<void>;
  insertInstructionIntoComposer(instruction: string, dedupeToken?: string | null): void;
}

function triggerLocalImageUpload(
  context: AssetsWorkshopContext,
  hooks: VisualAssetsGalleryHooks,
): void {
  const { dom, shell } = context;
  if (dom.inpComposerFile) {
    dom.inpComposerFile.value = "";
    dom.inpComposerFile.click();
    if (!dom.composerInput.value.trim()) {
      dom.composerInput.value = tr(
        "请将这张本地图片保存到项目素材中并应用到当前游戏画面。",
        "Save this local image as a project visual asset and wire it into the game.",
      );
      dom.composerInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    shell.showToast(
      tr("选择图片后将自动附带到创作流，点击发送即可接入游戏", "Selected image will attach to chat — send to wire it into your game"),
      3200,
    );
    return;
  }
  hooks.insertInstructionIntoComposer(
    tr("请帮我接入一张本地图片到游戏画面中。", "Help me wire a local image into the game."),
  );
}

function triggerTitlePosterGeneration(context: AssetsWorkshopContext): void {
  const prompt = tr(
    "请调用图像生成工具为当前游戏的开始界面生成一张高辨识度主视觉海报（保存为 assets/title-backdrop.png，画面留出标题和开始按钮安全区，不要在图里直接画文字），将其以 poster 槽位登记到 src/assets.manifest.json（含真实宽高与 sha256），并在游戏开始界面中实际渲染展示，保留现有玩法和试玩检查通过。",
    "Use the image generation tool to create a distinctive key-art poster for this game's title screen (save as assets/title-backdrop.png, leave safe space for the title and start button, do not draw text inside the image), register it as a poster slot in src/assets.manifest.json (with real dimensions and sha256), render it on the title screen, and keep existing gameplay and playtest checks passing.",
  );
  if (!context.settings.getEffectiveMediaCapabilities().imageAvailable) {
    void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "image" });
    return;
  }
  if (!context.settings.isAiReady()) {
    void context.settings.openAiSettingsModal("agent");
    return;
  }
  context.turns.setComposerMode("execute");
  context.stream.addNote(
    "user",
    tr("为开始界面生成主视觉海报并接入标题画面", "Generate a title screen poster and wire it into the start screen"),
  );
  void context.turns.runAiAgentTurn(prompt);
}

function formatDimensions(w?: number, h?: number): string {
  return w && h ? `${w} × ${h}` : "";
}

function populateGalleryImage(
  thumbBtn: HTMLButtonElement,
  dimEl: HTMLSpanElement,
  snap: StudioProjectSnapshot,
  relPath: string,
  title: string,
  fallbackDimText: string,
  context: AssetsWorkshopContext,
  localState: AssetsWorkshopLocalState,
  hooks: VisualAssetsGalleryHooks,
): void {
  const renderImg = (preview: WorkspaceMediaAssetPreview) => {
    if (preview.kind !== "image" || !preview.dataUrl) return;
    thumbBtn.replaceChildren();
    const img = document.createElement("img");
    img.src = preview.dataUrl;
    img.alt = title;
    thumbBtn.appendChild(img);
    thumbBtn.title = tr("点击放大预览原图", "Click to inspect full image");
    const dimLabel = formatDimensions(preview.width, preview.height) || fallbackDimText;
    if (dimLabel) {
      dimEl.textContent = dimLabel;
    }
    thumbBtn.onclick = () => {
      hooks.openAssetLightbox(
        title,
        `${dimLabel ? `${dimLabel} · ` : ""}${formatBytes(preview.bytes)} · ${relPath}`,
        preview.dataUrl!,
      );
    };
  };

  const key = mediaCacheKey(snap, relPath);
  const cached = localState.mediaPreviewCache.get(key);
  if (cached) {
    renderImg(cached);
    return;
  }

  const placeholder = document.createElement("span");
  placeholder.className = "slot-swatch-placeholder";
  placeholder.innerHTML =
    '<svg width="22" height="22" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.6"/><circle cx="5.5" cy="6.5" r="1"/><path d="M2.5 11.2l3.1-3.1 2.2 2.2 2.5-2.7 3.2 3.6"/></svg>';
  thumbBtn.replaceChildren(placeholder);
  thumbBtn.title = tr("正在加载缩略图…", "Loading thumbnail…");

  const ext = relPath.toLowerCase();
  if (!/\.(png|jpg|jpeg|webp)$/.test(ext) || context.state.shell.activeTab !== "assets") {
    thumbBtn.title = relPath;
    return;
  }
  void context.desktop
    .readWorkspaceMediaAsset({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      relPath,
    })
    .then((payload) => {
      if (!context.shell.isCurrentWorkspaceRevision(snap) || !thumbBtn.isConnected) return;
      localState.mediaPreviewCache.set(key, payload);
      renderImg(payload);
    })
    .catch(() => {
      if (!thumbBtn.isConnected) return;
      thumbBtn.title = tr("暂无法预览该图片", "Image preview unavailable");
    });
}

function buildSlotRedrawDrawer(
  slot: NonNullable<StudioProjectSnapshot["assetsManifest"]>["slots"][number],
  snap: StudioProjectSnapshot,
  actionsDisabled: boolean,
  context: AssetsWorkshopContext,
  localState: AssetsWorkshopLocalState,
  hooks: VisualAssetsGalleryHooks,
): HTMLDivElement {
  const caps = context.settings.getEffectiveMediaCapabilities();
  const imageModels = caps.availableModels.image;
  const draft: SlotImageDraft = localState.slotImageDrafts.get(slot.slotId) ?? {
    prompt: "",
    useReference: true,
    model: "",
  };
  localState.slotImageDrafts.set(slot.slotId, draft);
  const candidate = draft.candidate?.casVersion === snap.pointers.casVersion ? draft.candidate : undefined;

  const genBox = document.createElement("div");
  genBox.className = "slot-gen-box";

  const promptInput = document.createElement("input");
  promptInput.className = "vg-input";
  promptInput.type = "text";
  promptInput.value = draft.prompt;
  promptInput.disabled = actionsDisabled;
  promptInput.setAttribute("aria-label", tr("描述候选贴图", "Describe candidate image"));
  promptInput.placeholder =
    slot.kind === "poster"
      ? tr(
          `描述想要的「${slot.label}」（已自动带上游戏主题与画风，无需手写标题文字）…`,
          `Describe "${slot.label}" (game theme & art style are included automatically; no title text needed)…`,
        )
      : slot.kind === "background"
        ? tr("描述玩家视角中的环境、光线和交互区域…", "Describe the environment, lighting, and playable area…")
        : tr(
            `描述想要的新「${slot.label}」（如：发光的蒸汽朋克飞艇，俯视角透明底）…`,
            `Describe the new "${slot.label}" (e.g., glowing steampunk airship, top-down transparent background)…`,
          );
  promptInput.addEventListener("input", () => {
    draft.prompt = promptInput.value;
    if (draft.error) delete draft.error;
  });

  const contextHint = document.createElement("div");
  contextHint.className = "slot-gen-context-hint";
  const gameTitle = snap.constraints?.gameTitle?.trim() || snap.project.name || "";
  contextHint.textContent = gameTitle
    ? tr(
        `将自动附带当前游戏「${gameTitle}」的主题配色${snap.constraints?.artDirection ? "与游戏画风" : ""}`,
        `Automatically includes theme palette for "${gameTitle}"${snap.constraints?.artDirection ? " and Art Style" : ""}`,
      )
    : tr("将自动附带当前项目主题与游戏画风", "Automatically includes project theme and Art Style");

  const modelRow = document.createElement("div");
  modelRow.className = "slot-gen-model-row";
  const modelLabel = document.createElement("span");
  modelLabel.className = "slot-gen-model-label";
  modelLabel.textContent = tr("生图模型", "Image Model");
  const modelSelect = document.createElement("select");
  modelSelect.className = "text-field slot-gen-model-select";
  const defaultOpt = document.createElement("option");
  defaultOpt.value = "";
  defaultOpt.textContent = caps.resolvedDefaults.image
    ? tr(
        `默认（${caps.resolvedDefaults.image.providerName} · ${caps.resolvedDefaults.image.displayName}）`,
        `Default (${caps.resolvedDefaults.image.providerName} · ${caps.resolvedDefaults.image.displayName})`,
      )
    : tr("默认（先连接支持生图的服务商）", "Default (Connect an image provider first)");
  modelSelect.appendChild(defaultOpt);
  for (const m of imageModels) {
    const opt = document.createElement("option");
    opt.value = encodeMediaModelRef({ providerId: m.providerId, modelId: m.modelId });
    opt.textContent = `${m.providerName} · ${m.displayName}`;
    modelSelect.appendChild(opt);
  }
  modelSelect.value = [...modelSelect.options].some((opt) => opt.value === draft.model) ? draft.model : "";
  modelSelect.disabled = actionsDisabled || imageModels.length === 0;
  modelSelect.addEventListener("change", () => {
    draft.model = modelSelect.value;
  });
  modelRow.append(modelLabel, modelSelect);

  if (!caps.imageAvailable) {
    const setupBtn = document.createElement("button");
    setupBtn.type = "button";
    setupBtn.className = "vg-btn-text";
    setupBtn.textContent = tr("连接生图模型", "Connect Image Model");
    setupBtn.addEventListener("click", () => {
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "image" });
    });
    modelRow.appendChild(setupBtn);
  }

  const row2 = document.createElement("div");
  row2.className = "slot-gen-row";
  const refLabel = document.createElement("label");
  refLabel.className = "toggle-row";
  refLabel.style.flex = "1";
  const refCheck = document.createElement("input");
  refCheck.type = "checkbox";
  refCheck.checked = draft.useReference;
  refCheck.disabled = actionsDisabled;
  refCheck.addEventListener("change", () => {
    draft.useReference = refCheck.checked;
  });
  const refSpan = document.createElement("span");
  refSpan.textContent = tr("参考当前构图", "Reference current composition");
  refLabel.append(refCheck, refSpan);

  const submitBtn = document.createElement("button");
  submitBtn.type = "button";
  submitBtn.className = candidate ? "vg-btn-text" : "vg-btn-subtle";
  submitBtn.textContent =
    draft.busyAction === "preview"
      ? tr("正在生成…", "Generating…")
      : candidate
        ? tr("重新生成", "Regenerate")
        : tr("生成候选贴图", "Generate Candidate");
  submitBtn.disabled = actionsDisabled;
  submitBtn.addEventListener("click", () => {
    draft.model = modelSelect.value;
    void hooks.handleGenerateAssetForSlot(slot.slotId, draft, "preview");
  });

  row2.append(refLabel);
  if (!candidate) row2.appendChild(submitBtn);
  genBox.append(promptInput, contextHint, modelRow, row2);

  if (candidate) {
    const candidateBox = document.createElement("div");
    candidateBox.className = "slot-candidate";
    const thumb = document.createElement("button");
    thumb.type = "button";
    thumb.className = "slot-swatch";
    thumb.title = tr("放大候选贴图", "Inspect candidate image");
    const img = document.createElement("img");
    img.src = candidate.dataUrl;
    img.alt = tr(`${slot.label}的候选贴图`, `Candidate image for ${slot.label}`);
    thumb.appendChild(img);
    thumb.addEventListener("click", () =>
      hooks.openAssetLightbox(tr("候选贴图", "Candidate Image"), slot.label, candidate.dataUrl),
    );
    const caption = document.createElement("div");
    caption.className = "agent-muted";
    caption.textContent =
      draft.busyAction === "adopt"
        ? tr("正在验证并保存为新版本…", "Verifying & saving new version…")
        : tr("待采用 · 采用后保存为新版本", "Pending · Adopting saves a new version");
    const adopt = document.createElement("button");
    adopt.type = "button";
    adopt.className = "vg-btn-subtle";
    adopt.textContent = draft.busyAction === "adopt" ? tr("采用中…", "Adopting…") : tr("采用此图", "Adopt Image");
    adopt.disabled = actionsDisabled;
    adopt.addEventListener("click", () => void hooks.handleGenerateAssetForSlot(slot.slotId, draft, "adopt"));
    const candidateActions = document.createElement("div");
    candidateActions.className = "slot-actions";
    candidateActions.append(adopt, submitBtn);
    candidateBox.append(thumb, caption, candidateActions);
    if (draft.error) {
      const errBox = document.createElement("div");
      errBox.className = "slot-candidate-error";
      errBox.setAttribute("role", "alert");
      errBox.textContent = draft.error;
      candidateBox.appendChild(errBox);
    }
    genBox.appendChild(candidateBox);
  } else if (draft.error) {
    const errBox = document.createElement("div");
    errBox.className = "slot-candidate-error";
    errBox.setAttribute("role", "alert");
    errBox.textContent = draft.error;
    genBox.appendChild(errBox);
  }

  return genBox;
}

/**
 * Renders the hero visual stage inside `#asset-slot-grid`:
 * either the serene Apple Craft empty state (single white CTA) or the borderless artwork gallery.
 */
export function renderVisualAssetsStage(
  context: AssetsWorkshopContext,
  localState: AssetsWorkshopLocalState,
  hooks: VisualAssetsGalleryHooks,
  params: {
    snap: StudioProjectSnapshot | null;
    actionsDisabled: boolean;
    syncPending: boolean;
    inAb: boolean;
  },
): void {
  const { dom, shell, state } = context;
  const { snap, actionsDisabled, syncPending, inAb } = params;
  const allSlots = snap?.assetsManifest?.slots ?? [];
  const visualSlots = allSlots.filter((s) => isVisualSlotKind(s.kind));
  const manifestPaths = new Set(visualSlots.map((s) => s.adoptedPath.replace(/^\.?\//, "")));
  const extraImages: WorkspaceFileEntry[] = localState.workspaceImages.filter(
    (f) => !manifestPaths.has(f.path.replace(/^\.?\//, "")),
  );

  dom.assetSlotGrid.innerHTML = "";
  dom.assetSlotGrid.classList.toggle(
    "creator-target-focus",
    state.stage.creatorTarget?.tab === "assets" && state.stage.creatorTarget.slotId === null,
  );

  // State 1: Minimalist Apple Craft Empty State (Single pure white primary CTA)
  if (visualSlots.length === 0 && extraImages.length === 0) {
    const emptyStage = document.createElement("div");
    emptyStage.className = "vg-empty-stage";
    emptyStage.dataset.visualEmptyStage = "true";

    const emblem = document.createElement("div");
    emblem.className = "vg-empty-emblem";
    emblem.innerHTML = EMPTY_EMBLEM_SVG;

    const title = document.createElement("h3");
    title.className = "vg-empty-title";
    title.textContent = snap
      ? tr("还没有图片素材", "No images yet")
      : tr("打开项目后管理图片素材", "Open a project to manage images");

    const desc = document.createElement("p");
    desc.className = "vg-empty-desc";
    desc.textContent = snap
      ? tr(
          "让 AI 为你的游戏生成开始界面海报与贴图，或直接上传本地图片替换。",
          "Generate a title poster and artwork with AI, or upload your own images to use in this game.",
        )
      : tr(
          "支持 AI 生成海报与贴图、上传本地图片替换，并随时放大预览。",
          "Generate posters and sprites with AI, upload local artwork, and inspect at full size.",
        );

    emptyStage.append(emblem, title, desc);

    if (snap) {
      const ctaRow = document.createElement("div");
      ctaRow.className = "vg-empty-cta-row";

      const genPosterBtn = document.createElement("button");
      genPosterBtn.type = "button";
      genPosterBtn.className = "vg-btn-primary";
      genPosterBtn.id = "btn-visual-gen-poster";
      genPosterBtn.disabled = shell.isAnyWriteRunning() || inAb || syncPending || snap.needsRepair;
      genPosterBtn.innerHTML = SPARKLE_SVG;
      const genPosterLabel = document.createElement("span");
      genPosterLabel.textContent = tr("生成开始界面海报", "Generate Title Poster");
      genPosterBtn.appendChild(genPosterLabel);
      genPosterBtn.addEventListener("click", () => triggerTitlePosterGeneration(context));

      const uploadBtn = document.createElement("button");
      uploadBtn.type = "button";
      uploadBtn.className = "vg-btn-ghost";
      uploadBtn.id = "btn-visual-upload-local";
      uploadBtn.disabled = shell.isAnyWriteRunning() || inAb || syncPending || snap.needsRepair;
      uploadBtn.textContent = tr("上传本地图片", "Upload Image");
      uploadBtn.addEventListener("click", () => triggerLocalImageUpload(context, hooks));

      ctaRow.append(genPosterBtn, uploadBtn);
      emptyStage.appendChild(ctaRow);
    }

    dom.assetSlotGrid.appendChild(emptyStage);
    return;
  }

  // State 2: Borderless Artwork Gallery (Apple TV+ / Arcade style)
  const head = document.createElement("div");
  head.className = "vg-section-head";
  const headTitle = document.createElement("h3");
  headTitle.className = "vg-section-title";
  headTitle.textContent = tr("项目图片", "Project Images");

  const headActions = document.createElement("div");
  headActions.className = "vg-head-actions";

  const uploadTopBtn = document.createElement("button");
  uploadTopBtn.type = "button";
  uploadTopBtn.className = "vg-btn-text";
  uploadTopBtn.id = "btn-visual-upload-local";
  uploadTopBtn.disabled = !snap || shell.isAnyWriteRunning() || inAb || syncPending || snap.needsRepair;
  uploadTopBtn.textContent = tr("上传本地图片", "Upload Image");
  uploadTopBtn.addEventListener("click", () => triggerLocalImageUpload(context, hooks));

  const newImageBtn = document.createElement("button");
  newImageBtn.type = "button";
  newImageBtn.className = "vg-btn-primary vg-btn-compact";
  newImageBtn.id = "btn-visual-new-image";
  newImageBtn.disabled = !snap || shell.isAnyWriteRunning() || inAb || syncPending || snap.needsRepair;
  newImageBtn.textContent = tr("生成新图片", "New Image");
  newImageBtn.addEventListener("click", () => {
    const hasPoster = visualSlots.some((s) => s.kind === "poster");
    if (!hasPoster && snap) {
      triggerTitlePosterGeneration(context);
      return;
    }
    hooks.insertInstructionIntoComposer(
      tr(
        "请为当前游戏生成一张新的图片素材（例如场景海报、背景或角色贴图），并接入到游戏画面中。",
        "Generate a new image asset for this game (such as a poster, backdrop, or character artwork) and wire it into the game.",
      ),
    );
  });

  headActions.append(uploadTopBtn, newImageBtn);
  head.append(headTitle, headActions);
  dom.assetSlotGrid.appendChild(head);

  const gallery = document.createElement("div");
  gallery.className = "vg-gallery";
  gallery.dataset.visualGallery = "true";

  // Manifest visual slots
  for (const slot of visualSlots) {
    const genOpen = localState.openAssetGenSlotId === slot.slotId;
    const workshopOpen = localState.openWorkshopPath === slot.adoptedPath;
    const card = document.createElement("article");
    card.className = `vg-art-card${genOpen || workshopOpen ? " is-drawer-open" : ""}`;
    card.dataset.assetSlotId = slot.slotId;
    card.classList.toggle(
      "creator-target-focus",
      state.stage.creatorTarget?.tab === "assets" && state.stage.creatorTarget.slotId === slot.slotId,
    );

    const cardTop = document.createElement("div");
    cardTop.className = "vg-art-card-top";

    const frame = document.createElement("div");
    frame.className = "vg-art-frame";

    const thumbBtn = document.createElement("button");
    thumbBtn.type = "button";
    thumbBtn.className = `vg-art-thumb-btn${slot.kind === "sprite" || slot.kind === "spritesheet" ? " is-sprite-contain" : ""}`;

    const overlay = document.createElement("div");
    overlay.className = "vg-art-overlay";

    const replaceBtn = document.createElement("button");
    replaceBtn.type = "button";
    replaceBtn.className = "vg-glass-chip";
    replaceBtn.dataset.slotId = slot.slotId;
    replaceBtn.textContent = tr("替换", "Replace");
    replaceBtn.disabled = actionsDisabled;
    replaceBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void hooks.handleImportAsset(slot.slotId);
    });

    const redrawBtn = document.createElement("button");
    redrawBtn.type = "button";
    redrawBtn.className = "vg-glass-chip";
    redrawBtn.dataset.genSlotId = slot.slotId;
    redrawBtn.textContent = genOpen ? tr("收起重绘", "Close") : tr("AI 重绘", "Redraw");
    redrawBtn.disabled = actionsDisabled;
    redrawBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      localState.openAssetGenSlotId = localState.openAssetGenSlotId === slot.slotId ? null : slot.slotId;
      if (localState.openAssetGenSlotId) localState.openWorkshopPath = null;
      hooks.renderAssetsPanel();
    });

    overlay.append(replaceBtn, redrawBtn);

    if (/\.(?:png|jpe?g|webp)$/i.test(slot.adoptedPath)) {
      const toolsBtn = document.createElement("button");
      toolsBtn.type = "button";
      toolsBtn.className = "vg-glass-chip is-icon-only";
      const toolsLabel = workshopOpen ? tr("收起工坊", "Hide Tools") : tr("工坊处理", "Image Tools");
      toolsBtn.setAttribute("aria-label", toolsLabel);
      toolsBtn.title = toolsLabel;
      toolsBtn.innerHTML = TOOLS_SLIDERS_SVG;
      toolsBtn.disabled = !snap;
      toolsBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        localState.openWorkshopPath = localState.openWorkshopPath === slot.adoptedPath ? null : slot.adoptedPath;
        if (localState.openWorkshopPath) localState.openAssetGenSlotId = null;
        hooks.renderAssetsPanel();
      });
      overlay.appendChild(toolsBtn);
    }

    frame.append(thumbBtn, overlay);

    const meta = document.createElement("div");
    meta.className = "vg-art-meta";
    const nameEl = document.createElement("span");
    nameEl.className = "vg-art-name";
    nameEl.textContent = slot.label;
    nameEl.title = `${slot.label} · ${slot.adoptedPath}`;

    const dimText = formatDimensions(slot.expectedWidth, slot.expectedHeight);
    const dimEl = document.createElement("span");
    dimEl.className = "vg-art-dim";
    dimEl.textContent = dimText;

    meta.append(nameEl, dimEl);
    cardTop.append(frame, meta);
    card.appendChild(cardTop);

    if (snap) {
      populateGalleryImage(thumbBtn, dimEl, snap, slot.adoptedPath, slot.label, dimText, context, localState, hooks);
    }

    if (workshopOpen) {
      card.appendChild(
        hooks.buildSpriteWorkshopDrawer(slot.adoptedPath, actionsDisabled, slot.expectedWidth, slot.expectedHeight),
      );
    }

    if (genOpen && snap) {
      card.appendChild(buildSlotRedrawDrawer(slot, snap, actionsDisabled, context, localState, hooks));
    }

    gallery.appendChild(card);
  }

  // Loose workspace images not in manifest
  for (const imgFile of extraImages) {
    const workshopOpen = localState.openWorkshopPath === imgFile.path;
    const card = document.createElement("article");
    card.className = `vg-art-card${workshopOpen ? " is-drawer-open" : ""}`;
    card.dataset.workspaceImagePath = imgFile.path;

    const cardTop = document.createElement("div");
    cardTop.className = "vg-art-card-top";

    const frame = document.createElement("div");
    frame.className = "vg-art-frame";

    const thumbBtn = document.createElement("button");
    thumbBtn.type = "button";
    thumbBtn.className = "vg-art-thumb-btn";

    const overlay = document.createElement("div");
    overlay.className = "vg-art-overlay";

    if (/\.(?:png|jpe?g|webp)$/i.test(imgFile.path)) {
      const toolsBtn = document.createElement("button");
      toolsBtn.type = "button";
      toolsBtn.className = "vg-glass-chip";
      toolsBtn.textContent = workshopOpen ? tr("收起工坊", "Hide Tools") : tr("工坊处理", "Image Tools");
      toolsBtn.disabled = !snap;
      toolsBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        localState.openWorkshopPath = localState.openWorkshopPath === imgFile.path ? null : imgFile.path;
        if (localState.openWorkshopPath) localState.openAssetGenSlotId = null;
        hooks.renderAssetsPanel();
      });
      overlay.appendChild(toolsBtn);
    }

    frame.append(thumbBtn, overlay);

    const fileName = imgFile.path.split("/").pop() ?? imgFile.path;
    const meta = document.createElement("div");
    meta.className = "vg-art-meta";
    const nameEl = document.createElement("span");
    nameEl.className = "vg-art-name";
    nameEl.textContent = fileName;
    nameEl.title = imgFile.path;

    const dimEl = document.createElement("span");
    dimEl.className = "vg-art-dim";
    dimEl.textContent = formatBytes(imgFile.bytes);

    meta.append(nameEl, dimEl);
    cardTop.append(frame, meta);
    card.appendChild(cardTop);

    if (snap) {
      populateGalleryImage(thumbBtn, dimEl, snap, imgFile.path, fileName, formatBytes(imgFile.bytes), context, localState, hooks);
    }

    if (workshopOpen) {
      const cachedImg = snap ? localState.mediaPreviewCache.get(mediaCacheKey(snap, imgFile.path)) : undefined;
      card.appendChild(
        hooks.buildSpriteWorkshopDrawer(imgFile.path, actionsDisabled, cachedImg?.width, cachedImg?.height),
      );
    }

    gallery.appendChild(card);
  }

  dom.assetSlotGrid.appendChild(gallery);
}
