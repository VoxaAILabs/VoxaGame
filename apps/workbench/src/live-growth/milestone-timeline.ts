import { tr, tt } from "../i18n/runtime-locale.js";
import { projectDeepStageTimelinePresentation, type LiveGrowthStateStore } from "./live-growth-state.js";
import type { LiveMountFailure, LiveStageGuard } from "./types.js";

export interface LiveStagePresentation {
  mounted: boolean;
  controlTrial?: boolean;
  switching: boolean;
  opening: boolean;
  engaged: boolean;
  blocked: LiveStageGuard | null;
  failure: { reason: LiveMountFailure; restored: boolean; retryId: string | null } | null;
  savedRevision: number | null;
}

type Control = (jobId: string) => void | boolean | Promise<void | boolean>;
interface TimelineDeps {
  container: HTMLElement;
  detailsContainer?: HTMLElement;
  store: LiveGrowthStateStore;
  stage?: () => LiveStagePresentation;
  onVisibility?: (visible: boolean) => void;
  onSelectLiveCandidate: (candidateId: string) => void;
  onPauseDeepCreation?: Control;
  onResumeDeepCreation?: Control;
  onCancelDeepCreation?: Control;
}

function guardHint(reason: LiveStageGuard): string {
  switch (reason) {
    case "annotation": return tr("完成标注后可切换", "Finish annotating to switch");
    case "recording": return tr("停止录制后可切换", "Stop recording to switch");
    case "comparison": return tr("退出对比后可切换", "Exit comparison to switch");
    case "tuning": return tr("保存或还原调参后可切换", "Save or reset tuning to switch");
    case "picking": return tr("退出选取后可切换", "Finish picking to switch");
    case "pointer": return tr("释放鼠标后可切换", "Release the pointer to switch");
    case "project": return tr("正在切换项目", "Switching projects");
    case "tab": case "hidden": return tr("返回舞台后可试玩", "Return to the stage to play");
    case "occupied": return tr("舞台正在切换", "Stage is busy");
  }
}

function failureHint(reason: LiveMountFailure): string {
  switch (reason) {
    case "base": return tr("项目版本已变更", "Project revision changed");
    case "identity": case "expired": return tr("草稿已失效", "Draft expired");
    case "freeze": return tr("无法冻结上一帧", "Could not freeze the previous frame");
    case "load": return tr("草稿加载失败", "Draft failed to load");
    case "frame": return tr("未收到有效首帧", "No valid first frame");
    case "runtime": return tr("草稿运行出错", "Draft runtime error");
    case "confirmation": return tr("未能确认新画面", "Preview confirmation failed");
    case "blocked": case "cancelled": return tr("切换已中断", "Switch interrupted");
    case "prepare": return tr("草稿准备失败", "Draft preparation failed");
  }
}

function update(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

function button(className: string): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.className = className;
  return node;
}

/** One toolbar for the lifetime of the workspace. Only its status is a live region. */
export class MilestoneTimelineView {
  private readonly status = document.createElement("span");
  private readonly time = document.createElement("span");
  private readonly warning = document.createElement("span");
  private readonly primary = button("pm-deep-stage-btn pm-lg-primary");
  private readonly pause = button("pm-deep-stage-btn");
  private readonly details = document.createElement("div");
  private readonly receipt = document.createElement("div");
  private readonly phase = document.createElement("div");
  private readonly gap = document.createElement("div");
  private readonly reason = document.createElement("div");
  private readonly stop = button("pm-deep-stage-btn pm-deep-stage-stop-btn");
  private readonly cancel = button("pm-deep-stage-btn");
  private confirming = "";
  private busy: string | null = null;
  private disposed = false;
  private pressedTarget: string | null = null;

  constructor(private readonly deps: TimelineDeps) {
    this.status.className = "pm-deep-stage-status";
    this.status.setAttribute("role", "status");
    this.time.className = "pm-deep-stage-elapsed";
    this.warning.className = "pm-lg-warning";
    this.warning.id = "live-switch-warning";
    this.primary.setAttribute("aria-describedby", this.warning.id);
    this.primary.addEventListener("pointerdown", () => { this.pressedTarget = this.primary.dataset.candidateId ?? null; });
    this.primary.addEventListener("pointercancel", () => { this.pressedTarget = null; });
    this.primary.addEventListener("keydown", () => { this.pressedTarget = null; });
    this.primary.addEventListener("click", event => {
      const id = event.detail ? this.pressedTarget ?? this.primary.dataset.candidateId : this.primary.dataset.candidateId;
      this.pressedTarget = null;
      if (id) deps.onSelectLiveCandidate(id);
    });
    this.pause.addEventListener("click", () => void this.control(false));
    this.stop.addEventListener("click", () => void this.control(true));
    this.cancel.addEventListener("click", () => { this.closePopover(); this.stop.focus(); });
    this.details.className = "pm-lg-details";
    this.details.hidden = true;
    this.receipt.className = "pm-lg-receipt";
    this.phase.className = "pm-lg-phase";
    this.gap.className = "pm-lg-gap";
    this.reason.className = "pm-lg-reason";
    this.details.append(this.receipt, this.phase, this.gap, this.reason, this.stop, this.cancel);
    deps.container.classList.add("pm-deep-stage-bar");
    deps.container.append(this.status, this.time, this.warning, this.primary, this.pause);
    (deps.detailsContainer ?? deps.container).appendChild(this.details);
  }

