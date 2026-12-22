/**
 * Runespire Vale (圣符峡谷) — PressMake Platform Bridge, Bilingual Sync,
 * Dormant Workbench Preview Bridge, Clean-Cover Handshake & Deterministic Capture Hook
 */

import { createStageDirectEditBridge } from "@pressmake/game-sdk";
import type { RunespireAudioTelemetry } from "../audio/synth.ts";
import { normalizeLocale, resolveInitialLocale, subscribeLocaleChange } from "../i18n.ts";
import type {
  ActiveAimPreview,
  HudSnapshot,
  Locale,
  RenderSnapshot,
  ScreenPoint,
  UnitEntity,
} from "../types.ts";

export const TRUSTED_WORKBENCH_ORIGIN = "pressmake://workbench" as const;

export const CLEAN_COVER_EVENTS = Object.freeze({
  requestHideHud: "pressmake:capture-clean-cover" as const,
  ackHudHidden: "pressmake:capture-clean-cover:ready" as const,
  restoreHud: "pressmake:capture-clean-cover:restore" as const,
});

export type GameMode = "lobby" | "playing" | "ended";

export interface TuningSpecLike {
  readonly key: string;
  readonly type: "number" | "boolean";
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
}

export interface RunespireTuningValues {
  cameraPitchDeg: number;
  cameraDistance: number;
  paceIndex: number;
  difficultyIndex: number;
  floatingJoystick: boolean;
  targetPriorityIndex: number;
  highShadows: boolean;
  smartCast: boolean;
}

export interface ParsedUrlOptions {
  readonly seed: number;
  readonly sceneId: string;
  readonly locale: Locale;
  readonly pmBridge: boolean;
  readonly captureMode: boolean;
  readonly autoStart: boolean;
  readonly heroId: string | null;
}

export interface ProjectedObjectRef {
  readonly sceneId: string;
  readonly objectId: string;
  readonly kind: string;
  readonly label: string;
  readonly screenBounds?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
}

export interface RectSummary {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly visible: boolean;
}

export interface UiLayoutReport {
  readonly viewport: {
    readonly width: number;
    readonly height: number;
    readonly dpr: number;
    readonly scrollWidth: number;
    readonly scrollHeight: number;
    readonly horizontalOverflow: boolean;
  };
  readonly mode: GameMode;
  readonly locale: Locale;
  readonly activePanel: string | null;
  readonly controls: Readonly<Record<string, RectSummary | null>>;
}

export interface PressMakeBridgeDeps {
  readonly getMode: () => GameMode;
  readonly getSceneId: () => string;
  readonly getSeed: () => number;
  readonly getTick: () => number;
  readonly getLocale: () => Locale;
  readonly setLocale: (locale: Locale) => void;
  readonly isReady: () => boolean;
  readonly isPaused: () => boolean;
  readonly getHudSnapshot: () => HudSnapshot;
  readonly getRenderSnapshot: () => RenderSnapshot;
  readonly getActiveAimPreview: () => ActiveAimPreview | null;
  readonly getActivePanel: () => "shop" | "growth" | "scoreboard" | "pause" | "guide" | null;
  readonly getAudioTelemetry: () => RunespireAudioTelemetry;
  readonly worldToScreen: (x: number, y: number, z: number) => ScreenPoint;
  readonly getTuning: () => RunespireTuningValues;
  readonly applyTuningPatch: (patch: Record<string, unknown>) => RunespireTuningValues;
  readonly tuningSpecs: readonly TuningSpecLike[];
  readonly restart: (options?: { seed?: number; heroId?: string; autoPlay?: boolean; toLobby?: boolean }) => void;
  readonly startMatch: (heroId?: string) => void;
  readonly setAutomaticStep: (enabled: boolean) => void;
  readonly stepTicks: (ticks: number) => void;
  readonly advanceSec: (sec: number) => void;
  readonly seekSec: (sec: number) => void;
  readonly freeze: () => void;
  readonly unfreeze: () => void;
  readonly setAimPreview: (slot: number, dirX: number, dirZ: number, canceling?: boolean) => void;
  readonly openShop: () => void;
  readonly closeOverlays: () => void;
  readonly openScoreboard: () => void;
  readonly focusMidlaneClash: () => void;
  readonly focusCamera?: (x: number, z: number, zoom?: number) => void;
  readonly enterCleanCover: () => void;
  readonly restoreCleanCover: () => void;
  readonly clearInputs: () => void;
  readonly suspendAudio: () => void;
  readonly isCleanCoverActive: () => boolean;
  readonly getRenderedHeroModels?: () => ReadonlyArray<{
    readonly id: number;
    readonly variantKey: string;
    readonly rigName: string;
  }>;
  readonly getRendererMemoryInfo?: () => {
    readonly geometries: number;
    readonly textures: number;
  };
}

