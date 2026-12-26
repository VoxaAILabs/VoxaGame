import { scrubCredentialPatterns } from "@pressmake/protocol";
import { sanitizeLocalPathsForDisplay } from "../markdown.js";
import type { WorkbenchLocale } from "../i18n.js";
import { tr } from "../i18n/runtime-locale.js";
import { revisionDiagnostics, revisionTitle } from "./presentation.js";
import { splitStreamText } from "../creator-craft/stream-chrome.js";
import type { TurnChanges } from "./turn-changes.js";
import type { TurnRestoreConflict, TurnRestorePlan } from "../types.js";

export function describeRestoreConflict(conflict: TurnRestoreConflict, locale?: WorkbenchLocale) {
  const t = (zh: string, en: string) => tr(zh, en, locale);
  const reasons = {
    lineage: t("无法核实完整的中间轮次，只能按版本恢复。", "Only a whole version can be restored. This turn could not be verified."),
    stale: t("版本已变更，请重新查看。", "The version changed. Review it again."),
    busy: t("项目正在修改或同步，请稍后重试。", "The project is being edited or synced. Try again later."),
    snapshot: t("无法核对封存文件。", "The saved files could not be verified."),
    overlap: t("后续版本改动过相同文件，无法单独撤销。", "Later versions changed the same files. This turn cannot be undone separately."),
    dependency: t("文件或素材依赖可能受影响，无法安全恢复。", "Related files or assets may be affected. Restoration is blocked."),
    workspace: t("工作区或草稿有修改，请先处理。", "Resolve workspace or draft changes first."),
    unchanged: t("本轮没有需要还原的文件。", "There are no changes to restore."),
  };
  const revisions = conflict.revisions?.map(rev => "v" + rev) ?? [];
  const paths = conflict.paths.map(p => scrubCredentialPatterns(sanitizeLocalPathsForDisplay(p)));
  return [reasons[conflict.reason], ...revisions, ...paths].join(" · ");
}

export function renderChangeList(list: HTMLElement, changes: TurnChanges, locale: WorkbenchLocale, editing: boolean, plan?: TurnRestorePlan) {
  const { summary, turn, tip, base } = changes;
  const t = (zh: string, en: string) => tr(zh, en, locale);
  const clean = (text: string) => scrubCredentialPatterns(sanitizeLocalPathsForDisplay(text));
  const section = document.createElement("div");
  section.className = "pm-ver-changes";
  const line = (text: string, heading = false) => {
    const el = document.createElement(heading ? "strong" : "div");
    el.textContent = text;
    section.appendChild(el);
  };

  if (plan) {
    line(t("将要修改的文件", "Proposed changes"), true);
    for (const file of plan.files) {
      const action = file.action === "add" ? t("新增", "Add") : file.action === "remove" ? t("移除", "Remove") : t("替换", "Replace");
      line(action + " · " + clean(file.path));
    }
  }
  if (editing && plan?.direction === "redo") {
    line(t(`已撤销的轮次 · v${plan.turnRevision}`, `Previously undone · v${plan.turnRevision}`), true);
  } else if (turn) {
    const versions = turn.revisions.map(rev => "v" + rev.revision).join(" → ");
    const label = editing ? t("本轮已采用", "Adopted this turn") : t("本轮截至所选版本", "Through this version");
    line(label + " · " + versions, true);
    if (!base) line(t("首轮没有可退回的已保存版本。", "There is no saved version before the first turn."));
  } else if (plan) {
    line(t("本轮已采用", "Adopted this turn") + " · v" + plan.turnRevision, true);
  } else {
    line(t("仅显示该版本的修改，无法确认完整轮次。", "Only this version can be compared. Turn history is incomplete."));
  }
  const description = clean(splitStreamText(revisionTitle(tip, locale)).prose).trim();
  if (description && !(editing && plan?.direction === "redo")) line(description);

  const previous = summary.previousRevision;
  const range = plan ? t("将要应用", "Proposed") : (previous ? "v" + previous.revision + " → " : "") + "v" + tip.revision;
  // The selected undo receipt describes the inverse. Redoing it reverses
  // that receipt, whereas redo from the original card applies it forward.
  const reverse = plan && (plan.direction === "undo" || editing);
  const { fileDiff } = summary;
  const [previousConfigValues, configValues] = reverse
    ? [summary.configValues, summary.previousConfigValues] : [summary.previousConfigValues, summary.configValues];
  const [previousAssetSlots, assetSlots] = reverse
    ? [summary.assetSlots, summary.previousAssetSlots] : [summary.previousAssetSlots, summary.assetSlots];
  if (previous && previousConfigValues && configValues) {
    const values = [...new Set([...Object.keys(previousConfigValues), ...Object.keys(configValues)])]
      .filter(key => previousConfigValues[key] !== configValues[key]);
    if (values.length) {
      line(t("参数", "Settings") + " · " + range, true);
      for (const key of values) line(clean(key) + " · " + (previousConfigValues[key] ?? "—") + " → " + (configValues[key] ?? "—"));
    }
  }

  const before = new Map(previousAssetSlots?.map(slot => [slot.slotId, slot]));
  const after = new Map(assetSlots?.map(slot => [slot.slotId, slot]));
  const assets = [...new Set([...before.keys(), ...after.keys()])].filter(key => {
    const a = before.get(key);
    const b = after.get(key);
    return a?.adoptedPath !== b?.adoptedPath || a?.adoptedHash !== b?.adoptedHash;
  });
  if (assets.length && assetSlots && (!previous || previousAssetSlots)) {
    line(t("素材", "Assets") + " · " + range, true);
    for (const key of assets) {
      const a = before.get(key);
      const b = after.get(key);
      const change = !a ? t("新增", "Added") : !b ? t("移除", "Removed") : t("替换", "Replaced");
      line(change + " · " + clean((b ?? a)!.label || key) + " · " + clean((b ?? a)!.adoptedPath));
    }
  }

  if (!plan && fileDiff) {
    line(t(`${fileDiff.filesChanged} 个文件变更`, fileDiff.filesChanged === 1 ? "1 file changed" : `${fileDiff.filesChanged} files changed`) + " · " + range, true);
    for (const file of fileDiff.files) {
      const change = file.status === "added" ? t("新增", "Added") :
        file.status === "deleted" ? t("删除", "Deleted") : t("修改", "Changed");
      line(change + " · " + clean(file.path));
    }
    if (fileDiff.truncatedFiles) line(t("仅列出部分文件。", "Only part of the file list is shown."));
  } else if (!plan) {
    line(t("没有可用的文件对比。", "File comparison unavailable."));
  }
  section.appendChild(revisionDiagnostics(tip, locale));
  list.appendChild(section);
}
