/**
 * Deterministic resource disposal helpers for Three.js, Phaser, WebGL contexts,
 * timers, animation frames, and event listeners.
 *
 * CRITICAL RULE: `WEBGL_lose_context` may ONLY be called on permanent `TEARDOWN`,
 * NEVER on brief background `PAUSE`!
 */

export interface DisposableLike {
  dispose(): void;
}

export interface ThreeObject3DLike {
  traverse(callback: (obj: ThreeObject3DLike) => void): void;
  readonly geometry?: DisposableLike | null;
  readonly material?: unknown;
  readonly isSkinnedMesh?: boolean;
  readonly skeleton?: DisposableLike | null;
  readonly isInstancedMesh?: boolean;
  dispose?: () => void;
}

export interface WebGLContextLoseLike {
  getExtension?(name: string): { loseContext?(): void } | null;
}

export interface ThreeRendererLike {
  dispose(): void;
  getContext?(): WebGLContextLoseLike | null;
  readonly domElement?: HTMLCanvasElement | null;
}

export interface DisposeThreeResourcesOptions {
  readonly scene?: ThreeObject3DLike | null;
  readonly scenes?: readonly (ThreeObject3DLike | null | undefined)[];
  readonly renderer?: ThreeRendererLike | null;
  readonly renderTargets?: readonly (DisposableLike | null | undefined)[];
  readonly textures?: readonly (DisposableLike | null | undefined)[];
  readonly materials?: readonly (DisposableLike | null | undefined)[];
  readonly geometries?: readonly (DisposableLike | null | undefined)[];
  readonly extras?: readonly (DisposableLike | null | undefined)[];
  /** Invoke `WEBGL_lose_context` ONLY on permanent teardown (default false). */
  readonly forceLoseContext?: boolean;
}

export interface DisposeThreeResourcesSummary {
  readonly geometries: number;
  readonly materials: number;
  readonly textures: number;
  readonly renderTargets: number;
  readonly skeletons: number;
  readonly instancedMeshes: number;
  readonly rendererDisposed: boolean;
  readonly contextLostRequested: boolean;
}

function isTextureLike(value: unknown): value is DisposableLike & { isTexture: true } {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { isTexture?: unknown }).isTexture === true &&
    typeof (value as { dispose?: unknown }).dispose === "function"
  );
}

function collectTexturesFromMaterial(material: unknown, out: Set<DisposableLike>): void {
  if (!material || typeof material !== "object") return;
  const record = material as Record<string, unknown>;
  for (const val of Object.values(record)) {
    if (isTextureLike(val)) {
      out.add(val);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (isTextureLike(item)) out.add(item);
      }
    }
  }
  const uniforms = record.uniforms;
  if (uniforms && typeof uniforms === "object") {
    for (const uniform of Object.values(uniforms as Record<string, unknown>)) {
      if (uniform && typeof uniform === "object" && "value" in uniform) {
        const uVal = (uniform as { value: unknown }).value;
        if (isTextureLike(uVal)) out.add(uVal);
        else if (Array.isArray(uVal)) {
          for (const item of uVal) {
            if (isTextureLike(item)) out.add(item);
          }
        }
      }
    }
  }
}

export function loseCanvasWebGLContext(canvas: HTMLCanvasElement | null | undefined): boolean {
  if (!canvas || typeof canvas.getContext !== "function") return false;
  try {
    const gl =
      (canvas.getContext("webgl2") as WebGLContextLoseLike | null) ??
      (canvas.getContext("webgl") as WebGLContextLoseLike | null);
    const ext = gl?.getExtension?.("WEBGL_lose_context");
    if (ext && typeof ext.loseContext === "function") {
      ext.loseContext();
      return true;
    }
  } catch {
    // Ignore canvases without active WebGL contexts.
  }
  return false;
}

export function disposeThreeResources(options: DisposeThreeResourcesOptions): DisposeThreeResourcesSummary {
  const geometries = new Set<DisposableLike>();
  const materials = new Set<DisposableLike>();
  const textures = new Set<DisposableLike>();
  const renderTargets = new Set<DisposableLike>();
  const skeletons = new Set<DisposableLike>();
  const instancedMeshes = new Set<DisposableLike>();

  const roots: ThreeObject3DLike[] = [];
  if (options.scene) roots.push(options.scene);
  if (options.scenes) {
    for (const s of options.scenes) if (s) roots.push(s);
  }

  for (const root of roots) {
    root.traverse((obj) => {
      if (obj.geometry && typeof obj.geometry.dispose === "function") {
        geometries.add(obj.geometry);
      }
      if (obj.material) {
        const list = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const mat of list) {
          if (mat && typeof (mat as DisposableLike).dispose === "function") {
            materials.add(mat as DisposableLike);
          }
          collectTexturesFromMaterial(mat, textures);
        }
      }
      if (obj.isSkinnedMesh && obj.skeleton && typeof obj.skeleton.dispose === "function") {
        skeletons.add(obj.skeleton);
      }
      if (obj.isInstancedMesh && typeof obj.dispose === "function") {
        instancedMeshes.add(obj as DisposableLike);
      }
    });
  }

  for (const g of options.geometries ?? []) if (g) geometries.add(g);
  for (const m of options.materials ?? []) {
    if (m) {
      materials.add(m);
      collectTexturesFromMaterial(m, textures);
    }
  }
  for (const t of options.textures ?? []) if (t) textures.add(t);
  for (const rt of options.renderTargets ?? []) if (rt) renderTargets.add(rt);

  const safeDispose = (item: DisposableLike) => {
    try {
      item.dispose();
    } catch {
      // Keep releasing remaining GPU resources even if one throws.
    }
  };

  for (const inst of instancedMeshes) safeDispose(inst);
  for (const skel of skeletons) safeDispose(skel);
  for (const geo of geometries) safeDispose(geo);
  for (const tex of textures) safeDispose(tex);
  for (const mat of materials) safeDispose(mat);
  for (const rt of renderTargets) safeDispose(rt);
  for (const extra of options.extras ?? []) if (extra) safeDispose(extra);

  let contextLostRequested = false;
  let rendererDisposed = false;
  if (options.renderer) {
    if (options.forceLoseContext === true) {
      try {
        const gl = options.renderer.getContext?.();
        const ext = gl?.getExtension?.("WEBGL_lose_context");
        if (ext && typeof ext.loseContext === "function") {
          ext.loseContext();
          contextLostRequested = true;
        }
      } catch {
        // Ignore extension errors.
      }
    }
    safeDispose(options.renderer);
    rendererDisposed = true;
  }

  return {
    geometries: geometries.size,
    materials: materials.size,
    textures: textures.size,
    renderTargets: renderTargets.size,
    skeletons: skeletons.size,
    instancedMeshes: instancedMeshes.size,
    rendererDisposed,
    contextLostRequested,
  };
}

