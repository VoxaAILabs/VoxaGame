export type StudioLocale = "en-US" | "zh-CN";

export const CREATE_EN_MESSAGES = {
  "app.name": "Voxa Studio",
  "app.unavailable": "Create is unavailable",
  "nav.playFeed": "Play Feed",
  "nav.publish": "Publish",
  "nav.share": "Share",
  "nav.published": "Published",
  "nav.localeSwitch": "Switch language",
  "title.placeholder": "Untitled Game",
  "title.editHint": "Click to rename",
  "revision.original": "Original v{rev}",
  "revision.draft": "Draft v{rev}",
  "revision.best": "Best v{rev}",
  "revision.preview": "Preview {build}",
  "revision.published": "Published {release}",
  "revision.unborn": "New workspace",
  "entry.headline": "Describe a game in one sentence",
  "entry.subhead": "Start immediately from a blank canvas, an official template, or an authorized remix.",
  "entry.engine2d": "2D Phaser",
  "entry.engine3d": "3D Three",
  "entry.startButton": "Create",
  "entry.templatesHeading": "Official Templates",
  "entry.useTemplate": "Start from template",
  "remix.bannerTitle": "Remix Source",
  "remix.attribution": "From {title} by {author}",
  "remix.attributionAnonymous": "From {title}",
  "remix.readOnlyHint": "Viewing source metadata only. Nothing is forked or billed until you start.",
  "remix.startCopy": "Start Remix Copy",
  "remix.startingCopy": "Creating your editable copy...",
  "remix.forkedReady": "Playable copy ready. Edit freely from your first message or try this starter.",
  "remix.unavailable": "This release does not allow editable remixing.",
  "remix.tryStarter": "Use starter prompt",
  "composer.placeholder": "Describe any rule, visual, level, or code change...",
  "composer.send": "Send",
  "composer.sending": "Building...",
  "model.selectorLabel": "Model",
  "model.pinned": "Pinned",
  "model.auto": "Auto",
  "model.effortLabel": "Effort",
  "model.unavailableTitle": "Selected model unavailable",
  "progress.running": "Creating your game",
  "progress.queued": "Waiting to start",
  "progress.building": "Building your game",
  "progress.testing": "Testing your game",
  "progress.media": "Creating game assets",
  "progress.decision": "Waiting for your answer",
  "progress.reconciliation": "Paused while we verify model usage",
  "progress.waiting": "Creation paused",
  "progress.failed": "Creation stopped",
  "progress.cancelled": "Creation cancelled",
  "progress.succeeded": "Game ready",
  "progress.reconnecting": "Reconnecting stream...",
  "progress.cancel": "Stop",
  "progress.usageLabel": "Usage",
  "logs.toggleShow": "Technical details ({count})",
  "logs.toggleHide": "Hide technical details",
  "logs.empty": "No technical events recorded yet.",
  "stage.emptyTitle": "Interactive Stage",
  "stage.emptySubhead": "Your private live preview mounts here on an isolated preview origin.",
  "stage.playingLabel": "Playing",
  "stage.pausedLabel": "Paused",
  "stage.pausePlay": "Pause",
  "stage.resumePlay": "Play",
  "stage.pendingReady": "Candidate v{rev} is ready",
  "stage.pendingSubhead": "Current run stays uninterrupted until you switch.",
  "stage.switchNow": "Switch to v{rev}",
  "stage.compareNow": "Compare",
  "stage.diagnosticsPausedInput": "Diagnostics paused while playing",
  "stage.diagnosticsPausedHidden": "Diagnostics paused in background",
  "compare.title": "Before & After Replay",
  "compare.meta": "Seed {seed} · Action {action} · {width}x{height}",
  "compare.baseline": "Best v{rev}",
  "compare.candidate": "Candidate v{rev}",
  "compare.keepCandidate": "Keep v{rev}",
  "compare.keepBest": "Keep Best v{rev}",
  "compare.close": "Close",
  "compare.verdict.improved": "Verified improvement",
  "compare.verdict.regressed": "Regression detected — keep best recommended",
  "compare.verdict.tied": "Matched best version",
  "compare.verdict.inconclusive": "Not directly comparable — keep best recommended",
  "compare.verdict.missing_evidence": "Incomplete evidence — keep best recommended",
  "publish.title": "Publish & Share",
  "publish.description": "Publish your verified best version to share a stable play link or enter the Play Feed.",
  "publish.action": "Publish Best v{rev}",
  "publish.shareLink": "Share link",
  "publish.openFeed": "Enter Play Feed",
  "publish.noRevision": "Build a playable version before publishing.",
} as const;

export type CreateMessageKey = keyof typeof CREATE_EN_MESSAGES;
export type CreateMessageBundle = Partial<Record<CreateMessageKey, string>>;

const customBundles: Record<StudioLocale, CreateMessageBundle> = {
  "en-US": {},
  "zh-CN": {},
};

export function normalizeStudioLocale(raw?: string | null): StudioLocale {
  if (typeof raw === "string" && /^zh\b/i.test(raw.trim())) {
    return "zh-CN";
  }
  return "en-US";
}

export function resolveCreateLocale(opts?: {
  readonly explicitLocale?: string | null;
  readonly url?: URL;
  readonly documentLang?: string | null;
  readonly navigatorLanguage?: string | null;
}): StudioLocale {
  const fromParam = opts?.url?.searchParams.get("lang");
  if (fromParam) return normalizeStudioLocale(fromParam);
  if (opts?.explicitLocale) return normalizeStudioLocale(opts.explicitLocale);
  if (opts?.documentLang) return normalizeStudioLocale(opts.documentLang);
  if (opts?.navigatorLanguage) return normalizeStudioLocale(opts.navigatorLanguage);
  return "en-US";
}

/**
 * Registers runtime translation overrides for bilingual zh-CN / en-US deployments
 * without requiring hardcoded non-English strings inside repository source files.
 */
export function registerCreateLocaleMessages(locale: StudioLocale, bundle: CreateMessageBundle): void {
  customBundles[locale] = { ...customBundles[locale], ...bundle };
}

export function clearRegisteredCreateLocaleMessages(locale?: StudioLocale): void {
  if (locale) {
    customBundles[locale] = {};
    return;
  }
  customBundles["en-US"] = {};
  customBundles["zh-CN"] = {};
}

export interface CreateTranslator {
  readonly locale: StudioLocale;
  t(key: CreateMessageKey, params?: Readonly<Record<string, string | number>>): string;
  formatNumber(value: number): string;
}

export function createCreateTranslator(
  locale: StudioLocale,
  overrides?: Readonly<Partial<Record<StudioLocale, CreateMessageBundle>>>,
): CreateTranslator {
  const numberFormatter = new Intl.NumberFormat(locale);
  return {
    locale,
    t(key, params) {
      const template =
        overrides?.[locale]?.[key] ??
        customBundles[locale][key] ??
        CREATE_EN_MESSAGES[key];
      if (!params) return template;
      return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) => {
        if (!Object.prototype.hasOwnProperty.call(params, name)) return match;
        return String(params[name]);
      });
    },
    formatNumber(value) {
      return numberFormatter.format(value);
    },
  };
}

/**
 * IME composition safety guard for CJK and bilingual composer input.
 */
export function shouldSubmitCreateComposerKeydown(ev: {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly imeComposing?: boolean;
}): boolean {
  if (ev.key !== "Enter" || ev.shiftKey) return false;
  if (ev.isComposing || ev.imeComposing || ev.keyCode === 229) return false;
  return true;
}
