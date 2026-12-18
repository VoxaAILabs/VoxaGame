import { scrubCredentialPatterns } from "@pressmake/protocol";
import { sanitizeLocalPathsForDisplay } from "../markdown.js";
import type { WorkbenchLocale } from "../i18n.js";
import { tr } from "../i18n/runtime-locale.js";
import { splitStreamText } from "../creator-craft/stream-chrome.js";
import type { TurnChanges } from "./turn-changes.js";

export function renderChangeList(list: HTMLElement, changes: TurnChanges, locale: WorkbenchLocale, editing: boolean) {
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

  if (turn) {
    const versions = turn.revisions.map(rev => "v" + rev.revision).join(" → ");
    const label = editing ? t("本轮已采用", "Adopted this turn") : t("本轮截至所选版本", "Through this version");
    line(label + " · " + versions, true);
    if (!base) line(t("首轮没有可退回的已保存版本。", "There is no saved version before the first turn."));
  } else {
    line(t("仅显示该版本的修改，无法确认完整轮次。", "Only this version can be compared. Turn history is incomplete."));
  }
  const description = clean(splitStreamText(tip.summary).prose).trim();
  if (description) line(description);

  const previous = summary.previousRevision;
  const range = (previous ? "v" + previous.revision + " → " : "") + "v" + tip.revision;
  const { assetSlots, previousAssetSlots, configValues, previousConfigValues, fileDiff } = summary;
  if (previous && previousConfigValues) {
    const values = [...new Set([...Object.keys(previousConfigValues), ...Object.keys(configValues)])]
      .filter(key => previousConfigValues[key] !== configValues[key]);
    if (values.length) {
      line(t("参数", "Settings") + " · " + range, true);
      for (const key of values) line(clean(key) + " · " + (previousConfigValues[key] ?? "—") + " → " + (configValues[key] ?? "—"));
    }
  }

  const before = new Map(previousAssetSlots?.map(slot => [slot.slotId, slot]));
  const after = new Map(assetSlots.map(slot => [slot.slotId, slot]));
  const assets = [...new Set([...before.keys(), ...after.keys()])].filter(key => {
    const a = before.get(key);
    const b = after.get(key);
    return a?.adoptedPath !== b?.adoptedPath || a?.adoptedHash !== b?.adoptedHash;
  });
  if (assets.length && (!previous || previousAssetSlots)) {
    line(t("素材", "Assets") + " · " + range, true);
    for (const key of assets) {
      const a = before.get(key);
      const b = after.get(key);
      const change = !a ? t("新增", "Added") : !b ? t("移除", "Removed") : t("替换", "Replaced");
      line(change + " · " + clean((b ?? a)!.label || key) + " · " + clean((b ?? a)!.adoptedPath));
    }
  }

  if (fileDiff) {
    line(t(`${fileDiff.filesChanged} 个文件变更`, fileDiff.filesChanged === 1 ? "1 file changed" : `${fileDiff.filesChanged} files changed`) + " · " + range, true);
    for (const file of fileDiff.files) {
      const change = file.status === "added" ? t("新增", "Added") :
        file.status === "deleted" ? t("删除", "Deleted") : t("修改", "Changed");
      line(change + " · " + clean(file.path));
    }
    if (fileDiff.truncatedFiles) line(t("仅列出部分文件。", "Only part of the file list is shown."));
  } else {
    line(t("没有可用的文件对比。", "File comparison unavailable."));
  }
  list.appendChild(section);
}
