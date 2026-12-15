import { WebGLRenderTarget } from "three";
import type * as THREE from "three";

/** A native WebGPURenderer, WebGLRenderer or a canvas-backed renderer adapter. */
export interface SceneProbeRenderer {
  readonly domElement: HTMLCanvasElement;
  readonly isWebGLRenderer?: boolean;
  readonly getContext?: () => unknown;
  readonly activeRenderer?: unknown;
}

export interface PressMakeSceneProbeEntry<Renderer extends SceneProbeRenderer = SceneProbeRenderer> {
  readonly renderer: Renderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.Camera;
  readonly sunLight?: THREE.DirectionalLight | null;
  readonly look?: string;
  readonly getLighting?: () => { backend: string; iblSource: string; bloomEnabled: boolean; shadowMapSize: number };
  readonly getHeroObject?: () => THREE.Object3D | null | undefined;
  readonly roleTags?: WeakMap<THREE.Object3D, string>;
  readonly auditOriginalGeometry?: boolean;
  readonly createAuditRenderTarget?: (width: number, height: number) => THREE.RenderTarget;
}

/** Direct canvas users can register without modeling either renderer's API. */
export interface CanvasSceneProbeOptions extends Omit<PressMakeSceneProbeEntry, "renderer"> {
  readonly canvas: HTMLCanvasElement;
}

interface PressMakeSceneProbeGlobal {
  __PRESSMAKE_SCENE_PROBE__?: PressMakeSceneProbeEntry;
}

const probeStack: PressMakeSceneProbeEntry[] = [];

function syncGlobalProbe(): void {
  const host = globalThis as unknown as PressMakeSceneProbeGlobal;
  const top = probeStack.length > 0 ? probeStack[probeStack.length - 1] : undefined;
  if (top) {
    host.__PRESSMAKE_SCENE_PROBE__ = top;
  } else {
    delete host.__PRESSMAKE_SCENE_PROBE__;
  }
}

/**
 * Registers an active Three.js scene probe on `globalThis.__PRESSMAKE_SCENE_PROBE__`
 * so the host playtest runner can audit cast shadows, lit world materials, instanced
 * dressing craft, and hero viewport framing directly against the live scene graph.
 */
export function registerSceneProbe<R extends SceneProbeRenderer>(entry: PressMakeSceneProbeEntry<R>): PressMakeSceneProbeEntry<R>;
export function registerSceneProbe(entry: CanvasSceneProbeOptions): PressMakeSceneProbeEntry;
export function registerSceneProbe(input: PressMakeSceneProbeEntry | CanvasSceneProbeOptions): PressMakeSceneProbeEntry;
export function registerSceneProbe(input: PressMakeSceneProbeEntry | CanvasSceneProbeOptions): PressMakeSceneProbeEntry {
  const entry: PressMakeSceneProbeEntry = "renderer" in input ? input : {
    ...input,
    renderer: {
      domElement: input.canvas,
      // Called by the host only after independently observing a GL context.
      getContext: () => input.canvas.getContext("webgl2") ?? input.canvas.getContext("webgl"),
    },
  };
  const roleTags = entry.roleTags ?? new WeakMap<THREE.Object3D, string>();
  const normalized: PressMakeSceneProbeEntry = {
    ...entry,
    roleTags,
    // WebGPU is sampled at submission. Only GL supports the host's offscreen re-render.
    ...(!entry.createAuditRenderTarget && (entry.renderer.isWebGLRenderer || "activeRenderer" in entry.renderer)
      ? { createAuditRenderTarget: (width, height) => new WebGLRenderTarget(width, height) }
      : {}),
  };
  probeStack.push(normalized);
  syncGlobalProbe();
  return normalized;
}

/**
 * Unregisters a previously registered scene probe (or the active probe when omitted)
 * and restores any prior active probe, deleting `globalThis.__PRESSMAKE_SCENE_PROBE__`
 * when none remain.
 */
