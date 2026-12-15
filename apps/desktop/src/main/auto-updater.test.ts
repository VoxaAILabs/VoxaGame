import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_APP_RELEASES_URL, type AppUpdateState } from "../shared/ipc-contract.js";
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_STARTUP_CHECK_DELAY_MS,
  DesktopAutoUpdater,
  DISABLE_AUTO_UPDATE_ENV,
  UPDATER_SETTINGS_FILENAME,
  mapAutoUpdaterError,
  resolveAutoUpdaterGate,
  summarizeReleaseNotes,
  type AutoUpdaterAdapter,
  type AutoUpdaterInfoLike,
  type AutoUpdaterProgressLike,
} from "./auto-updater.js";

class FakeAutoUpdaterAdapter extends EventEmitter implements AutoUpdaterAdapter {
  autoDownload = true; // intentionally starts true to prove DesktopAutoUpdater forces it to false
  autoInstallOnAppQuit = true;
  allowPrerelease = true;
  allowDowngrade = true;
  logger: AutoUpdaterAdapter["logger"] = null;

  readonly checkForUpdates = vi.fn<() => Promise<unknown>>();
  readonly downloadUpdate = vi.fn<() => Promise<unknown>>();
  readonly quitAndInstall = vi.fn<(isSilent?: boolean, isForceRunAfter?: boolean) => void>();

  emitChecking(): void {
    this.emit("checking-for-update");
  }
  emitAvailable(info: AutoUpdaterInfoLike): void {
    this.emit("update-available", info);
  }
  emitNotAvailable(info: AutoUpdaterInfoLike = { version: "0.1.0" }): void {
    this.emit("update-not-available", info);
  }
  emitProgress(progress: AutoUpdaterProgressLike): void {
    this.emit("download-progress", progress);
  }
  emitDownloaded(info: AutoUpdaterInfoLike): void {
    this.emit("update-downloaded", info);
  }
  emitError(error: Error): void {
    this.emit("error", error);
  }
}

const CJK_RE = /[\u4e00-\u9fff]/;

