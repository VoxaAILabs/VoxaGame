import { setTimeout as delay } from "node:timers/promises";

/** Detached CLI grandchildren can outlive both the leader and its stdio. */
export async function settleProcessGroup(pid: number | undefined) {
  if (!pid || process.platform === "win32") return;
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
    if (elapsed >= 350) signal("SIGKILL");
    if (elapsed >= 2500) throw new Error("CLI process group did not exit");
    await delay(25);
  }
}