export interface PhaserGameLike {
  readonly canvas?: HTMLCanvasElement | null;
  readonly sound?: {
    stopAll?(): void;
    removeAll?(): void;
    destroy?(): void;
  } | null;
  readonly scene?: {
    getScenes?(isActive?: boolean): readonly { scene?: { stop?(): void } }[];
  } | null;
  destroy(removeCanvas: boolean, noReturn?: boolean): void;
}

export function disposePhaserGame(
  game: PhaserGameLike | null | undefined,
  options: { readonly forceLoseContext?: boolean; readonly removeCanvas?: boolean } = {},
): { readonly destroyed: boolean; readonly contextLostRequested: boolean } {
  if (!game) return { destroyed: false, contextLostRequested: false };
  try {
    const scenes = game.scene?.getScenes?.(false) ?? [];
    for (const s of scenes) {
      try {
        s.scene?.stop?.();
      } catch {
        // Ignore individual scene stop errors.
      }
    }
  } catch {
    // Ignore scene manager errors.
  }
  try {
    game.sound?.stopAll?.();
    game.sound?.removeAll?.();
  } catch {
    // Ignore sound manager stop errors.
  }

  const contextLostRequested =
    options.forceLoseContext === true ? loseCanvasWebGLContext(game.canvas) : false;

  try {
    game.destroy(options.removeCanvas ?? true, false);
  } catch {
    // Ignore double-destroy errors.
  }
  return { destroyed: true, contextLostRequested };
}

export interface ManagedLifecycleResources {
  requestAnimationFrame(callback: FrameRequestCallback): number;
  cancelAnimationFrame(id: number): void;
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
  setInterval(callback: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(id: ReturnType<typeof setInterval>): void;
  addListener<T extends EventTarget>(
    target: T,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): () => void;
  addCleanup(cleanup: () => void): () => void;
  disposeAll(): void;
}

export function createManagedLifecycleResources(): ManagedLifecycleResources {
  const rafIds = new Set<number>();
  const timeoutIds = new Set<ReturnType<typeof setTimeout>>();
  const intervalIds = new Set<ReturnType<typeof setInterval>>();
  const cleanups = new Set<() => void>();
  let disposed = false;

  return {
    requestAnimationFrame(callback) {
      if (disposed || typeof globalThis.requestAnimationFrame !== "function") return 0;
      const id = globalThis.requestAnimationFrame((now) => {
        rafIds.delete(id);
        if (!disposed) callback(now);
      });
      rafIds.add(id);
      return id;
    },
    cancelAnimationFrame(id) {
      rafIds.delete(id);
      if (typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(id);
      }
    },
    setTimeout(callback, ms) {
      if (disposed) return 0 as unknown as ReturnType<typeof setTimeout>;
      const id = globalThis.setTimeout(() => {
        timeoutIds.delete(id);
        if (!disposed) callback();
      }, ms);
      timeoutIds.add(id);
      return id;
    },
    clearTimeout(id) {
      timeoutIds.delete(id);
      globalThis.clearTimeout(id);
    },
    setInterval(callback, ms) {
      if (disposed) return 0 as unknown as ReturnType<typeof setInterval>;
      const id = globalThis.setInterval(() => {
        if (!disposed) callback();
      }, ms);
      intervalIds.add(id);
      return id;
    },
    clearInterval(id) {
      intervalIds.delete(id);
      globalThis.clearInterval(id);
    },
    addListener(target, type, listener, options) {
      if (disposed) return () => {};
      target.addEventListener(type, listener, options);
      const remove = () => {
        target.removeEventListener(type, listener, options);
        cleanups.delete(remove);
      };
      cleanups.add(remove);
      return remove;
    },
    addCleanup(cleanup) {
      if (disposed) {
        cleanup();
        return () => {};
      }
      const wrapped = () => {
        cleanups.delete(wrapped);
        cleanup();
      };
      cleanups.add(wrapped);
      return wrapped;
    },
    disposeAll() {
      if (disposed) return;
      disposed = true;
      if (typeof globalThis.cancelAnimationFrame === "function") {
        for (const id of rafIds) globalThis.cancelAnimationFrame(id);
      }
      rafIds.clear();
      for (const id of timeoutIds) globalThis.clearTimeout(id);
      timeoutIds.clear();
      for (const id of intervalIds) globalThis.clearInterval(id);
      intervalIds.clear();
      const pending = Array.from(cleanups);
      cleanups.clear();
      for (const fn of pending) {
        try {
          fn();
        } catch {
          // Continue tearing down remaining cleanups.
        }
      }
    },
  };
}
