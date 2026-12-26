import { fork } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { serialCases } from "../test-support/serial-case.js";
import { StudioHost } from "../host.js";

const cases = serialCases();
afterEach(cases.drain);

let root: string;
const processes: ReturnType<typeof fork>[] = [];
type WriterReply = { ok?: boolean; error?: string; id?: string; status?: string; code?: string };
async function rpc(index: number, message: Record<string, string>): Promise<WriterReply> {
  const child = processes[index]!;
  const ac = new AbortController();
  try {
    const reply = Promise.race([
      once(child, "message", { signal: ac.signal }).then(([value]) => value as WriterReply),
      once(child, "exit", { signal: ac.signal }).then(([code]) => { throw new Error("Writer exited: " + code); }),
    ]);
    child.send(message);
    const result = await reply;
    if (result.error) throw new Error(result.error);
    return result;
  } finally {
    ac.abort();
  }
}
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "pm-two-hosts-"));
  const host = new StudioHost({ prepareTelemetryDir: path.join(root, "setup"), mediaJobsDbPath: path.join(root, "setup/media.sqlite"),
    playtest: { suiteVersion: "1.0.0", async run() { throw new Error("Unexpected playtest"); } } });
  try {
    await host.createProject({ targetDir: path.join(root, "template"), name: "Two hosts", skeletonId: "pixel-dash", autoBootstrapV1: false });
  } finally { await host.closeProject(); }
  for (const name of ["A", "B"]) {
    processes.push(fork(fileURLToPath(new URL("../../test/draft-writer.mjs", import.meta.url)), [root, name], { execArgv: [] }));
  }
});
afterAll(async () => {
  await cases.drain();
  await Promise.all(processes.map(async (proc) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    const exit = once(proc, "exit");
    proc.send({ op: "shutdown" });
    await exit;
  }));
  await rm(root, { recursive: true, force: true });
});

describe.each(["sequential", "interleaved"])("two pre-opened hosts (%s)", (order) => {
  // Each independent project gets its own test and cleanup boundary. Keep
  // all 100 real two-process races per ordering, including the loser retry.
  it.each(Array.from({ length: 100 }, (_, i) => i))("retains every accepted edit in project %i", cases.run(async (i) => {
    const dir = path.join(root, order + "-" + i);
    await cp(path.join(root, "template"), dir, { recursive: true });
    await rpc(0, { op: "open", dir });
    await rpc(1, { op: "open", dir });
    const edit = (index: number) => rpc(index, { op: "edit", operationId: "edit-" + index, key: index ? "reducedMotion" : "doubleJump" });
    // A rejected request must not leave the other writer's next message
    // racing the following project's open request.
    const replies = order === "sequential" ? [await edit(0), await edit(1)]
      : (await Promise.allSettled([edit(0), edit(1)])).map(result => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
    const journal = JSON.parse(await readFile(path.join(dir, ".pressmake/creator-session/journal.json"), "utf8"));
    const accepted = replies.filter((r) => r.status === "accepted");
    expect.soft(accepted).toHaveLength(1);
    expect.soft(replies.filter((r) => r.code === "REVISION_CONFLICT")).toHaveLength(1);
    expect.soft(journal.processedOpResults.map(([id]: [string]) => id).sort()).toEqual(accepted.map((r) => r.id).sort());
    expect.soft(journal.undoStack).toHaveLength(accepted.length);
    expect.soft(journal.documentView.values.doubleJump).toBe(!accepted.some((r) => r.id === "edit-0"));
    expect.soft(journal.documentView.values.reducedMotion).toBe(accepted.some((r) => r.id === "edit-1"));
    const loser = replies.findIndex((reply) => reply.code === "REVISION_CONFLICT");
    if (loser >= 0) {
      expect((await edit(loser)).status).toBe("accepted");
      const retried = JSON.parse(await readFile(path.join(dir, ".pressmake/creator-session/journal.json"), "utf8"));
      expect(retried.documentView.values).toMatchObject({ doubleJump: false, reducedMotion: true });
      expect(retried.processedOpResults.map(([id]: [string]) => id).sort()).toEqual(["edit-0", "edit-1"]);
    }
  }));
});
