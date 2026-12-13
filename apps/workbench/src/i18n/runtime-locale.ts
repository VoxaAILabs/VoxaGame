import {
  I18N_DICTIONARIES,
  type I18nKey,
  type I18nParams,
  type WorkbenchLocale,
} from "../i18n.js";

let activeLocaleOverride: WorkbenchLocale | null = null;

export function setActiveWorkbenchLocale(locale: WorkbenchLocale | null): void {
  activeLocaleOverride = locale;
}

export function getActiveWorkbenchLocale(explicitLocale?: string | null): WorkbenchLocale {
  if (explicitLocale) {
    return /^en/i.test(explicitLocale) ? "en-US" : "zh-CN";
  }
  if (activeLocaleOverride) {
    return activeLocaleOverride;
  }
  if (typeof document !== "undefined" && document.documentElement?.lang) {
    return /^en/i.test(document.documentElement.lang) ? "en-US" : "zh-CN";
  }
  return "zh-CN";
}

export function isEnLocale(explicitLocale?: string | null): boolean {
  return getActiveWorkbenchLocale(explicitLocale) === "en-US";
}

export function tr(zh: string, en: string, explicitLocale?: string | null): string {
  return isEnLocale(explicitLocale) ? en : zh;
}

export function tt(
  key: I18nKey,
  params?: I18nParams,
  explicitLocale?: string | null,
): string {
  const locale = getActiveWorkbenchLocale(explicitLocale);
  const dict = I18N_DICTIONARIES[locale] ?? I18N_DICTIONARIES["zh-CN"];
  const template = dict[key] ?? I18N_DICTIONARIES["zh-CN"][key];
  if (!params) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) return match;
    return String(params[name]);
  });
}