  private async control(stop: boolean): Promise<void> {
    const progress = this.deps.store.getDeepStageProgress();
    if (!progress || this.busy || this.disposed) return;
    const view = projectDeepStageTimelinePresentation(progress);
    const snap = this.deps.store.getSnapshot();
    if (!snap.turnActive && snap.activeTurnToken) return;
    if (stop ? !view.showStopRefining : !view.showPauseResume) return;
    const job = progress.jobId;
    const key = this.confirmationKey(job);
    if (stop && this.confirming !== key) {
      this.confirming = key;
      this.render();
      return;
    }
    const run = stop ? this.deps.onCancelDeepCreation :
      progress.paused ? this.deps.onResumeDeepCreation : this.deps.onPauseDeepCreation;
    if (!run) return;
    this.confirming = "";
    this.busy = job;
    this.render();
    try {
      // Only the fenced receipt in turns.ts may change the job or its paused state.
      await run(job);
    } finally {
      if (this.busy === job) this.busy = null;
      this.render();
    }
  }

  private confirmationKey(job: string): string {
    return JSON.stringify([this.deps.store.getSnapshot().projectSessionId, job, this.deps.stage?.().savedRevision]);
  }

  closePopover(): boolean {
    if (!this.confirming) return false;
    this.confirming = "";
    this.render();
    return true;
  }

