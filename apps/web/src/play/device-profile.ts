import type { PlayManifest } from "@pressmake/cloud-contract";
import type { PlayCardFraming, PlayDeviceProfile, PlayNetworkHealth } from "./types.js";

export interface DeviceEnvironmentSnapshot {
  readonly width: number;
  readonly height: number;
  readonly coarsePointer: boolean;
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
  const isTouch = env.coarsePointer || env.maxTouchPoints > 0;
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
  return detectDeviceProfile({ width, height, coarsePointer, maxTouchPoints });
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
    hidden: overrides.hidden ?? doc.visibilityState === "hidden",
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
