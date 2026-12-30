import type { I18nKey, I18nParams, WorkbenchLocale } from "../i18n.js";
import type { PressMakeDesktopBridge, RevisionEvidenceResponse, StudioProjectSnapshot, TurnRestoreConflict } from "../types.js";
import { isSafeImageDataUrl } from "../live-growth/types.js";
import { tr } from "../i18n/runtime-locale.js";
import { formatRelativeTime } from "../state.js";
import {
  createHistorySnapshots, createTurnRedo, readTurnChanges, sameWorkspace,
  type HistoryGeneration, type ReviewedInverse, type TurnChanges, type TurnChangesBridge, type TurnRestore,
} from "./turn-changes.js";
import { revisionCheckLabel, revisionTitle } from "./presentation.js";
import { filterRevisions, REVISION_SEARCH_THRESHOLD } from "./revision-filter.js";
import { describeRestoreConflict, renderChangeList } from "./turn-review.js";

export interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface AnchoredPopoverPosition {
  left: number;
  top: number;
  maxHeight: number;
}

export function computeVersionPopoverPosition(
  anchorRect: RectLike,
  popoverWidth: number,
  viewportWidth: number,
  viewportHeight: number,
  opts?: { margin?: number; gap?: number; maxPanelHeight?: number },
): AnchoredPopoverPosition {
  const margin = opts?.margin ?? 8;
  const gap = opts?.gap ?? 6;
  const maxPanelHeight = opts?.maxPanelHeight ?? 460;
  const effectiveWidth = Math.min(popoverWidth, Math.max(0, viewportWidth - margin * 2));
  const maxLeft = Math.max(margin, viewportWidth - effectiveWidth - margin);
  const left = Math.round(Math.min(Math.max(anchorRect.left, margin), maxLeft));
  const bottomLimit = Math.max(margin, viewportHeight - margin);
  const belowTop = Math.round(Math.max(margin, Math.min(anchorRect.bottom + gap, bottomLimit)));
  const aboveBottom = Math.round(Math.max(margin, Math.min(anchorRect.top - gap, bottomLimit)));
  const belowSpace = Math.max(0, bottomLimit - belowTop);
  const aboveSpace = aboveBottom - margin;
  const placeAbove = belowSpace < maxPanelHeight && belowSpace < aboveSpace;
  const maxHeight = Math.min(maxPanelHeight, placeAbove ? aboveSpace : belowSpace);
  const top = placeAbove ? aboveBottom - maxHeight : belowTop;
  return { left, top, maxHeight };
}

export interface VersionPillStateInput {
  hasProject: boolean;
  mountedRev: number | null;
  editingRev?: number | null;
  hasDirty: boolean;
  isBlankPreV1: boolean;
  revisionCount: number;
  syncPending: boolean;
  needsRepair: boolean;
  locale: WorkbenchLocale;
  t: (key: I18nKey, params?: I18nParams) => string;
}

export interface VersionPillDisplay {
  label: string;
  disabled: boolean;
  tone: "empty" | "clean" | "history" | "unsaved" | "repair";
  indicator: string;
  title: string;
}

export function deriveVersionPillState(input: VersionPillStateInput): VersionPillDisplay {
  const {
    hasProject,
    mountedRev,
    editingRev = null,
    hasDirty,
    isBlankPreV1,
    syncPending,
    needsRepair,
    t,
  } = input;

  if (!hasProject) {
    return {
      label: t("ver.pill.history"),
      disabled: true,
      tone: "empty",
      indicator: "",
      title: t("titlebar.versionHistoryTitle"),
    };
  }

  let label: string;
  let isUnsavedSurface = false;
  if (mountedRev !== null) {
    if (hasDirty) {
      label = t("ver.pill.revUnsaved", { version: mountedRev });
      isUnsavedSurface = true;
    } else {
      label = `v${mountedRev}`;
    }
  } else if (isBlankPreV1) {
    label = t("ver.pill.blank");
  } else if (input.revisionCount > 0) {
    label = t("ver.pill.draftUnsaved");
    isUnsavedSurface = true;
  } else if (hasDirty) {
    label = t("ver.pill.templateUnsaved");
    isUnsavedSurface = true;
  } else {
    label = t("ver.pill.template");
  }

  if (syncPending || needsRepair) {
    return {
      label,
      disabled: false,
      tone: "repair",
      indicator: "!",
      title: t(needsRepair ? "ver.pill.repair" : "ver.pill.syncPending"),
    };
  }

  if (isUnsavedSurface) {
    return {
      label,
      disabled: false,
      tone: "unsaved",
      indicator: "",
      title: t("ver.pill.unsavedTitle"),
    };
  }

  if (mountedRev !== null && editingRev !== null && mountedRev !== editingRev) {
    return {
      label,
      disabled: false,
      tone: "history",
      indicator: t("ver.pill.preview"),
      title: t("ver.pill.historyTitle", { version: mountedRev, editing: editingRev }),
    };
  }

  return {
    label,
    disabled: false,
    tone: "clean",
    indicator: "",
    title: t("titlebar.versionHistoryTitle"),
  };
}

export function resolveQuickRollbackTarget(
  snap: StudioProjectSnapshot | null,
  _mountedRev: number | null,
): number | null {
  if (!snap || snap.revisions.length < 2) return null;
  const activeRev = snap.pointers.previewRev;
  if (activeRev === null) return null;
  const validRevs = new Set(snap.revisions.filter(r => !r.projectId || r.projectId === snap.project.projectId).map(r => r.revision));
  const activeRecord = snap.revisions.find((r) => r.revision === activeRev);
  if (
    activeRecord?.parentRevision &&
    activeRecord.parentRevision < activeRev && validRevs.has(activeRev) &&
    validRevs.has(activeRecord.parentRevision)
  ) {
    return activeRecord.parentRevision;
  }
  return null;
}