interface BridgeHandshakeMeta {
  readonly protocolVersion: 1;
  readonly nonce: string;
  readonly parentOrigin: string;
}

const PROJECTION_INTERVAL_MS = 80;
const PICK_HIT_PADDING = 0.018;
const CLEAN_COVER_WATCHDOG_MS = 3200;

export function parseUrlOptions(): ParsedUrlOptions {
  const params =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search)
      : new URLSearchParams();
  const rawSeed = params.get("seed");
  const parsedSeed = rawSeed !== null && rawSeed.trim() !== "" ? Number(rawSeed) : NaN;
  const seed = Number.isSafeInteger(parsedSeed) && parsedSeed > 0 ? parsedSeed : 20261213;
  const sceneId = params.get("scene")?.trim() || "runespire-vale";
  const locale = resolveInitialLocale();
  const pmBridge = params.get("pm_bridge") === "1";
  const captureMode = params.get("capture") === "1";
  const autoStart = params.get("autostart") === "1" || params.get("play") === "1";
  const heroId = params.get("hero")?.trim() || null;

  return { seed, sceneId, locale, pmBridge, captureMode, autoStart, heroId };
}

function isLocalPreviewBridgeHost(hostname: string): boolean {
  return (
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost")
  );
}

function isCleanCoverParentOrigin(origin: string, localOrigin: string | undefined): boolean {
  if (origin === TRUSTED_WORKBENCH_ORIGIN) return true;
  if (!origin || origin === "null") return true;
  if (origin === localOrigin) return true;
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      isLocalPreviewBridgeHost(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function measureElement(selector: string): RectSummary | null {
  if (typeof document === "undefined") return null;
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) return null;
  const style = window.getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  const visible =
    style.display !== "none" &&
    style.visibility !== "hidden" &&
    Number(style.opacity || "1") > 0.01 &&
    rect.width > 0 &&
    rect.height > 0;
  return {
    x: Math.round(rect.left * 10) / 10,
    y: Math.round(rect.top * 10) / 10,
    width: Math.round(rect.width * 10) / 10,
    height: Math.round(rect.height * 10) / 10,
    visible,
  };
}

function projectUnitBounds(
  unit: UnitEntity,
  sceneId: string,
  objectId: string,
  label: string,
  worldToScreen: (x: number, y: number, z: number) => ScreenPoint,
): ProjectedObjectRef | null {
  if (unit.dead || !unit.visibleToPlayer) return null;
  const w = Math.max(1, window.innerWidth || 1280);
  const h = Math.max(1, window.innerHeight || 720);
  const sp = worldToScreen(unit.x, unit.y + 1.0, unit.z);
  if (!sp.visible || !Number.isFinite(sp.x) || !Number.isFinite(sp.y)) return null;
  const halfPx = unit.kind === "core" ? 44 : unit.kind === "tower" ? 32 : 24;
  if (sp.x + halfPx <= 0 || sp.x - halfPx >= w || sp.y + halfPx <= 0 || sp.y - halfPx >= h) {
    return null;
  }
  const x1 = Math.max(0, Math.min(1, (sp.x - halfPx) / w));
  const y1 = Math.max(0, Math.min(1, (sp.y - halfPx) / h));
  const x2 = Math.max(0, Math.min(1, (sp.x + halfPx) / w));
  const y2 = Math.max(0, Math.min(1, (sp.y + halfPx) / h));
  const nw = x2 - x1;
  const nh = y2 - y1;
  if (nw <= 0.001 || nh <= 0.001) return null;
  return {
    sceneId,
    objectId,
    kind: unit.kind === "hero" && (unit as { isPlayer?: boolean }).isPlayer ? "player" : unit.kind,
    label,
    screenBounds: { x: x1, y: y1, w: nw, h: nh },
  };
}

function collectProjectedObjects(deps: PressMakeBridgeDeps): ProjectedObjectRef[] {
  const snap = deps.getRenderSnapshot();
  const sceneId = deps.getSceneId();
  const out: ProjectedObjectRef[] = [];

  for (const hero of snap.heroes) {
    const ref = projectUnitBounds(
      hero,
      sceneId,
      hero.isPlayer ? "player-hero" : `hero-${hero.id}`,
      hero.heroId,
      deps.worldToScreen,
    );
    if (ref) out.push(ref);
  }
  for (const tower of snap.towers) {
    const ref = projectUnitBounds(
      tower,
      sceneId,
      `tower-${tower.id}`,
      `${tower.team}-tower-L${tower.lane}-T${tower.tier}`,
      deps.worldToScreen,
    );
    if (ref) out.push(ref);
  }
  for (const core of snap.cores) {
    const ref = projectUnitBounds(
      core,
      sceneId,
      `core-${core.team}`,
      `${core.team}-core`,
      deps.worldToScreen,
    );
    if (ref) out.push(ref);
  }
  return out;
}

function hitTestObjects(
  objects: readonly ProjectedObjectRef[],
  normX: number,
  normY: number,
): ProjectedObjectRef | null {
  if (!Number.isFinite(normX) || !Number.isFinite(normY)) return null;
  if (normX < 0 || normX > 1 || normY < 0 || normY > 1) return null;
  const hits: Array<{ obj: ProjectedObjectRef; exact: boolean; area: number; distSq: number }> = [];
  for (const obj of objects) {
    const b = obj.screenBounds;
    if (!b || b.w <= 0 || b.h <= 0) continue;
    const exact = normX >= b.x && normX <= b.x + b.w && normY >= b.y && normY <= b.y + b.h;
    const padded =
      exact ||
      (normX >= b.x - PICK_HIT_PADDING &&
        normX <= b.x + b.w + PICK_HIT_PADDING &&
        normY >= b.y - PICK_HIT_PADDING &&
        normY <= b.y + b.h + PICK_HIT_PADDING);
    if (!padded) continue;
    const cx = b.x + b.w * 0.5;
    const cy = b.y + b.h * 0.5;
    hits.push({
      obj,
      exact,
      area: b.w * b.h,
      distSq: (normX - cx) ** 2 + (normY - cy) ** 2,
    });
  }
  if (hits.length === 0) return null;
  hits.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    if (a.obj.kind === "player" && b.obj.kind !== "player") return -1;
    if (b.obj.kind === "player" && a.obj.kind !== "player") return 1;
    if (Math.abs(a.area - b.area) > 1e-6) return a.area - b.area;
    return a.distSq - b.distSq;
  });
  return hits[0]!.obj;
}

