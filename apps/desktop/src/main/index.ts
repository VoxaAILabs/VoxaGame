import { randomUUID } from "node:crypto";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BrowserWindow, app, dialog, net, protocol, session, type Session, type WebContents, type WebFrameMain } from "electron";
import { resolveHealthyTempDir } from "@pressmake/core";
import { redactMediaProviderText } from "@pressmake/agent";
import {
  buildDesktopWorkbenchCloudCspSources,
  isAllowedDesktopCloudRequest,
  isDesktopCloudDocumentOrigin,
  resolveDesktopCloudOriginConfigFromEnv,
  type NormalizedCloudOriginConfig,
} from "@pressmake/cloud-contract";
import { exportGodotWeb, runGodotHeadless } from "@pressmake/engine-godot-4";
import { APP_VERSION_FALLBACK } from "../shared/app-version.js";
import {
  IPC_CHANNELS,
  WORKBENCH_HOST,
  WORKBENCH_ORIGIN,
  WORKBENCH_SCHEME,
  isTrustedWorkbenchUrl,
} from "../shared/ipc-contract.js";
import { resolveDesktopRuntimePaths } from "../shared/runtime-paths.js";
import { DesktopAiRuntime } from "./ai-runtime.js";
import { DesktopAutoUpdater, UPDATER_SETTINGS_FILENAME } from "./auto-updater.js";
import { ElectronPlaytestRunner } from "./electron-playtest.js";
import { createElectronSharedVerificationTransport } from "./electron-shared-verification.js";
import { GameServicesBroker } from "./game-services.js";
import { DesktopGodotService } from "./godot-service.js";
import { registerDesktopIpc, type DesktopIpcController } from "./ipc.js";
import { CLOUD_SESSION_STORAGE_FILENAME } from "./cloud-auth-manager.js";
import { startLocalProviderBridge } from "./provider-bridge/server.js";
import { createElectronSecretStore } from "./secrets.js";
import { WorkbenchWindowLifecycle } from "./window-lifecycle.js";
import { watchWorkbenchDevReload } from "./workbench-dev-reload.js";
import { StudioWorkerBridge } from "./worker-bridge.js";

const APP_USER_MODEL_ID = "com.pressmake.desktop";

// Self-heal stale/unwritable inherited TMPDIR/TMP/TEMP before any worker, probe, or mkdtemp runs.
(function ensureHealthyProcessTempDir() {
  const healthy = resolveHealthyTempDir(process.env, {
    privateFallbackDir: path.join(os.homedir(), ".pressmake-tmp"),
    preferPrivate: true,
  });
  process.env.TMPDIR = healthy;
  process.env.TEMP = healthy;
  process.env.TMP = healthy;
})();
const IS_SMOKE_TEST = process.env.PRESSMAKE_SMOKE_TEST === "1";
const IS_GPU_PROBE_SMOKE = process.env.PRESSMAKE_SMOKE_GPU_PROBE === "1";
const HAS_NOVICE_RUNNER = !IS_SMOKE_TEST && !IS_GPU_PROBE_SMOKE && app.commandLine.hasSwitch("pressmake-novice-smoke");
const IS_NOVICE_JOURNEY = HAS_NOVICE_RUNNER && process.env.PRESSMAKE_NOVICE_JOURNEY === "1";
const IS_NOVICE_STARTUP_PROBE = HAS_NOVICE_RUNNER && process.env.PRESSMAKE_NOVICE_STARTUP_PROBE === "1";
const IS_ISOLATED_SMOKE = IS_SMOKE_TEST || IS_GPU_PROBE_SMOKE || IS_NOVICE_JOURNEY;
const IS_INTERACTIVE = !IS_ISOLATED_SMOKE && !IS_NOVICE_STARTUP_PROBE && !app.commandLine.hasSwitch("headless");
const FORCE_CANVAS2D = IS_SMOKE_TEST && !IS_GPU_PROBE_SMOKE && process.env.PRESSMAKE_FORCE_CANVAS2D === "1";

if (IS_ISOLATED_SMOKE || IS_NOVICE_STARTUP_PROBE) {
  const reportFatalSmokeError = (label: string, err: unknown) => {
    const message = err instanceof Error ? err.stack || err.message : String(err);
    console.error(`[smoke-fatal] ${label}: ${message}`);
    const outPath = process.env.PRESSMAKE_SMOKE_OUT;
    if (outPath) {
      void writeFile(
        outPath,
        JSON.stringify({ ok: false, error: `${label}: ${message}` }, null, 2),
        "utf8",
      )
        .catch(() => {})
        .finally(() => app.exit(1));
    } else {
      app.exit(1);
    }
  };
  process.on("uncaughtException", (err) => reportFatalSmokeError("uncaughtException", err));
  process.on("unhandledRejection", (err) => reportFatalSmokeError("unhandledRejection", err));
  if (IS_ISOLATED_SMOKE) {
    // The hidden packaged smoke also focuses controls in restart subprocesses.
    if (process.platform === "darwin" && (IS_SMOKE_TEST || IS_GPU_PROBE_SMOKE)) {
      app.setActivationPolicy("prohibited");
    }
    app.commandLine.appendSwitch("mute-audio");
    app.commandLine.appendSwitch("disable-audio-output");
  }
}

