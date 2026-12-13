import type { App } from "electron";

export function uiLocale(language: string): "zh-CN" | "en-US" {
  return /^zh(?:[-_.@]|$)/i.test(language.trim()) ? "zh-CN" : "en-US";
}

// getLocale() describes Chromium, getSystemLocale() can reflect regional formats.
// Expose only the UI choice for the first preferred language, never the whole list.
export function systemUiLocale(app: Pick<App, "getPreferredSystemLanguages">) {
  try {
    const first = app.getPreferredSystemLanguages?.()?.[0];
    return first?.trim() ? uiLocale(first) : null;
  } catch {
    return null;
  }
}

export function startupMessage(language: string) {
  const lang = uiLocale(language);
  return lang === "en-US" ? {
    lang, waiting: "Starting the local workspace…", failure: "The local workspace could not start.",
    instruction: "Retry to start the workspace again.", retry: "Retry", quit: "Quit",
  } : {
    lang, waiting: "正在启动本地工作台…", failure: "本地工作台启动失败。",
    instruction: "点击重试可重新启动工作台。", retry: "重试", quit: "退出",
  };
}