export function initDormantPreviewBridge(deps: PressMakeBridgeDeps): () => void {
  if (typeof window === "undefined") return () => {};
  const isFramed = Boolean(window.parent && window.parent !== window);
  const query = new URLSearchParams(window.location.search);
  if (!isFramed || !isLocalPreviewBridgeHost(window.location.hostname) || query.get("pm_bridge") !== "1") {
    return () => {};
  }

  let disposed = false;
  let activePort: MessagePort | null = null;
  let projTimer: number | null = null;
  let meta: BridgeHandshakeMeta | null = null;
  let selectedObjectId: string | null = null;

  const stopPort = () => {
    if (projTimer !== null) {
      window.clearInterval(projTimer);
      projTimer = null;
    }
    if (activePort) {
      activePort.onmessage = null;
      activePort.close();
      activePort = null;
    }
  };

  const tuning = createStageDirectEditBridge({
    getObjects: () => [],
    applyInitialEditableDocument: false,
    tuningSpecs: deps.tuningSpecs,
    getTuning: () => ({ ...deps.getTuning() }),
    onLiveTuningPatch: (patch) => {
      deps.applyTuningPatch(patch as Record<string, unknown>);
    },
  });

  const cleanup = () => {
    disposed = true;
    tuning.dispose();
    window.removeEventListener("message", onWindowMessage);
    window.removeEventListener("pagehide", cleanup);
    stopPort();
  };

  const buildProjection = () => {
    const hud = deps.getHudSnapshot();
    const mode = deps.getMode();
    return {
      appliedRevision: tuning.getAppliedRevision(),
      type: "pm:bridge:projection",
      protocolVersion: 1,
      phase: mode === "lobby" ? "menu" : mode === "ended" ? "ended" : deps.isPaused() ? "paused" : "playing",
      mode,
      tick: deps.getTick(),
      seed: deps.getSeed(),
      sceneId: deps.getSceneId(),
      score: hud.scores[0],
      hull: Math.round(hud.player.hp),
      maxHull: Math.round(hud.player.maxHp),
      selectedObjectId,
      viewport: {
        cssWidth: window.innerWidth,
        cssHeight: window.innerHeight,
        dpr: window.devicePixelRatio || 1,
      },
      objects: collectProjectedObjects(deps),
    };
  };

  const pushProjection = () => {
    if (!activePort || disposed || !deps.isReady()) return;
    activePort.postMessage(buildProjection());
  };

  const handlePortMessage = (ev: MessageEvent) => {
    if (disposed || !activePort) return;
    const msg = ev.data as Record<string, unknown> | null;
    if (!msg || typeof msg !== "object") return;
    const reqId = typeof msg.reqId === "string" ? msg.reqId : undefined;

    if (tuning.handleTuningMessage(msg, activePort, buildProjection)) return;

    if (msg.type === "pm:bridge:pick") {
      const normX = typeof msg.normX === "number" ? msg.normX : Number.NaN;
      const normY = typeof msg.normY === "number" ? msg.normY : Number.NaN;
      const objects = collectProjectedObjects(deps);
      const hit = hitTestObjects(objects, normX, normY);
      selectedObjectId = hit?.objectId ?? null;
      activePort.postMessage({ type: "pm:bridge:picked", reqId, normX, normY, object: hit });
      pushProjection();
    } else if (msg.type === "pm:bridge:select") {
      const objects = collectProjectedObjects(deps);
      selectedObjectId =
        typeof msg.objectId === "string" && objects.some((o) => o.objectId === msg.objectId)
          ? msg.objectId
          : null;
      activePort.postMessage({ type: "pm:bridge:selected", reqId, selectedObjectId });
      pushProjection();
    } else if (msg.type === "pm:bridge:restart") {
      deps.clearInputs();
      deps.suspendAudio();
      selectedObjectId = null;
      const seed = typeof msg.seed === "number" && Number.isSafeInteger(msg.seed) ? msg.seed : undefined;
      const autoPlay = typeof msg.autoPlay === "boolean" ? msg.autoPlay : false;
      deps.restart({ ...(seed !== undefined ? { seed } : {}), autoPlay, toLobby: false });
      activePort.postMessage({
        type: "pm:bridge:restarted",
        reqId,
        seed: deps.getSeed(),
        sceneId: deps.getSceneId(),
        phase: "playing",
        tick: deps.getTick(),
      });
      pushProjection();
    } else if (msg.type === "pm:bridge:request_projection") {
      pushProjection();
    } else if (msg.type === "pm:bridge:teardown") {
      deps.clearInputs();
      deps.suspendAudio();
      activePort.postMessage({ type: "pm:bridge:torn_down", reqId });
      cleanup();
    }
  };

  const onWindowMessage = (ev: MessageEvent) => {
    if (disposed || !meta) return;
    const payload = ev.data as Record<string, unknown> | null;
    if (
      ev.source !== window.parent ||
      meta.parentOrigin !== TRUSTED_WORKBENCH_ORIGIN ||
      ev.origin !== meta.parentOrigin ||
      ev.ports.length !== 1 ||
      !payload ||
      payload.type !== "pm:bridge:connect" ||
      payload.protocolVersion !== 1 ||
      payload.nonce !== meta.nonce
    ) {
      return;
    }
    stopPort();
    const port = ev.ports[0]!;
    activePort = port;
    port.onmessage = (portEv) => {
      if (activePort === port) handlePortMessage(portEv);
    };
    port.start();
    port.postMessage({
      type: "pm:bridge:ready",
      protocolVersion: 1,
      nonce: meta.nonce,
      sceneId: deps.getSceneId(),
      seed: deps.getSeed(),
      phase: deps.getMode() === "lobby" ? "menu" : deps.getMode(),
      tuningReadback: true,
      tuning: { ...deps.getTuning() },
    });
    pushProjection();
    projTimer = window.setInterval(pushProjection, PROJECTION_INTERVAL_MS);
  };

  window.addEventListener("message", onWindowMessage);
  window.addEventListener("pagehide", cleanup, { once: true });

  void (async () => {
    try {
      const res = await fetch("./__pm_bridge_nonce", { credentials: "omit", cache: "no-store" });
      if (!res.ok || disposed) return;
      const body = (await res.json()) as Partial<BridgeHandshakeMeta>;
      if (
        body.protocolVersion !== 1 ||
        typeof body.nonce !== "string" ||
        body.nonce.length < 16 ||
        body.parentOrigin !== TRUSTED_WORKBENCH_ORIGIN
      ) {
        return;
      }
      if (disposed) return;
      meta = { protocolVersion: 1, nonce: body.nonce, parentOrigin: body.parentOrigin };
      window.parent.postMessage({ type: "pm:bridge:available", protocolVersion: 1 }, meta.parentOrigin);
    } catch {
      // Dormant when nonce endpoint is absent
    }
  })();

  return cleanup;
}

