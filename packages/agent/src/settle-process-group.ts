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
  while (signal(0)) {
    const elapsed = Date.now() - started;
    if (elapsed >= sigkillGraceMs) signal("SIGKILL");
    if (elapsed >= settleTimeoutMs) throw new Error("CLI process group did not exit");
    await delay(pollIntervalMs);
  }
}
