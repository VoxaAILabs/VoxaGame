import { link, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { initializeDraftWorkspace, openDraft } from "./draft-publication.fixture.js";
import { recoverProjectConfig } from "./draft-config-mirror.js";

it("keeps unrelated user notes in the restore tree out of the source migration", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "recovery-notes-"));
  try {
    await initializeDraftWorkspace(dir);
    const live = path.join(dir, "src/config.json");
    const work = path.join(dir, ".pressmake/restore-abc123/work");
    await mkdir(path.join(work, "src"), { recursive: true });
    const copy = path.join(work, "src/config.json");
    const note = path.join(work, "我的草稿 1.txt");
    await writeFile(note, "keep");
    await link(live, copy);
    await recoverProjectConfig(dir);
    await recoverProjectConfig(dir);
    expect((await stat(copy)).nlink).toBe(1);
    expect((await stat(live)).nlink).toBe(1);
    expect(await readFile(note, "utf8")).toBe("keep");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it.each([false, true])("isolates an interrupted legacy displacement from history, installed=%s", async installed => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "recovery-pending-"));
  try {
    const old = await initializeDraftWorkspace(dir);
    const live = path.join(dir, "src/config.json");
    const session = path.join(dir, ".pressmake/creator-session");
    const pending = path.join(session, "mirror-pending");
    const prior = path.join(pending, "previous-config");
    const history = path.join(session, "previous-configs/4096-old.json");
    await mkdir(pending, { recursive: true });
    await mkdir(path.dirname(history));
    await link(live, history);
    await rename(live, prior);
    const original = await stat(prior, { bigint: true });
    const config = JSON.parse(old);
    config.values.speed = 7;
    const next = path.join(pending, "next-config");
    await writeFile(next, JSON.stringify(config));
    await writeFile(path.join(pending, "intent.json"), JSON.stringify({ generation: "old", hadJournal: false }));
    if (installed) await link(next, live);
    let saved = "";
    for (let i = 0; i < 2; i++) {
      const session = await openDraft(dir, true);
      expect(session.getSnapshot().documentView.values.speed).toBe(installed ? 7 : 0);
      const conflict = (await session.getRecoveryPaths()).find(p => p.includes("mirror-conflict-"));
      expect(conflict).toBeTruthy();
      saved = path.join(dir, conflict!, "previous-config");
      expect(await stat(saved, { bigint: true })).toMatchObject({ ino: original.ino, dev: original.dev, nlink: 1n });
      expect(await readFile(saved, "utf8")).toBe(old);
      expect(await readFile(history, "utf8")).toBe(old);
      expect((await stat(live)).nlink).toBe(1);
    }
    await writeFile(history, old + " ");
    expect(await readFile(saved, "utf8")).toBe(old);
    expect(JSON.parse(await readFile(live, "utf8")).values.speed).toBe(installed ? 7 : 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