export interface VersionHistoryControllerDeps {
  verBtn: HTMLButtonElement;
  verBtnDot: HTMLElement;
  verBtnLabel: HTMLElement;
  verPopover: HTMLElement;
  verList: HTMLElement;
  rollbackLatencyBadge: HTMLElement;
  getSnapshot(): StudioProjectSnapshot | null;
  getMountedRevision(): number | null;
  isDraftPreview?(): boolean;
  changes?: TurnChangesBridge & {
    inverse?: {
      preview: NonNullable<PressMakeDesktopBridge["previewTurnRestore"]>;
      apply(reviewed: ReviewedInverse): Promise<void>;
    };
    blockedReason(): string | null;
    restore(target: number, turn: TurnRestore): Promise<void>;
  };
  getCachedEvidence?(snap: StudioProjectSnapshot, rev: StudioProjectSnapshot["revisions"][number]): RevisionEvidenceResponse | undefined;
  getRevisionThumbnail?(revision: number, artifactDigestHex: string | undefined): string | undefined;
  hasUnsavedDraft(): boolean;
  isBlankPreV1(): boolean;
  isSyncPending(): boolean;
  isWriteRunning(): boolean;
  isProjectSwitching(): boolean;
  isInAbCompare(): boolean;
  canSaveTemplateV1(): boolean;
  getLastRollbackBadge(): string;
  getLocale(): WorkbenchLocale;
  t(key: I18nKey, params?: I18nParams): string;
  onDiscardUnsavedDraft(snapshot: StudioProjectSnapshot): Promise<void>;
  refreshVersions(sessionId: string): Promise<StudioProjectSnapshot | null>;
  onRollbackToRevision(targetRevision: number, snapshot: StudioProjectSnapshot): Promise<void>;
  onMountRevision(targetRevision: number, snapshot: StudioProjectSnapshot): Promise<void>;
  onStartAbCompare(revA: number, revB: number): Promise<void>;
  onSaveTemplateAsV1(snapshot: StudioProjectSnapshot): Promise<void>;
  onCloseSiblingPopovers?(): void;
  showToast(message: string): void;
}

export interface VersionHistoryController {
  syncPill(): void;
  positionPopover(): void;
  renderPopover(): void;
  openPopover(): void;
  rollbackConflictHandler(snapshot: StudioProjectSnapshot): () => boolean;
  openChanges(revision: number, snapshot: StudioProjectSnapshot): void;
  closePopover(opts?: { restoreFocus?: boolean }): void;
  togglePopover(): void;
  isOpen(): boolean;
  hasActionInFlight(): boolean;
  dispose(): void;
}

