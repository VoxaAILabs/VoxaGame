import { createStageDirectEditBridge, type StageDirectEditBridge } from "@pressmake/game-sdk";
import { handleStageRetry, type StageRetry } from "@pressmake/game-sdk/recent-play";
import type { LiveArtRecipeDescriptor, LiveArtRecipePatchResponse } from "@pressmake/three-runtime/live-art-recipe";
import type { Run, Tuning } from "./state.ts";
import { RIDER_STOPS } from "./stack.ts";
import type { ObjectRef } from "./view.ts";

export const TRUSTED_WORKBENCH_ORIGIN = "pressmake://workbench" as const;

export interface TuningSpecLike {
  key: string;
  type: "number" | "boolean";
  min?: number;
  max?: number;
  step?: number;
}

export interface BridgeControllerDeps {
  recent?: StageRetry;
  getRun: () => Run;
  getTuning: () => Tuning;
  applyTuningPatch: (patch: Partial<Tuning>) => void;
  specs: readonly TuningSpecLike[];
  isReady?: () => boolean;
  projectObjects: () => ReadonlyArray<ObjectRef | LiveArtRecipeDescriptor>;
  applyObjectPatch?: (
    objectId: string,
    patch: Readonly<Record<string, unknown>>,
    meta?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" },
  ) => LiveArtRecipePatchResponse | null;
  clearInputs: () => void;
  recordingAudio: StageDirectEditBridge.RecordingAudioSource;
  togglePreviewMute: (event: KeyboardEvent) => void;
  suspendAudio: () => void;
  restartRun: (seed?: number, autoPlay?: boolean) => void;
}

const PICK_HIT_PADDING = 0.018;

function isLocalPreviewBridgeHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost";
}

function hitTestObjectRefs(objects: ReadonlyArray<ObjectRef | LiveArtRecipeDescriptor>, normX: number, normY: number): ObjectRef | null {
  if (!Number.isFinite(normX) || !Number.isFinite(normY)) return null;
  if (normX < 0 || normX > 1 || normY < 0 || normY > 1) return null;
  const candidates: Array<{ obj: ObjectRef; exact: boolean; area: number; distSq: number }> = [];
  for (const raw of objects) {
    if (!("screenBounds" in raw)) continue;
    const obj = raw as ObjectRef;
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
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    candidates.push({ obj, exact, area: b.w * b.h, distSq: (normX - cx) ** 2 + (normY - cy) ** 2 });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    if (a.obj.kind === "player" && b.obj.kind !== "player") return -1;
    if (b.obj.kind === "player" && a.obj.kind !== "player") return 1;
    if (Math.abs(a.area - b.area) > 1e-6) return a.area - b.area;
    return a.distSq - b.distSq;
  });
  return candidates[0]!.obj;
}

export function initDormantPreviewBridge(deps: BridgeControllerDeps): () => void {
  if (typeof window === "undefined") return () => {};
  const isFramed = Boolean(window.parent && window.parent !== window);
  const query = new URLSearchParams(window.location.search);
  if (!isFramed || !isLocalPreviewBridgeHost(window.location.hostname) || query.get("pm_bridge") !== "1") {
    return () => {};
  }

  const bridge = createStageDirectEditBridge({
    recordingAudio: deps.recordingAudio,
    getObjects: deps.projectObjects,
    applyInitialEditableDocument: false,
    tuningSpecs: deps.specs,
    getTuning: () => ({ ...deps.getTuning() }),
    onLiveTuningPatch: patch => deps.applyTuningPatch(patch as Partial<Tuning>),
    onLiveObjectPatch: (objectId, patch, meta) => deps.applyObjectPatch?.(objectId, patch, meta) ?? { ok: false },
    clearInputs: deps.clearInputs,
    suspendAudio: deps.suspendAudio,
    onRestart: deps.restartRun,
    ...(deps.isReady ? { isReady: deps.isReady } : {}),
    getStateSummary: () => {
      const s = deps.getRun();
      return {
        phase: s.phase, tick: s.tick, seed: s.seed, sceneId: s.sceneId,
        score: s.pile.order.length, ringsPassed: s.pile.order.length, totalRings: RIDER_STOPS.length,
        hull: 100, maxHull: 100, boostCharge: 1,
      };
    },
  });
  bridge.pickAt = (x, y) => hitTestObjectRefs(deps.projectObjects(), x, y);

  const onPreviewKey = (event: KeyboardEvent) => {
    if (event.isTrusted && event.code === "KeyM" && !event.repeat && !event.metaKey && !event.ctrlKey && !event.altKey) {
      deps.togglePreviewMute(event);
    }
  };
  // Keep the retry tape scoped to the authenticated SDK port, including reconnects.
  const { attachPort, buildProjection } = bridge;
  bridge.buildProjection = () => ({ ...buildProjection(), recentTake: deps.recent?.take() });
  bridge.attachPort = (port, onDetach) => {
    deps.recent?.connect(true);
    window.addEventListener("keydown", onPreviewKey);
    const detach = attachPort(port, () => {
      deps.recent?.connect(false);
      window.removeEventListener("keydown", onPreviewKey);
      onDetach?.();
    });
    const receive = port.onmessage;
    port.onmessage = event => {
      const msg = event.data as Record<string, unknown> | null;
      if (msg && handleStageRetry(msg, port, deps.recent, deps.getRun(), bridge.getAppliedRevision())) {
        port.postMessage(bridge.buildProjection());
      } else {
        receive?.call(port, event);
      }
    };
    return detach;
  };
  bridge.mountPreviewBridge();
  const cleanup = () => {
    window.removeEventListener("pagehide", cleanup);
    bridge.dispose();
  };
  window.addEventListener("pagehide", cleanup, { once: true });
  return cleanup;
}
