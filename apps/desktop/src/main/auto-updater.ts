import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { APP_VERSION_FALLBACK } from "../shared/app-version.js";
import {
  DEFAULT_APP_RELEASES_URL,
  type AppUpdateDisabledReason,
  type AppUpdateErrorCode,
  type AppUpdateState,
  type InstallAppUpdateResult,
} from "../shared/ipc-contract.js";

export const DEFAULT_STARTUP_CHECK_DELAY_MS = 15_000;
export const DEFAULT_POLL_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_PROGRESS_THROTTLE_MS = 150;
export const UPDATER_SETTINGS_FILENAME = "updater-settings.json";
export const DISABLE_AUTO_UPDATE_ENV = "PRESSMAKE_DISABLE_AUTO_UPDATE";

const GITHUB_RELEASES_TAG_BASE = "https://github.com/VoxaAILabs/VoxaGame/releases/tag";

export interface AutoUpdaterInfoLike {
  version: string;
  releaseDate?: string;
  releaseNotes?: string | Array<{ version?: string; note?: string | null }> | null;
}

export interface AutoUpdaterProgressLike {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
}

export interface AutoUpdaterAdapter {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowPrerelease?: boolean;
  allowDowngrade?: boolean;
  logger?: {
    info?: (...args: unknown[]) => void;
    warn?: (...args: unknown[]) => void;
    error?: (...args: unknown[]) => void;
    debug?: (...args: unknown[]) => void;
  } | null;
  on(event: "checking-for-update", listener: () => void): unknown;
  on(event: "update-available", listener: (info: AutoUpdaterInfoLike) => void): unknown;
  on(event: "update-not-available", listener: (info: AutoUpdaterInfoLike) => void): unknown;
  on(event: "download-progress", listener: (progress: AutoUpdaterProgressLike) => void): unknown;
  on(event: "update-downloaded", listener: (info: AutoUpdaterInfoLike) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

interface PersistedUpdaterSettings {
  schemaVersion: 1;
  autoCheckUpdates: boolean;
}

export interface DesktopAutoUpdaterOptions {
  currentVersion: string;
  isPackaged: boolean;
  settingsFilePath: string;
  env?: Readonly<Record<string, string | undefined>>;
  offlineVerification?: boolean;
  isCreationBusy?: () => boolean;
  prepareForQuitAndInstall?: () => Promise<void> | void;
  loadUpdater?: () => Promise<AutoUpdaterAdapter>;
  startupCheckDelayMs?: number;
  pollIntervalMs?: number;
  progressThrottleMs?: number;
  now?: () => number;
}

function isTruthyEnvFlag(value: string | undefined): boolean {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function resolveAutoUpdaterGate(params: {
  isPackaged: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  offlineVerification?: boolean;
}): { enabled: true } | { enabled: false; reason: AppUpdateDisabledReason } {
  const env = params.env ?? process.env;
  if (
    isTruthyEnvFlag(env.PRESSMAKE_SMOKE_TEST) ||
    isTruthyEnvFlag(env.PRESSMAKE_SMOKE_GPU_PROBE) ||
    isTruthyEnvFlag(env.PRESSMAKE_NOVICE_JOURNEY) ||
    isTruthyEnvFlag(env.PRESSMAKE_NOVICE_STARTUP_PROBE)
  ) {
    return { enabled: false, reason: "smoke_test" };
  }
  if (params.offlineVerification) {
    return { enabled: false, reason: "offline_verification" };
  }
  if (isTruthyEnvFlag(env[DISABLE_AUTO_UPDATE_ENV])) {
    return { enabled: false, reason: "env_disabled" };
  }
  if (!params.isPackaged) {
    return { enabled: false, reason: "unpackaged" };
  }
  return { enabled: true };
}

export function buildReleaseUrlForVersion(version?: string | null): string {
  const cleaned = String(version ?? "").trim().replace(/^v/i, "");
  if (!cleaned || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(cleaned)) {
    return DEFAULT_APP_RELEASES_URL;
  }
  return `${GITHUB_RELEASES_TAG_BASE}/v${cleaned}`;
}

export function summarizeReleaseNotes(
  rawNotes: AutoUpdaterInfoLike["releaseNotes"],
  maxChars = 280,
): string | undefined {
  let raw = "";
  if (typeof rawNotes === "string") {
    raw = rawNotes;
  } else if (Array.isArray(rawNotes)) {
    raw = rawNotes
      .map((entry) => (typeof entry?.note === "string" ? entry.note : ""))
      .filter(Boolean)
      .join("\n");
  }
  if (!raw.trim()) return undefined;

  const decoded = raw
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/(?:p|li|div|h[1-6])>/gi, " · ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_`~]+/g, "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s*·\s*(?:·\s*)+/g, " · ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^·\s*|\s*·$/g, "")
    .trim();

  if (!decoded) return undefined;
  if (decoded.length <= maxChars) return decoded;
  return `${decoded.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export interface FriendlyUpdaterError {
  code: AppUpdateErrorCode;
  messageZh: string;
  messageEn: string;
}

export function mapAutoUpdaterError(err: unknown): FriendlyUpdaterError {
  const rawMessage =
    err instanceof Error
      ? `${err.name} ${err.message} ${String((err as { code?: unknown }).code ?? "")} ${String((err as { statusCode?: unknown }).statusCode ?? "")}`
      : String(err ?? "");

  if (
    /app\s*translocation|read-only|erofs|rofs|cannot update while running on a read-only|not writable|eacces|eperm|permission denied/i.test(
      rawMessage,
    )
  ) {
    return {
      code: "read_only_volume",
      messageZh:
        "当前应用运行在只读磁盘或临时目录中，无法原地更新。请先将 VoxaGame 移至「应用程序」目录，或前往发布页手动下载最新版。",
      messageEn:
        "VoxaGame is running from a read-only volume or temporary folder and cannot update in place. Move it to Applications or download the latest release manually.",
    };
  }

  if (
    /err_internet_disconnected|enotfound|eai_again|econnrefused|etimedout|econnreset|enetunreach|ehostunreach|err_network|err_connection|err_name_not_resolved|err_timed_out|socket hang up|network\s+error|offline|getaddrinfo/i.test(
      rawMessage,
    )
  ) {
    return {
      code: "offline",
      messageZh: "暂时无法连接更新服务器，请检查网络连接后重试，或稍后前往发布页手动下载。",
      messageEn:
        "Unable to reach the update server. Check your internet connection and try again, or open the releases page.",
    };
  }

  if (/\b429\b|rate\s*limit|too many requests/i.test(rawMessage)) {
    return {
      code: "rate_limited",
      messageZh: "更新检查过于频繁，请稍后再试，或直接前往发布页查看最新版本。",
      messageEn:
        "Too many update requests right now. Please try again in a few minutes or open the releases page.",
    };
  }

  if (
    /\b404\b|\b401\b|\b403\b|cannot find latest|unable to find latest|no published versions|not found|latest-mac\.yml|latest\.yml|httperror: 404/i.test(
      rawMessage,
    )
  ) {
    return {
      code: "not_found",
      messageZh: "暂未找到适用于当前系统的更新包，请稍后重试，或前往发布页手动下载最新版本。",
      messageEn:
        "No update package is currently available for this platform. Please try again later or download manually from the releases page.",
    };
  }

  if (/sha512|checksum|signature|code\s*sign|integrity|corrupt|invalid zip|verification failed/i.test(rawMessage)) {
    return {
      code: "signature_invalid",
      messageZh: "更新包完整性校验未通过，已自动中止以保障安全。请重试或前往发布页手动下载。",
      messageEn:
        "The downloaded update failed safety verification and was stopped. Please try again or download manually from the releases page.",
    };
  }

  return {
    code: "unknown",
    messageZh: "检查或下载更新时出现异常，请稍后重试，或前往发布页手动下载最新版本。",
    messageEn:
      "Something went wrong while checking or downloading the update. Please try again or download the latest release manually.",
  };
}

async function readPersistedUpdaterSettings(settingsFilePath: string): Promise<PersistedUpdaterSettings> {
  try {
    const st = await lstat(settingsFilePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 16 * 1024) {
      return { schemaVersion: 1, autoCheckUpdates: true };
    }
    const parsed = JSON.parse(await readFile(settingsFilePath, "utf8")) as Partial<PersistedUpdaterSettings>;
    return {
      schemaVersion: 1,
      autoCheckUpdates: typeof parsed.autoCheckUpdates === "boolean" ? parsed.autoCheckUpdates : true,
    };
  } catch {
    return { schemaVersion: 1, autoCheckUpdates: true };
  }
}

async function writePersistedUpdaterSettingsAtomic(
  settingsFilePath: string,
  next: PersistedUpdaterSettings,
): Promise<void> {
  const dir = path.dirname(settingsFilePath);
  await mkdir(dir, { recursive: true });
  try {
    const existing = await lstat(settingsFilePath);
    if (existing.isSymbolicLink()) return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
  const tmpPath = `${settingsFilePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    await rename(tmpPath, settingsFilePath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}

async function loadDefaultElectronUpdater(): Promise<AutoUpdaterAdapter> {
  const mod = await import("electron-updater");
  const candidate =
    (mod as unknown as { autoUpdater?: AutoUpdaterAdapter; default?: { autoUpdater?: AutoUpdaterAdapter } })
      .autoUpdater ??
    (mod as unknown as { default?: { autoUpdater?: AutoUpdaterAdapter } }).default?.autoUpdater;
  if (!candidate) {
    throw new Error("electron-updater autoUpdater export is unavailable");
  }
  return candidate;
}

interface MacUpdate {
  staging?: Promise<boolean>;
  rejectStaging?: (error: unknown) => void;
  downloadedBeforeError?: AppUpdateState;
  restart?: Promise<InstallAppUpdateResult>;
}

export class DesktopAutoUpdater {
  private readonly currentVersion: string;
  private readonly settingsFilePath: string;
  private readonly gate: { enabled: true } | { enabled: false; reason: AppUpdateDisabledReason };
  private readonly isCreationBusy: () => boolean;
  private readonly prepareForQuitAndInstall?: () => Promise<void> | void;
  private readonly loadUpdater: () => Promise<AutoUpdaterAdapter>;
  private readonly startupCheckDelayMs: number;
  private readonly pollIntervalMs: number;
  private readonly progressThrottleMs: number;
  private readonly now: () => number;

  private state: AppUpdateState;
  private readonly subscribers = new Set<(state: AppUpdateState) => void>();
  private adapter: AutoUpdaterAdapter | null = null;
  private adapterInitPromise: Promise<AutoUpdaterAdapter> | null = null;
  private settingsLoadedPromise: Promise<void> | null = null;
  private settingsWriteChain: Promise<void> = Promise.resolve();
  private checkInFlight: Promise<AppUpdateState> | null = null;
  private downloadInFlight: Promise<AppUpdateState> | null = null;
  private macUpdate: MacUpdate | null = null;
  private lastCheckWasManual = false;
  private operationErrorHandled = false;
  private lastProgressEmitMs = 0;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private disposed = false;
  private boundListeners: Array<{ event: string; fn: (...args: any[]) => void }> = [];

  constructor(options: DesktopAutoUpdaterOptions) {
    this.currentVersion = options.currentVersion.trim() || APP_VERSION_FALLBACK;
    this.settingsFilePath = options.settingsFilePath;
    this.gate = resolveAutoUpdaterGate({
      isPackaged: options.isPackaged,
      ...(options.env ? { env: options.env } : {}),
      ...(options.offlineVerification !== undefined ? { offlineVerification: options.offlineVerification } : {}),
    });
    this.isCreationBusy = options.isCreationBusy ?? (() => false);
    if (options.prepareForQuitAndInstall) {
      this.prepareForQuitAndInstall = options.prepareForQuitAndInstall;
    }
    this.loadUpdater = options.loadUpdater ?? loadDefaultElectronUpdater;
    this.startupCheckDelayMs = options.startupCheckDelayMs ?? DEFAULT_STARTUP_CHECK_DELAY_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.progressThrottleMs = options.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS;
    this.now = options.now ?? (() => Date.now());

    this.state = {
      status: "idle",
      currentVersion: this.currentVersion,
      autoCheckUpdates: true,
      autoUpdateSupported: this.gate.enabled,
      ...(!this.gate.enabled ? { disabledReason: this.gate.reason } : {}),
      dismissedVersion: null,
      installOnQuitArmed: false,
      releaseUrl: DEFAULT_APP_RELEASES_URL,
    };
  }

  getState(): AppUpdateState {
    return { ...this.state };
  }

  subscribe(listener: (state: AppUpdateState) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  private emitState(): void {
    const snapshot = this.getState();
    for (const listener of this.subscribers) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private setState(next: AppUpdateState): AppUpdateState {
    this.state = next;
    this.emitState();
    return this.getState();
  }

  private ensureSettingsLoaded(): Promise<void> {
    if (!this.settingsLoadedPromise) {
      this.settingsLoadedPromise = readPersistedUpdaterSettings(this.settingsFilePath)
        .then((persisted) => {
          if (this.disposed) return;
          if (this.state.autoCheckUpdates !== persisted.autoCheckUpdates) {
            this.setState({
              ...this.state,
              autoCheckUpdates: persisted.autoCheckUpdates,
            });
          }
        })
        .catch(() => {
          // Keep default true on unreadable file.
        });
    }
    return this.settingsLoadedPromise;
  }

  private clearTimers(): void {
    if (this.startupTimer !== null) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private scheduleTimers(includeStartupDelay: boolean): void {
    this.clearTimers();
    if (this.disposed || !this.gate.enabled || !this.state.autoCheckUpdates) {
      return;
    }
    if (includeStartupDelay) {
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null;
        if (!this.disposed && this.state.autoCheckUpdates) {
          void this.checkForUpdates({ manual: false });
        }
      }, this.startupCheckDelayMs);
      this.startupTimer.unref?.();
    }
    this.pollTimer = setInterval(() => {
      if (!this.disposed && this.state.autoCheckUpdates) {
        void this.checkForUpdates({ manual: false });
      }
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  private async ensureAdapter(): Promise<AutoUpdaterAdapter> {
    if (this.adapter) return this.adapter;
    if (!this.adapterInitPromise) {
      this.adapterInitPromise = this.loadUpdater()
        .then((updater) => {
          // Critical product invariants: NEVER auto-download, NEVER silently install on quit by default.
          updater.autoDownload = false;
          updater.autoInstallOnAppQuit = false;
          if ("allowPrerelease" in updater || updater.allowPrerelease !== undefined) {
            updater.allowPrerelease = false;
          }
          if ("allowDowngrade" in updater || updater.allowDowngrade !== undefined) {
            updater.allowDowngrade = false;
          }
          updater.logger = {
            info: (...args: unknown[]) => console.info("[auto-updater]", ...args),
            warn: (...args: unknown[]) => console.warn("[auto-updater]", ...args),
            error: (...args: unknown[]) => console.warn("[auto-updater]", ...args),
            debug: () => {},
          };

          const bind = <T extends (...args: any[]) => void>(event: any, fn: T) => {
            updater.on(event, fn);
            this.boundListeners.push({ event, fn });
          };

          bind("checking-for-update", () => {
            if (this.disposed) return;
            if (
              this.state.status === "checking" ||
              this.state.status === "downloading" ||
              this.state.status === "downloaded"
            ) {
              return;
            }
            this.setState({
              status: "checking",
              currentVersion: this.currentVersion,
              autoCheckUpdates: this.state.autoCheckUpdates,
              autoUpdateSupported: true,
              ...(this.state.lastCheckedAt ? { lastCheckedAt: this.state.lastCheckedAt } : {}),
              dismissedVersion: this.state.dismissedVersion ?? null,
              installOnQuitArmed: false,
              releaseUrl: DEFAULT_APP_RELEASES_URL,
            });
          });

          bind("update-available", (info: AutoUpdaterInfoLike) => {
            if (this.disposed) return;
            updater.autoDownload = false;
            const version = String(info?.version ?? "").trim().replace(/^v/i, "");
            const releaseNotesSummary = summarizeReleaseNotes(info?.releaseNotes);
            const releaseUrl = buildReleaseUrlForVersion(version);
            const checkedAt = new Date(this.now()).toISOString();
            const prevDismissed = this.state.dismissedVersion ?? null;
            const nextDismissed = this.lastCheckWasManual
              ? null
              : prevDismissed && prevDismissed === version
                ? prevDismissed
                : null;
            this.setState({
              status: "available",
              currentVersion: this.currentVersion,
              autoCheckUpdates: this.state.autoCheckUpdates,
              autoUpdateSupported: true,
              lastCheckedAt: checkedAt,
              version,
              ...(typeof info?.releaseDate === "string" && info.releaseDate.trim()
                ? { releaseDate: info.releaseDate.trim() }
                : {}),
              ...(releaseNotesSummary ? { releaseNotesSummary } : {}),
              releaseUrl,
              dismissedVersion: nextDismissed,
              installOnQuitArmed: false,
            });
          });

          bind("update-not-available", () => {
            if (this.disposed) return;
            const checkedAt = new Date(this.now()).toISOString();
            this.setState({
              status: "up-to-date",
              currentVersion: this.currentVersion,
              autoCheckUpdates: this.state.autoCheckUpdates,
              autoUpdateSupported: true,
              lastCheckedAt: checkedAt,
              dismissedVersion: null,
              installOnQuitArmed: false,
              releaseUrl: DEFAULT_APP_RELEASES_URL,
            });
          });

          bind("download-progress", (progress: AutoUpdaterProgressLike) => {
            if (this.disposed) return;
            if (this.state.status === "downloaded") return;
            const nowMs = this.now();
            const rawPercent = Number.isFinite(progress?.percent) ? progress.percent : 0;
            const percent = Math.max(0, Math.min(100, Math.round(rawPercent)));
            const prevPercent = this.state.status === "downloading" ? this.state.percent : undefined;
            const shouldEmit =
              this.state.status !== "downloading" ||
              percent === 100 ||
              prevPercent !== percent ||
              nowMs - this.lastProgressEmitMs >= this.progressThrottleMs;
            if (!shouldEmit) return;
            this.lastProgressEmitMs = nowMs;
            this.setState({
              status: "downloading",
              currentVersion: this.currentVersion,
              autoCheckUpdates: this.state.autoCheckUpdates,
              autoUpdateSupported: true,
              ...(this.state.lastCheckedAt ? { lastCheckedAt: this.state.lastCheckedAt } : {}),
              ...(this.state.version ? { version: this.state.version } : {}),
              ...(this.state.releaseDate ? { releaseDate: this.state.releaseDate } : {}),
              ...(this.state.releaseNotesSummary ? { releaseNotesSummary: this.state.releaseNotesSummary } : {}),
              releaseUrl: this.state.releaseUrl || buildReleaseUrlForVersion(this.state.version),
              percent,
              transferred: Number.isFinite(progress?.transferred) ? Math.max(0, Math.round(progress.transferred)) : 0,
              total: Number.isFinite(progress?.total) ? Math.max(0, Math.round(progress.total)) : 0,
              bytesPerSecond: Number.isFinite(progress?.bytesPerSecond)
                ? Math.max(0, Math.round(progress.bytesPerSecond))
                : 0,
              dismissedVersion: null,
              installOnQuitArmed: false,
            });
          });

          bind("update-downloaded", (info: AutoUpdaterInfoLike) => {
            if (this.disposed) return;
            // Never auto-restart or silently force install on quit until user acts.
            updater.autoInstallOnAppQuit = false;
            this.macUpdate = process.platform === "darwin" ? {} : null;
            const version = String(info?.version ?? this.state.version ?? "").trim().replace(/^v/i, "");
            const releaseNotesSummary =
              summarizeReleaseNotes(info?.releaseNotes) ?? this.state.releaseNotesSummary;
            this.setState({
              status: "downloaded",
              currentVersion: this.currentVersion,
              autoCheckUpdates: this.state.autoCheckUpdates,
              autoUpdateSupported: true,
              ...(this.state.lastCheckedAt ? { lastCheckedAt: this.state.lastCheckedAt } : {}),
              ...(version ? { version } : {}),
              ...(typeof info?.releaseDate === "string" && info.releaseDate.trim()
                ? { releaseDate: info.releaseDate.trim() }
                : this.state.releaseDate
                  ? { releaseDate: this.state.releaseDate }
                  : {}),
              ...(releaseNotesSummary ? { releaseNotesSummary } : {}),
              releaseUrl: buildReleaseUrlForVersion(version),
              dismissedVersion: null,
              installOnQuitArmed: false,
            });
          });

          bind("error", (error: Error) => {
            if (this.disposed) return;
            // MacUpdater forwards native errors here. Let the shared staging
            // request surface them once, even after a silent background check.
            if (this.macUpdate?.rejectStaging) {
              this.macUpdate.rejectStaging(error);
              return;
            }
            this.operationErrorHandled = true;
            this.handleUpdaterError(error, this.lastCheckWasManual || this.state.status === "downloading");
          });

          this.adapter = updater;
          return updater;
        })
        .catch((err) => {
          this.adapterInitPromise = null;
          throw err;
        });
    }
    return this.adapterInitPromise;
  }

  private handleUpdaterError(error: unknown, surfaceToUser: boolean): AppUpdateState {
    const friendly = mapAutoUpdaterError(error);
    const checkedAt = new Date(this.now()).toISOString();
    console.warn(`[auto-updater] Update operation failed (${friendly.code})`);
    if (!surfaceToUser && this.state.status !== "downloading") {
      // Silent background checks fail quietly without alarming the user.
      if (this.state.status === "checking") {
        return this.setState({
          status: "idle",
          currentVersion: this.currentVersion,
          autoCheckUpdates: this.state.autoCheckUpdates,
          autoUpdateSupported: true,
          lastCheckedAt: checkedAt,
          dismissedVersion: this.state.dismissedVersion ?? null,
          installOnQuitArmed: false,
          releaseUrl: DEFAULT_APP_RELEASES_URL,
        });
      }
      return this.getState();
    }
    return this.setState({
      status: "error",
      currentVersion: this.currentVersion,
      autoCheckUpdates: this.state.autoCheckUpdates,
      autoUpdateSupported: this.gate.enabled,
      ...(!this.gate.enabled ? { disabledReason: this.gate.reason } : {}),
      lastCheckedAt: checkedAt,
      ...(this.state.version ? { version: this.state.version } : {}),
      releaseUrl: DEFAULT_APP_RELEASES_URL,
      dismissedVersion: null,
      installOnQuitArmed: false,
      errorCode: friendly.code,
      errorMessageZh: friendly.messageZh,
      errorMessageEn: friendly.messageEn,
    });
  }

  async start(): Promise<AppUpdateState> {
    await this.ensureSettingsLoaded();
    if (this.disposed || this.started) return this.getState();
    this.started = true;
    if (this.gate.enabled && this.state.autoCheckUpdates) {
      this.scheduleTimers(true);
    }
    return this.getState();
  }

  async getStateReady(): Promise<AppUpdateState> {
    await this.ensureSettingsLoaded();
    return this.getState();
  }

  async checkForUpdates(opts?: { manual?: boolean }): Promise<AppUpdateState> {
    await this.ensureSettingsLoaded();
    if (this.disposed) return this.getState();
    const manual = opts?.manual !== false;

    if (!this.gate.enabled) {
      // Unpackaged dev / disabled / smoke mode: remain safely idle with zero network calls or dialogs.
      return this.getState();
    }
    if (this.state.status === "downloading" || this.state.status === "downloaded") {
      return this.getState();
    }
    if (this.checkInFlight) {
      if (manual) this.lastCheckWasManual = true;
      return this.checkInFlight;
    }

    this.lastCheckWasManual = manual;
    this.macUpdate = null;
    if (manual && this.state.dismissedVersion) {
      this.setState({ ...this.state, dismissedVersion: null });
    }

    const run = (async (): Promise<AppUpdateState> => {
      this.operationErrorHandled = false;
      try {
        const updater = await this.ensureAdapter();
        updater.autoDownload = false;
        if (this.state.status !== "checking") {
          this.setState({
            status: "checking",
            currentVersion: this.currentVersion,
            autoCheckUpdates: this.state.autoCheckUpdates,
            autoUpdateSupported: true,
            ...(this.state.lastCheckedAt ? { lastCheckedAt: this.state.lastCheckedAt } : {}),
            dismissedVersion: manual ? null : (this.state.dismissedVersion ?? null),
            installOnQuitArmed: false,
            releaseUrl: DEFAULT_APP_RELEASES_URL,
          });
        }
        await updater.checkForUpdates();
        // If adapter resolved without firing an event (defensive guard), avoid getting stuck in "checking".
        if (!this.disposed && this.state.status === "checking") {
          this.setState({
            status: "up-to-date",
            currentVersion: this.currentVersion,
            autoCheckUpdates: this.state.autoCheckUpdates,
            autoUpdateSupported: true,
            lastCheckedAt: new Date(this.now()).toISOString(),
            dismissedVersion: null,
            installOnQuitArmed: false,
            releaseUrl: DEFAULT_APP_RELEASES_URL,
          });
        }
        return this.getState();
      } catch (err) {
        if (this.disposed) return this.getState();
        if (this.operationErrorHandled) return this.getState();
        return this.handleUpdaterError(err, this.lastCheckWasManual);
      } finally {
        this.checkInFlight = null;
      }
    })();

    this.checkInFlight = run;
    return run;
  }

  async downloadUpdate(): Promise<AppUpdateState> {
    await this.ensureSettingsLoaded();
    if (this.disposed || !this.gate.enabled) {
      return this.getState();
    }
    if (this.state.status === "downloaded") {
      return this.getState();
    }
    if (this.downloadInFlight) {
      return this.downloadInFlight;
    }
    if (this.state.status !== "available") {
      return this.getState();
    }

    const run = (async (): Promise<AppUpdateState> => {
      this.operationErrorHandled = false;
      try {
        const updater = await this.ensureAdapter();
        updater.autoDownload = false;
        updater.autoInstallOnAppQuit = false;
        this.lastProgressEmitMs = 0;
        this.setState({
          status: "downloading",
          currentVersion: this.currentVersion,
          autoCheckUpdates: this.state.autoCheckUpdates,
          autoUpdateSupported: true,
          ...(this.state.lastCheckedAt ? { lastCheckedAt: this.state.lastCheckedAt } : {}),
          ...(this.state.version ? { version: this.state.version } : {}),
          ...(this.state.releaseDate ? { releaseDate: this.state.releaseDate } : {}),
          ...(this.state.releaseNotesSummary ? { releaseNotesSummary: this.state.releaseNotesSummary } : {}),
          releaseUrl: this.state.releaseUrl || buildReleaseUrlForVersion(this.state.version),
          percent: 0,
          transferred: 0,
          total: 0,
          bytesPerSecond: 0,
          dismissedVersion: null,
          installOnQuitArmed: false,
        });
        await updater.downloadUpdate();
        return this.getState();
      } catch (err) {
        if (this.disposed) return this.getState();
        if (this.operationErrorHandled) return this.getState();
        return this.handleUpdaterError(err, true);
      } finally {
        this.downloadInFlight = null;
      }
    })();

    this.downloadInFlight = run;
    return run;
  }

  private async stageMacUpdate(update: MacUpdate): Promise<boolean> {
    let removeListeners: (() => void) | undefined;
    try {
      // MacUpdater has configured Electron's loopback feed but, with automatic
      // installs disabled, has not yet asked Squirrel to fetch and verify it.
      const { autoUpdater: native } = await import("electron");
      if (this.disposed || this.macUpdate !== update) return false;
      if (!native) throw new Error("Native macOS updater unavailable");
      await new Promise<void>((resolve, reject) => {
        const ready = () => resolve();
        const unavailable = () => reject(new Error("No update available from the local update feed"));
        update.rejectStaging = reject;
        removeListeners = () => {
          native.removeListener("update-downloaded", ready);
          native.removeListener("update-not-available", unavailable);
        };
        native.once("update-downloaded", ready);
        native.once("update-not-available", unavailable);
        native.checkForUpdates();
      });
      return true;
    } catch (error) {
      if (!this.disposed && this.macUpdate === update) {
        delete update.staging;
        update.downloadedBeforeError = this.getState();
        this.handleUpdaterError(error, true);
      }
      return false;
    } finally {
      delete update.rejectStaging;
      removeListeners?.();
    }
  }

  async installAndRestart(opts?: { deferUntilQuit?: boolean }): Promise<InstallAppUpdateResult> {
    await this.ensureSettingsLoaded();
    if (this.disposed || !this.gate.enabled) {
      return { ok: false, reason: "unsupported", state: this.getState() };
    }
    const updater = this.adapter;
    const mac = this.macUpdate;
    if (!updater || (this.state.status !== "downloaded" && !mac?.downloadedBeforeError)) {
      return { ok: false, reason: "not_downloaded", state: this.getState() };
    }

    const blocked = (): InstallAppUpdateResult => ({
      ok: false,
      blockedByActiveCreation: true,
      reason: "active_creation",
      state: this.getState(),
    });
    if (!opts?.deferUntilQuit && this.isCreationBusy()) return blocked();

    if (mac) {
      if (mac.downloadedBeforeError) {
        this.setState({ ...mac.downloadedBeforeError, autoCheckUpdates: this.state.autoCheckUpdates });
        delete mac.downloadedBeforeError;
      }
      const ready = await (mac.staging ??= this.stageMacUpdate(mac));
      if (this.disposed || this.macUpdate !== mac) {
        return { ok: false, reason: "unsupported", state: this.getState() };
      }
      if (!ready) return { ok: false, reason: "error", state: this.getState() };
    }

    // Squirrel will apply a staged update on ordinary quit. If creation began
    // during staging, leave the workbench running and report the blocked restart.
    if (opts?.deferUntilQuit || (mac && this.isCreationBusy())) {
      updater.autoInstallOnAppQuit = true;
      const next = this.setState({
        ...this.state,
        installOnQuitArmed: true,
      });
      return opts?.deferUntilQuit ? { ok: true, installOnQuitArmed: true, state: next } : blocked();
    }

    if (mac) return (mac.restart ??= this.quitAndInstall(updater));
    return this.quitAndInstall(updater);
  }

  private async quitAndInstall(updater: AutoUpdaterAdapter): Promise<InstallAppUpdateResult> {
    try {
      await this.prepareForQuitAndInstall?.();
      updater.autoInstallOnAppQuit = true;
      updater.quitAndInstall(false, true);
      return { ok: true, state: this.getState() };
    } catch (err) {
      const next = this.handleUpdaterError(err, true);
      return { ok: false, reason: "error", state: next };
    }
  }

  dismissUpdate(version?: string): AppUpdateState {
    const target = (version ?? this.state.version ?? "").trim().replace(/^v/i, "");
    if (!target) return this.getState();
    return this.setState({
      ...this.state,
      dismissedVersion: target,
    });
  }

  async setAutoCheckUpdates(enabled: boolean): Promise<AppUpdateState> {
    await this.ensureSettingsLoaded();
    if (this.disposed) return this.getState();
    const nextEnabled = Boolean(enabled);
    const nextState = this.setState({
      ...this.state,
      autoCheckUpdates: nextEnabled,
    });
    if (!nextEnabled) {
      this.clearTimers();
    } else if (this.started && this.gate.enabled) {
      this.scheduleTimers(false);
    }
    this.settingsWriteChain = this.settingsWriteChain
      .then(() =>
        writePersistedUpdaterSettingsAtomic(this.settingsFilePath, {
          schemaVersion: 1,
          autoCheckUpdates: nextEnabled,
        }),
      )
      .catch(() => {
        // Never crash the app if settings persistence fails.
      });
    await this.settingsWriteChain;
    return nextState;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.macUpdate?.rejectStaging?.(new Error("Updater disposed"));
    this.clearTimers();
    if (this.adapter?.removeListener) {
      for (const { event, fn } of this.boundListeners) {
        this.adapter.removeListener(event, fn);
      }
    }
    this.boundListeners = [];
    this.subscribers.clear();
  }
}
