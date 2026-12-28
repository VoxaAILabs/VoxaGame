import { isLoopbackBaseUrl } from "../ai-config.js";
import { matchesDirectionLabel, directionProbe, summarizeGameplayRule, type DesignConstraints, type AiSettings, type LiveStageProgressSnapshot, type PlaytestEvidence,
  type RevisionRecord } from "@pressmake/protocol";
import type { PressMakeDesktopBridge, StudioProjectSnapshot } from "../types.js";
import { tr } from "../i18n/runtime-locale.js";

export function localRepairLabel() {
  return tr("在本机重测并保存修复稿", "Retest and save the repair locally");
}

// Older hosts omit this capability. Never infer it from the quote or button.
export function supportsLocalRetest(candidate: LiveStageProgressSnapshot["gameplayRepair"]) {
  return candidate?.localRetest === true;
}

// Use the terminal host receipt even before the optional proof drawer loads.
// The label alone never establishes a measured comparison or enables a retry.
export function localRepairDifference(candidate: LiveStageProgressSnapshot["gameplayRepair"],
  design: Pick<DesignConstraints, "playDirection" | "experienceProbe" | "gameplayRule"> | null | undefined,
  rev: RevisionRecord, progress: LiveStageProgressSnapshot | null) {
  if (!candidate?.localRetest || !progress?.terminal || progress.gameplayRepair !== candidate ||
      progress.verificationTrack !== "full_gate" || progress.verificationLevel !== "gameplay_verified" ||
      progress.evidenceId !== rev.evidenceId || progress.artifactDigestHex !== rev.artifactDigestHex ||
      candidate.baselineRevision !== rev.revision || !design?.playDirection?.compare ||
      !matchesDirectionLabel(design, candidate.quote) ||
      (design.gameplayRule?.kind === "contrast" && design.gameplayRule.quote === candidate.quote) ||
      !directionProbe(design)) return;
  switch (design.playDirection.compare) {
    case "repeat-first": return tr("原版有时重复第一次操作也能得到相同结果。修复稿里，两种操作的结果不同。",
      "In the original, repeating the first action could give the same result. In the draft, the two actions lead to different results.");
    case "omit-last": return tr("原版有时跳过最后一步也能得到相同结果。修复稿里，做不做最后一步会影响结果。",
      "In the original, skipping the last step could give the same result. In the draft, that step changes the outcome.");
    case "quick": return tr("原版有时提前松开也能得到相同结果。修复稿里，提前松开和按住的结果不同。",
      "In the original, releasing early could give the same result. In the draft, releasing early and holding lead to different results.");
  }
}

export function buildLocalRetest(snap: StudioProjectSnapshot, progress: LiveStageProgressSnapshot, turnToken: string):
    Parameters<PressMakeDesktopBridge["submitAgentTurn"]>[0] | undefined {
  const candidate = gameplayCandidate(snap, progress);
  if (!candidate || !supportsLocalRetest(candidate) || !snap.pointers.previewRev) return;
  return {
    projectId: snap.project.projectId, projectSessionId: snap.projectSessionId,
    prompt: localRepairLabel(), expectedRevision: snap.pointers.previewRev, expectedCasVersion: snap.pointers.casVersion,
    gameplayRepairSourceRev: candidate.sourceRev, applyVerifiedRepair: true, turnToken,
    verificationTrack: "full_gate", maxAiRepairRounds: 0,
  };
}

export function gameplayReview(rev: RevisionRecord, evidence?: PlaytestEvidence) {
  if (!evidence?.gameplayRuleCheck || rev.evidenceId !== evidence.evidenceId ||
      rev.artifactDigestHex !== evidence.artifactDigestHex ||
      evidence.gameplayRuleCheck.sourceRev !== rev.sourceRev || rev.artifactSourceRev) return;
  const result = summarizeGameplayRule(evidence);
  const label = {
    passed: tr("规则已验证", "Rule verified"),
    failed: tr("规则未通过", "Rule failed"),
    pending: tr("玩法规则待验证", "Game rule not yet verified"),
    open: tr("未限定唯一结果", "Multiple outcomes allowed"),
  }[result.status];
  // Localize bundled instructions for display only. Evidence still refers to the original quote.
  const quote = result.quote === "沿弯转向并漂移蓄满后，在出弯提示亮起时松手才能强喷。"
    ? tr(result.quote, "Steer into the turn and hold your drift. Release when the exit cue lights up for a super boost.")
    : result.quote;
  return { ...result, text: quote ? label + " · " + quote : label };
}

export function gameplayFeedback(rev: RevisionRecord, evidence?: PlaytestEvidence) {
  return gameplayReview(rev, evidence)?.text;
}

export function repairUsage(settings: AiSettings) {
  if (settings.activeEngine !== "pi-byok")
    return tr("继续将调用所选模型，用量计入当前服务。", "Continuing uses the selected model under your current plan.");
  const provider = settings.byok.providerId;
  const endpoint = settings.customProviders?.find(item => item.id === provider)?.baseUrl ??
    settings.providers?.[provider]?.baseUrl ?? settings.byok.baseUrl;
  return endpoint && isLoopbackBaseUrl(endpoint)
    ? tr("继续将调用本机配置的模型服务。", "Continuing calls the configured local model service.")
    : tr("继续将调用所选模型，服务商可能按用量收费。", "Continuing calls the selected model. Provider charges may apply.");
}

export function gameplayCandidate(snap: StudioProjectSnapshot, progress: LiveStageProgressSnapshot | null) {
  const candidate = progress?.gameplayRepair;
  if (!progress || !candidate || !progress.terminal || progress.hasOwner || progress.paused ||
      progress.casVersion !== snap.pointers.casVersion || progress.bestRevision !== snap.pointers.previewRev ||
      candidate.baselineRevision !== snap.pointers.previewRev || snap.pointers.projectId !== snap.project.projectId)
    return;
  const base = snap.revisions.find(item => item.revision === candidate.baselineRevision);
  if (!base || base.projectId !== snap.project.projectId || base.artifactSourceRev ||
      (progress.evidenceId && progress.evidenceId !== base.evidenceId) ||
      (progress.artifactDigestHex && progress.artifactDigestHex !== base.artifactDigestHex)) return;
  return candidate;
}