export function unregisterSceneProbe(entry?: PressMakeSceneProbeEntry | null): void {
  if (entry) {
    const idx = probeStack.lastIndexOf(entry);
    if (idx >= 0) {
      probeStack.splice(idx, 1);
    } else {
      // Also match by (renderer, scene, camera) identity if caller passed original input.
      const matchIdx = probeStack.findIndex(
        (item) =>
          item.renderer === entry.renderer &&
          item.scene === entry.scene &&
          item.camera === entry.camera,
      );
      if (matchIdx >= 0) {
        probeStack.splice(matchIdx, 1);
      }
    }
  } else if (probeStack.length > 0) {
    probeStack.pop();
  } else {
    const host = globalThis as unknown as PressMakeSceneProbeGlobal;
    delete host.__PRESSMAKE_SCENE_PROBE__;
    return;
  }
  syncGlobalProbe();
}

/**
 * Returns the currently active Three.js scene probe entry, if any.
 */
export function getActiveSceneProbe(): PressMakeSceneProbeEntry | null {
  const host = globalThis as unknown as PressMakeSceneProbeGlobal;
  return host.__PRESSMAKE_SCENE_PROBE__ ?? (probeStack.length > 0 ? probeStack[probeStack.length - 1]! : null);
}

/**
 * Convenience RAII wrapper that registers a scene probe and returns an idempotent
 * detach function suitable for `dispose()` hooks.
 */
export function attachPressMakeSceneProbe(entry: PressMakeSceneProbeEntry): () => void {
  const registered = registerSceneProbe(entry);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    unregisterSceneProbe(registered);
  };
}

/**
 * Bind one native draw (including async work) to its registered scene, camera and canvas.
 * No monkey-patching or second draw. The host still verifies the actual GPU submission.
 */
export async function renderSceneFrame(
  entry: PressMakeSceneProbeEntry,
  draw: () => void | Promise<void>,
): Promise<void> {
  const host = globalThis as typeof globalThis & {
    __pmBeginSceneRender?: (renderer: object, scene: THREE.Scene, camera: THREE.Camera) => (() => void) | undefined;
  };
  const end = host.__pmBeginSceneRender?.(entry.renderer, entry.scene, entry.camera);
  try {
    await draw();
  } finally {
    end?.();
  }
}

/** Optional host hooks for an author-owned loop. Missing evidence stays missing. */
export type WorldObservationHooks = Partial<Omit<import("./original-game.js").PressMakeOriginalGameHook,
  "schemaVersion" | "getSnapshot" | "restart" | "step">> & {
  getSnapshot?: () => unknown;
  restart?: (seed?: number, autoPlay?: boolean) => unknown;
  step?: (ticks?: number, actions?: readonly unknown[]) => unknown;
};

type HookLayer = { previous?: unknown; hadPrevious: boolean; disposed: boolean };
const layers = new WeakMap<object, HookLayer>();

/** Attach to an existing canvas without creating a shell, graphics device or scheduler.
 * Call draw around the actual final pass. Getters follow scene and camera replacements. */
export function observeSelfManagedWorld(
  input: (PressMakeSceneProbeEntry | CanvasSceneProbeOptions) & { hooks?: WorldObservationHooks },
) {
  const host = (typeof window === "undefined" ? globalThis : window) as unknown as Record<string, unknown>;
  const probe = registerSceneProbe(input);
  Object.defineProperties(probe, {
    camera: { get: () => input.camera, enumerable: true },
    scene: { get: () => input.scene, enumerable: true },
  });
  const state: HookLayer = {
    previous: host.__PRESSMAKE__, hadPrevious: Object.hasOwn(host, "__PRESSMAKE__"), disposed: false,
  };
  const hook = input.hooks && { ...input.hooks, schemaVersion: 1 };
  if (hook) {
    layers.set(hook, state);
    host.__PRESSMAKE__ = hook;
  }
  return {
    probe,
    draw(pass: () => void | Promise<void>) {
      if (state.disposed) throw new Error("World observer disposed");
      return renderSceneFrame(probe, pass);
    },
    dispose() {
      if (state.disposed) return;
      state.disposed = true;
      unregisterSceneProbe(probe);
      if (!hook || host.__PRESSMAKE__ !== hook) return;
      let prior = state;
      while (prior.previous && typeof prior.previous === "object") {
        const nested = layers.get(prior.previous);
        if (!nested?.disposed) break;
        prior = nested;
      }
      if (prior.hadPrevious) host.__PRESSMAKE__ = prior.previous;
      else delete host.__PRESSMAKE__;
    },
  };
}