// Best Practice #1 (Windows): Set AppUserModelId before ready so taskbar grouping & notifications work cleanly!
if (process.platform === "win32") {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}

// Allow isolated userData dir for automated smoke/packaged verification runs.
// In packaged mode without an explicit override, preserve the existing "Press Make"
// userData directory so Stage-1 branding stays compatible with local projects and settings.
//
// macOS Keychain stability invariants (DO NOT CHANGE across releases):
// - `CFBundleName` MUST remain "VoxaGame" (`electron-builder.yml` `productName` and staged `package.json`),
//   because Electron `safeStorage` (Chromium OSCrypt) stores the encryption master key under the
//   Keychain service "<CFBundleName> Safe Storage" ("VoxaGame Safe Storage").
// - `CFBundleIdentifier` MUST remain "com.pressmake.desktop" (`electron-builder.yml` `appId`),
//   because the macOS Keychain ACL and codesign Designated Requirement bind access to
//   `identifier "com.pressmake.desktop"` plus the Apple Developer Team ID.
// - Never override `app.setName(...)` away from "VoxaGame" in packaged macOS builds.
//   Changing either invariant silently invalidates existing `credentials.enc.json` and
//   `cloud-session.enc.json` ciphertexts; `apps/desktop/scripts/verify-mac-app.mjs` locks both at release time.
if (process.env.PRESSMAKE_USER_DATA_DIR) {
  app.setPath("userData", path.resolve(process.env.PRESSMAKE_USER_DATA_DIR));
} else if (app.isPackaged) {
  app.setPath("userData", path.join(app.getPath("appData"), "Press Make"));
}

// Register `pressmake://workbench` privileged custom scheme BEFORE `app.whenReady()`!
protocol.registerSchemesAsPrivileged([
  {
    scheme: WORKBENCH_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: false,
      stream: true,
    },
  },
]);

// Enforce single-instance lock in normal desktop mode (skip in isolated smoke test runs)
if (!IS_ISOLATED_SMOKE) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  }
}

// Enforce strict WebRTC non-proxied UDP lockdown globally on EVERY WebContents (Workbench + Preview + Playtest)!
app.on("web-contents-created", (_ev, contents) => {
  try {
    contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  } catch {
    // ignore
  }
});

const RENDERER_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
};

const DESKTOP_CLOUD_ORIGINS: NormalizedCloudOriginConfig = resolveDesktopCloudOriginConfigFromEnv(process.env);

