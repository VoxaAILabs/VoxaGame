import fs, { mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { workspaceRecoveryPaths } from "@pressmake/core";
import { computeTrackedSourceDigest } from "@pressmake/protocol/node";
import { CreatorSession } from "./creator-session.js";
import { editSpeed, initializeDraftWorkspace } from "./draft-publication.fixture.js";

for (const authority of ["standalone", "committed"]) {
  it.each(["before-link", "after-cleanup", "interrupted-cleanup"])(
    authority + " mirror retains old descriptor writes %s across restart", async phase => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "pm-config-recovery-"));
      try {
        await initializeDraftWorkspace(dir);
        const sourceRev = await computeTrackedSourceDigest(dir);
        const reopen = () => CreatorSession.open({
          workspaceDir: dir, projectId: "draft", projectSessionEpoch: 1,
          engineId: "phaser-2d", syncWorkspaceConfig: true,
          ...(authority === "committed" ? { readCommittedBase: () => ({ sourceRev, casVersion: 0 }) } : {}),
        });
        const first = await reopen();
        expect((await editSpeed(first, 3)).result.status).toBe("accepted");
        const file = path.join(dir, "src/config.json");
        const config = JSON.parse(await readFile(file, "utf8"));
        config.values.speed = 13;
        const external = Buffer.from(JSON.stringify(config, null, 2) + "\n");
        const handle = await open(file, "r+");
        const save = async () => {
          await handle.truncate(0);
          await handle.writeFile(external);
          await handle.sync();
        };
        const link = fs.link;
        if (phase === "before-link") {
          vi.spyOn(fs, "link").mockImplementation(async (from, to) => {
            if (to === file && path.basename(String(from)) === "next-config") await save();
            return link(from, to);
          });
        }
        if (phase === "interrupted-cleanup") {
          vi.spyOn(fs, "link").mockImplementation(async (from, to) => {
            if (path.basename(String(from)) === "previous-config") throw new Error("Injected archive failure");
            return link(from, to);
          });
        }
        syncBuiltinESMExports();
        try {
          expect((await editSpeed(first, 7)).result.status).toBe("accepted");
          if (phase !== "before-link") await save();
        } finally {
          await handle.close();
          vi.restoreAllMocks();
          syncBuiltinESMExports();
        }
        if (phase === "interrupted-cleanup") {
          expect(await workspaceRecoveryPaths(dir)).toContain(".pressmake/creator-session/mirror-pending");
        }
        const cold = await reopen();
        expect(cold.getSnapshot()).toMatchObject({ undoCount: 2, documentView: { values: { speed: 7 } } });
        expect((await editSpeed(cold, 8)).result.status).toBe("accepted");
        const history = ".pressmake/creator-session/previous-configs";
        expect(await cold.getRecoveryPaths()).toContain(history);
        const saved = await Promise.all((await readdir(path.join(dir, history))).map(name => readFile(path.join(dir, history, name))));
        expect(saved.filter(bytes => bytes.equals(external))).toHaveLength(1);
        expect(saved).toHaveLength(3);
      } finally {
        vi.restoreAllMocks();
        syncBuiltinESMExports();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
}

it("refuses a full mirror history before changing the active journal or config", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-config-limit-"));
  try {
    await initializeDraftWorkspace(dir);
    const session = await CreatorSession.open({
      workspaceDir: dir, projectId: "draft", projectSessionEpoch: 1, engineId: "phaser-2d", syncWorkspaceConfig: true,
    });
    await editSpeed(session, 3);
    const original = path.join(session.getSessionDir(), "previous-configs/134217728-prior.json");
    await writeFile(original, "keep");
    const journal = path.join(session.getSessionDir(), "journal.json");
    const before = await readFile(journal);
    await expect(editSpeed(session, 7)).rejects.toThrow(/storage is full/);
    expect(await readFile(journal)).toEqual(before);
    expect(await readFile(original, "utf8")).toBe("keep");
    expect(JSON.parse(await readFile(path.join(dir, "src/config.json"), "utf8")).values.speed).toBe(3);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
