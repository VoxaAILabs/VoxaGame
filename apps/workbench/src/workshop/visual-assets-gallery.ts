import type { MediaCapabilitiesStatus } from "@pressmake/protocol";
import { encodeMediaModelRef } from "../ai-config.js";
import { tr } from "../i18n/runtime-locale.js";
import { formatBytes, makeTurnToken } from "../state.js";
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
  type TitlePosterDraft,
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

function posterError(reason: string): string {
  if (/401|403|api.?key|unauthorized|IMAGE_PROVIDER_REQUIRED|密钥|未配置/i.test(reason)) {
    return tr("请检查生图模型的连接和密钥后重试。", "Check the image model connection and API key, then try again.");
  }
  if (/429|quota|rate.limit|余额|额度/i.test(reason)) {
    return tr("生图额度不足或请求过多，请稍后重试或切换模型。", "Image limit reached. Try again later or switch models.");
  }
  if (/CREATOR_MEDIA_RESTRICTED/i.test(reason)) {
    return tr("项目限制了生图，请检查创作要求。", "Check the project’s image restrictions before trying again.");
  }
  if (/PROJECT_BUSY|Stale poster|workspace|MANUAL_EDIT_CONFLICT/i.test(reason)) {
    return tr("项目正在更新或有未同步的更改，请检查后重试。", "Check for pending project changes and try again.");
  }
  return tr("海报生成失败，请检查网络和生图模型后重试。", "Couldn’t generate the poster. Check your connection and image model, then try again.");
}

async function generatePoster(context: AssetsWorkshopContext, hooks: VisualAssetsGalleryHooks,
  snap: StudioProjectSnapshot, draft: TitlePosterDraft): Promise<void> {
  const { settings, shell, desktop, state: { turn } } = context;
  if (draft.busy || shell.isAnyWriteRunning() || !shell.isCurrentWorkspaceRevision(snap)) return;
  if (!settings.getEffectiveMediaCapabilities().imageAvailable) {
    void settings.openAiSettingsModal("providers", undefined, { providerFilter: "image" });
    return;
  }
  const turnToken = makeTurnToken("poster");
  const current = () => turn.activeTurnToken === turnToken && !turn.activeTurnCancelledLocally &&
    shell.isCurrentWorkspaceRevision(snap);
  draft.busy = true;
  delete draft.error;
  turn.activeTurnToken = turnToken;
  turn.isMutatingTurn = true;
  turn.activeTurnCancelledLocally = false;
  turn.activeTurnPhase = tr("正在生成海报…", "Generating poster…");
  shell.updateStatusChrome();
  hooks.renderAssetsPanel();
  try {
    const preview = await desktop.generateTitlePoster({
      projectId: snap.project.projectId, projectSessionId: snap.projectSessionId,
      expectedRevision: snap.pointers.previewRev ?? 0, expectedCasVersion: snap.pointers.casVersion, turnToken,
    });
    if (current()) draft.preview = preview;
  } catch (error) {
    if (current()) draft.error = error instanceof Error ? error.message : String(error);
  } finally {
    draft.busy = false;
    if (turn.activeTurnToken === turnToken) {
      turn.isMutatingTurn = false;
      turn.activeTurnToken = null;
      turn.activeTurnPhase = null;
      turn.activeTurnCancelledLocally = false;
      shell.updateStatusChrome();
      hooks.renderAssetsPanel();
      context.turns.drainPromptQueueIfIdle();
    }
  }
}

function posterButton(id: string, label: string, busy: boolean, disabled: boolean, generate: () => void) {
  const button = document.createElement("button");
  button.type = "button";
  button.id = id;
  button.className = id === "btn-visual-gen-poster" ? "vg-btn-primary" : "vg-btn-text";
  button.disabled = busy || disabled;
  button.setAttribute("aria-busy", String(busy));
  if (busy) {
    const spinner = document.createElement("span");
    spinner.className = "vg-spinner";
    spinner.setAttribute("aria-hidden", "true");
    button.appendChild(spinner);
  } else if (id === "btn-visual-gen-poster") button.innerHTML = SPARKLE_SVG;
  const text = document.createElement("span");
  text.textContent = busy ? tr("正在生成海报…", "Generating poster…") : label;
  button.appendChild(text);
  button.addEventListener("click", generate);
  return button;
}

