import { I18N_DICTIONARIES, type I18nKey } from "./i18n.js";
import { getActiveWorkbenchLocale } from "./i18n/runtime-locale.js";

export const VOXA3D_DESKTOP_PROMO_URL =
  "https://voxa3d.ai/?utm_source=voxagame&utm_medium=desktop_app";

export type Voxa3dPromoI18nKey = Extract<I18nKey, `voxa3dPromo.${string}`>;

export interface ExternalUrlOpenerLike {
  openExternalUrl?: (req: { url: string }) => Promise<{ ok: true }>;
}

export function getVoxa3dPromoText(key: Voxa3dPromoI18nKey): string {
  const locale = getActiveWorkbenchLocale();
  return I18N_DICTIONARIES[locale][key] ?? I18N_DICTIONARIES["zh-CN"][key];
}

export function isSafeVoxa3dExternalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      (parsed.hostname === "voxa3d.ai" || parsed.hostname.endsWith(".voxa3d.ai"))
    );
  } catch {
    return false;
  }
}

export function openVoxa3dExternal(
  desktop: ExternalUrlOpenerLike | null | undefined,
  url: string = VOXA3D_DESKTOP_PROMO_URL,
): boolean {
  if (!isSafeVoxa3dExternalUrl(url)) return false;
  if (typeof desktop?.openExternalUrl === "function") {
    void desktop.openExternalUrl({ url }).catch(() => {});
    return true;
  }
  if (typeof window !== "undefined" && typeof window.open === "function") {
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  }
  return false;
}
