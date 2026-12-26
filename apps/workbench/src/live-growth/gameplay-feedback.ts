import { isLoopbackBaseUrl } from "../ai-config.js";
import { summarizeGameplayRule, type AiSettings, type LiveStageProgressSnapshot, type PlaytestEvidence,
  type RevisionRecord } from "@pressmake/protocol";
import type { StudioProjectSnapshot } from "../types.js";
import { tr } from "../i18n/runtime-locale.js";

export function gameplayFeedback(rev: RevisionRecord, evidence?: PlaytestEvidence) {
  if (!evidence?.gameplayRuleCheck || rev.evidenceId !== evidence.evidenceId ||
      rev.artifactDigestHex !== evidence.artifactDigestHex ||
      evidence.gameplayRuleCheck.sourceRev !== rev.sourceRev || rev.artifactSourceRev) return;
  const result = summarizeGameplayRule(evidence);
  const label = {
    passed: tr("规则已验证", "Rule verified"),
    failed: tr("规则未通过", "Rule failed"),
    pending: tr("待验证", "Not yet verified"),
    open: tr("未限定唯一结果", "Multiple outcomes allowed"),
  }[result.status];
  return result.quote ? label + " · " + result.quote : label;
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
