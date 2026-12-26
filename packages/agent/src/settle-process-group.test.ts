import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import {
  DEFAULT_PROCESS_GROUP_SETTLE_TIMEOUT_MS,
  DEFAULT_PROCESS_GROUP_SIGKILL_GRACE_MS,
  settleProcessGroup,
} from "./settle-process-group.js";

it("exports relaxed default SIGKILL grace (1_500ms) and total settle timeout (3_500ms)", () => {
  expect(DEFAULT_PROCESS_GROUP_SIGKILL_GRACE_MS).toBe(1_500);
  expect(DEFAULT_PROCESS_GROUP_SETTLE_TIMEOUT_MS).toBe(3_500);
});

it.skipIf(process.platform === "win32")("reaps a stubborn CLI descendant after the leader has already exited using caller-overridden short grace", async () => {
  const child = spawn(process.execPath, ["-e", [
    'const {spawn} = require("node:child_process");',
    'const leaf = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => {}); process.send(\'ready\'); setTimeout(() => {}, 15000)"],',
    '  { stdio: ["ignore","ignore","ignore","ipc"] });',
    'leaf.once("message", () => { console.log(leaf.pid); process.exit(0); });',
  ].join("\n")], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  let pid = "";
  child.stdout.on("data", data => { pid += String(data); });
  try {
    await once(child, "close");
    expect(Number(pid)).toBeGreaterThan(1);
    expect(process.kill(Number(pid), 0)).toBe(true);
    const started = Date.now();
    await settleProcessGroup(child.pid, { sigkillGraceMs: 120, settleTimeoutMs: 1_000, pollIntervalMs: 15 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(() => process.kill(Number(pid), 0)).toThrow();
  } finally {
    try { process.kill(-child.pid!, "SIGKILL"); } catch { /* group already gone */ }
  }
});

it.skipIf(process.platform === "win32")("allows a descendant exiting gracefully within the 1_500ms SIGTERM window to settle without SIGKILL", async () => {
  const child = spawn(process.execPath, ["-e", [
    'const {spawn} = require("node:child_process");',
    'const leaf = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => { setTimeout(() => process.exit(0), 500); }); process.send(\'ready\'); setTimeout(() => {}, 15000)"],',
    '  { stdio: ["ignore","ignore","ignore","ipc"] });',
    'leaf.once("message", () => { console.log(leaf.pid); process.exit(0); });',
  ].join("\n")], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  let pid = "";
  child.stdout.on("data", data => { pid += String(data); });
  const signals: Array<NodeJS.Signals | number | undefined> = [];
  const origKill = process.kill.bind(process);
  const killSpy = vi.spyOn(process, "kill").mockImplementation(((targetPid: number, sig?: string | number) => {
    if (targetPid === -child.pid!) signals.push(sig as NodeJS.Signals | number | undefined);
    return origKill(targetPid, sig as never);
  }) as typeof process.kill);
  try {
    await once(child, "close");
    await settleProcessGroup(child.pid);
    expect(signals).toContain("SIGTERM");
    expect(signals).not.toContain("SIGKILL");
  } finally {
    killSpy.mockRestore();
    try { origKill(-child.pid!, "SIGKILL"); } catch { /* group already gone */ }
  }
});

it.skipIf(process.platform === "win32")("escalates to SIGKILL and throws when a process group refuses to exit past settleTimeoutMs", async () => {
  const signals: Array<NodeJS.Signals | number | undefined> = [];
  const killSpy = vi.spyOn(process, "kill").mockImplementation(((_pid: number, sig?: string | number) => {
    signals.push(sig as NodeJS.Signals | number | undefined);
    return true;
  }) as typeof process.kill);
  try {
    await expect(
      settleProcessGroup(999_999, { sigkillGraceMs: 40, settleTimeoutMs: 90, pollIntervalMs: 10 }),
    ).rejects.toThrow("CLI process group did not exit");
    expect(signals[0]).toBe("SIGTERM");
    expect(signals).toContain("SIGKILL");
  } finally {
    killSpy.mockRestore();
  }
});

it.skipIf(process.platform !== "darwin").each(["ESRCH", "EPERM", "alive"])(
  "confirms a transient macOS permission error only when the group is gone (%s)", async outcome => {
    const denied = Object.assign(new Error("permission denied"), { code: "EPERM" });
    const calls: unknown[] = [];
    const probe = vi.spyOn(process, "kill").mockImplementation((_, sig) => {
      calls.push(sig);
      if (calls.length === 1 || (calls.length === 3 && outcome === "alive")) return true;
      if (calls.length === 3 && outcome === "ESRCH") throw Object.assign(new Error("gone"), { code: "ESRCH" });
      throw denied;
    });
    try {
      const settled = settleProcessGroup(999_999, { pollIntervalMs: 1, sigkillGraceMs: 0 });
      if (outcome === "ESRCH") await expect(settled).resolves.toBeUndefined();
      else await expect(settled).rejects.toBe(denied);
      expect(calls).toEqual(["SIGTERM", 0, 0]);
    } finally { probe.mockRestore(); }
  },
);
