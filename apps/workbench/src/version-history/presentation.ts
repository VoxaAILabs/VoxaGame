import { scrubCredentialPatterns, type RevisionRecord } from "@pressmake/protocol";
import type { WorkbenchLocale } from "../i18n.js";
import { tr } from "../i18n/runtime-locale.js";
import { sanitizeLocalPathsForDisplay } from "../markdown.js";
import { failedPlaytest, isUncheckedTemplate } from "../evidence.js";
import type { RevisionEvidenceResponse } from "../types.js";

export function revisionTitle(rev: RevisionRecord, locale?: WorkbenchLocale): string {
  // Only host-owned commands identify generated summaries. A user can type the same words.
  if (rev.commandId?.startsWith("studio-template-v1-")) return tr("初始模板", "Starting template", locale);
  if (rev.commandId?.startsWith("studio-bootstrap-v1-")) return tr("初始版本", "First version", locale);
  if (rev.commandId?.startsWith("studio-doc-promote-")) return tr("作品调整", "Project edits", locale);
  if (rev.commandId?.startsWith("studio-tune-")) return tr("调整手感", "Gameplay tuning", locale);
  if (rev.commandId?.startsWith("studio-approve-") && rev.summary === "Approved changes to locked rules") {
    return tr("已按你的选择更新玩法规则", "Gameplay changes accepted", locale);
  }
  return scrubCredentialPatterns(sanitizeLocalPathsForDisplay(rev.summary));
}

export function revisionDiagnostics(rev: RevisionRecord, locale?: WorkbenchLocale): HTMLDetailsElement {
  const details = document.createElement("details");
  const heading = document.createElement("summary");
  heading.textContent = tr("版本诊断", "Version diagnostics", locale);
  const body = document.createElement("div");
  body.style.overflowWrap = "anywhere";
  body.textContent = scrubCredentialPatterns(sanitizeLocalPathsForDisplay(rev.summary)) +
    " · " + tr("产物标识", "Artifact ID", locale) + " " + rev.artifactDigestLabel;
  details.append(heading, body);
  return details;
}

export function revisionCheckLabel(rev: RevisionRecord, data?: RevisionEvidenceResponse, locale?: WorkbenchLocale): string {
  const t = (zh: string, en: string) => tr(zh, en, locale);
  const unknown = t("暂无检查结果", "Check status unknown");
  const unchecked = t("未运行自动检查", "Not verified");
  const passed = t("试玩检查通过", "Playtest passed");
  const ev = data?.evidence;
  if (ev) {
    if (isUncheckedTemplate(ev)) return unchecked;
    if (failedPlaytest(ev)) return t("自动检查未通过", "Auto-check failed");
    if (ev.verificationLevel === "boot_smoke_only") return t("仅启动检查通过", "Boot check only");
    if (ev.verificationLevel !== "gameplay_verified" || !ev.promotable) return unknown;
  } else {
    if (rev.evidenceId?.startsWith("tpl-baseline-")) return unchecked;
    if (!rev.evidenceId?.trim() || !rev.artifactDigestHex) return unknown;
  }
  if (rev.needsFullShipCheck || ev?.needsFullShipCheck || rev.verificationTrack === "fast_tweak" || ev?.verificationTrack === "fast_tweak") {
    return ev || rev.verificationTrack === "fast_tweak" ? t("基础检查通过", "Basic checks passed") : unknown;
  }
  return ev || (rev.verificationTrack === "full_gate" && rev.needsFullShipCheck === false) ? passed : unknown;
}
