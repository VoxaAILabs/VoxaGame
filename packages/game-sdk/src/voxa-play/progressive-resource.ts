import type { ManagedLifecycleResources } from "./disposal.js";

export interface ProgressiveResourceSlot<T extends object> {
  readonly active: T | null;
  /** Settles after loading and either adopting, staging or discarding the result. */
  request(loader: (signal: AbortSignal) => Promise<T>): Promise<void>;
  setPaused(paused: boolean): void;
  dispose(): void;
}

export interface ProgressiveResourceOptions<T extends object> {
  /** Synchronous preparation, off scene. May throw to reject the candidate. */
  prepare?(value: T): void;
  /** Commit synchronously. Leave the previous binding intact on throw. */
  swap(value: T, previous: T | null): void;
  release(value: T): void;
}

/** One owner per mount. Loaders may ignore cancellation, or return the same handle twice. */
export function createProgressiveResourceSlot<T extends object>(
  resources: Pick<ManagedLifecycleResources, "addCleanup">,
  options: ProgressiveResourceOptions<T>,
): ProgressiveResourceSlot<T> {
  let mounted = true;
  let paused = false;
  let epoch = 0;
  let pending: AbortController | null = null;
  let active: T | null = null;
  let staged: { value: T; prepared: boolean } | null = null;
  const released = new WeakSet<T>();

  function release(value: T | null): void {
    if (!value || value === active || value === staged?.value || released.has(value)) return;
    released.add(value);
    try { options.release(value); } catch { /* A cleanup failure cannot undo a commit. */ }
  }

  function adopt(value: T, version: number, prepared = false): void {
    if (released.has(value) || value === active) return;
    if (paused) {
      staged = { value, prepared };
      return;
    }
    const previous = active;
    try {
      if (!prepared) options.prepare?.(value);
      if (!mounted || version !== epoch) return release(value);
      if (paused) {
        staged = { value, prepared: true };
        return;
      }
      options.swap(value, previous);
    } catch {
      return release(value);
    }
    // A swap may synchronously dispose the mount or start the next request.
    if (!mounted) return release(value);
    active = value;
    release(previous);
  }

  function dispose(): void {
    if (!mounted) return;
    mounted = false;
    const current = active;
    const waiting = staged?.value ?? null;
    active = staged = null;
    pending?.abort();
    pending = null;
    release(waiting);
    release(current);
  }

  const disposeSlot = resources.addCleanup(dispose);
  return {
    get active() { return active; },
    async request(loader) {
      if (!mounted) return;
      const version = ++epoch;
      const prior = pending;
      const waiting = staged?.value ?? null;
      staged = null;
      const controller = new AbortController();
      pending = controller;
      prior?.abort();
      release(waiting);
      // Abort and release handlers can themselves request or dispose.
      if (!mounted || version !== epoch) return;
      let value: T;
      try {
        value = await loader(controller.signal);
      } catch {
        return;
      } finally {
        if (pending === controller) pending = null;
      }
      if (!mounted || version !== epoch || controller.signal.aborted) return release(value);
      adopt(value, version);
    },
    setPaused(next) {
      if (!mounted || paused === next) return;
      paused = next;
      if (!paused && staged) {
        const { value, prepared } = staged;
        staged = null;
        adopt(value, epoch, prepared);
      }
    },
    dispose: disposeSlot,
  };
}