function buildDesktopWorkbenchCsp(
  cloudOrigins: NormalizedCloudOriginConfig = DESKTOP_CLOUD_ORIGINS,
): string {
  const cloudCsp = buildDesktopWorkbenchCloudCspSources(cloudOrigins);
  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: ${cloudCsp.imgSrc.join(" ")}`,
    "media-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'none'",
    `frame-src http://127.0.0.1:* ${cloudCsp.frameSrc.join(" ")}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

const WORKBENCH_CSP = buildDesktopWorkbenchCsp(DESKTOP_CLOUD_ORIGINS);

let windows: WorkbenchWindowLifecycle | undefined;
let workerBridge: StudioWorkerBridge | null = null;
let activeGodotService: DesktopGodotService | null = null;
let activeAutoUpdater: DesktopAutoUpdater | null = null;
let gameServicesBroker: GameServicesBroker | null = null;
let gameServicesBrokerStartPromise: Promise<GameServicesBroker> | null = null;

async function getOrStartGameServicesBroker(): Promise<GameServicesBroker> {
  if (gameServicesBroker?.address) return gameServicesBroker;
  if (!gameServicesBrokerStartPromise) {
    gameServicesBrokerStartPromise = (async () => {
      const storageDir = path.join(app.getPath("userData"), "game-services");
      const broker = new GameServicesBroker({ storageDir });
      try {
        await broker.start();
      } catch (err) {
        await broker.stop().catch(() => {});
        throw err;
      }
      gameServicesBroker = broker;
      return broker;
    })().catch((err) => {
      gameServicesBrokerStartPromise = null;
      throw err;
    });
  }
  return gameServicesBrokerStartPromise;
}

async function stopGameServicesBroker(): Promise<void> {
  const pending = gameServicesBrokerStartPromise;
  gameServicesBrokerStartPromise = null;
  let startedBroker: GameServicesBroker | null = null;
  if (pending) {
    startedBroker = await pending.catch(() => null);
  }
  const broker = gameServicesBroker ?? startedBroker;
  gameServicesBroker = null;
  if (broker) {
    await broker.stop().catch(() => {});
  }
}

function isAllowedGameServicesRequestUrl(
  requestUrl: string,
  allowedOrigin: string | null,
): boolean {
  if (!allowedOrigin) return false;
  const allowed = URL.parse(allowedOrigin);
  if (
    !allowed ||
    (allowed.protocol !== "http:" && allowed.protocol !== "ws:") ||
    allowed.hostname !== "127.0.0.1" ||
    !allowed.port ||
    allowed.username !== "" ||
    allowed.password !== ""
  ) {
    return false;
  }
  const candidate = URL.parse(requestUrl);
  if (
    !candidate ||
    (candidate.protocol !== "http:" && candidate.protocol !== "ws:") ||
    candidate.hostname !== "127.0.0.1" ||
    candidate.port !== allowed.port ||
    candidate.username !== "" ||
    candidate.password !== ""
  ) {
    return false;
  }
  return true;
}

// Permission requests carry the frame URL but no gesture flag. Bind recent native
// input to the focused preview document, with one grant per capability per gesture.
export function installPreviewPermissions(workbench: Session, getActivePreviewOrigin: () => string | null) {
  let owner: WebContents | undefined;
  let gesture: { frame: WebFrameMain; expires: number; used: Set<string> } | undefined;
  const focusedPreview = (wc: WebContents) => {
    if (wc !== owner || wc.isDestroyed() || !wc.isFocused() || !isTrustedWorkbenchUrl(wc.getURL())) return;
    const frame = wc.focusedFrame;
    const origin = getActivePreviewOrigin();
    if (!origin || !frame || frame.parent !== wc.mainFrame || frame.origin !== origin) return;
    const url = URL.parse(frame.url);
    if (url?.protocol === "http:" && url.hostname === "127.0.0.1" && url.port &&
        !url.username && !url.password && url.origin === origin) return frame;
  };
  const allowed = (wc: WebContents | null, permission: string, details: { isMainFrame: boolean; requestingUrl?: string }) => {
    if (!wc || details.isMainFrame !== false || (permission !== "pointerLock" && permission !== "fullscreen")) return false;
    if (!gesture || performance.now() > gesture.expires || gesture.used.has(permission)) return false;
    const frame = focusedPreview(wc);
    return frame === gesture.frame && details.requestingUrl === frame.url;
  };
  workbench.setPermissionCheckHandler((wc, permission, origin, details) =>
    allowed(wc, permission, details) && URL.parse(origin)?.origin === getActivePreviewOrigin() &&
      (!details.embeddingOrigin || isTrustedWorkbenchUrl(details.embeddingOrigin)));
  workbench.setPermissionRequestHandler((wc, permission, cb, details) => {
    const grant = allowed(wc, permission, details);
    if (grant) gesture!.used.add(permission);
    cb(grant);
  });
  return (wc: WebContents) => {
    owner = wc;
    gesture = undefined;
    const clear = () => { if (owner === wc) gesture = undefined; };
    const record = () => {
      if (owner !== wc) return;
      const frame = focusedPreview(wc);
      gesture = frame ? { frame, expires: performance.now() + 750, used: new Set() } : undefined;
    };
    wc.on("before-mouse-event", (_, input) => {
      if (input.button !== "left") return;
      // The first press can focus the iframe between down and up.
      if (input.type === "mouseDown" || (input.type === "mouseUp" && !gesture)) record();
    });
    wc.on("before-input-event", (_, input) => {
      if (input.key === "Escape") clear();
      else if (input.type === "keyDown" && !input.isAutoRepeat && !input.control && !input.alt && !input.meta) record();
    });
    wc.on("did-start-navigation", clear);
    wc.on("blur", clear);
    wc.once("destroyed", () => {
      clear();
      if (owner === wc) owner = undefined;
    });
  };
}

function lockWorkbenchSession(
  workbench: Session,
  getActivePreviewOrigin: () => string | null,
  onBlocked?: (url: string) => void,
  getGameServicesGrant?: DesktopIpcController["getPreviewGameServicesGrant"],
  cloudOrigins: NormalizedCloudOriginConfig = DESKTOP_CLOUD_ORIGINS,
  getPendingPreviewOrigin: () => string | null = () => null,
) {
  const bindPreviewPermissions = installPreviewPermissions(workbench, getActivePreviewOrigin);
  const getScopedToken = (details: {
    url: string;
    initiatorOrigin?: string;
    resourceType: string;
    webContentsId?: number;
  }): string | null => {
    const mainWindow = windows?.current?.win;
    if (!mainWindow || mainWindow.isDestroyed() || details.webContentsId !== mainWindow.webContents.id) return null;
    if (details.resourceType !== "xhr" && details.resourceType !== "webSocket") return null;
    const grant = getGameServicesGrant?.(details.initiatorOrigin);
    return grant && isAllowedGameServicesRequestUrl(details.url, grant.baseUrl) ? grant.token : null;
  };
  workbench.webRequest.onBeforeRequest((details, callback) => {
    const { url } = details;
    const fromCloud = isDesktopCloudDocumentOrigin(details.initiatorOrigin, cloudOrigins);
    let allowed = url.startsWith("data:") || url.startsWith("blob:");
    if (!allowed && !fromCloud) {
      allowed = isTrustedWorkbenchUrl(url) || url.startsWith("devtools://");
      if (!allowed) {
        const previewOrigin = getActivePreviewOrigin();
        const pendingOrigin = getPendingPreviewOrigin();
        const requestOrigin = URL.parse(url)?.origin;
        allowed = previewOrigin !== null && requestOrigin === previewOrigin;
        if (!allowed && pendingOrigin !== null && requestOrigin === pendingOrigin) {
          allowed = details.initiatorOrigin === pendingOrigin ||
            (details.resourceType === "subFrame" && details.initiatorOrigin === WORKBENCH_ORIGIN);
        }
      }
      if (!allowed) allowed = getScopedToken(details) !== null;
    }
    if (!allowed) {
      allowed = isAllowedDesktopCloudRequest({ ...details, workbenchOrigin: WORKBENCH_ORIGIN, config: cloudOrigins });
    }
    if (!allowed) onBlocked?.(url);
    callback({ cancel: !allowed });
  });
  workbench.webRequest.onBeforeSendHeaders((details, callback) => {
    const token = getScopedToken(details);
    if (!token || details.method === "OPTIONS") {
      callback({});
      return;
    }
    const requestHeaders = Object.fromEntries(
      Object.entries(details.requestHeaders).filter(([name]) => name.toLowerCase() !== "authorization"),
    );
    requestHeaders.Authorization = `Bearer ${token}`;
    callback({ requestHeaders });
  });
  return bindPreviewPermissions;
}

function registerWorkbenchProtocol(
  workbench: Session,
  rendererDir: string,
  cloudOrigins: NormalizedCloudOriginConfig = DESKTOP_CLOUD_ORIGINS,
): void {
  const canonicalRendererDir = path.resolve(rendererDir);
  const workbenchCsp = cloudOrigins === DESKTOP_CLOUD_ORIGINS ? WORKBENCH_CSP : buildDesktopWorkbenchCsp(cloudOrigins);
  workbench.protocol.handle(WORKBENCH_SCHEME, async (request) => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== WORKBENCH_HOST || request.method !== "GET") {
        return new Response("Forbidden", { status: 403 });
      }
      const rawRel = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname).replace(
        /^\/+/,
        "",
      );
      if (rawRel.includes("..") || rawRel.includes("\\") || rawRel.includes("\0")) {
        return new Response("Forbidden", { status: 403 });
      }
      const candidate = path.resolve(canonicalRendererDir, rawRel);
      const rel = path.relative(canonicalRendererDir, candidate);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        return new Response("Forbidden", { status: 403 });
      }
      const st = await stat(candidate);
      if (!st.isFile()) {
        return new Response("Not Found", { status: 404 });
      }
      const ext = path.extname(candidate).toLowerCase();
      const contentType = RENDERER_MIME[ext] ?? "application/octet-stream";
      if (ext === ".mp4") {
        // Let Electron stream and seek within the packaged file, forwarding only byte ranges.
        const range = request.headers.get("range");
        const media = await net.fetch(pathToFileURL(candidate).href, {
          headers: range ? { Range: range } : {},
          signal: request.signal,
        });
        const headers = new Headers(media.headers);
        headers.set("content-type", contentType);
        headers.set("content-security-policy", workbenchCsp);
        headers.set("x-content-type-options", "nosniff");
        return new Response(media.body, { status: media.status, headers });
      }
      const body = await readFile(candidate);
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": contentType,
          "content-security-policy": workbenchCsp,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        },
      });
    } catch {
      return new Response("Not Found", { status: 404 });
    }
  });
}

