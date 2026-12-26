import { setTimeout as delay } from "node:timers/promises";

export const DEFAULT_PROCESS_GROUP_SIGKILL_GRACE_MS = 1_500;
export const DEFAULT_PROCESS_GROUP_SETTLE_TIMEOUT_MS = 3_500;

export interface SettleProcessGroupOptions {
  /** Grace period after SIGTERM before escalating to SIGKILL (default 1_500 ms). */
  readonly sigkillGraceMs?: number;
  /** Total deadline to wait for the process group to exit (default 3_500 ms). */
  readonly settleTimeoutMs?: number;
  /** Poll interval while waiting for the process group to exit (default 25 ms). */
  readonly pollIntervalMs?: number;
}

/** Detached CLI grandchildren can outlive both the leader and its stdio. */
export async function settleProcessGroup(
  pid: number | undefined,
  options?: SettleProcessGroupOptions,
) {
  if (!pid || process.platform === "win32") return;
  const sigkillGraceMs =
    options?.sigkillGraceMs !== undefined && Number.isFinite(options.sigkillGraceMs)
      ? Math.max(0, options.sigkillGraceMs)
      : DEFAULT_PROCESS_GROUP_SIGKILL_GRACE_MS;
  const settleTimeoutMs =
    options?.settleTimeoutMs !== undefined && Number.isFinite(options.settleTimeoutMs)
      ? Math.max(0, options.settleTimeoutMs)
      : Math.max(sigkillGraceMs, DEFAULT_PROCESS_GROUP_SETTLE_TIMEOUT_MS);
  const pollIntervalMs =
    options?.pollIntervalMs !== undefined && Number.isFinite(options.pollIntervalMs)
      ? Math.max(1, options.pollIntervalMs)
      : 25;
  const signal = (value: NodeJS.Signals | 0) => {
    try { process.kill(-pid, value); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      return false;
    }
  };
  if (!signal("SIGTERM")) return;
  const started = Date.now();
  for (;;) {
    try {
      if (!signal(0)) return;
    } catch (error) {
      // Darwin can report EPERM for the short interval between the last
      // member exiting and group removal. After a successful TERM, recheck
      // existence once. Only ESRCH is success and never signal again here.
      if (process.platform !== "darwin" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      const remaining = settleTimeoutMs - (Date.now() - started);
      if (remaining <= 0) throw error;
      await delay(Math.min(pollIntervalMs, remaining));
      if (!signal(0)) return;
      throw error;
    }
    const elapsed = Date.now() - started;
    if (elapsed >= sigkillGraceMs) signal("SIGKILL");
    if (elapsed >= settleTimeoutMs) throw new Error("CLI process group did not exit");
    await delay(pollIntervalMs);
  }
}
