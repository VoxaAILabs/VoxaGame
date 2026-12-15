import { EventEmitter } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { CodexAppServer, type CodexProcessDiagnostic } from "./app-server.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn,
}));

it.each([
  [null, "SIGABRT"],
  [134, null],
] as const)("fences the process at exit (%s, %s) before stderr drains", async (code, signal) => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "pm-closed-")));
  try {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, pid: 321,
    });
    spawn.mockReturnValueOnce(child);
    const events: CodexProcessDiagnostic[] = [];
    const server = new CodexAppServer("fixture", dir, { TMPDIR: dir, ACCESS_TOKEN: "private-value" }, {
      context: { stage: "bootstrap-playable", cwd: dir, runId: "run-example", pooled: true },
      onDiagnostic: event => events.push(event),
    });
    const pending = server.request("turn/start");
    child.stderr.write("Authorization: Bearer " + "x".repeat(5000));
    child.stderr.write("sensitive-continuation\n");
    child.emit("exit", code, signal);
    expect(server.isClosed()).toBe(true);
    await expect(server.request("thread/start")).rejects.toThrow(/closed/);
    child.stderr.write("abort diagnostic private-value https://example.invalid/signed " + dir + "\n");
    child.emit("close", code, signal);
    await expect(pending).rejects.toThrow(/SIGABRT|exit code 134/);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      role: "codex-app-server", pid: 321, runId: "run-example", stage: "bootstrap-playable",
      lastRpc: "turn/start", exitCode: code, signal, quarantined: true, pooled: true,
      cwd: "ready", privateTmp: "ready", stderrTail: expect.stringContaining("abort diagnostic"),
    });
    expect(events[0]!.stderrTail).not.toMatch(/sensitive-continuation|private-value|signed|pm-closed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
