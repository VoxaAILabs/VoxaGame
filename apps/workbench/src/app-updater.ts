import { APP_VERSION_FALLBACK } from "./app-version.js";
import type { I18nKey, I18nParams, WorkbenchLocale } from "./i18n.js";
import { formatAbsoluteTimestamp, formatBytes } from "./state.js";
import type { AppUpdateState, PressMakeDesktopBridge } from "./types.js";

export const DEFAULT_APP_RELEASES_URL = "https://github.com/VoxaAILabs/VoxaGame/releases/latest";

export interface AppUpdaterDomRefs {
  capsule: HTMLElement;
  capsuleIcon: HTMLElement;
  capsuleText: HTMLElement;
  capsuleHint: HTMLElement;
  capsuleProgress: HTMLElement;
  capsuleProgressFill: HTMLElement;
  capsulePrimaryBtn: HTMLButtonElement;
  capsuleSecondaryBtn: HTMLButtonElement;
  capsuleCloseBtn: HTMLButtonElement;
  versionBadge: HTMLElement;
  statusLine: HTMLElement;
  releaseNote: HTMLElement;
  checkedAtLine: HTMLElement;
  progressWrap: HTMLElement;
  progressFill: HTMLElement;
  btnCheck: HTMLButtonElement;
  btnDownload: HTMLButtonElement;
  btnRestart: HTMLButtonElement;
  btnInstallOnQuit: HTMLButtonElement;
  btnOpenDownloads: HTMLButtonElement;
  autoCheckInput: HTMLInputElement;
  autoCheckSwitch: HTMLElement;
  legacyResultBox?: HTMLElement;
}

export interface AppUpdaterControllerOptions {
  dom: AppUpdaterDomRefs;
  desktop: PressMakeDesktopBridge;
  getLocale: () => WorkbenchLocale;
  t: (key: I18nKey, params?: I18nParams) => string;
  isCreationBusy: () => boolean;
  showToast: (message: string, durationMs?: number) => void;
  copyTextWithToast?: (text: string, label: string) => Promise<void>;
  getFallbackVersion?: () => string;
}

export interface AppUpdaterController {
  hydrate(): Promise<void>;
  getState(): AppUpdateState;
  setStateForTest(next: AppUpdateState, opts?: { creationBusyOverride?: boolean | null }): void;
  render(): void;
  checkForUpdates(): Promise<void>;
  downloadUpdate(): Promise<void>;
  installAndRestart(opts?: { deferUntilQuit?: boolean }): Promise<void>;
  dismissBanner(): Promise<void>;
  setAutoCheckUpdates(enabled: boolean): Promise<void>;
  dispose(): void;
}

const ICON_UPDATE_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M8 2.5v7.5" />' +
  '<path d="M5.2 7.4L8 10.2l2.8-2.8" />' +
  '<path d="M3 12.8h10" />' +
  "</svg>";

const ICON_READY_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<circle cx="8" cy="8" r="5.6" />' +
  '<path d="M5.6 8.2l1.6 1.6 3.2-3.4" />' +
  "</svg>";

export function createInitialAppUpdateState(currentVersion = APP_VERSION_FALLBACK): AppUpdateState {
  return {
    status: "idle",
    currentVersion,
    autoCheckUpdates: true,
    autoUpdateSupported: false,
    disabledReason: "unpackaged",
    dismissedVersion: null,
    installOnQuitArmed: false,
    releaseUrl: DEFAULT_APP_RELEASES_URL,
  };
}

export function shouldShowUpdateCapsule(
  state: AppUpdateState,
  hiddenDownloadingVersion: string | null,
): boolean {
  if (state.status === "available") {
    return Boolean(state.version && state.dismissedVersion !== state.version);
  }
  if (state.status === "downloading") {
    const versionKey = state.version ?? "__downloading__";
    return hiddenDownloadingVersion !== versionKey;
  }
  if (state.status === "downloaded") {
    const versionKey = state.version ?? "__downloaded__";
    return state.dismissedVersion !== versionKey;
  }
  return false;
}

