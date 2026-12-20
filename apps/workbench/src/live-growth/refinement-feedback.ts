import { ReviewFailureSchema, type LiveStageProgressSnapshot, type ReviewFailure } from "@pressmake/protocol";
import { tr } from "../i18n/runtime-locale.js";

// Older hosts report a generic author failure. Never derive retry authority
// from free-text diagnostics, including a recognizable error in an old receipt.
type Progress = LiveStageProgressSnapshot & { refinementBlocker?: string | undefined };

export function parseReviewFailureNote(note: string | undefined): ReviewFailure | undefined {
  if (!note || !note.startsWith("critic_unavailable ")) return undefined;
  try {
    const parsed = ReviewFailureSchema.safeParse(JSON.parse(note.slice("critic_unavailable ".length)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function canRetryVisualReview(progress: Progress): boolean {
  if (progress.hasOwner !== false || progress.paused || progress.resumable !== true || isolationBlocked(progress)) {
    return false;
  }
  if (progress.visualDeliveryStatus !== "pending_visual_review") return false;
  if (progress.stageReceipts.some(stage => stage.status === "cancelled" || stage.stage === "targeted-refinement")) {
    return false;
  }
  const review = progress.stageReceipts.find(stage => stage.stage === "visual-critic");
  if (!review) return false;
  if (review.status === "skipped_unmet" && review.outcome === "critic_unavailable") {
    return parseReviewFailureNote(review.unmetNote)?.phase !== "cancelled";
  }
  return progress.terminal !== true && (review.status === "running" || review.status === "completed" || review.status === "pending");
}

export function visualReviewFeedback(progress: Progress): { readonly headline: string; readonly hint?: string } | undefined {
  if (progress.paused || progress.deliverableRevision || progress.hasOwner === true) return undefined;
  if (progress.stageReceipts.some(stage => stage.status === "cancelled" || stage.stage === "targeted-refinement")) {
    return undefined;
  }
  const review = progress.stageReceipts.find(stage => stage.stage === "visual-critic");
  if (!review) return undefined;
  if (review.status === "skipped_unmet" && review.outcome === "critic_unavailable") {
    if (review.unmetNote?.includes("REVIEW_INSTRUCTIONS") || review.unmetNote?.includes("REVIEW_ISOLATION")) {
      return {
        headline: review.unmetNote.includes("REVIEW_INSTRUCTIONS")
          ? tr("无法隔离外部指令 · 画面待评审", "Could not isolate external instructions · Review pending")
          : tr("无法确认评审环境隔离 · 画面待评审", "Review isolation unverified · Review pending"),
        hint: tr("草稿已保留。请使用独立的 Codex 环境或其他已授权的评审模型重试。",
          "Draft retained. Retry with a separate Codex environment or another authorized reviewer."),
      };
    }
    const diagnostic = parseReviewFailureNote(review.unmetNote);
    if (diagnostic && diagnostic.phase !== "cancelled") {
      if (diagnostic.errno === "ETIMEDOUT") {
        return {
          headline: tr("画面评审响应超时 · 待继续", "Visual review timed out · Review pending"),
          hint: tr(
            "草稿已保留。上次评审长时间无响应已停止，不确定模型端是否已处理；未自动重发，可确认服务正常后手动继续评审或直接发布。",
            "Draft retained. The previous review stopped after no response and was not resent automatically. Continue review manually when ready, or publish this draft.",
          ),
        };
      }
      if (diagnostic.errno === "ECONNRESET" || diagnostic.errno === "EPIPE" ||
          diagnostic.errno === "ECONNREFUSED" || diagnostic.errno === "ENETUNREACH") {
        return {
          headline: tr("画面评审连接中断 · 待继续", "Visual review disconnected · Review pending"),
          hint: tr(
            "草稿已保留。评审过程连接中断，未自动重发；检查网络或模型服务后可手动继续评审，或直接发布当前草稿。",
            "Draft retained. The review connection dropped and was not resent automatically. Check your connection or provider, then continue review manually or publish this draft.",
          ),
        };
      }
      if (diagnostic.errno === "QUOTA_EXCEEDED") {
        return {
          headline: tr("评审模型额度已用尽 · 待继续", "Review quota exhausted · Review pending"),
          hint: tr("草稿已保留。额度恢复后可手动继续评审，或直接发布当前草稿。",
            "Draft retained. Continue manually when quota is available, or publish this draft."),
        };
      }
      if (diagnostic.errno === "HTTP_429" || diagnostic.errno === "HTTP_503") {
        return {
          headline: tr("评审模型暂时不可用 · 待继续", "Review provider temporarily unavailable · Review pending"),
          hint: tr(
            "草稿已保留。评审服务暂时繁忙或不可用；稍后可手动继续评审，或直接发布当前草稿。",
            "Draft retained. The review provider is temporarily busy or unavailable. Continue review manually later, or publish this draft.",
          ),
        };
      }
    }
    return {
      headline: tr("画面评审不可用", "Visual review unavailable"),
      ...(canRetryVisualReview(progress) ? {
        hint: tr(
          "草稿已保留。上次画面评审未能完成，未自动重发；可检查模型设置后手动继续评审，或直接发布。",
          "Draft retained. Visual review could not complete and was not resent automatically. Check provider settings to continue review manually, or publish this draft.",
        ),
      } : {}),
    };
  }
  if (progress.terminal !== true && progress.hasOwner === false &&
      (review.status === "running" || canRetryVisualReview(progress))) {
    return {
      headline: tr("上次画面评审已中断 · 待继续", "Previous visual review interrupted · Review pending"),
      hint: tr(
        "草稿已保留。上次评审在完成前中断，为避免重复计费未自动重发；确认后可手动继续评审或直接发布。",
        "Draft retained. The previous review was interrupted and was not resent automatically to avoid duplicate billing. Continue review manually when ready, or publish this draft.",
      ),
    };
  }
  return undefined;
}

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