function posterCard(context: AssetsWorkshopContext, hooks: VisualAssetsGalleryHooks,
  draft: TitlePosterDraft, disabled: boolean, generate: () => void) {
  const preview = draft.preview!;
  const title = tr("开始界面海报预览", "Title Poster Preview");
  const dimensions = formatDimensions(preview.width, preview.height);
  const card = document.createElement("article");
  card.className = "vg-art-card vg-poster";
  const frame = document.createElement("div");
  frame.className = "vg-art-frame";
  const thumb = document.createElement("button");
  thumb.type = "button";
  thumb.className = "vg-art-thumb-btn";
  const img = document.createElement("img");
  img.alt = title;
  img.src = preview.dataUrl;
  thumb.appendChild(img);
  thumb.addEventListener("click", () => hooks.openAssetLightbox(title, dimensions, preview.dataUrl));
  frame.appendChild(thumb);
  const meta = document.createElement("div");
  meta.className = "vg-art-meta";
  const name = document.createElement("span");
  name.className = "vg-art-name";
  name.textContent = title;
  const dim = document.createElement("span");
  dim.className = "vg-art-dim";
  dim.textContent = dimensions;
  meta.append(name, dim);
  const actions = document.createElement("div");
  actions.className = "vg-empty-cta-row";
  const apply = document.createElement("button");
  apply.type = "button";
  apply.id = "btn-visual-apply-poster";
  apply.className = "vg-btn-primary vg-btn-compact";
  apply.textContent = tr("接入开始界面", "Apply to Title Screen");
  apply.disabled = disabled;
  apply.addEventListener("click", () => {
    if (!context.settings.isAiReady()) {
      void context.settings.openAiSettingsModal("agent");
      return;
    }
    const prompt = tr("将已选海报接入开始界面，保留现有按钮和玩法。", "Apply the selected poster to the title screen. Keep the controls and gameplay unchanged.");
    context.turns.setComposerMode("execute");
    context.stream.addNote("user", prompt);
    void context.turns.runAiAgentTurn(prompt, { titlePosterCandidateId: preview.candidateId });
  });
  actions.append(apply, posterButton("btn-visual-regenerate-poster", tr("重新生成", "Regenerate"), draft.busy, disabled, generate));
  card.append(frame, meta, actions);
  return card;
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
  promptInput.setAttribute("aria-label", tr("描述候选图片", "Describe candidate image"));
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
        : tr("生成候选图片", "Generate Candidate");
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
    thumb.title = tr("放大候选图片", "Inspect candidate image");
    const img = document.createElement("img");
    img.src = candidate.dataUrl;
    img.alt = tr(`${slot.label}的候选图片`, `Candidate image for ${slot.label}`);
    thumb.appendChild(img);
    thumb.addEventListener("click", () =>
      hooks.openAssetLightbox(tr("候选图片", "Candidate Image"), slot.label, candidate.dataUrl),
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
  const { snap, syncPending, inAb } = params;
  const key = snap && mediaCacheKey(snap, "title-poster");
  if (!key || localState.titlePoster?.key !== key) {
    delete localState.titlePoster;
    if (key) localState.titlePoster = { key, busy: false };
  }
  const draft = localState.titlePoster;
  const busy = Boolean(draft?.busy);
  const writing = shell.isAnyWriteRunning() || Boolean(snap?.activeTurn || snap?.busyByOtherProcess);
  const disabled = !snap || busy || writing || inAb || syncPending || snap.needsRepair || state.project.projectSwitching;
  const actionsDisabled = params.actionsDisabled || disabled;
  const generate = () => {
    if (snap && draft && !disabled) void generatePoster(context, hooks, snap, draft);
  };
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

  if (busy || writing || draft?.error) {
    const status = document.createElement("div");
    const error = !busy && !writing && draft?.error;
    status.className = error ? "slot-candidate-error" : "vg-status";
    status.setAttribute("role", error ? "alert" : "status");
    status.textContent = error ? posterError(error) : busy
      ? tr("正在调用图像模型生成开始界面海报，通常需要几秒…", "The image model is creating your title poster. This usually takes a few seconds…")
      : tr("AI 正在更新项目，完成后将自动恢复", "AI is updating the project — actions will resume shortly");
    dom.assetSlotGrid.appendChild(status);
  }

  // State 1: Minimalist Apple Craft Empty State (Single pure white primary CTA)
  if (!draft?.preview && visualSlots.length === 0 && extraImages.length === 0) {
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
          "让 AI 为你的游戏生成开始界面海报与角色图片，或直接上传本地图片替换。",
          "Generate a title poster and artwork with AI, or upload your own images to use in this game.",
        )
      : tr(
          "支持 AI 生成海报与图片、上传本地图片替换，并随时放大预览。",
          "Generate posters and sprites with AI, upload local artwork, and inspect at full size.",
        );

    emptyStage.append(emblem, title, desc);

    if (snap) {
      const ctaRow = document.createElement("div");
      ctaRow.className = "vg-empty-cta-row";

      const genPosterBtn = posterButton("btn-visual-gen-poster", tr("生成开始界面海报", "Generate Title Poster"), busy, disabled, generate);

      const uploadBtn = document.createElement("button");
      uploadBtn.type = "button";
      uploadBtn.className = "vg-btn-ghost";
      uploadBtn.id = "btn-visual-upload-local";
      uploadBtn.disabled = disabled;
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
  uploadTopBtn.disabled = disabled;
  uploadTopBtn.textContent = tr("上传本地图片", "Upload Image");
  uploadTopBtn.addEventListener("click", () => triggerLocalImageUpload(context, hooks));

  const newImageBtn = document.createElement("button");
  newImageBtn.type = "button";
  newImageBtn.className = "vg-btn-primary vg-btn-compact";
  newImageBtn.id = "btn-visual-new-image";
  newImageBtn.disabled = disabled;
  newImageBtn.textContent = tr("生成新图片", "New Image");
  newImageBtn.addEventListener("click", () => {
    const hasPoster = visualSlots.some((s) => s.kind === "poster");
    if (!hasPoster && snap && !draft?.preview) {
      generate();
      return;
    }
    hooks.insertInstructionIntoComposer(
      tr(
        "请为当前游戏生成一张新的图片素材（例如场景海报、背景或角色图片），并接入到游戏画面中。",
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

  if (draft?.preview) gallery.appendChild(posterCard(context, hooks, draft, disabled, generate));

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
    thumbBtn.className = "vg-art-thumb-btn";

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