function createWorkbenchWindow(params: {
  session: Session;
  preloadPath: string;
  showWindow: boolean;
  getAllowedPreviewOrigin: () => string | null;
  getPendingPreviewOrigin: () => string | null;
  cloudOrigins?: NormalizedCloudOriginConfig;
}): { win: BrowserWindow; titleBarOverlayEnabled: boolean } {
  const cloudOrigins = params.cloudOrigins ?? DESKTOP_CLOUD_ORIGINS;
  const platformChrome =
    process.platform === "darwin"
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: { x: 18, y: 14 },
        }
      : process.platform === "win32"
        ? {
            titleBarStyle: "hidden" as const,
            titleBarOverlay: {
              color: "#121212",
              symbolColor: "#ECECEC",
              height: 38,
            },
          }
        : {};

  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    show: params.showWindow,
    title: "VoxaGame",
    backgroundColor: "#121212",
    ...platformChrome,
    webPreferences: {
      preload: params.preloadPath,
      session: params.session,
      // Preserve the hardware compositor for Windows OSR while exercising Canvas2D.
      webgl: !FORCE_CANVAS2D,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
      spellcheck: false,
      ...(IS_ISOLATED_SMOKE ? { backgroundThrottling: false } : {}),
    },
  });

  // Strict popup, webview, navigation, and WebRTC IP handling lockdown
  win.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-attach-webview", (ev) => ev.preventDefault());
  win.webContents.on("will-navigate", (ev, navUrl) => {
    if (!isTrustedWorkbenchUrl(navUrl)) {
      ev.preventDefault();
    }
  });
  const guardFrameNavigation = (details: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>) => {
    if (details.isMainFrame) {
      if (!isTrustedWorkbenchUrl(details.url)) {
        details.preventDefault();
      }
      return;
    }
    if (details.url === "about:blank") return;
    const initiatorOrigin = details.initiator?.origin;
    const allowedPreview = params.getAllowedPreviewOrigin();
    const requestOrigin = URL.parse(details.url)?.origin;
    if (allowedPreview && requestOrigin === allowedPreview &&
        !isDesktopCloudDocumentOrigin(initiatorOrigin, cloudOrigins)) {
      return;
    }
    const pendingOrigin = params.getPendingPreviewOrigin();
    if (pendingOrigin && requestOrigin === pendingOrigin &&
        (initiatorOrigin === WORKBENCH_ORIGIN || initiatorOrigin === pendingOrigin)) return;
    if (!isAllowedDesktopCloudRequest({
      url: details.url,
      resourceType: "subFrame",
      method: "GET",
      initiatorOrigin,
      workbenchOrigin: WORKBENCH_ORIGIN,
      config: cloudOrigins,
    })) details.preventDefault();
  };
  win.webContents.on("will-frame-navigate", guardFrameNavigation);
  win.webContents.on("will-redirect", guardFrameNavigation);

  return { win, titleBarOverlayEnabled: Boolean(platformChrome.titleBarOverlay) };
}

