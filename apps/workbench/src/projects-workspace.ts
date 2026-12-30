import {
  LOCAL_HARBOR_POST_SKELETON_ID,
  LOCAL_PLAYABLE_PILOTS,
  STUDIO_ENGINE_CATALOG,
  findLocalPlayablePilot,
  findStudioTemplate,
  isLocalPlayablePilotSkeleton,
  meetsGodotMinimumVersion,
  minimumGodotVersionForTemplate,
  parseLocalPlayablePlanMetadata,
  type ArtRecipeFamilyId,
  type LiveStageProgressSnapshot,
  type UserPromptImageAttachment,
} from "@pressmake/protocol";
import type { WorkbenchAppContext } from "./app-context.js";
import { I18N_DICTIONARIES, type I18nKey, type I18nParams } from "./i18n.js";
import { tr } from "./i18n/runtime-locale.js";
import {
  createWelcomeAttachmentDraftKey,
  deleteWelcomeDraftAttachments,
  loadWelcomeDraftAttachments,
  pruneWelcomeDraftAttachments,
  saveWelcomeDraftAttachments,
} from "./composer-attachments.js";
import { el } from "./dom.js";
import {
  bindHomeFooterExternalLink,
  createHomeRecentsController,
} from "./home-lobby.js";
import {
  engineDisplayName,
  formatBytes,
  formatRelativeTime,
  isBlankUninitializedProject,
  makeTurnToken,
} from "./state.js";
import {
  applyStarterPrompt,
  findCatalogTemplateBySkeleton,
  resolveDisplayedProjectName,
  resolveLocalizedTemplateName,
  resolveTemplatesForEngine,
} from "./template-catalog.js";
import type {
  CasStorageUsage,
  FastFirstPlayablePlanResponse,
  ListManagedProjectsOptions,
  ManagedProjectSummary,
  StudioEngineCatalogItem,
  StudioProjectSnapshot,
  StudioTemplateCatalogItem,
  WorkbenchSurface,
} from "./types.js";
import { readCachedRailProjects, writeCachedRailProjects } from "./rail-projects-cache.js";
import { createResumeProjectController } from "./session/resume-project.js";
import {
  clearElementChildren,
  createBlankStartCard,
  createSelectedCheckBadge,
  engineShortDimensionLabel,
  resolveProjectCoverUrl,
  resolveTemplateCoverImage,
} from "./rail-templates-craft/index.js";
import { createHomeShowcase, FIRST_FEATURE } from "./welcome-remix.js";
import {
  AI_SETTINGS_UPDATED_EVENT,
  getPendingAiSettingsWrite,
  waitForAiSettingsWrites,
} from "./settings/ai-settings-sync.js";
import {
  deriveInstantOriginalTitle,
  resolveCreationTitle,
  resolveInstantOriginalPromptStart,
  validateManualProjectName,
} from "./instant-original-title.js";
import {
  canReusePreparedOriginalDraft,
  classifyInstantOriginalCreateError,
  classifyWelcomeOriginalCreateError,
  computeAiConnectionFingerprint,
  computeExpectedManagedWorkspaceDir,
  createWelcomeOriginalController,
  createWelcomeOriginalRequestId,
  findInstantOriginalDraftByProject,
  getWelcomeOriginalCopy,
  hasWelcomeOriginalDiskTarget,
  isAttachmentKeyReferencedByAnyDraft,
  needsWelcomeOriginalDiskCheck,
  type InstantOriginalDraftRecord,
  type WelcomeOriginalCancelReason,
  type WelcomeOriginalDraftRecord,
  type WelcomeOriginalRecoveryAction,
} from "./welcome-original.js";
import { isComposerImeActive } from "./workshop-helpers.js";
import {
  createCreatingTerrainCanvasController,
  resolveCreatingStageState,
  type CreatingTerrainCanvasController,
} from "./stage/creating-terrain-canvas.js";

type ProjectsWorkspaceContext = Pick<WorkbenchAppContext,
  "assets" | "desktop" | "dom" | "exporter" | "preview" | "revisions" | "settings" | "shell" | "skills"
  | "stage" | "state" | "stream" | "tuning" | "turns"
> & Partial<Pick<WorkbenchAppContext, "creatorSession" | "liveGrowth">>;

const FAST_PLAN_MAX_PROMPT_CHARS = 4000;

export function isLocalPlayablePilotProject(snap: StudioProjectSnapshot | null): boolean {
  return Boolean(snap && isLocalPlayablePilotSkeleton(snap.project.skeletonId));
}

export function isFastTemplateBaselineSkeleton(
  engineId: string | undefined,
  skeletonId: string | undefined,
): boolean {
  if (!skeletonId || skeletonId === "blank" || engineId === "godot-4") return false;
  if (isLocalPlayablePilotSkeleton(skeletonId)) return false;
  const tpl = findStudioTemplate(skeletonId);
  return Boolean(tpl && tpl.engineId !== "godot-4" && (!engineId || tpl.engineId === engineId));
}

export function formatBlankStageCreatingPhase(
  activeTurnPhase: string | null | undefined,
  deepStageProgress?: LiveStageProgressSnapshot | null,
): string {
  if (
    deepStageProgress &&
    deepStageProgress.hasOwner &&
    !deepStageProgress.terminal &&
    !deepStageProgress.paused
  ) {
    if (deepStageProgress.waitingFor === "assets" || deepStageProgress.activeStage === "asset-production") {
      return tr("正在制作场景与角色素材…", "Crafting scene and character assets…");
    }
    if (
      deepStageProgress.waitingFor === "verification" ||
      deepStageProgress.waitingFor === "frames" ||
      deepStageProgress.waitingFor === "review" ||
      deepStageProgress.activeStage === "visual-critic"
    ) {
      return tr("正在自动试玩与优化…", "Playtesting and polishing…");
    }
    if (deepStageProgress.waitingFor === "refinement" || deepStageProgress.activeStage === "targeted-refinement") {
      return tr("正在精修场景细节与手感…", "Refining scene details and game feel…");
    }
    if (deepStageProgress.waitingFor === "commit" || deepStageProgress.activeStage === "final-ship-gate") {
      return tr("正在准备首个可玩画面…", "Preparing your first playable preview…");
    }
    if (deepStageProgress.waitingFor === "entry" || deepStageProgress.activeStage === "bootstrap-playable") {
      return tr("正在构建场景与操控…", "Building scenes and controls…");
    }
  }

  const raw = (activeTurnPhase ?? "").trim();
  if (/贴图|图片|素材|3d|模型|音频|asset|image|model|audio/i.test(raw)) {
    return tr("正在制作场景与角色素材…", "Crafting scene and character assets…");
  }
  if (/试玩|验证|检查|playtest|verif|check|review/i.test(raw)) {
    return tr("正在自动试玩与优化…", "Playtesting and polishing…");
  }
  if (/打包|构建|编译|build|compil/i.test(raw)) {
    return tr("正在构建场景与操控…", "Building scenes and controls…");
  }
  if (/保存|同步|save|sync|commit/i.test(raw)) {
    return tr("正在准备首个可玩画面…", "Preparing your first playable preview…");
  }
  return tr("正在构思并搭建你的游戏…", "Designing and building your game…");
}

