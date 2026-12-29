import type { PlayManifest } from "@pressmake/cloud-contract";
import type { PlayCardFraming, PlayDeviceProfile, PlayNetworkHealth } from "./types.js";

export interface DeviceEnvironmentSnapshot {
  readonly width: number;
  readonly height: number;
  readonly coarsePointer: boolean;
  readonly finePointer?: boolean;
  readonly hover?: boolean;
  readonly maxTouchPoints: number;
}

interface NavigatorConnectionLike {
  readonly saveData?: boolean;
  readonly effectiveType?: string;
  readonly downlink?: number;
}

interface NavigatorWithConnection {
  readonly maxTouchPoints?: number;
  readonly connection?: NavigatorConnectionLike;
}

export function detectDeviceProfile(env: DeviceEnvironmentSnapshot): PlayDeviceProfile {
  if (env.finePointer && env.hover) return "desktop_pointer";
  const isTouch = env.coarsePointer || (env.maxTouchPoints > 0 && !env.hover);
  if (!isTouch) {
    return "desktop_pointer";
  }
  return env.width > env.height ? "touch_landscape" : "touch_portrait";
}

export function readBrowserDeviceProfile(win: Window): PlayDeviceProfile {
  const width = Math.max(1, Math.round(win.innerWidth || win.screen?.width || 1280));
  const height = Math.max(1, Math.round(win.innerHeight || win.screen?.height || 720));
  const coarsePointer =
    typeof win.matchMedia === "function" ? win.matchMedia("(pointer: coarse)").matches : false;
  const nav = win.navigator as NavigatorWithConnection | undefined;
  const maxTouchPoints = typeof nav?.maxTouchPoints === "number" ? nav.maxTouchPoints : 0;
  return detectDeviceProfile({ width, height, coarsePointer, maxTouchPoints,
    finePointer: !!win.matchMedia?.("(pointer: fine)").matches,
    hover: !!win.matchMedia?.("(hover: hover)").matches });
}

export function browserGraphics(doc: Document): string[] {
  const supported = ["canvas2d"];
  const canvas = doc.createElement("canvas");
  try {
    const gl = canvas.getContext?.("webgl2") ?? canvas.getContext?.("webgl");
    if (gl) {
      supported.push("webgl");
      if ("texStorage2D" in gl) supported.push("webgl2");
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
  } catch { /* GPU contexts may be disabled by the host. */ }
  return supported;
}

// Only bind the actual playable area. Pin this exact string through pagination.
export function browserFilters(win: Window, url: URL, graphics: string[], area?: DOMRect): string {
  const query = url.searchParams;
  const filters = new URLSearchParams();
  if (query.has("featured")) filters.set("featured", query.get("featured")!);
  for (const [key, value] of [["width", area?.width || win.innerWidth], ["height", area?.height || win.innerHeight],
    ["touchPoints", win.navigator.maxTouchPoints || 0]] as const) {
    const limit = Number(query.get(key) ?? value);
    filters.set(key, String(Math.max(key === "touchPoints" ? 0 : 1, Math.floor(Math.min(limit, value)))));
  }
  const requested = query.get("graphics")?.split(",");
  filters.set("graphics", graphics.filter(g => !requested || requested.includes(g)).join(",") || "none");
  if (query.has("features")) filters.set("features", query.get("features")!);
  return filters.toString();
}

export function readBrowserNetworkHealth(
  win: Window,
  doc: Document,
  overrides: Partial<PlayNetworkHealth> = {},
): PlayNetworkHealth {
  const nav = win.navigator as NavigatorWithConnection | undefined;
  const conn = nav?.connection;
  const effectiveType =
    overrides.effectiveType ??
    (typeof conn?.effectiveType === "string" ? conn.effectiveType : undefined);
  const downlinkMbps =
    overrides.downlinkMbps ??
    (typeof conn?.downlink === "number" && Number.isFinite(conn.downlink)
      ? conn.downlink
      : undefined);
  return {
    saveData: overrides.saveData ?? Boolean(conn?.saveData),
    ...(effectiveType !== undefined ? { effectiveType } : {}),
    ...(downlinkMbps !== undefined ? { downlinkMbps } : {}),
    lowBattery: overrides.lowBattery ?? false,
    hidden: overrides.hidden ?? doc.visibilityState !== "visible",
    contextLostCount: overrides.contextLostCount ?? 0,
    recentlyRecovered: overrides.recentlyRecovered ?? false,
  };
}

export function isSlowConnection(health: PlayNetworkHealth): boolean {
  if (health.effectiveType === "slow-2g" || health.effectiveType === "2g" || health.effectiveType === "3g") {
    return true;
  }
  if (health.downlinkMbps !== undefined && health.downlinkMbps < 1.5) {
    return true;
  }
  return false;
}

export function computeCardFraming(manifest?: PlayManifest | null): PlayCardFraming {
  const aspectRatio = manifest?.splash.aspectRatio ?? 16 / 9;
  const focalPoint = manifest?.splash.focalPoint ?? { x: 0.5, y: 0.5 };
  const fit = manifest?.fit ?? "contain";
  const xPct = Math.round(Math.min(1, Math.max(0, focalPoint.x)) * 100);
  const yPct = Math.round(Math.min(1, Math.max(0, focalPoint.y)) * 100);
  return {
    aspectRatio,
    focalPoint,
    fit,
    objectPosition: `${xPct}% ${yPct}%`,
  };
}