describe("DesktopAutoUpdater", () => {
  const tempDirs: string[] = [];

  async function makeSettingsPath(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "voxa-updater-test-"));
    tempDirs.push(dir);
    return path.join(dir, UPDATER_SETTINGS_FILENAME);
  }

  afterEach(async () => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces autoDownload=false and autoInstallOnAppQuit=false and never downloads before explicit user confirmation", async () => {
    const settingsFilePath = await makeSettingsPath();
    const fake = new FakeAutoUpdaterAdapter();
    fake.checkForUpdates.mockImplementation(async () => {
      fake.emitChecking();
      fake.emitAvailable({
        version: "0.2.0",
        releaseDate: "2026-12-15T10:00:00.000Z",
        releaseNotes: "<h3>What's New</h3><ul><li>Faster 3D preview</li><li>Auto updates</li></ul>",
      });
    });

    const states: AppUpdateState[] = [];
    const controller = new DesktopAutoUpdater({
      currentVersion: "0.1.0",
      isPackaged: true,
      settingsFilePath,
      env: {},
      loadUpdater: async () => fake,
    });
    controller.subscribe((s) => states.push(s));

    const res = await controller.checkForUpdates({ manual: true });

    expect(fake.autoDownload).toBe(false);
    expect(fake.autoInstallOnAppQuit).toBe(false);
    expect(fake.allowPrerelease).toBe(false);
    expect(fake.allowDowngrade).toBe(false);
    expect(fake.downloadUpdate).not.toHaveBeenCalled();
    expect(fake.quitAndInstall).not.toHaveBeenCalled();

    expect(res.status).toBe("available");
    expect(res.version).toBe("0.2.0");
    expect(res.releaseDate).toBe("2026-12-15T10:00:00.000Z");
    expect(res.releaseNotesSummary).toBe("What's New · Faster 3D preview · Auto updates");
    expect(res.releaseUrl).toBe("https://github.com/VoxaAILabs/VoxaGame/releases/tag/v0.2.0");
    expect(states.map((s) => s.status)).toEqual(["checking", "available"]);

    controller.dispose();
  });

  it("runs full user-driven lifecycle: check -> available -> download -> downloading -> downloaded -> installAndRestart", async () => {
    const settingsFilePath = await makeSettingsPath();
    const fake = new FakeAutoUpdaterAdapter();
    const prepareSpy = vi.fn(async () => {});
    let clockMs = 1_765_800_000_000;

    fake.checkForUpdates.mockImplementation(async () => {
      fake.emitChecking();
      fake.emitAvailable({ version: "0.2.0", releaseDate: "2026-12-15T10:00:00.000Z" });
    });
    fake.downloadUpdate.mockImplementation(async () => {
      clockMs += 200;
      fake.emitProgress({ percent: 48.2, transferred: 24_000_000, total: 50_000_000, bytesPerSecond: 4_000_000 });
      clockMs += 200;
      fake.emitProgress({ percent: 100, transferred: 50_000_000, total: 50_000_000, bytesPerSecond: 5_000_000 });
      fake.emitDownloaded({ version: "0.2.0" });
    });

    const pushed: AppUpdateState[] = [];
    const controller = new DesktopAutoUpdater({
      currentVersion: "0.1.0",
      isPackaged: true,
      settingsFilePath,
      env: {},
      isCreationBusy: () => false,
      prepareForQuitAndInstall: prepareSpy,
      loadUpdater: async () => fake,
      now: () => clockMs,
    });
    controller.subscribe((s) => pushed.push(s));

    await controller.checkForUpdates({ manual: true });
    expect(controller.getState().status).toBe("available");
    expect(fake.downloadUpdate).not.toHaveBeenCalled();

    const downloaded = await controller.downloadUpdate();
    expect(fake.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(downloaded.status).toBe("downloaded");
    expect(downloaded.version).toBe("0.2.0");
    expect(fake.autoInstallOnAppQuit).toBe(false);
    expect(fake.quitAndInstall).not.toHaveBeenCalled();

    const downloadingEvents = pushed.filter((s) => s.status === "downloading");
    expect(downloadingEvents.some((s) => s.percent === 48 && s.transferred === 24_000_000 && s.total === 50_000_000)).toBe(true);

    const installRes = await controller.installAndRestart();
    expect(installRes.ok).toBe(true);
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(fake.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(fake.quitAndInstall).toHaveBeenCalledWith(false, true);

    controller.dispose();
  });

  it("blocks quitAndInstall while creation is active and supports arming install-on-quit", async () => {
    const settingsFilePath = await makeSettingsPath();
    const fake = new FakeAutoUpdaterAdapter();
    let creationBusy = true;

    fake.checkForUpdates.mockImplementation(async () => {
      fake.emitAvailable({ version: "0.2.0" });
    });
    fake.downloadUpdate.mockImplementation(async () => {
      fake.emitDownloaded({ version: "0.2.0" });
    });

    const controller = new DesktopAutoUpdater({
      currentVersion: "0.1.0",
      isPackaged: true,
      settingsFilePath,
      env: {},
      isCreationBusy: () => creationBusy,
      loadUpdater: async () => fake,
    });

    await controller.checkForUpdates({ manual: true });
    await controller.downloadUpdate();

    // Active creation hard-blocks immediate restart
    const blocked = await controller.installAndRestart();
    expect(blocked.ok).toBe(false);
    expect(blocked.blockedByActiveCreation).toBe(true);
    expect(blocked.reason).toBe("active_creation");
    expect(fake.quitAndInstall).not.toHaveBeenCalled();
    expect(fake.autoInstallOnAppQuit).toBe(false);

    // User can opt into installing on normal quit without killing active creation
    const deferred = await controller.installAndRestart({ deferUntilQuit: true });
    expect(deferred.ok).toBe(true);
    expect(deferred.installOnQuitArmed).toBe(true);
    expect(deferred.state.installOnQuitArmed).toBe(true);
    expect(fake.autoInstallOnAppQuit).toBe(true);
    expect(fake.quitAndInstall).not.toHaveBeenCalled();

    // Once creation finishes, immediate restart is permitted
    creationBusy = false;
    const allowed = await controller.installAndRestart();
    expect(allowed.ok).toBe(true);
    expect(fake.quitAndInstall).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it("maps offline, read-only volume/App Translocation, 404, rate-limit, and checksum errors to friendly bilingual copy with zero stack leaks", async () => {
    const cases: Array<{ raw: Error; expectedCode: string }> = [
      {
        raw: new Error("net::ERR_INTERNET_DISCONNECTED at ClientRequest.<anonymous> (/app/main.mjs:12:4)"),
        expectedCode: "offline",
      },
      {
        raw: new Error(
          "Cannot update while running on a read-only volume (/private/var/folders/xx/AppTranslocation/VoxaGame.app)",
        ),
        expectedCode: "read_only_volume",
      },
      {
        raw: new Error("HttpError: 404 Cannot find latest-mac.yml in https://github.com/VoxaAILabs/VoxaGame/releases"),
        expectedCode: "not_found",
      },
      {
        raw: new Error("HttpError: 429 API rate limit exceeded for 1.2.3.4"),
        expectedCode: "rate_limited",
      },
      {
        raw: new Error("sha512 checksum mismatch, expected abc== got def=="),
        expectedCode: "signature_invalid",
      },
    ];

    for (const c of cases) {
      const mapped = mapAutoUpdaterError(c.raw);
      expect(mapped.code).toBe(c.expectedCode);
      expect(mapped.messageZh.length).toBeGreaterThan(10);
      expect(mapped.messageEn.length).toBeGreaterThan(10);
      expect(CJK_RE.test(mapped.messageEn)).toBe(false);
      // Zero stack trace / raw technical leaks
      expect(mapped.messageZh).not.toMatch(/HttpError|ERR_|ClientRequest|\/private\/|sha512|at\s+\S+:\d+/i);
      expect(mapped.messageEn).not.toMatch(/HttpError|ERR_|ClientRequest|\/private\/|sha512|at\s+\S+:\d+/i);
    }

    const settingsFilePath = await makeSettingsPath();
    const fake = new FakeAutoUpdaterAdapter();
    fake.checkForUpdates.mockImplementation(async () => {
      const err = new Error("HttpError: 404 Not Found\n    at GitHubProvider.getLatestVersion (/secret/path.js:99:1)");
      fake.emitError(err);
      throw err;
    });

    const controller = new DesktopAutoUpdater({
      currentVersion: "0.1.0",
      isPackaged: true,
      settingsFilePath,
      env: {},
      loadUpdater: async () => fake,
    });

    const errState = await controller.checkForUpdates({ manual: true });
    expect(errState.status).toBe("error");
    expect(errState.errorCode).toBe("not_found");
    expect(errState.releaseUrl).toBe(DEFAULT_APP_RELEASES_URL);
    expect(errState.errorMessageZh).not.toContain("GitHubProvider");
    expect(errState.errorMessageEn).not.toContain("/secret/path.js");
    expect(CJK_RE.test(errState.errorMessageEn ?? "")).toBe(false);

    controller.dispose();
  });

  it("supports dismiss, persists autoCheckUpdates, schedules 15s startup + 6h poll timers, and stays quiet on background errors", async () => {
    vi.useFakeTimers();
    const settingsFilePath = await makeSettingsPath();
    const fake = new FakeAutoUpdaterAdapter();
    let checkCount = 0;

    fake.checkForUpdates.mockImplementation(async () => {
      checkCount += 1;
      if (checkCount === 1) {
        const offline = new Error("net::ERR_INTERNET_DISCONNECTED");
        fake.emitError(offline);
        throw offline;
      }
      fake.emitAvailable({ version: "0.2.0" });
    });

    const controller = new DesktopAutoUpdater({
      currentVersion: "0.1.0",
      isPackaged: true,
      settingsFilePath,
      env: {},
      loadUpdater: async () => fake,
    });

    await controller.start();
    expect(fake.checkForUpdates).not.toHaveBeenCalled();

    // Startup 15s delayed silent check fails offline -> stays quietly idle (no error alarm)
    await vi.advanceTimersByTimeAsync(DEFAULT_STARTUP_CHECK_DELAY_MS);
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(controller.getState().status).toBe("idle");

    // 6-hour periodic silent poll finds v0.2.0
    await vi.advanceTimersByTimeAsync(DEFAULT_POLL_INTERVAL_MS);
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(controller.getState().status).toBe("available");
    expect(controller.getState().dismissedVersion).toBeNull();

    // Dismiss hides banner for v0.2.0; subsequent background poll keeps dismissal
    controller.dismissUpdate("0.2.0");
    expect(controller.getState().dismissedVersion).toBe("0.2.0");
    await vi.advanceTimersByTimeAsync(DEFAULT_POLL_INTERVAL_MS);
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(3);
    expect(controller.getState().dismissedVersion).toBe("0.2.0");

    // Manual check clears dismissal so user sees the update again
    await controller.checkForUpdates({ manual: true });
    expect(controller.getState().dismissedVersion).toBeNull();

    // Turning off autoCheckUpdates cancels timers and persists to disk
    await controller.setAutoCheckUpdates(false);
    expect(controller.getState().autoCheckUpdates).toBe(false);
    const savedRaw = JSON.parse(await readFile(settingsFilePath, "utf8")) as { autoCheckUpdates: boolean };
    expect(savedRaw.autoCheckUpdates).toBe(false);

    const callsBeforeWait = fake.checkForUpdates.mock.calls.length;
    await vi.advanceTimersByTimeAsync(DEFAULT_POLL_INTERVAL_MS * 2);
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(callsBeforeWait);
    controller.dispose();

    // Fresh instance reloads persisted autoCheckUpdates=false across restarts/upgrades
    const reloaded = new DesktopAutoUpdater({
      currentVersion: "0.2.0",
      isPackaged: true,
      settingsFilePath,
      env: {},
      loadUpdater: async () => fake,
    });
    const state = await reloaded.start();
    expect(state.autoCheckUpdates).toBe(false);
    await vi.advanceTimersByTimeAsync(DEFAULT_STARTUP_CHECK_DELAY_MS + DEFAULT_POLL_INTERVAL_MS);
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(callsBeforeWait);
    reloaded.dispose();
  });

  it("strictly gates network updater in unpackaged dev, PRESSMAKE_DISABLE_AUTO_UPDATE=1, smoke, and offline verification modes", async () => {
    expect(resolveAutoUpdaterGate({ isPackaged: false, env: {} })).toEqual({
      enabled: false,
      reason: "unpackaged",
    });
    expect(resolveAutoUpdaterGate({ isPackaged: true, env: { [DISABLE_AUTO_UPDATE_ENV]: "1" } })).toEqual({
      enabled: false,
      reason: "env_disabled",
    });
    expect(resolveAutoUpdaterGate({ isPackaged: true, env: { PRESSMAKE_SMOKE_TEST: "1" } })).toEqual({
      enabled: false,
      reason: "smoke_test",
    });
    expect(resolveAutoUpdaterGate({ isPackaged: true, env: {}, offlineVerification: true })).toEqual({
      enabled: false,
      reason: "offline_verification",
    });
    expect(resolveAutoUpdaterGate({ isPackaged: true, env: {} })).toEqual({ enabled: true });

    const settingsFilePath = await makeSettingsPath();
    const loadUpdaterSpy = vi.fn();

    const devUpdater = new DesktopAutoUpdater({
      currentVersion: "0.1.0",
      isPackaged: false,
      settingsFilePath,
      env: {},
      loadUpdater: loadUpdaterSpy,
    });
    await devUpdater.start();
    const checkRes = await devUpdater.checkForUpdates({ manual: true });
    expect(checkRes.status).toBe("idle");
    expect(checkRes.autoUpdateSupported).toBe(false);
    expect(checkRes.disabledReason).toBe("unpackaged");
    expect(checkRes.releaseUrl).toBe(DEFAULT_APP_RELEASES_URL);
    const dlRes = await devUpdater.downloadUpdate();
    expect(dlRes.status).toBe("idle");
    const installRes = await devUpdater.installAndRestart();
    expect(installRes.ok).toBe(false);
    expect(installRes.reason).toBe("unsupported");
    expect(loadUpdaterSpy).not.toHaveBeenCalled();

    // Still allows persisting preference cleanly in dev mode
    await devUpdater.setAutoCheckUpdates(false);
    expect(devUpdater.getState().autoCheckUpdates).toBe(false);
    devUpdater.dispose();

    // Summarize release notes handles HTML, arrays, and long text
    expect(
      summarizeReleaseNotes([
        { version: "0.2.0", note: "<p>Improved <b>audio</b> &amp; physics</p>" },
      ]),
    ).toBe("Improved audio & physics");
  });
});
