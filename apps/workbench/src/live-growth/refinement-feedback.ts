import type { LiveStageProgressSnapshot } from "@pressmake/protocol";
import { tr } from "../i18n/runtime-locale.js";

// Older hosts report a generic author failure. Never derive retry authority
// from free-text diagnostics, including a recognizable error in an old receipt.
type Progress = LiveStageProgressSnapshot & { refinementBlocker?: string | undefined };

export function isolationBlocked(progress: Progress): boolean {
  if (progress.terminal !== true || progress.hasOwner !== false || progress.paused) return false;
  const receipt = progress.stageReceipts.find(stage => stage.stage === "targeted-refinement");
  if (receipt?.status !== "failed" || receipt.outcome !== "refinement_author_failed" ||
      receipt.refinementDispatch === "unconfirmed") return false;
  return progress.refinementBlocker === "codex_isolation_unavailable" ||
    !!receipt.unmetNote?.includes("No private location available for the Codex isolation probe");
}

export function isolationRetryRun(progress: Progress): string | undefined {
  if (progress.refinementBlocker !== "codex_isolation_unavailable" || !isolationBlocked(progress) || !progress.resumable) return;
  const receipt = progress.stageReceipts.find(stage => stage.stage === "targeted-refinement");
  return receipt?.runId?.trim() ? receipt.runId : undefined;
}

export function refinementFeedback(progress: Progress): string | undefined {
  if (!progress.terminal || progress.deliverableRevision) return;
  if (isolationBlocked(progress)) {
    const cause = tr("无法创建安全的独立工作目录，自动精修未启动。画面仍待改进。",
      "Automatic refinement could not start because a private workspace was unavailable. The visuals still need work.");
    return cause + (isolationRetryRun(progress)
      ? tr("请确认个人目录可写且位于共享临时目录之外。重试会消耗模型额度。",
        " Check that your home folder is writable and outside shared temporary storage. Retrying uses model quota.")
      : tr("请确认个人目录可写且位于共享临时目录之外，之后可在对话中继续修改。",
        " Check that your home folder is writable and outside shared temporary storage, then continue editing in chat."));
  }
  const result = progress.stageReceipts.find(stage => stage.stage === "targeted-refinement");
  if (result?.outcome === "refinement_author_failed") {
    return tr("自动精修未能生成新版。画面仍待改进，可在对话中继续修改。",
      "Refinement could not produce an update. The visuals still need work. Continue editing in chat.");
  }
  if (result?.status === "failed" || result?.outcome === "refinement_regressed" ||
      result?.outcome === "rejected_regression") {
    return tr("精修稿未被采用。画面仍待改进，可在对话中继续修改。",
      "The refinement was not adopted. The visuals still need work. Continue editing in chat.");
  }
}
