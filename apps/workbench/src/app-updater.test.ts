import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_APP_RELEASES_URL,
  createAppUpdaterController,
  shouldShowUpdateCapsule,
  type AppUpdaterDomRefs,
} from "./app-updater.js";
import { createWorkbenchI18n, type WorkbenchLocale } from "./i18n.js";
import type { AppUpdateState, PressMakeDesktopBridge } from "./types.js";

const CJK_RE = /[\u4e00-\u9fff]/;

class FakeClassList {
  private readonly set = new Set<string>();
  add(...names: string[]): void {
    for (const n of names) if (n) this.set.add(n);
  }
  remove(...names: string[]): void {
    for (const n of names) this.set.delete(n);
  }
  toggle(name: string, force?: boolean): boolean {
    const next = force !== undefined ? force : !this.set.has(name);
    if (next) this.set.add(name);
    else this.set.delete(name);
    return next;
  }
  contains(name: string): boolean {
    return this.set.has(name);
  }
}

class FakeEl {
  hidden = false;
  disabled = false;
  checked = true;
  textContent: string | null = "";
  innerHTML = "";
  title = "";
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string | undefined> = {};
  readonly classList = new FakeClassList();
  readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Set<() => void>>();

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  addEventListener(type: string, fn: () => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  click(): void {
    if (this.disabled) return;
    for (const fn of this.listeners.get("click") ?? []) fn();
  }
  triggerChange(): void {
    for (const fn of this.listeners.get("change") ?? []) fn();
  }
}

function makeDom(): Record<keyof AppUpdaterDomRefs, FakeEl> {
  return {
    capsule: new FakeEl(),
    capsuleIcon: new FakeEl(),
    capsuleText: new FakeEl(),
    capsuleHint: new FakeEl(),
    capsuleProgress: new FakeEl(),
    capsuleProgressFill: new FakeEl(),
    capsulePrimaryBtn: new FakeEl(),
    capsuleSecondaryBtn: new FakeEl(),
    capsuleCloseBtn: new FakeEl(),
    versionBadge: new FakeEl(),
    statusLine: new FakeEl(),
    releaseNote: new FakeEl(),
    checkedAtLine: new FakeEl(),
    progressWrap: new FakeEl(),
    progressFill: new FakeEl(),
    btnCheck: new FakeEl(),
    btnDownload: new FakeEl(),
    btnRestart: new FakeEl(),
    btnInstallOnQuit: new FakeEl(),
    btnOpenDownloads: new FakeEl(),
    autoCheckInput: new FakeEl(),
    autoCheckSwitch: new FakeEl(),
    legacyResultBox: new FakeEl(),
  };
}

describe("Workbench AppUpdater UI controller", () => {
  it("shows floating capsule strictly for available, downloading, and downloaded states", () => {
    const base: AppUpdateState = {
      status: "idle",
      currentVersion: "0.1.0",
      autoCheckUpdates: true,
      autoUpdateSupported: true,
      releaseUrl: DEFAULT_APP_RELEASES_URL,
      dismissedVersion: null,
    };

    expect(shouldShowUpdateCapsule({ ...base, status: "idle" }, null)).toBe(false);
    expect(shouldShowUpdateCapsule({ ...base, status: "checking" }, null)).toBe(false);
    expect(shouldShowUpdateCapsule({ ...base, status: "up-to-date" }, null)).toBe(false);
    expect(shouldShowUpdateCapsule({ ...base, status: "error", errorCode: "offline" }, null)).toBe(false);

    expect(shouldShowUpdateCapsule({ ...base, status: "available", version: "0.2.0" }, null)).toBe(true);
    expect(
      shouldShowUpdateCapsule({ ...base, status: "available", version: "0.2.0", dismissedVersion: "0.2.0" }, null),
    ).toBe(false);
    expect(shouldShowUpdateCapsule({ ...base, status: "downloading", version: "0.2.0", percent: 48 }, null)).toBe(
      true,
    );
    expect(shouldShowUpdateCapsule({ ...base, status: "downloading", version: "0.2.0", percent: 48 }, "0.2.0")).toBe(
      false,
    );
    expect(shouldShowUpdateCapsule({ ...base, status: "downloaded", version: "0.2.0" }, null)).toBe(true);
  });

  it("drives available -> click Download -> downloading -> downloaded -> creation-busy gate & Install on Quit", async () => {
    const dom = makeDom();
    const pushListeners: Array<(state: AppUpdateState) => void> = [];
    const emitPush = (s: AppUpdateState) => {
      for (const fn of pushListeners) fn(s);
    };
    let creationBusy = false;
    let locale: WorkbenchLocale = "zh-CN";
    const i18n = createWorkbenchI18n({ storage: null, navigatorLanguage: "zh-CN" });

    const initial: AppUpdateState = {
      status: "idle",
      currentVersion: "0.1.0",
      autoCheckUpdates: true,
      autoUpdateSupported: true,
      releaseUrl: DEFAULT_APP_RELEASES_URL,
      dismissedVersion: null,
    };

    const downloadAppUpdate = vi.fn(async (): Promise<AppUpdateState> => ({
      ...initial,
      status: "downloading",
      version: "0.2.0",
      percent: 48,
      transferred: 24 * 1024 * 1024,
      total: 50 * 1024 * 1024,
    }));
    const installAppUpdate = vi.fn(async (req?: { deferUntilQuit?: boolean }) => ({
      ok: true,
      installOnQuitArmed: Boolean(req?.deferUntilQuit),
      state: {
        ...initial,
        status: "downloaded" as const,
        version: "0.2.0",
        installOnQuitArmed: Boolean(req?.deferUntilQuit),
      },
    }));
    const dismissAppUpdate = vi.fn(async (req?: { version?: string }): Promise<AppUpdateState> => ({
      ...initial,
      status: "available",
      version: "0.2.0",
      dismissedVersion: req?.version ?? "0.2.0",
    }));
    const setAutoCheckUpdates = vi.fn(async ({ enabled }: { enabled: boolean }): Promise<AppUpdateState> => ({
      ...initial,
      autoCheckUpdates: enabled,
    }));
    const openExternalUrl = vi.fn(async () => ({ ok: true as const }));
    const showToast = vi.fn();

    const desktop = {
      getAppUpdateState: vi.fn(async () => initial),
      checkForAppUpdates: vi.fn(async () => ({
        ...initial,
        status: "available" as const,
        version: "0.2.0",
        releaseNotesSummary: "Improved performance & stability",
      })),
      downloadAppUpdate,
      installAppUpdate,
      dismissAppUpdate,
      setAutoCheckUpdates,
      openExternalUrl,
      onAppUpdateState: (cb: (s: AppUpdateState) => void) => {
        pushListeners.push(cb);
        return () => {
          const idx = pushListeners.indexOf(cb);
          if (idx >= 0) pushListeners.splice(idx, 1);
        };
      },
    } as unknown as PressMakeDesktopBridge;

    const controller = createAppUpdaterController({
      dom: dom as unknown as AppUpdaterDomRefs,
      desktop,
      getLocale: () => locale,
      t: (key, params) => i18n.t(key, params),
      isCreationBusy: () => creationBusy,
      showToast,
    });

    await controller.hydrate();
    expect(dom.capsule.hidden).toBe(true);
    expect(dom.versionBadge.textContent).toBe("v0.1.0");

    // Push available update -> capsule appears with Download & Later, zero auto-download
    emitPush({
      ...initial,
      status: "available",
      version: "0.2.0",
      releaseNotesSummary: "Faster 3D preview & auto updates",
      releaseUrl: "https://github.com/VoxaAILabs/VoxaGame/releases/tag/v0.2.0",
    });
    expect(dom.capsule.hidden).toBe(false);
    expect(dom.capsuleText.textContent).toBe("新版本 v0.2.0 可用");
    expect(dom.capsulePrimaryBtn.textContent).toBe("下载更新");
    expect(dom.capsuleSecondaryBtn.textContent).toBe("稍后");
    expect(downloadAppUpdate).not.toHaveBeenCalled();

    // User clicks Download -> triggers downloadAppUpdate
    dom.capsulePrimaryBtn.click();
    await vi.waitFor(() => expect(downloadAppUpdate).toHaveBeenCalledTimes(1));
    expect(dom.capsuleText.textContent).toBe("正在下载更新 48%");
    expect(dom.capsuleProgress.hidden).toBe(false);
    expect(dom.capsuleProgressFill.style.width).toBe("48%");

    // Downloaded while creation is active -> Restart button disabled with busy hint
    creationBusy = true;
    emitPush({
      ...initial,
      status: "downloaded",
      version: "0.2.0",
    });
    expect(dom.capsule.hidden).toBe(false);
    expect(dom.capsuleText.textContent).toBe("新版本 v0.2.0 已就绪");
    expect(dom.capsuleHint.hidden).toBe(false);
    expect(dom.capsuleHint.textContent).toBe("创作完成后可重启更新");
    expect(dom.capsulePrimaryBtn.disabled).toBe(true);
    expect(dom.btnRestart.disabled).toBe(true);
    expect(dom.btnInstallOnQuit.classList.contains("hidden")).toBe(false);

    // User clicks Install on Quit from Settings
    dom.btnInstallOnQuit.click();
    await vi.waitFor(() => expect(installAppUpdate).toHaveBeenCalledWith({ deferUntilQuit: true }));
    expect(showToast).toHaveBeenCalled();

    // Creation finishes -> Restart button re-enabled
    creationBusy = false;
    controller.render();
    expect(dom.capsulePrimaryBtn.disabled).toBe(false);
    expect(dom.btnRestart.disabled).toBe(false);

    // Toggle auto-check preference
    dom.autoCheckInput.checked = false;
    dom.autoCheckInput.triggerChange();
    await vi.waitFor(() => expect(setAutoCheckUpdates).toHaveBeenCalledWith({ enabled: false }));
    expect(dom.autoCheckSwitch.classList.contains("is-on")).toBe(false);

    // Error state shows friendly copy + Open Downloads button
    emitPush({
      ...initial,
      status: "error",
      errorCode: "read_only_volume",
      errorMessageZh: "当前应用运行在只读磁盘中，请前往发布页手动下载。",
      errorMessageEn: "VoxaGame is running from a read-only volume. Download manually from releases.",
      releaseUrl: DEFAULT_APP_RELEASES_URL,
    });
    expect(dom.capsule.hidden).toBe(true);
    expect(dom.btnOpenDownloads.classList.contains("hidden")).toBe(false);
    dom.btnOpenDownloads.click();
    expect(openExternalUrl).toHaveBeenCalledWith({ url: DEFAULT_APP_RELEASES_URL });

    // Switch to en-US and verify 0 CJK leakage across every rendered state
    locale = "en-US";
    i18n.setLocale("en-US");
    const enStates: AppUpdateState[] = [
      { ...initial, status: "idle" },
      { ...initial, status: "idle", autoUpdateSupported: false, disabledReason: "unpackaged" },
      { ...initial, status: "checking" },
      { ...initial, status: "up-to-date", lastCheckedAt: "2026-12-15T12:00:00.000Z" },
      { ...initial, status: "available", version: "0.2.0", releaseNotesSummary: "Performance polish" },
      { ...initial, status: "downloading", version: "0.2.0", percent: 64, transferred: 32_000_000, total: 50_000_000 },
      { ...initial, status: "downloaded", version: "0.2.0" },
      {
        ...initial,
        status: "error",
        errorCode: "offline",
        errorMessageZh: "网络不可用",
        errorMessageEn: "Unable to reach the update server.",
      },
    ];
    for (const s of enStates) {
      creationBusy = s.status === "downloaded";
      controller.setStateForTest(s);
      const renderedStrings = [
        dom.capsuleText.textContent,
        dom.capsuleHint.textContent,
        dom.capsulePrimaryBtn.textContent,
        dom.capsuleSecondaryBtn.textContent,
        dom.statusLine.textContent,
        dom.releaseNote.textContent,
        dom.checkedAtLine.textContent,
        dom.btnCheck.textContent,
        dom.btnDownload.textContent,
        dom.btnRestart.textContent,
        dom.btnInstallOnQuit.textContent,
        dom.btnOpenDownloads.textContent,
      ].filter((v): v is string => Boolean(v && v.trim()));
      for (const text of renderedStrings) {
        expect(CJK_RE.test(text), `CJK leaked in en-US (${s.status}): "${text}"`).toBe(false);
      }
    }

    controller.dispose();
  });
});
