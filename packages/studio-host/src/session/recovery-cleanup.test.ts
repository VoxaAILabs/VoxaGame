import fs, { link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { workspaceRecoveryInventory } from "@pressmake/core";
import { editSpeed, initializeDraftWorkspace, openDraft } from "./draft-publication.fixture.js";
import { recoverProjectConfig } from "./draft-config-mirror.js";

it.each(["pending", "separate", "late", "unowned-journal"])(
  "leaves unowned recovery contents discoverable after cleanup: %s", async phase => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cleanup-"));
    const meta = path.join(dir, ".pressmake");
    const session = path.join(meta, "creator-session");
    const live = path.join(dir, "src/config.json");
    const body = await initializeDraftWorkspace(dir);
    const pending = path.join(session, phase === "separate" ? "mirror-separate" : "mirror-pending");
    const note = phase === "unowned-journal" ? "previous-journal" : "我的备注 1.txt";
    const text = Buffer.from("私人草稿\n\0   \n");
    let id = 0n;
    const addNote = async (root: string) => {
      const file = path.join(root, note);
      await writeFile(file, text, { flag: "wx" });
      id = (await stat(file, { bigint: true })).ino;
      if (phase !== "unowned-journal") {
        await mkdir(path.join(root, "用户资料"));
        await writeFile(path.join(root, "用户资料", "prepare-abcdef"), "nested");
      }
    };
    try {
      await mkdir(pending, { recursive: true });
      if (phase === "separate") {
        const history = path.join(session, "previous-configs");
        await mkdir(history);
        await link(live, path.join(history, "4096-old"));
        await rename(live, path.join(pending, "original"));
        await writeFile(path.join(pending, "intent.json"), JSON.stringify({ anchor: "4096-old", target: null }));
      } else {
        await link(live, path.join(pending, "next-config"));
        await writeFile(path.join(pending, "intent.json"), JSON.stringify({
          phase: "installed", generation: "test", hadJournal: false,
        }));
      }
      if (phase === "late") {
        const removeEmpty = fs.rmdir;
        vi.spyOn(fs, "rmdir").mockImplementation(async (p, opts) => {
          if (path.basename(String(p)).startsWith("mirror-complete-")) await addNote(String(p));
          return removeEmpty(p, opts);
        });
        syncBuiltinESMExports();
      } else await addNote(pending);
      let paths: string[] | undefined;
      for (let i = 0; i < 2; i++) {
        await recoverProjectConfig(dir);
        const info = await workspaceRecoveryInventory(dir);
        const conflicts = info.records.filter(r => r.path.includes("mirror-conflict-"));
        expect(conflicts).toHaveLength(1);
        if (paths) expect(info.paths).toEqual(paths);
        paths = info.paths;
        const root = path.join(dir, conflicts[0]!.path);
        expect(conflicts[0]!.incomplete).toBe(false);
        expect(await readFile(path.join(root, note))).toEqual(text);
        expect(await stat(path.join(root, note), { bigint: true })).toMatchObject({ ino: id, nlink: 1n });
        if (phase !== "unowned-journal") expect(await readFile(path.join(root, "用户资料", "prepare-abcdef"), "utf8")).toBe("nested");
        expect(await readFile(live, "utf8")).toBe(body);
        expect((await stat(live)).nlink).toBe(1);
      }
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it("retires only the owned files on ordinary edits, without accumulating transaction directories", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cleanup-normal-"));
  try {
    await initializeDraftWorkspace(dir);
    const s = await openDraft(dir, true);
    for (let i = 1; i <= 12; i++) expect((await editSpeed(s, i)).result.status).toBe("accepted");
    expect((await readdir(s.getSessionDir())).filter(n => n.startsWith("mirror-"))).toEqual([]);
    const records = (await s.getRecoveryInfo()).records;
    expect(records).toHaveLength(12);
    for (const row of records) expect(row).toMatchObject({ kind: "config", admittedBytes: 4096, files: 1 });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