  render(): void {
    if (this.disposed) return;
    const { container, store } = this.deps;
    const snap = store.getSnapshot();
    const visible = store.shouldShowTimeline();
    container.classList.toggle("hidden", !visible);
    this.deps.onVisibility?.(visible);
    const progress = snap.deepStageProgress;
    const stage = visible ? this.deps.stage?.() : undefined;
    const fenced = !snap.turnActive && !!snap.activeTurnToken;
    const saved = stage?.savedRevision;
    const view = progress && projectDeepStageTimelinePresentation(progress);
    const active = snap.activeLiveCandidateId;
    const pending = snap.pendingCandidate?.candidateId;
    const failure = stage?.failure;
    const playable = active && store.isVerified(active);
    const checkpoint = progress?.previewActivity?.checkpointCandidateId;
    let status = stage?.mounted ? tr("正在制作新草稿", "Building a new draft") : tr("正在制作第一版", "Building first playable");
    let target = "";
    let action = "";
    let label = "";
    if (stage?.opening) {
      status = stage.switching ? tr("正在切换…", "Switching…") : tr("正在打开草稿…", "Opening draft…");
    }
    if (failure && !stage?.opening) {
      status = failure.restored ? tr("新版没能打开，已返回上一版", "New draft failed · Back to previous version")
        : tr("草稿没能打开", "Draft couldn’t open");
      if (!pending && !failure.retryId) status = tr("等待下一版", "Waiting for the next draft");
      if (pending && pending !== failure.retryId) {
        target = pending;
        action = "apply-pending-candidate";
        label = tr("打开新版", "Open New");
      } else if (failure.retryId) {
        target = failure.retryId;
        action = "retry-draft";
        label = tr("重试", "Retry");
      }
    } else if (pending) {
      if (!stage?.opening) status = checkpoint === pending
        ? tr("可玩草稿已锁定 · 待切换", "Playable draft locked · Switch when ready")
        : active && active === checkpoint
          ? tr("正在试玩锁定稿 · 有新草稿", "Playing locked draft · New draft available")
          : tr("有新草稿", "New draft ready");
      target = pending;
      action = "apply-pending-candidate";
      label = checkpoint === pending ? tr("试锁定稿", "Try locked draft") : tr("试新版", "Try New");
    } else if (!stage?.opening) {
      if (active) {
        status = playable && active === checkpoint ? tr("可玩草稿已锁定 · 尚未保存", "Playable draft locked · Unsaved")
          : playable ? tr("草稿可玩 · 尚未保存", "Playable draft · Unsaved")
          : stage?.controlTrial ? tr("桌面操作已测试 · 尚未保存", "Desktop controls tested · Unsaved")
          : progress?.previewActivity?.testing ? tr("画面预览 · 正在自动试玩", "Visual preview · Running playtest")
          : tr("画面预览 · 玩法待验证", "Visual preview · Gameplay unverified");
        if (checkpoint && checkpoint !== active && store.isVerified(checkpoint)) {
          status = playable ? tr("正在试玩另一份可玩草稿", "Playing a different playable draft")
            : tr("正在预览另一份草稿", "Previewing a different draft");
          target = checkpoint;
          action = "return-to-checkpoint";
          label = tr("试锁定稿", "Try locked draft");
        } else if ((playable || stage?.controlTrial) && !stage?.engaged) {
          target = active;
          action = "play-draft";
          label = playable ? tr("试玩", "Play") : tr("试操作", "Try controls");
        }
      } else if (saved && view?.showStopRefining && progress?.activeStage !== "bootstrap-playable") {
        status = tr(`v${saved} 已保存`, `v${saved} saved`) + " · " + view.headline;
      } else if (view && !snap.turnActive) {
        status = !saved && progress?.deliverableRevision
          ? tr("正在核对保存记录", "Checking saved revision") : view.headline;
      }
    }
    if (!stage?.opening && checkpoint && failure && !failure.restored) {
      status = tr("试玩通过 · 未能打开预览", "Playtest passed · Preview failed");
    } else if (checkpoint === null && !stage?.opening && !failure) {
      status = tr("试玩通过 · 暂无匹配预览", "Playtest passed · No matching preview");
    }
    if (progress?.paused && !failure && !stage?.opening) status = tr("已暂停", "Paused");
    if (target && stage?.blocked) status = guardHint(stage.blocked);
    update(this.status, status);
    update(this.time, view?.elapsedText ?? "");
    const restarts = !!(target && (stage?.mounted || stage?.switching) && action !== "play-draft");
    update(this.warning, restarts ? tr("切换将重新开始", "Switching restarts play") : "");
    this.primary.hidden = !target;
    this.primary.disabled = !target || !!stage?.blocked;
    this.primary.dataset.action = action;
    this.primary.dataset.candidateId = target;
    update(this.primary, label);
    const pause = !fenced && view?.showPauseResume && (progress?.paused ? this.deps.onResumeDeepCreation : this.deps.onPauseDeepCreation);
    this.pause.hidden = !pause;
    this.pause.disabled = !pause || this.busy === progress?.jobId;
    this.pause.dataset.action = pause ? (progress?.paused ? "deep-stage-resume" : "deep-stage-pause") : "";
    update(this.pause, pause ? view!.pauseResumeLabel : "");
    const stop = !fenced && !!view?.showStopRefining && !!this.deps.onCancelDeepCreation;
    if (!stop || !progress || this.confirming !== this.confirmationKey(progress.jobId)) this.confirming = "";
    const stopLabel = saved ? tt("deepStage.stopSaved", { revision: saved }) : view?.stopRefiningLabel ?? "";
    this.stop.hidden = !stop;
    this.stop.dataset.action = stop ? "deep-stage-stop" : "";
    this.stop.disabled = !stop || this.busy === progress?.jobId;
    this.stop.classList.toggle("is-confirming", !!this.confirming);
    update(this.stop, !stop ? "" : this.confirming ? tt("deepStage.confirmStop") : stopLabel);
    this.cancel.hidden = !this.confirming;
    update(this.cancel, this.confirming ? tr("取消", "Cancel") : "");
    this.details.hidden = !visible || !(view || failure || stage?.blocked || restarts);
    update(this.receipt, view ? view.depthModeLabel + " · " + (progress?.terminal ? view.elapsedText : view.progressText) : "");
    const currentPhase = view?.stages.find(s => s.stage === progress?.activeStage);
    update(this.phase, progress?.paused ? tr("已暂停", "Paused")
      : currentPhase?.status === "running" ? currentPhase.label : view ? status : "");
    update(this.gap, view?.unmetHint ?? "");
    update(this.reason, this.confirming ? stopLabel : stage?.blocked ? guardHint(stage.blocked)
      : failure ? failureHint(failure.reason) : this.warning.textContent ?? "");
  }

  dispose(): void {
    this.disposed = true;
    this.details.remove?.();
    this.deps.container.textContent = "";
  }
}