export function createAppUpdaterController(options: AppUpdaterControllerOptions): AppUpdaterController {
  const { dom, desktop, getLocale, t, showToast } = options;

  let state: AppUpdateState = createInitialAppUpdateState(options.getFallbackVersion?.() ?? APP_VERSION_FALLBACK);
  let hiddenDownloadingVersion: string | null = null;
  let creationBusyOverride: boolean | null = null;
  let toggleBusy = false;
  let actionBusy = false;
  let disposed = false;

  const isCreationBusy = (): boolean =>
    creationBusyOverride !== null ? creationBusyOverride : options.isCreationBusy();

  function openReleaseUrl(url?: string): void {
    const target = url && /^https:\/\//i.test(url) ? url : DEFAULT_APP_RELEASES_URL;
    if (typeof desktop.openExternalUrl === "function") {
      void desktop.openExternalUrl({ url: target });
    } else if (options.copyTextWithToast) {
      void options.copyTextWithToast(target, t("updater.openDownloadsBtn"));
    }
  }

  function applyState(next: AppUpdateState): void {
    if (disposed) return;
    if (next.status !== "downloading") {
      hiddenDownloadingVersion = null;
    }
    state = {
      ...next,
      releaseUrl: next.releaseUrl || DEFAULT_APP_RELEASES_URL,
    };
    render();
  }

  function renderCapsule(): void {
    const visible = shouldShowUpdateCapsule(state, hiddenDownloadingVersion);
    dom.capsule.hidden = !visible;
    dom.capsule.dataset.state = state.status;
    if (!visible) {
      dom.capsuleText.textContent = "";
      dom.capsuleHint.textContent = "";
      dom.capsulePrimaryBtn.textContent = "";
      dom.capsuleSecondaryBtn.textContent = "";
      return;
    }

    const busy = isCreationBusy();
    const version = state.version || "";

    if (state.status === "available") {
      dom.capsuleIcon.innerHTML = ICON_UPDATE_SVG;
      dom.capsuleText.textContent = t("updater.availableTitle", { version });
      dom.capsuleHint.hidden = true;
      dom.capsuleHint.textContent = "";
      dom.capsuleProgress.hidden = true;
      dom.capsulePrimaryBtn.hidden = false;
      dom.capsulePrimaryBtn.disabled = actionBusy;
      dom.capsulePrimaryBtn.textContent = t("updater.downloadBtn");
      dom.capsuleSecondaryBtn.hidden = false;
      dom.capsuleSecondaryBtn.disabled = false;
      dom.capsuleSecondaryBtn.textContent = t("updater.laterBtn");
      dom.capsuleCloseBtn.hidden = true;
      return;
    }

    if (state.status === "downloading") {
      const pct = Math.max(0, Math.min(100, Math.round(state.percent ?? 0)));
      dom.capsuleIcon.innerHTML = ICON_UPDATE_SVG;
      dom.capsuleText.textContent = t("updater.downloadingTitle", { percent: pct });
      dom.capsuleHint.hidden = true;
      dom.capsuleHint.textContent = "";
      dom.capsuleProgress.hidden = false;
      dom.capsuleProgressFill.style.width = `${pct}%`;
      dom.capsulePrimaryBtn.hidden = true;
      dom.capsuleSecondaryBtn.hidden = true;
      dom.capsuleCloseBtn.hidden = false;
      dom.capsuleCloseBtn.setAttribute("aria-label", t("updater.hideAria"));
      dom.capsuleCloseBtn.title = t("updater.hideAria");
      return;
    }

    // downloaded
    dom.capsuleIcon.innerHTML = ICON_READY_SVG;
    dom.capsuleText.textContent = t("updater.downloadedTitle", { version });
    dom.capsuleProgress.hidden = true;
    dom.capsuleHint.hidden = !busy;
    dom.capsuleHint.textContent = busy ? t("updater.busyHint") : "";
    dom.capsulePrimaryBtn.hidden = false;
    dom.capsulePrimaryBtn.disabled = busy || actionBusy;
    dom.capsulePrimaryBtn.textContent = t("updater.restartBtn");
    dom.capsulePrimaryBtn.title = busy ? t("updater.busyHint") : t("updater.restartBtn");
    dom.capsuleSecondaryBtn.hidden = false;
    dom.capsuleSecondaryBtn.disabled = false;
    dom.capsuleSecondaryBtn.textContent = t("updater.laterBtn");
    dom.capsuleCloseBtn.hidden = true;
  }

  function renderSettingsCard(): void {
    const locale = getLocale();
    const busy = isCreationBusy();
    const currentVersion = state.currentVersion || options.getFallbackVersion?.() || APP_VERSION_FALLBACK;
    dom.versionBadge.textContent = `v${currentVersion}`;

    dom.autoCheckInput.checked = state.autoCheckUpdates;
    dom.autoCheckInput.disabled = toggleBusy;
    dom.autoCheckSwitch.classList.toggle("is-on", state.autoCheckUpdates);

    dom.statusLine.classList.remove("is-emphasis", "is-error");
    dom.progressWrap.classList.add("hidden");
    dom.releaseNote.classList.add("hidden");
    dom.releaseNote.textContent = "";

    const formattedChecked = state.lastCheckedAt
      ? formatAbsoluteTimestamp(state.lastCheckedAt, locale)
      : "";
    if (formattedChecked && state.status !== "checking") {
      dom.checkedAtLine.textContent = t("updater.lastChecked", { time: formattedChecked });
      dom.checkedAtLine.classList.remove("hidden");
    } else {
      dom.checkedAtLine.textContent = "";
      dom.checkedAtLine.classList.add("hidden");
    }

    // Reset button visibility & keep all button labels synced with active locale
    dom.btnCheck.classList.add("hidden");
    dom.btnCheck.textContent = t("updater.checkBtn");
    dom.btnDownload.classList.add("hidden");
    dom.btnDownload.textContent = t("updater.downloadBtn");
    dom.btnRestart.classList.add("hidden");
    dom.btnRestart.textContent = t("updater.restartBtn");
    dom.btnInstallOnQuit.classList.add("hidden");
    dom.btnInstallOnQuit.textContent = t("updater.installOnQuitBtn");
    dom.btnOpenDownloads.classList.add("hidden");
    dom.btnOpenDownloads.textContent = t("updater.openDownloadsBtn");

    if (dom.legacyResultBox) {
      dom.legacyResultBox.classList.add("hidden");
    }

    switch (state.status) {
      case "checking": {
        dom.statusLine.textContent = t("updater.statusChecking");
        dom.btnCheck.classList.remove("hidden");
        dom.btnCheck.disabled = true;
        dom.btnCheck.textContent = t("updater.checkingBtn");
        break;
      }
      case "up-to-date": {
        dom.statusLine.textContent = t("updater.statusUpToDate");
        dom.statusLine.classList.add("is-emphasis");
        dom.btnCheck.classList.remove("hidden");
        dom.btnCheck.disabled = actionBusy;
        dom.btnCheck.textContent = t("updater.checkBtn");
        break;
      }
      case "available": {
        const version = state.version || "";
        dom.statusLine.textContent = t("updater.statusAvailable", { version });
        dom.statusLine.classList.add("is-emphasis");
        if (state.releaseNotesSummary) {
          dom.releaseNote.textContent = state.releaseNotesSummary;
          dom.releaseNote.classList.remove("hidden");
        }
        dom.btnDownload.classList.remove("hidden");
        dom.btnDownload.disabled = actionBusy;
        dom.btnDownload.textContent = t("updater.downloadBtn");
        dom.btnOpenDownloads.classList.remove("hidden");
        dom.btnOpenDownloads.textContent = t("updater.releaseNotesBtn");
        break;
      }
      case "downloading": {
        const version = state.version || "";
        const pct = Math.max(0, Math.min(100, Math.round(state.percent ?? 0)));
        const hasBytes = Boolean(state.total && state.total > 0);
        dom.statusLine.textContent = hasBytes
          ? t("updater.statusDownloadingWithSize", {
              version,
              percent: pct,
              transferred: formatBytes(state.transferred ?? 0),
              total: formatBytes(state.total ?? 0),
            })
          : t("updater.statusDownloading", { version, percent: pct });
        dom.statusLine.classList.add("is-emphasis");
        dom.progressWrap.classList.remove("hidden");
        dom.progressFill.style.width = `${pct}%`;
        dom.btnDownload.classList.remove("hidden");
        dom.btnDownload.disabled = true;
        dom.btnDownload.textContent = t("updater.downloadingBtn");
        break;
      }
      case "downloaded": {
        const version = state.version || "";
        if (state.installOnQuitArmed) {
          dom.statusLine.textContent = t("updater.statusInstallOnQuit", { version });
        } else if (busy) {
          dom.statusLine.textContent = t("updater.statusDownloadedBusy", { version });
        } else {
          dom.statusLine.textContent = t("updater.statusDownloaded", { version });
        }
        dom.statusLine.classList.add("is-emphasis");
        if (state.releaseNotesSummary) {
          dom.releaseNote.textContent = state.releaseNotesSummary;
          dom.releaseNote.classList.remove("hidden");
        }
        dom.btnRestart.classList.remove("hidden");
        dom.btnRestart.disabled = busy || actionBusy;
        dom.btnRestart.textContent = t("updater.restartBtn");
        dom.btnRestart.title = busy ? t("updater.busyHint") : t("updater.restartBtn");
        if (!state.installOnQuitArmed) {
          dom.btnInstallOnQuit.classList.remove("hidden");
          dom.btnInstallOnQuit.disabled = actionBusy;
          dom.btnInstallOnQuit.textContent = t("updater.installOnQuitBtn");
        }
        break;
      }
      case "error": {
        const friendly =
          locale === "en-US"
            ? state.errorMessageEn || t("studio.error")
            : state.errorMessageZh || t("studio.error");
        dom.statusLine.textContent = friendly;
        dom.statusLine.classList.add("is-error");
        dom.btnCheck.classList.remove("hidden");
        dom.btnCheck.disabled = actionBusy || !state.autoUpdateSupported;
        dom.btnCheck.textContent = t("updater.retryBtn");
        dom.btnOpenDownloads.classList.remove("hidden");
        dom.btnOpenDownloads.textContent = t("updater.openDownloadsBtn");
        break;
      }
      default: {
        // idle
        if (!state.autoUpdateSupported) {
          dom.statusLine.textContent =
            state.disabledReason === "unpackaged"
              ? t("updater.statusUnpackaged")
              : t("updater.statusDisabled");
          dom.btnCheck.classList.remove("hidden");
          dom.btnCheck.disabled = true;
          dom.btnCheck.textContent = t("updater.checkBtn");
          dom.btnOpenDownloads.classList.remove("hidden");
          dom.btnOpenDownloads.textContent = t("updater.openDownloadsBtn");
        } else {
          dom.statusLine.textContent = t("updater.statusIdleSupported");
          dom.btnCheck.classList.remove("hidden");
          dom.btnCheck.disabled = actionBusy;
          dom.btnCheck.textContent = t("updater.checkBtn");
        }
        break;
      }
    }
  }

  function render(): void {
    if (disposed) return;
    renderCapsule();
    renderSettingsCard();
  }

  async function checkForUpdates(): Promise<void> {
    if (actionBusy || typeof desktop.checkForAppUpdates !== "function") return;
    actionBusy = true;
    render();
    try {
      const next = await desktop.checkForAppUpdates({ forceRefresh: true, manual: true });
      if (next && typeof next === "object" && "status" in next) {
        applyState(next as AppUpdateState);
      }
    } finally {
      actionBusy = false;
      render();
    }
  }

  async function downloadUpdate(): Promise<void> {
    if (actionBusy || typeof desktop.downloadAppUpdate !== "function") return;
    actionBusy = true;
    render();
    try {
      const next = await desktop.downloadAppUpdate();
      if (next) applyState(next);
    } finally {
      actionBusy = false;
      render();
    }
  }

  async function installAndRestart(opts?: { deferUntilQuit?: boolean }): Promise<void> {
    if (actionBusy) return;
    if (!opts?.deferUntilQuit && isCreationBusy()) {
      showToast(t("updater.busyToast"), 4200);
      render();
      return;
    }
    if (typeof desktop.installAppUpdate !== "function") return;
    actionBusy = true;
    render();
    try {
      const res = await desktop.installAppUpdate(
        opts?.deferUntilQuit ? { deferUntilQuit: true } : undefined,
      );
      if (res?.state) applyState(res.state);
      if (res?.blockedByActiveCreation) {
        showToast(t("updater.busyToast"), 4200);
      } else if (res?.installOnQuitArmed) {
        showToast(t("updater.installOnQuitToast", { version: state.version || "" }), 3400);
      }
    } finally {
      actionBusy = false;
      render();
    }
  }

  async function dismissBanner(): Promise<void> {
    if (state.status === "downloading") {
      hiddenDownloadingVersion = state.version ?? "__downloading__";
      render();
      return;
    }
    const version = state.version ?? (state.status === "downloaded" ? "__downloaded__" : undefined);
    if (!version) return;
    if (typeof desktop.dismissAppUpdate === "function") {
      try {
        const next = await desktop.dismissAppUpdate({ version });
        if (next) {
          applyState(next);
          return;
        }
      } catch {
        // Fall back to local dismissal
      }
    }
    state = { ...state, dismissedVersion: version };
    render();
  }

  async function setAutoCheckUpdates(enabled: boolean): Promise<void> {
    if (toggleBusy) return;
    const prev = state.autoCheckUpdates;
    toggleBusy = true;
    state = { ...state, autoCheckUpdates: enabled };
    render();
    try {
      if (typeof desktop.setAutoCheckUpdates === "function") {
        const next = await desktop.setAutoCheckUpdates({ enabled });
        if (next) applyState(next);
      }
    } catch {
      state = { ...state, autoCheckUpdates: prev };
    } finally {
      toggleBusy = false;
      render();
    }
  }

  // Bind UI events
  const onCapsulePrimary = () => {
    if (state.status === "available") {
      void downloadUpdate();
    } else if (state.status === "downloaded") {
      void installAndRestart();
    }
  };
  const onCapsuleSecondary = () => {
    void dismissBanner();
  };
  const onCapsuleClose = () => {
    void dismissBanner();
  };
  const onBtnCheck = () => {
    void checkForUpdates();
  };
  const onBtnDownload = () => {
    void downloadUpdate();
  };
  const onBtnRestart = () => {
    void installAndRestart();
  };
  const onBtnInstallOnQuit = () => {
    void installAndRestart({ deferUntilQuit: true });
  };
  const onBtnOpenDownloads = () => {
    openReleaseUrl(state.releaseUrl);
  };
  const onAutoCheckChange = () => {
    void setAutoCheckUpdates(dom.autoCheckInput.checked);
  };

  dom.capsulePrimaryBtn.addEventListener("click", onCapsulePrimary);
  dom.capsuleSecondaryBtn.addEventListener("click", onCapsuleSecondary);
  dom.capsuleCloseBtn.addEventListener("click", onCapsuleClose);
  dom.btnCheck.addEventListener("click", onBtnCheck);
  dom.btnDownload.addEventListener("click", onBtnDownload);
  dom.btnRestart.addEventListener("click", onBtnRestart);
  dom.btnInstallOnQuit.addEventListener("click", onBtnInstallOnQuit);
  dom.btnOpenDownloads.addEventListener("click", onBtnOpenDownloads);
  dom.autoCheckInput.addEventListener("change", onAutoCheckChange);

  const unsubscribePush = desktop.onAppUpdateState?.((next) => {
    applyState(next);
  });

  async function hydrate(): Promise<void> {
    if (typeof desktop.getAppUpdateState === "function") {
      try {
        const initial = await desktop.getAppUpdateState();
        if (initial) {
          applyState(initial);
          return;
        }
      } catch {
        // Keep safe initial state
      }
    }
    const fallbackVer = options.getFallbackVersion?.();
    if (fallbackVer && fallbackVer !== state.currentVersion) {
      state = { ...state, currentVersion: fallbackVer };
    }
    render();
  }

  function setStateForTest(
    next: AppUpdateState,
    opts?: { creationBusyOverride?: boolean | null },
  ): void {
    if (opts && "creationBusyOverride" in opts) {
      creationBusyOverride = opts.creationBusyOverride ?? null;
    }
    applyState(next);
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    unsubscribePush?.();
    dom.capsulePrimaryBtn.removeEventListener("click", onCapsulePrimary);
    dom.capsuleSecondaryBtn.removeEventListener("click", onCapsuleSecondary);
    dom.capsuleCloseBtn.removeEventListener("click", onCapsuleClose);
    dom.btnCheck.removeEventListener("click", onBtnCheck);
    dom.btnDownload.removeEventListener("click", onBtnDownload);
    dom.btnRestart.removeEventListener("click", onBtnRestart);
    dom.btnInstallOnQuit.removeEventListener("click", onBtnInstallOnQuit);
    dom.btnOpenDownloads.removeEventListener("click", onBtnOpenDownloads);
    dom.autoCheckInput.removeEventListener("change", onAutoCheckChange);
  }

  render();

  return {
    hydrate,
    getState: () => ({ ...state }),
    setStateForTest,
    render,
    checkForUpdates,
    downloadUpdate,
    installAndRestart,
    dismissBanner,
    setAutoCheckUpdates,
    dispose,
  };
}
