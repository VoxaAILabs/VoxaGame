import { matchesStageDocument } from "./session/creator-session-client.js";
import { tr } from "./i18n/runtime-locale.js";
import type { StudioUxCoordinatorOptions } from "./studio-ux/index.js";

/** Offer the last gesture only when this mounted game can restore it. */
export function bindStageRetry(opts: StudioUxCoordinatorOptions) {
  const { stage, creatorSession } = opts;
  const restart = document.getElementById("btn-stage-restart");
  const button = document.createElement("button");
  button.type = "button";
  button.id = "btn-stage-retry-recent";
  button.className = "stage-hud-btn hidden";
  restart?.before?.(button);
  let pending = false;
  let disposed = false;
  const live = () => {
    const snap = stage.bridge?.getLastProjection?.();
    if (!snap?.recentTake || snap.phase !== "playing" || stage.bridge.getOriginKind() !== "desktop_local" ||
        stage.getBridgeMode() !== "connected" || stage.isCandidatePreview() || stage.getAbState()?.active) return null;
    const project = opts.getProjectSnapshot(), session = creatorSession.getSnapshot(), preview = stage.getCurrentPreview();
    if (!project || !preview || !session || !creatorSession.canEditLive() ||
        preview.isPrebuiltSample || preview.isDraft || creatorSession.getRecoveryState().degraded ||
        preview.projectSessionId !== project.projectSessionId || session.projectSessionId !== project.projectSessionId ||
        preview.revision !== project.pointers.previewRev || !matchesStageDocument(project, session, snap.appliedRevision)) return null;
    return snap;
  };
  function refresh() {
    const available = !!live();
    button.classList.toggle("hidden", !available);
    button.disabled = !available || pending;
    const label = tr("重试刚才", "Retry move");
    if (button.textContent !== label) {
      button.textContent = label;
      button.title = tr("用现在的手感重试刚才几秒的操作", "Replay the last few seconds with the current settings");
    }
  }
  button.addEventListener("click", async () => {
    const snap = live();
    if (!snap || pending || disposed) return;
    const generation = stage.getMountGeneration();
    const frame = document.getElementById("stage-frame");
    pending = true;
    refresh();
    try {
      const started = await stage.bridge.retryRecent(snap);
      if (disposed || generation !== stage.getMountGeneration()) return;
      if (!started) {
        opts.showToast?.(tr("这段操作已结束，请再玩一下。", "That move expired. Play another move to retry."), 2200);
        return;
      }
      frame?.focus({ preventScroll: true });
    } finally {
      pending = false;
      if (!disposed) refresh();
    }
  });
  const offProjection = stage.bridge?.onProjection?.(refresh);
  const offMode = stage.bridge?.onModeChange?.(refresh);
  refresh();
  return { refresh, dispose() { disposed = true; offProjection?.(); offMode?.(); button.remove(); } };
}