export function createVersionHistoryController(
  deps: VersionHistoryControllerDeps,
): VersionHistoryController {
  let actionInFlight = false;
  let openedSessionId: string | null = null;
  let popoverGeneration = 0;
  let recovery: "ver.pop.rollbackConflict" | "ver.pop.refreshFailed" | null = null;
  const redo = createTurnRedo();
  const history = createHistorySnapshots();
  const local = (zh: string, en: string) => tr(zh, en, deps.getLocale());
  type Selection = HistoryGeneration & {
    revision: number;
    result?: TurnChanges | null;
    inverse?: ReviewedInverse;
    conflict?: TurnRestoreConflict;
  };
  let selection: Selection | null = null;

  const getHeaderTitleEl = () => deps.verPopover.querySelector<HTMLElement>("#ver-pop-status-title");
  const getHeaderSubEl = () => deps.verPopover.querySelector<HTMLElement>("#ver-pop-status-sub");
  const getQuickActionsEl = () => deps.verPopover.querySelector<HTMLElement>("#ver-pop-quick-actions");
  const getRefreshButton = () => getQuickActionsEl()?.querySelector<HTMLButtonElement>('[data-ver-action="refresh-versions"]');
  const getDividerEl = () => deps.verPopover.querySelector<HTMLElement>("#ver-pop-divider");
  const getListLabelEl = () => deps.verPopover.querySelector<HTMLElement>("#ver-pop-list-label");
  const searchBar = deps.verPopover.querySelector<HTMLElement>("#ver-search");
  const search = deps.verPopover.querySelector<HTMLInputElement>("#ver-search-input");
  let rows: { revision: number; displayTitle: string; row: HTMLElement }[] = [];
  let query = "";
  let composing = false;

  function resetSearch(): void {
    composing = false;
    query = "";
    if (search) search.value = "";
  }

  // Reuse the controls bound to the real revisions. Detached rows are neither
  // keyboard targets nor eligible for runGuardedAction.
  function showMatches(): void {
    const matches = filterRevisions(rows, query);
    if (matches.length) {
      deps.verList.replaceChildren(...matches.map(match => match.row));
      return;
    }
    const empty = document.createElement("div");
    empty.className = "pm-ver-search-empty";
    const message = document.createElement("span");
    message.setAttribute("role", "status");
    message.textContent = deps.t("ver.pop.searchEmpty");
    const clear = document.createElement("button");
    clear.type = "button";
    clear.dataset.verAction = "clear-search";
    clear.textContent = deps.t("ver.pop.searchClear");
    clear.addEventListener("click", () => {
      resetSearch();
      showMatches();
      search?.focus();
    });
    empty.append(message, clear);
    deps.verList.replaceChildren(empty);
  }

  function updateSearch(event: Event): void {
    if (composing || ("isComposing" in event && event.isComposing)) return;
    const input = visibleSearch();
    if (!isOpen() || !input || query === input.value) return;
    query = input.value;
    showMatches();
    if (deps.verList.parentElement) deps.verList.parentElement.scrollTop = 0;
  }

  function startComposition(): void {
    composing = true;
  }

  function endComposition(event: CompositionEvent): void {
    composing = false;
    updateSearch(event);
  }

  function syncPill(): void {
    const snap = deps.getSnapshot();
    const hasProject = Boolean(snap);
    // After a rollback the current editing revision can precede the largest saved number.
    const mounted = deps.getMountedRevision();
    const unmounted = mounted === null && snap?.pointers.previewRev && !deps.isDraftPreview?.();
    const display = deriveVersionPillState({
      hasProject,
      mountedRev: unmounted ? snap.pointers.previewRev : mounted,
      editingRev: snap?.pointers.previewRev ?? null,
      hasDirty: deps.hasUnsavedDraft(),
      isBlankPreV1: deps.isBlankPreV1(),
      revisionCount: snap?.revisions.length ?? 0,
      syncPending: deps.isSyncPending(),
      needsRepair: Boolean(snap?.needsRepair),
      locale: deps.getLocale(),
      t: deps.t,
    });

    const switching = deps.isProjectSwitching();
    deps.verBtn.disabled = display.disabled || switching;
    deps.verBtnLabel.textContent = display.label;
    deps.verBtnDot.textContent = display.indicator;
    deps.verBtnDot.classList.toggle("hidden", !display.indicator);
    deps.verBtn.setAttribute("aria-label", display.tone === "history"
      ? display.title : [display.label, display.title].join(" · "));
    deps.verBtn.title = display.title;
    deps.verBtn.classList.toggle("is-unsaved", display.tone === "unsaved");
    deps.verBtn.classList.toggle("is-history", display.tone === "history");
    deps.verBtn.classList.toggle("is-repair", display.tone === "repair");
    deps.verBtn.setAttribute("aria-haspopup", "dialog");
    deps.verBtn.setAttribute("aria-expanded", String(isOpen()));

    if (isOpen() && (deps.verBtn.disabled || openedSessionId !== snap?.projectSessionId)) {
      closePopover();
    } else if (isOpen()) {
      renderPopover();
      positionPopover();
    }
  }

  function positionPopover(): void {
    if (typeof window === "undefined") return;
    const anchorRect = deps.verBtn.getBoundingClientRect();
    const measuredWidth = deps.verPopover.offsetWidth || 352;
    const pos = computeVersionPopoverPosition(
      anchorRect,
      measuredWidth,
      window.innerWidth,
      window.innerHeight,
    );
    // Keep the panel inside the new viewport even before the browser delivers resize.
    const top = `clamp(8px, ${pos.top}px, calc(100vh - 8px))`;
    deps.verPopover.style.left = `clamp(8px, ${pos.left}px, calc(100vw - var(--pm-version-popover-width) - 8px))`;
    deps.verPopover.style.top = top;
    deps.verPopover.style.right = "auto";
    deps.verPopover.style.maxHeight = `min(${pos.maxHeight}px, max(0px, calc(100vh - ${top} - 8px)))`;
  }

  function mutationsBlocked(snap: StudioProjectSnapshot): boolean {
    return !!recovery || actionInFlight || deps.isWriteRunning() || deps.isProjectSwitching() || deps.isSyncPending() ||
      deps.isInAbCompare() || Boolean(snap.needsRepair || snap.busyByOtherProcess || snap.activeTurn || snap.syncState.activeAttemptId);
  }

  // A keyboard undo can start outside History. Respect a dismissal or project switch while it runs.
  function rollbackConflictHandler(expected: StudioProjectSnapshot): () => boolean {
    const generation = popoverGeneration;
    return () => {
      const current = deps.getSnapshot();
      if (deps.isProjectSwitching() || deps.verBtn.disabled ||
          current?.projectSessionId !== expected.projectSessionId || current.project.projectId !== expected.project.projectId ||
          current.workspaceDir !== expected.workspaceDir) return false;
      if (generation !== popoverGeneration) {
        deps.showToast(deps.t("ver.pop.rollbackConflictDismissed"));
        return true;
      }
      selection = null;
      recovery = "ver.pop.rollbackConflict";
      if (!isOpen()) openPopover();
      else renderPopover();
      if (!actionInFlight) getRefreshButton()?.focus();
      return true;
    };
  }

  async function refreshVersions(button: HTMLButtonElement, snap: StudioProjectSnapshot): Promise<void> {
    const current = deps.getSnapshot();
    if (!recovery || actionInFlight || !isOpen() || !deps.verPopover.contains(button) ||
        deps.isProjectSwitching() || openedSessionId !== snap.projectSessionId ||
        current?.projectSessionId !== snap.projectSessionId || current.project.projectId !== snap.project.projectId) return;
    const generation = popoverGeneration;
    actionInFlight = true;
    button.disabled = true;
    try {
      const fresh = await deps.refreshVersions(snap.projectSessionId);
      if (generation !== popoverGeneration) return;
      recovery = fresh && fresh.projectSessionId === snap.projectSessionId &&
        fresh.project.projectId === snap.project.projectId && fresh.pointers.casVersion >= snap.pointers.casVersion &&
        sameWorkspace(fresh, deps.getSnapshot()) ? null : "ver.pop.refreshFailed";
    } catch {
      if (generation === popoverGeneration) recovery = "ver.pop.refreshFailed";
    } finally {
      actionInFlight = false;
      syncPill();
      if (generation === popoverGeneration && isOpen()) {
        // A repeated Enter must not activate the first rollback after a refresh.
        (getRefreshButton() ?? deps.verPopover).focus({ preventScroll: true });
      }
    }
  }

  async function runGuardedAction(
    button: HTMLButtonElement,
    expected: StudioProjectSnapshot,
    fn: () => Promise<void>,
  ): Promise<void> {
    const current = deps.getSnapshot();
    if (!isOpen() || openedSessionId !== expected.projectSessionId || !deps.verPopover.contains(button) ||
        !sameWorkspace(expected, current) || mutationsBlocked(current)) return;
    const rollback = button.dataset.verAction === "quick-rollback" || button.dataset.verAction === "rollback-row";
    const generation = popoverGeneration;
    actionInFlight = true;
    if (!rollback) closePopover({ restoreFocus: true });
    try {
      await fn();
    } catch (error) {
      if (!deps.isProjectSwitching() && deps.getSnapshot()?.projectSessionId === expected.projectSessionId) {
        deps.showToast(deps.t("ver.pop.actionFailed", { error: error instanceof Error ? error.message : String(error) }));
      }
    } finally {
      actionInFlight = false;
      if (rollback && generation === popoverGeneration && !recovery) closePopover({ restoreFocus: true });
      syncPill();
      if (rollback && generation === popoverGeneration && recovery && isOpen()) {
        getRefreshButton()?.focus();
      }
    }
  }

  function createUndoIconSvg(): SVGSVGElement {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", "13");
    svg.setAttribute("height", "13");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.65");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const p1 = document.createElementNS(ns, "path");
    p1.setAttribute("d", "M3.2 6.2H9.6a3.4 3.4 0 1 1 0 6.8H6.4");
    const p2 = document.createElementNS(ns, "path");
    p2.setAttribute("d", "M5.6 3.8L3 6.2l2.6 2.4");
    svg.append(p1, p2);
    return svg;
  }

  function createSaveIconSvg(): SVGSVGElement {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", "13");
    svg.setAttribute("height", "13");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.65");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const p1 = document.createElementNS(ns, "path");
    p1.setAttribute("d", "M3 13h10M8 2.8v7.2M5.2 7.4L8 10.2l2.8-2.8");
    svg.append(p1);
    return svg;
  }

  function renderPopover(): void {
    if (isOpen() && openedSessionId !== deps.getSnapshot()?.projectSessionId) {
      closePopover();
      return;
    }
    const focused = document.activeElement as HTMLElement | null;
    const action = focused?.dataset.verAction;
    const targetRev = focused?.dataset.targetRev;
    const restoreFocus = Boolean(action && deps.verPopover.contains(focused));
    renderPopoverContent();
    if (isOpen() && restoreFocus) {
      const buttons = actionButtons();
      const replacement = buttons.find((button) => button.dataset.verAction === action && button.dataset.targetRev === targetRev);
      (replacement ?? visibleSearch() ?? buttons[0] ?? deps.verPopover).focus({ preventScroll: true });
    }
  }

  function openChanges(revision: number, snap: StudioProjectSnapshot): void {
    const host = deps.changes;
    const live = deps.getSnapshot();
    if (!host || recovery || actionInFlight || deps.verBtn.disabled || deps.isProjectSwitching() || !sameWorkspace(snap, live)) return;
    const generation = history.ingest(live);
    if (!generation) return;
    const request: Selection = { ...generation, revision };
    selection = request;
    openPopover();
    deps.verPopover.focus({ preventScroll: true });
    const current = () => isOpen() && selection === request && !deps.isProjectSwitching() &&
      history.pending(request, deps.getSnapshot());
    // Older workbench adapters forward only the single-summary method.
    const desktop: TurnChangesBridge | undefined = typeof window === "undefined" ? undefined : window.pressmakeDesktop;
    const batch = host.getTurnChangesSummary ?? desktop?.getTurnChangesSummary;
    const bridge = batch ? { getRevisionSummary: host.getRevisionSummary, getTurnChangesSummary: batch } : host;
    void readTurnChanges(request.snap, revision, bridge, current).then(async result => {
      if (!result || !current() || !host.inverse || redo.action(request.snap, result)) return result;
      const head = request.snap.revisions.find(r => r.revision === request.snap.pointers.previewRev);
      const reviewingUndo = head?.revision === revision && head.commandId?.startsWith("studio-turn-undo-");
      // A host with the dedicated review port may prove an older single
      // commit even when its summary did not include origin. Never override a
      // partial or contradictory origin, or infer a group from version numbers.
      if (!head || (!reviewingUndo && (!result.base || head.revision === revision ||
          (!result.turn && result.summary.origin)))) return result;
      const query = {
        projectId: request.snap.project.projectId, projectSessionId: request.snap.projectSessionId,
        expectedRevision: head.revision, expectedCasVersion: request.snap.pointers.casVersion,
        expectedSourceRev: head.sourceRev, revision, sourceRev: result.tip.sourceRev,
      };
      if (history.ingest(deps.getSnapshot())?.token !== request.token) return null;
      const plan = await host.inverse.preview(query).catch((): TurnRestoreConflict => ({
        status: "blocked", reason: "snapshot", paths: [],
      }));
      if (plan.status === "blocked") {
        if (plan.reason !== "lineage" || result.turn || reviewingUndo) request.conflict = plan;
      } else if (plan.files.length && (reviewingUndo ? plan.direction === "redo" :
        plan.turnRevision === revision && plan.baseRevision === result.base?.revision)) {
        request.inverse = { expected: request.snap, request: query, plan };
      } else request.conflict = { status: "blocked", reason: "stale", paths: [] };
      return result;
    }).catch(() => null).then(result => {
      if (selection !== request || !isOpen()) return;
      request.result = current() ? result : null;
      renderPopover();
    });
  }

  function renderReview(review: Selection, snap: StudioProjectSnapshot, quick: HTMLElement, sub: HTMLElement): void {
    const button = (action: string, label: string) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pm-ver-quick-secondary";
      btn.dataset.verAction = action;
      btn.textContent = label;
      return btn;
    };
    const row = document.createElement("div");
    row.className = "pm-ver-quick-btn-row";
    const back = button("history", local("‹ 版本历史", "‹ History"));
    back.addEventListener("click", () => {
      selection = null;
      renderPopover();
    });
    row.appendChild(back);
    quick.classList.remove("hidden");
    quick.replaceChildren(row);
    getListLabelEl()?.classList.add("hidden");
    getDividerEl()?.classList.remove("hidden");

    const changes = review.result;
    if (history.ingest(snap)?.token !== review.token) {
      sub.textContent = local("版本已变更，请重新选择。", "The version changed. Select it again.");
      return;
    }
    if (!changes) {
      sub.textContent = changes === undefined
        ? local("正在读取已保存的修改…", "Reading saved changes…")
        : local("无法核对修改记录，请返回版本历史重试。", "Could not verify these changes. Reopen them from History.");
      return;
    }
    const inverse = review.inverse;
    renderChangeList(deps.verList, changes, deps.getLocale(), changes.tip.revision === snap.pointers.previewRev, inverse?.plan);
    if (review.conflict) {
      sub.textContent = local("本轮没有被改动。按版本回退会切换整个作品。", "Nothing was changed. Restoring a version switches the entire project.");
      const message = document.createElement("div");
      message.className = "pm-ver-changes";
      message.textContent = describeRestoreConflict(review.conflict, deps.getLocale());
      deps.verList.prepend(message);
      return;
    }
    const direction = inverse?.plan.direction ?? redo.action(review.snap, changes);
    const host = deps.changes;
    if (!direction || !host || !changes.base) {
      sub.textContent = changes.tip.revision !== snap.pointers.previewRev
        ? local("此版只能按版本恢复，回退将切换整个作品。",
          "Only a full version restore is available here. It switches the entire project.")
        : local("可在版本历史中选择已保存的版本。", "Select a saved version in History.");
      return;
    }
    const undo = direction === "undo";
    const target = inverse?.plan.turnRevision ?? (undo ? changes.base.revision : changes.tip.revision);
    const label = inverse ? (undo
      ? local(`单独撤销 v${target} 这一轮`, `Undo v${target} only`)
      : local(`重做 v${target} 这一轮`, `Redo v${target} turn`)) : undo
      ? local(`撤销本轮，回到 v${target}`, `Undo turn to v${target}`)
      : local(`重做本轮，回到 v${target}`, `Redo turn to v${target}`);
    const apply = button(direction + (inverse ? "-earlier-turn" : "-turn"), label);
    apply.className = "pm-ver-quick-primary";
    apply.dataset.targetRev = String(target);
    const reason = host.blockedReason() ?? (deps.hasUnsavedDraft()
      ? local("请先保存或还原草稿。", "Save or discard your draft first.")
      : mutationsBlocked(snap) ? local("项目忙碌或尚未同步，暂时无法切换。", "The project is busy or waiting to sync.") : null);
    sub.textContent = reason ?? (inverse ? local(
      "保留后续修改。下列文件验证通过后保存为新版本，不调用模型，不改变发布或费用。",
      "Later edits stay. Saves a new version after verification. No model calls, publishing or billing changes.") : local(
      "切换到已保存的源码和素材，保留版本历史。不重新生成，不影响已发布内容或已产生的费用。",
      "Restores saved code and assets. History, published copies and existing charges stay unchanged. Nothing is regenerated."));
    apply.disabled = !!reason;
    apply.addEventListener("click", () => {
      const current = deps.getSnapshot();
      if (selection !== review || !current || history.ingest(current)?.token !== review.token || mutationsBlocked(current) ||
          deps.hasUnsavedDraft() || host.blockedReason() || (!inverse && redo.action(review.snap, changes) !== direction)) {
        renderPopover();
        return;
      }
      void runGuardedAction(apply, review.snap, () => inverse
        ? host.inverse!.apply(inverse)
        : host.restore(target, { direction, expected: review.snap, onSynced: after => redo.committed(review.snap, after, changes) }));
    });
    row.appendChild(apply);
  }

  function renderPopoverContent(): void {
    const { t } = deps;
    const snap = deps.getSnapshot();
    const mountedRev = deps.getMountedRevision();
    const hasDirty = deps.hasUnsavedDraft();
    const isBlankPreV1 = deps.isBlankPreV1();
    const blocked = snap ? mutationsBlocked(snap) : true;

    deps.rollbackLatencyBadge.textContent = deps.getLastRollbackBadge();
    deps.verList.replaceChildren();
    rows = [];
    const searchable = (snap?.revisions.length ?? 0) >= REVISION_SEARCH_THRESHOLD;
    if (!searchable) resetSearch();
    if (searchBar && search) {
      searchBar.hidden = !searchable || !!selection;
      search.placeholder = t("ver.pop.searchPlaceholder");
      search.setAttribute("aria-label", search.placeholder);
    }

    const titleEl = getHeaderTitleEl();
    const subEl = getHeaderSubEl();
    const quickEl = getQuickActionsEl();
    const dividerEl = getDividerEl();
    const listLabelEl = getListLabelEl();

    if (listLabelEl) {
      listLabelEl.textContent = t("ver.pop.historyListTitle");
    }

    if (!snap) {
      if (titleEl) titleEl.textContent = t("ver.pop.title");
      if (subEl) subEl.textContent = t("ver.pop.noProject");
      if (quickEl) {
        quickEl.replaceChildren();
        quickEl.classList.add("hidden");
      }
      if (dividerEl) dividerEl.classList.add("hidden");
      if (listLabelEl) listLabelEl.classList.add("hidden");
      return;
    }

    const activeRev = snap.pointers.previewRev ?? mountedRev;
    const editing = snap.pointers.previewRev === null ? "" : local(`编辑 v${activeRev}`, `Editing v${activeRev}`);
    const playing = mountedRev !== null ? local(`正在试玩 v${mountedRev}`, `Playing v${mountedRev}`)
      : deps.isDraftPreview?.() ? local("试玩草稿", "Playing a draft") : local("尚未试玩已保存版本", "No saved preview active");

    if (selection && titleEl && subEl && quickEl) {
      deps.rollbackLatencyBadge.textContent = "";
      const selected = selection.revision === activeRev ? "" : local(`查看 v${selection.revision}`, `Viewing v${selection.revision}`);
      titleEl.textContent = [selected, editing, playing].filter(Boolean).join(" · ");
      renderReview(selection, snap, quickEl, subEl);
      return;
    }

    const prevRollbackRev = resolveQuickRollbackTarget(snap, mountedRev);
    const restoreIssue = deps.changes?.blockedReason();
    // 1. Status header
    if (titleEl && subEl) {
      if (snap.revisions.length === 0) {
        if (isBlankPreV1) {
          titleEl.textContent = t("ver.pop.statusBlankTitle");
          subEl.textContent = t("ver.pop.statusBlankSub");
        } else if (hasDirty) {
          titleEl.textContent = t("ver.pop.statusTemplateUnsavedTitle");
          subEl.textContent = t("ver.pop.statusTemplateUnsavedSub");
        } else {
          titleEl.textContent = t("ver.pop.statusTemplateCleanTitle");
          subEl.textContent = t("ver.pop.statusTemplateCleanSub");
        }
      } else if (hasDirty && activeRev !== null) {
        titleEl.textContent = t("ver.pop.statusUnsavedTitle", { version: activeRev });
        subEl.textContent = t("ver.pop.statusUnsavedSub", { version: activeRev });
      } else if (mountedRev === null && snap.pointers.previewRev !== null && deps.isDraftPreview?.()) {
        titleEl.textContent = t("ver.pop.statusDraftOverRevTitle", { version: snap.pointers.previewRev });
        subEl.textContent = t("ver.pop.statusDraftOverRevSub", { version: snap.pointers.previewRev });
      } else if (activeRev !== null) {
        titleEl.textContent = t("ver.pop.statusCleanTitle", { version: activeRev });
        subEl.textContent =
          prevRollbackRev !== null
            ? t("ver.pop.statusCleanSubWithPrev", { prev: prevRollbackRev })
            : t("ver.pop.statusFirstRevSub", { version: activeRev });
      } else {
        titleEl.textContent = t("ver.pop.title");
        subEl.textContent = "";
      }
      if (editing && mountedRev !== activeRev) titleEl.textContent = editing + " · " + playing;
      if (editing && restoreIssue) subEl.textContent = restoreIssue;
    }

    if (recovery && quickEl && subEl) {
      deps.rollbackLatencyBadge.textContent = "";
      subEl.textContent = "";
      const message = document.createElement("span");
      message.className = "pm-ver-conflict";
      message.setAttribute("role", "alert");
      message.textContent = t(recovery);
      const refresh = document.createElement("button");
      refresh.type = "button";
      refresh.className = "pm-ver-quick-secondary";
      refresh.dataset.verAction = "refresh-versions";
      refresh.textContent = t("ver.pop.refreshVersions");
      refresh.disabled = actionInFlight;
      refresh.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void refreshVersions(refresh, snap);
      });
      quickEl.classList.remove("hidden");
      quickEl.replaceChildren(message, refresh);
    } else if (quickEl) {
      const btnRow = document.createElement("div");
      btnRow.className = "pm-ver-quick-btn-row";

      const addQuickAction = (
        action: string,
        label: string,
        fn: () => Promise<void>,
        opt?: { icon?: "undo" | "save"; targetRev?: number },
      ) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = opt?.icon ? "pm-ver-quick-primary" : "pm-ver-quick-secondary";
        button.dataset.verAction = action;
        if (opt?.targetRev !== undefined) button.dataset.targetRev = String(opt.targetRev);
        button.disabled = blocked || (action === "quick-rollback" && !!restoreIssue);
        if (opt?.icon) {
          const content = document.createElement("span");
          content.className = "pm-ver-quick-primary-left";
          const text = document.createElement("span");
          text.textContent = label;
          content.append(opt.icon === "save" ? createSaveIconSvg() : createUndoIconSvg(), text);
          button.appendChild(content);
        } else {
          button.textContent = label;
        }
        button.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void runGuardedAction(button, snap, fn);
        });
        btnRow.appendChild(button);
      };

      const canSaveV1 = snap.revisions.length === 0 && !isBlankPreV1 && deps.canSaveTemplateV1();
      if (canSaveV1) {
        addQuickAction("save-template-v1", t("ver.pop.saveTemplateV1"), async () => {
          if (deps.canSaveTemplateV1()) await deps.onSaveTemplateAsV1(snap);
        }, { icon: "save" });
      }
      if (hasDirty && !isBlankPreV1) {
        addQuickAction("discard-unsaved", t("ver.pop.discardUnsaved"), async () => {
          if (deps.hasUnsavedDraft()) await deps.onDiscardUnsavedDraft(snap);
        }, canSaveV1 ? undefined : { icon: "undo" });
      }
      if (prevRollbackRev !== null) {
        addQuickAction(
          "quick-rollback",
          t(hasDirty ? "ver.pop.rollbackShort" : "ver.pop.quickRollbackTo", { version: prevRollbackRev }),
          () => deps.onRollbackToRevision(prevRollbackRev, snap),
          { targetRev: prevRollbackRev, ...(!hasDirty ? { icon: "undo" } : {}) },
        );
      }
      const redoRevision = deps.changes && redo.target(snap);
      if (deps.changes && redoRevision && snap.revisions.some(r => r.revision === redoRevision)) {
        const review = document.createElement("button");
        review.type = "button";
        review.dataset.verAction = "review-redo";
        review.dataset.targetRev = String(redoRevision);
        review.className = "pm-ver-quick-secondary";
        review.textContent = local(`重做 v${redoRevision}…`, `Redo v${redoRevision}…`);
        review.addEventListener("click", () => openChanges(redoRevision, snap));
        btnRow.appendChild(review);
      }
      const hasActions = btnRow.childElementCount > 0;
      quickEl.replaceChildren(...(hasActions ? [btnRow] : []));
      quickEl.classList.toggle("hidden", !hasActions);
    }

    // 3. Revision list
    if (snap.revisions.length === 0) {
      if (dividerEl) dividerEl.classList.add("hidden");
      if (listLabelEl) listLabelEl.classList.add("hidden");
      const empty = document.createElement("div");
      empty.className = "pm-ver-empty-note";
      empty.textContent = isBlankPreV1 ? t("ver.pop.emptyBlank") : t("ver.pop.emptyTemplate");
      deps.verList.appendChild(empty);
      return;
    }

    if (dividerEl) dividerEl.classList.remove("hidden");
    if (listLabelEl) listLabelEl.classList.toggle("hidden", !!visibleSearch());

    const sorted = [...snap.revisions].sort((a, b) => b.revision - a.revision);
    for (const rev of sorted) {
      const isCurrentPointer = rev.revision === snap.pointers.previewRev;
      const isMounted = rev.revision === mountedRev;
      const row = document.createElement("div");
      row.className = "pop-row";
      row.dataset.revision = String(rev.revision);
      if (isMounted || (mountedRev === null && isCurrentPointer)) row.classList.add("current");

      const main = document.createElement("div");
      main.className = "pop-main";
      const thumbnailUrl = deps.getRevisionThumbnail?.(rev.revision, rev.artifactDigestHex);
      if (isSafeImageDataUrl(thumbnailUrl)) {
        const thumbnail = document.createElement("img");
        thumbnail.className = "pm-lg-revision-thumb";
        thumbnail.src = thumbnailUrl;
        thumbnail.alt = "";
        row.appendChild(thumbnail);
      }

      const titleLine = document.createElement("div");
      titleLine.className = "pm-ver-row-title-line";
      const strong = document.createElement("strong");
      const displayTitle = revisionTitle(rev, deps.getLocale());
      strong.textContent = `v${rev.revision} · ${displayTitle}`;
      rows.push({ revision: rev.revision, displayTitle, row });
      strong.title = strong.textContent;
      titleLine.appendChild(strong);

      if (isMounted || (mountedRev === null && isCurrentPointer)) {
        const badge = document.createElement("span");
        badge.className = "pm-ver-current-badge";
        badge.textContent = isMounted && deps.changes ? local("正在试玩", "Playing") : t("ver.pop.currentBadge");
        titleLine.appendChild(badge);
      }

      const sub = document.createElement("span");
      sub.className = "pm-ver-row-sub";
      const check = revisionCheckLabel(rev, deps.getCachedEvidence?.(snap, rev), deps.getLocale());
      sub.textContent = isCurrentPointer && mountedRev === null && deps.isDraftPreview?.()
        ? `${check} · ${t("ver.pop.readyWhileDraft")}` : check;
      const meta = document.createElement("div");
      meta.className = "pm-ver-row-meta";
      meta.appendChild(sub);
      const savedAt = formatRelativeTime(rev.createdAt, deps.getLocale());
      if (savedAt) {
        const time = document.createElement("time");
        time.dateTime = rev.createdAt;
        time.textContent = savedAt;
        meta.appendChild(time);
      }
      main.append(titleLine, meta);
      if (deps.changes && !recovery) {
        const inspect = document.createElement("button");
        inspect.type = "button";
        inspect.className = "pm-ver-inspect";
        inspect.dataset.verAction = "changes";
        inspect.dataset.targetRev = String(rev.revision);
        inspect.textContent = local("查看修改", "Changes");
        inspect.setAttribute("aria-label", inspect.textContent + " · v" + rev.revision);
        inspect.addEventListener("click", () => openChanges(rev.revision, snap));
        main.appendChild(inspect);
      }

      if (recovery) {
        row.appendChild(main);
        continue;
      }

      const actions = document.createElement("div");
      actions.className = "pop-actions";

      if (snap.revisions.length >= 2 && !isCurrentPointer && snap.pointers.previewRev !== null) {
        const abBtn = document.createElement("button");
        abBtn.type = "button";
        abBtn.className = "pm-ver-row-btn is-ghost";
        abBtn.dataset.verAction = "ab-compare";
        abBtn.dataset.targetRev = String(rev.revision);
        abBtn.textContent = t("ver.pop.abCompare");
        abBtn.disabled = blocked;
        abBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const currentPtr = snap.pointers.previewRev;
          if (currentPtr === null) return;
          void runGuardedAction(abBtn, snap, () => deps.onStartAbCompare(rev.revision, currentPtr));
        });
        actions.appendChild(abBtn);
      }

      if (isCurrentPointer) {
        if (!isMounted) {
          const mountBtn = document.createElement("button");
          mountBtn.type = "button";
          mountBtn.className = "pm-ver-row-btn";
          mountBtn.dataset.verAction = "mount-rev";
          mountBtn.dataset.targetRev = String(rev.revision);
          mountBtn.textContent = t("ver.pop.switchToRev", { version: rev.revision });
          mountBtn.disabled = blocked;
          mountBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            void runGuardedAction(mountBtn, snap, () => deps.onMountRevision(rev.revision, snap));
          });
          actions.appendChild(mountBtn);
        }
      } else {
        const rbBtn = document.createElement("button");
        rbBtn.type = "button";
        rbBtn.className = "pm-ver-row-btn";
        rbBtn.dataset.verAction = "rollback-row";
        rbBtn.dataset.targetRev = String(rev.revision);
        rbBtn.textContent = t("ver.pop.rollbackHere");
        rbBtn.disabled = blocked || !!restoreIssue;
        rbBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void runGuardedAction(rbBtn, snap, () => deps.onRollbackToRevision(rev.revision, snap));
        });
        actions.appendChild(rbBtn);
      }

      row.append(main, actions);
    }
    showMatches();
  }

  function visibleSearch(): HTMLInputElement | null {
    return searchBar && !searchBar.hidden ? search : null;
  }

  function isOpen(): boolean {
    return deps.verPopover.classList.contains("open");
  }

  function handleWindowResize(): void {
    if (isOpen()) {
      positionPopover();
    }
  }

  function openPopover(): void {
    const snap = deps.getSnapshot();
    if (deps.verBtn.disabled || deps.isProjectSwitching() || !snap) return;
    if (!isOpen() || openedSessionId !== snap.projectSessionId) resetSearch();
    openedSessionId = snap.projectSessionId;
    deps.onCloseSiblingPopovers?.();
    renderPopover();
    deps.verPopover.classList.add("open");
    deps.verBtn.classList.add("open");
    deps.verBtn.setAttribute("aria-expanded", "true");
    positionPopover();
    if (document.activeElement === deps.verBtn) {
      (getRefreshButton() ?? visibleSearch() ?? actionButtons()[0] ?? deps.verPopover).focus({ preventScroll: true });
    }
    document.addEventListener("click", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside);
    if (typeof window !== "undefined") {
      window.addEventListener("resize", handleWindowResize);
    }
  }

  function closePopover(opts?: { restoreFocus?: boolean }): void {
    popoverGeneration++;
    recovery = null;
    selection = null;
    resetSearch();
    rows = [];
    history.ingest(null);
    const wasOpen = isOpen();
    const focusedInside = wasOpen && deps.verPopover.contains(document.activeElement);
    openedSessionId = null;
    deps.verPopover.classList.remove("open");
    deps.verBtn.classList.remove("open");
    deps.verBtn.setAttribute("aria-expanded", "false");
    document.removeEventListener("click", dismissOutside, true);
    document.removeEventListener("focusin", dismissOutside);
    if (typeof window !== "undefined") {
      window.removeEventListener("resize", handleWindowResize);
    }
    if (opts?.restoreFocus && focusedInside && !deps.verBtn.disabled) {
      deps.verBtn.focus({ preventScroll: true });
    }
  }

  function togglePopover(): void {
    if (isOpen()) {
      closePopover();
    } else {
      openPopover();
    }
  }

  function dispose(): void {
    closePopover();
    search?.removeEventListener("compositionstart", startComposition);
    search?.removeEventListener("compositionend", endComposition);
    search?.removeEventListener("input", updateSearch);
    deps.verPopover.removeEventListener("keydown", navigateActions);
    deps.verBtn.removeEventListener("keydown", navigateActions);
  }

  function dismissOutside(event: Event): void {
    const target = event.target as Node | null;
    if (target && !deps.verPopover.contains(target) && !deps.verBtn.contains(target)) closePopover();
  }

  function actionButtons(root = deps.verPopover): HTMLButtonElement[] {
    return [...root.querySelectorAll<HTMLButtonElement>("button[data-ver-action]:not(:disabled)")];
  }

  function navigateActions(event: KeyboardEvent): void {
    if (composing || event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ||
        (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    if (!isOpen()) {
      openPopover();
      return;
    }
    // Keep arrow navigation in the results, away from the quick rollback above the field.
    const choices = actionButtons(visibleSearch() && !recovery ? deps.verList : deps.verPopover);
    if (!choices.length) return;
    const activeIndex = choices.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "ArrowDown"
      ? (activeIndex + 1) % choices.length
      : (activeIndex <= 0 ? choices.length - 1 : activeIndex - 1);
    choices[next]?.focus();
  }

  search?.addEventListener("compositionstart", startComposition);
  search?.addEventListener("compositionend", endComposition);
  search?.addEventListener("input", updateSearch);
  deps.verPopover.addEventListener("keydown", navigateActions);
  deps.verBtn.addEventListener("keydown", navigateActions);

  return {
    syncPill,
    positionPopover,
    renderPopover,
    rollbackConflictHandler,
    openChanges,
    openPopover,
    closePopover,
    togglePopover,
    isOpen,
    hasActionInFlight: () => actionInFlight,
    dispose,
  };
}