export function mountPressMakeBridge(deps: PressMakeBridgeDeps): () => void {
  const buildSnapshot = () => {
    const hud = deps.getHudSnapshot();
    const player = hud.player;
    const mode = deps.getMode();
    const aim = deps.getActiveAimPreview();
    const audio = deps.getAudioTelemetry();
    const phase =
      mode === "lobby"
        ? "menu"
        : mode === "ended"
          ? hud.winner === "azure"
            ? "cleared"
            : "failed"
          : deps.isPaused()
            ? "paused"
            : "playing";

    return {
      schemaVersion: 1 as const,
      mode,
      phase,
      sceneId: deps.getSceneId(),
      seed: deps.getSeed(),
      tick: deps.getTick(),
      elapsedSec: Number(hud.timeSec.toFixed(3)),
      locale: deps.getLocale(),
      timeSec: Number(hud.timeSec.toFixed(3)),
      scores: [hud.scores[0], hud.scores[1]] as const,
      winner: hud.winner,
      activePanel: deps.getActivePanel(),
      recentEvents: [] as string[],
      player: {
        id: player.id,
        heroId: player.heroId,
        x: Number(player.x.toFixed(3)),
        y: Number(player.y.toFixed(3)),
        z: Number(player.z.toFixed(3)),
        yaw: Number(player.yaw.toFixed(3)),
        hp: Math.round(player.hp),
        maxHp: Math.round(player.maxHp),
        mp: Math.round(player.mp),
        maxMp: Math.round(player.maxMp),
        shield: Math.round(player.shield),
        level: player.level,
        gold: player.gold,
        kills: player.kills,
        deaths: player.deaths,
        assists: player.assists,
        cs: player.cs,
        denies: player.denies,
        dead: player.dead,
        targetId: player.targetId ?? null,
        itemIds: [...player.itemIds],
        skillRanks: [...player.skillRanks],
        skillCooldowns: player.skillCooldowns.map((v) => Number(v.toFixed(2))),
        canUndoPurchase: hud.canUndoPurchase,
      },
      activeAimPreview: aim
        ? {
            active: aim.active,
            sourceKind: aim.sourceKind,
            slotIndex: aim.slotIndex,
            castKind: aim.castKind,
            dirX: Number(aim.dirX.toFixed(3)),
            dirZ: Number(aim.dirZ.toFixed(3)),
            targetX: Number(aim.targetX.toFixed(3)),
            targetZ: Number(aim.targetZ.toFixed(3)),
            isCanceling: aim.isCanceling,
          }
        : null,
      metrics: {
        playerX: Number(player.x.toFixed(3)),
        playerY: Number(player.z.toFixed(3)),
        playerZ: Number(player.z.toFixed(3)),
        hull: Math.round(player.hp),
        maxHull: Math.round(player.maxHp),
        hp: Math.round(player.hp),
        maxHp: Math.round(player.maxHp),
        mp: Math.round(player.mp),
        maxMp: Math.round(player.maxMp),
        level: player.level,
        gold: player.gold,
        kills: player.kills,
        deaths: player.deaths,
        assists: player.assists,
        cs: player.cs,
        score: hud.scores[0],
        enemyScore: hud.scores[1],
        timeSeconds: Number(hud.timeSec.toFixed(3)),
        aimPreviewActive: Boolean(aim?.active),
        aimPreviewCanceling: Boolean(aim?.isCanceling),
        audioContextState: audio.audioContextState,
        audioUnlocked: audio.audioUnlocked,
        audioMuted: audio.audioMuted,
        audioCueCount: audio.audioCueCount,
        audioPeakDelta: audio.audioPeakDelta,
        audioOutputPeak: audio.audioOutputPeak,
      },
      objects: collectProjectedObjects(deps),
    };
  };

  const buildUiLayout = (): UiLayoutReport => {
    const docEl = document.documentElement;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const sw = Math.max(docEl.scrollWidth, document.body?.scrollWidth ?? 0);
    const sh = Math.max(docEl.scrollHeight, document.body?.scrollHeight ?? 0);
    return {
      viewport: {
        width: vw,
        height: vh,
        dpr: window.devicePixelRatio || 1,
        scrollWidth: sw,
        scrollHeight: sh,
        horizontalOverflow: sw > vw + 1,
      },
      mode: deps.getMode(),
      locale: deps.getLocale(),
      activePanel: deps.getActivePanel(),
      controls: {
        startButton: measureElement('[data-pressmake-start="true"]'),
        joystick: measureElement(".rs-joystick-zone"),
        skillWheel: measureElement(".rs-skill-wheel"),
        basicAttack: measureElement(".rs-attack-btn"),
        cancelZone: measureElement(".rs-cancel-zone"),
        minimap: measureElement(".rs-minimap-canvas"),
        scoreCrest: measureElement(".rs-score-crest"),
        statusBar: measureElement(".rs-status-bar"),
        shopTrigger: measureElement(".rs-shop-trigger"),
        activeModal: measureElement(".rs-overlay-modal"),
      },
    };
  };

  const applyLocaleSafe = (raw: string): Locale => {
    const next = normalizeLocale(raw) ?? "en";
    (window as Window & { __PRESSMAKE_LOCALE__?: Locale }).__PRESSMAKE_LOCALE__ = next;
    deps.setLocale(next);
    return next;
  };

  const pressmakeHook = {
    schemaVersion: 1 as const,
    isReady: () => deps.isReady(),
    getSnapshot: buildSnapshot,
    getState: buildSnapshot,
    getUiLayout: buildUiLayout,
    restart: (options?: { seed?: number; heroId?: string; autoPlay?: boolean; toLobby?: boolean } | number) => {
      if (typeof options === "number") {
        deps.restart({ seed: options, toLobby: false });
      } else {
        deps.restart({ ...(options ?? {}), toLobby: options?.toLobby ?? false });
      }
      return buildSnapshot();
    },
    start: (options?: { seed?: number; heroId?: string } | number) => {
      if (typeof options === "number") {
        deps.restart({ seed: options, toLobby: false });
      } else if (options?.heroId) {
        deps.startMatch(options.heroId);
      } else {
        deps.restart({ ...(options ?? {}), toLobby: false });
      }
      return buildSnapshot();
    },
    reset: (options?: { seed?: number } | number) => {
      const seed = typeof options === "number" ? options : options?.seed;
      deps.restart({ ...(seed !== undefined ? { seed } : {}), toLobby: true });
      return buildSnapshot();
    },
    setLocale: applyLocaleSafe,
    getLocale: () => deps.getLocale(),
    setAutomaticStep: (enabled: boolean) => deps.setAutomaticStep(enabled),
    step: (ticks = 1) => {
      deps.stepTicks(ticks);
      return buildSnapshot();
    },
    applyConfigPatch: (patch: Record<string, unknown>) => deps.applyTuningPatch(patch),
    setConfig: (next: Record<string, unknown>) => {
      const payload =
        next.values && typeof next.values === "object"
          ? (next.values as Record<string, unknown>)
          : next;
      return deps.applyTuningPatch(payload);
    },
    getProjectionObjects: () => collectProjectedObjects(deps),
  };

  const captureHook = {
    get seed(): number {
      return deps.getSeed();
    },
    advance(sec: number) {
      deps.advanceSec(sec);
      return buildSnapshot();
    },
    seek(sec: number) {
      deps.seekSec(sec);
      return buildSnapshot();
    },
    freeze() {
      deps.freeze();
    },
    unfreeze() {
      deps.unfreeze();
    },
    startMatch(heroId?: string) {
      deps.startMatch(heroId);
      return buildSnapshot();
    },
    setAimPreview(slot: number, dirX: number, dirZ: number, canceling = false) {
      deps.setAimPreview(slot, dirX, dirZ, canceling);
      return buildSnapshot();
    },
    openShop() {
      deps.openShop();
    },
    closeOverlays() {
      deps.closeOverlays();
    },
    openScoreboard() {
      deps.openScoreboard();
    },
    focusMidlaneClash() {
      deps.focusMidlaneClash();
      return buildSnapshot();
    },
    focusCamera(x: number, z: number, zoom?: number) {
      deps.focusCamera?.(x, z, zoom);
      return buildSnapshot();
    },
    setLocale(loc: string) {
      return applyLocaleSafe(loc);
    },
    enterCleanCover() {
      deps.enterCleanCover();
    },
    restoreCleanCover() {
      deps.restoreCleanCover();
    },
    getRenderedHeroModels() {
      return deps.getRenderedHeroModels?.() ?? [];
    },
    getRendererMemoryInfo() {
      return deps.getRendererMemoryInfo?.() ?? { geometries: 0, textures: 0 };
    },
    getStats() {
      return {
        ...buildSnapshot(),
        cleanCoverActive: deps.isCleanCoverActive(),
        layout: buildUiLayout(),
      };
    },
  };

  const win = window as Window & {
    __PRESSMAKE__?: typeof pressmakeHook;
    capture?: typeof captureHook;
  };
  win.__PRESSMAKE__ = pressmakeHook;
  win.capture = captureHook;

  // Subscribe to platform bilingual locale hot-switch events
  const unsubLocale = subscribeLocaleChange((nextLocale) => {
    deps.setLocale(nextLocale);
  });

  // Clean-cover handshake (supports both window CustomEvent and postMessage)
  let cleanCoverWatchdog: number | null = null;
  let activeCleanCoverRequestId: string | null = null;

  const stopWatchdog = () => {
    if (cleanCoverWatchdog !== null) {
      window.clearTimeout(cleanCoverWatchdog);
      cleanCoverWatchdog = null;
    }
  };

  const beginCleanCover = (requestId?: string, replySource?: MessageEventSource | null, replyOrigin?: string) => {
    stopWatchdog();
    activeCleanCoverRequestId = requestId ?? null;
    deps.enterCleanCover();

    if (requestId) {
      cleanCoverWatchdog = window.setTimeout(() => {
        if (activeCleanCoverRequestId === requestId) {
          activeCleanCoverRequestId = null;
          deps.restoreCleanCover();
        }
      }, CLEAN_COVER_WATCHDOG_MS);
    }

    const notifyReady = () => {
      try {
        window.dispatchEvent(
          new CustomEvent(CLEAN_COVER_EVENTS.ackHudHidden, {
            detail: { requestId, hudHidden: true },
          }),
        );
      } catch {
        // Ignore custom event dispatch errors
      }
      if (requestId && replySource && "postMessage" in replySource) {
        try {
          (replySource as Window).postMessage(
            { type: CLEAN_COVER_EVENTS.ackHudHidden, requestId, hudHidden: true },
            replyOrigin && replyOrigin !== "null" ? replyOrigin : "*",
          );
        } catch {
          // Ignore postMessage failures
        }
      }
    };

    requestAnimationFrame(() => requestAnimationFrame(notifyReady));
  };

  const endCleanCover = (requestId?: string) => {
    if (requestId && activeCleanCoverRequestId && requestId !== activeCleanCoverRequestId) {
      return;
    }
    stopWatchdog();
    activeCleanCoverRequestId = null;
    deps.restoreCleanCover();
  };

  const onCleanCoverCustomHide = (ev: Event) => {
    const detail = (ev as CustomEvent<{ requestId?: string }>).detail;
    beginCleanCover(typeof detail?.requestId === "string" ? detail.requestId : undefined);
  };

  const onCleanCoverCustomRestore = (ev: Event) => {
    const detail = (ev as CustomEvent<{ requestId?: string }>).detail;
    endCleanCover(typeof detail?.requestId === "string" ? detail.requestId : undefined);
  };

  const onCleanCoverMessage = (ev: MessageEvent) => {
    const data = ev.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const type = data.type;
    if (type !== CLEAN_COVER_EVENTS.requestHideHud && type !== CLEAN_COVER_EVENTS.restoreHud) {
      return;
    }
    if (!isCleanCoverParentOrigin(ev.origin, window.location?.origin)) return;
    const requestId = typeof data.requestId === "string" ? data.requestId : undefined;
    if (type === CLEAN_COVER_EVENTS.requestHideHud) {
      beginCleanCover(requestId, ev.source, ev.origin);
    } else {
      endCleanCover(requestId);
    }
  };

  window.addEventListener(CLEAN_COVER_EVENTS.requestHideHud, onCleanCoverCustomHide);
  window.addEventListener(CLEAN_COVER_EVENTS.restoreHud, onCleanCoverCustomRestore);
  window.addEventListener("message", onCleanCoverMessage);

  const cleanupDormant = initDormantPreviewBridge(deps);

  return () => {
    stopWatchdog();
    unsubLocale();
    cleanupDormant();
    window.removeEventListener(CLEAN_COVER_EVENTS.requestHideHud, onCleanCoverCustomHide);
    window.removeEventListener(CLEAN_COVER_EVENTS.restoreHud, onCleanCoverCustomRestore);
    window.removeEventListener("message", onCleanCoverMessage);
    if (win.__PRESSMAKE__ === pressmakeHook) {
      delete win.__PRESSMAKE__;
    }
    if (win.capture === captureHook) {
      delete win.capture;
    }
  };
}