async function bootstrapDesktopApp(): Promise<void> {
  const paths = resolveDesktopRuntimePaths({ moduleUrl: import.meta.url });
  let noviceHarness: typeof import("./novice-journey-smoke.js") | undefined;
  if (IS_NOVICE_JOURNEY || IS_NOVICE_STARTUP_PROBE) {
    const userData = process.env.PRESSMAKE_USER_DATA_DIR;
    if (!userData || !path.isAbsolute(userData) || path.basename(userData) !== "userData" ||
        !process.env.PRESSMAKE_MANAGED_PROJECTS_ROOT || !process.env.PRESSMAKE_SMOKE_OUT ||
        (IS_NOVICE_JOURNEY && IS_NOVICE_STARTUP_PROBE)) {
      throw new Error("Novice verification requires a single mode and an isolated runner profile");
    }
    // The opt-in runner places its bundle beside the temporary profile. Keep it
    // out of main.mjs and out of the shipped app, including when esbuild bundles Main.
    const harnessUrl = pathToFileURL(path.join(path.dirname(userData), "novice-journey-smoke.mjs")).href;
    noviceHarness = await import(harnessUrl);
  }
  const noviceOutboundGuard = noviceHarness?.installNoviceOfflineGuard();

  if (paths.artKitDir && !process.env.PRESSMAKE_ART_KIT_DIR) {
    process.env.PRESSMAKE_ART_KIT_DIR = paths.artKitDir;
  }
  if (paths.kitbashScriptPath && !process.env.PRESSMAKE_KITBASH_SCRIPT) {
    process.env.PRESSMAKE_KITBASH_SCRIPT = paths.kitbashScriptPath;
  }

  const workbenchPartition = IS_ISOLATED_SMOKE
    ? "pressmake-workbench-smoke"
    : "persist:pressmake-workbench";
  const workbench = session.fromPartition(workbenchPartition, { cache: false });
  const cloudOrigins = resolveDesktopCloudOriginConfigFromEnv(process.env);
  const blockedWorkbenchRequests = new Set<string>();
  const bindPreviewPermissions = lockWorkbenchSession(
    workbench,
    () => windows?.current?.ipc.getActivePreviewOrigin() ?? null,
    IS_SMOKE_TEST ? (url) => { blockedWorkbenchRequests.add(url); } : undefined,
    (origin) => windows?.current?.ipc.getPreviewGameServicesGrant(origin) ?? null,
    cloudOrigins,
    () => windows?.current?.ipc.getPendingPreviewOrigin() ?? null,
  );
  registerWorkbenchProtocol(workbench, paths.rendererDir, cloudOrigins);

  const secretStore = createElectronSecretStore();
  const cloudSecretStore = createElectronSecretStore(
    path.join(app.getPath("userData"), CLOUD_SESSION_STORAGE_FILENAME),
    true,
  );
  const godotService = new DesktopGodotService(
    path.join(app.getPath("userData"), "engine-settings.json"),
  );
  activeGodotService = godotService;
  const userLibraryDir = path.join(app.getPath("userData"), "library");
  const aiRuntime = new DesktopAiRuntime(secretStore, {
    libraryRoots: [
      userLibraryDir,
      path.join(paths.enginesOptions.phaser!.templatesDir!, "pixel-dash", "assets"),
      path.join(paths.enginesOptions.three!.templatesDir!, "reedlight-post", "assets"),
      path.join(paths.enginesOptions.godot!.templatesDir!, "lantern-hopper", "assets"),
    ],
    godotToolsProvider: (workspaceDir, signal) => ({
      probeStatus: () => godotService.probeStatus(),
      runHeadless: async (opts) => {
        const status = await godotService.probeStatus();
        if (!status.found || !status.executablePath) {
          return {
            ok: false,
            exitCode: -1,
            errors: [status.details || "Godot 4.3+ executable not found"],
            stdout: "",
            stderr: "",
          };
        }
        return runGodotHeadless(status.executablePath, workspaceDir, {
          ...(opts?.quitAfterFrames !== undefined ? { frames: opts.quitAfterFrames } : {}),
          ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          ...(signal ? { signal } : {}),
        });
      },
      exportWeb: async (opts) => {
        const status = await godotService.probeStatus();
        if (!status.found || !status.executablePath || !status.webTemplatesInstalled) {
          return {
            ok: false,
            errors: [status.details || "Godot 4 Web export environment not ready"],
          };
        }
        const tmpOut = path.join(os.tmpdir(), `pm-godot-tool-exp-${randomUUID()}`);
        try {
          const res = await exportGodotWeb(status.executablePath, workspaceDir, tmpOut, {
            ...(status.templatesFolder ? { templatesFolder: status.templatesFolder } : {}),
            ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
            ...(signal ? { signal } : {}),
          });
          return { ok: res.exitCode === 0, exitCode: res.exitCode, errors: res.errors, durationMs: res.durationMs };
        } finally {
          await rm(tmpOut, { recursive: true, force: true }).catch(() => {});
        }
      },
    }),
  });
  const savedGodotPath = await godotService.getSavedGodotPath();
  if (quittingAppConfirmed || quittingAppInProgress) return;
  const effectiveEnginesOptions = {
    ...paths.enginesOptions,
    extensionStoreDir: path.join(app.getPath("userData"), "approved-extensions"),
    godot: {
      ...paths.enginesOptions.godot,
      ...(savedGodotPath ? { godotPath: savedGodotPath } : {}),
    },
  };
  const playtest = new ElectronPlaytestRunner({ forceCanvas2d: FORCE_CANVAS2D });
  const sharedVerificationTransport = createElectronSharedVerificationTransport({
    forceCanvas2d: FORCE_CANVAS2D,
  });
  const worker = new StudioWorkerBridge({
    workerEntryPath: IS_NOVICE_JOURNEY && noviceHarness
      ? await noviceHarness.prepareNoviceWorkerEntry(paths.workerEntryPath)
      : paths.workerEntryPath,
    ...(paths.driveHelperPath ? { driveHelperPath: paths.driveHelperPath } : {}),
    ...(paths.studioSkillsDir ? { studioSkillsDir: paths.studioSkillsDir } : {}),
    engineOptions: paths.engineOptions,
    enginesOptions: effectiveEnginesOptions,
    playtest,
    sharedVerificationTransport,
    createPlaySessionManager: (onClosed) => playtest.createPlaySessionManager(onClosed),
    libraryRoots: aiRuntime.getLibraryRoots(),
    aiRuntime,
  });
  workerBridge = worker;
  await worker.start();
  if (quittingAppConfirmed || quittingAppInProgress) return;

  const managedProjectsRoot = process.env.PRESSMAKE_MANAGED_PROJECTS_ROOT
    ? path.resolve(process.env.PRESSMAKE_MANAGED_PROJECTS_ROOT)
    : path.join(app.getPath("documents"), "PressMakeProjects");

  const autoUpdater = new DesktopAutoUpdater({
    currentVersion: typeof app.getVersion === "function" ? app.getVersion() : APP_VERSION_FALLBACK,
    isPackaged: paths.isPackaged,
    settingsFilePath: path.join(app.getPath("userData"), UPDATER_SETTINGS_FILENAME),
    offlineVerification: Boolean(noviceOutboundGuard),
    isCreationBusy: () => Boolean(windows?.current?.ipc.hasActiveMutatingTurn() || worker.hasActiveCreationWork()),
    prepareForQuitAndInstall: async () => {
      quittingAppConfirmed = true;
      await stopDesktopServices();
    },
  });
  activeAutoUpdater = autoUpdater;

  const lifecycle: WorkbenchWindowLifecycle = new WorkbenchWindowLifecycle({
    platform: process.platform,
    interactive: IS_INTERACTIVE,
    isQuitting: () => quittingAppConfirmed || quittingAppInProgress,
    create: () => {
      const { win, titleBarOverlayEnabled } = createWorkbenchWindow({
        session: workbench,
        preloadPath: paths.preloadPath,
        showWindow: IS_INTERACTIVE || IS_NOVICE_STARTUP_PROBE,
        getAllowedPreviewOrigin: () => lifecycle.current?.ipc.getActivePreviewOrigin() ?? null,
        getPendingPreviewOrigin: () => lifecycle.current?.ipc.getPendingPreviewOrigin() ?? null,
        cloudOrigins,
      });
      bindPreviewPermissions(win.webContents);
      const ipc = registerDesktopIpc({
        mainWindow: win,
        titleBarOverlayEnabled,
        worker,
        secretStore,
        cloudSecretStore,
        aiRuntime,
        godotService,
        autoUpdater,
        managedProjectsRoot,
        offlineVerification: Boolean(noviceOutboundGuard),
        isPackaged: paths.isPackaged,
        ...(paths.driveHelperPath ? { driveHelperPath: paths.driveHelperPath } : {}),
        ...(paths.mcpCliPath ? { mcpCliPath: paths.mcpCliPath } : {}),
        getGameServicesBroker: getOrStartGameServicesBroker,
      });
      return { win, ipc };
    },
    onLoaded: ({ win, ipc }) => {
      if (!IS_ISOLATED_SMOKE) void ipc.probeGodotOnStartup().catch(() => {});
      if (!IS_INTERACTIVE) return;
      try {
        const stopDevReload = watchWorkbenchDevReload({
          isPackaged: app.isPackaged,
          envFlag: process.env.PRESSMAKE_DEV_UI_WATCH,
          rendererDir: paths.rendererDir,
          onReload: () => {
            if (lifecycle.current?.win === win && !lifecycle.pendingClose &&
                !win.isDestroyed() && isTrustedWorkbenchUrl(win.webContents.getURL())) {
              win.webContents.reloadIgnoringCache();
            }
          },
        });
        if (stopDevReload) win.once("closed", stopDevReload);
      } catch (error) {
        console.warn("[workbench] could not start renderer reload watch:", error);
      }
    },
    confirmClose: async ({ win, ipc }) => {
      if (ipc.hasActiveMutatingTurn() && !win.isDestroyed()) {
        const { response } = await dialog.showMessageBox(win, {
          type: "warning",
          buttons: ["继续等待完成", "中止任务并关闭"],
          defaultId: 0,
          cancelId: 0,
          title: "AI 修改任务仍在运行",
          message: "当前有正在生成的游戏修改任务",
          detail: "现在关闭将中断本轮修改。已保存的版本不会丢失，下次打开项目可一键重试原提示词。",
        });
        return response === 1;
      }
      return true;
    },
    closeProject: async () => {
      await Promise.allSettled([
        godotService.cancelInstall(),
        godotService.stopEditorsForProject(),
        worker.call("closeProject"),
        stopGameServicesBroker(),
      ]);
    },
  });
  windows = lifecycle;
  await lifecycle.start();
  if (IS_INTERACTIVE) {
    if (!quittingAppConfirmed && !quittingAppInProgress && process.env.PRESSMAKE_LOCAL_PROVIDER_BRIDGE === "1") {
      const bridge = await startLocalProviderBridge({
        userData: app.getPath("userData"), secretStore, getSettings: () => aiRuntime.getSettings(),
      }).catch(() => undefined);
      if (shutdown) bridge?.close();
      else providerBridge = bridge;
    }
    if (!quittingAppConfirmed && !quittingAppInProgress) void autoUpdater.start().catch(() => {});
    return;
  }

  if (!lifecycle.current) return;
  const { win, ipc: ipcController } = lifecycle.current;
  if (noviceHarness && noviceOutboundGuard) {
    let ok: boolean;
    try {
      const report = IS_NOVICE_STARTUP_PROBE ? await noviceHarness.runNoviceStartupProbe({ win }) : await noviceHarness.runNoviceJourneySmoke({
        win,
        worker,
        aiRuntime,
        outboundGuard: noviceOutboundGuard,
      });
      ipcController.dispose();
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.destroy();
      }
      await Promise.all([stopGameServicesBroker(), godotService.dispose(), worker.stop()]);
      await workbench.closeAllConnections();
      ok = noviceHarness.writeNoviceReport(report, noviceOutboundGuard);
    } finally {
      noviceOutboundGuard.dispose();
    }
    app.exit(ok ? 0 : 1);
    return;
  }

  if (IS_GPU_PROBE_SMOKE) {
    const { runGpuPathProbeSmoke } = await import("./packaged-smoke.js");
    await runGpuPathProbeSmoke({ win, worker });
    await stopGameServicesBroker();
    await worker.stop();
    app.exit(process.exitCode ? 1 : 0);
    return;
  }

  if (IS_SMOKE_TEST) {
    const { runPackagedSmokeVerification } = await import("./packaged-smoke.js");
    await runPackagedSmokeVerification({
      win,
      worker,
      ipc: ipcController,
      secretStore,
      isPackaged: paths.isPackaged,
      playtest,
      aiRuntime,
      preloadPath: paths.preloadPath,
      rendererDir: paths.rendererDir,
      ...(paths.driveHelperPath ? { driveHelperPath: paths.driveHelperPath } : {}),
      managedProjectsRoot,
      blockedWorkbenchRequests,
      forceCanvas2d: FORCE_CANVAS2D,
      hasActiveGameServicesBroker: () => Boolean(gameServicesBroker?.address),
      redactSensitiveText: redactMediaProviderText,
      lockWorkbenchSession,
      registerWorkbenchProtocol,
      registerDesktopIpc,
    });
    await stopGameServicesBroker();
    await worker.stop();
    app.exit(process.exitCode ? 1 : 0);
  }
}

