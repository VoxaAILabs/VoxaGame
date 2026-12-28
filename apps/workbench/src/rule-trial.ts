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
      : busy === "original" ? tr("正在返回原版", "Returning to original") : tr("正在验收试改", "Checking draft") };
    const active = showingTrial();
    const actions: Action[] = [];
    if (baseRevision > 0) {
      const onOriginal = mountedSavedRevision(project.snapshot, stage.getCurrentPreview()) === baseRevision;
      actions.push(action("original", onOriginal ? tr("继续玩原版", "Keep playing") : tr("回到原版", "Play original"), "outline"));
    }
    if (hasPreview && !active) actions.push(action("trial", unavailable ? tr("重试预览", "Retry preview")
      : tr("试玩改动", "Try changes"), "primary"));
    actions.push(action("confirm", tr("保留并验收", "Keep & verify"), hasPreview && !active ? "quiet" : "primary"));
    return {
      headline: active ? tr("试改中 · 待选择", "Trying changes · Your choice") : tr("待选择", "Your choice"),
      subtext: active
        ? tr("正在试玩改动。保留后会重新验收，通过才会更新原版。",
          "Playing the draft. Keep it to run checks. Only a passing draft replaces the original.")
        : unavailable ? tr("试改未启动，原版未变。也可直接验收这份改动。",
          "Preview didn’t start. The original is unchanged. You can still verify the draft.")
        : hasPreview ? tr("可以先试试改动。保留并通过验收后才会更新原版。",
          "Try the draft or keep playing the original. Changes only apply if you keep them and checks pass.")
        : tr("保留后会重新验收这份改动，通过才会保存。", "Keep this draft to run checks. It will be saved only if they pass."),
      extraActions: actions,
    };
  }
  return { attemptId, sessionId, view, expire: () => { settled = "expired"; }, confirm: () => { settled = "confirmed"; } };
}
