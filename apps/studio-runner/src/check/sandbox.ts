import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const filters = (value: string) => Number(/^Seccomp_filters:\s+(\d+)$/m.exec(value)?.[1]);
const restricted = (value: string) => /^NoNewPrivs:\s+1$/m.test(value) && /^Seccomp:\s+2$/m.test(value);

export function rendererIsSandboxed(status: string, parent: string): boolean {
  // A container filter alone is never evidence of Chromium's own sandbox.
  return restricted(status) && filters(status) > filters(parent);
}

export function unsafeFlags(args: readonly string[]) {
  return args.some((flag) => /^--(?:no-sandbox|disable-.*sandbox|single-process)(?:=|$)/.test(flag));
}

// The zygote child changes its argv to --type=renderer before installing
// Chromium's additional BPF filter. A sample at that point is inconclusive.
// Wait only for that specific transition, on the same live task. Never accept
// an inherited-only filter, a vanished candidate, or a replacement PID.
export async function confirmRenderer(
  pid: string,
  parent: string,
  read = (file: string) => readFile("/proc/" + pid + "/" + file, "utf8"),
) {
  const identity = async () => {
    const stat = await read("stat");
    // comm may itself contain spaces and parentheses. Field 22 is starttime.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return /^[0-9]+$/.test(fields[19] ?? "") && !["Z", "X"].includes(fields[0]!) ? fields[19] : undefined;
  };
  const start = await identity();
  if (!start) return false;
  for (let attempt = 0; attempt <= 8; attempt++) {
    const status = await read("status");
    if ((await identity()) !== start) return false;
    if (rendererIsSandboxed(status, parent)) return true;
    if (!restricted(status) || filters(status) !== filters(parent) || attempt === 8) return false;
    await delay(25);
  }
  return false;
}
