import type { StudioChatMessage, StudioRuntimeSnapshot } from "@pressmake/studio-ui/runtime";
import type { CreateTranslator } from "./i18n.js";

export function checkDetails(m: StudioChatMessage, tr: CreateTranslator) {
  if (!m.revision || !m.meta || m.role !== "assistant") return;
  const { checks, ruleChecks } = m.meta;
  if (!checks?.length && !ruleChecks?.length) return;
  const zh = tr.locale === "zh-CN";
  const profile = {
    desktop_pointer: zh ? "桌面" : "Desktop",
    touch_portrait: zh ? "触屏竖屏" : "Portrait touch",
    touch_landscape: zh ? "触屏横屏" : "Landscape touch",
  };
  const results = {
    passed: zh ? "通过" : "passed",
    failed: zh ? "未通过" : "failed",
    unverifiable: zh ? "未验证" : "unverified",
  };
  const lines: string[] = [];
  for (const check of checks ?? []) {
    const action = check.purpose === "boot" ? (zh ? "启动" : "startup") : (zh ? "操作" : "play");
    let label = results[check.result];
    if (check.purpose === "play" && check.result === "failed") {
      if (check.reason === "NO_INPUT_DELTA") label = zh ? "输入后无变化" : "no change after input";
      if (check.reason === "BLOCKED_INPUT") label = zh ? "输入受阻" : "input blocked";
    }
    lines.push([profile[check.profile], action, label].join(zh ? "" : " "));
  }
  const rules: string[] = [];
  for (const rule of ruleChecks ?? []) {
    const result = {
      matched: zh ? "符合声明指标" : "matched the declared metric",
      mismatch: zh ? "不符合声明指标" : "missed the declared metric",
      unverified: zh ? "未验证" : "unverified",
    }[rule.result];
    const phase = rule.phase === "contrast" ? (zh ? "对照" : "contrast") :
      rule.phase === "primary" ? (zh ? "主路径" : "primary") : "";
    rules.push([profile[rule.profile], phase, result].filter(Boolean).join(zh ? "" : " "));
  }
  const join = zh ? "，" : " · ";
  const replay = rules.length ? (zh ? "私有回放 · " : "Private replay · ") + rules.join(join) : "";
  return [lines.join(join), replay].filter(Boolean).join("\n");
}

// A startup receipt says nothing about game input. A successful input
// replay says nothing about whether the requested rule held.
export function checkFeedback(m: StudioChatMessage, tr: CreateTranslator) {
  if (!m.revision || m.role !== "assistant") return;
  const { checks = [], ruleChecks = [] } = m.meta ?? {};
  if (!checks.length && !ruleChecks.length) return;
  const zh = tr.locale === "zh-CN";
  const devices = (items: readonly { profile: string }[]) => {
    const names = items.map(({ profile }) => profile === "desktop_pointer" ? (zh ? "桌面" : "Desktop")
      : profile === "touch_portrait" ? (zh ? "竖屏触控" : "portrait touch") : (zh ? "横屏触控" : "landscape touch"));
    return names.join(zh ? "和" : " and ");
  };
  const play = checks.filter(item => item.purpose === "play");
  const failed = play.filter(item => item.result === "failed");
  const unknown = play.filter(item => item.result === "unverifiable");
  const boot = checks.filter(item => item.purpose === "boot");
  const mismatch = ruleChecks.filter(item => item.result === "mismatch");
  const untested = ruleChecks.filter(item => item.result === "unverified");
  const lines: string[] = [];
  const startup = boot.length && boot.every(item => item.result === "passed");
  if (boot.some(item => item.result === "failed")) lines.push(zh ? "游戏启动失败" : "The game failed to start");
  else if (boot.length && !startup) lines.push(zh ? "启动尚未验证" : "Startup could not be verified");
  if (failed.length) {
    const noResponse = failed.every(item => item.reason === "NO_INPUT_DELTA");
    const where = devices(failed);
    lines.push(zh
      ? (startup ? "游戏能启动，但" : "") + where + (noResponse ? "后游戏没有响应" : "试玩未通过")
      : (startup ? "The game starts, but " : "") + where + (noResponse ? " input had no effect" : " play failed"));
  }
  if (unknown.length) lines.push(zh ? devices(unknown) + "尚未验证" : devices(unknown) + " play is unverified");
  if (mismatch.length) {
    const where = devices(mismatch);
    const same = mismatch.length === play.length && play.every(item => item.result === "passed" &&
      mismatch.some(rule => rule.profile === item.profile));
    lines.push(zh ? where + (same ? "能操作，但玩法规则检查未通过" : "的玩法规则检查未通过")
      : where + (same ? " controls work, but the gameplay rule failed" : " failed the gameplay rule check"));
  }
  if (untested.length) lines.push(zh ? devices(untested) + "的玩法规则尚未验证" :
    "Gameplay rule unverified on " + devices(untested));
  if (!lines.length) {
    if (play.length && play.length === ruleChecks.length &&
        play.every(item => ruleChecks.some(rule => rule.profile === item.profile))) {
      return "v" + m.revision + " · " + (zh ? devices(ruleChecks) + "的操作和玩法规则检查均通过。"
        : devices(ruleChecks) + " controls and gameplay rules passed.");
    }
    if (play.length) lines.push(zh ? devices(play) + "操作通过" : devices(play) + " play passed");
    else if (startup) lines.push(zh ? "游戏能启动" : "The game starts");
    if (ruleChecks.length) lines.push(zh ? devices(ruleChecks) + "的玩法规则检查通过" :
      "Gameplay rule passed on " + devices(ruleChecks));
  }
  return "v" + m.revision + " · " + lines.join(zh ? "。" : ". ") + (zh ? "。" : ".");
}

export const diagnosticLifetime = 60 * 60 * 1000;
export function currentRepair(s: StudioRuntimeSnapshot, now = Date.now()) {
  if (!s.projectId || !s.draftRevision || s.activeJob || s.workspace?.activeJob ||
      (s.activePreview && s.activePreview.revision !== s.draftRevision)) return;
  const last = s.messages.findLast(m => m.revision === s.draftRevision && m.role === "assistant" &&
    (m.meta?.checks?.length || m.meta?.ruleChecks?.length || m.meta?.error ||
      ["repair.requested", "boot.passed", "task.completed", "task.failed"].includes(m.meta?.key ?? "")));
  const error = last?.meta?.error;
  if (!last || !error?.repairable || !error.diagnosticId ||
      !(Date.parse(last.createdAt) + diagnosticLifetime > now)) return;
  return last;
}