export function createProjectsWorkspace(context: ProjectsWorkspaceContext) {
  const { dom, desktop, stage, shell, state } = context;

  const {
    project: projectState,
    shell: shellState,
    settings: settingsState,
    turn: turnState,
    stage: stageState,
    tuning: tuningState,
  } = state;

  const localState = {
    storageUsage: null as CasStorageUsage | null,
    storageRequest: 0,
    pruningStorageSessionId: null as string | null,
    hubSearch: "",
    hubEngineFilter: "all" as "all" | "phaser-2d" | "three-3d" | "godot-4",
    hubSort: "updated" as "updated" | "name" | "size",
    hubConfirmDeleteDir: null as string | null,
    hubRenamingProjectId: null as string | null,
    hubRenamingWorkspaceDir: null as string | null,
    hubRenameDraft: null as string | null,
    hubRenameError: null as string | null,
    hubRenameContext: null as {
      projectId: string;
      projectSessionId?: string;
      workspaceDir: string;
      expectedName: string;
      isActive: boolean;
    } | null,
    newProjStarterMode: "blank" as "blank" | "template",
    newProjEngineId: "phaser-2d" as "phaser-2d" | "three-3d" | "godot-4",
    newProjTemplateFilter: "all" as "all" | StudioEngineCatalogItem["engineId"],
    newProjSkeletonId: "pixel-dash",
    newProjNameEdited: false,
    newProjUseCustomDir: false,
    newProjCustomDir: "",
  };

  function isGodotVisible(): boolean {
    return Boolean(context.settings.isGodotSurfaceVisible?.());
  }

  interface HubCardHandle {
    proj: ManagedProjectSummary;
    card: HTMLDivElement;
    cover: HTMLDivElement;
    coverImg: HTMLImageElement | null;
    coverSrc: string | null;
    titleEl: HTMLDivElement | null;
    revSpan: HTMLSpanElement;
    sizeSpan: HTMLSpanElement;
    modeKey: string;
  }

  let managedProjectsRefreshSeq = 0;
  let hubBackfillSeq = 0;
  let projectSwitchGen = 0;
  let activeProjectNameGen = 0;
  let snapshotRefreshSessionId: string | null = null;
  let snapshotRefreshRequestSeq = 0;
  let snapshotRefreshAppliedSeq = 0;
  let snapshotRefreshAppliedCas = -1;
  let creationTitle: { original: string; title: string } | null = null;

  function syncSnapshotRefreshScope(sessionId: string | null): void {
    if (snapshotRefreshSessionId === sessionId) return;
    snapshotRefreshSessionId = sessionId;
    snapshotRefreshRequestSeq = 0;
    snapshotRefreshAppliedSeq = 0;
    snapshotRefreshAppliedCas = -1;
  }

  function syncCreationTitle(snap: StudioProjectSnapshot, prompt: string, reply?: string, gameTitle?: string): void {
    const current = projectState.snapshot;
    if (!current || current.projectSessionId !== snap.projectSessionId || current.project.skeletonId !== "blank" ||
        current.project.name !== snap.project.name || !current.pointers.previewRev ||
        committedRenamesByDir.has(normalizeRenameDirKey(current.workspaceDir))) return;
    const title = resolveCreationTitle(current.project.name, prompt, gameTitle ?? current.constraints?.gameTitle, reply);
    if (title) {
      creationTitle = { original: current.project.name, title };
      shell.updateStatusChrome();
    }
  }

  function getCreationTitle(): string | null {
    return creationTitle && projectState.snapshot?.project.name === creationTitle.original &&
      projectState.snapshot.pointers.previewRev ? creationTitle.title : null;
  }
  let liveManagedProjectsLoaded = false;
  let lastAppliedProjectsSeq = 0;
  let lastAppliedHubDetailSeq = 0;
  let pendingWelcomeRequest: symbol | null = null;
  let welcomeRecoveryGeneration = 0;
  let welcomeAiFingerprintInUse: string | undefined;
  let cachedHostSignature: string | null = null;
  let restoringWelcomeDraft = false;
  // Only an explicit restore or submission binds the Home editor to a saved idea.
  let homeDraftId: string | undefined;
  let titlebarRenaming = false;
  let titlebarRenameSaving = false;
  let titlebarRenameContext: {
    projectId: string;
    projectSessionId: string;
    workspaceDir: string;
    expectedName: string;
  } | null = null;
  let titlebarFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  const inFlightRenameKeys = new Set<string>();
  const committedRenamesByDir = new Map<
    string,
    {
      projectId: string;
      name: string;
      updatedAt: string;
      appliedAtListSeq: number;
      activeNameGen: number;
    }
  >();
  interface InstantCreateTimingSample {
    creationId: string;
    engineId: string;
    t0: number;
    plannerMs?: number;
    createIpcMs?: number;
    workspaceFrameMs?: number;
    turnDispatchedMs?: number;
  }
  let lastInstantCreateTimings: InstantCreateTimingSample | null = null;
  const instantCreateTimingSamples: InstantCreateTimingSample[] = [];
  let welcomeSubmitHandler:
    | ((opts?: {
        reprepare?: boolean;
        draft?: WelcomeOriginalDraftRecord;
        instantDraft?: InstantOriginalDraftRecord;
        instantVerifyOnly?: boolean;
        attachments?: UserPromptImageAttachment[];
        preserveHomeDraft?: boolean;
      }) => Promise<void>)
    | null = null;
  let deferredWorkspaceStage: { sessionId: string; announcePilotReady: boolean } | null = null;
  let workspaceStageMount: { sessionId: string; controller: AbortController; announcePilotReady: boolean } | null = null;
  const hubCardCache = new Map<string, HubCardHandle>();

  function getSurface(): WorkbenchSurface {
    if (shell.getSurface) return shell.getSurface();
    return dom.welcomeOverlay?.classList?.contains("hidden") ? "workspace" : "home";
  }

  function currentLocale(): "zh-CN" | "en-US" {
    const fromSettings = context.settings?.getLocale?.();
    if (fromSettings) return /^en/i.test(fromSettings) ? "en-US" : "zh-CN";
    if (typeof document !== "undefined" && /^en/i.test(document.documentElement?.lang ?? "")) {
      return "en-US";
    }
    return "zh-CN";
  }

  function tNewProj(key: I18nKey, params?: I18nParams): string {
    if (context.settings?.t) return context.settings.t(key, params);
    const dict = I18N_DICTIONARIES[currentLocale()];
    let text = dict[key];
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  }

  function tHub(key: I18nKey, params?: I18nParams): string {
    if (context.settings?.t) {
      const translated = context.settings.t(key, params);
      if (translated && translated !== key) return translated;
    }
    const dict = I18N_DICTIONARIES[currentLocale()];
    let text = dict[key];
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  }

  function isMacPlatform(): boolean {
    if (typeof document !== "undefined") {
      const appWin = document.getElementById?.("appWindow");
      const platform = appWin?.getAttribute?.("data-platform");
      if (platform) return platform === "darwin";
    }
    if (typeof navigator !== "undefined") {
      return /mac/i.test(navigator.platform || navigator.userAgent || "");
    }
    return false;
  }

  function createHubIconSvg(
    kind: "more" | "rename" | "clone" | "reveal" | "prune" | "trash",
  ): SVGSVGElement | HTMLSpanElement {
    if (typeof document === "undefined" || typeof document.createElementNS !== "function") {
      const fallback = document.createElement("span");
      fallback.setAttribute("aria-hidden", "true");
      return fallback;
    }
    const SVG_NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(SVG_NS, "svg");
    const size = kind === "more" ? "15" : "13.5";
    svg.setAttribute("width", size);
    svg.setAttribute("height", size);
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.5");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const add = (tag: string, attrs: Record<string, string>) => {
      const elNode = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) elNode.setAttribute(k, v);
      svg.appendChild(elNode);
    };
    if (kind === "more") {
      svg.setAttribute("fill", "currentColor");
      svg.setAttribute("stroke", "none");
      add("circle", { cx: "3.5", cy: "8", r: "1.25" });
      add("circle", { cx: "8", cy: "8", r: "1.25" });
      add("circle", { cx: "12.5", cy: "8", r: "1.25" });
    } else if (kind === "rename") {
      add("path", { d: "M10.8 2.7l2.5 2.5-7.4 7.4-3.1.6.6-3.1 7.4-7.4z" });
    } else if (kind === "clone") {
      add("rect", { x: "5.2", y: "5.2", width: "8.2", height: "8.2", rx: "1.6" });
      add("path", { d: "M10.8 5.2V3.6a1.4 1.4 0 0 0-1.4-1.4H3.6a1.4 1.4 0 0 0-1.4 1.4v5.8a1.4 1.4 0 0 0 1.4 1.4h1.6" });
    } else if (kind === "reveal") {
      add("path", { d: "M2.2 4.4A1.4 1.4 0 0 1 3.6 3h2.8l1.3 1.5h4.7a1.4 1.4 0 0 1 1.4 1.4v5.7a1.4 1.4 0 0 1-1.4 1.4H3.6a1.4 1.4 0 0 1-1.4-1.4V4.4z" });
    } else if (kind === "prune") {
      add("path", { d: "M3 13l4.2-4.2" });
      add("path", { d: "M6.6 7.4l2 2 4.2-4.2a1.4 1.4 0 0 0-2-2L6.6 7.4z" });
      add("path", { d: "M9.5 11.5h3.5" });
    } else {
      add("path", { d: "M2.8 4.4h10.4" });
      add("path", { d: "M6 4.4V3.1a.9.9 0 0 1 .9-.9h2.2a.9.9 0 0 1 .9.9v1.3" });
      add("path", { d: "M4.2 4.4l.7 8.4a1.2 1.2 0 0 0 1.2 1.1h3.8a1.2 1.2 0 0 0 1.2-1.1l.7-8.4" });
    }
    return svg;
  }

  let activeHubMenu: {
    dir: string;
    card: HTMLDivElement;
    button: HTMLButtonElement;
    menu: HTMLDivElement;
  } | null = null;
  let hubMenuGlobalListenersBound = false;

  function closeHubCardMenu(opts?: { restoreFocus?: boolean }): void {
    const current = activeHubMenu;
    if (!current) return;
    activeHubMenu = null;
    current.menu.classList.add("hidden");
    current.menu.classList.remove("is-upward");
    current.card.classList.remove("has-menu-open");
    current.button.setAttribute("aria-expanded", "false");
    if (opts?.restoreFocus) {
      current.button.focus?.();
    }
  }

  function openHubCardMenu(
    dir: string,
    card: HTMLDivElement,
    button: HTMLButtonElement,
    menu: HTMLDivElement,
  ): void {
    const wasSame = activeHubMenu?.menu === menu;
    closeHubCardMenu();
    if (wasSame) return;

    let openUpward = false;
    if (typeof button.getBoundingClientRect === "function") {
      const btnRect = button.getBoundingClientRect();
      const scrollHost = dom.hubProjectGrid?.parentElement as HTMLElement | null;
      const hostBottom =
        scrollHost && typeof scrollHost.getBoundingClientRect === "function"
          ? scrollHost.getBoundingClientRect().bottom
          : typeof window !== "undefined"
            ? window.innerHeight
            : 800;
      if (hostBottom - btnRect.bottom < 196) {
        openUpward = true;
      }
    }
    menu.classList.toggle("is-upward", openUpward);
    menu.classList.remove("hidden");
    card.classList.add("has-menu-open");
    button.setAttribute("aria-expanded", "true");
    activeHubMenu = { dir, card, button, menu };
  }

  function ensureHubMenuGlobalListeners(): void {
    if (hubMenuGlobalListenersBound || typeof document === "undefined" || typeof document.addEventListener !== "function") {
      return;
    }
    hubMenuGlobalListenersBound = true;
    document.addEventListener("pointerdown", (ev) => {
      if (!activeHubMenu) return;
      const target = ev.target as Node | null;
      if (target && (activeHubMenu.menu.contains?.(target) || activeHubMenu.button.contains?.(target))) {
        return;
      }
      closeHubCardMenu();
    }, true);
    document.addEventListener("keydown", (ev) => {
      if (!activeHubMenu || ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      closeHubCardMenu({ restoreFocus: true });
    }, true);
  }

  function getNewProjectEngineBlankDescription(item: StudioEngineCatalogItem): string {
    if (item.engineId === "phaser-2d") return tNewProj("newProj.engineDescPhaser2d");
    if (item.engineId === "three-3d") return tNewProj("newProj.engineDescThree3d");
    if (item.engineId === "godot-4") return tNewProj("newProj.engineDescGodot4");
    return item.blankTagline ?? item.tagline;
  }

  function autoResizeWelcomeHeroInput(): void {
    const input = dom.inpWelcomeHeroIdea;
    if (!input || !input.style) return;
    input.style.height = "auto";
    if (!input.value) {
      input.style.height = "";
      return;
    }
    const scrollH = input.scrollHeight;
    if (scrollH > 0) {
      input.style.height = `${Math.min(180, Math.max(54, scrollH))}px`;
    }
  }

  function getCurrentAiFingerprint(): string {
    return computeAiConnectionFingerprint(
      settingsState.aiSettings,
      Boolean(context.settings?.isAiReady?.()),
    );
  }

  function recordInstantComposerDispatch(
    creationId: string,
    turnToken: string,
    attachments: readonly UserPromptImageAttachment[],
  ): void {
    const key = attachments.length ? createWelcomeAttachmentDraftKey() : undefined;
    const updated = welcomeOriginal.updateInstantDraft(creationId, ({
      attachmentDraftKey: _oldKey, attachmentCount: _oldCount, attemptId: _oldAttempt, ...prev
    }) => ({
      ...prev,
      turnToken,
      state: "dispatching",
      attachmentState: key ? "pending" : "none",
      ...(key ? { attachmentDraftKey: key, attachmentCount: attachments.length } : {}),
    }));
    if (!updated?.savedToStorage) {
      shell.showToast("本轮恢复记录未能写入本地，重启后可能无法恢复。", 4200);
    }
    if (!key || !updated) return;
    void saveWelcomeDraftAttachments(key, attachments).then((result) => {
      const draft = welcomeOriginal.updateInstantDraft(creationId, (prev) =>
        prev.attachmentDraftKey === key
          ? { ...prev, attachmentState: result.ok ? "ready" : "failed" }
          : prev,
      );
      if (!draft || draft.record.attachmentDraftKey !== key) {
        void deleteWelcomeDraftAttachments(key);
      } else if (!result.ok) {
        shell.showToast("本轮参考图无法写入本地恢复，重启后可能无法恢复。", 4200);
      }
      void pruneWelcomeDraftAttachments();
    });
  }

  async function resolveHostSignature(): Promise<string | undefined> {
    try {
      const status = await desktop.getHostStatus?.();
      if (status && typeof status.hostInstanceId === "string" && status.hostInstanceId.trim()) {
        cachedHostSignature = status.hostInstanceId.trim();
        return cachedHostSignature;
      }
    } catch {
      // The previous instance cannot attest to the current Host's in-memory cache.
    }
    cachedHostSignature = null;
    return undefined;
  }

  function normalizeRenameDirKey(workspaceDir: string): string {
    const trimmed = workspaceDir.replace(/[\\/]+$/, "");
    return /^(?:[a-z]:[\\/]|\\\\)/i.test(workspaceDir) ? trimmed.replaceAll("\\", "/").toLowerCase() : trimmed;
  }

  function formatRenameErrorMessage(err: unknown): string {
    const t = context.settings?.t;
    const raw = err instanceof Error ? err.message : String(err ?? "");
    const code = typeof (err as { code?: unknown } | null)?.code === "string"
      ? String((err as { code: string }).code)
      : "";
    if (
      code === "RENAME_NAME_CONFLICT" ||
      code === "NAME_CONFLICT" ||
      /RENAME_NAME_CONFLICT|NAME_CONFLICT|项目名称已变更|name has changed|expectedName/i.test(raw)
    ) {
      return t ? t("titlebar.renameErrConflict") : "项目名称已在别处更新，请确认后再保存";
    }
    if (
      /another process|maintenance|committing|syncing|busy|exclusive|lease|in progress/i.test(raw)
    ) {
      return t ? t("titlebar.renameErrBusy") : "项目正在被其他进程占用或正在提交，请稍后重试";
    }
    return t ? t("titlebar.renameErrGeneric", { reason: raw }) : `重命名失败：${raw}`;
  }

  function formatManualNameValidationError(
    reason: "empty" | "too_long" | "invalid_chars",
  ): string {
    const t = context.settings?.t;
    if (reason === "empty") return t ? t("titlebar.renameErrEmpty") : "项目名称不能为空";
    if (reason === "too_long") return t ? t("titlebar.renameErrTooLong") : "项目名称最多 80 个字符";
    return t ? t("titlebar.renameErrInvalidChars") : "名称不能包含换行、控制字符或无效字符";
  }

  function setTitlebarRenameFeedback(
    message: string | null,
    tone: "muted" | "error" | "saved" = "muted",
    autoClearMs?: number,
  ): void {
    if (titlebarFeedbackTimer !== null) {
      clearTimeout(titlebarFeedbackTimer);
      titlebarFeedbackTimer = null;
    }
    const elNode = dom.tbRenameFeedback;
    if (!elNode) return;
    if (!message) {
      elNode.hidden = true;
      elNode.textContent = "";
      elNode.classList?.remove("is-error", "is-saved");
      return;
    }
    elNode.hidden = false;
    elNode.textContent = message;
    elNode.classList?.toggle("is-error", tone === "error");
    elNode.classList?.toggle("is-saved", tone === "saved");
    if (autoClearMs && autoClearMs > 0) {
      titlebarFeedbackTimer = setTimeout(() => {
        titlebarFeedbackTimer = null;
        if (!titlebarRenaming && !titlebarRenameSaving) {
          setTitlebarRenameFeedback(null);
        }
      }, autoClearMs);
    }
  }

  function syncTitlebarRenameUi(): void {
    const snap = projectState.snapshot;
    const canShow = getSurface() === "workspace" && Boolean(snap);
    if (!canShow && titlebarRenaming) {
      titlebarRenaming = false;
      titlebarRenameContext = null;
      if (!titlebarRenameSaving) setTitlebarRenameFeedback(null);
    }
    if (
      titlebarRenaming &&
      titlebarRenameContext &&
      snap?.projectSessionId !== titlebarRenameContext.projectSessionId
    ) {
      titlebarRenaming = false;
      titlebarRenameContext = null;
      if (!titlebarRenameSaving) setTitlebarRenameFeedback(null);
    }
    if (dom.btnOpenProjectTop) {
      dom.btnOpenProjectTop.hidden = canShow && titlebarRenaming;
    }
    if (dom.btnRenameProjectTop) {
      dom.btnRenameProjectTop.hidden = !canShow || titlebarRenaming;
      dom.btnRenameProjectTop.disabled = !canShow || projectState.projectSwitching;
    }
    if (dom.tbRenameEditor) {
      dom.tbRenameEditor.hidden = !canShow || !titlebarRenaming;
    }
    if (dom.inpRenameProjectTop) {
      dom.inpRenameProjectTop.disabled = titlebarRenameSaving;
    }
    if (dom.btnRenameProjectSave) {
      dom.btnRenameProjectSave.disabled = titlebarRenameSaving;
    }
  }

  function openTitlebarRenameEditor(): void {
    const snap = projectState.snapshot;
    if (getSurface() !== "workspace" || !snap || projectState.projectSwitching || titlebarRenameSaving) return;
    titlebarRenaming = true;
    titlebarRenameContext = {
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      workspaceDir: snap.workspaceDir,
      expectedName: snap.project.name,
    };
    setTitlebarRenameFeedback(null);
    syncTitlebarRenameUi();
    if (dom.inpRenameProjectTop) {
      dom.inpRenameProjectTop.value = resolveDisplayedProjectName(
        snap.project,
        currentLocale(),
        projectState.engineCatalog,
      );
      dom.inpRenameProjectTop.focus?.();
      dom.inpRenameProjectTop.select?.();
    }
  }

  function cancelTitlebarRenameEditor(restoreFocus = true): boolean {
    if (!titlebarRenaming) return false;
    if (titlebarRenameSaving) {
      // Do NOT claim an already-submitted rename was undone; collapse cleanly and show saving status.
      titlebarRenaming = false;
      syncTitlebarRenameUi();
      setTitlebarRenameFeedback(
        context.settings?.t ? context.settings.t("titlebar.renameSaving") : "保存中…",
        "muted",
      );
      if (restoreFocus) dom.btnRenameProjectTop?.focus?.();
      return true;
    }
    titlebarRenaming = false;
    titlebarRenameContext = null;
    setTitlebarRenameFeedback(null);
    syncTitlebarRenameUi();
    if (restoreFocus) {
      (dom.btnRenameProjectTop && !dom.btnRenameProjectTop.hidden
        ? dom.btnRenameProjectTop
        : dom.btnOpenProjectTop)?.focus?.();
    }
    return true;
  }

  function handleTitlebarRenameEscape(): boolean {
    if (!titlebarRenaming) return false;
    return cancelTitlebarRenameEditor(true);
  }

  function applyAuthoritativeRenameProjection(params: {
    projectId: string;
    workspaceDir: string;
    name: string;
    updatedAt: string;
    activeSnapshot?: StudioProjectSnapshot;
  }): void {
    const dirKey = normalizeRenameDirKey(params.workspaceDir);
    activeProjectNameGen += 1;
    committedRenamesByDir.set(dirKey, {
      projectId: params.projectId,
      name: params.name,
      updatedAt: params.updatedAt,
      appliedAtListSeq: managedProjectsRefreshSeq,
      activeNameGen: activeProjectNameGen,
    });

    if (
      params.activeSnapshot &&
      projectState.snapshot?.projectSessionId === params.activeSnapshot.projectSessionId
    ) {
      creationTitle = null;
      const current = projectState.snapshot;
      // Preserve live activeTurn, preview, syncState, Composer, and sliders while applying the new name!
      projectState.snapshot =
        params.activeSnapshot.pointers.casVersion > current.pointers.casVersion
          ? params.activeSnapshot
          : {
              ...current,
              project: {
                ...current.project,
                name: params.name,
              },
              pointers: {
                ...current.pointers,
                updatedAt:
                  params.updatedAt > current.pointers.updatedAt
                    ? params.updatedAt
                    : current.pointers.updatedAt,
              },
            };
    }

    let updatedList = false;
    projectState.managedProjects = projectState.managedProjects.map((item) => {
      if (normalizeRenameDirKey(item.workspaceDir) !== dirKey || item.projectId !== params.projectId) {
        return item;
      }
      updatedList = true;
      return {
        ...item,
        name: params.name,
        updatedAt: params.updatedAt > item.updatedAt ? params.updatedAt : item.updatedAt,
      };
    });
    if (updatedList) {
      writeCachedRailProjects(projectState.managedProjects);
    }

    shell.updateStatusChrome();
    renderRail();
    welcomeOriginal.refreshRecoveryView();
    const hubOpen = Boolean(dom.projectsHubModal?.classList?.contains("open"));
    void refreshManagedProjects(
      hubOpen ? { mode: "full", includeDiskBytes: true } : { mode: "rail" },
    );
  }

  async function commitProjectRename(target: {
    projectId: string;
    projectSessionId?: string;
    workspaceDir: string;
    expectedName: string;
    isActive: boolean;
    rawName: string;
  }): Promise<
    | { ok: true; unchanged: boolean; name: string }
    | { ok: false; message: string; isConflict?: boolean; busy?: boolean }
  > {
    const validated = validateManualProjectName(target.rawName);
    if (!validated.ok) {
      return { ok: false, message: formatManualNameValidationError(validated.code) };
    }
    const nextName = validated.name;
    if (nextName === target.expectedName) {
      return { ok: true, unchanged: true, name: nextName };
    }
    const flightKey = `${target.projectId}:${normalizeRenameDirKey(target.workspaceDir)}`;
    if (inFlightRenameKeys.has(flightKey)) {
      return {
        ok: false,
        message: context.settings?.t ? context.settings.t("titlebar.renameSaving") : "保存中…",
        busy: true,
      };
    }
    inFlightRenameKeys.add(flightKey);
    try {
      const stillActive =
        target.isActive &&
        Boolean(target.projectSessionId) &&
        projectState.snapshot?.projectSessionId === target.projectSessionId &&
        projectState.snapshot?.project.projectId === target.projectId;
      if (target.isActive && !stillActive) {
        return { ok: false, message: formatRenameErrorMessage(new Error("Project session has changed")) };
      }
      if (stillActive && target.projectSessionId) {
        const updated = await desktop.renameProject({
          projectId: target.projectId,
          projectSessionId: target.projectSessionId,
          name: nextName,
          expectedName: target.expectedName,
        });
        applyAuthoritativeRenameProjection({
          projectId: updated.project.projectId,
          workspaceDir: updated.workspaceDir,
          name: updated.project.name,
          updatedAt: updated.pointers?.updatedAt ?? updated.project?.createdAt ?? new Date().toISOString(),
          activeSnapshot: updated,
        });
        return { ok: true, unchanged: false, name: updated.project.name };
      }

      const result = await desktop.renameProject({
        projectId: target.projectId,
        workspaceDir: target.workspaceDir,
        name: nextName,
        expectedName: target.expectedName,
      });
      const matchesCurrent =
        projectState.snapshot?.project.projectId === result.projectId &&
        normalizeRenameDirKey(projectState.snapshot.workspaceDir) ===
          normalizeRenameDirKey(result.workspaceDir);
      applyAuthoritativeRenameProjection({
        projectId: result.projectId,
        workspaceDir: result.workspaceDir,
        name: result.name,
        updatedAt: result.updatedAt,
        ...(matchesCurrent && projectState.snapshot
          ? {
              activeSnapshot: {
                ...projectState.snapshot,
                project: { ...projectState.snapshot.project, name: result.name },
                pointers: { ...projectState.snapshot.pointers, updatedAt: result.updatedAt },
              },
            }
          : {}),
      });
      return { ok: true, unchanged: false, name: result.name };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err ?? "");
      const code = typeof (err as { code?: unknown } | null)?.code === "string"
        ? String((err as { code: string }).code)
        : "";
      const isConflict =
        code === "RENAME_NAME_CONFLICT" ||
        code === "NAME_CONFLICT" ||
        /RENAME_NAME_CONFLICT|NAME_CONFLICT|项目名称已变更|name has changed|expectedName/i.test(raw);
      if (isConflict) {
        const refreshes: Promise<unknown>[] = [];
        if (target.isActive && target.projectSessionId) {
          refreshes.push(refreshSnapshot(target.projectSessionId, { skipWhileSwitching: true }));
        }
        refreshes.push(refreshManagedProjects({
          mode: dom.projectsHubModal?.classList?.contains("open") ? "full" : "rail",
        }));
        await Promise.all(refreshes);
      }
      return { ok: false, message: formatRenameErrorMessage(err), isConflict };
    } finally {
      inFlightRenameKeys.delete(flightKey);
    }
  }

  async function commitTitlebarRename(): Promise<void> {
    if (!titlebarRenaming || titlebarRenameSaving || !titlebarRenameContext || !dom.inpRenameProjectTop) return;
    const ctx = titlebarRenameContext;
    const rawValue = dom.inpRenameProjectTop.value;
    const validated = validateManualProjectName(rawValue);
    if (!validated.ok) {
      setTitlebarRenameFeedback(formatManualNameValidationError(validated.code), "error");
      dom.inpRenameProjectTop.focus?.();
      return;
    }
    if (validated.name === ctx.expectedName) {
      cancelTitlebarRenameEditor(true);
      return;
    }
    titlebarRenameSaving = true;
    setTitlebarRenameFeedback(
      context.settings?.t ? context.settings.t("titlebar.renameSaving") : "保存中…",
      "muted",
    );
    syncTitlebarRenameUi();
    try {
      const res = await commitProjectRename({
        projectId: ctx.projectId,
        projectSessionId: ctx.projectSessionId,
        workspaceDir: ctx.workspaceDir,
        expectedName: ctx.expectedName,
        isActive: true,
        rawName: rawValue,
      });
      titlebarRenameSaving = false;
      if (!res.ok) {
        if (res.busy) return;
        if (getSurface() === "workspace" && projectState.snapshot?.projectSessionId === ctx.projectSessionId) {
          titlebarRenaming = true;
          if (res.isConflict && projectState.snapshot) {
            titlebarRenameContext = { ...ctx, expectedName: projectState.snapshot.project.name };
          }
          syncTitlebarRenameUi();
          setTitlebarRenameFeedback(res.message, "error");
          dom.inpRenameProjectTop?.focus?.();
        } else {
          titlebarRenaming = false;
          titlebarRenameContext = null;
          setTitlebarRenameFeedback(null);
          syncTitlebarRenameUi();
        }
        return;
      }
      titlebarRenaming = false;
      titlebarRenameContext = null;
      syncTitlebarRenameUi();
      const savedMsg = context.settings?.t
        ? context.settings.t("titlebar.renameSuccess", { name: res.name })
        : `已重命名为「${res.name}」`;
      shell.showToast(savedMsg, 2400);
      if (getSurface() === "workspace" && projectState.snapshot?.projectSessionId === ctx.projectSessionId) {
        setTitlebarRenameFeedback(savedMsg, "saved", 2400);
        dom.btnOpenProjectTop?.focus?.();
      }
    } finally {
      titlebarRenameSaving = false;
      syncTitlebarRenameUi();
    }
  }

  const welcomeOriginal = createWelcomeOriginalController({
    anchorForm: dom?.welcomeHeroForm ?? null,
    inputEl: dom?.inpWelcomeHeroIdea ?? null,
    submitBtn: dom?.btnWelcomeHeroCreate ?? null,
    getLocale: () => context.settings?.getLocale?.() ?? "zh-CN",
    getAiFingerprint: getCurrentAiFingerprint,
    getHostSignature: () => cachedHostSignature,
    getManagedProjects: () => projectState.managedProjects,
    onCancelClick: () => cancelWelcomePreparation("button"),
    onRecoveryAction: handleWelcomeRecoveryAction,
    onInstantRecoveryAction: handleInstantRecoveryAction,
    isHomeDraftLoaded: (draft) => {
      // Home submits the undecorated idea with automatic style and engine selection.
      if (homeDraftId !== draft.creationId || dom.inpWelcomeHeroIdea?.value !== draft.rawPrompt ||
          draft.style !== null || draft.decoratedPrompt !== draft.rawPrompt ||
          resolveInstantOriginalPromptStart(draft.rawPrompt).engineId !== draft.engineId ||
          context.turns.isReadingDraftAttachments?.("home")) return false;
      const images = context.turns.getDraftAttachments?.("home");
      if (!images) return false;
      if (draft.attachmentState === "none") {
        return !draft.attachmentDraftKey && !draft.attachmentCount && !images.length;
      }
      if (draft.attachmentState !== "ready" || !draft.attachmentDraftKey ||
          !draft.attachmentCount || draft.attachmentCount !== images.length) return false;
      return loadWelcomeDraftAttachments(draft.attachmentDraftKey, { expectedCount: images.length })
        .then(saved => saved.ok && saved.attachments.every((item, index) => {
          const current = images[index];
          return current?.id === item.id && current.name === item.name &&
            current.mediaType === item.mediaType && current.dataUrl === item.dataUrl;
        }), () => false);
    },
    hasConflictingDraftOptions: () => Boolean(
      context.turns.getDraftAttachments?.("home").length ||
      context.turns.isReadingDraftAttachments?.("home"),
    ),
    onDraftCleared: (prev) => {
      if (prev.attachmentDraftKey && !isAttachmentKeyReferencedByAnyDraft(prev.attachmentDraftKey)) {
        void deleteWelcomeDraftAttachments(prev.attachmentDraftKey);
      }
    },
    onInstantDraftCleared: (prev) => {
      if (prev.attachmentDraftKey && !isAttachmentKeyReferencedByAnyDraft(prev.attachmentDraftKey)) {
        void deleteWelcomeDraftAttachments(prev.attachmentDraftKey);
      }
    },
  });

  function cancelWelcomePreparation(reason: WelcomeOriginalCancelReason = "other"): void {
    pendingWelcomeRequest = null;
    welcomeAiFingerprintInUse = undefined;
    const { cancelledRequestId } = welcomeOriginal.cancel(reason);
    if (cancelledRequestId) {
      void desktop.cancelEnhancePrompt?.({ requestId: cancelledRequestId }).catch(() => {});
    }
  }

  let showcase: ReturnType<typeof createHomeShowcase> | undefined;

  function syncWelcomeHeroIdeaPlaceholder(): void {
    const input = dom.inpWelcomeHeroIdea;
    if (!input || input.value) return;
    if (welcomeOriginal.getDraft() || welcomeOriginal.getLatestInstantDraft()) {
      input.placeholder = I18N_DICTIONARIES[currentLocale()]["home.heroPlaceholder"];
      return;
    }
    input.placeholder = showcase?.idea() ?? FIRST_FEATURE[currentLocale()][2];
  }

  // Dismiss and repeated restores can leave both the submit epoch and the saved record unchanged.
  function beginWelcomeRecovery(draft: InstantOriginalDraftRecord | WelcomeOriginalDraftRecord): () => boolean {
    const generation = ++welcomeRecoveryGeneration;
    const navGen = shell.getSurfaceNavGen?.();
    const epoch = welcomeOriginal.getEpoch();
    return () => {
      if (
        generation !== welcomeRecoveryGeneration ||
        getSurface() !== "home" ||
        shell.getSurfaceNavGen?.() !== navGen ||
        welcomeOriginal.getEpoch() !== epoch ||
        pendingWelcomeRequest ||
        welcomeOriginal.isBusy() ||
        shell.isAnyWriteRunning() ||
        projectState.projectSwitching
      ) return false;

      const live = draft.schemaVersion === 2 ? welcomeOriginal.getLatestInstantDraft() : welcomeOriginal.getDraft();
      if (
        !live || live.creationId !== draft.creationId || live.updatedAtMs !== draft.updatedAtMs ||
        live.rawPrompt !== draft.rawPrompt || live.decoratedPrompt !== draft.decoratedPrompt ||
        live.attachmentDraftKey !== draft.attachmentDraftKey || live.attachmentCount !== draft.attachmentCount
      ) return false;
      return draft.schemaVersion === 2
        ? live.schemaVersion === 2 && live.state === draft.state && live.attachmentState === draft.attachmentState
        : live.schemaVersion === 1 && live.stage === draft.stage;
    };
  }

  function handleInstantRecoveryAction(
    action: WelcomeOriginalRecoveryAction,
    draft: InstantOriginalDraftRecord,
    recoveryOpts?: { forceReplace?: boolean; dropMissingAttachments?: boolean },
  ): void {
    const canApply = beginWelcomeRecovery(draft);
    if (action === "dismiss") {
      if (homeDraftId === draft.creationId) homeDraftId = undefined;
      welcomeOriginal.dismissInstantDraft(draft.creationId);
      syncWelcomeHeroIdeaPlaceholder();
      return;
    }
    if (!canApply()) return;

    void (async () => {
      const matched = draft.projectId
        ? projectState.managedProjects.find((p) => !p.missing && p.projectId === draft.projectId)
        : projectState.managedProjects.find(
            (p) =>
              !p.missing &&
              draft.workspaceDir &&
              normalizeRenameDirKey(p.workspaceDir) === normalizeRenameDirKey(draft.workspaceDir),
          );
      if (action === "open_project") {
        const targetDir = matched?.workspaceDir ?? draft.workspaceDir;
        if (targetDir) {
          await openProjectByPath(targetDir, { resumeIfCurrent: true });
          return;
        }
      }
      let restoredAttachments: UserPromptImageAttachment[] = [];
      if (!recoveryOpts?.dropMissingAttachments && draft.attachmentCount) {
        if (!draft.attachmentDraftKey || draft.attachmentState === "failed") {
          welcomeOriginal.reportInstantRecoveryAttachmentIssue(action, draft, "storage_failed");
          return;
        }
        const loaded = await loadWelcomeDraftAttachments(draft.attachmentDraftKey, {
          expectedCount: draft.attachmentCount,
        }).catch(() => ({ ok: false, reason: "unavailable" } as const));
        if (!canApply()) return;
        if (!loaded.ok) {
          welcomeOriginal.reportInstantRecoveryAttachmentIssue(action, draft, loaded.reason);
          return;
        }
        restoredAttachments = loaded.attachments;
      }
      if (action === "restore_input") {
        restoringWelcomeDraft = true;
        try {
          if (context.turns.setDraftAttachments?.("home", restoredAttachments) === false) return;
          homeDraftId = draft.state === "awaiting_connection" ? draft.creationId : undefined;
          if (dom.inpWelcomeHeroIdea) {
            dom.inpWelcomeHeroIdea.value = draft.rawPrompt;
            autoResizeWelcomeHeroInput();
          }
        } finally {
          restoringWelcomeDraft = false;
        }
        welcomeOriginal.refreshRecoveryView();
        dom.inpWelcomeHeroIdea?.focus?.();
        return;
      }
      await welcomeSubmitHandler?.({
        instantDraft: draft,
        instantVerifyOnly: true,
        preserveHomeDraft: true,
        ...(restoredAttachments.length > 0 ? { attachments: restoredAttachments } : {}),
      });
    })();
  }

  function handleWelcomeRecoveryAction(
    action: WelcomeOriginalRecoveryAction,
    draft: WelcomeOriginalDraftRecord,
    recoveryOpts?: { forceReplace?: boolean; dropMissingAttachments?: boolean },
  ): void {
    const canApplyRecovery = beginWelcomeRecovery(draft);
    if (action === "dismiss") {
      welcomeOriginal.dismissDraft();
      syncWelcomeHeroIdeaPlaceholder();
      return;
    }
    if (!canApplyRecovery()) return;
    void (async () => {
      let restoredAttachments: UserPromptImageAttachment[] = [];
      const matched = draft.projectId
        ? projectState.managedProjects.find((p) => !p.missing && p.projectId === draft.projectId)
        : undefined;
      if (action === "open_project" && matched && matched.previewRev != null && matched.previewRev >= 1) {
        await welcomeSubmitHandler?.({ draft, reprepare: false, preserveHomeDraft: true });
        return;
      }
      if (draft.attachmentDraftKey && !recoveryOpts?.dropMissingAttachments) {
        const loaded = await loadWelcomeDraftAttachments(draft.attachmentDraftKey, {
          ...(draft.attachmentCount ? { expectedCount: draft.attachmentCount } : {}),
        }).catch(() => ({ ok: false, reason: "unavailable" } as const));
        if (!canApplyRecovery()) return;
        if (!loaded.ok) {
          welcomeOriginal.reportRecoveryAttachmentIssue(action, draft, loaded.reason);
          return;
        }
        restoredAttachments = loaded.attachments;
      }
      restoringWelcomeDraft = true;
      try {
        if (context.turns.setDraftAttachments?.("home", restoredAttachments) === false) return;
        homeDraftId = undefined;
        if (dom.inpWelcomeHeroIdea) {
          dom.inpWelcomeHeroIdea.value = draft.rawPrompt;
          autoResizeWelcomeHeroInput();
        }
      } finally {
        restoringWelcomeDraft = false;
      }
      if (action === "restore_input") {
        dom.inpWelcomeHeroIdea?.focus?.();
        return;
      }
      await welcomeSubmitHandler?.({
        draft,
        reprepare: action === "reprepare",
        ...(restoredAttachments.length > 0 ? { attachments: restoredAttachments } : {}),
      });
    })();
  }

  function closeWelcome(opts?: { preserveWelcomePrep?: boolean }): void {
    if (!opts?.preserveWelcomePrep) {
      cancelWelcomePreparation("leave");
    }
    if (shell.enterWorkspace && projectState.snapshot) {
      if (getSurface() !== "workspace") {
        shell.enterWorkspace({ tab: shellState.activeTab, preserveWelcomePrep: Boolean(opts?.preserveWelcomePrep) });
      }
    } else {
      dom.welcomeOverlay?.classList?.add("hidden");
    }
  }

  function canShowWorkspaceStage(): boolean {
    return getSurface() === "workspace" && shellState.activeTab === "game";
  }

  function suspendWorkspaceStageMount(): void {
    const mount = workspaceStageMount;
    if (mount) {
      deferredWorkspaceStage = { sessionId: mount.sessionId, announcePilotReady: mount.announcePilotReady };
      mount.controller.abort();
    }
  }

  function resumeWorkspaceStage(): void {
    const snap = projectState.snapshot;
    const deferred = deferredWorkspaceStage;
    if (!snap || deferred?.sessionId !== snap.projectSessionId || !canShowWorkspaceStage() ||
        workspaceStageMount || projectState.projectSwitching || shell.isAnyWriteRunning()) return;
    deferredWorkspaceStage = null;
    if (isLocalPlayablePilotProject(snap) && snap.pointers.previewRev === null) {
      void ensureLocalPilotReady(snap);
    } else {
      void mountWorkspaceStage(snap, deferred.announcePilotReady);
    }
  }

  const homeRecents = createHomeRecentsController({
    ...(dom?.homeResume && {
      resume: { container: dom.homeResume, button: dom.homeContinue, name: dom.homeResumeName },
    }),
    sectionEl: dom?.welcomeRecents,
    listEl: dom?.welcomeRecentsList,
    getSurface,
    getLocale: currentLocale,
    getManagedProjects: () => projectState.managedProjects,
    canLoadCovers: () => liveManagedProjectsLoaded,
    listHomeCovers: (opts) => desktop.listManagedProjects(opts).catch(() => null),
    onOpenProject: (proj) => {
      void openProjectByPath(proj.workspaceDir, { resumeIfCurrent: true });
    },
  });

  function renderRail(opts?: { notifyOrdinaryRefresh?: boolean }): void {
    homeRecents.render(opts);
    if (dom.projectsHubModal?.classList?.contains("open")) {
      renderProjectsHubGrid();
    }
  }

  function setProjectCoverImage(img: HTMLImageElement, src: string, skeletonId: string, onError: () => void): void {
    const fallback = resolveTemplateCoverImage({ skeletonId });
    img.addEventListener("error", () => {
      if (fallback && img.getAttribute("src") !== fallback) {
        img.src = fallback;
      } else {
        onError();
      }
    });
    img.src = src;
  }

  function renderWelcomeRecents(): void {
    homeRecents.render();
  }

  function renderStoragePopoverSection(): void {
    const snap = projectState.snapshot;
    const usage = localState.storageUsage;
    dom.bridgeCasSection.classList.toggle("hidden", !snap);
    if (!snap) return;
    if (!usage) {
      dom.bridgeCasSize.textContent = "统计中…";
      dom.bridgeCasDetail.textContent = "已自动节省重复文件空间（历史版本随时可回退）";
      dom.btnBridgePruneCache.disabled = true;
      return;
    }
    dom.bridgeCasSize.textContent = formatBytes(usage.totalBytes);
    dom.bridgeCasDetail.textContent = `历史快照 ${usage.sourceSnapshotCount} 个 · 构建缓存 ${usage.artifactCount} 份 · 可清理释放约 ${formatBytes(usage.reclaimableBytes)}`;
    dom.btnBridgePruneCache.disabled =
      shell.isAnyWriteRunning() || localState.pruningStorageSessionId === snap.projectSessionId;
  }

  async function refreshStorageUsage(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) {
      localState.storageUsage = null;
      renderStoragePopoverSection();
      return;
    }
    const origSessionId = snap.projectSessionId;
    if (localState.pruningStorageSessionId === origSessionId) return;
    const request = ++localState.storageRequest;
    const isCurrent = () =>
      projectState.snapshot?.projectSessionId === origSessionId && localState.storageRequest === request;
    try {
      const usage = await desktop.getProjectStorageStats({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
      });
      if (!isCurrent()) return;
      localState.storageUsage = usage;
    } catch {
      if (!isCurrent()) return;
      localState.storageUsage = null;
    }
    renderStoragePopoverSection();
  }

  async function handlePruneProjectCache(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || shell.isAnyWriteRunning()) return;
    const origSessionId = snap.projectSessionId;
    if (localState.pruningStorageSessionId === origSessionId) return;
    localState.pruningStorageSessionId = origSessionId;
    ++localState.storageRequest;
    dom.btnBridgePruneCache.disabled = true;
    try {
      const res = await desktop.pruneProjectCache({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
      });
      if (projectState.snapshot?.projectSessionId !== origSessionId) return;
      localState.storageUsage = res.usageAfter;
      renderStoragePopoverSection();
      await refreshManagedProjects();
      if (projectState.snapshot?.projectSessionId !== origSessionId) return;
      shell.showToast(
        res.freedBytes > 0
          ? `已释放 ${formatBytes(res.freedBytes)} 缓存（所有历史版本仍可随时按需回退）`
          : "当前项目缓存已处于最精简状态",
        3600,
      );
    } catch (err) {
      if (projectState.snapshot?.projectSessionId === origSessionId) {
        shell.showToast(
          tHub("hub.toastPruneFailed", { reason: err instanceof Error ? err.message : String(err) }),
          4000,
        );
      }
    } finally {
      if (localState.pruningStorageSessionId === origSessionId) {
        localState.pruningStorageSessionId = null;
      }
      if (projectState.snapshot?.projectSessionId === origSessionId) {
        renderStoragePopoverSection();
      }
    }
  }

  function openProjectsHub(): void {
    cancelWelcomePreparation();
    closeHubCardMenu();
    localState.hubConfirmDeleteDir = null;
    localState.hubRenamingProjectId = null;
    localState.hubRenamingWorkspaceDir = null;
    localState.hubRenameDraft = null;
    localState.hubRenameError = null;
    localState.hubRenameContext = null;
    dom.projectsHubModal.classList.add("open");
    dom.projectsHubModal.setAttribute("aria-hidden", "false");
    renderProjectsHubGrid();
    const myHubSeq = ++hubBackfillSeq;
    const needsCoverStageFirst =
      !liveManagedProjectsLoaded ||
      projectState.managedProjects.some((p) => !p.missing && p.coverDataUrl === null);
    void (async () => {
      if (needsCoverStageFirst) {
        await refreshManagedProjects({ mode: "full", includeDiskBytes: false });
        if (myHubSeq !== hubBackfillSeq || !dom.projectsHubModal.classList.contains("open")) return;
      }
      await refreshManagedProjects({ mode: "full", includeDiskBytes: true });
    })();
  }

  function closeProjectsHub(): void {
    hubBackfillSeq += 1;
    closeHubCardMenu();
    localState.hubConfirmDeleteDir = null;
    localState.hubRenamingProjectId = null;
    localState.hubRenamingWorkspaceDir = null;
    localState.hubRenameDraft = null;
    localState.hubRenameError = null;
    localState.hubRenameContext = null;
    dom.projectsHubModal.classList.remove("open");
    dom.projectsHubModal.setAttribute("aria-hidden", "true");
  }

  function syncProjectsHubEngineFilterPills(): void {
    const showGodotFilter = isGodotVisible() || projectState.managedProjects.some((p) => p.engineId === "godot-4");
    const godotPill = dom.hubFilterPills?.querySelector<HTMLButtonElement>('[data-engine-filter="godot-4"]');
    if (godotPill) {
      godotPill.classList.toggle("hidden", !showGodotFilter);
    }
    if (!showGodotFilter && localState.hubEngineFilter === "godot-4") {
      localState.hubEngineFilter = "all";
      for (const b of dom.hubFilterPills?.querySelectorAll<HTMLButtonElement>(".filter-pill") ?? []) {
        b.classList.toggle("active", b.dataset.engineFilter === "all");
      }
    }
  }

  function formatHubRevText(proj: ManagedProjectSummary): string {
    const engineLabel = engineDisplayName(proj.engineId);
    if (!proj.previewRev) {
      return `${engineLabel} · ${tHub("hub.noV1Yet")}`;
    }
    const revCount = proj.revisionCount ?? 1;
    const revSummary = tHub(revCount === 1 ? "hub.revSummaryOne" : "hub.revSummaryMany", {
      rev: proj.previewRev,
      count: revCount,
    });
    return `${engineLabel} · ${revSummary}`;
  }

  function formatHubSizeText(proj: ManagedProjectSummary): string {
    const sizeLabel = proj.missing
      ? formatBytes(proj.diskBytes ?? 0)
      : proj.diskBytes === undefined
        ? tHub("hub.sizeCalculating")
        : formatBytes(proj.diskBytes);
    const relTime = formatRelativeTime(proj.updatedAt, currentLocale());
    return relTime ? `${sizeLabel} · ${relTime}` : sizeLabel;
  }

  function applyHubCardCover(handle: HubCardHandle, proj: ManagedProjectSummary, hubCoverSrc: string | null): void {
    if (proj.missing || handle.coverSrc === hubCoverSrc) return;
    if (handle.coverImg) {
      handle.coverImg.remove?.();
      handle.coverImg = null;
    }
    handle.coverSrc = hubCoverSrc;
    if (hubCoverSrc) {
      const img = document.createElement("img");
      setProjectCoverImage(img, hubCoverSrc, proj.skeletonId, () => {
        img.remove?.();
        if (handle.coverImg === img) {
          handle.coverImg = null;
          handle.coverSrc = null;
        }
      });
      img.alt = proj.name;
      if (handle.cover.firstChild && typeof handle.cover.insertBefore === "function") {
        handle.cover.insertBefore(img, handle.cover.firstChild);
      } else {
        handle.cover.appendChild(img);
      }
      handle.coverImg = img;
    }
  }

  function buildHubProjectCard(
    proj: ManagedProjectSummary,
    isActive: boolean,
    modeKey: string,
    hubCoverSrc: string | null,
  ): HubCardHandle {
    const card = document.createElement("div");
    card.className = `proj-card${isActive ? " active" : ""}`;
    card.dataset.hubProjectDir = proj.workspaceDir;

    const cover = document.createElement("div");
    cover.className = "proj-cover";
    cover.setAttribute("data-engine", proj.engineId);
    if (proj.missing) {
      cover.classList.add("is-missing");
      const hint = document.createElement("span");
      hint.textContent = tHub("hub.chooseMovedFolder");
      cover.append(createHubIconSvg("reveal"), hint);
    }
    card.appendChild(cover);

    const body = document.createElement("div");
    body.className = "proj-card-body";

    let titleEl: HTMLDivElement | null = null;
    const revSpan = document.createElement("span");
    revSpan.textContent = formatHubRevText(proj);
    const sizeSpan = document.createElement("span");
    sizeSpan.textContent = formatHubSizeText(proj);

    const handle: HubCardHandle = {
      proj,
      card,
      cover,
      coverImg: null,
      coverSrc: null,
      titleEl: null,
      revSpan,
      sizeSpan,
      modeKey,
    };

    applyHubCardCover(handle, proj, hubCoverSrc);

    const isHubCardRenaming =
      !proj.missing &&
      (localState.hubRenamingWorkspaceDir === proj.workspaceDir ||
        (isActive && localState.hubRenamingProjectId === proj.projectId));

    if (isHubCardRenaming) {
      const renameWrap = document.createElement("div");
      renameWrap.className = "proj-rename-wrap";
      const renameRow = document.createElement("div");
      renameRow.className = "proj-rename-row";
      const inp = document.createElement("input");
      inp.className = "text-field";
      inp.value = localState.hubRenameDraft ?? proj.name;
      inp.maxLength = 80;
      inp.setAttribute("aria-label", tHub("titlebar.renameInputAria"));
      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "primary-btn";
      saveBtn.textContent = tHub("titlebar.renameSave");
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "outline-btn";
      cancelBtn.textContent = tHub("titlebar.renameCancel");
      const feedbackEl = document.createElement("div");
      feedbackEl.className = `proj-rename-feedback${localState.hubRenameError ? " is-error" : ""}`;
      feedbackEl.setAttribute("role", "status");
      feedbackEl.setAttribute("aria-live", "polite");
      feedbackEl.textContent = localState.hubRenameError ?? "";
      feedbackEl.hidden = !localState.hubRenameError;

      let hubSaving = false;
      let hubImeComposing = false;
      const renameTarget = localState.hubRenameContext ?? {
        projectId: proj.projectId,
        ...(isActive && projectState.snapshot ? { projectSessionId: projectState.snapshot.projectSessionId } : {}),
        workspaceDir: proj.workspaceDir,
        expectedName: proj.name,
        isActive,
      };

      const clearHubRenameState = () => {
        localState.hubRenamingProjectId = null;
        localState.hubRenamingWorkspaceDir = null;
        localState.hubRenameDraft = null;
        localState.hubRenameError = null;
        localState.hubRenameContext = null;
      };

      const commitRename = async () => {
        if (hubSaving) return;
        const rawVal = inp.value;
        localState.hubRenameDraft = rawVal;
        const validated = validateManualProjectName(rawVal);
        if (!validated.ok) {
          const msg = formatManualNameValidationError(validated.code);
          localState.hubRenameError = msg;
          feedbackEl.textContent = msg;
          feedbackEl.classList.add("is-error");
          feedbackEl.hidden = false;
          inp.focus?.();
          return;
        }
        if (validated.name === renameTarget.expectedName) {
          clearHubRenameState();
          renderProjectsHubGrid();
          return;
        }
        hubSaving = true;
        inp.disabled = true;
        saveBtn.disabled = true;
        feedbackEl.classList.remove("is-error");
        feedbackEl.textContent = context.settings?.t ? context.settings.t("titlebar.renameSaving") : "保存中…";
        feedbackEl.hidden = false;
        try {
          const res = await commitProjectRename({
            projectId: renameTarget.projectId,
            ...(renameTarget.projectSessionId ? { projectSessionId: renameTarget.projectSessionId } : {}),
            workspaceDir: renameTarget.workspaceDir,
            expectedName: renameTarget.expectedName,
            isActive: renameTarget.isActive,
            rawName: rawVal,
          });
          if (localState.hubRenameContext !== renameTarget) return;
          if (!res.ok) {
            if (res.busy) return;
            localState.hubRenameDraft = rawVal;
            localState.hubRenameError = res.message;
            if (res.isConflict) {
              const latestProj = projectState.managedProjects.find(
                (p) => normalizeRenameDirKey(p.workspaceDir) === normalizeRenameDirKey(renameTarget.workspaceDir),
              );
              if (latestProj) {
                renameTarget.expectedName = latestProj.name;
                if (localState.hubRenameContext) {
                  localState.hubRenameContext.expectedName = latestProj.name;
                }
              }
            }
            feedbackEl.textContent = res.message;
            feedbackEl.classList.add("is-error");
            feedbackEl.hidden = false;
            shell.showToast(res.message, 3600);
            inp.disabled = false;
            saveBtn.disabled = false;
            inp.focus?.();
            return;
          }
          clearHubRenameState();
          renderProjectsHubGrid();
          shell.showToast(
            context.settings?.t
              ? context.settings.t("titlebar.renameSuccess", { name: res.name })
              : `项目已重命名为「${res.name}」`,
          );
        } finally {
          hubSaving = false;
          inp.disabled = false;
          saveBtn.disabled = false;
        }
      };
      inp.addEventListener("input", () => {
        localState.hubRenameDraft = inp.value;
      });
      inp.addEventListener("compositionstart", () => {
        hubImeComposing = true;
      });
      inp.addEventListener("compositionend", () => {
        hubImeComposing = false;
      });
      saveBtn.addEventListener("click", () => void commitRename());
      cancelBtn.addEventListener("click", () => {
        if (hubSaving) {
          feedbackEl.textContent = context.settings?.t ? context.settings.t("titlebar.renameSaving") : "保存中…";
          feedbackEl.hidden = false;
          return;
        }
        clearHubRenameState();
        renderProjectsHubGrid();
      });
      inp.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          if (
            isComposerImeActive({
              isComposing: ev.isComposing,
              keyCode: ev.keyCode,
              imeComposingState: hubImeComposing,
            })
          ) {
            return;
          }
          ev.preventDefault();
          void commitRename();
        }
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          if (hubSaving) {
            feedbackEl.textContent = context.settings?.t ? context.settings.t("titlebar.renameSaving") : "保存中…";
            feedbackEl.hidden = false;
            return;
          }
          clearHubRenameState();
          renderProjectsHubGrid();
        }
      });
      renameRow.append(inp, saveBtn, cancelBtn);
      renameWrap.append(renameRow, feedbackEl);
      body.appendChild(renameWrap);
    } else {
      const displayName = resolveDisplayedProjectName(proj, currentLocale(), projectState.engineCatalog);
      titleEl = document.createElement("div");
      titleEl.className = "proj-card-title";
      titleEl.textContent = displayName;
      titleEl.title = displayName;
      const heading = document.createElement("div");
      heading.className = "proj-card-heading";
      heading.appendChild(titleEl);
      if (proj.missing || isActive || proj.isExternal) {
        const status = document.createElement("span");
        status.className = "proj-card-status";
        status.textContent = tHub(proj.missing ? "hub.badgeMissing" : isActive ? "hub.badgeCurrent" : "hub.badgeExternal");
        heading.appendChild(status);
      }
      body.appendChild(heading);
      handle.titleEl = titleEl;
    }

    const meta = document.createElement("div");
    meta.className = "proj-card-meta";
    meta.append(revSpan, sizeSpan);
    body.appendChild(meta);

    const pathEl = document.createElement("div");
    pathEl.className = "proj-card-path";
    pathEl.textContent = proj.workspaceDir;
    pathEl.title = proj.workspaceDir;
    body.appendChild(pathEl);

    if (localState.hubConfirmDeleteDir === proj.workspaceDir) {
      const confirmRow = document.createElement("div");
      confirmRow.className = "proj-delete-confirm";
      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "danger-btn is-solid proj-confirm-danger-btn";
      confirmBtn.dataset.hubAction = "confirm-delete";
      confirmBtn.textContent = proj.missing ? tHub("hub.confirmRemoveEntry") : tHub("hub.confirmMoveToTrash");
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "outline-btn proj-confirm-cancel-btn";
      cancelBtn.dataset.hubAction = "cancel-delete";
      cancelBtn.textContent = tHub("hub.cancel");
      confirmBtn.addEventListener("click", async () => {
        const curProj = handle.proj;
        const closingActive = isActive && !projectState.projectSwitching &&
          projectState.snapshot?.project.projectId === curProj.projectId;
        if (closingActive) {
          projectState.projectSwitching = true;
          resetWorkspacePanels();
        }
        try {
          const res = await desktop.deleteProject({
            workspaceDir: curProj.workspaceDir,
            projectId: curProj.projectId,
            mode: curProj.missing ? "remove_recent" : "trash",
          });
          localState.hubConfirmDeleteDir = null;
          if (res.closedActive) {
            await resetToNoProjectState();
          }
          projectState.drafts.forget(curProj.projectId, curProj.workspaceDir);
          await refreshManagedProjects({ mode: "full", includeDiskBytes: true });
          shell.showToast(
            curProj.missing
              ? tHub("hub.toastRemovedRecent", { name: curProj.name })
              : tHub("hub.toastMovedToTrash", { name: curProj.name }),
          );
        } catch (err) {
          shell.showToast(
            tHub("hub.toastDeleteFailed", { reason: err instanceof Error ? err.message : String(err) }),
            4200,
          );
        } finally {
          if (closingActive) {
            projectState.projectSwitching = false;
            void context.skills.refreshProjectSkills(projectState.snapshot);
            if (shellState.activeTab === "code") void context.revisions.refreshCodeExplorer();
            if (shellState.activeTab === "assets") void context.assets.refreshWorkspaceMediaSection();
            shell.updateStatusChrome();
          }
        }
      });
      cancelBtn.addEventListener("click", () => {
        localState.hubConfirmDeleteDir = null;
        renderProjectsHubGrid();
      });
      confirmRow.append(confirmBtn, cancelBtn);
      body.appendChild(confirmRow);
    } else {
      const actions = document.createElement("div");
      actions.className = "proj-card-actions";
      if (proj.missing) {
        const locateBtn = document.createElement("button");
        locateBtn.type = "button";
        locateBtn.className = "proj-open-btn";
        locateBtn.dataset.hubAction = "open-folder";
        locateBtn.textContent = tHub("welcome.openFolder");
        // Use the same picker and navigation guards as the hub toolbar.
        locateBtn.addEventListener("click", () => dom.btnHubOpenFolder.click());
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "proj-remove-btn";
        removeBtn.dataset.hubAction = "delete";
        removeBtn.textContent = tHub("hub.actionRemoveEntry");
        removeBtn.addEventListener("click", () => {
          closeHubCardMenu();
          localState.hubConfirmDeleteDir = handle.proj.workspaceDir;
          renderProjectsHubGrid();
        });
        actions.append(locateBtn, removeBtn);
      } else {
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "proj-open-btn";
        openBtn.dataset.hubAction = "open";
        openBtn.textContent = isActive ? tHub("hub.actionContinue") : tHub("hub.actionOpen");
        openBtn.addEventListener("click", () => {
          closeProjectsHub();
          void openProjectByPath(handle.proj.workspaceDir, { resumeIfCurrent: true });
        });
        actions.appendChild(openBtn);

        const moreWrap = document.createElement("div");
        moreWrap.className = "proj-card-more-wrap";

        const moreBtn = document.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "proj-more-btn";
        moreBtn.dataset.hubCardMenu = "true";
        moreBtn.title = tHub("hub.actionMore");
        moreBtn.setAttribute("aria-label", tHub("hub.actionMore"));
        moreBtn.setAttribute("aria-haspopup", "menu");
        moreBtn.setAttribute("aria-expanded", "false");
        moreBtn.appendChild(createHubIconSvg("more"));

        const menu = document.createElement("div");
        menu.className = "proj-card-menu hidden";
        menu.dataset.hubCardMenuPanel = "true";
        menu.setAttribute("aria-label", tHub("hub.actionMore"));

        const makeMenuItem = (
          iconKind: "rename" | "clone" | "reveal" | "prune" | "trash",
          label: string,
          action: string,
          danger = false,
        ) => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = danger ? "proj-card-menu-item is-danger" : "proj-card-menu-item";
          btn.dataset.hubAction = action;
          btn.appendChild(createHubIconSvg(iconKind));
          const span = document.createElement("span");
          span.textContent = label;
          btn.appendChild(span);
          return btn;
        };

        const renameBtn = makeMenuItem("rename", tHub("hub.actionRename"), "rename");
        renameBtn.addEventListener("click", () => {
          closeHubCardMenu();
          const curProj = handle.proj;
          const activeNow =
            !curProj.missing &&
            projectState.snapshot?.workspaceDir === curProj.workspaceDir &&
            projectState.snapshot?.project.projectId === curProj.projectId;
          localState.hubRenamingProjectId = curProj.projectId;
          localState.hubRenamingWorkspaceDir = curProj.workspaceDir;
          localState.hubRenameDraft = curProj.name;
          localState.hubRenameError = null;
          localState.hubRenameContext = {
            projectId: curProj.projectId,
            ...(activeNow && projectState.snapshot
              ? { projectSessionId: projectState.snapshot.projectSessionId }
              : {}),
            workspaceDir: curProj.workspaceDir,
            expectedName: curProj.name,
            isActive: activeNow,
          };
          renderProjectsHubGrid();
          const cardEl = hubCardCache.get(curProj.workspaceDir)?.card;
          const inputEl = cardEl?.querySelector?.<HTMLInputElement>(".proj-rename-row input");
          inputEl?.focus?.();
          inputEl?.select?.();
        });
        menu.appendChild(renameBtn);

        const dupBtn = makeMenuItem("clone", tHub("hub.actionClone"), "clone");
        dupBtn.addEventListener("click", async () => {
          closeHubCardMenu();
          const curProj = handle.proj;
          dupBtn.disabled = true;
          try {
            const copyName = tHub("hub.cloneCopyName", { name: curProj.name.slice(0, 68) });
            await desktop.duplicateProject({
              sourceWorkspaceDir: curProj.workspaceDir,
              newName: copyName,
            });
            await refreshManagedProjects({ mode: "full", includeDiskBytes: true });
            shell.showToast(tHub("hub.toastCloned", { name: copyName }));
          } catch (err) {
            shell.showToast(
              tHub("hub.toastCloneFailed", { reason: err instanceof Error ? err.message : String(err) }),
              4200,
            );
          } finally {
            dupBtn.disabled = false;
          }
        });
        menu.appendChild(dupBtn);

        const revealLabel = tHub(isMacPlatform() ? "hub.actionRevealFinder" : "hub.actionRevealFolder");
        const revealBtn = makeMenuItem("reveal", revealLabel, "reveal");
        revealBtn.addEventListener("click", () => {
          closeHubCardMenu();
          void desktop.revealProjectInFolder({ workspaceDir: handle.proj.workspaceDir }).catch((err) => {
            shell.showToast(
              tHub("hub.toastRevealFailed", { reason: err instanceof Error ? err.message : String(err) }),
            );
          });
        });
        menu.appendChild(revealBtn);

        if (isActive) {
          const pruneBtn = makeMenuItem("prune", tHub("hub.actionClearCache"), "prune");
          pruneBtn.addEventListener("click", () => {
            closeHubCardMenu();
            void handlePruneProjectCache();
          });
          menu.appendChild(pruneBtn);
        }

        const sep = document.createElement("div");
        sep.className = "proj-card-menu-sep";
        sep.setAttribute("role", "separator");
        menu.appendChild(sep);

        const delBtn = makeMenuItem("trash", tHub("hub.actionMoveToTrash"), "delete", true);
        delBtn.addEventListener("click", () => {
          closeHubCardMenu();
          localState.hubConfirmDeleteDir = handle.proj.workspaceDir;
          renderProjectsHubGrid();
        });
        menu.appendChild(delBtn);

        moreBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          ensureHubMenuGlobalListeners();
          openHubCardMenu(handle.proj.workspaceDir, card, moreBtn, menu);
        });

        moreWrap.append(moreBtn, menu);
        actions.appendChild(moreWrap);
      }
      body.appendChild(actions);
    }

    card.appendChild(body);
    return handle;
  }

  function renderProjectsHubGrid(): void {
    syncProjectsHubEngineFilterPills();
    const locale = currentLocale();
    const q = localState.hubSearch.trim().toLowerCase();
    const filtered = projectState.managedProjects
      .filter((p) => {
        if (localState.hubEngineFilter !== "all" && p.engineId !== localState.hubEngineFilter) return false;
        if (!q) return true;
        return (
          p.name.toLowerCase().includes(q) ||
          p.workspaceDir.toLowerCase().includes(q) ||
          p.engineId.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (localState.hubSort === "name") return a.name.localeCompare(b.name);
        if (localState.hubSort === "size") return (b.diskBytes ?? 0) - (a.diskBytes ?? 0);
        return Date.parse(b.updatedAt || "0") - Date.parse(a.updatedAt || "0");
      });

    const hasPendingDiskBytes = projectState.managedProjects.some(
      (p) => !p.missing && p.diskBytes === undefined,
    );
    const totalBytes = projectState.managedProjects.reduce((acc, p) => acc + (p.diskBytes ?? 0), 0);
    const totalSizeLabel = hasPendingDiskBytes
      ? localState.hubSort === "size"
        ? tHub("hub.sizeSorting")
        : tHub("hub.sizeCalculating")
      : formatBytes(totalBytes);
    const totalCount = projectState.managedProjects.length;
    dom.hubModalSub.textContent = tHub(totalCount === 1 ? "hub.subtitleOne" : "hub.subtitleMany", {
      count: totalCount,
      size: totalSizeLabel,
    });

    if (filtered.length === 0) {
      closeHubCardMenu();
      hubCardCache.clear();
      clearElementChildren(dom.hubProjectGrid);
      const empty = document.createElement("div");
      empty.className = "hub-empty";
      empty.textContent =
        projectState.managedProjects.length === 0
          ? tHub("hub.emptyNoProjects")
          : tHub("hub.emptyNoMatch");
      dom.hubProjectGrid.appendChild(empty);
      return;
    }

    const nextKeys = new Set(filtered.map((p) => p.workspaceDir));
    if (activeHubMenu && !nextKeys.has(activeHubMenu.dir)) {
      closeHubCardMenu();
    }
    for (const [dir, existing] of hubCardCache) {
      if (!nextKeys.has(dir)) {
        existing.card.remove?.();
        hubCardCache.delete(dir);
      }
    }

    // Remove non-card placeholders (e.g. `.hub-empty`) or stale detached children without touching live cards.
    const currentChildren = Array.from(dom.hubProjectGrid.children ?? []) as HTMLElement[];
    for (const child of currentChildren) {
      const key = child.dataset?.hubProjectDir;
      if (!key || !nextKeys.has(key)) {
        child.remove?.();
      }
    }

    const orderedCards: HTMLDivElement[] = [];
    for (const proj of filtered) {
      const isActive = proj.workspaceDir === projectState.snapshot?.workspaceDir && !proj.missing;
      const isRenaming =
        !proj.missing &&
        (localState.hubRenamingWorkspaceDir === proj.workspaceDir ||
          (isActive && localState.hubRenamingProjectId === proj.projectId));
      const isConfirmingDelete = localState.hubConfirmDeleteDir === proj.workspaceDir;
      const modeKey = `${isActive ? 1 : 0}|${proj.missing ? 1 : 0}|${proj.isExternal ? 1 : 0}|${isRenaming ? 1 : 0}|${isConfirmingDelete ? 1 : 0}|${proj.engineId}|${locale}`;
      const hubCoverSrc = resolveProjectCoverUrl({
        coverDataUrl: proj.coverDataUrl,
        previewImage: (proj as { previewImage?: string | null }).previewImage,
        skeletonId: proj.skeletonId,
      });

      const existing = hubCardCache.get(proj.workspaceDir);
      if (existing && existing.modeKey === modeKey) {
        existing.proj = proj;
        applyHubCardCover(existing, proj, hubCoverSrc);
        const displayName = resolveDisplayedProjectName(proj, currentLocale(), projectState.engineCatalog);
        if (existing.titleEl && existing.titleEl.textContent !== displayName) {
          existing.titleEl.textContent = displayName;
          existing.titleEl.title = displayName;
        }
        const nextRevText = formatHubRevText(proj);
        if (existing.revSpan.textContent !== nextRevText) {
          existing.revSpan.textContent = nextRevText;
        }
        const nextSizeText = formatHubSizeText(proj);
        if (existing.sizeSpan.textContent !== nextSizeText) {
          existing.sizeSpan.textContent = nextSizeText;
        }
        orderedCards.push(existing.card);
      } else {
        const nextHandle = buildHubProjectCard(proj, isActive, modeKey, hubCoverSrc);
        if (existing) {
          if (typeof existing.card.replaceWith === "function") {
            existing.card.replaceWith(nextHandle.card);
          } else {
            existing.card.remove?.();
          }
        }
        hubCardCache.set(proj.workspaceDir, nextHandle);
        orderedCards.push(nextHandle.card);
      }
    }

    // Reconcile child order incrementally: untouched cards in the same order are never re-inserted.
    for (let i = 0; i < orderedCards.length; i += 1) {
      const desired = orderedCards[i]!;
      const currentAtI = dom.hubProjectGrid.children?.[i];
      if (currentAtI === desired) continue;
      if (currentAtI && typeof dom.hubProjectGrid.insertBefore === "function") {
        dom.hubProjectGrid.insertBefore(desired, currentAtI);
      } else {
        dom.hubProjectGrid.appendChild(desired);
      }
    }
  }

  function getDefaultNewProjectName(
    engineId: "phaser-2d" | "three-3d" | "godot-4",
    mode: "blank" | "template",
    skeletonId?: string,
  ): string {
    const locale = currentLocale();
    const isEn = locale === "en-US";
    const matched = projectState.engineCatalog.find((e) => e.engineId === engineId);
    if (mode === "blank") {
      if (isEn) {
        if (matched?.blankProjectName) return matched.blankProjectName;
        if (engineId === "three-3d") return "My 3D Game";
        if (engineId === "godot-4") return "My Godot Game";
        return "My 2D Game";
      }
      if (engineId === "three-3d") return "我的 3D 游戏";
      if (engineId === "godot-4") return "我的 Godot 游戏";
      return "我的 2D 游戏";
    }
    const tpl = findCatalogTemplateBySkeleton(projectState.engineCatalog, skeletonId);
    if (tpl && tpl.engineId === engineId) return resolveLocalizedTemplateName(tpl, locale);
    const defaultTpl = findCatalogTemplateBySkeleton(projectState.engineCatalog, defaultSkeleton(engineId));
    if (defaultTpl) return resolveLocalizedTemplateName(defaultTpl, locale);
    if (matched?.defaultProjectName && isEn) return matched.defaultProjectName;
    if (engineId === "three-3d") return isEn ? STUDIO_ENGINE_CATALOG.find(item => item.engineId === engineId)!.defaultProjectName : "苇灯邮航";
    if (engineId === "godot-4") return isEn ? "Lantern Hopper" : "灯笼跳跃";
    return isEn ? "Pixel Dash" : "像素跃迁";
  }

  function getHarborPilotInitialPrompt(locale: string): string {
    const harborPilot = LOCAL_PLAYABLE_PILOTS[LOCAL_HARBOR_POST_SKELETON_ID];
    return locale === "en-US" ? harborPilot.welcomeExampleEn : harborPilot.welcomeExampleZh;
  }

  function selectableTemplatesForEngine(
    catalog: readonly StudioEngineCatalogItem[],
    engineId: StudioEngineCatalogItem["engineId"],
  ): StudioTemplateCatalogItem[] {
    return resolveTemplatesForEngine(catalog, engineId).filter(
      (item) => item.skeletonId !== LOCAL_HARBOR_POST_SKELETON_ID,
    );
  }

  function updateWelcomeTemplateCount(): void {
    const count = availableEngines().reduce((n, engine) =>
      n + selectableTemplatesForEngine(projectState.engineCatalog, engine.engineId).length, 0);
    dom.btnWelcomeStart.title = currentLocale() === "en-US" ? `All ${count} templates` : `全部 ${count} 套模板`;
  }

  function availableEngines(): readonly StudioEngineCatalogItem[] {
    const full = projectState.engineCatalog.length ? projectState.engineCatalog : STUDIO_ENGINE_CATALOG;
    return isGodotVisible() ? full : full.filter((item) => item.engineId !== "godot-4");
  }

  function defaultSkeleton(engineId: string): string {
    return (availableEngines().find(item => item.engineId === engineId) ?? STUDIO_ENGINE_CATALOG[0]!).defaultSkeletonId;
  }

  function renderNewProjectEngineCards(): void {
    const catalog = availableEngines();
    if (!isGodotVisible()) {
      if (localState.newProjEngineId === "godot-4") {
        localState.newProjEngineId = "phaser-2d";
        localState.newProjSkeletonId = defaultSkeleton("phaser-2d");
      }
      if (localState.newProjTemplateFilter === "godot-4") {
        localState.newProjTemplateFilter = "all";
      }
    }

    for (const btn of dom.newProjStarterGrid.querySelectorAll<HTMLButtonElement>("[data-starter-mode]")) {
      const selected = btn.dataset.starterMode === localState.newProjStarterMode;
      btn.classList.toggle("selected", selected);
      btn.setAttribute("aria-pressed", String(selected));
    }

    const isBlank = localState.newProjStarterMode === "blank";
    const modalCard = dom.newProjectModal.querySelector?.<HTMLElement>(".modal-card-new-proj");
    modalCard?.setAttribute("data-modal-starter-mode", localState.newProjStarterMode);
    const engineTemplates = selectableTemplatesForEngine(catalog, localState.newProjEngineId);
    if (!isBlank && !engineTemplates.some((t) => t.skeletonId === localState.newProjSkeletonId)) {
      localState.newProjSkeletonId = defaultSkeleton(localState.newProjEngineId);
    }

    const locale = currentLocale();
    const isEn = locale === "en-US";
    dom.inpNewProjName.placeholder = tNewProj("newProj.namePlaceholder", {
      name: getDefaultNewProjectName(localState.newProjEngineId, localState.newProjStarterMode, localState.newProjSkeletonId),
    });
    el("new-proj-template-badge").textContent = context.settings.isAiReady()
      ? tNewProj("newProj.badgePlayable")
      : tNewProj("newProj.badgeRecommended");
    el("new-proj-engine-label").textContent = isBlank
      ? tNewProj("newProj.chooseEngine")
      : tNewProj("newProj.filterByEngine");

    clearElementChildren(dom.newProjEngineGrid);
    dom.newProjEngineGrid.classList.toggle("template-engine-filters", !isBlank);
    const templates = catalog.flatMap((item) => selectableTemplatesForEngine(catalog, item.engineId));
    if (!isBlank) {
      const filters = [
        { id: "all" as const, label: tNewProj("newProj.filterAll", { count: templates.length }) },
        ...catalog.map((item) => ({
          id: item.engineId,
          label: `${item.displayName} (${selectableTemplatesForEngine(catalog, item.engineId).length})`,
        })),
      ];
      for (const { id, label } of filters) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.templateEngine = id;
        const active = localState.newProjTemplateFilter === id;
        btn.className = `filter-pill${active ? " active" : ""}`;
        btn.setAttribute("aria-pressed", String(active));
        btn.textContent = label;
        btn.addEventListener("click", () => {
          if (active) return;
          localState.newProjTemplateFilter = id;
          if (id !== "all" && localState.newProjEngineId !== id) {
            localState.newProjEngineId = id;
            localState.newProjSkeletonId = defaultSkeleton(id);
            if (!localState.newProjNameEdited) {
              dom.inpNewProjName.value = getDefaultNewProjectName(id, "template", localState.newProjSkeletonId);
            }
          }
          renderNewProjectEngineCards();
          dom.newProjEngineGrid.querySelector<HTMLButtonElement>(`[data-template-engine="${id}"]`)?.focus();
        });
        dom.newProjEngineGrid.appendChild(btn);
      }
    }
    for (const item of isBlank ? catalog : []) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `engine-card${localState.newProjEngineId === item.engineId ? " selected" : ""}`;
      let badgeText = tNewProj("newProj.badgeZeroDeps");
      if (item.engineId === "godot-4") {
        if (settingsState.godotStatus?.available) {
          badgeText = tNewProj("newProj.badgeGodotReady", { version: settingsState.godotStatus.version ?? "4" });
        } else if (settingsState.godotStatus?.found && settingsState.godotStatus.problem === null) {
          badgeText = tNewProj("newProj.badgeGodotMissingTpl");
        } else {
          badgeText = tNewProj("newProj.badgeGodotNeeded");
        }
      }
      const head = document.createElement("div");
      head.className = "engine-card-head";
      const nameSpan = document.createElement("span");
      nameSpan.className = "engine-card-name";
      nameSpan.textContent = item.displayName;
      const badgeSpan = document.createElement("span");
      badgeSpan.className = "secret-badge";
      badgeSpan.textContent = badgeText;
      head.append(nameSpan, badgeSpan);
      const descSpan = document.createElement("span");
      descSpan.className = "engine-card-desc";
      descSpan.textContent = getNewProjectEngineBlankDescription(item);
      btn.append(head, descSpan);
      btn.addEventListener("click", () => {
        if (localState.newProjEngineId === item.engineId) return;
        localState.newProjEngineId = item.engineId;
        localState.newProjSkeletonId = item.defaultSkeletonId;
        if (!localState.newProjNameEdited) {
          dom.inpNewProjName.value = getDefaultNewProjectName(
            item.engineId,
            localState.newProjStarterMode,
            localState.newProjSkeletonId,
          );
        }
        renderNewProjectEngineCards();
      });
      dom.newProjEngineGrid.appendChild(btn);
    }

    dom.newProjTemplateSection.classList.toggle("hidden", isBlank);
    clearElementChildren(dom.newProjTemplateGrid);
    if (!isBlank) {
      const filter = localState.newProjTemplateFilter;
      const visibleTemplates = filter === "all" ? templates : selectableTemplatesForEngine(catalog, filter);
      el("new-proj-template-count").textContent = tNewProj("newProj.templateCount", { count: visibleTemplates.length });
      for (const tpl of visibleTemplates) {
        const isSelected = localState.newProjSkeletonId === tpl.skeletonId;
        const tile = document.createElement("div");
        tile.className = "pm-arcade-template-tile";
        const card = document.createElement("button");
        card.type = "button";
        card.dataset.skeletonId = tpl.skeletonId;
        card.className = `template-card pm-arcade-tpl-card${isSelected ? " selected" : ""}`;
        card.setAttribute("aria-pressed", String(isSelected));
        card.setAttribute("aria-description", isEn ? (tpl.taglineEn ?? tpl.tagline) : tpl.tagline);
        if (tpl.palette[0]) {
          card.style.setProperty("--tpl-accent", tpl.palette[0]);
        }

        const coverFrame = document.createElement("div");
        coverFrame.className = "pm-arcade-cover";
        const coverSrc = resolveTemplateCoverImage(tpl);
        const buildFallback = () => {
          const fb = document.createElement("div");
          fb.className = "welcome-remix-fallback-cover";
          const [c0, c1, c2] = tpl.palette;
          fb.style.background = `linear-gradient(135deg, ${c0} 0%, ${c1} 58%, ${c2} 100%)`;
          const fbTitle = document.createElement("span");
          fbTitle.className = "welcome-remix-fallback-title";
          fbTitle.textContent = isEn ? tpl.name : tpl.nameZh;
          fb.appendChild(fbTitle);
          return fb;
        };
        if (coverSrc) {
          const cover = document.createElement("img");
          cover.className = "template-card-cover pm-arcade-cover-img";
          cover.src = coverSrc;
          cover.alt = "";
          cover.loading = "lazy";
          cover.addEventListener("error", () => {
            cover.remove();
            if (!coverFrame.querySelector(".welcome-remix-fallback-cover")) {
              coverFrame.prepend(buildFallback());
            }
          });
          coverFrame.appendChild(cover);
        } else {
          coverFrame.appendChild(buildFallback());
        }

        // Apple Arcade hover scrim: concise tagline + pure white frosted Play Now capsule (zero corner badges)
        const scrim = document.createElement("div");
        scrim.className = "pm-arcade-hover-scrim";
        const hoverDesc = document.createElement("p");
        hoverDesc.className = "pm-arcade-hover-desc";
        hoverDesc.textContent = isEn ? (tpl.taglineEn ?? tpl.tagline) : tpl.tagline;
        const hoverActions = document.createElement("div");
        hoverActions.className = "pm-arcade-hover-actions";
        const playPill = document.createElement("button");
        playPill.type = "button";
        playPill.className = "pm-arcade-play-pill";
        playPill.setAttribute("aria-label", isEn ? `Play ${tpl.name}` : `立刻开玩《${tpl.nameZh}》`);
        playPill.textContent = isEn ? "▶ Play Now" : "▶ 立刻开玩";
        playPill.addEventListener("click", () => void handleCreateProjectFromModal(tpl));
        hoverActions.appendChild(playPill);
        scrim.append(hoverDesc, hoverActions);

        coverFrame.appendChild(createSelectedCheckBadge());

        // Quiet below-canvas Apple Arcade typography
        const metaWrap = document.createElement("div");
        metaWrap.className = "pm-arcade-meta";

        const top = document.createElement("div");
        top.className = "template-card-top pm-arcade-meta-row1";
        const title = document.createElement("span");
        title.className = "template-card-title pm-arcade-title";
        title.textContent = resolveLocalizedTemplateName(tpl, locale);

        const dimLabel = document.createElement("span");
        dimLabel.className = "pm-arcade-dim";
        dimLabel.textContent = engineShortDimensionLabel(tpl.engineId);
        top.append(title, dimLabel);

        const metaRow2 = document.createElement("div");
        metaRow2.className = "template-card-meta pm-arcade-meta-row2";
        const genreSpan = document.createElement("span");
        const rawGenre = isEn ? (tpl.genreEn ?? tpl.genre) : tpl.genre;
        genreSpan.textContent = rawGenre;
        const dot = document.createElement("span");
        dot.className = "pm-arcade-meta-dot";
        dot.setAttribute("aria-hidden", "true");
        dot.textContent = "·";
        const engineTag = document.createElement("span");
        engineTag.className = "pm-arcade-engine-text";
        const minimum = minimumGodotVersionForTemplate(tpl.skeletonId);
        const godotStatus = settingsState.godotStatus;
        engineTag.textContent =
          tpl.engineId === "godot-4" &&
          (!godotStatus?.available || !meetsGodotMinimumVersion(godotStatus.version, minimum))
            ? tNewProj("newProj.godotTemplateNeeds", { version: minimum })
            : engineDisplayName(tpl.engineId);
        metaRow2.append(genreSpan, dot, engineTag);

        metaWrap.append(top, metaRow2);
        card.append(coverFrame, metaWrap);

        card.addEventListener("click", () => {
          localState.newProjEngineId = tpl.engineId;
          localState.newProjSkeletonId = tpl.skeletonId;
          if (!localState.newProjNameEdited) {
            dom.inpNewProjName.value = resolveLocalizedTemplateName(tpl, currentLocale());
          }
          renderNewProjectEngineCards();
          dom.newProjTemplateGrid.querySelector<HTMLButtonElement>(".template-card.selected")?.focus();
        });
        card.addEventListener("dblclick", () => {
          localState.newProjEngineId = tpl.engineId;
          localState.newProjSkeletonId = tpl.skeletonId;
          if (!localState.newProjNameEdited) {
            dom.inpNewProjName.value = resolveLocalizedTemplateName(tpl, currentLocale());
          }
          void handleCreateProjectFromModal();
        });
        tile.append(card, scrim);
        dom.newProjTemplateGrid.appendChild(tile);
      }

      dom.newProjTemplateGrid.appendChild(
        createBlankStartCard({
          locale,
          onClick: () => {
            localState.newProjStarterMode = "blank";
            if (!localState.newProjNameEdited) {
              dom.inpNewProjName.value = getDefaultNewProjectName(
                localState.newProjEngineId,
                "blank",
                "blank",
              );
            }
            renderNewProjectEngineCards();
            dom.inpNewProjName.focus();
          },
        }),
      );
    }

    dom.btnConfirmNewProj.textContent = newProjectCreatePending
      ? tNewProj("newProj.creating")
      : isBlank
        ? tNewProj("newProj.confirmBlank")
        : tNewProj("newProj.confirmTemplate");
    const activeTpl = engineTemplates.find((t) => t.skeletonId === localState.newProjSkeletonId);
    const activeTplLabel = isEn
      ? (activeTpl?.name ?? tNewProj("newProj.templateFallbackName"))
      : (activeTpl?.nameZh ?? tNewProj("newProj.templateFallbackName"));
    dom.newProjFootHint.textContent = isBlank
      ? localState.newProjEngineId === "godot-4"
        ? tNewProj("newProj.footBlankGodot")
        : context.settings.isAiReady()
          ? tNewProj("newProj.footBlankReady")
          : tNewProj("newProj.footBlankNoAi")
      : localState.newProjEngineId === "godot-4"
        ? tNewProj("newProj.footTemplateGodot", {
            name: activeTpl?.name ?? tNewProj("newProj.templateFallbackName"),
            version: minimumGodotVersionForTemplate(activeTpl?.skeletonId),
          })
        : activeTpl?.aspect === "9:16"
          ? tNewProj("newProj.footTemplatePortrait", { name: activeTplLabel })
          : tNewProj("newProj.footTemplateReady", { name: activeTplLabel });
  }

  function updateNewProjectLocationUi(): void {
    dom.radLocManaged.checked = !localState.newProjUseCustomDir;
    dom.radLocCustom.checked = localState.newProjUseCustomDir;
    dom.btnPickNewProjDir.classList.toggle("hidden", !localState.newProjUseCustomDir);
    if (localState.newProjUseCustomDir) {
      dom.inpNewProjDir.value = localState.newProjCustomDir;
      dom.inpNewProjDir.placeholder = tNewProj("newProj.locCustomPlaceholder");
      dom.newProjLocSummary.textContent = localState.newProjCustomDir
        ? tNewProj("newProj.locCustomSummary", { path: localState.newProjCustomDir })
        : tNewProj("newProj.locCustomPending");
    } else {
      dom.inpNewProjDir.value = shellState.desktopInfo?.managedProjectsRoot ?? "Documents/PressMakeProjects";
      dom.inpNewProjDir.placeholder = tNewProj("newProj.locManagedPlaceholder");
      dom.newProjLocSummary.textContent = tNewProj("newProj.locDefaultSummary");
    }
  }

  let newProjectModalRequest = 0;
  let newProjectFolderRequest = 0;
  let newProjectCreatePending = false;

  function showNewProjectCreateError(message: string | null): void {
    dom.newProjCreateError.classList.toggle("hidden", !message);
    dom.newProjCreateError.textContent = message ?? "";
  }

  function setNewProjectCreatePending(pending: boolean): void {
    newProjectCreatePending = pending;
    dom.newProjModalBody.inert = pending;
    dom.btnCloseNewProjModal.disabled = pending;
    dom.btnCancelNewProj.disabled = pending;
    dom.btnConfirmNewProj.disabled = pending;
    if (pending) {
      dom.btnConfirmNewProj.textContent = tNewProj("newProj.creating");
    } else {
      renderNewProjectEngineCards();
    }
  }

  async function openNewProjectModal(
    initialEngine?: "phaser-2d" | "three-3d" | "godot-4",
    initialMode: "blank" | "template" = context.settings.isAiReady() ? "blank" : "template",
  ): Promise<void> {
    if (newProjectCreatePending) return;
    cancelWelcomePreparation();
    const request = ++newProjectModalRequest;
    closeProjectsHub();
    showNewProjectCreateError(null);
    localState.newProjStarterMode = initialMode;
    const effectiveInitialEngine =
      initialEngine === "godot-4" && !isGodotVisible() ? "phaser-2d" : initialEngine;
    localState.newProjEngineId = effectiveInitialEngine ?? "phaser-2d";
    localState.newProjTemplateFilter = effectiveInitialEngine ?? "all";
    localState.newProjSkeletonId = defaultSkeleton(localState.newProjEngineId);
    localState.newProjNameEdited = false;
    localState.newProjUseCustomDir = false;
    localState.newProjCustomDir = "";
    dom.inpNewProjName.value = getDefaultNewProjectName(
      localState.newProjEngineId,
      localState.newProjStarterMode,
      localState.newProjSkeletonId,
    );
    updateNewProjectLocationUi();
    renderNewProjectEngineCards();
    dom.newProjectModal.classList.add("open");
    dom.newProjectModal.setAttribute("aria-hidden", "false");
    if (projectState.engineCatalog.length === 0) {
      const catalog = await desktop.listEngineCatalog().catch(() => []);
      if (request !== newProjectModalRequest) return;
      projectState.engineCatalog = catalog;
      updateWelcomeTemplateCount();
      renderNewProjectEngineCards();
    }
    void context.settings.refreshGodotStatus().then(() => {
      if (request === newProjectModalRequest) renderNewProjectEngineCards();
    });
  }

  function closeNewProjectModal(): void {
    if (newProjectCreatePending) return;
    newProjectModalRequest += 1;
    dom.newProjectModal.classList.remove("open");
    dom.newProjectModal.setAttribute("aria-hidden", "true");
  }

  function refreshNewProjectModalLocale(): void {
    updateNewProjectLocationUi();
    renderNewProjectEngineCards();
  }

  let creatingTerrainController: CreatingTerrainCanvasController | null = null;

  function ensureCreatingTerrainController(): CreatingTerrainCanvasController | null {
    if (creatingTerrainController) return creatingTerrainController;
    const canvas = dom.blankCreatingCanvas;
    if (!canvas || typeof canvas.getContext !== "function") return null;
    creatingTerrainController = createCreatingTerrainCanvasController(canvas, {
      shouldAutoStop: () =>
        dom.blankStageBanner.classList.contains("hidden") ||
        dom.blankStageBanner.dataset.blankState !== "creating",
    });
    return creatingTerrainController;
  }

  function stopBlankStageCreatingVisual(): void {
    creatingTerrainController?.stop();
  }

  function renderBlankStageBanner(): void {
    const snap = projectState.snapshot;
    const godotBannerVisible = !dom.godotStageBanner.classList.contains("hidden");
    const show = Boolean(
      (isBlankUninitializedProject(snap) || (snap?.interruptedBeforeV1 && snap.pointers.previewRev === null)) &&
      !stage.getCurrentPreview() &&
      stage.getRollbackPreview?.()?.projectSessionId !== snap?.projectSessionId &&
      !dom.freezeOverlay?.classList.contains("visible") &&
      !context.liveGrowth?.hasLivePreview() &&
      !godotBannerVisible,
    );
    dom.blankStageBanner.classList.toggle("hidden", !show);
    if (show && snap) {
      const deepProgress = context.liveGrowth?.getDeepStageProgress?.() ?? null;
      const isDeepLive = Boolean(
        deepProgress &&
        deepProgress.hasOwner &&
        !deepProgress.terminal &&
        !deepProgress.paused,
      );
      const isCreating = Boolean(shell.isAnyWriteRunning() || snap.activeTurn || isDeepLive);
      dom.blankStageBanner.dataset.blankState = isCreating ? "creating" : "idle";
      dom.blankStageBadge?.classList.add("hidden");
      if (dom.blankStageBadge) {
        dom.blankStageBadge.hidden = true;
        dom.blankStageBadge.textContent = "";
      }

      if (isCreating) {
        const presentation = resolveCreatingStageState({
          engineId: snap.project.engineId,
          activeTurnPhase: turnState.activeTurnPhase,
          deepStageProgress: deepProgress,
          liveTimeline: turnState.liveTimeline,
          liveStatusMessage: context.liveGrowth?.getStatusMessage?.() ?? null,
        });
        dom.blankStageBanner.dataset.creatingStep = String(presentation.stepIndex);
        dom.blankStageTitle.textContent =
          snap.project.name.trim() || tr("正在创作你的游戏", "Creating your game");
        dom.blankStageDesc.textContent = formatBlankStageCreatingPhase(
          turnState.activeTurnPhase,
          deepProgress,
        );
        if (dom.blankCreatingHudDomain) {
          dom.blankCreatingHudDomain.textContent = presentation.hudDomain;
        }
        if (dom.blankCreatingHudStep) {
          dom.blankCreatingHudStep.textContent = presentation.hudStepText;
        }
        if (dom.blankCreatingStateShort) {
          dom.blankCreatingStateShort.textContent = presentation.stateShort;
        }
        if (dom.blankCreatingTickerTag) {
          dom.blankCreatingTickerTag.textContent = presentation.tickerTag;
        }
        if (dom.blankCreatingTickerText) {
          dom.blankCreatingTickerText.textContent = presentation.tickerText;
        }
        if (dom.blankCreatingRail && typeof dom.blankCreatingRail.querySelectorAll === "function") {
          const nodes = dom.blankCreatingRail.querySelectorAll<HTMLElement>(".blank-creating-node");
          nodes.forEach((node, idx) => {
            const stepMeta = presentation.steps[idx];
            if (!stepMeta) return;
            node.classList.toggle("done", stepMeta.state === "done");
            node.classList.toggle("active", stepMeta.state === "active");
            const labelEl = node.querySelector<HTMLElement>(".blank-creating-node-label");
            if (labelEl) labelEl.textContent = stepMeta.label;
          });
        }
        const terrain = ensureCreatingTerrainController();
        terrain?.setStep(presentation.stepIndex);
        terrain?.start();
      } else {
        stopBlankStageCreatingVisual();
        delete dom.blankStageBanner.dataset.creatingStep;
        dom.blankStageTitle.textContent =
          snap.project.name.trim() ||
          context.settings.t?.("stage.blankTitle") ||
          tr("从零开始创作你的游戏", "Start creating your game");
        const aiReady = context.settings.isAiReady();
        dom.btnBlankStartAi.textContent = aiReady ? tr("编辑创意", "Edit idea") : tr("连接 AI", "Connect AI");
        dom.blankStageDesc.textContent = !aiReady
          ? tr("连接 AI 后发送创意，或回首页直接试玩模板。", "Connect AI to send your idea, or play a template from Home.")
          : snap.interruptedBeforeV1
          ? tr("首版尚未完成。请在对话中继续创作，验证通过后即可试玩。",
            "The first version is unfinished. Continue in chat to build and verify it before playing.")
          : snap.constraints?.creatorRequest || dom.composerInput?.value.trim()
          ? tr("在对话中确认你的想法，发送后开始创作。", "Review your idea in chat, then send it to start creating.")
          : context.settings.t?.("stage.blankDesc") ??
          tr(
            "在对话中描述你的游戏想法，或点选下方灵感快速填入。",
            "Describe your game idea in chat, or pick a starting prompt below.",
          );
      }

      const hideStarters = isCreating || Boolean(snap.interruptedBeforeV1);
      const hideIdeas = hideStarters || Boolean(snap.constraints?.creatorRequest || dom.composerInput?.value.trim());
      dom.blankIdeaChips?.classList.toggle("hidden", hideIdeas);
      if (dom.blankIdeaChips) dom.blankIdeaChips.hidden = hideIdeas;
      dom.blankStageActions?.classList.toggle("hidden", hideStarters);
      if (dom.blankStageActions) dom.blankStageActions.hidden = hideStarters;

      for (const button of [dom.btnBlankStartAi, dom.btnBlankStartPlan, dom.btnBlankOpenCode]) {
        button.classList.toggle("hidden", hideStarters);
        button.disabled = hideStarters;
      }
    } else {
      stopBlankStageCreatingVisual();
      delete dom.blankStageBanner.dataset.creatingStep;
    }
  }

  function resetWorkspacePanels(): void {
    context.revisions.closeVersionPopover?.();
    context.liveGrowth?.resetForProjectSwitch(projectState.snapshot?.projectSessionId ?? null);
    turnState.pendingConflictRetry = null;
    context.turns.clearPromptQueueAndRetry("workspace_reset");
    context.exporter.closeExportFactoryModal();
    context.exporter.closeCloudPublishModal();
    context.skills.resetProjectSkillContext();
    context.preview.cancelStageRecording();
    context.preview.resetWave3Tools();
    context.preview.setStageMoreOpen(false);
    context.revisions.resetWorkspaceCode();
    context.preview.resetLanPreview();
    context.revisions.resetDiffFilmstrip();
    context.assets.resetWorkspaceAssets();
    context.revisions.renderCodeFileTree();
    context.revisions.updateCodeEditorChrome();
  }

  function setProjectSnapshot(snap: StudioProjectSnapshot | null): void {
    const previous = projectState.snapshot;
    const wasSyncPending = shell.isSyncPendingSnapshot(previous);
    const busyChanged =
      Boolean(previous?.activeTurn) !== Boolean(snap?.activeTurn) ||
      previous?.activeTurn?.attemptId !== snap?.activeTurn?.attemptId ||
      Boolean(previous?.busyByOtherProcess) !== Boolean(snap?.busyByOtherProcess);
    projectState.snapshot = snap;
    projectState.workspaceSyncPending = Boolean(snap && (snap.syncState.pendingSyncSourceRev ||
      snap.syncState.syncedCasVersion < snap.pointers.casVersion));
    const sessionChanged = previous?.projectSessionId !== snap?.projectSessionId ||
      previous?.project.projectId !== snap?.project.projectId || previous?.workspaceDir !== snap?.workspaceDir;
    const revisionChanged = previous?.pointers.casVersion !== snap?.pointers.casVersion ||
      previous?.pointers.previewRev !== snap?.pointers.previewRev;
    const syncChanged = wasSyncPending !== projectState.workspaceSyncPending;
    if (sessionChanged) {
      syncSnapshotRefreshScope(snap?.projectSessionId ?? null);
      if (snap) snapshotRefreshAppliedCas = snap.pointers.casVersion;
    } else if (snap && snap.pointers.casVersion > snapshotRefreshAppliedCas) {
      snapshotRefreshSessionId = snap.projectSessionId;
      snapshotRefreshAppliedCas = snap.pointers.casVersion;
      snapshotRefreshAppliedSeq = 0;
    }
    context.assets.syncArtBibleSnapshot(snap, syncChanged);
    if (sessionChanged) {
      creationTitle = null;
      cancelWelcomePreparation("project_switch");
      workspaceStageMount?.controller.abort();
      deferredWorkspaceStage = null;
      localState.storageUsage = null;
      renderStoragePopoverSection();
      context.exporter.invalidateProjectOperations();
      context.settings.syncGodotPluginVisibility?.();
      context.settings.refreshStudioForProject();
      stageState.aiPreviewPending = false;
      stageState.aiRevisionDraft = null;
      stageState.creatorTarget = null;
      context.stream.clearStaleFailureAttempts();
      context.revisions.resetRevisionEvidence();
      context.skills.clearProjectSkillDrafts();
      resetWorkspacePanels();
      const text = projectState.drafts.switchProject(previous, snap, dom.composerInput.value);
      context.turns.setComposerPromptText?.(text, false);
      context.turns.onProjectDraftChanged();
      if (!projectState.projectSwitching) void context.skills.refreshProjectSkills(snap);
    } else if (revisionChanged || syncChanged) {
      if (snap) invalidateHomeCover(snap.workspaceDir, snap.project.projectId);
      if (revisionChanged) context.assets.invalidateImageCandidates();
      context.revisions.resetWorkspaceCode({ keepDirtyDrafts: true });
      context.assets.resetWorkspaceMedia();
      context.revisions.renderCodeFileTree();
    }
    context.revisions.updateCodeEditorChrome();
    if (!sessionChanged && busyChanged) shell.updateStatusChrome();
    context.turns.drainPromptQueueIfIdle();
    context.liveGrowth?.syncProjectSnapshot(snap, stage.getCurrentPreview());
    if (snap && !projectState.projectSwitching && (sessionChanged || revisionChanged)) {
      void context.turns.restoreCreationJobProgress?.(snap);
    }
    welcomeOriginal.reconcileWithSnapshot(snap);
    if (sessionChanged || revisionChanged || !snap) {
      void context.creatorSession?.syncFromProject(snap).then((editor) => {
        if (!sessionChanged || !snap || projectState.snapshot?.projectSessionId !== snap.projectSessionId ||
            editor?.projectSessionId !== snap.projectSessionId) return;
        const handoff = editor.postCommitHandoff;
        if (handoff?.status === "archived_conflict" && handoff.archivedJournalFile) {
          shell.showToast(`旧草稿已归档至 .pressmake/creator-session/${handoff.archivedJournalFile}`, 6000);
        }
      });
    }
    if (snap && !projectState.projectSwitching && !projectState.workspaceSyncPending &&
        (sessionChanged || revisionChanged || syncChanged)) {
      if (shellState.activeTab === "code") void context.revisions.refreshCodeExplorer();
      if (shellState.activeTab === "assets") void context.assets.refreshWorkspaceMediaSection();
    }
  }

  async function refreshSnapshot(
    expectedSessionId?: string,
    options?: { skipWhileSwitching?: boolean },
  ): Promise<StudioProjectSnapshot | null> {
    const atStart = projectState.snapshot;
    const nameGenAtStart = activeProjectNameGen;
    const canApply = () => projectState.snapshot?.projectSessionId === atStart?.projectSessionId &&
      (!atStart || projectState.snapshot?.project.projectId === atStart.project.projectId) &&
      !(options?.skipWhileSwitching && projectState.projectSwitching);
    if (!canApply() || (expectedSessionId && atStart?.projectSessionId !== expectedSessionId)) return null;
    syncSnapshotRefreshScope(atStart?.projectSessionId ?? null);
    const reqSeq = ++snapshotRefreshRequestSeq;
    try {
      const snap = await desktop.getProjectState();
      if (!canApply() || (expectedSessionId && snap.projectSessionId !== expectedSessionId)) return null;
      const current = projectState.snapshot;
      if (current && snap.projectSessionId === current.projectSessionId) {
        if (snap.project.projectId !== current.project.projectId) return null;
        if (snap.pointers.casVersion < current.pointers.casVersion) {
          return current;
        }
        if (
          snap.pointers.casVersion === current.pointers.casVersion &&
          snapshotRefreshSessionId === snap.projectSessionId &&
          snapshotRefreshAppliedCas === snap.pointers.casVersion &&
          reqSeq < snapshotRefreshAppliedSeq
        ) {
          return current;
        }
        // A revision can commit between taking the snapshot and renaming the project.
        const applied: StudioProjectSnapshot =
          activeProjectNameGen > nameGenAtStart && snap.project.name !== current.project.name
            ? {
                ...snap,
                project: {
                  ...snap.project,
                  name: current.project.name,
                },
                pointers: {
                  ...snap.pointers,
                  updatedAt:
                    current.pointers.updatedAt > snap.pointers.updatedAt
                      ? current.pointers.updatedAt
                      : snap.pointers.updatedAt,
                },
              }
            : snap;
        const casAdvanced =
          applied.pointers.casVersion > snapshotRefreshAppliedCas ||
          snapshotRefreshSessionId !== applied.projectSessionId;
        setProjectSnapshot(applied);
        if (projectState.snapshot?.projectSessionId === applied.projectSessionId) {
          snapshotRefreshSessionId = applied.projectSessionId;
          snapshotRefreshAppliedCas = applied.pointers.casVersion;
          snapshotRefreshAppliedSeq = casAdvanced
            ? reqSeq
            : Math.max(snapshotRefreshAppliedSeq, reqSeq);
        }
        return applied;
      }
      if (expectedSessionId) return null;
      setProjectSnapshot(snap);
      if (projectState.snapshot?.projectSessionId === snap.projectSessionId) {
        snapshotRefreshSessionId = snap.projectSessionId;
        snapshotRefreshAppliedCas = snap.pointers.casVersion;
        snapshotRefreshAppliedSeq = 0;
      }
      return snap;
    } catch {
      if (!expectedSessionId && canApply()) setProjectSnapshot(null);
      return null;
    }
  }

  async function resetToNoProjectState(): Promise<void> {
    const switchGen = ++projectSwitchGen;
    if (stageState.stageFullscreen) context.preview.setStageFullscreen(false);
    if (stageState.theatreMode) context.preview.setStageTheatreMode(false);
    setProjectSnapshot(null);
    resetWorkspacePanels();
    localState.storageUsage = null;
    projectState.workspaceSyncPending = false;
    context.preview.discardDeferredMount();
    tuningState.draftValues = {};
    tuningState.dirtyKeys.clear();
    tuningState.savedPreAbDraft = null;
    context.revisions.clearRevisionDiffs();
    context.stream.clearHistory();
    await stage.unmount(dom.stageFrame);
    if (switchGen !== projectSwitchGen) return;
    projectState.projectSwitching = false;
    context.preview.clearSelectionUi();
    dom.godotStageBanner.classList.add("hidden");
    dom.blankStageBanner.classList.add("hidden");
    stopBlankStageCreatingVisual();
    if (shell.showHome) {
      if (getSurface() === "workspace") shell.showHome();
    } else {
      dom.welcomeOverlay?.classList?.remove("hidden");
    }
    welcomeOriginal.refreshRecoveryView();
    renderStoragePopoverSection();
    renderRail();
    context.tuning.renderTuningPanel();
    context.assets.renderAssetsPanel();
    context.revisions.renderVersionPopover();
    context.stream.renderStream();
    shell.updateStatusChrome();
  }

  function hydrateRailFromCache(storage?: Storage | null): boolean {
    if (liveManagedProjectsLoaded || projectState.managedProjects.length > 0) return false;
    const cached = readCachedRailProjects(storage);
    if (cached.length === 0) return false;
    projectState.managedProjects = cached;
    renderRail();
    return true;
  }

  function mergeManagedProjectsPreservingHydratedDetail(
    previous: readonly ManagedProjectSummary[],
    incoming: readonly ManagedProjectSummary[],
    requestOptions: ListManagedProjectsOptions,
  ): ManagedProjectSummary[] {
    const prevByDir = new Map(previous.map((item) => [item.workspaceDir, item]));
    const preserveDiskBytes = requestOptions.includeDiskBytes === false;
    const coverLimit = requestOptions.coverLimit;
    let coverIndex = 0;
    return incoming.map((proj) => {
      const coverSkipped = !proj.missing && coverLimit !== undefined && coverIndex++ >= coverLimit;
      const prev = prevByDir.get(proj.workspaceDir);
      if (!prev || prev.projectId !== proj.projectId || proj.missing || prev.missing) return proj;
      if (requestOptions.metadataOnly && proj.previewRev === undefined) return prev;
      if (prev.updatedAt !== proj.updatedAt || prev.previewRev !== proj.previewRev) return proj;
      return {
        ...proj,
        ...(preserveDiskBytes && proj.diskBytes === undefined && prev.diskBytes !== undefined
          ? { diskBytes: prev.diskBytes } : {}),
        ...(coverSkipped && proj.coverDataUrl === null && prev.coverDataUrl
          ? { coverDataUrl: prev.coverDataUrl } : {}),
      };
    });
  }

  function projectCommittedRenamesOntoList(
    incoming: readonly ManagedProjectSummary[],
    seq: number,
  ): ManagedProjectSummary[] {
    if (committedRenamesByDir.size === 0) return [...incoming];
    return incoming.map((proj) => {
      const key = normalizeRenameDirKey(proj.workspaceDir);
      const committed = committedRenamesByDir.get(key);
      if (!committed || committed.projectId !== proj.projectId) return proj;
      if (seq <= committed.appliedAtListSeq) {
        return {
          ...proj,
          name: committed.name,
          updatedAt: committed.updatedAt > proj.updatedAt ? committed.updatedAt : proj.updatedAt,
        };
      }
      if (proj.name === committed.name) {
        committedRenamesByDir.delete(key);
      }
      return proj;
    });
  }

  async function refreshManagedProjects(options?: ListManagedProjectsOptions): Promise<void> {
    const seq = ++managedProjectsRefreshSeq;
    const requestOptions: ListManagedProjectsOptions = options?.mode === "full"
      ? { includeDiskBytes: true, ...options }
      : { mode: "rail", includeDiskBytes: false, coverLimit: 8, ...options };
    const rawProjects = await desktop.listManagedProjects(requestOptions).catch(() => null);
    if (!Array.isArray(rawProjects)) return;
    const projects = projectCommittedRenamesOntoList(rawProjects, seq);
    const isHubDetail = requestOptions.mode === "full";
    if (isHubDetail && seq < lastAppliedHubDetailSeq) return;

    if (seq >= lastAppliedProjectsSeq) {
      lastAppliedProjectsSeq = seq;
      projectState.managedProjects = mergeManagedProjectsPreservingHydratedDetail(
        projectState.managedProjects, projects, requestOptions,
      );
    } else if (isHubDetail) {
      // Rail results own the newer list. Older detail can fill matching rows without replacing it.
      const byDir = new Map(projects.map((project) => [project.workspaceDir, project]));
      projectState.managedProjects = projectState.managedProjects.map((current) => {
        const detail = byDir.get(current.workspaceDir);
        if (!detail || detail.projectId !== current.projectId || current.missing || detail.missing ||
            detail.updatedAt !== current.updatedAt || detail.previewRev !== current.previewRev) return current;
        return {
          ...current,
          ...(detail.diskBytes !== undefined ? { diskBytes: detail.diskBytes } : {}),
          ...(detail.coverDataUrl && !current.coverDataUrl ? { coverDataUrl: detail.coverDataUrl } : {}),
        };
      });
    } else {
      return;
    }
    if (isHubDetail) lastAppliedHubDetailSeq = seq;
    if (!requestOptions.metadataOnly) {
      liveManagedProjectsLoaded = true;
      writeCachedRailProjects(projectState.managedProjects);
    }
    renderRail({ notifyOrdinaryRefresh: requestOptions.coverPurpose !== "home" });
    welcomeOriginal.refreshRecoveryView();
  }

  async function mountWorkspaceStage(snap: StudioProjectSnapshot, announcePilotReady = false): Promise<void> {
    const sessionId = snap.projectSessionId;
    const revision = snap.pointers.previewRev;
    const isPilot = isLocalPlayablePilotProject(snap);
    const isCurrent = () =>
      projectState.snapshot?.projectSessionId === sessionId &&
      projectState.snapshot.pointers.previewRev === revision;
    if (!isCurrent() || workspaceStageMount?.sessionId === sessionId) return;
    if (isPilot && (revision === null || snap.needsRepair || snap.busyByOtherProcess ||
        shell.isSyncPendingSnapshot(snap))) return;
    if (!canShowWorkspaceStage()) {
      deferredWorkspaceStage = { sessionId, announcePilotReady };
      return;
    }

    const controller = new AbortController();
    const mount = { sessionId, controller, announcePilotReady };
    workspaceStageMount = mount;
    const canPublish = () => isCurrent() && !controller.signal.aborted && canShowWorkspaceStage();
    try {
      const sealedRevision = isPilot ? snap.revisions.find((rec) => rec.revision === revision) : undefined;
      if (isPilot && !sealedRevision?.artifactDigestHex) throw new Error("未读到已封存的版本记录");

      const mounted = await context.preview.mountPreviewRevision({
        projectSessionId: sessionId,
        ...(revision === null ? {} : { revision }),
        captureFreeze: false,
        signal: controller.signal,
        // Require the existing digest-pinned frame check, runtime error gate and
        // live bridge before publishing a sealed pilot. No candidate lease is involved.
        ...(isPilot ? {
          settleCandidate: async (accept: boolean) => accept && canPublish() && stage.getBridgeMode() === "connected",
          requireFreezeFrame: false,
        } : {}),
      });
      if (!canPublish() || !isPilot) return;
      if (!mounted || mounted !== stage.getCurrentPreview() || mounted.projectSessionId !== sessionId ||
          mounted.revision !== revision || mounted.isPrebuiltSample || mounted.isDraft ||
          !sealedRevision?.artifactDigestHex ||
          mounted.artifactDigestHex.toLowerCase() !== sealedRevision.artifactDigestHex.toLowerCase() ||
          stage.getBridgeMode() !== "connected") {
        throw new Error("舞台尚未就绪");
      }
      if (announcePilotReady) {
        const pilot = findLocalPlayablePilot(snap.project.skeletonId);
        context.stream.addNote("agent", tr(`已保存 v${revision}，舞台已就绪。`, `Saved v${revision}. Ready to play.`), {
          subtext: tr(pilot?.readyHintZh ?? "点击开始即可试玩。",
            snap.project.skeletonId === LOCAL_HARBOR_POST_SKELETON_ID
              ? "Start the delivery and steer through the buoys. Try a wider camera view or adjust the steering."
              : "Start the game, then select a gear to change it or adjust the camera."),
        });
      }
    } catch (err) {
      if (!canPublish()) return;
      const message = err instanceof Error ? err.message : String(err);
      if (isPilot) {
        context.stream.addNote("agent", `v${revision} 已封存，舞台加载遇到问题（${message}）。`, {
          subtext: "在当前项目重试挂载舞台。",
          actionLabel: "重新挂载舞台",
          onAction: () => {
            if (isCurrent() && !projectState.projectSwitching && !shell.isAnyWriteRunning()) {
              void mountWorkspaceStage(snap, announcePilotReady);
            }
          },
        });
      } else {
        shell.showToast(`预览启动失败：${message}`, 3600);
      }
    } finally {
      if (workspaceStageMount === mount) {
        workspaceStageMount = null;
        if (isCurrent()) {
          shell.updateStatusChrome();
          context.settings.renderGodotUi();
          context.stream.renderStream();
          resumeWorkspaceStage();
        }
      }
    }
  }

  async function runBackgroundV1Bootstrap(snap: StudioProjectSnapshot): Promise<void> {
    if (projectState.projectSwitching || shell.isAnyWriteRunning() ||
        projectState.snapshot?.projectSessionId !== snap.projectSessionId ||
        projectState.snapshot.pointers.previewRev !== null || projectState.snapshot.interruptedBeforeV1 || snap.project.skeletonId === "blank" ||
        snap.needsRepair || snap.busyByOtherProcess || shell.isSyncPendingSnapshot(snap)) return;
    const isPilot = isLocalPlayablePilotProject(snap);
    const token = makeTurnToken("v1");
    const origSessionId = snap.projectSessionId;
    const isCurrentProject = () =>
      projectState.snapshot?.projectSessionId === origSessionId &&
      !projectState.projectSwitching;
    const isCurrent = () => isCurrentProject() && turnState.activeTurnToken === token;
    const addPilotRetryNote = (headline: string, detail: string) => {
      context.stream.addNote("agent", headline, {
        subtext: detail,
        actionLabel: "重试构建 v1",
        onAction: () => {
          const cur = projectState.snapshot;
          if (cur && cur.projectSessionId === origSessionId && !shell.isAnyWriteRunning()) {
            void runBackgroundV1Bootstrap(cur);
          }
        },
      });
    };
    const useFastTemplateSeal =
      !isPilot && isFastTemplateBaselineSkeleton(snap.project.engineId, snap.project.skeletonId);
    turnState.isBootstrapping = true;
    turnState.activeTurnToken = token;
    turnState.activeTurnPhase = useFastTemplateSeal
      ? tr("准备初始版本 v1", "Preparing initial version v1")
      : tr("构建与验收 v1", "Building & verifying v1");
    shell.updateStatusChrome();
    try {
      const res = await desktop.ensureV1Bootstrapped({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
        ...(useFastTemplateSeal ? { mode: "template_fast" as const } : {}),
        turnToken: token,
      });
      if (!isCurrent()) return;

      const latestSnap = await refreshSnapshot(origSessionId);
      if (!isCurrent()) return;

      if (isPilot && (res?.committed || latestSnap?.pointers.previewRev != null)) {
        if (res?.workspaceSyncPending || shell.isSyncPendingSnapshot(latestSnap)) {
          projectState.workspaceSyncPending = true;
          context.stream.addNote("agent", "首版已提交到账本，工作区同步待恢复。", {
            actionLabel: "重新打开恢复工作区",
            onAction: () => {
              if (isCurrentProject()) void openProjectByPath(snap.workspaceDir);
            },
          });
        } else if (latestSnap && latestSnap.pointers.previewRev !== null) {
          await mountWorkspaceStage(latestSnap, true);
        } else {
          context.stream.addNote("agent", "首版已提交，等待重新读取版本记录。", {
            actionLabel: "重新打开项目",
            onAction: () => {
              if (isCurrentProject()) void openProjectByPath(snap.workspaceDir);
            },
          });
        }
      } else if (res?.committed && res.revision) {
        if (res.workspaceSyncPending || shell.isSyncPendingSnapshot(latestSnap)) {
          projectState.workspaceSyncPending = true;
          context.stream.addNote("agent", `v${res.revision.revision} 已提交到账本，但工作区同步待恢复。`, {
            subtext: "请点击下方按钮重新打开项目自动完成工作区同步。",
            actionLabel: "重新打开恢复工作区",
            onAction: () => {
              if (latestSnap) void openProjectByPath(latestSnap.workspaceDir);
            },
          });
        } else {
          context.stream.addNote(
            "agent",
            useFastTemplateSeal || res.needsFullShipCheck
              ? tr(
                  `已将当前模板保存为初始版本 v${res.revision.revision}。`,
                  `Saved the official template baseline as v${res.revision.revision}.`,
                )
              : tr(`已保存首个可回退版本 v${res.revision.revision}。`, `Saved v${res.revision.revision}. You can restore it later.`),
            {
              subtext:
                tuningState.dirtyKeys.size > 0
                  ? "你当前的滑条草稿已保留，点击「保存为 v2」即可生成你的专属版本。"
                  : "你可以继续微调手感、点击「点选」图标框选舞台对象，或导出 itch.io HTML5 ZIP。",
            },
          );
          if (
            !stage.getCurrentPreview() ||
            (tuningState.dirtyKeys.size === 0 && stage.getCurrentPreview()?.isPrebuiltSample)
          ) {
            // Mount newly committed v1 immediately for Godot (no draft preview) or menu-phase draft!
            const phase = stage.getLastProjection()?.phase;
            if (!stage.getCurrentPreview() || !phase || phase === "menu") {
              await context.preview.mountPreviewRevision({
                projectSessionId: origSessionId,
                revision: res.revision.revision,
                captureFreeze: Boolean(stage.getCurrentPreview()),
              });
            }
          }
        }
      } else if (res?.errorCode === "TURN_CANCELLED") {
        if (isPilot) {
          addPilotRetryNote(
            "已取消首版 v1 构建与验收。",
            "尚未生成可玩版本；你可以直接在当前项目点击重试，不会重复新建项目。",
          );
        } else {
          context.stream.addNote("agent", "已取消 v1 验收（草稿仍可继续试玩和实时调手感）。", {
            actionLabel: "重新初始化 v1",
            onAction: () => {
              if (projectState.snapshot && !shell.isAnyWriteRunning()) {
                void runBackgroundV1Bootstrap(projectState.snapshot);
              }
            },
          });
        }
      } else if (res?.errorMessage) {
        shell.showToast(`v1 验证未通过：${res.errorMessage}`, 4200);
        if (isPilot) {
          addPilotRetryNote(
            `首版 v1 构建或验收未通过：${res.errorMessage}`,
            "已保留当前项目，请修复或重试构建 v1（不会重复创建新项目）。",
          );
        }
      } else if (isPilot && (!latestSnap || latestSnap.pointers.previewRev === null)) {
        addPilotRetryNote(
          "首版 v1 尚未封存，舞台暂不可试玩。",
          "点击下方按钮可在当前项目重新执行构建与双视口验收。",
        );
      }

      if (!isCurrent()) return;
      void refreshStorageUsage();
      void refreshManagedProjects();
    } catch (err) {
      if (projectState.snapshot?.projectSessionId === origSessionId && !projectState.projectSwitching) {
        const msg = err instanceof Error ? err.message : String(err);
        shell.showToast(`v1 初始化异常：${msg}`, 4200);
        if (isPilot) {
          addPilotRetryNote(
            `首版 v1 初始化异常：${msg}`,
            "已保留当前项目，点击下方按钮可在同一项目重试构建 v1。",
          );
        }
      }
    } finally {
      if (isPilot) context.stream.removeNoteBySubmissionKey?.(`pilot-build-${origSessionId}`);
      if (turnState.activeTurnToken === token) {
        turnState.isBootstrapping = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
        context.settings.renderGodotUi();
        context.turns.drainPromptQueueIfIdle();
        resumeWorkspaceStage();
      }
      if (projectState.snapshot?.projectSessionId === origSessionId && !projectState.projectSwitching) {
        context.tuning.renderTuningPanel();
        context.assets.renderAssetsPanel();
        context.revisions.renderVersionPopover();
        context.stream.renderStream();
      }
    }
  }

  /**
   * Transparently seals initial v1 for legacy or pre-v1 non-blank projects before a user action
   * (chat send, plan, asset generation/import, slot adoption, or image processing) runs.
   * When `inlineTurnToken` is provided, reuses the caller's active turn lifecycle without
   * mutating `turnState.isBootstrapping` or clearing the caller's active turn token.
   */
  async function ensureTemplateV1ForAction(
    snap: StudioProjectSnapshot,
    opts?: { inlineTurnToken?: string; silentToast?: boolean },
  ): Promise<
    | { ok: true; snapshot: StudioProjectSnapshot }
    | {
        ok: false;
        reason: string;
        cancelled?: boolean;
        syncPending?: boolean;
        snapshot?: StudioProjectSnapshot | null;
      }
  > {
    if (snap.pointers.previewRev !== null) {
      return { ok: true, snapshot: snap };
    }
    if (snap.project.skeletonId === "blank") {
      return { ok: false, reason: tr("空白项目尚未创建首个版本。", "Blank project has no initial version yet.") };
    }
    if (
      projectState.projectSwitching ||
      projectState.snapshot?.projectSessionId !== snap.projectSessionId ||
      snap.needsRepair ||
      snap.busyByOtherProcess ||
      shell.isSyncPendingSnapshot(snap) ||
      stage.getAbState()?.active
    ) {
      return { ok: false, reason: tr("当前项目状态暂不可准备初始版本 v1。", "Project state cannot prepare initial version v1 right now.") };
    }
    if (typeof desktop.ensureV1Bootstrapped !== "function") {
      return { ok: false, reason: tr("当前宿主暂不支持自动准备初始版本 v1。", "Current host cannot automatically prepare initial version v1.") };
    }

    const inlineToken = opts?.inlineTurnToken;
    if (!inlineToken && shell.isAnyWriteRunning()) {
      return { ok: false, reason: tr("项目正在处理其他任务，请稍候再试。", "Project is busy — please try again shortly.") };
    }

    const origSessionId = snap.projectSessionId;
    const token = inlineToken ?? makeTurnToken("v1-act");
    const useFastSeal =
      !isLocalPlayablePilotProject(snap) &&
      isFastTemplateBaselineSkeleton(snap.project.engineId, snap.project.skeletonId);
    const isCurrent = () =>
      !projectState.projectSwitching &&
      projectState.snapshot?.projectSessionId === origSessionId &&
      turnState.activeTurnToken === token;

    if (!inlineToken) {
      turnState.isBootstrapping = true;
      turnState.activeTurnToken = token;
      turnState.activeTurnPhase = tr("准备初始版本 v1", "Preparing initial version v1");
      shell.updateStatusChrome();
    }

    try {
      const res = await desktop.ensureV1Bootstrapped({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
        ...(useFastSeal ? { mode: "template_fast" as const } : {}),
        turnToken: token,
      });
      if (!isCurrent() || (inlineToken && turnState.activeTurnCancelledLocally)) {
        return {
          ok: false,
          cancelled: true,
          reason: tr("已取消初始版本 v1 准备。", "Cancelled initial version v1 preparation."),
        };
      }
      const latestSnap = await refreshSnapshot(origSessionId);
      if (!isCurrent() || (inlineToken && turnState.activeTurnCancelledLocally)) {
        return {
          ok: false,
          cancelled: true,
          reason: tr("已取消初始版本 v1 准备。", "Cancelled initial version v1 preparation."),
        };
      }
      if (res?.errorCode === "TURN_CANCELLED") {
        return {
          ok: false,
          cancelled: true,
          reason: tr("已取消初始版本 v1 准备。", "Cancelled initial version v1 preparation."),
          snapshot: latestSnap,
        };
      }
      if (res?.workspaceSyncPending || shell.isSyncPendingSnapshot(latestSnap)) {
        projectState.workspaceSyncPending = true;
        return {
          ok: false,
          syncPending: true,
          reason: tr("初始版本 v1 已提交，但工作区等待同步恢复。", "Initial version v1 was committed, but workspace sync is pending."),
          snapshot: latestSnap,
        };
      }
      if (!latestSnap || latestSnap.pointers.previewRev === null) {
        const errMsg = res?.errorMessage || tr("初始版本 v1 准备未完成，请重试。", "Initial version v1 could not be prepared. Please retry.");
        if (!opts?.silentToast && !inlineToken) shell.showToast(errMsg, 4200);
        return { ok: false, reason: errMsg, snapshot: latestSnap };
      }

      context.tuning.syncDraftFromSnapshot(context.tuning.getDirtyPatch());
      context.revisions.renderVersionPopover();
      context.tuning.renderTuningPanel();
      context.assets.renderAssetsPanel();
      shell.updateStatusChrome();
      void refreshStorageUsage();
      void refreshManagedProjects({ mode: "rail" });
      return { ok: true, snapshot: latestSnap };
    } catch (err) {
      const isAbort =
        Boolean(inlineToken && turnState.activeTurnCancelledLocally) ||
        (err instanceof Error && err.name === "AbortError");
      const msg = err instanceof Error ? err.message : String(err);
      if (!isAbort && !opts?.silentToast && !inlineToken && projectState.snapshot?.projectSessionId === origSessionId) {
        shell.showToast(tr(`初始版本 v1 准备失败：${msg}`, `Failed to prepare initial version v1: ${msg}`), 4200);
      }
      return {
        ok: false,
        ...(isAbort ? { cancelled: true } : {}),
        reason: isAbort
          ? tr("已取消初始版本 v1 准备。", "Cancelled initial version v1 preparation.")
          : msg,
      };
    } finally {
      if (!inlineToken && turnState.activeTurnToken === token) {
        turnState.isBootstrapping = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
      }
    }
  }

  async function ensureLocalPilotReady(snap: StudioProjectSnapshot): Promise<void> {
    const current = projectState.snapshot;
    if (!current || current.projectSessionId !== snap.projectSessionId ||
        projectState.projectSwitching || !isLocalPlayablePilotProject(current)) return;

    if (current.needsRepair || current.busyByOtherProcess || current.interruptedBeforeV1 || shell.isAnyWriteRunning() ||
        shell.isSyncPendingSnapshot(current)) {
      shell.updateStatusChrome();
      context.settings.renderGodotUi();
      return;
    }

    if (!canShowWorkspaceStage()) {
      deferredWorkspaceStage = { sessionId: current.projectSessionId, announcePilotReady: false };
      return;
    }

    if (current.pointers.previewRev !== null) {
      await mountWorkspaceStage(current);
      return;
    }

    context.stream.addNote(
      "agent",
      tr(`正在构建首版「${current.project.name}」（v1）…`, `Building “${current.project.name}” (v1)…`),
      {
        submissionKey: `pilot-build-${current.projectSessionId}`,
        subtext: tr("桌面与竖屏试玩验收通过后，舞台会自动加载。", "The stage opens after desktop and portrait checks pass."),
      },
    );
    await runBackgroundV1Bootstrap(current);
  }

  type ActivateOriginalOptions =
    | {
        mode?: "legacy";
        isAiConnectionCurrent: () => boolean;
        recovered: boolean;
      }
    | {
        mode: "instant";
        creationId: string;
        rawPrompt: string;
        decoratedPrompt: string;
        style: ArtRecipeFamilyId | null;
        recovered: boolean;
        savedToStorage: boolean;
        idbWritePromise?: Promise<{ ok: true } | { ok: false; reason: string }>;
        timingSample?: InstantCreateTimingSample;
        initialAiFingerprint?: string;
        pendingAiSettingsBeforeSubmit?: typeof settingsState.aiSettings;
      };

  async function activateNewProjectSnapshot(
    snap: StudioProjectSnapshot,
    initialPrompt?: string,
    _initialComposerStyle?: ArtRecipeFamilyId | null,
    original?: ActivateOriginalOptions,
    initialAttachments?: readonly UserPromptImageAttachment[],
    claimForeground = true,
  ): Promise<void> {
    const switchGen = ++projectSwitchGen;
    const isPilot = isLocalPlayablePilotProject(snap);
    const isInstantOriginal = original?.mode === "instant";
    const isCurrent = () =>
      switchGen === projectSwitchGen &&
      projectState.snapshot?.projectSessionId === snap.projectSessionId &&
      projectState.snapshot.project.projectId === snap.project.projectId;
    setProjectSnapshot(snap);
    const initialDraft = projectState.drafts.workspace;
    const activationEpoch = welcomeOriginal.getEpoch();
    if (shell.enterWorkspace && claimForeground) {
      shell.enterWorkspace({ tab: "game", preserveWelcomePrep: true });
    } else if (!shell.enterWorkspace && (isPilot || isInstantOriginal)) {
      closeWelcome({ preserveWelcomePrep: true });
      shell.setActiveTab("game");
    }
    const handoffNavGen = shell.getSurfaceNavGen?.() ?? 0;
    if (initialAttachments && initialAttachments.length > 0) {
      context.turns.setDraftAttachments?.(snap.projectSessionId, initialAttachments);
    }
    if (initialPrompt) {
      dom.composerInput.value = initialPrompt;
      dom.composerInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    context.revisions.clearRevisionDiffs();
    context.stream.clearHistory();
    context.stream.clearNotes();
    tuningState.savedPreAbDraft = null;
    stage.setAbState(null);

    if (isInstantOriginal) {
      const submissionKey = `instant-${original.creationId}`;
      const pendingAiSettingsBeforeDispatch = original.pendingAiSettingsBeforeSubmit ??
        (getPendingAiSettingsWrite(settingsState) ? settingsState.aiSettings : undefined);
      const willAttemptAutoDispatch = Boolean(
        claimForeground &&
          snap.pointers.previewRev === null &&
          !original.recovered &&
          original.initialAiFingerprint &&
          (snap.project.engineId !== "godot-4" || settingsState.godotStatus?.available),
      );
      let handoffCancelled = false;
      if (willAttemptAutoDispatch) {
        turnState.isBootstrapping = true;
        turnState.activeTurnPhase = context.settings.t?.("stream.understandingIdea") ?? "正在理解你的创意";
        context.turns.registerPendingHandoffCancel?.(() => {
          handoffCancelled = true;
          turnState.isBootstrapping = false;
          turnState.activeTurnPhase = null;
          context.turns.registerPendingHandoffCancel?.(null);
          context.stream.removeNoteBySubmissionKey?.(submissionKey);
          shell.updateStatusChrome();
          context.stream.renderStream();
          shell.showToast("已取消本轮 AI 创作");
          return true;
        });
        context.stream.addNote("user", original.rawPrompt, {
          submissionKey,
          ...(initialAttachments?.length ? { userAttachments: [...initialAttachments] } : {}),
        });
      } else if (claimForeground && snap.pointers.previewRev === null) {
        dom.composerInput.focus?.();
        context.turns.setPendingInstantFirstDraft?.({
          projectSessionId: snap.projectSessionId,
          rawPrompt: original.rawPrompt,
          creationId: original.creationId,
        });
      }
      context.tuning.syncDraftFromSnapshot();
      context.preview.applyStageAspectForSkeleton(snap.project.skeletonId);
      context.tuning.renderTuningPanel();
      context.assets.renderAssetsPanel();
      shell.updateStatusChrome();
      context.stream.renderStream();

      const timingSample = original.timingSample;
      if (timingSample) {
        const recordWorkspaceFrame = () => {
          if (timingSample.workspaceFrameMs === undefined) {
            timingSample.workspaceFrameMs = Math.round((performance.now() - timingSample.t0) * 100) / 100;
          }
        };
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(recordWorkspaceFrame);
        } else {
          queueMicrotask(recordWorkspaceFrame);
        }
      }

      // Unmount previous stage + settle pending AI settings + bounded IDB checkpoint concurrently
      // AFTER the workspace frame is already rendered and visible!
      const IDB_HANDOFF_BUDGET_MS = 350;
      const idbCheckpointPromise: Promise<"none" | "ready" | "failed" | "timed_out"> = original.idbWritePromise
        ? Promise.race([
            original.idbWritePromise.then((r) => (r.ok ? ("ready" as const) : ("failed" as const))),
            new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), IDB_HANDOFF_BUDGET_MS)),
          ])
        : Promise.resolve("none" as const);

      const [, , idbStatus] = await Promise.all([
        stage.unmount(dom.stageFrame),
        getPendingAiSettingsWrite(settingsState) ? waitForAiSettingsWrites(settingsState) : Promise.resolve(),
        idbCheckpointPromise,
      ]);
      if (!isCurrent()) return;

      void refreshManagedProjects({ mode: "rail" });
      void refreshStorageUsage();

      if (snap.project.engineId === "godot-4") {
        await context.settings.refreshGodotStatus();
        if (!isCurrent()) return;
      }

      const surfaceOk =
        getSurface() === "workspace" &&
        (shell.getSurfaceNavGen ? shell.getSurfaceNavGen() === handoffNavGen : true);
      const aiNowReady = context.settings.isAiReady();
      const aiFingerprintNow = getCurrentAiFingerprint();
      const aiStillValid =
        aiNowReady &&
        !dom.aiSettingsModal?.classList?.contains("open") &&
        // A failed settings write leaves the previously saved settings object intact.
        pendingAiSettingsBeforeDispatch !== settingsState.aiSettings &&
        aiFingerprintNow === original.initialAiFingerprint;

      const restorePendingDraftInComposer = (opts?: { focus?: boolean; cancelled?: boolean }) => {
        if (!isCurrent() || projectState.drafts.workspace !== initialDraft) return;
        if (!dom.composerInput.value.trim()) {
          context.turns.setComposerPromptText?.(original.rawPrompt, opts?.focus ?? false);
        } else if (opts?.focus) {
          dom.composerInput.focus?.();
        }
        const missingImages = initialAttachments?.length && !initialDraft.attachments.length && !initialDraft.reads.pending &&
          context.turns.setDraftAttachments?.(snap.projectSessionId, initialAttachments) === false;
        context.turns.setPendingInstantFirstDraft?.({
          projectSessionId: snap.projectSessionId,
          rawPrompt: original.rawPrompt,
          creationId: original.creationId,
          ...(missingImages ? { confirmMissingAttachments: true } : {}),
        });
        welcomeOriginal.updateInstantDraft(original.creationId, (prev) => ({
          ...prev,
          state: "saved_pending",
          projectId: snap.project.projectId,
          workspaceDir: snap.workspaceDir,
        }));
      };

      let storageNoticeShown = false;
      const emitStorageDegradationNotice = (dispatched: boolean) => {
        const hasAtt = Boolean(initialAttachments && initialAttachments.length > 0);
        const attFailed = hasAtt && (idbStatus === "failed" || idbStatus === "timed_out");
        const storageFailed = !original.savedToStorage;
        if (storageNoticeShown || (!attFailed && !storageFailed)) return;
        storageNoticeShown = true;
        let msg: string;
        if (attFailed && storageFailed) {
          msg = dispatched
            ? "本次参考图已发送，但当前本地存储不可用，重启后可能无法恢复。"
            : "参考图仍可用，但当前本地存储不可用，重启后可能无法恢复。";
        } else if (attFailed) {
          msg = dispatched
            ? "本次参考图已发送，重启后可能无法恢复。"
            : "参考图仍可用，重启后可能无法恢复。";
        } else {
          msg = "当前本地恢复存储不可用，本次会话内容已保留，重启后可能无法自动恢复。";
        }
        context.stream.addNote("agent", msg);
        shell.showToast(msg, 4200);
      };

      context.turns.registerPendingHandoffCancel?.(null);
      turnState.isBootstrapping = false;
      turnState.activeTurnPhase = null;
      shell.updateStatusChrome();
      context.settings.renderGodotUi();

      if (snap.pointers.previewRev !== null) {
        await mountWorkspaceStage(snap);
        return;
      }

      if (handoffCancelled) {
        context.stream.removeNoteBySubmissionKey?.(submissionKey);
        restorePendingDraftInComposer({ focus: surfaceOk, cancelled: true });
        context.stream.addNote("agent", "已取消本轮 AI 创作，已保留你的项目与输入草稿。");
        emitStorageDegradationNotice(false);
        return;
      }

      const canStartInstantTurn = () => {
        const latest = projectState.snapshot;
        const curAtt = context.turns.getDraftAttachments?.(snap.projectSessionId) ?? initialAttachments ?? [];
        const stillOnSurface =
          getSurface() === "workspace" &&
          (shell.getSurfaceNavGen ? shell.getSurfaceNavGen() === handoffNavGen : true);
        return Boolean(
          isCurrent() &&
            stillOnSurface &&
            !handoffCancelled &&
            welcomeOriginal.getEpoch() === activationEpoch &&
            latest &&
            latest.pointers.previewRev === null &&
            latest.pointers.casVersion === snap.pointers.casVersion &&
            !latest.activeTurn &&
            !latest.needsRepair &&
            !latest.busyByOtherProcess &&
            !shell.isSyncPendingSnapshot(latest) &&
            !projectState.projectSwitching &&
            !dom.aiSettingsModal?.classList?.contains("open") &&
            context.settings.isAiReady() &&
            dom.composerInput.value === original.rawPrompt &&
            !context.turns.isReadingDraftAttachments?.(snap.projectSessionId) &&
            getCurrentAiFingerprint() === original.initialAiFingerprint &&
            curAtt.length === (initialAttachments?.length ?? 0) &&
            curAtt.every((img, idx) => img === initialAttachments?.[idx]) &&
            (snap.project.engineId !== "godot-4" || settingsState.godotStatus?.available),
        );
      };

      if (willAttemptAutoDispatch && surfaceOk && aiStillValid && canStartInstantTurn() && !shell.isAnyWriteRunning()) {
        const turnToken = makeTurnToken("ai");
        await context.turns.submitWelcomeOriginalFirstTurn(snap, canStartInstantTurn, {
          mode: "instant",
          rawPrompt: original.rawPrompt,
          decoratedPrompt: original.decoratedPrompt,
          creationId: original.creationId,
          submissionKey,
          turnToken,
          ...(initialAttachments?.length ? { userAttachments: [...initialAttachments] } : {}),
          onTurnTokenAssigned: (dispatchedToken) => {
            welcomeOriginal.updateInstantDraft(original.creationId, ({ attemptId: _attempt, ...prev }) => ({
              ...prev,
              state: "dispatching",
              turnToken: dispatchedToken,
            }));
            if (timingSample) {
              timingSample.turnDispatchedMs = Math.round((performance.now() - timingSample.t0) * 100) / 100;
            }
          },
          onAttemptStarted: (attemptId) => {
            welcomeOriginal.recordFirstTurnAttemptId(snap.project.projectId, attemptId, original.creationId);
            emitStorageDegradationNotice(true);
          },
          onCancelledOrFailedBeforeCommit: () => {
            restorePendingDraftInComposer({ focus: false });
            emitStorageDegradationNotice(false);
          },
        });
        return;
      }

      // Keyless, AI changed/disconnected, Godot unavailable, or recovered v0 -> keep editable draft, 0 outbound calls.
      if (willAttemptAutoDispatch) {
        context.stream.removeNoteBySubmissionKey?.(submissionKey);
      }
      restorePendingDraftInComposer({ focus: surfaceOk });
      emitStorageDegradationNotice(false);
      context.stream.addNote("agent", tr(
        `已创建 ${engineDisplayName(snap.project.engineId)} 项目「${snap.project.name}」。`,
        `Created the ${engineDisplayName(snap.project.engineId)} project “${snap.project.name}”.`,
      ), {
        subtext: !aiNowReady
          ? tr("你的创意已保留在下方输入框。连接 AI 后按 Enter 或点击发送即可开始生成。",
              "Your idea is in the text box below. Connect AI, then press Enter or click Send to start.")
          : snap.project.engineId === "godot-4" && !settingsState.godotStatus?.available
            ? tr("当前创意指定了 Godot，配置好本机 Godot 后即可在下方发送开始生成。", "Set up Godot on this device, then send your idea below.")
            : tr("创意已保存在下方输入框，准备好后按 Enter 或点击发送即可开始生成。", "Your idea is in the text box below. Press Enter or click Send when ready."),
      });
      return;
    }

    await stage.unmount(dom.stageFrame);
    if (!isCurrent()) return;
    if (original && activationEpoch !== welcomeOriginal.getEpoch()) return;
    context.tuning.syncDraftFromSnapshot();
    context.preview.applyStageAspectForSkeleton(snap.project.skeletonId);
    if (!isPilot && !shell.enterWorkspace) shell.setActiveTab("game");
    context.tuning.renderTuningPanel();
    context.assets.renderAssetsPanel();
    context.stream.renderStream();
    void refreshManagedProjects({ mode: "rail" });
    void refreshStorageUsage();

    if (isBlankUninitializedProject(snap)) {
      if (!shell.enterWorkspace) closeWelcome({ preserveWelcomePrep: true });
      const firstTurnEpoch = welcomeOriginal.getEpoch();
      turnState.isBootstrapping = false;
      turnState.activeTurnPhase = null;
      if (snap.project.engineId === "godot-4") {
        await context.settings.refreshGodotStatus();
        if (!isCurrent()) return;
      }
      shell.updateStatusChrome();
      context.settings.renderGodotUi();
      if (original && initialPrompt) {
        const canStart = () => {
          const latest = projectState.snapshot;
          const attachments = context.turns.getDraftAttachments?.(snap.projectSessionId) ?? initialAttachments ?? [];
          const surfaceOk =
            getSurface() === "workspace" &&
            (shell.getSurfaceNavGen ? shell.getSurfaceNavGen() === handoffNavGen : true);
          return Boolean(
            isCurrent() && surfaceOk && latest && latest.pointers.previewRev === null &&
            latest.pointers.casVersion === snap.pointers.casVersion && !latest.activeTurn &&
            !latest.needsRepair && !latest.busyByOtherProcess && !shell.isSyncPendingSnapshot(latest) &&
            welcomeOriginal.getEpoch() === firstTurnEpoch && !projectState.projectSwitching &&
            !dom.aiSettingsModal?.classList?.contains("open") && original.isAiConnectionCurrent() &&
            context.settings.isAiReady() && dom.composerInput.value === initialPrompt &&
            !context.turns.isReadingDraftAttachments?.(snap.projectSessionId) &&
            attachments.length === (initialAttachments?.length ?? 0) &&
            attachments.every((image, index) => image === initialAttachments?.[index]) &&
            (snap.project.engineId !== "godot-4" || settingsState.godotStatus?.available)
          );
        };
        if (!canStart() || shell.isAnyWriteRunning()) return;
        if (original.recovered) {
          const history = await desktop.getChatHistory?.({
            projectId: snap.project.projectId,
            projectSessionId: snap.projectSessionId,
          }).catch(() => null);
          if (!canStart() || shell.isAnyWriteRunning()) return;
          if (!history || history.revision !== 0 || history.interruptedTurn) {
            if (history?.interruptedTurn) void context.stream.refreshChatHistory(snap);
            return;
          }
        }
        await context.turns.submitWelcomeOriginalFirstTurn(snap, canStart, {
          ...(initialAttachments?.length ? { userAttachments: [...initialAttachments] } : {}),
          onAttemptStarted: (attemptId) => {
            welcomeOriginal.recordFirstTurnAttemptId(snap.project.projectId, attemptId);
          },
        });
        return;
      }
      if (initialPrompt && getSurface() === "workspace" && shell.getSurfaceNavGen?.() === handoffNavGen &&
          context.settings.isAiReady() &&
          projectState.snapshot?.projectSessionId === snap.projectSessionId &&
          (snap.project.engineId !== "godot-4" || settingsState.godotStatus?.available)) {
        await context.turns.handleComposerSubmit();
      } else {
        context.stream.addNote("agent", `已创建 ${engineDisplayName(snap.project.engineId)} 项目「${snap.project.name}」。`, {
          subtext: initialPrompt ? "创意已保存在项目中。配置好创作环境后即可发送。" : "在下方输入游戏创意，或打开代码开始制作。",
        });
      }
      return;
    }

    if (isPilot) {
      turnState.isBootstrapping = false;
      turnState.activeTurnPhase = null;
      await ensureLocalPilotReady(snap);
      return;
    }

    if (original && snap.pointers.previewRev !== null) {
      await mountWorkspaceStage(snap);
      return;
    }

    if (initialPrompt) {
      context.stream.addNote("agent", tr("创意已填入对话框，模板尚未改动。", "Your idea is in chat. The template is unchanged."), {
        subtext: context.settings.isAiReady()
          ? tr("可以先试玩，准备好后点击「发送」开始改编。", "Play first, then click Send when you’re ready to remix.")
          : tr("可以先试玩，连接 AI 后再点击「发送」。", "Play first, then connect AI and click Send to remix."),
      });
    }

    if (snap.project.engineId === "godot-4") {
      if (!shell.enterWorkspace) closeWelcome();
      await context.settings.refreshGodotStatus();
      if (!isCurrent()) return;
      turnState.isBootstrapping = false;
      turnState.activeTurnPhase = null;
      shell.updateStatusChrome();
      context.settings.renderGodotUi();
      context.stream.addNote("agent", `已创建 Godot 4 项目「${snap.project.name}」。准备好 Godot 环境后，点击「构建并试玩 v1」即可开始构建。`);
      return;
    }

    const activeLocale = currentLocale();
    const isEnLocale = activeLocale === "en-US";
    const displayedName = resolveDisplayedProjectName(snap.project, activeLocale, projectState.engineCatalog);
    const tplMeta = findCatalogTemplateBySkeleton(projectState.engineCatalog, snap.project.skeletonId);
    const label = isEnLocale
      ? (snap.project.skeletonId === "pixel-dash"
        ? `${displayedName} · A/D to move, W/↑/Space to jump. Hold to jump higher. Shift to dash.`
        : snap.project.skeletonId === "gate-rush"
          ? `${displayedName} (3-Stage Legion Campaign) is live! Switched to 9:16 portrait — swipe or press A/D to steer & shoot-charge gates, press 1 / 2 / 3 for tactical skills, and defeat bosses to forge field upgrades.`
          : snap.project.skeletonId === "reedlight-post"
            ? `${displayedName} is live. Row with ↑ or Space, steer with ← / →, reverse with ↓, or use the on-screen touch buttons.`
            : snap.project.skeletonId === "alpine-drift"
              ? `${displayedName} (3D Alpine Ski Action) is live! Carve with A/D or Left/Right, boost with Shift, switch between 6 original riders with 1–6 or Tab.`
              : snap.project.skeletonId === "unbound-nightline"
                  ? `${displayedName} is live. After the 3-2-1-GO launch, drive with WASD / arrows, hold Space to drift-charge nitro, press Shift to boost, C for camera, and V for free cruise.`
                  : snap.project.skeletonId === "runespire-vale"
                    ? `${displayedName} (5v5 High-Fantasy MOBA) is live! Pick a champion and lane to enter the vale — move with WASD / right-click, cast Q/W/E/R abilities, and open Armory (P) or Talents (T) anytime.`
                    : snap.project.skeletonId === "brasswind-skyport"
                      ? `${displayedName} (3D Tri-Mode Skyport) is live! Press 1/2/3 anytime to hop between Wing-Bike city roaming, 3-Car Steam Train (Space auto-cruise through the city loop, Tab Cabin Window, E station mail), and Pure Free-Flight Brass Skiff (WASD fly, Space/E up, Q/C down, Shift boost).`
                      : snap.project.skeletonId === "atelier-chronometer"
                        ? `${displayedName} (3D Horological Sculpture) is live! Click the 3 brass-and-blued clutch levers to shift ratios, strum the 128-tine steel comb, toggle 16 rotary drum pins, drag the WIND roller to surge torque, and explore macro views.`
                        : snap.project.skeletonId === "breakwater-ops"
                          ? `${displayedName} (3D Tactical FPS) is live! Starts in 3v3 Tidal Bay Team Deathmatch with Rain-Night Campaign available from the cover or pause menu — move with WASD, Shift sprint, C crouch/slide, Left-click fire, Right-click ADS, and R reload.`
                          : snap.project.skeletonId === "open-world-racing"
                            ? `${displayedName} (3D Street Racing) is live! Cruise Shinmachi or launch the Shinmachi Loop race — drive with WASD / arrows, drift with Space, switch cars with C, cycle weather with T, and recover with R.`
                            : snap.project.engineId === "three-3d"
                    ? `${displayedName} (${tplMeta?.name ?? "Three.js 3D Project"}) is live!`
                    : `${displayedName} playable draft is live!`)
      : (snap.project.skeletonId === "pixel-dash"
        ? `${displayedName} · A/D 移动，W / ↑ / 空格跳跃，按住跳得更高。Shift 空中冲刺。`
        : snap.project.skeletonId === "gate-rush"
          ? `${displayedName}（星门战团 · 3 关战役模板）已启动！已自动切到 9:16 竖屏比例，滑屏或 A/D 走位射击养门进化武器，按 1 / 2 / 3 释放三大战术技能，击败 Boss 解锁战地强化三选一。`
          : snap.project.skeletonId === "reedlight-post"
            ? `${displayedName} · 按 ↑ 或空格划桨，← / → 转向，↓ 倒划。也可用画面下方的触屏按钮。`
            : snap.project.skeletonId === "alpine-drift"
              ? `${displayedName}（极雪御行 · 6 英雄 3D 滑雪模板）已启动！A/D 或左右方向键粉雪切弯、Shift 喷气冲刺、1–6 或 Tab 随时切换 6 位原创英雄与专属载具。`
              : snap.project.skeletonId === "unbound-nightline"
                  ? `${displayedName} · 发车后用 WASD / 方向键驾驶，空格漂移蓄氮气，Shift 加速。`
                  : snap.project.skeletonId === "runespire-vale"
                    ? `${displayedName}（西方暗黑高魔 5v5 峡谷竞技）已启动！选定英雄与分路即可开战，WASD / 右键走位、Q/W/E/R 施放技能，随时按 P 开装备库或 T 选天赋。`
                    : snap.project.skeletonId === "brasswind-skyport"
                      ? `${displayedName}（铜风浮港 · 单车逛城 · 蒸汽小火车观景投邮 · 极简自由飞艇）已启动！随时按 1/2/3 秒切单车、城内蒸汽小火车（空格自动巡航、Tab 观景窗、E 站台投邮）与极简自由飞艇（WASD 飞行、空格/E 上升、Q/C 下降、Shift 加速）。`
                      : snap.project.skeletonId === "atelier-chronometer"
                        ? `${displayedName}（星晷工坊 · 开放式五层精密机械雕塑）已启动！点击画布上 3 组黄铜烤蓝离合杆实时变速、划拨 128 齿钢音梳演奏、点按 16 枚滚筒黄铜音钉编曲，拖拽上弦滚轮驱动机芯或步入大师谐振调校。`
                        : snap.project.skeletonId === "breakwater-ops"
                          ? `${displayedName}（断潮行动 · 3V3 潮汐湾团队竞技 + 雨夜海港战役）已启动！默认进入 3V3 团队竞技，可在封面或暂停菜单随时切换雨夜战役；WASD 移动、Shift 冲刺、C 蹲伏/滑铲、左键开火、右键全息举枪瞄准、R 换弹。`
                          : snap.project.skeletonId === "open-world-racing"
                            ? `${displayedName}（开放世界赛车 · 日本新町街头竞速）已启动！可自由巡航或发起新町环线赛——WASD / 方向键驾驶、空格漂移、C 切换车辆、T 切换雨晴天气、R 回到赛道。`
                            : snap.project.engineId === "three-3d"
                    ? `${displayedName}（${tplMeta?.nameZh ?? "Three.js 3D 项目"}）已启动！`
                    : `${displayedName} 试玩草稿已启动！`);
    const guide = snap.project.skeletonId === "citrus-circuit"
      ? tr(`${displayedName} · ← / → 转向，按住空格漂移，松开加速。点「调手感」更换卡丁车涂装。`,
        `${displayedName} · Steer with ← / →. Hold Space to drift and release to boost. Open Tuning to change kart paint.`)
      : snap.project.skeletonId === "basalt-cove"
        ? tr(`${displayedName} · 按 W 起步，A / D 转向，空格拉手刹。沿旗门开到海边，按 C 换视角。可在「调手感」里调整转向响应。`,
          `${displayedName} · Press W to drive, A / D to steer and Space for the handbrake. Follow the flags to the sea. Press C to change views or open Tuning to adjust steering.`)
        : label;
    context.stream.addNote("agent", guide, snap.pointers.previewRev !== null ? {} : {
      subtext: tr("可直接试玩。保存改动或生成发布版本时会运行自动验收。",
        "Play now. Checks run when you save changes or build a release."),
    });
    await context.preview.mountPreviewRevision({ projectSessionId: snap.projectSessionId, captureFreeze: false });
    if (!isCurrent()) return;
    turnState.isBootstrapping = false;
    turnState.activeTurnPhase = null;
    shell.updateStatusChrome();
    // The first guide may have rendered before the template iframe was attached.
    context.stream.renderStream();
  }

  async function startZeroKeyQuickStart(opts: {
    name: string;
    engineId: "phaser-2d" | "three-3d";
    skeletonId: string;
    remix: boolean;
  }): Promise<void> {
    if (shell.isAnyWriteRunning() || projectState.projectSwitching) return;
    cancelWelcomePreparation();
    closeNewProjectModal();
    const navGen = shell.getSurfaceNavGen?.();
    projectState.projectSwitching = true;
    context.turns.clearPromptQueueAndRetry("project_switch");
    context.exporter.closeExportFactoryModal();
    context.exporter.closeCloudPublishModal();
    context.preview.closeClipStudioModal();
    context.skills.resetProjectSkillContext();
    try {
      turnState.isBootstrapping = true;
      turnState.activeTurnPhase = "准备试玩舞台";
      shell.updateStatusChrome();

      const { name, engineId, skeletonId } = opts;
      const snap = await desktop.createManagedProject({
        name,
        engineId,
        skeletonId,
        autoBootstrapV1: false,
        bootstrapMode: "template_fast",
      });
      projectState.projectSwitching = false;
      const claimForeground = shell.getSurfaceNavGen?.() === navGen;
      await activateNewProjectSnapshot(snap, undefined, undefined, undefined, undefined, claimForeground);
      // Leave a later navigation or project switch alone while the preview is mounting.
      if (opts.remix && claimForeground && getSurface() === "workspace" && shellState.activeTab === "game" &&
          projectState.snapshot?.projectSessionId === snap.projectSessionId && !projectState.projectSwitching) {
        shell.setActiveTab("tuning");
        const paint = dom.fullTuneList.querySelector<HTMLElement>('[data-choice-key="kartPaint"] button[aria-pressed="true"]');
        paint?.focus();
      }
    } catch (err) {
      projectState.projectSwitching = false;
      void context.skills.refreshProjectSkills(await refreshSnapshot());
      turnState.isBootstrapping = false;
      turnState.activeTurnToken = null;
      turnState.activeTurnPhase = null;
      shell.updateStatusChrome();
      shell.showToast(`启动失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    }
  }

  async function handleCreateProjectFromModal(playTemplate?: StudioTemplateCatalogItem): Promise<void> {
    if (newProjectCreatePending || shell.isAnyWriteRunning() || projectState.projectSwitching) return;
    showNewProjectCreateError(null);
    const name = playTemplate
      ? resolveLocalizedTemplateName(playTemplate, currentLocale())
      : dom.inpNewProjName.value.trim();
    if (!name) {
      showNewProjectCreateError(tNewProj("newProj.errNameRequired"));
      dom.inpNewProjName.focus();
      return;
    }
    const engineId = playTemplate?.engineId ?? localState.newProjEngineId;
    const engineTemplates = selectableTemplatesForEngine(availableEngines(), engineId);
    const selectedTemplate = engineTemplates.find((t) => t.skeletonId === localState.newProjSkeletonId);
    const skeletonId = playTemplate?.skeletonId ?? (
      localState.newProjStarterMode === "blank"
        ? "blank"
        : selectedTemplate?.skeletonId ?? defaultSkeleton(engineId));
    const createInitialPrompt =
      skeletonId === LOCAL_HARBOR_POST_SKELETON_ID
        ? getHarborPilotInitialPrompt(currentLocale())
        : undefined;
    const selection = {
      engineId,
      skeletonId,
      ...(createInitialPrompt ? { initialPrompt: createInitialPrompt } : {}),
    };
    const useCustomDir = !playTemplate && localState.newProjUseCustomDir;
    if (useCustomDir && !localState.newProjCustomDir) {
      showNewProjectCreateError(tNewProj("newProj.errCustomDirRequired"));
      dom.newProjLocDetails.open = true;
      dom.btnPickNewProjDir.focus();
      return;
    }

    setNewProjectCreatePending(true);
    const navGen = shell.getSurfaceNavGen?.();
    projectState.projectSwitching = true;
    let created = false;
    try {
      turnState.isBootstrapping = true;
      turnState.activeTurnPhase = "创建项目";
      shell.updateStatusChrome();

      const useFastTemplateV1 = isFastTemplateBaselineSkeleton(engineId, skeletonId);
      const snap = useCustomDir
        ? await desktop.createProjectAtAuthorizedDir({
            targetDir: localState.newProjCustomDir,
            name,
            ...selection,
            autoBootstrapV1: false,
            ...(useFastTemplateV1 ? { bootstrapMode: "template_fast" as const } : {}),
          })
        : await desktop.createManagedProject({
            name,
            ...selection,
            autoBootstrapV1: false,
            ...(useFastTemplateV1 ? { bootstrapMode: "template_fast" as const } : {}),
          });
      created = true;
      setNewProjectCreatePending(false);
      closeNewProjectModal();
      context.turns.clearPromptQueueAndRetry("project_switch");
      context.exporter.closeExportFactoryModal();
      context.exporter.closeCloudPublishModal();
      context.preview.closeClipStudioModal();
      context.skills.resetProjectSkillContext();
      projectState.projectSwitching = false;
      await activateNewProjectSnapshot(snap, undefined, undefined, undefined, undefined, shell.getSurfaceNavGen?.() === navGen);
    } catch (err) {
      projectState.projectSwitching = false;
      turnState.isBootstrapping = false;
      turnState.activeTurnToken = null;
      turnState.activeTurnPhase = null;
      shell.updateStatusChrome();
      const reason = err instanceof Error ? err.message : String(err);
      if (!created) {
        setNewProjectCreatePending(false);
        showNewProjectCreateError(tNewProj("newProj.errCreateFailed", { reason }));
        dom.newProjCreateError.focus();
      } else {
        // The project already exists; do not invite a retry that would create a duplicate.
        shell.showToast(tNewProj("newProj.errOpenAfterCreate", { reason }), 5400);
        void refreshManagedProjects();
      }
      void context.skills.refreshProjectSkills(await refreshSnapshot());
    }
  }

  const resumeProject = createResumeProjectController({
    desktop, shell, projectState,
    normalizePath: normalizeRenameDirKey,
    getSwitchGen: () => projectSwitchGen,
    resume: () => { if (getSurface() !== "workspace") closeWelcome(); },
    open: openFreshProject,
  });

  async function openProjectByPath(projectDir: string, opts?: { preserveView?: true; resumeIfCurrent?: true }): Promise<void> {
    cancelWelcomePreparation("project_switch");
    if (projectState.projectSwitching) return;
    if (opts?.resumeIfCurrent) return resumeProject(projectDir);
    return openFreshProject(projectDir, opts);
  }

  async function openFreshProject(projectDir: string, opts?: {
    preserveView?: true;
    acceptReplacement?(snap: StudioProjectSnapshot): boolean;
  }): Promise<void> {
    if (shell.isAnyWriteRunning()) return;
    if (!opts?.preserveView) closeNewProjectModal();
    const switchGen = ++projectSwitchGen;
    const navGen = shell.getSurfaceNavGen?.();
    const preserveView = () => opts?.preserveView || shell.getSurfaceNavGen?.() !== navGen;
    const isCurrentSwitch = (sessionId: string) =>
      switchGen === projectSwitchGen &&
      projectState.snapshot?.projectSessionId === sessionId;

    projectState.projectSwitching = true;
    let opened = false;
    try {
      resetWorkspacePanels();
      workspaceStageMount?.controller.abort();
      const snap = await desktop.openProject({ projectDir, autoBootstrapV1: false });
      if (switchGen !== projectSwitchGen) return;
      if (opts?.acceptReplacement && !opts.acceptReplacement(snap)) return;
      opened = true;
      context.preview.discardDeferredMount();
      context.stream.clearHistory();
      await stage.unmount(dom.stageFrame);
      if (switchGen !== projectSwitchGen) return;
      context.preview.clearSelectionUi();
      setProjectSnapshot(snap);
      context.revisions.clearRevisionDiffs();
      context.stream.clearNotes();
      tuningState.savedPreAbDraft = null;
      stage.setAbState(null);
      context.tuning.syncDraftFromSnapshot();
      context.preview.applyStageAspectForSkeleton(snap.project.skeletonId);
      if (!preserveView()) {
        if (shell.enterWorkspace) {
          shell.enterWorkspace({ tab: "game", preserveWelcomePrep: true });
        } else {
          closeWelcome();
          shell.setActiveTab("game");
        }
      }

      // Launch chat history, lightweight rail refresh, and storage stats asynchronously in parallel
      // under strict generation + session fencing so first-frame preview mounting is NEVER blocked.
      const launchParallelPostSwitchTasks = (): void => {
        void Promise.resolve()
          .then(() => {
            if (isCurrentSwitch(snap.projectSessionId)) return context.stream.refreshChatHistory(snap);
          })
          .catch(() => {});
        void refreshManagedProjects({ mode: "rail" });
        void refreshStorageUsage();
        renderRail();
        context.tuning.renderTuningPanel();
        context.stream.showWorkspaceRecoveryBackup(snap);
        context.stream.renderStream();
        // Defer non-visible tab & popover renders so stage mounting claims the main thread first.
        queueMicrotask(() => {
          if (!isCurrentSwitch(snap.projectSessionId)) return;
          context.assets.renderAssetsPanel();
          context.revisions.renderVersionPopover();
        });
      };

      // Rebinding a lost session must not repeat an unfinished pilot build, even on a deferred mount.
      if (opts?.acceptReplacement && snap.pointers.previewRev === null && isLocalPlayablePilotProject(snap)) {
        launchParallelPostSwitchTasks();
        return;
      }
      if (preserveView() && !canShowWorkspaceStage()) {
        launchParallelPostSwitchTasks();
        if (!isBlankUninitializedProject(snap) && !snap.interruptedBeforeV1 &&
            (snap.project.engineId !== "godot-4" || snap.pointers.previewRev !== null)) {
          deferredWorkspaceStage = { sessionId: snap.projectSessionId, announcePilotReady: false };
        }
        return;
      }

      if (isBlankUninitializedProject(snap)) {
        closeWelcome();
        launchParallelPostSwitchTasks();
        const instantDraft = findInstantOriginalDraftByProject({
          projectId: snap.project.projectId,
          workspaceDir: snap.workspaceDir,
        });
        const draft = projectState.drafts.workspace;
        const emptyComposer = !dom.composerInput.value.trim() && !draft.attachments.length && !draft.reads.pending;
        if (instantDraft && (emptyComposer || dom.composerInput.value.trim() === instantDraft.rawPrompt.trim())) {
          if (emptyComposer) context.turns.setComposerPromptText?.(instantDraft.rawPrompt, false);
          const pendingDraft = {
            projectSessionId: snap.projectSessionId,
            rawPrompt: instantDraft.rawPrompt,
            creationId: instantDraft.creationId,
          };
          const reportMissingAttachments = () => {
            context.turns.setPendingInstantFirstDraft?.({ ...pendingDraft, confirmMissingAttachments: true });
            const msg = "上次附带的参考图未能恢复。请重新添加参考图，或选择仅用文字继续。";
            context.stream.addNote("agent", msg, {
              actionLabel: "仅用文字继续",
              onAction: () => {
                if (isCurrentSwitch(snap.projectSessionId) && snap.pointers.previewRev === null) {
                  context.turns.setPendingInstantFirstDraft?.(pendingDraft);
                  dom.composerInput.focus?.();
                }
              },
            });
            shell.showToast(msg, 4200);
          };
          if (draft.attachments.length || draft.reads.pending) {
            context.turns.setPendingInstantFirstDraft?.(pendingDraft);
          } else if (emptyComposer && instantDraft.attachmentDraftKey && instantDraft.attachmentState !== "failed") {
            context.turns.setPendingInstantFirstDraft?.({ ...pendingDraft, attachmentsLoading: true });
            const reads = draft.reads;
            void loadWelcomeDraftAttachments(instantDraft.attachmentDraftKey, {
              ...(instantDraft.attachmentCount ? { expectedCount: instantDraft.attachmentCount } : {}),
            }).then((loaded) => {
              if (!isCurrentSwitch(snap.projectSessionId) || projectState.drafts.workspace !== draft) return;
              if (draft.reads !== reads || reads.pending || draft.attachments.length || dom.composerInput.value !== instantDraft.rawPrompt) {
                context.turns.setPendingInstantFirstDraft?.(null);
                return;
              }
              if (loaded.ok) {
                if (context.turns.setDraftAttachments?.(snap.projectSessionId, loaded.attachments) === false) {
                  reportMissingAttachments();
                } else context.turns.setPendingInstantFirstDraft?.(pendingDraft);
              } else reportMissingAttachments();
            });
          } else if (instantDraft.attachmentCount) {
            reportMissingAttachments();
          } else {
            context.turns.setPendingInstantFirstDraft?.(pendingDraft);
          }
          void Promise.resolve()
            .then(() =>
              desktop.getChatHistory?.({
                projectId: snap.project.projectId,
                projectSessionId: snap.projectSessionId,
              }),
            )
            .then((history) => {
              if (!isCurrentSwitch(snap.projectSessionId)) return;
              if (!history || (history.items.length === 0 && !history.interruptedTurn)) {
                context.stream.addNote("agent", "该项目尚未生成首版游戏，已为你恢复之前的创意草稿。", {
                  subtext: context.settings.isAiReady()
                    ? "点击「继续创作」或在下方编辑后按 Enter 发送（打开项目不会自动扣费外发）。"
                    : "连接 AI 后点击「继续创作」或按 Enter 发送。",
                  actionLabel: "继续创作",
                  onAction: () => {
                    if (projectState.snapshot?.projectSessionId !== snap.projectSessionId) return;
                    void context.turns.handleComposerSubmit();
                  },
                });
              }
            })
            .catch(() => {});
        } else if (snap.project.preparedOriginal && snap.constraints?.creatorRequest && emptyComposer) {
          context.turns.setComposerPromptText?.(snap.constraints.creatorRequest, true);
        }
        if (snap.project.engineId === "godot-4") {
          await context.settings.refreshGodotStatus();
          if (!isCurrentSwitch(snap.projectSessionId)) return;
        }
        shell.updateStatusChrome();
        context.settings.renderGodotUi();
        return;
      }

      if (snap.interruptedBeforeV1 || (snap.project.engineId === "godot-4" && snap.pointers.previewRev === null)) {
        closeWelcome();
        launchParallelPostSwitchTasks();
        if (snap.project.engineId === "godot-4") await context.settings.refreshGodotStatus();
        if (!isCurrentSwitch(snap.projectSessionId)) return;
        shell.updateStatusChrome();
        context.settings.renderGodotUi();
        return;
      }

      if (isLocalPlayablePilotProject(snap)) {
        closeWelcome();
        launchParallelPostSwitchTasks();
        projectState.projectSwitching = false;
        await ensureLocalPilotReady(snap);
        return;
      }

      if (preserveView()) {
        launchParallelPostSwitchTasks();
        await mountWorkspaceStage(snap);
        return;
      }

      // Mount the stage preview immediately once openProject returns the authoritative snapshot.
      const mountPromise = context.preview.mountPreviewRevision({
        projectSessionId: snap.projectSessionId,
        captureFreeze: false,
      });
      launchParallelPostSwitchTasks();
      await mountPromise;
      if (!isCurrentSwitch(snap.projectSessionId)) return;
      shell.updateStatusChrome();
      context.settings.renderGodotUi();
    } catch (err) {
      if (switchGen !== projectSwitchGen) return;
      // An inconclusive replacement must not clear the retained snapshot via refreshSnapshot.
      if (opts?.acceptReplacement) {
        shell.showToast(err instanceof Error ? err.message : String(err), 4200);
        return;
      }
      // A cancelled Welcome request may have left its newly created project
      // active in the host. Never activate it while recovering the previous view.
      if (opts?.preserveView && !opened) {
        await desktop.closeProject().catch(() => {});
        if (switchGen !== projectSwitchGen) return;
        setProjectSnapshot(null);
        shell.showToast(`重新打开原项目失败：${err instanceof Error ? err.message : String(err)}`, 4200);
        return;
      }
      const actual = await refreshSnapshot();
      if (switchGen !== projectSwitchGen) return;
      if (!actual) {
        await resetToNoProjectState();
      } else {
        if (!opened && stage.getCurrentPreview()?.projectSessionId !== actual.projectSessionId) {
          void context.stream.refreshChatHistory(actual).catch(() => {});
          if (actual.pointers.previewRev !== null && isLocalPlayablePilotProject(actual)) {
            await mountWorkspaceStage(actual);
          } else if (actual.pointers.previewRev !== null) {
            void context.preview.mountPreviewRevision({
              projectSessionId: actual.projectSessionId,
              captureFreeze: false,
            }).catch(() => {});
          }
        }
        renderRail();
        context.tuning.renderTuningPanel();
        context.assets.renderAssetsPanel();
        context.revisions.renderVersionPopover();
        shell.updateStatusChrome();
      }
      shell.showToast(`打开项目失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    } finally {
      if (switchGen === projectSwitchGen) {
        projectState.projectSwitching = false;
        const activeSnap = projectState.snapshot;
        // Settlement rejects responses during a switch. Restore once the session is bound.
        if (activeSnap) void context.turns.restoreCreationJobProgress?.(activeSnap);
        void context.skills.refreshProjectSkills(activeSnap);
        context.assets.renderArtBibleCard();
        if (shellState.activeTab === "code") void context.revisions.refreshCodeExplorer();
        if (shellState.activeTab === "assets") void context.assets.refreshWorkspaceMediaSection();
        context.tuning.renderGuardrailsSection();
        shell.updateStatusChrome();
        resumeWorkspaceStage();
      }
    }
  }

  function bindEvents(): void {
    dom.btnWelcomeStart.addEventListener("click", () => void openNewProjectModal(undefined, "template"));
    dom.btnWelcomeSeeAll.addEventListener("click", () => openProjectsHub());
    dom.btnHomeTemplates?.addEventListener("click", () => void openNewProjectModal(undefined, "template"));
    dom.btnHomeNewGame?.addEventListener("click", () => {
      showcase?.pause();
      dom.welcomeOverlay.scrollTop = 0;
      dom.inpWelcomeHeroIdea.focus();
    });
    if (dom.homeInspoRow) {
      showcase = createHomeShowcase({
        overlay: dom.welcomeOverlay,
        grid: dom.welcomeQuickTemplates,
        input: dom.inpWelcomeHeroIdea,
        getLocale: currentLocale,
        getSurface,
        hasDraft: () => Boolean(welcomeOriginal.getDraft() || welcomeOriginal.getLatestInstantDraft() ||
          context.turns.getDraftAttachments?.("home").length || context.turns.isReadingDraftAttachments?.("home")),
        syncPlaceholder: syncWelcomeHeroIdeaPlaceholder,
        showToast: message => shell.showToast(message, 2600),
        start: (game, name, remix) => void startZeroKeyQuickStart({ ...game, name, remix }),
      });
      for (const trigger of [dom.btnWelcomeStart, dom.btnWelcomeSeeAll, dom.btnWelcomeOpen, dom.btnHomeTemplates,
        dom.btnRailAiSettings, dom.btnComposerAi, dom.btnComposerAttach, dom.homeContinue]) {
        trigger.addEventListener("click", () => showcase?.pause());
      }
    }
    bindHomeFooterExternalLink({
      linkEl:
        typeof document !== "undefined" && typeof document.getElementById === "function"
          ? document.getElementById("home-lobby-voxa3d-link")
          : null,
      desktop,
    });
    context.turns.setOnHomeAttachmentsChanged?.(() => {
      showcase?.pause();
      if (!restoringWelcomeDraft) cancelWelcomePreparation("attachments");
    });
    const handleWelcomeHeroSubmit = async (opts?: {
      draft?: WelcomeOriginalDraftRecord;
      reprepare?: boolean;
      instantDraft?: InstantOriginalDraftRecord;
      instantVerifyOnly?: boolean;
      attachments?: UserPromptImageAttachment[];
      preserveHomeDraft?: boolean;
    }) => {
      if (pendingWelcomeRequest || welcomeOriginal.isBusy() || shell.isAnyWriteRunning() || projectState.projectSwitching) return;
      if (!opts && context.turns.isReadingDraftAttachments?.("home")) {
        shell.showToast("正在读取参考图，请稍候再试。", 2400);
        return;
      }
      const welcomeIsActive = () =>
        getSurface() === "home" &&
        !dom.projectsHubModal?.classList?.contains("open") &&
        !dom.newProjectModal?.classList?.contains("open") &&
        !dom.aiSettingsModal?.classList?.contains("open");
      if (!welcomeIsActive()) return;
      const observedInput = dom.inpWelcomeHeroIdea?.value.trim() ?? "";
      const rawIdea = opts?.instantDraft?.rawPrompt ?? opts?.draft?.rawPrompt ?? observedInput;
      if (!rawIdea) {
        if (!opts && showcase && !dom.inpWelcomeHeroIdea.value && !context.turns.getDraftAttachments?.("home").length &&
            !welcomeOriginal.getDraft() && !welcomeOriginal.getLatestInstantDraft()) {
          showcase.useIdea();
          return;
        }
        dom.inpWelcomeHeroIdea?.focus();
        shell.showToast(tr("先写下你的游戏想法，或点击开玩直接试玩。", "Describe your idea or choose Play to try a game."), 2800);
        return;
      }
      const style: ArtRecipeFamilyId | null = opts?.instantDraft
        ? opts.instantDraft.style
        : opts?.draft
          ? opts.draft.style
          : null;
      const idea = opts?.instantDraft?.decoratedPrompt ?? opts?.draft?.decoratedPrompt ?? rawIdea;
      const route = resolveInstantOriginalPromptStart(rawIdea);
      const homeAttachments = opts
        ? [...(opts.attachments ?? [])]
        : [...(context.turns.getDraftAttachments?.("home") ?? [])];

      const matchingLegacyDraft = opts ? null : welcomeOriginal.getDraft();
      const legacyDraft = opts?.draft ?? (
        matchingLegacyDraft?.rawPrompt === rawIdea &&
        matchingLegacyDraft.style === style &&
        hasWelcomeOriginalDiskTarget(matchingLegacyDraft)
          ? matchingLegacyDraft
          : null
      );
      const legacyDiskDraft = legacyDraft && hasWelcomeOriginalDiskTarget(legacyDraft) ? legacyDraft : null;
      if (legacyDraft && needsWelcomeOriginalDiskCheck(legacyDraft) && !legacyDiskDraft) return;
      const useLegacyPreparedFlow = Boolean(opts?.draft || legacyDraft);

      const startingSnapshot = projectState.snapshot;
      const startingSwitchGen = projectSwitchGen;
      const sameProjectSelection = () =>
        projectSwitchGen === startingSwitchGen &&
        projectState.snapshot?.projectSessionId === startingSnapshot?.projectSessionId;
      const token = Symbol();
      pendingWelcomeRequest = token;

      async function restorePreviousSelection(actual?: StudioProjectSnapshot): Promise<void> {
        if (!sameProjectSelection() || actual?.projectSessionId === startingSnapshot?.projectSessionId) return;
        if (startingSnapshot) {
          await openProjectByPath(startingSnapshot.workspaceDir, { preserveView: true });
        } else if (actual) {
          projectState.projectSwitching = true;
          try {
            await desktop.closeProject();
          } finally {
            projectState.projectSwitching = false;
            shell.updateStatusChrome();
          }
        }
        void refreshManagedProjects();
      }

      // =========================================================================
      // PATH A: New Item 95 Scheme 1 (Local Instant v0 -> < 1s Workspace Entry)
      // Also runs local Pilot planner first when fresh blank original!
      // =========================================================================
      if (!useLegacyPreparedFlow && (opts?.instantDraft || route.skeletonId === "blank")) {
        const t0 = performance.now();
        let plannerMs: number | undefined;
        let localPlayable: FastFirstPlayablePlanResponse["localPlayable"];
        const boundDraft = !opts && homeDraftId
          ? welcomeOriginal.getInstantDrafts().find(item => item.creationId === homeDraftId && item.state === "awaiting_connection")
          : undefined;
        const creationId = opts?.instantDraft?.creationId ?? boundDraft?.creationId ?? createWelcomeOriginalRequestId(welcomeOriginal.getEpoch());
        const initialAiFingerprint = context.settings.isAiReady() ? getCurrentAiFingerprint() : undefined;
        const pendingAiSettingsBeforeSubmit = getPendingAiSettingsWrite(settingsState) ? settingsState.aiSettings : undefined;
        const checkConnection = !opts?.instantDraft && !initialAiFingerprint;
        let activeEpoch = checkConnection
          ? welcomeOriginal.getEpoch()
          : welcomeOriginal.beginLocalCreatingStatus(opts?.instantVerifyOnly === true).epoch;
        let handedOff = false;
        let instantCreationId: string | undefined;
        let saved: StudioProjectSnapshot | undefined;

        const isRequestCurrent = () =>
          pendingWelcomeRequest === token &&
          welcomeOriginal.getEpoch() === activeEpoch &&
          sameProjectSelection() &&
          welcomeIsActive() &&
          (opts?.instantDraft || (dom.inpWelcomeHeroIdea?.value.trim() ?? "") === observedInput);

        try {
          // 1. Preserve zero-key Pilot detection (Clockwork / Harbor Post) for fresh blank ideas.
          if (
            !opts?.instantDraft &&
            idea.length <= FAST_PLAN_MAX_PROMPT_CHARS &&
            typeof desktop.planFastFirstPlayable === "function"
          ) {
            const plan = await desktop
              .planFastFirstPlayable({
                prompt: idea,
                ...(style ? { preferredArtRecipeFamily: style } : {}),
              })
              .catch(() => undefined);
            plannerMs = Math.round((performance.now() - t0) * 100) / 100;
            if (!isRequestCurrent() || shell.isAnyWriteRunning() || projectState.projectSwitching) return;
            const candidate = parseLocalPlayablePlanMetadata(plan?.localPlayable);
            if (candidate) {
              localPlayable = candidate;
            }
          }

          // Pilot route (Clockwork / Harbor Post) stays on its exact original v1 bootstrap flow.
          if (localPlayable) {
            if (checkConnection) activeEpoch = welcomeOriginal.beginLocalCreatingStatus(false).epoch;
            const pilotName =
              localPlayable.title.trim() ||
              getDefaultNewProjectName(localPlayable.engineId, "template", localPlayable.skeletonId);
            projectState.projectSwitching = true;
            turnState.isBootstrapping = true;
            turnState.activeTurnPhase = "创建项目";
            shell.updateStatusChrome();
            try {
              saved = await desktop.createManagedProject({
                name: pilotName,
                engineId: localPlayable.engineId,
                skeletonId: localPlayable.skeletonId,
                initialPrompt: idea,
                autoBootstrapV1: false,
              });
            } finally {
              projectState.projectSwitching = false;
              turnState.isBootstrapping = false;
              turnState.activeTurnPhase = null;
              shell.updateStatusChrome();
            }
            if (!isRequestCurrent()) {
              await restorePreviousSelection(saved);
              return;
            }
            handedOff = true;
            welcomeOriginal.markHandedOff(activeEpoch, { isOriginal: false });
            if (pendingWelcomeRequest === token) {
              pendingWelcomeRequest = null;
              welcomeAiFingerprintInUse = undefined;
            }
            if (!opts?.preserveHomeDraft) {
              if (dom.inpWelcomeHeroIdea) {
                dom.inpWelcomeHeroIdea.value = "";
                autoResizeWelcomeHeroInput();
              }
              context.turns.clearDraftAttachments?.("home");
            }
            context.turns.clearPromptQueueAndRetry("project_switch");
            context.exporter.closeExportFactoryModal();
            context.exporter.closeCloudPublishModal();
            context.preview.closeClipStudioModal();
            context.skills.resetProjectSkillContext();
            await activateNewProjectSnapshot(saved, undefined, undefined, undefined, homeAttachments);
            return;
          }

          // A local pilot needs no account. For an original, never turn a disconnected
          // click into a paid request if settings change while the planner is pending.
          // Keep the Home draft (including images) intact until another explicit submit.
          if (!opts?.instantDraft && (!initialAiFingerprint || !context.settings.isAiReady())) {
            const key = homeAttachments.length ? createWelcomeAttachmentDraftKey() : undefined;
            const stored = key ? await saveWelcomeDraftAttachments(key, homeAttachments) : null;
            if (!isRequestCurrent() || (boundDraft && homeDraftId !== boundDraft.creationId)) {
              if (key && stored?.ok) void deleteWelcomeDraftAttachments(key);
              return;
            }
            const savedLocally = welcomeOriginal.rememberHomeDraft({
              creationId, rawPrompt: rawIdea, decoratedPrompt: idea, style,
              initialName: deriveInstantOriginalTitle(rawIdea, { locale: currentLocale() }),
              engineId: route.engineId,
              ...(key ? { attachmentDraftKey: key, attachmentCount: homeAttachments.length } : {}),
              attachmentState: !key ? "none" : stored?.ok ? "ready" : "failed",
            });
            if (savedLocally || welcomeOriginal.getInstantDrafts().some(item => item.creationId === creationId)) homeDraftId = creationId;
            else if (key && stored?.ok && !isAttachmentKeyReferencedByAnyDraft(key)) void deleteWelcomeDraftAttachments(key);
            welcomeOriginal.refreshRecoveryView();
            if (!savedLocally || (key && !stored?.ok)) {
              shell.showToast(I18N_DICTIONARIES[currentLocale()]["home.draftIncomplete"], 5000);
            }
            if (!context.settings.isAiReady()) {
              await context.settings.openAiSettingsModal("agent");
            } else {
              dom.inpWelcomeHeroIdea?.focus();
            }
            return;
          }

          // 2. Ordinary Original -> Local Instant v0 Creation (ZERO remote prepare/settings/IDB awaits on Home!)
          const instantDraft = opts?.instantDraft;
          instantCreationId = creationId;
          const initialName =
            instantDraft?.initialName ??
            deriveInstantOriginalTitle(rawIdea, { locale: currentLocale() });
          const effectiveEngineId: "phaser-2d" | "three-3d" | "godot-4" =
            instantDraft?.engineId ?? route.engineId;
          const managedRootHint =
            instantDraft?.managedRootHint ?? shellState.desktopInfo?.managedProjectsRoot;
          const expectedWorkspaceDir =
            instantDraft?.expectedWorkspaceDir ??
            computeExpectedManagedWorkspaceDir(managedRootHint, initialName, creationId);

          const frozenAttachments = [...homeAttachments];
          let attKey = instantDraft?.attachmentDraftKey;
          let idbWritePromise: Promise<{ ok: true } | { ok: false; reason: string }> | undefined;
          let initialAttachmentState: "none" | "pending" | "ready" | "failed" = "none";

          if (frozenAttachments.length > 0) {
            if (!attKey) {
              attKey = createWelcomeAttachmentDraftKey();
              initialAttachmentState = "pending";
              const targetKey = attKey;
              idbWritePromise = Promise.resolve().then(() => saveWelcomeDraftAttachments(targetKey, frozenAttachments)).then((res) => {
                const updated = welcomeOriginal.updateInstantDraft(creationId, (prev) =>
                  prev.attachmentDraftKey === targetKey
                    ? { ...prev, attachmentState: res.ok ? "ready" : "failed" }
                    : prev,
                );
                if (res.ok && (!updated || updated.record.attachmentDraftKey !== targetKey)) {
                  void deleteWelcomeDraftAttachments(targetKey);
                }
                void pruneWelcomeDraftAttachments();
                return res;
              });
            } else {
              initialAttachmentState = instantDraft?.attachmentState ?? "ready";
            }
          }

          const started = welcomeOriginal.beginInstantCreating({
            creationId,
            rawPrompt: rawIdea,
            decoratedPrompt: idea,
            style,
            initialName,
            engineId: effectiveEngineId,
            ...(managedRootHint ? { managedRootHint } : {}),
            ...(expectedWorkspaceDir ? { expectedWorkspaceDir } : {}),
            ...(attKey ? { attachmentDraftKey: attKey } : {}),
            ...(frozenAttachments.length > 0 ? { attachmentCount: frozenAttachments.length } : {}),
            attachmentState: initialAttachmentState,
            verifying: opts?.instantVerifyOnly === true,
            keepEpoch: activeEpoch,
          });
          activeEpoch = started.epoch;
          if (boundDraft) homeDraftId = undefined;

          const timingSample: InstantCreateTimingSample = {
            creationId,
            engineId: effectiveEngineId,
            t0,
            ...(plannerMs !== undefined ? { plannerMs } : {}),
          };
          lastInstantCreateTimings = timingSample;
          instantCreateTimingSamples.push(timingSample);
          if (instantCreateTimingSamples.length > 40) instantCreateTimingSamples.shift();

          const runInstantCreateRpc = async (verifyOnly: boolean): Promise<StudioProjectSnapshot> => {
            projectState.projectSwitching = true;
            turnState.isBootstrapping = true;
            turnState.activeTurnPhase = verifyOnly ? "核验已保存的项目" : "创建项目";
            shell.updateStatusChrome();
            try {
              return await desktop.createManagedProject({
                name: initialName,
                engineId: effectiveEngineId,
                skeletonId: "blank",
                initialPrompt: idea,
                autoBootstrapV1: false,
                instantOriginal: {
                  creationId,
                  ...(verifyOnly ? { verifyOnly: true } : {}),
                  ...(instantDraft?.projectId ? { projectId: instantDraft.projectId } : {}),
                  ...(managedRootHint ? { expectedManagedRoot: managedRootHint } : {}),
                },
              });
            } finally {
              projectState.projectSwitching = false;
              turnState.isBootstrapping = false;
              turnState.activeTurnPhase = null;
              shell.updateStatusChrome();
            }
          };

          const shouldVerifyFirst = opts?.instantVerifyOnly === true;
          try {
            saved = await runInstantCreateRpc(shouldVerifyFirst);
          } catch (err) {
            const errKind = classifyInstantOriginalCreateError(err);
            // If verifyOnly confirmed the directory is cleanly absent and no projectId was known,
            // proceed with explicit user-initiated creation under the SAME UUID!
            if (shouldVerifyFirst && errKind === "absent" && !instantDraft?.projectId && isRequestCurrent()) {
              saved = await runInstantCreateRpc(false);
            } else {
              throw err;
            }
          }
          timingSample.createIpcMs = Math.round((performance.now() - t0) * 100) / 100;

          if (!isRequestCurrent()) {
            welcomeOriginal.markInstantCreatedAfterCancel({
              creationId,
              projectId: saved.project.projectId,
              workspaceDir: saved.workspaceDir,
            });
            await restorePreviousSelection(saved);
            return;
          }

          handedOff = true;
          // Release Home single-flight BEFORE workspace first turn runs so Home is never locked to Agent settle.
          if (pendingWelcomeRequest === token) {
            pendingWelcomeRequest = null;
            welcomeAiFingerprintInUse = undefined;
          }
          welcomeOriginal.markInstantHandedOff(activeEpoch, {
            creationId,
            projectId: saved.project.projectId,
            workspaceDir: saved.workspaceDir,
            previewRev: saved.pointers.previewRev,
            state: saved.pointers.previewRev === null ? "saved_pending" : "started",
          });
          if (!opts?.preserveHomeDraft) {
            if (dom.inpWelcomeHeroIdea) {
              dom.inpWelcomeHeroIdea.value = "";
              autoResizeWelcomeHeroInput();
            }
            context.turns.clearDraftAttachments?.("home");
          }
          context.turns.clearPromptQueueAndRetry("project_switch");
          context.exporter.closeExportFactoryModal();
          context.exporter.closeCloudPublishModal();
          context.preview.closeClipStudioModal();
          context.skills.resetProjectSkillContext();

          await activateNewProjectSnapshot(
            saved,
            rawIdea,
            style,
            {
              mode: "instant",
              creationId,
              rawPrompt: rawIdea,
              decoratedPrompt: idea,
              style,
              recovered: Boolean(instantDraft),
              savedToStorage: started.savedToStorage,
              ...(idbWritePromise ? { idbWritePromise } : {}),
              timingSample,
              ...(initialAiFingerprint ? { initialAiFingerprint } : {}),
              ...(pendingAiSettingsBeforeSubmit ? { pendingAiSettingsBeforeSubmit } : {}),
            },
            frozenAttachments,
          );
          return;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (saved) {
            void refreshManagedProjects();
            shell.showToast(`项目已保存，可从「全部项目」打开（${message}）。`, 4800);
          } else if (instantCreationId) {
            const errorKind = classifyInstantOriginalCreateError(err);
            welcomeOriginal.markInstantFailed(activeEpoch, {
              creationId: instantCreationId,
              message,
              errorKind,
            });
            if (errorKind === "other" && sameProjectSelection()) {
              const actual = await desktop.getProjectState?.().catch(() => undefined);
              await restorePreviousSelection(actual).catch(() => {});
            }
          } else if (isRequestCurrent()) {
            shell.showToast(`创建失败：${message}`, 4200);
          }
          return;
        } finally {
          if (pendingWelcomeRequest === token) {
            pendingWelcomeRequest = null;
            welcomeAiFingerprintInUse = undefined;
          }
          if (!handedOff && welcomeOriginal.getEpoch() === activeEpoch && welcomeOriginal.isBusy()) {
            welcomeOriginal.cancel("other");
          }
        }
      }

      // =========================================================================
      // PATH B: Legacy v1 Prepared Original Recovery & Named Template Remix
      // =========================================================================
      const draft = legacyDraft;
      const diskDraft = legacyDiskDraft;
      const tracksOriginal = useLegacyPreparedFlow || route.skeletonId === "blank" || Boolean(diskDraft);
      const epoch = tracksOriginal ? welcomeOriginal.beginSubmit().epoch : welcomeOriginal.getEpoch();
      const isWelcomeRequestCurrent = () => pendingWelcomeRequest === token &&
        welcomeOriginal.getEpoch() === epoch &&
        sameProjectSelection() && welcomeIsActive() &&
        (dom.inpWelcomeHeroIdea?.value.trim() ?? "") === observedInput;
      let aiFingerprint = getCurrentAiFingerprint();
      const isAiConnectionCurrent = () => !getPendingAiSettingsWrite(settingsState) &&
        getCurrentAiFingerprint() === aiFingerprint;
      const canContinue = () => isWelcomeRequestCurrent() && !shell.isAnyWriteRunning() && !projectState.projectSwitching;
      type PreparedTarget = {
        preparationId: string;
        engineId: typeof route.engineId;
        projectName: string;
        decoratedPrompt: string;
        creationId?: string;
        projectId?: string;
        aiFingerprint?: string;
        hostSignature?: string;
        workspaceDir?: string;
        expectedWorkspaceDir?: string;
      };
      let prepared: PreparedTarget | undefined;
      let localPlayable: FastFirstPlayablePlanResponse["localPlayable"];
      let saved: StudioProjectSnapshot | undefined;
      let handedOff = false;
      let persistedAttachmentKey = opts && homeAttachments.length ? draft?.attachmentDraftKey : undefined;
      let newlyWrittenAttachmentKey: string | undefined;
      const failure = { stage: "preparing" as "preparing" | "creating" };

      async function saveProject(target?: PreparedTarget, verifyOnly = false): Promise<StudioProjectSnapshot> {
        const skeletonId = target ? "blank" : localPlayable?.skeletonId ?? route.skeletonId;
        const engineId = target?.engineId ?? localPlayable?.engineId ?? route.engineId;
        const name = target?.projectName ?? localPlayable?.title.trim() ??
          getDefaultNewProjectName(engineId, skeletonId === "blank" ? "blank" : "template", skeletonId);
        const creationId = target?.creationId ?? target?.preparationId;
        const expectedWorkspaceDir = target?.workspaceDir ?? target?.expectedWorkspaceDir ??
          (creationId ? computeExpectedManagedWorkspaceDir(shellState.desktopInfo?.managedProjectsRoot, name, creationId) : undefined);
        if (tracksOriginal) {
          welcomeOriginal.enterCreating(epoch, {
            saving: !verifyOnly,
            verifying: verifyOnly,
            ...(target ? { persistOriginal: {
              ...target,
              rawPrompt: rawIdea,
              style,
              ...(expectedWorkspaceDir ? { expectedWorkspaceDir } : {}),
              ...(persistedAttachmentKey ? { attachmentDraftKey: persistedAttachmentKey } : {}),
              ...(homeAttachments.length > 0 ? { attachmentCount: homeAttachments.length } : {}),
            } } : {}),
          });
        }
        failure.stage = "creating";
        projectState.projectSwitching = true;
        turnState.isBootstrapping = true;
        turnState.activeTurnPhase = "创建项目";
        shell.updateStatusChrome();
        try {
          const request = {
            name,
            engineId,
            skeletonId,
            ...(localPlayable || skeletonId === "blank" ? { initialPrompt: target?.decoratedPrompt ?? idea } : {}),
            ...(target ? { preparationId: target.preparationId } : {}),
            ...(target && creationId && (target.creationId || verifyOnly || target.projectId)
              ? { originalRecovery: {
                creationId,
                verifyOnly,
                ...(target.projectId ? { projectId: target.projectId } : {}),
                ...(expectedWorkspaceDir ? { expectedWorkspaceDir } : {}),
              } }
              : {}),
            autoBootstrapV1: false,
          };
          return await desktop.createManagedProject(request);
        } finally {
          projectState.projectSwitching = false;
          turnState.isBootstrapping = false;
          turnState.activeTurnPhase = null;
          shell.updateStatusChrome();
        }
      }

      try {
        if (!localPlayable && tracksOriginal) {
          // Persist reference image payloads under an immutable key BEFORE updating text record or calling enhancePrompt.
          if (homeAttachments.length > 0 && !persistedAttachmentKey &&
              (diskDraft || context.settings.isAiReady() || getPendingAiSettingsWrite(settingsState))) {
            const freshKey = createWelcomeAttachmentDraftKey();
            const stored = await saveWelcomeDraftAttachments(freshKey, homeAttachments);
            if (!canContinue()) {
              if (stored.ok) void deleteWelcomeDraftAttachments(freshKey);
              return;
            }
            if (!stored.ok) {
              welcomeOriginal.markFailed(epoch, {
                stage: "preparing",
                message: `${stored.reason}。参考图仍在当前输入中，可以重试，或移除参考图后用文字继续。`,
                isOriginal: false,
              });
              return;
            }
            persistedAttachmentKey = freshKey;
            newlyWrittenAttachmentKey = freshKey;
          }
          let recorded = true;
          if (draft && !opts) {
            recorded = welcomeOriginal.replaceDraftAttachments(persistedAttachmentKey, persistedAttachmentKey ? homeAttachments.length : undefined);
          } else if (!draft && (context.settings.isAiReady() || getPendingAiSettingsWrite(settingsState))) {
            recorded = welcomeOriginal.rememberSubmittedIdea({
              rawPrompt: rawIdea,
              decoratedPrompt: idea,
              style,
              ...(persistedAttachmentKey ? { attachmentDraftKey: persistedAttachmentKey } : {}),
              ...(homeAttachments.length > 0 ? { attachmentCount: homeAttachments.length } : {}),
            });
          }
          if (newlyWrittenAttachmentKey) {
            if (!recorded) {
              welcomeOriginal.markFailed(epoch, {
                stage: "preparing",
                message: "无法保存参考图的恢复记录。参考图仍在当前输入中，可以重试，或移除参考图后用文字继续。",
                isOriginal: false,
              });
              return;
            }
            void pruneWelcomeDraftAttachments();
            newlyWrittenAttachmentKey = undefined;
          }
          if (getPendingAiSettingsWrite(settingsState)) await waitForAiSettingsWrites(settingsState);
          if (!canContinue()) return;
          aiFingerprint = getCurrentAiFingerprint();
          welcomeAiFingerprintInUse = aiFingerprint;
          const aiReady = context.settings.isAiReady() && typeof desktop.enhancePrompt === "function";
          const hostSignature = diskDraft || aiReady ? await resolveHostSignature() : undefined;
          if (getPendingAiSettingsWrite(settingsState)) await waitForAiSettingsWrites(settingsState);
          if (!canContinue() || !isAiConnectionCurrent()) return;
          const canReuse = (candidate: WelcomeOriginalDraftRecord) => Boolean(hostSignature &&
            candidate.hostSignature === hostSignature && canReusePreparedOriginalDraft(candidate, {
              rawPrompt: rawIdea, style, aiFingerprint, hostSignature,
            }));
          const reprepare = opts?.reprepare === true;

          if (diskDraft) {
            if (diskDraft.stage === "reprepare_required" && !reprepare) return;
            prepared = diskDraft;
            // Even a managed-project match is only a hint. Host verifies the sealed identity.
            try {
              saved = await saveProject(prepared, reprepare || Boolean(diskDraft.projectId) || !canReuse(diskDraft));
            } catch (err) {
              if (!reprepare || diskDraft.projectId || classifyWelcomeOriginalCreateError(err) !== "expired") throw err;
              welcomeOriginal.markFailed(epoch, {
                stage: "creating",
                message: err instanceof Error ? err.message : String(err),
                errorKind: "expired",
                isOriginal: true,
              });
            }
            if (!saved && (!canContinue() || !isAiConnectionCurrent())) return;
          } else if (draft?.stage === "prepared" && !reprepare) {
            if (!canReuse(draft) || !draft.preparationId || !draft.engineId || !draft.projectName) {
              welcomeOriginal.markPreparedCacheExpired(welcomeOriginal.getDraft() ?? draft);
              return;
            }
            prepared = {
              ...draft,
              preparationId: draft.preparationId,
              engineId: draft.engineId,
              projectName: draft.projectName,
            };
          }

          if (!saved && (!prepared || reprepare)) {
            if (!aiReady && opts) {
              shell.showToast(getWelcomeOriginalCopy(context.settings.getLocale?.()).needsAi, 3200);
              return;
            }
            if (aiReady) {
              failure.stage = "preparing";
              const requestId = createWelcomeOriginalRequestId(epoch);
              const recoveryTarget = diskDraft ? welcomeOriginal.getDraft() ?? diskDraft : undefined;
              welcomeOriginal.enterPreparing(epoch, {
                requestId,
                rawPrompt: rawIdea,
                decoratedPrompt: idea,
                style,
                aiFingerprint,
                ...(hostSignature ? { hostSignature } : {}),
                ...(persistedAttachmentKey ? { attachmentDraftKey: persistedAttachmentKey } : {}),
                ...(homeAttachments.length > 0 ? { attachmentCount: homeAttachments.length } : {}),
                ...(recoveryTarget ? { recoveryTarget } : {}),
              });
              const preparation = await desktop.enhancePrompt!({ prompt: idea, scope: "prepare-original", requestId });
              if (getPendingAiSettingsWrite(settingsState)) await waitForAiSettingsWrites(settingsState);
              if (!canContinue() || !isAiConnectionCurrent()) return;
              if (!preparation.preparationId || !preparation.engineId) throw new Error("游戏方案未准备完成");
              prepared = {
                preparationId: preparation.preparationId,
                engineId: preparation.engineId,
                projectName: diskDraft?.projectName ?? (preparation.direction?.title?.trim() ||
                  getDefaultNewProjectName(preparation.engineId, "blank", "blank")),
                decoratedPrompt: idea,
                aiFingerprint,
                ...(hostSignature ? { hostSignature } : {}),
                ...(diskDraft ? {
                  creationId: diskDraft.creationId ?? diskDraft.preparationId,
                  ...(diskDraft.expectedWorkspaceDir ? { expectedWorkspaceDir: diskDraft.expectedWorkspaceDir } : {}),
                } : {}),
              };
              const expectedWorkspaceDir = prepared.expectedWorkspaceDir ?? computeExpectedManagedWorkspaceDir(
                shellState.desktopInfo?.managedProjectsRoot, prepared.projectName,
                prepared.creationId ?? prepared.preparationId,
              );
              welcomeOriginal.markPrepared(epoch, {
                ...prepared, rawPrompt: rawIdea, style, aiFingerprint,
                ...(expectedWorkspaceDir ? { expectedWorkspaceDir } : {}),
                ...(persistedAttachmentKey ? { attachmentDraftKey: persistedAttachmentKey } : {}),
                ...(homeAttachments.length > 0 ? { attachmentCount: homeAttachments.length } : {}),
              });
            }
          }
        }

        if (!saved) {
          if (!canContinue() || (prepared && !isAiConnectionCurrent())) return;
          saved = await saveProject(prepared);
        }
        if (!isWelcomeRequestCurrent() || (prepared && !isAiConnectionCurrent())) {
          if (prepared) {
            welcomeOriginal.markCreatedAfterCancel({
              projectId: saved.project.projectId,
              workspaceDir: saved.workspaceDir,
              preparationId: prepared.preparationId,
            });
          }
          await restorePreviousSelection(saved);
          return;
        }
        handedOff = true;
        if (tracksOriginal) {
          welcomeOriginal.markHandedOff(epoch, {
            isOriginal: Boolean(prepared),
            projectId: saved.project.projectId,
            workspaceDir: saved.workspaceDir,
            previewRev: saved.pointers.previewRev,
          });
        }
        if (!opts?.preserveHomeDraft) {
          if (dom.inpWelcomeHeroIdea) {
            dom.inpWelcomeHeroIdea.value = "";
            autoResizeWelcomeHeroInput();
          }
          context.turns.clearDraftAttachments?.("home");
        }
        context.turns.clearPromptQueueAndRetry("project_switch");
        context.exporter.closeExportFactoryModal();
        context.exporter.closeCloudPublishModal();
        context.preview.closeClipStudioModal();
        context.skills.resetProjectSkillContext();
        if (prepared) {
          await activateNewProjectSnapshot(
            saved,
            saved.pointers.previewRev === null && !opts?.preserveHomeDraft ? saved.constraints?.creatorRequest : undefined,
            null,
            {
              mode: "legacy",
              isAiConnectionCurrent,
              recovered: Boolean(diskDraft),
            },
            homeAttachments,
          );
        } else if (localPlayable) {
          await activateNewProjectSnapshot(saved, undefined, undefined, undefined, homeAttachments);
        } else {
          const willKeepDraft = saved.project.skeletonId !== "blank" || !context.settings.isAiReady();
          await activateNewProjectSnapshot(
            saved,
            willKeepDraft ? rawIdea : idea,
            willKeepDraft ? style : undefined,
            undefined,
            homeAttachments,
          );
          if (willKeepDraft && projectState.snapshot?.projectSessionId === saved.projectSessionId &&
              !projectState.projectSwitching && dom.composerInput.value === rawIdea) {
            context.turns.setComposerPromptText?.(rawIdea, true);
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (saved) {
          void refreshManagedProjects();
          shell.showToast(`项目已保存，可从「全部项目」打开（${message}）。`, 4800);
        } else if (failure.stage === "creating" && prepared) {
          const errorKind = classifyWelcomeOriginalCreateError(err);
          welcomeOriginal.markFailed(epoch, { stage: "creating", message, errorKind, isOriginal: true });
          if (errorKind === "other" && sameProjectSelection()) {
            const actual = await desktop.getProjectState?.().catch(() => undefined);
            await restorePreviousSelection(actual).catch(() => {});
          }
        } else if (isWelcomeRequestCurrent()) {
          if (tracksOriginal) {
            welcomeOriginal.markFailed(epoch, { stage: failure.stage, message, isOriginal: failure.stage === "preparing" });
          } else {
            shell.showToast(`创建失败：${message}`, 4200);
          }
        }
      } finally {
        if (newlyWrittenAttachmentKey) {
          void deleteWelcomeDraftAttachments(newlyWrittenAttachmentKey);
          newlyWrittenAttachmentKey = undefined;
        }
        if (pendingWelcomeRequest === token) {
          pendingWelcomeRequest = null;
          welcomeAiFingerprintInUse = undefined;
        }
        if (tracksOriginal && !handedOff && welcomeOriginal.getEpoch() === epoch && welcomeOriginal.isBusy()) {
          welcomeOriginal.cancel("other");
        }
      }
    };
    welcomeSubmitHandler = handleWelcomeHeroSubmit;
    dom.inpWelcomeHeroIdea?.addEventListener("focus", () => {
      if (homeDraftId) welcomeOriginal.refreshRecoveryView();
    });
    dom.inpWelcomeHeroIdea?.addEventListener("input", () => {
      autoResizeWelcomeHeroInput();
      if (!restoringWelcomeDraft) cancelWelcomePreparation("input");
      syncWelcomeHeroIdeaPlaceholder();
    });
    for (const button of [dom.btnRailAiSettings, dom.btnComposerAi, dom.btnSwitcherOpenSettings]) {
      button?.addEventListener("click", () => cancelWelcomePreparation("ai_config"));
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener(AI_SETTINGS_UPDATED_EVENT, () => {
        if (welcomeAiFingerprintInUse !== undefined && welcomeAiFingerprintInUse !== getCurrentAiFingerprint()) {
          cancelWelcomePreparation("ai_config");
        } else {
          welcomeOriginal.refreshRecoveryView();
          syncWelcomeHeroIdeaPlaceholder();
        }
      });
    }
    syncWelcomeHeroIdeaPlaceholder();
    function refreshLocaleUi(): void {
      welcomeOriginal.render();
      syncWelcomeHeroIdeaPlaceholder();
      updateWelcomeTemplateCount();
      showcase?.render();
      renderWelcomeRecents();
      renderRail();
      if (dom.newProjectModal.classList.contains("open")) {
        if (!localState.newProjNameEdited) {
          dom.inpNewProjName.value = getDefaultNewProjectName(
            localState.newProjEngineId,
            localState.newProjStarterMode,
            localState.newProjSkeletonId,
          );
        }
        updateNewProjectLocationUi();
        renderNewProjectEngineCards();
      }
      if (dom.projectsHubModal?.classList?.contains("open")) {
        renderProjectsHubGrid();
      }
    }
    dom.selStudioLocale?.addEventListener?.("change", () => {
      refreshLocaleUi();
    });
    let welcomeImeComposing = false;
    let welcomeImeEnter = false;
    dom.inpWelcomeHeroIdea?.addEventListener("compositionstart", () => {
      welcomeImeComposing = true;
      cancelWelcomePreparation("input");
    });
    dom.inpWelcomeHeroIdea?.addEventListener("compositionend", () => { welcomeImeComposing = false; });
    dom.inpWelcomeHeroIdea?.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      if (e.repeat) { e.preventDefault(); return; }
      welcomeImeEnter = isComposerImeActive({
        isComposing: e.isComposing,
        keyCode: e.keyCode,
        imeComposingState: welcomeImeComposing,
      });
      if (welcomeImeEnter) {
        if (!e.isComposing && !welcomeImeComposing) e.preventDefault();
        return;
      }
      // Shift+Enter inserts a newline inside the Home textarea; plain Enter submits once via requestSubmit.
      if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      if (typeof dom.welcomeHeroForm?.requestSubmit === "function") {
        dom.welcomeHeroForm.requestSubmit();
      } else {
        dom.welcomeHeroForm?.dispatchEvent(new Event("submit", { cancelable: true }));
      }
    });
    dom.inpWelcomeHeroIdea?.addEventListener("keyup", (e) => {
      if (e.key === "Enter") welcomeImeEnter = false;
    });
    dom.inpWelcomeHeroIdea?.addEventListener("blur", () => {
      welcomeImeComposing = false;
      welcomeImeEnter = false;
    });
    dom.welcomeHeroForm?.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!welcomeImeComposing && !welcomeImeEnter) void handleWelcomeHeroSubmit();
    });
    for (const chip of dom.blankIdeaChips.querySelectorAll<HTMLButtonElement>("[data-blank-idea]")) {
      chip.addEventListener("click", () => {
        const idea = chip.dataset.blankIdea?.trim();
        if (!idea) return;
        const value = applyStarterPrompt(dom.composerInput.value, idea,
          Array.from(dom.blankIdeaChips.querySelectorAll<HTMLButtonElement>("[data-blank-idea]"), item => item.dataset.blankIdea ?? ""));
        dom.composerInput.value = value;
        dom.composerInput.dispatchEvent(new Event("input", { bubbles: true }));
        dom.composerInput.focus();
        dom.composerInput.setSelectionRange(value.length, value.length);
        if (!context.settings.isAiReady()) {
          shell.showToast(
            tr(
              "已填入想法！请先点左下角连接 AI 引擎即可发送生成",
              "Idea inserted. Connect an AI engine first to start creating.",
            ),
            3400,
          );
        } else {
          shell.showToast(
            tr(
              "已填入想法，按回车即可让 AI 开始制作！",
              "Idea inserted. Press Enter to start creating.",
            ),
            2600,
          );
        }
      });
    }
    const showWelcomeHome = () => {
      closeProjectsHub();
      closeNewProjectModal();
      if (shell.showHome) {
        shell.showHome({ focus: true });
      } else {
        cancelWelcomePreparation("leave");
        context.preview.setStageMoreOpen(false);
        if (stageState.stageFullscreen) context.preview.setStageFullscreen(false);
        shell.setActiveTab("game");
        dom.welcomeOverlay?.classList?.remove("hidden");
        suspendWorkspaceStageMount();
        enterHomeSurface();
      }
    };
    dom.btnRailHome.addEventListener("click", () => showWelcomeHome());
    dom.btnHubHome.addEventListener("click", () => showWelcomeHome());
    let projectOpenPickerRequest = 0;
    const openPickerFlow = async () => {
      cancelWelcomePreparation();
      const pickerRequest = ++projectOpenPickerRequest;
      const navGen = shell.getSurfaceNavGen?.();
      const switchGen = projectSwitchGen;
      const isCurrent = () => pickerRequest === projectOpenPickerRequest &&
        navGen === shell.getSurfaceNavGen?.() && switchGen === projectSwitchGen;
      try {
        const picked = await desktop.pickProjectDirectory();
        if (!picked.canceled && isCurrent()) {
          closeProjectsHub();
          await openProjectByPath(picked.path, { resumeIfCurrent: true });
        }
      } catch (err) {
        if (isCurrent()) shell.showToast(`无法选择项目文件夹：${err instanceof Error ? err.message : String(err)}`);
      }
    };
    dom.btnWelcomeOpen.addEventListener("click", () => void openPickerFlow());
    dom.btnOpenProjectTop.addEventListener("click", () => openProjectsHub());
    // Titlebar inline project rename events
    let titlebarImeComposing = false;
    dom.btnRenameProjectTop?.addEventListener("click", () => openTitlebarRenameEditor());
    dom.btnRenameProjectSave?.addEventListener("click", () => void commitTitlebarRename());
    dom.btnRenameProjectCancel?.addEventListener("click", () => cancelTitlebarRenameEditor(true));
    dom.inpRenameProjectTop?.addEventListener("compositionstart", () => {
      titlebarImeComposing = true;
    });
    dom.inpRenameProjectTop?.addEventListener("compositionend", () => {
      titlebarImeComposing = false;
    });
    dom.inpRenameProjectTop?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        if (
          isComposerImeActive({
            isComposing: ev.isComposing,
            keyCode: ev.keyCode,
            imeComposingState: titlebarImeComposing,
          })
        ) {
          return;
        }
        ev.preventDefault();
        void commitTitlebarRename();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        cancelTitlebarRenameEditor(true);
      }
    });
    dom.inpRenameProjectTop?.addEventListener("blur", () => {
      titlebarImeComposing = false;
    });
    syncTitlebarRenameUi();
    // Projects Hub events
    dom.btnCloseHubModal.addEventListener("click", () => closeProjectsHub());
    dom.projectsHubModal.addEventListener("click", (e) => {
      if (e.target === dom.projectsHubModal) closeProjectsHub();
    });
    dom.btnHubOpenFolder.addEventListener("click", () => void openPickerFlow());
    dom.btnHubNewProject.addEventListener("click", () => void openNewProjectModal());
    dom.hubSearchInput.addEventListener("input", () => {
      localState.hubSearch = dom.hubSearchInput.value;
      renderProjectsHubGrid();
    });
    for (const pill of dom.hubFilterPills.querySelectorAll<HTMLButtonElement>(".filter-pill")) {
      pill.addEventListener("click", () => {
        const f = pill.dataset.engineFilter as "all" | "phaser-2d" | "three-3d" | "godot-4" | undefined;
        if (!f) return;
        localState.hubEngineFilter = f;
        for (const b of dom.hubFilterPills.querySelectorAll<HTMLButtonElement>(".filter-pill")) {
          b.classList.toggle("active", b === pill);
        }
        renderProjectsHubGrid();
      });
    }
    const refreshHub =
      dom.projectsHubModal.querySelector?.<HTMLButtonElement>("#btn-hub-refresh") ??
      (typeof document !== "undefined"
        ? (document.getElementById?.("btn-hub-refresh") as HTMLButtonElement | null)
        : null);
    refreshHub?.addEventListener("click", () => {
      refreshHub.disabled = true;
      void refreshManagedProjects({ mode: "full", includeDiskBytes: true, bypassDiskBytesCache: true })
        .finally(() => { refreshHub.disabled = false; });
    });
    dom.hubSortSelect.addEventListener("change", () => {
      localState.hubSort = dom.hubSortSelect.value as "updated" | "name" | "size";
      renderProjectsHubGrid();
      if (localState.hubSort === "size" && projectState.managedProjects.some((project) =>
        !project.missing && project.diskBytes === undefined
      )) {
        void refreshManagedProjects({ mode: "full", includeDiskBytes: true });
      }
    });
    // New Project Modal events
    dom.btnCloseNewProjModal.addEventListener("click", () => closeNewProjectModal());
    dom.btnCancelNewProj.addEventListener("click", () => closeNewProjectModal());
    dom.newProjectModal.addEventListener("click", (e) => {
      if (e.target === dom.newProjectModal) closeNewProjectModal();
    });
    dom.inpNewProjName.addEventListener("input", () => {
      localState.newProjNameEdited = true;
    });
    for (const btn of dom.newProjStarterGrid.querySelectorAll<HTMLButtonElement>("[data-starter-mode]")) {
      btn.addEventListener("click", () => {
        const mode = btn.dataset.starterMode === "template" ? "template" : "blank";
        localState.newProjStarterMode = mode;
        if (mode === "template") localState.newProjTemplateFilter = "all";
        if (!localState.newProjNameEdited) {
          dom.inpNewProjName.value = getDefaultNewProjectName(
            localState.newProjEngineId,
            mode,
            localState.newProjSkeletonId,
          );
        }
        renderNewProjectEngineCards();
      });
    }
    dom.btnBlankStartAi.addEventListener("click", () => {
      if (!context.settings.isAiReady()) {
        void context.settings.openAiSettingsModal("agent");
        return;
      }
      context.turns.setComposerMode("execute");
      dom.composerInput.focus();
    });
    dom.btnBlankStartPlan.addEventListener("click", () => {
      if (!context.settings.isAiReady()) {
        void context.settings.openAiSettingsModal("agent");
        return;
      }
      context.turns.setComposerMode("plan");
      dom.composerInput.focus();
    });
    dom.btnBlankOpenCode.addEventListener("click", () => {
      shell.setActiveTab("code");
    });
    dom.radLocManaged.addEventListener("change", () => {
      newProjectFolderRequest += 1;
      localState.newProjUseCustomDir = false;
      updateNewProjectLocationUi();
    });
    dom.radLocCustom.addEventListener("change", () => {
      localState.newProjUseCustomDir = true;
      updateNewProjectLocationUi();
    });
    dom.btnPickNewProjDir.addEventListener("click", async () => {
      const modalRequest = newProjectModalRequest;
      const folderRequest = ++newProjectFolderRequest;
      const isCurrent = () => modalRequest === newProjectModalRequest && folderRequest === newProjectFolderRequest &&
        dom.newProjectModal.classList.contains("open") && localState.newProjUseCustomDir && !newProjectCreatePending;
      try {
        const picked = await desktop.pickProjectDirectory();
        if (!picked.canceled && isCurrent()) {
          localState.newProjCustomDir = picked.path;
          updateNewProjectLocationUi();
        }
      } catch (err) {
        if (isCurrent()) shell.showToast(`无法选择项目文件夹：${err instanceof Error ? err.message : String(err)}`);
      }
    });
    dom.btnConfirmNewProj.addEventListener("click", () => void handleCreateProjectFromModal());
    // CAS Cache Cleanup inside Environment Popover
    dom.btnBridgePruneCache.addEventListener("click", () => void handlePruneProjectCache());
    // Hydrate any persisted 24h recovery draft on Welcome without triggering outbound requests.
    welcomeOriginal.refreshRecoveryView();
  }

  function invalidateHomeCover(workspaceDir: string, projectId?: string): void {
    projectState.managedProjects = projectState.managedProjects.map((proj) => {
      if (proj.workspaceDir !== workspaceDir) return proj;
      if (projectId && proj.projectId !== projectId) return proj;
      return proj.coverDataUrl === null ? proj : { ...proj, coverDataUrl: null };
    });
    homeRecents.invalidateProjectCover(workspaceDir, projectId);
  }

  function enterHomeSurface(): void {
    if (dom.welcomeOverlay) {
      dom.welcomeOverlay.scrollTop = 0;
    }
    const activeSnap = projectState.snapshot;
    if (activeSnap) {
      invalidateHomeCover(activeSnap.workspaceDir, activeSnap.project.projectId);
    }
    showcase?.render();
    welcomeOriginal.refreshRecoveryView();
    syncWelcomeHeroIdeaPlaceholder();
    showcase?.onSurfaceChange("home");
    homeRecents.onSurfaceChange("home");
    if (!context.settings.isAiReady()) {
      void context.settings.refreshOnboardingCapabilities?.().catch(() => {});
    }
    void refreshManagedProjects({ mode: "rail", includeDiskBytes: false, coverLimit: 0 });
    shell.updateStatusChrome();
  }

  return {
    bindEvents,
    cancelWelcomePreparation,
    closeWelcome,
    enterHomeSurface,
    onHomeSurfaceChange: (surface: WorkbenchSurface) => {
      showcase?.onSurfaceChange(surface);
      homeRecents.onSurfaceChange(surface);
    },
    invalidateHomeCover,
    closeNewProjectModal,
    refreshNewProjectModalLocale,
    handleWelcomeOriginalEnhanceDelta: (requestId: string, delta: string, totalChars: number) =>
      welcomeOriginal.handleEnhanceDelta(requestId, delta, totalChars),
    getWelcomeOriginalState: () => welcomeOriginal.getState(),
    recordWelcomeOriginalAttemptId: welcomeOriginal.recordFirstTurnAttemptId,
    recordInstantComposerDispatch,
    refreshWelcomeOriginalRecovery: () => {
      welcomeOriginal.refreshRecoveryView();
      syncWelcomeHeroIdeaPlaceholder();
    },
    disposeWelcomeOriginal: () => {
      if (titlebarFeedbackTimer !== null) {
        clearTimeout(titlebarFeedbackTimer);
        titlebarFeedbackTimer = null;
      }
      showcase?.dispose();
      homeRecents.dispose();
      welcomeOriginal.dispose();
    },
    syncTitlebarRenameUi,
    handleTitlebarRenameEscape,
    getInstantCreateTimings: () => ({
      latest: lastInstantCreateTimings ? { ...lastInstantCreateTimings } : null,
      samples: instantCreateTimingSamples.map((sample) => ({ ...sample })),
    }),
    closeProjectsHub,
    syncCreationTitle,
    getCreationTitle,
    hydrateRailFromCache,
    openNewProjectModal,
    openProjectByPath,
    openProjectsHub,
    refreshManagedProjects,
    backfillStartupProjectMetadata: () => {
      if (!liveManagedProjectsLoaded && projectState.managedProjects.length > 0) {
        void refreshManagedProjects({ mode: "rail", includeDiskBytes: false, coverLimit: 0 });
      }
    },
    refreshSnapshot,
    refreshStorageUsage,
    updateWelcomeTemplateCount,
    renderWelcomeRemixGallery: () => showcase?.render(),
    refreshLocaleUi: () => {
      welcomeOriginal.render();
      syncWelcomeHeroIdeaPlaceholder();
      updateWelcomeTemplateCount();
      showcase?.render();
      renderWelcomeRecents();
      renderRail();
      if (dom.newProjectModal.classList.contains("open")) {
        if (!localState.newProjNameEdited) {
          dom.inpNewProjName.value = getDefaultNewProjectName(
            localState.newProjEngineId,
            localState.newProjStarterMode,
            localState.newProjSkeletonId,
          );
        }
        updateNewProjectLocationUi();
        renderNewProjectEngineCards();
      }
      if (dom.projectsHubModal?.classList?.contains("open")) {
        renderProjectsHubGrid();
      }
    },
    renderBlankStageBanner,
    stopBlankStageCreatingVisual,
    renderProjectsHubGrid,
    renderRail,
    hideRailHoverCard: () => {},
    runBackgroundV1Bootstrap,
    ensureTemplateV1ForAction,
    ensureLocalPilotReady,
    isLocalPlayablePilot: isLocalPlayablePilotProject,
    resumeWorkspaceStage,
    suspendWorkspaceStageMount,
  };
}
