import type { FailedCandidateBaseline } from "@pressmake/protocol";
import type { WorkbenchAppContext } from "./app-context.js";
import { tr } from "./i18n/runtime-locale.js";
import type { StreamNote } from "./state.js";
import { mountedSavedRevision } from "./version-history/turn-changes.js";

type TrialContext = Pick<WorkbenchAppContext, "state" | "stage" | "preview" | "shell" | "desktop" | "stream" | "dom">;
type Action = NonNullable<StreamNote["extraActions"]>[number];
export interface RuleTrialView {
  headline: string;
  subtext?: string;
  extraActions?: Action[];
}

/** Read stage identity on every render, including exits via the existing draft bar. */
export function createRuleTrial(context: TrialContext, sessionId: string, baseline: FailedCandidateBaseline,
  approve: (beforeSubmit: () => boolean) => Promise<void>) {
  const { state: { project }, shell, stage, preview, desktop } = context;
  const { attemptId, baseRevision, baseCasVersion, baseSourceRev } = baseline;
  let busy: "trial" | "original" | "confirm" | undefined;
  let settled: "expired" | "confirmed" | undefined;
  let unavailable = false;
  const sameSession = () => project.snapshot?.projectSessionId === sessionId && !project.projectSwitching;
  const matchesBase = () => {
    const snap = project.snapshot;
    if (snap?.projectSessionId !== sessionId || settled || (snap.pointers.previewRev ?? 0) !== baseRevision ||
        snap.pointers.casVersion !== baseCasVersion) return false;
    const base = snap.revisions.find(r => r.revision === baseRevision);
    return !base || base.sourceRev === baseSourceRev;
  };
  const current = () => !project.projectSwitching && matchesBase();
  const showingTrial = () => {
    const mounted = stage.getCurrentPreview();
    return mounted?.projectSessionId === sessionId && mounted.isDraft && mounted.candidateId === attemptId &&
      mounted.revision === baseRevision && !!mounted.artifactDigestHex;
  };
  const hasPreview = baseRevision > 0 && !!desktop.startDraftPreview && !!desktop.settleDraftPreview &&
    !!desktop.stopDraftPreview && !!preview.startDraftPreview;
  function render() {
    if (sameSession()) context.stream.renderStream();
  }
  async function choose(action: NonNullable<typeof busy>) {
    if (busy || !current()) return;
    if (shell.isAnyWriteRunning() || project.snapshot?.activeTurn || project.snapshot?.busyByOtherProcess ||
        shell.isSyncPendingSnapshot(project.snapshot) || stage.getAbState()?.active || preview.isStageOccupied?.()) {
      shell.showToast(tr("当前操作结束后再试。", "Finish the current operation first."));
      return;
    }
    busy = action;
    render();
    try {
      if (action === "confirm") {
        await approve(current);
      } else if (action === "original") {
        if (showingTrial()) await preview.stopDraftPreview();
        else if (mountedSavedRevision(project.snapshot, stage.getCurrentPreview()) !== baseRevision) {
          await preview.playLatestAiRevision(project.snapshot!);
        } else {
          // Keep this run intact. Only a switch back from another build reloads it.
          shell.setActiveTab("game");
          context.dom.stageFrame.focus();
        }
      } else if (hasPreview && !showingTrial()) {
        const info = await preview.startDraftPreview([], attemptId, {
          canSwap: () => current() && !shell.isAnyWriteRunning() && !stage.getAbState()?.active,
        });
        if (current()) unavailable = !info || !showingTrial();
      }
    } catch {
      if (sameSession()) shell.showToast(tr("操作未完成，请检查当前版本。", "Couldn’t finish. Check the current version."));
    } finally {
      busy = undefined;
      render();
    }
  }
  const action = (kind: NonNullable<typeof busy>, label: string, variant: NonNullable<Action["variant"]>): Action =>
    ({ label, variant, onClick: () => { void choose(kind); } });
  function view(): RuleTrialView {
    if (settled === "confirmed") return { headline: tr("已确认变更", "Change confirmed") };
    if (!matchesBase()) return { headline: tr("试改已过期", "Draft expired") };
    if (busy) return { headline: busy === "trial" ? tr("正在准备试改", "Preparing draft")
      : busy === "original" ? tr("正在返回原版", "Returning to original") : tr("正在检查改动", "Checking changes") };
    const active = showingTrial();
    const actions: Action[] = [];
    if (baseRevision > 0) {
      const onOriginal = mountedSavedRevision(project.snapshot, stage.getCurrentPreview()) === baseRevision;
      actions.push(action("original", onOriginal ? tr("继续玩原版", "Keep playing") : tr("回到原版", "Play original"), "outline"));
    }
    if (hasPreview && !active) actions.push(action("trial", unavailable ? tr("重试预览", "Retry preview")
      : tr("试玩改动", "Try changes"), "primary"));
    actions.push(action("confirm", tr("保留改动", "Keep changes"), hasPreview && !active ? "quiet" : "primary"));
    return {
      headline: active ? tr("试改中 · 待选择", "Trying changes · Your choice") : tr("待选择", "Your choice"),
      subtext: active
        ? tr("保留后会检查并保存为新版本。回到原版会重新开始这一局。",
          "Keep changes to check and save a new version. Returning to the original restarts the game.")
        : unavailable ? tr("暂时无法试玩，原版还在。可以重试，也可以直接保留改动。", "Preview unavailable. Retry or keep the changes. The original is unchanged.")
        : hasPreview ? tr("先玩一局再决定。保留后，检查通过才会保存为新版本。",
          "Try it first. If you keep the changes, a new version is saved once checks pass.")
        : tr("保留后，检查通过才会保存为新版本。", "Keep the changes to check and save a new version."),
      extraActions: actions,
    };
  }
  return { attemptId, sessionId, view, expire: () => { settled = "expired"; }, confirm: () => { settled = "confirmed"; } };
}
