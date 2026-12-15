import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it } from "vitest";
import { settleProcessGroup } from "./settle-process-group.js";

it.skipIf(process.platform === "win32")("reaps a stubborn CLI descendant after the leader has already exited", async () => {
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
    await settleProcessGroup(child.pid);
    expect(() => process.kill(Number(pid), 0)).toThrow();
  } finally {
    try { process.kill(-child.pid!, "SIGKILL"); } catch { /* group already gone */ }
  }
});