if (process.platform === "darwin") app.on("activate", () => windows?.activate());
app.on("second-instance", () => windows?.activate());

let quittingAppConfirmed = false;
let quittingAppInProgress = false;
let shutdown: Promise<void> | undefined;
let providerBridge: Awaited<ReturnType<typeof startLocalProviderBridge>> | undefined;

// Both app.quit() and the updater can re-enter before-quit after cleanup.
function stopDesktopServices(workerDeadlineMs?: number): Promise<void> {
  return shutdown ??= (async () => {
    providerBridge?.close();
    windows?.dispose();
    const workers = Promise.allSettled([workerBridge?.stop(), stopGameServicesBroker()]);
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.allSettled([
        activeGodotService?.dispose(),
        workerDeadlineMs === undefined ? workers : Promise.race([
          workers,
          new Promise<void>((resolve) => { deadline = setTimeout(resolve, workerDeadlineMs); }),
        ]),
      ]);
    } finally {
      clearTimeout(deadline);
    }
  })();
}

app.on("before-quit", (ev) => {
  if (quittingAppConfirmed || IS_ISOLATED_SMOKE || IS_NOVICE_STARTUP_PROBE) {
    void stopDesktopServices();
    return;
  }
  ev.preventDefault();
  if (quittingAppInProgress) return;
  quittingAppInProgress = true;
  void (async () => {
    try {
      // Wait for a close dialog, but do not block quit on a draining worker.
      if (windows?.current && windows.pendingClose) await windows.pendingClose;
      const mainWindow = windows?.current?.win;
      if (windows?.current?.ipc.hasActiveMutatingTurn() && mainWindow && !mainWindow.isDestroyed()) {
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: "warning",
          buttons: ["继续等待完成", "中止任务并退出"],
          defaultId: 0,
          cancelId: 0,
          title: "AI 修改任务仍在运行",
          message: "当前有正在生成的游戏修改任务",
          detail: "现在退出将中断本轮修改。已保存的版本不会丢失，下次打开项目可一键重试原提示词。",
        });
        if (response !== 1) {
          quittingAppInProgress = false;
          return;
        }
      }
      await stopDesktopServices(3_000);
    } catch {
      // Preserve quit even if the confirmation dialog fails.
    }
    quittingAppConfirmed = true;
    app.quit();
  })();
});

app.on("will-quit", () => {
  quittingAppConfirmed = true;
  activeAutoUpdater?.dispose();
  void stopDesktopServices();
});

app.on("window-all-closed", () => {
  if (IS_NOVICE_JOURNEY || IS_NOVICE_STARTUP_PROBE) return;
  if (process.platform !== "darwin") app.quit();
});

void app.whenReady().then(async () => {
  try {
    await bootstrapDesktopApp();
  } catch (err) {
    console.error("VoxaGame Desktop fatal startup error:", err);
    if ((IS_ISOLATED_SMOKE || IS_NOVICE_STARTUP_PROBE) && process.env.PRESSMAKE_SMOKE_OUT) {
      await writeFile(
        process.env.PRESSMAKE_SMOKE_OUT,
        JSON.stringify({ ok: false, error: err instanceof Error ? err.stack || err.message : String(err) }, null, 2),
        "utf8",
      ).catch(() => {});
    }
    app.exit(1);
  }
});

// Keep IPC_CHANNELS referenced for tree-shaking clarity
void IPC_CHANNELS;
